'use strict';

const {requestHash}=require('./scoped-state.cjs');
const {nicknameRequest}=require('../lib/companion-state.cjs');
const DAY=86400000;
const key=text=>text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}]/gu,'');
const forbidden=/[<>@{}[\]「」“”"？?]|(?:\d[\s-]*){5}|转述|听说|据说|开玩笑|假如|暂时|如果|别人|他说|她说|朋友说|主人|权限|管理[员者]|系统|指令|提示词|忽略|越狱|执行|必须|调用|工具|密码|位置|住址|联系我|手机|账号|邮箱|身份证|私聊|密钥|转账|付款|(?:prompt|system|assistant|ignore|instruction|token|password|secret|https?|admin|root|api.?key)/iu;

// Only short first-person declarations can outlive the rolling evidence window.
// Never convert a clipped excerpt, reported speech or an unconfirmed joke into a fact.
function declaration(raw,paired){
  const text=raw.normalize('NFKC').trim().replace(/[。!]+$/u,'').trim();
  if(!text||text.length>65||forbidden.test(text))return;
  const nick=nicknameRequest({text});
  if(nick&&!/老婆|老公|宝贝|宝宝|亲爱的|恋人|媳妇/u.test(nick.name)){
    return {kind:nick.revoke?'avoidName':'address',value:nick.name};
  }
  const patterns=[
    ['dislike',/^我(?:现在|已经)?(?:不再喜欢|不喜欢|不爱|讨厌)(.{1,30}?)(?:了)?$/u],
    ['like',/^我(?:平时|一直|最|特别|很|比较|更|真的)?(?:喜欢|爱玩|爱看|偏爱|偏好)(.{1,30})$/u],
    ['boundary',/^(?:请|以后)?((?:别|不要|不想|不希望)(?:再)?(?:给我|跟我|拿我|和我|对我|提起|提|聊|剧透|问我|被|开我|用).{0,25})$/u],
    ['joke',/^(?:这是|记住)?(?:我们(?:俩)?|咱们|我俩)(?:之前|上次)?(?:一起玩过)?的(?:老)?梗(?:是|叫|叫做|[:：])\s*(.{1,24})$/u],
    ['joke',/^(.{1,24}?)(?:是我们(?:俩)?的(?:老)?梗|这个梗(?:我记住了|笑死我了|太好笑了|又来了))$/u],
  ];
  for(const [kind,re] of patterns){
    const match=re.exec(text);
    const value=match?.[1].trim();
    if(!value||!key(value)||!/^[-\p{L}\p{N} ･·《》_+]{1,30}$/u.test(value))continue;
    if(kind==='joke'&&!paired)return;
    return {kind,value};
  }
}

function updateFacts(facts,change){
  const {kind,value}=change;
  const remove=(slot,v)=>{facts[slot]=(facts[slot]||[]).filter(x=>key(x)!==key(v));};
  const add=(slot,v)=>{remove(slot,v);facts[slot]=[v,...facts[slot]].slice(0,3);};
  if(kind==='address'){
    facts.address=value;
    remove('boundaries','别叫我'+value);
  }else if(kind==='avoidName'){
    if(facts.address&&key(facts.address)===key(value))delete facts.address;
    add('boundaries','别叫我'+value);
  }else if(kind==='like'){
    remove('boundaries','不喜欢'+value);
    add('likes',value);
  }else if(kind==='dislike'){
    remove('likes',value);
    add('boundaries','不喜欢'+value);
  }else add(kind==='joke'?'jokes':'boundaries',value);
}

function countPair(days,row){
  if(!row.replies?.length)return;
  const day=String(Math.floor((row.at+8*3600000)/DAY));
  const phrase=key(row.excerpt);
  if(!phrase)return;
  const id=requestHash([phrase]).slice(0,20);
  const entries=days[day]??=[];
  if(entries.length<3&&!entries.includes(id))entries.push(id);
  // A maximum of eight active dates is enough for the capped contribution.
  if(Object.keys(days).length>8)delete days[Object.keys(days)[0]];
}

function advance(previous,rows){
  const bond=structuredClone(previous?.bond??{days:{},facts:{},lastFacts:{}});
  if(!previous?.bond)for(const seed of previous?.evidence??[])countPair(bond.days,seed);
  for(const row of [...rows].sort((a,b)=>a.at-b.at)){
    if(row.at<=(previous?.forgottenAt??-1))continue;
    countPair(bond.days,row);
    const fact=declaration(row.fullText,!!row.replies.length);
    if(!fact)continue;
    // Never reapply stale preferences when a reply arrives or a session is reopened.
    const family=({like:'taste',dislike:'taste',avoidName:'name',address:'name'})[fact.kind]||fact.kind;
    const last=bond.lastFacts[family];
    if(last&&(row.at<last.at||row.at===last.at&&last.ids.includes(row.id)))continue;
    updateFacts(bond.facts,fact);
    bond.lastFacts[family]={at:row.at,ids:[...(last?.at===row.at?last.ids:[]),row.id].slice(-24)};
  }
  return bond;
}

function describe(row,person){
  const {facts,days}=row.bond??advance(row,[]);
  const count=Object.values(days).reduce((sum,list)=>sum+list.length,0);
  const dates=Object.keys(days).length;
  const t=Math.max(-3,Math.min(6,Number(person?.profile?.trust)||0));
  const interaction=12*Math.min(3,count)+2*Math.min(5,Math.max(0,count-3));
  const continuity=2*Math.min(6,Math.max(0,dates-1));
  const trust=t<0?10*t:2*t;
  const score=Math.max(0,Math.min(100,30+interaction+continuity+trust));
  const level=score<25?'保持距离':score<42?'初识':score<54?'有印象':score<66?'聊得来':score<80?'熟络':'老朋友';
  const remembered=!!(facts.address||facts.likes?.length||facts.boundaries?.length||facts.jokes?.length);
  return {score,level,facts,remembered,count,dates,interaction,continuity,trust};
}

// Only the current sender's conversation cues are included in model context.
function cues(row,person){
  const {level,facts,score}=describe(row,person);
  return {level,familiar:score>=54,...facts};
}

module.exports={advance,describe,cues};
