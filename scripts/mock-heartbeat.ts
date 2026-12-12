import { createServer } from 'node:http';
import { appendFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const port=Number(process.env.MOCK_REPORT_PORT??4311),dir=resolve('.factory','mock-reports');await mkdir(dir,{recursive:true});
const seen=new Set<string>();
let stages:string[]=[];
function floorProblems(d:Record<string,unknown>):string[]{
  const p:string[]=[];
  if(!['heartbeat','pipeline','stage_change','human_intervention','artifact','done'].includes(String(d.type)))p.push(`bad type ${String(d.type)}`);
  if(d.stages!==undefined){const s=d.stages as string[];if(!Array.isArray(s)||s.length<1||s.length>20||s.some(x=>typeof x!=='string'||x.length>30)||new Set(s).size!==s.length)p.push('bad stages');else stages=s.map(x=>x.toLowerCase());}
  if(d.stage!==undefined&&!stages.includes(String(d.stage).toLowerCase()))p.push(`stage ${String(d.stage)} not in stages`);
  if(d.status!==undefined&&!['working','blocked','waiting_on_human','done'].includes(String(d.status)))p.push(`bad status ${String(d.status)}`);
  if(typeof d.now==='string'&&d.now.length>200)p.push('now over 200 chars');
  return p;
}
const server=createServer(async(req,res)=>{
  if(req.method==='GET'&&req.url==='/health'){res.end('{"ok":true}');return;}
  if(req.method!=='POST'||!['/heartbeat','/questions','/v1/events'].includes(req.url??'')){res.writeHead(404);res.end();return;}
  try{let raw='';for await(const c of req){raw+=String(c);if(raw.length>1000000)throw new Error('Too large');}
    const data=JSON.parse(raw);
    if(req.url==='/v1/events'){
      // Mirrors the organizer's Factory Floor validation so mistakes surface before the real run.
      const problems=floorProblems(data);
      if(problems.length){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({problems}));process.stdout.write(`REJECTED ${JSON.stringify(problems)}\n`);return;}
    }const id=String(req.headers['idempotency-key']??'');
    if(!id||!seen.has(id)){await appendFile(resolve(dir,'reports.jsonl'),JSON.stringify({receivedAt:new Date().toISOString(),path:req.url,id,data})+'\n');if(id)seen.add(id);process.stdout.write(JSON.stringify(data)+'\n');}
    res.writeHead(200,{'Content-Type':'application/json'});res.end('{"accepted":true}');
  }catch{res.writeHead(400);res.end('{"error":"Invalid JSON report"}');}
});
server.listen(port,'127.0.0.1',()=>process.stdout.write(`Mock organizer endpoint: http://127.0.0.1:${port}/heartbeat (generic), http://127.0.0.1:${port}/v1/events (factory-floor)\nQuestion endpoint: http://127.0.0.1:${port}/questions\nLogs: ${dir}\n`));
