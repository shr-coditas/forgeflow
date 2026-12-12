import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';

export interface CommandResult { code:number; stdout:string; stderr:string; durationMs:number; timedOut:boolean; outputLimited:boolean; }
export interface CommandOptions { timeoutMs?:number; maxOutputBytes?:number; env?:NodeJS.ProcessEnv; onKill?:()=>void; }
export function cleanEnv(extra:NodeJS.ProcessEnv={}):NodeJS.ProcessEnv {
  const env:NodeJS.ProcessEnv={};
  for(const name of ['PATH','Path','SystemRoot','WINDIR','COMSPEC','ComSpec','PATHEXT','HOME','USERPROFILE','TEMP','TMP','TMPDIR','APPDATA','LOCALAPPDATA','PROGRAMFILES']) if(process.env[name]) env[name]=process.env[name];
  return {...env,CI:'true',NO_COLOR:'1',GIT_TERMINAL_PROMPT:'0',...extra};
}
/** Environment for repository commands: the allowlist plus config.execution.passEnv names (values from process.env) and COREPACK_HOME. */
export function commandEnv(config:Config):NodeJS.ProcessEnv {
  const extra:NodeJS.ProcessEnv={COREPACK_ENABLE_DOWNLOAD_PROMPT:'0'};
  for(const name of [...config.execution.passEnv,'COREPACK_HOME']) if(process.env[name]!==undefined) extra[name]=process.env[name];
  return cleanEnv(extra);
}
let pnpmProbe:Promise<boolean>|undefined;
/** Whether a `pnpm` executable is on PATH (cached); otherwise pnpm runs as `corepack pnpm`. */
export function pnpmAvailable():Promise<boolean> {
  return pnpmProbe??=(process.platform==='win32'?spawnCommand(process.env.ComSpec??'cmd.exe',['/d','/s','/c','pnpm.cmd --version'],process.cwd(),{timeoutMs:30000}):spawnCommand('pnpm',['--version'],process.cwd(),{timeoutMs:30000})).then(r=>r.code===0,()=>false);
}
export async function runCommand(file:string,args:string[],cwd:string,options:CommandOptions={}):Promise<CommandResult> {
  if(file==='pnpm'&&!await pnpmAvailable()){file='corepack';args=['pnpm',...args];}
  if(file==='npm'&&process.platform==='win32'){
    const cli=[process.env.npm_execpath,join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js')].find(p=>p&&/npm-cli\.js$/.test(p)&&existsSync(p));
    if(!cli) throw new Error('Cannot locate npm-cli.js; start the factory with npm start');
    file=process.execPath; args=[cli,...args];
  }else if((file==='pnpm'||file==='yarn'||file==='corepack')&&process.platform==='win32'){
    if(args.some(a=>!/^[-\w:./=]+$/.test(a))) throw new Error('Unsafe package manager argument');
    args=['/d','/s','/c',`${file}.cmd ${args.join(' ')}`]; file=process.env.ComSpec??'cmd.exe';
  }
  return spawnCommand(file,args,cwd,options);
}
function spawnCommand(file:string,args:string[],cwd:string,options:CommandOptions):Promise<CommandResult> {
  return new Promise((resolve,reject)=>{
    const start=Date.now(),max=options.maxOutputBytes??100000;
    const child=spawn(file,args,{cwd,env:options.env??cleanEnv(),shell:false,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',timedOut=false,outputLimited=false,killed=false,bytes=0;
    const kill=()=>{
      if(killed) return; killed=true; options.onKill?.();
      if(process.platform==='win32'&&child.pid){
        const killer=spawn('taskkill',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'});
        killer.on('error',()=>child.kill('SIGKILL'));killer.on('close',code=>{if(code!==0)child.kill('SIGKILL');});
        const fallback=setTimeout(()=>child.kill('SIGKILL'),1000);fallback.unref();child.once('close',()=>clearTimeout(fallback));
      }
      else {try{if(child.pid) process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}}
    };
    const capture=(chunk:Buffer,stream:'stdout'|'stderr')=>{
      const allowed=Math.max(0,max-bytes); bytes+=chunk.length;
      const text=chunk.subarray(0,allowed).toString();
      if(stream==='stdout') stdout+=text; else stderr+=text;
      if(bytes>max){outputLimited=true;kill();}
    };
    child.stdout.on('data',(c:Buffer)=>capture(c,'stdout')); child.stderr.on('data',(c:Buffer)=>capture(c,'stderr'));
    const timer=setTimeout(()=>{timedOut=true;kill();},options.timeoutMs??120000);
    child.on('error',e=>{clearTimeout(timer);reject(e);});
    child.on('close',code=>{clearTimeout(timer);resolve({code:timedOut||outputLimited?-1:code??-1,stdout,stderr,durationMs:Date.now()-start,timedOut,outputLimited});});
  });
}
export class Executor {
  constructor(readonly config:Config){}
  async run(worktree:string,program:string,args:string[],install=false):Promise<CommandResult> {
    const opts:CommandOptions={timeoutMs:this.config.limits.commandMs,maxOutputBytes:this.config.limits.maxOutputBytes,env:commandEnv(this.config)};
    if(this.config.execution.mode==='host') return runCommand(program,args,worktree,opts);
    const name=`forgeflow-${randomUUID()}`;
    const c=this.config.execution;
    opts.onKill=()=>{spawn('docker',['rm','-f',name],{stdio:'ignore',windowsHide:true}).on('error',()=>{});};
    const dockerArgs=['run','--rm','--name',name,'--memory',c.memory,'--cpus',String(c.cpus),'--pids-limit','128','--cap-drop','ALL','--security-opt','no-new-privileges','--mount',`type=bind,source=${worktree},target=/workspace`,'--workdir','/workspace','--env','CI=true','--env','NO_COLOR=1'];
    // Names only: docker copies each value from its own (filtered) environment, so values never appear in argv.
    for(const name of c.passEnv) if(process.env[name]!==undefined) dockerArgs.push('--env',name);
    if(!install&&!c.networkDuringChecks) dockerArgs.push('--network','none');
    // pnpm runs through corepack in the image; a shared volume keeps the downloaded pnpm for offline check runs.
    if(program==='pnpm'){dockerArgs.push('--mount','type=volume,source=forgeflow-corepack,target=/corepack','--env','COREPACK_HOME=/corepack','--env','COREPACK_ENABLE_DOWNLOAD_PROMPT=0');program='corepack';args=['pnpm',...args];}
    dockerArgs.push(c.image,program,...args);
    return runCommand('docker',dockerArgs,worktree,opts);
  }
  async script(worktree:string,manager:string,name:string):Promise<CommandResult> {
    if(!/^[\w:-]+$/.test(name)||!this.config.execution.allowedScripts.includes(name)) throw new Error(`Script is not allowed: ${name}`);
    return this.run(worktree,manager,['run',name]);
  }
}
