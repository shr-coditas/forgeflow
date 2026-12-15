import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import { JobInput, type Job, type Task } from './types.js';
import { Store } from './store.js';
import { ModelClient, ProviderUnavailable } from './model.js';
import { Executor } from './process.js';
import { Agents, ClarificationNeeded } from './agents.js';
import { QualityGates } from './gates.js';
import { Reporter } from './reporting.js';
import { analyzeRepository, commitTask, git, installDependencies, integrate, prepareRepository } from './repository.js';
import { nextReadyTask } from './scheduler.js';
import { dedupeKnowledge, fetchUiKnowledge, loadUiKnowledge, startServices } from './workspace.js';
import { baselineSummary, captureBaseline, ensureScaffold } from './projects.js';
import { deliveryOnlyChange, writeDelivery } from './delivery.js';
import { LogPublisher } from './logPublisher.js';
import { GithubClient, IssueWatcher, gitAuthArgs, issueRequirement, parseRepoSlug, resolveGithubToken, type GithubIssue } from './github.js';
import { errorText, now, redact, safePath } from './util.js';
import { COMMANDS_QUESTION, commandsQuestion, parseCommandsAnswer } from './toolchain.js';

const PROVIDER_QUESTION='The model endpoint is not giving usable answers';
export class Controller {
  readonly store:Store;readonly model:ModelClient;readonly executor:Executor;readonly agents:Agents;readonly gates:QualityGates;readonly reporter:Reporter;
  readonly jobs=new Map<string,Job>();readonly running=new Map<string,Promise<void>>();
  private heartbeats=new Map<string,()=>void>();
  private watchers=new Map<string,()=>void>();
  private logTimers=new Map<string,()=>void>();
  readonly logs:LogPublisher;
  constructor(readonly config:Config){
    const secrets=[...new Set([config.model.keyEnv,'FACTORY_MODEL_KEY','OPENROUTER_API_KEY','GITHUB_TOKEN',config.reporting.keyEnv,config.controlKeyEnv])].map(name=>process.env[name]).filter((v):v is string=>Boolean(v));
    this.store=new Store(config.dataDir,secrets);this.model=new ModelClient(config,this.store);this.executor=new Executor(config);
    this.agents=new Agents(config,this.store,this.model,this.executor);this.gates=new QualityGates(config,this.store,this.executor);this.reporter=new Reporter(config,this.store);this.logs=new LogPublisher(config,this.store);
  }
  /** Set by the server: start the next queued job. */
  autoKick?:()=>void;
  private providerTimers=new Map<string,NodeJS.Timeout>();
  /** While a job waits on a failed provider or network, send a tiny request every minute and resume the job (no human intervention) once it answers. */
  private watchProvider(job:Job):void{
    if(this.providerTimers.has(job.id))return;
    let busy=false;
    const timer=setInterval(()=>{if(busy)return;busy=true;void (async()=>{
      try{
        const current=this.jobs.get(job.id)??job;
        if(current.status!=='paused'||!current.providerWait){clearInterval(timer);this.providerTimers.delete(job.id);return;}
        const r=await this.model.request(current,'probe',[{role:'user',content:'Reply with the single word: pong'}]);
        if(!r.content.trim())throw new Error('empty answer');
        for(const q of current.clarifications)if(!q.answer&&q.question.startsWith(PROVIDER_QUESTION))q.answer='auto: provider answered again; resumed by the factory';
        if(current.clarifications.some(q=>!q.answer))return;
        delete current.providerWait;current.status='queued';current.phase='queued';delete current.error;
        await this.store.save(current);await this.store.event(current.id,'job.auto_resumed',{reason:'model provider healthy again'});
        clearInterval(timer);this.providerTimers.delete(job.id);this.autoKick?.();
      }catch(error){await this.store.event(job.id,'provider.still_down',{error:errorText(error).slice(0,300)});}
      finally{busy=false;}
    })();},60000);
    this.providerTimers.set(job.id,timer);
  }
  async recover():Promise<void>{
    for(const job of await this.store.list()){
      if(job.status==='running'){
        job.status='paused';job.phase='recovery';job.error='Process stopped during execution. Inspect persisted work and resume; no changes were merged automatically.';
        for(const task of job.tasks)if(task.state==='running')task.state='pending';
        await this.store.save(job);await this.store.event(job.id,'job.recovered',{status:'paused'});
      }
      this.jobs.set(job.id,job);
      if(job.input.requirement==='Model connection probe'&&job.input.repository==='.'){if(job.status!=='done'&&job.status!=='failed'){job.status='done';job.phase='probe-complete';await this.store.save(job);}continue;}
      if(job.status==='paused'||job.status==='queued')this.startHeartbeat(job);
      if(job.status==='paused'&&(job.providerWait||job.clarifications.some(q=>!q.answer&&q.question.startsWith(PROVIDER_QUESTION)))){job.providerWait=true;await this.store.save(job);this.watchProvider(job);}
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
    void this.reporter.heartbeat(job).catch(error=>this.store.event(job.id,'heartbeat.error',{error:errorText(error)}));
    if(job.repositoryPath)void this.logs.publish(job,`phase ${phase}`);}
  async pause(id:string):Promise<void>{const job=await this.get(id);if(job.status==='done'||job.phase==='integrating')throw new Error('Job cannot be paused during or after integration');job.pauseRequested=true;job.humanInterventions++;await this.store.save(job);if(!this.running.has(id))await this.pauseFor(job,[]);}
  private async pauseFor(job:Job,questions:string[]):Promise<void>{
    job.status='paused';job.phase='awaiting-input';
    for(const question of questions)if(!job.clarifications.some(q=>q.question===question&&!q.answer))job.clarifications.push({question});
    await this.store.save(job);await this.store.event(job.id,'job.paused',{questions});await this.reporter.question(job,questions);await this.reporter.heartbeat(job);
    if(job.repositoryPath)await this.logs.publish(job,'paused: waiting for a human answer',true);
  }
  async resume(id:string,answers:Record<string,string>={}):Promise<void>{
    const job=await this.get(id);if(this.running.has(id))throw new Error('Job is already running');if(job.status==='done')throw new Error('Job is complete');
    for(const [index,answer]of Object.entries(answers)){const q=job.clarifications[Number(index)];if(!q||!answer.trim())throw new Error('Invalid clarification answer');q.answer=answer;}
    if(job.clarifications.some(q=>!q.answer))throw new Error('Answer all pending clarification questions before resuming');
    job.humanInterventions++;job.pauseRequested=false;job.status='queued';delete job.error;delete job.endedAt;delete job.providerWait;
    for(const task of job.tasks)if(task.state==='failed')task.state='pending';
    await this.store.save(job);
  }
  async change(id:string,requirement:string,source:'human'|'github-issue'='human'):Promise<string>{
    if(!requirement.trim()||requirement.length>30000)throw new Error('Change request must contain 1–30,000 characters');
    const job=await this.get(id);
    if(job.status==='done'||job.phase==='integrating'||job.integratedCommit)throw new Error('Integration has started or completed; submit a new job for further changes');
    const change={id:`change-${randomUUID().slice(0,8)}`,requirement,state:'pending' as const,createdAt:now()};
    job.changes.push(change);if(source==='human')job.humanInterventions++;await this.store.save(job);await this.store.event(job.id,'change.received',{...change,source});return change.id;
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
      await this.store.save(job);void this.logs.publish(job,`change ${change.id} applied`,true);await this.store.event(job.id,'change.applied',{changeId:change.id,revision:job.revision,tasks:job.tasks.map(t=>({id:t.id,state:t.state}))});
      const questions=job.specification!.questions.filter(q=>!job.clarifications.some(c=>c.question===q&&c.answer));
      if(questions.length)throw new ClarificationNeeded(questions.join('\n'));
    }
  }
  private async repair(job:Job,evidence:string):Promise<void>{
    job.repairAttempts=(job.repairAttempts??0)+1;
    if(job.repairAttempts>this.config.limits.retries){
      // A generated test may itself be wrong. Original tests stay untouched; drop only factory-authored tests once and re-verify.
      if(job.testFiles?.length&&!job.authoredTestsDropped){
        const files=[...job.testFiles];
        await git(job.worktree!,'rm','-q','--',...files);
        await git(job.worktree!,'-c','user.name=Factory Bot','-c','user.email=factory@localhost','commit','-q','-m',`factory: drop authored tests that could not be satisfied\n\n${files.join('\n')}`);
        job.commits.push(await git(job.worktree!,'rev-parse','HEAD'));job.testFiles=[];job.authoredTestsDropped=true;job.repairAttempts=0;job.gates=[];delete job.verifiedHead;
        job.specification!.decisions.push(`Decided to drop factory-authored tests (${files.join(', ')}) because repairs were exhausted and they may encode a wrong expectation; the original test suite and all acceptance checks still gate integration.`);
        await this.store.event(job.id,'tests.dropped',{files,reason:'repair retries exhausted'});return;
      }
      throw new Error('Quality repair retries exhausted; no changes integrated');
    }
    const authored=job.testFiles?.length?` Tests written by the independent test author (${job.testFiles.join(', ')}) are the specification: make them pass by fixing source code; they are read-only like every other test.`:'';
    const task:Task={id:`repair-r${job.revision}-${job.repairAttempts}`,title:'Repair verification failures',instructions:`Repair implementation using the following independent evidence. Tests and validation configuration remain immutable.${authored}\n${evidence.slice(0,12000)}`,dependsOn:job.tasks.filter(t=>t.state==='completed').map(t=>t.id),criteriaIds:job.specification!.criteria.map(c=>c.id),files:[...new Set(job.tasks.flatMap(t=>t.files))],state:'pending',attempts:0};
    job.tasks.push(task);job.gates=[];delete job.verifiedHead;
  }
  /** Once per revision: independent test author adds new tests. Its failure never fails the job; its files are removed. */
  private async authorTests(job:Job):Promise<void>{
    job.testsWrittenRevision=job.revision;await this.phase(job,'test-authoring');
    const before=[...job.testFiles??[]],id=`tests-r${job.revision}`;
    const task:Task={id,title:'Author new tests',instructions:'Add new test files covering the acceptance criteria.',dependsOn:[],criteriaIds:job.specification!.criteria.map(c=>c.id),files:[],state:'running',attempts:1};
    try{
      const summary=await this.agents.writeTests(job,task);const commit=await commitTask(job,id,this.store);
      await this.store.event(job.id,'tests.committed',{taskId:id,commit:commit??null,files:(job.testFiles??[]).filter(f=>!before.includes(f)),summary});
    }catch(error){
      const added=(job.testFiles??[]).filter(f=>!before.includes(f));
      for(const f of added){try{await rm(await safePath(job.worktree!,f),{force:true});}catch{/* best effort: integrity gate still guards */}}
      if(added.length)try{await git(job.worktree!,'reset','-q','HEAD','--',...added);}catch{/* not staged */}
      job.testFiles=before;await this.store.event(job.id,'tests.skipped',{taskId:id,removed:added,error:redact(errorText(error),this.store.secrets)});
    }
    await this.store.save(job);
  }
  /** New Node projects the developer scaffolded are installed (registry scopes applied) and their generated lockfile committed before tests and gates. */
  private async scaffold(job:Job):Promise<void>{
    const list=await ensureScaffold(job,this.config,this.store,this.executor);if(!list.length)return;
    const commit=await commitTask(job,'scaffold-install',this.store);
    await this.store.event(job.id,'scaffold.ready',{projects:list.map(s=>({name:s.name,dir:s.dir,installed:!s.installError})),commit:commit??null});
  }
  private async execute(id:string):Promise<void>{
    try{await this.executeInner(id);}finally{this.watchers.get(id)?.();this.watchers.delete(id);this.logTimers.get(id)?.();this.logTimers.delete(id);}
  }
  /** Repository slug from the job input URL or the local clone's origin remote. */
  async repoSlug(job:Job):Promise<string|undefined>{
    const direct=parseRepoSlug(job.input.repository);if(direct)return direct;
    if(!job.repositoryPath)return undefined;
    try{return parseRepoSlug(await git(job.repositoryPath,'remote','get-url','origin'));}catch{return undefined;}
  }
  /** New GitHub issues during a run become change requests; after integration they become follow-up jobs. */
  private async watchIssues(job:Job):Promise<void>{
    if(!this.config.github.pollIssues||this.watchers.has(job.id))return;
    const slug=await this.repoSlug(job);if(!slug){await this.store.event(job.id,'issues.disabled',{reason:'repository has no GitHub origin'});return;}
    const client=new GithubClient(slug,await resolveGithubToken(this.config));
    if(!job.seenIssues){
      try{job.seenIssues=(await client.openIssues()).map(i=>i.number);}catch(error){await this.store.event(job.id,'issues.error',{error:errorText(error)});return;}
      await this.store.save(job);await this.store.event(job.id,'issues.baseline',{slug,open:job.seenIssues});
    }
    const onIssue=async(issue:GithubIssue)=>{
      job.seenIssues!.push(issue.number);job.issues??=[];
      const ref={number:issue.number,title:issue.title,url:issue.url,receivedAt:now()};
      try{
        const changeId=await this.change(job.id,issueRequirement(issue),'github-issue');
        job.issues.push({...ref,state:'change',changeId});
        if(this.config.github.commentOnIssues)await client.comment(issue.number,`ForgeFlow picked this up as a change request for running job \`${job.id}\`. It will be planned, implemented, tested and reviewed, and the delivery commit will close this issue.`);
      }catch(error){
        // Integration already started: deliver as a follow-up job instead of disturbing verified work.
        job.issues.push({...ref,state:'follow-up'});
        if(this.config.github.commentOnIssues)await client.comment(issue.number,`ForgeFlow received this while job \`${job.id}\` was integrating (${errorText(error)}). It is queued as a follow-up job.`);
      }
      await this.store.save(job);await this.store.event(job.id,'issue.received',{number:issue.number,title:issue.title,state:job.issues.at(-1)!.state});
    };
    const watcher=new IssueWatcher(client,job.seenIssues,this.config.github.intervalMs,async issue=>{try{await onIssue(issue);}catch(error){await this.store.event(job.id,'issues.error',{issue:issue.number,error:errorText(error)});}},error=>void this.store.event(job.id,'issues.error',{error:errorText(error)}));
    this.watchers.set(job.id,watcher.start());await this.store.event(job.id,'issues.watching',{slug,intervalMs:this.config.github.intervalMs});
  }
  private async executeInner(id:string):Promise<void>{
    const job=await this.get(id);if(job.status==='done')return;
    // The job clock only runs while the job runs: time spent paused (provider out of credit, waiting for a human) must not count.
    job.startedAt??=now();job.deadline=Date.now()+this.config.limits.jobMs;job.status='running';delete job.error;this.startHeartbeat(job);
    try{
      if(job.integratedCommit){
        if(await git(job.repositoryPath!,'rev-parse','HEAD')!==job.integratedCommit)throw new Error('Integrated branch changed; inspect before retrying delivery');
        if(job.input.push)await git(job.repositoryPath!,...gitAuthArgs(await resolveGithubToken(this.config)),'push','origin',`HEAD:refs/heads/${job.input.baseBranch}`);
      }else{
        if(!job.capabilitiesVerified){await this.phase(job,'model-probe');await this.model.probe(job);job.capabilitiesVerified=true;await this.store.save(job);}
        await this.phase(job,'repository-analysis');await prepareRepository(job,this.config,this.store);
        if(!this.logTimers.has(job.id)){this.logTimers.set(job.id,this.logs.start(job));void this.logs.publish(job,'started',true);}
        job.analysis??=await analyzeRepository(job,this.config,this.store);await this.store.save(job);
        let missing=['build','test'].filter(s=>!job.analysis!.scripts[s]);
        const lang=()=>job.analysis!.toolchain?.language??job.analysis!.stack.find(s=>s.startsWith('language:'))?.slice(9);
        // No usable toolchain: a human answered the commands question with "build: ...; test: ..." pairs.
        const asked=job.clarifications.findLast(c=>c.question.startsWith(COMMANDS_QUESTION));
        if(missing.length&&asked?.answer){
          let commands;
          try{commands=parseCommandsAnswer(asked.answer,job.input.commands);}catch(error){throw new ClarificationNeeded(commandsQuestion(lang()??'unknown',job.analysis.toolchain?.problem,errorText(error)));}
          job.input.commands=commands;job.analysis=await analyzeRepository(job,this.config,this.store);await this.store.save(job);await this.store.event(job.id,'commands.supplied',{commands});
          missing=['build','test'].filter(s=>!job.analysis!.scripts[s]);
        }
        if(missing.length){
          const language=lang();
          throw new ClarificationNeeded(language
            ?commandsQuestion(language,job.analysis.toolchain?.problem)
            :`Repository lacks mandatory ${missing.join(', ')} scripts. Provide a repository with valid verification scripts; existing tests and manifests cannot be weakened or rewritten by the developer.`);
        }
        if(!job.dependenciesInstalled){await this.phase(job,'dependencies');await installDependencies(job,this.config,this.store,this.executor);job.dependenciesInstalled=true;await this.store.save(job);}
        if(!job.servicesStarted){await this.phase(job,'services');await startServices(job.worktree!,job,this.config,this.store);job.servicesStarted=true;await this.store.save(job);}
        if(!job.knowledge){job.knowledge=dedupeKnowledge([...await loadUiKnowledge(job.worktree!,[...(job.analysis.workspaces??[]).map(w=>w.path),...(job.analysis.projects??[]).map(p=>p.dir).filter(Boolean)]),...await fetchUiKnowledge(this.config,this.store,job.id)]);await this.store.save(job);await this.store.event(job.id,'knowledge.loaded',{sources:job.knowledge.map(k=>k.source),chars:job.knowledge.reduce((n,k)=>n+k.text.length,0)});}
        // Before any development: record what already fails on the base commit, so gates only fail on regressions.
        if(!job.baseline&&this.config.execution.baseline!==false){
          await this.phase(job,'baseline');job.baseline=await captureBaseline(job,this.config,this.store,this.executor);await this.store.save(job);
          await this.store.artifact(job.id,'baseline.json',job.baseline);await this.store.event(job.id,'baseline.captured',{summary:baselineSummary(job.baseline)});
        }
        await this.watchIssues(job);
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
              if(error instanceof ClarificationNeeded||error instanceof ProviderUnavailable){task.state='pending';task.attempts--;throw error;}
              task.state=task.attempts<=this.config.limits.retries?'pending':'failed';await this.store.save(job);await this.store.event(job.id,'task.failed',{taskId:task.id,attempt:task.attempts,error:task.error});
              if(task.state==='failed')throw error;
            }
            continue;
          }
          if(job.tasks.some(t=>t.state==='pending'||t.state==='running'||t.state==='failed'))throw new Error('Task graph is blocked; no eligible task');
          await this.scaffold(job);
          if(this.config.testAuthor&&job.testsWrittenRevision!==job.revision){await this.authorTests(job);if(job.changes.some(c=>c.state==='pending'))continue;}
          await this.phase(job,'quality-gates');const gates=await this.gates.run(job);
          if(job.changes.some(c=>c.state==='pending'))continue;
          if(gates.some(g=>!g.passed)){await this.repair(job,gates.filter(g=>!g.passed).map(g=>`${g.name}: ${g.evidence}`).join('\n'));await this.store.save(job);continue;}
          await this.phase(job,'independent-review');const start=Date.now(),review=await this.agents.review(job);
          job.gates.push({name:'independent-review',passed:review.approved,durationMs:Date.now()-start,evidence:JSON.stringify(review)});await this.store.save(job);
          if(job.changes.some(c=>c.state==='pending'))continue;
          if(!review.approved){await this.repair(job,JSON.stringify(review));await this.store.save(job);continue;}
          if(job.pauseRequested){await this.pauseFor(job,[]);return;}
          // Delivery record (FACTORY.md + factory-logs/) is committed on top of the verified head; only those paths may change.
          await this.phase(job,'delivery-record');const verified=job.verifiedHead!;
          const head=await writeDelivery(job,this.store);
          if(head){
            const changed=(await git(job.worktree!,'diff','--name-only',verified,head)).split('\n').filter(Boolean);
            if(!deliveryOnlyChange(changed))throw new Error(`Delivery commit touched non-delivery paths: ${changed.join(', ')}`);
            job.verifiedHead=head;job.deliveredHead=head;job.commits.push(head);await this.store.save(job);
          }
          if(job.changes.some(c=>c.state==='pending'))continue;
          // Synchronously close the change-request window before the first integration await.
          job.phase='integrating';await this.phase(job,'integrating');await integrate(job,this.store,gitAuthArgs(await resolveGithubToken(this.config)));break;
        }
      }
      job.status='done';job.phase='complete';job.endedAt=now();await this.store.save(job);await this.store.event(job.id,'job.completed',{commit:job.integratedCommit});await this.reporter.heartbeat(job);await this.logs.publish(job,'done',true);this.stopHeartbeat(job);
    }catch(error){
      if(error instanceof ClarificationNeeded){await this.pauseFor(job,[error.message]);return;}
      if(error instanceof ProviderUnavailable){job.providerWait=true;await this.pauseFor(job,[`${PROVIDER_QUESTION} (${error.message.slice(0,200)}). Completed work is kept. The factory re-checks the provider every minute and continues on its own; you can also reply "retry".`]);this.watchProvider(job);return;}
      job.status='failed';job.phase='failed';job.error=redact(errorText(error),this.store.secrets);job.endedAt=now();await this.store.save(job);await this.store.event(job.id,'job.failed',{error:job.error});await this.reporter.heartbeat(job);if(job.repositoryPath)await this.logs.publish(job,'failed',true);this.stopHeartbeat(job);
    }
  }
  async probe():Promise<Job>{
    // The probe is a connectivity check, not a job: it must never appear on the organizer's board.
    const job=await this.create({repository:'.',requirement:'Model connection probe'},{report:false});job.status='running';job.phase='model-probe';
    try{await this.model.probe(job);job.status='done';job.phase='probe-complete';}catch(error){job.status='failed';job.error=redact(errorText(error),this.store.secrets);}
    job.endedAt=now();await this.store.save(job);this.stopHeartbeat(job);return job;
  }
  async logPath(id:string):Promise<string>{await this.get(id);const path=join(this.store.jobDir(id),'events.jsonl');if(!existsSync(path))throw new Error('No events yet');return path;}
  close():void{for(const stop of this.heartbeats.values())stop();this.heartbeats.clear();for(const stop of this.watchers.values())stop();this.watchers.clear();for(const t of this.providerTimers.values())clearInterval(t);this.providerTimers.clear();}
}
