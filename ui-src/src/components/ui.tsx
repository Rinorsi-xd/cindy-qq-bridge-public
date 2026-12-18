import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X } from 'lucide-react';
import { avatarGradient } from '../lib/format';

export type Tone = 'neutral' | 'blue' | 'green' | 'amber' | 'red' | 'violet' | 'pink';

const BADGE_STYLE: Record<Tone, { bg: string; fg: string; dot: string }> = {
  neutral: { bg: 'var(--c-subtle)', fg: 'var(--c-ink-2)', dot: 'var(--c-ink-3)' },
  blue: { bg: 'var(--c-blue-bg)', fg: 'var(--c-blue)', dot: 'var(--c-blue)' },
  green: { bg: 'var(--c-green-bg)', fg: 'var(--c-green)', dot: 'var(--c-green)' },
  amber: { bg: 'var(--c-amber-bg)', fg: 'var(--c-amber)', dot: 'var(--c-amber)' },
  red: { bg: 'var(--c-red-bg)', fg: 'var(--c-red)', dot: 'var(--c-red)' },
  violet: { bg: 'var(--c-violet-bg)', fg: 'var(--c-violet)', dot: 'var(--c-violet)' },
  pink: { bg: 'var(--c-pink-bg)', fg: 'var(--c-pink)', dot: 'var(--c-pink)' },
};

export function Pill({
  tone = 'neutral',
  dot,
  pulse,
  children,
  className = '',
}: {
  tone?: Tone;
  dot?: boolean;
  pulse?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  const s = BADGE_STYLE[tone];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-[3px] text-[11.5px] font-medium leading-none ${className}`}
      style={{ background: s.bg, color: s.fg }}
    >
      {dot ? (
        <span
          className={`h-[6px] w-[6px] rounded-full shrink-0 ${pulse ? 'presence-pulse' : ''}`}
          style={{ background: s.dot }}
        />
      ) : null}
      {children}
    </span>
  );
}

export function MacButton({
  variant = 'secondary',
  size = 'md',
  className = '',
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md';
}) {
  const sizeCls = size === 'sm' ? '!px-2.5 !py-1 !text-[12px] !rounded-[8px]' : '';
  return (
    <button type="button" className={`mac-btn mac-btn-${variant} ${sizeCls} ${className}`} {...rest}>
      {children}
    </button>
  );
}

export function MacSwitch({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-checked={checked ? 'true' : 'false'}
      className="mac-switch"
      onClick={() => !disabled && onChange(!checked)}
    >
      <span className="mac-switch-thumb" />
    </button>
  );
}

export function MacSegmented<T extends string>({
  value,
  options,
  onChange,
  className = '',
}: {
  value: T;
  options: Array<{ value: T; label: string; count?: number }>;
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={`mac-segmented ${className}`} role="tablist">
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            className={`mac-segmented-item ${active ? 'active' : ''}`}
            onClick={() => onChange(opt.value)}
          >
            <span>{opt.label}</span>
            {typeof opt.count === 'number' && opt.count > 0 ? (
              <span
                className="ml-1.5 inline-flex items-center justify-center rounded-full px-1.5 py-[1px] text-[10px] font-semibold tabular-nums"
                style={{
                  background: active ? 'var(--c-blue-bg)' : 'var(--c-hover)',
                  color: active ? 'var(--c-blue)' : 'var(--c-ink-2)',
                }}
              >
                {opt.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function SectionTitle({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-2.5 flex items-end justify-between gap-3 px-0.5">
      <div>
        <h3 className="m-0 text-[13px] font-semibold tracking-[-0.01em] text-[var(--c-ink)]">{title}</h3>
        {subtitle ? <p className="m-0 mt-0.5 text-[11.5px] text-[var(--c-ink-3)]">{subtitle}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function InsetRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mac-inset-row">
      <div className="mac-inset-copy">
        <div className="text-[13px] font-medium text-[var(--c-ink)]">{label}</div>
        {description ? (
          <div className="mt-0.5 text-[11.5px] leading-snug text-[var(--c-ink-3)]">{description}</div>
        ) : null}
      </div>
      <div className="mac-inset-controls">{children}</div>
    </div>
  );
}

export function MacSheet({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
  widthClass = 'max-w-[460px]',
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  widthClass?: string;
}) {
  const dialog = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[data-mac-sheet]');
      if (event.key !== 'Escape' || event.defaultPrevented || dialogs[dialogs.length - 1] !== dialog.current) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [open, onClose]);
  if (!open) return null;
  // The animated view can become a containing block for fixed children.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.36)', backdropFilter: 'blur(8px)' }}
      onClick={onClose}
    >
      <div
        ref={dialog} data-mac-sheet="" role="dialog" aria-modal="true" aria-label={title}
        className={`animate-sheet w-full ${widthClass} max-h-full flex flex-col rounded-[18px] border border-[var(--c-hairline-strong)] overflow-hidden`}
        style={{ background: 'var(--c-sheet)', boxShadow: 'var(--c-shadow-popover)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-[var(--c-hairline)]">
          <div className="min-w-0 break-words">
            <h3 className="m-0 text-[15px] font-semibold tracking-[-0.015em] text-[var(--c-ink)]">{title}</h3>
            {subtitle ? <p className="m-0 mt-0.5 text-[12px] text-[var(--c-ink-3)]">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--c-ink-3)] hover:bg-[var(--c-hover)] hover:text-[var(--c-ink)] transition-colors cursor-pointer"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="px-5 py-4 max-h-[68vh] overflow-y-auto">{children}</div>
        {footer ? (
          <div
            className="flex items-center justify-end gap-2 px-5 py-3 border-t border-[var(--c-hairline)]"
            style={{ background: 'var(--c-sheet-footer)' }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>, document.body
  );
}

export function TagInput({
  values,
  onChange,
  placeholder = '输入 QQ 号按回车添加',
  digitsOnly = true,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  digitsOnly?: boolean;
}) {
  const [draft, setDraft] = useState('');

  const add = () => {
    const clean = digitsOnly ? draft.trim().replace(/\D+/g, '') : draft.trim();
    if (!clean) return;
    if (!values.includes(clean)) onChange([...values, clean]);
    setDraft('');
  };

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 rounded-[10px] border border-[var(--c-hairline-strong)] px-2.5 py-1.5 focus-within:border-[var(--c-blue)] focus-within:shadow-[0_0_0_3px_var(--c-blue-bg)] transition-all"
      style={{ background: 'var(--c-input)' }}
    >
      {values.map((v) => (
        <span
          key={v}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium selectable"
          style={{ background: 'var(--c-blue-bg)', color: 'var(--c-blue)' }}
        >
          {v}
          <button
            type="button"
            onClick={() => onChange(values.filter((x) => x !== v))}
            className="rounded-full p-0.5 hover:bg-black/10 cursor-pointer"
            aria-label={`移除 ${v}`}
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <div className="flex flex-1 items-center gap-1 min-w-[120px]">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          placeholder={placeholder}
          className="w-full border-none bg-transparent text-[12.5px] text-[var(--c-ink)] outline-none placeholder:text-[var(--c-ink-3)] selectable"
        />
        {draft.trim() ? (
          <button
            type="button"
            onClick={add}
            className="inline-flex h-5 w-5 items-center justify-center rounded-full text-white cursor-pointer"
            style={{ background: 'var(--c-blue)' }}
            aria-label="添加"
          >
            <Plus className="h-3 w-3" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

const QQ_NUM_RE = /^\d{5,13}$/;

export function resolveQqAvatarUrl(opts: { src?: string | null; qq?: string | null; groupId?: string | null; size?: 100 | 160 }): string | null {
  if (opts.src && /^https?:\/\/|^data:image\//i.test(opts.src.trim())) return opts.src.trim();
  const gid = opts.groupId?.trim() || '';
  if (QQ_NUM_RE.test(gid)) return `https://p.qlogo.cn/gh/${gid}/${gid}/100/`;
  const uid = opts.qq?.trim() || '';
  if (QQ_NUM_RE.test(uid)) return `https://q1.qlogo.cn/g?b=qq&nk=${uid}&s=${opts.size || 160}`;
  return null;
}

export function QqAvatar({
  src,
  qq,
  groupId,
  label,
  seed,
  className = 'h-9 w-9 rounded-[10px] text-[13px]',
  size = 160,
}: {
  src?: string | null;
  qq?: string | null;
  groupId?: string | null;
  label: string;
  seed?: string;
  className?: string;
  size?: 100 | 160;
}) {
  const url = resolveQqAvatarUrl({ src, qq, groupId, size });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImg = Boolean(url && failedUrl !== url);

  if (showImg && url) {
    return (
      <img
        src={url}
        alt={label}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(url)}
        className={`shrink-0 object-cover border border-[var(--c-hairline)] bg-[var(--c-subtle)] ${className}`}
      />
    );
  }

  return (
    <div
      className={`flex shrink-0 items-center justify-center font-semibold text-white shadow-sm ${className}`}
      style={{ background: avatarGradient(seed || groupId || qq || label || 'QQ') }}
    >
      {(label || 'Q').slice(0, 1)}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-10 px-6">
      <div
        className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl text-[var(--c-ink-3)]"
        style={{ background: 'var(--c-subtle)' }}
      >
        {icon}
      </div>
      <div className="text-[13.5px] font-semibold text-[var(--c-ink)]">{title}</div>
      <div className="mt-1 max-w-[340px] text-[12px] text-[var(--c-ink-3)] leading-relaxed">{description}</div>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
