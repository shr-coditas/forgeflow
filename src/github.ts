import type { Config } from './config.js';
import { runCommand, cleanEnv } from './process.js';
import { redact } from './util.js';

export interface GithubIssue { number:number; title:string; body:string; url:string; createdAt:string; labels:string[]; }
/** Anything that can list open issues (GithubClient, or a fake in tests). */
export interface IssueSource { openIssues():Promise<GithubIssue[]>; }

const API='https://api.github.com';
/** "o/r" from https://github.com/o/r(.git), git@github.com:o/r.git, https://user:token@github.com/o/r.git, ssh://git@github.com/o/r. */
export function parseRepoSlug(urlOrRemote:string):string|undefined {
  const m=/^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(urlOrRemote.trim());
  return m&&m[1]!=='.'&&m[1]!=='..'&&m[2]!=='.'&&m[2]!=='..'?`${m[1]}/${m[2]}`:undefined;
}
/** Token from config.github.tokenEnv, GH_TOKEN, or `gh auth token`. Never logged. */
export async function resolveGithubToken(config:Config):Promise<string|undefined> {
  const env=process.env[config.github.tokenEnv]?.trim()||process.env.GH_TOKEN?.trim();
  if(env) return env;
  try{
    const r=await runCommand('gh',['auth','token'],process.cwd(),{timeoutMs:10000,maxOutputBytes:10000,env:cleanEnv({GH_PROMPT_DISABLED:'1'})});
    const t=r.stdout.trim();
    return r.code===0&&/^[\w.-]+$/.test(t)?t:undefined;
  }catch{return undefined;}
}
/** Extra `git -c` args so the token travels as a header, never in .git/config or remote URLs. */
export function gitAuthArgs(token?:string):string[] {
  return token?['-c',`http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]:[];
}

export class GithubClient implements IssueSource {
  constructor(readonly slug:string,private readonly token:string|undefined,readonly timeoutMs=10000){
    if(!/^[\w.-]+\/[\w.-]+$/.test(slug)||slug.split('/').some(part=>part==='.'||part==='..')) throw new Error(`Invalid GitHub repository slug: ${slug}`);
  }
  private async request(url:string,init:{method?:string;body?:unknown}={}):Promise<Response> {
    const headers:Record<string,string>={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'forgeflow-factory'};
    if(this.token) headers.Authorization=`Bearer ${this.token}`;
    if(init.body!==undefined) headers['Content-Type']='application/json';
    let res:Response;
    try{ res=await fetch(url,{method:init.method??'GET',headers,body:init.body===undefined?undefined:JSON.stringify(init.body),signal:AbortSignal.timeout(this.timeoutMs)}); }
    catch(e){ throw new Error(this.clean(`GitHub request failed: ${e instanceof Error?e.message:String(e)}`)); }
    if(!res.ok){
      const text=await res.text().catch(()=>'');
      throw new Error(this.clean(`GitHub ${init.method??'GET'} ${new URL(url).pathname} failed: HTTP ${res.status} ${text.slice(0,300)}`));
    }
    return res;
  }
  private clean(text:string):string { return redact(text,this.token?[this.token]:[]); }
  async openIssues():Promise<GithubIssue[]> {
    const out:GithubIssue[]=[];
    let url:string|undefined=`${API}/repos/${this.slug}/issues?state=open&per_page=100&sort=created&direction=asc`;
    for(let page=0;url&&page<3;page++){
      const res:Response=await this.request(url);
      const items=await res.json() as unknown;
      if(!Array.isArray(items)) throw new Error('GitHub issues response is not an array');
      for(const i of items as Record<string,unknown>[]){
        if(!i||typeof i.number!=='number'||i.pull_request) continue;
        out.push({number:i.number,title:String(i.title??''),body:typeof i.body==='string'?i.body:'',url:String(i.html_url??''),createdAt:String(i.created_at??''),
          labels:Array.isArray(i.labels)?i.labels.map(l=>typeof l==='string'?l:String((l as {name?:unknown})?.name??'')).filter(Boolean):[]});
      }
      const next:string|undefined=/<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link')??'')?.[1];
      url=next&&next.startsWith(`${API}/`)?next:undefined; // never send the token anywhere but api.github.com
    }
    return out.sort((a,b)=>a.number-b.number);
  }
  async comment(number:number,body:string):Promise<boolean> {
    try{ await this.request(`${API}/repos/${this.slug}/issues/${number}/comments`,{method:'POST',body:{body:body.slice(0,60000)}}); return true; }
    catch{ return false; }
  }
}

export function issueRequirement(issue:Pick<GithubIssue,'number'|'title'|'body'>):string {
  const body=issue.body.length>20000?`${issue.body.slice(0,20000)}\n[...truncated]`:issue.body;
  return `GitHub issue #${issue.number}: ${issue.title}\n\n${body.trim()}\n\nClose #${issue.number} when delivered.`;
}

export class IssueWatcher {
  private readonly known:Set<number>; private polling=false;
  constructor(private readonly client:IssueSource,seen:Iterable<number>,readonly intervalMs:number,
    private readonly onIssue:(issue:GithubIssue)=>Promise<void>,private readonly onError:(e:unknown)=>void){ this.known=new Set(seen); }
  get seen():number[] { return [...this.known].sort((a,b)=>a-b); }
  /** Polls on an interval (unref'd, never overlapping). Returns a stop function. */
  start():()=>void {
    const timer=setInterval(()=>{ if(!this.polling) this.pollOnce().catch(this.onError); },this.intervalMs); timer.unref();
    return ()=>clearInterval(timer);
  }
  /** Fetches open issues and hands each unseen one to onIssue in ascending order; returns how many were handled. */
  async pollOnce():Promise<number> {
    if(this.polling) return 0;
    this.polling=true;
    try{
      const fresh=(await this.client.openIssues()).filter(i=>!this.known.has(i.number)).sort((a,b)=>a.number-b.number);
      let count=0;
      for(const issue of fresh){ await this.onIssue(issue); this.known.add(issue.number); count++; }
      return count;
    }finally{ this.polling=false; }
  }
}
