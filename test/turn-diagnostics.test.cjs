'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {createTurnDiagnostics}=require('../node/turn-diagnostics.cjs');

test('legacy judgment pairs collapse before paging without losing the timeout or the route',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-old-judgment-'));
  const log=createTurnDiagnostics(dir);
  t.after(()=>{log.close();fs.rmSync(dir,{recursive:true,force:true});});
  const turn=randomUUID(),scope={selfId:'2301',bindingId:'sample-binding',botId:'sample-buddy',roomKey:'group:2319'};
  const outside={...scope,roomKey:'group:2320'};
  const row={scope,turn,stage:'judgment'};
  log.record({...row,status:'timeout',route:{purpose:'judge',actual:{model:'deepseek-flash'}}});
  log.record({...row,status:'degraded',reason:'TIMEOUT',elapsed:754});
  log.record({...row,scope:outside,status:'error',reason:'NO_CANDIDATE'});
  const list=log.list({scopes:[scope],limit:1});
  assert.equal(list.nextCursor,null);
  assert.equal(list.incidents.length,1);
  assert.equal(list.incidents[0].reason,'TIMEOUT');
  assert.equal(list.items[0].elapsed,754);
  assert.equal(list.items[0].route.actual.model,'deepseek-flash');
  assert.equal(log.list({scopes:[scope,outside]}).items.length,2);
  assert.equal(log.list({scopes:[scope],onlyRoutes:true,problem:'timeout'}).items.length,1);
});

test('diagnostics persist only approved fields, isolate scopes and count unique turns',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-diagnostics-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let now=Date.now();
  const log=createTurnDiagnostics(dir,{now:()=>now,rowLimit:12});
  t.after(()=>log.close());
  const turn=randomUUID(),scope={selfId:'2301',bindingId:'sample-binding',botId:'sample-buddy',roomKey:'group:2319'};
  const outside={...scope,roomKey:'private:2302'};
  const marker='SYNTHETIC_PRIVATE_MARKER';
  const write=(stage,status,extra={})=>log.record({scope,turn,stage,status,...extra});
  write('context','ok',{persona:{configured:true,length:12,version:8,effective:marker},text:marker,token:marker});
  write('judgment','unverified',{route:{purpose:'judge',requested:{model:'gpt-4o',providerId:marker},actual:{model:'gpt-4o'},
    verification:'unverified',source:'response'},reason:marker,runId:marker});
  for(let i=0;i<2;i++)write('fetch','missing',{reason:'IM_OUTPUT_UNAVAILABLE',elapsed:735,attempts:i+1});
  write('recovery','recovered',{elapsed:1000});
  write('turn','silent');
  write('reserve','error',{reason:'INVALID_REQUEST',error:{message:marker,requestBytes:262166,requestLimit:262144,
    frames:['main.js:31:27','lib/companion-ledger.cjs:50:18','C:/private/main.js:31:27',marker]}});
  write('submit','error',{reason:marker,error:{message:marker,frames:[marker]}});
  log.record({scope:outside,turn:randomUUID(),stage:'ack',status:'unknown',reason:'DELIVERY_UNKNOWN'});
  log.flush();
  const disk=fs.readFileSync(path.join(dir,'turn-diagnostics.json'),'utf8');
  for(const blocked of [marker,scope.roomKey,scope.selfId,scope.bindingId,scope.botId,'DELIVERY_UNKNOWN_RAW'])assert.ok(!disk.includes(blocked));
  const restarted=createTurnDiagnostics(dir,{now:()=>now,rowLimit:12});
  t.after(()=>restarted.close());
  const list=restarted.list({scopes:[scope],limit:20});
  assert.equal(list.incidents.find(row=>row.reason==='IM_OUTPUT_UNAVAILABLE').count,1);
  assert.equal(list.recovered,1);
  assert.equal(list.failed,0);
  assert.ok(!list.items.some(row=>row.reason==='DELIVERY_UNKNOWN'));
  assert.deepEqual(list.items.find(row=>row.stage==='context').persona,{configured:true,length:12,version:8});
  assert.equal(list.items.find(row=>row.stage==='judgment').route.actual.providerId,null);
  assert.equal(list.items.find(row=>row.stage==='reserve').reason,'INVALID_REQUEST');
  assert.deepEqual(list.items.find(row=>row.stage==='reserve').error,{
    message:'宿主拒绝请求参数。',requestBytes:262166,requestLimit:262144,frames:['main.js:31:27','lib/companion-ledger.cjs:50:18']});
  assert.equal(list.items.find(row=>row.stage==='submit').reason,'UNCLASSIFIED');
  assert.equal(restarted.list({scopes:[scope],purpose:'judge',onlyRoutes:true}).items.length,1);
  assert.equal(restarted.list({scopes:[scope],problem:'session'}).items.length,2);
  now+=8*86400000;restarted.flush();
  assert.equal(restarted.list({scopes:[scope]}).items.length,0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'turn-diagnostics.json'))).rows.length,0);
});
