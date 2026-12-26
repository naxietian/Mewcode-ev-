/**
 * 全局命令面板（⌘K / Ctrl+K）。
 *
 * 负责全局快捷键开关、命令分组渲染、键盘导航与过滤；具体动作由 App 以回调注入，
 * 这样面板只调用 App/Shell 已经具备的真实能力，不为「能搜到」而虚构接口。
 *
 * 只读观察窗下 App 不会传入编辑类回调（新建、停止、切换会话、工作区、侧栏搜索），
 * 对应命令自然隐藏；主题、右侧面板与设置分区仍可使用。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Command,
  CornerDownLeft,
  FolderOpen,
  MessageSquare,
  Moon,
  PanelRight,
  Plus,
  Search,
  Square,
  Sun,
} from 'lucide-react';
import { SETTINGS_NAV } from './SettingsDialog';
import type { SettingsSectionId } from './SettingsDialog';
import type { SessionInfo } from '../types/protocol';

const GROUP_ACTIONS = '操作';
const GROUP_SETTINGS = '设置';
const GROUP_SESSIONS = '会话';

const LISTBOX_ID = 'mew-cmd-listbox';
const OPTION_ID_PREFIX = 'mew-cmd-option-';

interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  shortcut?: string;
  keywords: string[];
  icon: LucideIcon;
  run: () => void;
}

interface PaletteGroup {
  label: string;
  items: PaletteItem[];
}

interface IndexedPaletteItem {
  item: PaletteItem;
  index: number;
}

interface IndexedPaletteGroup {
  label: string;
  items: IndexedPaletteItem[];
}

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 当前会话列表（通常为非归档会话）；按标题、ID 与关键词过滤。 */
  sessions?: SessionInfo[];
  currentSessionId?: string | null;
  /** 只读观察模式：仅展示提示，编辑类命令由 App 不传回调来隐藏。 */
  readOnly?: boolean;
  /** 当前生效的浅色/深色主题，用于生成「切换到…」命令文案。 */
  theme?: 'light' | 'dark';
  /** 是否有任务正在执行；为 true 时展示「停止当前任务」。 */
  running?: boolean;
  onNewSession?: () => void;
  onSearchSessions?: () => void;
  onStopTask?: () => void;
  onOpenSettings?: (section: SettingsSectionId) => void;
  onToggleTheme?: () => void;
  onToggleRightPanel?: () => void;
  onSelectWorkspace?: () => void;
  onSwitchSession?: (sessionId: string) => void;
}

function normalizeQuery(value: string): string[] {
  return value.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function itemMatches(item: PaletteItem, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = [item.label, item.hint ?? '', ...item.keywords].join(' ').toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function buildGroups(props: CommandPaletteProps): PaletteGroup[] {
  const {
    readOnly = false,
    sessions,
    currentSessionId,
    theme,
    running,
    onNewSession,
    onSearchSessions,
    onStopTask,
    onOpenSettings,
    onToggleTheme,
    onToggleRightPanel,
    onSelectWorkspace,
    onSwitchSession,
  } = props;

  // 只读观察窗：编辑类命令一律隐藏（App 也不传这些回调，这里是第二道保险）。
  const canEdit = !readOnly;
  const actions: PaletteItem[] = [];

  if (canEdit && onNewSession) {
    actions.push({
      id: 'new-session',
      label: '新建会话',
      hint: '创建空白会话',
      keywords: ['新建', '新会话', '创建', 'new', 'new session', 'create'],
      icon: Plus,
      run: onNewSession,
    });
  }

  if (canEdit && onSearchSessions) {
    actions.push({
      id: 'search-sessions',
      label: '搜索会话',
      hint: '在侧栏搜索历史消息',
      keywords: ['搜索', '查找', '会话', '消息', '全文', 'search', 'find'],
      icon: Search,
      run: onSearchSessions,
    });
  }

  if (canEdit && running && onStopTask) {
    actions.push({
      id: 'stop-task',
      label: '停止当前任务',
      hint: '取消正在执行的生成',
      keywords: ['停止', '取消', '中断', 'stop', 'cancel'],
      icon: Square,
      run: onStopTask,
    });
  }

  if (onToggleTheme) {
    const toDark = theme !== 'dark';
    actions.push({
      id: 'toggle-theme',
      label: toDark ? '切换到深色模式' : '切换到浅色模式',
      hint: `当前：${theme === 'dark' ? '深色' : '浅色'}主题`,
      keywords: [
        '主题',
        '切换主题',
        '外观',
        '浅色',
        '深色',
        '亮色',
        '暗色',
        'theme',
        'light',
        'dark',
        toDark ? '深色模式' : '浅色模式',
      ],
      icon: toDark ? Moon : Sun,
      run: onToggleTheme,
    });
  }

  if (onToggleRightPanel) {
    actions.push({
      id: 'toggle-right-panel',
      label: '切换右侧面板',
      hint: '展开 / 收起右侧工作面板',
      keywords: ['右侧', '右面板', '面板', '工作面板', '展开', '收起', 'panel', 'aside'],
      icon: PanelRight,
      run: onToggleRightPanel,
    });
  }

  if (canEdit && onSelectWorkspace) {
    actions.push({
      id: 'select-workspace',
      label: '选择工作区',
      hint: '桌面端选择工作目录',
      keywords: ['工作区', '目录', '文件夹', '项目', 'workspace', 'folder', 'project', 'directory'],
      icon: FolderOpen,
      run: onSelectWorkspace,
    });
  }

  const settings: PaletteItem[] = [];
  if (onOpenSettings) {
    for (const group of SETTINGS_NAV) {
      for (const item of group.items) {
        const isGeneral = item.id === 'general';
        settings.push({
          id: `settings-${item.id}`,
          label: isGeneral ? '打开设置' : `打开设置：${item.label}`,
          hint: group.label,
          shortcut: isGeneral ? 'Ctrl+,' : undefined,
          keywords: ['设置', '打开设置', '偏好', 'settings', item.label, group.label, ...item.keywords],
          icon: item.icon,
          run: () => onOpenSettings(item.id),
        });
      }
    }
  }

  const sessionItems: PaletteItem[] = [];
  if (canEdit && onSwitchSession) {
    for (const session of sessions ?? []) {
      if (session.archived) continue;
      const title = session.title?.trim() || '新会话';
      const isCurrent = session.sessionId === currentSessionId;
      const keywords = ['会话', '切换会话', 'session', session.sessionId, title];
      if (isCurrent) keywords.push('当前', '当前会话', 'current');
      sessionItems.push({
        id: `session-${session.sessionId}`,
        label: title,
        hint: isCurrent ? '当前会话' : undefined,
        keywords,
        icon: MessageSquare,
        run: () => onSwitchSession(session.sessionId),
      });
    }
  }

  return [
    { label: GROUP_ACTIONS, items: actions },
    { label: GROUP_SETTINGS, items: settings },
    { label: GROUP_SESSIONS, items: sessionItems },
  ].filter((group) => group.items.length > 0);
}

export function CommandPalette(props: CommandPaletteProps) {
  const {
    open,
    onOpenChange,
    readOnly = false,
    sessions,
    currentSessionId,
    running,
    theme,
    onNewSession,
    onSearchSessions,
    onStopTask,
    onOpenSettings,
    onToggleTheme,
    onToggleRightPanel,
    onSelectWorkspace,
    onSwitchSession,
  } = props;
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const groups = useMemo(
    () =>
      buildGroups({
        open,
        onOpenChange,
        readOnly,
        sessions,
        currentSessionId,
        running,
        theme,
        onNewSession,
        onSearchSessions,
        onStopTask,
        onOpenSettings,
        onToggleTheme,
        onToggleRightPanel,
        onSelectWorkspace,
        onSwitchSession,
      }),
    [
      open,
      onOpenChange,
      readOnly,
      sessions,
      currentSessionId,
      running,
      theme,
      onNewSession,
      onSearchSessions,
      onStopTask,
      onOpenSettings,
      onToggleTheme,
      onToggleRightPanel,
      onSelectWorkspace,
      onSwitchSession,
    ],
  );

  const tokens = useMemo(() => normalizeQuery(query), [query]);
  const filteredGroups = useMemo(
    () =>
      groups
        .map((group) => ({ ...group, items: group.items.filter((item) => itemMatches(item, tokens)) }))
        .filter((group) => group.items.length > 0),
    [groups, tokens],
  );

  const indexedGroups = useMemo<IndexedPaletteGroup[]>(() => {
    let offset = 0;
    return filteredGroups.map((group) => {
      const items = group.items.map((item, index) => ({ item, index: offset + index }));
      offset += group.items.length;
      return { label: group.label, items };
    });
  }, [filteredGroups]);

  const flatItems = useMemo(() => indexedGroups.flatMap((group) => group.items.map((entry) => entry.item)), [indexedGroups]);
  const itemCount = flatItems.length;
  const safeIndex = itemCount === 0 ? -1 : Math.min(Math.max(activeIndex, 0), itemCount - 1);
  const activeItem = safeIndex >= 0 ? flatItems[safeIndex] : undefined;
  const activeOptionId = activeItem ? `${OPTION_ID_PREFIX}${activeItem.id}` : undefined;

  /** 打开时重置查询与选中项并聚焦输入框；关闭时保留状态无妨，下次打开会重置。 */
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    inputRef.current?.focus();
  }, [open]);

  /** 全局 ⌘K / Ctrl+K：捕获阶段拦截，避免触发其它快捷键或输入框行为。 */
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.isComposing || event.repeat) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChangeRef.current(!openRef.current);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  /** Esc 关闭：捕获阶段拦截，面板打开时不让 Composer / 设置 / 侧栏其它层同时响应。 */
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenChangeRef.current(false);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open]);

  /** 键盘移动选中项时保持可见（jsdom 下可能没有 scrollIntoView）。 */
  useEffect(() => {
    if (!open || !activeOptionId) return;
    const node = document.getElementById(activeOptionId);
    node?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeOptionId]);

  if (!open) return null;

  const execute = (item: PaletteItem) => {
    // 先关闭面板，再执行命令：避免「搜索会话」「打开设置」等命令刚执行又被面板抢回焦点。
    onOpenChange(false);
    item.run();
  };

  const moveActive = (delta: number) => {
    if (itemCount === 0) return;
    setActiveIndex((current) => {
      const currentSafe = Math.min(Math.max(current, 0), itemCount - 1);
      return (currentSafe + delta + itemCount) % itemCount;
    });
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        moveActive(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        moveActive(-1);
        break;
      case 'Home':
        event.preventDefault();
        if (itemCount > 0) setActiveIndex(0);
        break;
      case 'End':
        event.preventDefault();
        if (itemCount > 0) setActiveIndex(itemCount - 1);
        break;
      case 'Tab':
        event.preventDefault();
        break;
      case 'Enter':
        event.preventDefault();
        if (activeItem) execute(activeItem);
        break;
      default:
        break;
    }
  };

  const isBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => event.target === event.currentTarget;

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isBackdrop(event)) onOpenChange(false);
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isBackdrop(event)) onOpenChange(false);
  };

  return (
    <div
      className="mew-cmd-backdrop"
      data-testid="command-palette-backdrop"
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <div
        className="mew-cmd-modal"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        data-testid="command-palette"
      >
        <div className="mew-cmd-search">
          <span className="mew-cmd-search-icon" aria-hidden="true">
            <Command size={16} strokeWidth={1.9} />
          </span>
          <input
            ref={inputRef}
            type="text"
            className="mew-cmd-input"
            data-testid="command-palette-input"
            placeholder="输入命令或搜索会话…"
            aria-label="命令面板搜索"
            role="combobox"
            aria-expanded="true"
            aria-haspopup="listbox"
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
          />
          <kbd className="mew-kbd mew-cmd-esc">Esc</kbd>
        </div>

        <div className="mew-cmd-list" id={LISTBOX_ID} role="listbox" aria-label="命令与会话">
          {indexedGroups.length === 0 ? (
            <div className="mew-cmd-empty" data-testid="command-palette-empty" role="status">
              <Search size={20} strokeWidth={1.7} aria-hidden="true" />
              <p className="mew-cmd-empty-title">没有匹配的命令</p>
              <p className="mew-cmd-empty-sub">试试「新建会话」「设置」或会话标题</p>
            </div>
          ) : (
            indexedGroups.map((group) => (
              <div key={group.label} className="mew-cmd-group" role="group" aria-label={group.label}>
                <div className="mew-cmd-group-label">{group.label}</div>
                {group.items.map(({ item, index }) => {
                  const active = index === safeIndex;
                  const Icon = item.icon;
                  return (
                    <div
                      key={item.id}
                      id={`${OPTION_ID_PREFIX}${item.id}`}
                      role="option"
                      aria-selected={active}
                      className={`mew-cmd-item${active ? ' is-active' : ''}`}
                      data-testid="command-palette-item"
                      data-command-id={item.id}
                      data-active={active ? 'true' : 'false'}
                      onMouseEnter={() => setActiveIndex(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => execute(item)}
                    >
                      <span className="mew-cmd-item-icon" aria-hidden="true">
                        <Icon size={15} strokeWidth={1.9} />
                      </span>
                      <span className="mew-cmd-item-body">
                        <span className="mew-cmd-item-label">{item.label}</span>
                        {item.hint && <span className="mew-cmd-item-hint">{item.hint}</span>}
                      </span>
                      {item.shortcut && <kbd className="mew-kbd mew-cmd-item-kbd">{item.shortcut}</kbd>}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="mew-cmd-foot">
          <span className="mew-cmd-keys">
            <kbd className="mew-kbd">↑</kbd>
            <kbd className="mew-kbd">↓</kbd>
            <span>选择</span>
            <kbd className="mew-kbd">
              <CornerDownLeft size={10} strokeWidth={2} aria-hidden="true" />
            </kbd>
            <span>执行</span>
            <kbd className="mew-kbd">Esc</kbd>
            <span>关闭</span>
          </span>
          {readOnly && (
            <span className="mew-cmd-readonly" data-testid="command-palette-readonly">
              只读观察模式 · 已停用编辑类命令
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
