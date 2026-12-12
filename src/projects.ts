// Multi-project verification, baselines and scaffolded projects. A "unit" is one place verification runs: the
// repository root (single-root repositories: npm run <script> or the toolchain argv), each detected project
// directory, and each Node project the developer scaffolded in a directory that did not exist at the base commit.
// Gates aggregate build/test/lint over units and compare failures with the baseline taken before development.
import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Config } from './config.js';
import type { Baseline, BaselineEntry, Job, RepoProject } from './types.js';
import type { Store } from './store.js';
import type { CommandResult, Executor } from './process.js';
import { git } from './repository.js';
import { addExcludes, anchorIgnore, displayCommand, nodeProject, toProject } from './toolchain.js';
import { hash, now, safePath } from './util.js';

export const VERBS=['build','test','lint'] as const;
const MAX_PROJECT_OUTPUT=2000000;

/** `--@scope:registry=<url>` flags from config.execution.registryScopes (auth stays in the user's ~/.npmrc, keyed by host). */
export const registryFlags=(config:Config)=>Object.entries(config.execution.registryScopes??{}).map(([scope,url])=>`--${scope}:registry=${url}`);
/** Install argv of a Node project with the factory policy applied: no lifecycle scripts unless allowed, private registry scopes. */
export function nodeInstall(argv:string[],config:Config):string[] {
  const out=[...argv];
  if(!config.execution.allowInstallScripts&&!out.includes('--ignore-scripts'))out.push('--ignore-scripts');
  if(out[0]==='npm'||out[0]==='pnpm')out.push(...registryFlags(config));
  return out;
}

// ---- Scaffold mode: new manifests/configs only inside directories that did not exist at the base commit. ----
const SCAFFOLD_FILE=/^(package\.json|tsconfig[^/]*\.json|(vite|vitest)\.config\.[cm]?[jt]s|vitest\.(setup|workspace)\.[cm]?[jt]s|eslint\.config\.[cm]?[jt]s|\.eslintrc(\.(c?js|json|ya?ml))?|index\.html|\.npmrc)$/i;
const LOCKFILE=/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$/i;
/** Credentials never belong in scaffolded files (.npmrc registry lines only; auth stays in the user's ~/.npmrc). */
export const TOKEN=/(_authToken|_auth\s*=|_password\s*=|\bnpm_[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bauthorization\b|\bbearer\s|\btoken\s*[=:])/i;
/** Shortest ancestor directory of `path` with no baseline file under it (case-insensitive); undefined for root-level files and existing directories. */
export function newDir(path:string,baseline:readonly string[]):string|undefined {
  const parts=path.split('/'),lower=baseline.map(f=>f.toLowerCase());
  for(let i=1;i<parts.length;i++){const d=parts.slice(0,i).join('/'),prefix=`${d.toLowerCase()}/`;if(!lower.some(f=>f.startsWith(prefix)))return d;}
  return undefined;
}
// Never inside dependency/build output, test or fixture directories, CI config, or next to env files.
const zoneOk=(path:string)=>!path.split('/').some(p=>/^(node_modules|\.venv|venv|dist|\.git|\.github|__tests__|tests?|specs?|fixtures?|coverage)$/i.test(p)||/^\.env/i.test(p));
/** Scaffold file (package.json, tsconfig*.json, vite/vitest/eslint config, index.html, .npmrc) inside a directory that is new since the base commit. */
export function scaffoldWritable(path:string,baseline:readonly string[]):boolean {
  return SCAFFOLD_FILE.test(basename(path))&&zoneOk(path)&&Boolean(newDir(path,baseline));
}
/** Absolute write target of a scaffold file: every safePath guard (traversal, aliases, links) for its directory; .npmrc itself is sensitive, so its name is joined after the check. */
export async function scaffoldPath(root:string,path:string,baseline:readonly string[]):Promise<string> {
  if(!scaffoldWritable(path,baseline))throw new Error(`Not a scaffold file in a new directory: ${path}`);
  const dir=dirname(path),full=join(await safePath(root,dir),basename(path));
  if(basename(path).toLowerCase()!=='.npmrc')return safePath(root,path);
  try{const s=await lstat(full);if(!s.isFile()||s.isSymbolicLink())throw new Error(`Unsafe scaffold file: ${path}`);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  return full;
}
/** protectedIntegrity: an added protected path is acceptable when it is a scaffold file or an install-generated lockfile in a new directory, without credentials. */
export async function scaffoldAddition(root:string,path:string,baseline:readonly string[]):Promise<boolean> {
  if(!zoneOk(path)||!newDir(path,baseline)||!(SCAFFOLD_FILE.test(basename(path))||LOCKFILE.test(basename(path))))return false;
  try{const full=join(root,...path.split('/')),s=await lstat(full);if(!s.isFile()||s.isSymbolicLink())return false;return !TOKEN.test(await readFile(full,'utf8'));}catch{return false;}
}

/** New Node projects (package.json at depth 1-3 in directories new since the base commit), installed when their manifest changed. */
export async function ensureScaffold(job:Job,config:Config,store:Store,executor:Executor):Promise<NonNullable<Job['scaffolded']>> {
  const root=job.worktree!,a=job.analysis!,baseline=[...a.files,...Object.keys(a.protectedHashes)];
  if(!job.baseHead)return job.scaffolded??[];
  const touched=[...(await git(root,'diff','--name-only',job.baseHead)).split('\n'),...(await git(root,'ls-files','--others','--exclude-standard','--directory')).split('\n')].filter(Boolean);
  const candidates=new Set<string>();
  // `ls-files --directory` reports a wholly untracked directory as `frontend/`: its new ancestor is the directory itself.
  for(const p of touched){const d=newDir(p.endsWith('/')?`${p}x`:p,baseline);if(d&&zoneOk(`${d}/x`))candidates.add(d);}
  const dirs=[...candidates].filter(d=>existsSync(join(root,...d.split('/'),'package.json')));
  const list=[...(job.scaffolded??[])].filter(s=>dirs.includes(s.dir));
  const taken=new Set((a.projects??[]).map(p=>p.name));
  for(const dir of dirs){
    let entry=list.find(s=>s.dir===dir);
    if(!entry){let name=dir.replaceAll('/','-');if(taken.has(name))name=`${name}-new`;entry={name,dir};list.push(entry);}
    const manifest=await readFile(join(root,...dir.split('/'),'package.json'),'utf8').catch(()=>''),h=hash(manifest);
    const tc=await nodeProject(join(root,...dir.split('/')),[],true);
    await addExcludes(dirname(root),(tc.ignore??[]).map(p=>anchorIgnore(dir,p)));
    for(const v of VERBS)if(tc.commands[v])a.scripts[`${entry.name}:${v}`]=`(in ${dir}, new project) ${displayCommand(tc.commands[v])}`;else delete a.scripts[`${entry.name}:${v}`];
    if(entry.installedHash===h||!config.execution.installDependencies)continue;
    const argv=nodeInstall(tc.install![0]!,config),r=await executor.run(root,argv[0]!,argv.slice(1),true,{dir});
    await store.event(job.id,'scaffold.install',{project:entry.name,dir,command:argv.join(' '),code:r.code,timedOut:r.timedOut,output:tail(`${r.stdout}\n${r.stderr}`,4000)});
    entry.installedHash=h;if(r.code===0)delete entry.installError;else entry.installError=`install failed (exit ${r.code}): ${tail(`${r.stdout}\n${r.stderr}`,1500)}`;
  }
  for(const gone of (job.scaffolded??[]).filter(s=>!dirs.includes(s.dir)))for(const v of VERBS)delete a.scripts[`${gone.name}:${v}`];
  job.scaffolded=list;await store.save(job);
  return list;
}

// ---- Units and runs. ----
interface Unit { name:string; dir:string; project?:RepoProject; scaffold?:{installError?:string}; }
async function units(job:Job):Promise<Unit[]> {
  const a=job.analysis!,base:Unit[]=a.projects?.length?a.projects.map(p=>({name:p.name,dir:p.dir,project:p})):[{name:'',dir:''}];
  for(const s of job.scaffolded??[])base.push({name:s.name,dir:s.dir,project:toProject(s.name,s.dir,await nodeProject(join(job.worktree!,...s.dir.split('/')),[],true)),scaffold:{...s.installError?{installError:s.installError}:{}}});
  return base;
}
/** Whether a script name is handled per unit: build/test/lint when projects or scaffolded projects exist, or `<project>:<verb>`. */
export function unitScript(job:Job,script:string):{verb:string;only?:string}|undefined {
  const m=/^([\w.-]+):(build|test|lint)$/.exec(script),names=[...(job.analysis?.projects??[]).map(p=>p.name),...(job.scaffolded??[]).map(s=>s.name)];
  if(m&&names.includes(m[1]!))return {verb:m[2]!,only:m[1]!};
  if((VERBS as readonly string[]).includes(script)&&(job.analysis?.projects?.length||job.scaffolded?.length))return {verb:script};
  return undefined;
}
export interface RunRecord { key:string; unit:string; verb:string; command:string; code:number; timedOut:boolean; outputLimited:boolean; ok:boolean; accepted:boolean; ran:boolean; output:string; durationMs:number; note?:string; required?:boolean; }
const tail=(text:string,max:number)=>text.length>max?`...${text.slice(-max)}`:text.trim();
const blank=(key:string,unit:string,verb:string,note:string,ok:boolean):RunRecord=>({key,unit,verb,command:'',code:ok?0:-1,timedOut:false,outputLimited:false,ok,accepted:false,ran:ok,output:'',durationMs:0,note,required:!ok});
/** Runs `verb` on every unit (or only one), each command in its own directory; records carry per-command results keyed for the baseline. */
export async function runVerb(executor:Executor,config:Config,job:Job,verb:string,only?:string):Promise<RunRecord[]> {
  const out:RunRecord[]=[],a=job.analysis!;
  for(const u of (await units(job)).filter(u=>!only||u.name===only)){
    if(!u.project){
      // Single-root repository: the script by name exactly as before (npm run <script> or the toolchain argv).
      if(!a.scripts[verb]){out.push(blank(verb,'',verb,`no ${verb} script`,true));continue;}
      const r=await executor.script(job.worktree!,a.packageManager,verb,a);
      out.push(record(verb,'',verb,a.toolchain?.commands[verb]?displayCommand(a.toolchain.commands[verb],a.toolchain,dirname(job.worktree!)):`${a.packageManager} run ${verb}`,r,a.toolchain?.okExitCodes?.[verb]));continue;
    }
    const p=u.project,cmds=p.commands[verb]??[];
    if(u.scaffold?.installError){out.push(blank(`${u.name}:${verb}`,u.name,verb,`new project ${u.dir}: ${u.scaffold.installError}; fix the dependencies declared in ${u.dir}/package.json`,false));continue;}
    if(p.problem){out.push(blank(`${u.name}:${verb}`,u.name,verb,`toolchain unusable: ${p.problem}`,false));continue;}
    if(!cmds.length){
      const required=Boolean(u.scaffold)&&verb!=='lint';
      out.push(blank(`${u.name}:${verb}`,u.name,verb,required?`new project ${u.dir} has no "${verb}" script; add one to ${u.dir}/package.json (e.g. ${verb==='test'?'"test": "vitest run"':'"build": "tsc -b && vite build"'}) so the factory can verify it`:`no ${verb} command in this project`,!required));continue;
    }
    for(const [i,argv] of cmds.entries()){
      const r=await executor.run(job.worktree!,argv[0]!,argv.slice(1),false,{dir:u.dir,timeoutMs:Math.max(config.limits.commandMs,config.limits.projectCommandMs??0),maxOutputBytes:Math.max(config.limits.maxOutputBytes,MAX_PROJECT_OUTPUT)});
      out.push(record(`${u.name}:${verb}${i?`#${i+1}`:''}`,u.name,verb,displayCommand(argv,undefined,dirname(job.worktree!)),r,p.okExitCodes?.[verb]));
    }
  }
  return out;
}
export function record(key:string,unit:string,verb:string,command:string,r:CommandResult,okCodes:number[]=[]):RunRecord {
  const output=`${r.stdout}\n${r.stderr}`,accepted=r.code!==0&&!r.timedOut&&!r.outputLimited&&okCodes.includes(r.code);
  const ok=r.code===0||accepted,parsed=parseTests(output);
  const ran=!r.timedOut&&!r.outputLimited&&r.code!==-1&&(ok||verb!=='test'||Boolean(parsed.failures?.length||Object.keys(parsed.counts).length));
  return {key,unit,verb,command,code:r.code,timedOut:r.timedOut,outputLimited:r.outputLimited,ok,accepted,ran,output,durationMs:r.durationMs};
}

// ---- Parsing test and diagnostic output. ----
/** Failing test ids and counts from pytest, vitest, jest, node:test (TAP/spec) and go test output. */
export function parseTests(output:string):{failures?:string[];counts:Record<string,number>} {
  const text=output.replace(/\x1b\[[0-9;]*m/g,''),failures=new Set<string>(),counts:Record<string,number>={};
  for(const line of text.split(/\r?\n/)){
    let m=/^(FAILED|ERROR) (\S+?)(?: - .*)?$/.exec(line);if(m){failures.add(m[2]!);continue;}            // pytest short summary
    m=/^\s*(?:FAIL|×|✗|✕)\s+(.+?)(?:\s+\d+(?:\.\d+)?\s*m?s)?$/.exec(line);if(m&&!/^\d+$/.test(m[1]!)){failures.add(m[1]!.trim());continue;} // vitest/jest
    m=/^\s*●\s+(.+)$/.exec(line);if(m&&!/›?\s*Console$/.test(m[1]!)){failures.add(m[1]!.trim());continue;}             // jest
    m=/^not ok \d+ - (.+?)(?:\s+#.*)?$/.exec(line);if(m){failures.add(m[1]!.trim());continue;}                         // node:test TAP
    m=/^\s*✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?ms\))?$/.exec(line);if(m&&!/^failing tests:?$/i.test(m[1]!)){failures.add(m[1]!.trim());continue;} // node:test spec
    m=/^--- FAIL: (\S+)/.exec(line);if(m)failures.add(m[1]!);                                                           // go test
  }
  const pick=(re:RegExp,key:string)=>{const all=[...text.matchAll(re)];if(all.length)counts[key]=Number(all.at(-1)![1]);};
  const summary=[...text.matchAll(/^=*\s*((?:\d+ (?:failed|passed|errors?|skipped|xfailed|xpassed|deselected|warnings?)(?:, )?)+) in [\d.]+s/gm)].at(-1)?.[1];
  if(summary)for(const m of summary.matchAll(/(\d+) (failed|passed|errors?|skipped)/g))counts[m[2]!.replace(/s$/,'').replace('errore','error')]=Number(m[1]);
  else{
    const vt=[...text.matchAll(/Tests\s+((?:\d+ \w+ \| )*\d+ \w+) \(\d+\)/g)];                                   // vitest, summed over pnpm -r packages
    if(vt.length){const n=(re:RegExp)=>vt.reduce((a,m)=>a+Number(re.exec(m[1]!)?.[1]??0),0);counts.failed=n(/(\d+) failed/);counts.passed=n(/(\d+) passed/);}
    pick(/^Tests:\s+(\d+) failed/gm,'failed');pick(/^Tests:.*?(\d+) passed/gm,'passed');                       // jest
    pick(/^# fail (\d+)/gm,'failed');pick(/^# pass (\d+)/gm,'passed');pick(/^ℹ fail (\d+)/gm,'failed');pick(/^ℹ pass (\d+)/gm,'passed'); // node:test
  }
  return {...failures.size?{failures:[...failures].slice(0,500)}:{},counts};
}
/** Normalized diagnostics (path: message without line/column numbers) of build/lint output: ruff (concise and full), mypy, tsc, eslint-unix, compilers. */
export function diagnostics(output:string):string[] {
  const out:string[]=[];let heading='';
  for(const raw of output.replace(/\x1b\[[0-9;]*m/g,'').split(/\r?\n/)){
    const line=raw.trim();
    // ruff/rustc "full" format: `E402 Module level import ...` then `--> app/main.py:30:1`.
    const arrow=/^-->\s+(.+?):\d+(?::\d+)?$/.exec(line);
    if(arrow&&heading){out.push(`${arrow[1]!.replaceAll('\\','/')}: ${heading}`);heading='';continue;}
    if(/^(?:[A-Z]{1,4}\d{2,4}|error(?:\[\w+\])?:|warning(?:\[\w+\])?:)\s*\S/.test(line)){heading=line.replace(/\s+/g,' ');continue;}
    let m=/^([\w./\\-]+\.\w+):\d+(?::\d+)?:?\s+(.+)$/.exec(line)??/^([\w./\\-]+\.\w+)\(\d+,\d+\):\s+(.+)$/.exec(line);
    if(m){out.push(`${m[1]!.replaceAll('\\','/')}: ${m[2]!.replace(/\s+/g,' ').trim()}`);continue;}
    m=/^Would reformat:?\s+(.+)$/.exec(line);if(m)out.push(`format: ${m[1]}`);
  }
  return out;
}
const summarize=(r:RunRecord)=>{
  if(r.note&&!r.command)return r.note;
  const t=r.verb==='test'?parseTests(r.output):undefined,c=t?Object.entries(t.counts).map(([k,v])=>`${v} ${k}`).join(', '):'';
  return `exit=${r.code}${r.timedOut?' (timed out)':''}${r.outputLimited?' (output limit)':''}${c?`; ${c}`:''}${r.accepted?'; no tests were collected; counted as pass':''}`;
};
export function baselineEntry(r:RunRecord):BaselineEntry {
  const t=r.verb==='test'?parseTests(r.output):undefined,d=r.verb!=='test'&&!r.ok?diagnostics(r.output):[];
  return {command:r.command||r.note||'',code:r.code,ok:r.ok,ran:r.ran,summary:summarize(r),...t?.failures?{failures:t.failures}:{},...t&&Object.keys(t.counts).length?{counts:t.counts}:{},...d.length?{diagnostics:d.slice(0,500)}:{}};
}
const EMPTY_TESTS=/(?:# tests 0\b|No tests found|No test files found|0 passing\b|Tests\s+0\b)/i;
/** Gate verdict for one record against its baseline entry: only new failures (regressions, failing new tests) fail. */
export function judge(r:RunRecord,base:BaselineEntry|undefined):{passed:boolean;text:string} {
  const empty=r.verb==='test'&&r.ok&&!r.accepted&&r.command!==''&&EMPTY_TESTS.test(r.output);
  if(r.ok&&!empty)return {passed:true,text:''};
  if(empty)return base&&!base.ran?{passed:true,text:'no tests executed (as at baseline)'}:{passed:false,text:'no tests executed'};
  if(r.required||!base)return {passed:false,text:r.required?'':'failing; no baseline result for this command (new project or command), so the failure is attributed to this job'};
  if(base.ok)return {passed:false,text:'regression: this command passed on the base commit'};
  const pre='pre-existing, not caused by this job';
  if(!base.ran)return r.ran?{passed:false,text:`could not run on the base commit (${base.summary}); it runs now and fails, so its failures cannot be attributed to the baseline`}
    :{passed:true,text:`could not run on the base commit either (${base.summary}); no worse than baseline (${pre})`};
  if(!r.ran)return {passed:false,text:`ran on the base commit (${base.summary}) but cannot run now`};
  if(r.verb==='test'){
    const now=parseTests(r.output);
    if(base.failures&&now.failures){
      const fresh=now.failures.filter(f=>!base.failures!.includes(f)),old=now.failures.filter(f=>base.failures!.includes(f));
      const listed=`${old.length} ${pre}: ${old.slice(0,40).join(', ')}${old.length>40?', ...':''}`;
      return fresh.length?{passed:false,text:`${fresh.length} NEW failing tests: ${fresh.slice(0,40).join(', ')}${fresh.length>40?', ...':''}; plus ${listed}`}:{passed:true,text:`only failures that already failed on the base commit: ${listed}`};
    }
    const failed=(c:Record<string,number>|undefined)=>(c?.failed??0)+(c?.error??0);
    if(base.counts&&Object.keys(now.counts).length)return failed(now.counts)<=failed(base.counts)&&!now.failures?.length
      ?{passed:true,text:`${failed(now.counts)} failing, no more than the ${failed(base.counts)} on the base commit (${pre}); test ids were not parseable`}
      :{passed:false,text:`${failed(now.counts)} failing vs ${failed(base.counts)} on the base commit; test ids were not comparable`};
    return {passed:false,text:`failing; output not comparable with the base commit (${base.summary})`};
  }
  const now=diagnostics(r.output),left=[...base.diagnostics??[]],fresh:string[]=[];
  for(const d of now){const i=left.indexOf(d);if(i>=0)left.splice(i,1);else fresh.push(d);}
  if(fresh.length)return {passed:false,text:`${fresh.length} NEW diagnostics: ${fresh.slice(0,30).join(' | ')}`};
  if(now.length||base.diagnostics?.length)return {passed:true,text:`${now.length} diagnostics, all present on the base commit (${pre})`};
  return r.code===base.code?{passed:true,text:`fails exactly as on the base commit (exit ${base.code}; ${pre})`}:{passed:false,text:`exit ${r.code} differs from the base commit (exit ${base.code})`};
}
/** Aggregated gate result for build/test/lint (or one project's verb): one line per command, failing output tails after. */
export async function verifyUnits(executor:Executor,config:Config,job:Job,verb:string,only?:string):Promise<{passed:boolean;evidence:string;result:CommandResult}> {
  const records=await runVerb(executor,config,job,verb,only),lines:string[]=[],tails:string[]=[];let passed=true;
  for(const r of records){
    const v=judge(r,job.baseline?.entries[r.key]);passed&&=v.passed;
    lines.push(`${v.passed?'PASS':'FAIL'} ${r.key||verb}${r.command?` [${r.command}]`:''}: ${summarize(r)}${r.note&&r.command?`; ${r.note}`:''}${v.text?`; ${v.text}`:''}`);
    if(!r.ok&&r.output.trim())tails.push(`--- ${r.key||verb} output (tail) ---\n${tail(r.output,Math.floor(12000/Math.max(1,records.filter(x=>!x.ok).length)))}`);
  }
  if(!records.length){passed=false;lines.push(`No project has a ${verb} command`);}
  const evidence=`${lines.join('\n')}${tails.length?`\n${tails.join('\n')}`:''}`;
  return {passed,evidence,result:{code:passed?0:1,stdout:evidence,stderr:'',durationMs:records.reduce((n,r)=>n+r.durationMs,0),timedOut:records.some(r=>r.timedOut),outputLimited:false}};
}

/** Runs build/test/lint once on the base commit (before any development) and records results per command. */
export async function captureBaseline(job:Job,config:Config,store:Store,executor:Executor):Promise<Baseline> {
  const head=await git(job.worktree!,'rev-parse','HEAD'),capturedAt=now();
  if(head!==job.baseHead||job.commits.length)return {head,capturedAt,entries:{},skipped:'development already started; no baseline (gates require every command to pass)'};
  const entries:Record<string,BaselineEntry>={};
  for(const verb of VERBS){
    let results=await runVerb(executor,config,job,verb);
    // Services may still be warming up right after startup: retry a failing baseline command once before recording it.
    if(results.some(r=>r.command&&!r.ok)){
      await store.event(job.id,'baseline.retry',{verb,failing:results.filter(r=>r.command&&!r.ok).map(r=>r.key)});
      await new Promise(res=>setTimeout(res,10000));results=await runVerb(executor,config,job,verb);
    }
    for(const r of results){
      if(!r.command)continue;
      entries[r.key]=baselineEntry(r);
      await store.event(job.id,'baseline.command',{key:r.key,command:r.command,code:r.code,ok:r.ok,ran:r.ran,durationMs:r.durationMs,summary:entries[r.key]!.summary,failures:entries[r.key]!.failures?.length??0});
    }
  }
  const status=await git(job.worktree!,'status','--porcelain');
  if(status)await store.event(job.id,'baseline.dirty',{status:status.slice(0,2000),note:'verification left untracked output; add it to the exclude list or the clean-worktree gate will fail'});
  return {head,capturedAt,entries};
}
/** One-line-per-command summary of a baseline for events, prompts and FACTORY.md. */
export function baselineSummary(b:Baseline|undefined):string[] {
  if(!b)return [];
  if(b.skipped)return [`baseline skipped: ${b.skipped}`];
  return Object.entries(b.entries).map(([k,e])=>`${k}: ${e.ok?'pass':e.ran?'FAIL (pre-existing)':'could not run'} - ${e.summary}${e.failures?.length?`; ${e.failures.length} failing tests: ${e.failures.slice(0,10).join(', ')}${e.failures.length>10?', ...':''}`:''}${e.diagnostics?.length?`; ${e.diagnostics.length} diagnostics`:''}`);
}
