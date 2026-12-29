/**
 * 应用骨架（M6-A）：顶栏（当前会话/工作区 + 操作 + 连接状态）、左侧会话栏（品牌 + 会话列表）、
 * 主区时间线、底部输入区。组件只消费 store，不直接发请求——网络动作统一由 App 装配层注入。
 *
 * 会话管理（M6 后续）：会话项右侧「…」菜单（并保留右键菜单）提供重命名 / 置顶 / 归档 /
 * 只读观察 / 删除；重命名走 inline 输入，删除走确认弹层。所有管理回调均为可选，未注入
 * 对应回调时不显示对应入口；`readOnly`（只读观察窗）下隐藏全部管理入口，仅保留右键
 * 「在新窗口打开（只读）」。
 */
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronLeft,
  Download,
  Eye,
  FolderClosed,
  GitFork,
  Menu as MenuIcon,
  MoreHorizontal,
  Moon,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  SquareTerminal,
  Sun,
  Terminal,
  Trash2,
} from 'lucide-react';
import { Menu } from '@mantine/core';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  DEFAULT_SIDEBAR_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampNumber,
  setPref,
  usePrefs,
} from '../lib/prefs';
import { startPointerResize } from '../lib/resizeDrag';
import { useSessionStore } from '../stores/session';
import { SearchPanel, type SearchFn } from './SearchPanel';
import { PanelCloseContext, persistPanelOpen, readPanelOpen } from './RightPanel';
import { groupSessions, type SessionSummary } from '../lib/sessionGroups';
import type { SearchHit, SearchMatch } from '../types/protocol';

export type LinkState = 'online' | 'reconnecting' | 'offline' | 'unauthorized';

export function statusLabel(state: LinkState): string {
  switch (state) {
    case 'online':
      return '已连接';
    case 'reconnecting':
      return '重连中…';
    case 'unauthorized':
      return '令牌无效';
    default:
      return '未连接';
  }
}

/** 路径压缩成「末两级」，完整路径放 title，顶栏只占一小段。 */
export function shortCwd(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return '';
  return parts.length <= 2 ? parts.join('/') : `…/${parts.slice(-2).join('/')}`;
}

/** 本地时间：今天显示 HH:mm，更早显示 MM-DD。 */
export function sessionMetaTime(updatedAt: number | undefined, now = Date.now()): string {
  if (!updatedAt || !Number.isFinite(updatedAt)) return '';
  const date = new Date(updatedAt);
  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 回调既可能是同步 void，也可能是 Promise：统一识别，避免把同步实现拖进微任务导致测试/焦点抖动。 */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * 执行可能同步/异步的管理动作：
 *  - 同步抛错或 Promise reject → onError（行内错误提示）；
 *  - 成功 → onSuccess。
 */
function invokeMaybeAsync(
  action: () => Promise<unknown> | void,
  onError: () => void,
  onSuccess?: () => void,
): void {
  let result: Promise<unknown> | void;
  try {
    result = action();
  } catch {
    onError();
    return;
  }
  if (isThenable(result)) {
    Promise.resolve(result).then(
      () => onSuccess?.(),
      () => onError(),
    );
  } else {
    onSuccess?.();
  }
}

/** 行内重命名输入框：Enter 提交、Esc 取消、blur 仅在值变化时提交；失败保留输入并允许重试。 */
function SessionRenameField(props: {
  initialTitle: string;
  onClose: () => void;
  onSubmit: (title: string) => Promise<unknown> | void;
}) {
  const { initialTitle, onClose, onSubmit } = props;
  const [value, setValue] = useState(initialTitle);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const initialRef = useRef(initialTitle);
  const submittingRef = useRef(false);
  const doneRef = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select?.();
  }, []);

  /** 关闭编辑态（成功后 onClose 让父级卸载本组件；Esc / 未变化 blur 同路径）。 */
  function finish() {
    if (doneRef.current) return;
    doneRef.current = true;
    onClose();
  }

  function submit() {
    if (doneRef.current || submittingRef.current) return;
    const next = value.trim();
    // 未变化（含 trim 后相同）不发起请求，直接关闭；空串是有意义的「清除重命名覆盖」。
    if (next === initialRef.current.trim()) {
      finish();
      return;
    }
    setError(null);
    let result: Promise<unknown> | void;
    try {
      result = onSubmit(next);
    } catch {
      setError('重命名失败');
      return;
    }
    if (isThenable(result)) {
      submittingRef.current = true;
      setSubmitting(true);
      Promise.resolve(result).then(
        () => {
          submittingRef.current = false;
          finish();
        },
        () => {
          submittingRef.current = false;
          setSubmitting(false);
          setError('重命名失败');
          // 失败后保留输入并重新聚焦（提交中 input 被禁用会丢焦点），方便直接重试。
          window.setTimeout(() => {
            if (!doneRef.current) inputRef.current?.focus();
          }, 0);
        },
      );
    } else {
      finish();
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    // 提交中（含输入框已禁用但事件仍被派发的场景）忽略 Enter / Esc，避免中途取消或重复提交。
    if (doneRef.current || submittingRef.current) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      submit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finish();
    }
  }

  function handleBlur() {
    // 提交中禁用输入 / 已经结束（Esc、成功后卸载）都不再触发 blur 提交。
    if (doneRef.current || submittingRef.current) return;
    submit();
  }

  return (
    <div className="mew-session mew-session-editing" data-testid="session-rename-row">
      <div className="mew-session-row">
        <input
          ref={inputRef}
          type="text"
          className="mew-session-rename-input"
          data-testid="session-rename-input"
          aria-label="重命名会话"
          aria-invalid={error ? true : undefined}
          value={value}
          disabled={submitting}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
        />
      </div>
      {error && (
        <div className="mew-session-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

interface SessionRowProps {
  session: SessionSummary;
  active: boolean;
  readOnly: boolean;
  menuOpened: boolean;
  renaming: boolean;
  onMenuChange: (sessionId: string, opened: boolean) => void;
  onSwitch: (sessionId: string) => void;
  onStartRename: (sessionId: string) => void;
  onCloseRename: () => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<unknown> | void;
  onObserve?: (sessionId: string) => void;
  onTogglePin?: (sessionId: string, pinned: boolean) => Promise<unknown> | void;
  onToggleArchive?: (sessionId: string, archived: boolean) => Promise<unknown> | void;
  onRequestDelete?: (session: SessionSummary) => void;
}

/**
 * 单个会话项：div 容器（避免 button 嵌套 button）+ 主按钮 + 右侧「…」菜单触发按钮。
 * 只读观察窗不渲染「…」，仅保留右键「在新窗口打开（只读）」（若注入 onObserve）。
 */
function SessionRow(props: SessionRowProps) {
  const { session, active, readOnly, menuOpened, renaming } = props;
  const { sessionId } = session;
  const [actionError, setActionError] = useState<string | null>(null);
  const title = session.title || '新会话';
  const metaTime = sessionMetaTime(session.updatedAt);
  const isReadOnly = readOnly === true;
  // 管理入口：只读观察窗全部隐藏；对应回调未注入时不显示对应条目。
  const canRename = !isReadOnly && typeof props.onRenameSession === 'function';
  const canPin = !isReadOnly && typeof props.onTogglePin === 'function';
  const canArchive = !isReadOnly && typeof props.onToggleArchive === 'function';
  const canDelete = !isReadOnly && typeof props.onRequestDelete === 'function';
  const canObserve = typeof props.onObserve === 'function';
  const pinned = session.pinned === true;
  const archived = session.archived === true;

  function invoke(action: () => Promise<unknown> | void) {
    setActionError(null);
    invokeMaybeAsync(
      action,
      () => setActionError('操作失败，请重试'),
      () => setActionError(null),
    );
  }

  const mainButton = (
    <button
      type="button"
      className="mew-session"
      data-testid="session-item"
      data-active={active}
      data-readonly={isReadOnly}
      aria-current={active ? 'true' : undefined}
      title={title}
      onClick={isReadOnly ? undefined : () => props.onSwitch(sessionId)}
    >
      <div className="mew-session-row">
        <span className="mew-session-title">{title}</span>
      </div>
      {(typeof session.messageCount === 'number' || metaTime || session.fork) && (
        <div className="mew-session-meta">
          {session.fork && (
            <span
              className="mew-session-fork"
              data-testid="session-fork-badge"
              title={`分叉自「${session.fork.sourceTitle || '另一会话'}」`}
            >
              <GitFork size={11} strokeWidth={1.9} aria-hidden="true" />
              分叉
            </span>
          )}
          {typeof session.messageCount === 'number' && <span>{session.messageCount} 条</span>}
          {typeof session.messageCount === 'number' && metaTime && (
            <span className="mew-session-dot" aria-hidden="true" />
          )}
          {metaTime && <span>{metaTime}</span>}
        </div>
      )}
      {actionError && (
        <div className="mew-session-error" role="alert">
          {actionError}
        </div>
      )}
    </button>
  );

  // 只读观察窗：没有任何管理入口，仅保留原有右键「在新窗口打开（只读）」。
  if (isReadOnly) {
    return (
      <div
        className="mew-session-item"
        data-testid="session-row"
        data-session-id={sessionId}
        data-readonly="true"
      >
        {canObserve ? (
          <Menu
            opened={menuOpened}
            onChange={(opened) => props.onMenuChange(sessionId, opened)}
            position="right-start"
            offset={4}
            withinPortal
            shadow="md"
            width={196}
          >
            <Menu.ContextMenu>{mainButton}</Menu.ContextMenu>
            <Menu.Dropdown>
              <Menu.Item
                data-testid="session-menu-observe"
                leftSection={<Eye size={14} strokeWidth={1.9} />}
                onClick={() => {
                  props.onMenuChange(sessionId, false);
                  props.onObserve?.(sessionId);
                }}
              >
                在新窗口打开（只读）
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        ) : (
          mainButton
        )}
      </div>
    );
  }

  // 重命名中：inline 输入框替换标题行（不再是 button，点击输入框不会切换会话）。
  if (renaming && canRename) {
    return (
      <div
        className="mew-session-item"
        data-testid="session-row"
        data-session-id={sessionId}
        data-active={active}
      >
        <SessionRenameField
          initialTitle={session.title ?? ''}
          onClose={props.onCloseRename}
          onSubmit={(nextTitle) => props.onRenameSession?.(sessionId, nextTitle)}
        />
      </div>
    );
  }

  const menuItems: ReactNode[] = [];
  if (canRename) {
    menuItems.push(
      <Menu.Item
        key="rename"
        data-testid="session-menu-rename"
        leftSection={<Pencil size={14} strokeWidth={1.9} />}
        onClick={() => {
          props.onMenuChange(sessionId, false);
          props.onStartRename(sessionId);
        }}
      >
        重命名
      </Menu.Item>,
    );
  }
  if (canPin) {
    menuItems.push(
      <Menu.Item
        key="pin"
        data-testid="session-menu-pin"
        leftSection={
          pinned ? <PinOff size={14} strokeWidth={1.9} /> : <Pin size={14} strokeWidth={1.9} />
        }
        onClick={() => {
          props.onMenuChange(sessionId, false);
          invoke(() => props.onTogglePin?.(sessionId, !pinned));
        }}
      >
        {pinned ? '取消置顶' : '置顶'}
      </Menu.Item>,
    );
  }
  if (canArchive) {
    menuItems.push(
      <Menu.Item
        key="archive"
        data-testid="session-menu-archive"
        leftSection={
          archived ? (
            <ArchiveRestore size={14} strokeWidth={1.9} />
          ) : (
            <Archive size={14} strokeWidth={1.9} />
          )
        }
        onClick={() => {
          props.onMenuChange(sessionId, false);
          invoke(() => props.onToggleArchive?.(sessionId, !archived));
        }}
      >
        {archived ? '取消归档' : '归档'}
      </Menu.Item>,
    );
  }
  if (canObserve) {
    menuItems.push(
      <Menu.Item
        key="observe"
        data-testid="session-menu-observe"
        leftSection={<Eye size={14} strokeWidth={1.9} />}
        onClick={() => {
          props.onMenuChange(sessionId, false);
          props.onObserve?.(sessionId);
        }}
      >
        在新窗口打开（只读）
      </Menu.Item>,
    );
  }
  if (canDelete) {
    if (menuItems.length > 0) menuItems.push(<Menu.Divider key="delete-divider" />);
    menuItems.push(
      <Menu.Item
        key="delete"
        data-testid="session-menu-delete"
        className="mew-menu-item-danger"
        color="red"
        leftSection={<Trash2 size={14} strokeWidth={1.9} />}
        onClick={() => {
          props.onMenuChange(sessionId, false);
          props.onRequestDelete?.(session);
        }}
      >
        删除会话
      </Menu.Item>,
    );
  }

  // 没有任何菜单条目：不渲染 Menu，也不提供「…」触发按钮。
  if (menuItems.length === 0) {
    return (
      <div
        className="mew-session-item"
        data-testid="session-row"
        data-session-id={sessionId}
        data-active={active}
      >
        {mainButton}
      </div>
    );
  }

  return (
    <div
      className="mew-session-item has-menu"
      data-testid="session-row"
      data-session-id={sessionId}
      data-active={active}
      onContextMenu={(event) => {
        event.preventDefault();
        props.onMenuChange(sessionId, true);
      }}
    >
      {mainButton}
      <Menu
        opened={menuOpened}
        onChange={(opened) => props.onMenuChange(sessionId, opened)}
        position="right-start"
        offset={4}
        withinPortal
        shadow="md"
        width={196}
      >
        <Menu.Target>
          <button
            type="button"
            className="mew-session-menu"
            data-testid="session-menu"
            aria-label="会话操作"
            title="会话操作"
            aria-haspopup="menu"
            aria-expanded={menuOpened}
          >
            <MoreHorizontal size={16} strokeWidth={2} />
          </button>
        </Menu.Target>
        <Menu.Dropdown>{menuItems}</Menu.Dropdown>
      </Menu>
    </div>
  );
}

export function Shell(props: {
  link: LinkState;
  children: ReactNode;
  footer?: ReactNode;
  aside?: ReactNode;
  /** 终端面板（spec C1）：挂在主区底部（输入区下方），开关在顶栏。 */
  terminal?: ReactNode;
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  onNewSession?: () => void;
  onExport?: () => void;
  /** 观察窗：隐藏会改状态的操作，右键会话可开只读观察窗。 */
  readOnly?: boolean;
  onObserve?: (sessionId: string) => void;
  /** 重命名会话；提交空串表示清除重命名覆盖（回到自动标题）。失败可 reject，Shell 行内提示并允许重试。 */
  onRenameSession?: (sessionId: string, title: string) => Promise<unknown> | void;
  /** 置顶 / 取消置顶。 */
  onTogglePin?: (sessionId: string, pinned: boolean) => Promise<unknown> | void;
  /** 归档 / 取消归档。 */
  onToggleArchive?: (sessionId: string, archived: boolean) => Promise<unknown> | void;
  /** 删除会话；失败可 reject，Shell 确认弹层内提示。 */
  onDeleteSession?: (sessionId: string) => Promise<unknown> | void;
  /** 跨会话搜索命中：装配层负责切会话并跳到消息锚点。 */
  onOpenSearchHit?: (hit: SearchHit, match: SearchMatch) => void;
  /** 搜索请求注入（默认用 SearchPanel 内置的 api.search）。 */
  onSearch?: SearchFn;
  /** 当前工作目录（来自 connected 事件），显示在顶栏会话名旁。 */
  cwd?: string | null;
  /** 切换工作区（桌面端弹出目录选择框）；不传时顶栏工作区只读展示。 */
  onSelectWorkspace?: () => void;
  /** 当前生效的明暗方案与切换回调（不传则不显示切换按钮）。 */
  theme?: 'light' | 'dark';
  onToggleTheme?: () => void;
  /** 打开应用设置（快捷键表、主题等）；不传则不显示侧栏入口。 */
  onOpenSettings?: () => void;
}) {
  const sessions = useSessionStore((s) => s.sessions);
  const currentId = useSessionStore((s) => s.currentId);
  // 会话菜单（「…」或右键打开）：记录当前打开菜单的会话；同一时刻只开一个。
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const setCurrent = useSessionStore((s) => s.setCurrent);
  const currentTitle = sessions.find((s) => s.sessionId === currentId)?.title?.trim() ?? '';
  const [drawerOpen, setDrawerOpen] = useState(() => {
    if (typeof window === 'undefined') return true;
    return window.innerWidth > 900;
  });
  const prefs = usePrefs();
  const sidebarWidth = clampNumber(prefs.sidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarResizerRef = useRef<HTMLDivElement>(null);
  const sidebarDragRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
    maxWidth: number;
  } | null>(null);
  const sidebarDragCleanupRef = useRef<(() => void) | null>(null);

  const sidebarMaxWidth = () =>
    typeof window !== 'undefined'
      ? Math.max(
          SIDEBAR_MIN_WIDTH,
          Math.min(SIDEBAR_MAX_WIDTH, Math.round(window.innerWidth * 0.46)),
        )
      : SIDEBAR_MAX_WIDTH;

  // 卸载时清理可能仍在进行的侧栏拖拽监听。
  useEffect(
    () => () => {
      sidebarDragCleanupRef.current?.();
      sidebarDragCleanupRef.current = null;
    },
    [],
  );

  /**
   * 拖拽侧栏右边缘：向左变宽、向右变窄。
   * 拖拽中直接改 aside 的宽度（不走 React 状态，避免每次 pointermove 重渲染整棵 Shell），
   * 松手后才写入本机偏好；失焦/取消会按最后宽度提交并清理游标。
   */
  const beginSidebarResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const maxWidth = sidebarMaxWidth();
      const startWidth = clampNumber(sidebarWidth, SIDEBAR_MIN_WIDTH, maxWidth);
      sidebarDragRef.current = {
        startX: event.clientX,
        startWidth,
        currentWidth: startWidth,
        maxWidth,
      };
      sidebarDragCleanupRef.current = startPointerResize(event, {
        axis: 'horizontal',
        onMove: (clientX) => {
          const drag = sidebarDragRef.current;
          if (!drag) return;
          const next = clampNumber(
            Math.round(drag.startWidth + (clientX - drag.startX)),
            SIDEBAR_MIN_WIDTH,
            drag.maxWidth,
          );
          drag.currentWidth = next;
          const aside = sidebarRef.current;
          if (aside) {
            aside.style.width = `${next}px`;
            aside.style.flexBasis = `${next}px`;
          }
          sidebarResizerRef.current?.setAttribute('aria-valuenow', String(next));
        },
        onEnd: () => {
          const drag = sidebarDragRef.current;
          sidebarDragRef.current = null;
          sidebarDragCleanupRef.current = null;
          if (drag) setPref('sidebarWidth', drag.currentWidth);
        },
      });
    },
    [sidebarWidth],
  );

  /** 键盘微调：←/→ 16px（Shift 48px），Home/End 到最小/最大；双击复位 272px。 */
  const handleSidebarResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const maxWidth = sidebarMaxWidth();
    const step = event.shiftKey ? 48 : 16;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = sidebarWidth - step;
    else if (event.key === 'ArrowRight') next = sidebarWidth + step;
    else if (event.key === 'Home') next = SIDEBAR_MIN_WIDTH;
    else if (event.key === 'End') next = maxWidth;
    if (next === null) return;
    event.preventDefault();
    setPref('sidebarWidth', clampNumber(next, SIDEBAR_MIN_WIDTH, maxWidth));
  };

  const resetSidebarWidth = () => {
    setPref('sidebarWidth', clampNumber(DEFAULT_SIDEBAR_WIDTH, SIDEBAR_MIN_WIDTH, sidebarMaxWidth()));
  };
  // 右面板新装/无记录时默认收起；用户显式开关后以 localStorage 为准（readPanelOpen 已处理）。
  const [panelOpen, setPanelOpen] = useState<boolean>(() => readPanelOpen());
  // 侧栏底部回收站视图：归档的对话只在这里出现（照 Reasonix 的回收站图标）。
  const [recycleOpen, setRecycleOpen] = useState(false);
  // inline 重命名：同一时刻只编辑一个会话。
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // 删除确认弹层：目标会话 + 提交中 / 错误状态。
  const [deleteTarget, setDeleteTarget] = useState<{
    sessionId: string;
    title: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletingRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      if (window.innerWidth > 900) setDrawerOpen(true);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 底部搜索图标与命令面板的「搜索会话」命令共用：聚焦侧栏搜索输入
  // （SearchPanel 在 .mew-search 内渲染 input）。Ctrl+K / ⌘K 已交给全局命令面板。
  function focusSearchInput(): boolean {
    const input = document.querySelector<HTMLInputElement>('.mew-search input');
    if (!input) return false;
    input.focus();
    input.select?.();
    return true;
  }

  function handleSearchJump() {
    if (typeof window === 'undefined') return;
    if (window.innerWidth <= 900) {
      // 窄屏下侧栏是抽屉：先打开再聚焦，等布局切换后再 focus。
      setDrawerOpen(true);
      window.setTimeout(() => {
        focusSearchInput();
      }, 0);
    } else {
      focusSearchInput();
    }
  }

  // 删除确认弹层：Esc 关闭（提交中不关闭，避免请求失败后错误无处展示）。
  useEffect(() => {
    if (!deleteTarget) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (deletingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      setDeleteTarget(null);
      setDeleteError(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [deleteTarget]);

  function closeDrawerOnMobile() {
    if (typeof window !== 'undefined' && window.innerWidth <= 900) setDrawerOpen(false);
  }

  function togglePanel() {
    setPanelOpen((open) => {
      const next = !open;
      persistPanelOpen(next);
      return next;
    });
  }

  function closePanel() {
    setPanelOpen(false);
    persistPanelOpen(false);
  }

  function handleMenuChange(sessionId: string, opened: boolean) {
    setMenuFor((prev) => (opened ? sessionId : prev === sessionId ? null : prev));
  }

  function handleSwitch(sessionId: string) {
    closeDrawerOnMobile();
    setCurrent(sessionId);
  }

  function handleStartRename(sessionId: string) {
    setMenuFor(null);
    setRenamingId(sessionId);
  }

  function handleCloseRename() {
    setRenamingId(null);
  }

  function handleRequestDelete(session: SessionSummary) {
    setMenuFor(null);
    setDeleteError(null);
    deletingRef.current = false;
    setDeleting(false);
    setDeleteTarget({ sessionId: session.sessionId, title: session.title || '新会话' });
  }

  function closeDeleteDialog() {
    if (deletingRef.current) return;
    setDeleteTarget(null);
    setDeleteError(null);
  }

  function confirmDelete() {
    const target = deleteTarget;
    if (!target || deletingRef.current) return;
    const onDeleteSession = props.onDeleteSession;
    if (!onDeleteSession) {
      setDeleteTarget(null);
      return;
    }
    setDeleteError(null);
    deletingRef.current = true;
    setDeleting(true);
    invokeMaybeAsync(
      () => onDeleteSession(target.sessionId),
      () => {
        deletingRef.current = false;
        setDeleting(false);
        setDeleteError('删除失败，请重试');
      },
      () => {
        deletingRef.current = false;
        setDeleting(false);
        setDeleteTarget(null);
        setDeleteError(null);
        setRenamingId((prev) => (prev === target.sessionId ? null : prev));
        setMenuFor((prev) => (prev === target.sessionId ? null : prev));
        // 在回收站里删掉当前会话时，服务端会切到另一个进行中的会话；退出回收站才能看到新当前会话
        if (recycleOpen && target.sessionId === currentId) setRecycleOpen(false);
      },
    );
  }

  const groups = groupSessions(sessions);
  const archivedSessions = groups.find((group) => group.key === 'archived')?.sessions ?? [];
  const activeGroups = groups.filter((group) => group.key !== 'archived');
  const activeCount = sessions.length - archivedSessions.length;
  const visibleCount = recycleOpen ? archivedSessions.length : activeCount;
  const theme = props.theme ?? 'light';
  const isReadOnly = props.readOnly === true;

  const rowFor = (s: SessionSummary) => (
    <SessionRow
      key={s.sessionId}
      session={s}
      active={s.sessionId === currentId}
      readOnly={isReadOnly}
      menuOpened={menuFor === s.sessionId}
      renaming={renamingId === s.sessionId}
      onMenuChange={handleMenuChange}
      onSwitch={handleSwitch}
      onStartRename={handleStartRename}
      onCloseRename={handleCloseRename}
      onRenameSession={props.onRenameSession}
      onObserve={props.onObserve}
      onTogglePin={props.onTogglePin}
      onToggleArchive={props.onToggleArchive}
      onRequestDelete={props.onDeleteSession ? handleRequestDelete : undefined}
    />
  );

  return (
    <div className="mew-shell">
      <header className="mew-header">
        <div className="mew-header-left">
          <span
            className="mew-header-brand"
            role="img"
            aria-label="mewcode"
            data-testid="brand-mark"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <defs>
                <linearGradient
                  id="mew-brand-grad"
                  x1="2"
                  y1="3"
                  x2="22"
                  y2="21"
                  gradientUnits="userSpaceOnUse"
                >
                  <stop offset="0" style={{ stopColor: 'var(--brand-mark-from)' }} />
                  <stop offset="1" style={{ stopColor: 'var(--brand-mark-to)' }} />
                </linearGradient>
              </defs>
              <path
                d="M2.6 20.2V4.2L12 13.1 21.4 4.2V20.2H17.3V10.4L12 15.1 6.7 10.4V20.2Z"
                fill="url(#mew-brand-grad)"
              />
            </svg>
          </span>
          <button
            type="button"
            className="mew-btn mew-icon-btn mew-burger"
            aria-label="切换会话侧栏"
            title="切换会话侧栏"
            data-testid="toggle-sidebar"
            onClick={() => setDrawerOpen((open) => !open)}
          >
            <MenuIcon size={16} strokeWidth={1.9} />
          </button>
          {(currentTitle || props.cwd) && (
            <div className="mew-header-session">
              {currentTitle && currentTitle !== '新会话' && (
                <span className="mew-header-title" title={currentTitle}>
                  {currentTitle}
                </span>
              )}
              {props.cwd &&
                (props.onSelectWorkspace ? (
                  <button
                    type="button"
                    className="mew-header-cwd mew-header-cwd-btn"
                    data-testid="workspace-switch"
                    aria-label={`切换工作区（当前：${props.cwd}）`}
                    title={`切换工作区（当前：${props.cwd}）`}
                    onClick={props.onSelectWorkspace}
                  >
                    <FolderClosed size={11} strokeWidth={1.9} />
                    <span className="mew-header-cwd-text">{shortCwd(props.cwd)}</span>
                    <ChevronDown size={11} strokeWidth={2} className="mew-header-cwd-caret" />
                  </button>
                ) : (
                  <span
                    className="mew-header-cwd"
                    data-testid="workspace-path"
                    title={props.cwd}
                  >
                    <FolderClosed size={11} strokeWidth={1.9} />
                    {shortCwd(props.cwd)}
                  </span>
                ))}
            </div>
          )}
        </div>

        <div className="mew-header-right">
          {props.readOnly === true && (
            <span className="mew-readonly-badge" data-testid="readonly-badge">
              <Eye size={12} strokeWidth={2} />
              只读观察
            </span>
          )}
          {(props.onExport || (props.onToggleTerminal && props.readOnly !== true)) && (
            <div className="mew-header-group">
              {props.onToggleTerminal && props.readOnly !== true && (
                <button
                  type="button"
                  className={`mew-btn mew-icon-btn${props.terminalOpen ? ' is-active' : ''}`}
                  data-testid="toggle-terminal"
                  aria-label="终端"
                  aria-pressed={props.terminalOpen === true}
                  title="终端（Ctrl+`）"
                  onClick={() => props.onToggleTerminal?.()}
                >
                  <Terminal size={15} strokeWidth={1.9} />
                </button>
              )}
              {props.onExport && (
                <button
                  type="button"
                  className="mew-btn mew-icon-btn"
                  data-testid="export-session"
                  aria-label="导出会话为 Markdown"
                  title="导出为 Markdown"
                  onClick={() => props.onExport?.()}
                >
                  <Download size={15} strokeWidth={1.9} />
                </button>
              )}
            </div>
          )}
          <span className="mew-header-divider" aria-hidden="true" />
          <div className="mew-header-group">
            {props.onToggleTheme && (
              <button
                type="button"
                className="mew-btn mew-icon-btn"
                data-testid="theme-toggle"
                aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                onClick={() => props.onToggleTheme?.()}
              >
                {theme === 'dark' ? (
                  <Sun size={15} strokeWidth={1.9} />
                ) : (
                  <Moon size={15} strokeWidth={1.9} />
                )}
              </button>
            )}
            <button
              type="button"
              className={`mew-btn mew-icon-btn${panelOpen ? ' is-active' : ''}`}
              data-testid="toggle-panel"
              aria-label="切换右面板"
              aria-pressed={panelOpen}
              title={panelOpen ? '收起右面板' : '展开右面板'}
              onClick={togglePanel}
            >
              <PanelRight size={15} strokeWidth={1.9} />
            </button>
          </div>
          <span
            className="mew-conn"
            data-state={props.link}
            role="status"
            aria-live="polite"
            title={statusLabel(props.link)}
          >
            <span className="mew-conn-dot" aria-hidden="true" />
            <span className="mew-conn-label">{statusLabel(props.link)}</span>
          </span>
        </div>
      </header>

      <div className={`mew-body${drawerOpen ? ' is-drawer-open' : ''}`}>
        {drawerOpen && (
          <div
            className="mew-scrim"
            aria-hidden="true"
            onClick={() => {
              if (typeof window !== 'undefined' && window.innerWidth <= 900) setDrawerOpen(false);
            }}
          />
        )}
        <aside
          ref={sidebarRef}
          className={`mew-sidebar${drawerOpen ? ' is-open' : ' is-closed'}`}
          aria-label="会话列表"
          style={{ width: sidebarWidth, flexBasis: sidebarWidth }}
        >
          <div
            ref={sidebarResizerRef}
            className="mew-sidebar-resizer"
            data-testid="sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧栏宽度（方向键微调，双击重置）"
            aria-valuenow={sidebarWidth}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={sidebarMaxWidth()}
            tabIndex={0}
            title="拖动调整侧栏宽度（双击重置）"
            onPointerDown={beginSidebarResize}
            onKeyDown={handleSidebarResizeKeyDown}
            onDoubleClick={resetSidebarWidth}
          />
          <div className="mew-sidebar-head">
            <span className="mew-sidebar-head-meta">
              <span className="mew-sidebar-title">{recycleOpen ? '回收站' : '会话'}</span>
              {sessions.length > 0 && (
                <span
                  className="mew-sidebar-count"
                  title={recycleOpen ? `回收站里有 ${visibleCount} 个已归档会话` : `共 ${sessions.length} 个会话`}
                >
                  {visibleCount}
                </span>
              )}
            </span>
          </div>

          {props.readOnly !== true && (
            <button
              type="button"
              className="mew-new-btn"
              data-testid="new-session"
              onClick={() => {
                closeDrawerOnMobile();
                // 在回收站视图里新建：新会话属于进行中的会话，先退出回收站，否则新建后仍停在归档列表里看不到它。
                setRecycleOpen(false);
                props.onNewSession?.();
              }}
            >
              <Plus size={15} strokeWidth={2.2} />
              新建会话
            </button>
          )}

          {/* 侧栏搜索（spec Task 9）：浮层向下展开，不占滚动区高度 */}
          {props.onOpenSearchHit && <SearchPanel onOpen={props.onOpenSearchHit} search={props.onSearch} />}

          <div className="mew-sessions-scroll">
            {recycleOpen ? (
              <div className="mew-recycle" data-testid="recycle-view">
                <div className="mew-recycle-head">
                  <button
                    type="button"
                    className="mew-recycle-back"
                    data-testid="recycle-back"
                    aria-label="返回会话列表"
                    title="返回会话列表"
                    onClick={() => setRecycleOpen(false)}
                  >
                    <ChevronLeft size={14} strokeWidth={2} aria-hidden="true" />
                  </button>
                  <span className="mew-recycle-title">回收站</span>
                  <span className="mew-recycle-count">{archivedSessions.length}</span>
                </div>
                {archivedSessions.length === 0 ? (
                  <div className="mew-sidebar-empty mew-recycle-empty" data-testid="recycle-empty">
                    <Trash2 size={22} strokeWidth={1.6} />
                    <span>回收站是空的</span>
                    <small>归档的对话会出现在这里</small>
                  </div>
                ) : (
                  <div className="mew-session-list" data-testid="recycle-list">
                    <p className="mew-recycle-hint">归档的对话。点会话查看；右击或 ⋯ 可取消归档或删除。</p>
                    {archivedSessions.map(rowFor)}
                  </div>
                )}
              </div>
            ) : sessions.length === 0 ? (
              <div className="mew-sidebar-empty">
                <SquareTerminal size={22} strokeWidth={1.6} />
                <span>还没有会话</span>
              </div>
            ) : activeGroups.length === 0 ? (
              <div className="mew-sidebar-empty" data-testid="no-active-sessions">
                <SquareTerminal size={22} strokeWidth={1.6} />
                <span>没有进行中的会话</span>
                <small>归档的对话在“回收站”里</small>
                <button
                  type="button"
                  className="mew-btn mew-recycle-open-btn"
                  data-testid="recycle-empty-open"
                  onClick={() => setRecycleOpen(true)}
                >
                  <Trash2 size={12} strokeWidth={1.9} aria-hidden="true" />
                  打开回收站
                </button>
              </div>
            ) : (
              activeGroups.map((group) => (
                <div className="mew-session-group" key={group.key} data-group={group.key}>
                  <div className="mew-group-label">{group.label}</div>
                  <div className="mew-session-list">{group.sessions.map(rowFor)}</div>
                </div>
              ))
            )}
          </div>

          {(props.onOpenSettings || sessions.length > 0) && (
            <div className="mew-sidebar-foot" data-testid="sidebar-foot">
              <button
                type="button"
                className="mew-foot-btn"
                data-testid="sidebar-search"
                aria-label="搜索会话"
                data-tip="搜索会话"
                onClick={handleSearchJump}
              >
                <Search size={16} strokeWidth={1.9} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`mew-foot-btn${recycleOpen ? ' is-active' : ''}`}
                data-testid="recycle-open"
                aria-label={
                  archivedSessions.length > 0 ? `回收站（${archivedSessions.length} 个已归档会话）` : '回收站'
                }
                aria-pressed={recycleOpen}
                data-tip="回收站"
                onClick={() => {
                  setMenuFor(null);
                  setRecycleOpen((open) => !open);
                }}
              >
                <Trash2 size={16} strokeWidth={1.9} aria-hidden="true" />
                {archivedSessions.length > 0 && (
                  <span className="mew-foot-badge" aria-hidden="true">
                    {archivedSessions.length > 99 ? '99+' : archivedSessions.length}
                  </span>
                )}
              </button>
              {props.onOpenSettings && (
                <button
                  type="button"
                  className="mew-foot-btn"
                  data-testid="settings-open"
                  aria-label="设置"
                  data-tip="设置（Ctrl+,）"
                  onClick={props.onOpenSettings}
                >
                  <Settings size={16} strokeWidth={1.9} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </aside>

        <main className="mew-main">
          <div className="mew-main-body">{props.children}</div>
          {props.footer && <div className="mew-footer">{props.footer}</div>}
          {props.terminal}
        </main>

        {props.aside && panelOpen && (
          <PanelCloseContext.Provider value={closePanel}>
            <aside className="mew-aside" aria-label="右侧工作面板" data-testid="right-aside">
              {props.aside}
            </aside>
          </PanelCloseContext.Provider>
        )}
      </div>

      {deleteTarget && (
        <div
          className="mew-modal-backdrop"
          data-testid="delete-dialog-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDeleteDialog();
          }}
        >
          <div
            className="mew-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="mew-delete-dialog-title"
            aria-describedby="mew-delete-dialog-desc"
            data-testid="delete-dialog"
          >
            <h2 className="mew-modal-title" id="mew-delete-dialog-title">
              删除会话
            </h2>
            <p className="mew-modal-text" id="mew-delete-dialog-desc">
              确定删除会话「{deleteTarget.title}」吗？此操作不可恢复。
            </p>
            {deleteError && (
              <div className="mew-session-error" role="alert">
                {deleteError}
              </div>
            )}
            <div className="mew-modal-actions">
              <button
                type="button"
                className="mew-btn"
                data-testid="cancel-delete"
                autoFocus
                disabled={deleting}
                onClick={closeDeleteDialog}
              >
                取消
              </button>
              <button
                type="button"
                className="mew-btn mew-btn-danger"
                data-testid="confirm-delete"
                disabled={deleting}
                onClick={confirmDelete}
              >
                {deleting ? '删除中…' : '删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
