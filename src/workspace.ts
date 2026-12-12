import { copyFile, lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Config } from './config.js';
import type { Job } from './types.js';
import type { Store } from './store.js';
import { runCommand, cleanEnv, commandEnv } from './process.js';
import { safePath } from './util.js';

const unquote=(v:string)=>v.trim().replace(/^(['"])(.*)\1$/,'$2').trim();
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
/** Start docker compose services (e.g. PostgreSQL), prepare git-ignored .env files from .env.example and run the root migrate script. Never throws: failing tests surface problems at the gates. */
export async function startServices(root:string,job:Job,config:Config,store:Store):Promise<void> {
  try{
    const a=job.analysis,file=a?.composeFile;
    if(config.execution.services==='off'||!file){ await store.event(job.id,'services.skipped',{reason:config.execution.services==='off'?'disabled in config':'no compose file'}); return; }
    const env=dockerEnv(),info=await runCommand('docker',['info','--format','{{.ServerVersion}}'],root,{timeoutMs:30000,env}).catch(e=>({code:-1,stdout:'',stderr:String(e)}));
    if(info.code!==0){ await store.event(job.id,'services.unavailable',{composeFile:file,error:trim(info.stderr||info.stdout,1000)}); return; }
    const project=(basename(job.repositoryPath??root).toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^[^a-z0-9]+/,'')||'forgeflow').slice(0,60);
    const up=await runCommand('docker',['compose','-p',project,'-f',file,'up','-d','--wait'],root,{timeoutMs:300000,maxOutputBytes:200000,env});
    await store.event(job.id,'services.started',{composeFile:file,project,code:up.code,timedOut:up.timedOut,output:trim(`${up.stdout}\n${up.stderr}`)});
    const prepared:string[]=[];
    for(const dir of ['',...(a!.workspaces??[]).map(w=>w.path)]){
      const example=await envFilePath(root,dir,'.env.example'); if(!example) continue;
      const target=join(dir?await safePath(root,dir):root,'.env'),rel=dir?`${dir}/.env`:'.env';
      if(await lstat(target).then(()=>true,()=>false)) continue;
      if((await runCommand('git',['check-ignore','-q',rel],root,{timeoutMs:30000})).code!==0) continue;
      await copyFile(example,target); prepared.push(rel);
    }
    if(prepared.length) await store.event(job.id,'env.prepared',{paths:prepared});
    // Migrations are package scripts: Node only (toolchain scripts are build/test/lint display strings, not runnable names).
    const script=!a!.toolchain||a!.toolchain.language==='Node'?['db:migrate','migrate','db:push'].find(s=>a!.scripts[s]):undefined;
    if(script){
      const r=await runCommand(a!.packageManager,['run',script],root,{timeoutMs:config.limits.commandMs,maxOutputBytes:config.limits.maxOutputBytes,env:commandEnv(config)}).catch(e=>({code:-1,stdout:'',stderr:String(e)}));
      await store.event(job.id,'services.migrate',{script,code:r.code,output:trim(`${r.stdout}\n${r.stderr}`)});
    }
    job.servicesStarted=true;
  }catch(e){ await store.event(job.id,'services.error',{error:e instanceof Error?e.message:String(e)}); }
}
/** Sunset UI agent rules (`node_modules/@<scope>/sunset-ui/agents/llms.txt`, else llms-full.txt) from the root and each workspace dir; clipped, deduped by real path. */
export async function loadUiKnowledge(root:string,workspaceDirs:string[]):Promise<{source:string;text:string}[]> {
  const out:{source:string;text:string}[]=[],seen=new Set<string>();
  for(const dir of ['',...workspaceDirs]){
    const modules=join(root,dir,'node_modules');
    const scopes=await readdir(modules).then(list=>list.filter(n=>n.startsWith('@')),()=>[] as string[]);
    for(const scope of scopes){
      for(const name of ['llms.txt','llms-full.txt']){
        const file=join(modules,scope,'sunset-ui','agents',name);
        const real=await realpath(file).catch(()=>undefined); if(!real) continue;
        if(!seen.has(real)){ seen.add(real); out.push({source:[dir,'node_modules',scope,'sunset-ui','agents',name].filter(Boolean).join('/'),text:(await readFile(real,'utf8')).slice(0,15000)}); }
        break;
      }
    }
  }
  return out;
}
