'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHmac, randomBytes} = require('node:crypto');
const {atomicWrite} = require('./session-buffer.cjs');
const {scopeOf} = require('./scoped-state.cjs');

const maxBytes = 768 * 1024;
const maxAge = 7 * 86400000;
const stages = new Set(['received','queue','judgment','context','ledger','reserve','submit','generation','fetch','recovery','delivery','ack','turn','runtime','decision']);
const statuses = new Set(['ok','pending','timeout','empty','too_large','missing','denied','unsupported','error','invalid','degraded',
  'silent','skipped','unverified','accepted','not_sent','unknown','recovered','exhausted','busy','expired']);
const reasons = new Set(['IM_OUTPUT_UNAVAILABLE','IM_OUTPUT_MISSING','IM_OUTPUT_INVALID','IM_RUN_FAILED','IM_RUN_CANCELLED','IM_RUN_EXPIRED',
  'IM_RUN_REJECTED','IM_RUN_CHANGED','IM_BINDING_CHANGED','IM_SCOPE_EXPIRED','IM_SESSION_CHANGED','PERMISSION_DENIED','ROUTE_UNAVAILABLE',
  'REMOTE_ROUTE_UNSUPPORTED','ONESHOT_ROUTE_UNSUPPORTED','ROUTE_MISMATCH','RESPONSE_TOO_LARGE','PAYLOAD_TOO_LARGE','TIMEOUT','NOT_FOUND',
  'NO_CANDIDATE','BAD_MODEL_OUTPUT','RATE_LIMITED','INVALID_PARAMS','CANCELLED','JUDGE_FAILED',
  'PROGRESS_UNAVAILABLE','TASK_NOT_FOUND','TASK_RECOVERING','UNSUPPORTED_OPERATION','OUTPUT_EMPTY','JUDGE_BUSY','INPUT_INCOMPLETE',
  'MEDIA_DECODER','LIFE_ORGANIZE','HOST_NOT_READY','ONEBOT_LATE_ACK','ORDER_CHANGED','RECOVERY_LIMIT','RECOVERY_INTERRUPTED','DELIVERY_UNKNOWN','ONEBOT_TIMEOUT','NOT_SENT','UNCLASSIFIED']);
const durations = ['inbound','queue','judgment','context','generation','fetch','recovery','delivery'];
const errorMessages={
  INVALID_REQUEST:'宿主拒绝请求参数。',
  INVALID_INPUT:'插件数据校验未通过。',
  REVISION_CONFLICT:'账本版本已经变化，此次提交未写入。',
  LEDGER_TOO_LARGE:'账本超过持久化容量，此次提交未写入。',
  LEDGER_TRANSFER_INVALID:'账本分块完整性校验未通过。',
  LEDGER_TRANSFER_EXPIRED:'账本分块已过期或工作进程已重启。',
  LEDGER_TRANSFER_FAILED:'账本分块传输未完成，未提交。',
  LEDGER_TRANSFER_BUSY:'账本分块传输繁忙。',
  LEDGER_OUTCOME_UNKNOWN:'账本写入结果未确认，请先核对持久记录。',
  IM_RUN_MISSING:'宿主未返回正式运行编号。',
  UNCLASSIFIED:'当前阶段发生异常，未取得可公开的分类。',
};
for(const code of Object.keys(errorMessages))reasons.add(code);
const relativeFrame=/^(?:main\.js|lib\/(?:companion-ledger|host-im)\.cjs):[1-9]\d{0,5}:[1-9]\d{0,5}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const digest = /^[a-f0-9]{20}$/u;
const bounded = (value,max) => Number.isSafeInteger(value) && value>=0 && value<=max ? value : null;
const knownProvider = /^(?:anthropic|openai|google|gemini|deepseek|qwen|alibaba|mistral|meta|zhipu|moonshot|xai|xd|cindy|azure|ollama|openrouter|doubao|siliconflow|amazon|groq)$/iu;
const knownModel = /^(?:(?:openai|anthropic|google|deepseek|qwen|mistralai|meta-llama|x-ai|minimax|z-ai|moonshotai)\/)?(?:gpt|o[134]|claude|gemini|deepseek|qwen|llama|mistral|grok|glm|kimi|doubao|minimax|command|phi|gemma)(?:[-._][a-z0-9]{1,16}){0,8}$/iu;
const alerts = new Set(['timeout','too_large','missing','denied','error','invalid','degraded','not_sent','unknown','exhausted','busy','expired']);

function createTurnDiagnostics(root,{now=Date.now,byteLimit=maxBytes,rowLimit=1600}={}) {
  const file=path.join(root,'turn-diagnostics.json');
  let buffer, timer;
  function load(){
    if(buffer)return buffer;
    try{
      if(fs.statSync(file).size<=byteLimit){
        const data=JSON.parse(fs.readFileSync(file,'utf8'));
        if(/^[a-f0-9]{64}$/u.test(data.salt)&&Array.isArray(data.rows)){
          buffer={salt:data.salt,rows:data.rows.filter(row=>digest.test(row?.key)&&row?.item&&uuid.test(row.item.turn))
            .flatMap(row=>{
              const {item}=row;
              const clean=project(item,{stored:true});
              return clean?[{key:row.key,item:clean}]:[];
            })};
        }
      }
    }catch{ /* A missing or damaged diagnostic is independent of conversations. */ }
    return buffer??={salt:randomBytes(32).toString('hex'),rows:[]};
  }
  const hash=value=>createHmac('sha256',buffer.salt).update(value).digest('hex').slice(0,20);
  function scopeKey(value){
    if(value==='runtime')return hash('runtime');
    const scope=scopeOf(value);
    return hash(JSON.stringify([scope.selfId,scope.bindingId,scope.botId,scope.roomKey]));
  }
  const safeLabel=(value,kind,stored)=>{
    if(typeof value!=='string'||!value||value.length>180)return null;
    if((kind==='model'?knownModel:knownProvider).test(value)&&!/(?:\d{6,}|secret|token|password|apikey)/iu.test(value))return value;
    if(stored)return /^自定义 #[a-f0-9]{20}$/u.test(value)?value:null;
    return '自定义 #'+hash(value);
  };
  const decisionOptions=require('../lib/emotion-decisions.cjs');
  const decisionResults=['applied','invalid','unavailable','unsupported','timeout','busy','unknown','permission_denied','failed','mismatch','duplicate','source_unavailable','revoked'];
  function project(input,{stored=false}={}){
    if(!uuid.test(input.turn)||!stages.has(input.stage)||!statuses.has(input.status))return;
    const item={turn:input.turn,at:stored?bounded(input.at,Number.MAX_SAFE_INTEGER):now(),stage:input.stage,status:input.status};
    if(item.at===null)return;
    if(reasons.has(input.reason))item.reason=input.reason;
    if(input.error&&['error','unknown','not_sent'].includes(item.status)){
      const requestBytes=bounded(input.error.requestBytes,16*1024*1024);
      const requestLimit=bounded(input.error.requestLimit,1024*1024);
      const frames=Array.isArray(input.error.frames)?input.error.frames.slice(0,8).filter(frame=>typeof frame==='string'&&relativeFrame.test(frame)):[];
      item.reason??='UNCLASSIFIED';
      item.error={message:errorMessages[item.reason]??'该阶段未正常完成。',frames,requestBytes,requestLimit};
    }
    for(const key of ['elapsed','attempts','pages','budgetMs']){const n=bounded(input[key],300000);if(n!==null)item[key]=n;}
    if(input.persona&&typeof input.persona.configured==='boolean'){
      const size=bounded(input.persona.length,32000);
      const version=bounded(input.persona.version,Number.MAX_SAFE_INTEGER);
      if(size!==null)item.persona={configured:input.persona.configured,length:size,version};
    }
    if(input.timing)item.timing=Object.fromEntries(durations.map(key=>[key,bounded(input.timing[key],300000)]));
    if(input.route&&['judge','group','canonical'].includes(input.route.purpose)){
      const {route}=input;
      const label=value=>({model:safeLabel(value?.model,'model',stored),providerId:safeLabel(value?.providerId,'provider',stored)});
      item.route={purpose:route.purpose,requested:route.requested==null?null:label(route.requested),actual:label(route.actual),
        verification:['matched','mismatch','unverified'].includes(route.verification)?route.verification:'unverified',
        source:['run','response'].includes(route.source)?route.source:'none'};
    }
    const d=stored?input.decisionEvidence:input.decision;
    if(d&&['emotion',...Object.keys(decisionOptions.purposes)].includes(d.purpose)){
      const valid=d.purpose==='participation'?/^(?:skip|r[0-7])$/u.test(d.verdict||''):
        Object.hasOwn(d.purpose==='emotion'?decisionOptions.choices:decisionOptions.options[d.purpose]??{},d.verdict);
      item.decisionEvidence={purpose:d.purpose,verdict:valid?d.verdict:null,
        adopted:['used','blocked'].includes(d.adopted)?d.adopted:'fallback',
        mode:['native','llm_simulated'].includes(d.mode)?d.mode:'unknown',
        source:d.source==='decision'?'decision':'fallback',
        result:decisionResults.includes(d.result)?d.result:'failed',
        ...(d.receipt?{receipt:{model:safeLabel(d.receipt.model,'model',stored),providerId:safeLabel(d.receipt.providerId,'provider',stored)}}:{})};
    }
    return item;
  }
  function prune(){
    const data=load();
    data.rows=data.rows.filter(row=>row.item.at>now()-maxAge&&row.item.at<=now()).slice(-rowLimit);
    let text=JSON.stringify(data);
    while(Buffer.byteLength(text)>byteLimit&&data.rows.length){data.rows=data.rows.slice(Math.max(1,Math.ceil(data.rows.length/8)));text=JSON.stringify(data);}
    return text;
  }
  function flush(){
    clearTimeout(timer);timer=undefined;
    try{atomicWrite(file,prune());}catch{ /* Diagnostics never block the reply. */ }
  }
  function record(input){
    load();
    const item=project(input);
    if(!item)return;
    const key=scopeKey(input.scope);
    buffer.rows.push({key,item});
    if(buffer.rows.length>rowLimit)buffer.rows.splice(0,buffer.rows.length-rowLimit);
    if(!timer){timer=setTimeout(flush,400);timer.unref?.();}
  }
  function list({scopes,problem,purpose,turn,offset,limit,onlyRoutes,decisionPurpose}){
    load();
    if(!Array.isArray(scopes))return {items:[],incidents:[],recovered:0,failed:0};
    const keys=new Set(scopes.slice(0,160).map(scopeKey));
    // Older releases wrote a route and a result for one judgment. Combine
    // only matching pairs on read, retaining the result and its room boundary.
    const rows=[], pending=new Map(), cutoff=now()-maxAge;
    for(let i=buffer.rows.length-1;i>=0;i--){
      const {key,item}=buffer.rows[i];
      if(!keys.has(key)||item.at<=cutoff)continue;
      if(item.stage==='judgment'){
        const id=key+'/'+item.turn, index=pending.get(id);
        if(index!==undefined&&!!rows[index].route!==!!item.route){
          const [result,observation]=item.route?[rows[index],item]:[item,rows[index]];
          rows[index]={...result,route:observation.route};
          if(!result.reason&&observation.reason)rows[index].reason=observation.reason;
          pending.delete(id);
          continue;
        }
        pending.set(id,rows.length);
      }
      rows.push(item);
    }
    const incidents=new Map();
    for(const item of rows){
      if(!alerts.has(item.status))continue;
      const reason=item.reason||item.stage+':'+item.status;
      const issue=incidents.get(reason)??{reason,lastAt:item.at,turn:item.turn,turns:new Set()};
      issue.turns.add(item.turn);incidents.set(reason,issue);
    }
    const recovered=new Set(rows.filter(item=>item.stage==='recovery'&&item.status==='recovered').map(item=>item.turn));
    const failed=new Set(rows.filter(item=>item.stage==='recovery'&&['exhausted','denied','invalid','expired','error','busy'].includes(item.status)).map(item=>item.turn));
    for(const row of rows){
      if(row.stage==='recovery'&&row.status==='pending'&&now()-row.at>=60000&&!recovered.has(row.turn)&&!failed.has(row.turn)){
        failed.add(row.turn);
        const reason='RECOVERY_INTERRUPTED', issue=incidents.get(reason)??{reason,lastAt:row.at,turn:row.turn,turns:new Set()};
        issue.turns.add(row.turn);incidents.set(reason,issue);
      }
    }
    const match=item=>!problem||
      problem==='all_errors'&&alerts.has(item.status)||
      problem==='timeout'&&(item.status==='timeout'||/TIMEOUT/u.test(item.reason||''))||
      problem==='session'&&/^(?:IM_|TASK_)/u.test(item.reason||'')||
      problem==='error'&&alerts.has(item.status)||
      problem==='media'&&item.stage==='runtime';
    const selected=rows.filter(item=>match(item)&&(!onlyRoutes||item.route)&&(!purpose||item.route?.purpose===purpose)&&(!turn||item.turn===turn)&&(!decisionPurpose||(decisionPurpose==='all'?item.stage==='decision':item.decisionEvidence?.purpose===decisionPurpose)));
    const start=bounded(offset,1600)??0, count=Math.max(1,bounded(limit,120)??80);
    return {items:selected.slice(start,start+count),nextCursor:start+count<selected.length?String(start+count):null,
      incidents:[...incidents.values()].sort((a,b)=>b.turns.size-a.turns.size).slice(0,5).map(({turns,...issue})=>({...issue,count:turns.size})),
      recovered:recovered.size,failed:failed.size};
  }
  const rotate=setInterval(()=>{if(buffer||fs.existsSync(file))flush();},3600000);
  rotate.unref?.();
  if(fs.existsSync(file)){timer=setTimeout(flush,400);timer.unref?.();}
  return {record,list,flush,close(){clearInterval(rotate);if(timer)flush();}};
}
module.exports={createTurnDiagnostics};
