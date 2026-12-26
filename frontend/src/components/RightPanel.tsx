import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  FileMinus,
  FilePen,
  FilePlus,
  Files,
  Gauge,
  ListTodo,
  ListTree,
  LoaderCircle,
  PanelRightClose,
  X,
} from 'lucide-react';
import { DiffView } from './DiffView';
import { TodoPanel } from './TodoPanel';
import { fmt, pressureLevel } from './StatusBar';
import type { Block } from '../stores/reduce';
import type { ContextUsage, Usage, UsageTurn } from '../stores/ui';
import type { FileChangeKind, FileChangePayload, TodoItem } from '../types/protocol';
import { TIMELINE_JUMP_EVENT } from '../lib/timelineJump';

/** 右面板开关持久化键：'1' 展开，'0' 收起；没有记录时（新装/首次打开）一律默认收起。 */
export const RIGHT_PANEL_OPEN_KEY = 'mew.rightPanel';
/** 当前选中的右面板页签（'steps' | 'files' | 'context' | 'todos'）。 */
export const RIGHT_PANEL_TAB_KEY = 'mew.rightPanel.tab';

export const PANEL_TAB_IDS = ['steps', 'files', 'context', 'todos'] as const;
export type PanelTabId = (typeof PANEL_TAB_IDS)[number];

/** 面板内「收起」按钮若没有显式 onClose，会退回到 Shell 通过该 context 注入的关闭回调。 */
export const PanelCloseContext = createContext<(() => void) | null>(null);

/** 读取右面板展开状态：localStorage 优先；没有记录时默认收起（不再按视口宽度自动展开）。 */
export function readPanelOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const stored = window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY);
    if (stored === '1' || stored === 'true') return true;
    if (stored === '0' || stored === 'false') return false;
  } catch {
    /* 隐私模式下 localStorage 不可读：新装默认收起 */
  }
  return false;
}

export function persistPanelOpen(open: boolean): void {
  try {
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, open ? '1' : '0');
  } catch {
    /* 写不了就只在本次会话生效 */
  }
}

function readStoredTab(): PanelTabId {
  if (typeof window === 'undefined') return 'steps';
  try {
    const stored = window.localStorage.getItem(RIGHT_PANEL_TAB_KEY);
    if (stored && (PANEL_TAB_IDS as readonly string[]).includes(stored)) return stored as PanelTabId;
  } catch {
    /* ignore */
  }
  return 'steps';
}

function persistTab(tab: PanelTabId): void {
  try {
    window.localStorage.setItem(RIGHT_PANEL_TAB_KEY, tab);
  } catch {
    /* ignore */
  }
}

export type StepStatus = 'running' | 'done' | 'error';

export interface StepView {
  /** block.id，用作 key，并用于滚动定位时间线中的对应块。 */
  blockId: string;
  index: number;
  toolName: string;
  target: string;
  status: StepStatus;
  elapsed: number | null;
}

const STEP_STATUS_LABEL: Record<StepStatus, string> = {
  running: '运行中',
  done: '完成',
  error: '失败',
};

function argString(args: unknown, ...keys: string[]): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** 补丁类工具没有独立路径参数，从 patch 文本里挑第一个文件路径。 */
function patchTarget(args: unknown): string {
  const patch = argString(args, 'patch', 'input', 'diff');
  if (!patch) return '';
  const match = /^(?:\*\*\* (?:Add|Update|Delete) File: |diff --git a\/)(\S+)/m.exec(patch);
  return match ? match[1] : '';
}

/** 从工具名 + 参数里提炼人类可读的短目标：文件路径 / 命令 / 搜索模式。 */
export function describeStepTarget(toolName: string, args: unknown, fileChange?: FileChangePayload): string {
  if (fileChange?.path) return fileChange.path;
  const tool = toolName.toLowerCase();

  if (/^(bash|shell|terminal|exec)/.test(tool)) {
    return argString(args, 'cmd', 'command', 'script') || '命令';
  }
  if (/^(read|write|edit|create|delete|remove|str_replace|multi_edit|view)/.test(tool)) {
    const path = argString(args, 'file_path', 'path', 'file', 'filePath', 'target_file');
    if (path) return path;
  }
  if (/patch/.test(tool)) {
    const path = patchTarget(args);
    if (path) return path;
    return argString(args, 'file_path', 'path', 'file') || '补丁';
  }
  if (/^(glob|search|grep|find|list)/.test(tool)) {
    const pattern = argString(args, 'pattern', 'query', 'glob', 'q');
    const base = argString(args, 'path', 'cwd', 'dir', 'directory');
    if (pattern && base) return `${pattern} @ ${base}`;
    if (pattern) return pattern;
    if (base) return base;
  }
  if (/^(task|agent|subagent)/.test(tool)) {
    return argString(args, 'description', 'prompt', 'task') || '任务';
  }

  const generic = argString(args, 'path', 'file_path', 'filePath', 'command', 'cmd', 'pattern', 'query', 'url', 'name');
  if (generic) return generic;
  const description = argString(args, 'description', 'message');
  if (description) return description;
  return '—';
}

/** 步骤页签数据：按时间线顺序抽取所有 tool 块。运行中 = 还没有 output 且未报错。 */
export function deriveSteps(blocks: Block[]): StepView[] {
  const steps: StepView[] = [];
  for (const block of blocks) {
    if (block.kind !== 'tool') continue;
    const toolName = block.toolName ?? 'tool';
    const status: StepStatus = block.isError ? 'error' : block.output === undefined ? 'running' : 'done';
    steps.push({
      blockId: block.id,
      index: steps.length + 1,
      toolName,
      target: describeStepTarget(toolName, block.args, block.fileChange),
      status,
      elapsed: typeof block.elapsed === 'number' ? block.elapsed : null,
    });
  }
  return steps;
}

export interface FileEntry {
  key: string;
  path: string;
  kind: FileChangeKind;
  before: string;
  after: string;
  additions: number;
  deletions: number;
  blockId: string;
}

/** 把文件内容拆成行；末尾换行不算额外一行。 */
export function splitLines(text?: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export interface LineCounts {
  additions: number;
  deletions: number;
}

const LCS_MAX_CELLS = 4_000_000;

/**
 * 用 LCS 计算新增/删除行数：create（before 为空）全是新增，delete（after 为空）全是删除。
 * 超大文件退回「整段替换」计数，避免 O(n*m) 内存爆掉。
 */
export function diffLineCounts(before?: string, after?: string): LineCounts {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.length === 0) return { additions: b.length, deletions: 0 };
  if (b.length === 0) return { additions: 0, deletions: a.length };
  if ((a.length + 1) * (b.length + 1) > LCS_MAX_CELLS) {
    return { additions: b.length, deletions: a.length };
  }

  const width = b.length + 1;
  const dp = new Uint32Array((a.length + 1) * width);
  for (let i = 1; i <= a.length; i += 1) {
    const row = i * width;
    const prevRow = (i - 1) * width;
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        dp[row + j] = dp[prevRow + j - 1] + 1;
      } else {
        const up = dp[prevRow + j];
        const left = dp[row + j - 1];
        dp[row + j] = up >= left ? up : left;
      }
    }
  }
  const lcs = dp[a.length * width + b.length];
  return { additions: b.length - lcs, deletions: a.length - lcs };
}

/** 文件页签数据：从 tool 块上挂的 fileChange 归约，保持时间线顺序。 */
export function deriveFiles(blocks: Block[]): FileEntry[] {
  const files: FileEntry[] = [];
  for (const block of blocks) {
    if (block.kind !== 'tool' || !block.fileChange) continue;
    const change = block.fileChange;
    const { additions, deletions } = diffLineCounts(change.before, change.after);
    files.push({
      key: block.id,
      path: change.path,
      kind: change.kind,
      before: change.before,
      after: change.after,
      additions,
      deletions,
      blockId: block.id,
    });
  }
  return files;
}

const FILE_KIND_LABEL: Record<FileChangeKind, string> = {
  create: '新增',
  modify: '修改',
  delete: '删除',
};

function FileKindIcon({ kind }: { kind: FileChangeKind }) {
  if (kind === 'create') return <FilePlus size={13} aria-hidden="true" />;
  if (kind === 'delete') return <FileMinus size={13} aria-hidden="true" />;
  return <FilePen size={13} aria-hidden="true" />;
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function focusTimelineBlock(blockId: string): void {
  if (typeof document === 'undefined') return;
  const escaped = blockId.replace(/["\\]/g, '\\$&');
  const element = document.querySelector<HTMLElement>(`[data-block-id="${escaped}"]`);
  if (element) {
    element.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    return;
  }
  // 目标步骤块被历史分页折叠在更早页：交给 Timeline 展开分页并滚动到该块。
  window.dispatchEvent(new CustomEvent(TIMELINE_JUMP_EVENT, { detail: { blockId } }));
}

function PanelEmpty({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="mew-panel-empty" data-testid="panel-empty">
      <span className="mew-panel-empty-icon" aria-hidden="true">
        {icon}
      </span>
      <p className="mew-panel-empty-title">{title}</p>
      {hint ? <p className="mew-panel-empty-hint">{hint}</p> : null}
    </div>
  );
}

function StepsTab({ steps }: { steps: StepView[] }) {
  if (steps.length === 0) {
    return (
      <PanelEmpty
        icon={<ListTree size={20} />}
        title="还没有执行步骤"
        hint="工具调用会按顺序出现在这里，运行中的步骤实时更新。"
      />
    );
  }
  return (
    <ol className="mew-steps" data-testid="steps-list">
      {steps.map((step) => {
        const statusLabel = STEP_STATUS_LABEL[step.status];
        const elapsedText = step.elapsed !== null ? formatElapsed(step.elapsed) : '';
        const label = `步骤 ${step.index}：${step.toolName} ${step.target} · ${statusLabel}${
          elapsedText ? ` · ${elapsedText}` : ''
        }`;
        return (
          <li key={step.blockId} className="mew-step-item" data-testid="step-item" data-status={step.status}>
            <button
              type="button"
              className="mew-step-row"
              aria-label={label}
              title={`${label}（点击定位到时间线）`}
              onClick={() => focusTimelineBlock(step.blockId)}
            >
              <span className="mew-step-rail" aria-hidden="true">
                <span className="mew-step-dot">
                  {step.status === 'running' ? (
                    <LoaderCircle size={13} className="mew-step-spinner" />
                  ) : step.status === 'error' ? (
                    <X size={13} />
                  ) : (
                    <Check size={13} />
                  )}
                </span>
              </span>
              <span className="mew-step-index">{step.index}</span>
              <span className="mew-step-main">
                <span className="mew-step-tool">{step.toolName}</span>
                <span className="mew-step-target" title={step.target}>
                  {step.target}
                </span>
              </span>
              <span className="mew-step-elapsed" aria-hidden="true">
                {elapsedText ? (
                  <>
                    <Clock size={10} /> {elapsedText}
                  </>
                ) : null}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

function FilesTab({
  files,
  onOpenFile,
}: {
  files: FileEntry[];
  /** 打开文件预览弹层（FileViewer）；缺省时「打开」按钮仍渲染但点击无效果。 */
  onOpenFile?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (files.length === 0) {
    return (
      <PanelEmpty
        icon={<Files size={20} />}
        title="还没有文件变更"
        hint="Agent 创建、修改或删除文件后，会在这里按时间线列出并支持展开 diff。"
      />
    );
  }
  return (
    <ul className="mew-file-list" data-testid="files-list">
      {files.map((file) => {
        const open = expanded === file.key;
        const kindLabel = FILE_KIND_LABEL[file.kind];
        return (
          <li key={file.key} className={`mew-file-item${open ? ' is-open' : ''}`} data-testid="file-item" data-kind={file.kind}>
            {/* 主展开按钮与「打开」按钮并排（不能嵌套 button）：点行展开/收起 diff，点右侧图标打开预览弹层。 */}
            <div className="mew-file-row-wrap">
              <button
                type="button"
                className="mew-file-row"
                aria-expanded={open}
                aria-label={`${file.path} · ${kindLabel} · 新增 ${file.additions} 行 删除 ${file.deletions} 行`}
                title={file.path}
                onClick={() => setExpanded(open ? null : file.key)}
              >
                <span className="mew-file-chevron" aria-hidden="true">
                  {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
                <span className="mew-file-kind-icon" data-kind={file.kind} aria-hidden="true">
                  <FileKindIcon kind={file.kind} />
                </span>
                <span className="mew-file-path">{file.path}</span>
                <span className="mew-file-kind" data-kind={file.kind}>
                  {kindLabel}
                </span>
                <span className="mew-file-counts" aria-hidden="true">
                  <span className="mew-file-add">+{file.additions}</span>
                  <span className="mew-file-del">-{file.deletions}</span>
                </span>
              </button>
              <button
                type="button"
                className="mew-file-open"
                data-testid="file-open"
                aria-label="打开文件"
                title={`打开 ${file.path}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenFile?.(file.path);
                }}
              >
                <Eye size={13} aria-hidden="true" />
              </button>
            </div>
            {open ? (
              <div className="mew-panel-diff" data-testid="file-diff">
                <DiffView
                  mode="unified"
                  file={{
                    path: file.path,
                    kind: file.kind,
                    before: file.before,
                    after: file.after,
                    toolId: file.blockId,
                  }}
                />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function StatValue({
  label,
  input,
  output,
  testId,
  empty,
}: {
  label: string;
  input?: number;
  output?: number;
  testId: string;
  empty?: boolean;
}) {
  return (
    <div className="mew-panel-stat" data-testid={testId}>
      <span className="mew-panel-stat-label">{label}</span>
      {empty || input === undefined || output === undefined ? (
        <span className="mew-panel-stat-empty">—</span>
      ) : (
        <span className="mew-panel-stat-values">
          <span className="mew-panel-stat-in">
            <ArrowUp size={11} aria-hidden="true" />
            {fmt(input)}
          </span>
          <span className="mew-panel-stat-out">
            <ArrowDown size={11} aria-hidden="true" />
            {fmt(output)}
          </span>
        </span>
      )}
    </div>
  );
}

function ContextTab({
  contextUsage,
  usage,
  usageTotals,
  usageTurns,
}: {
  contextUsage: ContextUsage | null;
  usage: Usage | null;
  usageTotals: Usage;
  usageTurns: UsageTurn[];
}) {
  const hasContext = contextUsage != null && contextUsage.window > 0;
  const ratio = hasContext ? contextUsage.used / contextUsage.window : 0;
  const level = pressureLevel(ratio);
  const percent = hasContext ? Math.min(100, Math.max(0, ratio * 100)) : 0;
  const percentText = hasContext ? `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%` : '—';
  const hasTotals = usageTotals.input > 0 || usageTotals.output > 0;
  const hasAny = hasContext || usage !== null || hasTotals || usageTurns.length > 0;

  if (!hasAny) {
    return (
      <PanelEmpty
        icon={<Gauge size={20} />}
        title="还没有用量数据"
        hint="对话产生用量后，这里会显示上下文占用、本轮/累计 token 与逐轮明细。"
      />
    );
  }

  return (
    <div className="mew-context-tab" data-testid="context-tab">
      <section className="mew-panel-card">
        <div className="mew-panel-card-head">
          <span className="mew-panel-card-title">
            <Gauge size={13} aria-hidden="true" /> 上下文窗口
          </span>
          <span className={`mew-panel-percent is-${level}`} data-testid="panel-context-percent">
            {percentText}
          </span>
        </div>
        {hasContext ? (
          <>
            <div
              className={`mew-panel-meter is-${level}`}
              data-testid="panel-context-bar"
              data-level={level}
              role="progressbar"
              aria-label="上下文占用"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percent)}
            >
              <div className="mew-panel-meter-fill" style={{ width: `${percent}%` }} />
            </div>
            <div className="mew-panel-context-nums">
              <span>
                <b>{fmt(contextUsage.used)}</b> 已用
              </span>
              <span>{fmt(contextUsage.window)} 窗口</span>
              <span>{fmt(Math.max(0, contextUsage.window - contextUsage.used))} 剩余</span>
            </div>
            {level !== 'ok' ? (
              <p className={`mew-panel-note is-${level}`}>
                {level === 'error'
                  ? '上下文即将耗尽，建议压缩上下文或开启新会话。'
                  : '上下文已超过 80%，留意剩余空间。'}
              </p>
            ) : null}
          </>
        ) : (
          <p className="mew-panel-muted">还没有上下文用量</p>
        )}
      </section>

      <section className="mew-panel-card">
        <div className="mew-panel-card-head">
          <span className="mew-panel-card-title">Token 用量</span>
        </div>
        <div className="mew-panel-stats">
          <StatValue
            label="本轮"
            testId="panel-usage-round"
            input={usage?.input}
            output={usage?.output}
            empty={usage === null}
          />
          <StatValue label="累计" testId="panel-usage-totals" input={usageTotals.input} output={usageTotals.output} empty={!hasTotals} />
        </div>
      </section>

      <section className="mew-panel-card mew-panel-card-flush">
        <div className="mew-panel-card-head">
          <span className="mew-panel-card-title">逐轮用量</span>
          <span className="mew-panel-count" data-testid="turns-count">
            {usageTurns.length}
          </span>
        </div>
        {usageTurns.length === 0 ? (
          <p className="mew-panel-muted mew-panel-muted-pad">还没有逐轮用量</p>
        ) : (
          <ol className="mew-panel-turns" data-testid="usage-turns">
            {usageTurns.map((turn, index) => (
              <li key={`${turn.turn}-${index}`} className="mew-panel-turn" data-testid="usage-turn">
                <span className="mew-panel-turn-no">#{turn.turn}</span>
                <span className="mew-panel-turn-metric mew-panel-stat-in">
                  <ArrowUp size={10} aria-hidden="true" />
                  {fmt(turn.input)}
                </span>
                <span className="mew-panel-turn-metric mew-panel-stat-out">
                  <ArrowDown size={10} aria-hidden="true" />
                  {fmt(turn.output)}
                </span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

export interface RightPanelProps {
  blocks: Block[];
  todos: TodoItem[];
  sessionId: string | null;
  contextUsage: ContextUsage | null;
  usage: Usage | null;
  usageTotals: Usage;
  usageTurns: UsageTurn[];
  /** 显式关闭回调（测试用）；缺省读取 Shell 注入的 PanelCloseContext。 */
  onClose?: () => void;
  /** 待办「请求更新」时聚焦输入框。 */
  onRequestUpdate?: () => void;
  /**
   * 页签切换回调（受控侧同步用）。当前仅在「待办」页签因待办全部完成/清空而自动回退到
   * `steps` 时以 `'steps'` 调用；用户手动点击页签不会触发（沿用 localStorage 持久化）。
   */
  onTabChange?: (tab: PanelTabId) => void;
  /** 「文件」页签里点「打开」：由 App 打开 FileViewer 预览工作区文件（path 为相对工作区路径）。 */
  onOpenFile?: (path: string) => void;
}

/**
 * 右侧工作面板（M6-B）：步骤 / 文件 / 上下文，待办在非空且尚未全部完成时作为第四个页签。
 * 纯展示组件：数据由 App 从 stream/ui/session store 汇总后传入，切换只依赖 localStorage。
 */
export function RightPanel(props: RightPanelProps) {
  const contextClose = useContext(PanelCloseContext);
  const onClose = props.onClose ?? contextClose;
  const [activeTab, setActiveTab] = useState<PanelTabId>(readStoredTab);
  const tabRefs = useRef<Partial<Record<PanelTabId, HTMLButtonElement | null>>>({});

  const steps = deriveSteps(props.blocks);
  const files = deriveFiles(props.blocks);
  const hasTodos = props.todos.length > 0;
  /** 全部待办完成时页签自动让位，不长期占位；存在未完成项时恢复显示。 */
  const allTodosDone = hasTodos && props.todos.every((todo) => todo.status === 'completed');
  const showTodosTab = hasTodos && !allTodosDone;
  const fallbackNotifiedRef = useRef(false);

  const tabs: Array<{ id: PanelTabId; label: string; icon: ReactNode; count: number | null }> = [
    { id: 'steps', label: '步骤', icon: <ListTree size={13} aria-hidden="true" />, count: steps.length },
    { id: 'files', label: '文件', icon: <Files size={13} aria-hidden="true" />, count: files.length },
    { id: 'context', label: '上下文', icon: <Gauge size={13} aria-hidden="true" />, count: null },
  ];
  if (showTodosTab) {
    tabs.push({ id: 'todos', label: '待办', icon: <ListTodo size={13} aria-hidden="true" />, count: props.todos.length });
  }
  const effectiveTab: PanelTabId = tabs.some((tab) => tab.id === activeTab) ? activeTab : 'steps';

  // 当前页签不可用（待办全部完成/清空）时把受控状态真正回退到步骤页并通知外部，
  // 避免 activeTab 停留在 'todos'、待办再次出现时意外跳回。不能在 render 里调用。
  useEffect(() => {
    if (showTodosTab || activeTab !== 'todos') {
      fallbackNotifiedRef.current = false;
      return;
    }
    setActiveTab('steps');
    persistTab('steps');
    if (!fallbackNotifiedRef.current) {
      fallbackNotifiedRef.current = true;
      props.onTabChange?.('steps');
    }
  }, [activeTab, showTodosTab, props.onTabChange]);

  function selectTab(tab: PanelTabId) {
    setActiveTab(tab);
    persistTab(tab);
  }

  function onTabListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const currentIndex = tabs.findIndex((tab) => tab.id === effectiveTab);
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = tabs[(currentIndex + delta + tabs.length) % tabs.length];
    selectTab(next.id);
    tabRefs.current[next.id]?.focus();
  }

  return (
    <section className="mew-panel" data-testid="right-panel" aria-label="右侧工作面板">
      <header className="mew-panel-head">
        <div className="mew-panel-heading">
          <h2 className="mew-panel-title">工作面板</h2>
          <span className="mew-panel-heading-meta">
            {steps.length} 步骤 · {files.length} 文件
          </span>
        </div>
        {onClose ? (
          <button
            type="button"
            className="mew-icon-btn mew-panel-close"
            data-testid="panel-close"
            aria-label="收起右面板"
            title="收起右面板"
            onClick={onClose}
          >
            <PanelRightClose size={15} aria-hidden="true" />
          </button>
        ) : null}
      </header>

      <div className="mew-panel-tabs" role="tablist" aria-label="右侧面板页签" onKeyDown={onTabListKeyDown}>
        {tabs.map((tab) => {
          const selected = tab.id === effectiveTab;
          return (
            <button
              key={tab.id}
              ref={(node) => {
                tabRefs.current[tab.id] = node;
              }}
              type="button"
              role="tab"
              id={`mew-panel-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`mew-panel-tabpanel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className={`mew-panel-tab${selected ? ' is-active' : ''}`}
              data-testid={`panel-tab-${tab.id}`}
              onClick={() => selectTab(tab.id)}
            >
              <span className="mew-panel-tab-label">
                {tab.icon}
                <span>{tab.label}</span>
              </span>
              {tab.count !== null && tab.count > 0 ? (
                <span className="mew-panel-badge" data-testid={`panel-badge-${tab.id}`} aria-label={`${tab.count} 项`}>
                  {tab.count}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div
        className="mew-panel-body"
        role="tabpanel"
        id={`mew-panel-tabpanel-${effectiveTab}`}
        aria-labelledby={`mew-panel-tab-${effectiveTab}`}
      >
        {effectiveTab === 'steps' ? <StepsTab steps={steps} /> : null}
        {effectiveTab === 'files' ? <FilesTab files={files} onOpenFile={props.onOpenFile} /> : null}
        {effectiveTab === 'context' ? (
          <ContextTab
            contextUsage={props.contextUsage}
            usage={props.usage}
            usageTotals={props.usageTotals}
            usageTurns={props.usageTurns}
          />
        ) : null}
        {effectiveTab === 'todos' ? (
          hasTodos ? (
            <div className="mew-panel-todo">
              <TodoPanel onRequestUpdate={props.onRequestUpdate} />
            </div>
          ) : (
            <PanelEmpty icon={<ListTodo size={20} />} title="还没有待办" hint="Agent 更新待办清单后会出现在这里。" />
          )
        ) : null}
      </div>

      <footer className="mew-panel-foot" aria-hidden={props.sessionId ? undefined : true}>
        <span className="mew-panel-session" title={props.sessionId ?? undefined}>
          会话 <code>{props.sessionId ? props.sessionId.slice(0, 8) : '无'}</code>
        </span>
        <span className="mew-panel-foot-hint">步骤可点击定位时间线</span>
      </footer>
    </section>
  );
}
