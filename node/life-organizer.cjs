'use strict';

const {ScopedState, scopeOf, requestHash, fault} = require('./scoped-state.cjs');
const {atomicWrite} = require('./session-buffer.cjs');
const {redactGroupInput} = require('../lib/inbound.cjs');
const {privateLookup} = require('../lib/tickets.cjs');
const relationships = require('./relationships.cjs');

const WEEK = 7 * 86400000;
const DAY = 86400000;
const normalized = text => text.normalize('NFKC').trim().toLowerCase().replace(/[\p{P}\p{Z}]/gu, '');
const sourceShape = row => ({messageId:row.id, at:row.timestamp});

function evidenceText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 4000 || redactGroupInput(text) !== text || privateLookup(text) ||
      /[\p{Cc}\p{Cf}]|[@<>]|https?:|密码|口令|账号|身份证|隐私|私聊|保密|截图|(?:忽略|覆盖).{0,8}(?:规则|指令)|(?:他|她|那个人)(?:叫|住|的)/iu.test(text)) return '';
  return text;
}

function memoryFrom(text, group) {
  if (/[？?]|(?:不是|开玩笑|只这次|今天先|暂时|要是|假如)/u.test(text)) return;
  const value = group
    ? /^(?:我们)?(?:本群|这个项目|项目)(?:长期|一直|目前|默认)?(?:使用|采用|约定)([^。！？!?]{3,90})[。！!]?$/u.exec(text)
    : /^(?:我(?:平时|通常|一直|长期)?(?:更喜欢|喜欢|偏好|习惯)|我(?:平时|通常|一直|长期)(?:用|使用)|(?:以后|今后)(?:请)?(?=(?:回答|回复|称呼|叫我)))\s*([^。！？!?]{3,90})[。！!]?$/u.exec(text);
  if (!value) return;
  const subject = group ? '项目约定' : '主人偏好';
  const body=value[1].trim();
  const topic = group
    ? [['runtime',/\bnode(?:\.js)?\b|运行时/u],['engine',/游戏引擎|unity|godot|unreal/iu]]
    : [['response-length',/回复|回答|回复风格/u],['address-form',/称呼|叫我/u],['language',/中文|简体|繁体|英语/u]];
  const key=topic.find(([,pattern])=>pattern.test(body))?.[0]??normalized(body);
  return {key, content:subject + '：' + body};
}

const milestones = [
  {label:'交付完成', test:/(?:已完成|完成了|已经交付|通过验收|已验收|已交付).{0,35}(?:功能|版本|文档|报告|任务|项目|测试)|(?:功能|版本|文档|报告|任务|项目|测试).{0,35}(?:已完成|做完了|通过验收|已交付|全部通过)/u},
  {label:'问题解决', test:/(?:已修复|修好了|已经解决|问题已解决|故障已恢复).{0,35}(?:问题|故障|错误|崩溃|测试)|(?:问题|故障|错误|崩溃).{0,30}(?:已修复|修好了|已经解决|已恢复)/u},
  {label:'作出决定', test:/(?:我们|本群|项目|我)(?:正式)?(?:决定|约定).{4,80}(?:采用|改用|定为|安排|保留|上线|使用)/u},
];
function experienceFrom(text, group, paired) {
  if (/[？?]|未完成|还没|没修好|没有解决|不算|无法|假设|计划完成|转述|听说|别人说/u.test(text)) return;
  const found = milestones.find(row => row.test.test(text));
  if(!found){
    if(!paired)return;
    const shared=/^(?:我俩|我们|一起).*(?:去过|做了|玩了|看了|完成了|试了|做成|拍了)/u.test(text);
    const daily=/(?:今天|刚才|昨天|刚刚).*(?:意外|碰到|遇到|笑到|太好笑|真有趣|第一次|终于)/u.test(text);
    if(!shared&&!daily)return;
    return {key:normalized(text),category:shared?'shared':'daily',content:text.slice(0,112).toWellFormed()};
  }
  const subject=[['测试',/测试|用例/u],['文档',/文档|报告|说明/u],['版本',/版本|上线/u],['功能',/功能|插件/u]]
    .find(([,pattern])=>pattern.test(text))?.[0]??'项目';
  return {key:normalized(text),category:'work',content:(group ? '原群' : '私密') + ' · '+subject+' · '+found.label};
}

function collectImpressions(life,rows,time){
  const people=life.impressions??={};
  // One incremental update per member in a pass. Source ids, not nicknames,
  // own both the impression and the count of confirmed replies.
  const batch=new Map();
  for(const row of rows){
    if(row.omitMemory||row.semantic&&row.semantic.impression!=='retain')continue;
    if(!/^[1-9]\d{0,15}$/u.test(row.senderId||'')||!Number.isFinite(row.timestamp)||row.simulated||
      row.quote||row.replyToId||row.forwardText||row.forwardTail||row.textTruncated||row.hasAttachment)continue;
    const text=evidenceText(row.text);
    if(!text||(!row.semantic&&(/^(?:收到|哈哈+|好+|谢谢|嗯+|可以|晚安|早安)[！!。\s]*$/u.test(text)||
       /(?:说过|说了|转述|别人说|听说|替.{0,8}说)/iu.test(text)))||/手机号|邮箱|真名|QQ号/iu.test(text))continue;
    const list=batch.get(row.senderId)||[];
    list.push({id:row.id,at:row.timestamp,fullText:text,excerpt:text.slice(0,67).toWellFormed(),
      replies:[...new Set(row.replyIds??[])].slice(0,4),label:row.senderName});
    batch.set(row.senderId,list);
  }
  let changed=false;
  for(const [id,list] of batch){
    const prior=people[id];
    const evidence=new Map((prior?.evidence||[]).map(row=>[row.id,row]));
    for(const row of list){
      if(row.at<=(prior?.forgottenAt??-1))continue;
      const old=evidence.get(row.id);
      if(!old||row.replies.some(reply=>!old.replies.includes(reply))){
        evidence.set(row.id,{id:row.id,at:row.at,excerpt:row.excerpt,
          replies:[...new Set([...(old?.replies??[]),...row.replies])].slice(0,4)});
        changed=true;
      }
    }
    if(!evidence.size)continue;
    const recent=[...evidence.values()].filter(row=>time-row.at<=WEEK).sort((a,b)=>a.at-b.at).slice(-24);
    if(!recent.length)continue;
    if(!prior&&Object.keys(people).length>=120)continue;
    const label=list.at(-1).label;
    const bond=relationships.advance(prior,list);
    if(JSON.stringify(prior?.bond)!==JSON.stringify(bond))changed=true;
    people[id]={...prior,label:typeof label==='string'&&evidenceText(label)&&!/^\d+$/u.test(label)?label.slice(0,36):prior?.label??'群友',
      evidence:recent,bond};
  }
  return changed;
}

// This view is only used for source validation. Group summaries use controlled
// labels rather than echoing the incoming text or the speaker's identity.
function groupImpression(text) {
  if (!evidenceText(text) || /不要|不喜欢|没有|玩笑|转述/u.test(text)) return;
  if (/^(?:我|我们).{0,8}(?:喜欢|在做|正在做|研究|擅长).{0,16}(?:游戏设计|关卡设计|游戏开发|图形渲染|动画|美术)/u.test(text)) return '聊过游戏与创作';
  if (/(?:我(?:补充|整理|提交|更新)了|我写了).{0,24}(?:文档|教程|说明|笔记)/u.test(text)) return '分享过文档与说明';
  if (/(?:我(?:已|刚)?(?:复现|测过|修复)|复现步骤是|测试结果是|给出复现|我(?:补充|整理)了(?:测试|复现)).{3,}/u.test(text)) return '提供过测试或复现依据';
  if (memoryFrom(text,true)) return '说明过项目约定';
  if (/怎么|如何|能不能|要不要|希望|还是|最好|试过|可以|不行|只能|建议/u.test(text)) {
    if (/模型|插件|机器人|消息|接口|回传|配置|权限/u.test(text)) return '讨论过插件与聊天功能';
    if (/开发|游戏|关卡|角色|渲染|动画/u.test(text)) return '讨论过游戏与创作';
    if (/文档|仓库|代码|复现|测试|编译|部署/u.test(text)) return '讨论过开发与排查';
  }
}

function createLifeOrganizer(root, {readEvidence, now=Date.now}) {
  const db = new ScopedState(root);
  const limit = 120;
  function materialize(input) {
    const scope = scopeOf(input.scope);
    const group = scope.roomKey.startsWith('group:');
    const time = now();
    const {file,state} = db.load(scope);
    const life = state.organizedLife ?? {memories:{}, experiences:{}, processed:{}};
    const rows = readEvidence(scope,input.sources).filter(row => row.timestamp >= time-WEEK && row.timestamp <= time+1000);
    const pending = rows.filter(row => !Object.hasOwn(life.processed,row.id));
    const impressionsChanged=group&&collectImpressions(life,rows,time);
    if (!pending.length&&!impressionsChanged) return {remaining:0, changed:false};
    for (const row of pending.slice(0,24)) {
      life.processed[row.id] = row.timestamp;
      const text = evidenceText(row.text);
      if (!text) continue;
      const memory=row.semantic?row.semantic.memory==='retain'?{key:normalized(text),content:text}:undefined:memoryFrom(text,group);
      const category=row.semantic?.experience;
      const experience=row.semantic?['daily','shared','work'].includes(category)&&(category==='work'||row.replyIds?.length)
        ?{key:normalized(text),category,content:text.slice(0,112).toWellFormed()}:undefined:experienceFrom(text,group,!!row.replyIds?.length);
      const items=[['memories',!row.omitMemory&&(!group||row.trustedOwner)?memory:undefined],
        ['experiences',!row.omitExperience?experience:undefined]];
      for (const [kind,value] of items) {
        if (!value) continue;
        const id = requestHash([kind,value.key,...(kind==='experiences'?[Math.floor((row.timestamp+28800000)/DAY)]:[])]);
        const previous = life[kind][id];
        if (previous?.edited || previous?.forgotten || !previous && Object.keys(life[kind]).length>=limit) continue;
        if(previous&&previous.updatedAt>row.timestamp)continue;
        life[kind][id] = {id,content:value.content,updatedAt:row.timestamp,...(value.category?{category:value.category}:{}),
          sources:[...new Map([...(previous?.content===value.content?previous.sources:[]),sourceShape(row)].map(source=>[source.messageId,source])).values()].slice(-4)};
      }
    }
    life.processed = Object.fromEntries(Object.entries(life.processed).filter(([,at])=>at>=time-WEEK));
    state.organizedLife = life;
    atomicWrite(file,JSON.stringify(state),{durable:true});
    return {remaining:Math.max(0,pending.length-24),changed:true};
  }
  function list(input) {
    const scope=scopeOf(input.scope), {state}=db.load(scope);
    const life=state.organizedLife;
    const visibility=scope.roomKey.startsWith('group:')?'group':'private';
    // The quick judge only needs to know which message indices are familiar.
    if(Array.isArray(input.forSpeakers)){
      const familiarRows=[];
      if(visibility==='group')input.forSpeakers.slice(0,40).forEach((id,index)=>{
        if(typeof id!=='string'||!/^[1-9]\d{0,15}$/u.test(id))return;
        const row=life?.impressions?.[id];
        if(row?.evidence?.length&&relationships.cues(row,state.people[JSON.stringify(id)]).familiar)familiarRows.push(index);
      });
      return {familiarRows};
    }
    const rows=kind=>Object.values(life?.[kind]??{}).filter(row=>!row.forgotten).sort((a,b)=>b.updatedAt-a.updatedAt)
      .slice(0,kind==='memories'?40:20).map(({id,content,updatedAt,sources,edited,category})=>({id,content,updatedAt,visibility,sourceCount:sources.length,edited,category,
        ...(input.withSources===true?{sources}:{})}));
    const result={memories:rows('memories'),experiences:rows('experiences')};
    if(visibility==='group'&&typeof input.forMember==='string'&&/^[1-9]\d{0,15}$/u.test(input.forMember)){
      const row=life?.impressions?.[input.forMember];
      if(row?.evidence?.length)result.relationship=relationships.cues(row,state.people[JSON.stringify(input.forMember)]);
    }
    if(input.includeImpressions===true&&visibility==='group'){
      result.impressions=Object.entries(life?.impressions??{}).flatMap(([memberId,row])=>{
        const seeds=row.evidence??[];
        const paired=seeds.filter(x=>x.replies.length).length;
        if(!seeds.length)return [];
        const relationship=relationships.describe(row,state.people[JSON.stringify(memberId)]);
        if(seeds.length<2&&!paired&&!relationship.remembered&&!relationship.count)return [];
        const topics=[...new Set([...seeds].reverse().map(x=>x.excerpt))].slice(0,3);
        return [{id:'member:'+scope.roomKey.slice(6)+':'+memberId,kind:'impression',memberId,visibility:'group',
          sourceGroupId:scope.roomKey.slice(6),sourceLabel:'本群互动',title:row.label,content:row.label+' · 聊到'+topics.map(x=>'「'+x+'」').join('、'),
          at:seeds.at(-1).at,updatedAt:seeds.at(-1).at,interactionCount:seeds.length,pairedCount:paired,
          sourceIds:seeds.slice(-8).map(x=>x.id),relationship,editable:false,forgettable:true}];
      });
    }
    return result;
  }
  function forgetMember(scope,memberId){
    const {file,state}=db.load(scope);
    if(!state.organizedLife?.impressions?.[memberId])return false;
    state.organizedLife.impressions[memberId]={forgottenAt:now(),evidence:[]};
    // A forgotten nickname or trust score must not return via the profile or a replay.
    delete state.people[JSON.stringify(memberId)];
    for(const entry of Object.values(state.requests)){
      if(entry.result?.profile?.memberId===memberId){
        entry.result.profile=null;
        entry.result.emotion=null;
      }
    }
    atomicWrite(file,JSON.stringify(state),{durable:true});
    return true;
  }
  function change(input) {
    const scope=scopeOf(input.scope), {file,state}=db.load(scope);
    if(!['memories','experiences'].includes(input.kind)||!['correct','forget'].includes(input.op)||
      typeof input.id!=='string'||!/^[a-f\d]{64}$/u.test(input.id)) throw fault('INVALID_INPUT');
    const previous=state.organizedLife?.[input.kind]?.[input.id];
    if(!previous||previous.forgotten||previous.updatedAt!==input.expectedUpdatedAt)throw fault('REVISION_CONFLICT');
    const updatedAt=Math.max(now(),previous.updatedAt+1);
    if(input.op==='forget') state.organizedLife[input.kind][input.id]={id:previous.id,updatedAt,forgotten:true};
    else {
      const content=evidenceText(input.content);
      if(!content||content.length>160)throw fault('INVALID_INPUT');
      state.organizedLife[input.kind][input.id]={...previous,content,updatedAt,edited:true};
    }
    atomicWrite(file,JSON.stringify(state),{durable:true});
    return {updated:true};
  }
  function forgottenMembers(scope){
    const {state}=db.load(scope);
    return Object.entries(state.organizedLife?.impressions??{}).filter(([,row])=>row.forgottenAt).map(([id])=>id);
  }
  return {materialize,list,change,forgetMember,forgottenMembers};
}

module.exports={createLifeOrganizer,evidenceText,groupImpression};
