import { createServer } from 'node:http';
import { appendFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const port=Number(process.env.MOCK_REPORT_PORT??4311),dir=resolve('.factory','mock-reports');await mkdir(dir,{recursive:true});
const seen=new Set<string>();
const server=createServer(async(req,res)=>{
  if(req.method==='GET'&&req.url==='/health'){res.end('{"ok":true}');return;}
  if(req.method!=='POST'||!['/heartbeat','/questions'].includes(req.url??'')){res.writeHead(404);res.end();return;}
  try{let raw='';for await(const c of req){raw+=String(c);if(raw.length>1000000)throw new Error('Too large');}
    const data=JSON.parse(raw);const id=String(req.headers['idempotency-key']??'');
    if(!id||!seen.has(id)){await appendFile(resolve(dir,'reports.jsonl'),JSON.stringify({receivedAt:new Date().toISOString(),path:req.url,id,data})+'\n');if(id)seen.add(id);process.stdout.write(JSON.stringify(data)+'\n');}
    res.writeHead(200,{'Content-Type':'application/json'});res.end('{"accepted":true}');
  }catch{res.writeHead(400);res.end('{"error":"Invalid JSON report"}');}
});
server.listen(port,'127.0.0.1',()=>process.stdout.write(`Mock organizer endpoint: http://127.0.0.1:${port}/heartbeat\nQuestion endpoint: http://127.0.0.1:${port}/questions\nLogs: ${dir}\n`));
