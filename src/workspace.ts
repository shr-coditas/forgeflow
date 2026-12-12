import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import type { Config } from './config.js';
import type { Job } from './types.js';
import type { Store } from './store.js';
import { runCommand, cleanEnv, commandEnv } from './process.js';
import { hash, safePath } from './util.js';
import { registryFlags } from './projects.js';

export const unquote=(v:string)=>v.trim().replace(/^(['"])(.*)\1$/,'$2').trim();
const stripComment=(line:string)=>line.replace(/(^|\s)#.*$/,'');
/** The `packages:` globs of pnpm-workspace.yaml (block or flow list); negations are skipped. No YAML dependency. */
export function parseWorkspaceGlobs(yaml:string):string[] {
  const out:string[]=[]; let inList=false;
  for(const raw of yaml.replace(/^﻿/,'').split(/\r?\n/)){
    const line=stripComment(raw); if(!line.trim()) continue;
    const key=/^(['"]?)packages\1\s*:\s*(.*)$/.exec(line);
    if(key){ inList=true; const rest=key[2]!.trim(); if(rest.startsWith('[')){ out.push(...rest.replace(/^\[|\]$/g,'').split(',').map(unquote).filter(Boolean)); inList=false; } continue; }
    if(!inList) continue;
    const item=/^\s*-\s*(.+)$/.exec(line);
    if(item) out.push(unquote(item[1]!)); else if(/^\S/.test(line)) inList=false;
  }
  return [...new Set(out.filter(g=>g&&!g.startsWith('!')))];
}
const globRegex=(glob:string)=>new RegExp('^'+glob.replace(/^\.\//,'').replace(/\/+$/,'').split('/').map(part=>part==='**'?'\u0000':part.replace(/[.+^$(){}|[\]\\]/g,'\\$&').replace(/\*/g,'[^/]*').replace(/\?/g,'[^/]')).join('/').replace(/\/\u0000/g,'(?:/.+)?').replace(/\u0000\/?/g,'(?:.+/)?')+'$');
/** Tracked package.json paths of workspace packages matching pnpm-workspace.yaml or package.json "workspaces" globs (`dir/*`, `dir/**`, exact dirs; `!` excludes). */
export function workspacePackageManifests(files:string[],globs:string[]):string[] {
  const include=globs.filter(g=>g&&!g.startsWith('!')).map(globRegex),exclude=globs.filter(g=>g.startsWith('!')).map(g=>globRegex(g.slice(1)));
  return files.filter(f=>f.endsWith('/package.json')&&!/(^|\/)node_modules\//.test(f)).filter(f=>{const dir=f.slice(0,-'/package.json'.length); return include.some(r=>r.test(dir))&&!exclude.some(r=>r.test(dir));});
}
/** Root docker compose file, preferring compose.yaml naming order used by docker compose. */
export function findComposeFile(files:string[]):string|undefined {
  return ['compose.yaml','compose.yml','docker-compose.yaml','docker-compose.yml'].find(f=>files.includes(f));
}
/** Absolute path of `<dir>/<name>` for env files (which safePath treats as sensitive): dir is validated by safePath, the file must not be a symlink. */
export async function envFilePath(root:string,dir:string,name:string):Promise<string|undefined> {
  const base=dir?await safePath(root,dir):root,full=join(base,name);
  try{ const s=await lstat(full); return s.isFile()&&!s.isSymbolicLink()?full:undefined; }catch{ return undefined; }
}
const trim=(text:string,max=4000)=>text.length>max?`...${text.slice(-max)}`:text.trim();
const dockerEnv=()=>{ const extra:NodeJS.ProcessEnv={}; for(const n of ['DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','DOCKER_CERT_PATH','DOCKER_TLS_VERIFY','ProgramData','ProgramW6432']) if(process.env[n]) extra[n]=process.env[n]; return cleanEnv(extra); };
/** Services of a compose file: name, whether it is built from source or only pulls an image, profiles, and env_file paths (relative to the compose file). Line-based, no YAML dependency. */
export function composeServices(yaml:string):{name:string;build:boolean;image:boolean;profiles:boolean;envFiles:string[]}[] {
  const out:{name:string;build:boolean;image:boolean;profiles:boolean;envFiles:string[]}[]=[];
  let inServices=false,svcIndent=-1,envList=-1,cur:(typeof out)[number]|undefined;
  for(const raw of yaml.replace(/^\uFEFF/,'').split(/\r?\n/)){
    const line=stripComment(raw);if(!line.trim())continue;
    const indent=line.search(/\S/),text=line.trim();
    if(indent===0){inServices=/^services\s*:/.test(text);svcIndent=-1;cur=undefined;continue;}
    if(!inServices)continue;
    if(svcIndent<0||indent<=svcIndent){svcIndent=indent;const m=/^([\w.-]+)\s*:/.exec(text);cur=m?{name:m[1]!,build:false,image:false,profiles:false,envFiles:[]}:undefined;if(cur)out.push(cur);envList=-1;continue;}
    if(!cur)continue;
    if(envList>=0&&indent>envList){const item=/^-\s*(?:path\s*:\s*)?(.+)$/.exec(text)??/^path\s*:\s*(.+)$/.exec(text);if(item&&!/^\w+\s*:/.test(item[1]!))cur.envFiles.push(unquote(item[1]!));continue;}
    envList=-1;
    const kv=/^([\w-]+)\s*:\s*(.*)$/.exec(text);if(!kv)continue;
    if(kv[1]==='build')cur.build=true;else if(kv[1]==='image')cur.image=true;else if(kv[1]==='profiles')cur.profiles=true;
    else if(kv[1]==='env_file'){const v=kv[2]!.trim();if(!v)envList=indent;else cur.envFiles.push(...v.replace(/^\[|\]$/g,'').split(',').map(unquote).filter(Boolean));}
  }
  return out;
}
/**
 * Copies `.env.example` to `.env` (only when `.env` is missing and git-ignored) for every env_file the compose file
 * references and every directory with a tracked .env.example. Contents are never read into logs.
 */
export async function prepareEnvFiles(root:string,job:Job,store:Store):Promise<string[]> {
  const a=job.analysis,targets=new Set<string>(),referenced=new Set<string>();
  for(const dir of ['',...(a?.workspaces??[]).map(w=>w.path),...(a?.envDirs??[])])targets.add(dir?`${dir}/.env`:'.env');
  if(a?.composeFile){
    const base=posix.dirname(a.composeFile),text=await readFile(await safePath(root,a.composeFile),'utf8').catch(()=>'');
    for(const svc of composeServices(text))for(const f of svc.envFiles){const rel=posix.normalize(posix.join(base==='.'?'':base,f)).replace(/^\.\//,'');if(!rel.startsWith('..')&&!posix.isAbsolute(rel)){targets.add(rel);referenced.add(rel);}}
  }
  const prepared:string[]=[],missing:string[]=[];
  for(const rel of [...targets].sort()){
    const dir=posix.dirname(rel)==='.'?'':posix.dirname(rel),name=posix.basename(rel);
    try{
      const target=join(dir?await safePath(root,dir):root,name);
      if(await lstat(target).then(()=>true,()=>false)) continue;
      const example=await envFilePath(root,dir,`${name}.example`)??(name==='.env'?undefined:await envFilePath(root,dir,'.env.example'));
      if(!example){if(referenced.has(rel))missing.push(rel);continue;}
      if((await runCommand('git',['check-ignore','-q',rel],root,{timeoutMs:30000})).code!==0) continue;
      await copyFile(example,target); prepared.push(rel);
    }catch{/* directory missing or unsafe: compose reports it */}
  }
  if(prepared.length) await store.event(job.id,'env.prepared',{paths:prepared});
  if(missing.length) await store.event(job.id,'env.missing',{paths:missing,note:'referenced env_file without an .env.example; compose may fail'});
  return prepared;
}
/**
 * Compose projects the factory started for earlier jobs (named after their worktree, job-xxxxxxxx-xxx) keep host ports
 * such as 5432 bound after those jobs end. Stop them (volumes kept) so this job's services can bind the same ports.
 */
async function stopStaleFactoryProjects(current:string,root:string,env:NodeJS.ProcessEnv,job:Job,store:Store):Promise<void>{
  const ls=await runCommand('docker',['compose','ls','--format','json'],root,{timeoutMs:30000,env}).catch(()=>null);
  if(!ls||ls.code!==0)return;
  let projects:{Name?:string}[]=[];try{projects=JSON.parse(ls.stdout||'[]') as {Name?:string}[];}catch{return;}
  for(const name of projects.map(p=>p.Name??'').filter(n=>/^job-[0-9a-f]{8}-[0-9a-f]{3}$/.test(n)&&n!==current)){
    const down=await runCommand('docker',['compose','-p',name,'stop'],root,{timeoutMs:120000,env}).catch(()=>null);
    await store.event(job.id,'services.stale_stopped',{project:name,code:down?.code??-1});
  }
}
/** Start docker compose services (e.g. PostgreSQL), prepare git-ignored .env files from .env.example and run the root migrate script. Never throws: failing tests surface problems at the gates. */
export async function startServices(root:string,job:Job,config:Config,store:Store):Promise<void> {
  try{
    const a=job.analysis,file=a?.composeFile;
    // Env files first: compose refuses to load a project whose env_file is missing, and tests may read them too.
    await prepareEnvFiles(root,job,store).catch(e=>store.event(job.id,'env.error',{error:e instanceof Error?e.message:String(e)}));
    if(config.execution.services==='off'||!file){ await store.event(job.id,'services.skipped',{reason:config.execution.services==='off'?'disabled in config':'no compose file'}); return; }
    const env=dockerEnv(),info=await runCommand('docker',['info','--format','{{.ServerVersion}}'],root,{timeoutMs:30000,env}).catch(e=>({code:-1,stdout:'',stderr:String(e)}));
    if(info.code!==0){ await store.event(job.id,'services.unavailable',{composeFile:file,error:trim(info.stderr||info.stdout,1000)}); return; }
    const project=(basename(job.repositoryPath??root).toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^[^a-z0-9]+/,'')||'forgeflow').slice(0,60);
    // Infrastructure only (image-based services such as databases and object stores): application images built from
    // the base commit are not what the gates verify, and building them is slow. All services when none is image-only.
    const services=composeServices(await readFile(await safePath(root,file),'utf8').catch(()=>'')),infra=services.filter(s=>s.image&&!s.build&&!s.profiles).map(s=>s.name);
    const selected=infra.length&&infra.length<services.filter(s=>!s.profiles).length?infra:[];
    await stopStaleFactoryProjects(project,root,env,job,store);
    const up=await runCommand('docker',['compose','-p',project,'-f',file,'up','-d','--wait',...selected],root,{timeoutMs:300000,maxOutputBytes:200000,env});
    // `--wait` reports one-shot services (e.g. a bucket-creating job) that exited 0 as a failure; that is success.
    const text=`${up.stdout}\n${up.stderr}`,ok=up.code===0||(!up.timedOut&&/exited \(0\)/.test(text)&&!/exited \([1-9]|unhealthy|error/i.test(text));
    await store.event(job.id,'services.started',{composeFile:file,project,services:selected.length?selected:'all',code:up.code,ok,timedOut:up.timedOut,output:trim(text)});
    // Migrations are package scripts: Node only (toolchain scripts are build/test/lint display strings, not runnable names).
    const script=!a!.toolchain||a!.toolchain.language==='Node'?['db:migrate','migrate','db:push'].find(s=>a!.scripts[s]):undefined;
    if(script){
      const r=await runCommand(a!.packageManager,['run',script],root,{timeoutMs:config.limits.commandMs,maxOutputBytes:config.limits.maxOutputBytes,env:commandEnv(config)}).catch(e=>({code:-1,stdout:'',stderr:String(e)}));
      await store.event(job.id,'services.migrate',{script,code:r.code,output:trim(`${r.stdout}\n${r.stderr}`)});
    }
    job.servicesStarted=true;
  }catch(e){ await store.event(job.id,'services.error',{error:e instanceof Error?e.message:String(e)}); }
}
/** Agent rules inside a UI package, in order: agents/llms.txt, the package-root llms.txt (Sunset UI ships it there), then the llms-full.txt variants. */
const LLMS_FILES=['agents/llms.txt','llms.txt','agents/llms-full.txt','llms-full.txt'];
/**
 * UI library rules fetched from the registry: `npm pack <pkg>` (with registry scope flags; auth from the user's
 * ~/.npmrc) into a cache keyed by package version, extracted with tar, then agents/llms.txt or llms.txt (else llms-full.txt),
 * clipped to 15000 chars. The tarball is data: nothing in it is executed. Failures are events, never job errors.
 */
export async function fetchUiKnowledge(config:Config,store:Store,jobId:string):Promise<{source:string;text:string}[]> {
  const out:{source:string;text:string}[]=[],flags=registryFlags(config),env=commandEnv(config);
  for(const pkg of config.uiKnowledgePackages??[]){
    try{
      const cacheRoot=join(config.dataDir,'cache','ui-knowledge');await mkdir(cacheRoot,{recursive:true});
      const view=await runCommand('npm',['view',pkg,'version',...flags],cacheRoot,{timeoutMs:120000,env});
      const version=view.stdout.trim().split(/\s+/).at(-1)?.replace(/^['"]|['"]$/g,'');
      if(view.code!==0||!version||!/^[\w.+-]+$/.test(version)){await store.event(jobId,'knowledge.fetch_failed',{package:pkg,step:'npm view',code:view.code,error:trim(view.stderr||view.stdout,600)});continue;}
      const dir=join(cacheRoot,`${pkg.replace(/[^\w.-]+/g,'_')}@${version}`),cached=join(dir,'knowledge.json');
      if(!existsSync(cached)){
        await rm(dir,{recursive:true,force:true});await mkdir(join(dir,'x'),{recursive:true});
        const pack=await runCommand('npm',['pack',`${pkg}@${version}`,'--pack-destination','.',...flags],dir,{timeoutMs:300000,env});
        const tgz=pack.stdout.trim().split(/\r?\n/).map(l=>l.trim()).filter(l=>/^[\w.@+-]+\.tgz$/.test(l)).at(-1);
        if(pack.code!==0||!tgz){await store.event(jobId,'knowledge.fetch_failed',{package:pkg,version,step:'npm pack',code:pack.code,error:trim(pack.stderr||pack.stdout,600)});continue;}
        // Relative paths only: GNU tar (Git for Windows) would read `C:` as a remote host; Windows bsdtar and GNU tar both accept these.
        const tar=await runCommand('tar',['-xzf',tgz,'-C','x'],dir,{timeoutMs:120000,env});
        if(tar.code!==0){await store.event(jobId,'knowledge.fetch_failed',{package:pkg,version,step:'tar',code:tar.code,error:trim(tar.stderr||tar.stdout,600)});continue;}
        let found:{source:string;text:string}|undefined;
        for(const name of LLMS_FILES){
          const file=join(dir,'x','package',...name.split('/')),info=await lstat(file).catch(()=>undefined);
          if(info?.isFile()&&!info.isSymbolicLink()){found={source:`npm:${pkg}@${version}/${name}`,text:(await readFile(file,'utf8')).slice(0,15000)};break;}
        }
        await rm(join(dir,'x'),{recursive:true,force:true});await rm(join(dir,tgz),{force:true});
        // Only a hit is cached: a package without rules is asked again next time (a later version may add them).
        if(found)await writeFile(cached,JSON.stringify(found));
      }
      const entry=existsSync(cached)?JSON.parse(await readFile(cached,'utf8')) as {source:string;text:string}:undefined;
      if(entry){out.push(entry);await store.event(jobId,'knowledge.fetched',{package:pkg,version,source:entry.source,chars:entry.text.length});}
      else await store.event(jobId,'knowledge.fetch_failed',{package:pkg,version,step:'read',error:`package has none of ${LLMS_FILES.join(', ')}`});
    }catch(e){await store.event(jobId,'knowledge.fetch_failed',{package:pkg,error:e instanceof Error?e.message:String(e)});}
  }
  return out;
}
/** Knowledge sources without duplicates (the same rules from node_modules and from the registry count once). */
export function dedupeKnowledge(list:{source:string;text:string}[]):{source:string;text:string}[] {
  const seen=new Set<string>();return list.filter(k=>{const h=hash(k.text);if(seen.has(h))return false;seen.add(h);return true;});
}
/** Sunset UI agent rules (`node_modules/@<scope>/sunset-ui/` agents/llms.txt or llms.txt, else llms-full.txt) from the root and each workspace dir; clipped, deduped by real path. */
export async function loadUiKnowledge(root:string,workspaceDirs:string[]):Promise<{source:string;text:string}[]> {
  const out:{source:string;text:string}[]=[],seen=new Set<string>();
  for(const dir of ['',...workspaceDirs]){
    const modules=join(root,dir,'node_modules');
    const scopes=await readdir(modules).then(list=>list.filter(n=>n.startsWith('@')),()=>[] as string[]);
    for(const scope of scopes){
      for(const name of LLMS_FILES){
        const file=join(modules,scope,'sunset-ui',...name.split('/'));
        const real=await realpath(file).catch(()=>undefined); if(!real) continue;
        if(!seen.has(real)){ seen.add(real); out.push({source:[dir,'node_modules',scope,'sunset-ui',name].filter(Boolean).join('/'),text:(await readFile(real,'utf8')).slice(0,15000)}); }
        break;
      }
    }
  }
  return out;
}
