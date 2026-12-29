import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  Cpu,
  Eye,
  FileText,
  Lightbulb,
  LoaderCircle,
  Paperclip,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Square,
  Star,
  X,
} from 'lucide-react';
import type { CommandInfo } from '../stores/ui';
import { normalizeReasoningEffort } from '../lib/api';
import type { ModelRuntimeInfo, PermissionModeValue, ReasoningEffortValue } from '../lib/api';
import type { ChatFilePayload, ChatImagePayload, ImageMediaType } from '../types/protocol';
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  dataUrlToPayload,
  formatImageSize,
  isImageMediaType,
  readFileAsDataUrl,
} from '../lib/images';
import {
  MAX_FILES_PER_MESSAGE,
  MAX_FILE_BYTES,
  fileMediaLabel,
  fileMediaType,
  formatFileSize,
  readFileAsBase64,
} from '../lib/files';
import { formatContextWindow, uniqueModels, useFavoriteModels } from './ModelPicker';
import { useI18n, type Translate } from '../lib/i18n';
import {
  COMPOSER_MAX_HEIGHT,
  COMPOSER_MIN_HEIGHT,
  DEFAULT_COMPOSER_HEIGHT,
  clampNumber,
  setPref,
  usePrefs,
} from '../lib/prefs';
import { startPointerResize } from '../lib/resizeDrag';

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

type NormalPermissionMode = Exclude<PermissionModeValue, 'plan'>;

interface PermissionOption {
  value: NormalPermissionMode;
  labelKey: string;
  descriptionKey: string;
  recommended?: boolean;
}

/** 审批/运行模式：Reasonix 风格三档（计划模式由 planActive 单独呈现，不在此列）。 */
const PERMISSION_OPTIONS: readonly PermissionOption[] = [
  {
    value: 'default',
    labelKey: 'composer.permDefaultLabel',
    descriptionKey: 'composer.permDefaultDesc',
  },
  {
    value: 'acceptEdits',
    labelKey: 'composer.permAcceptLabel',
    descriptionKey: 'composer.permAcceptDesc',
    recommended: true,
  },
  {
    value: 'bypassPermissions',
    labelKey: 'composer.permBypassLabel',
    descriptionKey: 'composer.permBypassDesc',
  },
];

const EMPTY_MODEL_INFO: ModelRuntimeInfo = {
  model: '',
  provider: '',
  models: [],
  reasoningEffort: '',
};

/** 可选的推理等级（默认=不发送 reasoning_effort，跟随模型/供应商默认）。 */
const REASONING_EFFORT_OPTIONS: readonly { value: ReasoningEffortValue; labelKey: string }[] = [
  { value: '', labelKey: 'composer.reasoningDefault' },
  { value: 'low', labelKey: 'composer.reasoningLow' },
  { value: 'medium', labelKey: 'composer.reasoningMedium' },
  { value: 'high', labelKey: 'composer.reasoningHigh' },
];

function reasoningEffortLabel(effort: ReasoningEffortValue, t: Translate): string {
  const option = REASONING_EFFORT_OPTIONS.find((item) => item.value === effort);
  return option ? t(option.labelKey) : t('composer.reasoningDefault');
}

function permissionOption(mode: PermissionModeValue): PermissionOption {
  const value: NormalPermissionMode = mode === 'plan' ? 'default' : mode;
  return PERMISSION_OPTIONS.find((option) => option.value === value) ?? PERMISSION_OPTIONS[0]!;
}

function PermissionIcon({ mode, size = 13 }: { mode: PermissionModeValue; size?: number }) {
  if (mode === 'plan') {
    return <Lightbulb size={size} strokeWidth={1.9} aria-hidden="true" />;
  }
  if (mode === 'acceptEdits') {
    return <ShieldCheck size={size} strokeWidth={1.9} aria-hidden="true" />;
  }
  if (mode === 'bypassPermissions') {
    return <ShieldAlert size={size} strokeWidth={1.9} aria-hidden="true" />;
  }
  return <Eye size={size} strokeWidth={1.9} aria-hidden="true" />;
}

interface ModelPopoverPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * 输入区：Enter 发送、Shift+Enter 换行；以 / 开头时按前缀提示命令；流式时可停止。
 * 传入 `searchFiles` 时启用 @ 文件补全：光标前 `(?:^|\s)@query` 打开浮层，防抖查询，
 * 方向键选择、Enter/Tab 采用为 `@path `、Esc 或失焦关闭；不传时行为与旧版完全一致。
 * 底栏按 Reasonix 布局：左侧审批模式下拉，右侧模型选择下拉 + 停止/发送。
 */
/** 输入框里的图片附件：`data` 是剥离 data: 前缀后的原始 base64，`previewUrl` 用于缩略图预览。 */
interface ComposerImageAttachment {
  id: string;
  media_type: ImageMediaType;
  data: string;
  previewUrl: string;
  name?: string;
  size?: number;
}

/** 输入框里的通用文件附件：`data` 是原始 base64（无 data: 前缀），不生成预览/灯箱。 */
interface ComposerFileAttachment {
  id: string;
  name: string;
  size: number;
  media_type: string;
  data: string;
}

/** 只有 4 种白名单 MIME 才算图片（走图片预览链路）；其余文件一律按通用附件处理。 */
function isImageFile(file: File): boolean {
  return isImageMediaType((file.type || '').toLowerCase());
}

/** 从 DataTransfer 收集文件（兼容 clipboardData.items 与 files 两种形态）；分类校验交给 addAttachmentFiles。 */
function collectFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files: File[] = [];
  const items = Array.from(data.items ?? []);
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
    if (file) files.push(file);
  }
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) files.push(file);
  }
  return files;
}

/** 拖拽事件是否携带文件（拖文本、选区内拖拽不触发附件高亮/拦截）。 */
function dragHasFiles(e: ReactDragEvent<HTMLElement>): boolean {
  const dt = e.dataTransfer;
  if (!dt) return false;
  const types = Array.from(dt.types ?? []);
  return (
    types.includes('Files') ||
    (dt.files?.length ?? 0) > 0 ||
    Array.from(dt.items ?? []).some((item) => item.kind === 'file')
  );
}

/** 把 data URL（FileReader 结果）中的 MIME 作为权威类型；不支持的类型直接判失败。 */
function payloadFromFile(file: File, dataUrl: string): { media_type: ImageMediaType; data: string } | null {
  const payload = dataUrlToPayload(dataUrl);
  if (payload) return payload;
  // FileReader 输出异常（极少数环境 type 为空）时回退到 File.type，但仅限白名单。
  const type = (file.type || '').toLowerCase();
  if (!isImageMediaType(type)) return null;
  const match = /^data:[^;,]*;base64,(.*)$/s.exec(dataUrl);
  const data = match ? match[1]!.replace(/\s+/g, '') : '';
  return data.length > 0 ? { media_type: type, data } : null;
}

/** 释放附件预览占用的资源（data URL 无需释放；仅 blob: 预览 URL 需要 revoke）。 */
function releaseAttachment(attachment: ComposerImageAttachment): void {
  if (attachment.previewUrl.startsWith('blob:')) {
    URL.revokeObjectURL(attachment.previewUrl);
  }
}

export function Composer(props: {
  /**
   * 返回 false 表示没发出去：输入框恢复原文（含图片/文件附件），避免草稿被吞。
   * 第二个参数是随消息发送的图片（纯 base64，无 data: 前缀）；第三个参数是通用文件附件
   * （`{media_type, name, data}`），仅当存在文件附件时才传；无图片无文件时仍只传 text。
   */
  onSend: (
    text: string,
    images?: ChatImagePayload[],
    files?: ChatFilePayload[],
  ) => boolean | void | Promise<boolean | void>;
  onStop?: () => void;
  streaming?: boolean;
  /** 已发出停止指令、正在等后端真正收尾：停止按钮显示“停止中…”。 */
  stopping?: boolean;
  commands?: CommandInfo[];
  /** true = 暂时不能发送（如未连接），但输入框仍可打字。 */
  disabled?: boolean;
  /** @ 文件补全：按 query 返回相对路径（如 `frontend/src/App.tsx`）；缺省时不启用 @ 补全。 */
  searchFiles?: (query: string) => Promise<string[]>;
  /** 当前模型运行信息（connected / model 事件驱动）；缺省时模型菜单为空态。 */
  modelInfo?: ModelRuntimeInfo;
  /** 当前审批/运行模式（非计划模式的实际模式）；缺省为 default。 */
  permissionMode?: PermissionModeValue;
  /** 是否处于计划模式：触发按钮显示“计划模式”，菜单仍列三种普通模式。 */
  planActive?: boolean;
  /** 选择模型：由装配层调用 bridge / POST /model；返回 Promise 时菜单不阻塞等待。 */
  onSelectModel?: (model: string) => void | Promise<void>;
  /** 选择推理等级（''=默认）：由装配层调用 bridge / POST /model/reasoning。 */
  onSelectReasoningEffort?: (effort: ReasoningEffortValue) => void | Promise<void>;
  /** 选择审批模式：由装配层调用 POST /permission/mode；选普通模式会退出计划模式。 */
  onSelectPermissionMode?: (mode: PermissionModeValue) => void | Promise<void>;
  /** 模型菜单底部“配置模型 ›”/空态入口：打开设置并定位到模型服务分组。 */
  onOpenModelSettings?: () => void;
  /** 子智能体与团队协作开关；默认开启（保持旧行为）。 */
  subagentsEnabled?: boolean;
  /** 切换子智能体开关：由装配层更新偏好并回传新值；失败时保持原状态。 */
  onToggleSubagents?: (enabled: boolean) => void | Promise<void>;
  /** 当前会话键：切换会话时按会话保存/恢复输入草稿；缺省时保持原单草稿行为。 */
  draftKey?: string;
  /**
   * 空态示例 prompt 的一次性种子：仅在 nonce 变化时把 text 写进草稿并聚焦输入框
   * （不自动发送、不清空图片附件；重复点同一条也会因 nonce 递增而重新填入）。
   */
  seedText?: { text: string; nonce: number };
}) {
  const { t } = useI18n();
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
  /** `/` 命令候选的当前选中项（默认第一项）。 */
  const [cmdIndex, setCmdIndex] = useState(0);
  /** 底栏审批模式菜单 / 模型菜单的开关（互斥：打开一个关闭另一个）。 */
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const [modelActiveIndex, setModelActiveIndex] = useState(0);
  const [modelPosition, setModelPosition] = useState<ModelPopoverPosition | null>(null);
  const [favorites, toggleFavorite] = useFavoriteModels();
  /** 待发送的图片附件（最多 4 张）：原生粘贴/拖拽/文件选择都会走同一套校验。 */
  const [images, setImages] = useState<ComposerImageAttachment[]>([]);
  /** 待发送的通用文件附件（最多 8 个，单文件 ≤ 20 MiB）；与图片分别计数。 */
  const [files, setFiles] = useState<ComposerFileAttachment[]>([]);
  /** 图片/文件校验、读取错误（体积超限、数量超限等）；就地显示在输入框上方。 */
  const [imageError, setImageError] = useState<string | null>(null);
  /** 输入框内图片预览（点击缩略图查看大图）；用附件 id 定位，移除图片时自然失效。 */
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const previewIndex =
    previewImageId !== null ? images.findIndex((attachment) => attachment.id === previewImageId) : -1;
  const previewImage = previewIndex >= 0 ? images[previewIndex] : undefined;
  /** 拖拽图片悬停在输入区时高亮。 */
  const [dragging, setDragging] = useState(false);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const filesRef = useRef(files);
  filesRef.current = files;
  const imageSeqRef = useRef(0);
  const fileSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (!previewImage || previewIndex < 0) return;
    const count = images.length;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setPreviewImageId(null);
      } else if (event.key === 'ArrowRight' && count > 1) {
        event.preventDefault();
        const next = images[(previewIndex + 1) % count];
        if (next) setPreviewImageId(next.id);
      } else if (event.key === 'ArrowLeft' && count > 1) {
        event.preventDefault();
        const previous = images[(previewIndex - 1 + count) % count];
        if (previous) setPreviewImageId(previous.id);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewImage, previewIndex, images]);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const cmdMenuRef = useRef<HTMLDivElement>(null);
  const permAnchorRef = useRef<HTMLDivElement>(null);
  const modelAnchorRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelPopoverRef = useRef<HTMLDivElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  /** 请求序号：只有最新一次请求的结果能落屏，防止慢响应覆盖新结果。 */
  const seqRef = useRef(0);
  /** 采用补全后需要恢复的光标位置（受控 textarea 需在文本落屏后再设置 selectionRange）。 */
  const pendingCaretRef = useRef<number | null>(null);
  const searchFilesRef = useRef(props.searchFiles);
  /** 按会话键保存的草稿（仅当传入 draftKey 时启用）。 */
  const draftsRef = useRef<Map<string, string>>(new Map());
  /** 当前输入框里的文本属于哪个会话键（仅在会话键切换时更新）。 */
  const prevDraftKeyRef = useRef(props.draftKey);
  /** 最近一次生效的会话键；供异步发送结束后判断是否已切走。 */
  const draftKeyRef = useRef(props.draftKey);
  /** 最新文本；供异步回调读取，避免闭包拿到旧值。 */
  const textRef = useRef(text);
  textRef.current = text;
  const listId = useId();
  const cmdListId = useId();
  const permMenuId = useId();
  const modelListId = useId();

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

  const canSend =
    (text.trim().length > 0 || images.length > 0 || files.length > 0) && !props.disabled;
  // `/` 命令候选：仅在整段输入还是「/ + 命令名」（未输入空格/换行、未在 IME 组合）时打开；
  // 采用命令后尾部带空格，候选自然关闭，Enter 恢复发送。
  // 带图片/文件附件时不把 `/...` 当命令：候选菜单不拦截 Enter，整条消息按普通消息发送。
  const commandQuery =
    images.length === 0 && files.length === 0 && text.startsWith('/') && !/\s/.test(text) && !composing
      ? text
      : null;
  const allCommands = props.commands ?? [];
  const commandMatches =
    commandQuery === null ? [] : allCommands.filter((c) => c.name.startsWith(commandQuery));
  // @ mention 浮层优先：mention 打开时暂不渲染命令候选。
  const commandMenuOpen = commandQuery !== null && !dismissed && !menuOpen;
  const activeCmdIndex =
    commandMatches.length > 0 ? Math.min(Math.max(cmdIndex, 0), commandMatches.length - 1) : -1;
  const commandMatchKey = commandMatches.map((c) => c.name).join('\u0000');

  // 审批模式 / 模型选择：全部 props 可选，未传时退化为默认展示，不改变旧调用方行为。
  const modelInfo = props.modelInfo ?? EMPTY_MODEL_INFO;
  const currentModel = modelInfo.model.trim();
  const permissionMode: PermissionModeValue = props.permissionMode ?? 'default';
  const planActive = props.planActive === true;
  const subagentsOn = props.subagentsEnabled !== false;
  const reasoningEffort = normalizeReasoningEffort(modelInfo.reasoningEffort);
  const reasoningLabel = reasoningEffortLabel(reasoningEffort, t);
  const draftKey = props.draftKey;
  const triggerPermission = permissionOption(planActive ? 'plan' : permissionMode);
  const modelProviderName = modelInfo.provider.trim() || t('composer.providerFallback');
  const modelContextLabel = formatContextWindow(modelInfo.contextWindow);
  // 候选模型：后端 models 列表 + 当前模型（保证当前项始终可见），保序去重。
  const modelOptions = useMemo(
    () => uniqueModels(modelInfo.models, currentModel ? [currentModel] : []),
    [modelInfo.models, currentModel],
  );
  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    const filtered = q
      ? modelOptions.filter(
          (model) => model.toLowerCase().includes(q) || modelProviderName.toLowerCase().includes(q),
        )
      : modelOptions;
    if (favorites.length === 0 || filtered.length <= 1) return filtered;
    const favoriteSet = new Set(favorites);
    return [...filtered].sort(
      (a, b) => Number(favoriteSet.has(b)) - Number(favoriteSet.has(a)),
    );
  }, [modelOptions, modelQuery, modelProviderName, favorites]);
  const activeModelIndex =
    filteredModels.length > 0
      ? Math.min(Math.max(modelActiveIndex, 0), filteredModels.length - 1)
      : -1;
  const modelOptionId = (index: number) => `${modelListId}-opt-${index}`;

  // 输入变化 / 候选集合变化 / 重新打开时回到第一项（默认高亮首项）。
  useEffect(() => {
    setCmdIndex(0);
  }, [commandQuery, commandMatchKey, commandMenuOpen]);

  // 输入框高度 = 用户拖拽设定的高度（默认 104px）与内容高度取较大值；内容超出时滚动。
  // 拖拽手柄在输入框上边缘，向上拖变高、向下拖变矮，并写入本机偏好。
  const prefs = usePrefs();
  const composerDragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      composerDragCleanupRef.current?.();
      composerDragCleanupRef.current = null;
    },
    [],
  );
  const composerHeight = clampNumber(
    prefs.composerHeight,
    COMPOSER_MIN_HEIGHT,
    COMPOSER_MAX_HEIGHT,
  );
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const contentHeight = Math.min(el.scrollHeight, 420);
    el.style.height = `${Math.max(composerHeight, contentHeight)}px`;
    if (pendingCaretRef.current !== null) {
      const pos = Math.min(pendingCaretRef.current, el.value.length);
      pendingCaretRef.current = null;
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }, [text, composerHeight]);

  const composerMaxHeight = () =>
    typeof window !== 'undefined'
      ? Math.min(COMPOSER_MAX_HEIGHT, Math.round(window.innerHeight * 0.62))
      : COMPOSER_MAX_HEIGHT;

  const beginComposerResize = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const startY = event.clientY;
      const current = inputRef.current;
      const measuredHeight = Math.round(current?.getBoundingClientRect().height ?? 0);
      const startHeight = Math.max(
        COMPOSER_MIN_HEIGHT,
        measuredHeight > 0 ? measuredHeight : composerHeight,
      );
      const maxHeight = Math.max(COMPOSER_MIN_HEIGHT, composerMaxHeight());
      const handle = event.currentTarget;
      const pointerId = event.pointerId;
      let currentHeight = startHeight;
      // 拖拽中直接改 textarea 高度（不走 React 状态），松手后再写入偏好；不触发整页重渲染。
      const apply = (next: number) => {
        currentHeight = next;
        const el = inputRef.current;
        if (el) el.style.height = `${next}px`;
        handle.setAttribute('aria-valuenow', String(next));
      };
      composerDragCleanupRef.current = startPointerResize(
        {
          clientX: event.clientX,
          clientY: event.clientY,
          button: event.button,
          pointerId,
          preventDefault: () => event.preventDefault(),
          stopPropagation: () => event.stopPropagation(),
          currentTarget: handle,
        },
        {
          axis: 'vertical',
          onMove: (_clientX, clientY) => {
            const next = clampNumber(
              Math.round(startHeight + (startY - clientY)),
              COMPOSER_MIN_HEIGHT,
              maxHeight,
            );
            apply(next);
          },
          onEnd: () => {
            composerDragCleanupRef.current = null;
            const el = inputRef.current;
            // 松手后恢复由内容决定的高度计算，并持久化用户拖出的高度。
            setPref('composerHeight', currentHeight);
            if (el && currentHeight === composerHeight && Math.round(el.getBoundingClientRect().height) !== currentHeight) {
              el.style.height = `${currentHeight}px`;
            }
          },
        },
      );
    },
    [composerHeight],
  );

  const handleComposerResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const maxHeight = Math.max(COMPOSER_MIN_HEIGHT, composerMaxHeight());
    const step = event.shiftKey ? 60 : 20;
    let next: number | null = null;
    if (event.key === 'ArrowUp') next = composerHeight + step;
    else if (event.key === 'ArrowDown') next = composerHeight - step;
    else if (event.key === 'Home') next = COMPOSER_MIN_HEIGHT;
    else if (event.key === 'End') next = maxHeight;
    if (next === null) return;
    event.preventDefault();
    setPref('composerHeight', clampNumber(next, COMPOSER_MIN_HEIGHT, maxHeight));
  };

  const resetComposerHeight = () => {
    setPref('composerHeight', DEFAULT_COMPOSER_HEIGHT);
  };

  // 会话切换草稿保留：把旧会话当前输入记到 map，恢复新会话草稿；同时关闭浮层、
  // 丢弃在途 @ 查询/命令候选，并聚焦输入框（禁用态除外），避免跨会话串状态。
  useLayoutEffect(() => {
    const previousKey = prevDraftKeyRef.current;
    if (previousKey === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    draftKeyRef.current = draftKey;
    if (previousKey !== undefined) {
      draftsRef.current.set(previousKey, textRef.current);
    }
    // 切换到「无会话键」模式：保留当前输入，交由旧的单草稿逻辑继续处理。
    if (draftKey === undefined) return;
    // 图片/文件附件不随会话保存：切会话时清空，避免把 A 会话的附件误发到 B 会话。
    clearImages();
    clearFiles();
    const next = draftsRef.current.get(draftKey) ?? '';
    pendingCaretRef.current = null;
    seqRef.current += 1;
    setComposing(false);
    setDismissed(true);
    setItems([]);
    setActiveIndex(-1);
    setMentionStatus('idle');
    setResultQuery(null);
    setCmdIndex(0);
    setPermMenuOpen(false);
    setModelMenuOpen(false);
    setModelQuery('');
    setModelActiveIndex(0);
    setText(next);
    const el = inputRef.current;
    if (el && !props.disabled) {
      el.focus();
      el.setSelectionRange(next.length, next.length);
      setCaret(next.length);
      // focus 会触发 onFocus 里的 setDismissed(false)；补回 true，切会话后不自动弹出候选。
      setDismissed(true);
    } else {
      setCaret(next.length);
    }
  }, [draftKey, props.disabled]);

  // 空态示例 prompt 填入：只在 seedText.nonce 变化时生效（正常打字/切会话不触发）。
  // 初始 nonce 只记下不覆盖已有草稿；写入后会记到当前会话草稿表，切走再回来仍在。
  // 初始为 null：首次挂载时若已带 seedText（例如测试/外部预填）也要填入；
  // 之后仅在 nonce 变化（用户点了新的示例）时才覆盖草稿。
  const seedNonceRef = useRef<number | null>(null);
  useEffect(() => {
    const seed = props.seedText;
    if (!seed || seed.nonce === seedNonceRef.current) return;
    seedNonceRef.current = seed.nonce;
    const next = seed.text;
    const nextCaret = next.length;
    // 禁用态不设 pendingCaret：否则自动撑高 effect 会顺带把焦点抢进输入框。
    pendingCaretRef.current = props.disabled ? null : nextCaret;
    if (draftKeyRef.current !== undefined) draftsRef.current.set(draftKeyRef.current, next);
    setComposing(false);
    setDismissed(true);
    setItems([]);
    setActiveIndex(-1);
    setMentionStatus('idle');
    setResultQuery(null);
    setCmdIndex(0);
    setText(next);
    setCaret(nextCaret);
    // 重复点同一示例时 text 不变，自动撑高 effect 不会重跑：这里直接落焦点与光标。
    const el = inputRef.current;
    if (el && !props.disabled && el.value === next) {
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    }
  }, [props.seedText, props.disabled]);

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

  // 浮层打开时点击外部关闭（点内部不清）；mention 与命令候选共用。
  useEffect(() => {
    if (!menuOpen && !commandMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setDismissed(true);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [menuOpen, commandMenuOpen]);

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

  // 命令候选选中项变化时滚动到可见位置。
  useEffect(() => {
    if (!commandMenuOpen || activeCmdIndex < 0) return;
    const menu = cmdMenuRef.current;
    if (!menu) return;
    const el = menu.querySelector<HTMLElement>('.mew-cmd-hint[data-active="true"]');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [commandMenuOpen, activeCmdIndex]);

  // 模型 popover 挂在 body 上按触发按钮位置 fixed 定位（打开时向上弹出，避免被底栏/视口裁剪）。
  const updateModelPosition = useCallback(() => {
    const rect = modelTriggerRef.current?.getBoundingClientRect();
    const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth;
    const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight;
    const width = Math.min(Math.max(rect?.width ?? 0, 320), Math.max(260, viewportWidth - 16));
    const left = Math.min(Math.max(8, rect?.left ?? 8), Math.max(8, viewportWidth - width - 8));
    const top = rect?.bottom ?? 0;
    const bottom = rect?.top ?? 0;
    const spaceBelow = viewportHeight - top - 12;
    const spaceAbove = bottom - 12;
    const openUp = spaceBelow < 300 && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.min(400, Math.max(160, available));
    setModelPosition(
      openUp
        ? { bottom: viewportHeight - bottom + 8, left, width, maxHeight }
        : { top: top + 8, left, width, maxHeight },
    );
  }, []);

  useEffect(() => {
    if (!modelMenuOpen) return;
    setModelQuery('');
    setModelActiveIndex(0);
    updateModelPosition();
    modelSearchRef.current?.focus();
    window.addEventListener('resize', updateModelPosition);
    window.addEventListener('scroll', updateModelPosition, true);
    return () => {
      window.removeEventListener('resize', updateModelPosition);
      window.removeEventListener('scroll', updateModelPosition, true);
    };
  }, [modelMenuOpen, updateModelPosition]);

  // 打开、搜索或收藏变化后，把键盘高亮定位到当前模型（不在结果里则回到第一项）。
  useEffect(() => {
    if (!modelMenuOpen) return;
    const currentIndex = filteredModels.findIndex((model) => model === currentModel);
    setModelActiveIndex(currentIndex >= 0 ? currentIndex : 0);
  }, [modelMenuOpen, filteredModels, currentModel]);

  // 离线/无会话时收起审批菜单（禁用态不可操作）。
  useEffect(() => {
    if (props.disabled) setPermMenuOpen(false);
  }, [props.disabled]);

  // 底栏两个下拉：点击外部关闭；各自触发器与 popover 内部不算外部。
  useEffect(() => {
    if (!permMenuOpen && !modelMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (permMenuOpen && permAnchorRef.current?.contains(target)) return;
      if (
        modelMenuOpen &&
        (modelAnchorRef.current?.contains(target) || modelPopoverRef.current?.contains(target))
      ) {
        return;
      }
      setPermMenuOpen(false);
      setModelMenuOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [permMenuOpen, modelMenuOpen]);

  // 下拉打开时 Esc 在页面任意位置都能收起（焦点不在 Composer 内也生效）。
  useEffect(() => {
    if (!permMenuOpen && !modelMenuOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setPermMenuOpen(false);
      setModelMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [permMenuOpen, modelMenuOpen]);

  // 键盘高亮模型滚动到可视区。
  useEffect(() => {
    if (!modelMenuOpen || activeModelIndex < 0) return;
    const node = document.getElementById(modelOptionId(activeModelIndex));
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelMenuOpen, activeModelIndex]);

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

  /** 采用命令：把整段输入设为 `/name `，聚焦并把光标放到末尾；尾部空格使候选关闭。 */
  function adoptCommand(command: CommandInfo) {
    const name = command.name.startsWith('/') ? command.name : `/${command.name}`;
    const nextText = `${name} `;
    pendingCaretRef.current = nextText.length;
    setText(nextText);
    setCaret(nextText.length);
    setCmdIndex(0);
    setDismissed(false);
  }

  function togglePermissionMenu() {
    if (props.disabled) return;
    setModelMenuOpen(false);
    setPermMenuOpen((open) => !open);
  }

  function choosePermission(mode: PermissionModeValue) {
    setPermMenuOpen(false);
    void Promise.resolve(props.onSelectPermissionMode?.(mode));
  }

  function toggleModelMenu() {
    setPermMenuOpen(false);
    if (modelMenuOpen) {
      setModelMenuOpen(false);
      return;
    }
    updateModelPosition();
    setModelMenuOpen(true);
  }

  function chooseModel(model: string) {
    setModelMenuOpen(false);
    void Promise.resolve(props.onSelectModel?.(model));
  }

  function chooseReasoningEffort(effort: ReasoningEffortValue) {
    setModelMenuOpen(false);
    void Promise.resolve(props.onSelectReasoningEffort?.(effort));
  }

  function openModelSettings() {
    setModelMenuOpen(false);
    props.onOpenModelSettings?.();
  }

  /** 底栏下拉的 Esc 关闭：捕获冒泡到根节点的 Esc（文本框内的 mention/命令候选已优先 stopPropagation）。 */
  function handleRootKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Escape') return;
    if (modelMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      setModelMenuOpen(false);
      return;
    }
    if (permMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      setPermMenuOpen(false);
    }
  }

  function handleModelSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setModelMenuOpen(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setModelActiveIndex((index) =>
        filteredModels.length === 0 ? 0 : Math.min(index + 1, filteredModels.length - 1),
      );
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setModelActiveIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (e.key === 'Enter') {
      const target = filteredModels[activeModelIndex];
      if (target) {
        e.preventDefault();
        chooseModel(target);
      }
    }
  }

  /** 同步更新附件列表与 imagesRef，保证发送 await 期间读到的是最新附件。 */
  function commitImages(next: ComposerImageAttachment[]): void {
    imagesRef.current = next;
    setImages(next);
  }

  /** 同步更新文件附件列表与 filesRef。 */
  function commitFiles(next: ComposerFileAttachment[]): void {
    filesRef.current = next;
    setFiles(next);
  }

  /** 清空全部图片附件（切换会话 / 发送成功 / 卸载），释放预览资源。 */
  function clearImages(): void {
    for (const attachment of imagesRef.current) releaseAttachment(attachment);
    commitImages([]);
    setImageError(null);
    setDragging(false);
    dragDepthRef.current = 0;
  }

  /** 清空全部通用文件附件（切换会话 / 发送成功）。 */
  function clearFiles(): void {
    commitFiles([]);
  }

  function removeImage(id: string): void {
    const target = imagesRef.current.find((item) => item.id === id);
    if (target) releaseAttachment(target);
    commitImages(imagesRef.current.filter((item) => item.id !== id));
  }

  function removeFile(id: string): void {
    commitFiles(filesRef.current.filter((item) => item.id !== id));
  }

  /**
   * 校验并读取附件：图片走白名单 MIME、单张 ≤ 5 MiB、最多 4 张，进入预览区；
   * 其余任意文件走通用附件（单文件 ≤ 20 MiB、最多 8 个），只生成文件卡。
   * 不合法的跳过并在输入框上方给出具体原因（不发送任何内容）。
   */
  async function addAttachmentFiles(picked: File[]): Promise<void> {
    if (picked.length === 0) return;
    const problems: string[] = [];
    const acceptedImages: ComposerImageAttachment[] = [];
    const acceptedFiles: ComposerFileAttachment[] = [];
    let imageRoom = Math.max(0, MAX_IMAGES_PER_MESSAGE - imagesRef.current.length);
    let fileRoom = Math.max(0, MAX_FILES_PER_MESSAGE - filesRef.current.length);
    const imageNameSuffix = (file: File) =>
      file.name ? t('composer.errorNameSuffix', { name: file.name }) : '';
    for (const file of picked) {
      if (isImageFile(file)) {
        if (imageRoom <= 0) {
          problems.push(t('composer.errorTooManyImages', { max: MAX_IMAGES_PER_MESSAGE }));
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          problems.push(
            t('composer.errorImageTooLarge', {
              name: imageNameSuffix(file),
              size: formatImageSize(file.size),
            }),
          );
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          const payload = payloadFromFile(file, dataUrl);
          if (!payload) {
            problems.push(t('composer.errorImageRead', { name: imageNameSuffix(file) }));
            continue;
          }
          acceptedImages.push({
            id: `img-${++imageSeqRef.current}`,
            media_type: payload.media_type,
            data: payload.data,
            previewUrl: dataUrl,
            name: file.name || undefined,
            size: file.size,
          });
          imageRoom -= 1;
        } catch {
          problems.push(t('composer.errorImageRead', { name: imageNameSuffix(file) }));
        }
        continue;
      }
      // 非图片（含不在图片白名单内的类型）统一按通用附件处理，不做类型白名单。
      if (fileRoom <= 0) {
        const message = t('composer.errorTooManyFiles', { max: MAX_FILES_PER_MESSAGE });
        if (!problems.includes(message)) problems.push(message);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        problems.push(
          t('composer.errorFileTooLarge', {
            name: file.name || t('composer.unnamedFile'),
            size: formatFileSize(file.size),
          }),
        );
        continue;
      }
      try {
        const data = await readFileAsBase64(file);
        acceptedFiles.push({
          id: `file-${++fileSeqRef.current}`,
          name: file.name || t('composer.unnamedFile'),
          size: file.size,
          media_type: fileMediaType(file),
          data,
        });
        fileRoom -= 1;
      } catch {
        problems.push(t('composer.errorFileRead', { name: file.name || t('composer.unnamedFile') }));
      }
    }
    if (acceptedImages.length > 0) {
      commitImages([...imagesRef.current, ...acceptedImages].slice(0, MAX_IMAGES_PER_MESSAGE));
    }
    if (acceptedFiles.length > 0) {
      commitFiles([...filesRef.current, ...acceptedFiles].slice(0, MAX_FILES_PER_MESSAGE));
    }
    setImageError(problems.length > 0 ? problems.join(t('composer.errorSeparator')) : null);
  }

  /** 粘贴：纯图片/文件写入附件（不插入乱码文本）；带文字的富文本仍走普通文本粘贴。 */
  function handlePaste(e: ReactClipboardEvent<HTMLDivElement>) {
    const data = e.clipboardData;
    if (!data) return;
    const hasFile =
      Array.from(data.items ?? []).some((item) => item.kind === 'file') ||
      Array.from(data.files ?? []).length > 0;
    if (!hasFile) return;
    const plain = data.getData('text/plain') ?? '';
    // 同时带文字的富文本粘贴（如网页复制）不拦截，正常走文本粘贴。
    if (plain.trim().length > 0) return;
    e.preventDefault();
    const picked = collectFiles(data);
    if (picked.length > 0) void addAttachmentFiles(picked);
  }

  function handleDragEnter(e: ReactDragEvent<HTMLDivElement>) {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  }

  function handleDragOver(e: ReactDragEvent<HTMLDivElement>) {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    if (!dragging) setDragging(true);
  }

  function handleDragLeave(e: ReactDragEvent<HTMLDivElement>) {
    if (!dragHasFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  }

  function handleDrop(e: ReactDragEvent<HTMLDivElement>) {
    const picked = collectFiles(e.dataTransfer);
    if (picked.length === 0 && !dragHasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (picked.length > 0) void addAttachmentFiles(picked);
  }

  function handleFileInputChange(e: ReactChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.currentTarget.files ?? []);
    // 允许再次选择同一文件：选完立刻清空原生 input 的值。
    e.currentTarget.value = '';
    if (picked.length > 0) void addAttachmentFiles(picked);
  }

  useEffect(
    () => () => {
      for (const attachment of imagesRef.current) releaseAttachment(attachment);
    },
    [],
  );

  async function send() {
    if (!canSend) return;
    const draft = text;
    const attachments = images;
    const fileAttachments = files;
    const payloads: ChatImagePayload[] = attachments.map(({ media_type, data }) => ({
      media_type,
      data,
    }));
    const filePayloads: ChatFilePayload[] = fileAttachments.map(({ media_type, name, data }) => ({
      media_type,
      name,
      data,
    }));
    const sendKey = props.draftKey;
    setText('');
    setCaret(0);
    pendingCaretRef.current = null;
    setItems([]);
    setActiveIndex(-1);
    setMentionStatus('idle');
    setResultQuery(null);
    commitImages([]);
    commitFiles([]);
    setImageError(null);
    setDragging(false);
    dragDepthRef.current = 0;
    let accepted: boolean | void;
    try {
      // 仅当有文件附件时才传第三个参数，无文件时保持旧的调用形态。
      if (filePayloads.length > 0) {
        accepted = await props.onSend(
          draft,
          payloads.length > 0 ? payloads : undefined,
          filePayloads,
        );
      } else if (payloads.length > 0) {
        accepted = await props.onSend(draft, payloads);
      } else {
        accepted = await props.onSend(draft);
      }
    } catch {
      // 发送抛错（网络错误/接口异常）同样视为没发出去，保留草稿。
      accepted = false;
    }
    if (sendKey === undefined) {
      // 未启用按会话草稿：保持旧行为——失败时放回输入框，期间用户已打新内容就不覆盖。
      if (accepted === false) {
        setText((current) => (current.length > 0 ? current : draft));
        if (attachments.length > 0 && imagesRef.current.length === 0) commitImages(attachments);
        if (fileAttachments.length > 0 && filesRef.current.length === 0) {
          commitFiles(fileAttachments);
        }
      } else {
        for (const attachment of attachments) releaseAttachment(attachment);
      }
      return;
    }
    // 发送期间用户可能切走会话或已输入新内容：按最新状态落账，避免覆盖/误删草稿。
    if (accepted === false) {
      if (draftKeyRef.current !== sendKey) {
        draftsRef.current.set(sendKey, draft);
        for (const attachment of attachments) releaseAttachment(attachment);
        return;
      }
      const current = textRef.current;
      // 已重新输入文本或又加了附件：只保留用户的新输入，不覆盖；旧附件释放。
      if (current.length > 0 || imagesRef.current.length > 0 || filesRef.current.length > 0) {
        if (current.length > 0) draftsRef.current.set(sendKey, current);
        for (const attachment of attachments) releaseAttachment(attachment);
        return;
      }
      draftsRef.current.set(sendKey, draft);
      setText(draft);
      if (attachments.length > 0) commitImages(attachments);
      if (fileAttachments.length > 0) commitFiles(fileAttachments);
      return;
    }
    for (const attachment of attachments) releaseAttachment(attachment);
    if (draftKeyRef.current !== sendKey) {
      // 已切到别的会话：消息已发出，清掉旧会话草稿即可。
      draftsRef.current.delete(sendKey);
      return;
    }
    const current = textRef.current;
    // 发送期间又打了新内容：保留新草稿；否则清掉该会话草稿。
    // await 刚返回时 textRef 可能还是发送前的旧值（与 draft 相同），视为已清空。
    if (current.length > 0 && current !== draft) {
      draftsRef.current.set(sendKey, current);
    } else {
      draftsRef.current.delete(sendKey);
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

    // `/` 命令候选：mention 未打开时接管 ↑↓ / Enter / Tab / Esc；IME 组合期间不拦截。
    if (commandMenuOpen && !isIme) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (commandMatches.length > 0) {
          e.preventDefault();
          const step = e.key === 'ArrowDown' ? 1 : -1;
          setCmdIndex((prev) => {
            const base = prev >= 0 && prev < commandMatches.length ? prev : 0;
            return (base + step + commandMatches.length) % commandMatches.length;
          });
        }
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
        if (commandMatches.length > 0) {
          e.preventDefault();
          const target = commandMatches[activeCmdIndex] ?? commandMatches[0];
          if (target) adoptCommand(target);
          return;
        }
        // 没有可采用的命令：不拦截，Enter 继续走「发送原文」，Tab 维持默认焦点行为。
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(true);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !isIme) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <div
      className={`mew-composer${dragging ? ' is-dragging' : ''}`}
      ref={rootRef}
      onKeyDown={handleRootKeyDown}
      onPaste={handlePaste}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {commandMenuOpen &&
        (commandMatches.length > 0 ? (
          <div
            ref={cmdMenuRef}
            id={cmdListId}
            className="mew-cmd-hints"
            data-testid="cmd-menu"
            role="listbox"
            aria-label={t('composer.commandMenuAria')}
          >
            {commandMatches.map((c, index) => {
              const active = index === activeCmdIndex;
              return (
                <button
                  key={c.name}
                  id={`${cmdListId}-opt-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={active}
                  className="mew-cmd-hint"
                  data-testid="cmd-item"
                  data-command={c.name}
                  data-active={active ? 'true' : undefined}
                  onMouseEnter={() => setCmdIndex(index)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setCmdIndex(index);
                  }}
                  onClick={() => {
                    setCmdIndex(index);
                    adoptCommand(c);
                  }}
                >
                  <code>{c.name}</code>
                  <span>{c.description}</span>
                </button>
              );
            })}
            <div className="mew-cmd-hint-foot" data-testid="cmd-foot">
              {t('composer.commandFoot')}
            </div>
          </div>
        ) : (
          <div
            className="mew-cmd-hints mew-cmd-hints-empty"
            data-testid="cmd-menu"
            role="status"
          >
            <div className="mew-cmd-status">
              <code>/</code>
              <span>
                {allCommands.length === 0
                  ? t('composer.commandEmpty')
                  : t('composer.commandNoMatch', { query: commandQuery ?? '' })}
              </span>
            </div>
            <div className="mew-cmd-hint-foot">{t('composer.commandEmptyFoot')}</div>
          </div>
        ))}
      <div className={`mew-composer-box${dragging ? ' is-dragging' : ''}`}>
        <div
          className="mew-composer-resize"
          data-testid="composer-resize"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('composer.resizeAria')}
          aria-valuenow={composerHeight}
          aria-valuemin={COMPOSER_MIN_HEIGHT}
          aria-valuemax={Math.max(COMPOSER_MIN_HEIGHT, composerMaxHeight())}
          aria-valuetext={`${composerHeight} 像素`}
          tabIndex={0}
          title={t('composer.resizeAria')}
          onPointerDown={beginComposerResize}
          onKeyDown={handleComposerResizeKeyDown}
          onDoubleClick={resetComposerHeight}
        />
        {menuOpen && (
          <div
            ref={menuRef}
            id={listId}
            className="mew-mention-menu"
            data-testid="mention-menu"
            role="listbox"
            aria-label={t('composer.mentionAria')}
          >
            {mentionLoading && (
              <div className="mew-mention-status" role="status" data-testid="mention-status">
                <LoaderCircle
                  className="mew-mention-spinner"
                  size={13}
                  strokeWidth={1.9}
                  aria-hidden="true"
                />
                <span>{t('composer.mentionLoading')}</span>
              </div>
            )}
            {mentionError && (
              <div
                className="mew-mention-status mew-mention-status-error"
                role="status"
                data-testid="mention-status"
              >
                <span>{t('composer.mentionError')}</span>
              </div>
            )}
            {mentionEmpty && (
              <div
                className="mew-mention-status mew-mention-status-empty"
                role="status"
                data-testid="mention-status"
              >
                <span>{t('composer.mentionEmpty')}</span>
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
        {(images.length > 0 || files.length > 0 || imageError !== null) && (
          <div className="mew-composer-media">
            {images.length > 0 && (
              <div className="mew-image-strip" data-testid="composer-images">
                <div className="mew-image-strip-head">
                  <span className="mew-image-strip-title">{t('composer.imagesTitle')}</span>
                  <span className="mew-image-strip-count" data-testid="composer-image-count">
                    {images.length}/{MAX_IMAGES_PER_MESSAGE}
                  </span>
                </div>
                <div className="mew-image-strip-list">
                  {images.map((attachment) => (
                    <div
                      key={attachment.id}
                      className="mew-image-chip"
                      data-testid="composer-image-chip"
                      data-media-type={attachment.media_type}
                    >
                      <button
                        type="button"
                        className="mew-image-chip-preview"
                        data-testid="composer-image-preview"
                        aria-label={
                          attachment.name
                            ? t('composer.viewLargeNamed', { name: attachment.name })
                            : t('composer.viewLarge')
                        }
                        title={t('composer.viewLargeTitle')}
                        onClick={() => setPreviewImageId(attachment.id)}
                      >
                        <img
                          className="mew-image-chip-thumb"
                          data-testid="composer-image"
                          src={attachment.previewUrl}
                          alt={
                            attachment.name
                              ? t('composer.imagePreviewNamed', { name: attachment.name })
                              : t('composer.imagePreview')
                          }
                          draggable={false}
                        />
                      </button>
                      <button
                        type="button"
                        className="mew-image-chip-remove"
                        aria-label={t('composer.removeImage')}
                        title={t('composer.removeImage')}
                        onClick={() => removeImage(attachment.id)}
                      >
                        <X size={11} strokeWidth={2.4} />
                      </button>
                      {(attachment.name || attachment.size !== undefined) && (
                        <span className="mew-image-chip-meta">
                          {attachment.name ? (
                            <span className="mew-image-chip-name" title={attachment.name}>
                              {attachment.name}
                            </span>
                          ) : null}
                          {attachment.size !== undefined ? (
                            <span className="mew-image-chip-size">
                              {formatImageSize(attachment.size)}
                            </span>
                          ) : null}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {files.length > 0 && (
              <div className="mew-file-strip" data-testid="composer-files">
                <div className="mew-file-strip-head">
                  <span className="mew-file-strip-title">{t('composer.filesTitle')}</span>
                  <span className="mew-file-strip-count" data-testid="composer-file-count">
                    {files.length}/{MAX_FILES_PER_MESSAGE}
                  </span>
                </div>
                <div className="mew-file-strip-list">
                  {files.map((file) => (
                    <div
                      key={file.id}
                      className="mew-file-chip"
                      data-testid="composer-file"
                      data-media-type={file.media_type}
                    >
                      <span className="mew-file-chip-icon" aria-hidden="true">
                        <FileText size={15} strokeWidth={1.8} />
                      </span>
                      <span className="mew-file-chip-body">
                        <span
                          className="mew-file-chip-name"
                          data-testid="composer-file-name"
                          title={file.name}
                        >
                          {file.name}
                        </span>
                        <span className="mew-file-chip-meta" data-testid="composer-file-meta">
                          {fileMediaLabel(file.media_type, file.name)} · {formatFileSize(file.size)}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="mew-file-chip-remove"
                        data-testid="composer-file-remove"
                        aria-label={t('composer.removeFile')}
                        title={t('composer.removeFile')}
                        onClick={() => removeFile(file.id)}
                      >
                        <X size={11} strokeWidth={2.4} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {imageError !== null && (
              <div className="mew-image-error" role="alert" data-testid="composer-image-error">
                <AlertCircle size={13} strokeWidth={2} aria-hidden="true" />
                <span className="mew-image-error-text">{imageError}</span>
                <button
                  type="button"
                  className="mew-image-error-close"
                  aria-label={t('composer.closeImageError')}
                  onClick={() => setImageError(null)}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </div>
            )}
          </div>
        )}
        {dragging && (
          <div className="mew-drop-hint" data-testid="composer-drop-hint" aria-hidden="true">
            <Paperclip size={16} strokeWidth={1.9} />
            <span>{t('composer.dropHint')}</span>
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          className="mew-image-input"
          data-testid="image-file-input"
          multiple
          tabIndex={-1}
          aria-label={t('composer.selectAttachment')}
          onChange={handleFileInputChange}
        />
        <textarea
          ref={inputRef}
          data-testid="composer-input"
          className="mew-composer-input"
          rows={1}
          placeholder={
            props.disabled ? t('composer.placeholderDisabled') : t('composer.placeholder')
          }
          value={text}
          aria-label={t('composer.inputAria')}
          aria-autocomplete={mentionEnabled || commandQuery !== null ? 'list' : undefined}
          aria-controls={
            [menuOpen ? listId : null, commandMenuOpen && commandMatches.length > 0 ? cmdListId : null]
              .filter(Boolean)
              .join(' ') || undefined
          }
          aria-activedescendant={
            menuOpen && visibleItems.length > 0 && activeIndex >= 0 && activeIndex < visibleItems.length
              ? `${listId}-opt-${activeIndex}`
              : commandMenuOpen && activeCmdIndex >= 0
                ? `${cmdListId}-opt-${activeCmdIndex}`
              : undefined
          }
          onChange={(e) => {
            const el = e.currentTarget;
            // 某些输入法只在原生 input 事件上标 isComposing（没有 compositionstart 时兜底）。
            if ((e.nativeEvent as { isComposing?: boolean }).isComposing === true) {
              setComposing(true);
            }
            const nextText = el.value;
            setText(nextText);
            setImageError(null);
            if (props.draftKey !== undefined) {
              draftsRef.current.set(props.draftKey, nextText);
            }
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
          <div className="mew-composer-foot-left" ref={permAnchorRef}>
            <button
              type="button"
              className="mew-attach-btn"
              data-testid="attach-image"
              aria-label={t('composer.attachAria')}
              title={t('composer.attachTitle', {
                imageMax: MAX_IMAGES_PER_MESSAGE,
                fileMax: MAX_FILES_PER_MESSAGE,
              })}
              disabled={props.disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={15} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`mew-perm-trigger${permMenuOpen ? ' is-open' : ''}${
                planActive ? ' is-plan' : ''
              }`}
              data-testid="composer-permission"
              data-mode={planActive ? 'plan' : triggerPermission.value}
              aria-haspopup="menu"
              aria-expanded={permMenuOpen}
              aria-controls={permMenuOpen ? permMenuId : undefined}
              title={planActive ? t('composer.planTitle') : t('composer.permToggleTitle')}
              disabled={props.disabled}
              onClick={togglePermissionMenu}
            >
              <PermissionIcon
                mode={planActive ? 'plan' : triggerPermission.value}
                size={13}
              />
              <span className="mew-perm-trigger-label">
                {planActive ? t('composer.planMode') : t(triggerPermission.labelKey)}
              </span>
              <ChevronDown
                size={12}
                strokeWidth={1.9}
                className="mew-perm-trigger-caret"
                aria-hidden="true"
              />
            </button>
            {permMenuOpen && (
              <div
                id={permMenuId}
                className="mew-perm-menu"
                data-testid="permission-menu"
                role="menu"
                aria-label={t('composer.permMenuAria')}
              >
                {PERMISSION_OPTIONS.map((option) => {
                  const selected = permissionMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`mew-perm-option${selected ? ' is-current' : ''}`}
                      data-testid={`permission-option-${option.value}`}
                      data-mode={option.value}
                      onClick={() => choosePermission(option.value)}
                    >
                      <span className="mew-perm-option-icon">
                        <PermissionIcon mode={option.value} size={14} />
                      </span>
                      <span className="mew-perm-option-body">
                        <span className="mew-perm-option-title">
                          {t(option.labelKey)}
                          {option.recommended && (
                            <span className="mew-perm-option-badge">
                              {t('composer.recommended')}
                            </span>
                          )}
                        </span>
                        <span className="mew-perm-option-desc">{t(option.descriptionKey)}</span>
                      </span>
                      {selected && (
                        <Check
                          className="mew-perm-option-check"
                          size={14}
                          strokeWidth={2.2}
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          <div className="mew-composer-foot-right">
            {!subagentsOn && (
              <span
                className="mew-subagents-off-chip"
                data-testid="subagents-off-chip"
                title={t('composer.subagentsOffTitle')}
              >
                {t('composer.subagentsOffChip')}
              </span>
            )}
            <div className="mew-composer-model" ref={modelAnchorRef}>
              <button
                ref={modelTriggerRef}
                type="button"
                className={`mew-composer-model-trigger${modelMenuOpen ? ' is-open' : ''}${
                  currentModel ? '' : ' is-placeholder'
                }`}
                data-testid="composer-model"
                aria-haspopup="listbox"
                aria-expanded={modelMenuOpen}
                aria-controls={modelMenuOpen ? modelListId : undefined}
                title={
                  currentModel
                    ? t('composer.currentModelTitle', { model: currentModel })
                    : t('composer.selectModel')
                }
                onClick={toggleModelMenu}
              >
                <Cpu
                  size={13}
                  strokeWidth={1.9}
                  className="mew-composer-model-icon"
                  aria-hidden="true"
                />
                <span className="mew-composer-model-name">
                  {currentModel || t('composer.selectModel')}
                </span>
                {reasoningEffort && (
                  <span
                    className="mew-model-effort-badge"
                    data-testid="model-effort-badge"
                    title={t('composer.reasoningBadgeTitle', { level: reasoningLabel })}
                  >
                    {t('composer.reasoningBadge', { level: reasoningLabel })}
                  </span>
                )}
                {modelContextLabel && (
                  <span className="mew-model-ctx-badge">{modelContextLabel}</span>
                )}
                <ChevronDown
                  size={13}
                  strokeWidth={1.9}
                  className="mew-composer-model-caret"
                  aria-hidden="true"
                />
              </button>
            </div>
            <div className="mew-composer-actions">
              {props.streaming && (
                <button
                  type="button"
                  className={`mew-stop-btn${props.stopping ? ' is-stopping' : ''}`}
                  data-testid="composer-stop"
                  aria-busy={props.stopping || undefined}
                  onClick={() => props.onStop?.()}
                >
                  <Square size={11} strokeWidth={2.4} fill="currentColor" />
                  {props.stopping ? t('composer.stopping') : t('composer.stop')}
                </button>
              )}
              <button
                type="button"
                className="mew-send-btn"
                disabled={!canSend}
                onClick={() => void send()}
                aria-label={t('composer.send')}
              >
                <ArrowUp size={13} strokeWidth={2.2} />
                {t('composer.send')}
              </button>
            </div>
          </div>
        </div>
      </div>
      {modelMenuOpen &&
        modelPosition &&
        createPortal(
          <div
            ref={modelPopoverRef}
            className="mew-model-picker-popover mew-composer-model-popover"
            data-testid="model-menu"
            style={{
              top: modelPosition.top,
              bottom: modelPosition.bottom,
              left: modelPosition.left,
              width: modelPosition.width,
              // 视口很矮时整体限高：搜索框/子智能体行/底栏固定，仅模型列表收缩滚动
              maxHeight: modelPosition.maxHeight,
            }}
          >
            <div className="mew-model-picker-search">
              <Search size={14} strokeWidth={1.9} aria-hidden="true" />
              <input
                ref={modelSearchRef}
                type="text"
                className="mew-model-picker-search-input"
                data-testid="model-search"
                value={modelQuery}
                placeholder={t('composer.modelSearchPlaceholder')}
                aria-label={t('composer.modelSearchAria')}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setModelQuery(event.target.value);
                  setModelActiveIndex(0);
                }}
                onKeyDown={handleModelSearchKeyDown}
              />
              {modelQuery && (
                <button
                  type="button"
                  className="mew-model-picker-clear"
                  aria-label={t('composer.clearSearch')}
                  onClick={() => {
                    setModelQuery('');
                    setModelActiveIndex(0);
                  }}
                >
                  <X size={13} strokeWidth={1.9} aria-hidden="true" />
                </button>
              )}
            </div>
            <div
              id={modelListId}
              className="mew-model-picker-list"
              role="listbox"
              aria-label={t('composer.modelListAria')}
              aria-activedescendant={
                activeModelIndex >= 0 ? modelOptionId(activeModelIndex) : undefined
              }
              style={{ maxHeight: Math.max(120, modelPosition.maxHeight - 210) }}
              tabIndex={-1}
            >
              {filteredModels.length === 0 ? (
                <p className="mew-model-picker-empty" data-testid="model-empty">
                  {modelQuery.trim()
                    ? t('composer.modelNoMatch')
                    : t('composer.modelEmpty')}
                </p>
              ) : (
                filteredModels.map((model, index) => {
                  const isCurrent = model === currentModel;
                  const isActive = index === activeModelIndex;
                  const isFavorite = favorites.includes(model);
                  return (
                    <div
                      key={model}
                      id={modelOptionId(index)}
                      role="option"
                      aria-selected={isCurrent}
                      className={`mew-model-option${isCurrent ? ' is-current' : ''}${
                        isActive ? ' is-active' : ''
                      }`}
                      data-testid="model-option"
                      data-model={model}
                      onMouseEnter={() => setModelActiveIndex(index)}
                      onClick={() => chooseModel(model)}
                    >
                      <span className="mew-model-option-main">
                        <span className="mew-model-option-id" title={model}>
                          {model}
                        </span>
                        <span className="mew-model-option-meta">
                          <span className="mew-model-option-provider" title={modelProviderName}>
                            {modelProviderName}
                          </span>
                          {modelContextLabel && (
                            <span
                              className="mew-model-ctx-badge"
                              title={
                                modelInfo.contextWindow
                                  ? t('composer.contextWindowTitle', {
                                      tokens: modelInfo.contextWindow.toLocaleString('en-US'),
                                    })
                                  : undefined
                              }
                            >
                              {modelContextLabel}
                            </span>
                          )}
                        </span>
                      </span>
                      {isCurrent && (
                        <Check
                          size={14}
                          strokeWidth={2.2}
                          className="mew-model-option-check"
                          aria-hidden="true"
                        />
                      )}
                      <button
                        type="button"
                        className={`mew-model-star${isFavorite ? ' is-fav' : ''}`}
                        data-testid="model-star"
                        data-model={model}
                        aria-label={
                          isFavorite
                            ? t('composer.favoriteRemove', { model })
                            : t('composer.favoriteAdd', { model })
                        }
                        aria-pressed={isFavorite}
                        title={
                          isFavorite
                            ? t('composer.favoriteRemoveTitle')
                            : t('composer.favoriteAddTitle')
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleFavorite(model);
                        }}
                      >
                        <Star
                          size={14}
                          strokeWidth={1.9}
                          fill={isFavorite ? 'currentColor' : 'none'}
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
            <div
              className="mew-model-reasoning-row"
              data-testid="model-reasoning-row"
              title={t('composer.reasoningRowTitle')}
            >
              <span className="mew-model-reasoning-title">{t('composer.reasoningLabel')}</span>
              <span className="mew-model-reasoning-current" aria-hidden="true">
                {reasoningLabel}
              </span>
              <div
                className="mew-model-reasoning-options"
                role="group"
                aria-label={t('composer.reasoningLabel')}
              >
                {REASONING_EFFORT_OPTIONS.map((option) => {
                  const active = option.value === reasoningEffort;
                  return (
                    <button
                      key={option.value || 'default'}
                      type="button"
                      className={`mew-model-reasoning-option${active ? ' is-current' : ''}`}
                      data-testid="reasoning-effort-option"
                      data-effort={option.value || 'default'}
                      aria-pressed={active}
                      title={
                        option.value === ''
                          ? t('composer.reasoningDefaultTitle')
                          : t('composer.reasoningSendTitle', { value: option.value })
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        chooseReasoningEffort(option.value);
                      }}
                    >
                      {t(option.labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>
            <div
              className={`mew-model-subagents-row${subagentsOn ? ' is-on' : ''}`}
              data-testid="model-subagents-row"
              title={props.streaming ? t('composer.subagentsStreamingTitle') : undefined}
            >
              <span className="mew-model-subagents-text">
                <span className="mew-model-subagents-title">{t('composer.subagentsTitle')}</span>
                <span className="mew-model-subagents-desc">{t('composer.subagentsDesc')}</span>
              </span>
              <span className="mew-model-subagents-control">
                <span className="mew-model-subagents-state" aria-hidden="true">
                  {subagentsOn ? t('composer.subagentsOn') : t('composer.subagentsOff')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={subagentsOn}
                  aria-label={t('composer.subagentsTitle')}
                  data-testid="model-subagents-switch"
                  className={`mew-model-subagents-switch${subagentsOn ? ' is-on' : ''}`}
                  disabled={props.disabled}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (props.disabled) return;
                    void Promise.resolve(props.onToggleSubagents?.(!subagentsOn));
                  }}
                >
                  <span className="mew-model-subagents-thumb" aria-hidden="true" />
                </button>
              </span>
            </div>
            <div className="mew-model-picker-foot mew-composer-model-foot">
              <button
                type="button"
                className="mew-model-configure"
                data-testid="model-configure"
                onClick={openModelSettings}
              >
                <Settings2 size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>{t('composer.configureModel')}</span>
              </button>
            </div>
          </div>,
          document.body,
        )}
      {previewImage &&
        previewIndex >= 0 &&
        createPortal(
          <div
            className="mew-image-lightbox"
            data-testid="image-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={t('composer.lightboxAria')}
            onClick={() => setPreviewImageId(null)}
          >
            <button
              type="button"
              className="mew-image-lightbox-close"
              aria-label={t('composer.lightboxClose')}
              onClick={(event) => {
                event.stopPropagation();
                setPreviewImageId(null);
              }}
            >
              <X size={18} strokeWidth={2} />
            </button>
            <img
              className="mew-image-lightbox-img"
              data-testid="composer-image-lightbox-img"
              src={previewImage.previewUrl}
              alt={
                previewImage.name
                  ? t('composer.imagePreviewNamed', { name: previewImage.name })
                  : t('composer.imagePreviewIndexed', { index: previewIndex + 1 })
              }
              onClick={(event) => event.stopPropagation()}
            />
            {images.length > 1 && (
              <div
                className="mew-image-lightbox-nav"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  className="mew-image-lightbox-step"
                  aria-label={t('composer.lightboxPrevAria')}
                  onClick={() => {
                    const previous = images[(previewIndex - 1 + images.length) % images.length];
                    if (previous) setPreviewImageId(previous.id);
                  }}
                >
                  {t('composer.lightboxPrev')}
                </button>
                <span className="mew-image-lightbox-count">
                  {previewIndex + 1} / {images.length}
                </span>
                <button
                  type="button"
                  className="mew-image-lightbox-step"
                  aria-label={t('composer.lightboxNextAria')}
                  onClick={() => {
                    const next = images[(previewIndex + 1) % images.length];
                    if (next) setPreviewImageId(next.id);
                  }}
                >
                  {t('composer.lightboxNext')}
                </button>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
