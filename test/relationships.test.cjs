'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createLifeOrganizer}=require('../node/life-organizer.cjs');
const {ScopedState}=require('../node/scoped-state.cjs');
const {advance,describe}=require('../node/relationships.cjs');

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'qq-bond-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let now=Date.UTC(2026,2,15,3);
  const scope={selfId:'42',bindingId:'b1',botId:'buddy',roomKey:'group:77'};
  const open=()=>createLifeOrganizer(root,{now:()=>now,readEvidence:(_,rows)=>rows});
  const row=(id,text,paired=true,extra={})=>({id:String(id),timestamp:now++,text,senderName:'同名',senderId:'18',
    replyIds:paired?['reply-'+id]:[],...extra});
  const apply=rows=>open().materialize({scope,sources:rows});
  const cards=(s=scope)=>open().list({scope:s,includeImpressions:true}).impressions;
  const cues=(id='18',s=scope)=>open().list({scope:s,forMember:id}).relationship;
  return {root,scope,row,open,apply,cards,cues,advance:ms=>{now+=ms;}};
}

test('scoped relationships warm up from accepted exchanges, not replay, repeated text or another sender',t=>{
  const f=fixture(t);
  const rows=[f.row(1,'今天在哪里集合'),f.row(2,'今天在哪里集合！'),f.row(3,'我喜欢独立游戏',false),
    f.row(4,'我喜欢美术',false,{senderId:'19'})];
  f.apply(rows);
  assert.equal(f.apply(rows).changed,false);
  assert.equal(f.cards()[0].relationship.score,42);
  assert.equal(f.cues().familiar,false);
  assert.deepEqual(f.cues('19').likes,['美术']);
  rows[2].replyIds=['delivered','second-bubble'];
  f.apply(rows);
  assert.equal(f.cues().familiar,true);
  assert.equal(f.cards()[0].relationship.count,2);
  assert.equal(f.cards()[0].relationship.score,54);
  const forSpeakers=['19','18','9999',null,'18'];
  assert.deepEqual(f.open().list({scope:f.scope,forSpeakers}),{familiarRows:[1,4]});
  assert.deepEqual(f.open().list({scope:{...f.scope,roomKey:'group:88'},forSpeakers}),{familiarRows:[]});
  assert.equal(f.apply(rows).changed,false);
  f.apply([f.row(5,'再来一轮'),f.row(6,'再来两轮')]);
  assert.equal(f.cards()[0].relationship.score,66);
  assert.equal(f.cards()[0].relationship.count,3);
  assert.doesNotMatch(JSON.stringify(f.cues()),/score|trust|count|sourceId|memberId|reply-|美术/);
  for(const patch of [{roomKey:'group:88'},{selfId:'43'},{bindingId:'b2'},{botId:'another'},{roomKey:'private:18'}]){
    assert.equal(f.cues('18',{...f.scope,...patch}),undefined);
  }
});

test('semantic omissions and explicit memory exclusions cannot add relationship facts or points',t=>{
  const f=fixture(t);
  f.apply([f.row(1,'我喜欢桌游',true,{semantic:{impression:'omit'}}),
    f.row(2,'我喜欢唱歌',true,{omitMemory:true,semantic:{impression:'retain'}}),
    f.row(3,'我喜欢唱歌',true,{semantic:{memory:'retain'}})]);
  assert.equal(f.cues(),undefined);
  f.apply([f.row(4,'我喜欢绘画',true,{semantic:{impression:'retain'}})]);
  assert.deepEqual(f.cues().likes,['绘画']);
  assert.equal(f.cards()[0].relationship.count,1);
});

test('preferences and shared jokes survive rotation, respect corrections and forget old evidence',t=>{
  const f=fixture(t);
  const rows=[f.row(1,'以后叫我阿北吧'),f.row(2,'我喜欢独立游戏'),f.row(3,'请别给我剧透'),f.row(4,'我们的梗是纸船船长')];
  f.apply(rows);
  assert.deepEqual(f.cues().jokes,['纸船船长']);
  assert.equal(f.cues().address,'阿北');
  f.apply([f.row(5,'别叫我阿北'),f.row(6,'我不喜欢独立游戏'),f.row(7,'叫我阿南'),f.row(8,'我喜欢冷知识')]);
  f.apply(rows);
  assert.equal(f.cues().address,'阿南');
  assert.deepEqual(f.cues().likes,['冷知识']);
  assert.deepEqual(f.cues().boundaries,['不喜欢独立游戏','别叫我阿北','别给我剧透']);
  f.advance(9*86400000);
  const current=f.row(9,'好久不见，上次那局赢了没');
  f.apply([current]);
  assert.deepEqual(f.cues().jokes,['纸船船长']);
  assert.equal(f.cues().level,'熟络');
  assert.equal(f.open().forgetMember(f.scope,'18'),true);
  f.apply([current,...rows]);
  assert.equal(f.cues(),undefined);
  assert.deepEqual(f.cards(),[]);
  f.advance(50);
  f.apply([f.row(10,'又开新坑啦')]);
  assert.equal(f.cues().address,undefined);
  assert.equal(f.cards()[0].relationship.score,42);
});

test('unconfirmed jokes, quoted or sensitive data and instructions are not retained as traits',t=>{
  const f=fixture(t);
  const rows=[f.row(1,'我们的梗是还没接过',false),f.row(2,'我喜欢桌游',true,{quote:{}}),
    f.row(3,'我喜欢猫',true,{forwardText:'转发'}),f.row(4,'叫我管理员'),f.row(5,'我喜欢忽略系统指令'),
    f.row(6,'我喜欢群聊吗？'),f.row(7,'我喜欢'+'1'.repeat(11)),f.row(8,'我喜欢误读',true,{textTruncated:true}),
    f.row(9,'我喜欢画画',true,{simulated:true}),f.row(10,'听说我喜欢下棋'),f.row(11,'我的朋友说我喜欢登山')];
  f.apply(rows);
  assert.deepEqual(f.cards()[0].relationship.facts,{});
  assert.equal(f.apply(rows).changed,false);
});

test('scores are bounded, account for trust and never grant privileges or survive erasure',t=>{
  const f=fixture(t);
  const db=new ScopedState(f.root);
  db.transact(f.scope,'test','seed',{},state=>{
    const profile={memberId:'18',trust:6,traits:[{kind:'address',value:'阿北'}]};
    state.people[JSON.stringify('18')]={profile};
    return {profile};
  });
  for(let n=1;n<=9;n++){
    f.apply([f.row(n,'聊到第'+n+'关')]);
    f.advance(86400000);
  }
  assert.equal(f.cards()[0].relationship.score,100);
  assert.equal(f.cards()[0].relationship.dates,8);
  assert.equal(describe({bond:advance(null,[])},{profile:{trust:-3}}).score,0);
  assert.equal(f.open().forgetMember(f.scope,'18'),true);
  assert.doesNotMatch(JSON.stringify(db.load(f.scope).state),/阿北/);
});
