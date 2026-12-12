import { mkdir, readFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Job, RepoAnalysis } from './types.js';
import { Store } from './store.js';
import { runCommand, Executor } from './process.js';
import { atomicJson, hash, isProtected, isSensitive, readJson, safePath } from './util.js';

export async function git(cwd:string,...args:string[]):Promise<string> {
  const r=await runCommand('git',['-c','core.hooksPath=/dev/null','-c','core.autocrlf=false',...args],cwd,{timeoutMs:120000,maxOutputBytes:2000000});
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
    await git(config.dataDir,'clone','--no-local','--',source,repo);
  }else{
    if(/^[a-z]+:\/\//i.test(source)) throw new Error('Only HTTPS GitHub URLs or local Git repositories are accepted');
    repo=await realpath(resolve(source));
    await git(repo,'rev-parse','--show-toplevel');
  }
  await git(repo,'check-ref-format','--branch',job.input.baseBranch);
  if(await git(repo,'status','--porcelain')) throw new Error('Target repository must be clean before starting');
  const current=await git(repo,'branch','--show-current');
  if(current!==job.input.baseBranch) throw new Error(`Target must have ${job.input.baseBranch} checked out; current branch is ${current}`);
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
  const cacheKey=hash(`${head}:analysis-v3`),cachePath=join(config.dataDir,'cache',`${cacheKey}.json`);
  if(existsSync(cachePath)){
    const cached=await readJson<RepoAnalysis>(cachePath); await store.event(job.id,'analysis.cache_hit',{cacheKey}); return cached;
  }
  const tracked=(await git(root,'ls-files','-z')).split('\0').filter(Boolean);
  if(tracked.length>25000) throw new Error('Repository exceeds 25,000 tracked file limit');
  const files=tracked.filter(p=>!isSensitive(p));
  const manifestPath=await safePath(root,'package.json');
  const manifest=await readFile(manifestPath,'utf8');
  const pkg=z.object({scripts:z.record(z.string(),z.string()).default({}),dependencies:z.record(z.string(),z.string()).default({}),devDependencies:z.record(z.string(),z.string()).default({}),packageManager:z.string().optional()}).passthrough().parse(JSON.parse(manifest));
  const dependencies={...pkg.dependencies,...pkg.devDependencies};
  const stack=Object.keys(dependencies).filter(x=>/fastify|prisma|zod|jwt|react|router|sunset|typescript|vitest|jest|eslint/.test(x)).map(x=>`${x}@${dependencies[x]}`);
  const packageManager=pkg.packageManager?.startsWith('pnpm')||files.includes('pnpm-lock.yaml')?'pnpm':pkg.packageManager?.startsWith('yarn')||files.includes('yarn.lock')?'yarn':'npm';
  const context:Record<string,string>={},protectedHashes:Record<string,string>={};
  let budget=config.limits.maxContextChars;
  const preferred=files.filter(p=>/(^|\/)(README\.md|AGENTS\.md|tsconfig[^/]*\.json|schema\.prisma)$/.test(p));
  for(const p of preferred){
    if(budget<=0) break;
    const full=await safePath(root,p); const stat=await lstat(full); if(!stat.isFile()) continue;
    const text=(await readFile(full,'utf8')).slice(0,Math.min(budget,8000)); context[p]=text;budget-=text.length;
  }
  const validationScripts=Object.entries(pkg.scripts).filter(([name])=>/^(build|test|lint|typecheck|check|verify)(:|$)/.test(name)).map(([,command])=>command);
  const executedFiles=validationScripts.flatMap(command=>[...command.matchAll(/(?:^|[;&|]\s*|\s)(?:node|tsx|ts-node)\s+(?!-)([\w./-]+\.[cm]?[jt]s)(?=\s|$)/g)].map(match=>match[1]!.replace(/^\.\//,'')));
  const validationEntrypoints=files.filter(p=>/(^|\/)(scripts|tools)\//.test(p)||executedFiles.includes(p)||/(^|\/)(build|lint|check|verify|validate|test)[^/]*\.[cm]?[jt]s$/.test(p));
  for(const p of files.filter(p=>isProtected(p)||validationEntrypoints.includes(p))){
    const full=await safePath(root,p); const stat=await lstat(full); if(!stat.isFile()) throw new Error(`Protected file is not a regular file: ${p}`);
    protectedHashes[p]=hash(await readFile(full));
  }
  const warnings:string[]=[];
  for(const required of ['build','test']) if(!pkg.scripts[required]) warnings.push(`Mandatory ${required} script is absent; job will require clarification`);
  if(Object.keys(dependencies).some(p=>/sunset/i.test(p))&&!config.knowledgeFiles.length) warnings.push('Sunset UI detected: use repository examples; external API documentation is not configured');
  const result:RepoAnalysis={head,cacheKey,files,scripts:pkg.scripts,packageManager,stack,context,protectedHashes,manifest,warnings};
  await atomicJson(cachePath,result); await store.artifact(job.id,'analysis.json',result); return result;
}
export async function installDependencies(job:Job,config:Config,store:Store,executor:Executor):Promise<void> {
  if(!config.execution.installDependencies) return;
  const a=job.analysis!,manager=a.packageManager;
  const args=manager==='npm'?[a.files.includes('package-lock.json')?'ci':'install','--no-audit','--no-fund']:manager==='pnpm'?['install','--frozen-lockfile']:['install','--immutable'];
  if(!config.execution.allowInstallScripts) args.push('--ignore-scripts');
  if(manager==='npm'&&!a.files.includes('package-lock.json'))args.push('--package-lock=false');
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
  for(const path of [...changed,...untracked]) if(isProtected(path)&&!job.analysis!.protectedHashes[path]) issues.push(`Protected file added: ${path}`);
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
export async function integrate(job:Job,store:Store):Promise<void> {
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
    await git(repo,'push','origin',`HEAD:refs/heads/${job.input.baseBranch}`);
    await store.event(job.id,'repository.pushed',{commit:job.integratedCommit});
  }
}
