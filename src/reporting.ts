import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import type { Job } from './types.js';
import { Store } from './store.js';
import { atomicJson, errorText, now, readJson, redact } from './util.js';
import { heartbeatEvent, pipelineEvent, stageFor, type Stage } from './factoryFloor.js';

/** Re-read one key from .env (only that key, only if the value changed). Returns true when a new value was loaded. */
function reloadKey(name:string):boolean{
  if(!existsSync('.env'))return false;
  const line=readFileSync('.env','utf8').split(/\r?\n/).find(l=>l.startsWith(`${name}=`));
  const value=line?.slice(name.length+1).trim().replace(/^(['"])(.*)\1$/,'$2');
  if(!value||value===process.env[name])return false;
  process.env[name]=value;return true;
}
interface Report { id:string; endpoint:string; body:unknown; attempts:number; createdAt:string; error?:string; }
export function renderTemplate(value:unknown,context:Record<string,unknown>):unknown {
  if(typeof value==='string'){
    const exact=/^\$\{([\w.]+)\}$/.exec(value);
    const lookup=(key:string):unknown=>key.split('.').reduce<unknown>((v,k)=>v&&typeof v==='object'?(v as Record<string,unknown>)[k]:undefined,context);
    if(exact){const result=lookup(exact[1]!);if(result===undefined) throw new Error(`Unknown report template field ${exact[1]}`);return result;}
    return value.replace(/\$\{([\w.]+)\}/g,(_,key:string)=>{const result=lookup(key);if(result===undefined) throw new Error(`Unknown report template field ${key}`);return String(result);});
  }
  if(Array.isArray(value)) return value.map(v=>renderTemplate(v,context));
  if(value&&typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,renderTemplate(v,context)]));
  return value;
}
export class Reporter {
  private queue:Promise<unknown>=Promise.resolve();
  private stages=new Map<string,Stage>();
  private pipelineSent=new Set<string>();
  constructor(readonly config:Config,readonly store:Store){}
  buildPayload(job:Job):Record<string,unknown> {
    if(job.status==='done'&&(!job.integratedCommit||!job.gates.length||job.gates.some(g=>!g.passed)||!job.gates.some(g=>g.name==='independent-review'))) throw new Error('Cannot report done without verified integration');
    if(this.config.reporting.format==='factory-floor'){
      const stage=stageFor(job.phase,this.stages.get(job.id));this.stages.set(job.id,stage);
      return heartbeatEvent(job,stage,this.config.reporting.links);
    }
    const active=job.tasks.filter(t=>t.state!=='superseded');
    const unknownCalls=job.usage.filter(u=>u.total===null).length+Math.max(0,job.modelCalls-job.usage.length);
    const payload={
      schemaVersion:1,teamId:this.config.reporting.teamId,jobId:job.id,
      status:this.config.reporting.statuses[job.status],phase:job.phase,timestamp:now(),revision:job.revision,
      tasks:{total:active.length,completed:active.filter(t=>t.state==='completed').length,failed:active.filter(t=>t.state==='failed').length,running:active.filter(t=>t.state==='running').map(t=>t.id)},
      commits:job.commits,integratedCommit:job.integratedCommit??null,
      gates:job.gates,tests:{passed:job.gates.filter(g=>g.name.startsWith('test')&&g.passed).length,failed:job.gates.filter(g=>g.name.startsWith('test')&&!g.passed).length},
      tokens:{input:job.usage.reduce((n,u)=>n+(u.input??0),0),output:job.usage.reduce((n,u)=>n+(u.output??0),0),total:job.usage.reduce((n,u)=>n+(u.total??0),0),unknownCalls,complete:unknownCalls===0},
      modelCalls:job.modelCalls,elapsedMs:job.startedAt?Date.parse(job.endedAt??now())-Date.parse(job.startedAt):0,
      humanInterventions:job.humanInterventions,questions:job.clarifications.filter(q=>!q.answer).map(q=>q.question),error:job.error??null,
    };
    return (this.config.reporting.bodyTemplate?renderTemplate(this.config.reporting.bodyTemplate,payload):payload) as Record<string,unknown>;
  }
  private async serialized<T>(action:()=>Promise<T>):Promise<T> {
    const next=this.queue.then(action,action);this.queue=next.catch(()=>{});return next;
  }
  private outboxPath(job:Job):string{return join(this.store.jobDir(job.id),'outbox.json');}
  private async outbox(job:Job):Promise<Report[]>{const p=this.outboxPath(job);return existsSync(p)?readJson<Report[]>(p):[];}
  async heartbeat(job:Job):Promise<void> {
    await this.serialized(async()=>{
      const body=this.buildPayload(job);
      await this.store.artifact(job.id,'heartbeat.json',body);
      if(!this.config.reporting.endpoint){await this.store.event(job.id,'heartbeat.local',{status:job.status});return;}
      const outbox=await this.outbox(job);
      if(this.config.reporting.format==='factory-floor'&&!this.pipelineSent.has(job.id)){
        // Stages go first so the dashboard accepts the stage named in the heartbeat.
        this.pipelineSent.add(job.id);
        outbox.push({id:randomUUID(),endpoint:this.config.reporting.endpoint,body:pipelineEvent(body.stage as Stage),attempts:0,createdAt:now()});
      }
      outbox.push({id:randomUUID(),endpoint:this.config.reporting.endpoint,body,attempts:0,createdAt:now()});
      await atomicJson(this.outboxPath(job),outbox);
      await this.flushUnlocked(job);
    });
  }
  async question(job:Job,questions:string[]):Promise<void>{
    await this.store.event(job.id,'organizer.question',{channel:'HTTP question endpoint; local control API/dashboard',questions});
    const endpoint=this.config.reporting.questionEndpoint;
    if(!endpoint) return;
    await this.serialized(async()=>{
      const outbox=await this.outbox(job);
      outbox.push({id:randomUUID(),endpoint,body:{type:'clarification',teamId:this.config.reporting.teamId,jobId:job.id,questions,timestamp:now()},attempts:0,createdAt:now()});
      await atomicJson(this.outboxPath(job),outbox);await this.flushUnlocked(job);
    });
  }
  async flush(job:Job):Promise<void>{await this.serialized(()=>this.flushUnlocked(job));}
  private async flushUnlocked(job:Job):Promise<void>{
    const outbox=await this.outbox(job);
    const pending:Report[]=[];
    for(const report of outbox){
      if(report.attempts>this.config.limits.retries){pending.push(report);continue;}
      report.attempts++;
      // Persist before sending: a crash may resend the same stable idempotency key.
      await atomicJson(this.outboxPath(job),[...pending,report,...outbox.slice(outbox.indexOf(report)+1)]);
      try{
        let result=await this.post(report.endpoint,report.id,report.body);
        // The board keeps one stage list per team. If another run with the same team token replaced it,
        // re-declare our stages once and retry, instead of losing heartbeats until the job ends.
        const body=report.body as Record<string,unknown>;
        if(!result.ok&&result.status===400&&this.config.reporting.format==='factory-floor'&&/stages/i.test(result.text)&&typeof body.stage==='string'&&body.type!=='pipeline'){
          const pipeline=await this.post(report.endpoint,randomUUID(),pipelineEvent(body.stage as Stage));
          await this.store.event(job.id,'pipeline.redeclared',{reason:redact(result.text,this.store.secrets).slice(0,300),status:pipeline.status});
          if(pipeline.ok) result=await this.post(report.endpoint,report.id,report.body);
        }
        if(!result.ok)throw new Error(`Reporting HTTP ${result.status}${result.text?`: ${result.text.slice(0,300)}`:''}`);
        job.reporting.sent++;job.reporting.lastSuccess=now();delete job.reporting.lastError;
        await this.store.event(job.id,'heartbeat.sent',{reportId:report.id,attempt:report.attempts});
      }catch(error){
        report.error=redact(errorText(error),this.store.secrets);pending.push(report);
        job.reporting.failed++;job.reporting.lastError=report.error;
        await this.store.event(job.id,'heartbeat.failed',{reportId:report.id,attempt:report.attempts,error:report.error});
      }
    }
    await atomicJson(this.outboxPath(job),pending);await this.store.save(job);
  }
  private async post(endpoint:string,id:string,payload:unknown):Promise<{ok:boolean;status:number;text:string}>{
    const headers:Record<string,string>={'Content-Type':'application/json','Idempotency-Key':id};
    const key=process.env[this.config.reporting.keyEnv];if(key)headers.Authorization=`Bearer ${key}`;
    let response=await fetch(endpoint,{method:'POST',headers,body:redact(JSON.stringify(payload),this.store.secrets),signal:AbortSignal.timeout(this.config.reporting.timeoutMs)});
    if(response.status===401&&reloadKey(this.config.reporting.keyEnv)){
      // The team token was missing or replaced in .env while the server ran: pick it up without a restart.
      await response.body?.cancel();
      const fresh=process.env[this.config.reporting.keyEnv];if(fresh){headers.Authorization=`Bearer ${fresh}`;if(!this.store.secrets.includes(fresh))this.store.secrets.push(fresh);}
      response=await fetch(endpoint,{method:'POST',headers,body:redact(JSON.stringify(payload),this.store.secrets),signal:AbortSignal.timeout(this.config.reporting.timeoutMs)});
    }
    if(response.ok){await response.body?.cancel();return {ok:true,status:response.status,text:''};}
    const text=await response.text().catch(()=>'');
    return {ok:false,status:response.status,text:redact(text,this.store.secrets).slice(0,1000)};
  }
  start(job:Job):()=>void{
    const beat=()=>{void this.heartbeat(job).catch(error=>this.store.event(job.id,'heartbeat.error',{error:errorText(error)}));};
    beat();const timer=setInterval(beat,this.config.reporting.intervalMs);timer.unref();
    return ()=>clearInterval(timer);
  }
}
