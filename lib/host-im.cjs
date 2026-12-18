(() => {
'use strict';

function fail(code){
  const message={REMOTE_ROUTE_UNSUPPORTED:'当前 Cindy 不支持跨设备模型，请选择本机模型',ROUTE_UNAVAILABLE:'Cindy 无法在此会话使用所选模型，请检查设备、引擎和模型可用性'}[code];
  throw Object.assign(Error(message?code+' · '+message:code),{code});
}
async function routeCall(fn){
  try{const result=await fn();if(result?.code==='ROUTE_UNAVAILABLE') fail(result.code);return result;}
  catch(err){if(err.code==='ROUTE_UNAVAILABLE') fail(err.code);throw err;}
}
function localRoute(route,remoteRoutes=false){
  if(!route || route==='plugin-default') return null;
  if(route.agentDeviceId&&remoteRoutes!==true) fail('REMOTE_ROUTE_UNSUPPORTED');
  const agentKind=route.agentKind||route.agent;
  const valid=v=>typeof v==='string'&&v.trim().length>0;
  if(!valid(route.modelGroup)&&!(valid(route.model)&&valid(agentKind)&&valid(route.providerId))) fail('INVALID_MODEL_ROUTE');
  return {...route,...(agentKind?{agentKind}:{})};
}
function validateRoutes(c,remoteRoutes=false,imRemoteRoutes=false){
  const groupRoutes=[c.defaultModelRoute,c.groupModelRoute,c.chatModelRoute,c.nativeModelRoute,c.groupPolicyDefaults?.modelRoute,...Object.values(c.groupPolicies||{}).flatMap(g=>[g?.modelRoute,g?.nativeModelRoute,g?.requestedModel])];
  if(!imRemoteRoutes&&groupRoutes.some(r=>r?.agentDeviceId))fail(remoteRoutes?'ROUTE_UNAVAILABLE':'REMOTE_ROUTE_UNSUPPORTED');
  for(const r of [c.defaultModelRoute,c.lifeModelRoute,c.socialModelRoute,c.stickerVisionModelRoute,c.exploreModelRoute,c.reviewModelRoute,c.transcriptionModel,...Object.values(c.groupPolicies||{}).map(g=>g?.modelRoute)]) if(r?.agentDeviceId&&remoteRoutes!==true) fail('REMOTE_ROUTE_UNSUPPORTED');
}
function routeFor(c,purpose,remoteRoutes=false){
  const field={judge:'socialModelRoute',life:'lifeModelRoute',explore:'exploreModelRoute',review:'reviewModelRoute',vision:'stickerVisionModelRoute'}[purpose];
  return localRoute(c[field]??(['explore','review'].includes(purpose)?c.lifeModelRoute:null),remoteRoutes);
}
function observation({purpose,scope,traceId,requested,started,runId,receipt,status='ok',timing={},now=Date.now()}){
  const value=receipt?.actualRoute??receipt?.actualModel??receipt?.usage?.actualModel??receipt;
  const safe=x=>typeof x==='string'&&x.length<=160&&!/[\s\\]/u.test(x)?x:null;
  const actual={providerId:safe(value?.providerId??receipt?.providerId),model:safe(typeof value==='string'?value:value?.model)};
  if(safe(value?.agentKind)) actual.agentKind=value.agentKind;
  const verification=status==='unsupported'||status==='timeout'||timing.routeFallback||!actual.providerId||!actual.model||!requested||requested==='plugin-default'?'unverified':
    (typeof requested==='string'?actual.model===requested:actual.model===requested.model&&actual.providerId===requested.providerId&&(!requested.agentKind||!actual.agentKind||actual.agentKind===requested.agentKind))?'matched':'mismatch';
  const {start,received,queued,prepared,running,ready,fetched,end}=timing;
  const diff=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&b>=a?b-a:null;
  return {id:crypto.randomUUID(),scope,traceId,purpose,at:started,requested:requested??null,actual,verification,runId,
    fallbackReason:status==='unsupported'?'ONESHOT_ROUTE_UNSUPPORTED':timing.routeFallback||cleanDetail(receipt?.fallbackReason)||(verification==='mismatch'?'ROUTE_MISMATCH':null),
    latencyMs:Math.max(0,now-started),status,source:receipt?(runId?'run':'response'):'none',
    stages:{inbound:diff(start,received),preprocess:diff(queued,prepared),queue:diff(received,queued),
      inference:diff(receipt?.startedAt??running,receipt?.completedAt??ready),fetch:diff(ready,fetched),deliver:diff(fetched,end)}};
}
function selectBinding(rows,id){
  const matches=rows.filter(b=>!id || b.botId===id);
  if(matches.length!==1) fail(matches.length?'IM_BINDING_AMBIGUOUS':'IM_BINDING_REQUIRED');
  return matches[0];
}
function cleanDetail(value){
  if(typeof value!=='string') return '';
  return value.replace(/[\p{Cc}\p{Cf}]+/gu,' ')
    .replace(/(?:[a-z]+:\/\/|[a-z]:[\\/]|[\\/]|~[\\/])[^，。；]*/giu,'')
    .replace(/(?:authorization|bearer|(?:access[_-]?)?token|password|api[_-]?key|密钥|口令|令牌|密码)\s*(?:[:=：]|\s+[a-z0-9_-])[^，。；]*/giu,'')
    .replace(/<[^>]*>|[<>]|[\w-]{24,}/gu,'').replace(/\s+/g,' ').trim().slice(0,140);
}
function connection(runtime){
  const raw=runtime.lastError||runtime.statusMessage||'';
  const local=(!runtime.carrier||runtime.carrier==='llbot') && (!runtime.wsUrl||/^wss?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/i.test(runtime.wsUrl));
  const status=runtime.lastError?'error':runtime.loggedIn && runtime.connected?'connected':runtime.connected?'connecting':'offline';
  let detail=cleanDetail(raw);
  if(/\b(?:401|403|unauthori[sz]ed|forbidden)\b|(?:token|鉴权|认证|令牌).{0,12}(?:拒绝|失败|不匹配|未通过|无效|错误)|invalid token/iu.test(raw)) detail='OneBot Token 未通过验证，请核对两端配置。';
  else if(!runtime.connected && local && /ECONNREFUSED|连接被拒绝|拒绝连接|未检测到.*LLBot|无法连接本机|服务未启动/iu.test(raw)) detail='未检测到本机 LLBot 服务，请检查服务和端口。';
  else if(!runtime.lastError && runtime.connected && !runtime.loggedIn) detail='QQ 尚未登录，请在 QQ 客户端完成登录。';
  else if(!detail) detail=status==='connected'?'QQ 已登录。':'OneBot 未连接，请检查服务和连接设置。';
  return {status,detail};
}
// Cindy may already have decoded assistant JSON in its history reader.
// Preserve the whole object for outbound validation, never extract nested commands.
function assistantText(row,group){
  const body=row.text??row.content;
  if(typeof body==='string') return body;
  if(Array.isArray(body)){
    const texts=body.filter(p=>p?.type==='text'&&typeof p.text==='string');
    if(texts.length) return texts.map(p=>p.text).join('\n');
  }else if(body&&typeof body==='object'&&(group||Object.hasOwn(body,'forwardMessages'))){
    return JSON.stringify(body);
  }
  fail('IM_OUTPUT_INVALID');
}
const readStatus={NOT_FOUND:'missing',TASK_NOT_FOUND:'missing',LANE_NOT_FOUND:'missing',IM_OUTPUT_UNAVAILABLE:'missing',
  TIMEOUT:'timeout',TASK_RECOVERING:'pending',PROGRESS_UNAVAILABLE:'unsupported',UNSUPPORTED_OPERATION:'unsupported',
  RESPONSE_TOO_LARGE:'too_large',PAYLOAD_TOO_LARGE:'too_large',PERMISSION_DENIED:'denied',FORBIDDEN:'denied'};
async function boundedRead(read,ms,report=()=>{}){
  if(ms<=0){report('timeout','TIMEOUT');return;}
  const timeout=Symbol();
  let timer;
  try{
    const result=await Promise.race([read(),new Promise(resolve=>{timer=setTimeout(()=>resolve(timeout),ms);})]);
    if(result===timeout){report('timeout','TIMEOUT');return;}
    if(result==null)report('empty','OUTPUT_EMPTY');
    return result;
  }catch(error){
    const status=Object.hasOwn(readStatus,error?.code)?readStatus[error.code]:'error';
    report(status,error?.code);
    if(status==='denied'||status==='error')throw error;
  }finally{clearTimeout(timer);}
}
function createHost({tasks,config,changed,now=Date.now}){
  let epoch=0,bindings=[],lanes=[],valid=false,supported=false,pending,reported='';
  let remoteRoutes=false,imRemoteRoutes=false,runProgress;
  async function capabilities(token=epoch){
    const caps=await tasks.capabilities?.({})||{};
    if(token===epoch){remoteRoutes=caps.remoteRoutes===true;imRemoteRoutes=remoteRoutes&&caps.imRemoteRoutes===true;runProgress=caps.runProgress;}
    return caps;
  }
  const normalize=route=>localRoute(route,remoteRoutes);
  const waiters=new Set();
  function wake(){for(const resume of [...waiters]) resume();}
  function invalidate(){epoch++;bindings=[];lanes=[];valid=false;pending=null;wake();changed();}
  function check(token){if(!valid || token!==epoch) fail('IM_BINDING_CHANGED');}
  function binding(groupId){
    check(epoch);const c=config();return selectBinding(bindings,c.groupPolicies[groupId]?.targetCompanionId||c.targetCompanionId);
  }
  function pin(event){
    const b=binding(event.groupId);
    return {epoch,bindingId:b.id,botId:b.botId,selfId:event.selfId,groupId:event.groupId,expires:now()+300000};
  }
  const signature=rows=>JSON.stringify(rows.map(b=>[b.id,b.botId,b.ownerPaired,b.allowGroupPluginTools===true]).sort());
  async function checkedBindings(token,expected){
    try{
      const active=await tasks.listBindings(),current=signature(active);
      if(token!==epoch || expected!==null && current!==expected) fail('IM_BINDING_CHANGED');
      return active;
    }catch(error){
      if(token===epoch) invalidate();
      throw error;
    }
  }
  async function load(runtime,token){
    try{
      const caps=await capabilities(token);
      if(token!==epoch) fail('IM_BINDING_CHANGED');
      supported=caps.companionImLanes===true && caps.messageRelay===true;
      if(!supported) fail('IM_UNAVAILABLE');
    }catch(error){
      if(token===epoch) invalidate();
      throw error;
    }
    const active=await checkedBindings(token,valid?signature(bindings):null);
    const {status,detail}=connection(runtime);
    let result;
    try{
      const candidates=config().ownerUins.slice(0,10).map(id=>({label:'QQ '+id,senderId:String(id),routeKey:'qq:dm:'+id}));
      if(reported!==JSON.stringify(candidates)){
        await tasks.setPairingCandidates({candidates});
        if(token!==epoch) fail('IM_BINDING_CHANGED');
        reported=JSON.stringify(candidates);
      }
      result=await Promise.all(active.map(async b=>{
        if(!bindings.some(x=>x.id===b.id && x.status===status && x.detail===detail)) await tasks.reportStatus({botId:b.botId,status,detail});
        return tasks.listLanes({botId:b.botId});
      }));
    }catch(error){
      if(token===epoch){
        if(/\b(?:IM_BINDING_REQUIRED|IM_BINDING_CHANGED|IM_PLUGIN_UNAVAILABLE|OWNER_CHANGED|BOT_UNAVAILABLE|PERMISSION_DENIED)\b/u.test([error.code,error.message].join(' ')))invalidate();
        else await checkedBindings(token,signature(active));
      }
      throw error;
    }
    if(token!==epoch) fail('IM_BINDING_CHANGED');
    bindings=active.map(b=>({...b,status,detail})); lanes=result.flat();valid=true;
  }
  function refresh(runtime){
    if(pending) return pending;
    const token=epoch;
    pending=load(runtime,token).finally(()=>{if(epoch===token) pending=null;});
    return pending;
  }
  async function readRun(s){
    const data=await tasks.getRun({runId:s.runId,lane:s.lane});
    const run=data?.run??data;
    if(run?.runId!==s.runId || run.taskId!==s.taskId ||
      s.inputId!==undefined&&run.inputMessageId!==s.inputId || s.acceptedAt!==undefined&&run.acceptedAt!==s.acceptedAt)
      fail('IM_RUN_CHANGED');
    return run;
  }
  async function guard(s){
    check(s.epoch);
    const selected=binding(s.groupId);
    if(now()>s.expires || selected.id!==s.bindingId || selected.botId!==s.botId) fail('IM_SCOPE_EXPIRED');
    await checkedBindings(s.epoch,signature(bindings));
    check(s.epoch);
    if(s.runId){
      const run=await readRun(s);
      if(s.recoverySeal&&!sameOutput(s.recoverySeal,run))fail('IM_RUN_CHANGED');
    }
    check(s.epoch);
  }
  function remember(lane){
    const row={...lane,lastActiveAt:now()};
    lanes=[row,...lanes.filter(l=>l.botId!==row.botId || l.routeKey!==row.routeKey)];changed();return row;
  }
  async function manage(op,{botId,routeKey,route}){
    const token=epoch;check(token);
    const old=lanes.find(l=>l.botId===botId && l.routeKey===routeKey);
    if(old?.target!=='channel') fail('LANE_NOT_FOUND');
    if(op==='setLaneModel'&&route?.agentDeviceId&&!imRemoteRoutes)fail('ROUTE_UNAVAILABLE');
    let source=old;
    if(op==='resetLane'&&old.routeOverride?.agentDeviceId&&!imRemoteRoutes){
      source=await manage('setLaneModel',{botId,routeKey,route:'plugin-default'});
      check(token);if(source.routeOverride?.agentDeviceId)fail('ROUTE_UNAVAILABLE');
    }
    const apply=lane=>routeCall(()=>tasks[op]({botId,routeKey,expectedRevision:lane.revision,
      ...(op==='setLaneModel'?{route:normalize(route)||'plugin-default'}:{})}));
    let updated;
    try{updated=await apply(source);}catch(err){
      if(op!=='setLaneModel'||err.code!=='REVISION_CONFLICT') throw err;
      check(token);
      const current=(await tasks.listLanes({botId})).find(row=>row.botId===botId&&row.routeKey===routeKey);
      check(token);
      if(current?.target!=='channel'||current.sessionId!==old.sessionId) fail('IM_SESSION_CHANGED');
      updated=await apply(current);
    }
    check(token);return remember(updated);
  }
  function groupRoute(groupId){
    const c=config();
    const route=c.groupPolicies[groupId]?.modelRoute;
    if(!imRemoteRoutes&&(route??c.defaultModelRoute)?.agentDeviceId)return null;
    if(route&&typeof route==='object'&&!route.model&&!route.modelGroup&&c.defaultModelRoute&&typeof c.defaultModelRoute==='object'){
      return normalize({...c.defaultModelRoute,...route});
    }
    return normalize(route??c.defaultModelRoute);
  }
  async function syncGroupModel(groupId,botId){
    const routeKey='qq:group:'+groupId;
    const lane=lanes.find(l=>l.botId===botId && l.routeKey===routeKey);
    if(!lane || lane.target!=='channel' || binding(groupId).botId!==botId) fail('LANE_NOT_FOUND');
    const route=groupRoute(groupId);
    if(!imRemoteRoutes&&lane.routeOverride?.agentDeviceId)return manage('setLaneModel',{botId,routeKey,route});
    if(JSON.stringify(normalize(lane.routeOverride))===JSON.stringify(route)) return lane;
    return manage('setLaneModel',{botId,routeKey,route});
  }
  async function ensure(s,e){
    const {botId,groupId}=s,group=!!groupId;
    const routeKey=group?'qq:group:'+groupId:'qq:dm:'+e.senderId;
    const route=group?groupRoute(groupId):null;
    const target=!group && e.isOwner?'canonical':'channel';
    const title=String(e.groupName||e.senderName||routeKey).replace(/[\p{Cc}\u2028\u2029]/gu,' ').trim().slice(0,90)||routeKey;
    const lane=await routeCall(()=>tasks.ensureLane({botId,routeKey,senderId:e.senderId,title,target,chatType:group?'group':'direct',...(route?{routeOverride:{route}}:{})}));
    check(s.epoch);
    if(lane.botId!==botId || lane.routeKey!==routeKey || lane.target!==target || !!lane.isOwnerLane!==(target==='canonical')) fail('IM_OWNER_CHAT_REQUIRED');
    remember(lane);
    return group?syncGroupModel(groupId,botId):lane;
  }
  function validWindow(run){
    return Number.isSafeInteger(run.acceptedAt)&&run.acceptedAt>0&&Number.isSafeInteger(run.completedAt)&&
      run.completedAt>=run.acceptedAt&&run.completedAt<=now()+5000;
  }
  const sameGroupLane=s=>!!s.groupId&&s.lane.routeKey==='qq:group:'+s.groupId;
  function seekHistory(s,run,search){
    if(runProgress!==true||!sameGroupLane(s)||!validWindow(run))return false;
    if(!search.startAfter){
      // Start before the first same-timestamp row in Cindy's ascending channel cursor.
      search.startAfter=JSON.stringify({id:'',createdAt:run.acceptedAt,rowid:0});
      resetSearch(search);
    }
    return true;
  }
  function resetSearch(search){
    search.after=search.startAfter;
    search.cursors.clear();
    if(search.after)search.cursors.add(search.after);
  }
  async function output(s,id,run,search,deadline,history=false,timing={},recheck){
    if(!history&&(search.unsupported||runProgress===false)){
      if(!search.reported){timing.diagnose?.('fetch','unsupported',{reason:'UNSUPPORTED_OPERATION'});search.reported=true;}
      return;
    }
    for(let i=0;i<(history?64:16)&&search.pages<128&&now()<deadline;i++){
      if(i&&recheck){
        const current=await boundedRead(async()=>{await recheck();return true;},Math.min(2500,deadline-now()));
        if(!current)return;
        check(s.epoch);
      }
      if(now()>=deadline)return;
      const start=now();
      let status;
      const page=await boundedRead(()=>tasks.readMessages({taskId:s.taskId,lane:s.lane,...(history?{}:{progressForRun:s.runId}),limit:search.limit??(search.startAfter?24:100),...(search.after?{after:search.after}:{})}),
        Math.min(2500,deadline-now()),(state,reason)=>{
          status=state;timing.diagnose?.('fetch',state,{reason,elapsed:now()-start,attempts:++timing.readAttempts,pages:search.pages});
        });
      check(s.epoch);
      if(!page){
        if(status==='too_large')search.limit=(search.limit??(search.startAfter?24:100))<=24?8:24;
        if(status==='unsupported'&&!history)search.unsupported=true;
        return;
      }
      timing.readAttempts++;
      search.pages++;
      if(page.taskId!==undefined&&page.taskId!==s.taskId||page.runId!==undefined&&page.runId!==s.runId||
        page.progressForRun!==undefined&&page.progressForRun!==s.runId)fail('IM_OUTPUT_INVALID');
      const rows=page.messages?.length?page.messages:page.items||[];
      if(!Array.isArray(rows))fail('IM_OUTPUT_INVALID');
      const matches=rows.filter(m=>m?.id===id||m?.messageId===id);
      if(matches.length>1||matches.some(row=>row.id!==undefined&&row.id!==id||row.messageId!==undefined&&row.messageId!==id))fail('IM_OUTPUT_INVALID');
      const row=matches[0];
      if(row && (history||recheck||row.createdAt!==undefined) && (!Number.isFinite(row.createdAt) || !Number.isFinite(run.acceptedAt) ||
        row.createdAt<run.acceptedAt || row.createdAt>Math.min(now()+5000,run.completedAt??Infinity))) fail('IM_OUTPUT_INVALID');
      if(row&&(row.role!=='assistant'||row.runId!==undefined&&row.runId!==s.runId||row.taskId!==undefined&&row.taskId!==s.taskId||
        row.sessionId!==undefined&&row.sessionId!==s.taskId))fail('IM_OUTPUT_INVALID');
      if(row){
        let text;
        if(row.text!=null||row.content!=null)text=assistantText(row,!!s.groupId);
        if(text?.trim()||text===''&&!history&&!recheck&&!Number.isFinite(run.completedAt)){
          timing.diagnose?.('fetch','ok',{elapsed:now()-start,attempts:timing.readAttempts,pages:search.pages});
          return text;
        }
        timing.diagnose?.('fetch','empty',{reason:'OUTPUT_EMPTY',elapsed:now()-start,attempts:timing.readAttempts,pages:search.pages});
        resetSearch(search);
        return;
      }
      if(search.startAfter&&rows.some(row=>Number.isSafeInteger(row?.createdAt)&&row.createdAt>run.completedAt)||
        typeof page.nextCursor!=='string'||!page.nextCursor||page.nextCursor.length>1024||search.cursors.has(page.nextCursor)){
        timing.diagnose?.('fetch','empty',{reason:'OUTPUT_EMPTY',elapsed:now()-start,attempts:timing.readAttempts,pages:search.pages});
        resetSearch(search);return;
      }
      search.after=page.nextCursor;search.cursors.add(search.after);
    }
  }
  async function wait(s,timing){
    let misses=0,completedDeadline;
    timing.readAttempts=0;
    const progress={pages:0,cursors:new Set()},history={pages:0,cursors:new Set()};
    timing.readSearch={progress,history};
    for(let n=0;now()<s.expires;n++){
      check(s.epoch);
      const run=await boundedRead(()=>readRun(s),Math.min(4000,(completedDeadline??s.expires)-now()),
        (status,reason)=>timing.diagnose?.('generation',status,{reason}));check(s.epoch);
      if(run?.status==='running' && !timing.running) timing.running=now();
      if(run?.status==='completed'){
        if(timing.receipt?.outputMessageId&&!sameOutput(timing.receipt,run))fail('IM_RUN_CHANGED');
        timing.receipt=run;
        timing.ready??=now();
        completedDeadline??=Math.min(s.expires,now()+(timing.deferOutput&&Number.isFinite(run.completedAt)&&run.outputMessageId?3200:s.longReply?45000:20000));
        const id=run.outputMessageId;
        if(id){
          if(s.outputId&&s.outputId!==id)fail('IM_RUN_CHANGED');
          s.outputId=id;
          const exactHistory=seekHistory(s,run,history);
          const readHistory=()=>output(s,id,run,history,Math.min(completedDeadline,now()+3500),true,timing,timing.checkOrigin);
          let fromHistory=exactHistory;
          let result=exactHistory?await readHistory():undefined;
          if(result==null){
            fromHistory=false;
            result=await output(s,id,run,progress,Math.min(completedDeadline,now()+3500),false,timing);
          }
          if(result==null&&!exactHistory&&misses%2===1&&sameGroupLane(s)&&Number.isFinite(run.acceptedAt)){
            await guard(s);
            fromHistory=true;
            result=await readHistory();
          }
          if(result!=null){
            // The search budget may have elapsed while reading the matching page.
            const latest=await boundedRead(()=>readRun(s),Math.min(2500,s.expires-now()));
            check(s.epoch);
            if(latest&&!sameOutput(run,latest))fail('IM_RUN_CHANGED');
            if(latest){
              s.recoverySeal=latest;
              timing.recovered=fromHistory;
              return result;
            }
          }
        }
        misses++;
      }else if(run&&!['queued','running','pending','accepted','reconciling'].includes(run.status)){
        timing.receipt=run;
        const code={failed:'IM_RUN_FAILED',cancelled:'IM_RUN_CANCELLED',expired:'IM_RUN_EXPIRED',rejected:'IM_RUN_REJECTED'}[run.status]??'IM_RUN_UNKNOWN';
        // A terminal status alone does not prove that execution never started.
        fail(code);
      }
      if(completedDeadline!==undefined&&(now()>=completedDeadline||misses>=(s.longReply?18:8)))fail(s.outputId?'IM_OUTPUT_UNAVAILABLE':'IM_OUTPUT_MISSING');
      await new Promise(resolve=>{
        const resume=()=>{clearTimeout(timer);waiters.delete(resume);resolve();};
        const timer=setTimeout(resume,Math.min(5000,600*2**Math.floor(n/20)));
        waiters.add(resume);
      });
    }
    fail('IM_RUN_EXPIRED');
  }
  async function ask(s,e,input,timing,onLane){
    await guard(s);
    timing.requested=e.groupId?config().groupPolicies[e.groupId]?.modelRoute??config().defaultModelRoute??null:null;
    let lane=await ensure(s,e);
    if(e.groupId&&timing.requested?.agentDeviceId&&!imRemoteRoutes)timing.routeFallback='REMOTE_ROUTE_UNSUPPORTED';
    else timing.requested=e.groupId?groupRoute(e.groupId):null;
    s.lane={botId:s.botId,routeKey:lane.routeKey};s.taskId=lane.sessionId;
    onLane?.();
    const request={...input,taskId:s.taskId,lane:s.lane,requestKey:crypto.randomUUID(),
      relay:{platform:'qq',chatType:lane.chatType,...(e.groupId?{chatName:lane.title}:{}),
      sender:{id:e.senderId,name:String(e.senderName||e.senderId).slice(0,64),isOwner:lane.target==='canonical'}}};
    for(let n=0;n<2;n++){
      check(s.epoch);
      try{
        const accepted=await tasks.send({...request,expectedRevision:lane.revision});
        const run=accepted.run||accepted;
        if(run.taskId!==undefined&&run.taskId!==s.taskId)fail('IM_RUN_CHANGED');
        s.runId=run.runId;s.inputId=run.inputMessageId;s.acceptedAt=run.acceptedAt;break;
      }catch(err){
        if(n || err.code!=='REVISION_CONFLICT') throw err;
        await guard(s);lane=await ensure(s,e);
        if(lane.sessionId!==s.taskId) fail('IM_SESSION_CHANGED');
      }
    }
    if(!s.runId) fail('IM_RUN_MISSING');
    timing.diagnose?.('submit','accepted');
    timing.diagnose?.('generation','pending');
    return wait(s,timing);
  }
  function sameOutput(original,other){
    return other.status==='completed'&&other.runId===original.runId&&other.taskId===original.taskId&&
      other.outputMessageId===original.outputMessageId&&other.inputMessageId===original.inputMessageId&&
      other.acceptedAt===original.acceptedAt&&other.completedAt===original.completedAt&&
      other.execution?.instanceId===original.execution?.instanceId&&other.execution?.generation===original.execution?.generation;
  }
  async function recoverPending(s,timing,checkOrigin){
    const original=timing.receipt;
    if(!original?.outputMessageId||!validWindow(original)||original.outputMessageId!==s.outputId||
      original.runId!==s.runId||original.taskId!==s.taskId)fail('IM_OUTPUT_INVALID');
    const hardDeadline=Math.min(s.expires,original.completedAt+60000);
    const deadline=Math.min(hardDeadline,now()+22000);
    const recheck=async(final=false)=>{
      check(s.epoch);
      const until=final?hardDeadline:deadline;
      if(now()>=until)fail('IM_SCOPE_EXPIRED');
      const verified=await boundedRead(async()=>{
        await checkOrigin();
        const current=(await tasks.listLanes({botId:s.botId})).filter(l=>l.botId===s.botId&&l.routeKey===s.lane.routeKey&&!l.archived);
        if(current.length!==1||current[0].sessionId!==s.taskId)fail('IM_SESSION_CHANGED');
        return true;
      },Math.min(final?5000:2500,until-now()));
      check(s.epoch);
      if(now()>=hardDeadline)fail('IM_SCOPE_EXPIRED');
      if(!verified)fail('IM_OUTPUT_UNAVAILABLE');
    };
    const {progress,history}=timing.readSearch;
    const exactHistory=seekHistory(s,original,history);
    s.recoverySeal=original;
    for(let attempt=1;attempt<=3&&now()<deadline;attempt++){
      await new Promise(resolve=>setTimeout(resolve,Math.min(600*attempt,Math.max(0,deadline-now()))));
      await recheck();
      timing.recoveryAttempts=attempt;
      const readHistory=()=>output(s,s.outputId,original,history,Math.min(deadline,now()+6000),true,timing,recheck);
      let text=exactHistory?await readHistory():undefined;
      if(text==null) text=await output(s,s.outputId,original,progress,Math.min(deadline,now()+2800),false,timing,recheck);
      if(text==null&&!exactHistory&&sameGroupLane(s)) text=await readHistory();
      // Verify the exact original run even when the last page used all 22 seconds.
      if(text!=null){await recheck(true);return text;}
    }
    fail('IM_OUTPUT_UNAVAILABLE');
  }
  async function recoverOutput(pin,proof){
    const routeKey=pin.groupId?'qq:group:'+pin.groupId:'qq:dm:'+proof.senderId;
    if(proof.routeKey!==routeKey||!lanes.some(l=>l.botId===pin.botId&&l.routeKey===routeKey&&l.sessionId===proof.taskId&&!l.archived))fail('IM_SESSION_CHANGED');
    const s={...pin,taskId:proof.taskId,runId:proof.runId,outputId:proof.outputId,lane:{routeKey,botId:pin.botId}};
    await guard(s);
    const run=await boundedRead(()=>readRun(s),2500);
    if(run?.status!=='completed'||run.outputMessageId!==s.outputId)fail('IM_RUN_CHANGED');
    const timing={readAttempts:0};
    s.recoverySeal=run;
    const history={pages:0,limit:24,cursors:new Set()};
    const exactHistory=seekHistory(s,run,history);
    const readHistory=()=>output(s,s.outputId,run,history,now()+6500,true,timing);
    let text=exactHistory?await readHistory():undefined;
    if(text==null) text=await output(s,s.outputId,run,{pages:0,limit:24,cursors:new Set()},now()+3000,false,timing);
    if(text==null&&!exactHistory&&sameGroupLane(s)&&Number.isFinite(run.acceptedAt)) text=await readHistory();
    await guard(s);
    const final=await boundedRead(()=>readRun(s),2500);
    check(s.epoch);
    if(!final||!sameOutput(run,final))fail('IM_RUN_CHANGED');
    return text;
  }
  return {capabilities,normalize,refresh,invalidate,wake,guard,binding,pin,ask,recoverOutput,recoverPending,manage,syncGroupModel,readRun,snapshot:()=>({bindings,lanes,supported,valid,epoch,remoteRoutes,imRemoteRoutes})};
}
const api={routeCall,connection,cleanDetail,createHost,selectBinding,localRoute,validateRoutes,routeFor,observation};
if (typeof module !== 'undefined') module.exports = api;
else (globalThis.qqBridge ||= {})['host-im'] = api;
})();
