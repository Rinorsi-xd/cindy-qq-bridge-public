const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {createHash, randomUUID} = require('node:crypto');
const {atomicWrite, readJson, clip, invalid, limitOf, jsonBytes, qqId} = require('./session-buffer.cjs');
const {encodeToSilk, findFfmpegBinary, hasSilkHeader} = require('./speech-encoder.cjs');
const {packagePreview} = require('./file-preview.cjs');
const visual = require('./sticker-fingerprint.cjs');
const {VOICE_BYTES, VIDEO_FORMATS, decodeVoice, extractPcm, wrapWav} = require('./inbound-audio.cjs');

const MiB = 1024 * 1024;
const IMAGE_LIMIT = 8 * MiB;
const STICKER_LIMIT = 2 * MiB;
const CHUNK_BYTES = 350 * 1024 / 4 * 3;
const MEDIA_CACHE_FILES = 120;
const MEDIA_CACHE_BYTES = 40 * MiB;
const MIME = {png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'};
const QQ_MEDIA_DOMAINS = ['nt.qq.com', 'nt.qq.com.cn', 'qpic.cn', 'gtimg.cn', 'gxh.vip.qq.com', 'photo.store.qq.com'];
const QQ_FILE_DOMAINS = [...QQ_MEDIA_DOMAINS, 'weiyun.com', 'qfile.qq.com', 'qq.com.cn', 'ftn.qq.com', 'qqmail.com',
  'qqfile.qq.com', 'multimedia.qq.com'];
const TEXT_EXTS = new Set('.log .txt .json .md .yml .yaml .toml .xml .csv .cfg .properties .crash .js .ts .cjs .mjs .java .py'.split(' '));
const PACKAGE_EXTS = new Set(['.zip', '.pdf', '.docx']);
const ATTACHMENT_LIMITS = {file: 10 * MiB, video: 25 * MiB};
const framePattern = /^[a-f0-9]{24}\.png$/;
const execute = promisify(execFile);
const statuses = new Set(['pending', 'tagged', 'manual']);

function imageExt(bytes) {
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'png';
  if (bytes.toString('hex', 0, 3) === 'ffd8ff') return 'jpg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
}

function parseUrl(value, base) {
  try { return new URL(value, base); } catch { return null; }
}

const onDomain = (host, domain) => host === domain || host.endsWith('.' + domain);

function qqMediaUrl(url, base, domains = QQ_MEDIA_DOMAINS) {
  const parsed = parseUrl(url, base);
  // URL.port is empty for an omitted or explicit protocol-default port (80/443).
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port ||
      !domains.some(domain => onDomain(parsed.hostname, domain))) {
    throw invalid('图片来源不在 QQ 媒体域名内。');
  }
  if (!onDomain(parsed.hostname, 'ftn.qq.com')) parsed.protocol = 'https:';
  return parsed;
}

async function downloadImage(url, maxBytes) {
  const bytes = await downloadQQMedia(url, maxBytes, AbortSignal.timeout(6500), QQ_MEDIA_DOMAINS);
  if (!imageExt(bytes)) throw invalid('图片格式不受支持。');
  return bytes;
}

async function downloadQQMedia(url, maxBytes, signal, domains = QQ_FILE_DOMAINS) {
  let target = qqMediaUrl(url, undefined, domains);
  let response = await fetch(target, {redirect: 'manual', signal});
  for (let hops = 0; [301, 302, 303, 307, 308].includes(response.status); hops++) {
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (hops >= 2 || !location) throw invalid('QQ 图片重定向无效或超过 2 次。');
    target = qqMediaUrl(location, target, domains);
    response = await fetch(target, {redirect: 'manual', signal});
  }
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw invalid('QQ 图片下载失败或超过大小限制。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw invalid('QQ 图片超过大小限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function localPath(file) {
  if (typeof file !== 'string' || file.length > 1200 || /[\x00-\x1f\x7f]/u.test(file)) {
    throw invalid('请提供有效的本地文件绝对路径。');
  }
  const windows = process.platform === 'win32';
  const input = windows ? file.replaceAll('/', '\\') : file;
  if (!path.isAbsolute(input) || path.normalize(input) !== input ||
      (windows && (!/^[A-Za-z]:\\/.test(input) || input.slice(2).includes(':')))) {
    throw invalid('请提供有效的本地文件绝对路径。');
  }
  return input;
}

async function readLocal(file, maximum) {
  const requested = localPath(file);
  const real = await fsp.realpath(requested);
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (normalize(real) !== normalize(requested)) throw invalid('附件路径不能经过符号链接。');
  const opened = await fsp.open(real, (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    if (process.platform === 'linux' && await fsp.readlink(`/proc/self/fd/${opened.fd}`) !== real) {
      throw invalid('附件路径在读取时发生变化。');
    }
    const info = await opened.stat();
    if (!info.isFile() || info.size === 0 || info.size > maximum) throw invalid('附件为空、超过大小限制或不是普通文件。');
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const {bytesRead} = await opened.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await opened.stat();
    if (size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw invalid('附件内容在读取时发生变化。');
    }
    return bytes.subarray(0, size);
  } finally { await opened.close(); }
}

function attachmentName(value, fallback) {
  const file = clip(value, 2048).split(/[\\/]/u).at(-1);
  return clip(file.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*]/gu, '').trim(), 160) || fallback;
}

function attachmentInfo(type, data = {}) {
  const size = Number(data.file_size ?? data.size);
  const duration = Number(data.duration ?? data.length);
  const file = typeof data.file === 'string' && !/^(?:https?|base64|file):/i.test(data.file) ? data.file : '';
  const name = attachmentName(data.file_name || data.filename || data.name || file, type === 'video' ? '视频' : '文件');
  return {name, size: Number.isSafeInteger(size) && size >= 0 ? size : null,
    ...(type === 'video' && Number.isFinite(duration) && duration > 0 ? {duration} : {})};
}

function redactMediaText(value) {
  return value.replace(/https?:\/\/[^\s<>"'，。]+/giu, url => {
    const parsed = parseUrl(url);
    return parsed && (parsed.username || parsed.password || [...parsed.searchParams.keys()].some(key =>
      /token|auth|key|sig|secret|pass|rkey|p_skey/iu.test(key))) ? '[受保护链接]' : url;
  })
    .replace(/(?:\b(?:access[_-]?)?token|\bpassword|\bapi[_-]?key|密钥|密码)\s*[:=：]\s*[^\s，。；,;]+/giu, '[凭据]')
    .replace(/\b[A-Z]:[\\/][^\s<>"'，。]+|\\\\[^\s<>"'，。]+|\/(?:Users|home|root|mnt|etc|var|tmp)\/[^\s<>"'，。]+/giu, '[本机路径]');
}

function previewText(bytes) {
  let source;
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) source = new TextDecoder('utf-16le', {fatal: true}).decode(bytes);
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) source = new TextDecoder('utf-16be', {fatal: true}).decode(bytes);
    else {
      try { source = new TextDecoder('utf-8', {fatal: true}).decode(bytes); }
      catch {
        if (bytes.includes(0)) return '';
        source = new TextDecoder('gb18030', {fatal: true}).decode(bytes);
      }
    }
  } catch { return ''; }
  if (source.includes('\0')) return '';
  const clean = redactMediaText(source.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ''));
  return (clean.length <= 2400 ? clean : clean.slice(0, 1190) + '\n…（中间省略）…\n' + clean.slice(-1190)).toWellFormed();
}

function localFilePreview(bytes, ext) {
  if (TEXT_EXTS.has(ext)) return {textPreview: previewText(bytes)};
  if (!PACKAGE_EXTS.has(ext)) return {};
  try {
    const result = packagePreview(bytes, ext);
    const textPreview = result.text && previewText(Buffer.from(result.text));
    const metadata = {...(result.reason ? {previewReason: result.reason} : {}),
      ...(result.pdfVersion ? {pdfVersion: result.pdfVersion} : {})};
    return textPreview ? {textPreview, previewKind: result.kind, ...metadata} : {previewKind: 'unavailable', ...metadata};
  } catch { return {previewKind: 'unavailable'}; }
}

async function videoContactSheet(file, deadline, ffmpeg) {
  const input = ['-hide_banner', '-nostdin', '-max_alloc', '67108864', '-filter_threads', '1', '-threads', '1',
    '-protocol_whitelist', 'file,pipe', '-format_whitelist', VIDEO_FORMATS, '-i', file];
  const run = (args, timeout) => ffmpeg('ffmpeg', args, {timeout, windowsHide: true, shell: false,
    maxBuffer: 3 * MiB, encoding: 'buffer'});
  let duration = 0;
  if (Date.now() < deadline) {
    try { await run(input, Math.min(1400, Math.max(1, deadline - Date.now()))); }
    catch (error) {
      const match = String(error.stderr ?? '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (match) duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    }
  }
  const scale = 'scale=384:216:force_original_aspect_ratio=decrease,pad=384:216:(ow-iw)/2:(oh-ih)/2,setsar=1';
  const output = ['-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'];
  const render = async (filter, timeout) => {
    const {stdout} = await run([...input, '-loglevel', 'error', '-vf', filter, ...output], timeout);
    return Buffer.isBuffer(stdout) && imageExt(stdout) === 'png' ? stdout : null;
  };
  if (duration && duration <= 120 && deadline - Date.now() > 1000) {
    const rate = 4 / duration;
    try {
      const sheet = await render('fps=' + rate + ':round=up,' + scale + ',tile=2x2', deadline - Date.now() - 1000);
      if (sheet) return {bytes: sheet, frameKind: 'contact-sheet', duration, input, scale, output, run};
    } catch { /* Fall back to the first decodable frame. */ }
  }
  if (Date.now() < deadline) {
    const bytes = await render(scale, Math.max(1, deadline - Date.now())).catch(() => null);
    if (bytes) return {bytes, frameKind: 'first-frame', duration, input, scale, output, run};
  }
  return null;
}

const dataUrl = (bytes, ext) => `data:${MIME[ext]};base64,${bytes.toString('base64')}`;
const onebotFile = bytes => 'base64://' + bytes.toString('base64');
const imageId = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 24);

function stickerMetadata(input) {
  const updates = {};
  for (const [key, size] of [['caption', 400], ['usageHint', 350]]) {
    if (typeof input[key] === 'string') updates[key] = clip(input[key], size).trim();
  }
  if (Array.isArray(input.moods)) updates.moods = [...new Set(input.moods.map(mood => clip(mood, 50).trim()).filter(Boolean))].slice(0, 12);
  if (typeof input.locked === 'boolean') updates.locked = input.locked;
  return updates;
}

function stickerEntry({sourceGroupId, ...item}) {
  const source = qqId(sourceGroupId);
  return {...item, visibility: 'public', ...(source ? {sourceGroupId: source} : {})};
}
function visionReadError(code,message){
  return Object.assign(invalid(message),{rpcData:{code}});
}

class MediaBridge {
  constructor(dataDir, legacyRoot, onChange, download = downloadImage, {downloadAttachment = downloadQQMedia, ffmpeg = execute} = {}) {
    this.root = path.join(dataDir, 'stickers');
    this.cacheDir = path.resolve(dataDir, 'media-cache');
    this.stagingDir = path.resolve(dataDir,'media-staging');
    this.indexFile = path.join(this.root, 'index.json');
    this.legacy = [path.join(legacyRoot, 'data-v3', 'stickers'), path.join(legacyRoot, 'stickers'), path.join(legacyRoot, 'data', 'stickers')];
    this.onChange = onChange;
    this.download = download;
    this.downloadAttachment = downloadAttachment;
    this.ffmpeg = ffmpeg;
    this.stickerDirectory();
    const indexInfo = fs.lstatSync(this.indexFile, {throwIfNoEntry: false});
    if (indexInfo && !indexInfo.isFile()) throw invalid('表情目录索引无效。');
    const index = readJson(this.indexFile, null);
    this.items = (index?.items || []).map(stickerEntry);
    this.fingerprints = new Map(this.items.map(item=>[item.id,index?.fingerprints?.[item.id]])
      .filter(([,value])=>visual.decode(value)));
    this.stickerWrites = Promise.resolve();
    this.catalogNeedsSave = this.items.some((item, indexOfItem) =>
      item.visibility !== index.items[indexOfItem].visibility || item.sourceGroupId !== index.items[indexOfItem].sourceGroupId);
    this.initialized = index !== null;
    this.maxCount = 200;
    this.transfers = new Map();
  }

  stickerDirectory(create = false) {
    if (create) fs.mkdirSync(this.root, {recursive: true, mode: 0o700});
    const info = fs.lstatSync(this.root, {throwIfNoEntry: false});
    if (info && !info.isDirectory()) throw invalid('表情目录必须位于专属数据目录内。');
    return this.root;
  }

  configure(config) {
    this.stickerDirectory(true);
    this.maxCount = config.maxCollectedStickers;
    if (this.initialized) {
      if (this.catalogNeedsSave) {
        this.save(this.items);
        this.catalogNeedsSave = false;
      }
      return;
    }
    const local = fs.existsSync(this.root) && fs.readdirSync(this.root, {withFileTypes: true}).some(entry =>
      entry.isFile() && /\.(png|jpe?g|gif|webp)$/i.test(entry.name));
    const folders = local ? [this.root] : [...new Set([config.stickerDir, ...this.legacy].filter(Boolean))];
    const items = [];
    const images = new Map();
    for (const folder of folders) {
      let files, legacyIndex;
      try {
        const absolute = path.resolve(folder);
        if (path.relative(absolute, fs.realpathSync.native(absolute))) continue;
        files = fs.readdirSync(folder, {withFileTypes: true});
        const indexFile = path.join(folder, 'index.json');
        const info = fs.lstatSync(indexFile, {throwIfNoEntry: false});
        legacyIndex = info?.isFile() ? readJson(indexFile, null) : null;
      } catch { continue; }
      const metadata = new Map((Array.isArray(legacyIndex?.items) ? legacyIndex.items : []).map(item => [item.file, item]));
      for (const entry of files) {
        if (items.length >= this.maxCount) break;
        if (!entry.isFile() || !/\.(png|jpe?g|gif|webp)$/i.test(entry.name)) continue;
        try {
          const file = path.join(folder, entry.name);
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.size > STICKER_LIMIT || !stat.size) continue;
          const bytes = fs.readFileSync(file);
          if (bytes.length > STICKER_LIMIT || !imageExt(bytes)) continue;
          const old = metadata.get(entry.name) || {};
          const tags = stickerMetadata({...old, caption: old.caption || old.description || old.tag});
          const status = old.status === 'manual' ? 'manual' : old.status === 'tagged' ? 'tagged' : 'pending';
          const item = this.makeItem(bytes, {...tags, status, sourceGroupId: old.sourceGroupId, visibility: old.visibility,
            createdAt: Number(old.createdAt) || Date.parse(old.collectedAt) || stat.mtimeMs});
          if (images.has(item.id)) continue;
          images.set(item.id, bytes);
          items.push(item);
        } catch { /* An unreadable legacy image does not prevent importing the remaining folder. */ }
      }
    }
    for (const item of items) atomicWrite(path.join(this.root, item.file), images.get(item.id));
    this.save(items);
    this.initialized = true;
  }

  save(items) {
    this.stickerDirectory(true);
    const fingerprints=Object.fromEntries(items.flatMap(item=>{
      const fingerprint=this.fingerprints.get(item.id);
      return fingerprint?[[item.id,fingerprint]]:[];
    }));
    atomicWrite(this.indexFile, JSON.stringify({items,fingerprints}));
    this.items = items;
    this.onChange();
  }

  makeItem(bytes, fields) {
    const ext = imageExt(bytes);
    if (!ext) throw invalid('表情包图片格式不受支持。');
    const id = imageId(bytes);
    return stickerEntry({caption: '', moods: [], usageHint: '', locked: false, status: 'pending', createdAt: Date.now(), tagVersion: randomUUID(),
      ...fields, id, file: `${id}.${ext}`, bytes: bytes.length});
  }

  stats(items = this.items) {
    const byGroup = {};
    for (const item of items) {
      if (item.sourceGroupId) byGroup[item.sourceGroupId] = (byGroup[item.sourceGroupId] || 0) + 1;
    }
    return {total: items.length, tagged: items.filter(item => item.status !== 'pending').length,
      pending: items.filter(item => item.status === 'pending').length,
      locked: items.filter(item => item.locked).length,
      totalBytes: items.reduce((total, item) => total + item.bytes, 0), maxCount: this.maxCount, byGroup, publicCount: items.length};
  }

  item(id) {
    const item = this.items.find(row => row.id === id);
    if (!item) throw invalid('找不到该表情包。');
    return item;
  }

  itemPath(item) {
    const ext = typeof item.file === 'string' ? path.extname(item.file).slice(1) : '';
    if (!/^[a-f0-9]{16,64}$/.test(item.id) || !Object.hasOwn(MIME, ext) || item.file !== `${item.id}.${ext}`) {
      throw invalid('表情包缓存路径无效。');
    }
    return path.join(this.stickerDirectory(), item.file);
  }

  async itemBytes(item) {
    const bytes = await readLocal(this.itemPath(item), STICKER_LIMIT);
    if (!imageExt(bytes)) throw invalid('表情包缓存图片格式无效。');
    return bytes;
  }

  list(params = {}) { return this.listStickers(params); }

  searchStickers(params = {}) { return this.listStickers(params); }

  async listStickers({query, status, ids, limit, offset, includePreview} = {}) {
    const search = clip(query, 500).trim().toLowerCase();
    const selected = Array.isArray(ids) ? new Set(ids) : null;
    const filtered = this.items.filter(item => (!selected || selected.has(item.id)) &&
      (!status || status === 'all' || (status === 'tagged' ? (item.status === 'tagged' || item.status === 'manual') : item.status === status)) &&
      (!search || [item.caption, ...(item.moods || []), item.usageHint].some(text => clip(text, 500).toLowerCase().includes(search))));
    const start = limitOf(offset, 0, filtered.length);
    const rows = filtered.slice().sort((a, b) => b.createdAt - a.createdAt).slice(start, start + limitOf(limit, 40, 200));
    const items = [];
    let size = 0;
    for (const item of rows) {
      size += jsonBytes(item) + 1;
      if (size > 425 * 1024) break;
      items.push(item);
    }
    if (includePreview === true) for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const encodedLength = 4 * Math.ceil(item.bytes / 3);
      if (encodedLength > 350 * 1024 || size + encodedLength + 100 > 440 * 1024) continue;
      const bytes = await this.itemBytes(item).catch(() => null);
      if (!bytes) continue;
      const previewUrl = dataUrl(bytes, imageExt(bytes));
      if (size + previewUrl.length + 20 > 440 * 1024) continue;
      items[index] = {...item, previewUrl};
      size += previewUrl.length + 20;
    }
    return {items, total: filtered.length, stats: this.stats()};
  }

  async nextUntagged() {
    for (const item of this.items) {
      if (item.status !== 'pending' || item.locked) continue;
      const bytes = await this.itemBytes(item).catch(() => null);
      if (!bytes) continue;
      const {base64: imageBase64, transferId} = this.startTransfer(bytes);
      return {item, imageBase64, ...(transferId ? {transferId} : {})};
    }
    return {item: null};
  }

  resolveStickerForSend(id) {
    const item = this.item(typeof id === 'object' ? id?.id : id);
    this.itemPath(item);
    return item;
  }

  async getImage({id, forVision = false, maxBytes}) {
    const item = this.items.find(row=>row.id===id);
    if(!item&&forVision)throw visionReadError('STICKER_MISSING','找不到表情记录');
    if(!item)this.item(id);
    let bytes;
    try{bytes=await this.itemBytes(item);}
    catch(error){
      if(!forVision)throw error;
      if(error.code==='ENOENT')throw visionReadError('STICKER_MISSING','表情文件缺失');
      if(Number(item.bytes)>STICKER_LIMIT)throw visionReadError('STICKER_TOO_LARGE','表情超过读取上限');
      if(error.definite&&!/读取时发生变化/u.test(error.message))throw visionReadError('STICKER_INVALID','表情文件或缓存路径无效');
      throw visionReadError('STICKER_READ_TEMPORARY','表情文件读取暂时失败');
    }
    if (forVision === true && imageExt(bytes) === 'gif') {
      const decoder=this.ffmpeg===execute?await findFfmpegBinary():'ffmpeg';
      if(!decoder)throw visionReadError('STICKER_DECODER_UNAVAILABLE','Worker 无法找到 FFmpeg');
      let stdout;
      try{({stdout}=await this.ffmpeg(decoder, ['-v','error','-nostdin','-max_alloc','67108864',
        '-filter_threads','1','-threads','1','-protocol_whitelist','file,pipe','-f','gif','-ignore_loop','1',
        '-i',this.itemPath(item),'-an','-vf',
        'scale=320:320:force_original_aspect_ratio=decrease,setsar=1,tpad=stop_mode=clone:stop_duration=2,fps=3,tile=2x2',
        '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],
        {timeout:4000,windowsHide:true,shell:false,maxBuffer:2*MiB,encoding:'buffer'}));}
      catch(error){
        if(error.code==='ENOENT')throw visionReadError('STICKER_DECODER_UNAVAILABLE','Worker 无法找到 FFmpeg');
        if(error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw visionReadError('STICKER_TOO_LARGE','动图抽帧超过预览上限');
        if(error.killed||error.code==='EBUSY')throw visionReadError('STICKER_READ_TEMPORARY','动图当前无法解码');
        throw visionReadError('STICKER_INVALID','动图解码失败');
      }
      if (!Buffer.isBuffer(stdout) || imageExt(stdout)!=='png') throw visionReadError('STICKER_INVALID','动图预览不可用');
      bytes = stdout;
    }
    if(forVision&&Number.isSafeInteger(maxBytes)&&bytes.length>maxBytes)throw visionReadError('STICKER_TOO_LARGE','表情超过当前模型附件上限');
    const {base64: imageBase64, transferId} = this.startTransfer(bytes);
    return {item, ext: imageExt(bytes), imageBase64, chunks: Math.ceil(bytes.length / CHUNK_BYTES),
      ...(transferId ? {transferId} : {})};
  }

  update({id, status, ...input}) {
    const previous = this.item(id);
    if (status !== undefined && !statuses.has(status)) throw invalid('表情包状态无效。');
    const fields = stickerMetadata(input);
    const edited = ['caption', 'moods', 'usageHint'].some(key => Object.hasOwn(fields, key));
    const item = {...previous, ...fields, status: status || (edited ? 'manual' : previous.status), tagVersion: randomUUID()};
    this.save(this.items.map(row => row === previous ? item : row));
    return item;
  }

  applyAutoTag({id, expectedTagVersion, ...label}) {
    const current = this.items.find(row => row.id === id);
    if (!current || current.status !== 'pending' || current.locked || (current.tagVersion ?? null) !== expectedTagVersion) {
      return {applied: false};
    }
    return {applied: true, item: this.update({...label, id, status: 'tagged'})};
  }

  async stickerFingerprint(bytes) {
    const ext=imageExt(bytes);
    if(!ext||ext==='gif'||ext==='png'&&bytes.includes('acTL')||ext==='webp'&&bytes.includes('ANIM'))return;
    if(this.fingerprintUnavailable)return;
    const decoder=this.ffmpeg===execute?await findFfmpegBinary():'ffmpeg';
    if(!decoder){this.fingerprintUnavailable=true;return;}
    const file=path.join(this.cacheFolder('sticker-fingerprint'),`${randomUUID()}.${ext}`);
    atomicWrite(file,bytes);
    try{
      const {stdout}=await this.ffmpeg(decoder,['-v','error','-nostdin','-max_alloc','67108864','-max_pixels','16777216',
        '-filter_threads','1','-threads','1','-protocol_whitelist','file,pipe','-i',file,'-an','-vf',
        'format=rgba,scale=16:16:force_original_aspect_ratio=decrease:flags=area,pad=16:16:(ow-iw)/2:(oh-ih)/2:color=black@0',
        '-frames:v','1','-c:v','rawvideo','-pix_fmt','rgba','-f','rawvideo','pipe:1'],
      {timeout:2000,windowsHide:true,shell:false,maxBuffer:16*1024,encoding:'buffer'});
      return visual.fingerprint(stdout);
    }catch(error){
      if(error.code==='ENOENT')this.fingerprintUnavailable=true;
    }finally{fs.rmSync(file,{force:true});}
  }

  addDistinct(bytes,fields,upload=false,isCurrent=()=>true){
    const operation=this.stickerWrites.then(async()=>{
      if(!isCurrent())return;
      if(bytes.length>STICKER_LIMIT)throw invalid('表情包超过 2 MiB。');
      const id=imageId(bytes);
      if(this.items.some(row=>row.id===id))return this.add(bytes,fields,upload);
      const fingerprint=await this.stickerFingerprint(bytes);
      if(fingerprint){
        // Backfill legacy resources in bounded batches without changing their IDs or annotations.
        const legacy=this.items.filter(item=>!this.fingerprints.has(item.id)).slice(0,4);
        for(const item of legacy){
          if(!isCurrent())return;
          const prior=await this.itemBytes(item).then(data=>this.stickerFingerprint(data)).catch(()=>undefined);
          if(this.items.includes(item))this.fingerprints.set(item.id,prior??null);
        }
        if(!isCurrent())return;
        const match=this.items.find(item=>visual.near(this.fingerprints.get(item.id),fingerprint));
        if(match){this.save(this.items);return match;}
        this.fingerprints.set(id,fingerprint);
      }
      if(!isCurrent())return;
      try{return this.add(bytes,fields,upload);}
      catch(error){this.fingerprints.delete(id);throw error;}
    });
    this.stickerWrites=operation.catch(()=>{});
    return operation;
  }

  add(bytes, fields, upload = false) {
    if (bytes.length > STICKER_LIMIT) throw invalid('表情包超过 2 MiB。');
    const item = this.makeItem(bytes, fields);
    const previous = this.items.find(row => row.id === item.id);
    if (previous) {
      if (!upload || !Object.keys(fields).length) return previous;
      return this.update({id: previous.id, ...fields});
    }
    const next = [...this.items, item];
    const evicted = [];
    let total = next.reduce((sum, row) => sum + row.bytes, 0);
    while (next.length > this.maxCount || total > 64 * MiB) {
      const index = next.findIndex(row => row !== item && !row.locked && row.status !== 'manual');
      if (index < 0) throw invalid('表情包缓存已满。');
      const [removed] = next.splice(index, 1);
      total -= removed.bytes;
      evicted.push(removed);
    }
    const file = this.itemPath(item);
    atomicWrite(file, bytes);
    try { this.save(next); }
    catch (error) { fs.rmSync(file, {force: true}); throw error; }
    for (const removed of evicted){this.fingerprints.delete(removed.id);this.cleanup(removed);}
    return item;
  }

  upload({base64, ext, ...input}) {
    if (typeof base64 !== 'string' || !base64.length) throw invalid('表情包 Base64 无效。');
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.toString('base64') !== base64) throw invalid('表情包 Base64 无效。');
    const extension = clip(ext, 10).toLowerCase().replace(/^\./, '').replace(/^jpeg$/, 'jpg');
    if (extension !== imageExt(bytes)) throw invalid('表情包扩展名与图片内容不符。');
    const fields = {...stickerMetadata(input), ...(qqId(input.sourceGroupId) ? {sourceGroupId: qqId(input.sourceGroupId)} : {})};
    const tagged = !!(fields.caption || fields.moods?.length || fields.usageHint);
    return this.addDistinct(bytes, tagged ? {...fields, status: 'manual'} : fields, true);
  }

  cleanup(item) {
    try { fs.rmSync(this.itemPath(item), {force: true}); }
    catch (error) { process.stderr.write(`无法清理表情包缓存（${error.code || error.name}）。\n`); }
  }

  delete(id) {
    const item = this.item(id);
    this.save(this.items.filter(row => row !== item));
    this.fingerprints.delete(id);
    this.cleanup(item);
  }

  retag(id) {
    if (id !== undefined) this.item(id);
    let queued = 0;
    const next = this.items.map(item => {
      if (item.locked || (id !== undefined && item.id !== id)) return item;
      queued++;
      return {...item, status: 'pending', tagVersion: randomUUID()};
    });
    if (queued) this.save(next);
    return queued;
  }

  async collect(url, groupId, isCurrent) {
    const bytes = await this.download(url, STICKER_LIMIT);
    if (isCurrent() && qqId(groupId)) await this.addDistinct(bytes, {sourceGroupId: qqId(groupId)},false,isCurrent);
  }

  startTransfer(bytes) {
    if (bytes.length <= CHUNK_BYTES) return {base64: bytes.toString('base64')};
    const id = randomUUID();
    if (this.transfers.size >= 16) this.transfers.delete(this.transfers.keys().next().value);
    this.transfers.set(id, {bytes, offset: 0});
    setTimeout(() => this.transfers.delete(id), 60_000).unref();
    return this.chunk(id);
  }

  cacheFolder(kind) {
    fs.mkdirSync(this.cacheDir, {recursive: true, mode: 0o700});
    if (!fs.lstatSync(this.cacheDir).isDirectory()) throw invalid('QQ 媒体缓存目录无效。');
    if (!kind) return this.cacheDir;
    const directory = path.join(this.cacheDir, kind);
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    if (!fs.lstatSync(directory).isDirectory()) throw invalid('QQ 媒体缓存子目录无效。');
    return directory;
  }

  persistMedia(bytes, ext, kind, maxBytes = MEDIA_CACHE_BYTES) {
    const directory = this.cacheFolder(kind);
    const file = path.join(directory, imageId(bytes) + '.' + ext);
    const cached = fs.lstatSync(file, {throwIfNoEntry: false});
    if (cached && !cached.isFile()) throw invalid('QQ 图片缓存路径无效。');
    if (!cached || cached.size !== bytes.length || !fs.readFileSync(file).equals(bytes)) atomicWrite(file, bytes);

    const older = [];
    let count = 1, size = bytes.length;
    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
      if (!entry.isFile()) continue;
      const candidate = path.join(directory, entry.name);
      if (candidate === file) continue;
      const stat = fs.lstatSync(candidate, {throwIfNoEntry: false});
      if (!stat?.isFile()) continue;
      older.push({file: candidate, size: stat.size, mtime: stat.mtimeMs});
      count++;
      size += stat.size;
    }
    older.sort((a, b) => a.mtime - b.mtime || a.file.localeCompare(b.file));
    for (const candidate of older) {
      if (count <= MEDIA_CACHE_FILES && size <= maxBytes) break;
      fs.rmSync(candidate.file, {force: true});
      count--;
      size -= candidate.size;
    }
    return file;
  }

  async inboundAttachment(type, info, candidate, signal) {
    const limit = ATTACHMENT_LIMITS[type];
    if (info.size > limit) return info;
    const bytes = await this.inboundBytes(candidate, limit, signal);
    if (!bytes) return info;
    const ext = path.extname(info.name).toLowerCase();
    const suffix = /^\.[a-z0-9]{1,12}$/.test(ext) ? ext.slice(1) : 'bin';
    const cachePath = this.persistMedia(bytes, suffix, type === 'file' ? 'files' : 'videos', 150 * MiB);
    const preview = type === 'file' ? localFilePreview(bytes, ext) : {};
    if (ext === '.pdf' && preview.previewKind === 'pdf-info' && !signal.aborted) {
      try {
        const {stdout} = await execute('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', '12', cachePath, '-'],
          {timeout: 1200, signal, windowsHide: true, shell: false, maxBuffer: 192 * 1024, encoding: 'buffer'});
        const text = Buffer.isBuffer(stdout) ? previewText(stdout).trim() : '';
        if (text) Object.assign(preview, {textPreview: text, previewKind: 'pdf-text', previewReason: undefined});
        else preview.previewReason = 'pdf_no_selectable_text';
      } catch { /* Preserve the metadata fallback when the text decoder is unavailable. */ }
    }
    return {...info, size: bytes.length, ext, cachePath, ref: path.basename(cachePath), ...preview,
      ...(['docx-text', 'pdf-text'].includes(preview.previewKind) ? {previewOrigin: 'live-worker'} : {})};
  }

  async inboundBytes(candidate, limit, signal) {
    if (signal.aborted || !candidate || typeof candidate.value !== 'string') return;
    let bytes;
    if (candidate.base64) {
      const value = candidate.value;
      if (value.length > 4 * Math.ceil(limit / 3) || !/^[a-z0-9+/]+={0,2}$/i.test(value)) return;
      bytes = Buffer.from(value, 'base64');
    } else {
      const url = qqMediaUrl(candidate.value, undefined, QQ_FILE_DOMAINS);
      bytes = await this.downloadAttachment(url.href, limit, signal);
    }
    if (!signal.aborted && Buffer.isBuffer(bytes) && bytes.length && bytes.length <= limit) return bytes;
  }

  async inboundVoice(candidate, deadline) {
    const timeout = Math.min(4000, deadline - Date.now());
    if (timeout <= 0) return;
    const signal = AbortSignal.timeout(timeout);
    const bytes = await this.inboundBytes(candidate, VOICE_BYTES, signal);
    return decodeVoice(bytes, async format => {
      if (deadline <= Date.now()) return;
      const folder = await fsp.mkdtemp(path.join(this.cacheFolder('audio-temp'), 'record-'));
      try {
        const file = path.join(folder, 'record.' + format);
        await fsp.writeFile(file, bytes, {flag: 'wx', mode: 0o600});
        return await extractPcm(file, format, deadline, this.ffmpeg);
      } finally {
        await fsp.unlink(path.join(folder, 'record.' + format)).catch(() => {});
        await fsp.rmdir(folder).catch(() => {});
      }
    });
  }

  async videoAudio(video, deadline) {
    if (video.cachePath) return wrapWav(await extractPcm(video.cachePath, VIDEO_FORMATS, deadline, this.ffmpeg));
  }

  async videoFrames(video, deadline) {
    if (!video.cachePath || deadline <= Date.now()) return video;
    const frame = await videoContactSheet(video.cachePath, deadline, this.ffmpeg);
    if (!frame) return video;
    const file = this.persistMedia(frame.bytes, 'png', 'frames');
    const frames = [];
    const seen = new Set();
    const samples = frame.duration > 1 ? [0, .25, .55, .85].map(fraction => Math.min(120, frame.duration * fraction)) : [0];
    for (const atSec of new Set(samples.map(seconds => Math.round(seconds * 100) / 100))) {
      const timeout = Math.min(900, deadline - Date.now());
      if (timeout <= 0) break;
      const result = await frame.run(['-ss', String(atSec), ...frame.input, '-loglevel', 'error',
        '-vf', frame.scale, ...frame.output], timeout).catch(() => null);
      const bytes = result?.stdout;
      if (!Buffer.isBuffer(bytes) || imageExt(bytes) !== 'png') continue;
      const hash = imageId(bytes);
      if (seen.has(hash)) continue;
      seen.add(hash);
      frames.push({frameImage: path.basename(this.persistMedia(bytes, 'png', 'frames')), atSec});
    }
    return {...video, frameImage: path.basename(file), frameKind: frame.frameKind, ...(frames.length ? {frames} : {})};
  }

  videoFramePath(frameImage) {
    if (typeof frameImage !== 'string' || !framePattern.test(frameImage)) throw invalid('视频帧编号无效。');
    const directory = path.join(this.cacheDir, 'frames');
    const file = path.join(directory, frameImage);
    for (const folder of [this.cacheDir, directory]) {
      if (!fs.lstatSync(folder, {throwIfNoEntry: false})?.isDirectory()) throw invalid('视频帧缓存不可用。');
    }
    if (!fs.lstatSync(file, {throwIfNoEntry: false})?.isFile()) throw invalid('视频帧缓存已过期。');
    return file;
  }

  async fetchVideoFrame({frameImage}) {
    const bytes = await readLocal(this.videoFramePath(frameImage), 3 * MiB);
    if (imageExt(bytes) !== 'png') throw invalid('视频帧格式无效。');
    return {...this.startTransfer(bytes), name: 'qq-video-frames.png'};
  }

  async chatGif(bytes) {
    const decoder=this.ffmpeg===execute?await findFfmpegBinary():'ffmpeg';
    if(!decoder)return;
    const file=path.join(this.cacheFolder('chat-gif'),randomUUID()+'.gif');
    try{
      atomicWrite(file,bytes);
      const {stdout}=await this.ffmpeg(decoder,['-v','error','-nostdin','-max_alloc','67108864',
        '-filter_threads','1','-threads','1','-protocol_whitelist','file,pipe','-f','gif','-ignore_loop','1','-i',file,
        '-an','-vf','scale=320:320:force_original_aspect_ratio=decrease,setsar=1,tpad=stop_mode=clone:stop_duration=2,fps=3,tile=2x2',
        '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],
        {timeout:1800,windowsHide:true,shell:false,maxBuffer:900000,encoding:'buffer'});
      if(Buffer.isBuffer(stdout)&&imageExt(stdout)==='png')return stdout;
    }catch{}finally{fs.rmSync(file,{force:true});}
  }

  async chatImage(bytes, ext, limit) {
    const decoder=this.ffmpeg===execute?await findFfmpegBinary():'ffmpeg';
    if(!decoder)return;
    const file=path.join(this.cacheFolder('chat-image'),randomUUID()+'.'+ext);
    try{
      atomicWrite(file,bytes);
      for(const [side,quality] of [[1600,'4'],[1280,'6']]){
        try{
          const {stdout}=await this.ffmpeg(decoder,['-v','error','-nostdin','-max_alloc','67108864',
            '-filter_threads','1','-threads','1','-protocol_whitelist','file,pipe','-i',file,'-an','-frames:v','1',
            '-vf',`scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`,
            '-c:v','mjpeg','-q:v',quality,'-f','image2pipe','pipe:1'],
            {timeout:2200,windowsHide:true,shell:false,maxBuffer:limit+65536,encoding:'buffer'});
          if(Buffer.isBuffer(stdout)&&stdout.length<=limit&&imageExt(stdout)==='jpg')return stdout;
        }catch{}
      }
    }catch{}finally{fs.rmSync(file,{force:true});}
  }

  async fetchImage({url, maxBytes, persist, forChat}, {mediaResult = false} = {}) {
    if (typeof url !== 'string' || url.length > 4096) throw invalid('QQ 图片地址无效。');
    const limit = limitOf(maxBytes, IMAGE_LIMIT, IMAGE_LIMIT);
    if (!limit) throw invalid('图片大小限制必须大于零。');
    qqMediaUrl(url);
    const chatShrink = forChat === true && !mediaResult && limit < IMAGE_LIMIT;
    const bytes = await this.download(url, chatShrink ? IMAGE_LIMIT : limit);
    const ext = imageExt(bytes);
    if (!ext) throw invalid('图片格式不受支持。');
    const cached = persist === true ? {localPath: this.persistMedia(bytes, ext)} : {};
    if(forChat===true&&ext==='gif'&&!mediaResult){
      const preview=await this.chatGif(bytes);
      const out = preview && preview.length <= limit ? preview : bytes;
      if (out.length > limit) throw invalid('QQ 图片超过大小限制。');
      return {...this.startTransfer(out),name:out===preview?'qq-image.png':'qq-image.gif',...cached,
        animation:out===preview?'four_sample_grid':'original_gif'};
    }
    let out = bytes, outExt = ext;
    if (out.length > limit) {
      if (chatShrink) {
        const shrunk = await this.chatImage(bytes, ext, limit);
        if (shrunk && shrunk.length <= limit) { out = shrunk; outExt = 'jpg'; }
      }
      if (out.length > limit) throw invalid('QQ 图片超过大小限制。');
    }
    const transfer = this.startTransfer(out);
    if (!mediaResult) return {...transfer, name: `qq-image.${outExt}`, ...cached};
    const {base64: imageBase64, transferId} = transfer;
    return {imageBase64, chunks: Math.ceil(out.length / CHUNK_BYTES), mime: MIME[outExt], bytes: out.length,
      ...(transferId ? {transferId} : {}), ...cached};
  }

  chunk(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) throw invalid('QQ 图片传输已完成或过期。');
    const end = Math.min(transfer.offset + CHUNK_BYTES, transfer.bytes.length);
    const base64 = transfer.bytes.toString('base64', transfer.offset, end);
    transfer.offset = end;
    if (end < transfer.bytes.length) return {base64, transferId};
    this.transfers.delete(transferId);
    return {base64};
  }

  markUsed(id) {
    const previous = this.items.find(row => row.id === id);
    if (!previous) return;
    try {
      this.save(this.items.map(row => row === previous
        ? {...row, useCount: (Number(row.useCount) || 0) + 1, lastUsedAt: Date.now()} : row));
    } catch { /* Best-effort usage count tracking. */ }
  }

  staging() {
    fs.mkdirSync(this.stagingDir,{recursive:true,mode:0o700});
    if (path.relative(fs.realpathSync(this.stagingDir),this.stagingDir)) throw invalid('暂存目录不能经过链接');
    return {directory:this.stagingDir};
  }

  stageImage({bytes,contentType}) {
    const ext = imageExt(bytes);
    if (!ext || MIME[ext] !== contentType.split(';')[0].trim().toLowerCase() || bytes.length > IMAGE_LIMIT) throw invalid('网图类型或大小无效');
    const file = path.join(this.staging().directory,createHash('sha256').update(bytes).digest('hex')+'.'+ext);
    atomicWrite(file,bytes);
    return {file,bytes:bytes.length};
  }

  async saveSticker(input, downloaded) {
    let bytes = downloaded;
    if (!bytes && input.qqUrl) bytes = await this.download(input.qqUrl, STICKER_LIMIT);
    if (!bytes) {
      const file = localPath(input.file);
      if (path.relative(this.stickerDirectory(), path.dirname(file))) throw invalid('表情文件必须位于专属表情目录内。');
      bytes = await readLocal(file, STICKER_LIMIT);
    }
    const metadata = stickerMetadata(input);
    const sourceGroupId = qqId(input.sourceGroupId);
    const fields = {...metadata, ...(sourceGroupId ? {sourceGroupId} : {})};
    return {item: await this.addDistinct(bytes, Object.keys(metadata).length ? {...fields, status: 'manual'} : fields, true)};
  }

  async outbound(input) {
    const segments = [], labels = [];
    let sticker, file;
    if (input.imageFile) {
      const bytes = await readLocal(input.imageFile, IMAGE_LIMIT);
      if (!imageExt(bytes)) throw invalid('图片格式不受支持。');
      segments.push({type: 'image', data: {file: onebotFile(bytes)}});
      labels.push('[图片]');
    }
    if (input.stickerId) {
      const item = this.resolveStickerForSend(input.stickerId);
      const bytes = await this.itemBytes(item);
      segments.push({type: 'image', data: {file: onebotFile(bytes), subType: 1}});
      labels.push('[表情包]');
      sticker = {id: item.id, caption: item.caption};
      this.markUsed(item.id);
    }
    if (input.videoFile) {
      const name = localPath(input.videoFile), ext = path.extname(name).toLowerCase();
      if (ext !== '.mp4') throw invalid('视频气泡需要 MP4 文件');
      const bytes = await readLocal(name,ATTACHMENT_LIMITS.video);
      if (bytes.length < 16 || bytes.toString('ascii',4,8) !== 'ftyp' || !/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(bytes.toString('ascii',8,12))) throw invalid('MP4 容器签名无效');
      segments.push({type:'video',data:{file:onebotFile(bytes)}});
      labels.push('[视频]');
    }
    if (input.voiceFile) {
      const name = localPath(input.voiceFile);
      const ext = path.extname(name).toLowerCase();
      if (!['.silk', '.wav', '.mp3', '.amr'].includes(ext)) throw invalid('语音文件须为 SILK、WAV、MP3 或 AMR。');
      const bytes = await readLocal(name, IMAGE_LIMIT);
      if (ext === '.silk') {
        if (!hasSilkHeader(bytes)) throw invalid('SILK 文件头无效。');
        segments.push({type: 'record', data: {file: onebotFile(bytes)}});
      } else {
        const {silk} = await encodeToSilk(bytes, {ext});
        segments.push({type: 'record', data: {file: onebotFile(silk)}});
      }
      labels.push('[语音]');
    }
    if (input.speechBytes) {
      const {silk} = await encodeToSilk(input.speechBytes);
      segments.push({type: 'record', data: {file: onebotFile(silk)}});
      labels.push('[语音]');
    }
    if (input.file) {
      const name = localPath(input.file);
      file = {name: path.basename(name), file: onebotFile(await readLocal(name, 25 * MiB))};
    }
    return {segments, labels, sticker, file};
  }
}

module.exports = {MediaBridge, attachmentInfo, ATTACHMENT_LIMITS, redactMediaText};
