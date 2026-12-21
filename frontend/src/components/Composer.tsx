import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUp, CornerDownLeft, FileText, LoaderCircle, Square } from 'lucide-react';
import type { CommandInfo } from '../stores/ui';

/** @ 补全：输入防抖与最多展示条数。 */
const MENTION_DEBOUNCE_MS = 150;
const MENTION_LIMIT = 8;
/** @ 必须在开头或空白之后（邮箱 `a@b` 不触发）；query 为 @ 后的非空白、非 @ 字符。 */
const MENTION_TRIGGER_RE = /(?:^|\s)@([^\s@]*)$/;

interface MentionTrigger {
  /** `@` 在文本中的下标。 */
  atIndex: number;
  /** 光标位置（即 query 末尾）。 */
  caret: number;
  query: string;
}

/** 从「光标前文本」识别 @ 补全触发；仅看文本，不含 IME/disabled 等外部条件。 */
function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const cursor = Math.min(Math.max(caret, 0), text.length);
  const before = text.slice(0, cursor);
  const match = MENTION_TRIGGER_RE.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  return { query, caret: cursor, atIndex: before.length - query.length - 1 };
}

type MentionStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

/**
 * 输入区：Enter 发送、Shift+Enter 换行；以 / 开头时按前缀提示命令；流式时可停止。
 * 传入 `searchFiles` 时启用 @ 文件补全：光标前 `(?:^|\s)@query` 打开浮层，防抖查询，
 * 方向键选择、Enter/Tab 采用为 `@path `、Esc 或失焦关闭；不传时行为与旧版完全一致。
 */
export function Composer(props: {
  /** 返回 false 表示没发出去：输入框恢复原文，避免草稿被吞。 */
  onSend: (text: string) => boolean | void | Promise<boolean | void>;
  onStop?: () => void;
  streaming?: boolean;
  commands?: CommandInfo[];
  /** true = 暂时不能发送（如未连接），但输入框仍可打字。 */
  disabled?: boolean;
  /** @ 文件补全：按 query 返回相对路径（如 `frontend/src/App.tsx`）；缺省时不启用 @ 补全。 */
  searchFiles?: (query: string) => Promise<string[]>;
}) {
  const [text, setText] = useState('');
  /** 光标位置（textarea 的 selectionStart），用于判断光标前是否处于 @query 中。 */
  const [caret, setCaret] = useState(0);
  /** IME composition 期间不触发、不拦截按键。 */
  const [composing, setComposing] = useState(false);
  /** 被 Esc / 点击外部 / 失焦收起；输入或重新聚焦后恢复。 */
  const [dismissed, setDismissed] = useState(false);
  const [items, setItems] = useState<string[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [mentionStatus, setMentionStatus] = useState<MentionStatus>('idle');
  /** 已落屏结果对应的 query；用于区分「还在防抖/请求中」与「已有结果」。 */
  const [resultQuery, setResultQuery] = useState<string | null>(null);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** 请求序号：只有最新一次请求的结果能落屏，防止慢响应覆盖新结果。 */
  const seqRef = useRef(0);
  /** 采用补全后需要恢复的光标位置（受控 textarea 需在文本落屏后再设置 selectionRange）。 */
  const pendingCaretRef = useRef<number | null>(null);
  const searchFilesRef = useRef(props.searchFiles);
  const listId = useId();

  // 用 ref 读取最新 searchFiles，避免装配层传内联函数时每次渲染都重置防抖/重发请求。
  useEffect(() => {
    searchFilesRef.current = props.searchFiles;
  }, [props.searchFiles]);

  const searchFiles = props.searchFiles;
  const mentionEnabled = typeof searchFiles === 'function' && !props.disabled;

  const trigger = useMemo<MentionTrigger | null>(() => {
    if (!mentionEnabled || composing) return null;
    return findMentionTrigger(text, caret);
  }, [mentionEnabled, composing, text, caret]);

  const menuOpen = trigger !== null && !dismissed;
  const query = trigger?.query ?? null;
  const settled = query !== null && resultQuery === query;
  const visibleItems = settled && mentionStatus === 'ready' ? items : [];
  const mentionLoading = menuOpen && !settled;
  const mentionEmpty = settled && mentionStatus === 'empty';
  const mentionError = settled && mentionStatus === 'error';

  const canSend = text.trim().length > 0 && !props.disabled;
  const hints =
    text.startsWith('/') && props.commands
      ? props.commands.filter((c) => c.name.startsWith(text.split(/\s/)[0] ?? ''))
      : [];

  // 自动撑高（最大 6 行左右），收空后回到一行；采用补全后顺带恢复焦点与光标。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
    if (pendingCaretRef.current !== null) {
      const pos = Math.min(pendingCaretRef.current, el.value.length);
      pendingCaretRef.current = null;
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }, [text]);

  // 查询/开关变化：短防抖后调 searchFiles；清理定时器并递增序号，过期响应直接丢弃。
  useEffect(() => {
    if (!menuOpen || query === null) {
      seqRef.current += 1;
      setItems([]);
      setActiveIndex(-1);
      setMentionStatus('idle');
      setResultQuery(null);
      return;
    }
    const seq = ++seqRef.current;
    setItems([]);
    setActiveIndex(-1);
    setMentionStatus('loading');
    setResultQuery(null);

    const timer = window.setTimeout(() => {
      const search = searchFilesRef.current;
      if (!search) return;
      let request: Promise<string[]>;
      try {
        request = Promise.resolve(search(query));
      } catch {
        if (seq !== seqRef.current) return;
        setItems([]);
        setActiveIndex(-1);
        setMentionStatus('error');
        setResultQuery(query);
        return;
      }
      request.then(
        (results) => {
          if (seq !== seqRef.current) return;
          const list = Array.isArray(results) ? results.slice(0, MENTION_LIMIT) : [];
          setItems(list);
          setActiveIndex(list.length > 0 ? 0 : -1);
          setMentionStatus(list.length > 0 ? 'ready' : 'empty');
          setResultQuery(query);
        },
        () => {
          if (seq !== seqRef.current) return;
          setItems([]);
          setActiveIndex(-1);
          setMentionStatus('error');
          setResultQuery(query);
        },
      );
    }, MENTION_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [menuOpen, query]);

  // 卸载时让在途响应失效。
  useEffect(
    () => () => {
      seqRef.current += 1;
    },
    [],
  );

  // 浮层打开时点击外部关闭（点内部不清）。
  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setDismissed(true);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [menuOpen]);

  // 活动项变化时滚动到最近可见位置（jsdom 等环境可能没有 scrollIntoView）。
  useEffect(() => {
    if (!menuOpen || activeIndex < 0 || visibleItems.length === 0) return;
    const menu = menuRef.current;
    if (!menu) return;
    const el = menu.querySelector<HTMLElement>('[data-active="true"]');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [menuOpen, activeIndex, visibleItems.length]);

  function syncCaret(el: HTMLTextAreaElement) {
    const pos = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
    setCaret(Math.min(Math.max(pos, 0), el.value.length));
  }

  /** 采用某条路径：把光标前的 `@query` 精确替换为 `@path `，保留光标后的文本并移动光标。 */
  function adopt(path: string) {
    if (!trigger) return;
    const before = text.slice(0, trigger.atIndex);
    const after = text.slice(trigger.caret);
    const inserted = `@${path} `;
    const nextText = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    pendingCaretRef.current = nextCaret;
    seqRef.current += 1;
    setText(nextText);
    setCaret(nextCaret);
    setItems([]);
    setActiveIndex(-1);
    setMentionStatus('idle');
    setResultQuery(null);
    setDismissed(true);
  }

  function closeMention() {
    setDismissed(true);
  }

  async function send() {
    if (!canSend) return;
    const draft = text;
    setText('');
    setCaret(0);
    pendingCaretRef.current = null;
    setItems([]);
    setActiveIndex(-1);
    setMentionStatus('idle');
    setResultQuery(null);
    const accepted = await props.onSend(draft);
    // 发送失败（409 忙/网络错误）时把草稿放回输入框；期间用户已打新内容就不覆盖
    if (accepted === false) {
      setText((current) => (current.length > 0 ? current : draft));
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const isIme = e.nativeEvent.isComposing || composing;

    // 补全浮层打开时接管导航/采用/Esc；IME 组合期间一律不拦截。
    if (menuOpen && !isIme) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (visibleItems.length > 0) {
          setActiveIndex((prev) => {
            if (prev < 0 || prev >= visibleItems.length - 1) return 0;
            return prev + 1;
          });
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (visibleItems.length > 0) {
          setActiveIndex((prev) => {
            if (prev <= 0 || prev >= visibleItems.length) return visibleItems.length - 1;
            return prev - 1;
          });
        }
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        // 浮层打开时阻止默认发送/换行/焦点移出；有结果则采用当前选中项。
        e.preventDefault();
        if (visibleItems.length > 0) {
          const index = activeIndex >= 0 && activeIndex < visibleItems.length ? activeIndex : 0;
          const target = visibleItems[index];
          if (target !== undefined) adopt(target);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMention();
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !isIme) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <div className="mew-composer" ref={rootRef}>
      {hints.length > 0 && (
        <div className="mew-cmd-hints" role="listbox" aria-label="命令提示">
          {hints.map((c) => (
            <div className="mew-cmd-hint" key={c.name} role="option" aria-selected="false">
              <code>{c.name}</code>
              <span>{c.description}</span>
            </div>
          ))}
        </div>
      )}
      <div className="mew-composer-box">
        {menuOpen && (
          <div
            ref={menuRef}
            id={listId}
            className="mew-mention-menu"
            data-testid="mention-menu"
            role="listbox"
            aria-label="文件补全"
          >
            {mentionLoading && (
              <div className="mew-mention-status" role="status" data-testid="mention-status">
                <LoaderCircle
                  className="mew-mention-spinner"
                  size={13}
                  strokeWidth={1.9}
                  aria-hidden="true"
                />
                <span>搜索中…</span>
              </div>
            )}
            {mentionError && (
              <div
                className="mew-mention-status mew-mention-status-error"
                role="status"
                data-testid="mention-status"
              >
                <span>文件搜索失败，可按 Esc 关闭</span>
              </div>
            )}
            {mentionEmpty && (
              <div
                className="mew-mention-status mew-mention-status-empty"
                role="status"
                data-testid="mention-status"
              >
                <span>没有匹配的文件</span>
              </div>
            )}
            {!mentionLoading &&
              !mentionError &&
              !mentionEmpty &&
              visibleItems.map((path, index) => {
                const active = index === activeIndex;
                return (
                  <button
                    key={`${path}-${index}`}
                    id={`${listId}-opt-${index}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={active}
                    className="mew-mention-item"
                    data-testid="mention-item"
                    data-path={path}
                    data-active={active ? 'true' : undefined}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setActiveIndex(index);
                    }}
                    onClick={() => {
                      setActiveIndex(index);
                      adopt(path);
                    }}
                  >
                    <FileText
                      className="mew-mention-icon"
                      size={13}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                    <span className="mew-mention-path">{path}</span>
                  </button>
                );
              })}
          </div>
        )}
        <textarea
          ref={inputRef}
          data-testid="composer-input"
          className="mew-composer-input"
          rows={1}
          placeholder={props.disabled ? '未连接，恢复后可发送…' : '给 mewcode 说点什么…'}
          value={text}
          aria-label="输入消息"
          aria-autocomplete={mentionEnabled ? 'list' : undefined}
          aria-controls={menuOpen ? listId : undefined}
          aria-activedescendant={
            menuOpen && visibleItems.length > 0 && activeIndex >= 0 && activeIndex < visibleItems.length
              ? `${listId}-opt-${activeIndex}`
              : undefined
          }
          onChange={(e) => {
            const el = e.currentTarget;
            // 某些输入法只在原生 input 事件上标 isComposing（没有 compositionstart 时兜底）。
            if ((e.nativeEvent as { isComposing?: boolean }).isComposing === true) {
              setComposing(true);
            }
            setText(el.value);
            syncCaret(el);
            setDismissed(false);
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={(e) => syncCaret(e.currentTarget)}
          onClick={(e) => syncCaret(e.currentTarget)}
          onSelect={(e) => syncCaret(e.currentTarget)}
          onFocus={(e) => {
            syncCaret(e.currentTarget);
            setDismissed(false);
          }}
          onBlur={() => setDismissed(true)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => {
            setComposing(false);
            setText(e.currentTarget.value);
            syncCaret(e.currentTarget);
          }}
        />
        <div className="mew-composer-bar">
          <div className="mew-composer-hints" aria-hidden="true">
            <span>
              <CornerDownLeft size={11} strokeWidth={1.9} />
              Enter 发送
            </span>
            <span>Shift+Enter 换行</span>
            <span>
              <span className="mew-kbd">/</span> 命令
            </span>
            {mentionEnabled && (
              <span>
                <span className="mew-kbd">@</span> 文件
              </span>
            )}
          </div>
          <div className="mew-composer-actions">
            {props.streaming && (
              <button type="button" className="mew-stop-btn" onClick={() => props.onStop?.()}>
                <Square size={11} strokeWidth={2.4} fill="currentColor" />
                停止
              </button>
            )}
            <button
              type="button"
              className="mew-send-btn"
              disabled={!canSend}
              onClick={() => void send()}
              aria-label="发送"
            >
              <ArrowUp size={13} strokeWidth={2.2} />
              发送
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
