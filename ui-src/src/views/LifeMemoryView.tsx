import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Edit3,
  Heart,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import type { AppSnapshot, LifeArc, MemberRelationship, MemoryTimelineItem, OrganizedLife, PrivateCare, VisibilityScope } from '../types';
import { rpc } from '../lib/bridge';
import { formatRelativeTime, VISIBILITY_META } from '../lib/format';
import { EmptyState, MacButton, MacSegmented, MacSheet, MacSwitch, Pill, QqAvatar, SectionTitle } from '../components/ui';

type ViewMode = 'overview' | 'people' | 'docs' | 'arcs';

interface LifeMemoryViewProps {
  snap: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'ok' | 'err') => void;
}

function normalizeWeight(w?: number): number | null {
  if (typeof w !== 'number' || Number.isNaN(w)) return null;
  const pct = w <= 1 && w >= 0 ? Math.round(w * 100) : Math.round(w);
  return Math.max(0, Math.min(100, pct));
}

function isMemberItem(item: MemoryTimelineItem): boolean {
  return item.kind === 'member' || item.kind === 'impression' || item.id.startsWith('member:');
}

function isMeaningfulPerson(item: MemoryTimelineItem): boolean {
  if (item.relationship) return true;
  const title = (item.title || '').trim();
  const content = (item.content || '').trim();
  if (!content || content === title) return false;
  return true;
}

function Affinity({ bond, details = false }: { bond: MemberRelationship; details?: boolean }) {
  const {score, level, facts} = bond;
  const accent = score >= 54 ? 'var(--c-pink, #c5547c)' : 'var(--c-blue)';
  const groups: [string, string[]][] = [
    ['称呼', facts.address ? [facts.address] : []], ['喜欢', facts.likes ?? []],
    ['边界', facts.boundaries ?? []], ['共同梗', facts.jokes ?? []],
  ];
  const totals: [string, number][] = [
    ['初始', 30], ['双向互动', bond.interaction], ['跨天交流', bond.continuity], ['相处感受', bond.trust],
  ];
  return <div className="flex flex-col gap-2 min-w-0">
    <div className="flex items-center gap-1.5 text-[12px]">
      <Heart aria-hidden="true" className="w-3.5 h-3.5" style={{color:accent}} fill={score >= 54 ? 'currentColor' : 'none'}/>
      <span className="font-medium">{level}</span>
      <span className="ml-auto tabular-nums text-[var(--c-ink-2)]">好感度 <strong className="text-[var(--c-ink)]">{score}</strong> / 100</span>
    </div>
    <div role="meter" aria-label="本群好感度" aria-valuenow={score} aria-valuemin={0} aria-valuemax={100}
      className="rounded-full h-1.5 overflow-hidden" style={{background:'var(--c-subtle)'}}>
      <div className="h-full rounded-full" style={{width:score+'%',background:accent}}/>
    </div>
    {details && <>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-1">
        {totals.map(([label, n])=><div key={label} className="rounded-xl px-3 py-2" style={{background:'var(--c-subtle)'}}>
          <div className="text-[11px] text-[var(--c-ink-2)]">{label}</div>
          <div className="font-semibold text-[16px] tabular-nums">{label!=='初始'&&n>0?'+':''}{n}</div>
        </div>)}
      </div>
      <p className="text-[12px] text-[var(--c-ink-2)] leading-relaxed m-0">
        计分记录覆盖 {bond.dates} 天，共 {bond.count} 次双向互动。每天最多计 3 次，相同内容不重复计分。前 3 次每次加 12 分。分数仅在本机显示。
      </p>
      <div className="mt-2 font-semibold text-[13px]">在这个群记住的事</div>
      {groups.every(([,v])=>!v.length) && <div className="text-[12px] text-[var(--c-ink-2)]">还没有明确偏好。群友可以说「以后叫我阿北」或「我喜欢独立游戏」。</div>}
      {groups.filter(([,v])=>v.length>0).map(([label, entries])=>
        <div className="flex items-start gap-2 text-[12px]" key={label}>
          <span className="shrink-0 w-12 py-1 text-[var(--c-ink-2)]">{label}</span>
          <div className="flex flex-wrap gap-1.5 min-w-0">{entries.map(v=>
            <span key={v} className="rounded-lg px-2.5 py-1 break-words max-w-full" style={{background:'var(--c-subtle)'}}>{v}</span>)}</div>
        </div>)}
      <div className="mt-2 font-semibold text-[13px]">近期互动</div>
    </>}
  </div>;
}

export function LifeMemoryView({ snap, onRefresh, onToast }: LifeMemoryViewProps) {
  const [mode, setMode] = useState<ViewMode>('overview');
  const [query, setQuery] = useState('');
  const [showUnfamiliar, setShowUnfamiliar] = useState(false);
  const [peoplePage, setPeoplePage] = useState(1);
  const [items, setItems] = useState<MemoryTimelineItem[]>([]);
  const [organized, setOrganized] = useState<OrganizedLife>({ rooms: [] });
  const [readFailed, setReadFailed] = useState(false);
  const readSerial = useRef(0);
  const [loading, setLoading] = useState(false);

  // Selected person or doc detail sheet
  const [inspecting, setInspecting] = useState<MemoryTimelineItem | null>(null);
  const [editing, setEditing] = useState<MemoryTimelineItem | null>(null);
  const [editContent, setEditContent] = useState('');
  const [editVisibility, setEditVisibility] = useState<VisibilityScope>('group');
  const [forgetting, setForgetting] = useState<MemoryTimelineItem | null>(null);

  // New arc sheet
  const [arcOpen, setArcOpen] = useState(false);
  const [arcTitle, setArcTitle] = useState('');
  const [arcProgress, setArcProgress] = useState('');
  const [arcFeeling, setArcFeeling] = useState('');
  const [arcShareable, setArcShareable] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const loadTimeline = async () => {
    const request = ++readSerial.current;
    setLoading(true);
    const [timeline, automatic] = await Promise.allSettled([
      rpc<{ items?: MemoryTimelineItem[] }>('memory.timeline', {
        filter: 'all',
        query: query.trim() || undefined,
        limit: 120,
      }),
      rpc<OrganizedLife>('life.organized'),
    ]);
    if (request !== readSerial.current) return;
    setItems(timeline.status === 'fulfilled' ? timeline.value?.items ?? [] : []);
    const life = automatic.status === 'fulfilled' && Array.isArray(automatic.value?.rooms) ? automatic.value : null;
    setOrganized(life ?? { rooms: [] });
    setReadFailed(timeline.status === 'rejected' || !life);
    setLoading(false);
  };

  useEffect(() => {
    const t = setTimeout(() => {
      void loadTimeline();
    }, 100);
    return () => clearTimeout(t);
  }, [query, snap.revision]);

  const { familiarPeople, unfamiliarCount, docAndDiaryItems, eventItems, experiences, followups } = useMemo(() => {
    const people: MemoryTimelineItem[] = [];
    const docs: MemoryTimelineItem[] = [];
    const events: MemoryTimelineItem[] = [];
    for (const item of items) {
      if (isMemberItem(item)) people.push(item);
      else if (item.kind === 'event') events.push(item);
      else docs.push(item);
    }
    const known = new Map(people.map(row=>[row.id,row]));
    for (const [roomKey,records] of organized.rooms) {
      for (const impression of records.impressions ?? []) {
        const group = snap.groups.find(g=>g.groupId===roomKey.slice(6));
        const sourceLabel = group?.groupName || '仅原群';
        const facts=impression.relationship?.facts ?? {};
        const searchable=[impression.title, impression.content, sourceLabel, impression.relationship?.level, ...Object.values(facts).flat()];
        if (query.trim() && !searchable.join(' ').toLowerCase().includes(query.trim().toLowerCase())) continue;
        known.set(impression.id,{...impression,sourceLabel});
      }
    }
    const sortedPeople=[...known.values()].sort((a,b)=>b.at-a.at);
    const meaningful = sortedPeople.filter(isMeaningfulPerson);
    const categories={daily:'日常趣事',shared:'共同经历',work:'工作成果'};
    const organizedItems = (kind: 'memories' | 'experiences') => organized.rooms.flatMap(([roomKey, records]) =>
      records[kind].filter(row => !query.trim() || row.content.toLowerCase().includes(query.trim().toLowerCase())).map((row): MemoryTimelineItem => ({
        id: roomKey + '/' + row.id,
        kind: kind === 'memories' ? 'memory' : 'event',
        title: kind === 'memories' ? row.content : row.category?categories[row.category]:'互动记录',
        content: row.content,
        sourceLabel: (row.visibility === 'group'
          ? '仅原群 · ' + (snap.groups.find(group=>group.groupId===roomKey.slice(6))?.groupName || '来源群')
          : '私密') + ' · ' + row.sourceCount + ' 条依据',
        visibility: row.visibility,
        at: row.updatedAt,
        editable: kind === 'memories',
        forgettable: true,
        organized: { id: row.id, kind, roomKey, updatedAt: row.updatedAt },
      }))).sort((a,b) => b.at - a.at);
    return {
      familiarPeople: showUnfamiliar ? sortedPeople : meaningful,
      unfamiliarCount: sortedPeople.length - meaningful.length,
      docAndDiaryItems: [...docs, ...organizedItems('memories').filter(row => !docs.some(doc => doc.visibility === row.visibility && doc.content === row.content))]
        .sort((a,b) => b.at - a.at),
      eventItems: events.filter(row=>row.eventKind==='work'),
      experiences: organizedItems('experiences'),
      followups: organized.rooms.flatMap(([roomKey, records]) => records.care.map(item => ({roomKey,item}))),
    };
  }, [items, organized, query, showUnfamiliar, snap.groups]);

  const PAGE_SIZE = 24;
  const visiblePeople = familiarPeople.slice(0, peoplePage * PAGE_SIZE);
  const arcs = snap.life?.arcs ?? [];
  const organization = snap.life?.organization;
  const statusText = readFailed ? '状态读取失败，刷新后重试。' : organization?.state === 'failed' ? '整理暂未完成，将自动重试。'
    : organization?.state === 'pending' ? '等待后台按配额整理。' : organization?.state === 'disabled' ? '自动整理已关闭。'
    : organization?.lastAt ? '最近整理 ' + formatRelativeTime(organization.lastAt) : '';
  const careLabels: Record<PrivateCare['state'],string> = {
    open:'待跟进', reserved:'等待发送结果', sent:'已发送', paused:'已暂停', resolved:'已结束', expired:'已过期',
  };
  async function stopCare(roomKey: string, item: PrivateCare, to: 'paused' | 'resolved') {
    setSubmitting(true);
    try {
      await rpc('life.care_stop',{roomKey,id:item.id,revision:item.revision,to});
      await loadTimeline();
      onToast(to === 'paused' ? '已暂停跟进' : '已结束跟进');
    } catch (err: any) {
      onToast(err?.message || '更新跟进失败', 'err');
    } finally { setSubmitting(false); }
  }

  const openCorrect = (item: MemoryTimelineItem) => {
    setInspecting(null);
    setEditing(item);
    setEditContent(item.content);
    setEditVisibility(item.visibility === 'legacy_unscoped' ? 'private' : item.visibility);
  };

  const submitCorrect = async () => {
    if (!editing || !editContent.trim()) return;
    setSubmitting(true);
    try {
      if (editing.organized) {
        const {updatedAt,...scope}=editing.organized;
        await rpc('life.organized_change',{...scope,expectedUpdatedAt:updatedAt,op:'correct',content:editContent.trim()});
      } else await rpc('memory.correct', {
        id: editing.id,
        ...(editing.revision!==undefined?{expectedRevision:editing.revision}:{}),
        kind: editing.kind,
        content: editContent.trim(),
        visibility: editVisibility,
      });
      setEditing(null);
      onToast('已更新该条印象与记忆');
      await loadTimeline();
    } catch (err: any) {
      onToast(err?.message || '纠正失败', 'err');
    } finally {
      setSubmitting(false);
    }
  };

  const confirmForget = async () => {
    if (!forgetting) return;
    setSubmitting(true);
    try {
      if (forgetting.organized) {
        const {updatedAt,...scope}=forgetting.organized;
        await rpc('life.organized_change',{...scope,expectedUpdatedAt:updatedAt,op:'forget'});
      } else await rpc('memory.forget', { id: forgetting.id, kind: forgetting.kind });
      setForgetting(null);
      setInspecting(null);
      onToast('已彻底遗忘并清理关联索引与摘要');
      await loadTimeline();
    } catch (err: any) {
      onToast(err?.message || '遗忘失败', 'err');
    } finally {
      setSubmitting(false);
    }
  };

  const saveNewArc = async () => {
    if (!arcTitle.trim()) return;
    setSubmitting(true);
    try {
      await rpc('life.upsert_arc', {
        item: {
          id: `arc_${Date.now().toString(36)}`,
          title: arcTitle.trim(),
          category: 'thought',
          status: 'active',
          progress: arcProgress.trim(),
          feeling: arcFeeling.trim(),
          shareableInGroup: arcShareable,
        } satisfies LifeArc,
      });
      setArcOpen(false);
      setArcTitle('');
      setArcProgress('');
      setArcFeeling('');
      setArcShareable(false);
      onToast('已记下一条跨天牵挂');
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || '保存牵挂失败', 'err');
    } finally {
      setSubmitting(false);
    }
  };

  const deleteArc = async (id: string) => {
    try {
      await rpc('life.delete_arc', { id });
      onToast('已移除该条牵挂');
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || '移除牵挂失败', 'err');
    }
  };

  return (
    <div className="animate-view flex flex-col gap-5 pb-10">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <MacSegmented<ViewMode>
          value={mode}
          options={[
            { value: 'overview', label: '总览' },
            { value: 'people', label: '熟人印象', count: familiarPeople.length },
            { value: 'docs', label: '档案与日记', count: docAndDiaryItems.length },
            { value: 'arcs', label: '跨天牵挂', count: arcs.filter((a) => a.status === 'active').length },
          ]}
          onChange={setMode}
        />

        <div className="flex items-center gap-2">
          <div className="relative w-[210px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--c-ink-3)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜熟人、记忆或经历"
              className="mac-input !pl-8 !py-1.5 !text-[12.5px] !rounded-[11px]"
            />
          </div>
          <MacButton variant="primary" size="sm" onClick={() => setArcOpen(true)}>
            <Plus className="h-3.5 w-3.5" /> 记牵挂
          </MacButton>
          <MacButton variant="ghost" size="sm" onClick={() => void loadTimeline()}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </MacButton>
        </div>
      </div>

      {/* 1. Core Memory Docs & Diaries (Clean 2-Column Compact Cards, Click to Read/Edit) */}
      {(mode === 'overview' || mode === 'docs') ? (
        <div>
          <SectionTitle
            title="长期记忆与日记档案"
            subtitle="精简卡片收纳，点击任意卡片展开全文、纠正口径或彻底遗忘"
          />
          {statusText ? <p className="text-[12px] text-[var(--c-ink-2)]" role="status">{statusText}</p> : null}
          {docAndDiaryItems.length === 0 ? (
            <div className="mac-card">
              <EmptyState icon={<BookOpen className="h-5 w-5" style={{ color: 'var(--c-violet)' }} />} title="暂无档案记录" description="长期偏好、复盘规则与每日日记会整理在这里。" />
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {docAndDiaryItems.map((item) => {
                const vis = VISIBILITY_META[item.visibility] || VISIBILITY_META.private;
                const w = normalizeWeight(item.weight);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setInspecting(item)}
                    className="mac-card mac-card-interactive p-4 text-left flex flex-col justify-between gap-3 cursor-pointer"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <Pill tone={vis.tone}>{vis.label}</Pill>
                          <span className="text-[11px] text-[var(--c-ink-3)] truncate">{item.sourceLabel}</span>
                        </div>
                        <span className="text-[11px] text-[var(--c-ink-3)] shrink-0">{formatRelativeTime(item.at)}</span>
                      </div>
                      <div className="mt-2 text-[14px] font-semibold text-[var(--c-ink)]">{item.title}</div>
                      <p className="m-0 mt-1 text-[12px] text-[var(--c-ink-2)] leading-relaxed line-clamp-3 whitespace-pre-line">
                        {item.content}
                      </p>
                    </div>
                    {w !== null ? (
                      <div className="flex items-center justify-between pt-2 border-t border-[var(--c-hairline)] text-[11px] text-[var(--c-ink-3)]">
                        <span>检索权重</span>
                        <div className="flex items-center gap-2">
                          <div className="h-[4px] w-16 overflow-hidden rounded-full" style={{ background: 'var(--c-subtle)' }}>
                            <div className="h-full rounded-full" style={{ width: `${w}%`, background: 'var(--c-blue)' }} />
                          </div>
                          <span className="tabular-nums">{w}%</span>
                        </div>
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {/* 2. Acquaintance Impressions Grid (Compact Multi-Column Cards, Hides Unfamiliar Strangers by Default!) */}
      {(mode === 'overview' || mode === 'people') ? (
        <div>
          <SectionTitle
            title="熟人印象簿"
            subtitle="同一个人在不同群分别记忆。点开卡片查看好感度依据、喜欢的事和相处边界。"
            action={
              unfamiliarCount > 0 ? (
                <button
                  type="button"
                  onClick={() => setShowUnfamiliar((v) => !v)}
                  className="text-[11.5px] font-medium text-[var(--c-ink-3)] hover:text-[var(--c-blue)] transition-colors cursor-pointer"
                >
                  {showUnfamiliar ? '只看熟人' : `展开未熟络成员 (${unfamiliarCount})`}
                </button>
              ) : null
            }
          />
          {visiblePeople.length === 0 ? (
            <div className="mac-card">
              <EmptyState
                icon={<Users className="h-5 w-5" style={{ color: 'var(--c-blue)' }} />}
                title="还没有沉淀出熟人印象"
                description={
                  unfamiliarCount > 0
                    ? `已自动收纳 ${unfamiliarCount} 位仅露过面、暂无印象的群友；常互动后会自动出现在这里。`
                    : '开启本群记忆和复盘后，可以在这里查看群友明确表达的称呼、喜好、边界和共同梗。'
                }
              />
            </div>
          ) : (
            <>
              <div className="grid gap-3" style={{gridTemplateColumns:'repeat(auto-fill, minmax(min(100%, 232px), 1fr))'}}>
                {visiblePeople.map((person) => {
                  const w = normalizeWeight(person.weight);
                  return (
                    <button
                      key={person.id}
                      type="button"
                      onClick={() => setInspecting(person)}
                      className="mac-card mac-card-interactive min-w-0 p-3.5 text-left flex flex-col gap-3 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <QqAvatar
                          qq={/:(\d{5,13})$/.exec(person.id)?.[1] || (/^\d{5,13}$/.test(person.title) ? person.title : null)}
                          label={person.title || '友'}
                          seed={person.id}
                          className="h-8 w-8 rounded-[10px] text-[12px]"
                          size={100}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-[12.5px] font-semibold text-[var(--c-ink)] truncate">{person.title}</div>
                          <div className="text-[11px] text-[var(--c-ink-2)] truncate">{person.sourceLabel}</div>
                        </div>
                      </div>
                      {person.relationship && <Affinity bond={person.relationship}/>}
                      <p className="m-0 text-[11.5px] text-[var(--c-ink-2)] leading-snug line-clamp-2 min-h-[30px]">
                        {person.content === person.title ? '暂无具体印象，仅留档' : person.content}
                      </p>
                      <div className="mt-auto flex items-center justify-between text-[10.5px] text-[var(--c-ink-3)]">
                        <span>{formatRelativeTime(person.at)}</span>
                        {person.interactionCount !== undefined ? <span className="tabular-nums">近期 {person.interactionCount} 次互动 · {person.pairedCount ?? 0} 次双向</span>
                          : w !== null ? <span className="tabular-nums">权重 {w}%</span> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
              {familiarPeople.length > visiblePeople.length ? (
                <div className="mt-3 flex justify-center">
                  <MacButton variant="secondary" size="sm" onClick={() => setPeoplePage((p) => p + 1)}>
                    加载更多（剩余 {familiarPeople.length - visiblePeople.length} 位）
                  </MacButton>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {/* 3. Cross-day Arcs + Recent Public Events (Balanced 2-Column) */}
      {(mode === 'overview' || mode === 'arcs') ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
          <div>
            <SectionTitle title="跨天牵挂" subtitle="手动记下的事项和仅在主人私聊跟进的事项" />
            {followups.length ? (
              <div className="mac-card p-3 space-y-3">
                <div className="text-[12px] font-medium">自动跟进 · 私密</div>
                {followups.map(({roomKey,item}) => (
                  <div key={roomKey+'/'+item.id} className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 break-words text-[13px]">
                      <div>{item.topic}</div>
                      <div className="text-[11px] text-[var(--c-ink-3)]">{item.state==='open'&&!item.eligible?'仅记录':careLabels[item.state]} · {new Date(item.dueAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})} · 已发 {item.attempts} 次</div>
                    </div>
                    {['open','reserved','sent','paused'].includes(item.state) ? (
                      <div className="flex flex-wrap gap-1">
                        {item.state !== 'paused' ? <MacButton size="sm" variant="ghost" disabled={submitting} onClick={() => void stopCare(roomKey,item,'paused')}>暂停</MacButton> : null}
                        <MacButton size="sm" variant="ghost" disabled={submitting} onClick={() => void stopCare(roomKey,item,'resolved')}>结束</MacButton>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : <p className="text-[12px] text-[var(--c-ink-3)]">{readFailed ? '自动跟进读取失败。' : '暂无自动跟进。'}</p>}
            {arcs.length === 0 ? (
              <div className="mac-card">
                <EmptyState icon={<Heart className="h-5 w-5" style={{ color: 'var(--c-pink)' }} />} title="暂无手动牵挂" description="可以用「记牵挂」添加一条。" />
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {arcs.map((arc) => (
                  <div key={arc.id} className="mac-card p-3.5 flex flex-col gap-2">
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[var(--c-ink)]">{arc.title}</span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Pill tone={arc.shareableInGroup ? 'green' : 'neutral'}>{arc.shareableInGroup ? '可聊进群' : '仅私密'}</Pill>
                        <button
                          type="button"
                          onClick={() => void deleteArc(arc.id)}
                          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--c-ink-3)] hover:bg-[var(--c-red-bg)] hover:text-[var(--c-red)] cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    {arc.progress ? <p className="m-0 text-[12px] text-[var(--c-ink-2)] leading-relaxed">{arc.progress}</p> : null}
                    <div className="flex items-center justify-between text-[11px] text-[var(--c-ink-3)]">
                      <span>{arc.feeling ? `感受：${arc.feeling}` : '自然跟进中'}</span>
                      <span>{formatRelativeTime(arc.updatedAt)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {mode === 'overview' ? (
            <div>
              <SectionTitle title="生活经历" subtitle="私密与原群经历留在来源范围，已验收的公开结论单独显示" />
              {experiences.length ? (
                <div className="mac-card p-3 grid gap-1.5">
                  {experiences.slice(0,6).map(item => (
                    <button key={item.id} type="button" className="text-left text-[13px] py-1.5" onClick={() => setInspecting(item)}>
                      <span className="block text-[11px] text-[var(--c-ink-3)]">{item.title} · {item.sourceLabel}</span>
                      {item.content}
                    </button>
                  ))}
                </div>
              ) : <p className="text-[12px] text-[var(--c-ink-3)]">{readFailed ? '自动经历读取失败。' : '暂无符合条件的私密或原群经历。'}</p>}
              <div className="my-2 text-[12px] font-medium text-[var(--c-ink-2)]">已验收的公开工单</div>
              <div className="mac-card overflow-hidden">
                {eventItems.length === 0 ? (
                  <EmptyState icon={<Sparkles className="h-5 w-5" style={{ color: 'var(--c-blue)' }} />} title="暂无已验收的公开工单" description="完成工单验收后会按时间归档。" />
                ) : (
                  <div className="divide-y divide-[var(--c-hairline)]">
                    {eventItems.slice(0, 6).map((ev) => (
                      <button
                        key={ev.id}
                        type="button"
                        onClick={() => setInspecting(ev)}
                        className="w-full px-4 py-3 text-left hover:bg-[var(--c-hover)] transition-colors cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--c-ink-3)]">
                          <span>{ev.sourceLabel}</span>
                          <span>{formatRelativeTime(ev.at)}</span>
                        </div>
                        <div className="mt-1 text-[12.5px] font-medium text-[var(--c-ink)] line-clamp-2">{ev.content}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Detail Inspector Sheet (Read full doc/person + Correct / Forget) */}
      <MacSheet
        open={Boolean(inspecting)}
        title={inspecting?.title || '详情'}
        subtitle={inspecting ? `${inspecting.sourceLabel} · ${formatRelativeTime(inspecting.at)}` : undefined}
        onClose={() => setInspecting(null)}
        widthClass="max-w-[560px]"
        footer={
          inspecting ? (
            <>
              {inspecting.forgettable !== false ? (
                <MacButton variant="danger" onClick={() => setForgetting(inspecting)}>
                  <Trash2 className="h-3.5 w-3.5" /> 彻底遗忘
                </MacButton>
              ) : null}
              {inspecting.editable !== false ? (
                <MacButton variant="primary" onClick={() => openCorrect(inspecting)}>
                  <Edit3 className="h-3.5 w-3.5" /> 纠正口径
                </MacButton>
              ) : null}
            </>
          ) : null
        }
      >
        {inspecting ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <Pill tone={(VISIBILITY_META[inspecting.visibility] || VISIBILITY_META.private).tone}>
                {inspecting.relationship ? '只用于本群对话' : (VISIBILITY_META[inspecting.visibility] || VISIBILITY_META.private).label}
              </Pill>
              {normalizeWeight(inspecting.weight) !== null ? (
                <Pill tone="neutral">检索权重 {normalizeWeight(inspecting.weight)}%</Pill>
              ) : null}
            </div>
            {inspecting.relationship && <Affinity bond={inspecting.relationship} details/>}
            <div
              className="rounded-xl p-3.5 text-[13px] text-[var(--c-ink)] leading-relaxed whitespace-pre-wrap selectable border border-[var(--c-hairline)]"
              style={{ background: 'var(--c-subtle)' }}
            >
              {inspecting.content}
            </div>
          </div>
        ) : null}
      </MacSheet>

      {/* Correct Memory Sheet */}
      <MacSheet
        open={Boolean(editing)}
        title="纠正记忆口径"
        subtitle={editing ? `${editing.sourceLabel} · 修正后立即按新口径生效` : undefined}
        onClose={() => setEditing(null)}
        footer={
          <>
            <MacButton variant="ghost" onClick={() => setEditing(null)}>取消</MacButton>
            <MacButton variant="primary" disabled={submitting || !editContent.trim()} onClick={() => void submitCorrect()}>
              {submitting ? '保存中…' : '保存新口径'}
            </MacButton>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <textarea rows={5} value={editContent} onChange={(e) => setEditContent(e.target.value)} className="mac-input resize-none" />
          {!editing?.organized ? <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">可见范围</label>
            <MacSegmented<VisibilityScope>
              value={editVisibility}
              options={[
                { value: 'private', label: '仅私密' },
                { value: 'group', label: '仅原群' },
                { value: 'public', label: '公开摘要' },
              ]}
              onChange={setEditVisibility}
            />
          </div> : <p className="text-[12px] text-[var(--c-ink-3)]">修订保留原来的可见范围。</p>}
        </div>
      </MacSheet>

      {/* Forget Confirmation Sheet */}
      <MacSheet
        open={Boolean(forgetting)}
        title="彻底遗忘这条记录？"
        subtitle={forgetting?.relationship ? '将清除这位成员在本群的好感度、称呼、喜好、边界和共同梗。其他群和 QQ 原消息不受影响。' : '将同时删除原条目、清理检索索引与摘要缓存，避免后续对话重新带入。'}
        onClose={() => setForgetting(null)}
        footer={
          <>
            <MacButton variant="ghost" onClick={() => setForgetting(null)}>取消</MacButton>
            <MacButton variant="danger" disabled={submitting} onClick={() => void confirmForget()}>
              {submitting ? '清理中…' : '确认彻底遗忘'}
            </MacButton>
          </>
        }
      >
        {forgetting ? (
          <div className="rounded-xl p-3.5 border border-[var(--c-hairline)]" style={{ background: 'var(--c-subtle)' }}>
            <div className="text-[13px] font-semibold text-[var(--c-ink)]">{forgetting.title}</div>
            <p className="m-0 mt-1 text-[12px] text-[var(--c-ink-2)] leading-relaxed line-clamp-4">{forgetting.content}</p>
          </div>
        ) : null}
      </MacSheet>

      {/* New Arc Sheet */}
      <MacSheet
        open={arcOpen}
        title="记一条跨天牵挂"
        subtitle="在合适时机自然轻问一句，对方连续未回应自动退避停发"
        onClose={() => setArcOpen(false)}
        footer={
          <>
            <MacButton variant="ghost" onClick={() => setArcOpen(false)}>取消</MacButton>
            <MacButton variant="primary" disabled={submitting || !arcTitle.trim()} onClick={() => void saveNewArc()}>
              <Sparkles className="h-3.5 w-3.5" /> 保存
            </MacButton>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">主题</label>
            <input value={arcTitle} onChange={(e) => setArcTitle(e.target.value)} placeholder="比如：周末和群友开黑" className="mac-input" />
          </div>
          <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">进展或约定</label>
            <textarea rows={3} value={arcProgress} onChange={(e) => setArcProgress(e.target.value)} placeholder="什么时候轻问一句" className="mac-input resize-none" />
          </div>
          <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">感受（可选）</label>
            <input value={arcFeeling} onChange={(e) => setArcFeeling(e.target.value)} placeholder="比如：有点期待" className="mac-input" />
          </div>
          <div className="flex items-center justify-between rounded-xl px-3.5 py-2.5 border border-[var(--c-hairline)]" style={{ background: 'var(--c-subtle)' }}>
            <div>
              <div className="text-[12.5px] font-medium text-[var(--c-ink)]">允许在群聊中提及</div>
              <div className="text-[11px] text-[var(--c-ink-3)]">关闭时仅在你和主脑私聊中使用</div>
            </div>
            <MacSwitch checked={arcShareable} onChange={setArcShareable} />
          </div>
        </div>
      </MacSheet>
    </div>
  );
}
