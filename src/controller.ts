import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { JobInput, type Job, type Task } from './types.js';
import { Store } from './store.js';
import { ModelClient } from './model.js';
import { Executor } from './process.js';
import { Agents, ClarificationNeeded } from './agents.js';
import { QualityGates } from './gates.js';
import { Reporter } from './reporting.js';
import { analyzeRepository, commitTask, git, installDependencies, integrate, prepareRepository } from './repository.js';
import { nextReadyTask } from './scheduler.js';
import { errorText, now, redact } from './util.js';

export class Controller {
  readonly store:Store;readonly model:ModelClient;readonly executor:Executor;readonly agents:Agents;readonly gates:QualityGates;readonly reporter:Reporter;
  readonly jobs=new Map<string,Job>();readonly running=new Map<string,Promise<void>>();
  private heartbeats=new Map<string,()=>void>();
  constructor(readonly config:Config){
    const secrets=[config.model.keyEnv,config.reporting.keyEnv,config.controlKeyEnv].map(name=>process.env[name]).filter((v):v is string=>Boolean(v));
    this.store=new Store(config.dataDir,secrets);this.model=new ModelClient(config,this.store);this.executor=new Executor(config);
    this.agents=new Agents(config,this.store,this.model,this.executor);this.gates=new QualityGates(config,this.store,this.executor);this.reporter=new Reporter(config,this.store);
  }
  async recover():Promise<void>{
    for(const job of await this.store.list()){
      if(job.status==='running'){
        job.status='paused';job.phase='recovery';job.error='Process stopped during execution. Inspect persisted work and resume; no changes were merged automatically.';
        for(const task of job.tasks)if(task.state==='running')task.state='pending';
        await this.store.save(job);await this.store.event(job.id,'job.recovered',{status:'paused'});
      }
      this.jobs.set(job.id,job);
      if(job.status==='paused'||job.status==='queued')this.startHeartbeat(job);
    }
  }
  async create(input:unknown,options:{report?:boolean}={}):Promise<Job>{
    const parsed=JobInput.parse(input);
    if(parsed.repository.includes('://')){const url=new URL(parsed.repository);if(url.username||url.password)throw new Error('Do not put credentials in repository URLs');}
    const job:Job={id:`job-${randomUUID().slice(0,12)}`,input:parsed,status:'queued',phase:'queued',createdAt:now(),updatedAt:now(),tasks:[],revision:1,changes:[],clarifications:[],humanInterventions:0,usage:[],modelCalls:0,gates:[],commits:[],pauseRequested:false,reporting:{sent:0,failed:0}};
    this.jobs.set(job.id,job);await this.store.save(job);await this.store.event(job.id,'job.created',{repository:parsed.repository,requirement:parsed.requirement});if(options.report!==false)this.startHeartbeat(job);return job;
  }
  async get(id:string):Promise<Job>{const job=this.jobs.get(id)??await this.store.get(id);this.jobs.set(id,job);return job;}
  private startHeartbeat(job:Job):void{if(!this.heartbeats.has(job.id))this.heartbeats.set(job.id,this.reporter.start(job));}
  private stopHeartbeat(job:Job):void{this.heartbeats.get(job.id)?.();this.heartbeats.delete(job.id);}
  async phase(job:Job,phase:string):Promise<void>{job.phase=phase;await this.store.save(job);await this.store.event(job.id,'job.phase',{phase,revision:job.revision});
    // Organizer spec: report immediately on stage change, never let reporting fail the job.
    void this.reporter.heartbeat(job).catch(error=>this.store.event(job.id,'heartbeat.error',{error:errorText(error)}));}
  async pause(id:string):Promise<void>{const job=await this.get(id);if(job.status==='done'||job.phase==='integrating')throw new Error('Job cannot be paused during or after integration');job.pauseRequested=true;job.humanInterventions++;await this.store.save(job);if(!this.running.has(id))await this.pauseFor(job,[]);}
  private async pauseFor(job:Job,questions:string[]):Promise<void>{
    job.status='paused';job.phase='awaiting-input';
    for(const question of questions)if(!job.clarifications.some(q=>q.question===question&&!q.answer))job.clarifications.push({question});
    await this.store.save(job);await this.store.event(job.id,'job.paused',{questions});await this.reporter.question(job,questions);await this.reporter.heartbeat(job);
  }
  async resume(id:string,answers:Record<string,string>={}):Promise<void>{
    const job=await this.get(id);if(this.running.has(id))throw new Error('Job is already running');if(job.status==='done')throw new Error('Job is complete');
    for(const [index,answer]of Object.entries(answers)){const q=job.clarifications[Number(index)];if(!q||!answer.trim())throw new Error('Invalid clarification answer');q.answer=answer;}
    if(job.clarifications.some(q=>!q.answer))throw new Error('Answer all pending clarification questions before resuming');
    job.humanInterventions++;job.pauseRequested=false;job.status='queued';delete job.error;delete job.endedAt;
    for(const task of job.tasks)if(task.state==='failed')task.state='pending';
    await this.store.save(job);
  }
  async change(id:string,requirement:string):Promise<string>{
    if(!requirement.trim()||requirement.length>30000)throw new Error('Change request must contain 1–30,000 characters');
    const job=await this.get(id);
    if(job.status==='done'||job.phase==='integrating'||job.integratedCommit)throw new Error('Integration has started or completed; submit a new job for further changes');
    const change={id:`change-${randomUUID().slice(0,8)}`,requirement,state:'pending' as const,createdAt:now()};
    job.changes.push(change);job.humanInterventions++;await this.store.save(job);await this.store.event(job.id,'change.received',change);return change.id;
  }
  async run(id:string):Promise<void>{
    if(this.running.has(id))return this.running.get(id)!;
    if(this.running.size)throw new Error('A job is already executing; deterministic scheduler runs one job at a time');
    const promise=this.execute(id);this.running.set(id,promise);
    try{await promise;}finally{this.running.delete(id);}
  }
  private async pendingChanges(job:Job):Promise<void>{
    for(const change of job.changes.filter(c=>c.state==='pending')){
      await this.phase(job,'change-planning');await this.agents.change(job,change.requirement);change.state='applied';
      await this.store.save(job);await this.store.event(job.id,'change.applied',{changeId:change.id,revision:job.revision,tasks:job.tasks.map(t=>({id:t.id,state:t.state}))});
      const questions=job.specification!.questions.filter(q=>!job.clarifications.some(c=>c.question===q&&c.answer));
      if(questions.length)throw new ClarificationNeeded(questions.join('\n'));
    }
  }
  private repair(job:Job,evidence:string):Task{
    job.repairAttempts=(job.repairAttempts??0)+1;
    if(job.repairAttempts>this.config.limits.retries)throw new Error('Quality repair retries exhausted; no changes integrated');
    const task:Task={id:`repair-r${job.revision}-${job.repairAttempts}`,title:'Repair verification failures',instructions:`Repair implementation using the following independent evidence. Tests and validation configuration remain immutable.\n${evidence.slice(0,12000)}`,dependsOn:job.tasks.filter(t=>t.state==='completed').map(t=>t.id),criteriaIds:job.specification!.criteria.map(c=>c.id),files:[...new Set(job.tasks.flatMap(t=>t.files))],state:'pending',attempts:0};
    job.tasks.push(task);job.gates=[];delete job.verifiedHead;return task;
  }
  private async execute(id:string):Promise<void>{
    const job=await this.get(id);if(job.status==='done')return;
    job.startedAt??=now();job.deadline??=Date.now()+this.config.limits.jobMs;job.status='running';delete job.error;this.startHeartbeat(job);
    try{
      if(job.integratedCommit){
        if(await git(job.repositoryPath!,'rev-parse','HEAD')!==job.integratedCommit)throw new Error('Integrated branch changed; inspect before retrying delivery');
        if(job.input.push)await git(job.repositoryPath!,'push','origin',`HEAD:refs/heads/${job.input.baseBranch}`);
      }else{
        if(!job.capabilitiesVerified){await this.phase(job,'model-probe');await this.model.probe(job);job.capabilitiesVerified=true;await this.store.save(job);}
        await this.phase(job,'repository-analysis');await prepareRepository(job,this.config,this.store);
        job.analysis??=await analyzeRepository(job,this.config,this.store);await this.store.save(job);
        const missing=['build','test'].filter(s=>!job.analysis!.scripts[s]);
        if(missing.length)throw new ClarificationNeeded(`Repository lacks mandatory ${missing.join(', ')} scripts. Provide a repository with valid verification scripts; existing tests and manifests cannot be weakened or rewritten by the developer.`);
        if(!job.dependenciesInstalled){await this.phase(job,'dependencies');await installDependencies(job,this.config,this.store,this.executor);job.dependenciesInstalled=true;await this.store.save(job);}
        if(!job.specification){await this.phase(job,'specification');job.specification=await this.agents.specify(job);await this.store.save(job);await this.store.artifact(job.id,`specification-r${job.revision}.json`,job.specification);}
        const unanswered=job.specification.questions.filter(q=>!job.clarifications.some(c=>c.question===q&&c.answer));
        if(unanswered.length){await this.pauseFor(job,unanswered);return;}
        if(!job.tasks.length){await this.phase(job,'planning');job.tasks=await this.agents.plan(job);await this.store.save(job);await this.store.artifact(job.id,`plan-r${job.revision}.json`,job.tasks);}
        for(;;){
          if(Date.now()>=job.deadline)throw new Error('Job exceeded its execution deadline');
          if(job.pauseRequested){await this.pauseFor(job,[]);return;}
          await this.pendingChanges(job);
          const task=nextReadyTask(job.tasks);
          if(task){
            await this.phase(job,'development');task.state='running';task.attempts++;await this.store.save(job);
            try{
              await this.agents.develop(job,task);
              task.commit=await commitTask(job,task.id,this.store);task.state='completed';delete task.error;await this.store.save(job);await this.store.event(job.id,'task.completed',{taskId:task.id,commit:task.commit});
            }catch(error){
              task.error=redact(errorText(error),this.store.secrets);
              if(error instanceof ClarificationNeeded){task.state='pending';task.attempts--;throw error;}
              task.state=task.attempts<=this.config.limits.retries?'pending':'failed';await this.store.save(job);await this.store.event(job.id,'task.failed',{taskId:task.id,attempt:task.attempts,error:task.error});
              if(task.state==='failed')throw error;
            }
            continue;
          }
          if(job.tasks.some(t=>t.state==='pending'||t.state==='running'||t.state==='failed'))throw new Error('Task graph is blocked; no eligible task');
          await this.phase(job,'quality-gates');const gates=await this.gates.run(job);
          if(job.changes.some(c=>c.state==='pending'))continue;
          if(gates.some(g=>!g.passed)){this.repair(job,gates.filter(g=>!g.passed).map(g=>`${g.name}: ${g.evidence}`).join('\n'));await this.store.save(job);continue;}
          await this.phase(job,'independent-review');const start=Date.now(),review=await this.agents.review(job);
          job.gates.push({name:'independent-review',passed:review.approved,durationMs:Date.now()-start,evidence:JSON.stringify(review)});await this.store.save(job);
          if(job.changes.some(c=>c.state==='pending'))continue;
          if(!review.approved){this.repair(job,JSON.stringify(review));await this.store.save(job);continue;}
          if(job.pauseRequested){await this.pauseFor(job,[]);return;}
          // Synchronously close the change-request window before the first integration await.
          job.phase='integrating';await this.phase(job,'integrating');await integrate(job,this.store);break;
        }
      }
      job.status='done';job.phase='complete';job.endedAt=now();await this.store.save(job);await this.store.event(job.id,'job.completed',{commit:job.integratedCommit});await this.reporter.heartbeat(job);this.stopHeartbeat(job);
    }catch(error){
      if(error instanceof ClarificationNeeded){await this.pauseFor(job,[error.message]);return;}
      job.status='failed';job.phase='failed';job.error=redact(errorText(error),this.store.secrets);job.endedAt=now();await this.store.save(job);await this.store.event(job.id,'job.failed',{error:job.error});await this.reporter.heartbeat(job);this.stopHeartbeat(job);
    }
  }
  async probe():Promise<Job>{
    // The probe is a connectivity check, not a job: it must never appear on the organizer's board.
    const job=await this.create({repository:'.',requirement:'Model connection probe'},{report:false});job.status='running';job.phase='model-probe';
    try{await this.model.probe(job);job.status='paused';job.phase='probe-complete';}catch(error){job.status='failed';job.error=redact(errorText(error),this.store.secrets);}
    job.endedAt=now();await this.store.save(job);this.stopHeartbeat(job);return job;
  }
  async logPath(id:string):Promise<string>{await this.get(id);const path=join(this.store.jobDir(id),'events.jsonl');if(!existsSync(path))throw new Error('No events yet');return path;}
  close():void{for(const stop of this.heartbeats.values())stop();this.heartbeats.clear();}
}
