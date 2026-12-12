import { readFile } from 'node:fs/promises';
import type { Config } from './config.js';
import type { Job, GateResult } from './types.js';
import { Store } from './store.js';
import { Executor } from './process.js';
import { git, protectedIntegrity } from './repository.js';
import { errorText, safePath, scriptName } from './util.js';
import { judge, record, unitScript, verifyUnits } from './projects.js';

export function scanSecurity(diff:string):string[]{
  const findings:string[]=[];
  const rules:[string,RegExp][]=[
    ['Private key material',/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
    ['Hardcoded access token',/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{24,})\b/],
    ['Dynamic code evaluation',/\b(?:eval\s*\(|new\s+Function\s*\()/],
    ['Unsafe raw SQL',/\$queryRawUnsafe\s*\(|\$executeRawUnsafe\s*\(/],
    ['Disabled TLS verification',/rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/],
    ['Unescaped HTML insertion',/dangerouslySetInnerHTML|\.innerHTML\s*=/],
    ['Shell execution from source',/\bexec(?:Sync)?\s*\(\s*(?:`|\w)/],
  ];
  let file='';
  for(const line of diff.split('\n')){
    if(line.startsWith('+++ b/')){file=line.slice(6);continue;}
    if(!line.startsWith('+')||line.startsWith('+++'))continue;
    for(const [name,pattern]of rules)if(pattern.test(line.slice(1)))findings.push(`${file}: ${name}`);
  }
  return findings;
}
export class QualityGates {
  constructor(readonly config:Config,readonly store:Store,readonly executor:Executor){}
  async run(job:Job):Promise<GateResult[]>{
    const gates:GateResult[]=[];
    const add=async(name:string,fn:()=>Promise<{passed:boolean;evidence:string}>)=>{
      const start=Date.now();let result:{passed:boolean;evidence:string};
      try{result=await fn();}catch(error){result={passed:false,evidence:errorText(error)};}
      const gate={name,...result,durationMs:Date.now()-start};gates.push(gate);job.gates=[...gates];await this.store.save(job);await this.store.event(job.id,'gate.result',gate);
    };
    await add('protected-files',async()=>{const issues=await protectedIntegrity(job);return {passed:!issues.length,evidence:issues.join('\n')||'Original tests, manifests, lockfiles and verification configuration match baseline hashes'};});
    if(gates.some(g=>!g.passed))return gates;
    const scriptEvidence=new Map<string,{passed:boolean;evidence:string}>();
    const checkScript=async(requested:string)=>{
      const script=scriptName(requested);
      const cached=scriptEvidence.get(script);if(cached)return cached;
      // Multi-project repositories, scaffolded projects and `<project>:<verb>`: every command per project, judged against the baseline.
      const unit=unitScript(job,script);
      if(unit){
        const v=await verifyUnits(this.executor,this.config,job,unit.verb,unit.only);
        await this.store.event(job.id,'gate.command',{script,code:v.result.code,durationMs:v.result.durationMs,evidence:v.evidence.slice(0,6000)});
        const result={passed:v.passed,evidence:v.evidence};scriptEvidence.set(script,result);return result;
      }
      if(!job.analysis!.scripts[script])return {passed:false,evidence:`Mandatory script ${script} is missing`};
      const tc=job.analysis!.toolchain;
      const r=await this.executor.script(job.worktree!,job.analysis!.packageManager,script,job.analysis);
      await this.store.event(job.id,'gate.command',{script,...r});
      const output=`${r.stdout}\n${r.stderr}`;
      const emptyTests=script.startsWith('test')&&/(?:# tests 0\b|No tests found|0 passing\b|Tests\s+0\b)/i.test(output);
      // Toolchain exit codes that mean "no tests collected" (pytest 5) pass, with that stated in the evidence.
      const accepted=r.code!==0&&!r.timedOut&&!r.outputLimited&&(tc?.okExitCodes?.[script]??[]).includes(r.code);
      const notes=(tc?.notes??[]).filter(n=>n.startsWith(`${script}:`)).map(n=>`; note: ${n.slice(script.length+1).trim()}`).join('');
      // Failing on the base commit too: only new failures count (pre-existing ones are listed, not attributed to the job).
      const base=job.baseline?.entries[script],verdict=r.code!==0&&!accepted&&base&&!base.ok?judge(record(script,'',script.startsWith('test')?'test':script,script,r,tc?.okExitCodes?.[script]),base):undefined;
      const result={passed:(r.code===0||accepted||Boolean(verdict?.passed))&&!emptyTests,evidence:`exit=${r.code}; timeout=${r.timedOut}; outputLimited=${r.outputLimited}${emptyTests?'; no tests executed':''}${accepted?`; exit ${r.code} means no tests were collected (${tc!.testFramework??tc!.language}); counted as pass`:''}${notes}${verdict?`; baseline: ${verdict.text}`:''}\n${output.slice(-14000)}`};
      scriptEvidence.set(script,result);return result;
    };
    for(const script of ['build','test'])await add(script,()=>checkScript(script));
    await add('lint',async()=>job.analysis!.scripts.lint?checkScript('lint'):{passed:true,evidence:'No lint script in the baseline repository; gate not applicable'});
    if(job.analysis!.scripts.typecheck&&this.config.execution.allowedScripts.includes('typecheck'))await add('typecheck',()=>checkScript('typecheck'));
    let acceptancePassed=true;
    for(const criterion of job.specification!.criteria){
      await add(`acceptance:${criterion.id}`,async()=>{
        const evidence:string[]=[];let passed=true;
        for(const check of criterion.checks){
          if(check.kind==='script'){
            const r=await checkScript(check.script);passed&&=r.passed;evidence.push(`${check.script}: ${r.evidence}`);
          }else{
            const content=await readFile(await safePath(job.worktree!,check.path),'utf8');
            const contains=content.includes(check.text),ok=check.kind==='file_contains'?contains:!contains;
            passed&&=ok;evidence.push(`${check.kind} ${check.path}: ${ok?'pass':'fail'}`);
          }
        }
        return {passed,evidence:evidence.join('\n')};
      });
      acceptancePassed&&=gates.at(-1)!.passed;
    }
    await add('acceptance',async()=>({passed:acceptancePassed&&job.specification!.criteria.length>0,evidence:`${job.specification!.criteria.length} criteria evaluated by deterministic checks; source assertions supplement behavior tests`}));
    await add('security',async()=>{const issues=scanSecurity(await git(job.worktree!,'diff','--no-ext-diff','--unified=0',job.baseHead!,'HEAD'));return {passed:issues.length===0,evidence:issues.join('\n')||'No high-risk additions detected by static rules; independent security review also required'};});
    await add('clean-worktree',async()=>{const status=await git(job.worktree!,'status','--porcelain');const integrity=await protectedIntegrity(job);return {passed:!status&&!integrity.length,evidence:[status,...integrity].filter(Boolean).join('\n')||'Validation left the committed worktree clean and protected files unchanged'};});
    if(gates.every(g=>g.passed))job.verifiedHead=await git(job.worktree!,'rev-parse','HEAD');else delete job.verifiedHead;
    job.gates=gates;await this.store.save(job);await this.store.artifact(job.id,`gates-r${job.revision}.json`,gates);return gates;
  }
}
