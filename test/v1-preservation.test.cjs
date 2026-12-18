const test=require('node:test');
const assert=require('node:assert/strict');
const {createHost}=require('../lib/host-im.cjs');
const {build,transcribe}=require('../lib/context-builder.cjs');
const {createSender,parse}=require('../lib/outbound.cjs');
const {createLife}=require('../lib/companion-life.cjs');
const social=require('../lib/social.cjs');
const {batch,createInbox}=require('../lib/inbound.cjs');
const {prepare,needsMedia}=require('../lib/context-builder.cjs');
const e={selfId:'12345',senderId:'23456',messageId:'300',groupId:'34567',roomKey:'group:34567',text:'猫猫',directed:true};
const s={...e,botId:'bot',bindingId:'b',runId:'r',outputId:'o',taskId:'t'};
const cfg={...require('../defaults.json'),ownerUins:['23456'],groupPolicies:{34567:{mode:'smart'}}};
test('group mention batches split on a changed binding epoch, sender, interrupted chain or expired window',()=>{
  const scope={...s,epoch:1,memoryVersion:'1'};
  const first={...e,scope,received:1000,timestamp:1000};
  const second={...first,messageId:'301',previousMessageId:first.messageId,received:1150};
  assert.deepEqual(batch([first,second]).rows.map(row=>row.messageId),['300','301']);
  for(const different of [
    {scope:{...scope,epoch:2}}, {scope:{...scope,memoryVersion:'2'}}, {scope:{...scope,bindingId:'changed'}},
    {senderId:'23457'}, {previousMessageId:'304'}, {received:1450}, {timestamp:5000}, {poke:true}, {hasAttachment:true},
  ]){
    const queue=[first,{...second,...different}];
    assert.equal(batch(queue).rows.length,1);
    assert.equal(queue[0].messageId,'301');
  }
});
test('blocked transcription releases the room, then the original voice returns once with evidence before judgment',async()=>{
  const processed=[],errors=[];
  let release,started=false,reads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const audio={...e,scope:s,audioRefs:[{kind:'voice',id:'clip'}],text:'[语音]'};
  const next={...e,scope:{...s,messageId:'301'},messageId:'301',text:'先回这句'};
  const queue=createInbox({config:()=>cfg,concurrency:1,mediaConcurrency:1,needsMedia,
    trace:(_,err)=>errors.push(err),prepare:r=>prepare({event:r,rows:[r]},cfg,async()=>({}),async()=>{
      reads++;started=true;await gate;return '今天演示很顺利';
    }),handle:async turn=>{
      const room=social.open({},turn.event,turn.event.scope);
      const prompt=social.prompt(turn,room,Date.now());
      const {data}=await build(turn,cfg,async()=>({}));
      processed.push({id:turn.event.messageId,prompt,data,n:turn.rows.length});
    }});
  queue.push(audio);await tick();assert.equal(started,true);
  queue.push(next);queue.push(audio);await tick();
  assert.deepEqual(processed.map(x=>x.id),['301']);assert.doesNotMatch(processed[0].prompt,/今天演示/);
  release();await tick();await tick();
  assert.deepEqual(errors,[]);assert.equal(reads,1);
  assert.deepEqual(processed.map(x=>[x.id,x.n]),[['301',1],['300',1]]);
  assert.match(processed[1].prompt,/今天演示很顺利/);assert.equal(processed[1].data.heard[0].quoted,false);
});
test('audio distinguishes batch members from quotes and all four voices reach judgment',async()=>{
  const rows=Array.from({length:4},(_,i)=>({...e,messageId:String(i),senderName:'甲'+i,audioRefs:[{id:'r'+i,kind:'voice'}]}));
  const {evidence}=await prepare({event:rows[3],rows},cfg,async()=>({}),async ref=>ref.id);
  assert.equal(evidence.heard.length,4);assert.equal(evidence.omittedAudio,0);
  assert.ok(evidence.heard.every(x=>!x.quoted));
  rows[3].quote=rows[1];
  const q=await prepare({event:rows[3],rows:[rows[3]]},cfg,async()=>({}),async ref=>ref.id);
  assert.equal(q.evidence.heard[1].quoted,true);
});
test('revoked authorization while depositing audio prevents the subsequent transcription call',async()=>{
  let valid=true;const calls=[];
  const sdk={send:async req=>{calls.push(req.kind);valid=false;return {ok:true,hash:'voice'};}};
  await assert.rejects(transcribe(sdk,async()=>({base64:'YWJj',done:true}),{id:'one'},'asr',async()=>{
    if(!valid) throw Error('revoked');
  }),/revoked/);
  assert.deepEqual(calls,['deposit_media']);
});
function hostFor(readMessages,outputMessageId='o',options={}){
  const tasks={capabilities:async()=>({companionImLanes:true,messageRelay:true}),listBindings:async()=>[{id:'b',botId:'bot',ownerPaired:true}],listLanes:async()=>[],
    reportStatus:async()=>{},setPairingCandidates:async()=>{},ensureLane:async r=>({...r,isOwnerLane:r.target==='canonical',sessionId:'t',revision:1}),send:async()=>({runId:'r'}),
    getRun:async()=>({runId:'r',taskId:'t',status:'completed',acceptedAt:1000,outputMessageId}),readMessages};
  return createHost({tasks:{...tasks,...options.tasks},config:()=>cfg,changed(){},now:options.now});
}
test('missing progress tag recovers exact assistant output on a later page, sends three bubbles only once',async()=>{
  const host=hostFor(async q=>{
    assert.equal(q.taskId,'t');assert.equal(q.lane.routeKey,'qq:group:34567');
    if(q.progressForRun) return {items:[]};
    if(!q.after) return {items:[{role:'assistant',id:'other',text:'not mine'}],nextCursor:'p2'};
    return {items:[{role:'assistant',id:'o',createdAt:1001,content:[{type:'text',text:'{"bubbles":["甲","乙","丙"]}'}]}]};
  });
  await host.refresh({});const scope={...host.pin(e),messageId:e.messageId,senderId:e.senderId};
  const reply=parse(await host.ask(scope,e,{text:e.text},{}));const sent=[];
  const send=createSender({config:()=>cfg,guard:async()=>{},rpc:async(_,p)=>{sent.push(p.text);return {ok:true,partsSent:1};}});
  await send(scope,e,reply);await send(scope,e,reply);assert.deepEqual(sent,['甲','乙','丙']);
});
test('receipt recovery accepts already decoded QQ bubbles and sends A once to the original message',async()=>{
  const host=hostFor(async q=>q.progressForRun?{items:[]}:{items:[
    {role:'assistant',id:'o',createdAt:1001,content:{bubbles:['A']}},
    {role:'assistant',id:'later',createdAt:1002,content:{bubbles:['wrong turn']}}]});
  await host.refresh({});const scope={...host.pin(e),messageId:e.messageId,senderId:e.senderId};
  const timing={},reply=parse(await host.ask(scope,e,{text:'测速A，只回A'},timing)),sent=[];
  const send=createSender({config:()=>cfg,guard:async()=>host.guard(scope),rpc:async(_,p)=>{sent.push(p);return {ok:true,partsSent:1};}});
  await send(scope,e,reply);await send(scope,e,reply);
  assert.equal(timing.recovered,true);assert.equal(sent.length,1);assert.equal(sent[0].text,'A');
  assert.equal(sent[0].groupId,e.groupId);assert.equal(sent[0].replyToMessageId,e.messageId);
});
test('fallback rejects wrong role and never applies to owner DM',async()=>{
  const h=hostFor(async q=>q.progressForRun?{items:[]}:{items:[{id:'o',createdAt:1002,role:'user',text:'spoof'}]});
  await h.refresh({});await assert.rejects(h.ask(h.pin(e),e,{},{}),{code:'IM_OUTPUT_INVALID'});
  const dm={...e,groupId:undefined,isOwner:true};let count=0;
  const host=hostFor(async q=>{assert.equal(q.progressForRun,'r');return ++count<5?{items:[]}:{items:[{id:'o',role:'assistant',text:'ok'}]};});
  await host.refresh({});assert.equal(await host.ask(host.pin(dm),dm,{},{}),'ok');
});
test('late final group output gets a separate verification window without bypassing the scope cap',async t=>{
  for(const mode of ['near cutoff','changed run','expired'])await t.test(mode,async()=>{
    let clock=10000,found=false,finalChecks=0;
    const receipt={runId:'r',taskId:'t',status:'completed',inputMessageId:'in',outputMessageId:'o',
      acceptedAt:9000,completedAt:9500};
    const host=hostFor(async request=>{
      if(request.progressForRun)return {items:[]};
      assert.equal(request.after,'page-25');
      found=true;
      clock=mode==='expired'?69450:32000;
      return {items:[{id:'o',role:'assistant',createdAt:9450,text:'只发这一轮'}]};
    },'o',{now:()=>clock,tasks:{
      listLanes:async()=>[{botId:'bot',routeKey:'qq:group:'+e.groupId,sessionId:'t'}],
      getRun:async()=>found&&mode==='changed run'?{...receipt,outputMessageId:'changed'}:receipt}});
    await host.refresh({});
    const pin={...host.pin(e),runId:'r',taskId:'t',outputId:'o',lane:{routeKey:'qq:group:'+e.groupId,botId:'bot'}};
    const timing={receipt,readAttempts:30,readSearch:{progress:{pages:4,cursors:new Set()},
      history:{pages:24,after:'page-25',cursors:new Set()}}};
    const recovery=host.recoverPending(pin,timing,async()=>{if(found){finalChecks++;clock+=180;}await host.guard(pin);});
    if(mode==='near cutoff')assert.equal(await recovery,'只发这一轮');
    else await assert.rejects(recovery,{code:mode==='expired'?'IM_SCOPE_EXPIRED':'IM_RUN_CHANGED'});
    assert.equal(finalChecks,1);
  });
});

test('foreground history can verify a result found at the read deadline',async()=>{
  let clock=10000;
  const run={runId:'r',taskId:'t',status:'completed',acceptedAt:9000,completedAt:9500,outputMessageId:'o'};
  const host=hostFor(async request=>{
    assert.equal(request.lane.routeKey,'qq:group:'+e.groupId);
    assert.equal(JSON.parse(request.after).createdAt,run.acceptedAt);
    clock=13200;
    return {items:[{id:'o',role:'assistant',createdAt:9450,text:'本轮'}]};
  },'o',{now:()=>clock,tasks:{capabilities:async()=>({companionImLanes:true,messageRelay:true,runProgress:true}),
    getRun:async()=>run}});
  await host.refresh({});
  assert.equal(await host.ask(host.pin(e),e,{},{deferOutput:true}),'本轮');
});

test('receipt recovery reaches page 49, retains a slow cursor and retries a complete history scan',async t=>{
  for(const [target,slow,again] of [[49,false,false],[5,true,false],[1,false,true]])await t.test(String([target,slow,again]),async()=>{
    let clock=2000,scans=0,sends=0;const pages=[];
    const host=hostFor(async request=>{
      assert.equal(request.taskId,'t');assert.equal(request.lane.routeKey,'qq:group:'+e.groupId);
      if(request.progressForRun){assert.equal(request.progressForRun,'r');return {items:[]};}
      const page=Number(request.after||0)+1;
      if(page===1)scans++;
      pages.push(page);if(slow)clock+=1200;
      if(again&&scans===1)return {items:[]};
      return page===target?{items:[{id:'o',role:'assistant',createdAt:1001,text:'确实是原回复'}]}:{items:[],nextCursor:String(page)};
    },'o',{now:()=>clock,tasks:{send:async()=>{sends++;return {runId:'r'};}}});
    await host.refresh({});assert.equal(await host.ask(host.pin(e),e,{},{}),'确实是原回复');
    assert.equal(sends,1);assert.equal(scans,again?2:1);assert.equal(pages.at(-1),target);
  });
});
test('a binding revocation during fallback prevents any further page read',async()=>{
  let touched=0;
  const host=hostFor(async q=>{
    if(q.progressForRun)return {items:[]};
    touched++;host.invalidate();return {nextCursor:'2',items:[{id:'o',role:'assistant',createdAt:1001,text:'不能发送'}]};
  });
  await host.refresh({});await assert.rejects(host.ask(host.pin(e),e,{},{}),{code:'IM_BINDING_CHANGED'});assert.equal(touched,1);
});
test('missing output ID is observable and never inferred as voluntary silence',async()=>{
  const host=hostFor(async()=>assert.fail(),null);await host.refresh({});await assert.rejects(host.ask(host.pin(e),e,{},{}),{code:'IM_OUTPUT_MISSING'});
});
test('unknown delivery never retries or advances the next bubble',async()=>{
  let calls=0;const send=createSender({guard:async()=>{},rpc:async()=>{calls++;return {};}});
  for(let i=0;i<2;i++) await assert.rejects(send(s,e,{parts:[{text:'a'},{text:'b'}]}));assert.equal(calls,1);
});
test('a definite rejection retries only the same bubble and leaves a durable accepted receipt',async()=>{
  const calls=[],deliveries={};let saved;
  const send=createSender({guard:async()=>{},retryWait:async()=>{},deliveries,save:async()=>{saved=structuredClone(deliveries);},rpc:async(method,params)=>{
    assert.equal(method,'send');assert.equal(Object.values(saved).at(-1).state,'unknown');
    calls.push(params);
    if(calls.length===2)throw Object.assign(Error('OneBot refused the send'),{notSent:true});
    return {ok:true,partsSent:1,messageIds:[String(calls.length)]};
  }});
  const reply={parts:[{text:'甲'},{text:'乙'}]};
  await send(s,e,reply);await send(s,e,reply);
  assert.deepEqual(calls.map(({text,replyToMessageId})=>[text,replyToMessageId]),[['甲','300'],['乙',undefined],['乙',undefined]]);
  assert.deepEqual(Object.values(saved).map(row=>row.messageIds),[['1'],['3']]);
});
test('an exhausted known failure releases only its own receipt, and a timeout stays unknown',async()=>{
  const deliveries={};let saved,calls=0,mode='rejected';
  const send=createSender({guard:async()=>{},retryWait:async()=>{},deliveries,save:async()=>{saved=structuredClone(deliveries);},rpc:async()=>{
    calls++;
    throw Object.assign(Error(mode),{notSent:mode==='rejected'});
  }});
  const reply={parts:[{text:'甲'}]};
  await assert.rejects(send(s,e,reply),{notSent:true});
  assert.equal(calls,2);assert.deepEqual(saved,{});
  mode='timeout';await assert.rejects(send(s,e,reply),{notSent:false});
  assert.equal(calls,3);assert.equal(Object.values(saved)[0].state,'unknown');
  await assert.rejects(send(s,e,reply),{notSent:false});assert.equal(calls,3);
});
test('retry rechecks the original scope after waiting and removes an intent that never reached QQ',async()=>{
  let calls=0,revoked=false;
  const deliveries={};let saved;
  const send=createSender({deliveries,save:async()=>{saved=structuredClone(deliveries);},retryWait:async()=>{revoked=true;},
    guard:async()=>{if(revoked)throw Error('binding revoked');},rpc:async()=>{
      calls++;throw Object.assign(Error('OneBot offline'),{notSent:true});
    }});
  await assert.rejects(send(s,e,{parts:[{text:'甲'}]}),{message:'binding revoked',notSent:true});
  assert.equal(calls,1);assert.deepEqual(saved,{});
});
test('a matched legacy receipt blocks the same original message even if the host produces a different run',async()=>{
  const oldKey=JSON.stringify([e.selfId,s.bindingId,e.roomKey,s.runId,s.outputId,0]);
  const deliveries={[oldKey]:{state:'unknown',at:1}};let saved;
  const send=createSender({guard:async()=>{},deliveries,save:async()=>{saved=structuredClone(deliveries);},rpc:async()=>assert.fail('duplicate QQ send')});
  const reply={parts:[{text:'甲'}]};
  await assert.rejects(send(s,e,reply),{notSent:false});
  assert.equal(saved[JSON.stringify([e.selfId,s.bindingId,e.roomKey,'inbound',e.messageId,0])].state,'unknown');
  await assert.rejects(send({...s,runId:'new-run',outputId:'new-output'},e,reply),{notSent:false});
});
test('object links, quote audio, fourth image, distinct frames and less recent sticker reach actual input',async()=>{
  const event={...e,links:[{url:'https://example.org/'}],images:['1','2','3','4'],videoFrames:['a'.repeat(24)+'.png'],videos:[{frameImage:'a'.repeat(24)+'.png'}],quote:{audioRefs:[{kind:'voice',id:'r'}]}};
  const rpc=async(m,p)=>{
    if(m==='media/fetch_link_preview'){assert.equal(p.url,event.links[0].url);return {title:'周一',excerpt:'改到周二'};}
    if(m==='stickers/list') return {items:Array.from({length:100},(_,i)=>({id:'s'+i,caption:i===99?'猫猫':'无'}))};
    if(m==='image/fetch'||m==='media/fetch_video_frame')return {base64:'abcd'};
    return {};
  };
  const {input,choices}=await build({event,rows:[event]},cfg,rpc,async()=> '周四演示');
  assert.match(input.context,/改到周二/);assert.match(input.context,/周四演示/);assert.equal(input.attachments.length,5);assert.equal(choices[0].id,'s99');
});
test('transcription streams chunks into a managed hash, fails closed if disabled',async()=>{
  const sdk={send:async r=>{if(r.kind==='deposit_media'){assert.equal(r.data,'YWJj');return {ok:true,hash:'audio'};}
    assert.equal(r.audioHash,'audio');assert.equal(r.operation,'audio.transcribe');return {ok:true,status:200,body:'{"text":"今天"}'};}};
  const rpc=async(_,p)=>p.offset===2?{done:true,base64:'Jj'}:{done:false,base64:'YW'};
  assert.equal(await transcribe(sdk,rpc,{id:'1'},'asr'),'今天');await assert.rejects(transcribe(sdk,rpc,{},''));
});
test('distinct questions stay separate, smart chooses earlier sender without transferring authority',()=>{
  const other={...e,messageId:'301',senderId:'23457',scope:s};const queue=[{...e,scope:s},other];assert.equal(batch(queue).rows.length,1);
  const rows=[e,other].map(x=>({...x,directed:false}));const room=social.open({},e,s);
  const out=social.interpret({kind:'smart',rows,event:rows[1]},room,{confidence:.95,index:0,reply:true},1000);
  assert.equal(out.event.messageId,'300');assert.equal(out.event.isOwner,undefined);
});
test('hurt persists, apology repairs, repetition does not compound, another room sees none',()=>{
  const db={},room=social.open(db,e,s),turn={event:e,rows:[e]};const result={confidence:.99,mood:'hurt',aboutMe:true};
  assert.match(social.interpret(turn,room,result,1000).emotion,/委屈/);social.interpret(turn,room,result,2000);
  assert.equal(room.people[e.senderId].trust,-.25);assert.equal(social.decay(room.people[e.senderId],86400000),'');
  const apology={...e,messageId:'302'};
  assert.match(social.interpret({event:apology,rows:[apology]},room,{...result,mood:'repair'},3000).emotion,/误会/);
  assert.equal(social.open(db,{...e,roomKey:'group:55555'},s).people[e.senderId],undefined);
});

test('group context and social prompts mask sensitive fields in quotes, forwarded text and batch input',async()=>{
  const groupId='1101',event={groupId,text:'计划改到周四 owner@example.invalid',senderId:'1401',
    senderName:'测试',messageId:'1',quote:{text:'密码=fixture-private'},forwardText:'看这里 https://example.invalid/?token=fixture-token',
    files:[{name:'报告.txt',textPreview:'报告结尾 C:/Users/Test/private.txt'}]};
  const earlier={...event,messageId:'0',text:'api_key=fixture-key'};
  const turn={event,rows:[earlier,event],kind:'smart'};
  const room=social.open({}, {...event,selfId:'1301',roomKey:'group:'+groupId}, {bindingId:'binding',botId:'bot'});
  const prompt=social.prompt(turn,room,0,'');
  const {input,data}=await build(turn,{groupPolicies:{[groupId]:{mode:'smart'}}},async()=>({items:[]}));
  const all=JSON.stringify([prompt,input,data]);
  assert.doesNotMatch(all,/owner@example|fixture-private|fixture-token|fixture-key|private\.txt/u);
  assert.match(input.text,/计划改到周四 \[邮箱\]/u);
  assert.deepEqual(data.quote,{speaker:{role:'unknown'},text:'[凭据]'});
  assert.match(data.forward[0],/受保护链接/u);
  assert.match(data.files[0].preview,/报告结尾 \[本机路径\]/u);
});
test('private care must be an original quote and confirmed delivery precedes contact count',async()=>{
  const state={},dm={...e,text:'明天演示',roomKey:'private:23456',isOwner:true,groupId:undefined},scope={...s,lane:{routeKey:'qq:dm:23456'}};
  const room=social.open({},dm,scope);let time=Date.parse('2026-12-16T03:00:00Z');
  social.interpret({event:dm,rows:[dm]},room,{confidence:1,care:'明天演示',afterHours:3},time);
  const life=createLife({state,config:()=>cfg,now:()=>time,save:async()=>{},rpc:async()=>({items:[]}),trace(){},
    decide:async d=>d.privateFollowUp?{text:d.topic}:{},contact:async row=>{assert.equal(row.unanswered,0);return [{ok:true,partsSent:1}];}});
  life.observe(dm,scope,room.care);time+=4*3600000;await life.heartbeat();assert.equal(Object.values(state.rooms)[0].unanswered,1);
});

test('only real experience sources can start an interest and only an active permitted room may share it',async()=>{
  const time=Date.parse('2026-12-16T03:00:00Z');const room=social.open({},e,s);
  room.proof={};social.remember(room,[e,{...e,messageId:'a'},{...e,messageId:'b'}],time-60000);
  social.recordExperience(room,e,{}, {links:[{body:'本群音乐分享',url:'https://example.org/'}],heard:[]},time-50000);
  await social.reflect(room,async()=>({source:'fake',interest:'虚构'}),time);assert.equal(room.interests,undefined);
  await social.reflect(room,async()=>({source:e.messageId,interest:'鼓点'}),time);
  const opt={...cfg.life,proactiveGroupEnabled:true};
  assert.equal(social.mayShare(room,opt,{mode:'smart'},time),true);
  assert.equal(social.mayShare(room,opt,{mode:'smart',groupRole:'work'},time),false);
  assert.equal(social.mayShare(room,opt,{mode:'mention'},time),false);
  social.sent(room,[{text:'我也喜欢'}],time);assert.equal(social.mayShare(room,opt,{mode:'smart'},time),false);
});
test('timestamped frames and forwarded audio retain provenance and omit cache paths',async()=>{
 const frameImage='c'.repeat(24)+'.png';
 const event={...e,videos:[{frames:[{frameImage,atSec:4.4}]}],audioRefs:[{id:'ref',kind:'video'}],audioSources:[{id:'ref',kind:'forward'}],forwardTail:'更正',files:[{textPreview:'前'.repeat(2000)+'最后一行',cachePath:'private-cache'}]};
 const {data,input}=await build({event,rows:[event]},cfg,async m=>m==='media/fetch_video_frame'?{base64:'abcd'}:{},async()=> '这是引用');
 assert.deepEqual(data.frameTimes,[4.4]);assert.equal(data.heard[0].forwarded,true);assert.match(input.context,/最后一行/);assert.doesNotMatch(input.context,/private-cache/);
});
