#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { Controller } from './controller.js';
import type { Job } from './types.js';
import { startServer } from './server.js';
import { errorText } from './util.js';

const help=`Forgeflow — independent autonomous software factory

Usage: npm start -- <command> [arguments] [--config factory.config.json]

  serve                     Start control API and dashboard
  probe                     Verify model authentication, protocol and capabilities
  run <job.json> [--watch]  Execute one job in the foreground; --watch keeps polling GitHub
                            and runs each new issue (or late follow-up) as its own job
  status <job-id>           Read persisted job state
  change <job-id> <text>    Queue a change through the running control API
  pause <job-id>            Request pause through the running control API
  resume <job-id> [answers.json]  Resume through the running control API
  report <job-id>           Retry pending reports (at most two retries each)
  floor-check               Send stages + one heartbeat to Factory Floor (never sends done)

Use --config to select an alternate configuration file. Credentials are read
only from the environment (a local .env file is loaded if present; it is git-ignored).
`;
/** Watch mode: issues that arrived after integration, and any later new issues, each become a fresh job. */
async function watchFollowUps(controller:Controller,input:Record<string,unknown>,first:Job):Promise<void>{
  const {GithubClient,IssueWatcher,issueRequirement,resolveGithubToken}=await import('./github.js');
  const slug=await controller.repoSlug(first);if(!slug){process.stderr.write('watch: repository has no GitHub origin\n');return;}
  const client=new GithubClient(slug,await resolveGithubToken(controller.config));
  const queue:{number:number;requirement:string}[]=[];
  const seen=new Set<number>(first.seenIssues??[]);
  for(const issue of first.issues??[])if(issue.state==='follow-up'){const full=(await client.openIssues()).find(i=>i.number===issue.number);if(full)queue.push({number:full.number,requirement:issueRequirement(full)});}
  const watcher=new IssueWatcher(client,seen,controller.config.github.intervalMs,async issue=>{queue.push({number:issue.number,requirement:issueRequirement(issue)});},error=>process.stderr.write(`watch: ${errorText(error)}\n`));
  const stop=watcher.start();let stopping=false;process.once('SIGINT',()=>{stopping=true;stop();});
  process.stdout.write(`watching ${slug} for new issues every ${controller.config.github.intervalMs/1000}s (Ctrl+C to stop)\n`);
  while(!stopping){
    const next=queue.shift();
    if(!next){await new Promise(r=>setTimeout(r,2000));continue;}
    const job=await controller.create({...input,requirement:next.requirement,acceptance:[]});
    job.seenIssues=watcher.seen;job.issues=[{number:next.number,title:next.requirement.split('\n')[0]!.slice(0,200),url:`https://github.com/${slug}/issues/${next.number}`,state:'initial',receivedAt:new Date().toISOString()}];
    await controller.store.save(job);await controller.run(job.id);
    process.stdout.write(JSON.stringify({id:job.id,issue:next.number,status:job.status,commit:job.integratedCommit,error:job.error})+'\n');
  }
}
async function main():Promise<void>{
  if(existsSync('.env'))process.loadEnvFile('.env');
  const args=process.argv.slice(2);let configPath='factory.config.json';const flag=args.indexOf('--config');if(flag>=0){configPath=args[flag+1]??configPath;args.splice(flag,2);}
  const command=args[0];if(!command||command==='help'||command==='--help'){process.stdout.write(help);return;}
  const config=await loadConfig(configPath),controller=new Controller(config);
  if(command==='serve'){
    const server=await startServer(controller);const address=server.address();process.stdout.write(`Factory dashboard: http://${config.host}:${typeof address==='object'&&address?address.port:config.port}\n`);
    const shutdown=()=>{for(const job of controller.jobs.values())if(job.status==='running')job.pauseRequested=true;server.close();controller.close();};
    process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);return;
  }
  try{
    if(command==='probe'){const job=await controller.probe();process.stdout.write(JSON.stringify({id:job.id,status:job.status,phase:job.phase,error:job.error},null,2)+'\n');if(job.status==='failed')process.exitCode=1;return;}
    if(command==='run'){
      if(!args[1])throw new Error('Provide a job JSON file');
      const input=JSON.parse(await readFile(args[1],'utf8')) as Record<string,unknown>;
      const job=await controller.create(input);await controller.run(job.id);
      process.stdout.write(JSON.stringify({id:job.id,status:job.status,commit:job.integratedCommit,error:job.error},null,2)+'\n');if(job.status!=='done')process.exitCode=1;
      if(args.includes('--watch'))await watchFollowUps(controller,input,job);
      return;
    }
    if(command==='floor-check'){
      const {endpoint,keyEnv}=config.reporting;if(!endpoint)throw new Error('reporting.endpoint is not configured');
      const send=async(body:unknown)=>{const r=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${process.env[keyEnv]??''}`},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});process.stdout.write(`${r.status} ${await r.text()}\n`);if(!r.ok)process.exitCode=1;};
      const {pipelineEvent}=await import('./factoryFloor.js');
      await send(pipelineEvent('probe'));
      await send({type:'heartbeat',stage:'probe',status:'working',now:'Factory online: connectivity check before the reveal'});return;
    }
    if(!args[1])throw new Error('Provide a job ID');
    if(command==='status'){process.stdout.write(JSON.stringify(await controller.get(args[1]),null,2)+'\n');return;}
    if(command==='report'){await controller.reporter.flush(await controller.get(args[1]));return;}
    if(['change','pause','resume'].includes(command)){
      const action=command==='change'?'changes':command;
      const body=command==='change'?{requirement:args.slice(2).join(' ')}:command==='resume'?{answers:args[2]?JSON.parse(await readFile(args[2],'utf8')):{}}:{};
      const headers:Record<string,string>={'Content-Type':'application/json'};const key=process.env[config.controlKeyEnv];if(key)headers.Authorization=`Bearer ${key}`;
      const response=await fetch(`http://${config.host}:${config.port}/api/jobs/${encodeURIComponent(args[1])}/${action}`,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
      const result=await response.text();if(!response.ok)throw new Error(result);process.stdout.write(result+'\n');return;
    }
    throw new Error(`Unknown command ${command}`);
  }finally{controller.close();}
}
main().catch(error=>{process.stderr.write(`Factory error: ${errorText(error)}\n`);process.exitCode=1;});
