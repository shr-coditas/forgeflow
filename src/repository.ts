import { mkdir, readFile, lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Job, RepoAnalysis } from './types.js';
import { Store } from './store.js';
import { runCommand, Executor } from './process.js';
import { gitAuthArgs, resolveGithubToken } from './github.js';
import { atomicJson, hash, isProtected, isSensitive, isTestPath, readJson, safePath } from './util.js';
import { envFilePath, findComposeFile, parseWorkspaceGlobs, workspacePackageManifests } from './workspace.js';
import { EXCLUDE_FILE, displayCommand, guessLanguage, withToolchain } from './toolchain.js';
import { nodeInstall, registryFlags, scaffoldAddition } from './projects.js';

const Manifest=z.object({name:z.string().optional(),scripts:z.record(z.string(),z.string()).default({}),dependencies:z.record(z.string(),z.string()).default({}),devDependencies:z.record(z.string(),z.string()).default({}),packageManager:z.string().optional(),workspaces:z.union([z.array(z.string()),z.object({packages:z.array(z.string()).default([])}).passthrough()]).optional().catch(undefined)}).passthrough();

export async function git(cwd:string,...args:string[]):Promise<string> {
  // Non-Node toolchains write build output into the worktree (target/, *.egg-info/, generated lockfiles); their
  // per-job exclude list sits next to the worktree and is absent for Node jobs and the target repository.
  const exclude=join(dirname(cwd),EXCLUDE_FILE),extra=existsSync(exclude)?['-c',`core.excludesFile=${exclude}`]:[];
  const r=await runCommand('git',['-c','core.hooksPath=/dev/null','-c','core.autocrlf=false',...extra,...args],cwd,{timeoutMs:120000,maxOutputBytes:2000000});
  if(r.code!==0) throw new Error(`Git ${args[0]} failed: ${r.stderr||r.stdout}`);
  return r.stdout.trim();
}
export async function prepareRepository(job:Job,config:Config,store:Store):Promise<void> {
  if(job.worktree) return;
  const source=job.input.repository;
  let repo:string;
  if(/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+(?:\.git)?$/.test(source)){
    const url=new URL(source); if(url.username||url.password||url.search||url.hash) throw new Error('Repository URL must not contain credentials or query parameters');
    repo=join(config.dataDir,'repositories',job.id); await mkdir(join(config.dataDir,'repositories'),{recursive:true});
    // Private repos: token travels only as a per-command header, never in .git/config or URLs.
    // A resumed job reuses its earlier clone.
    if(!existsSync(join(repo,'.git')))await git(config.dataDir,...gitAuthArgs(await resolveGithubToken(config)),'clone','--no-local','--',source,repo);
  }else{
    if(/^[a-z]+:\/\//i.test(source)) throw new Error('Only HTTPS GitHub URLs or local Git repositories are accepted');
    repo=await realpath(resolve(source));
    await git(repo,'rev-parse','--show-toplevel');
  }
  await git(repo,'check-ref-format','--branch',job.input.baseBranch);
  if(await git(repo,'status','--porcelain')) throw new Error('Target repository must be clean before starting');
  const current=await git(repo,'branch','--show-current'),target=job.input.baseBranch;
  if(current!==target){
    const exists=async(ref:string)=>{try{await git(repo,'rev-parse','--verify','--quiet',`${ref}^{commit}`);return true;}catch{return false;}};
    if(await exists(`refs/heads/${target}`)) await git(repo,'checkout','--quiet',target);
    else if(await exists(`refs/remotes/origin/${target}`)) await git(repo,'checkout','--quiet','-b',target,'--track',`origin/${target}`);
    else{
      // Requested feature branch does not exist yet: create it from the current default branch and work there.
      await git(repo,'checkout','--quiet','-b',target);
      await store.event(job.id,'branch.created',{branch:target,from:current||'HEAD'});
    }
    await store.event(job.id,'branch.checked_out',{branch:target,previous:current});
  }
  const head=await git(repo,'rev-parse',job.input.baseBranch);
  const branch=`factory/${job.id}`,worktree=join(config.worktreeRoot,job.id,'repo');
  await mkdir(join(config.worktreeRoot,job.id),{recursive:true});
  await git(repo,'worktree','add','-b',branch,worktree,head);
  job.repositoryPath=repo; job.worktree=worktree; job.branch=branch; job.baseHead=head;
  await store.save(job); await store.event(job.id,'repository.prepared',{head,branch,worktree});
}
export async function analyzeRepository(job:Job,config:Config,store:Store):Promise<RepoAnalysis> {
  const root=job.worktree!;
  const head=await git(root,'rev-parse','HEAD');
  const cacheKey=hash(`${head}:analysis-v6`),cachePath=join(config.dataDir,'cache',`${cacheKey}.json`);
  // The cache holds the job-independent analysis; toolchain paths (venv, build dirs) and job command overrides are applied per job.
  if(existsSync(cachePath)){
    const cached=await readJson<RepoAnalysis>(cachePath); await store.event(job.id,'analysis.cache_hit',{cacheKey});
    const result=await withToolchain(cached,root,job.input.commands); if(result!==cached) await store.artifact(job.id,'analysis.json',result); return result;
  }
  const tracked=(await git(root,'ls-files','-z')).split('\0').filter(Boolean);
  if(tracked.length>25000) throw new Error('Repository exceeds 25,000 tracked file limit');
  const files=tracked.filter(p=>!isSensitive(p));
  // Non-Node repositories (Python, Go, ...) have no package.json: analyse them anyway and let the controller ask.
  const manifestPath=await safePath(root,'package.json');
  const manifest=existsSync(manifestPath)?await readFile(manifestPath,'utf8'):'{}';
  const pkg=Manifest.parse(JSON.parse(manifest));
  const globs=files.includes('pnpm-workspace.yaml')?parseWorkspaceGlobs(await readFile(await safePath(root,'pnpm-workspace.yaml'),'utf8')):Array.isArray(pkg.workspaces)?pkg.workspaces:pkg.workspaces?.packages??[];
  const workspaces:NonNullable<RepoAnalysis['workspaces']>=[],workspaceManifests=workspacePackageManifests(files,globs),workspaceText:Record<string,string>={};
  let dependencies={...pkg.dependencies,...pkg.devDependencies};
  for(const p of workspaceManifests){
    try{
      const text=await readFile(await safePath(root,p),'utf8'),w=Manifest.parse(JSON.parse(text)),deps={...w.dependencies,...w.devDependencies};
      workspaces.push({path:dirname(p),name:w.name,scripts:w.scripts,dependencies:Object.keys(deps)}); workspaceText[p]=text; dependencies={...deps,...dependencies};
    }catch{/* unreadable workspace manifest: skipped */}
  }
  const stack=Object.keys(dependencies).filter(x=>/fastify|prisma|drizzle|zod|jwt|react|router|sunset|typescript|vitest|vite|jest|eslint|@tanstack|playwright|postgres|^pg$/.test(x)).map(x=>`${x}@${dependencies[x]}`);
  const composeFile=findComposeFile(files);
  const packageManager=pkg.packageManager?.startsWith('pnpm')||files.includes('pnpm-lock.yaml')?'pnpm':pkg.packageManager?.startsWith('yarn')||files.includes('yarn.lock')?'yarn':'npm';
  const context:Record<string,string>={},protectedHashes:Record<string,string>={};
  let budget=config.limits.maxContextChars;
  const dirs=['',...workspaces.map(w=>w.path)];
  const envExamples=tracked.filter(p=>dirs.some(d=>p===(d?`${d}/.env.example`:'.env.example')));
  const preferred=[...files.filter(p=>/(^|\/)(README\.md|AGENTS\.md|CLAUDE\.md|tsconfig[^/]*\.json|schema\.prisma|drizzle\.config\.[cm]?[jt]s)$/.test(p)||p==='pnpm-workspace.yaml'||p===composeFile),...envExamples,...workspaceManifests];
  for(const p of preferred){
    if(budget<=0) break;
    const env=p.endsWith('.env.example'),full=env?await envFilePath(root,p.includes('/')?dirname(p):'','.env.example'):await safePath(root,p); if(!full) continue;
    const stat=await lstat(full); if(!stat.isFile()) continue;
    const text=(workspaceText[p]??await readFile(full,'utf8')).slice(0,Math.min(budget,workspaceText[p]!==undefined?3000:8000)); context[p]=text;budget-=text.length;
  }
  const validationScripts=[{dir:'',scripts:pkg.scripts},...workspaces.map(w=>({dir:w.path,scripts:w.scripts}))].flatMap(({dir,scripts})=>Object.entries(scripts).filter(([name])=>/^(build|test|lint|typecheck|check|verify)(:|$)/.test(name)).map(([,command])=>({dir,command})));
  const executedFiles=validationScripts.flatMap(({dir,command})=>[...command.matchAll(/(?:^|[;&|]\s*|\s)(?:node|tsx|ts-node)\s+(?!-)([\w./-]+\.[cm]?[jt]s)(?=\s|$)/g)].map(match=>(dir?`${dir}/`:'')+match[1]!.replace(/^\.\//,'')));
  const validationEntrypoints=files.filter(p=>/(^|\/)(scripts|tools)\//.test(p)||executedFiles.includes(p)||/(^|\/)(build|lint|check|verify|validate|test)[^/]*\.[cm]?[jt]s$/.test(p));
  for(const p of files.filter(p=>isProtected(p)||validationEntrypoints.includes(p))){
    const full=await safePath(root,p); const stat=await lstat(full); if(!stat.isFile()) throw new Error(`Protected file is not a regular file: ${p}`);
    protectedHashes[p]=hash(await readFile(full));
  }
  const warnings:string[]=[];
  if(manifest==='{}'){const lang=guessLanguage(files);warnings.push(`No package.json: this is a ${lang} repository, not a Node.js project`);stack.push(`language:${lang}`);}
  for(const required of ['build','test']) if(!pkg.scripts[required]) warnings.push(`Mandatory ${required} script is absent; job will require clarification`);
  if(Object.keys(dependencies).some(p=>/sunset/i.test(p))&&!config.knowledgeFiles.length) warnings.push('Sunset UI detected: use repository examples; external API documentation is not configured');
  const envDirs=[...new Set(tracked.filter(p=>/(^|\/)\.env\.example$/.test(p)&&!/(^|\/)node_modules\//.test(p)).map(p=>p.includes('/')?dirname(p):''))].sort();
  const result:RepoAnalysis={head,cacheKey,files,scripts:pkg.scripts,packageManager,stack,context,protectedHashes,manifest,warnings,...workspaces.length?{workspaces}:{},...composeFile?{composeFile}:{},...envDirs.length?{envDirs}:{}};
  await atomicJson(cachePath,result); const applied=await withToolchain(result,root,job.input.commands); await store.artifact(job.id,'analysis.json',applied); return applied;
}
export async function installDependencies(job:Job,config:Config,store:Store,executor:Executor):Promise<void> {
  if(!config.execution.installDependencies) return;
  const a=job.analysis!,manager=a.packageManager,tc=a.toolchain;
  if(a.projects?.length){
    // One install per project, in its own directory. A failing project does not stop the others: its gates fail (or match the baseline) with the reason.
    const jobDir=dirname(job.worktree!);let failed=0,attempted=0;
    for(const p of a.projects){
      if(p.problem){await store.event(job.id,'dependencies.skipped',{project:p.name,reason:p.problem});continue;}
      for(const step of p.install??[]){
        const argv=['npm','pnpm','yarn'].includes(step[0]!)?nodeInstall(step,config):step;attempted++;
        const r=await executor.run(job.worktree!,argv[0]!,argv.slice(1),true,{dir:p.dir});
        await store.event(job.id,'dependencies.install',{project:p.name,dir:p.dir,command:displayCommand(argv,undefined,jobDir),...r});
        if(r.code!==0){failed++;await store.event(job.id,'dependencies.install_failed',{project:p.name,code:r.code,timedOut:r.timedOut});break;}
      }
    }
    if(attempted&&failed===attempted)throw new Error('Dependency installation failed for every project; see event log');
    return;
  }
  if(tc&&(tc.language!=='Node'||tc.install)){
    // Toolchain install steps (venv, pip, go mod download, ...) or a job install override; each step is one event.
    for(const step of tc.install??[]){
      const jobDir=dirname(job.worktree!),fallback=step.includes('.[dev]')?step.map(x=>x==='.[dev]'?'.':x):undefined;
      let ran=step,r=await executor.run(job.worktree!,ran[0]!,ran.slice(1),true);
      if(r.code!==0&&fallback){await store.event(job.id,'dependencies.install',{command:displayCommand(ran,tc,jobDir),...r});ran=fallback;r=await executor.run(job.worktree!,ran[0]!,ran.slice(1),true);}
      await store.event(job.id,'dependencies.install',{command:displayCommand(ran,tc,jobDir),...r});
      if(r.code!==0) throw new Error('Dependency installation failed; see event log');
    }
    return;
  }
  const args=manager==='npm'?[a.files.includes('package-lock.json')?'ci':'install','--no-audit','--no-fund']:manager==='pnpm'?(a.files.includes('pnpm-lock.yaml')?['install','--frozen-lockfile']:['install']):['install','--immutable'];
  if(!config.execution.allowInstallScripts) args.push('--ignore-scripts');
  if(manager==='npm'&&!a.files.includes('package-lock.json'))args.push('--package-lock=false');
  if(manager==='npm'||manager==='pnpm')args.push(...registryFlags(config));
  const r=await executor.run(job.worktree!,manager,args,true);
  await store.event(job.id,'dependencies.install',r);
  if(r.code!==0) throw new Error('Dependency installation failed; see event log');
}
export async function protectedIntegrity(job:Job):Promise<string[]> {
  const issues:string[]=[];
  for(const [path,expected] of Object.entries(job.analysis!.protectedHashes)){
    try{if(hash(await readFile(await safePath(job.worktree!,path)))!==expected) issues.push(`Protected file modified: ${path}`);}
    catch{issues.push(`Protected file missing or unsafe: ${path}`);}
  }
  const changed=(await git(job.worktree!,'diff','--name-only',job.baseHead!)).split('\n').filter(Boolean);
  const untracked=(await git(job.worktree!,'ls-files','--others','--exclude-standard')).split('\n').filter(Boolean);
  // New test files from the test author are allowed; manifests/lockfiles/configs never are, even if listed.
  const authored=new Set((job.testFiles??[]).filter(isTestPath)),baseline=[...job.analysis!.files,...Object.keys(job.analysis!.protectedHashes)];
  // Scaffold mode: manifests/configs (and install-generated lockfiles) of a NEW directory, without credentials, are additions, not tampering.
  for(const path of [...changed,...untracked]) if(isProtected(path)&&!job.analysis!.protectedHashes[path]&&!authored.has(path)&&!await scaffoldAddition(job.worktree!,path,baseline)) issues.push(`Protected file added: ${path}`);
  return issues;
}
export async function commitTask(job:Job,taskId:string,store:Store):Promise<string|undefined> {
  const integrity=await protectedIntegrity(job); if(integrity.length) throw new Error(integrity.join('\n'));
  if(!await git(job.worktree!,'status','--porcelain')) return undefined;
  await git(job.worktree!,'add','--all');
  await git(job.worktree!,'-c','user.name=Factory Bot','-c','user.email=factory@localhost','commit','-m',`factory: ${taskId}`);
  const commit=await git(job.worktree!,'rev-parse','HEAD'); job.commits.push(commit);
  await store.event(job.id,'task.committed',{taskId,commit}); return commit;
}
export async function integrate(job:Job,store:Store,authArgs:string[]=[]):Promise<void> {
  const mandatory=['build','test','lint','acceptance','security','protected-files','clean-worktree','independent-review'];
  if(job.gates.some(g=>!g.passed)||mandatory.some(name=>!job.gates.some(g=>g.name===name&&g.passed))) throw new Error('Integration requires all mandatory passing gates and independent review');
  if(job.changes.some(c=>c.state==='pending')||job.pauseRequested||job.tasks.some(t=>t.state!=='completed'&&t.state!=='superseded')) throw new Error('Integration blocked by unfinished work');
  const repo=job.repositoryPath!;
  const integrity=await protectedIntegrity(job);if(integrity.length)throw new Error(integrity.join('\n'));
  if(!job.verifiedHead||await git(job.worktree!,'rev-parse','HEAD')!==job.verifiedHead)throw new Error('Verified commit changed after quality gates');
  if(await git(repo,'status','--porcelain')) throw new Error('Target repository changed during execution');
  if(await git(repo,'branch','--show-current')!==job.input.baseBranch) throw new Error('Target branch changed during execution');
  if(await git(repo,'rev-parse','HEAD')!==job.baseHead) throw new Error('Target branch advanced; refusing to overwrite concurrent work');
  if(await git(job.worktree!,'status','--porcelain')) throw new Error('Worktree has uncommitted changes');
  await git(repo,'merge','--ff-only',job.branch!);
  job.integratedCommit=await git(repo,'rev-parse','HEAD');
  await store.save(job); await store.event(job.id,'repository.integrated',{commit:job.integratedCommit,branch:job.input.baseBranch});
  if(job.input.push){
    await git(repo,...authArgs,'push','origin',`HEAD:refs/heads/${job.input.baseBranch}`);
    await store.event(job.id,'repository.pushed',{commit:job.integratedCommit});
  }
}
