(() => {
'use strict';

function redactGroupInput(text){
  return typeof text==='string'?text
    .replace(/https?:\/\/[^\s<>"'，。]+/giu, value=>{
      try{
        const url=new URL(value);
        return url.username||url.password||[...url.searchParams.keys()].some(key=>/token|auth|key|sig|secret|pass|credential/iu.test(key))
          ?'[受保护链接]':value;
      }catch{return '[链接]';}
    })
    .replace(/\b(?:authorization\s*[:=]\s*)?bearer\s+[^\s，。；,;]+/giu,'[凭据]')
    .replace(/(?:access[_-]?)?token\s*[:=：]\s*[^\s，。；,;]+|(?:password|api[_-]?key|密钥|密码)\s*[:=：]\s*[^\s，。；,;]+/giu,'[凭据]')
    .replace(/\b(?:sk-|gh[pousr]_)[\w-]+/gu,'[凭据]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/giu,'[邮箱]')
    .replace(/\b1[3-9]\d{9}\b/gu,'[手机号]')
    .replace(/file:\/\/[^\s<>"'，。]+|\b[A-Z]:[\\/][^\s<>"'，。]+|\\\\[^\s<>"'，。]+|\/(?:Users|home|root|mnt|etc|var|tmp)\/[^\s<>"'，。]+/giu,'[本机路径]'):'';
}

function speakerLabel(name){
  return redactGroupInput(name).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,' ').trim().slice(0,40).toWellFormed()
    .replace(/^\d{4,20}$/u,'');
}
function speakerLabels(selfId,ownerUins=[]){
  const ids=new Map();
  return row=>{
    const senderId=row?.senderId;
    if(senderId===selfId&&selfId)return {role:'companion',ref:'bot'};
    if(typeof senderId!=='string'||!/^\d{1,20}$/u.test(senderId))return {role:'unknown'};
    if(!ids.has(senderId))ids.set(senderId,String(ids.size+1));
    const name=speakerLabel(row.senderName??row.from);
    return {role:ownerUins.includes(senderId)?'owner':'member',ref:ids.get(senderId),...(name?{name}:{})};
  };
}

function addressedByName(text,botName){
  const name=typeof botName==='string'?botName.trim():'';
  if(!name || typeof text!=='string') return false;
  const input=text.trimStart();
  if(!input.startsWith(name)) return false;
  const rest=input.slice(name.length);
  return !rest || /^[，,！!？?～~]/u.test(rest) || /^\s+(?:你|您|在吗|在不在|能|可不可以|帮|请|来|看|快|怎么|为啥|为什么|早|晚安|你好)/u.test(rest);
}
// The transport only forwards platform mentions in mention mode. Collect candidate
// text for named rooms and apply the saved local reply policy before any inference.
function transportConfig(c){
  const groupPolicies=Object.fromEntries(Object.entries(c.groupPolicies).map(([id,policy])=>[
    id,policy.mode==='mention' && c.botName?.trim()?{...policy,mode:'smart'}:policy
  ]));
  return {...c,groupPolicies,systemPrompt:''};
}
function identify(raw,runtime,c,semantic=false){
  const group=raw.roomType==='group';
  if(raw.simulated || !runtime.connected || !runtime.loggedIn || raw.selfId!==runtime.selfId || raw.selfId===raw.senderId ||
    ![raw.selfId,raw.senderId,...(group?[raw.groupId]:[])].every(x=>typeof x==='string' && /^[1-9]\d{3,19}$/.test(x)) ||
    !raw.messageId || raw.roomKey!==(group?'group:'+raw.groupId:'private:'+raw.senderId) ||
    (!group && (raw.roomType!=='private'||raw.groupId))) throw Error('QQ 身份不匹配');
  const isOwner=c.ownerUins.includes(raw.senderId);
  if(!group && !(isOwner?c.allowOwnerPrivate:c.allowGuestPrivate)) return null;
  const policy=c.groupPolicies[raw.groupId];
  const directed=!!(raw.at||raw.replyToSelf||raw.formatContinuation||raw.poke && c.pokeAndMedia||group &&
    (!semantic&&(addressedByName(raw.text,c.botName)||raw.textTruncated&&raw.addressedName&&raw.addressedName===c.botName)));
  if(group && (!['smart','mention'].includes(policy?.mode) || !directed && policy.mode!=='smart' && !(semantic&&c.botName?.trim()) || !isOwner && !c.allowMemberAt)) return null;
  const peerBot=group && Array.isArray(policy?.peerBotIds) && policy.peerBotIds.includes(raw.senderId);
  return {...raw,isOwner,directed,peerBot,isContinuation:continuation(raw.text,c.botName),received:Date.now()};
}
const directedWindowMs=450, maxDirectedRows=8, maxInboxRows=64;
const hostTextLimit=32768, hostTurnLimit=64000;
function continuation(text,botName){
  const value=addressedByName(text,botName)?text.trimStart().slice(botName.trim().length):text;
  return /^[\s，,。.!！：:]*(?:好[的吧]?|可以|行[吧]?)?[\s，,。.!！]*(?:继续|接着|照(?:之前|刚才|上面)|按(?:之前|刚才|上面)|搜下[吧。！!\s]*$)/u.test(value||'');
}
const incomplete=e=>!!(e?.textTruncated||e?.missingPrior||e?.text?.length>4000||e?.quote?.textTruncated&&(e.isContinuation||continuation(e.text)));
function dependsOnIncomplete(previous,next,botName){
  return incomplete(previous)&&previous.selfId===next.selfId&&previous.roomKey===next.roomKey&&
    previous.senderId===next.senderId&&(next.isContinuation||continuation(next.text,botName));
}
function sameScope(a,b){
  return a.epoch===b.epoch&&a.bindingId===b.bindingId&&a.botId===b.botId&&a.memoryVersion===b.memoryVersion;
}
function isDirectedText(e){
  return e.groupId&&e.directed&&!e.poke&&!incomplete(e)&&!e.preparedMedia&&!e.hasAttachment&&!e.replyToId&&!e.quote&&
    !e.forwardText&&!e.forwardTail&&!e.links?.length&&!e.audioRefs?.length&&!e.images?.length&&!e.files?.length&&!e.videos?.length&&
    typeof e.text==='string'&&e.text.trim()&&!/^\s*\//u.test(e.text)&&Number.isFinite(e.received);
}
function joins(first,previous,next){
  return isDirectedText(next)&&next.previousMessageId===previous.messageId&&next.roomKey===first.roomKey&&
    next.selfId===first.selfId&&next.senderId===first.senderId&&next.isOwner===first.isOwner&&
    sameScope(next.scope,first.scope)&&next.received>=first.received&&next.received-first.received<directedWindowMs&&
    Math.abs(next.timestamp-first.timestamp)<=1000;
}
function batch(queue,hasReceipt=()=>false){
  const first=queue.shift(),rows=[first];
  if(hasReceipt(first))return {event:first,rows,kind:first.groupId&&!first.directed?'smart':'mention'};
  if(incomplete(first)){
    if(queue[0]&&sameScope(first.scope,queue[0].scope)&&dependsOnIncomplete(first,queue[0]))queue[0]={...queue[0],missingPrior:true};
    return {event:first,rows,kind:first.groupId&&!first.directed?'smart':'mention'};
  }
  if(isDirectedText(first)){
    while(queue.length&&!hasReceipt(queue[0])&&joins(first,rows.at(-1),queue[0]))rows.push(queue.shift());
    if(rows.length>1)return {event:first,rows,kind:'mention',coalesced:true,overCapacity:rows.length>maxDirectedRows};
  }
  if(first.groupId && !first.isOwner && !first.preparedMedia){
    // A peer's cooldown must never absorb a human's question in a mixed batch.
    while(queue.length && (!(first.peerBot||queue[0].peerBot)||queue[0].senderId===first.senderId) &&
      !hasReceipt(queue[0]) && !incomplete(queue[0]) && !isDirectedText(queue[0]) && !queue[0].preparedMedia && !queue[0].isOwner && sameScope(queue[0].scope,first.scope) && !(queue[0].directed && rows.some(x=>x.directed)) && rows.length<16) rows.push(queue.shift());
  }
  const event=rows.findLast(x=>x.directed)||rows.at(-1);
  return {event,rows,kind:event.groupId && !event.directed?'smart':'mention'};
}
function createInbox({handle,trace,config,hasReceipt,concurrency=4,prepare,needsMedia,mediaConcurrency=3}){
  const rooms=new Map(),ready=new Set(),seen=new Set(),lastArrival=new Map();let running=0;
  // A media slot owns one bounded preparation, never a group conversation lock.
  const waiting=new Map(),inFlight=new Set(),buffered=new Set();
  let pendingCount=0;
  function pump(){
    for(const [key,list] of waiting){
      if(inFlight.size>=mediaConcurrency||buffered.size+inFlight.size>=2*mediaConcurrency) break;
      if(inFlight.has(key)||buffered.has(key)) continue;
      const e=list.shift();
      waiting.delete(key);
      if(list.length) waiting.set(key,list);
      inFlight.add(key);
      Promise.resolve().then(()=>prepare(e)).then(media=>{
        if(!media) return;
        buffered.add(key);
        if(!enqueue(key,{...e,preparedMedia:media})) buffered.delete(key);
      }).catch(err=>trace(e,err)).finally(()=>{
        pendingCount--;inFlight.delete(key);pump();
      });
    }
  }
  function schedule(room){
    if(room.busy || room.timer) return;
    const head=room.queue[0];
    const remaining=isDirectedText(head)&&head.received+directedWindowMs-Date.now();
    if(!ready.has(room)&&remaining>0){
      room.timer=setTimeout(()=>{room.timer=null;markReady(room);},remaining);
      return;
    }
    markReady(room);
  }
  function markReady(room){
    ready.add(room);
    while(ready.size && running<concurrency){
      const next=ready.values().next().value;ready.delete(next);next.busy=true;running++;
      const turn=batch(next.queue,hasReceipt);
      if(turn.event.preparedMedia){
        turn.media=turn.event.preparedMedia;
        delete turn.event.preparedMedia;
        buffered.delete(next.key);
        pump();
      }
      Promise.resolve().then(()=>handle(turn)).catch(err=>trace(turn.event,err)).finally(()=>{
        running--;next.busy=false;
        if(next.queue.length) schedule(next);
        else {rooms.delete(next.key);if(ready.size) schedule(ready.values().next().value);}
      });
    }
  }
  function push(e){
    const key=[e.selfId,e.scope.bindingId,e.roomKey].join('/'),id=key+'/'+e.messageId;
    if(seen.has(id)) return;
    seen.add(id);if(seen.size>4096) seen.delete(seen.values().next().value);
    const previous=lastArrival.get(key);
    const missingPrior=previous&&sameScope(previous.scope,e.scope)&&dependsOnIncomplete(previous,e);
    e={...e,previousMessageId:previous?.messageId,...(missingPrior?{missingPrior:true}:{})};
    const {messageId,scope,selfId,roomKey,senderId}=e;
    lastArrival.delete(key);lastArrival.set(key,{messageId,scope,selfId,roomKey,senderId,textTruncated:incomplete(e)});
    if(lastArrival.size>4096)lastArrival.delete(lastArrival.keys().next().value);
    if(e.groupId && !incomplete(e) && prepare && needsMedia(e,config())){
      const list=waiting.get(key)||[];
      if(list.length>=12 || pendingCount>=48){trace(e,Error('媒体处理队列已满'));return;}
      list.push(e);waiting.set(key,list);pendingCount++;pump();return;
    }
    enqueue(key,e);
  }
  function enqueue(key,e){
    const room=rooms.get(key)||{key,queue:[]};rooms.set(key,room);
    if(room.queue.length>=maxInboxRows){trace(e,Error('消息过多，请稍后再试'));return;}
    room.queue.push(e);
    if(e.directed && room.ambientTimer){clearTimeout(room.timer);room.timer=null;room.ambientTimer=false;}
    if(!room.busy && !room.timer && e.groupId && !e.preparedMedia && !e.directed && room.queue.length===1){
      room.ambientTimer=true;
      room.timer=setTimeout(()=>{room.timer=null;room.ambientTimer=false;schedule(room);},Math.min(5000,config().smartChimeBatchWindowMs));
    }else schedule(room);
    return true;
  }
  return {push};
}
function metrics(){
  const names=['inbound','preprocess','queue','inference','fetch','deliver'];
  const bins={mention:[],smart:[],voice:[]};
  function add(kind,t){
    const times=[t.start,t.received,t.queued,t.prepared,t.ready,t.fetched,t.end];
    if(!times.every(Number.isFinite)) return;
    const row=times.slice(1).map((v,i)=>Math.max(0,v-times[i]));
    [row[1],row[2]]=[row[2],row[1]];
    const bin=bins[kind];bin.push(row);if(bin.length>300) bin.shift();
  }
  function snapshot(){return Object.fromEntries(Object.entries(bins).map(([kind,list])=>[kind,Object.fromEntries(names.map((name,i)=>{
    const a=list.map(row=>row[i]).sort((x,y)=>x-y),p=q=>a[Math.ceil(q*a.length)-1]??null;
    return [name,{p50:p(.5),p95:p(.95),samples:a.length}];
  }))]));}
  return {add,snapshot};
}
const api={addressedByName,transportConfig,identify,batch,createInbox,metrics,redactGroupInput,speakerLabel,speakerLabels,directedWindowMs,
  incomplete,continuation,dependsOnIncomplete,hostTextLimit,hostTurnLimit,maxInboxRows};
if (typeof module !== 'undefined') module.exports = api;
else (globalThis.qqBridge ||= {})['inbound'] = api;
})();
