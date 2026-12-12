import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { Controller } from './controller.js';
import { dashboard } from './dashboard.js';
import { errorText, redact } from './util.js';

async function body(req:IncomingMessage):Promise<unknown>{
  if(!req.headers['content-type']?.startsWith('application/json'))throw new Error('Content-Type must be application/json');
  let raw='';for await(const chunk of req){raw+=String(chunk);if(Buffer.byteLength(raw)>131072)throw new Error('Request body exceeds 128 KiB');}return JSON.parse(raw||'{}');
}
function send(res:ServerResponse,status:number,data:unknown):void{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));}
export async function startServer(controller:Controller){
  const kick=()=>{
    if(controller.running.size)return;
    const job=[...controller.jobs.values()].filter(j=>j.status==='queued').sort((a,b)=>a.createdAt.localeCompare(b.createdAt))[0];
    if(job)void controller.run(job.id).catch(e=>controller.store.event(job.id,'scheduler.error',{error:errorText(e)})).finally(kick);
  };
  controller.autoKick=kick;
  await controller.recover();
  const server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url??'/',`http://${req.headers.host??'localhost'}`);
      res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','no-referrer');
      if(url.pathname==='/'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(dashboard);return;}
      if(url.pathname==='/health'&&req.method==='GET'){send(res,200,{ok:true,service:'forgeflow',running:controller.running.size});return;}
      if(!url.pathname.startsWith('/api/')){send(res,404,{error:'Not found'});return;}
      const key=process.env[controller.config.controlKeyEnv];
      if(key){const actual=Buffer.from(req.headers.authorization??''),expected=Buffer.from(`Bearer ${key}`);if(actual.length!==expected.length||!timingSafeEqual(actual,expected)){send(res,401,{error:'Control API authentication required'});return;}}
      const origin=req.headers.origin;
      if(origin&&origin!==`http://${req.headers.host}`&&origin!==`https://${req.headers.host}`){send(res,403,{error:'Cross-origin control requests are not allowed'});return;}
      if(url.pathname==='/api/jobs'){
        if(req.method==='GET'){send(res,200,JSON.parse(redact(JSON.stringify([...controller.jobs.values()].reverse()),controller.store.secrets)));return;}
        if(req.method==='POST'){const job=await controller.create(await body(req));send(res,202,{id:job.id,status:job.status});kick();return;}
      }
      const match=/^\/api\/jobs\/([\w-]+)(?:\/(events|changes|pause|resume|report))?$/.exec(url.pathname);
      if(!match){send(res,404,{error:'Not found'});return;}
      const job=await controller.get(match[1]!);const action=match[2];
      if(!action&&req.method==='GET'){send(res,200,JSON.parse(redact(JSON.stringify(job),controller.store.secrets)));return;}
      if(action==='events'&&req.method==='GET'){
        const lines=(await readFile(await controller.logPath(job.id),'utf8')).trim().split('\n').slice(-100);
        send(res,200,lines.filter(Boolean).map(line=>JSON.parse(line)));return;
      }
      if(req.method!=='POST'){send(res,405,{error:'Method not allowed'});return;}
      const input=await body(req);
      if(action==='changes'){const c=z.object({requirement:z.string().min(1).max(30000)}).strict().parse(input);send(res,202,{id:await controller.change(job.id,c.requirement)});return;}
      if(action==='pause'){await controller.pause(job.id);send(res,202,{status:'pause-requested'});return;}
      if(action==='resume'){const c=z.object({answers:z.record(z.string(),z.string()).default({})}).strict().parse(input);await controller.resume(job.id,c.answers);send(res,202,{status:'queued'});kick();return;}
      if(action==='report'){await controller.reporter.flush(job);send(res,200,job.reporting);return;}
      send(res,404,{error:'Not found'});
    }catch(error){send(res,400,{error:redact(errorText(error),controller.store.secrets)});}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(controller.config.port,controller.config.host,()=>{server.off('error',reject);resolve();});});
  server.on('close',()=>controller.close());kick();return server;
}
