import { useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import type { ContextUsage, Usage } from '../stores/ui';

/** 状态栏展开/收起持久化键：'1' 展开，'0' 收起；缺省收起为紧凑单行。 */
export const STATUS_EXPANDED_KEY = 'mew.statusbar.expanded';

/**
 * 用量缩写：≥1e6 用 M，≥1e3 用 k，保留一位小数；小数量原样。
 * 四舍五入后到 1000k 的边界也归入 M（999_960 → 1.0M），避免出现 1000.0k。
 */
export function fmt(n: number): string {
  if (Math.round(n / 1_000) >= 1_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export type PressureLevel = 'ok' | 'warning' | 'error';

/** 上下文压力分级：<80% 正常，80–95% 警告，≥95% 危急（状态栏与右侧上下文面板共用）。 */
export function pressureLevel(ratio: number): PressureLevel {
  if (ratio >= 0.95) return 'error';
  if (ratio >= 0.8) return 'warning';
  return 'ok';
}

function readExpanded(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const stored = window.localStorage.getItem(STATUS_EXPANDED_KEY);
    return stored === '1' || stored === 'true';
  } catch {
    return false;
  }
}

function persistExpanded(expanded: boolean): void {
  try {
    window.localStorage.setItem(STATUS_EXPANDED_KEY, expanded ? '1' : '0');
  } catch {
    /* 隐私模式写不了就只在本次会话生效 */
  }
}

/**
 * 底部状态栏（M6-B）：默认是紧凑单行，只保留最小上下文进度、本轮/累计用量、会话与块数；
 * 点「详情」展开为带标签的完整版。两种形态都保留 usage / usage-totals / context-bar /
 * context-percent 的测试锚点与 role="progressbar" 语义，压力色（黄/红）行为一致。
 * usage 是每个 run 的累计快照（「本轮」）；totals 是服务端权威累计。
 */
export function StatusBar(props: {
  sessionId: string | null;
  blocks: number;
  usage: Usage | null;
  totals?: Usage;
  context?: ContextUsage | null;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<boolean>(readExpanded);
  const session = props.sessionId ? props.sessionId.slice(0, 8) : t('status.noSession');
  const totals = props.totals ?? { input: 0, output: 0 };
  const context = props.context;
  // spec：used 或 window 为 0/缺失都不渲染压力条（没有可展示的占用）
  const hasContext = context != null && context.window > 0 && context.used > 0;
  const ratio = hasContext ? context.used / context.window : 0;
  const level = pressureLevel(ratio);
  const percent = hasContext ? Math.min(100, Math.max(0, ratio * 100)) : 0;
  const percentLabel = percent < 10 ? percent.toFixed(1) : String(Math.round(percent));
  // 压力条颜色：用内联自定义属性把语义色交给 CSS，同时让 DOM style 带有可读色名（yellow/red）。
  const contextColor =
    level === 'error' ? 'var(--mantine-color-red-5)' : level === 'warning' ? 'var(--mantine-color-yellow-5)' : 'var(--accent)';
  const contextTitle = hasContext
    ? t('status.contextTitle', { used: fmt(context.used), window: fmt(context.window) })
    : undefined;

  function toggle() {
    setExpanded((current) => {
      const next = !current;
      persistExpanded(next);
      return next;
    });
  }

  return (
    <div
      className={`mew-status ${expanded ? 'is-expanded' : 'is-compact'}`}
      data-testid="status-bar"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="mew-status-left">
        <span className="mew-status-item">
          <code>{session}</code>
          <span>{t('status.blocks', { count: props.blocks })}</span>
        </span>
      </div>
      <div className="mew-status-right">
        <span className="mew-status-item" data-testid="usage">
          {props.usage
            ? t('status.turn', { input: props.usage.input, output: props.usage.output })
            : t('status.turnEmpty')}
        </span>
        <span className="mew-status-sep" aria-hidden="true" />
        <span className="mew-status-item" data-testid="usage-totals">
          {t('status.total', { input: fmt(totals.input), output: fmt(totals.output) })}
        </span>
        {hasContext ? (
          <>
            <span className="mew-status-sep" aria-hidden="true" />
            <div
              className="mew-context-wrap"
              data-testid="context-bar"
              data-level={level}
              title={contextTitle}
            >
              {expanded && <span className="mew-status-label">{t('status.context')}</span>}
              <div
                className="mew-context-track"
                role="progressbar"
                aria-label={t('status.contextAria')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(percent)}
                style={{ color: contextColor } as CSSProperties}
              >
                <div className="mew-context-fill" style={{ width: `${percent}%` }} />
              </div>
              {/* 窗口动辄 128k/1M，小对话的条只有一两个像素：给百分比数字，读数才可见。
                  低于 10% 保留一位小数，避免小对话长期显示 0% 看不出增长。 */}
              <span className="mew-status-item" data-testid="context-percent">
                {percentLabel}%
              </span>
              {expanded && (
                <span className="mew-status-item mew-context-values" data-testid="context-values">
                  {fmt(context.used)} / {fmt(context.window)}
                </span>
              )}
            </div>
          </>
        ) : null}
        <button
          type="button"
          className="mew-status-toggle"
          data-testid="statusbar-toggle"
          aria-label={expanded ? t('status.collapseAria') : t('status.expandAria')}
          aria-expanded={expanded}
          title={expanded ? t('status.collapseTitle') : t('status.expandAria')}
          onClick={toggle}
        >
          {expanded ? (
            <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
          ) : (
            <ChevronUp size={12} strokeWidth={2} aria-hidden="true" />
          )}
          <span className="mew-status-toggle-label">
            {expanded ? t('status.collapse') : t('status.details')}
          </span>
        </button>
      </div>
    </div>
  );
}
