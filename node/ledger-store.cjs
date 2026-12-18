'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {ledgerLimit:LEDGER_BYTES,chunkChars,maxChunks} = require('../lib/companion-ledger.cjs');
const {maxInboxRows} = require('../lib/inbound.cjs');
const {atomicWrite, qqId, record} = require('./session-buffer.cjs');
const {expect, fault, millis, scopeOf, shape, token} = require('./scoped-state.cjs');

const digest=value=>createHash('sha256').update(value).digest('hex');
const roots = ['tickets','quota','deliveries','social','life','memoryResets','jobs','vision','nativeAttempts','workGrants','qqVerification'];
const lifeKeys = ['rooms','events','cycles','next','period','evidence','last','discoveryReleases',
  'diaryChecked','diaryDate','reminded','reviewDate','latestReview'];
const forbidden = new Set(['__proto__','constructor','prototype']);
const qqString = value => typeof value === 'string' && qqId(value);
const room = value => typeof value === 'string' &&
  /^(?:group|private):\d{1,16}$/u.test(value) && qqId(value.split(':')[1]);

function tuple(key, size) {
  let fields;
  try { fields = JSON.parse(key); } catch { throw fault('INVALID_INPUT'); }
  expect(Array.isArray(fields) && fields.length === size);
  return fields;
}

function jsonTree(value, depth = 0) {
  expect(depth <= 24);
  if (Array.isArray(value)) {
    expect(value.length <= 4096);
    for (const item of value) jsonTree(item,depth+1);
  } else if (record(value)) {
    expect(Object.keys(value).length <= 4096);
    for (const [key,item] of Object.entries(value)) {
      expect(key.length <= 1000 && !forbidden.has(key));
      jsonTree(item,depth+1);
    }
  } else {
    expect(value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value));
    if (typeof value === 'string') expect(value.length <= 32_000);
  }
}

function validateLedger(value) {
  shape(value,roots);
  const {tickets,quota,deliveries,social,life,memoryResets,jobs,vision} = value;
  if (tickets !== undefined) expect(Array.isArray(tickets) && tickets.every(record));
  if (value.workGrants !== undefined) {
    expect(Array.isArray(value.workGrants)&&value.workGrants.length<=120);
    const ids=new Set();
    for(const grant of value.workGrants){
      shape(grant,['id','selfId','bindingId','botId','groupId','memberId','kind','createdAt','expiresAt']);
      expect(token(grant.id)&&!ids.has(grant.id)&&qqString(grant.groupId)&&qqString(grant.memberId)&&
        ['search','draw'].includes(grant.kind)&&millis(grant.createdAt)&&millis(grant.expiresAt)&&
        grant.expiresAt>grant.createdAt&&grant.expiresAt-grant.createdAt<=30*86400000);
      scopeOf({...Object.fromEntries(['selfId','bindingId','botId'].map(key=>[key,grant[key]])),roomKey:'group:'+grant.groupId});
      ids.add(grant.id);
    }
  }
  if(value.qqVerification!==undefined){
    expect(record(value.qqVerification)&&Object.keys(value.qqVerification).length<=120);
    for(const [key,proof] of Object.entries(value.qqVerification)){
      shape(proof,['selfId','bindingId','botId','roomKey','sessionId','at','kind','epoch']);
      const scope=scopeOf(Object.fromEntries(['selfId','bindingId','botId','roomKey'].map(field=>[field,proof[field]])));
      const prefix=key.split(':')[0];
      expect(millis(proof.at)&&(proof.epoch===undefined||millis(proof.epoch))&&
        key===prefix+':'+JSON.stringify([scope.selfId,scope.bindingId,scope.botId,scope.roomKey,proof.sessionId||'']));
      if(prefix==='attempt'||prefix==='ownerPrivate'){
        expect(scope.roomKey.startsWith('private:')&&token(proof.sessionId)&&
          (prefix==='attempt'?['unknown','send_only']:['send_only','round_trip']).includes(proof.kind));
      }else{
        expect(['nativeFace','superFace','longForward','poke','reaction'].includes(prefix)&&proof.kind==='business'&&(proof.sessionId===undefined||token(proof.sessionId)));
      }
    }
  }
  for (const container of [quota,deliveries,social,life,memoryResets,jobs,vision]) {
    expect(container === undefined || record(container));
  }
  if(value.nativeAttempts!==undefined){
    expect(record(value.nativeAttempts)&&Object.keys(value.nativeAttempts).length<=512);
    for(const [key,at] of Object.entries(value.nativeAttempts)){
      const [account,binding,roomKey,message]=tuple(key,4);
      expect(qqString(account)&&token(binding)&&room(roomKey)&&token(message)&&millis(at));
    }
  }
  if (memoryResets) {
    shape(memoryResets,['all','groups']);
    expect(typeof memoryResets.all === 'boolean' && Array.isArray(memoryResets.groups) && memoryResets.groups.every(qqString));
  }
  for (const [key,row] of Object.entries(social ?? {})) {
    const [selfId,bindingId,botId,roomKey]=tuple(key,4);
    scopeOf({selfId,bindingId,botId,roomKey});
    expect(record(row));
  }
  for (const [key,row] of Object.entries(deliveries ?? {})) {
    const [account,binding,roomKey,run,output,index]=tuple(key,6);
    expect(qqString(account) && token(binding) && room(roomKey) && token(run) && token(output) &&
      Number.isInteger(index) && index >= 0 && index < 16 && record(row) && ['unknown','accepted','handled'].includes(row.state) && millis(row.at));
    expect(row.messageIds===undefined || Array.isArray(row.messageIds) && row.messageIds.every(id=>token(id)));
    if(row.peerBotId!==undefined)expect(run==='inbound' && roomKey.startsWith('group:') && qqString(row.peerBotId));
    const related=row.relatedSourceIds;
    if(related!==undefined)expect(run==='inbound' && roomKey.startsWith('group:') && Array.isArray(related) && related.length>0 && related.length<maxInboxRows &&
      new Set(related).size===related.length && related.every(id=>token(id)&&id!==output));
    if(row.state==='handled')expect(related!==undefined && index===0 && row.messageIds===undefined);
  }
  for (const [key,row] of Object.entries(quota ?? {})) {
    const [account,binding,target,...rest]=key.split('/');
    expect(!rest.length && qqString(account) && token(binding) && qqString(target?.replace(/^dm:/u,'')) &&
      record(row) && millis(row.at) && millis(row.count) && millis(row.day));
  }
  if (life) {
    shape(life,lifeKeys);
    expect(life.events===undefined || Array.isArray(life.events) && life.events.length<=400);
    for (const event of life.events ?? []) {
      const owner=record(event) && /^qq:((?:private|group):\d{1,16}):(.+)$/u.exec(event.id);
      expect(owner && token(owner[2]) && millis(event.at) &&
        (event.sourceAt===undefined||millis(event.sourceAt)) && typeof event.text==='string');
      scopeOf({selfId:event.selfId,bindingId:event.bindingId,botId:event.botId,roomKey:owner[1]});
      if(event.organizerSource!==undefined){
        const {senderId,isOwner,label}=event.organizerSource;
        shape(event.organizerSource,['senderId','isOwner','label','omitMemory','omitExperience','semantic']);
        if(event.organizerSource.semantic!==undefined){
          const {memory,impression,experience}=event.organizerSource.semantic;
          shape(event.organizerSource.semantic,['memory','impression','experience']);
          expect((memory===undefined||memory==='retain')&&(impression===undefined||impression==='retain')&&
            (experience===undefined||['daily','shared','work'].includes(experience)));
        }
        for(const key of ['omitMemory','omitExperience'])expect(event.organizerSource[key]===undefined||typeof event.organizerSource[key]==='boolean');
        expect(qqString(senderId)&&typeof isOwner==='boolean'&&millis(event.sourceAt)&&event.text.length<=180&&
          (label===undefined||typeof label==='string'&&label.length<=40)&&
          (!owner[1].startsWith('private:')||owner[1]==='private:'+senderId&&isOwner));
      }
    }
    expect(life.rooms===undefined || record(life.rooms));
    for (const [key,row] of Object.entries(life.rooms ?? {})) {
      const [selfId,bindingId,botId,taskId,senderId,...rest]=key.split('/');
      expect(!rest.length && token(taskId) && qqString(senderId) && record(row) &&
        row.selfId===selfId && row.bindingId===bindingId && row.botId===botId && row.senderId===senderId);
      scopeOf({selfId,bindingId,botId,roomKey:'private:'+senderId});
    }
  }
  jsonTree(value);
}

class LedgerStore {
  constructor(root) {
    this.file=path.join(root,'conversation-ledger.json');
  }

  load(input = {}) {
    shape(input,[]);
    const info=fs.lstatSync(this.file,{throwIfNoEntry:false});
    if (!info) return {conversationState:null,revision:0};
    expect(info.isFile() && info.size <= LEDGER_BYTES + 256);
    const saved=JSON.parse(fs.readFileSync(this.file,'utf8'));
    shape(saved,['format','revision','conversationState']);
    expect(saved.format===1 && Number.isSafeInteger(saved.revision) && saved.revision>0);
    validateLedger(saved.conversationState);
    return {conversationState:saved.conversationState,revision:saved.revision};
  }

  save(input) {
    shape(input,['conversationState','expectedRevision']);
    expect(millis(input.expectedRevision));
    const current=this.load();
    if (current.revision!==input.expectedRevision) throw fault('REVISION_CONFLICT',{currentRevision:current.revision});
    const {conversationState}=input;
    validateLedger(conversationState);
    if (Buffer.byteLength(JSON.stringify(conversationState))>LEDGER_BYTES) {
      throw Object.assign(Error('会话账本超过实例存储上限。'),{rpcCode:-32001,rpcData:{code:'LEDGER_TOO_LARGE'}});
    }
    const revision=current.revision+1;
    expect(Number.isSafeInteger(revision));
    atomicWrite(this.file,JSON.stringify({format:1,conversationState,revision}),{durable:true});
    return {revision};
  }
}

function createLedgerTransfers({now=Date.now,ttl=90000}={}){
  const transfers=new Map();
  const methods=new Set(['ledger/status','ledger/begin','ledger/chunk','ledger/commit','ledger/abort']);
  function clear(){for(const row of transfers.values())clearTimeout(row.timer);transfers.clear();}
  function run(method,input,store){
    if(method==='ledger/status'){
      shape(input,[]);
      const {revision,conversationState}=store.load();
      return {revision,digest:digest(JSON.stringify(conversationState))};
    }
    const bad=()=>{throw fault('LEDGER_TRANSFER_INVALID');};
    const {id}=input;
    if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id))bad();
    for(const [key,value] of transfers)if(now()>=value.expires){clearTimeout(value.timer);transfers.delete(key);}
    let row=transfers.get(id);
    if(method==='ledger/begin'){
      shape(input,['id','digest','bytes','parts','expectedRevision']);
      if(typeof input.digest!=='string'||!/^[0-9a-f]{64}$/u.test(input.digest)
        ||!millis(input.bytes)||input.bytes<2||input.bytes>LEDGER_BYTES
        ||!millis(input.parts)||input.parts<1||input.parts>maxChunks||!millis(input.expectedRevision))bad();
      if(row){
        if(row.digest!==input.digest||row.bytes!==input.bytes||row.parts!==input.parts||row.expectedRevision!==input.expectedRevision)bad();
      }else{
        if([...transfers.values()].filter(x=>!x.result).length>=2)throw fault('LEDGER_TRANSFER_BUSY');
        if(transfers.size>=24){
          const [oldId,old]=[...transfers].find(([,value])=>value.result);
          clearTimeout(old.timer);transfers.delete(oldId);
        }
        row={...input,expires:now()+ttl,chunks:[],size:0};
        row.timer=setTimeout(()=>transfers.delete(id),ttl);row.timer.unref?.();
        transfers.set(id,row);
      }
      return {ok:true};
    }
    if(method==='ledger/abort'){
      shape(input,['id']);
      if(row&&!row.result){clearTimeout(row.timer);transfers.delete(id);}
      return {ok:true};
    }
    if(!row)throw fault('LEDGER_TRANSFER_EXPIRED');
    if(method==='ledger/chunk'){
      shape(input,['id','index','text']);
      const {index,text}=input;
      if(row.result||!millis(index)||index>=row.parts||typeof text!=='string'||!text||text.length>chunkChars||!text.isWellFormed())bad();
      if(index<row.chunks.length){
        if(row.chunks[index]!==text)bad();
        return {ok:true};
      }
      const size=Buffer.byteLength(text);
      if(index!==row.chunks.length||row.size+size>row.bytes)bad();
      row.chunks.push(text);row.size+=size;
      return {ok:true};
    }
    shape(input,['id']);
    if(row.result)return row.result;
    if(row.chunks.length!==row.parts||row.size!==row.bytes)bad();
    const text=row.chunks.join('');
    if(digest(text)!==row.digest)bad();
    let conversationState;
    try{conversationState=JSON.parse(text);}catch{bad();}
    if(JSON.stringify(conversationState)!==text)bad();
    row.result=store.save({conversationState,expectedRevision:row.expectedRevision});
    row.chunks=[];
    return row.result;
  }
  return {has:method=>methods.has(method),run,clear};
}

module.exports={LedgerStore,LEDGER_BYTES,createLedgerTransfers};
