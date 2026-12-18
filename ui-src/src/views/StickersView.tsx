import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Edit3, Image as ImageIcon, RefreshCw, RotateCw, Search, Sparkles, Trash2 } from 'lucide-react';
import type { AppSnapshot, StickerItem } from '../types';
import { rpc } from '../lib/bridge';
import { EmptyState, MacButton, MacSegmented, MacSheet, Pill, SectionTitle, TagInput } from '../components/ui';

type StickerFilter = 'all' | 'tagged' | 'pending';

interface StickersViewProps {
  snap: AppSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: 'ok' | 'err') => void;
}

// Persistent in-memory thumbnail cache + 3-way concurrency queue so large GIFs and 200+ stickers
// load smoothly as they scroll into view without flooding stdio RPC.
const previewCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();
const pendingQueue: Array<() => void> = [];
let activeCount = 0;
const MAX_CONCURRENT = 3;

function drainQueue() {
  while (activeCount < MAX_CONCURRENT && pendingQueue.length > 0) {
    const task = pendingQueue.shift();
    if (task) task();
  }
}

function loadStickerPreview(id: string): Promise<string | null> {
  const cached = previewCache.get(id);
  if (cached) return Promise.resolve(cached);
  const running = inFlight.get(id);
  if (running) return running;

  const p = new Promise<string | null>((resolve) => {
    const run = () => {
      activeCount += 1;
      rpc<{ dataUrl?: string; previewUrl?: string }>('stickers.preview', { id }, { timeoutMs: 25_000 })
        .then((res) => {
          const url = res?.dataUrl || res?.previewUrl || null;
          if (url) previewCache.set(id, url);
          resolve(url);
        })
        .catch(() => resolve(null))
        .finally(() => {
          activeCount = Math.max(0, activeCount - 1);
          inFlight.delete(id);
          drainQueue();
        });
    };
    pendingQueue.push(run);
    drainQueue();
  });

  inFlight.set(id, p);
  return p;
}

function StickerThumb({ item }: { item: StickerItem }) {
  const [src, setSrc] = useState<string | null>(() => item.previewUrl || previewCache.get(item.id) || null);
  const [failed, setFailed] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (item.previewUrl) {
      previewCache.set(item.id, item.previewUrl);
      setSrc(item.previewUrl);
      return;
    }
    const cached = previewCache.get(item.id);
    if (cached) {
      setSrc(cached);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;

    const triggerLoad = () => {
      void loadStickerPreview(item.id).then((url) => {
        if (cancelled) return;
        if (url) setSrc(url);
        else setFailed(true);
      });
    };

    if (typeof IntersectionObserver !== 'function') {
      triggerLoad();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          triggerLoad();
        }
      },
      { rootMargin: '320px 0px' },
    );
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [item.id, item.previewUrl]);

  return (
    <div
      ref={hostRef}
      className="aspect-square w-full overflow-hidden rounded-[11px] flex items-center justify-center border border-[var(--c-hairline)]"
      style={{ background: 'var(--c-subtle)' }}
    >
      {src ? (
        <img
          src={src}
          alt={item.caption || '表情'}
          loading="lazy"
          decoding="async"
          className="h-full w-full object-contain"
        />
      ) : (
        <Sparkles className={`h-5 w-5 text-[var(--c-ink-3)] ${failed ? 'opacity-40' : 'animate-pulse opacity-65'}`} />
      )}
    </div>
  );
}

export function StickersView({ snap, onRefresh, onToast }: StickersViewProps) {
  const vision=snap.stickerVision;
  const route=snap.config.stickerVisionModelRoute?.model || '插件默认模型';
  const [filter, setFilter] = useState<StickerFilter>('all');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<StickerItem[]>([]);
  const loadVersion = useRef(0);
  const [loading, setLoading] = useState(false);

  const [editing, setEditing] = useState<StickerItem | null>(null);
  const [editCaption, setEditCaption] = useState('');
  const [editMoods, setEditMoods] = useState<string[]>([]);
  const [editHint, setEditHint] = useState('');
  const [saving, setSaving] = useState(false);

  const loadStickers = useCallback(async () => {
    const version = ++loadVersion.current;
    setLoading(true);
    try {
      const res = await rpc<{ items?: StickerItem[] }>('stickers.list', {
        status: filter,
        query: query.trim() || undefined,
        includePreview: true,
        limit: 200,
      });
      if (version !== loadVersion.current) return;
      const list = res?.items ?? [];
      for (const item of list) {
        if (item.previewUrl) previewCache.set(item.id, item.previewUrl);
      }
      setItems(list);
    } catch {
      if (version === loadVersion.current) setItems([]);
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [filter, query]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadStickers();
    }, 80);
    return () => clearTimeout(t);
  }, [loadStickers, snap.stickerStats?.tagged, snap.stickerStats?.pending]);

  const openEdit = (stk: StickerItem) => {
    setEditing(stk);
    setEditCaption(stk.caption || '');
    setEditMoods(stk.moods || []);
    setEditHint(stk.usageHint || '');
  };

  const submitEdit = async () => {
    if (!editing) return;
    setSaving(true);
    try {
      await rpc('stickers.update', {
        id: editing.id,
        caption: editCaption.trim(),
        moods: editMoods,
        usageHint: editHint.trim(),
      });
      setEditing(null);
      onToast('表情标签已更新');
      await loadStickers();
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || '保存标签失败', 'err');
    } finally {
      setSaving(false);
    }
  };

  const retagSticker = async (id: string) => {
    try {
      await rpc('stickers.retag', { id });
      onToast('已加入重新打标队列');
      await loadStickers();
    } catch (err: any) {
      onToast(err?.message || '重新打标失败', 'err');
    }
  };

  const deleteSticker = async (id: string) => {
    try {
      await rpc('stickers.delete', { id });
      setItems((prev) => prev.filter((s) => s.id !== id));
      onToast('表情已删除');
      await onRefresh();
    } catch (err: any) {
      onToast(err?.message || '删除失败', 'err');
    }
  };

  return (
    <div className="animate-view flex flex-col gap-5 pb-10">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <MacSegmented<StickerFilter>
          value={filter}
          options={[
            { value: 'all', label: '全部表情', count: snap.stickerStats?.total },
            { value: 'tagged', label: '已打标', count: snap.stickerStats?.tagged },
            { value: 'pending', label: '待打标', count: snap.stickerStats?.pending },
          ]}
          onChange={setFilter}
        />

        <div className="flex items-center gap-2">
          <div className="relative w-[220px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--c-ink-3)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜含义、情绪或使用场景"
              className="mac-input !pl-8 !py-1.5 !text-[12.5px] !rounded-[11px]"
            />
          </div>
          <MacButton variant="secondary" size="sm" onClick={() => { void onRefresh(); void loadStickers(); }}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </MacButton>
        </div>
      </div>

      <SectionTitle
        title="统一表情库"
        subtitle="所有表情统一存放在插件专属目录的 stickers/ 中，打好语义标签后跨群通用，不再按对话隔离"
      />

      {vision && <div className="mac-card px-4 py-3 flex flex-col gap-1 text-[12px] break-words" role="status">
        <div className="flex flex-wrap justify-between items-center gap-2">
          <span className="font-semibold">自动打标 · {route}</span>
          <Pill tone={vision.status==='disabled'?'neutral':!snap.stickerStats.pending?'green':vision.status==='retry'?'amber':'blue'}>
            {vision.status==='disabled'?'已关闭':!snap.stickerStats.pending?'已全部打标':
              vision.status==='running'?'正在识别 '+vision.count+' 张':vision.status==='retry'?'等待重试':'等待处理'}
          </Pill>
        </div>
        {vision.status==='retry'&&snap.stickerStats.pending>0&&<div className="text-[var(--c-ink-2)]">
          {vision.reason}{vision.retryAt && vision.retryAt>Date.now() ?
            ' · 下次检查 '+new Date(vision.retryAt).toLocaleTimeString('zh-CN',{hour12:false}) : ''}
        </div>}
      </div>}

      {items.length === 0 ? (
        <div className="mac-card">
          <EmptyState
            icon={<ImageIcon className="h-6 w-6" style={{ color: 'var(--c-violet)' }} />}
            title="表情库还是空的"
            description="开启自动收录后，群里好玩的图片会自动收入这里并完成语义打标。"
          />
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          {items.map((stk) => {
            const isPending = stk.status === 'pending';
            return (
              <div key={stk.id} className="group mac-card mac-card-interactive p-3 flex flex-col gap-2.5">
                <StickerThumb item={stk} />

                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--c-ink)] truncate">
                    {stk.caption || '待打标表情'}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1 min-h-[18px]">
                    {isPending ? (
                      <Pill tone="amber" className="!px-1.5 !py-[1px] !text-[10px]">待打标</Pill>
                    ) : (
                      (stk.moods || []).slice(0, 2).map((m) => (
                        <Pill key={m} tone="neutral" className="!px-1.5 !py-[1px] !text-[10px]">{m}</Pill>
                      ))
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1 border-t border-[var(--c-hairline)]">
                  <button
                    type="button"
                    onClick={() => openEdit(stk)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--c-ink-2)] hover:text-[var(--c-blue)] cursor-pointer"
                  >
                    <Edit3 className="h-3 w-3" /> 标签
                  </button>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      title="重新识别打标"
                      onClick={() => void retagSticker(stk.id)}
                      className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-[var(--c-hover)] text-[var(--c-ink-3)] hover:text-[var(--c-ink)] cursor-pointer"
                    >
                      <RotateCw className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title="删除表情"
                      onClick={() => void deleteSticker(stk.id)}
                      className="flex h-6 w-6 items-center justify-center rounded-md hover:bg-[var(--c-red-bg)] text-[var(--c-ink-3)] hover:text-[var(--c-red)] cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <MacSheet
        open={Boolean(editing)}
        title="编辑表情语义标签"
        subtitle="打好描述和情绪词后，聊天时小汐能更准地挑中这张图"
        onClose={() => setEditing(null)}
        footer={
          <>
            <MacButton variant="ghost" onClick={() => setEditing(null)}>取消</MacButton>
            <MacButton variant="primary" disabled={saving} onClick={() => void submitEdit()}>
              {saving ? '保存中…' : '保存标签'}
            </MacButton>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">画面描述</label>
            <input
              value={editCaption}
              onChange={(e) => setEditCaption(e.target.value)}
              placeholder="比如：摊平摆烂猫猫"
              className="mac-input"
            />
          </div>
          <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">情绪标签</label>
            <TagInput values={editMoods} onChange={setEditMoods} digitsOnly={false} placeholder="输入情绪词按回车（如：调侃、开心）" />
          </div>
          <div>
            <label className="block mb-1.5 text-[12px] font-medium text-[var(--c-ink-2)]">适用场景</label>
            <input
              value={editHint}
              onChange={(e) => setEditHint(e.target.value)}
              placeholder="比如：群友喊累或吐槽加班时"
              className="mac-input"
            />
          </div>
        </div>
      </MacSheet>
    </div>
  );
}
