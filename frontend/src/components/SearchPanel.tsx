/**
 * 跨会话搜索面板（spec Task 9 / M6-A 视觉重构）：输入停顿 300ms 后调后端 /search，
 * 结果以紧凑浮层卡片展示在输入框下方（绝对定位、不撑开侧栏）；点击某条命中把
 * 「会话 + 消息锚点」交给装配层（App 负责切会话并滚动）。
 *
 * 交互：输入框是 combobox，结果列表是 listbox；ArrowDown/ArrowUp 跨会话循环移动活动项，
 * Enter 打开活动项（无活动项时打开第一条），悬停也设置活动项。Esc 分两步：先收起浮层
 * （保留关键词），再清空并失焦；点击面板外只收起浮层（保留关键词），聚焦/输入重新打开。
 *
 * 视觉样式全部在 `styles/search.css`（`.mew-search-*`，语义 token 随亮/暗主题切换）。
 * 网络动作默认走 `api.search`；测试 / 装配层可注入 `search` 覆盖，避免真实请求。
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { CircleAlert, Clock, LoaderCircle, MessageSquareText, Search, X } from 'lucide-react';
import { createApi } from '../lib/api';
import { readToken } from '../lib/token';
import type { SearchHit, SearchMatch } from '../types/protocol';

export type SearchFn = (query: string, limit?: number) => Promise<SearchHit[]>;

export interface SearchPanelProps {
  /** 命中某条结果：装配层切会话并滚动到该消息。 */
  onOpen: (hit: SearchHit, match: SearchMatch) => void;
  /** 搜索请求注入；缺省用 api.search（App 会传入共享的 api 客户端）。 */
  search?: SearchFn;
}

/** 输入防抖：停顿这么久才发请求，避免每个按键都打一次 /search。 */
const DEBOUNCE_MS = 300;

/**
 * 默认搜索实现：懒建一个带本地令牌的 api 客户端。
 * App 正常会显式注入 `api.search`（统一鉴权与测试可替换）；这里兜底让组件可独立工作。
 */
const defaultSearch: SearchFn = (() => {
  let client: ReturnType<typeof createApi> | null = null;
  return (query, limit) => {
    client ??= createApi(readToken(''));
    return client.search(query, limit);
  };
})();

/** 把 snippet 里所有出现的关键词包成 <mark>；不用正则，避免用户输入里的特殊字符。 */
function highlight(text: string, query: string): ReactNode {
  const needle = query.trim();
  if (!needle) return text;
  const haystack = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  let at = haystack.indexOf(lowerNeedle);
  let key = 0;
  while (at >= 0) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={key++}>{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
    at = haystack.indexOf(lowerNeedle, from);
  }
  if (parts.length === 0) return text;
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 命中会话的时间展示（本地时间，可读优先）：
 * 今天 → `HH:mm`；昨天 → `昨天 HH:mm`；今年更早 → `M月D日`；跨年 → `YYYY/M/D`。
 * 非法 / 缺失的 mtime 返回空串（调用方不渲染时间）。
 */
export function formatSearchTime(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';

  const base = Number.isFinite(now) ? now : Date.now();
  const baseDate = new Date(base);
  const year = baseDate.getFullYear();
  const month = baseDate.getMonth();
  const day = baseDate.getDate();
  const today = new Date(year, month, day).getTime();
  const tomorrow = new Date(year, month, day + 1).getTime();
  const yesterday = new Date(year, month, day - 1).getTime();
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

  if (ms >= today && ms < tomorrow) return hhmm;
  if (ms >= yesterday && ms < today) return `昨天 ${hhmm}`;
  if (date.getFullYear() === year) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

/** 悬停提示用的完整本地时间；非法时间返回 undefined。 */
function formatFullTime(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

/** 扁平化后的命中项：跨会话按展示顺序编号，供键盘导航与 listbox 使用。 */
interface FlatMatch {
  hit: SearchHit;
  match: SearchMatch;
  flatIndex: number;
}

export function SearchPanel({ onOpen, search = defaultSearch }: SearchPanelProps) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** 已应用结果的查询：用于区分「还在防抖/请求中」与「确实没有匹配」。 */
  const [shownQuery, setShownQuery] = useState('');
  /** 键盘活动项的扁平索引（跨会话）；-1 表示尚未选中任何命中。 */
  const [activeIndex, setActiveIndex] = useState(-1);
  /** 被 Esc / 点击外部收起的结果浮层；关键词保留，聚焦或继续输入会重新打开。 */
  const [dismissed, setDismissed] = useState(false);
  /** 请求序号：只有最新一次请求的结果能落屏，防止慢响应覆盖新结果。 */
  const seqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    const q = query.trim();
    seqRef.current += 1;
    const seq = seqRef.current;

    if (!q) {
      // 空关键词不请求；清空旧结果与错误。
      setHits([]);
      setError(null);
      setShownQuery('');
      setActiveIndex(-1);
      return;
    }

    setError(null);
    const timer = window.setTimeout(() => {
      search(q)
        .then((results) => {
          if (seq !== seqRef.current) return;
          setHits(results);
          setShownQuery(q);
          setActiveIndex(-1);
        })
        .catch((e: unknown) => {
          if (seq !== seqRef.current) return;
          // 失败只显示错误，不清空已有结果（用户还能点之前搜到的消息）。
          setError(e instanceof Error ? e.message : String(e));
          setShownQuery(q);
        });
    }, DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [query, search]);

  const trimmed = query.trim();
  const hasQuery = trimmed !== '';
  const pending = hasQuery && shownQuery !== trimmed;
  const empty = hasQuery && shownQuery === trimmed && !error && hits.length === 0;

  /** 按展示顺序把 hits × matches 摊平；分组索引与扁平索引共用同一遍历顺序。 */
  const grouped = useMemo(() => {
    let next = 0;
    return hits.map((hit) => ({
      hit,
      entries: hit.matches.map((match) => ({ match, flatIndex: next++ })),
    }));
  }, [hits]);

  const flat = useMemo<FlatMatch[]>(
    () =>
      grouped.flatMap(({ hit, entries }) =>
        entries.map(({ match, flatIndex }) => ({ hit, match, flatIndex })),
      ),
    [grouped],
  );

  const resultsVisible = hasQuery && !dismissed;

  // 点击面板外部（mousedown）只收起浮层，不清空关键词；点内部不清。
  useEffect(() => {
    if (!hasQuery) return;
    const onMouseDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setDismissed(true);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [hasQuery]);

  // 活动项变化时滚动到最近可见位置（jsdom 等环境可能没有 scrollIntoView）。
  useEffect(() => {
    if (activeIndex < 0) return;
    const list = listRef.current;
    if (!list) return;
    const el = list.querySelector<HTMLElement>('[data-active="true"]');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, grouped]);

  const reopen = () => {
    if (hasQuery) setDismissed(false);
  };

  const clear = () => {
    setQuery('');
    setActiveIndex(-1);
    setDismissed(false);
    inputRef.current?.focus();
  };

  const openAt = (index: number) => {
    const target = flat[index];
    if (target) onOpen(target.hit, target.match);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (flat.length === 0) return;
      event.preventDefault();
      if (!resultsVisible) {
        setDismissed(false);
        setActiveIndex(event.key === 'ArrowDown' ? 0 : flat.length - 1);
        return;
      }
      setActiveIndex((prev) => {
        if (event.key === 'ArrowDown') {
          return prev < 0 || prev >= flat.length - 1 ? 0 : prev + 1;
        }
        return prev <= 0 || prev >= flat.length ? flat.length - 1 : prev - 1;
      });
      return;
    }
    if (event.key === 'Enter') {
      if (!resultsVisible || flat.length === 0) return;
      event.preventDefault();
      openAt(activeIndex >= 0 && activeIndex < flat.length ? activeIndex : 0);
    }
  };

  // Esc 冒泡到面板根：结果展示中先收起浮层（保留关键词/焦点）；已收起时清空并失焦。
  const handleRootKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (resultsVisible) {
      setDismissed(true);
      return;
    }
    if (query !== '') {
      setQuery('');
      setActiveIndex(-1);
      setDismissed(false);
    }
    inputRef.current?.blur();
  };

  return (
    <div
      ref={rootRef}
      className="mew-search"
      data-testid="search-panel"
      onKeyDown={handleRootKeyDown}
    >
      <div className="mew-search-field">
        <Search className="mew-search-icon" size={14} strokeWidth={1.9} aria-hidden="true" />
        <input
          ref={inputRef}
          className="mew-search-input"
          type="search"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          placeholder="搜索历史消息"
          aria-label="搜索历史消息"
          role="combobox"
          aria-expanded={resultsVisible}
          aria-controls={resultsVisible && hits.length > 0 ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={
            resultsVisible && activeIndex >= 0 && activeIndex < flat.length
              ? `${listId}-opt-${activeIndex}`
              : undefined
          }
          value={query}
          onFocus={reopen}
          onClick={reopen}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setActiveIndex(-1);
            setDismissed(false);
          }}
          onKeyDown={handleInputKeyDown}
        />
        {query !== '' && (
          <button
            type="button"
            className="mew-search-clear"
            aria-label="清空搜索"
            title="清空搜索"
            onClick={clear}
          >
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* 没有输入或已被收起时不渲染结果区；浮层绝对定位在输入框下方，可溢出到会话列表上方。 */}
      {resultsVisible && (
        <div className="mew-search-pop" role="region" aria-label="搜索结果" data-testid="search-results">
          {pending && !error && (
            <div className="mew-search-status" role="status">
              <LoaderCircle className="mew-search-spinner" size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>搜索中…</span>
            </div>
          )}

          {error && (
            <div className="mew-search-error" role="alert" data-testid="search-error">
              <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
              <span className="mew-search-error-text">搜索失败：{error}</span>
            </div>
          )}

          {empty && (
            <div className="mew-search-status mew-search-status-empty">
              <MessageSquareText size={14} strokeWidth={1.8} aria-hidden="true" />
              <span>没有匹配的消息</span>
            </div>
          )}

          {hits.length > 0 && (
            <div
              ref={listRef}
              id={listId}
              className="mew-search-list"
              role="listbox"
              aria-label="搜索命中消息"
            >
              {grouped.map(({ hit, entries }) => {
                const title = hit.title || '新会话';
                const time = formatSearchTime(hit.mtime);
                const fullTime = formatFullTime(hit.mtime);
                return (
                  <div
                    key={hit.sessionId}
                    className="mew-search-hit"
                    data-testid="search-hit"
                    role="group"
                    aria-label={title}
                  >
                    <div className="mew-search-hit-head">
                      <span className="mew-search-hit-title" title={title}>
                        {title}
                      </span>
                      {time && (
                        <span className="mew-search-hit-time" title={fullTime}>
                          <Clock size={11} strokeWidth={1.8} aria-hidden="true" />
                          {time}
                        </span>
                      )}
                    </div>
                    <div className="mew-search-hit-meta">
                      <span className="mew-search-hit-id" title={hit.sessionId}>
                        {hit.sessionId.slice(0, 8)}
                      </span>
                      <span className="mew-search-hit-count">{hit.matches.length} 条命中</span>
                    </div>
                    <div className="mew-search-matches" role="presentation">
                      {entries.map(({ match, flatIndex }) => {
                        const active = activeIndex === flatIndex;
                        return (
                          <button
                            key={`${hit.sessionId}-${flatIndex}`}
                            id={`${listId}-opt-${flatIndex}`}
                            type="button"
                            role="option"
                            tabIndex={-1}
                            aria-selected={active}
                            className="mew-search-match"
                            data-testid="search-match"
                            data-active={active ? 'true' : undefined}
                            onMouseEnter={() => setActiveIndex(flatIndex)}
                            onMouseOver={() => setActiveIndex(flatIndex)}
                            onClick={() => {
                              setActiveIndex(flatIndex);
                              onOpen(hit, match);
                            }}
                          >
                            <span
                              className="mew-search-role"
                              data-role={match.role === 'user' ? 'user' : 'assistant'}
                            >
                              {match.role === 'user' ? '你' : '助手'}
                            </span>
                            <span className="mew-search-snippet">
                              {highlight(match.snippet, shownQuery)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
