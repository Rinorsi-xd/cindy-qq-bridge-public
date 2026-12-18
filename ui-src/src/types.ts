export type GroupPolicyMode = 'ignore' | 'observe' | 'mention' | 'smart';
export type CarrierType = 'llbot' | 'lagrange' | 'external';
export type VisibilityScope = 'private' | 'group' | 'public' | 'legacy_unscoped';
export type TicketStatus =
  | 'review_pending'
  | 'pending_review'
  | 'approved'
  | 'in_progress'
  | 'verified'
  | 'delivered'
  | 'dismissed'
  | 'failed';

export interface ModelRoute {
  providerId?: string;
  agentKind?: string;
  model?: string;
  modelGroup?: string;
  agent?: string;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
  label?: string;
}

export interface GroupVoiceConfig {
  enabled: boolean;
  maxChars?: number;
  dailyLimit?: number;
  cooldownSec?: number;
}

export interface GroupPolicy {
  mode: GroupPolicyMode;
  label?: string;
  targetCompanionId?: string;
  modelRoute?: ModelRoute | null;
  systemPromptOverride?: string;
  smartChimeCooldownSec?: number | null;
  voice?: GroupVoiceConfig;
  memoryScope?: 'group' | 'group_and_public';
  pokeAndMedia?: boolean;
  stickerSendMode?: 'natural' | 'requested' | 'off' | null;
}

export interface ExploreConfig {
  enabled: boolean;
  dailyQueries: number;
  dailyCostMicros: number;
  currency: string;
  allowedHosts: string[];
  maxPagesPerQuery: number;
}

export interface LifeConfig {
  explore?: ExploreConfig;
  enabled: boolean;
  pulseMinutes?: number;
  interests?: string[];
  workMode?: 'adaptive' | 'work';
  reflectionEnabled?: boolean;
  curiosityEnabled?: boolean;
  exploreIntervalMinutes?: number;
  exploreMinMinutes?: number;
  minWakeMinutes?: number;
  forageEnabled?: boolean;
  sleepConsolidationEnabled?: boolean;
  sleepHour?: number;
  activeStartHour: number;
  activeEndHour: number;
  diaryEnabled: boolean;
  diaryHour: number;
  proactiveDmEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  dailyProactiveLimit: number;
  proactiveMinGapMinutes: number;
  proactiveGroupEnabled?: boolean;
  proactiveGroupCooldownMinutes?: number;
  proactiveGroupDailyLimit?: number;
}

export interface VoiceDefaults {
  enabledByDefault: boolean;
  maxChars: number;
  dailyLimit: number;
  cooldownSec: number;
}

export interface AppConfig {
  defaultModelRoute?: ModelRoute | null;
  socialModelRoute?: ModelRoute | null;
  emotionDecisionModel?: EmotionDecisionModel | null;
  lifeModelRoute?: ModelRoute | null;
  exploreModelRoute?: ModelRoute | null;
  reviewModelRoute?: ModelRoute | null;
  stickerVisionModelRoute?: ModelRoute | null;
  transcriptionModel?: string;
  privateVoiceEnabled?: boolean;
  carrier: CarrierType;
  wsUrl: string;
  dataDir?: string;
  autoConnect: boolean;
  ownerUins: string[];
  allowOwnerPrivate: boolean;
  allowGuestPrivate: boolean;
  allowMemberAt: boolean;
  botName: string;
  avatarUrl?: string;
  motto?: string;
  ownerCall: string;
  systemPrompt: string;
  globalPersona?: string;
  maxBubbles: number;
  pokeAndMedia: boolean;
  linkPreviewEnabled: boolean;
  contextLimit: number;
  smartChimeCooldownSec: number;
  smartChimeBatchWindowMs: number;
  autoCollectStickers: boolean;
  stickerSendMode?: 'natural' | 'requested' | 'off';
  forwardLongReport?: boolean;
  maxCollectedStickers: number;
  voiceDefaults?: VoiceDefaults;
  groupPolicies: Record<string, GroupPolicy>;
  life: LifeConfig;
}

export interface NativeBindingView {
  id: string;
  botId: string;
  botName: string;
  ownerPaired: boolean;
  allowGroupPluginTools: boolean;
  status: 'idle' | 'connecting' | 'connected' | 'offline' | 'error';
  detail?: string;
}

export interface NativeLaneView {
  botId: string;
  routeKey: string;
  sessionId: string;
  title: string;
  target: 'channel' | 'canonical';
  chatType: 'direct' | 'group';
  isOwnerLane: boolean;
  revision: number;
  requestedModel?: ModelRoute | null;
  effectiveModel?: ModelRoute | null;
  lastActiveAt?: number;
}

export interface RuntimeStatus {
  connected: boolean;
  loggedIn: boolean;
  running: boolean;
  llbotDetected?: boolean;
  carrier: CarrierType;
  selfId?: string | null;
  selfName?: string | null;
  nickname?: string | null;
  wsUrl?: string;
  dataDir?: string;
  tokenConfigured?: boolean;
  statusMessage?: string | null;
  lastError?: string | null;
  startedAt?: number | null;
  companionImSupported?: boolean;
  remoteRoutes?: boolean;
  activeBindingCount?: number;
  canReply?: boolean;
  blockReason?: string | null;
}

export interface TokenStatus {
  configured: boolean;
  source: 'dedicated' | 'legacy' | 'none';
  length: number;
  dataDir?: string;
}

export interface GroupWorkState {
  summary?: string;
  openItems?: Array<{ id?: string; title: string; status?: string; updatedAt?: number }>;
  recentConclusions?: Array<{ id?: string; text: string; deliveredAt?: number }>;
  updatedAt?: number;
}

export interface GroupInfo {
  groupId: string;
  groupName: string;
  memberCount?: number | null;
  policy?: GroupPolicy;
  lane?: NativeLaneView | null;
  workState?: GroupWorkState | null;
  todayMessages?: number;
  lastActiveAt?: number | null;
  canReply?: boolean;
  blockReason?: string | null;
}

export interface TicketItem {
  imageReview?: {id:string;expiresAt:number;count:number;delivery?:Array<'pending'|'accepted'|'not_sent'|'unknown'>};
  jobStatus?: string;
  deliveryState?: 'not_sent' | 'unknown' | 'accepted';
  deliveryPending?: boolean;
  publishedAt?: number;
  reviewMethod?: string;
  id: string;
  groupId: string;
  groupName: string;
  requesterId: string;
  requesterName: string;
  requesterIsOwner: boolean;
  sourceMessageId: string;
  summary: string;
  detail?: string;
  sources?: Array<{messageId:string;text:string}>;
  status: TicketStatus;
  publicConclusion?: string;
  deliveredAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalItem {
  id: string;
  roomKey: string;
  groupId?: string;
  groupName?: string;
  requesterId: string;
  requesterName?: string;
  summary: string;
  reason?: string;
  createdAt: number;
}

export interface StickerItem {
  id: string;
  caption?: string;
  moods?: string[];
  usageHint?: string;
  status?: 'pending' | 'tagged' | 'ready' | 'failed';
  createdAt?: number;
  previewUrl?: string;
}

export interface StickerStats {
  total: number;
  tagged: number;
  pending: number;
}

export interface AffectState {
  mood: number;
  energy: number;
  patience: number;
  missingOwner: number;
  socialUrge: number;
}

export interface LifeArc {
  id: string;
  title: string;
  category: 'book' | 'game' | 'outing' | 'hobby' | 'group_plan' | 'thought';
  status: 'active' | 'paused' | 'completed';
  progress?: string;
  feeling?: string;
  shareableInGroup?: boolean;
  updatedAt?: number;
}

export interface PublicEventItem {
  id: string;
  groupId?: string;
  groupName?: string;
  title?: string;
  summary: string;
  source?: string;
  at: number;
}

export interface MemberRelationship {
  score: number;
  level: string;
  count: number;
  dates: number;
  interaction: number;
  continuity: number;
  trust: number;
  facts: {address?: string; likes?: string[]; boundaries?: string[]; jokes?: string[]};
}

export interface MemoryTimelineItem {
  revision?: number;
  id: string;
  kind: 'event' | 'memory' | 'arc' | 'diary' | 'member' | 'impression';
  title: string;
  content: string;
  sourceLabel: string;
  sourceGroupId?: string | null;
  visibility: VisibilityScope;
  weight?: number;
  at: number;
  editable?: boolean;
  forgettable?: boolean;
  eventKind?: string;
  interactionCount?: number;
  pairedCount?: number;
  relationship?: MemberRelationship;
  sourceIds?: string[];
  organized?: { id: string; roomKey: string; kind: 'memories' | 'experiences'; updatedAt: number };
}

export interface OrganizedRecord {
  id: string;
  content: string;
  updatedAt: number;
  visibility: 'group' | 'private';
  sourceCount: number;
  category?:'daily'|'shared'|'work';
  edited?: boolean;
}

export interface PrivateCare {
  id: string;
  revision: number;
  topic: string;
  dueAt: number;
  state: 'open' | 'reserved' | 'sent' | 'paused' | 'resolved' | 'expired';
  attempts: number;
  eligible?: boolean;
}

export interface OrganizedLife {
  rooms: [string, { memories: OrganizedRecord[]; experiences: OrganizedRecord[]; care: PrivateCare[]; impressions?: MemoryTimelineItem[] }][];
}

export interface LifeSnapshot {
  judgmentModel?: string;
  feedUrls?: string[];
  affect?: AffectState;
  innerMonologue?: string;
  lastHeartbeatAt?: number | null;
  nextHeartbeatAt?: number | null;
  arcs?: LifeArc[];
  recentPublicEvents?: PublicEventItem[];
  organization?: { state: 'pending' | 'ready' | 'failed' | 'disabled'; lastAt?: number };
  backoffStatus?: {
    pausedSessions?: number;
    summary?: string;
  };
}

export interface LatencySegmentStats {
  p50: number | null;
  p95: number | null;
  samples: number;
}

export interface LatencyMetrics {
  inbound: LatencySegmentStats;
  preprocess: LatencySegmentStats;
  queue: LatencySegmentStats;
  inference: LatencySegmentStats;
  fetch: LatencySegmentStats;
  deliver: LatencySegmentStats;
}

export interface TraceItem {
  turn?: string;
  status?: string;
  decisionEvidence?: {purpose:string;verdict:string|null;adopted:'used'|'blocked'|'fallback';
    source:'decision'|'fallback';mode:string;result:string;receipt?:{model:string|null;providerId:string|null}};
  elapsed?: number;
  attempts?: number;
  pages?: number;
  persona?: {configured:boolean;length:number;version?:number|null};
  id?: string;
  at?: number;
  timestamp?: number;
  groupId?: string;
  stage: string;
  decision: string;
  message?: string;
  summary?: string;
  reason?: string;
  error?: {message:string;frames:string[];requestBytes:number|null;requestLimit:number|null};
  timing?: {judgment:number|null;generation:number|null;fetch?:number|null;delivery:number|null};
}

export type RoutePurpose = 'canonical' | 'group' | 'judge' | 'vision' | 'transcription' | 'life' | 'explore' | 'review';

export interface RouteObservation {
  id: string;
  purpose: RoutePurpose;
  at: number;
  requested: ModelRoute | string | null;
  actual: {providerId: string | null; model: string | null; agentKind?: string};
  verification: 'matched' | 'mismatch' | 'unverified';
  status: 'ok' | 'timeout' | 'error' | 'unsupported' | 'unverified' | 'degraded';
  latencyMs: number;
  fallbackReason: string | null;
  source?: 'run' | 'response' | 'none';
  stages?: Partial<Record<'inbound'|'queue'|'judgment'|'context'|'generation'|'fetch'|'delivery',number|null>>;
}

export interface PreferenceChange {
  id: string;
  actor: 'owner' | 'companion' | 'scheduler';
  at: number;
  fromVersion: number;
  toVersion: number;
  keys: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  reason: string;
  undoOf?: string;
}

export interface SegmentEvidence {
  id: string;
  sourceHash: string;
  fromMs: number;
  toMs: number;
  frameMs: number[];
  transcript?: string;
  summary: string;
  confidence: number;
  missing: string[];
}

export interface PageEvidence {
  page: number;
  sourceHash: string;
  text: string;
  confidence: number;
  boxes: Array<{x:number; y:number; w:number; h:number}>;
  missing: string[];
}

export type MediaEvidencePage = Page<SegmentEvidence | PageEvidence> & {
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'expired';
  reason?: string | null;
  coverage?: {durationMs?:number; coveredMs?:number; processedPages?:number; sourcePages?:number|null} | null;
};

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export type IntegrationName = 'harness' | 'creative' | 'media' | 'search' | 'schedule' | 'orca' | 'evolution';
export type Availability = {available:boolean;state?:'supported'|'pending_real_host'|'unavailable'|'needs_config';reason?:string;
  verifiedAt?:number;verification?:'send_only'|'round_trip'|'business';scope?:string;canVerify?:boolean;verificationState?:'unknown'};

export type EmotionDecisionModel = {model:string;providerId:string};
export type DecisionDirectory = {status:string;items:Array<EmotionDecisionModel & {
  name:string;mode:'native'|'llm_simulated'|'unknown';
}>};
export type EmotionClassification = {status:string;outcomeUnknown?:boolean;receipt?:{model:string|null;providerId:string|null}};

export interface CompanionSnapshot {
  revision: number;
  capabilities?: Record<string, Availability>;
  integrations?: Partial<Record<IntegrationName,Availability>>;
  routes?: Partial<Record<RoutePurpose, RouteObservation>>;
  emotionClassification?: EmotionClassification | null;
  pendingJobs?: number;
  nextPulseAt?: number | null;
  lastReviewDay?: string | null;
  nextReviewAt?: number | null;
}

export interface AppSnapshot {
  revision: number;
  configVersion: number;
  config: AppConfig;
  runtime: RuntimeStatus;
  nativeBindings: NativeBindingView[];
  lanes: NativeLaneView[];
  groups: GroupInfo[];
  tickets: TicketItem[];
  pendingApprovals: ApprovalItem[];
  stickerStats: StickerStats;
  life?: LifeSnapshot;
  companion?: CompanionSnapshot;
  integrations?: Partial<Record<IntegrationName,Availability>>;
  metrics?: {
    mention?: LatencyMetrics;
    smart?: LatencyMetrics;
    voice?: LatencyMetrics;
  };
}

export type NavTab = 'today' | 'groups' | 'stickers' | 'memory' | 'companion' | 'capabilities' | 'traces' | 'settings';
