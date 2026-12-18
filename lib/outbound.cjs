(() => {
'use strict';

function publicText(value,max=1000){
  if(typeof value!=='string'||!value.trim()||Array.from(value).length>max ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]|\[CQ:|file:\/\/|[a-z]:[\\/]|\\\\|\/(?:Users|home|root|mnt|etc|var|tmp)\/|(?:password|token|密钥|密码)\s*[:=]|(?:sk-|gh[pousr]_)[\w-]{10,}|(?:localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)|\b1[3-9]\d{9}\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu.test(value)) throw Error('公开内容需复核');
  return value.trim();
}
function publicReplyText(value){
  const text=publicText(value);
  const inspection=text.normalize('NFKC').replace(/\p{Cf}/gu,'').replace(/\\+u00([2-7][0-9a-f])/giu,
    (_,hex)=>String.fromCharCode(parseInt(hex,16))).replace(/\\+(?=["'{}\[\]])/gu,'');
  if(/["']\s*(?:bubbles|forwardMessages|formatOffer|feedback|reaction|voice|faceId|superFaceId)\s*(?:["']\s*(?::|$)|$)|(?:^|[{,])\s*(?:bubbles|forwardMessages|formatOffer|feedback|reaction|voice|faceId|superFaceId)\s*:/iu.test(inspection)||
    /(?:模型|model).{0,20}(?:没按|未按|没有按|不符合).{0,20}(?:格式|约定)|(?:回复|模型|气泡|JSON|输出|协议)(?:格式)?解析.{0,12}(?:失败|报错|没兜住)|(?:parser|json)\s+(?:error|parse failed)/iu.test(inspection)) throw Error('回复含内部格式，已拦截');
  return text;
}
const faceId=value=>typeof value==='string'&&/^(?:0|[1-9]\d{0,2})$/u.test(value);
// Keep standalone tokens on their original path. Mixed strings must pass the same
// allowlists and segment limits as an explicit array of native QQ face spans.
function inlineFaces(value){
  if(typeof value!=='string'||!/\[(?:super)?face:/u.test(value))return value;
  const text=publicText(value);
  const atoms=[];
  let offset=0;
  for(const match of text.matchAll(/\[(face|superface):(0|[1-9]\d{0,2})\]/gu)){
    if(match[0]===text)return value;
    const before=text.slice(offset,match.index).trim();
    if(before)atoms.push({text:before});
    atoms.push(match[1]==='face'?{faceId:match[2]}:{superFaceId:match[2]});
    offset=match.index+match[0].length;
  }
  if(!atoms.length)return value;
  const tail=text.slice(offset).trim();
  if(tail)atoms.push({text:tail});
  // Check both representations so a face cannot split a protected string.
  publicReplyText(text);
  const plain=atoms.map(atom=>atom.text||'').join('');
  if(/^(?:\{|\[|\x60\x60\x60|NO_REPLY)/iu.test(plain))throw Error('回复未通过校验');
  if(plain)publicReplyText(plain);
  return atoms;
}
function parse(raw,choices=[],maxBubbles=3,allowForward=false,allowedFaces,allowedSuperFaces=[]){
  if(typeof raw!=='string'||raw.length>32000) throw Error('回复格式无效');
  if(!raw.trim()||raw.trim()==='NO_REPLY') return {parts:[]};
  let value;
  try{value=JSON.parse(raw);}catch{throw Error('回复格式无效');}
  if(value && Object.keys(value).length===1 && ['like','heart','poke'].includes(value.reaction)) return {parts:[{reaction:value.reaction}]};
  if(value&&Object.keys(value).length===1&&Object.hasOwn(value,'forwardMessages')){
    const lines=value.forwardMessages;
    if(!allowForward||!Array.isArray(lines)||!lines.length||lines.length>30) throw Error('合并转发未获当前消息许可或格式无效');
    return {parts:[{mode:'forward',forwardMessages:lines.map(publicReplyText)}]};
  }
  if(!value || typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['bubbles','voice','feedback','formatOffer'].includes(k))) throw Error('回复字段无效');
  if(raw.length>10000)throw Error('回复格式无效');
  const {bubbles=[],voice=false,feedback,formatOffer}=value;
  if(typeof voice!=='boolean'||!Array.isArray(bubbles)||bubbles.length>maxBubbles||(!bubbles.length&&!feedback)) throw Error('气泡无效');
  const parts=bubbles.map(bubble=>{
    const s=inlineFaces(bubble);
    if(Array.isArray(s)){
      if(!s.length||s.length>12)throw Error('表情气泡格式无效');
      const spans=s.map(atom=>{
        if(!atom||Object.keys(atom).length!==1)throw Error('表情气泡格式无效');
        if(faceId(atom.faceId)&&(!allowedFaces||allowedFaces.includes(atom.faceId)))return {faceId:atom.faceId};
        if(faceId(atom.superFaceId)&&allowedSuperFaces.includes(atom.superFaceId))return {superFaceId:atom.superFaceId};
        if(typeof atom.text==='string'&&!/\[(?:face|superface|sticker):/iu.test(atom.text))return {text:publicReplyText(atom.text)};
        throw Error('表情气泡格式无效');
      });
      if(!spans.some(x=>x.faceId||x.superFaceId)||spans.reduce((n,x)=>n+Array.from(x.text||'').length,0)>1000)throw Error('表情气泡格式无效');
      return {spans};
    }
    const text=publicText(s);
    const face=/^\[face:(0|[1-9]\d{0,2})\]$/.exec(text);
    if(face&&(!allowedFaces||allowedFaces.includes(face[1])))return {faceId:face[1]};
    const superFace=/^\[superface:(0|[1-9]\d{0,2})\]$/.exec(text);
    if(superFace&&allowedSuperFaces.includes(superFace[1]))return {superFaceId:superFace[1]};
    const sticker=/^\[sticker:([\w-]{1,96})\]$/.exec(text);
    if(sticker && choices.some(item=>item.id===sticker[1])) return {stickerId:sticker[1]};
    if(sticker&&/^(?:[1-9]|10)$/.test(sticker[1])&&choices[Number(sticker[1])-1]) return {stickerId:choices[Number(sticker[1])-1].id};
    if(sticker) throw Error('回复未通过校验，表情编号不在本轮候选中');
    if(/\[(?:sticker|face|superface):|^\s*(?:\{|\[|\x60\x60\x60|NO_REPLY)/iu.test(text)) throw Error('回复未通过校验');
    return {text:publicReplyText(text)};
  });
  if(voice && (parts.length!==1 || !parts[0].text || Array.from(parts[0].text).length>240)) throw Error('语音正文无效');
  return {parts,voice,feedback:feedback===undefined?undefined:publicText(feedback,300),
    ...(formatOffer===undefined?{}:{formatOffer:publicText(formatOffer,100)})};
}
function extractDraft(raw){
  if(typeof raw!=='string'||raw.length>64000)return;
  try{
    const value=JSON.parse(raw);
    if(!value||Object.keys(value).length!==1||!Array.isArray(value.forwardMessages)||!value.forwardMessages.length||value.forwardMessages.length>60)return;
    const lines=value.forwardMessages.map(publicReplyText);
    if(lines.join('\n').length<=30000)return lines;
  }catch{}
}
function stickerMode(e,c){return (e.groupId?c.groupPolicies[e.groupId]?.stickerSendMode:undefined)??c.stickerSendMode??'natural';}
async function renderVoice(cindy,rpc,text,target,scope){
  const {selfId}=await rpc('speech/check',target);
  if(selfId!==scope.selfId) throw Error('语音账号已变更');
  const response=await cindy.send({type:'cindy-request',kind:'media_request',operation:'audio.speech',model:'qwen/qwen-audio-3.1-tts-plus',
    body:{input:text,voice:'longanlingxin_v3.1',response_format:'mp3'}});
  if(response.errorCode==='OUTCOME_UNKNOWN') throw Object.assign(Error('语音合成状态未知'),{unknown:true});
  if(!response.ok || !(response.status>=200 && response.status<300) || response.encoding!=='base64' || !response.body || response.body.length>2000000) throw Error('语音合成失败');
  let transferId;
  for(let offset=0;offset<response.body.length;offset+=160000){
    const result=await rpc('speech/upload',{...(transferId?{transferId}:{}),chunk:response.body.slice(offset,offset+160000),done:offset+160000>=response.body.length});
    transferId=result.transferId||transferId;
  }
  if(!transferId) throw Error('语音传输失败');
  return {speechTransferId:transferId,speechSelfId:selfId,voiceText:text};
}
function canForward(e,config){
  return config.forwardLongReport!==false&&(e.groupId?e.directed:e.isOwner)&&!e.quote&&!e.forwardText&&
    !/(?:不|别|无需|禁止)[^，。！？]{0,12}(?:合并转发|折叠成聊天记录)/u.test(e.text)&&
    /(?:用|选择|改成|发成)合并转发|合并转发(?:吧|发出)|折叠成聊天记录(?:发|吧|$)/u.test(e.text);
}
function inboundKey(e,s,index){
  return JSON.stringify([e.selfId,s.bindingId,e.roomKey,'inbound',String(e.messageId)+(s.receiptTag?':'+s.receiptTag:''),index]);
}
function hasInboundReceipt(deliveries,e,s){
  for(let index=0;index<16;index++)if(deliveries[inboundKey(e,s,index)])return true;
  if(!e.groupId)return false;
  const prefix=JSON.stringify([e.selfId,s.bindingId,e.roomKey,'inbound']).slice(0,-1)+',';
  return Object.entries(deliveries).some(([key,row])=>key.startsWith(prefix)&&row.relatedSourceIds?.includes(String(e.messageId)));
}
function putReceipt(deliveries,id,row){
  if(!deliveries[id]&&Object.keys(deliveries).length>=512){
    const old=Object.keys(deliveries).find(key=>deliveries[key].state!=='unknown');
    if(old)delete deliveries[old];
  }
  deliveries[id]=row;
}
function createSender({rpc,guard,config,render,now=Date.now,quota={},deliveries={},save=async()=>{},observe=()=>{},
  retryWait=()=>new Promise(resolve=>setTimeout(resolve,750))}){
  async function reserve(e,s,text){
    const c=config(),opt=e.groupId?c.groupPolicies[e.groupId]?.voice:{enabled:e.isOwner&&c.privateVoiceEnabled};
    if(!opt?.enabled) return false;
    const settings={...c.voiceDefaults,...opt};
    const key=[e.selfId,s.bindingId,e.groupId||'dm:'+e.senderId].join('/'),time=now(),day=Math.floor((time+28800000)/86400000);
    const last=quota[key],used=last?.day===day?last.count:0;
    if(used>=Math.min(50,settings.dailyLimit??3)||Array.from(text).length>Math.min(240,settings.maxChars??240)||
      last && time-last.at<Math.max(10,settings.cooldownSec??120)*1000) return false;
    quota[key]={at:time,count:used+1,day};await save();return true;
  }
  async function send(s,e,reply,dispatch,markPreviousDelivery){
    if(e.selfId!==s.selfId || e.groupId!==s.groupId || s.senderId!==e.senderId || s.messageId!==e.messageId) throw Error('回复目标已变更');
    if(e.groupId)for(const part of reply.parts){
      if(part.text)publicReplyText(part.text);
      if(part.forwardMessages)part.forwardMessages.forEach(publicReplyText);
      for(const span of part.spans??[])if(span.text)publicReplyText(span.text);
    }
    const target=e.groupId?{groupId:e.groupId}:{userId:e.senderId,...(!e.isOwner?{guestPrivate:true}:{})};
    const receipts=[];
    for(const [index,part] of reply.parts.entries()){
      await guard(s,e);
      const prefix=[e.selfId,s.bindingId,e.roomKey];
      const original=s.outputId&&!e.proactive?JSON.stringify([...prefix,s.runId||'reaction',s.outputId,index]):null;
      const id=original&&e.messageId?inboundKey(e,s,index):original;
      const legacy=original&&deliveries[original];
      const previous=legacy?.state==='unknown'?legacy:(id&&deliveries[id])||legacy;
      if(previous){
        markPreviousDelivery();
        if(legacy&&id!==original&&!deliveries[id]){
          deliveries[id]=legacy;delete deliveries[original];await save();
        }
        if(previous.state!=='accepted') throw Error('先前发送状态未知，请核对回执');
        receipts.push(previous);continue;
      }
      let payload=part;
      if(e.groupId && reply.voice && (!part.text || reply.parts.length!==1 || Array.from(part.text).length>240)) throw Error('短语音格式无效');
      if(part.stickerId){
        if(stickerMode(e,config())==='off'||stickerMode(e,config())==='requested'&&!e.stickerRequested)throw Error('当前会话不允许发送图片表情包');
        if(typeof part.stickerId!=='string' || !/^[\w-]{1,96}$/.test(part.stickerId)) throw Error('表情编号无效');
        const {items}=await rpc('stickers/list',{ids:[part.stickerId],limit:1});
        if(!items.some(x=>x.id===part.stickerId)) throw Error('表情已不可用');
      }
      if(reply.voice && await reserve(e,s,part.text)){
        await guard(s,e);
        try{payload=await render(part.text,target,s);}catch(err){if(err.unknown) throw err;}
      }
      const poke=part.reaction==='poke';
      if(part.reaction&&(!e.groupId||!(poke?e.poke&&e.eventId&&config().pokeAndMedia&&config().groupPolicies[e.groupId]?.pokeAndMedia!==false:
        !e.poke&&['like','heart'].includes(part.reaction)))) throw Error('反应格式无效');
      await guard(s,e);
      let intent;
      if(id){
        if(deliveries[id]||deliveries[original]){markPreviousDelivery();throw Error('本轮已有发送记录');}
        intent={state:'unknown',at:now(),...(s.relatedSourceIds?{relatedSourceIds:s.relatedSourceIds}:{})};
        putReceipt(deliveries,id,intent);await save();
      }
      const deliverPart=part.reaction
        ?()=>dispatch('react',poke?{...target,pokeEventId:e.eventId}:{...target,messageId:e.messageId,emojiId:part.reaction==='like'?'76':'66'})
        :()=>dispatch('send',{...target,...payload,...(e.proactive?{quietSensitive:true,...(e.groupId?{proactiveGroup:true}:{})}:!e.poke&&index===0?{replyToMessageId:e.messageId}:{}),maxBubbles:1,humanSpeech:true,singleBubble:true,
          ...(e.traceId&&s.botId?{diagnostic:{turn:e.traceId,selfId:e.selfId,bindingId:s.bindingId,botId:s.botId}}:{})},70000);
      let receipt,knownNotSent=true;
      try{
        if(intent)await guard(s,e);
        for(let attempt=0;attempt<2;attempt++){
          try{receipt=await deliverPart();break;}
          catch(err){
            knownNotSent=err.notSent===true;
            if(!knownNotSent||attempt||!intent||part.reaction||payload.speechTransferId)throw err;
            observe(e,'pending',{reason:'NOT_SENT',attempts:2});
            await retryWait();await guard(s,e);
          }
        }
      }catch(err){
        if(knownNotSent&&intent&&deliveries[id]===intent){
          delete deliveries[id];
          try{await save();}catch(saveError){
            deliveries[id]??=intent;throw saveError;
          }
        }
        throw err;
      }
      if(!receipt?.ok || !part.reaction&&!receipt.partsSent) throw Error(part.reaction?'QQ 反应状态未知':'QQ 送达状态未知');
      if(id){deliveries[id]={...intent,state:'accepted',at:now(),...(part.reaction?{}:{messageIds:receipt.messageIds})};await save();}
      receipts.push(receipt);
    }
    return receipts;
  }
  return async function deliver(s,e,reply){
    let dispatched=false;
    const dispatch=async(...args)=>{
      const previous=dispatched;dispatched=true;
      try{return await rpc(...args);}catch(err){
        if(err.notSent===true) dispatched=previous;
        throw err;
      }
    };
    try{return await send(s,e,reply,dispatch,()=>{dispatched=true;});}
    catch(err){throw Object.assign(Error(err.message,{cause:err}),err,{notSent:!dispatched});}
  };
}
const api={parse,publicText,createSender,renderVoice,canForward,extractDraft,stickerMode,inboundKey,hasInboundReceipt,putReceipt};
if (typeof module !== 'undefined') module.exports = api;
else (globalThis.qqBridge ||= {})['outbound'] = api;
})();
