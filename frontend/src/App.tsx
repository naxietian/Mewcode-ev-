import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, MantineProvider, Text } from '@mantine/core';
import { Download, GripVertical, Lightbulb, LoaderCircle, Pencil, RotateCcw, X } from 'lucide-react';
import { Shell, type LinkState } from './components/Shell';
import { TerminalPanel } from './components/TerminalPanel';
import { Timeline } from './components/Timeline';
import { Welcome } from './components/Welcome';
import { TIMELINE_JUMP_EVENT } from './lib/timelineJump';
import { Composer } from './components/Composer';
import { SettingsDialog, type SettingsSectionId } from './components/SettingsDialog';
import { CommandPalette } from './components/CommandPalette';
import { Banner } from './components/Banner';
import { StatusBar } from './components/StatusBar';
import { ErrorBoundary } from './components/ErrorBoundary';
import { RightPanel } from './components/RightPanel';
import { FileViewer } from './components/FileViewer';
import { Connection } from './lib/connection';
import { createApi, ApiError, normalizeReasoningEffort } from './lib/api';
import type {
  AgentSettingsConfigured,
  AgentSettingsPatch,
  ApiClient,
  AttachmentRefPayload,
  ModelRuntimeInfo,
  PermissionModeValue,
  ReasoningEffortValue,
} from './lib/api';
import { readToken, stripToken } from './lib/token';
import { decide, type Decision } from './lib/approval';
import { sessionToMarkdown } from './export/markdown';
import { downloadMarkdown, exportFilename } from './export/download';
import { flashBanner } from './lib/flash';
import { openObserveWindow, parseObserve } from './lib/observe';
import { useSessionStore } from './stores/session';
import { useStreamStore } from './stores/stream';
import { reduceTodos } from './stores/reduce';
import { useUiStore, type CommandInfo } from './stores/ui';
import { resolveColorScheme, resolveEffectiveScheme, theme, type AppColorScheme } from './theme';
import type { Answer } from './components/QuestionCard';
import type { UpdateState } from './types/desktop';
import { imageDataUrl } from './lib/images';
import type {
  ChatFilePayload,
  ChatImagePayload,
  Checkpoint,
  CommandsPayload,
  ConnectedPayload,
  ContextUsagePayload,
  Envelope,
  SearchHit,
  SearchMatch,
  SessionInfo,
} from './types/protocol';

/**
 * connected / model / agent_settings 帧里可能出现的智能体开关字段。
 * 后端协议类型（types/protocol.ts）尚未纳入 coordinatorMode/forkEnabled，这里宽松读取、仅布尔值生效。
 */
type AgentFlagsPayload = {
  subagentsEnabled?: unknown;
  coordinatorMode?: unknown;
  forkEnabled?: unknown;
  maxSubagentDepth?: unknown;
  configured?: unknown;
};

// 桌面壳用 nativeTheme 控制 prefers-color-scheme；浏览器可用 ?theme=light|dark 强制（压过 localStorage）。
const forcedScheme = resolveColorScheme(new URLSearchParams(window.location.search).get('theme'));
const THEME_STORAGE_KEY = 'mewcode.theme';

function readStoredTheme(): AppColorScheme {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'auto';
  } catch {
    return 'auto';
  }
}

/** 主窗口把"当前会话"写在这里，观察窗靠它判断自己是否已不在主窗口（D3）。 */
const ACTIVE_SESSION_KEY = 'mewcode.activeSession';

/** 顶层错误横幅（lastError）自动收起时长；错误内容变化时重新计时。 */
const ERROR_BANNER_TTL_MS = 5000;

/**
 * 服务端 `commands` 帧的 data 是命令数组（旧版本/测试夹具用过 `{ commands }` 包一层），
 * 而 Composer 候选按以 `/` 开头的 name 匹配，这里统一补上前导 `/` 并兼容两种形状。
 * 历史回放（/sessions/{id}/messages）与实时 SSE 共用。
 */
export function parseCommands(data: unknown): CommandInfo[] {
  const raw = Array.isArray(data) ? data : (data as CommandsPayload | null)?.commands;
  if (!Array.isArray(raw)) return [];
  const result: CommandInfo[] = [];
  for (const item of raw) {
    const entry = item as { name?: unknown; description?: unknown } | null;
    const bare = typeof entry?.name === 'string' ? entry.name.trim() : '';
    if (!bare) continue;
    result.push({
      name: bare.startsWith('/') ? bare : `/${bare}`,
      description: typeof entry?.description === 'string' ? entry.description : '',
    });
  }
  return result;
}

interface PendingSend {
  id: string;
  text: string;
  /** 待发送图片（与 text 一起随队列入队/自动发送；纯图片消息 text 为空）。 */
  images?: ChatImagePayload[];
  /** 待发送通用文件附件（与 text/图片一起随队列入队/自动发送；纯文件消息 text 为空）。 */
  files?: ChatFilePayload[];
}

/**
 * 搜索结果跳转的高亮：仓库没有全局 CSS 文件（且本任务只允许改四个文件），
 * 就在本文件里就地注入一次样式，块元素加 class 1.5s 即高亮。
 */
const JUMP_HIGHLIGHT_CLASS = 'mewcode-search-jump';
let jumpHighlightStyleInjected = false;
function ensureJumpHighlightStyle(): void {
  if (jumpHighlightStyleInjected) return;
  jumpHighlightStyleInjected = true;
  const style = document.createElement('style');
  style.textContent = `.${JUMP_HIGHLIGHT_CLASS}{outline:2px solid var(--mantine-color-yellow-5);outline-offset:2px;border-radius:6px;}`;
  document.head.appendChild(style);
}

/**
 * 搜索跳转定位：只认 Timeline 块根节点上的 data-record。
 * 别按 Mantine ScrollArea 的内部层级（viewport > content > Stack）或子节点序号
 * 取元素——Mantine 9 下 viewport.firstElementChild 是 content div，Stack 只有一个
 * 子节点，序号 0 会拿到整个 Stack、1 以后全是 undefined。
 */
export function findRecordElement(viewport: HTMLElement | null, record: number): HTMLElement | null {
  if (!viewport) return null;
  return viewport.querySelector<HTMLElement>(`[data-record="${record}"]`);
}

/**
 * 历史已结算记录 → 前端 decisions 初始态（M6-B）：
 * 审批保留 'allowAlways' / 'deny'，其余历史值按 'allow' 展示；已结算追问 → 'settled'。
 */
export function decisionsFromHistory(
  permissions: Record<string, string> | undefined,
  questions: Record<string, string> | undefined,
): Record<string, Decision> {
  const settled: Record<string, Decision> = {};
  for (const [id, verdict] of Object.entries(permissions ?? {})) {
    // 新契约下 Decision 含 'allowAlways'；写成映射表达式是为了在 lib/approval.ts 升级完成前也能通过类型检查。
    settled[id] = (verdict === 'deny' ? 'deny' : verdict === 'allowAlways' ? 'allowAlways' : 'allow') as Decision;
  }
  for (const id of Object.keys(questions ?? {})) {
    settled[id] = 'settled';
  }
  return settled;
}

/**
 * 事件入口：待办走会话 store（整表替换），其余交给时间线 reducer。
 * 放在模块级，避免 effect 依赖一个每次渲染都新建的闭包。
 */
function ingestEvent(env: Envelope): void {
  if (env.type === 'todo_update') {
    const store = useSessionStore.getState();
    store.setTodos(reduceTodos(store.todos, env));
    return;
  }
  useStreamStore.getState().apply(env);
}

const EMPTY_MODEL_INFO: ModelRuntimeInfo = {
  model: '',
  provider: '',
  models: [],
  reasoningEffort: '',
};

/** 审批模式取值校验：非枚举值（脏帧 / 旧后端）一律忽略。 */
function isPermissionMode(value: unknown): value is PermissionModeValue {
  return (
    value === 'default' ||
    value === 'acceptEdits' ||
    value === 'bypassPermissions' ||
    value === 'plan'
  );
}

/** 模型列表清洗：只保留非空字符串并保序去重；非数组返回 undefined（表示保持旧值）。 */
function normalizeModelList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const model = item.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    list.push(model);
  }
  return list;
}

/**
 * connected / model 事件里的模型字段 → ModelRuntimeInfo。
 * 只更新实际出现且合法的字段：model/provider 必须是非空字符串，models 必须是数组（元素过滤），
 * contextWindow 必须是正有限数；缺失/非法字段保留旧值，旧后端（不发这些字段）完全无感。
 */
function mergeModelInfo(prev: ModelRuntimeInfo, data: unknown): ModelRuntimeInfo {
  if (!data || typeof data !== 'object') return prev;
  const raw = data as Record<string, unknown>;
  let next = prev;
  if (typeof raw.model === 'string' && raw.model.trim()) {
    const model = raw.model.trim();
    if (model !== next.model) next = { ...next, model };
  }
  if (typeof raw.provider === 'string' && raw.provider.trim() && raw.provider !== next.provider) {
    next = { ...next, provider: raw.provider };
  }
  const models = normalizeModelList(raw.models);
  if (
    models &&
    (models.length !== next.models.length || models.some((model, index) => model !== next.models[index]))
  ) {
    next = { ...next, models };
  }
  if (
    typeof raw.contextWindow === 'number' &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0 &&
    raw.contextWindow !== next.contextWindow
  ) {
    next = { ...next, contextWindow: raw.contextWindow };
  }
  // 推理等级：字段出现才更新；空串表示恢复默认（旧后端不发该字段时保留旧值）。
  if (typeof raw.reasoningEffort === 'string') {
    const effort = normalizeReasoningEffort(raw.reasoningEffort);
    if (effort !== (next.reasoningEffort ?? '')) next = { ...next, reasoningEffort: effort };
  }
  return next;
}

/**
 * connected / permission_mode 帧 → (审批模式, 是否计划模式)；返回 null 表示该帧没带权限信息。
 * - mode === 'plan'：只置 planActive，不覆盖基础审批模式（退出计划后回到原模式，菜单仍列三种普通模式）；
 * - 普通模式：更新 permissionMode，并按 plan 字段（缺省）退出计划模式；
 * - connected 的 `permissionMode` 字段名与事件 `mode` 不同，用 field 区分。
 */
function permissionFromPayload(
  data: unknown,
  field: 'permissionMode' | 'mode' = 'permissionMode',
): { mode?: PermissionModeValue; plan: boolean } | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const mode = raw[field];
  const hasPlan = typeof raw.plan === 'boolean';
  if (mode === 'plan') return { plan: true };
  if (isPermissionMode(mode) && mode !== 'plan') {
    return { mode, plan: hasPlan ? raw.plan === true : false };
  }
  if (hasPlan) return { plan: raw.plan === true };
  return null;
}

/** checkpoint 帧 → 检查点；脏帧给安全默认值，别让时间线标记把整页带崩。 */
function checkpointFromPayload(data: unknown): Checkpoint | null {
  const raw = data as Partial<Checkpoint> | null | undefined;
  if (!raw || typeof raw.id !== 'number' || !Number.isFinite(raw.id)) return null;
  return {
    id: raw.id,
    recordCount: Number(raw.recordCount ?? 0),
    userText: String(raw.userText ?? ''),
    ts: Number(raw.ts ?? 0),
    files: Array.isArray(raw.files) ? raw.files.map((file) => String(file)) : [],
  };
}

/**
 * 图片 → 附件引用：逐张 POST /attachments；接口缺失或任一上传失败返回 null，
 * 由调用方回退旧的内联 images 载荷（保证消息不丢、兼容旧后端）。
 */
async function uploadAttachments(
  api: Pick<ApiClient, 'uploadAttachment'>,
  images: ChatImagePayload[],
): Promise<AttachmentRefPayload[] | null> {
  if (typeof api.uploadAttachment !== 'function') return null;
  try {
    const refs: AttachmentRefPayload[] = [];
    for (const image of images) {
      const uploaded = await api.uploadAttachment({
        media_type: image.media_type,
        data: image.data,
      });
      const id = uploaded && typeof uploaded.id === 'string' ? uploaded.id.trim() : '';
      if (!id) return null;
      const ref: AttachmentRefPayload = { id };
      if (typeof uploaded.name === 'string' && uploaded.name.trim().length > 0) {
        ref.name = uploaded.name.trim();
      }
      refs.push(ref);
    }
    return refs.length > 0 ? refs : null;
  } catch {
    return null;
  }
}

/**
 * 通用文件 → 附件引用：逐个 POST /attachments（name 必传）；接口缺失或任一上传失败返回 null。
 * 与图片不同，文件附件没有内联回退路径，调用方必须按发送失败处理（恢复草稿/队列）。
 */
async function uploadFileAttachments(
  api: Pick<ApiClient, 'uploadAttachment'>,
  files: ChatFilePayload[],
): Promise<AttachmentRefPayload[] | null> {
  if (typeof api.uploadAttachment !== 'function') return null;
  try {
    const refs: AttachmentRefPayload[] = [];
    for (const file of files) {
      const uploaded = await api.uploadAttachment({
        media_type: file.media_type,
        data: file.data,
        name: file.name,
      });
      const id = uploaded && typeof uploaded.id === 'string' ? uploaded.id.trim() : '';
      if (!id) return null;
      const uploadedName =
        typeof uploaded.name === 'string' && uploaded.name.trim().length > 0
          ? uploaded.name.trim()
          : '';
      refs.push({ id, name: uploadedName || file.name });
    }
    return refs.length > 0 ? refs : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [seed] = useState(() => Number(new URLSearchParams(window.location.search).get('seed') ?? 0));
  /** 明暗主题：?theme= 强制 > localStorage 记忆 > 系统偏好；切换写回 localStorage。 */
  const [themePref, setThemePref] = useState<AppColorScheme>(readStoredTheme);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );
  const effectiveScheme = resolveEffectiveScheme(
    forcedScheme,
    themePref === 'auto' ? null : themePref,
    systemDark,
  );
  const toggleTheme = () => {
    const next: AppColorScheme = effectiveScheme === 'dark' ? 'light' : 'dark';
    setThemePref(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* 隐私模式写不了就只在本次会话生效 */
    }
  };
  /** 当前工作目录（connected 事件携带），显示在顶栏会话名旁。 */
  const [cwd, setCwd] = useState<string | null>(null);
  /** 观察窗（spec AC-B5）：只读、固定目标会话、不开 WS 上行。 */
  const [observe] = useState(() => parseObserve(window.location.search));
  /** 主窗口当前会话写在 localStorage，观察窗据此判断自己是否"未活动"。 */
  const [mainActive, setMainActive] = useState<string | null>(() => {
    if (!observe.enabled) return null;
    try {
      return window.localStorage.getItem(ACTIVE_SESSION_KEY);
    } catch {
      return null;
    }
  });
  const [token] = useState(() => {
    const t = readToken(window.location.search);
    if (t) window.history.replaceState(null, '', `${window.location.pathname}${stripToken(window.location.search)}`);
    return t;
  });
  const [link, setLink] = useState<LinkState>('offline');
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const decisionsRef = useRef(decisions);
  decisionsRef.current = decisions;
  const [banner, setBanner] = useState<string | null>(null);
  /** 自动更新状态（桌面壳推送）；浏览器版恒为 null。 */
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  /** 空态示例 prompt 填入 Composer 的一次性种子；nonce 递增让重复点同一条也生效。 */
  const [seedText, setSeedText] = useState<{ text: string; nonce: number } | null>(null);
  /**
   * 「上一轮还在执行」是一次性告警：那一轮真结束（turn_complete/loop_complete）、
   * 或下一次发送成功后就该消失；旧实现只在连接重新打开时清，
   * 回滚后连发两次触发的 409 提示会一直挂在头顶。
   */
  function clearBusyBanner() {
    setBanner((current) => (current && current.includes('上一轮还在执行') ? null : current));
  }
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 全局命令面板（⌘K / Ctrl+K）：与设置弹窗互斥，打开时关闭设置。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 设置弹窗打开时定位的分组：侧栏/Ctrl+, 默认通用；桌面菜单可指定模型服务/日志。 */
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general');
  /**
   * 通用文件预览/编辑弹层目标：右面板文件行传 `{path}`，用户消息附件卡片传 `{attachmentId}`；
   * null 表示关闭。打开后由 FileViewer 自己调 read API，不参与会话状态。
   */
  const [filePreview, setFilePreview] = useState<
    { path: string } | { attachmentId: string } | null
  >(null);
  /** 本轮任务是否在执行中：发送成功到 loop_complete 之间（turn_complete 后可能还有下一轮工具）。 */
  const [loopActive, setLoopActive] = useState(false);
  const loopActiveRef = useRef(false);
  /** 已发出停止指令、等待后端真正结束当前任务（loop_complete）期间为 true。 */
  const [stopping, setStopping] = useState(false);
  /** 引导模式：本轮执行中发送的消息不排队，当前步骤结束后注入并继续（仅纯文本）。 */
  const [guideMode, setGuideMode] = useState(false);
  /** 执行中提交的消息先排队，等本轮 loop_complete 后按顺序发送，避免 409 丢消息。 */
  const [pendingSends, setPendingSends] = useState<PendingSend[]>([]);
  const pendingRef = useRef<PendingSend[]>([]);
  const pendingSeqRef = useRef(0);
  /** 正在行内编辑的待发送项 id（同一时间只允许编辑一条）。 */
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingIdRef = useRef<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  /** 队列拖拽排序：正在拖的项、当前悬停目标项（仅用于样式与放下落点）。 */
  const [draggingQueueId, setDraggingQueueId] = useState<string | null>(null);
  const [dragOverQueueId, setDragOverQueueId] = useState<string | null>(null);
  const draggingQueueIdRef = useRef<string | null>(null);
  const sendingRef = useRef(false);
  const flushingRef = useRef(false);
  const flushPendingRef = useRef<(() => void) | null>(null);
  /** 检查点地图：replay 的 checkpoint 帧先填，历史加载后再用 /checkpoints 对齐。 */
  const [checkpoints, setCheckpoints] = useState<Record<number, Checkpoint>>({});
  /**
   * 回滚撤销横幅：回滚成功且后端返回 undoToken 时展示；
   * 切换会话、成功发送、编辑/重新生成、撤销成功或手动关闭后清除。
   */
  const [undoRewind, setUndoRewind] = useState<{
    token: string;
    userText: string;
    checkpointId: number;
  } | null>(null);
  /** 搜索命中后的落点：等目标会话历史回放完成再滚动，避免切会话途中跳到旧时间线。 */
  const [anchor, setAnchor] = useState<{ sessionId: string; record: number } | null>(null);
  /** 当前 blocks 属于哪个会话：历史回放完成后才更新，作为「时间线已就绪」的信号。 */
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  /** 历史回放/切换会话加载中：Timeline 显示骨架屏，旧会话 blocks 不再露出。 */
  const [loadingHistory, setLoadingHistory] = useState(true);
  /** 加载序号：旧加载的迟到回调不得清掉新加载的骨架屏状态。 */
  const loadSeqRef = useRef(0);

  // Ctrl+` 开关终端面板（spec AC-M4-C1）；只读观察窗不接管
  const readOnlyForKeys = observe.enabled;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (readOnlyForKeys) return;
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === '`') {
        event.preventDefault();
        setTerminalOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [readOnlyForKeys]);

  // Ctrl+, 打开/关闭设置（观察窗也可用：只含外观与快捷键说明）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key === ',') {
        event.preventDefault();
        // 快捷键打开一律回到默认的“通用”分组；关闭时重置无副作用。
        setSettingsSection('general');
        setPaletteOpen(false);
        setSettingsOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  /** 桌面壳菜单/托盘请求定位设置分组；已知分组直接定位，其余回到通用。 */
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    const knownSections: SettingsSectionId[] = [
      'general',
      'appearance',
      'model-prefs',
      'model',
      'usage',
      'logs',
      'diagnostics',
      'performance',
      'shortcuts',
      'storage',
      'about',
      'plugins',
      'bots',
      'backup',
      'proxy',
      'agents',
      'mcp',
      'hooks',
      'sandbox',
      'attachments',
    ];
    const unsubscribe = bridge?.onOpenSettingsSection?.((section) => {
      setSettingsSection(
        knownSections.includes(section as SettingsSectionId) ? (section as SettingsSectionId) : 'general',
      );
      setPaletteOpen(false);
      setSettingsOpen(true);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);
  /** 自动更新：订阅桌面壳状态机；旧版壳没有这些能力时静默跳过。 */
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    if (!bridge?.onUpdateState && !bridge?.getUpdateState) return;
    let cancelled = false;
    const unsubscribe = bridge.onUpdateState?.((state) => {
      if (!cancelled) setUpdateState(state);
    });
    if (bridge.getUpdateState) {
      void bridge
        .getUpdateState()
        .then((state) => {
          if (!cancelled) setUpdateState(state);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);
  /** 阶段变化时重新允许更新横幅出现（用户关闭过一次，遇到新阶段/新检查再提醒）。 */
  useEffect(() => {
    setUpdateBannerDismissed(false);
  }, [updateState?.phase]);
  async function handleCheckUpdate(): Promise<void> {
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    if (!bridge?.checkForUpdate) return;
    try {
      setUpdateState(await bridge.checkForUpdate());
    } catch (error) {
      flashBanner(setBanner, error instanceof Error ? error.message : '检查更新失败');
    }
  }
  async function handleDownloadUpdate(): Promise<void> {
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    if (!bridge?.downloadUpdate) return;
    try {
      setUpdateState(await bridge.downloadUpdate());
    } catch (error) {
      flashBanner(setBanner, error instanceof Error ? error.message : '下载更新失败');
    }
  }
  async function handleInstallUpdate(): Promise<void> {
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    if (!bridge?.installUpdate) return;
    try {
      const ok = await bridge.installUpdate();
      if (!ok) flashBanner(setBanner, '无法启动更新安装，请稍后重试或手动下载新版本');
    } catch (error) {
      flashBanner(setBanner, error instanceof Error ? error.message : '安装更新失败');
    }
  }
  /** 计划模式徽章：/plan 进入时后端广播 mode=plan，ExitPlanMode 成功后广播 mode=default。 */
  const [planActive, setPlanActive] = useState(false);
  /** 审批/运行模式（Composer 底栏下拉）：默认“仅可查看”，以 connected / permission_mode 为准。 */
  const [permissionMode, setPermissionMode] = useState<PermissionModeValue>('default');
  /** 当前模型运行信息（Composer 底栏模型选择器）：connected / model 事件更新。 */
  const [modelInfo, setModelInfo] = useState<ModelRuntimeInfo>(EMPTY_MODEL_INFO);
  /** 子智能体/团队工具开关：connected / model / subagents / agent_settings 事件更新；旧后端缺省开启。 */
  const [subagentsEnabled, setSubagentsEnabled] = useState(true);
  /** 协调者模式开关（智能体三开关之一）：connected / agent_settings 事件更新；旧后端缺省关闭。 */
  const [coordinatorMode, setCoordinatorMode] = useState(false);
  /** 会话分叉开关（智能体三开关之一）：connected / agent_settings 事件更新；旧后端缺省开启。 */
  const [forkEnabled, setForkEnabled] = useState(true);
  /** 子智能体递归深度上限（0..5）：connected / agent_settings 事件更新；旧后端缺省 1 层。 */
  const [maxSubagentDepth, setMaxSubagentDepth] = useState(1);
  /**
   * 配置文件里持久化的智能体三值（`configured`）。界面只消费生效值（上面三个 state），
   * 该状态记录最近一次后端/保存回调给出的持久化快照，供 agent_settings 事件与保存流程追踪。
   */
  const [, setAgentConfigured] = useState<AgentSettingsConfigured | undefined>(undefined);

  const currentId = useSessionStore((s) => s.currentId);
  const sessions = useSessionStore((s) => s.sessions);
  const todos = useSessionStore((s) => s.todos);
  const setSessions = useSessionStore((s) => s.setSessions);
  const setCurrent = useSessionStore((s) => s.setCurrent);
  const blocks = useStreamStore((s) => s.blocks);
  /** 本轮已发送但还没出首字：时间线尾部显示「等待模型响应」占位。 */
  const awaitingFirstEvent = useStreamStore((s) => s.awaitingFirstEvent);

  const pushLocal = useStreamStore((s) => s.pushLocal);
  const commands = useUiStore((s) => s.commands);
  const setCommands = useUiStore((s) => s.setCommands);
  const setPhase = useUiStore((s) => s.setPhase);
  const setLastError = useUiStore((s) => s.setLastError);
  /** 失败路径写入的最近错误：顶部横幅渲染 + 5s 自动收起。 */
  const lastError = useUiStore((s) => s.lastError);
  const phase = useUiStore((s) => s.phase);
  const usage = useUiStore((s) => s.usage);
  const setUsage = useUiStore((s) => s.setUsage);
  const usageTotals = useUiStore((s) => s.usageTotals);
  const setUsageTotals = useUiStore((s) => s.setUsageTotals);
  const usageTurns = useUiStore((s) => s.usageTurns);
  const setUsageTurns = useUiStore((s) => s.setUsageTurns);
  const contextUsage = useUiStore((s) => s.contextUsage);
  const setContextUsage = useUiStore((s) => s.setContextUsage);

  const api = useMemo(() => createApi(token), [token]);
  /** 窗口/任务栏标题跟随当前会话：`标题 · mewcode`（无会话或标题为空时为 `mewcode`）。 */
  const currentSessionTitle = sessions.find((s) => s.sessionId === currentId)?.title?.trim() ?? '';
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.title = currentSessionTitle ? `${currentSessionTitle} · mewcode` : 'mewcode';
    return () => {
      document.title = 'mewcode';
    };
  }, [currentSessionTitle]);
  /** Composer 的 @ 文件补全：稳定引用，避免每次渲染重发查询。 */
  const searchFiles = useMemo(() => (query: string) => api.listFiles(query, 8), [api]);
  const connRef = useRef<Connection | null>(null);
  /** 服务端当前活跃会话；与 currentId 不一致时先 activate 再连 SSE。 */
  const serverSessionRef = useRef<string | null>(null);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  /** 时间线根节点：搜索跳转按块序号定位 DOM 用。 */
  const timelineRef = useRef<HTMLDivElement>(null);
  /** 历史加载/检查点刷新定义在连接 effect 里（共享 cancelled 与 conn）；回滚在 effect 外复用，故用 ref 暴露。 */
  const loadHistoryRef = useRef<((sessionId: string) => Promise<void>) | null>(null);
  const refreshCheckpointsRef = useRef<((sessionId: string) => Promise<void>) | null>(null);
  const refreshUsageRef = useRef<((sessionId: string) => Promise<void>) | null>(null);
  /** 会话列表刷新（定义在连接 effect 内）：撤销回滚成功后重拉列表。 */
  const refreshSessionsRef = useRef<(() => Promise<void>) | null>(null);

  // 主窗口把当前会话同步到 localStorage；观察窗监听 storage 事件判断"未活动"
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  // 桌面壳：顶栏就是窗口标题栏，右上角原生窗口按钮的底色/符号色要跟着明暗主题走。
  useEffect(() => {
    void window.mewcodeDesktop?.setWindowTheme?.(effectiveScheme === 'dark');
  }, [effectiveScheme]);

  useEffect(() => {
    if (observe.enabled || !currentId) return;
    try {
      window.localStorage.setItem(ACTIVE_SESSION_KEY, currentId);
    } catch {
      /* 隐私模式写不了就退化成永远"活动" */
    }
  }, [currentId, observe.enabled]);

  // 切换/新建会话后旧会话的回滚撤销令牌失效：清掉撤销横幅。
  useEffect(() => {
    setUndoRewind(null);
  }, [currentId]);

  useEffect(() => {
    if (!observe.enabled) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === ACTIVE_SESSION_KEY) setMainActive(e.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [observe.enabled]);

  /** 观察窗的目标会话不是主窗口当前会话 → 显示"未活动"。 */
  const observeInactive = observe.enabled && mainActive !== null && mainActive !== observe.sessionId;

  // 1) 会话列表：拿到"服务端当前会话"，首次进入时把它设为 currentId
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await api.listSessions();
        if (cancelled) return;
        setSessions(list);
        const active = list.find((s) => s.current)?.sessionId ?? null;
        serverSessionRef.current = active;
        if (observe.enabled && observe.sessionId) {
          // 观察窗固定在被观察会话，不管服务端当前活跃的是哪个
          setCurrent(observe.sessionId);
          return;
        }
        if (!useSessionStore.getState().currentId) {
          const id = active ?? list[0]?.sessionId ?? null;
          if (id) setCurrent(id);
          else setLoadingHistory(false);
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) setLink('unauthorized');
        else if (!useSessionStore.getState().currentId) setLoadingHistory(false);
      }
      if (!cancelled) {
        void api
          .healthz()
          .then(() => setLink((l) => (l === 'offline' ? 'reconnecting' : l)))
          .catch(() => setLastError('无法连接后端，请确认 mewcode --remote 已启动'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, api, setSessions, setCurrent, setLastError]);

  // 2) 当前会话：切换 → activate → 拉历史 → 从最新 seq 接 SSE
  useEffect(() => {
    if (!token || !currentId) return;
    let cancelled = false;
    let activeSeq = 0;
    /** 当前 effect 是否仍是最新一次加载（旧加载的迟到结果直接丢弃，也不碰骨架屏状态）。 */
    const isActive = (seq: number): boolean => !cancelled && seq === loadSeqRef.current;
    const beginLoad = (): number => {
      activeSeq = ++loadSeqRef.current;
      setLoadingHistory(true);
      return activeSeq;
    };
    beginLoad();
    setDecisions({});
    setUsageTurns([]);
    setPhase('idle');

    /** 把 connected / permission_mode 解析出的权限信息写进状态（事件与历史回放共用）。 */
    const applyPermissionState = (
      update: { mode?: PermissionModeValue; plan: boolean } | null,
    ): void => {
      if (!update) return;
      if (update.mode) setPermissionMode(update.mode);
      setPlanActive(update.plan);
    };

    async function refreshSessions() {
      try {
        const list = await api.listSessions();
        if (!cancelled) setSessions(list);
      } catch {
        /* 列表刷新失败不打断对话 */
      }
    }
    refreshSessionsRef.current = refreshSessions;

    const conn = new Connection({
      token,
      sessionId: observe.enabled ? (observe.sessionId ?? undefined) : undefined,
      onEvent: (env) => {
        if (env.type === 'connected') {
          // /resume 与 /clear 会在服务端换会话（新 sessionId / 新事件总线），并把当前会话
          // 通过旧总线上的 connected 广播过来。主窗口据此切 currentId → 触发下面的 effect
          // 重新拉历史并重连到新总线；观察窗固定跟随被观察会话，不跟随服务端活动会话。
          const payload = env.data as Partial<ConnectedPayload> | null;
          if (typeof payload?.cwd === 'string' && payload.cwd.length > 0) setCwd(payload.cwd);
          // 每次建连的 connected 带完整运行态（模型/审批模式/智能体三开关），重连/切会话后据此复位 UI。
          setModelInfo((prev) => mergeModelInfo(prev, payload));
          applyPermissionState(permissionFromPayload(payload));
          applyAgentRuntimeFlags(payload);
          const session = payload?.session;
          if (
            !observe.enabled &&
            typeof session === 'string' &&
            session.length > 0 &&
            session !== currentId
          ) {
            // 服务端已经切过去了：记下来，避免下面的 effect 再发一次多余的 activate
            serverSessionRef.current = session;
            setCurrent(session);
          }
          return;
        }
        if (env.type === 'commands') {
          setCommands(parseCommands(env.data));
          return;
        }
        if (env.type === 'usage') {
          const u = env.data as { inputTokens?: number; outputTokens?: number };
          setUsage({ input: u.inputTokens ?? 0, output: u.outputTokens ?? 0 });
          return;
        }
        if (env.type === 'mode') {
          setPlanActive((env.data as { mode?: string } | null)?.mode === 'plan');
          return;
        }
        // 新增的 model / permission_mode 尚未进 protocol.ts 的 EventType 联合（由后端契约约定），
        // 用宽松字符串比较，避免依赖其他文件的类型改动。
        const rawEventType: string = env.type;
        if (rawEventType === 'model') {
          setModelInfo((prev) => mergeModelInfo(prev, env.data));
          // 模型切换的 reload 帧可能顺带最新智能体三开关；有布尔字段时同步。
          applyAgentRuntimeFlags(env.data);
          return;
        }
        if (rawEventType === 'permission_mode') {
          applyPermissionState(permissionFromPayload(env.data, 'mode'));
          return;
        }
        if (rawEventType === 'subagents') {
          const data = env.data as { enabled?: unknown } | null;
          if (typeof data?.enabled === 'boolean') {
            setSubagentsEnabled(data.enabled);
            // 兼容旧事件：关闭子智能体时后端会同步关闭协调者模式，避免残留开启态。
            if (!data.enabled) setCoordinatorMode(false);
          }
          return;
        }
        if (rawEventType === 'agent_settings') {
          // 智能体三开关变更（含其他窗口/桌面壳触发）：更新生效值并记录持久化快照。
          applyAgentSettingsEvent(env.data);
          return;
        }
        if (env.type === 'clear') {
          // 清空时间线（reducer 会 reset）+ 检查点地图；随后的 replay 帧会按帧重建。
          setCheckpoints({});
          ingestEvent(env);
          return;
        }
        if (env.type === 'truncate') {
          // 编辑/重新生成：截断时间线块，并同步清掉 recordCount > index 的失效检查点。
          const cutIndex = Number((env.data as { record?: number } | null)?.record);
          if (Number.isFinite(cutIndex)) {
            setCheckpoints((map) => {
              const kept: Record<number, Checkpoint> = {};
              for (const [key, value] of Object.entries(map)) {
                if (typeof value.recordCount !== 'number' || value.recordCount <= cutIndex) {
                  kept[Number(key)] = value;
                }
              }
              return kept;
            });
          }
          ingestEvent(env);
          return;
        }
        if (env.type === 'checkpoint') {
          const checkpoint = checkpointFromPayload(env.data);
          if (checkpoint) setCheckpoints((map) => ({ ...map, [checkpoint.id]: checkpoint }));
          ingestEvent(env);
          return;
        }
        if (env.type === 'context_usage') {
          const c = env.data as Partial<ContextUsagePayload> | null;
          setContextUsage(
            c && typeof c.used === 'number' && typeof c.window === 'number'
              ? { used: c.used, window: c.window }
              : null,
          );
          return;
        }
        if (env.type === 'rewind') {
          // 回滚后 id 更大的检查点都已失效：从地图里删掉；兜底列表再拉一次对齐服务端
          const rewindId = Number((env.data as { id?: number } | null)?.id);
          if (Number.isFinite(rewindId)) {
            setCheckpoints((map) => {
              const kept: Record<number, Checkpoint> = {};
              for (const [key, value] of Object.entries(map)) {
                if (Number(key) <= rewindId) kept[Number(key)] = value;
              }
              return kept;
            });
            void refreshCheckpointsRef.current?.(currentId);
          }
          ingestEvent(env);
          return;
        }
        if (env.type === 'stream_text') {
          setPhase('streaming');
        }
        if (env.type === 'turn_complete') {
          // 一次工具回合结束不代表整个任务结束（后面可能还有下一轮模型调用）：
          // 只有 loop_complete 才把界面切回空闲，否则排队消息会被过早放行并撞上 409。
          void refreshSessions();
        }
        if (env.type === 'loop_complete') {
          setPhase('idle');
          clearBusyBanner();
          loopActiveRef.current = false;
          setLoopActive(false);
          setStopping(false);
          setGuideMode(false);
          void refreshSessions();
          // 一轮结束后刷新「累计」：新会话/新写入的 .usage.jsonl 只有服务端知道，
          // 只在打开会话时拉一次会一直停在 0（验收 C1 的回归点）。
          if (!observe.enabled) {
            void refreshUsageRef.current?.(currentId);
          }
        }
        ingestEvent(env);
        // 整轮任务真正结束后，把排队中的待发送消息按顺序放行一条（下一条等下一轮结束）。
        if (env.type === 'loop_complete') flushPendingRef.current?.();
      },
      onStatus: (s) => {
        if (s === 'unauthorized') {
          setLink('unauthorized');
          return;
        }
        setLink(s === 'open' ? 'online' : 'reconnecting');
        if (s === 'connecting' && blocksRef.current.length > 0) setBanner('连接断开，正在重连…');
        if (s === 'open') {
          // SSE 重连成功只清连接类告警；「上一轮还在执行…」之类的一次性提示不能被自动清掉
          setBanner((current) =>
            current === '连接断开，正在重连…' || current === '事件出现缺口，正在重新同步…' ? null : current,
          );
        }
      },
      onResync: () => setBanner('事件出现缺口，正在重新同步…'),
    });
    connRef.current = conn;

    /** 检查点兜底列表：replay 里没有 checkpoint 帧的老会话也保持地图与服务端一致。 */
    async function refreshCheckpoints(sessionId: string, seq: number = activeSeq) {
      try {
        const list = await api.listCheckpoints(sessionId);
        if (isActive(seq)) setCheckpoints(Object.fromEntries(list.map((cp) => [cp.id, cp])));
      } catch {
        /* 检查点列表拿不到不打断对话；时间线只是少一层兜底 */
      }
    }

    /** 拉服务端权威累计用量；状态栏「累计」以此为准，失败回退 0 不猜数。 */
    async function refreshUsage(sessionId: string, seq: number = activeSeq) {
      try {
        const report = await api.usage(sessionId);
        if (isActive(seq)) {
          setUsageTotals(report.totals);
          setUsageTurns(report.turns ?? []);
        }
      } catch {
        if (isActive(seq)) {
          setUsageTotals({ input: 0, output: 0 });
          setUsageTurns([]);
        }
      }
    }

    /** 拉历史 → 重放 → 接 SSE。初始进入与回滚成功后都走这里，重放前先 reset 避免重复入块。 */
    async function loadHistory(sessionId: string) {
      const seq = beginLoad();
      const isCurrent = (): boolean => isActive(seq);
      try {
        // 切换/重载会话时丢弃旧会话的排队消息，避免发到新会话；本轮执行状态也随之重置
        pendingRef.current = [];
        setPendingSends([]);
        cancelQueueEdit();
        loopActiveRef.current = false;
        setLoopActive(false);
        setStopping(false);
        useStreamStore.getState().reset();
        useSessionStore.getState().setTodos([]);
        setCheckpoints({});
        setUndoRewind(null);
        setUsage(null);
        setUsageTotals({ input: 0, output: 0 });
        setUsageTurns([]);
        setContextUsage(null);
        setLoadedSessionId(null);
        const history = await api.history(sessionId);
        if (!isCurrent()) return;
        history.events.forEach((env) => {
          // 历史里的 commands 帧只存在于缓冲里（SSE 从最新 seq 起接着推，不会再补发），
          // 必须在这里恢复，否则刷新/切会话后 `/` 候选为空。
          if (env.type === 'commands') setCommands(parseCommands(env.data));
          // 模型/审批模式同理：回放里若带 connected / model / permission_mode（以及 mode）帧，
          // 一并应用，避免刷新或切会话后先闪回默认值、再等实时 connected 才纠正。
          // 回放里的 connected 只取运行态字段，不触发会话切换（避免切会话循环）。
          const replayType: string = env.type;
          if (replayType === 'connected') {
            const payload = env.data as Partial<ConnectedPayload> | null;
            if (typeof payload?.cwd === 'string' && payload.cwd.length > 0) setCwd(payload.cwd);
            setModelInfo((prev) => mergeModelInfo(prev, payload));
            applyPermissionState(permissionFromPayload(payload));
            applyAgentRuntimeFlags(payload);
          } else if (replayType === 'model') {
            setModelInfo((prev) => mergeModelInfo(prev, env.data));
            applyAgentRuntimeFlags(env.data);
          } else if (replayType === 'permission_mode') {
            applyPermissionState(permissionFromPayload(env.data, 'mode'));
          } else if (replayType === 'agent_settings') {
            applyAgentSettingsEvent(env.data);
          } else if (replayType === 'subagents') {
            const data = env.data as { enabled?: unknown } | null;
            if (typeof data?.enabled === 'boolean') {
              setSubagentsEnabled(data.enabled);
              if (!data.enabled) setCoordinatorMode(false);
            }
          } else if (replayType === 'mode') {
            setPlanActive((env.data as { mode?: string } | null)?.mode === 'plan');
          }
          ingestEvent(env);
        });
        // 刷新/切会话后保留最近一次用量与上下文占用（否则状态栏回到"本轮 —"）
        let restoredUsage = false;
        let restoredContext = false;
        for (let i = history.events.length - 1; i >= 0 && !(restoredUsage && restoredContext); i--) {
          const env = history.events[i]!;
          if (!restoredUsage && env.type === 'usage') {
            const u = env.data as { inputTokens?: number; outputTokens?: number };
            setUsage({ input: u.inputTokens ?? 0, output: u.outputTokens ?? 0 });
            restoredUsage = true;
          } else if (!restoredContext && env.type === 'context_usage') {
            const c = env.data as Partial<ContextUsagePayload> | null;
            if (c && typeof c.used === 'number' && typeof c.window === 'number') {
              setContextUsage({ used: c.used, window: c.window });
              restoredContext = true;
            }
          }
        }
        // 累计用量以服务端 totals 为准：拉一次后不再把 usage 事件增量相加（run 快照会重复计数）。
        // 加载完成前状态栏「累计」为 0；失败也回退 0，不猜数。
        await refreshUsage(sessionId, seq);
        if (!isCurrent()) return;
        // 刷新后旧审批/追问卡按服务端结算记录置灰，按钮不再出现
        setDecisions(decisionsFromHistory(history.settledPermissions, history.settledQuestions));
        conn.start(history.seq);
        await refreshCheckpoints(sessionId, seq);
        if (!isCurrent()) return;
        // 历史 + 检查点都回放完：时间线现在确实是这个会话的 blocks 了
        setLoadedSessionId(sessionId);
      } catch (e) {
        if (!isCurrent()) return;
        // 跳转失败就别留 pending 锚点，否则以后手动进这个会话会莫名滚动
        setAnchor((pending) => (pending && pending.sessionId === sessionId ? null : pending));
        if (e instanceof ApiError && e.status === 401) {
          setLink('unauthorized');
          return;
        }
        if (e instanceof ApiError && e.status === 409) {
          flashBanner(setBanner, '上一轮还在执行，等它结束再切换会话');
          // 切换没生效：把侧栏选中项退回服务端仍在跑的会话，否则界面与实际会话不一致
          // 失效当前加载序号，让骨架屏交由退回会话的新一轮加载关闭，避免闪一下旧内容
          if (serverSessionRef.current && serverSessionRef.current !== currentId) {
            loadSeqRef.current += 1;
            setCurrent(serverSessionRef.current);
          }
          return;
        }
        if (e instanceof ApiError && e.status === 404) {
          // 会话在服务端已不存在（重启过/被清掉）：拉一次列表回到服务端当前会话
          if (observe.enabled) {
            setBanner('被观察的会话不存在或已结束');
            conn.start(undefined);
            return;
          }
          const list = await api.listSessions().catch(() => []);
          const active = list.find((s) => s.current)?.sessionId ?? list[0]?.sessionId;
          if (active && active !== currentId) {
            loadSeqRef.current += 1;
            setCurrent(active);
            return;
          }
        }
        setLastError(e instanceof Error ? e.message : String(e));
        // 会话同步失败也不能把实时流丢掉：仍然接 SSE，至少后续事件能上屏
        useStreamStore.getState().reset();
        useSessionStore.getState().setTodos([]);
        conn.start(undefined);
      } finally {
        // 只有仍是最新一次加载才收掉骨架屏；被新加载取代时由新加载负责
        if (isActive(seq)) setLoadingHistory(false);
      }
    }
    loadHistoryRef.current = loadHistory;
    refreshCheckpointsRef.current = refreshCheckpoints;
    refreshUsageRef.current = refreshUsage;

    void (async () => {
      try {
        if (!observe.enabled && serverSessionRef.current !== currentId) {
          const switched = await api.activateSession(currentId);
          serverSessionRef.current = switched.sessionId;
        }
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 401) {
          setLink('unauthorized');
          return;
        }
        if (e instanceof ApiError && e.status === 409) {
          flashBanner(setBanner, '上一轮还在执行，等它结束再切换会话');
          // 搜索跳转也一并放弃：切不过去就不该等它
          setAnchor(null);
          // 切换没生效：把侧栏选中项退回服务端仍在跑的会话，否则界面与实际会话不一致
          if (serverSessionRef.current && serverSessionRef.current !== currentId) {
            // 失效本次加载序号：骨架屏交给退回会话的新一轮加载关闭
            loadSeqRef.current += 1;
            setCurrent(serverSessionRef.current);
            return;
          }
          // 无法回退（不知道服务端当前会话）时不卡在骨架屏：照常拉一次历史/接流
        }
        // 其他激活失败不在这里收尾：下面的 loadHistory 还会试着拉历史并接上实时流
      }
      await loadHistory(currentId);
    })();

    return () => {
      cancelled = true;
      // 当前（未被更新的加载取代的）加载在切换/卸载时结束：收掉骨架屏
      if (loadSeqRef.current === activeSeq) setLoadingHistory(false);
      conn.stop();
      connRef.current = null;
      loadHistoryRef.current = null;
      refreshCheckpointsRef.current = null;
      refreshUsageRef.current = null;
      refreshSessionsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, currentId]);

  /**
   * 搜索跳转落点：目标会话历史回放完（loadedSessionId 对齐）后，
   * 取第一个 record >= 锚点的块滚到视口中间并高亮 1.5s；找不到只给提示。
   */
  useEffect(() => {
    if (!anchor || anchor.sessionId !== currentId || loadedSessionId !== anchor.sessionId) return;
    const target = blocks.find((b) => typeof b.record === 'number' && b.record >= anchor.record)?.record;
    setAnchor(null);
    if (typeof target !== 'number' || !revealBlock(target)) {
      flashBanner(setBanner, '已打开会话；该消息较早，请向上翻阅');
    }
    // revealBlock 每次渲染都是新函数，放进依赖只会无限重跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor, blocks, currentId, loadedSessionId]);

  /**
   * 按 record 号定位时间线里的块元素（Timeline 已把 data-record 放在每块根节点）。
   * 找不到才算"该消息较早"；DOM 结构变化不再影响落点。滚动与高亮样式保持原样。
   */
  function revealBlock(record: number): boolean {
    const viewport = timelineRef.current?.querySelector<HTMLElement>('.mantine-ScrollArea-viewport') ?? null;
    const el = findRecordElement(viewport, record);
    if (!el) {
      // 目标块被历史分页折叠在更早页：请求 Timeline 展开并滚动，挂载后再补高亮。
      if (!blocks.some((b) => b.record === record)) return false;
      window.dispatchEvent(new CustomEvent(TIMELINE_JUMP_EVENT, { detail: { record } }));
      highlightRecordWhenMounted(record);
      return true;
    }
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center' });
    } else if (viewport) {
      // 没有 scrollIntoView 时退回按 offsetTop 滚到视口中部
      viewport.scrollTop = Math.max(0, el.offsetTop - viewport.clientHeight / 2);
    }
    ensureJumpHighlightStyle();
    el.classList.add(JUMP_HIGHLIGHT_CLASS);
    window.setTimeout(() => el.classList.remove(JUMP_HIGHLIGHT_CLASS), 1500);
    return true;
  }

  /** 分页展开后目标块才挂载：rAF 重试等它出现，再补上搜索跳转高亮（滚动由 Timeline 负责）。 */
  function highlightRecordWhenMounted(record: number): void {
    let attempts = 0;
    const tick = () => {
      const viewport =
        timelineRef.current?.querySelector<HTMLElement>('.mantine-ScrollArea-viewport') ?? null;
      const el = findRecordElement(viewport, record);
      if (el) {
        ensureJumpHighlightStyle();
        el.classList.add(JUMP_HIGHLIGHT_CLASS);
        window.setTimeout(() => el.classList.remove(JUMP_HIGHLIGHT_CLASS), 1500);
        return;
      }
      attempts += 1;
      if (attempts <= 180) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** 当前是否有任务在跑（含排队消息正在发送的瞬间）。 */
  function isLoopBusy(): boolean {
    return (
      sendingRef.current ||
      loopActiveRef.current ||
      useStreamStore.getState().awaitingFirstEvent ||
      useUiStore.getState().phase === 'streaming'
    );
  }

  function enqueueSend(text: string, images?: ChatImagePayload[], files?: ChatFilePayload[]): void {
    const item: PendingSend = {
      id: `pending-${++pendingSeqRef.current}`,
      text,
      images: images && images.length > 0 ? images : undefined,
      ...(files && files.length > 0 ? { files } : {}),
    };
    const next = [...pendingRef.current, item];
    pendingRef.current = next;
    setPendingSends(next);
  }

  function cancelQueueEdit(): void {
    editingIdRef.current = null;
    setEditingId(null);
    setEditingDraft('');
  }

  function startQueueEdit(item: PendingSend): void {
    editingIdRef.current = item.id;
    setEditingId(item.id);
    setEditingDraft(item.text);
  }

  /** 保存行内编辑：保留 id/顺序/图片/文件；纯附件项允许留空文本，无附件且空白则不允许保存。 */
  function saveQueueEdit(id: string): void {
    if (editingIdRef.current !== id) return;
    const item = pendingRef.current.find((p) => p.id === id);
    if (!item) {
      cancelQueueEdit();
      return;
    }
    const blankDraft = editingDraft.trim().length === 0;
    const hasImages = Boolean(item.images && item.images.length > 0);
    const hasFiles = Boolean(item.files && item.files.length > 0);
    if (blankDraft && !hasImages && !hasFiles) return;
    const text = blankDraft ? '' : editingDraft;
    const next = pendingRef.current.map((p) => (p.id === id ? { ...p, text } : p));
    pendingRef.current = next;
    setPendingSends(next);
    cancelQueueEdit();
  }

  function removePending(id: string): void {
    const next = pendingRef.current.filter((item) => item.id !== id);
    pendingRef.current = next;
    setPendingSends(next);
    if (editingIdRef.current === id) cancelQueueEdit();
  }

  /** 把 fromId 移到 toId 所在位置；发送顺序始终以 pendingRef 为准（flushPending 只取队首）。 */
  function reorderPending(fromId: string, toId: string): void {
    if (fromId === toId) return;
    const current = pendingRef.current;
    const from = current.findIndex((item) => item.id === fromId);
    const to = current.findIndex((item) => item.id === toId);
    if (from < 0 || to < 0) return;
    const next = [...current];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    pendingRef.current = next;
    setPendingSends(next);
  }

  /** 键盘/无鼠标场景：上移或下移一位。 */
  function movePendingBy(id: string, delta: number): void {
    const current = pendingRef.current;
    const from = current.findIndex((item) => item.id === id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= current.length) return;
    const next = [...current];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    pendingRef.current = next;
    setPendingSends(next);
  }

  function startQueueDrag(id: string, event: React.DragEvent<HTMLElement>): void {
    draggingQueueIdRef.current = id;
    setDraggingQueueId(id);
    setDragOverQueueId(id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      // Firefox 需要 setData 才会真正开始拖拽；内容本身不用于读取（状态在 ref 里）。
      event.dataTransfer.setData('text/plain', id);
    }
  }

  function endQueueDrag(): void {
    draggingQueueIdRef.current = null;
    setDraggingQueueId(null);
    setDragOverQueueId(null);
  }

  function handleQueueDragOver(targetId: string, event: React.DragEvent<HTMLElement>): void {
    if (!draggingQueueIdRef.current) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (dragOverQueueId !== targetId) setDragOverQueueId(targetId);
  }

  function handleQueueDrop(targetId: string, event: React.DragEvent<HTMLElement>): void {
    event.preventDefault();
    const fromId = draggingQueueIdRef.current ?? event.dataTransfer?.getData('text/plain') ?? null;
    endQueueDrag();
    if (fromId) reorderPending(fromId, targetId);
  }

  /** 真正发一条消息；false 表示没被服务端受理（调用方决定放回队列还是恢复草稿）。 */
  async function sendNow(
    text: string,
    images?: ChatImagePayload[],
    files?: ChatFilePayload[],
  ): Promise<boolean> {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能发送消息');
      return false;
    }
    if (!token) return false;
    sendingRef.current = true;
    // 先进入执行态/等待占位，再发 POST：秒回的任务（例如排队消息在本轮
    // loop_complete 后立刻发出）可能在 fetch 返回前就推来事件与 loop_complete；
    // 若在其后才 beginTurn()/置 loopActive，会把已结束的轮次重新标成"执行中/等待模型响应"。
    // 不做本地回显：服务端会发 replay_user（入缓冲，刷新后也能回放），
    // 本地再 push 一次就会出现"发一次显示两次"。
    loopActiveRef.current = true;
    setLoopActive(true);
    setStopping(false);
    useStreamStore.getState().beginTurn();
    try {
      // 保持旧调用形态：无附件时只传 content，避免影响既有断言与兼容层。
      if (files && files.length > 0) {
        // 有通用文件附件：图片与文件都必须先上传成功，再统一走 attachments 引用发送；
        // 任一上传失败都按发送失败处理（抛错 → 恢复草稿/队列），不静默丢弃附件。
        if (typeof api.uploadAttachment !== 'function') {
          throw new Error('当前服务端不支持附件上传');
        }
        const imageRefs =
          images && images.length > 0 ? await uploadAttachments(api, images) : [];
        if (imageRefs === null) throw new Error('图片上传失败');
        const fileRefs = await uploadFileAttachments(api, files);
        if (fileRefs === null) throw new Error('附件上传失败');
        await api.sendMessage(text, undefined, [...imageRefs, ...fileRefs]);
      } else if (images && images.length > 0) {
        // 优先走附件上传（POST /attachments → attachments[]）；接口缺失或任一上传失败
        // 时退回旧的内联 images 载荷，确保消息不丢、兼容旧后端。
        const attachments = await uploadAttachments(api, images);
        if (attachments) await api.sendMessage(text, undefined, attachments);
        else await api.sendMessage(text, images);
      } else await api.sendMessage(text);
      setUndoRewind(null);
      setLastError(null);
      clearBusyBanner();
      return true;
    } catch (e) {
      loopActiveRef.current = false;
      setLoopActive(false);
      useStreamStore.getState().endWait();
      if (e instanceof ApiError && e.status === 409) {
        flashBanner(setBanner, '上一轮还在执行，等它结束再发');
        return false;
      }
      const msg = e instanceof Error ? e.message : String(e);
      setLastError(msg);
      pushLocal({ kind: 'error', text: `发送失败：${msg}` });
      return false;
    } finally {
      sendingRef.current = false;
    }
  }

  /** 发送队列里最早的一条；只在本轮空闲时由 loop_complete 或「立即发送」触发。 */
  function flushPending(): void {
    if (observe.enabled || flushingRef.current || isLoopBusy()) return;
    const next = pendingRef.current[0];
    if (!next) return;
    // 正在编辑这条且草稿未保存时：发送已保存文本，退出编辑态
    if (editingIdRef.current === next.id) cancelQueueEdit();
    flushingRef.current = true;
    const rest = pendingRef.current.slice(1);
    pendingRef.current = rest;
    setPendingSends(rest);
    void sendNow(next.text, next.images, next.files).then((ok) => {
      flushingRef.current = false;
      if (!ok) {
        // 没发出去：放回队首，留给用户重试或取消，避免静默丢失
        const restored = [next, ...pendingRef.current];
        pendingRef.current = restored;
        setPendingSends(restored);
      }
    });
  }
  flushPendingRef.current = flushPending;

  /** 返回 true=已受理或已入队（输入框可清空），false=没发出去（前端恢复草稿）。 */
  async function handleSend(
    text: string,
    images?: ChatImagePayload[],
    files?: ChatFilePayload[],
  ): Promise<boolean> {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能发送消息');
      return false;
    }
    if (!token) return false;
    const withImages = images && images.length > 0 ? images : undefined;
    const withFiles = files && files.length > 0 ? files : undefined;
    // 运行中引导：纯文本直接 POST /messages {guide:true}，不进入待发送队列；
    // 带图片/文件或服务端不支持时退回普通排队，避免附件被静默丢弃。
    if (guideMode && isLoopBusy()) {
      if (withImages || withFiles) {
        enqueueSend(text, withImages, withFiles);
        flashBanner(setBanner, '引导仅支持纯文本，已按普通消息排队');
        return true;
      }
      if (!text.trim()) return false;
      try {
        if (typeof api.sendGuide !== 'function') throw new Error('当前服务端不支持运行中引导');
        await api.sendGuide(text);
        clearBusyBanner();
        flashBanner(setBanner, '引导已发送，将在当前步骤结束后生效');
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          // 本轮刚刚结束：转为普通排队，等 loop_complete 后按顺序发出。
          enqueueSend(text, withImages, withFiles);
          flashBanner(setBanner, '本轮刚刚结束，已改为待发送排队');
          return true;
        }
        setLastError(e instanceof Error ? e.message : String(e));
        return false;
      }
    }
    if (isLoopBusy() || pendingRef.current.length > 0) {
      enqueueSend(text, withImages, withFiles);
      // 空闲但队列里还有上一条没发出去（例如之前 409 失败）：顺手重试，保持顺序
      if (!isLoopBusy()) queueMicrotask(() => flushPendingRef.current?.());
      return true;
    }
    return sendNow(text, withImages, withFiles);
  }

  async function handleNewSession() {
    try {
      const created = await api.createSession();
      serverSessionRef.current = created.sessionId;
      setCurrent(created.sessionId);
      // 新建的会话还没落盘，列表不会自己出现它：主动刷新一次
      const list = await api.listSessions();
      setSessions(list);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        flashBanner(setBanner, '上一轮还在执行，等它结束再新建会话');
        return;
      }
      setLastError(e instanceof Error ? e.message : String(e));
    }
  }

  /** 用服务端返回的会话摘要替换列表中的同一项（重命名/置顶/归档的乐观后同步）。 */
  function applySessionUpdate(updated: SessionInfo) {
    const current = useSessionStore.getState().sessions;
    if (current.some((s) => s.sessionId === updated.sessionId)) {
      setSessions(current.map((s) => (s.sessionId === updated.sessionId ? { ...s, ...updated } : s)));
    } else {
      setSessions([...current, updated]);
    }
  }

  /** 重命名失败向上抛，由 Shell 行内提示并允许重试；空串表示清除重命名覆盖。 */
  async function handleRenameSession(sessionId: string, title: string) {
    if (observe.enabled) return;
    const updated = await api.patchSession(sessionId, { title });
    applySessionUpdate(updated);
  }

  async function handleTogglePin(sessionId: string, pinned: boolean) {
    if (observe.enabled) return;
    try {
      applySessionUpdate(await api.patchSession(sessionId, { pinned }));
    } catch (e) {
      setLastError(`置顶操作失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function handleToggleArchive(sessionId: string, archived: boolean) {
    if (observe.enabled) return;
    try {
      applySessionUpdate(await api.patchSession(sessionId, { archived }));
    } catch (e) {
      setLastError(`归档操作失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 删除会话：失败向上抛给 Shell 确认弹层展示；删的是当前会话时服务端会优先切到最近一个
   * 未归档且非空的会话（没有可用会话才新建空会话），以返回的 currentSessionId 为准切过去
   * （connected 广播可能先到，重复设置无害）。
   */
  async function handleDeleteSession(sessionId: string) {
    if (observe.enabled) return;
    try {
      const result = await api.deleteSession(sessionId);
      if (sessionId === currentId && result.currentSessionId) {
        serverSessionRef.current = result.currentSessionId;
        setCurrent(result.currentSessionId);
      }
      const list = await api.listSessions();
      setSessions(list);
    } catch (e) {
      setLastError(`删除会话失败：${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
  }

  async function handleDecide(id: string, decision: Decision, feedback?: string) {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能审批');
      return;
    }
    // 先记录旧值，失败时精确回滚；乐观更新让卡片立即响应。
    const previous = decisionsRef.current[id];
    setDecisions((d) => decide({ decided: d }, id, decision).decided);
    try {
      const result = await api.settleApproval(id, decision, feedback);
      // 409 = 已在别处结算（幂等）：收敛为 'settled'，与成功一样 resolve，卡片据此显示已处理
      setDecisions((d) => ({ ...d, [id]: result.ok ? decision : 'settled' }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/already_settled|409/.test(msg)) {
        setDecisions((d) => ({ ...d, [id]: 'settled' }));
        return;
      }
      // 非 409 失败：回滚乐观更新（恢复点击前的决策或移除），记错误并 RETHROW，
      // 让 ApprovalCard 展示行内错误并允许重试。
      setDecisions((d) => {
        if (previous === undefined) {
          if (!(id in d)) return d;
          const next = { ...d };
          delete next[id];
          return next;
        }
        return { ...d, [id]: previous };
      });
      setLastError(`审批提交失败：${msg}`);
      throw e;
    }
  }

  function handleAnswer(id: string, answers: Answer[]): boolean {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能回答提问');
      return false;
    }
    // 后端 AskUserTool 要 {问题: 答案} 的 map；发数组会被 Jackson 当 List 而静默丢弃
    const payload = Object.fromEntries(answers.map((a) => [a.question, a.answer]));
    // 后端 WS 帧格式是 {type, data}；漏掉 data 这层，服务端会当空帧静默丢弃
    const sent = connRef.current?.sendUp({ type: 'ask_user_response', data: { id, answers: payload } });
    if (!sent) {
      setLastError('连接已断开，答案还没发出——等顶部显示"已连接"后再点提交');
      return false;
    }
    setDecisions((d) => decide({ decided: d }, id, 'allow').decided);
    return true;
  }

  /**
   * 三档回滚：真正回滚后按服务端返回的 changedFiles 说清动了哪些文件。
   *
   * 预览只对会动文件的两档有意义（确认区里没法展示——onRewind 要等确认后才触发），
   * 失败也不阻断；conversation_only 服务端不改文件，直接跳过预览。
   * 成功后不在这里 reset：loadHistory 重放前自己会 reset，外层多清一次只会在
   * 回滚请求期间切会话时把新会话时间线清空且不重载。
   */
  async function handleRewind(checkpoint: Checkpoint, mode: string) {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能回滚');
      return;
    }
    if (!currentId) return;
    const target = checkpoints[checkpoint.id] ?? checkpoint;
    // 只恢复对话不动文件：无需文件预览
    let previewFailed = false;
    if (mode !== 'conversation_only') {
      try {
        await api.previewCheckpoint(currentId, target.id);
      } catch {
        // 预览失败不阻断回滚，只在文案里降级说明明细不可用
        previewFailed = true;
      }
    }
    try {
      const result = await api.rewindSession(currentId, target.id, mode);
      // 必须等历史重放完再返回：重放开头会 reset 事件流，
      // 若用户紧接着发消息，那条 replay_user/回复会被 reset 抹掉（表现为"消息被吞"）。
      await loadHistoryRef.current?.(currentId);
      // 撤销令牌在历史重放完成后再写入（loadHistory 开头会清一次撤销状态，避免旧令牌残留）。
      setUndoRewind(
        result.undoToken
          ? {
              token: result.undoToken,
              userText: target.userText || checkpoint.userText || '',
              checkpointId: target.id,
            }
          : null,
      );
      clearBusyBanner();
      // 以服务端实际还原的文件为准：预览列出的是"有差异的文件"，与档位无关
      flashBanner(
        setBanner,
        mode === 'conversation_only'
          ? '已回滚：只恢复了对话，文件保持现状'
          : result.changedFiles.length === 0
            ? '已回滚：这次没有文件改动'
            : `已回滚：已还原 ${result.changedFiles.length} 个文件${previewFailed ? '（文件明细不可用）' : ''}`,
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        flashBanner(setBanner, '正在生成，稍后再回滚');
        return;
      }
      if (e instanceof ApiError && e.status === 410) {
        flashBanner(setBanner, '该检查点已过期');
        // 过期检查点不该留在时间线上让人反复点
        void refreshCheckpointsRef.current?.(currentId);
        return;
      }
      setLastError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * 编辑/重新生成进入本轮执行态：必须在发 POST 之前调用（与 sendNow 同一防竞态思路）。
   * 秒回的任务可能在 fetch 返回前就推来 replay/stream/loop_complete；若等 POST 返回后
   * 才 beginTurn()/置 loopActive，会把已结束的轮次重新标成"执行中/等待模型响应"而卡住。
   * 同时清掉旧的撤销横幅、上一轮错误与一次性告警。
   */
  function beginRewriteTurn(): void {
    setUndoRewind(null);
    setLastError(null);
    clearBusyBanner();
    loopActiveRef.current = true;
    setLoopActive(true);
    setStopping(false);
    useStreamStore.getState().beginTurn();
  }

  /** 编辑/重新生成 POST 失败：回滚 beginRewriteTurn 提前进入的执行态，让界面回到空闲。 */
  function rollbackRewriteTurn(): void {
    loopActiveRef.current = false;
    setLoopActive(false);
    setStopping(false);
    useStreamStore.getState().endWait();
  }

  /**
   * 编辑/重新生成失败文案：409 统一 busy；404/400 取后端 body.error（常见错误码友好化）；
   * 其余走 failureDetail。
   */
  function rewriteFailure(e: unknown): string {
    if (e instanceof ApiError && e.status === 409) {
      return '上一轮还在执行，等它结束再操作';
    }
    if (e instanceof ApiError && (e.status === 400 || e.status === 404)) {
      const body = e.body as { error?: unknown; message?: unknown } | null;
      const code = body && typeof body.error === 'string' ? body.error.trim() : '';
      const message = body && typeof body.message === 'string' ? body.message.trim() : '';
      const friendly: Record<string, string> = {
        busy: '上一轮还在执行，等它结束再操作',
        not_found: '消息不存在或已被删除，请刷新会话后重试',
        unknown_record: '消息不存在或已被删除，请刷新会话后重试',
        invalid_index: '这条消息已无法编辑，请刷新会话后重试',
        empty_content: '消息内容不能为空',
      };
      if (code && friendly[code]) return friendly[code];
      // 后端 error 可能直接是面向用户的文案；优先展示它，其次 message。
      if (code) return code;
      if (message) return message;
    }
    return failureDetail(e);
  }

  /** 编辑用户消息并重发：后端截断到 record、恢复文件/检查点后重新执行本轮。 */
  async function handleEditUser(record: number, content: string): Promise<void> {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能编辑消息');
      return;
    }
    if (!currentId) return;
    if (isLoopBusy()) {
      flashBanner(setBanner, '上一轮还在执行，等它结束再操作');
      return;
    }
    sendingRef.current = true;
    // 先进入执行态再发 POST：秒回任务可能在 fetch 返回前就推来 replay/stream/loop_complete，
    // 若等 POST 返回才置运行态，会把已结束的轮次重新标成"执行中"（界面卡住不再有事件）。
    beginRewriteTurn();
    try {
      await api.editMessage(currentId, record, content);
    } catch (e) {
      // 没被受理：回滚提前进入的执行态，再把失败原因提示出来；编辑内容由编辑框保留。
      rollbackRewriteTurn();
      const detail = rewriteFailure(e);
      const busy = detail === '上一轮还在执行，等它结束再操作';
      flashBanner(setBanner, busy ? detail : `编辑失败：${detail}`, 6000);
      return;
    } finally {
      sendingRef.current = false;
    }
  }

  /** 重新生成某条用户消息的回复：沿用原内容与图片。 */
  async function handleRegenerate(record: number): Promise<void> {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能重新生成');
      return;
    }
    if (!currentId) return;
    if (isLoopBusy()) {
      flashBanner(setBanner, '上一轮还在执行，等它结束再操作');
      return;
    }
    sendingRef.current = true;
    // 同 handleEditUser：先置执行态再发 POST，避免 loop_complete 抢在 fetch 返回前到达后被覆盖成执行中。
    beginRewriteTurn();
    try {
      await api.regenerateMessage(currentId, record);
    } catch (e) {
      rollbackRewriteTurn();
      const detail = rewriteFailure(e);
      const busy = detail === '上一轮还在执行，等它结束再操作';
      flashBanner(setBanner, busy ? detail : `重新生成失败：${detail}`, 6000);
      return;
    } finally {
      sendingRef.current = false;
    }
  }

  /**
   * 从某条用户消息分叉出新会话：后端复制前缀消息/侧车/文件快照并切换当前会话；
   * 这里只负责切到新会话（setCurrent 触发加载）并刷新侧栏列表。
   */
  async function handleFork(record: number): Promise<void> {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能分叉会话');
      return;
    }
    if (!currentId) return;
    if (isLoopBusy()) {
      flashBanner(setBanner, '上一轮还在执行，等它结束再操作');
      return;
    }
    try {
      const result = await api.forkSession(currentId, record);
      // 后端已把当前会话切到分叉会话：记录服务端状态，避免切回时再 activate 一次。
      serverSessionRef.current = result.sessionId;
      setCurrent(result.sessionId);
      setSessions(await api.listSessions());
      flashBanner(setBanner, `已从该消息分叉出新会话：${result.title}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        flashBanner(setBanner, '上一轮还在执行，等它结束再操作');
        return;
      }
      if (e instanceof ApiError && (e.status === 400 || e.status === 404)) {
        const body = e.body as { error?: unknown; message?: unknown } | null;
        const code = body && typeof body.error === 'string' ? body.error.trim() : '';
        const friendly: Record<string, string> = {
          unknown_session: '原会话已不存在，请刷新后重试',
          invalid_message: '这条消息不能作为分叉点',
        };
        flashBanner(setBanner, `分叉失败：${friendly[code] ?? failureDetail(e)}`, 6000);
        return;
      }
      flashBanner(setBanner, `分叉失败：${failureDetail(e)}`, 6000);
    }
  }

  /** 撤销上一次回滚：重新拉历史（含恢复后的 replay 帧）并刷新检查点/会话列表。 */
  async function handleUndoRewind(): Promise<void> {
    if (!undoRewind) return;
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能撤销回滚');
      return;
    }
    if (!currentId) return;
    if (isLoopBusy()) {
      flashBanner(setBanner, '上一轮还在执行，等它结束再操作');
      return;
    }
    const sessionId = currentId;
    const token = undoRewind.token;
    try {
      await api.undoRewind(sessionId, token);
      setUndoRewind(null);
      await loadHistoryRef.current?.(sessionId);
      void refreshSessionsRef.current?.();
      flashBanner(setBanner, '已撤销回滚');
    } catch (e) {
      // 失败也不留旧令牌：410 已过期 / 409 忙 / 其它错误后后端状态未知，避免反复点。
      setUndoRewind(null);
      if (e instanceof ApiError && e.status === 410) {
        flashBanner(setBanner, '撤销已过期（回滚后已有新消息或会话已切换）', 6000);
        return;
      }
      if (e instanceof ApiError && e.status === 409) {
        flashBanner(setBanner, '上一轮还在执行，等它结束再操作');
        return;
      }
      flashBanner(setBanner, `撤销回滚失败：${failureDetail(e)}`, 6000);
    }
  }

  /**
   * 停止当前生成：只发出 cancel 请求，不提前清本地执行态。
   * 必须等后端真正结束本轮并回 loop_complete 才切回空闲；否则旧 Agent 仍在跑时
   * 界面已放行第二条消息，会出现「两个任务同时跑」且停止看起来无效。
   */
  function handleStop() {
    if (observe.enabled) return;
    const sent = connRef.current?.sendUp({ type: 'cancel' });
    if (!sent) {
      setLastError('连接已断开，停止指令还没发出');
      return;
    }
    setLastError(null);
    setStopping(true);
  }

  /** 压测：往时间线灌 n 个本地工具块（只影响前端，不发给后端）。 */
  function seedBlocks(n: number) {
    for (let i = 0; i < n; i++) {
      const id = `${Date.now()}-${i}`;
      pushLocal({ kind: 'tool', toolId: `seed-${id}`, toolName: 'Bash', args: { command: 'echo seed' }, output: 'ok', elapsed: 1 });
    }
  }

  // 压测入口：?seed=1000 打开时自动灌 1000 块（侧栏按钮已按用户要求移除）
  useEffect(() => {
    if (seed) seedBlocks(seed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed]);

  // 浏览器告诉我们断网/恢复时立刻反映到徽章，不等 SSE 心跳超时
  useEffect(() => {
    const offline = () => setLink('reconnecting');
    const online = () => {
      setLink('reconnecting');
      connRef.current?.reconnect();
    };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, []);

  // 顶层错误横幅（lastError）：5s 后自动收起；错误内容变化时重新计时，避免旧错误长期挂在顶部。
  useEffect(() => {
    if (!lastError) return;
    const timer = window.setTimeout(() => setLastError(null), ERROR_BANNER_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [lastError, setLastError]);

  if (!token) {
    return (
      <MantineProvider theme={theme} forceColorScheme={effectiveScheme}>
        <Box p="xl">
          <Text fw={700} mb="xs">
            mewcode web
          </Text>
          <Text size="sm" c="dimmed">
            缺少访问令牌：请用启动日志里的完整地址打开（形如 http://127.0.0.1:5200/?token=…），或先设置 localStorage 的 mewcode.token。
          </Text>
        </Box>
      </MantineProvider>
    );
  }

  if (link === 'unauthorized') {
    return (
      <MantineProvider theme={theme} forceColorScheme={effectiveScheme}>
        <Box p="xl">
          <Text fw={700} mb="xs">
            令牌无效或已过期
          </Text>
          <Text size="sm" c="dimmed" mb="sm">
            后端每次启动都会换新令牌。请复制启动日志里的
            <Text component="span" ff="monospace" size="sm">
              {' Remote UI: http://127.0.0.1:<端口>/?token=… '}
            </Text>
            整行打开（旧页面地址里的令牌已失效）。
          </Text>
          <Text size="sm" c="dimmed">
            如果是从旧标签页刷新过来的，本地缓存的令牌不会自动更新——关掉这个标签，用新地址重开即可。
          </Text>
        </Box>
      </MantineProvider>
    );
  }

  const handleExport = async () => {
    const title = sessions.find((s) => s.sessionId === currentId)?.title;
    try {
      const result = await downloadMarkdown(
        exportFilename(title),
        sessionToMarkdown(blocks, { title, exportedAt: new Date(), decisions }),
      );
      if (!result.saved && result.error) {
        setLastError(`导出失败：${result.error}`);
      } else if (result.saved && result.path) {
        flashBanner(setBanner, `已导出：${result.path}`);
      }
    } catch (e) {
      setLastError(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** 右键会话 → 打开只读观察窗（桌面壳走 IPC，浏览器退化为新标签页）。 */
  async function handleObserve(sessionId: string) {
    try {
      await openObserveWindow(sessionId, { token, baseUrl: window.location.origin });
    } catch (e) {
      setLastError(`打开观察窗失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 搜索命中：同会话直接落锚点；跨会话先切会话，等历史回放完由上面的 effect 落点。 */
  function handleOpenSearchHit(hit: SearchHit, match: SearchMatch) {
    if (observe.enabled) {
      flashBanner(setBanner, '观察窗只读，不能切换会话');
      return;
    }
    setAnchor({ sessionId: hit.sessionId, record: match.record });
    if (hit.sessionId !== currentId) setCurrent(hit.sessionId);
  }

  /** 错误文案：优先采用后端 body 的 message/error（如 busy、unknown_model 的原因）。 */
  function failureDetail(e: unknown): string {
    if (e instanceof ApiError) {
      const body = e.body as { message?: unknown; error?: unknown } | null;
      if (body && typeof body.message === 'string' && body.message.trim()) return body.message;
      if (body && typeof body.error === 'string' && body.error.trim()) return body.error;
      return e.message;
    }
    return e instanceof Error ? e.message : String(e);
  }

  /** Composer 模型选择：桌面壳优先走 bridge（主进程调后端并落盘，避免重复写）；浏览器走 POST /model。 */
  async function handleSelectModel(model: string): Promise<void> {
    const target = typeof model === 'string' ? model.trim() : '';
    if (!target || observe.enabled) return;
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    try {
      if (bridge?.setActiveModel) {
        const res = await bridge.setActiveModel(target);
        if (!res?.ok) {
          flashBanner(setBanner, `切换模型失败：${res?.error?.trim() || target}`, 6000);
          return;
        }
        const applied = typeof res.model === 'string' && res.model.trim() ? res.model.trim() : target;
        // 后端 reload 后会广播 model 事件；这里先按返回值更新，避免等待期间按钮闪回旧值。
        setModelInfo((prev) => ({
          ...prev,
          model: applied,
          models: prev.models.includes(applied) ? prev.models : [applied, ...prev.models],
        }));
        return;
      }
      const res = await api.setModel(target);
      setModelInfo((prev) => ({
        ...prev,
        model: typeof res?.model === 'string' && res.model.trim() ? res.model.trim() : target,
        provider:
          typeof res?.provider === 'string' && res.provider.trim() ? res.provider : prev.provider,
        models: normalizeModelList(res?.models) ?? prev.models,
      }));
    } catch (e) {
      flashBanner(setBanner, `切换模型失败：${failureDetail(e)}`, 6000);
    }
  }

  /**
   * Composer 推理等级选择：桌面壳优先走 bridge（主进程写 config.yaml 并热重载后端），
   * 浏览器直接 POST /model/reasoning。失败（如 busy）只提示，不先行修改显示值。
   */
  async function handleSelectReasoningEffort(effort: string): Promise<void> {
    const target: ReasoningEffortValue = normalizeReasoningEffort(effort);
    if (observe.enabled) return;
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    try {
      if (bridge?.setReasoningEffort) {
        const res = await bridge.setReasoningEffort(target);
        if (!res?.ok) {
          flashBanner(setBanner, `切换推理等级失败：${res?.error?.trim() || '请稍后重试'}`, 6000);
          return;
        }
        setModelInfo((prev) => ({
          ...prev,
          reasoningEffort: normalizeReasoningEffort(res.reasoningEffort ?? target),
        }));
        return;
      }
      const res = await api.setReasoningEffort(target);
      setModelInfo((prev) => ({
        ...prev,
        reasoningEffort: normalizeReasoningEffort(res?.reasoningEffort ?? target),
      }));
    } catch (e) {
      flashBanner(setBanner, `切换推理等级失败：${failureDetail(e)}`, 6000);
    }
  }

  /** Composer 审批模式选择：选普通模式时后端会退出计划模式（并广播 mode/permission_mode）。 */
  async function handleSelectPermissionMode(mode: PermissionModeValue): Promise<void> {
    if (observe.enabled) return;
    const target: PermissionModeValue = mode === 'plan' ? 'default' : mode;
    try {
      const res = await api.setPermissionMode(target);
      const applied: PermissionModeValue =
        res && isPermissionMode(res.mode) && res.mode !== 'plan' ? res.mode : target;
      setPermissionMode(applied);
      // 选的是普通模式：计划模式必然退出（即使 mode=default 事件稍后才到）。
      setPlanActive(res?.mode === 'plan');
      // 桌面壳：运行时切换成功后再写 config.yaml，重启应用后由后端恢复该审批模式。
      // 写盘失败不影响本次已生效的运行时模式，只提示用户。
      const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
      if (bridge?.setPermissionMode) {
        try {
          const saved = await bridge.setPermissionMode(applied);
          if (saved && saved.ok === false) {
            flashBanner(
              setBanner,
              `审批模式已切换，但保存到配置失败：${saved.error || '请稍后重试'}`,
              6000,
            );
          }
        } catch (e) {
          flashBanner(setBanner, `审批模式已切换，但保存到配置失败：${failureDetail(e)}`, 6000);
        }
      }
    } catch (e) {
      flashBanner(setBanner, `切换审批模式失败：${failureDetail(e)}`, 6000);
    }
  }

  /** 从 connected / model 帧读取智能体三开关：仅布尔字段生效，缺失字段保持原值。 */
  function applyAgentRuntimeFlags(data: unknown): void {
    const payload = data as AgentFlagsPayload | null;
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.subagentsEnabled === 'boolean') setSubagentsEnabled(payload.subagentsEnabled);
    if (typeof payload.coordinatorMode === 'boolean') setCoordinatorMode(payload.coordinatorMode);
    if (typeof payload.forkEnabled === 'boolean') setForkEnabled(payload.forkEnabled);
    if (typeof payload.maxSubagentDepth === 'number' && Number.isInteger(payload.maxSubagentDepth)) {
      setMaxSubagentDepth(Math.max(0, Math.min(5, payload.maxSubagentDepth)));
    }
    // 不变式：子智能体关闭时协调者模式必然关闭；旧后端 connected 帧不带 coordinatorMode 时也兜底。
    if (payload.subagentsEnabled === false) setCoordinatorMode(false);
  }

  /**
   * 处理 agent_settings 事件：更新生效三值，并把持久化快照（configured）记到 agentConfigured。
   * 旧后端/旧事件可能不带 configured，此时用生效三值补齐，保证持久化视图与界面一致。
   */
  function applyAgentSettingsEvent(data: unknown): void {
    const payload = data as AgentFlagsPayload | null;
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.subagentsEnabled === 'boolean') setSubagentsEnabled(payload.subagentsEnabled);
    if (typeof payload.coordinatorMode === 'boolean') setCoordinatorMode(payload.coordinatorMode);
    if (typeof payload.forkEnabled === 'boolean') setForkEnabled(payload.forkEnabled);
    if (typeof payload.maxSubagentDepth === 'number' && Number.isInteger(payload.maxSubagentDepth)) {
      setMaxSubagentDepth(Math.max(0, Math.min(5, payload.maxSubagentDepth)));
    }
    // 不变式：子智能体关闭时协调者模式必然关闭（即使事件未携带 coordinatorMode 字段）。
    if (payload.subagentsEnabled === false) setCoordinatorMode(false);
    const configuredRaw =
      payload.configured && typeof payload.configured === 'object'
        ? (payload.configured as Partial<AgentSettingsConfigured>)
        : null;
    setAgentConfigured((prev) => {
      const base: AgentSettingsConfigured =
        prev ?? { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true };
      return {
        subagentsEnabled:
          typeof configuredRaw?.subagentsEnabled === 'boolean'
            ? configuredRaw.subagentsEnabled
            : typeof payload.subagentsEnabled === 'boolean'
              ? payload.subagentsEnabled
              : base.subagentsEnabled,
        coordinatorMode:
          typeof configuredRaw?.coordinatorMode === 'boolean'
            ? configuredRaw.coordinatorMode
            : typeof payload.coordinatorMode === 'boolean'
              ? payload.coordinatorMode
              : base.coordinatorMode,
        forkEnabled:
          typeof configuredRaw?.forkEnabled === 'boolean'
            ? configuredRaw.forkEnabled
            : typeof payload.forkEnabled === 'boolean'
              ? payload.forkEnabled
              : base.forkEnabled,
      };
    });
  }

  /**
   * 智能体三开关（子智能体 / 协调者 / 会话分叉）：先切后端运行时，用返回的生效值回填 UI；
   * 桌面端再用后端返回的 configured 写入 config.yaml（写盘失败只提示，生效态保持）。
   */
  async function handleSetAgentSettings(patch: AgentSettingsPatch): Promise<void> {
    if (observe.enabled) return;
    // 开关联动必须随本次请求一起提交：后端按「提议后状态」校验，仅发单字段会在
    // 原始协调者/fork 为 true 时被 coordinator_active / subagents_disabled 拒绝。
    // 用户眼前协调者为关时开启子智能体，不应顺带把协调者打开；开启协调者时 fork 必须关闭。
    const outgoing: AgentSettingsPatch = { ...patch };
    if (outgoing.coordinatorMode === true) outgoing.forkEnabled = false;
    if (outgoing.subagentsEnabled === true && outgoing.coordinatorMode === undefined) {
      outgoing.coordinatorMode = false;
    }
    try {
      const result = await api.setAgentSettings(outgoing);
      // 生效值以后端为准（例如关闭子智能体时后端会同步把协调者置 false），不做本地猜测。
      setSubagentsEnabled(result.subagentsEnabled);
      setCoordinatorMode(result.coordinatorMode);
      setForkEnabled(result.forkEnabled);
      if (typeof result.maxSubagentDepth === 'number') {
        setMaxSubagentDepth(Math.max(0, Math.min(5, result.maxSubagentDepth)));
      }
      setAgentConfigured(result.configured);
      const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
      if (bridge?.setAgentSettings) {
        try {
          const saved = await bridge.setAgentSettings(result.configured);
          if (saved && saved.ok === false) {
            flashBanner(
              setBanner,
              `智能体设置已生效，但保存失败：${saved.error || '请稍后重试'}`,
              6000,
            );
          }
        } catch (e) {
          flashBanner(setBanner, `智能体设置已生效，但保存失败：${failureDetail(e)}`, 6000);
        }
      }
    } catch (e) {
      flashBanner(setBanner, `切换智能体设置失败：${failureDetail(e)}`, 6000);
    }
  }

  /** Composer 子智能体菜单：等价于只切 subagentsEnabled（关闭时后端会同步关闭协调者模式）。 */
  async function handleToggleSubagents(next: boolean): Promise<void> {
    await handleSetAgentSettings({ subagentsEnabled: next });
  }

  /** Composer 的“配置模型 ›”/空态入口：打开设置弹窗并定位到模型服务分组。 */
  function handleOpenModelSettings(): void {
    setSettingsSection('model');
    setSettingsOpen(true);
  }

  /** 顶栏路径 / 设置存储页的「切换工作区」：桌面端弹目录选择框；切换成功后主进程会重启后端并重载窗口。 */
  function handleSelectWorkspace(): void {
    const bridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
    if (!bridge?.selectProject) {
      flashBanner(setBanner, '浏览器版不能切换工作区；请在桌面应用中使用', 4000);
      return;
    }
    void Promise.resolve(bridge.selectProject()).catch((e) => {
      setLastError(`切换工作区失败：${failureDetail(e)}`);
    });
  }

  /** 空态示例 prompt 点击：只把文案填进 Composer 输入框（不自动发送）。 */
  function handlePickPrompt(text: string) {
    setSeedText((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 }));
  }

  /** 本轮任务执行中（直到 loop_complete 才结束）。 */
  const running = loopActive || awaitingFirstEvent || phase === 'streaming';
  // 历史加载中，或 blocks 还属于上一个会话（切会话/回滚尚未回放完）→ 骨架屏；
  // 首屏（loadedSessionId 为 null）由 loadingHistory 初始值控制，避免闪出空状态或旧会话内容。
  const timelineLoading =
    loadingHistory ||
    (currentId !== null && loadedSessionId !== null && loadedSessionId !== currentId);
  const desktopBridge = typeof window !== 'undefined' ? window.mewcodeDesktop : undefined;
  // 新会话欢迎页（Reasonix 风格）：仅当前会话、无消息、未在跑、非观察态时显示；
  // 未配置模型服务时由页内卡片引导到「设置 → 模型服务」。
  const configured = modelInfo.model.trim().length > 0;
  const currentFork = sessions.find((s) => s.sessionId === currentId)?.fork ?? null;
  const welcome =
    !observe.enabled &&
    currentId !== null &&
    !timelineLoading &&
    blocks.length === 0 &&
    pendingSends.length === 0 &&
    !running;
  const updatePhase = updateState?.phase;
  const showUpdateBanner =
    !observe.enabled &&
    !updateBannerDismissed &&
    updateState !== null &&
    (updatePhase === 'available' ||
      updatePhase === 'downloading' ||
      updatePhase === 'downloaded' ||
      updatePhase === 'error');

  return (
    <MantineProvider theme={theme} forceColorScheme={effectiveScheme}>
      <ErrorBoundary>
        <Shell
          link={link}
          readOnly={observe.enabled}
          cwd={cwd}
          onSelectWorkspace={
            !observe.enabled && desktopBridge?.selectProject ? handleSelectWorkspace : undefined
          }
          theme={effectiveScheme}
          onToggleTheme={forcedScheme === 'auto' ? toggleTheme : undefined}
          onOpenSettings={() => {
            setSettingsSection('general');
            setSettingsOpen(true);
          }}
          onObserve={(id) => void handleObserve(id)}
          onOpenSearchHit={observe.enabled ? undefined : handleOpenSearchHit}
          onSearch={api.search}
          onNewSession={() => void handleNewSession()}
          onRenameSession={observe.enabled ? undefined : handleRenameSession}
          onTogglePin={observe.enabled ? undefined : handleTogglePin}
          onToggleArchive={observe.enabled ? undefined : handleToggleArchive}
          onDeleteSession={observe.enabled ? undefined : handleDeleteSession}
          onExport={handleExport}
          terminalOpen={terminalOpen}
          onToggleTerminal={observe.enabled ? undefined : () => setTerminalOpen((open) => !open)}
          terminal={
            !observe.enabled && terminalOpen && token && currentId ? (
              <TerminalPanel sessionId={currentId} token={token} onClose={() => setTerminalOpen(false)} />
            ) : null
          }
          aside={
            <RightPanel
              blocks={blocks}
              todos={todos}
              sessionId={currentId}
              contextUsage={contextUsage}
              onOpenFile={(path) => setFilePreview({ path })}
              usage={usage}
              usageTotals={usageTotals}
              usageTurns={usageTurns}
              onRequestUpdate={() => {
                // spec B4：不在这里直接改状态，只把焦点带回输入框
                document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus();
              }}
            />
          }
          footer={
            <>
              <StatusBar
                sessionId={currentId}
                blocks={blocks.length}
                usage={usage}
                totals={usageTotals}
                context={contextUsage}
              />
              {observe.enabled ? (
                <div className="mew-observe-note" data-testid="observe-footer">
                  只读观察：不能发送消息、审批或回答提问
                </div>
              ) : (
                <>
                  {planActive && (
                    <div className="mew-plan-hint" data-testid="plan-mode-hint">
                      <Lightbulb size={13} strokeWidth={1.9} />
                      <span>
                        计划模式（只读）：只读探索、可写计划文件；让模型调用 ExitPlanMode 结束，或输入 /plan 重新规划
                      </span>
                    </div>
                  )}
                  {(running || pendingSends.length > 0) && (
                    <div
                      className={`mew-queue${running ? '' : ' mew-queue-idle'}`}
                      data-testid="queue-box"
                    >
                      <div className="mew-queue-head">
                        {running ? (
                          <>
                            <LoaderCircle
                              size={13}
                              className={`mew-spin${stopping ? ' mew-stopping' : ''}`}
                              aria-hidden="true"
                            />
                            <span className="mew-queue-title">
                              {stopping ? '正在停止…' : '任务正在执行…'}
                            </span>
                            {pendingSends.length > 0 ? (
                              <span className="mew-queue-count">待发送 {pendingSends.length} 条</span>
                            ) : (
                              <span className="mew-queue-note">
                                {stopping
                                  ? '已发出停止指令，等待当前任务真正结束'
                                  : guideMode
                                    ? '引导模式：消息不排队，当前步骤结束后注入并继续'
                                    : '可继续输入，消息会在本轮结束后依次发送'}
                              </span>
                            )}
                            <button
                              type="button"
                              className={`mew-guide-toggle${guideMode ? ' is-on' : ''}`}
                              data-testid="guide-mode-toggle"
                              aria-pressed={guideMode}
                              title="引导模式：消息不排队，在当前步骤结束后注入并继续执行"
                              disabled={stopping}
                              onClick={() => setGuideMode((on) => !on)}
                            >
                              {guideMode ? '引导：开' : '引导模式'}
                            </button>
                          </>
                        ) : (
                          <>
                            <span className="mew-queue-title">待发送消息</span>
                            <span className="mew-queue-count">{pendingSends.length} 条</span>
                            <button
                              type="button"
                              className="mew-queue-send"
                              data-testid="queue-send"
                              onClick={() => flushPendingRef.current?.()}
                            >
                              立即发送
                            </button>
                          </>
                        )}
                      </div>
                      {pendingSends.length > 0 && (
                        <ul className="mew-queue-list">
                          {pendingSends.map((item) => {
                            const editing = editingId === item.id;
                            const images = item.images ?? [];
                            const hasImages = images.length > 0;
                            const files = item.files ?? [];
                            const hasFiles = files.length > 0;
                            const canSaveEdit = editingDraft.trim().length > 0 || hasImages || hasFiles;
                            const attachmentTitle = hasImages ? '图片消息' : hasFiles ? '文件消息' : '';
                            return (
                              <li
                                className={`mew-queue-item${editing ? ' mew-queue-item-editing' : ''}${
                                  draggingQueueId === item.id ? ' mew-queue-item-dragging' : ''
                                }${
                                  dragOverQueueId === item.id && draggingQueueId !== item.id
                                    ? ' mew-queue-item-drag-over'
                                    : ''
                                }`}
                                key={item.id}
                                data-testid="queue-item"
                                onDragOver={(event) => handleQueueDragOver(item.id, event)}
                                onDrop={(event) => handleQueueDrop(item.id, event)}
                              >
                                {!editing && (
                                  <button
                                    type="button"
                                    className="mew-queue-drag"
                                    data-testid="queue-drag-handle"
                                    aria-label="拖拽调整发送顺序"
                                    title="拖拽调整发送顺序（↑/↓ 键移动）"
                                    draggable
                                    onDragStart={(event) => startQueueDrag(item.id, event)}
                                    onDragEnd={endQueueDrag}
                                    onKeyDown={(event) => {
                                      if (event.key === 'ArrowUp') {
                                        event.preventDefault();
                                        movePendingBy(item.id, -1);
                                      } else if (event.key === 'ArrowDown') {
                                        event.preventDefault();
                                        movePendingBy(item.id, 1);
                                      }
                                    }}
                                  >
                                    <GripVertical size={12} strokeWidth={2} />
                                  </button>
                                )}
                                {hasImages && (
                                  <span className="mew-queue-thumbs" data-testid="queue-images">
                                    {images.map((image, index) => (
                                      <img
                                        key={index}
                                        className="mew-queue-thumb"
                                        src={imageDataUrl(image)}
                                        alt=""
                                        draggable={false}
                                      />
                                    ))}
                                  </span>
                                )}
                                {editing ? (
                                  <>
                                    <input
                                      className="mew-queue-edit-input"
                                      data-testid="queue-edit-input"
                                      aria-label="编辑待发送消息内容"
                                      value={editingDraft}
                                      autoFocus
                                      onChange={(event) => setEditingDraft(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.nativeEvent.isComposing) return;
                                        if (event.key === 'Enter') {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          if (canSaveEdit) saveQueueEdit(item.id);
                                        } else if (event.key === 'Escape') {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          cancelQueueEdit();
                                        }
                                      }}
                                    />
                                    {hasImages && (
                                      <span
                                        className="mew-queue-tag mew-queue-tag-image"
                                        data-testid="queue-image-count"
                                      >
                                        图片 {images.length}
                                      </span>
                                    )}
                                    {hasFiles && (
                                      <span
                                        className="mew-queue-tag mew-queue-tag-image"
                                        data-testid="queue-file-count"
                                      >
                                        文件 {files.length}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      className="mew-queue-edit-save"
                                      data-testid="queue-edit-save"
                                      disabled={!canSaveEdit}
                                      onClick={() => saveQueueEdit(item.id)}
                                    >
                                      保存
                                    </button>
                                    <button
                                      type="button"
                                      className="mew-queue-edit-cancel"
                                      data-testid="queue-edit-cancel"
                                      onClick={cancelQueueEdit}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <span
                                      className="mew-queue-text"
                                      title={item.text || attachmentTitle}
                                    >
                                      {item.text || attachmentTitle}
                                    </span>
                                    {hasImages && (
                                      <span
                                        className="mew-queue-tag mew-queue-tag-image"
                                        data-testid="queue-image-count"
                                      >
                                        图片 {images.length}
                                      </span>
                                    )}
                                    {hasFiles && (
                                      <span
                                        className="mew-queue-tag mew-queue-tag-image"
                                        data-testid="queue-file-count"
                                      >
                                        文件 {files.length}
                                      </span>
                                    )}
                                    <span className="mew-queue-tag">待发送</span>
                                  </>
                                )}
                                {!editing && (
                                  <button
                                    type="button"
                                    className="mew-queue-edit"
                                    aria-label="编辑待发送消息"
                                    title="编辑"
                                    data-testid="queue-edit"
                                    onClick={() => startQueueEdit(item)}
                                  >
                                    <Pencil size={12} strokeWidth={2} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="mew-queue-remove"
                                  aria-label="取消这条待发送消息"
                                  data-testid="queue-remove"
                                  onClick={() => removePending(item.id)}
                                >
                                  <X size={12} strokeWidth={2} />
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                  <Composer
                    onSend={handleSend}
                    onStop={handleStop}
                    streaming={running}
                    stopping={stopping}
                    commands={commands}
                    searchFiles={searchFiles}
                    disabled={!currentId}
                    modelInfo={modelInfo}
                    permissionMode={permissionMode}
                    planActive={planActive}
                    subagentsEnabled={subagentsEnabled}
                    onToggleSubagents={(enabled) => void handleToggleSubagents(enabled)}
                    draftKey={currentId ?? ''}
                    seedText={seedText ?? undefined}
                    onSelectModel={(model) => void handleSelectModel(model)}
                    onSelectReasoningEffort={(effort) => void handleSelectReasoningEffort(effort)}
                    onSelectPermissionMode={(mode) => void handleSelectPermissionMode(mode)}
                    onOpenModelSettings={handleOpenModelSettings}
                  />
                </>
              )}
            </>
          }
        >
          {(banner || lastError || undoRewind || showUpdateBanner) && (
            <div className="mew-banner-stack" data-testid="banner-stack">
              <Banner text={banner} onClose={() => setBanner(null)} />
              <Banner text={lastError} color="red" onClose={() => setLastError(null)} />
              {showUpdateBanner && updateState && (
                <div
                  className="mew-banner mew-update-banner"
                  data-tone={updatePhase === 'error' ? 'danger' : 'info'}
                  data-testid="update-banner"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  <div className="mew-banner-inner">
                    {updatePhase === 'downloading' ? (
                      <LoaderCircle
                        className="mew-banner-icon mew-spin"
                        size={14}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    ) : (
                      <Download
                        className="mew-banner-icon"
                        size={14}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    )}
                    <span className="mew-banner-text">
                      {updatePhase === 'available'
                        ? `发现新版本 v${updateState.version ?? ''}`
                        : updatePhase === 'downloading'
                          ? `正在下载更新 v${updateState.version ?? ''}… ${Math.round(updateState.percent ?? 0)}%`
                          : updatePhase === 'downloaded'
                            ? `更新 v${updateState.version ?? ''} 已下载，重启后安装`
                            : `更新失败：${updateState.error || '未知错误'}`}
                    </span>
                    {updatePhase === 'available' && (
                      <button
                        type="button"
                        className="mew-banner-action"
                        data-testid="update-banner-download"
                        onClick={() => void handleDownloadUpdate()}
                      >
                        下载更新
                      </button>
                    )}
                    {updatePhase === 'downloaded' && (
                      <button
                        type="button"
                        className="mew-banner-action"
                        data-testid="update-banner-install"
                        onClick={() => void handleInstallUpdate()}
                      >
                        重启并安装
                      </button>
                    )}
                    {updatePhase === 'error' && (
                      <button
                        type="button"
                        className="mew-banner-action"
                        data-testid="update-banner-retry"
                        onClick={() => void handleCheckUpdate()}
                      >
                        重试
                      </button>
                    )}
                    <button
                      type="button"
                      className="mew-banner-close"
                      data-testid="update-banner-dismiss"
                      aria-label="关闭更新提示"
                      title="关闭更新提示"
                      onClick={() => setUpdateBannerDismissed(true)}
                    >
                      <X size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                  {updatePhase === 'downloading' && (
                    <div className="mew-update-progress" data-testid="update-banner-progress">
                      <div
                        className="mew-update-progress-bar"
                        style={{
                          width: `${Math.min(100, Math.max(0, updateState.percent ?? 0))}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              )}
              {undoRewind && (
                <div
                  className="mew-banner mew-undo-banner"
                  data-tone="info"
                  data-testid="rewind-undo-banner"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  <div className="mew-banner-inner">
                    <RotateCcw
                      className="mew-banner-icon"
                      size={14}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                    <span className="mew-banner-text">
                      {undoRewind.userText
                        ? `已回滚到检查点「${undoRewind.userText}」`
                        : '已回滚到检查点'}
                    </span>
                    <button
                      type="button"
                      className="mew-banner-action"
                      data-testid="rewind-undo-button"
                      onClick={() => void handleUndoRewind()}
                    >
                      撤销回滚
                    </button>
                    <button
                      type="button"
                      className="mew-banner-close"
                      data-testid="rewind-undo-dismiss"
                      aria-label="关闭撤销提示"
                      title="关闭撤销提示"
                      onClick={() => setUndoRewind(null)}
                    >
                      <X size={13} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {observeInactive && (
            <div className="mew-observe-note" data-testid="observe-inactive">
              未活动：主窗口当前打开的是其他会话；切回本会话后恢复实时
            </div>
          )}
          {welcome ? (
            <Welcome
              configured={configured}
              onPickPrompt={handlePickPrompt}
              onOpenModelSettings={handleOpenModelSettings}
            />
          ) : (
            <div ref={timelineRef} className="mew-timeline-wrap" onClick={() => undefined}>
              <Timeline
                blocks={blocks}
                decisions={decisions}
                onDecide={handleDecide}
                onAnswer={handleAnswer}
                onRewind={handleRewind}
                onEditUser={handleEditUser}
                onRegenerate={handleRegenerate}
                canEdit={!observe.enabled && !running}
                waiting={awaitingFirstEvent}
                streaming={running}
                readOnly={observe.enabled}
                loading={timelineLoading}
                sessionId={currentId ?? undefined}
                onPickPrompt={observe.enabled ? undefined : handlePickPrompt}
                fork={currentFork}
                onFork={observe.enabled ? undefined : (record) => void handleFork(record)}
                onOpenAttachment={(id) => setFilePreview({ attachmentId: id })}
              />
            </div>
          )}
        </Shell>
        {settingsOpen && (
          <SettingsDialog
            theme={effectiveScheme}
            onToggleTheme={forcedScheme === 'auto' ? toggleTheme : undefined}
            bridge={desktopBridge}
            initialSection={settingsSection}
            usageTotals={usageTotals}
            usageTurns={usageTurns}
            contextUsage={contextUsage}
            subagentsEnabled={subagentsEnabled}
            coordinatorMode={coordinatorMode}
            forkEnabled={forkEnabled}
            maxSubagentDepth={maxSubagentDepth}
            onSetAgentSettings={
              observe.enabled ? undefined : (patch) => handleSetAgentSettings(patch)
            }
            onSelectWorkspace={
              !observe.enabled && desktopBridge?.selectProject ? handleSelectWorkspace : undefined
            }
            updateState={updateState}
            onCheckUpdate={handleCheckUpdate}
            onDownloadUpdate={handleDownloadUpdate}
            onInstallUpdate={handleInstallUpdate}
            onClose={() => setSettingsOpen(false)}
          />
        )}
        <CommandPalette
          open={paletteOpen}
          onOpenChange={(open) => {
            // 与设置弹窗互斥；命令执行前先关闭面板，避免抢回焦点。
            if (open) setSettingsOpen(false);
            setPaletteOpen(open);
          }}
          sessions={observe.enabled ? undefined : sessions}
          currentSessionId={currentId}
          readOnly={observe.enabled}
          theme={effectiveScheme}
          running={running}
          onNewSession={observe.enabled ? undefined : () => void handleNewSession()}
          onSearchSessions={
            observe.enabled
              ? undefined
              : () => {
                  // 复用侧栏搜索入口：宽屏直接聚焦输入框，窄屏由 Shell 先展开抽屉再聚焦。
                  document.querySelector<HTMLButtonElement>('[data-testid="sidebar-search"]')?.click();
                }
          }
          onStopTask={observe.enabled ? undefined : handleStop}
          onOpenSettings={(section) => {
            setSettingsSection(section);
            setSettingsOpen(true);
          }}
          onToggleTheme={forcedScheme === 'auto' ? toggleTheme : undefined}
          onToggleRightPanel={() => {
            document.querySelector<HTMLButtonElement>('[data-testid="toggle-panel"]')?.click();
          }}
          onSelectWorkspace={
            !observe.enabled && desktopBridge?.selectProject ? handleSelectWorkspace : undefined
          }
          onSwitchSession={
            observe.enabled
              ? undefined
              : (sessionId) => {
                  if (sessionId === currentId) return;
                  setCurrent(sessionId);
                  // 与 Shell 的 handleSwitch 一致：窄屏抽屉若开着，切换后收起，避免挡住新会话。
                  if (window.innerWidth <= 900) document.querySelector<HTMLElement>('.mew-scrim')?.click();
                }
          }
        />
        {/* 通用文件预览/编辑：独立弹层，不随设置/命令面板互斥；target 为 null 时不渲染。 */}
        <FileViewer target={filePreview} onClose={() => setFilePreview(null)} />
      </ErrorBoundary>
    </MantineProvider>
  );
}
