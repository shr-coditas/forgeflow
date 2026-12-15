import { z } from 'zod';
import type { Config } from './config.js';
import type { Job, Usage } from './types.js';
import { Store } from './store.js';
import { errorText, hash, now } from './util.js';

export interface Message { role:'system'|'user'|'assistant'; content:string; }
function count(value:unknown):number|null { return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null; }
export function normalizeUsage(protocol:'openai-chat'|'ollama-chat',response:Record<string,unknown>):Usage {
  if(protocol==='ollama-chat'){
    const input=count(response.prompt_eval_count),output=count(response.eval_count);
    return {input,output,total:input===null||output===null?null:input+output};
  }
  const usage=(response.usage&&typeof response.usage==='object'?response.usage:{}) as Record<string,unknown>;
  const input=count(usage.prompt_tokens), output=count(usage.completion_tokens), total=count(usage.total_tokens);
  return {input,output,total:total??(input===null||output===null?null:input+output)};
}
/** The provider is down or broken (5xx, timeouts, degenerate output): pause the job instead of failing it. */
export class ProviderUnavailable extends Error {}
/** A tiny unit repeated for the whole reply ("ferferfer…") means the serving GPU is broken, not that the prompt was wrong. */
export function degenerateOutput(text:string):boolean {
  const t=text.trim();
  return t.length>=60&&/^([\s\S]{1,12}?)\1{12,}/.test(t.slice(0,400));
}
const PROVIDER_FAULT=/HTTP (402|429|500|502|503|504)|fetch failed|ECONNRESET|ECONNREFUSED|aborted|timeout|degenerate/i;
export class ModelClient {
  /** OpenRouter says "can only afford N" when the balance is nearly spent: cap output to that for a while instead of failing. */
  private afford?:{tokens:number;until:number};
  constructor(readonly config:Config,readonly store:Store){}
  async request(job:Job,role:string,messages:Message[],schema?:Record<string,unknown>,toolProbe=false):Promise<{content:string;toolCalls:unknown;usage:Usage;truncated?:boolean}> {
    const c=this.config.model;
    const model=role==='review'?c.reviewerModel??c.model:c.model;
    if(!c.approvedOpenWeightModels.includes(model)) throw new Error('Runtime model is not explicitly approved as open-weight');
    if(job.modelCalls>=this.config.limits.maxModelCalls) throw new Error('Model call budget exhausted');
    const used=job.usage.reduce((n,u)=>n+(u.total??0),0);
    if(used>=this.config.limits.maxTokens) throw new Error('Token budget exhausted');
    if(job.deadline&&Date.now()>=job.deadline) throw new Error('Job deadline exceeded');
    const key=process.env[c.keyEnv];
    if(c.auth!=='none'&&!key) throw new Error(`Missing model credential in ${c.keyEnv}`);
    const headers:Record<string,string>={'Content-Type':'application/json'};
    if(c.auth==='bearer') headers.Authorization=`Bearer ${key}`;
    if(c.auth==='header') headers[c.authHeader]=key!;
    // Probes need a few tokens; a degenerate repetition loop must not burn the full output budget.
    if(this.afford&&Date.now()>this.afford.until)this.afford=undefined;
    const maxTokens=Math.min(role==='probe'?256:c.maxOutputTokens,this.config.limits.maxTokens-used,this.afford?.tokens??Infinity);
    const body:Record<string,unknown>={model,messages,stream:false};
    if(c.protocol==='openai-chat'){
      body.max_tokens=maxTokens; body.temperature=0;
      if(c.structuredOutput==='json-object') body.response_format={type:'json_object'};
      if(c.structuredOutput==='json-schema'&&schema) body.response_format={type:'json_schema',json_schema:{name:'factory_response',strict:true,schema}};
    }else{
      body.options={temperature:0,num_predict:maxTokens};
      if(c.structuredOutput==='json-object') body.format='json';
      if(c.structuredOutput==='json-schema'&&schema) body.format=schema;
    }
    if(c.protocol==='openai-chat'&&c.extraBody)Object.assign(body,c.extraBody);
    if(toolProbe) body.tools=[{type:'function',function:{name:'probe_echo',description:'Return the probe marker',parameters:{type:'object',properties:{marker:{type:'string'}},required:['marker'],additionalProperties:false}}}];
    job.modelCalls++; await this.store.save(job);
    const start=Date.now();
    await this.store.event(job.id,'model.request',{role,model,call:job.modelCalls,promptHash:hash(JSON.stringify(messages)),promptChars:JSON.stringify(messages).length});
    // A connectivity probe must fail fast; a hung connection should not cost the full generation timeout.
    const timeout=Math.min(role==='probe'?Math.min(60000,c.timeoutMs):c.timeoutMs,Math.max(1,(job.deadline??Infinity)-Date.now()));
    const response=await fetch(c.endpoint,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
    if(!response.ok){
      const text=(await response.text()).slice(0,1000),m=response.status===402?/can only afford (\d+)/.exec(text):null;
      if(m){this.afford={tokens:Math.max(1024,Number(m[1])-64),until:Date.now()+600000};await this.store.event(job.id,'model.output_capped',{tokens:this.afford.tokens,reason:'remaining provider credit'});}
      throw new Error(`Model HTTP ${response.status}: ${text}`);
    }
    const raw=await response.text();
    if(raw.length>this.config.limits.maxOutputBytes*4) throw new Error('Model response exceeds size limit');
    const data=JSON.parse(raw) as Record<string,unknown>;
    const usage=normalizeUsage(c.protocol,data);
    job.usage.push({...usage,role,model,at:now(),durationMs:Date.now()-start}); await this.store.save(job);
    await this.store.event(job.id,'model.response',{role,model,usage,durationMs:Date.now()-start});
    if(c.requireUsage&&usage.total===null) throw new Error('Provider did not report token usage; configure supported accounting before running');
    if(job.usage.reduce((n,u)=>n+(u.total??0),0)>this.config.limits.maxTokens) throw new Error('Provider response exhausted token budget');
    const message=c.protocol==='openai-chat'
      ? z.object({choices:z.array(z.object({message:z.object({content:z.string().nullable().optional(),tool_calls:z.unknown().optional()}).passthrough()}).passthrough()).min(1)}).parse(data).choices[0]!.message
      : z.object({message:z.object({content:z.string().optional(),tool_calls:z.unknown().optional()}).passthrough()}).parse(data).message;
    const content=message.content??'';
    // An answer cut off by the output cap is unparseable; say so, so the retry asks for a smaller step.
    const finish=c.protocol==='openai-chat'?String((data.choices as {finish_reason?:unknown}[])[0]?.finish_reason??''):'';
    const truncated=finish==='length'||(c.maxOutputTokens!==undefined&&usage.output!==null&&usage.output>=c.maxOutputTokens);
    if(truncated)await this.store.event(job.id,'model.truncated',{role,outputTokens:usage.output,finish});
    if(!content.trim()&&!message.tool_calls)throw new Error(`Model returned no answer text (output budget used: ${usage.output??'unknown'} tokens; hidden reasoning may have consumed it)`);
    if(degenerateOutput(content))throw new Error(`Model output degenerate (provider fault): ${content.slice(0,40)}…`);
    await this.store.prompt(job.id,{call:job.modelCalls,role,model,at:now(),durationMs:Date.now()-start,usage,messages,response:content,toolCalls:message.tool_calls});
    return {content,toolCalls:message.tool_calls,usage,truncated};
  }
  /**
   * normalize repairs harmless model habits (echoed keys) before strict parsing;
   * validate runs semantic checks inside the retry loop so the model sees the exact failure.
   */
  async structured<T>(job:Job,role:string,system:string,user:string,schema:z.ZodType<T>,opts:{normalize?:(raw:unknown)=>unknown;validate?:(value:T)=>Promise<void>|void}={}):Promise<T> {
    const jsonSchema=z.toJSONSchema(schema) as Record<string,unknown>;
    delete jsonSchema.$schema; // models echo it back as a data key
    const messages:Message[]=[{role:'system',content:system+'\nReturn only one JSON object matching this schema:\n'+JSON.stringify(jsonSchema)},{role:'user',content:user}];
    let failure='';let lastText='';let providerFaults=0;
    for(let attempt=0;attempt<=this.config.limits.retries;attempt++){
      try{
        const response=await this.request(job,role,messages,jsonSchema);
        if(response.truncated){lastText=response.content.slice(-300);throw new Error(`OUTPUT CUT OFF: your answer reached the ${response.usage.output} token output limit and was truncated, so it is not valid JSON. Do one smaller step: write at most ~150 lines per action (create a short file first, then add to it with replace), never a whole large file at once.`);}
        const text=lastText=response.content.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
        let raw=parseJsonLoose(text);
        if(raw&&typeof raw==='object'&&!Array.isArray(raw))delete (raw as Record<string,unknown>).$schema;
        if(opts.normalize)raw=opts.normalize(raw);
        const value=schema.parse(raw);
        if(opts.validate)await opts.validate(value);
        return value;
      }catch(error){
        failure=errorText(error); await this.store.event(job.id,'model.error',{role,attempt,error:failure.slice(0,1500),output:lastText.slice(0,1500)});lastText='';
        // A 402/429 body says "in_flight_budget_exhausted"; that is the provider's credit limit, not the factory's own budget.
        if(!/HTTP (402|429)/.test(failure)&&/budget|deadline|credential|not explicitly approved|did not report token|HTTP (401|403|404)/i.test(failure)) throw error;
        // Shared GPUs return 502/503 (or garbage) while restarting; the provider asks for a 10-20s wait.
        // Provider faults do not spend the prompt's retry budget: wait up to ~3 minutes, then pause the job for a human.
        if(PROVIDER_FAULT.test(failure)){
          providerFaults++;
          if(providerFaults>8)throw new ProviderUnavailable(`Model endpoint unavailable after ${providerFaults} attempts: ${failure.slice(0,300)}`);
          // 402/429 are credit or rate limits (OpenRouter asks for a Retry-After of about 120s): wait longer.
          const waitMs=/HTTP (402|429)/.test(failure)?60000:20000;
          await this.store.event(job.id,'model.provider_fault',{role,providerFaults,waitMs});
          await new Promise(r=>setTimeout(r,waitMs));attempt--;continue;
        }
        else if(attempt<this.config.limits.retries) messages.push({role:'user',content:`Previous response failed validation: ${failure.slice(0,1500)}. Correct it. Return valid JSON.`});
      }
    }
    throw new Error(`Model ${role} failed after at most two retries: ${failure}`);
  }
  async probe(job:Job):Promise<Record<string,unknown>> {
    const schema=z.object({ok:z.literal(true)}).strict();
    await this.structured(job,'probe','You are testing an API connection.','Return {"ok":true}.',schema);
    let toolCalling:'not-tested'|'verified'='not-tested';
    if(this.config.model.nativeTools){
      const r=await this.request(job,'probe',[{role:'user',content:'Call the probe_echo tool with marker "forgeflow". Do not answer with text.'}],undefined,true);
      const calls=z.array(z.object({function:z.object({name:z.literal('probe_echo'),arguments:z.union([z.string(),z.record(z.string(),z.unknown())])})})).min(1).parse(r.toolCalls);
      const args=calls[0]!.function.arguments;
      z.object({marker:z.literal('forgeflow')}).parse(typeof args==='string'?JSON.parse(args):args);
      toolCalling='verified';
    }
    const report={endpoint:this.config.model.endpoint,protocol:this.config.model.protocol,model:this.config.model.model,authentication:'verified',structuredOutput:this.config.model.structuredOutput,validatedJson:true,toolCalling,runnerProtocol:'validated JSON tool envelopes (native calls not required)',usageReporting:job.usage.at(-1)?.total!==null,checkedAt:now()};
    await this.store.artifact(job.id,'model-capabilities.json',report); return report;
  }
}

/** Parse a JSON object, tolerating prose or code fences around it (common with open-weight models). */
/** Escape raw control characters (literal newlines, tabs) inside JSON strings: a common open-weight model habit. */
function escapeControlInStrings(text:string):string{
  let out='',inString=false,escaped=false;
  for(const ch of text){
    if(inString){
      if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')inString=false;
      else if(ch<' '){out+=ch==='\n'?'\\n':ch==='\r'?'\\r':ch==='\t'?'\\t':'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0');continue;}
    }else if(ch==='"')inString=true;
    out+=ch;
  }
  return out;
}
export function parseJsonLoose(text:string):unknown{
  try{return JSON.parse(text);}catch{/* try repairs below */}
  if(/[\u0000-\u001f]/.test(text)){const fixed=escapeControlInStrings(text);if(fixed!==text)try{return parseJsonLooseInner(fixed);}catch{/* fall through */}}
  return parseJsonLooseInner(text);
}
function parseJsonLooseInner(text:string):unknown{
  try{return JSON.parse(text);}catch(first){
    for(let start=text.indexOf('{');start>=0;start=text.indexOf('{',start+1)){
      let depth=0,inString=false,escaped=false;
      for(let i=start;i<text.length;i++){
        const ch=text[i];
        if(inString){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')inString=false;continue;}
        if(ch==='"')inString=true;else if(ch==='{')depth++;else if(ch==='}'&&--depth===0){try{return JSON.parse(text.slice(start,i+1));}catch{break;}}
      }
    }
    // DeepSeek sometimes answers in its native tool-call markup instead of JSON: take the first invoke.
    const dsml=dsmlAction(text);if(dsml)return dsml;
    // A write whose content is raw source (unescaped quotes and real line breaks) inside the JSON string:
    // content is the last field, so take everything up to the closing quote and brace verbatim.
    const raw=/^\s*\{\s*"tool"\s*:\s*"write"\s*,\s*"path"\s*:\s*"([^"\n]+)"\s*,\s*"content"\s*:\s*"([\s\S]*)"\s*\}\s*$/.exec(text);
    if(raw&&raw[2]!.includes('\n'))return {tool:'write',path:raw[1],content:raw[2]};
    throw first;
  }
}
/** <｜DSML｜ invoke name="read"><｜DSML｜ parameter name="path" string="true">a.ts</｜DSML｜ parameter>… → {"tool":"read","path":"a.ts"}. */
export function dsmlAction(text:string):Record<string,unknown>|undefined{
  const invoke=/invoke name="([\w-]+)">([\s\S]*?)(?:<\/[^>]*invoke>|$)/.exec(text);
  if(!invoke||!/DSML/.test(text))return undefined;
  const action:Record<string,unknown>={tool:invoke[1]};
  for(const p of invoke[2]!.matchAll(/parameter name="([\w-]+)"(?: string="(true|false)")?>([\s\S]*?)<\/[^>]*parameter>/g)){
    const raw=p[3]!;action[p[1]!]=p[2]==='false'?(()=>{try{return JSON.parse(raw);}catch{return raw;}})():raw;
  }
  return action;
}
