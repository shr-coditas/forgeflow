import { appendFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Job } from './types.js';
import { Id } from './types.js';
import { atomicJson, now, readJson, redact } from './util.js';

export class Store {
  constructor(readonly root: string, readonly secrets: string[] = []) {}
  jobDir(id: string): string { Id.parse(id); return join(this.root, 'jobs', id); }
  async save(job: Job): Promise<void> { job.updatedAt=now(); await atomicJson(join(this.jobDir(job.id),'state.json'), job); }
  async get(id: string): Promise<Job> { return readJson<Job>(join(this.jobDir(id),'state.json')); }
  async list(): Promise<Job[]> {
    await mkdir(join(this.root,'jobs'),{recursive:true});
    const ids=await readdir(join(this.root,'jobs'));
    return Promise.all(ids.filter(id=>Id.safeParse(id).success).map(id=>this.get(id)));
  }
  async event(jobId: string, type: string, details: unknown): Promise<void> {
    const dir=this.jobDir(jobId); await mkdir(dir,{recursive:true});
    const line=redact(JSON.stringify({at:now(),jobId,type,details}),this.secrets);
    await appendFile(join(dir,'events.jsonl'),`${line}\n`,{mode:0o600});
    process.stdout.write(`${line}\n`);
  }
  /** Full prompt/response transcript for the delivery record; redacted, never echoed to stdout. */
  async prompt(jobId: string, record: unknown): Promise<void> {
    const dir=this.jobDir(jobId); await mkdir(dir,{recursive:true});
    await appendFile(join(dir,'prompts.jsonl'),`${redact(JSON.stringify(record),this.secrets)}\n`,{mode:0o600});
  }
  async artifact(jobId: string,name: string,value: unknown): Promise<void> {
    if (!/^[a-z0-9_.-]+$/i.test(name)) throw new Error('Invalid artifact name');
    await atomicJson(join(this.jobDir(jobId),name),JSON.parse(redact(JSON.stringify(value),this.secrets)));
  }
}
