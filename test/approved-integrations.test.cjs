'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createIntegration}=require('../lib/companion-host.cjs');
const {createResearch}=require('../lib/companion-research.cjs');
const {privateLookup}=require('../lib/tickets.cjs');
const {parse,publicText}=require('../lib/outbound.cjs');

test('inline QQ faces use the same validated spans as structured bubbles',()=>{
  const bubble=s=>parse(JSON.stringify({bubbles:[s]}),[],1,false,['14'],['277']).parts;
  assert.deepEqual(bubble('开局了 [face:14]'),[{spans:[{text:'开局了'},{faceId:'14'}]}]);
  assert.deepEqual(bubble('[face:14]开局[superface:277]啦'),bubble([
    {faceId:'14'},{text:'开局'},{superFaceId:'277'},{text:'啦'}
  ]));
  assert.deepEqual(bubble(' [face:14] '),[{faceId:'14'}]);
  assert.deepEqual(bubble('[face:14] [face:14]'),[{spans:[{faceId:'14'},{faceId:'14'}]}]);
  assert.equal(bubble('[face:14]'.repeat(12))[0].spans.length,12);
  for(const invalid of [
    '哦 [face:277]','哦 [superface:14]','哦 [face:014]','哦 [face:14] [face:99]',
    '哦 [face:14][sticker:cat]','[face:14] [FACE:14]','[face:14] [face:xx]',
    '[face:14]'.repeat(13),'哦'.repeat(1001)+'[face:14]','token=secret [face:14]',
    '127.0.[face:14]0.1','[CQ:at,qq=all] [face:14]','NO_REPLY [face:14]',
    '[face:14]{"bubbles":["内部"]}','```json [face:14]'
  ])assert.throws(()=>bubble(invalid),invalid);
  assert.throws(()=>parse(JSON.stringify({bubbles:['开局 [face:14]']}),[],1,false,[]));
  assert.throws(()=>parse(JSON.stringify({bubbles:['开局 [face:14]'],voice:true}),[],1,false,['14']));
});

test('super faces stay explicit and cannot be supplied by an unverified model output',()=>{
  const raw=JSON.stringify({bubbles:[[{text:'看这边'},{superFaceId:'277'}],'[superface:277]']});
  assert.throws(()=>parse(raw,[],3,false,['14','277']),/表情/u);
  assert.deepEqual(parse(raw,[],3,false,['14'],['277']).parts,[
    {spans:[{text:'看这边'},{superFaceId:'277'}]},{superFaceId:'277'}
  ]);
  assert.throws(()=>parse(JSON.stringify({bubbles:['[face:277]']}),[],3,false,['14'],['277']),/校验/u);
});

test('public searches honor the bound approval, preserve attribution and return only safe citations',async()=>{
  const events=[];
  let revoked=false;
  const ticket={id:'ticket',selfId:'42',bindingId:'bound',status:'in_progress',
    sources:[{text:'请查证纸轮构造'},{text:'只用公共博物馆资料'}]};
  const research=createResearch({clean:publicText,privateLookup,
    progress:async()=>events.push('progress'),guard:async()=>{if(revoked)throw Error('revoked');},
    send:async request=>{
      assert.equal(request.callerTool,'qq_research');
      assert.equal(request.callId,'call-1');
      events.push(request.query);
      return {ok:true,results:[
        {title:'公开说明',url:'https://museum.example/spec#one',snippet:'馆藏公开资料'},
        {title:'重复来源',url:'https://museum.example/spec#two',snippet:'重复'},
        {title:'不可见',url:'http://127.0.0.1/spec',snippet:'本机'},
        {title:'不可见',url:'https://museum.example/spec?token=private',snippet:'含凭据'},
        {title:'不可见',url:'https://another.example/spec',snippet:'示例甲的家庭地址'},
      ]};
    }});
  await assert.rejects(research.run({...ticket,status:'pending_review'},'纸轮构造','call-1','qq_research'),/获准/u);
  await assert.rejects(research.run({...ticket,sources:[{text:'查示例甲'},{text:'查他家的详细地址'}]},'示例甲','call-1','qq_research'),/获准/u);
  await assert.rejects(research.run(ticket,'改写的查询','call-1','qq_research'),/获准/u);
  const result=await research.run(ticket,'纸轮构造','call-1','qq_research');
  assert.deepEqual(events,['progress','纸轮构造']);
  assert.deepEqual(result,{status:'ok',results:[{title:'公开说明',url:'https://museum.example/spec',snippet:'馆藏公开资料'}]});
  assert.deepEqual(await research.run(ticket,'纸轮构造','call-2','qq_research'),result);
  assert.equal(events.length,2);
  revoked=true;
  await assert.rejects(research.run(ticket,'纸轮构造','call-3','qq_research'),/revoked/u);
});

test('a host search rejection carries a public failure reason and is never automatically retried',async()=>{
  let calls=0;
  const research=createResearch({clean:publicText,privateLookup,guard:async()=>{},progress:async()=>{},send:async()=>{
    calls++;return {ok:false,errorCode:'QUOTA_EXHAUSTED',message:'not disclosed'};
  }});
  const ticket={id:'ticket',selfId:'42',bindingId:'bound',status:'in_progress',sources:[{text:'纸轮构造'}]};
  assert.deepEqual(await research.run(ticket,'纸轮构造','call','qq_research'),
    {status:'failed',code:'QUOTA_EXHAUSTED',reason:'公开搜索额度已用完',results:[]});
  assert.equal(calls,1);
  assert.equal(research.status().available,false);
});

test('QQ hooks use the submitted task and an immediate local grant check without waiting on host I/O',async()=>{
  let now=100,active=true,guardCalls=0;
  const traces=[];
  const tasks={
    create:async()=>({task:{taskId:'owned-task',revision:0}}),
    send:async()=>({accepted:true,run:{runId:'owned-run',taskId:'owned-task'}}),
    getRun:async()=>{},readMessages:async()=>{},cancel:async()=>{},
  };
  const integration=createIntegration({tasks,now:()=>now,guard:async()=>{guardCalls++;},
    toolGrantCurrent:()=>active,toolTrace:(_,outcome)=>traces.push(outcome)});
  const ref={expires:200},job={id:'test-job',kind:'work',brief:'Read the document'};
  await integration.harness.submit(job,ref);
  const hook=(sessionId,engine='pi',name='will-tool-call',phase='call')=>({
    name,hookId:'hook',data:{sessionId,engine,phase,toolCallId:'tool',isError:phase==='result'},
  });
  assert.equal(integration.toolEvent(hook('other-task')).action,'allow');
  assert.equal(integration.toolEvent(hook('owned-task','codex')).action,'allow');
  assert.equal(integration.toolEvent(hook('owned-task','pi','will-tool-call','result')).action,'allow');
  assert.equal(integration.nativeToolCapability().available,false);
  assert.equal(integration.toolEvent(hook('owned-task')).action,'allow');
  assert.equal(integration.nativeToolCapability().available,true);
  integration.toolEvent(hook('owned-task','pi','did-tool-result','result'));
  integration.toolEvent(hook('owned-task','pi','did-tool-result','result'));
  active=false;
  assert.equal(integration.toolEvent(hook('owned-task','claude-code')).action,'block');
  now=201;
  assert.equal(integration.toolEvent(hook('owned-task')).action,'block');
  assert.equal(integration.toolEvent(hook('owned-task')).action,'block');
  assert.equal(guardCalls,2);
  assert.deepEqual(traces,['ok','error','blocked']);
});
