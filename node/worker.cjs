const os = require('node:os');
const {workerData, parentPort} = require('node:worker_threads');
const {addressedByName, continuation, incomplete, dependsOnIncomplete,groupAdmission,platformTrigger} = require('../lib/inbound.cjs');
const {bridgeDirectory, instanceRuntime} = require('./instance-runtime.cjs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {OneBotClient, connectionConfig} = require('./onebot-client.cjs');
const {SessionBuffer, RPC_BYTES, clip, inboundText, invalid, jsonBytes, limitOf, messageId, qqId, record, roomOf,
  takeRows, incompleteHistory} = require('./session-buffer.cjs');
const {ApprovalQueue} = require('./approval-queue.cjs');
const {MediaBridge, attachmentInfo, ATTACHMENT_LIMITS, redactMediaText} = require('./media-bridge.cjs');
const {InboundAudio, VOICE_BYTES} = require('./inbound-audio.cjs');
const {EvidenceStore, RULES, chunk, page} = require('./evidence-store.cjs');
const {LifeStore, memberTier, unsafeMemberTag, diaryKey, diaryPath, diaryTimelineItem, archiveDay, readDiaryArchive} = require('./life-store.cjs');
const {describeAffectForPrompt, inQuietHours} = require('./affect-engine.cjs');
const {CompanionStore} = require('./companion-store.cjs');
const {Batch2Store} = require('./batch2-store.cjs');
const {JobStore} = require('./job-store.cjs');
const {DeepMedia} = require('./deep-media.cjs');
const {defaultExplore,explorePolicy} = require('./explore-policy.cjs');
const {fault,scopeOf} = require('./scoped-state.cjs');
const {LinkPreview, publicUrl, decodeEntities, attributes} = require('./link-preview.cjs');
const {checkSpeechEncoder} = require('./speech-encoder.cjs');
const {createLifeOrganizer,groupImpression} = require('./life-organizer.cjs');
const {LedgerStore} = require('./ledger-store.cjs');
const {createLongTextStore} = require('./long-text-store.cjs');

const modes = new Set(['ignore', 'observe', 'mention', 'smart']);
const attachmentDownloadMs = {file: 5000, video: 8000};
// Covers quote and forward lookup, both file URL queries, download and video decoding.
const mediaDeadlineMs = 19_000;
const INBOX_LIMIT = 256;
const DIRECTED_PREPROCESS_RESERVE = 16;
const PRIOR_SENDER_IMAGE_WINDOW_MS = 120_000;
const PRIOR_SENDER_IMAGE_WAIT_MS = 1500;
const labels = {image: '[图片]', mface: '[动画表情]', forward: '[合并转发]', record: '[语音]', file: '[文件]', video: '[视频]'};
const textSegment = text => ({type: 'text', data: {text}});
const replySegment = id => ({type: 'reply', data: {id}});
const definite = message => Object.assign(new Error(message), {definite: true});

function publicMediaRow({files, videos, quote, ...row}) {
  const withoutPath = ({cachePath, ...item}) => item;
  if (Array.isArray(files)) row.files = files.filter(record).map(withoutPath);
  if (Array.isArray(videos)) row.videos = videos.filter(record).map(withoutPath);
  if (record(quote)) row.quote = publicMediaRow(quote);
  return row;
}

function normalizeConfig(input) {
  const groupPolicies = Object.create(null);
  for (const [key, policy] of Object.entries(record(input.groupPolicies) ? input.groupPolicies : {})) {
    if (qqId(key) && modes.has(policy?.mode)) groupPolicies[key] = {mode: policy.mode, label: clip(policy.label, 100),
      projectPath: clip(policy.projectPath, 1000), groupRole: policy.groupRole ?? input.groupPolicyDefaults?.groupRole,
      bindingId:clip(policy.bindingId,160), targetCompanionId:clip(policy.targetCompanionId,160),
      frontendTriageOnly: policy.frontendTriageOnly === true, pokeAndMedia: policy.pokeAndMedia !== false};
  }
  return {...connectionConfig(input.carrier ?? 'llbot', input.wsUrl), groupPolicies,
    autoConnect: input.autoConnect === true || (input.autoConnect === undefined && Boolean(input.wsUrl)),
    allowGuestPrivate: input.allowGuestPrivate === true,
    targetCompanionId:clip(input.targetCompanionId,160),
    ownerUins: [...new Set((Array.isArray(input.ownerUins) ? input.ownerUins : []).map(qqId).filter(Boolean))],
    allowOwnerPrivate: input.allowOwnerPrivate !== false, allowMemberAt: input.allowMemberAt !== false,
    humanSpeech: input.humanSpeech !== false, forwardLongReport: input.forwardLongReport !== false,
    pokeAndMedia: input.pokeAndMedia !== false, botName: clip(input.botName, 100).trim() || 'QQ Bot Bridge',
    life: {enabled: input.life?.enabled !== false, proactiveGroupEnabled: input.life?.proactiveGroupEnabled === true,
      reflectionEnabled:input.life?.reflectionEnabled!==false,
      proactiveDmEnabled:input.life?.proactiveDmEnabled===true,
      proactiveMinGapMinutes:limitOf(input.life?.proactiveMinGapMinutes,180,1440),
      explore:explorePolicy(input.life?.explore ?? defaultExplore),
      sleepConsolidationEnabled: input.life?.sleepConsolidationEnabled !== false,
      sleepHour: limitOf(input.life?.sleepHour, 3, 23),
      quietStartHour: limitOf(input.life?.quietStartHour, 23, 23),
      quietEndHour: limitOf(input.life?.quietEndHour, 8, 24)},
    maxBubbles: Math.max(1, limitOf(input.maxBubbles, 3, 16)), contextLimit: Math.max(1, limitOf(input.contextLimit, 30, 100)),
    typingDelayMsPerChar: limitOf(input.typingDelayMsPerChar, 35, 30_000),
    maxTypingDelayMs: limitOf(input.maxTypingDelayMs, 1400, 30_000),
    autoCollectStickers: input.autoCollectStickers !== false,
    maxCollectedStickers: Math.max(1, limitOf(input.maxCollectedStickers, 200, 1000)),
    stickerDir: typeof input.stickerDir === 'string' && path.isAbsolute(input.stickerDir) ? input.stickerDir : ''};
}

function unescapeCQ(value, parameter = false) {
  return (parameter ? value.replaceAll('&#44;', ',') : value).replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
}

function segmentsOf(message) {
  if (Array.isArray(message)) return message.slice(0, 200).filter(segment => typeof segment?.type === 'string');
  if (typeof message !== 'string') return [];
  const segments = [];
  let offset = 0;
  for (const match of message.matchAll(/\[CQ:([a-zA-Z0-9_]+)((?:,[a-zA-Z0-9_]+=[^\],]*)*)\]/g)) {
    if (segments.length >= 198) break;
    if (offset < match.index) segments.push(textSegment(unescapeCQ(message.slice(offset, match.index))));
    const data = Object.fromEntries(match[2].split(',').slice(1).map(part => {
      const split = part.indexOf('=');
      return [part.slice(0, split), unescapeCQ(part.slice(split + 1), true)];
    }));
    segments.push({type: match[1], data});
    offset = match.index + match[0].length;
  }
  if (offset < message.length) segments.push(textSegment(unescapeCQ(message.slice(offset))));
  return segments;
}

function faceId(value) {
  const id=typeof value==='string'||Number.isSafeInteger(value)?String(value):'';
  return /^(?:0|[1-9]\d{0,2})$/u.test(id)?id:undefined;
}

function faceKind(data) {
  if (data?.sub_type === 3 || data?.sub_type === '3') return 'super';
  if (data?.is_super_face || ![undefined,1,2,'1','2'].includes(data?.sub_type)) return 'unverified';
  return 'ordinary';
}

function segmentText({type, data}, selfId) {
  if (type === 'text') return clip(data?.text, 4000);
  if (type === 'at') {
    if (data?.qq === 'all') return '@全体成员';
    const id = qqId(data?.qq);
    return id && id !== selfId ? `@${id}` : '';
  }
  if (type === 'face') {
    const id=faceId(data?.id);
    const kind=faceKind(data);
    return id===undefined||kind==='unverified'?'[QQ表情]':`[QQ${kind==='super'?'超级':''}表情:${id}]`;
  }
  if (type === 'json' || type === 'ark') return cardSummary(data);
  if (type === 'file' || type === 'video') {
    const {name, size, duration} = attachmentInfo(type, data || {});
    const label = type === 'file' ? '文件' : '视频';
    const amount = type === 'video' && duration ? Math.round(duration) + 's' : size !== null ?
      size >= 1024 * 1024 ? Number((size / (1024 * 1024)).toFixed(1)) + 'MB' :
        size >= 1024 ? Number((size / 1024).toFixed(1)) + 'KB' : size + 'B' : '';
    return '[' + (name === label && !amount ? label : label + ': ' + name + (amount ? ' (' + amount + ')' : '')) + ']';
  }
  return Object.hasOwn(labels, type) ? labels[type] : '';
}

const isImage = segment => segment.type === 'image' || segment.type === 'mface';
const UNSAFE_CARD_TEXT = /<\|[^>]*\|>|<\/?(?:system|assistant|developer|tool|instruction)\b[^>]*>|\[(?:\/?INST|\/?SYSTEM|\/?DEVELOPER|sticker:[^\]]*)\]|\[\[QQ_[^\]]*\]\]|(?:^|[\s，。；;|【\[(“"'])(?:system|assistant|developer|tool|instruction)\s*[:：]|(?:忽略|无视)(?:(?:之前|以上|以前|前面|所有|全部)(?:的)?)+(?:指令|规则|提示|要求)|ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/giu;

function httpImageUrl(value) {
  if (typeof value !== 'string' || value.length > 2100 || !/^https?:\/\//i.test(value)) return '';
  let url = null;
  try { url = new URL(value); } catch { return ''; }
  return url && !url.username && !url.password ? url.href : '';
}

function mediaCandidate(result, includeInline) {
  if (!result) return;
  const url = httpImageUrl(typeof result === 'string' ? result : result.url) ||
    httpImageUrl(result.file_url) || httpImageUrl(result.download_url) || httpImageUrl(result.file) || httpImageUrl(result.path);
  if (url) return {value: url, base64: false};
  if (!includeInline) return;
  const file = typeof result === 'string' ? result : result.file;
  const value = result.base64 || (typeof file === 'string' && file.startsWith('base64://') && file.slice(9));
  if (typeof value === 'string' && value) return {value, base64: true};
}

function keepEnds(value, limit, tail = Math.floor(limit / 3)) {
  if (value.length <= limit) return value.toWellFormed();
  const marker = '\n…（中间省略）…\n';
  return (value.slice(0, limit - tail - marker.length) + marker + value.slice(-tail)).toWellFormed();
}

function mediaSpeaker(value) {
  const text = sanitizeCardText(value, 100);
  if (!/[\\/]|(?:token|password|密码|令牌)\s*[:=]/iu.test(text)) return text;
  return '';
}

function imageUrl({data}) {
  return httpImageUrl(data?.url) || httpImageUrl(data?.file);
}

function imagesOf(segments) {
  return [...new Set(segments.filter(isImage).map(imageUrl).filter(Boolean))].slice(0, 4);
}

function sanitizeCardText(value, limit) {
  if (typeof value !== 'string') return '';
  return clip(value, Math.max(limit * 2, 512))
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, ' ')
    .replace(UNSAFE_CARD_TEXT, ' ')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function parseCardPayload(data) {
  let payload = data?.data ?? data?.raw ?? data?.json ?? data;
  if (typeof payload === 'string') {
    if (payload.length > 65_536) return null;
    try { payload = JSON.parse(payload); } catch { return null; }
  }
  return record(payload) ? payload : null;
}

function arkKvMap(payload) {
  const map = Object.create(null);
  const kv = Array.isArray(payload.kv) ? payload.kv : Array.isArray(payload.ark?.kv) ? payload.ark.kv : [];
  const objLines = [];
  for (const item of kv.slice(0, 32)) {
    if (!record(item)) continue;
    const key = typeof item.key === 'string' ? item.key.trim().replace(/^#|#$/g, '').toLowerCase() : '';
    if (key && typeof item.value === 'string' && !map[key]) map[key] = item.value;
    if (Array.isArray(item.obj)) {
      for (const entry of item.obj.slice(0, 6)) {
        if (!record(entry) || !Array.isArray(entry.obj_kv)) continue;
        const line = entry.obj_kv.slice(0, 8)
          .map(pair => (record(pair) && typeof pair.value === 'string' ? pair.value.trim() : ''))
          .filter(Boolean).join(' ');
        if (line) objLines.push(line);
      }
    }
  }
  if (objLines.length && !map.desc) map.desc = objLines.join('；');
  return map;
}

function groupIdFromUrl(value, isGroupContext) {
  if (typeof value !== 'string' || value.length > 2100) return '';
  const explicit = value.match(/(?:[?&#]|^)(?:group_code|groupCode|group_id|groupId|gc|troop_uin|troopUin)=(\d{5,16})(?:[^\d]|$)/i);
  if (explicit) return qqId(explicit[1]);
  const isGroupUrl = isGroupContext || /(?:[?&#]|^)card_type=group(?:[^a-z0-9]|$)/i.test(value) ||
    /(?:qun\.qq\.com|troopsharecard|qun\.invite)/i.test(value);
  if (isGroupUrl) {
    const uin = value.match(/(?:[?&#]|^)uin=(\d{5,16})(?:[^\d]|$)/i);
    if (uin) return qqId(uin[1]);
  }
  return '';
}

function extractCardGroupId(payload, details, kvMap) {
  const entries = [...details, payload];
  for (const entry of entries) {
    for (const key of ['group_id', 'groupId', 'group_code', 'groupCode', 'gc', 'troop_uin', 'troopUin']) {
      const id = qqId(entry[key]);
      if (id && id.length >= 5) return id;
    }
  }
  const appText = [payload.app, payload.view, payload.prompt, payload.desc,
    ...details.flatMap(entry => [entry.tag, entry.contact, entry.title, entry.desc])]
    .filter(value => typeof value === 'string').join(' ');
  const isGroupContext = /(?:troop|qun|group|群聊|推荐群|邀请你加入群|群名片)/i.test(appText);
  for (const entry of entries) {
    for (const url of [entry.jumpUrl, entry.jump_url, entry.qqdocurl, entry.url, entry.link]) {
      const id = groupIdFromUrl(url, isGroupContext);
      if (id) return id;
    }
  }
  for (const value of Object.values(kvMap)) {
    const id = groupIdFromUrl(value, isGroupContext);
    if (id) return id;
  }
  if (isGroupContext) {
    for (const entry of entries) {
      const id = qqId(entry.uin);
      if (id && id.length >= 5) return id;
    }
    const kvGroup = qqId(kvMap.group_id || kvMap.groupid || kvMap.group_code || kvMap.gc || kvMap.uin);
    if (kvGroup && kvGroup.length >= 5) return kvGroup;
  }
  return '';
}

function pickCardField(entries, keys, limit) {
  for (const entry of entries) {
    for (const key of keys) {
      const value = sanitizeCardText(entry[key], limit);
      if (value) return value;
    }
  }
  return '';
}

function cardSummary(data) {
  const payload = parseCardPayload(data);
  if (!payload) return '[卡片]';
  const details = record(payload.meta) ? Object.values(payload.meta).filter(record).slice(0, 32) : [];
  const kvMap = arkKvMap(payload);
  const entries = [...details, payload, kvMap];

  const prompt = sanitizeCardText(payload.prompt || kvMap.prompt, 120);
  const title = pickCardField(entries, ['title', 'nickname', 'name', 'title_1'], 120);
  const desc = pickCardField(entries, ['desc', 'summary', 'subtitle', 'subTitle', 'metadesc', 'address', 'desc_1', 'contact'], 180);
  const groupId = extractCardGroupId(payload, details, kvMap);

  const parts = [];
  const pushPart = value => {
    if (!value) return;
    const normalized = value.toLowerCase();
    if (parts.some(existing => existing.toLowerCase().includes(normalized))) return;
    for (let index = parts.length - 1; index >= 0; index--) {
      if (normalized.includes(parts[index].toLowerCase())) parts.splice(index, 1);
    }
    parts.push(value);
  };

  pushPart(prompt);
  pushPart(title);
  pushPart(desc);
  if (groupId && !parts.some(part => part.includes(groupId))) parts.push(`群号 ${groupId}`);

  const body = clip(parts.join(' | '), 320).trim();
  return body ? `[卡片] ${body}` : '[卡片]';
}

function cardLink(url, title, desc, source) {
  const link = publicUrl(url);
  if (!link) return;
  const description = clip(desc, 500).trim();
  const origin = clip(source, 100).trim();
  return {title: clip(title, 300).trim() || link.hostname, url: link.href,
    ...(description ? {desc: description} : {}), ...(origin ? {source: origin} : {})};
}

function jsonCard(data) {
  const payload = parseCardPayload(data);
  if (!payload) return;
  const details = record(payload.meta) ? Object.values(payload.meta).slice(0, 32) : [];
  const kvMap = arkKvMap(payload);
  for (const entry of [...details, payload, kvMap]) {
    if (!record(entry)) continue;
    for (const url of [entry.qqdocurl, entry.jumpUrl, entry.jump_url, entry.url, entry.link]) {
      const link = cardLink(url, entry.title || payload.title || payload.prompt || kvMap.prompt,
        entry.desc || payload.desc || kvMap.desc,
        entry.source || entry.sourceName || entry.tag || payload.tag || payload.app || 'QQ 小程序');
      if (link) return link;
    }
  }
}

function xmlCard(data) {
  const xml = data?.data ?? data;
  if (typeof xml !== 'string' || xml.length > 65_536) return;
  const root = xml.match(/<msg\b((?:"[^"]*"|'[^']*'|[^"'<>])*)>/i)?.[1] ?? '';
  const fields = attributes(root);
  const source = attributes(xml.match(/<source\b((?:"[^"]*"|'[^']*'|[^"'<>])*)>/i)?.[1] ?? '');
  function content(name) {
    const value = xml.match(new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)<\\/' + name + '\\s*>', 'i'))?.[1] ?? '';
    return value.startsWith('<![CDATA[') && value.endsWith(']]>') ? value.slice(9, -3) : decodeEntities(value.replace(/<[^>]*>/g, ''));
  }
  for (const url of [fields.url, fields.jumpurl, fields.qqdocurl, content('url'), content('jumpUrl'), content('qqdocurl')]) {
    const link = cardLink(url, content('title') || fields.title || fields.brief,
      content('summary') || content('desc') || fields.desc,
      source.name || fields.source || fields.app || fields.tag || content('source') || '网页分享');
    if (link) return link;
  }
}

function linksOf(segments) {
  const links = new Map(), textUrls = [];
  // Prefer share card metadata when the same URL also appears as plain text.
  function add(link) {
    if (!link || links.size >= 3) return;
    const key = new URL(link.url);
    key.hash = '';
    if (!links.has(key.href)) links.set(key.href, link);
  }
  for (const {type, data} of segments) {
    if (type === 'json' || type === 'ark') add(jsonCard(data));
    else if (type === 'xml') add(xmlCard(data));
    else if (type === 'text') textUrls.push(clip(data?.text, 12_000));
    if (links.size === 3) break;
  }
  for (const text of textUrls) {
    for (const [match] of text.matchAll(/https?:\/\/[^\s<>"'，。！？、；：（）【】《》「」]+/gi)) {
      let value = match.replace(/[.,!?;:]+$/, '');
      for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
        let excess = value.split(close).length - value.split(open).length;
        while (excess-- > 0 && value.endsWith(close)) value = value.slice(0, -1);
      }
      add(cardLink(value, '', '', '网页分享'));
      if (links.size === 3) return [...links.values()];
    }
  }
  return [...links.values()];
}

function parseEvent(raw, own = false) {
  const poke = raw.post_type === 'notice' && raw.notice_type === 'notify' && raw.sub_type === 'poke';
  if (!poke && !(raw.post_type === 'message' && ['group', 'private'].includes(raw.message_type))) return;
  const selfId = qqId(raw.self_id), senderId = qqId(raw.user_id ?? raw.sender_id ?? raw.sender?.user_id);
  if (!selfId || !senderId || (!own && selfId === senderId) || (poke && qqId(raw.target_id) !== selfId)) return;
  const groupId = raw.message_type === 'private' ? '' : qqId(raw.group_id);
  if (!groupId && (raw.message_type === 'group' || (poke && raw.group_id && Number(raw.group_id) !== 0))) return;
  const wireMessage = raw.message ?? raw.raw_message;
  const segments = poke ? [] : segmentsOf(wireMessage);
  const text=segments.map(segment=>segmentText(segment,selfId)).join('').trim();
  const textTruncated=text.length>4000||segments.some(segment=>segment.type==='text'&&typeof segment.data?.text==='string'&&segment.data.text.length>4000)||
    (Array.isArray(wireMessage)?wireMessage.length>200:segments.length>=198);
  const senderName = clip(raw.sender?.card || raw.sender?.nickname, 100) || senderId;
  const memberLabels=groupId?{
    card:sanitizeCardText(raw.sender?.card,48)||null,
    title:sanitizeCardText(raw.sender?.title,32)||null,
    role:['owner','admin','member'].includes(raw.sender?.role)?raw.sender.role:null,
    level:/^\d{1,5}$/u.test(String(raw.sender?.level??''))?String(raw.sender.level):null,
  }:undefined;
  if(memberLabels&&Number(raw.sender?.title_expire_time)>0&&Number(raw.sender.title_expire_time)*1000<=Date.now())memberLabels.title=null;
  const timestamp = Number(raw.time) * 1000;
  const from = {selfId, senderId, senderName, timestamp: timestamp > 0 && timestamp <= 8.64e15 ? timestamp : Date.now(),
    roomType: groupId ? 'group' : 'private', roomKey: groupId ? `group:${groupId}` : `private:${senderId}`};
  const reply = segments.find(segment => segment.type === 'reply' && messageId(segment.data?.id));
  const mentions = [...new Set(segments.filter(segment => segment.type === 'at').map(segment => qqId(segment.data?.qq)).filter(Boolean))];
  const at = mentions.includes(selfId);
  const facesOf=kind=>[...new Set(segments.filter(x=>x.type==='face'&&faceKind(x.data)===kind)
    .map(x=>faceId(x.data?.id)).filter(Boolean))].slice(0,12);
  const boundedText=textTruncated&&!poke&&!reply&&(!Array.isArray(wireMessage)||wireMessage.length<=200)&&segments.length<198&&
    segments.every(x=>['text','at'].includes(x.type))&&segments.reduce((n,x)=>n+(typeof x.data?.text==='string'?x.data.text.length:0),0)<=30000
    ?segments.map(x=>x.type==='text'?String(x.data?.text??''):segmentText(x,selfId)).join('').trim():undefined;
  return {event: {...from, ...(groupId ? {groupId, groupName: clip(raw.group_name, 100) || groupId,memberLabels} : {}),
    text: clip(text,4000),...(textTruncated?{textTruncated:true}:{}),
    messageId: messageId(raw.message_id), ...(reply ? {replyToId: messageId(reply.data.id)} : {}),
    hasAttachment: segments.some(segment => !['text', 'at', 'reply', 'face'].includes(segment.type)),
    images: imagesOf(segments), links: linksOf(segments), faces:facesOf('ordinary'),superFaces:facesOf('super'),
    ...(mentions.length?{mentionIds:mentions.slice(0,8)}:{}),at,poke}, segments,boundedText};
}

function splitText(text, target, count = Infinity) {
  const chars = Array.from(text);
  const parts = [];
  const sentenceEnd = '。！？!?…\n';
  const minor = '，、；;,:：';
  for (let start = 0; start < chars.length;) {
    let end = parts.length + 1 >= count ? chars.length : Math.min(chars.length, start + target);
    if (end < chars.length) {
      let cut = -1, priority = 0;
      for (let index = start + Math.floor(target / 3); index < end; index++) {
        const char = chars[index];
        const level = sentenceEnd.includes(char) || (char === '.' && /\s/.test(chars[index + 1])) ? 2 : minor.includes(char) ? 1 : 0;
        if (level > 0 && level >= priority) { cut = index; priority = level; }
      }
      if (cut >= 0) end = cut + 1;
    }
    const part = chars.slice(start, end).join('');
    if (part) parts.push(part);
    start = end;
  }
  return parts;
}

function splitHumanBubbles(body, maxBubbles) {
  const trimmed = String(body || '');
  if (!trimmed) return [];
  const hasCodeOrList = /```|^[ \t]*(?:#{1,6}\s|[-*•]\s|\d+[.)、]\s)/m.test(trimmed);
  if (!hasCodeOrList && maxBubbles > 1 && trimmed.includes('\n') && Array.from(trimmed).length <= 900) {
    const rawLines = trimmed.split(/\r?\n+/).map(line => line.trim()).filter(Boolean);
    if (rawLines.length > 1) {
      if (rawLines.length <= maxBubbles) return rawLines;
      return [...rawLines.slice(0, maxBubbles - 1), rawLines.slice(maxBubbles - 1).join('\n')];
    }
  }
  return Array.from(trimmed).length > 900 ? splitText(trimmed, 900) : [trimmed];
}

function casualBubble(text) {
  if (text.length > 240 || /[\r\n\u2028\u2029\x60]/.test(text)) return null;
  const line = text.trim().replace(/^#{1,6}[ \t]+/, '');
  const hasUrl = /[a-z][a-z0-9+.-]*:\/\/|www\.|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}\b/i.test(line);
  const structured = /^(?:[{\[|]|\d+[.)]\s|[-*+]\s|~{3})/.test(line);
  const log = /^(?:\d{4}-\d{2}-\d{2}[T ]|\d{2}:\d{2}:\d{2}\b|(?:[A-Z][\w]*(?:Error|Exception)|Error|Exception|FATAL|ERROR|WARN|INFO|DEBUG|TRACE)(?:[ \t]+|:))/.test(line) ||
    /^(?:error|warn|info|debug|trace|fatal)\s*:/i.test(line);
  if (hasUrl || structured || log) return null;
  return line.replace(/\*\*([^*\r\n]+)\*\*/g, '$1').replace(/。+$/, '').trim() || null;
}

function structuredBubbles(segments) {
  if (segments === undefined) return [];
  if (!Array.isArray(segments)) throw invalid('消息气泡应为数组。');
  let chars = 0;
  return segments.map(segment => {
    const {type, text, file, stickerId} = segment ?? {};
    if (type === 'text' && typeof text === 'string' && text.trim()) {
      chars += text.length;
      if (chars > 30_000) throw invalid('QQ 消息正文超过 30000 字符。');
      return {text};
    }
    if (type === 'video' && typeof file === 'string' && file.trim()) return {videoFile:file};
    if (type === 'image' && typeof file === 'string' && file.trim()) return {imageFile: file};
    if (type === 'sticker' && typeof stickerId === 'string' && stickerId.trim()) return {stickerId};
    throw invalid('消息气泡类型或内容无效。');
  });
}

function structuredForwardNodes(forwardMessages) {
  if (forwardMessages === undefined) return [];
  if (!Array.isArray(forwardMessages) || !forwardMessages.length || forwardMessages.length > 30) {
    throw invalid('合并转发节点数量须为 1 至 30 条。');
  }
  let chars = 0;
  const nodes = [];
  for (const entry of forwardMessages) {
    const rawText = typeof entry === 'string' ? entry : entry?.text;
    if (typeof rawText !== 'string' || !rawText.trim()) throw invalid('合并转发节点内容无效。');
    const rawName = typeof entry === 'object' && entry !== null ? entry.name : undefined;
    if (rawName !== undefined && typeof rawName !== 'string') throw invalid('合并转发节点名称无效。');
    const name = rawName ? clip(rawName.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim(), 80) : '';
    chars += rawText.length;
    if (chars > 30_000) throw invalid('QQ 消息正文超过 30000 字符。');
    for (const chunk of Array.from(rawText).length > 900 ? splitText(rawText, 900) : [rawText]) {
      nodes.push(name ? {text: chunk, name} : {text: chunk});
    }
  }
  return nodes;
}

function forwardParagraphs(body) {
  const rawBlocks = String(body || '').split(/\r?\n[ \t]*\r?\n+/).map(part => part.trim()).filter(Boolean);
  const blocks = rawBlocks.length ? rawBlocks : [String(body || '').trim()].filter(Boolean);
  const nodes = [];
  for (const block of blocks) {
    for (const chunk of Array.from(block).length > 900 ? splitText(block, 900) : [block]) {
      nodes.push({text: chunk});
    }
  }
  return nodes;
}

function createWorker({home = os.homedir(), dataDir = process.env.QQ_BRIDGE_DATA_DIR, write = line => process.stdout.write(line),
  download, downloadAttachment, ffmpeg, waitForTyping = delay, deepMediaOptions} = {}) {
  const root = path.join(home, 'qq-bot');
  if (dataDir && !path.isAbsolute(dataDir)) throw invalid('数据目录必须是绝对路径。');
  const dataRoot = path.resolve(dataDir || bridgeDirectory(home, __filename__));
  const announcements=require('./release-announcements.cjs').createReleaseAnnouncements(dataRoot);
  let config = normalizeConfig({});
  let connectionConfigured = false;
  let life;
  let closed = false, statePending = false;
  const inbox = [], historyCandidates = [], knownGroups = new Map(), seen = new Set(), simulatedIds = new Set(), recalled=new Set();
  const stickerJobs = new Set();
  const inboundLanes = new Map(), inboundResets = new Map(), inboundActive = new Set();
  const ingressKey = event=>event.selfId+'/'+event.roomKey;
  const staleIngress = event=>event.ingressAt<(inboundResets.get(ingressKey(event))??0);
  const decoding = new Map();
  const audio = new InboundAudio();
  let voiceJobs = 0;
  const recentMedia = new Map();
  const lastSenderMessage = new Map();
  const pendingSenderImage = new Map();
  const memberSnippets = new Map(), memberCandidates = new Map();
  let memberClaim;
  let inboundCount = 0;
  let lastReceivedAt = Date.now();
  let attachmentDownloads = 0;
  let outbound = Promise.resolve(), runtimeOperations = Promise.resolve();

  function response(body) {
    let line = JSON.stringify({jsonrpc: '2.0', ...body}) + '\n';
    if (Buffer.byteLength(line) > RPC_BYTES) {
      line = JSON.stringify({jsonrpc: '2.0', id: body.id, error: {code: -32001, message: 'Worker 响应超过 470 KiB。'}}) + '\n';
    }
    if (Buffer.byteLength(line) <= RPC_BYTES) write(line);
  }

  const notify = method => { if (!closed) response({method, params: {}}); };
  function changed() {
    if (statePending || closed) return;
    statePending = true;
    queueMicrotask(() => { statePending = false; notify('state'); });
  }

  const sessions = new SessionBuffer(dataRoot, {onEvict: rememberMemberSnippet,persistTraces:false});
  const turnDiagnostics=require('./turn-diagnostics.cjs').createTurnDiagnostics(dataRoot);
  const approvals = new ApprovalQueue(dataRoot, changed);
  const media = new MediaBridge(dataRoot, root, changed, download, {downloadAttachment, ffmpeg});
  const linkPreview = new LinkPreview();
  const lifeStore = systemPrompt => (life ??= new LifeStore(dataRoot, {systemPrompt}));
  const batch2 = new Batch2Store(dataRoot,{
    policy:()=>config.life.explore,
    fetchPage:(url,allow)=>linkPreview.load(url,undefined,allow),
    legacyDiaries:{
      list:()=>lifeStore().legacyDiaryKeys(),
      read:(scope,day,kind)=>lifeStore().ownedLegacyDiary(scope,day,kind),
    },
  });
  function diaryDocs(scope) {
    const diaries=scope?batch2.diaries(scope):[];
    return {includeLegacyDiaries:false,diaries,archives:scope?batch2.diaryArchives(scope,diaries):[]};
  }
  function updateDiary(input,key) {
    const {scope}=input;
    const {diary:prior}=batch2.readDiary({scope,...key});
    const {diary}=batch2.reviseDiary({scope,...key,requestId:input.requestId??randomUUID(),
      expectedRevision:input.expectedRevision??prior?.revision??0,text:input.content,
      reason:input.reason??'修订私密日记',sourceIds:prior?.sourceIds??[]});
    if (diary) changed();
    return diary;
  }
  const jobs = new JobStore(dataRoot);
  const ticketImages=require('./ticket-images.cjs').createTicketImages(dataRoot,jobs);
  const deepMedia = new DeepMedia(dataRoot,jobs,deepMediaOptions);
  const lifeLedger=new LedgerStore(dataRoot);
  const history=require('./group-history.cjs').createHistory(dataRoot,{sessions,
    config:()=>config,self:()=>client.runtime.selfId,events:()=>lifeLedger.load().conversationState?.life?.events??[],tickets:()=>lifeLedger.load().conversationState?.tickets??[]});
  const longText=createLongTextStore(dataRoot);
  const stagedText=new Map();
  const observedFaces=new Set();
  const observedSuperFaces=new Set();
  const superFacePrefix=(selfId,roomKey)=>JSON.stringify([selfId,roomKey])+':';
  function organizedScope(input){
    const scope=scopeOf(input.scope), room=roomOf(scope.roomKey);
    if (scope.selfId!==client.runtime.selfId ||
      (room.roomType==='group'? !['smart','mention','observe'].includes(config.groupPolicies[room.id]?.mode):
        !config.allowOwnerPrivate || !config.ownerUins.includes(room.id))) throw fault('PERMISSION_DENIED');
    return scope;
  }
  function organizedEvidence(scope,sources) {
    if(!Array.isArray(sources)||sources.length>400)throw fault('INVALID_INPUT');
    const refs=new Map(sources.filter(row=>typeof row?.messageId==='string'&&Number.isFinite(row.at)).map(row=>[row.messageId,row]));
    const roomRows=sessions.rooms.get(scope.roomKey)?.messages??[];
    const conversation=lifeLedger.load().conversationState;
    const original=roomRows.filter(row=>row.direction==='in'&&row.selfId===scope.selfId&&
      !row.simulated&&!incompleteHistory(row)&&!row.quote&&!row.replyToId&&!row.images?.length&&!row.links?.length&&
      !row.files?.length&&!row.videos?.length&&!row.text?.includes('[合并转发')&&matches(row,refs.get(row.id)))
      .map(row=>({...row,trustedOwner:row.isOwner===true&&config.ownerUins.includes(row.senderId)}));
    const known=new Set(original.map(row=>row.id));
    const prefix='qq:'+scope.roomKey+':';
    const stored=(conversation?.life?.events??[]).flatMap(event=>{
      if(!event.organizerSource||!event.id.startsWith(prefix)||
        ['selfId','bindingId','botId'].some(key=>scope[key]!==event[key])) return [];
      const id=event.id.slice(prefix.length), ref=refs.get(id);
      if(!ref||known.has(id)||ref.at!==event.at||ref.sourceAt!==event.sourceAt) return [];
      const {senderId,isOwner,label}=event.organizerSource;
      return [{id,senderId,senderName:label,timestamp:event.sourceAt,text:event.text,
        trustedOwner:isOwner&&config.ownerUins.includes(senderId)}];
    });
    const choices=new Map((conversation?.life?.events??[]).filter(event=>event.id.startsWith(prefix)&&event.organizerSource&&
      ['selfId','bindingId','botId'].every(key=>event[key]===scope[key])).map(event=>[event.id.slice(prefix.length),event]));
    return [...original,...stored].map(row=>{
      const preference=choices.get(row.id);
      const material=preference?.sourceAt===row.timestamp&&preference.organizerSource.senderId===row.senderId?preference.organizerSource:null;
      const key=JSON.stringify([scope.selfId,scope.bindingId,scope.roomKey,'inbound',row.id,0]);
      const receipt=conversation?.deliveries?.[key];
      const replyIds=receipt?.state==='accepted'?(receipt.messageIds??[]).filter(id=>roomRows.some(reply=>
        reply.direction==='out'&&!reply.simulated&&reply.senderId===scope.selfId&&reply.id===id&&reply.replyToId===row.id)):[];
      return {...row,replyIds,omitMemory:material?.omitMemory===true,omitExperience:material?.omitExperience===true,semantic:material?material.semantic:{}};
    }).sort((a,b)=>a.timestamp-b.timestamp);
    function matches(row,ref){
      return ref&&(Number.isFinite(ref.sourceAt)?row.timestamp===ref.sourceAt:Math.abs(row.timestamp-ref.at)<=600000);
    }
  }
  const organizer=createLifeOrganizer(dataRoot,{readEvidence:organizedEvidence});
  function findInbound(scope,source,senderId,allowReply=false) {
    const row = sessions.rooms.get(scope.roomKey)?.messages.find(item => item.direction === 'in' &&
      item.id === source.evidenceRef && item.selfId === scope.selfId && item.senderId === senderId && item.timestamp === source.at);
    return row && !row.simulated && !incompleteHistory(row) && (!row.quote||allowReply) && !row.text?.includes('[合并转发') ? row : null;
  }
  const companionStore = new CompanionStore(dataRoot, {
    minGap: () => config.life.proactiveMinGapMinutes,
    careEligible(scope, care, now) {
      const life = config.life;
      const room = roomOf(scope.roomKey);
      if (!batch2.canShareKnowledge(scope,care)) return false;
      if (client.runtime.selfId && scope.selfId !== String(client.runtime.selfId)) return false;
      if (!life.enabled || inQuietHours(now, life.quietStartHour, life.quietEndHour)) return false;
      if (room.roomType === 'group') {
        const policy = config.groupPolicies[room.id];
        return policy?.mode === 'smart' && policy?.groupRole !== 'work' && !policy.frontendTriageOnly && life.proactiveGroupEnabled;
      }
      return life.proactiveDmEnabled && config.ownerUins.includes(room.id);
    },
    findInbound,
    findDecisionInbound(scope, source, senderId) {
      if (scope.selfId !== client.runtime.selfId) return null;
      const room = roomOf(scope.roomKey);
      if (room.roomType === 'group' ? !['mention','smart'].includes(config.groupPolicies[room.id]?.mode) :
          !config.allowOwnerPrivate || !config.ownerUins.includes(senderId)) return null;
      const row = findInbound(scope,source,senderId);
      return row && !row.replyToId && !row.images?.length && !row.links?.length && !row.files?.length && !row.videos?.length
        ? row : null;
    },
  });
  const evidence = () => new EvidenceStore(lifeStore());
  function observe(row) {
    if (!config.life.enabled || row.simulated || incompleteHistory(row)) return;
    try { evidence().observe(row, (sessions.rooms.get(row.roomKey)?.messages || []).filter(entry=>!incompleteHistory(entry))); }
    catch { appendTrace({kind:'error', stage:'life_evidence', summary:'互动切片保存失败', decision:'error'}); }
  }
  const client = new OneBotClient(root, {dataDir: dataRoot, onState: changed, onMessage: receive,
    onGroups: (rows, reset) => {
      if (reset) { knownGroups.clear(); seen.clear(); recalled.clear(); }
      for (const row of rows) rememberGroup(qqId(row.group_id), row.group_name);
      changed();
    }});

  function rememberGroup(id, name) {
    if (!id) return;
    const label = clip(name, 100) || knownGroups.get(id) || id;
    if (knownGroups.get(id) !== label) { knownGroups.set(id, label); changed(); }
  }

  function appendTrace(trace) {
    const stored = sessions.appendTrace(trace);
    if(trace.roomKey==='runtime'&&trace.kind==='error'){
      try{turnDiagnostics.record({scope:'runtime',turn:randomUUID(),stage:'runtime',status:'error',
        reason:trace.stage==='sticker_vlm'?'MEDIA_DECODER':trace.stage==='life_organize'?'LIFE_ORGANIZE':'UNCLASSIFIED'});}catch{}
    }
    changed();
    return stored;
  }

  function reserveInboxSlot(event) {
    if (inbox.length < INBOX_LIMIT) return true;
    if (!event.directed) return false;
    const ambient = inbox.findIndex(row => !row.directed);
    if (ambient < 0) return false;
    inbox.splice(ambient, 1);
    return true;
  }

  function enqueue(event) {
    inbox.push(event);
    notify('inbox');
  }

  function rememberMemberSnippet(row) {
    if (row.direction !== 'in' || row.simulated || incompleteHistory(row) || !row.roomKey.startsWith('group:') || !qqId(row.senderId)) return;
    const original = row.text?.split(/\[合并转发[^\]]*\]/u, 1)[0];
    const text = clip(original?.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').trim(), 120);
    if (!text) return;
    const key = row.roomKey + ':' + row.senderId;
    const prior = memberSnippets.get(key) || [];
    const snippets = [...prior.filter(item => item.id !== row.id), {id: row.id, text, timestamp: row.timestamp}]
      .sort((a, b) => a.timestamp - b.timestamp).slice(-10);
    memberSnippets.delete(key);
    memberSnippets.set(key, snippets);
    if (memberSnippets.size > 5000) memberSnippets.delete(memberSnippets.keys().next().value);
  }

  function trackGroupMember(event, stored) {
    const {groupId, senderId: userId, senderName: displayName, isOwner, directed: direct} = event;
    rememberMemberSnippet(stored);
    const store = lifeStore();
    const member = store.touchMember({groupId, userId, displayName, isOwner, direct});
    if (memberTier(member, Infinity)) {
      const key = event.roomKey + ':' + userId;
      if (!memberCandidates.has(key)) memberCandidates.set(key, {groupId, userId, roomKey: event.roomKey, retryAt: 0});
      if (memberCandidates.size > 5000) memberCandidates.delete(memberCandidates.keys().next().value);
    }
  }

  function claimGroupMember(input={}) {
    const now = Date.now();
    if (memberClaim?.expiresAt > now) return null;
    memberClaim = null;
    const store = lifeStore();
    const scoped=input.scope?organizedScope(input):null;
    const groupOfScope=scoped&&roomOf(scoped.roomKey).id;
    const verified=scoped?organizedEvidence(scoped,input.sources):null;
    if(scoped){
      const group=store.groupMembers(groupOfScope);
      for(const row of verified){
        if(!memberTier(group.members[row.senderId],Infinity)||row.timestamp<=(group.forgotten?.[row.senderId]??0))continue;
        const key=scoped.roomKey+':'+row.senderId;
        if(!memberCandidates.has(key))memberCandidates.set(key,{groupId:groupOfScope,userId:row.senderId,roomKey:scoped.roomKey,retryAt:0});
      }
    }
    for (const [key, candidate] of memberCandidates) {
      const {groupId, userId, roomKey, retryAt} = candidate;
      if(scoped&&groupId!==groupOfScope)continue;
      if (retryAt > now) continue;
      const mode = config.groupPolicies[groupId]?.mode;
      const group = mode && mode !== 'ignore' && store.groupMembers(groupId);
      const member = group?.members[userId];
      if (!memberTier(member, Infinity)) { memberCandidates.delete(key); continue; }
      const tier = memberTier(member, now);
      if (!tier) { candidate.retryAt = member.lastSummarizedAt + 6 * 60 * 60_000; continue; }
      if(scoped){
        const evidence=verified.filter(row=>row.senderId===userId&&row.timestamp>(group.forgotten?.[userId]??0)&&
          row.timestamp>(member.lastSummarizedAt??0)&&row.timestamp>=now-5*86400000)
          .map(row=>({id:row.id,tag:groupImpression(row.text)})).filter(row=>row.tag).slice(-6);
        if(!evidence.length)continue;
        if(!store.reserveMemberSummary())return null;
        candidate.retryAt=now+6*60*60_000;
        const token=randomUUID();
        memberClaim={token,scope:scoped,key,groupId,userId,tier,msgCount:member.stats.msgCount,expiresAt:now+120000,evidence};
        return {token,evidence:evidence.map(row=>row.tag),scope:scoped};
      }
      for (const row of sessions.rooms.get(roomKey)?.messages || []) {
        if (row.senderId === userId) rememberMemberSnippet(row);
      }
      const recent = (memberSnippets.get(key) || [])
        .filter(item => item.timestamp > (group.forgotten?.[userId] ?? -1) &&
          item.timestamp >= Math.max(member.lastSummarizedAt ?? 0, now - 5 * 24 * 60 * 60_000));
      const snippets = recent.map(item => item.text);
      if (!snippets.length) { memberCandidates.delete(key); continue; }
      const context = (sessions.rooms.get(roomKey)?.messages || []).filter(row => row.direction === 'in' && !row.simulated && !incompleteHistory(row) &&
        row.senderId !== userId && recent.some(item => Math.abs(row.timestamp - item.timestamp) <= 2 * 60_000))
        .slice(-8).map(row => clip(row.text?.split('[合并转发', 1)[0], 120));
      if (!store.reserveMemberSummary()) return null;
      candidate.retryAt = now + 6 * 60 * 60_000;
      const token = randomUUID();
      memberClaim = {token, groupId, userId, tier, msgCount: member.stats.msgCount, expiresAt: now + 120_000};
      return {token, groupId, userId, tier, member, snippets, context};
    }
    return null;
  }

  function finishGroupMember({token, patch, scope, release}) {
    if (!memberClaim || memberClaim.token !== token) return {member: null};
    const claim = memberClaim;
    memberClaim = null;
    const mode = config.groupPolicies[claim.groupId]?.mode;
    const retry=()=>{
      const candidate=memberCandidates.get(claim.key);
      if(candidate)candidate.retryAt=Date.now()+30000;
    };
    if(release||claim.expiresAt<=Date.now()||!mode||mode==='ignore'){
      retry();
      return {member:null};
    }
    try{
      if(claim.scope){
        if(JSON.stringify(organizedScope({scope}))!==JSON.stringify(claim.scope))throw fault('SCOPE_CHANGED');
        if(!config.life.enabled||!config.life.reflectionEnabled)throw fault('PERMISSION_DENIED');
        patch={tags:[...new Set(claim.evidence.map(row=>row.tag))]};
      }
      if(!record(patch))return {member:null};
      const member=lifeStore().summarizeMember({...claim,patch});
      if(member)changed();
      return {member};
    }catch(err){
      retry();
      throw err;
    }
  }

  function cancelMemberClaim(groupId, userId) {
    if (memberClaim?.groupId === String(groupId) && (userId === undefined || memberClaim.userId === String(userId))) memberClaim = null;
  }

  const pokeSources = new Map(), pokeCooldown = new Map();
  function rememberInbound(event, deliver, sampled=false) {
    if (deliver && event.poke && event.groupId && !event.simulated && event.eventId) {
      if (pokeSources.size>=128) pokeSources.delete(pokeSources.keys().next().value);
      pokeSources.set(event.eventId, {groupId:event.groupId, senderId:event.senderId, selfId:event.selfId, until:Date.now()+60000});
    }
    if(recalled.has([event.selfId,event.roomKey,event.messageId].join('|')))return;
    const stored = sessions.recordInbound(event);
    const complete = !incomplete(event);
    if(event.groupId&&!deliver&&!event.simulated){
      const {selfId,roomKey,messageId,senderId,timestamp:at}=event;
      if(historyCandidates.length>=128)historyCandidates.shift();
      historyCandidates.push({selfId,roomKey,messageId,senderId,at});
    }
    if (deliver && !event.simulated && complete) observe(stored);
    if (!event.simulated) lastReceivedAt = Date.now();
    if (complete && !event.simulated && event.groupId && !event.poke) {
      try { trackGroupMember(event, stored); }
      catch {
        appendTrace({roomKey: event.roomKey, kind: 'error', stage: 'member_touch', summary: '群友互动统计写入失败', decision: 'error'});
      }
    }
    if (complete && !event.simulated && event.groupId && (event.images.length || event.files?.length || event.videos?.length)) {
      const recent = recentMedia.get(event.groupId) || [];
      recentMedia.delete(event.groupId);
      recentMedia.set(event.groupId, [event, ...recent].slice(0, 8));
      if (recentMedia.size > 40) recentMedia.delete(recentMedia.keys().next().value);
    }
    if (!event.simulated && event.groupId && !event.poke && event.senderId) {
      const senderKey = `${event.selfId}:${event.groupId}:${event.senderId}`;
      const prior = lastSenderMessage.get(senderKey);
      if (complete) {
        if (event.directed && !event.replyToId && !event.images?.length && prior?.hasImages &&
            prior.messageId && prior.messageId !== event.messageId &&
            event.timestamp >= prior.timestamp && event.timestamp - prior.timestamp <= PRIOR_SENDER_IMAGE_WINDOW_MS) {
          event.priorSenderImageId = prior.messageId;
        }
        lastSenderMessage.delete(senderKey);
        lastSenderMessage.set(senderKey, {
          groupId: event.groupId,
          messageId: event.messageId,
          timestamp: event.timestamp,
          hasImages: Boolean(event.images?.length)
        });
        if (lastSenderMessage.size > 256) lastSenderMessage.delete(lastSenderMessage.keys().next().value);
      } else {
        lastSenderMessage.delete(senderKey);
      }
    }
    if(deliver||sampled||!event.groupId)appendTrace({roomKey: event.roomKey, kind: 'inbound', stage: event.simulated ? 'sandbox_inject' : 'onebot_receive',
      summary: 'OneBot 收到消息', simulated: event.simulated,
      meta: {eventId: event.eventId, messageId:event.messageId, directed: event.directed, deliveredToBrain:!!deliver, poke:!!event.poke}});
    if (deliver) {
      if (complete) enqueue(event);
      else {
        const {key,eventId,messageId,selfId,senderId,senderName,groupId,groupName,roomKey,roomType,timestamp,ingressAt,isOwner,directed,at,replyToSelf,replyToId,qqTrigger,simulated} = event;
        const addressedName=addressedByName(event.text,config.botName)?config.botName:undefined;
        enqueue({key,eventId,messageId,selfId,senderId,senderName,groupId,groupName,roomKey,roomType,timestamp,ingressAt,isOwner,
          directed,at,replyToSelf,replyToId,qqTrigger,addressedName,simulated,text:'',textTruncated:true,...(event.longRef?{longRef:event.longRef}:{})});
      }
    }
  }

  async function resolveImages(segments, socket, deadline) {
    const found = imagesOf(segments);
    const limit = 4 - found.length;
    if (!limit) return found;
    const lookups = new Map(), updates = [];
    for (const segment of segments) {
      if (!isImage(segment) || imageUrl(segment)) continue;
      const file = segment.data?.file;
      if (typeof file !== 'string' || !/^[\w{}-][\w.{}-]{0,255}$/.test(file)) continue;
      if (!lookups.has(file)) {
        if (lookups.size >= limit) continue;
        lookups.set(file, lookup(file));
      }
      updates.push(lookups.get(file).then(url => {
        if (url) segment.data = {...segment.data, url};
      }));
    }
    if (updates.length) {
      await Promise.all(updates);
    }
    return imagesOf(segments);

    async function lookup(file) {
      const timeout = Math.min(800, deadline - Date.now());
      if (timeout <= 0) return '';
      try { return imageUrl({data: await client.api('get_image', {file}, timeout, socket)}); }
      catch { return ''; }
    }
  }

  function decodedVideo(video, deadline) {
    if (decoding.has(video.cachePath)) return decoding.get(video.cachePath)
      .then(frame => frame ? {...video, ...frame} : video);
    if (decoding.size >= 2) return video;
    const job = Promise.all([media.videoFrames(video, deadline).catch(() => null), media.videoAudio(video, deadline).catch(() => null)])
      .then(([result, audioBytes]) => ({...(result?.frameImage ?
        {frameImage: result.frameImage, frameKind: result.frameKind, ...(result.frames ? {frames: result.frames} : {})} : {}),
        ...(audioBytes ? {audioBytes} : {})}))
      .finally(() => decoding.delete(video.cachePath));
    decoding.set(video.cachePath, job);
    return job.then(frame => frame ? {...video, ...frame} : video);
  }

  async function resolveAttachment({type, data = {}}, groupId, socket, deadline) {
    const info = attachmentInfo(type, data || {});
    if (info.size > ATTACHMENT_LIMITS[type] || !data) return info;
    let remainingDownload = attachmentDownloadMs[type];
    const attempts = new Set();
    async function downloadResult(result, trustedResult) {
      if (!result) return;
      const candidate = mediaCandidate(result, trustedResult);
      if (!candidate || attempts.has(candidate.value)) return;
      attempts.add(candidate.value);
      const resultMeta = trustedResult && typeof result === 'object' ? attachmentInfo(type, {...data, ...result}) : info;
      const metadata = {...info, ...(resultMeta.name !== (type === 'file' ? '文件' : '视频') ? {name: resultMeta.name} : {}),
        size: resultMeta.size ?? info.size};
      const started = Date.now();
      const timeout = Math.min(remainingDownload, deadline - started);
      if (timeout <= 0 || attachmentDownloads >= 8) return;
      attachmentDownloads++;
      try {
        const signal = AbortSignal.timeout(timeout);
        const cached = await media.inboundAttachment(type, metadata, candidate, signal).catch(() => null);
        return cached?.cachePath ? cached : null;
      } finally {
        attachmentDownloads--;
        remainingDownload = Math.max(0, remainingDownload - (Date.now() - started));
      }
    }
    let cached = await downloadResult(data, false);
    const id = data.file_id ?? data.id ?? data.file;
    const fileId = typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : '';
    if (!cached && /^\/?[\w{}.+=-][\w{}./+=-]{0,299}$/u.test(fileId) && !fileId.includes('..') && !fileId.includes('//')) {
      const busid = Number(data.busid ?? data.bus_id ?? 0);
      const actions = [['get_file', {file_id: fileId, file: fileId}]];
      if (groupId && type === 'file' && Number.isSafeInteger(busid) && busid >= 0) {
        actions.unshift(['get_group_file_url', {group_id: Number(groupId), file_id: fileId, busid}]);
      }
      for (const [action, params] of actions) {
        const time = Math.min(700, deadline - Date.now());
        if (time <= 0 || remainingDownload <= 0) break;
        const result = await client.api(action, params, time, socket).catch(() => null);
        cached = await downloadResult(result, true);
        if (cached) break;
      }
    }
    if (type === 'video' && cached) return decodedVideo(cached, Math.min(deadline, Date.now() + 6000));
    return cached || info;
  }

  async function resolveVoice(data, socket, deadline) {
    if (voiceJobs >= 3 || Number(data?.file_size ?? data?.size) > VOICE_BYTES || deadline <= Date.now()) return;
    voiceJobs++;
    try {
      const attempted = new Set();
      const fetchVoice = candidate => {
        if (!candidate || attempted.has(candidate.value)) return;
        attempted.add(candidate.value);
        return media.inboundVoice(candidate, deadline).catch(() => null);
      };
      const direct = await fetchVoice(mediaCandidate(data, true));
      if (direct) return direct;
      const id = data?.file_id ?? data?.file;
      const timeout = Math.min(900, deadline - Date.now());
      if (typeof id !== 'string' || !/^[\w{}-][\w.{}=+-]{0,255}$/.test(id) || id.includes('..') || timeout <= 0) return;
      const result = await client.api('get_record', {file: id, out_format: 'wav'}, timeout, socket).catch(() => null);
      return await fetchVoice(mediaCandidate(result, true));
    } finally { voiceJobs--; }
  }

  const audioKey = ({selfId, roomKey, messageId}) => JSON.stringify([selfId, roomKey, messageId]);

  async function enrichMedia(event, segments, socket, deadline, scope = event) {
    const expanded = await forwardText(segments, socket, Math.min(Date.now() + 2400, deadline));
    const current = segments.filter(segment => segment.type !== 'forward');
    const choose = (type, limit) => [...current.filter(s => s.type === type).slice(0, limit),
      ...expanded.media.filter(s => s.type === type).slice(0, limit)];
    const currentSource = {kind: 'current', senderId: event.senderId};
    const tagSource = (segment, result) => segment.source ? {...result, source: segment.source} : result;
    const resolve = segment => resolveAttachment(segment, event.groupId, socket, deadline)
      .then(result => tagSource(segment, result))
      .catch(() => attachmentInfo(segment.type, segment.data || {}));
    const records = choose('record', 3).slice(0, 4);
    const forwardsWithImages = expanded.media.filter(isImage);
    const [images, forwardedImages, files, videos, voices] = await Promise.all([
      resolveImages(current, socket, deadline), resolveImages(forwardsWithImages, socket, deadline),
      Promise.all(choose('file', 3).map(resolve)), Promise.all(choose('video', 2).map(resolve)),
      Promise.all(records.map(segment => resolveVoice(segment.data, socket, Math.min(deadline, Date.now() + 5800))))
    ]);
    const allowed = () => !closed && client.isCurrent(socket) && client.runtime.selfId === scope.selfId && (scope.groupId
      ? ['mention', 'smart'].includes(config.groupPolicies[scope.groupId]?.mode)
      : maySend({roomType: 'private', id: scope.senderId}));
    const sources = [];
    const audioRefs = [];
    const storeClip = (bytes, kind, source) => {
      const ref = audio.put(bytes, kind, source.speaker || (source.kind === 'current' ? mediaSpeaker(event.senderName) : ''),
        source, audioKey(event), scope.roomKey, allowed);
      if (!ref) return;
      audioRefs.push(ref);
      sources.push({id: ref.id, ...source});
    };
    voices.forEach((bytes, index) => storeClip(bytes, 'voice', records[index].source || currentSource));
    event.videos = videos.map(({audioBytes, ...video}) => {
      if (audioBytes) storeClip(audioBytes, 'video', video.source || currentSource);
      return video;
    });
    if (!videos.length) delete event.videos;
    if (audioRefs.length) {
      event.audioRefs = audioRefs;
      event.audioSources = sources;
    }
    event.images = [...new Set([...images, ...forwardedImages])];
    const imageSources = forwardsWithImages.map(segment => ({index: event.images.indexOf(imageUrl(segment)), ...segment.source}))
      .filter(source => source.index >= 0);
    if (imageSources.length) event.imageSources = imageSources;
    if (files.length) event.files = files;
    const frames = [...new Set(videos.map(video => video.frameImage).filter(Boolean))];
    if (frames.length) event.videoFrames = frames;
    if (expanded.text) {
      event.forwardText = expanded.text;
      if (expanded.tail) event.forwardTail = expanded.tail;
      if (expanded.nodes.length) event.forwardNodes = expanded.nodes;
    }
  }

  async function resolveQuote(event, socket, deadline) {
    const current = () => client.isCurrent(socket) && client.runtime.selfId === event.selfId;
    if (!current()) return;
    const cached = sessions.quote(event.roomKey, event.replyToId, event.selfId);
    if (cached) {
      if (cached.textTruncated) return cached;
      const saved = audio.forMessage(audioKey({...event, messageId: event.replyToId}));
      if (saved.audioRefs.length) return {...cached, ...saved};
      if (!cached.videos?.length && !cached.text?.includes('[语音]')) return cached;
    }
    const raw = await client.api('get_msg', {message_id: Number(event.replyToId)}, 900, socket).catch(() => null);
    if (!current()) return;
    if (!raw) return cached;
    if (raw.self_id != null && qqId(raw.self_id) !== event.selfId) return cached;
    const parsed = parseEvent({...raw, post_type: 'message', self_id: event.selfId,
      message_type: raw.message_type || (qqId(raw.group_id) ? 'group' : 'private')}, true);
    if (!parsed || parsed.event.messageId !== event.replyToId) return cached;
    const original = parsed.event;
    const samePrivateRoom = event.roomType === 'private' && original.roomType === 'private' &&
      original.senderId === event.selfId && qqId(raw.target_id ?? raw.peer_id ?? raw.receiver_id) === event.senderId;
    if (original.roomKey !== event.roomKey && !samePrivateRoom) return cached;
    // Sent private messages use the receiver's room but retain the actual sender ID.
    if (samePrivateRoom) original.roomKey = event.roomKey;
    if (incomplete(original)) return {senderId:original.senderId,senderName:original.senderName,textTruncated:true};
    await enrichMedia(original, parsed.segments, socket, deadline, event);
    if (!current()) return;
    if (original.forwardText) original.text = inboundText(original);
    return original;
  }

  async function forwardText(segments, socket, deadline) {
    const forwards = segments.filter(segment => segment.type === 'forward').slice(0, 3);
    const output = [], forwardedNodes = [];
    const ids = new Set(), media = [], count = {image: 0, file: 0, video: 0, record: 0};
    const caps = {image: 4, file: 3, video: 2, record: 3};
    async function expand(forward, depth) {
      if (depth > 3 || output.length >= 40 || Date.now() >= deadline || !client.isCurrent(socket)) return;
      const id = clip(forward?.id ?? forward?.resid, 200);
      if (id && ids.has(id)) return;
      if (id) ids.add(id);
      let nodes = forward?.content ?? forward?.messages;
      if (!Array.isArray(nodes) && id) {
        const result = await client.api('get_forward_msg', {message_id: id, id}, Math.max(1, Math.min(800, deadline - Date.now())), socket).catch(() => null);
        nodes = result?.messages ?? result?.message ?? result;
      }
      const entries = Array.isArray(nodes) && nodes.length > 16
        ? [...nodes.slice(0, 10), null, ...nodes.slice(-6)]
        : Array.isArray(nodes) ? nodes : [];
      for (const node of entries) {
        if (output.length >= 40 || Date.now() >= deadline || !client.isCurrent(socket)) break;
        if (!node) {
          output.push('…（中间转发节点省略）…');
          continue;
        }
        const item = node?.type === 'node' ? node.data : node;
        const content = segmentsOf(item?.content ?? item?.message ?? item);
        if (!content.length) continue;
        const speaker = mediaSpeaker(item?.sender?.nickname || item?.nickname || item?.name) || '未知发送者';
        const senderId = qqId(item?.sender?.user_id ?? item?.user_id ?? item?.uin);
        const segments = content.length > 48 ? [...content.slice(0, 32), textSegment('…（中间片段省略）…'), ...content.slice(-16)] : content;
        const text = keepEnds(redactMediaText(segments.map(segment => segment.type === 'text' && typeof segment.data?.text === 'string'
          ? keepEnds(segment.data.text, 4000, 1400) : segmentText(segment)).join('')), 1200);
        const forwardIndex = forwardedNodes.length;
        const source = {kind: 'forward', speaker, depth, forwardIndex, ...(senderId ? {senderId} : {})};
        forwardedNodes.push({speaker, depth, ...(senderId ? {senderId} : {}), text: keepEnds(text, 520)});
        output.push(`${speaker}：${text}`);
        for (const segment of content) {
          const type = isImage(segment) ? 'image' : segment.type;
          if (Object.hasOwn(caps, type) && count[type] < caps[type]) {
            media.push({...segment, source});
            count[type]++;
          }
        }
        for (const nested of content.filter(segment => segment.type === 'forward').slice(0, 3)) await expand(nested.data, depth + 1);
      }
    }
    for (const forward of forwards) await expand(forward.data, 1);
    const text = output.join('\n');
    return {text: forwards.length ? keepEnds(text || '[合并转发记录（展开失败）]', 4000, 1400) : '',
      tail: text.length > 2200 ? text.slice(-1200).toWellFormed() : '', media, nodes: forwardedNodes};
  }

  function collectStickers(event, segments, socket) {
    if (!config.autoCollectStickers || !event.groupId) return;
    const candidates = segments.filter(({type, data}) => type === 'mface' ||
      (type === 'image' && Number(data?.sub_type ?? data?.subType) === 1 && data?.type !== 'flash'));
    for (const candidate of candidates.slice(0, 2)) {
      const url = imageUrl(candidate);
      if (!url || stickerJobs.has(url) || stickerJobs.size >= 8) continue;
      stickerJobs.add(url);
      void media.collect(url, event.groupId, () => client.isCurrent(socket) && config.autoCollectStickers &&
        config.groupPolicies[event.groupId]?.mode !== 'ignore' && !!config.groupPolicies[event.groupId])
        .catch(() => {}).finally(() => stickerJobs.delete(url));
    }
  }

  async function handleRequest(raw, socket) {
    if (raw.request_type !== 'group' || raw.sub_type !== 'invite') return;
    if (!client.isCurrent(socket)) return;
    const selfId = qqId(raw.self_id) || client.runtime.selfId || '';
    const userId = qqId(raw.user_id);
    const groupId = qqId(raw.group_id);
    const flag = typeof raw.flag === 'string' ? raw.flag : Number.isSafeInteger(raw.flag) ? String(raw.flag) : '';
    if (!userId) return;
    const roomKey = groupId ? `group:${groupId}` : 'runtime';
    const isOwner = config.ownerUins.includes(userId);
    const groupLabel = groupId ? `（群 ${groupId}）` : '';
    if (!isOwner) {
      appendTrace({
        roomKey,
        kind: 'approval',
        stage: 'onebot_group_invite',
        decision: 'ignore',
        reason: '非主人发起的入群邀请，已忽略。',
        summary: `已忽略非主人（${userId}）的入群邀请${groupLabel}。`,
        meta: {requestType: 'group', subType: 'invite', groupId: groupId || null, userId}
      });
      return;
    }
    if (!flag || flag.length > 512) {
      appendTrace({
        roomKey,
        kind: 'error',
        stage: 'onebot_group_invite',
        decision: 'error',
        reason: '缺少有效的入群邀请 flag。',
        summary: `自动同意主人（${userId}）的入群邀请失败${groupLabel}。`,
        meta: {requestType: 'group', subType: 'invite', groupId: groupId || null, userId}
      });
      return;
    }
    const key = `request|${selfId}|${groupId}|${flag}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 3000) seen.delete(seen.values().next().value);
    try {
      await client.api('set_group_add_request', {flag, sub_type: 'invite', approve: true}, 10_000, socket);
      if (groupId) rememberGroup(groupId);
      client.lastGroupsAt = 0;
      appendTrace({
        roomKey,
        kind: 'approval',
        stage: 'onebot_group_invite',
        decision: 'approve',
        summary: `已自动同意主人（${userId}）的入群邀请${groupLabel}。`,
        meta: {requestType: 'group', subType: 'invite', groupId: groupId || null, userId}
      });
    } catch (error) {
      process.stderr.write(`自动同意主人入群邀请失败（${error.code || error.name}）。\n`);
      try {
        appendTrace({
          roomKey,
          kind: 'error',
          stage: 'onebot_group_invite',
          decision: 'error',
          summary: `自动同意主人（${userId}）的入群邀请失败${groupLabel}。`,
          reason: clip(error?.message, 400) || 'OneBot 调用失败。',
          meta: {requestType: 'group', subType: 'invite', groupId: groupId || null, userId}
        });
      } catch { /* Preserve error handling safety. */ }
    }
  }

  function receive(raw, socket) {
    if(raw.post_type==='notice'&&raw.notice_type==='group_recall'){
      const groupId=qqId(raw.group_id),selfId=qqId(raw.self_id),id=messageId(raw.message_id);
      if(groupId&&id&&selfId===client.runtime.selfId&&client.isCurrent(socket)){
        const roomKey='group:'+groupId;
        recalled.add([selfId,roomKey,id].join('|'));
        if(recalled.size>3000)recalled.delete(recalled.values().next().value);
        sessions.recallGroup(roomKey,id,selfId);
        const mediaRows = recentMedia.get(groupId);
        if (mediaRows) {
          const kept = mediaRows.filter(item => !(item.selfId === selfId && item.messageId === id));
          if (kept.length) recentMedia.set(groupId, kept);
          else recentMedia.delete(groupId);
        }
        for (const [k, row] of lastSenderMessage) {
          if (row.groupId === groupId && row.messageId === id) lastSenderMessage.delete(k);
        }
        for(let n=inbox.length-1;n>=0;n--)if(inbox[n].selfId===selfId&&inbox[n].roomKey===roomKey&&inbox[n].messageId===id)inbox.splice(n,1);
      }
      return;
    }
    if (raw.post_type === 'request') return handleRequest(raw, socket);
    const parsed = parseEvent(raw);
    if (!parsed) return;
    const {event, segments,boundedText} = parsed;
    event.ingressAt=Date.now();
    if (event.messageId) {
      const key = `${event.selfId}|${event.roomKey}|${event.messageId}`;
      if (seen.has(key)||recalled.has(key)) return;
      seen.add(key);
      if (seen.size > 3000) seen.delete(seen.values().next().value);
      event.key = key;
    }
    client.runtime.receivedCount++;
    changed();
    if (event.groupId) rememberGroup(event.groupId, raw.group_name);
    if(event.at)event.qqTrigger='at';
    const addressed = () => !event.groupId || platformTrigger(event)!=='none' ||
      config.groupPolicies[event.groupId]?.mode==='smart'&&(event.poke && config.pokeAndMedia||addressedByName(event.text,config.botName));
    // Keep quote dependencies on the media chain. Ordinary group text can pass a slow download.
    const media = !incomplete(event) && segments.some(s => isImage(s) || ['record','video','file','forward'].includes(s.type));
    const fast = event.groupId && (incomplete(event)||!event.replyToId && !media);
    const reserve = addressed() || event.replyToId ? 0 : DIRECTED_PREPROCESS_RESERVE;
    const preprocessLimit = INBOX_LIMIT - reserve - (fast || !event.groupId ? 0 : DIRECTED_PREPROCESS_RESERVE);
    if (inboundCount >= preprocessLimit) return;
    const lane = fast ? event.roomKey + '/text' : event.roomKey;
    const senderMediaKey = !incomplete(event) && event.groupId && !event.poke && event.senderId
      ? `${event.selfId}:${event.groupId}:${event.senderId}` : '';
    const waitPriorImage = fast && senderMediaKey && !event.replyToId && addressed()
      ? pendingSenderImage.get(senderMediaKey) : null;
    inboundCount++;
    let release;
    const reset=new Promise(resolve=>{release=resolve;});
    const active={event,release};
    inboundActive.add(active);
    const work = (inboundLanes.get(lane) || Promise.resolve()).catch(() => {}).then(async () => {
      if (waitPriorImage) {
        let timer;
        await Promise.race([
          waitPriorImage.catch(() => {}),
          reset,
          new Promise(resolve => { timer = setTimeout(resolve, PRIOR_SENDER_IMAGE_WAIT_MS); timer.unref?.(); })
        ]).finally(() => clearTimeout(timer));
      }
      if (staleIngress(event)||!client.isCurrent(socket)) return;
      if (event.groupId && (!config.groupPolicies[event.groupId] || config.groupPolicies[event.groupId].mode === 'ignore')) return;
      if (!event.groupId && !maySend({roomType: 'private', id: event.senderId})) return;
      const previous=sessions.rooms.get(event.roomKey)?.messages.findLast(row=>row.direction==='in'&&!row.simulated);
      if(incompleteHistory(previous)&&dependsOnIncomplete({...previous,textTruncated:true},event,config.botName))event.missingPrior=true;
      const deadline = Date.now() + mediaDeadlineMs;
      const [quote] = await Promise.all([
        !incomplete(event) && event.replyToId ? resolveQuote(event, socket, deadline) : undefined,
        !incomplete(event) && media ? enrichMedia(event, segments, socket, deadline) : undefined
      ]);
      if (staleIngress(event)||!client.isCurrent(socket)||client.runtime.selfId!==event.selfId) return;
      if (event.replyToId) {
        event.replyToSelf = quote?.senderId === event.selfId;
        if(event.replyToSelf&&!event.at)event.qqTrigger='reply';
        if (quote?.textTruncated) {
          event.quote={textTruncated:true};
          if(continuation(event.text,config.botName))event.missingPrior=true;
        }
        else if (quote) event.quote = {senderId: quote.senderId, senderName: quote.senderName,
          text: keepEnds(redactMediaText(clip(quote.text, 8000)), 1000),
          images: Array.isArray(quote.images) ? quote.images.slice(0, 8) : [],
          ...(quote.files?.length ? {files: quote.files} : {}), ...(quote.videos?.length ? {videos: quote.videos} : {})};
        if (quote?.audioRefs?.length) {
          event.quote.audioRefs = quote.audioRefs;
          event.quote.audioSources = quote.audioSources;
        }
        if (quote?.forwardTail) event.quote.forwardTail = quote.forwardTail;
        if (quote?.forwardNodes?.length) event.quote.forwardNodes = quote.forwardNodes;
        if (quote?.imageSources?.length) event.quote.imageSources = quote.imageSources;
      }
      event.isOwner = config.ownerUins.includes(event.senderId);
      event.directed = !!addressed();
      event.eventId = randomUUID();
      event.messageId ||= `event-${event.eventId}`;
      event.key ||= event.eventId;
      const mode = config.groupPolicies[event.groupId]?.mode || 'ignore';
      if (event.groupId) {
        if (mode === 'ignore') return;
        event.groupName = knownGroups.get(event.groupId) || event.groupId;
        if(!incomplete(event))collectStickers(event, segments, socket);
      } else if (!maySend({roomType: 'private', id: event.senderId})) return;
      if (event.poke && (!config.pokeAndMedia || event.groupId && config.groupPolicies[event.groupId]?.pokeAndMedia===false)) return;
      const admission=event.groupId?groupAdmission(event,config):null;
      const deliver=!admission||admission.reason==='allowed';
      const sampled=admission&&admission.reason!=='allowed'&&recordGroupPolicy(event,admission);
      if(deliver&&!incomplete(event)){
        for(const id of event.faces??[]){
          if(observedFaces.size>=48)observedFaces.delete(observedFaces.values().next().value);
          observedFaces.add(event.selfId+':'+id);
        }
        if(config.carrier==='llbot')for(const id of event.superFaces??[]){
          if(observedSuperFaces.size>=48)observedSuperFaces.delete(observedSuperFaces.values().next().value);
          observedSuperFaces.add(superFacePrefix(event.selfId,event.roomKey)+id);
        }
      }
      if(deliver&&boundedText&&boundedText.length>4000&&(!event.groupId?event.isOwner:event.directed)){
        const ref='source-'+randomUUID();
        if(stagedText.size>=24)stagedText.delete(stagedText.keys().next().value);
        stagedText.set(ref,{selfId:event.selfId,roomKey:event.roomKey,messageId:event.messageId,senderId:event.senderId,
          text:boundedText,expires:Date.now()+300000});
        event.longRef=ref;
      }
      rememberInbound(event, deliver && reserveInboxSlot(event),sampled);
    });
    const current=Promise.race([work,reset]);
    const settled = current.finally(() => {
      inboundActive.delete(active);
      inboundCount--;
      if (inboundLanes.get(lane) === current) inboundLanes.delete(lane);
      if (senderMediaKey && pendingSenderImage.get(senderMediaKey) === settled) pendingSenderImage.delete(senderMediaKey);
    });
    inboundLanes.set(lane, current);
    if (!fast && senderMediaKey && segments.some(isImage)) pendingSenderImage.set(senderMediaKey, settled);
    return settled;
  }

  function sandbox(input) {
    const room = roomOf(input.roomKey);
    const senderId = qqId(input.senderId);
    if (!senderId || typeof input.text !== 'string' || !input.text.trim() ||
        (input.groupId != null && (room.roomType !== 'group' || qqId(input.groupId) !== room.id))) {
      throw invalid('模拟消息缺少有效的发送者、会话或正文。');
    }
    if (inbox.length >= INBOX_LIMIT) throw invalid('消息队列已满，请稍后重试。');
    const eventId = `sandbox-${randomUUID()}`;
    const group = room.roomType === 'group';
    const at = input.at === true, replyToSelf = input.replyToSelf === true;
    const event = {key: eventId, eventId, messageId: eventId, roomKey: room.roomKey, roomType: room.roomType,
      selfId: client.runtime.selfId || '10000', senderId, senderName: clip(input.senderName, 100) || senderId,
      isOwner: input.isOwner === true, text: clip(input.text, 12_000), images: [],
      links: linksOf([textSegment(input.text)]), hasAttachment: false,
      at, replyToSelf, poke: false, directed: !group || at || replyToSelf, timestamp: Date.now(), simulated: true};
    if (group) {
      event.groupId = room.id;
      event.groupName = knownGroups.get(room.id) || config.groupPolicies[room.id]?.label || room.id;
    }
    simulatedIds.add(eventId);
    if (simulatedIds.size > 3000) simulatedIds.delete(simulatedIds.values().next().value);
    rememberInbound(event, true);
    return {event};
  }

  function resolveTarget(input) {
    const groupId = input.groupId === undefined ? '' : qqId(input.groupId);
    const userId = input.userId === undefined ? '' : qqId(input.userId);
    if ((input.groupId !== undefined && !groupId) || (input.userId !== undefined && !userId) || (groupId && userId)) {
      throw invalid('请只指定一个有效的 QQ 群或私聊。');
    }
    const room = roomOf(input.roomKey || (groupId ? `group:${groupId}` : `private:${userId}`));
    if ((groupId && (room.roomType !== 'group' || room.id !== groupId)) ||
        (userId && (room.roomType !== 'private' || room.id !== userId))) throw invalid('发送目标与会话不一致。');
    return room;
  }

  function maySend(room, guestPrivate = false) {
    if (guestPrivate && (room.roomType !== 'private' || !config.allowGuestPrivate || config.ownerUins.includes(room.id))) return false;
    if (room.roomType === 'private') return config.ownerUins.includes(room.id) ? config.allowOwnerPrivate : config.allowGuestPrivate;
    return ['mention', 'smart'].includes(config.groupPolicies[room.id]?.mode);
  }

  const speechTransfers = new Map();
  const MAX_SPEECH_BASE64 = 2_000_000;
  const MAX_SPEECH_CHUNK = 180_000;
  const SPEECH_TRANSFER_TTL = 120_000;

  function pruneSpeechTransfers(now = Date.now()) {
    for (const [id, entry] of speechTransfers) {
      if (now - entry.updatedAt > SPEECH_TRANSFER_TTL) speechTransfers.delete(id);
    }
    while (speechTransfers.size > 8) {
      speechTransfers.delete(speechTransfers.keys().next().value);
    }
  }

  async function checkSpeech(input = {}) {
    if (input.roomKey || input.groupId || input.userId) {
      const room = resolveTarget(input);
      if (!maySend(room) || room.roomType === 'private' && !config.ownerUins.includes(room.id)) throw invalid('该会话未获准发送语音。');
    }
    if (!client.runtime.connected || !client.runtime.loggedIn || !client.runtime.selfId) {
      throw invalid('QQ 尚未登录或 OneBot 未连接。');
    }
    const encoder = await checkSpeechEncoder();
    return {ok: true, selfId: client.runtime.selfId, engine: encoder.engine};
  }

  function uploadSpeech({transferId, chunk, done} = {}) {
    if (typeof chunk !== 'string' || !chunk.length || chunk.length > MAX_SPEECH_CHUNK) {
      throw invalid('语音分片数据无效或超过单片限制。');
    }
    pruneSpeechTransfers();
    let id = typeof transferId === 'string' && transferId ? transferId : '';
    let entry;
    if (id) {
      entry = speechTransfers.get(id);
      if (!entry || entry.ready) throw invalid('语音传输会话不存在或已结束。');
    } else {
      id = 'speech-' + randomUUID();
      entry = {chunks: [], length: 0, ready: false, updatedAt: Date.now()};
      speechTransfers.set(id, entry);
    }
    if (entry.length + chunk.length > MAX_SPEECH_BASE64) {
      speechTransfers.delete(id);
      throw invalid('合成音频体积超过限制，请缩短朗读正文。');
    }
    entry.chunks.push(chunk);
    entry.length += chunk.length;
    entry.updatedAt = Date.now();
    if (done === true) entry.ready = true;
    return {ok: true, transferId: id, ready: entry.ready};
  }

  function consumeSpeech(transferId) {
    pruneSpeechTransfers();
    const entry = speechTransfers.get(transferId);
    speechTransfers.delete(transferId);
    if (!entry || !entry.ready || !entry.length) throw invalid('合成语音数据已过期或未上传完成。');
    const audio = entry.chunks.join('');
    const bytes = Buffer.from(audio, 'base64');
    if (!bytes.length || bytes.toString('base64') !== audio) throw invalid('合成音频的 Base64 无效。');
    return bytes;
  }

  function outRecord(input) {
    const senderId = client.runtime.selfId || (input.simulated === true ? '10000' : '');
    const {media: details, text} = input;
    const attachmentLabels = details ? [details.imageFile && '[图片]', details.stickerId && '[表情包]',
      (details.voiceFile || details.voiceText) && '[语音]', details.file && '[文件]'].filter(Boolean) : [];
    const sticker = details?.stickerId ? {id: details.stickerId} : details?.sticker;
    const message = sessions.recordOutbound({...input, text: [text, ...attachmentLabels].filter(Boolean).join(' '),
      media: {...details, sticker}}, {senderId, senderName: client.runtime.nickname || config.botName});
    changed();
    observe(message);
    return message;
  }

  async function send(input, markDispatched, authorized) {
    const room = resolveTarget(input);
    const {roomKey} = room;
    const mode = input.mode === undefined ? 'normal' : input.mode;
    if (!['normal', 'forward'].includes(mode)) throw invalid('发送模式无效，只支持 normal 或 forward。');
    const bubbles = structuredBubbles(input.segments);
    const explicitForwardNodes = structuredForwardNodes(input.forwardMessages);
    const explicitForward = explicitForwardNodes.length > 0 || mode === 'forward';
    if (explicitForward && (bubbles.length || input.videoFile || input.imageFile || input.stickerId || input.voiceFile || input.speechTransferId || input.file)) {
      throw invalid('合并转发模式只支持文本内容。');
    }
    if (explicitForwardNodes.length && typeof input.text === 'string' && input.text.trim()) {
      throw invalid('合并转发模式请只提供 forwardMessages。');
    }
    if (input.voiceFile && input.speechTransferId) {
      throw invalid('voiceText 与 voiceFile 不能同时提供。');
    }
    const body = !bubbles.length && !explicitForwardNodes.length && typeof input.text === 'string' && input.text.trim() ? input.text : '';
    const supportedFace=value=>value==='14'||observedFaces.has(client.runtime.selfId+':'+value);
    const supportedSuper=value=>config.carrier==='llbot'&&observedSuperFaces.has(superFacePrefix(client.runtime.selfId,roomKey)+value);
    const faceSegment=(id,superFace=false)=>({type:'face',data:{id,...(superFace?{sub_type:3}:{})}});
    const face=faceId(input.faceId);
    const superFace=faceId(input.superFaceId);
    const standaloneFace=input.faceId!==undefined||input.superFaceId!==undefined;
    let mixed;
    if(input.spans!==undefined){
      if(authorized||input.guestPrivate||body||bubbles.length||explicitForward||standaloneFace||
        ['imageFile','videoFile','stickerId','file','voiceFile','speechTransferId','voiceText'].some(key=>input[key]!=null)||
        !Array.isArray(input.spans)||!input.spans.length||input.spans.length>12)throw invalid('QQ 表情气泡格式无效。');
      mixed=input.spans.map(span=>{
        if(!record(span)||Object.keys(span).length!==1)throw invalid('QQ 表情气泡格式无效。');
        if(faceId(span.faceId)!==undefined&&supportedFace(faceId(span.faceId)))return faceSegment(faceId(span.faceId));
        if(faceId(span.superFaceId)!==undefined&&supportedSuper(faceId(span.superFaceId)))return faceSegment(faceId(span.superFaceId),true);
        if(typeof span.text==='string'&&span.text.trim()&&!/\[CQ:|\[(?:face|superface|sticker):/iu.test(span.text))return textSegment(span.text);
        throw invalid('QQ 表情气泡格式无效。');
      });
      if(!mixed.some(x=>x.type==='face')||mixed.reduce((n,x)=>n+(x.data.text?.length??0),0)>1000)
        throw invalid('QQ 表情气泡格式无效。');
    }
    if (standaloneFace && ((input.faceId!==undefined ? input.superFaceId!==undefined||face===undefined||!supportedFace(face) :
      superFace===undefined||!supportedSuper(superFace)) || body || bubbles.length || explicitForward || authorized ||
      ['imageFile','videoFile','stickerId','file','voiceFile','speechTransferId','voiceText'].some(key=>input[key]!=null))) {
      throw invalid('QQ 自带表情需单独发送并提供有效编号。');
    }
    if (body.length > 30_000) throw invalid('QQ 消息正文超过 30000 字符。');
    for (const key of ['imageFile', 'videoFile', 'stickerId', 'file', 'voiceFile', 'speechTransferId', 'speechSelfId', 'voiceText']) {
      if (input[key] != null && typeof input[key] !== 'string') throw invalid('附件参数无效。');
    }
    if (!bubbles.length && !explicitForwardNodes.length && !body && !mixed && !standaloneFace && !input.videoFile && !input.imageFile && !input.stickerId &&
        !input.voiceFile && !input.speechTransferId && !input.file && !authorized) {
      throw invalid('发送内容为空。');
    }
    const ref = typeof input.replyToMessageId === 'string' && /^event-[a-f\d-]{36}$/.test(input.replyToMessageId)
      ? undefined : input.replyToMessageId;
    const simulated = input.simulated === true || simulatedIds.has(ref) ||
      (typeof ref === 'string' && ref.startsWith('sandbox-'));
    if (authorized && (simulated || !client.runtime.loggedIn || client.runtime.selfId !== authorized.account)) throw fault('PERMISSION_DENIED');
    const socket = client.socket;
    const selfId = client.runtime.selfId;
    if(input.expectedSelfId!==undefined&&input.expectedSelfId!==selfId)throw definite('OneBot 登录身份已变化。');
    const group = room.roomType === 'group';
    const ownerPrivate = !group && config.ownerUins.includes(room.id);
    const guestPrivate = input.guestPrivate === true || !group && !ownerPrivate;
    if (guestPrivate && (input.voiceFile || input.voiceText || input.speechTransferId || input.imageFile ||
        input.videoFile || input.file || input.stickerId || standaloneFace || mixed || explicitForwardNodes.length || bubbles.some(bubble => !bubble.text))) {
      throw invalid('访客私聊仅支持文本。');
    }
    for (const {stickerId} of [input, ...bubbles]) {
      if (stickerId) media.resolveStickerForSend(stickerId);
    }
    if (!simulated && (!maySend(room, input.guestPrivate) || !client.runtime.connected)) throw invalid('该会话未获准发送或 OneBot 尚未连接。');
    if(!simulated)assertGroupReply(input,room);
    if (!simulated && ref != null && ref !== '' && !messageId(ref)) throw invalid('引用消息编号无效。');
    if (input.speechTransferId && !simulated && input.speechSelfId && input.speechSelfId !== selfId) {
      speechTransfers.delete(input.speechTransferId);
      throw definite('QQ 登录账号已变化，请重新发起语音发送。');
    }

    const speechBytes = input.speechTransferId && !simulated ? consumeSpeech(input.speechTransferId) : undefined;
    const standalone=standaloneFace?faceSegment(face??superFace,superFace!==undefined):null;
    const prepared = mixed ? {segments:mixed,labels:[mixed.map(x=>segmentText(x,client.runtime.selfId)).join('')]}
      :standalone ? {segments:[standalone],labels:[segmentText(standalone,client.runtime.selfId)]} : authorized?.material ? {
      segments:authorized.material.artifact.mime.startsWith('image/') ? [{type:'image',data:{file:'base64://'+authorized.material.bytes.toString('base64')}}] : [],
      labels:[authorized.material.artifact.mime.startsWith('image/')?'[图片]':'[文件]'],
      file:authorized.material.artifact.mime.startsWith('image/') ? null :
        {name:authorized.material.artifact.name,file:'base64://'+authorized.material.bytes.toString('base64')},
    } : simulated ? {segments: [], labels: [input.videoFile && '[视频]',input.imageFile && '[图片]', input.stickerId && '[表情包]',
      (input.voiceFile || input.speechTransferId) && '[语音]', input.file && '[文件]'].filter(Boolean),
      sticker: input.stickerId && {id: input.stickerId}} : await media.outbound({...input, speechBytes});
    const singleBubble = input.singleBubble === true;
    const humanSpeech = !singleBubble && (input.humanSpeech ?? config.humanSpeech) === true;
    const forwardLongReport = input.forwardLongReport ?? config.forwardLongReport;
    const maxBubbles = Math.max(1, limitOf(input.maxBubbles, config.maxBubbles, 16));
    const typingDelayMsPerChar = limitOf(input.typingDelayMsPerChar, config.typingDelayMsPerChar, 30_000);
    const maxTypingDelayMs = limitOf(input.maxTypingDelayMs, config.maxTypingDelayMs, 30_000);
    const targetId = Number.isSafeInteger(Number(room.id)) ? Number(room.id) : room.id;
    const target = group ? {group_id: targetId} : {user_id: targetId};
    const messageIds = [];
    let partsSent = 0;
    let referenced = false;

    async function api(action, params, timeout) {
      if (input.quietSensitive && inQuietHours(Date.now(),config.life.quietStartHour,config.life.quietEndHour)) throw definite('已进入免打扰时段');
      if (input.expectedSelfId!==undefined && (group||!config.allowOwnerPrivate||!config.ownerUins.includes(room.id)))
        throw definite('主人私聊授权已变化。');
      if (!maySend(room, input.guestPrivate) || !client.isOpen(socket) || (selfId && selfId !== client.runtime.selfId)) {
        throw definite('发送目标策略或 OneBot 连接已变化。');
      }
      if (input.proactiveGroup) {
        const policy = config.groupPolicies[room.id], life = config.life;
        if (!group || policy?.mode !== 'smart' || policy.groupRole === 'work' || policy.frontendTriageOnly ||
            !life.enabled || !life.proactiveGroupEnabled || inQuietHours(Date.now(), life.quietStartHour, life.quietEndHour)) {
          throw definite('闲聊群主动冒泡的发送条件已变化。');
        }
      }
      assertLiveIngress(input);
      assertGroupReply(input,room);
      markDispatched();
      const observeLateAck = /^send_(?:group|private)_(?:forward_)?msg$/.test(action);
      return client.api(action, {...target, ...params}, timeout, socket, observeLateAck ? decision => {
        const d=input.diagnostic;
        if(d?.selfId===selfId&&selfId===client.runtime.selfId){
          try{turnDiagnostics.record({scope:{selfId,bindingId:d.bindingId,botId:d.botId,roomKey},turn:d.turn,
            stage:'ack',status:decision==='accepted'?'accepted':'unverified',reason:'ONEBOT_LATE_ACK'});}catch{}
        }
        appendTrace({roomKey, kind:'outbound', stage:'onebot_late_ack', decision,
          summary:'OneBot 在等待期限后返回同一发送请求的回执。', meta:{action}});
      } : undefined);
    }

    function sent(result, text, details) {
      const id = result?.message_id ?? result?.file_id;
      if (id != null) {
        messageIds.push(String(id));
        authorized?.onReceipt(String(id));
      }
      partsSent++;
      if (!simulated) client.runtime.sentCount++;
      outRecord({roomKey, text, messageId: id == null ? undefined : String(id), simulated, media: details});
    }

    async function pause(text = '') {
      if (!simulated && humanSpeech && partsSent > 0 && maxTypingDelayMs > 0) {
        await waitForTyping(Math.min(maxTypingDelayMs, Math.max(250, Array.from(text).length * typingDelayMsPerChar)));
      }
    }

    async function sendBubble(segments, text, sticker) {
      const recordOnly = segments.length > 0 && segments.every(segment => segment.type === 'record');
      const includeReply = !referenced && !!ref && !recordOnly;
      const message = includeReply ? [replySegment(String(ref)), ...segments] : segments;
      await pause(segments[0]?.type === 'text' ? text : '');
      if (sticker) media.resolveStickerForSend(sticker.id);
      const result = simulated ? {message_id: 'sandbox-' + randomUUID()}
        : await api(group ? 'send_group_msg' : 'send_private_msg', {message},
          singleBubble && !authorized || segments.some(segment => segment.type !== 'text') ? 60_000 : 10_000);
      referenced = true;
      sent(result, text, {sticker, replyToId: includeReply ? ref : undefined});
    }

    function formatText(text) {
      return humanSpeech ? casualBubble(text) ?? text : text;
    }

    const forwardItems = explicitForwardNodes.length ? explicitForwardNodes : (mode === 'forward' ? forwardParagraphs(body) : []);
    const forward = !singleBubble && !explicitForward && forwardLongReport === true && Array.from(body).length > 320;
    let forwarded = false;
    let nodeCount = 0;
    let summary = body || prepared.labels.join(' ');
    try {
      if (input.proactiveGroup) {
        if (explicitForward || bubbles.length || prepared.file || !body && !prepared.segments.length) throw invalid('主动冒泡内容无效。');
        await sendBubble([...(body ? [textSegment(body)] : []), ...prepared.segments],
          [body, ...prepared.labels].filter(Boolean).join(' '), prepared.sticker);
      } else if (explicitForward) {
        const defaultName = client.runtime.nickname || config.botName;
        const preview = '[合并转发]\n' + forwardItems.map(item => (item.name ? `${item.name}：${item.text}` : item.text)).join('\n');
        summary = preview;
        if (simulated) {
          const id = `sandbox-${randomUUID()}`;
          forwarded = true;
          nodeCount = forwardItems.length;
          sent({message_id: id}, preview, {replyToId: ref});
        } else {
          if (!selfId) throw definite('QQ 尚未获取自身账号，暂时无法发送合并转发消息。');
          const nodes = forwardItems.map((item, index) => ({
            type: 'node',
            data: {
              name: item.name || defaultName,
              uin: selfId,
              content: [...(index === 0 && ref ? [replySegment(String(ref))] : []), textSegment(item.text)]
            }
          }));
          const result = await api(group ? 'send_group_forward_msg' : 'send_private_forward_msg', {messages: nodes}, 20_000);
          forwarded = referenced = true;
          nodeCount = nodes.length;
          sent(result, preview, {replyToId: ref});
        }
      } else if (bubbles.length) {
        const overview = [];
        for (const bubble of bubbles) {
          if (bubble.text) {
            const text = formatText(bubble.text);
            await sendBubble([textSegment(text)], text);
            overview.push(text);
          } else {
            const label = bubble.videoFile ? '[视频]' : bubble.imageFile ? '[图片]' : '[表情包]';
            const details = simulated ? {segments: [], sticker: bubble.stickerId ? {id: bubble.stickerId} : undefined}
              : await media.outbound(bubble);
            await sendBubble(details.segments, label, details.sticker);
            overview.push(label);
          }
        }
        if (prepared.labels.length) await sendBubble(prepared.segments, prepared.labels.join(' '), prepared.sticker);
        summary = [...overview, ...prepared.labels].join(' ');
      } else if (simulated) {
        const id = `sandbox-${randomUUID()}`;
        sent({message_id: id}, [formatText(body), ...prepared.labels].filter(Boolean).join(' '), {sticker: prepared.sticker, replyToId: ref});
      } else {
        if (forward && selfId) {
          const nodes = splitText(body, 900).map((text, index) => ({type: 'node', data: {
            name: client.runtime.nickname || config.botName, uin: selfId,
            content: [...(index === 0 && ref ? [replySegment(String(ref))] : []), textSegment(text)]}}));
          try {
            const result = await api(group ? 'send_group_forward_msg' : 'send_private_forward_msg', {messages: nodes}, 20_000);
            forwarded = referenced = true;
            nodeCount = nodes.length;
            sent(result, body, {replyToId: ref});
          } catch (error) {
            // An error after dispatch can occur after QQ accepted the forward.
            if (error.rpcData?.notSent!==true || forwarded) throw error;
          }
        }
        if (!forwarded && body && !(authorized?.material && !prepared.file)) {
          const parts = singleBubble ? [body] : humanSpeech ? splitHumanBubbles(body, maxBubbles) : splitText(body, 900);
          for (const raw of parts) {
            const text = humanSpeech && casualBubble(raw) !== null ? formatText(raw) : raw;
            await sendBubble([textSegment(text)], text);
          }
        }
        if (prepared.segments.length) {
        const caption = authorized?.material && body ? [textSegment(body)] : [];
        await sendBubble([...caption,...prepared.segments], [caption.length ? body : '',...prepared.labels].filter(Boolean).join(' '), prepared.sticker);
      }
      }
      if (prepared.file) {
        await pause();
        const result = await api(group ? 'upload_group_file' : 'upload_private_file', prepared.file, 60_000);
        sent(result, '[文件] ' + prepared.file.name);
        if (!summary) summary = '[文件]';
      }
      appendTrace({roomKey, kind: 'outbound', stage: simulated ? 'sandbox_send' : 'onebot_send', decision: 'ok',
        summary:'OneBot 接受消息', simulated, meta: {partsSent, ...(forwarded ? {forwarded: true, nodeCount} : {})}});
    } catch (error) {
      error.rpcData = {...error.rpcData, messageIds, partsSent};
      try { appendTrace({roomKey, kind: 'error', stage: 'onebot_send', decision: 'error', summary: 'QQ 消息发送未完成。',
        reason: error.rpcData.code||'ONEBOT_SEND_FAILED', simulated, meta: {partsSent, ...(error.rpcData.code ? {code:error.rpcData.code} : {})}}); } catch { /* Preserve the original send error. */ }
      throw error;
    }
    return {ok: true, messageIds, partsSent, ...(forwarded ? {forwarded: true, nodeCount} : {})};
  }

  async function dispatchTicketImage(input){
    const scope=scopeOf(input.scope),room=roomOf(scope.roomKey);
    let dispatched=false;
    const messageIds=[];
    const current=()=>{
      const policy=config.groupPolicies[room.id],bot=policy?.targetCompanionId||config.targetCompanionId;
      if(room.roomType!=='group'||!client.runtime.connected||!client.runtime.loggedIn||client.runtime.selfId!==scope.selfId||
        !maySend(room)||bot&&bot!==scope.botId||policy?.bindingId&&policy.bindingId!==scope.bindingId)throw fault('PERMISSION_DENIED');
      const t=lifeLedger.load().conversationState?.tickets?.find(row=>row.id===input.ticketId);
      if(!t||t.groupId!==room.id||t.selfId!==scope.selfId||t.bindingId!==scope.bindingId||t.botId!==scope.botId||t.status!=='verified'||
        t.imageBatch?.id!==input.batchId||!Number.isInteger(input.index)||input.index < -1||input.index>=t.imageBatch.images.length||
        t.imageBatch.expiresAt<=Date.now())throw fault('PERMISSION_DENIED');
      const position=input.index<0?t.imageBatch.images.length:input.index, intent=t.imageDelivery?.[position];
      if(intent?.attempt!==input.attempt||intent.state!=='unknown'||t.imageDelivery.slice(0,position).some(row=>row.state!=='accepted'))throw fault('PERMISSION_DENIED');
      return t;
    };
    try{
      const t=current(),image=t.imageBatch.images[input.index];
      const material=image?ticketImages.read({scope,ticketId:t.id,batchId:t.imageBatch.id,index:input.index,
        expiresAt:t.imageBatch.expiresAt,mime:image.mime,bytes:image.bytes,sha256:image.sha256}):null;
      try{ticketImages.markAttempt(input);}catch{return {state:'unknown',messageIds};}
      const result=await send({roomKey:scope.roomKey,replyToMessageId:t.sourceMessageId,text:material?'':t.publicConclusion,singleBubble:true},
        ()=>{current();dispatched=true;},{account:scope.selfId,material,onReceipt(id){messageIds.push(id);}});
      if(result.partsSent===1&&messageIds.length===1)return {state:'accepted',messageIds};
      return {state:'unknown',messageIds};
    }catch(err){
      if(!dispatched||err.notSent===true||err.rpcData?.notSent===true)return {state:'not_sent',messageIds:[]};
      return {state:'unknown',messageIds};
    }
  }
  async function dispatchDelivery(input) {
    const scope=scopeOf(input.scope);
    const pending=jobs.prepareDelivery(input);
    if (!pending.ready) return {receipt:pending.receipt};
    const {receipt,caption,material}=pending;
    const room=roomOf(scope.roomKey), privateRoom=room.roomType==='private';
    const approved=()=>{
      const policy=privateRoom?null:config.groupPolicies[room.id], bot=policy?.targetCompanionId||config.targetCompanionId;
      return client.runtime.loggedIn && client.runtime.connected && client.runtime.selfId===scope.selfId &&
        maySend(room) && (!privateRoom || config.ownerUins.includes(room.id)) &&
        (!bot || bot===scope.botId) && (!policy?.bindingId || policy.bindingId===scope.bindingId);
    };
    if (!approved()) throw fault('PERMISSION_DENIED');
    let index=0;
    const confirmed=[];
    const isFile=material&&!material.artifact.mime.startsWith('image/');
    const expectedParts=isFile?2:1;
    try {
      const text=caption || (isFile ? '文件 · '+material.artifact.name : '');
      const delivered=await send({roomKey:scope.roomKey,replyToMessageId:receipt.replyTo,text,singleBubble:true},
        ()=>{
          if (!approved()) throw fault('PERMISSION_DENIED');
          jobs.markFragment(scope,receipt.id,index,expectedParts);
          index++;
        }, {
          account:scope.selfId,material,
          onReceipt(messageId) {
            jobs.recordFragment(scope,receipt.id,index-1,messageId);
            confirmed.push(messageId);
          },
        });
      const state=delivered.partsSent===expectedParts && confirmed.length===expectedParts && index===expectedParts?'accepted':'unknown';
      return jobs.settleDelivery({scope,id:receipt.id,state,messageIds:[...new Set(confirmed)]});
    } catch (error) {
      if (!index) {
        const latest=jobs.deliveryRecords(scope)[JSON.stringify(receipt.id)]?.receipt;
        if (latest?.state!=='reserved') return {receipt:latest};
        return jobs.settleDelivery({scope,id:receipt.id,state:'not_sent',messageIds:[],reason:'PREFLIGHT_FAILED'});
      }
      const messages=jobs.deliveryRecords(scope)[JSON.stringify(receipt.id)]?.receipt.messageIds ?? confirmed;
      return jobs.settleDelivery({scope,id:receipt.id,state:'unknown',messageIds:messages,reason:'DELIVERY_UNCERTAIN'});
    }
  }

  async function react(input) {
    if (input.pokeEventId) {
      const source=pokeSources.get(input.pokeEventId), socket=client.socket;
      if (!source || source.until<Date.now() || source.groupId!==input.groupId || source.selfId!==client.runtime.selfId ||
        !client.runtime.loggedIn || !client.runtime.connected || !config.pokeAndMedia || config.groupPolicies[source.groupId]?.pokeAndMedia===false ||
        !maySend(roomOf('group:'+source.groupId))) throw invalid('没有可回戳的原群事件');
      assertGroupReply(input,roomOf('group:'+source.groupId));
      if(config.groupPolicies[source.groupId]?.mode!=='smart')throw definite('该群不允许回戳。');
      pokeSources.delete(input.pokeEventId);
      if (Date.now()<(pokeCooldown.get(source.groupId)||0)) throw invalid('本群回戳冷却中');
      pokeCooldown.set(source.groupId,Date.now()+60000);
      await client.api('group_poke',{group_id:Number(source.groupId),user_id:Number(source.senderId)},10000,socket);
      appendTrace({roomKey:'group:'+source.groupId,kind:'outbound',stage:'onebot_poke',decision:'ok',summary:'已回戳原发起人',meta:{eventId:input.pokeEventId}});
      return {ok:true};
    }
    const synthetic = typeof input.messageId === 'string' && /^sandbox-[a-f\d-]{36}$/.test(input.messageId);
    const id = synthetic ? input.messageId : messageId(input.messageId);
    const emojiId = typeof input.emojiId === 'string' || Number.isSafeInteger(input.emojiId) ? String(input.emojiId).trim() : '';
    if (!id || !emojiId || emojiId.length > 100 || /[\u0000-\u001f\u007f]/.test(emojiId)) throw invalid('消息或表情编号无效。');
    const simulated = input.simulated === true || synthetic;
    const set = input.set !== false;
    let room = input.roomKey != null || input.groupId != null ? resolveTarget(input) : undefined;
    const matches = value => !room || (value.roomType === room.roomType && value.id === room.id);
    const target = (room && sessions.reactionTarget(id, room.roomKey, simulated)) ?? sessions.reactionTarget(id, undefined, simulated);
    if (target) {
      const known = roomOf(target.roomKey);
      if (!matches(known)) throw invalid('表情目标与会话不一致。');
      room = known;
    }
    if (!simulated) {
      const socket = client.socket, selfId = client.runtime.selfId;
      if (!client.runtime.connected || (room && !maySend(room))) throw invalid('该会话未获准发送或 OneBot 尚未连接。');
      if (!target) {
        const raw = await client.api('get_msg', {message_id: Number(id)}, 900, socket);
        const groupId = qqId(raw?.group_id);
        const senderId = qqId(raw?.user_id ?? raw?.sender?.user_id);
        const peerId = senderId === selfId ? qqId(raw?.target_id ?? raw?.peer_id ?? raw?.receiver_id) : senderId;
        if (messageId(raw?.message_id) !== id || (!groupId && (raw?.message_type !== 'private' || !peerId))) {
          throw invalid('无法核对表情目标会话。');
        }
        const actual = roomOf(groupId ? 'group:' + groupId : 'private:' + peerId);
        if (!matches(actual)) throw invalid('表情目标与会话不一致。');
        room ??= actual;
      }
      if (!maySend(room) || !client.isCurrent(socket) || selfId !== client.runtime.selfId) {
        throw invalid('表情目标策略或 OneBot 连接已变化。');
      }
      if (input.quietSensitive && inQuietHours(Date.now(),config.life.quietStartHour,config.life.quietEndHour)) throw definite('已进入免打扰时段');
      assertLiveIngress(input);
      assertGroupReply(input,room);
      await client.api('set_msg_emoji_like', {message_id: Number(id), emoji_id: emojiId, set}, 10_000, socket);
    }
    if (!room) throw invalid('请指定表情目标会话。');
    sessions.recordReaction(room.roomKey, id, {emojiId, timestamp: Date.now()}, set, simulated);
    appendTrace({roomKey: room.roomKey, kind: 'outbound', stage: 'onebot_react', decision: 'ok', summary: set ? '贴表情' : '移除表情',
      simulated, meta: {messageId: id, emojiId, set}});
    return {ok: true, messageId: id, emojiId};
  }

  const policySamples=new Map();
  let sampleMinute=-1,sampleTotal=0;
  function recordGroupPolicy(event,policy){
    const minute=Math.floor(Date.now()/60000);
    if(sampleMinute!==minute){sampleMinute=minute;sampleTotal=0;policySamples.clear();}
    const key=JSON.stringify([event.roomKey,policy.mode,policy.source,policy.reason]);
    if(sampleTotal>=8||policySamples.has(key))return false;
    policySamples.set(key,true);sampleTotal++;
    const group=config.groupPolicies[event.groupId];
    const botId=group?.targetCompanionId||config.targetCompanionId;
    const scope=group?.bindingId&&botId?
      {selfId:event.selfId,bindingId:group.bindingId,botId,roomKey:event.roomKey}:'runtime';
    try{turnDiagnostics.record({scope,turn:randomUUID(),stage:'policy',status:'skipped',policy});}catch{}
    return true;
  }
  function assertGroupReply(input,room){
    if(room?.roomType!=='group'||input.originMessageId===undefined)return;
    const selfId=client.runtime.selfId;
    const row=sessions.rooms.get(room.roomKey)?.messages.findLast(item=>item.id===input.originMessageId&&
      item.direction==='in'&&item.selfId===selfId&&!item.simulated);
    const mode=config.groupPolicies[room.id]?.mode;
    if(mode==='smart')return;
    if(mode==='mention'&&row&&groupAdmission({...row,groupId:room.id},config).reason==='allowed')return;
    throw definite('当前群策略不允许回复这条原消息。');
  }
  function assertLiveIngress(input){
    if(!Number.isSafeInteger(input.ingressAt))return;
    const {ingressSelfId:selfId,groupId,userId,ingressAt}=input;
    const roomKey=groupId?'group:'+groupId:'private:'+userId;
    if(selfId!==client.runtime.selfId||staleIngress({selfId,roomKey,ingressAt})){
      const err=fault('IM_LANE_RESET');
      err.rpcData={...err.rpcData,notSent:true};
      throw err;
    }
  }
  function queueOutbound(operation, input) {
    const next = outbound.then(()=>{
      assertLiveIngress(input);
      return operation(input);
    });
    outbound = next.catch(() => {});
    return next;
  }

  const summaries = () => sessions.summaries(config, knownGroups);
  async function runtime(input) {
    const message = await client.manage(input);
    config = {...config, carrier: client.runtime.carrier, wsUrl: client.runtime.wsUrl};
    return {ok: true, message: clip(message, 1000), runtime: {...client.runtime}, qr: await client.qr()};
  }

  const methods = {
    config(input) {
      const next = normalizeConfig(input);
      lifeStore(input.systemPrompt);
      evidence().release();
      sessions.setLimit(next.contextLimit);
      media.configure(next);
      const wasAutomatic = config.autoConnect;
      const endpointChanged = client.setEndpoint(next);
      config = next;
      if (next.autoConnect) {
        if (!wasAutomatic || endpointChanged) client.configured = false;
        client.configure(next);
      } else if (!connectionConfigured || wasAutomatic || endpointChanged) {
        client.configured = true;
        client.enabled = false;
        client.drop();
      }
      connectionConfigured = true;
      changed();
      return {ok: true};
    },
    runtime(input) {
      const next = runtimeOperations.then(() => runtime(input));
      runtimeOperations = next.catch(() => {});
      return next;
    },
    async state({includeActivity = false} = {}) {
      const qr = await client.qr();
      const rooms = summaries();
      const groups = takeRows(rooms.filter(room => room.roomType === 'group').map(room => ({groupId: room.id, name: room.name,
        policyMode: room.policyMode, bufferedCount: room.bufferedCount, lastMessageAt: room.lastMessageAt,
        mappedTaskId: room.mappedTaskId})), Infinity, 100 * 1024);
      let tokenConfigured = false;
      try { tokenConfigured = client.tokenStatus().configured; } catch { /* A broken file does not prevent connection diagnostics. */ }
      return {runtime: {...client.runtime, dataDir: dataRoot, tokenConfigured}, qr, groups, sessions: takeRows(rooms, Infinity),
        ...(includeActivity === true ? {lastReceivedAt} : {}),
        pendingApprovalsCount: approvals.list().length, stickerStats: media.stats()};
    },
    inbox({limit,withHistory}) {
      const rows = takeRows(inbox, limitOf(limit, 16, 16), 450 * 1024);
      inbox.splice(0, rows.length);
      if (rows.length && inbox.length) setImmediate(() => notify('inbox'));
      return withHistory===true?{events:rows,history:historyCandidates.splice(0,16)}:rows;
    },
    'inbox/reset_room':({selfId,roomKey,before})=>{
      const room=roomOf(roomKey);
      if(selfId!==client.runtime.selfId||!Number.isSafeInteger(before)||before<=0||before>Date.now()||
        (room.roomType==='group'?!['smart','mention'].includes(config.groupPolicies[room.id]?.mode):!maySend(room)))
        throw fault('PERMISSION_DENIED');
      const key=ingressKey({selfId,roomKey});
      inboundResets.set(key,Math.max(before,inboundResets.get(key)??0));
      let dropped=0;
      for(let i=inbox.length-1;i>=0;i--){
        if(ingressKey(inbox[i])===key&&staleIngress(inbox[i])){inbox.splice(i,1);dropped++;}
      }
      for(const entry of inboundActive)if(ingressKey(entry.event)===key&&staleIngress(entry.event))entry.release();
      return {dropped};
    },
    'sessions/list': () => ({sessions: takeRows(summaries(), Infinity, 450 * 1024)}),
    'sessions/messages': ({roomKey, limit, replyContext}) => {
      if (record(replyContext)) {
        const scope = roomOf(roomKey);
        const {selfId,connected,loggedIn}=client.runtime;
        if (scope.roomType!=='group'||!connected||!loggedIn||replyContext.selfId!==selfId ||
            !['mention','smart'].includes(config.groupPolicies[scope.id]?.mode)) throw invalid('该群历史未获准回取。');
        return sessions.replyHistory(roomKey,selfId,replyContext.excludeId);
      }
      const result = sessions.messages(roomKey, limit);
      return result;
    },
    'sessions/clear': ({roomKey}) => {
      sessions.clear(roomKey);
      audio.clearRoom(roomKey);
      const room = roomOf(roomKey);
      if (room.roomType === 'group') {
        recentMedia.delete(room.id);
        for (const [k, row] of lastSenderMessage) if (row.groupId === room.id) lastSenderMessage.delete(k);
      }
      changed();
      return {cleared: true};
    },
    'sessions/record_out': input => ({message: outRecord(input)}),
    'trace/append': input => ({trace: appendTrace(input)}),
    'trace/list': input => ({traces: sessions.listTraces(input)}),
    'group_history/observe':input=>{
      if(Array.isArray(input.sources))sessions.markHistory(input.sources,client.runtime.selfId,roomKey=>
        typeof roomKey==='string'&&roomKey.startsWith('group:')&&['mention','smart','observe'].includes(config.groupPolicies[roomKey.slice(6)]?.mode));
      return {ok:true};
    },
    'group_history/read':input=>history.read(input),
    'diagnostics/record':input=>{turnDiagnostics.record(input);return {ok:true};},
    'diagnostics/list':input=>turnDiagnostics.list(input),
    'trace/summary': ({windowHours}) => {
      const hours = limitOf(windowHours, 24, 168) || 1;
      const since = Date.now() - hours * 60 * 60_000;
      const traces = sessions.traces.filter(row => !row.simulated && row.timestamp >= since);
      const errorSummary = Object.create(null);
      for (const {kind, stage, decision} of traces) {
        if (kind === 'error' || decision === 'error') errorSummary[stage] = (errorSummary[stage] || 0) + 1;
      }
      return {total: traces.length, windowHours: hours, errorSummary,
        truncationCount: traces.filter(row => row.stage === 'context_truncation').length};
    },
    send: input => queueOutbound(async params => {
      let dispatched = false;
      try { return await send(params, () => { dispatched = true; }); }
      catch (error) {
        if (!dispatched) error.rpcData = {...error.rpcData, notSent: true};
        throw error;
      }
    }, input),
    react: input => queueOutbound(react, input),
    'onebot/token_status': () => client.tokenStatus(),
    'onebot/set_token': ({token}) => client.setToken(token),
    'speech/check': input => checkSpeech(input),
    'speech/upload': input => uploadSpeech(input),
    'image/fetch': input => media.fetchImage(input),
    'media/fetch_video_frame': input => media.fetchVideoFrame(input),
    'media/audio_chunk': input => audio.chunk(input),
    'media/video_frame_path': ({frameImage}) => ({path: media.videoFramePath(frameImage)}),
    'media/recent_refs': ({groupId}) => {
      const id = qqId(groupId);
      const mode = config.groupPolicies[id]?.mode;
      if (!id || !mode || mode === 'ignore') throw invalid('群附件来源未获准。');
      const {connected, loggedIn, selfId} = client.runtime;
      const now = Date.now();
      const recent = connected && loggedIn && selfId ? (recentMedia.get(id) || []).filter(event =>
        event.selfId === selfId && event.timestamp >= now - 10 * 60_000 && event.timestamp <= now) : [];
      const messages = recent.slice(0, 5).map(({images, files, videos, timestamp,senderId,messageId}) =>
        ({groupId: id, images, files, videos, timestamp,senderId,messageId}));
      return {messages: takeRows(messages, 5)};
    },
    'image/chunk': ({transferId}) => media.chunk(transferId),
    'media/decoder_status':async()=>{
      const preview=await media.chatGif(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64'));
      const available=!!preview;
      appendTrace({roomKey:'runtime',kind:'life',stage:'media_decoder',decision:available?'ok':'unavailable',
        summary:available?'运行进程已解码测试动图':'运行进程的动图解码当前不可用'});
      return {available};
    },
    'qq/face_catalog':({roomKey}={})=>{
      const prefix=String(client.runtime.selfId)+':';
      const superPrefix=superFacePrefix(client.runtime.selfId,roomKey);
      return {ordinary:[...new Set(['14',...[...observedFaces].filter(x=>x.startsWith(prefix)).map(x=>x.slice(prefix.length))])].slice(0,48),
        superFaces:config.carrier==='llbot'?[...observedSuperFaces].filter(x=>x.startsWith(superPrefix)).map(x=>x.slice(superPrefix.length)):[]};
    },
    'longtext/retain':input=>{
      const scope=organizedScope(input), row=stagedText.get(input.ref);
      if(!row||row.expires<=Date.now()||row.selfId!==scope.selfId||row.roomKey!==scope.roomKey||
        row.messageId!==input.messageId||row.senderId!==input.senderId)throw fault('PERMISSION_DENIED');
      const saved=longText.save({scope,ref:input.ref,messageId:input.messageId,text:row.text,status:'available'});
      stagedText.delete(input.ref);
      return saved;
    },
    'longtext/save':input=>longText.save({...input,scope:organizedScope(input)}),
    'longtext/read':input=>longText.read({...input,scope:organizedScope(input)}),
    'media/fetch_image': input => media.fetchImage(input, {mediaResult: true}),
    'media/fetch_link_preview': input => linkPreview.fetch(input),
    'media/stage': async input => {
      if (!input.url) return media.staging();
      return media.stageImage(await linkPreview.fetchImage(input.url,8*1024*1024));
    },
    'stickers/save': async input => {
      if (input.url) {
        const {bytes} = await linkPreview.fetchImage(input.url, 2 * 1024 * 1024);
        return media.saveSticker(input, bytes);
      }
      return media.saveSticker(input);
    },
    'v4/meta': () => ({version: require('../ghost.json').version, rules: RULES}),
    'v4/reserve_share': input => evidence().reserveShare(input),
    'v4/pulse': ({privateView}) => {
      const {mood, energy} = lifeStore().decayedState(config.life);
      const growth = privateView && lifeStore().readDoc({path:'soul/SOUL.md'}).content.split('\n').filter(line => /^‘[\d-]+’ /u.test(line)).at(-1);
      return {mood, energy, ...(growth ? {growth:growth.slice(0,80)} : {}), focus: privateView ? evidence().list('life/curiosity.json').find(x => x.status === 'open')?.question || '' : ''};
    },
    'v4/bind_investigation': input => evidence().bindInvestigation(input),
    'v4/record_receipt': input => {
      const e = evidence(), item = e.list('life/curiosity.json').find(x => x.id === input.id);
      if (!item?.investigation || item.investigation.runId !== input.runId) throw invalid('调查任务不匹配');
      const saved = e.recordCard(input,{url:input.url,excerpt:input.excerpt,runId:input.runId});
      e.curiosity({action:'finish',id:item.id,cardId:saved.item.id});
      return saved;
    },
    'v4/curiosity': input => evidence().curiosity(input),
    'v4/knowledge': async input => input.action === 'record' ? evidence().recordCard(input, await linkPreview.fetch({url:input.url})) : evidence().knowledge(input),
    'v4/automation': input => evidence().jobs(input),
    'v4/friction': input => evidence().friction(input),
    'v4/evidence': ({date}) => evidence().evidence(date),
    'v4/doc': input => chunk(lifeStore().readDoc(input).content,input),
    'v4/diff': input => {
      const current = lifeStore().readDoc(input), past = lifeStore().snapshots(input.path)[input.index];
      if (!past || input.updatedAt !== past.updatedAt) throw invalid('快照已改变');
      const before = past.content.split('\n'), after = current.content.split('\n');
      let start = 0, end = 0;
      while (start < Math.min(before.length,after.length) && before[start] === after[start]) start++;
      while (end < Math.min(before.length,after.length)-start && before.at(-1-end) === after.at(-1-end)) end++;
      return {...chunk([...before.slice(start,before.length-end).map(s => '-'+s), ...after.slice(start,after.length-end).map(s => '+'+s)].join('\n'), input), line:start+1};
    },
    'v4/section': input => {
      const store = lifeStore();
      switch (input.section) {
        case 'gaps': return page(store.readGaps().items,input);
        case 'arcs': return page(store.readArcs().items,input);
        case 'members': return page(store.readMembers(input,config.ownerUins).members,input);
        case 'docs': return page(store.snapshot(config.life).docs,input);
        case 'groups': return page(summaries().filter(r => r.roomType === 'group'),input);
        case 'global': return chunk(store.readDoc({path:'memory/GLOBAL.md'}).content,input);
        default: throw invalid('未知分区');
      }
    },
    'life/snapshot': ({scope}={}) => lifeStore().snapshot(config.life,diaryDocs(scope)),
    'life/read_arcs': () => lifeStore().readArcs(),
    'life/upsert_arc': input => { const result = lifeStore().upsertArc(input); changed(); return result; },
    'life/delete_arc': input => { const result = lifeStore().deleteArc(input); changed(); return result; },
    'life/decay_affect': () => lifeStore().decayAffect(config.life),
    'life/describe_affect': input => ({prompt: describeAffectForPrompt(lifeStore().decayedState(config.life).affect, input)}),
    'life/record_proactive_dm': input => lifeStore().recordProactiveDm(input, config.life),
    'life/read_doc': input => {
      const day=archiveDay(input.path);
      if (day) {
        const archive=input.scope&&batch2.diaryArchives(input.scope).find(row=>row.day===day);
        return archive?readDiaryArchive(archive):{path:input.path,content:'',chars:0,updatedAt:null};
      }
      const key=diaryKey(input.path);
      if (!key) return lifeStore().readDoc(input);
      const diary=input.scope?batch2.readDiary({scope:input.scope,...key}).diary:null;
      const content=diary?.text??'';
      return {path:input.path,content,chars:content.length,updatedAt:diary?.updatedAt??null};
    },
    'life/write_doc': input => {
      const key=diaryKey(input.path);
      if (!key) return lifeStore().writeDoc(input);
      const diary=updateDiary(input,key);
      return {path:input.path,chars:diary?.text.length??0,updatedAt:diary?.updatedAt??null};
    },
    'life/read_public_events': input => lifeStore().readPublicEvents(input),
    'life/record_public_outcome': ({groupId, summary, meta}) => {
      const result = lifeStore().recordPublicOutcome(groupId, summary, meta);
      changed();
      return result;
    },
    'cycle/claim':input=>batch2.claimCycle(input),
    'cycle/finish':input=>batch2.finishCycle(input),
    'cycle/list':input=>batch2.listCycles(input),
    'diary/read':input=>batch2.readDiary(input),
    'diary/revise':input=>batch2.reviseDiary(input),
    'diary/list':input=>batch2.listDiaries(input),
    'explore/reserve':input=>batch2.reserveExplore(input),
    'explore/settle':input=>batch2.settleExplore(input),
    'explore/fetch':input=>batch2.fetchExplore(input),
    'knowledge/put':input=>batch2.putKnowledge(input),
    'knowledge/list':input=>batch2.listKnowledge(input),
    'knowledge/revoke':input=>batch2.revokeKnowledge(input),
    'evolution/put':input=>batch2.putEvolution(input),
    'evolution/get':input=>batch2.getEvolution(input),
    'evolution/list':input=>batch2.listEvolution(input),
    'job/put':input=>jobs.putJob(input),
    'job/get':input=>jobs.getJob(input),
    'job/list':input=>jobs.listJobs(input),
    'releases/open':input=>announcements.open(input),
    'releases/read':input=>announcements.markRead(input),
    'ticket_image/append':input=>ticketImages.append(input),
    'ticket_image/seal':input=>ticketImages.seal(input),
    'ticket_image/check':input=>{ticketImages.read(input);return {ok:true};},
    'ticket_image/preview':input=>ticketImages.preview(input),
    'ticket_image/remove':input=>ticketImages.remove(input),
    'ticket_image/dispatch':input=>queueOutbound(dispatchTicketImage,input),
    'artifact/stage':input=>jobs.stageArtifact(input),
    'artifact/register':input=>jobs.registerArtifact(input),
    'artifact/resolve':input=>jobs.resolveArtifact(input),
    'media/analyze':input=>deepMedia.analyze(input),
    'media/cancel':input=>deepMedia.cancel(input),
    'media/results':input=>deepMedia.results(input),
    'delivery/reserve':input=>jobs.reserveDelivery(input),
    'delivery/settle':input=>jobs.settleDelivery(input),
    'delivery/dispatch':dispatchDelivery,
    'delivery/list':input=>jobs.listDeliveries(input),
    'emotion/reserve': input => companionStore.reserveClassification(input),
    'emotion/apply': input => companionStore.applyEmotion(input),
    'emotion/read': input => companionStore.readEmotion(input),
    'profile/patch': input => companionStore.patchProfile(input),
    'care/put': input => companionStore.putCare(input),
    'care/due': input => companionStore.dueCare(input),
    'care/list':input=>({items:companionStore.listCare({scope:organizedScope(input)})}),
    'care/transition': input => companionStore.transitionCare(input),
    'route/record': input => ['group','canonical','judge'].includes(input.observation?.purpose)
      ? {stored:false} : companionStore.recordRoute(input),
    'route/list': input => companionStore.listRoutes(input),
    'memory/timeline': input => lifeStore().queryTimeline(input,{
      ...diaryDocs(input.groupId===undefined?input.scope:undefined),bindingScope:input.scope}),
    'memory/context': input => lifeStore().readMemoryContext(input),
    'memory/upsert': input => {
      const result = lifeStore().upsertMemory(input);
      changed();
      return result;
    },
    'memory/correct': input => {
      if (typeof input.id==='string'&&input.id.startsWith('doc:')&&archiveDay(input.id.slice(4))) throw invalid('睡前归档为只读。');
      if (input.kind==='diary') {
        const key=typeof input.id==='string'&&input.id.startsWith('doc:')&&diaryKey(input.id.slice(4));
        if (!key||input.visibility&&input.visibility!=='private') throw fault('PERMISSION_DENIED');
        if (!batch2.readDiary({scope:input.scope,...key}).diary) throw fault('PERMISSION_DENIED');
        const diary=updateDiary(input,key);
        const scope={visibility:'private'};
        return {item:diary?diaryTimelineItem(diary):null,previousScope:scope,scope};
      }
      const result = lifeStore().correctMemory(input);
      if (result.item.kind === 'impression' && result.item.id.startsWith('member:')) {
        const [, groupId, userId] = result.item.id.split(':');
        cancelMemberClaim(groupId, userId);
      }
      changed();
      return result;
    },
    'memory/forget': input => {
      const archive=typeof input.id==='string'&&input.id.startsWith('doc:')&&archiveDay(input.id.slice(4));
      if (archive) {
        const result=batch2.forgetDiaryArchive(input.scope,archive);
        if(result.deleted) changed();
        return result;
      }
      if (input.kind==='diary') {
        const key=typeof input.id==='string'&&input.id.startsWith('doc:')&&diaryKey(input.id.slice(4));
        if (!key) return {ok:true,deleted:false};
        const result=batch2.forgetDiary({scope:input.scope,...key});
        if(result.deleted) changed();
        return result;
      }
      const result = lifeStore().forgetMemory(input);
      if (result.groupId && result.userId) {
        cancelMemberClaim(result.groupId, result.userId);
        const key = 'group:' + result.groupId + ':' + result.userId;
        memberSnippets.delete(key);
        memberCandidates.delete(key);
      }
      if (result.deleted) changed();
      return result;
    },
    'life/append_public_event': input => {
      const result = lifeStore().appendPublicEvent(input);
      if (input.groupId === undefined) evidence().publish(result.event.text);
      return result;
    },
    'life/read_work_state': input => lifeStore().readWorkState(input),
    'life/update_work_state': input => lifeStore().updateWorkState(input),
    'life/read_members': input => lifeStore().readMembers(input, config.ownerUins),
    'life/update_member': input => {
      const result = lifeStore().updateMember(input, config.ownerUins);
      cancelMemberClaim(input.groupId, input.userId);
      const values = Object.values(input.patch).flatMap(value => Array.isArray(value) ? value : [value]);
      if (values.some(value => unsafeMemberTag.test(String(record(value) ? value.text ?? '' : value).normalize('NFKC')))) {
        appendTrace({roomKey: 'group:' + input.groupId, kind: 'life', stage: 'member_unsafe_tag',
          summary: '已过滤群友画像中的权限或指令词条', decision: 'skip', meta: {userId: String(input.userId)}});
      }
      changed();
      return result;
    },
    'life/delete_member': input => {
      const result = lifeStore().deleteMember(input, config.ownerUins);
      cancelMemberClaim(input.groupId, input.userId);
      const key = 'group:' + input.groupId + ':' + input.userId;
      memberSnippets.delete(key);
      memberCandidates.delete(key);
      changed();
      return result;
    },
    'life/prune_members': input => lifeStore().pruneMembers(input),
    'life/list_member_groups': () => ({groupIds: lifeStore().memberGroups()}),
    'life/claim_member': claimGroupMember,
    'work/check_source':input=>{
      const scope=organizedScope(input),row=findInbound(scope,input.source,input.senderId,input.semantic===true);
      const replyId=input.replyToId;
      const ownReply=replyId&&row?.quote?.senderId===scope.selfId&&
        sessions.rooms.get(scope.roomKey)?.messages.some(item=>item.id===replyId&&item.direction==='out'&&item.senderId===scope.selfId&&!item.simulated);
      return {exact:!!row&&scope.roomKey.startsWith('group:')&&(input.semantic===true?(replyId?ownReply&&!row.quote.textTruncated:!row.quote):row.at===true)&&
        !row.hasAttachment&&row.text===input.text&&row.replyToId===replyId&&!row.images?.length&&!row.links?.length&&
        !row.files?.length&&!row.videos?.length&&!row.audioRefs?.length&&!row.poke};
    },
    'runtime/check':async()=>{
      const socket=client.socket,selfId=client.runtime.selfId;
      if(!client.isOpen(socket)||!selfId)return {connected:false,loggedIn:false,checkedAt:Date.now()};
      const [status,identity]=await Promise.all([
        client.api('get_status',{},3000,socket).catch(()=>null),
        client.api('get_login_info',{},3000,socket).catch(()=>null)
      ]);
      const connected=client.isOpen(socket)&&client.runtime.selfId===selfId;
      return {connected,loggedIn:connected&&!!status&&status.online!==false&&qqId(identity?.user_id)===selfId,checkedAt:Date.now()};
    },
    'life/finish_member': finishGroupMember,
    'life/record_correction':input=>{
      const scope=organizedScope(input),row=findInbound(scope,input.source,input.senderId);
      if(!config.life.enabled||!row)throw fault('PERMISSION_DENIED');
      return evidence().recordFriction(row,sessions.rooms.get(scope.roomKey)?.messages??[]);
    },
    'life/organize': input => {
      const scope=organizedScope(input);
      if(!config.life.enabled||!config.life.reflectionEnabled)throw fault('PERMISSION_DENIED');
      if(scope.roomKey.startsWith('group:')&&config.groupPolicies[scope.roomKey.slice(6)]?.memoryScope==='off'){
        return {changed:false,remaining:0};
      }
      const result=organizer.materialize({...input,scope});
      if(result.changed)changed();
      return result;
    },
    'life/organized_read':input=>{
      const scope=organizedScope(input);
      const canRecall=scope.roomKey.startsWith('group:')&&config.groupPolicies[scope.roomKey.slice(6)]?.memoryScope!=='off';
      if(Array.isArray(input.forSpeakers))return canRecall&&config.life.enabled&&config.life.reflectionEnabled?
        organizer.list({scope,forSpeakers:input.forSpeakers}):{familiarRows:[]};
      const result=organizer.list({scope,withSources:input.withSources===true&&!scope.roomKey.startsWith('group:'),
        includeImpressions:input.includeImpressions===true,
        ...(canRecall&&config.life.enabled&&config.life.reflectionEnabled&&input.forMember?{forMember:input.forMember}:{})});
      const room=roomOf(scope.roomKey);
      if(input.includeImpressions===true&&room.roomType==='group'){
        const current=result.impressions??[],seen=new Set(current.map(row=>row.id));
        const forgotten=new Set(organizer.forgottenMembers(scope));
        result.impressions=[...current,...lifeStore().queryTimeline({filter:'impression',groupId:room.id,limit:80},{bindingScope:scope}).items
          .filter(row=>!seen.has(row.id)&&!forgotten.has(row.id.split(':').at(-1)))];
      }
      return result;
    },
    'life/organized_change':input=>{
      const result=organizer.change({...input,scope:organizedScope(input)});
      changed();
      return result;
    },
    'life/forget_impression':input=>{
      const scope=organizedScope(input);
      if(!scope.roomKey.startsWith('group:')||!qqId(input.memberId))throw fault('INVALID_INPUT');
      const deleted=organizer.forgetMember(scope,input.memberId);
      if(deleted)changed();
      return {deleted};
    },
    'life/read_gaps': () => lifeStore().readGaps(),
    'life/upsert_gap': input => { const result = lifeStore().upsertGap(input); changed(); return result; },
    'life/delete_gap': input => { const result = lifeStore().deleteGap(input); changed(); return result; },
    'life/read_snapshots': input => lifeStore().readSnapshots(input),
    'life/restore_snapshot': input => {
      const result = lifeStore().restoreSnapshot(input);
      const groupId = /^groups\/(\d{1,16})-members\.json$/.exec(input.path)?.[1];
      if (groupId) cancelMemberClaim(groupId);
      changed();
      return result;
    },
    'life/append_daily': input => lifeStore().appendDaily(input),
    'life/consolidate_night': ({scope}={}) => scope?batch2.consolidateDiaries(scope,config.life):{skipped:true},
    'life/write_diary': input => {
      const date=input.date??new Date(Date.now()+28_800_000).toISOString().slice(0,10);
      const relative=diaryPath(date,input.kind), key=diaryKey(relative);
      if(!key) throw invalid('日记日期或类型无效。');
      const diary=updateDiary(input,key);
      return {path:relative,date,kind:key.kind,chars:diary?.text.length??0};
    },
    'life/update_state': input => lifeStore().updateState(input, config.life),
    'life/add_discovery': input => lifeStore().addDiscovery(input),
    'life/update_discovery': input => lifeStore().updateDiscovery(input),
    'life/export_bundle': ({scope}={}) => lifeStore().exportBundle(diaryDocs(scope)),
    'approvals/list': ({status}) => ({items: takeRows(approvals.list(status), 100, 455 * 1024)}),
    'approvals/create': input => ({item: approvals.create(input)}),
    'approvals/resolve': input => ({item: approvals.resolve(input)}),
    'approvals/reject_all': ({resolvedBy}) => ({count: approvals.rejectAll(resolvedBy)}),
    'stickers/list': input => media.listStickers(input),
    'stickers/search': input => media.searchStickers(input),
    'stickers/get_image': input => media.getImage(input),
    'stickers/set_visibility': ({id}) => ({item: media.resolveStickerForSend(id)}),
    'stickers/next_untagged': () => media.nextUntagged(),
    'stickers/update': input => Object.hasOwn(input, 'expectedTagVersion') ? media.applyAutoTag(input) : {item: media.update(input)},
    'stickers/upload': async input => ({item: await media.upload(input)}),
    'stickers/delete': ({id}) => { media.delete(id); return {deleted: true}; },
    'stickers/retag': ({id}) => ({queued: media.retag(id)}),
    'sandbox/inject': sandbox,
    'runtime_meta/get': () => ({rooms: sessions.meta}),
    'runtime_meta/save': ({rooms}) => { sessions.saveMeta(rooms); changed(); return {ok: true}; }
  };

  for (const name of ['stickers/set_visibility', 'memory/timeline', 'memory/correct', 'memory/forget', 'life/record_public_outcome']) {
    methods[name.replace('/', '.')] = methods[name];
  }

  async function rpc(line) {
    let id = null;
    try {
      if (Buffer.byteLength(line) >= RPC_BYTES) {
        throw Object.assign(new Error('Worker 请求超过 470 KiB。'), {rpcCode: -32001});
      }
      let request;
      try { request = JSON.parse(line); }
      catch { throw Object.assign(new Error('JSON-RPC 请求无法解析。'), {rpcCode: -32700}); }
      const validId = request?.id === null || typeof request?.id === 'number' ||
        (typeof request?.id === 'string' && jsonBytes(request.id) <= 1024);
      if (validId) id = request.id;
      if (!record(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (Object.hasOwn(request, 'id') && !validId)) {
        throw Object.assign(new Error('无效的 JSON-RPC 请求。'), {rpcCode: -32600});
      }
      const notification = !Object.hasOwn(request, 'id');
      try {
        if (!Object.hasOwn(methods, request.method)) throw Object.assign(new Error('未知 Worker 操作。'), {rpcCode: -32601});
        if (request.params != null && !record(request.params)) throw invalid('JSON-RPC 参数应为对象。');
        let result = await methods[request.method](request.params || {});
        if (!notification) {
          if(request.method==='inbox')result=Array.isArray(result)?result.map(publicMediaRow):
            {...result,events:result.events.map(publicMediaRow)};
          if (request.method === 'media/recent_refs') result = {messages: result.messages.map(publicMediaRow)};
          response({id, result});
        }
      } catch (error) { if (!notification) throw error; }
    } catch (error) {
      response({id, error: {code: error.rpcCode || -32000, message: clip(error.message, 1000) || 'Worker 操作失败。',
        data: {definite: error.definite === true, ...error.rpcData}}});
    }
  }

  const expiry = setInterval(() => {
    try{ticketImages.prune();}catch{}
    try { approvals.expire(); jobs.pruneArtifacts(); } catch (error) { process.stderr.write(`审批过期记录保存失败（${error.code || error.name}）。\n`); }
  }, 30_000);
  expiry.unref();
  return {rpc, methods, oversized: () => response({id: null, error: {code: -32001, message: 'Worker 请求超过 470 KiB。'}}),
    close() { closed = true; turnDiagnostics.close(); clearInterval(expiry); deepMedia.close(); audio.close(); client.close(); }};
}

function runStdio() {
  const worker = instanceRuntime(__filename, line => process.stdout.write(line));
  let fragments = [], size = 0, oversized = false;
  function accept(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const fragment = chunk.subarray(start, end);
      if (!oversized) {
        size += fragment.length;
        if (size >= RPC_BYTES) { oversized = true; fragments = []; }
        else if (fragment.length) fragments.push(fragment);
      }
      if (newline < 0) return;
      flush();
      start = newline + 1;
    }
  }
  function flush() {
    if (oversized) worker.oversized();
    else if (size) void worker.rpc(Buffer.concat(fragments, size).toString('utf8'));
    fragments = [];
    size = 0;
    oversized = false;
  }
  process.stdin.on('data', accept).on('end', () => { flush(); void worker.close(); });
  process.stdin.resume();
}

if (workerData?.qqBridgeRuntime && parentPort) {
  const worker = createWorker({dataDir: workerData.dataDir, write: line => parentPort.postMessage(line)});
  parentPort.on('message', line => worker.rpc(line));
} else if (!process.env.QQ_BRIDGE_NO_AUTOSTART) runStdio();
module.exports = {createWorker};
