const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {atomicWrite, invalid, qqId, record} = require('../node/session-buffer.cjs');
const {connectionConfig} = require('../node/onebot-client.cjs');
const {isDeepStrictEqual} = require('node:util');
const {auditOf, emptyAudit, auditRequest, prepareAudit, listAudit, undoConfig} = require('../node/config-audit.cjs');
const {shape, scopeOf, expect, token} = require('../node/scoped-state.cjs');
const {defaultExplore, explorePolicy} = require('../node/explore-policy.cjs');

const {selection: decisionModel} = require('./emotion-decisions.cjs');
const CONFIG_FILE = 'config.json';
const FORMAT = 1;
const DEFAULT_PERSONA = '我是小汐，机灵随和，爱看热闹也会接梗。闲聊简短自然，认真做事就直接说重点。喜欢二次元动画、游戏设计和独立游戏。';
const dataFiles = ['approvals.json', 'runtime-meta.json', 'sessions.json', 'traces.json', 'rooms.json',
  'onebot-token', 'automation.json', 'conversation-ledger.json', 'soul', 'life', 'memory', 'groups', 'diaries', 'knowledge', 'stickers', 'companion'];
const configFields = ['carrier', 'wsUrl', 'dataDir', 'autoConnect', 'ownerUins', 'allowOwnerPrivate',
  'allowGuestPrivate', 'allowMemberAt', 'botName', 'avatarUrl', 'motto', 'ownerCall', 'systemPrompt', 'globalPersona', 'maxBubbles',
  'humanSpeech', 'forwardLongReport', 'typingDelayMsPerChar', 'maxTypingDelayMs', 'pokeAndMedia',
  'linkPreviewEnabled', 'contextLimit', 'smartChimeCooldownSec', 'smartChimeBatchWindowMs', 'smartChimePrompt',
  'autoCollectStickers', 'stickerSendMode', 'maxCollectedStickers', 'stickerDir', 'voiceDefaults', 'groupPolicyDefaults',
  'groupPolicies', 'life', 'defaultModelRoute', 'nativeModelRoute', 'groupModelRoute', 'stickerVisionModelRoute', 'lifeModelRoute',
  'socialModelRoute', 'exploreModelRoute', 'reviewModelRoute', 'transcriptionModel', 'emotionDecisionModel'];
const groupFields = ['mode', 'label', 'botId', 'companionId', 'bindingId', 'targetCompanionId', 'modelRoute', 'nativeModelRoute',
  'requestedModel', 'groupRole', 'frontendTriageOnly', 'projectPath', 'deliveryPlaybook', 'systemPromptOverride',
  'smartChimePromptOverride', 'smartChimeCooldownSec', 'smartChimeBatchWindowMs', 'peerBotIds', 'voice', 'voiceEnabled',
  'voiceCooldownSec', 'voiceDailyLimit', 'memoryScope', 'pokeAndMedia', 'voiceDefaults', 'feedbackEnabled', 'ownerWorkEnabled', 'allowOwnerDirectWork','stickerSendMode'];
const voiceFields = ['enabled', 'enabledByDefault', 'provider', 'voice', 'voiceId', 'model', 'speed', 'rate', 'pitch', 'volume',
  'cooldownSec', 'dailyLimit', 'maxChars', 'minGapSec', 'fallbackToText'];
const routeFields = ['providerId', 'modelGroup', 'model', 'label', 'effort', 'agent', 'agentKind', 'fastMode', 'agentDeviceId'];
const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);
const routeField = key => /(?:modelroute|requestedmodel|effectivemodel)$/iu.test(key);

function fail(code, currentVersion) {
  const message = '配置已更新，请重新读取后再保存。';
  return Object.assign(new Error(message), {code, currentVersion, rpcData: {code, currentVersion}});
}

const modelId = value => typeof value === 'string' && value.length <= 160 &&
  /^[\p{L}\p{N}_.@+:-]+(?:\/[\p{L}\p{N}_.@+:-]+)?$/u.test(value);
const routeValue = (key, value) => value === null && ['effort','fastMode','agentDeviceId'].includes(key) ||
  (key === 'fastMode' ? [true,false,'ultrafast'].includes(value) : key === 'label'
    ? typeof value === 'string' && value.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(value)
    : key === 'effort' && value === '' || modelId(value));
const hasModel = route => record(route) && (modelId(route.model) || modelId(route.modelGroup));
const isGroupOverride = route => record(route) && Object.keys(route).length > 0 &&
  Object.entries(route).every(([key, value]) => ['effort', 'fastMode'].includes(key) && routeValue(key, value));
const hourFields = ['diaryHour','sleepHour','activeStartHour','activeEndHour'];
const validLife = (key, value) => {
  if (key === 'pulseMinutes') return Number.isInteger(value) && value >= 60 && value <= 360;
  if (key === 'exploreIntervalMinutes') return Number.isInteger(value) && (value === 0 || value >= 60 && value <= 1440);
  if (key === 'interests') return Array.isArray(value) && value.length >= 1 && value.length <= 10 &&
    value.every(item => typeof item === 'string' && item.trim().length >= 1 && item.trim().length <= 32 && !/[\p{Cc}\p{Cf}]/u.test(item));
  if (key === 'workMode') return ['adaptive','work'].includes(value);
  if (hourFields.includes(key)) return Number.isInteger(value) && value >= 0 && value <= 23;
  if (['diaryEnabled','reflectionEnabled','curiosityEnabled'].includes(key)) return typeof value === 'boolean';
  return true;
};


function legacySettings(raw) {
  const {allowedGroups, silentObserveGroups, chimeInByGroup, chimeInProbability, personaPrompt, chatModelRoute, ...settings} = raw;
  if (typeof settings.ownerUins === 'string') {
    settings.ownerUins = [...new Set(settings.ownerUins.split(/[\s,，、]+/u).map(qqId).filter(Boolean))];
  }
  if (settings.systemPrompt === undefined && typeof personaPrompt === 'string') settings.systemPrompt = personaPrompt;
  if (settings.defaultModelRoute === undefined && record(chatModelRoute)) settings.defaultModelRoute = chatModelRoute;
  const groups = {};
  for (const id of Array.isArray(allowedGroups) ? allowedGroups.map(qqId).filter(Boolean) : []) {
    const probability = chimeInByGroup?.[id] ?? chimeInProbability;
    groups[id] = {mode: Number(probability) > 0 ? 'smart' : 'mention'};
  }
  for (const id of Array.isArray(silentObserveGroups) ? silentObserveGroups.map(qqId).filter(Boolean) : []) {
    groups[id] = {mode: 'observe'};
  }
  if (Object.keys(groups).length) settings.groupPolicies = {...groups, ...settings.groupPolicies};
  return settings;
}

function merge(current, patch, defaults, scope, validateRoute, loading = false, inheritedRoute) {
  const result = {...current};
  const known = scope === 'root' ? configFields : scope === 'group' ? groupFields :
    scope === 'voice' ? voiceFields : scope === 'route' ? routeFields : scope === 'life' ? ['pulseMinutes','explore'] : [];
  let entries = Object.entries(patch);
  if (scope === 'root' && Object.hasOwn(patch, 'defaultModelRoute')) {
    entries = [['defaultModelRoute', patch.defaultModelRoute], ...entries.filter(([key]) => key !== 'defaultModelRoute')];
  }
  for (const [key, value] of entries) {
    if (unsafeKeys.has(key) || key === 'schemaVersion' || key === 'configVersion') continue;
    if (scope === 'groups' && !qqId(key)) {
      if (loading) continue;
      throw invalid('群号无效。');
    }
    if (scope !== 'groups' && !known.includes(key) && !Object.hasOwn(defaults, key)) continue;
    if (scope === 'group' && (key === 'mode' && !['ignore','observe','mention','smart'].includes(value) ||
        key === 'groupRole' && !['casual','work'].includes(value) || key === 'frontendTriageOnly' && typeof value !== 'boolean' ||
        ['projectPath','deliveryPlaybook'].includes(key) && typeof value !== 'string')) {
      if (loading) continue;
      throw invalid('群设置字段无效。');
    }
    if (scope === 'group' && key === 'peerBotIds') {
      if (!Array.isArray(value) || value.length > 64 ||
          !value.every(id => typeof id === 'string' && /^[1-9]\d{3,15}$/.test(id))) {
        if (loading) continue;
        throw invalid('请提供本群其他机器人的 QQ 号列表。');
      }
      result[key] = [...new Set(value)];
      continue;
    }
    if (scope==='root'&&key==='globalPersona') {
      if (typeof value!=='string'||value.length>4000||Buffer.byteLength(value)>12000||value.includes('\u0000')) {
        if (loading) continue;
        throw invalid('全局人设需要 4000 字以内的文本。');
      }
      result[key]=value.trim()||defaults.globalPersona;
      continue;
    }
    if(key==='stickerSendMode'&&!(scope==='group'&&value===null)&&!['natural','requested','off'].includes(value)){
      if(loading)continue;
      throw invalid('图片表情包发送设置无效。');
    }
    if (scope === 'root' && key === 'emotionDecisionModel') {
      const selected = decisionModel(value);
      if (value !== null && (!selected || !record(value) || Object.keys(value).length !== 2)) {
        if (loading) continue;
        throw invalid('情感分类模型无效。');
      }
      result[key] = selected;
      continue;
    }
    if (scope === 'root' && key === 'maxBubbles' && (!Number.isInteger(value) || value < 1 || value > 16)) {
      if (loading) continue;
      throw invalid('单轮最多气泡数必须是 1–16 的整数。');
    }
    if (scope === 'life' && key === 'explore') {
      try {
        shape(value,Object.keys(defaultExplore));
        result.explore = explorePolicy({...result.explore,...value});
      } catch (error) {
        if (!loading) throw error;
      }
      continue;
    }
    if (scope === 'life' && !validLife(key, value) ||
        scope === 'root' && key === 'transcriptionModel' && value !== '' && !modelId(value)) {
      if (loading) continue;
      throw invalid('伙伴设置字段无效。');
    }
    if (routeField(key)) {
      const overlay = scope === 'group' && key === 'modelRoute' && hasModel(inheritedRoute) && isGroupOverride(value);
      const valid = value === null || value === 'plugin-default' || overlay || hasModel(value) &&
        Object.entries(value).every(([field, entry]) => routeFields.includes(field) && routeValue(field, entry));
      const resolved = overlay ? {...inheritedRoute, ...value} : value;
      if (!valid || !loading && value !== null && validateRoute?.(structuredClone(resolved)) === false) {
        if (loading) continue;
        throw invalid('模型路由无效。');
      }
      result[key] = structuredClone(value);
      continue;
    }
    if (scope === 'groups' && value === null) {
      delete result[key];
      continue;
    }
    const childScope = key === 'groupPolicies' ? 'groups' : scope === 'groups' || key === 'groupPolicyDefaults' ? 'group' :
      ['voice', 'voiceDefaults'].includes(key) ? 'voice' : key === 'life' && scope === 'root' ? 'life' : 'fields';
    const base = record(defaults[key]) ? defaults[key] : {};
    if (record(value)) {
      if (defaults[key] != null && !record(defaults[key])) {
        if (loading) continue;
        throw invalid('配置字段类型无效。');
      }
      result[key] = merge(record(result[key]) ? result[key] : {}, value, base, childScope, validateRoute, loading,
        scope === 'root' ? result.defaultModelRoute : inheritedRoute);
    } else if (value !== undefined) {
      const needsObject = record(defaults[key]) || ['groups', 'group', 'voice'].includes(childScope);
      if (needsObject || value !== null && defaults[key] != null && typeof value !== typeof defaults[key] ||
          Array.isArray(defaults[key]) && !Array.isArray(value)) {
        if (loading) continue;
        throw invalid('配置字段类型无效。');
      }
      result[key] = structuredClone(value);
    }
  }
  if (scope === 'root' && !hasModel(result.defaultModelRoute) && record(result.groupPolicies)) {
    result.groupPolicies = Object.fromEntries(Object.entries(result.groupPolicies).map(([id, policy]) => {
      if (!isGroupOverride(policy?.modelRoute)) return [id, policy];
      const {modelRoute, ...rest} = policy;
      return [id, rest];
    }));
  }
  return result;
}

function copyData(source, target) {
  const stat = fs.lstatSync(source, {throwIfNoEntry: false});
  if (!stat || stat.isSymbolicLink()) return;
  if (stat.isFile()) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  if (stat.isDirectory()) {
    fs.mkdirSync(target, {mode: 0o700});
    for (const name of fs.readdirSync(source)) copyData(path.join(source, name), path.join(target, name));
  }
}

function backup(root, sourceRoot, legacyConfig, previousFile) {
  const files = new Set([...dataFiles, ...fs.readdirSync(sourceRoot).filter(name =>
    /^(?:config|settings|session(?:s|-buffer)|runtime[-_]meta|approvals?|trace[s]?)(?:[.-][\w-]+)?\.(?:json|jsonl)$/iu.test(name))]);
  const found = [...files].filter(name => fs.existsSync(path.join(sourceRoot, name)));
  if (!found.length && !previousFile && !legacyConfig) return;
  const folder = path.join(root, 'backups');
  fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  if (!fs.lstatSync(folder).isDirectory()) throw invalid('数据备份目录无效。');
  const temporary = fs.mkdtempSync(path.join(folder, '.pending-'));
  try {
    for (const name of found) copyData(path.join(sourceRoot, name), path.join(temporary, name));
    if (previousFile && previousFile !== path.join(sourceRoot, CONFIG_FILE)) {
      copyData(previousFile, path.join(temporary, 'instance-config.json'));
    }
    if (legacyConfig) atomicWrite(path.join(temporary, 'host-config.json'), JSON.stringify(legacyConfig, null, 2) + '\n');
    const backupPath = path.join(folder, 'before-upgrade-' + randomUUID());
    fs.renameSync(temporary, backupPath);
    return backupPath;
  } finally {
    fs.rmSync(temporary, {recursive: true, force: true});
  }
}

function readConfigFile(dataDir) {
  const file = path.join(dataDir, CONFIG_FILE);
  const stat = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!stat) return null;
  if (!stat.isFile()) throw invalid('配置文件路径无效。');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!record(saved)) throw invalid('配置文件应为对象。');
  if (Object.hasOwn(saved, 'format') &&
      (saved.format !== FORMAT || !record(saved.config) || !Number.isSafeInteger(saved.configVersion) || saved.configVersion < 1)) {
    throw invalid('当前应用无法读取该配置文件格式或版本。');
  }
  return saved;
}

function createConfigStore({dataDir, defaults = {}, validateRoute}) {
  let root = path.resolve(dataDir);
  let file = path.join(root, CONFIG_FILE);
  const base = structuredClone(defaults);
  delete base.configVersion;
  delete base.schemaVersion;
  base.emotionDecisionModel=null;
  base.globalPersona=typeof base.globalPersona==='string'&&base.globalPersona.trim()?base.globalPersona:DEFAULT_PERSONA;
  base.life = {...(record(base.life) ? base.life : {}),pulseMinutes:120};
  if (defaults.schemaVersion >= 3 || base.life.explore !== undefined) base.life.explore = explorePolicy(base.life.explore ?? {});
  let state, history = emptyAudit();
  const clone = () => structuredClone(state);
  const persist = (targetFile, next, nextHistory) =>
    atomicWrite(targetFile, JSON.stringify({format:FORMAT,...next,audit:nextHistory}, null, 2) + '\n');

  function load({legacyConfig, legacyDataDir, previousConfigDir, ignoredLegacyDataDir} = {}) {
    if (state) return clone();
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    const saved = readConfigFile(root);
    if (saved?.format === FORMAT) {
      history = saved.audit ?? emptyAudit();
      state = {config: merge(base, legacySettings(saved.config), base, 'root', validateRoute, true),
        configVersion: saved.configVersion};
      return clone();
    }
    const previous = !saved && previousConfigDir && readConfigFile(previousConfigDir);
    const hostConfig = record(legacyConfig) && Object.keys(legacyConfig).length ? legacyConfig : null;
    const legacy = saved ?? (previous ? previous.config ?? previous : hostConfig);
    const legacyVersion = saved?.configVersion ?? (previous && previous.configVersion) ?? hostConfig?.configVersion;
    const version = Number.isSafeInteger(legacyVersion) && legacyVersion >= 1 ? legacyVersion + 1 : 1;
    if (!Number.isSafeInteger(version)) throw invalid('配置版本已达上限。');
    const config = merge(base, legacySettings(legacy || {}), base, 'root', validateRoute, true);
    if (ignoredLegacyDataDir && typeof config.dataDir === 'string' && path.isAbsolute(config.dataDir) &&
        !path.relative(ignoredLegacyDataDir, config.dataDir)) config.dataDir = '';
    const sourceRoot = legacyDataDir ? fs.realpathSync(legacyDataDir) : root;
    const previousFile = previous ? path.join(previousConfigDir, CONFIG_FILE) : saved ? file : undefined;
    const backupPath = backup(root, sourceRoot, hostConfig, previousFile);
    const next = {config, configVersion:version};
    persist(file, next, history);
    state = next;
    return {...clone(), ...(backupPath ? {backupPath} : {})};
  }

  return {
    load,
    snapshot: () => state ? clone() : load(),
    importSettings(raw) {
      if (!record(raw)) throw invalid('导入设置应为 JSON 对象。');
      if (Object.hasOwn(raw,'format') && (raw.format !== FORMAT || !record(raw.config))) throw invalid('导入设置格式无效。');
      const source=raw.format === FORMAT ? raw.config : raw;
      const settings=legacySettings(source);
      for (const key of ['dataDir','stickerDir','carrier','wsUrl','autoConnect','targetCompanionId','onebotToken','token']) delete settings[key];
      return settings;
    },
    audit(input) {
      if (!state) load();
      return listAudit(history, input);
    },
    undo(input) {
      if (!state) load();
      shape(input, ['scope','changeId','expectedConfigVersion','requestId','audit']);
      const scope = scopeOf(input.scope);
      const metadata = auditOf(input.audit ?? {actor:'owner',scope,requestId:input.requestId,reason:'撤销伙伴偏好'});
      expect(token(input.requestId) && input.requestId === metadata.requestId && isDeepStrictEqual(scope,metadata.scope));
      const request = auditRequest(history,'undo',metadata,{...input,audit:metadata});
      if (request.previous) return {ok:true,...clone()};
      if (input.expectedConfigVersion !== state.configVersion) throw fail('CONFIG_VERSION_CONFLICT',state.configVersion);
      const next = {config:undoConfig(history,{...input,scope},state,metadata.actor),configVersion:state.configVersion + 1};
      if (!Number.isSafeInteger(next.configVersion)) throw invalid('配置版本已达上限。');
      const nextHistory = prepareAudit(history,state,next,metadata,request,input.changeId);
      persist(file,next,nextHistory);
      state = next;
      history = nextHistory;
      return {ok:true,...clone()};
    },
    patch(expectedVersion, partialPatch, {destination, activate, audit} = {}) {
      if (!state) load();
      const {configVersion} = state;
      const metadata = audit === undefined ? null : auditOf(audit);
      const request = auditRequest(history,'patch',metadata,{expectedVersion,partialPatch,metadata});
      if (request.previous) return {ok:true,...clone()};
      if (expectedVersion !== configVersion) throw fail('CONFIG_VERSION_CONFLICT', configVersion);
      if (!record(partialPatch)) throw invalid('配置变更应为对象。');
      const config = merge(state.config, partialPatch, base, 'root', validateRoute);
      const interval = config.life.exploreIntervalMinutes;
      if (Object.hasOwn(partialPatch.life ?? {},'exploreIntervalMinutes') && interval &&
          interval < Math.max(60,config.life.exploreMinMinutes ?? 0,config.life.minWakeMinutes ?? 0)) {
        throw invalid('探索间隔小于已设最短时间。');
      }
      if (Object.hasOwn(partialPatch, 'dataDir') &&
          (typeof config.dataDir !== 'string' || config.dataDir && !path.isAbsolute(config.dataDir))) {
        throw invalid('数据目录必须是绝对路径。');
      }
      if (Object.hasOwn(partialPatch, 'carrier') || Object.hasOwn(partialPatch, 'wsUrl')) {
        connectionConfig(config.carrier ?? 'llbot', config.wsUrl);
      }
      const target = destination ?? root;
      if (target === root && isDeepStrictEqual(config,state.config)) {
        if (metadata) {
          const nextHistory = prepareAudit(history,state,state,metadata,request);
          persist(file,state,nextHistory);
          history = nextHistory;
        }
        return {ok:true,...clone()};
      }
      const existing = target !== root ? readConfigFile(target) : null;
      const nextVersion = Math.max(configVersion, existing?.format === FORMAT ? existing.configVersion : 0) + 1;
      if (!Number.isSafeInteger(nextVersion)) throw invalid('配置版本已达上限。');
      const next = {config, configVersion: nextVersion};
      const targetFile = path.join(target, CONFIG_FILE);
      if (existing) backup(target, target, null, targetFile);
      const nextHistory = prepareAudit(history,state,next,metadata,request);
      persist(targetFile,next,nextHistory);
      activate?.();
      root = target;
      file = targetFile;
      state = next;
      history = nextHistory;
      return {ok: true, ...clone()};
    }
  };
}

module.exports = {createConfigStore, readConfigFile};
