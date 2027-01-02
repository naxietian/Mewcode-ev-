import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Box, ScrollArea, Stack } from '@mantine/core';
import {
  AlertTriangle,
  ArrowDown,
  AtSign,
  Check,
  ChevronRight,
  ChevronUp,
  Command,
  Copy,
  FileText,
  GitFork,
  Keyboard,
  MessageSquareText,
  Pencil,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type { Block } from '../stores/reduce';
import { imageDataUrl } from '../lib/images';
import { fileMediaLabel, formatFileSize } from '../lib/files';
import type { UserFile, UserImage } from '../types/protocol';
import type { Decision } from '../lib/approval';
import type { Checkpoint } from '../types/protocol';
import { Markdown } from './Markdown';
import { ToolCard } from './ToolCard';
import {
  buildTimelineRowModel,
  formatGroupElapsed,
  groupRowLabel,
  groupToolNames,
  isToolGroupRow,
  type ToolGroupRow,
} from './toolGrouping';
import { ApprovalCard } from './ApprovalCard';
import { QuestionCard, type Answer } from './QuestionCard';
import { CheckpointMarker } from './CheckpointMarker';
import { TIMELINE_JUMP_EVENT, type TimelineJumpDetail } from '../lib/timelineJump';
import {
  VIRTUAL_FALLBACK_VIEWPORT_PX,
  VIRTUAL_OVERSCAN_ROWS,
  VIRTUAL_THRESHOLD,
  WAITING_HINT_ESTIMATE_PX,
  WAITING_ROW_ID,
  VirtualLayout,
  isVirtualAtBottom,
  virtualMaxScrollTop,
  virtualWindowRange,
  type VirtualWindowRange,
} from '../perf/virtualTimeline';
import '../styles/virtual-timeline.css';

/** 会话分叉来源：在 forkRecord 对应的用户块上方显示分叉分隔线。 */
export interface TimelineFork {
  sourceSessionId: string;
  sourceTitle: string;
  forkRecord: number;
  forkedAt: number;
}

export interface TimelineProps {
  blocks: Block[];
  decisions?: Record<string, Decision>;
  onDecide?: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  onAnswer?: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  /** 检查点回滚：收到检查点与三档之一（默认 no-op）。 */
  onRewind?: (checkpoint: Checkpoint, mode: string) => void;
  /** 观察窗：审批/提问卡可看不可点。 */
  readOnly?: boolean;
  /** 本轮已发送、还没收到第一个思考/正文/工具事件：尾部显示「等待模型响应」占位。 */
  waiting?: boolean;
  /** 本轮仍在执行（流式/工具运行）：最后一个思考块显示旋转/呼吸的思考图标。 */
  streaming?: boolean;
  /** 空态示例 prompt 点击：由装配层把文案填进输入框（不自动发送）。 */
  onPickPrompt?: (text: string) => void;
  /** 历史加载中：显示骨架屏，不渲染旧 blocks / 空态 / 回到底部按钮 / 等待提示。 */
  loading?: boolean;
  /** 当前会话 id：按会话记忆并恢复滚动位置（缺省用空串，单会话测试兼容）。 */
  sessionId?: string;
  /** 编辑用户消息并重发；未提供时不显示「编辑」入口。 */
  onEditUser?: (record: number, content: string) => void | Promise<void>;
  /** 重新生成该用户消息的回复；未提供时不显示「重新生成」入口。 */
  onRegenerate?: (record: number) => void | Promise<void>;
  /**
   * 是否允许编辑/重新生成用户消息（观察窗只读或父级判定不可编辑时为 false）。
   * 缺省时按 `!readOnly` 推断；执行中（streaming/waiting）始终不显示操作入口。
   */
  canEdit?: boolean;
  /** 会话分叉来源：命中 forkRecord 的用户消息上方渲染分叉分隔线；null/缺省不渲染。 */
  fork?: TimelineFork | null;
  /** 从此消息分叉出新会话；缺省不显示「分叉」操作入口。 */
  onFork?: (record: number) => void;
  /** 点击用户消息里的文件卡片：由 App 打开 FileViewer 预览附件（参数为附件 id）。 */
  onOpenAttachment?: (id: string) => void;
}

/** 距底部多少像素内仍视为「在底部」：流式输出时自动跟随。 */
const FOLLOW_THRESHOLD_PX = 48;
/** 历史分页：每次只渲染尾部 N 条；点「加载更早」/跳转时按页向前展开。 */
export const HISTORY_PAGE_SIZE = 30;
/** 跳到某块时让目标停在视口顶部下方约 80px，既保留上下文又落在 active 判定阈值内。 */
const JUMP_OFFSET_PX = 80;
/** 分叉分隔线占用的估算高度（含上下间距）；挂载后由实测行高修正。 */
const FORK_DIVIDER_ESTIMATE_PX = 34;
/** 跳转/恢复时等待目标 DOM 或布局稳定的 rAF 上限（约 3 秒）。 */
const JUMP_MAX_RETRIES = 180;
const RESTORE_MAX_FRAMES = 180;
/** 大纲文本摘要长度（Unicode 码点）。 */
const TURN_SNIPPET_LENGTH = 40;
/**
 * 会话滚动位置记忆（内存）：sessionId → scrollTop。
 * 切走再切回时恢复阅读位置；首次访问没有记录则落到底部。
 * 位置必须与 `loadedRanges` 中的已加载范围成对保存/恢复：同一个 scrollTop 在
 * 尾部一页与完整历史里对应不同内容。
 */
const scrollPositions = new Map<string, number>();
/**
 * 会话已加载历史范围起点（内存）：sessionId → visibleFrom。
 * 同一个 scrollTop 在「尾部一页」与「完整历史」里对应不同内容，因此必须与位置成对保存/恢复：
 * 切回会话时先按记录的范围渲染，再恢复 scrollTop；没有记录的会话仍从尾部一页开始。
 * 空 sessionId（尚未创建/未选中会话）视为临时会话，不跨挂载记忆范围。
 */
const loadedRanges = new Map<string, number>();

/** 记录 scrollTop 与当前已加载范围；空 sessionId 只记位置。 */
function recordScroll(sessionId: string, top: number, from: number): void {
  scrollPositions.set(sessionId, top);
  if (sessionId !== '') loadedRanges.set(sessionId, Math.max(0, from));
}

/** 某会话恢复时使用的初始可见起点：优先已加载范围，否则尾部一页，并夹进当前块范围。 */
function initialRangeFor(sessionId: string, blockCount: number): number {
  const saved = sessionId === '' ? undefined : loadedRanges.get(sessionId);
  const base = saved ?? Math.max(0, blockCount - HISTORY_PAGE_SIZE);
  return Math.min(Math.max(0, base), Math.max(0, blockCount - 1));
}

/**
 * 虚拟滚动恢复锚点：块 id + 块内偏移；atBottom 表示离开时处于贴底跟随态。
 * 与 `scrollPositions` 成对记录：像素位置会受行高估算/异步图片影响，锚点能落到正确内容附近。
 */
interface ScrollAnchor {
  blockId: string;
  offset: number;
  atBottom?: boolean;
}

/** 会话滚动锚点（内存）：sessionId → 锚点；仅虚拟滚动恢复读取，非虚拟路径保持原像素逻辑。 */
const scrollAnchors = new Map<string, ScrollAnchor>();

/** 虚拟滚动待应用的显式滚动意图（恢复 / 跳转 / 加载更早锚点补偿 / 回到底部）。 */
type VirtualPending =
  | { kind: 'bottom'; sessionKey: string }
  | { kind: 'anchor'; sessionKey: string; blockId: string; offset: number }
  | { kind: 'target'; sessionKey: string; blockId: string; align: number; keep?: boolean }
  | { kind: 'absolute'; sessionKey: string; top: number; keep?: boolean };

/** 虚拟行容器顶部相对滚动内容顶部的偏移（含 inner padding-top、加载更早按钮与间距）。 */
function measureRowsTop(container: HTMLElement | null, viewportEl: HTMLElement): number {
  if (!container) return 0;
  const rect = container.getBoundingClientRect();
  const vpRect = viewportEl.getBoundingClientRect();
  if (
    rect.width ||
    rect.height ||
    rect.top ||
    rect.bottom ||
    vpRect.width ||
    vpRect.height ||
    vpRect.top ||
    vpRect.bottom
  ) {
    return rect.top - vpRect.top + viewportEl.scrollTop;
  }
  return container.offsetTop;
}

/** 按块 id 在视口内找已挂载的块元素（虚拟模式下只有窗口内的块在 DOM 中）。 */
function findBlockElement(viewportEl: HTMLElement, blockId: string): HTMLElement | null {
  const nodes = viewportEl.querySelectorAll<HTMLElement>('[data-block-id]');
  for (const node of nodes) {
    if (node.dataset.blockId === blockId) return node;
  }
  return null;
}

/**
 * 非虚拟模式下的 DOM 锚点：取视口顶部第一个可见块及其块内偏移。
 * 仅在真实布局可用（块高 > 0）时生效；jsdom 无布局时返回 null，不影响既有测试。
 */
function captureDomAnchor(viewportEl: HTMLElement): ScrollAnchor | null {
  const nodes = viewportEl.querySelectorAll<HTMLElement>('[data-block-id]');
  if (nodes.length === 0) return null;
  const scrollTop = viewportEl.scrollTop;
  const vpRect = viewportEl.getBoundingClientRect();
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    const height = rect.height || node.offsetHeight;
    if (!(height > 0)) continue;
    const top =
      rect.height || rect.width || rect.top || rect.bottom || vpRect.height
        ? rect.top - vpRect.top + scrollTop
        : node.offsetTop;
    if (top + height > scrollTop + 0.5) {
      const id = node.dataset.blockId;
      if (!id) return null;
      return { blockId: id, offset: scrollTop - top };
    }
  }
  return null;
}
/** 「已复制」反馈停留时长。 */
const COPY_FEEDBACK_MS = 1600;

/** 空态示例 prompt：点一下填入输入框，让空态不只是说明文字。 */
const EXAMPLE_PROMPTS = [
  '帮我梳理这个仓库的结构和入口',
  '检查当前工作区的改动并总结',
  '写一个单元测试并跑通',
] as const;

export interface TimelineTurn {
  /** 该回合用户块在完整 blocks 中的绝对下标。 */
  blockIndex: number;
  record: number;
  /** 归一化后的纯文本摘要（约 40 字）；纯图片/纯文件消息回退为 `[图片]` / `[文件]`。 */
  text: string;
  imageCount: number;
  fileCount: number;
}

/** 把用户文本压成单行摘要；纯图片/纯文件消息仍算一个回合。 */
function turnSnippet(text: string, imageCount: number, fileCount: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized === '') {
    if (imageCount > 0) return '[图片]';
    return fileCount > 0 ? '[文件]' : '（空消息）';
  }
  const chars = Array.from(normalized);
  if (chars.length <= TURN_SNIPPET_LENGTH) return normalized;
  return `${chars.slice(0, TURN_SNIPPET_LENGTH).join('')}…`;
}

/**
 * 回合 = 带 record 的用户消息块（系统注入/压缩摘要等无 record 的用户块不算）；
 * 纯图片/纯文件用户消息也算一个回合。blockIndex 始终是完整 blocks 的绝对下标。
 */
function buildTurns(blocks: Block[]): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  blocks.forEach((block, blockIndex) => {
    if (block.kind !== 'user' || typeof block.record !== 'number') return;
    const imageCount = block.images?.length ?? 0;
    const fileCount = block.files?.length ?? 0;
    turns.push({
      blockIndex,
      record: block.record,
      text: turnSnippet(block.text ?? '', imageCount, fileCount),
      imageCount,
      fileCount,
    });
  });
  return turns;
}

/** 跳转目标：record（搜索）、blockId（步骤/检查点）或绝对块下标（大纲）。 */
type JumpTarget =
  | { kind: 'record'; record: number }
  | { kind: 'blockId'; blockId: string }
  | { kind: 'index'; index: number };

function resolveJumpIndex(blocks: Block[], target: JumpTarget): number {
  if (target.kind === 'index') {
    return target.index >= 0 && target.index < blocks.length ? target.index : -1;
  }
  if (target.kind === 'record') return blocks.findIndex((b) => b.record === target.record);
  return blocks.findIndex((b) => b.id === target.blockId);
}

function findJumpElement(viewportEl: HTMLElement, target: JumpTarget): HTMLElement | null {
  if (target.kind === 'record') {
    return viewportEl.querySelector<HTMLElement>(`[data-record="${target.record}"]`);
  }
  if (target.kind === 'index') {
    return viewportEl.querySelector<HTMLElement>(`[data-block-index="${target.index}"]`);
  }
  const nodes = viewportEl.querySelectorAll<HTMLElement>('[data-block-id]');
  for (const node of nodes) {
    if (node.dataset.blockId === target.blockId) return node;
  }
  return null;
}

/**
 * 块相对「视口内容顶部」的偏移。真实浏览器用 getBoundingClientRect（对 offsetParent 层级不敏感）；
 * jsdom 不做布局、矩形全 0 时回退到 offsetTop（测试可直接 mock offsetTop）。
 */
function measureBlockTop(element: HTMLElement, viewportEl: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  const vpRect = viewportEl.getBoundingClientRect();
  if (
    rect.width ||
    rect.height ||
    rect.top ||
    rect.bottom ||
    vpRect.width ||
    vpRect.height ||
    vpRect.top ||
    vpRect.bottom
  ) {
    return rect.top - vpRect.top + viewportEl.scrollTop;
  }
  return element.offsetTop;
}

/** 块时间戳 → 本地 HH:mm；缺失/非法/0 返回 null（不显示 00:00）。 */
function formatClockTime(ts?: number): string | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 复制文本：优先 Clipboard API，不可用/被拒时退回 execCommand（与 Markdown 复制同一策略）。 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 权限被拒/非安全上下文：退回 execCommand */
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 稳定缺省值：父级未传时避免每次渲染新建对象/函数，保证行组件 memo 生效。
 * `decisions` 是空对象时也保持同一引用，仅权限/提问块会比较相关 key。
 */
const EMPTY_DECISIONS: Record<string, Decision> = {};
const NOOP_DECIDE: NonNullable<TimelineProps['onDecide']> = () => undefined;
const NOOP_ANSWER: NonNullable<TimelineProps['onAnswer']> = () => undefined;
const NOOP_REWIND: NonNullable<TimelineProps['onRewind']> = () => undefined;

/** 行回调镜像：代理函数稳定，具体实现每次渲染更新到这里，读到最新 props。 */
interface TimelineCallbackMirror {
  onDecide: NonNullable<TimelineProps['onDecide']>;
  onAnswer: NonNullable<TimelineProps['onAnswer']>;
  onRewind: NonNullable<TimelineProps['onRewind']>;
  onEditUser?: TimelineProps['onEditUser'];
  onRegenerate?: TimelineProps['onRegenerate'];
  onFork?: TimelineProps['onFork'];
  onOpenAttachment?: TimelineProps['onOpenAttachment'];
}

/** 时间线：块按到达顺序渲染；思考块默认折叠；在底部时自动跟随流式输出。 */
export function Timeline({
  blocks,
  decisions = EMPTY_DECISIONS,
  onDecide = NOOP_DECIDE,
  onAnswer = NOOP_ANSWER,
  onRewind = NOOP_REWIND,
  readOnly = false,
  waiting = false,
  streaming = false,
  onPickPrompt,
  loading = false,
  sessionId,
  onEditUser,
  onRegenerate,
  canEdit,
  fork = null,
  onFork,
  onOpenAttachment,
}: TimelineProps) {
  /**
   * 回调代理：App 每次渲染都会传入新的内联函数；若直接传给行组件会让 React.memo 失效，
   * 流式增量时所有已挂载行都会跟着重渲染。这里用稳定代理读镜像，行组件只在自身数据变化时重渲染。
   */
  const callbacksRef = useRef<TimelineCallbackMirror>({
    onDecide: NOOP_DECIDE,
    onAnswer: NOOP_ANSWER,
    onRewind: NOOP_REWIND,
  });
  callbacksRef.current.onDecide = onDecide;
  callbacksRef.current.onAnswer = onAnswer;
  callbacksRef.current.onRewind = onRewind;
  callbacksRef.current.onEditUser = onEditUser;
  callbacksRef.current.onRegenerate = onRegenerate;
  callbacksRef.current.onFork = onFork;
  callbacksRef.current.onOpenAttachment = onOpenAttachment;
  const handleDecide = useCallback<NonNullable<TimelineProps['onDecide']>>(
    (id, decision, feedback) => callbacksRef.current.onDecide(id, decision, feedback),
    [],
  );
  const handleAnswer = useCallback<NonNullable<TimelineProps['onAnswer']>>(
    (id, answers) => callbacksRef.current.onAnswer(id, answers),
    [],
  );
  const handleRewind = useCallback<NonNullable<TimelineProps['onRewind']>>(
    (checkpoint, mode) => callbacksRef.current.onRewind(checkpoint, mode),
    [],
  );
  const handleEditUser = useCallback(
    (record: number, content: string) => callbacksRef.current.onEditUser?.(record, content),
    [],
  );
  const handleRegenerate = useCallback(
    (record: number) => callbacksRef.current.onRegenerate?.(record),
    [],
  );
  const handleFork = useCallback(
    (record: number) => callbacksRef.current.onFork?.(record),
    [],
  );
  const handleOpenAttachment = useCallback(
    (id: string) => callbacksRef.current.onOpenAttachment?.(id),
    [],
  );
  /** 未提供回调时不显示对应入口：保持 definedness 稳定，避免行组件无谓重渲染。 */
  const editUserProp = onEditUser ? handleEditUser : undefined;
  const regenerateProp = onRegenerate ? handleRegenerate : undefined;
  const forkProp = onFork ? handleFork : undefined;
  const openAttachmentProp = onOpenAttachment ? handleOpenAttachment : undefined;

  const viewport = useRef<HTMLDivElement>(null);
  /** 用户是否停在底部（跟随意图）：滚动事件只更新它，不主动抢滚动。 */
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const hasContent = blocks.length > 0 || waiting;
  const sessionKey = sessionId ?? '';

  /** 历史分页状态：epoch 由 sessionKey + loading 组成，变化即回到尾部一页。 */
  const pageEpoch = `${sessionKey}\u0000${loading ? '1' : '0'}`;
  const [pagination, setPagination] = useState<{ epoch: string; from: number }>(() => ({
    epoch: pageEpoch,
    from: initialRangeFor(sessionKey, blocks.length),
  }));
  // epoch 切换的首帧就按该会话记录过的范围渲染；否则恢复流程会先用尾部一页判断目标是否可达。
  const rawVisibleFrom =
    pagination.epoch === pageEpoch ? pagination.from : initialRangeFor(sessionKey, blocks.length);
  // 只渲染 visibleFrom 之后的块；历史收缩时保留已加载的旧页，最多夹到最后一个块。
  const visibleFrom = Math.min(Math.max(0, rawVisibleFrom), Math.max(0, blocks.length - 1));
  /** 长会话（完整 blocks >= 阈值）启用虚拟窗口；短会话保持现有全量渲染。 */
  const isVirtual = blocks.length >= VIRTUAL_THRESHOLD;
  const isVirtualRef = useRef(isVirtual);
  isVirtualRef.current = isVirtual;
  /** 已加载范围对应的行（尾部一页或展开后的更早页）；虚拟窗口只覆盖这个子集。 */
  const renderedBlocks = blocks.slice(visibleFrom);
  /**
   * 分叉分隔线挂在命中 forkRecord 的用户块行内（块上方），与用户块一起参与行高测量：
   * 虚拟列表用同一 `.mew-vrow` 包裹，非虚拟用 `.mew-fork-row` 包裹；未加载到该块时不渲染。
   */
  const forkBlockId = fork
    ? (renderedBlocks.find(
        (blk) =>
          blk.kind === 'user' &&
          typeof blk.record === 'number' &&
          blk.record === fork.forkRecord,
      )?.id ?? null)
    : null;
  /** 连续工具汇总行的展开状态（按组 id；按首个工具块 id 命名，流式期间稳定）。 */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  /** 组展开/收起：稳定回调，避免工具组行 memo 失效。 */
  const toggleGroup = useCallback((groupId: string): void => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);
  /**
   * 渲染行模型：连续 ≥4 个已完成工具折叠成汇总行；组展开时汇总行后跟各工具块行，
   * 虚拟列表据此只挂载窗口内的工具卡；运行中的工具序列保持逐行显示。
   */
  const rowModel = useMemo(
    () => buildTimelineRowModel(blocks, visibleFrom, expandedGroups),
    [blocks, visibleFrom, expandedGroups],
  );
  const rowModelRef = useRef(rowModel);
  rowModelRef.current = rowModel;

  /** 当前视口对应的会话 key：与 sessionKey 不同时说明刚切会话，需要保存旧位置并恢复新位置。 */
  const keyRef = useRef(sessionKey);
  /** 当前会话最近一次记录的 scrollTop（视口被骨架屏卸载后仍能保存位置）。 */
  const latestTopRef = useRef(0);
  /** 本次会话/本次加载是否还需要恢复一次滚动位置（只在加载完成时消费一次）。 */
  const needsRestoreRef = useRef(true);
  /** 刚恢复过位置的那次提交里，跟随 effect 不要再把视口拉到底（否则恢复会被覆盖）。 */
  const skipFollowRef = useRef(false);
  /** 正在恢复的目标位置；内容布局稳定前持续钳制重应用，用户一滚动就取消。 */
  const restoreTargetRef = useRef<number | null>(null);

  /** 最新值镜像：rAF/事件回调里读取，避免闭包过期。 */
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  const blocksLenRef = useRef(blocks.length);
  blocksLenRef.current = blocks.length;
  const visibleFromRef = useRef(visibleFrom);
  visibleFromRef.current = visibleFrom;
  const pageEpochRef = useRef(pageEpoch);
  pageEpochRef.current = pageEpoch;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  /** 虚拟滚动：布局版本（行高测量/待处理意图应用后触发重渲染）、窗口刷新信号。 */
  const [, setLayoutVersion] = useState(0);
  const [, setWindowTick] = useState(0);
  const virtualLayoutRef = useRef<VirtualLayout | null>(null);
  if (!virtualLayoutRef.current) virtualLayoutRef.current = new VirtualLayout();
  if (isVirtual) {
    // 分叉分隔线高度计入命中行的估算，避免跳转/恢复时定位偏移（实测后由 ResizeObserver 修正）。
    const rowExtras = forkBlockId
      ? new Map<string, number>([[forkBlockId, FORK_DIVIDER_ESTIMATE_PX]])
      : null;
    virtualLayoutRef.current.sync(rowModel.rows, rowExtras);
  }
  /** 虚拟行容器与已挂载行元素（id → 元素，用于同步测量与 ResizeObserver）。 */
  const virtualRowsRef = useRef<HTMLDivElement>(null);
  const rowElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const measureHandlerRef = useRef<((items: { id: string; height: number }[]) => void) | null>(null);
  /** 虚拟行容器顶部在滚动内容中的偏移（布局 effect 中测量）。 */
  const rowsTopRef = useRef(0);
  /** 虚拟模式下最近一次程序化/用户滚动到的 scrollTop（窗口计算读取）。 */
  const scrollTopRef = useRef(0);
  /** 最近一次渲染实际挂载的窗口范围（滚动事件里比较，避免无谓重渲染）。 */
  const renderedRangeRef = useRef<VirtualWindowRange>({ start: 0, end: -1 });
  /** 待应用的显式滚动意图（恢复/跳转/加载更早/回到底部）。 */
  const pendingScrollRef = useRef<VirtualPending | null>(null);
  /** 最近一次由待处理意图应用的 scrollTop，用于区分用户滚动与程序化滚动。 */
  const lastAppliedTopRef = useRef<number | null>(null);
  /** 当前阅读锚点（块 id + 块内偏移），用于虚拟/非虚拟模式切换时的位置衔接。 */
  const liveAnchorRef = useRef<{ sessionKey: string; anchor: ScrollAnchor } | null>(null);
  /** 上一帧是否处于虚拟模式。 */
  const wasVirtualRef = useRef(isVirtual);
  /** 等待提示行实测高度（默认估算值）；虚拟容器总高包含它。 */
  const waitingHeightRef = useRef(WAITING_HINT_ESTIMATE_PX);
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;

  /** 回合大纲数据（始终基于完整 blocks，不随分页裁剪）。 */
  const turns = buildTurns(blocks);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const [activeTurnIndex, setActiveTurnIndex] = useState(0);
  /** 最近一次跳转到的回合下标：无布局的 jsdom 环境下作为 active 的稳定兜底。 */
  const lastJumpTurnRef = useRef<number | null>(null);

  /** 加载更早 / 恢复展开更早页的滚动锚点：DOM 提交后按高度差补偿 scrollTop。 */
  const anchorRef = useRef<{ sessionKey: string; scrollTop: number; scrollHeight: number } | null>(
    null,
  );
  const jumpRafRef = useRef<number | null>(null);
  const jumpSeqRef = useRef(0);
  const outlineRef = useRef<HTMLElement>(null);

  function cancelPendingJump(): void {
    jumpSeqRef.current += 1;
    if (jumpRafRef.current !== null) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
  }

  /** 虚拟行 ResizeObserver：单例观察所有已挂载行，回调交给最新渲染的测量处理器。 */
  const ensureRowObserver = useCallback((): ResizeObserver | null => {
    if (rowObserverRef.current) return rowObserverRef.current;
    if (typeof ResizeObserver === 'undefined') return null;
    const observer = new ResizeObserver((entries) => {
      const items: { id: string; height: number }[] = [];
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const id = target.dataset?.vrowId;
        if (!id) continue;
        const box = entry.borderBoxSize?.[0];
        const height = box ? box.blockSize : target.getBoundingClientRect().height;
        if (height > 0) items.push({ id, height });
      }
      if (items.length > 0) measureHandlerRef.current?.(items);
    });
    rowObserverRef.current = observer;
    return observer;
  }, []);

  /** 行元素挂载/卸载回调：登记到 map 并交给 ResizeObserver 观察。 */
  const registerRow = useCallback(
    (id: string, el: HTMLElement | null): void => {
      const map = rowElsRef.current;
      const previous = map.get(id);
      if (el) {
        map.set(id, el);
        ensureRowObserver()?.observe(el);
      } else if (previous) {
        map.delete(id);
        rowObserverRef.current?.unobserve(previous);
      }
    },
    [ensureRowObserver],
  );

  function currentLayout(): VirtualLayout {
    if (!virtualLayoutRef.current) virtualLayoutRef.current = new VirtualLayout();
    return virtualLayoutRef.current;
  }

  /** 虚拟模式视口高度：无布局环境（clientHeight=0）用兜底值，保证窗口仍能收敛。 */
  function virtualViewportHeight(el: HTMLElement | null): number {
    return el && el.clientHeight > 0 ? el.clientHeight : VIRTUAL_FALLBACK_VIEWPORT_PX;
  }

  function virtualWaitingHeight(): number {
    return waitingRef.current ? waitingHeightRef.current : 0;
  }

  /** 按模型几何捕获当前视口顶部锚点（块 id + 块内偏移）；与 DOM 布局无关。 */
  function captureModelAnchor(el: HTMLElement): ScrollAnchor | null {
    const layout = currentLayout();
    if (layout.rowCount === 0) return null;
    const y = el.scrollTop - rowsTopRef.current;
    const index = layout.indexAt(y);
    const row = layout.rowAt(index);
    if (!row) return null;
    return { blockId: row.id, offset: y - layout.offsetOf(index) };
  }

  /** 块 id（含折叠组内任意工具块）→ 当前虚拟行下标；也接受汇总行 id。 */
  function rowIndexForBlockId(blockId: string): number {
    const layout = currentLayout();
    const direct = layout.rowIndexOf(blockId);
    if (direct >= 0) return direct;
    return rowModelRef.current.rowIndexByBlockId.get(blockId) ?? -1;
  }

  function currentVirtualMaxTop(el: HTMLElement): number {
    return virtualMaxScrollTop(
      currentLayout(),
      rowsTopRef.current,
      virtualViewportHeight(el),
      virtualWaitingHeight(),
    );
  }

  function currentVirtualAtBottom(el: HTMLElement): boolean {
    return isVirtualAtBottom(
      currentLayout(),
      rowsTopRef.current,
      virtualViewportHeight(el),
      el.scrollTop,
      virtualWaitingHeight(),
      FOLLOW_THRESHOLD_PX,
    );
  }

  /** 记录会话锚点（内存）；离开时贴底则标记 atBottom，恢复时直接落底并恢复跟随。 */
  function rememberVirtualAnchor(el: HTMLElement, bottomOverride?: boolean): void {
    const anchor = captureModelAnchor(el);
    if (!anchor) return;
    const bottom = bottomOverride ?? currentVirtualAtBottom(el);
    const stored: ScrollAnchor = { ...anchor, atBottom: bottom };
    scrollAnchors.set(sessionKeyRef.current, stored);
    liveAnchorRef.current = { sessionKey: sessionKeyRef.current, anchor: stored };
  }

  /**
   * 计算窗口所需的「视口顶部相对虚拟容器」的 y。
   * 渲染阶段允许读取待处理意图（跳转/恢复目标可能尚未滚动到），滚动事件里只读真实 scrollTop。
   */
  function resolveVirtualY(el: HTMLElement | null, usePending: boolean): number {
    const layout = currentLayout();
    const vh = virtualViewportHeight(el);
    const pending =
      usePending && pendingScrollRef.current?.sessionKey === sessionKeyRef.current
        ? pendingScrollRef.current
        : null;
    if (pending) {
      if (pending.kind === 'bottom') {
        return Math.max(0, layout.totalHeight + virtualWaitingHeight() - vh);
      }
      if (pending.kind === 'absolute') return Math.max(0, pending.top - rowsTopRef.current);
      const index = rowIndexForBlockId(pending.blockId);
      if (index >= 0) {
        return pending.kind === 'anchor'
          ? layout.offsetOf(index) + pending.offset
          : layout.offsetOf(index) - pending.align;
      }
    }
    if (usePending && !pending && atBottomRef.current) {
      return Math.max(0, layout.totalHeight + virtualWaitingHeight() - vh);
    }
    return scrollTopRef.current - rowsTopRef.current;
  }

  function currentVirtualRange(el: HTMLElement | null, usePending: boolean): VirtualWindowRange {
    const layout = currentLayout();
    return virtualWindowRange(
      layout,
      resolveVirtualY(el, usePending),
      virtualViewportHeight(el),
      VIRTUAL_OVERSCAN_ROWS,
    );
  }

  /**
   * 写入一批实测行高。返回布局是否变化；变化前捕获视口锚点，下一次布局 effect 会按锚点
   * 校正 scrollTop（行高在视口上方变化时不产生跳动）。
   */
  function applyMeasuredItems(items: { id: string; height: number }[]): boolean {
    if (!isVirtualRef.current) return false;
    const el = viewport.current;
    if (!el || !virtualLayoutRef.current) return false;
    const layout = virtualLayoutRef.current;
    const pendingBefore = pendingScrollRef.current;
    const anchorBefore =
      !pendingBefore && !atBottomRef.current ? captureModelAnchor(el) : null;
    let changed = false;
    for (const item of items) {
      if (item.id === WAITING_ROW_ID) {
        if (Math.abs(waitingHeightRef.current - item.height) > 0.5) {
          waitingHeightRef.current = item.height;
          changed = true;
        }
        continue;
      }
      if (layout.setMeasured(item.id, item.height)) changed = true;
    }
    if (!changed) return false;
    if (anchorBefore && pendingScrollRef.current === null && !atBottomRef.current) {
      pendingScrollRef.current = {
        kind: 'anchor',
        sessionKey: sessionKeyRef.current,
        blockId: anchorBefore.blockId,
        offset: anchorBefore.offset,
      };
      lastAppliedTopRef.current = null;
    }
    return true;
  }

  function handleMeasuredRows(items: { id: string; height: number }[]): void {
    if (applyMeasuredItems(items)) setLayoutVersion((v) => v + 1);
  }
  measureHandlerRef.current = handleMeasuredRows;

  /**
   * 应用待处理的滚动意图。返回：
   * - `applied`：已应用并清除；
   * - `keep`：需要保留（跳转目标保持对齐等待行高稳定 / 恢复时继续展开更早页）。
   */
  function applyVirtualPending(el: HTMLElement, pending: VirtualPending): 'applied' | 'keep' {
    const layout = currentLayout();
    const rowsTop = rowsTopRef.current;
    const vh = virtualViewportHeight(el);
    const waitingH = virtualWaitingHeight();
    const maxTop = virtualMaxScrollTop(layout, rowsTop, vh, waitingH);
    const setTop = (value: number): void => {
      el.scrollTop = Math.min(Math.max(0, value), maxTop);
    };
    const finish = (bottomOverride?: boolean): void => {
      const top = el.scrollTop;
      latestTopRef.current = top;
      scrollTopRef.current = top;
      lastAppliedTopRef.current = top;
      recordScroll(sessionKeyRef.current, top, visibleFromRef.current);
      const bottom = bottomOverride ?? currentVirtualAtBottom(el);
      atBottomRef.current = bottom;
      setAtBottom(bottom);
      setActiveTurnIndex(computeActiveTurn());
      rememberVirtualAnchor(el, bottom);
    };

    if (pending.kind === 'bottom') {
      setTop(maxTop);
      finish(true);
      return 'applied';
    }
    if (pending.kind === 'absolute') {
      if (pending.keep && pending.top > maxTop + 0.5 && visibleFromRef.current > 0) {
        const next = Math.max(0, visibleFromRef.current - HISTORY_PAGE_SIZE);
        visibleFromRef.current = next;
        recordScroll(sessionKeyRef.current, el.scrollTop, next);
        setPagination({ epoch: pageEpochRef.current, from: next });
        return 'keep';
      }
      setTop(pending.top);
      finish();
      return 'applied';
    }

    if (pending.kind === 'target') {
      // 搜索/步骤跳转命中折叠汇总行里的工具块：先展开组，下一帧目标才有独立行可挂载。
      // （更早页刚展开时 runVirtualJump 还看不到该组，只能在这里补展开。）
      const collapsedGroup = rowModelRef.current.collapsedGroupByBlockId.get(pending.blockId);
      if (collapsedGroup) {
        setExpandedGroups((prev) => {
          if (prev.has(collapsedGroup)) return prev;
          const next = new Set(prev);
          next.add(collapsedGroup);
          return next;
        });
        return 'keep';
      }
    }

    let rowIndex = rowIndexForBlockId(pending.blockId);
    if (rowIndex < 0) {
      const absIndex = blocksRef.current.findIndex((b) => b.id === pending.blockId);
      if (absIndex >= 0 && absIndex < visibleFromRef.current) {
        // 目标块在更早的未展开页：展开一页后重试（下一次渲染行同步后再应用）。
        let next = visibleFromRef.current;
        while (next > absIndex) next = Math.max(0, next - HISTORY_PAGE_SIZE);
        visibleFromRef.current = next;
        recordScroll(sessionKeyRef.current, el.scrollTop, next);
        pendingScrollRef.current = pending;
        setPagination({ epoch: pageEpochRef.current, from: next });
        return 'keep';
      }
      // 目标块已不存在（编辑/截断/清空）：丢弃意图。
      return 'applied';
    }

    const rowTop = rowsTop + layout.offsetOf(rowIndex);
    setTop(pending.kind === 'anchor' ? rowTop + pending.offset : rowTop - pending.align);
    let matchedTurn = -1;
    if (pending.kind === 'target') {
      const absIndex =
        rowModelRef.current.blockIndexByBlockId.get(pending.blockId) ??
        visibleFromRef.current + rowIndex;
      matchedTurn = turnsRef.current.findIndex((turn) => turn.blockIndex === absIndex);
      if (matchedTurn >= 0) lastJumpTurnRef.current = matchedTurn;
    }
    finish();
    // 跳转目标即使用户消息较短、下一回合落在视口 35% 阈值内，也保持目标回合并高亮。
    if (pending.kind === 'target' && matchedTurn >= 0) setActiveTurnIndex(matchedTurn);
    if (pending.kind === 'target' && pending.keep && !atBottomRef.current) return 'keep';
    return 'applied';
  }

  /**
   * 计算当前 active 回合：取「块顶部相对内容顶部 <= scrollTop + max(120, 35% 视口高)」的
   * 最后一个已渲染回回合；都在阈值之下则取第一个已渲染回合；触底时取最后一个。
   * 隐藏回合（分页折叠）不参与比较，避免把未挂载元素的 0 当成真实偏移。
   */
  function computeActiveTurn(): number {
    const list = turnsRef.current;
    if (list.length === 0) return 0;
    const el = viewport.current;
    if (!el || loadingRef.current) return 0;
    const rendered: { index: number; top: number }[] = [];
    let atViewportBottom: boolean;
    let threshold: number;

    if (isVirtualRef.current) {
      // 虚拟模式：行几何来自模型（未挂载的回合也能按前缀和得到位置），不依赖 DOM。
      const layout = currentLayout();
      const rowsTop = rowsTopRef.current;
      const vh = virtualViewportHeight(el);
      const rowIndexByBlockIndex = rowModelRef.current.rowIndexByBlockIndex;
      for (let i = 0; i < list.length; i += 1) {
        const turn = list[i]!;
        const rowIndex = rowIndexByBlockIndex.get(turn.blockIndex);
        if (rowIndex === undefined || rowIndex < 0 || rowIndex >= layout.rowCount) continue;
        rendered.push({ index: i, top: rowsTop + layout.offsetOf(rowIndex) });
      }
      if (rendered.length === 0) return 0;
      if (el.scrollTop <= 0) return rendered[0]!.index;
      atViewportBottom = currentVirtualAtBottom(el);
      threshold = el.scrollTop + Math.max(120, vh * 0.35);
    } else {
      for (let i = 0; i < list.length; i += 1) {
        const turn = list[i]!;
        if (turn.blockIndex < visibleFromRef.current) continue;
        const node = el.querySelector<HTMLElement>(`[data-block-index="${turn.blockIndex}"]`);
        if (!node) continue;
        rendered.push({ index: i, top: measureBlockTop(node, el) });
      }
      if (rendered.length === 0) return 0;
      // jsdom 无布局（所有偏移为 0 且 scrollHeight 为 0）：保留显式跳转目标，否则回到首个回合。
      if (rendered.every((item) => item.top === 0) && el.scrollHeight === 0) {
        const jumped = lastJumpTurnRef.current;
        return jumped !== null && jumped >= 0 && jumped < list.length ? jumped : 0;
      }
      // 滚到最顶部时第一回合就是当前阅读回合，不因下一回合落在 35% 阈值内而误判。
      if (el.scrollTop <= 0) return rendered[0]!.index;
      threshold = el.scrollTop + Math.max(120, el.clientHeight * 0.35);
      atViewportBottom =
        el.scrollHeight > el.clientHeight &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
    }
    if (atViewportBottom) return rendered[rendered.length - 1]!.index;
    let chosen = -1;
    for (const item of rendered) {
      if (item.top <= threshold) chosen = item.index;
    }
    return chosen >= 0 ? chosen : rendered[0]!.index;
  }

  /**
   * 虚拟模式跳转：目标块可能未挂载（在窗口外）或在更早的未展开页。
   * 先按页展开 visibleFrom，再把意图交给布局 effect：窗口会围绕目标行重算，
   * 行挂载/实测后把目标滚到顶部下方 JUMP_OFFSET_PX 并记住锚点。
   */
  function runVirtualJump(target: JumpTarget): void {
    restoreTargetRef.current = null;
    const seq = ++jumpSeqRef.current;
    let tries = 0;
    const attempt = (): void => {
      if (seq !== jumpSeqRef.current) return;
      const targetIndex = resolveJumpIndex(blocksRef.current, target);
      if (targetIndex < 0 || !blocksRef.current[targetIndex]) {
        // 目标块数据尚未到达：按帧有界重试（与 DOM 版跳转一致）。
        if (tries >= JUMP_MAX_RETRIES) return;
        tries += 1;
        jumpRafRef.current = requestAnimationFrame(attempt);
        return;
      }
      jumpRafRef.current = null;
      const targetBlock = blocksRef.current[targetIndex]!;
      const collapsedGroup = rowModelRef.current.collapsedGroupByBlockId.get(targetBlock.id);
      if (collapsedGroup) {
        // 目标工具块藏在折叠汇总行里：先展开组，下一帧目标才有自己的行。
        setExpandedGroups((prev) => {
          if (prev.has(collapsedGroup)) return prev;
          const next = new Set(prev);
          next.add(collapsedGroup);
          return next;
        });
      }
      pendingScrollRef.current = {
        kind: 'target',
        sessionKey: sessionKeyRef.current,
        blockId: targetBlock.id,
        align: JUMP_OFFSET_PX,
      };
      const matchedTurn = turnsRef.current.findIndex((turn) => turn.blockIndex === targetIndex);
      if (matchedTurn >= 0) {
        lastJumpTurnRef.current = matchedTurn;
        setActiveTurnIndex(matchedTurn);
      }
      if (targetIndex < visibleFromRef.current) {
        let next = visibleFromRef.current;
        while (next > targetIndex) next = Math.max(0, next - HISTORY_PAGE_SIZE);
        visibleFromRef.current = next;
        recordScroll(sessionKeyRef.current, scrollTopRef.current, next);
        setPagination({ epoch: pageEpochRef.current, from: next });
      }
      // 推进刷新信号让窗口围绕 pending 目标行重算；布局 effect 在行同步后应用并清除 pending。
      setWindowTick((v) => v + 1);
    };
    attempt();
  }

  /**
   * 跳转到指定块：目标在更早页时先按页展开 visibleFrom；DOM 未就绪时用 rAF 重试，
   * 挂载后把块滚到顶部下方约 80px 并同步 active 回合。
   */
  function runJump(target: JumpTarget): void {
    if (jumpRafRef.current !== null) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    if (isVirtualRef.current) {
      runVirtualJump(target);
      return;
    }
    // 跳转优先于尚未完成的滚动恢复，避免恢复流程把位置拉回保存点。
    restoreTargetRef.current = null;
    const seq = ++jumpSeqRef.current;
    let tries = 0;

    function schedule(): void {
      if (tries >= JUMP_MAX_RETRIES) return;
      tries += 1;
      jumpRafRef.current = requestAnimationFrame(attempt);
    }

    function attempt(): void {
      if (seq !== jumpSeqRef.current) return;
      const targetIndex = resolveJumpIndex(blocksRef.current, target);
      if (targetIndex < 0) {
        schedule();
        return;
      }
      if (targetIndex < visibleFromRef.current) {
        let next = visibleFromRef.current;
        while (next > targetIndex) next = Math.max(0, next - HISTORY_PAGE_SIZE);
        visibleFromRef.current = next;
        const vp = viewport.current;
        recordScroll(sessionKeyRef.current, vp ? vp.scrollTop : latestTopRef.current, next);
        setPagination({ epoch: pageEpochRef.current, from: next });
        schedule();
        return;
      }
      if (target.kind === 'blockId') {
        const collapsedGroup = rowModelRef.current.collapsedGroupByBlockId.get(target.blockId);
        if (collapsedGroup) {
          // 目标工具块在折叠组内：展开后下一帧再定位到真实工具行。
          setExpandedGroups((prev) => {
            if (prev.has(collapsedGroup)) return prev;
            const next = new Set(prev);
            next.add(collapsedGroup);
            return next;
          });
          schedule();
          return;
        }
      }
      const el = viewport.current;
      const node = el ? findJumpElement(el, target) : null;
      if (!el || !node) {
        schedule();
        return;
      }
      jumpRafRef.current = null;
      const matchedTurn = turnsRef.current.findIndex((turn) => turn.blockIndex === targetIndex);
      if (matchedTurn >= 0) lastJumpTurnRef.current = matchedTurn;
      const top = Math.max(0, measureBlockTop(node, el) - JUMP_OFFSET_PX);
      el.scrollTop = top;
      latestTopRef.current = el.scrollTop;
      recordScroll(sessionKeyRef.current, el.scrollTop, visibleFromRef.current);
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const bottom = distance <= FOLLOW_THRESHOLD_PX;
      atBottomRef.current = bottom;
      setAtBottom(bottom);
      setActiveTurnIndex(matchedTurn >= 0 ? matchedTurn : computeActiveTurn());
    }

    attempt();
  }

  /** 加载更早一页：记录锚点，DOM 提交后由 layout effect 补偿 scrollTop 保持视觉位置。 */
  function handleLoadEarlier(): void {
    const el = viewport.current;
    if (!el || visibleFromRef.current <= 0) return;
    cancelPendingJump();
    restoreTargetRef.current = null;
    const next = Math.max(0, visibleFromRef.current - HISTORY_PAGE_SIZE);
    if (isVirtualRef.current) {
      // 虚拟模式：记录视口顶部块锚点；新页插入上方后布局 effect 按模型重算偏移并补偿 scrollTop。
      const anchor = captureModelAnchor(el);
      if (anchor) {
        pendingScrollRef.current = {
          kind: 'anchor',
          sessionKey: sessionKeyRef.current,
          blockId: anchor.blockId,
          offset: anchor.offset,
        };
      } else {
        const saved = scrollPositions.get(sessionKeyRef.current) ?? el.scrollTop;
        pendingScrollRef.current = {
          kind: 'absolute',
          sessionKey: sessionKeyRef.current,
          top: saved,
          keep: true,
        };
      }
      visibleFromRef.current = next;
      recordScroll(sessionKeyRef.current, el.scrollTop, next);
      setPagination({ epoch: pageEpochRef.current, from: next });
      setWindowTick((v) => v + 1);
      return;
    }
    anchorRef.current = {
      sessionKey: sessionKeyRef.current,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
    };
    visibleFromRef.current = next;
    recordScroll(sessionKeyRef.current, el.scrollTop, next);
    setPagination({ epoch: pageEpochRef.current, from: next });
  }

  function jumpToTurn(turnIndex: number): void {
    const turn = turns[turnIndex];
    if (!turn) return;
    lastJumpTurnRef.current = turnIndex;
    setActiveTurnIndex(turnIndex);
    runJump({ kind: 'index', index: turn.blockIndex });
  }

  // 会话切换时清空工具汇总行的展开状态（组 id 由块 id 派生，不应跨会话残留）。
  useEffect(() => {
    setExpandedGroups(new Set());
  }, [sessionKey]);

  // 0) 会话切换 / 加载重置：分页回到尾部一页。渲染阶段已按 epoch 兜底，这里同步 state。
  useEffect(() => {
    setPagination((prev) => {
      if (prev.epoch === pageEpoch) return prev;
      return { epoch: pageEpoch, from: initialRangeFor(sessionKey, blocksLenRef.current) };
    });
  }, [pageEpoch, sessionKey]);

  // 0b) 历史收缩（编辑/回滚截断）时把已加载页夹进合法范围；之后再追加新块仍从夹紧处渲染，
  //     不会因为旧的 from 超出长度而退化成只剩最后一块。只有会话/加载切换才回到尾部。
  useEffect(() => {
    setPagination((prev) => {
      if (prev.epoch !== pageEpoch) return prev;
      // 清空到 0 块时保留原范围：同一会话清空/回滚后重放内容，仍从原已加载页继续并恢复阅读锚点；
      // 内容回来但变短时再夹到新长度（截断到 5 块等场景）。
      if (blocks.length === 0) return prev;
      const clamped = Math.min(Math.max(0, prev.from), blocks.length - 1);
      return clamped === prev.from ? prev : { epoch: prev.epoch, from: clamped };
    });
  }, [blocks.length, pageEpoch]);

  // 0c) 记录当前会话实际展示的已加载范围；加载骨架屏/空列表不写入，避免用旧 blocks 夹错范围。
  useLayoutEffect(() => {
    if (loading || sessionKey === '' || blocks.length === 0) return;
    loadedRanges.set(sessionKey, visibleFrom);
  }, [loading, sessionKey, blocks.length, visibleFrom]);

  // 1) 切换会话：记录离开会话的滚动位置，标记新会话需要恢复一次。
  //    布局阶段执行：虚拟模式下旧会话的行已被新渲染替换，离开位置取滚动监听持续维护的锚点/像素。
  useLayoutEffect(() => {
    if (keyRef.current === sessionKey) return;
    const oldKey = keyRef.current;
    const oldTop = viewport.current ? viewport.current.scrollTop : latestTopRef.current;
    const oldFrom = oldKey === '' ? undefined : loadedRanges.get(oldKey);
    const rememberedAnchor = liveAnchorRef.current;
    if (rememberedAnchor && rememberedAnchor.sessionKey === oldKey) {
      scrollAnchors.set(oldKey, rememberedAnchor.anchor);
    }
    if (oldFrom !== undefined) recordScroll(oldKey, oldTop, oldFrom);
    else scrollPositions.set(oldKey, oldTop);
    keyRef.current = sessionKey;
    latestTopRef.current = 0;
    scrollTopRef.current = 0;
    restoreTargetRef.current = null;
    anchorRef.current = null;
    pendingScrollRef.current = null;
    lastAppliedTopRef.current = null;
    renderedRangeRef.current = { start: 0, end: -1 };
    liveAnchorRef.current = null;
    cancelPendingJump();
    lastJumpTurnRef.current = null;
    needsRestoreRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
  }, [sessionKey]);

  // 2) 进入加载态或回到空态：下次内容就绪时重新恢复一次（rewind/重载同一会话也能回到原位置）。
  useLayoutEffect(() => {
    if (loading || !hasContent) {
      needsRestoreRef.current = true;
      restoreTargetRef.current = null;
      anchorRef.current = null;
      pendingScrollRef.current = null;
      lastAppliedTopRef.current = null;
      scrollTopRef.current = 0;
      restoreTargetRef.current = null;
      cancelPendingJump();
      if (!hasContent) {
        atBottomRef.current = true;
        setAtBottom(true);
      }
    }
  }, [loading, hasContent]);

  // 3) 记录滚动位置与是否在底部：滚轮/滚动条/搜索跳转都会触发 scroll。
  useEffect(() => {
    if (!hasContent || loading) return;
    const el = viewport.current;
    if (!el) return;
    /**
     * 虚拟窗口重算合并到每帧一次：快速滚轮/拖动时若每个 scroll 事件都 setState，
     * React 会把窗口行反复重渲染。atBottom、阅读锚点与位置记录仍同步更新，
     * 保证自动跟随/恢复不滞后；只有窗口范围变化才触发重渲染。
     */
    let windowRaf: number | null = null;
    const scheduleWindowCheck = () => {
      if (windowRaf !== null) return;
      windowRaf = requestAnimationFrame(() => {
        windowRaf = null;
        if (!isVirtualRef.current) return;
        const current = viewport.current;
        if (!current) return;
        const range = currentVirtualRange(current, false);
        const rendered = renderedRangeRef.current;
        if (range.start !== rendered.start || range.end !== rendered.end) {
          setWindowTick((v) => v + 1);
        }
      });
    };
    const update = () => {
      const top = el.scrollTop;
      scrollTopRef.current = top;
      const pending = pendingScrollRef.current;
      if (pending && pending.sessionKey === sessionKeyRef.current) {
        // 程序化补偿 scrollTop 触发的 scroll 事件与 lastAppliedTop 一致，保留 pending；
        // 用户滚动（位置明显偏离）则放弃尚未完成的意图，避免被弹回。
        const appliedTop = lastAppliedTopRef.current;
        if (appliedTop === null || Math.abs(top - appliedTop) > 2) {
          pendingScrollRef.current = null;
        }
      }
      // 恢复流程自己在改 scrollTop（含展开更早页时锚点补偿）时不会取消目标；
      // 用户滚动造成的偏移才取消。
      if (
        restoreTargetRef.current !== null &&
        Math.abs(top - latestTopRef.current) > 2 &&
        anchorRef.current === null
      ) {
        restoreTargetRef.current = null;
      }
      latestTopRef.current = top;
      recordScroll(sessionKey, top, loadedRanges.get(sessionKey) ?? visibleFromRef.current);
      if (isVirtualRef.current) {
        const bottom = currentVirtualAtBottom(el);
        atBottomRef.current = bottom;
        setAtBottom(bottom);
        rememberVirtualAnchor(el, bottom);
        scheduleWindowCheck();
        return;
      }
      // 非虚拟：接近启用阈值时才记录 DOM 锚点（供跨过阈值切到虚拟模式时衔接），
      // 避免每次滚动都对全部已挂载块做 rect 测量。
      if (blocksLenRef.current >= VIRTUAL_THRESHOLD - 8) {
        const domAnchor = captureDomAnchor(el);
        if (domAnchor) {
          liveAnchorRef.current = {
            sessionKey,
            anchor: { ...domAnchor, atBottom: atBottomRef.current },
          };
        }
      }
      const distance = el.scrollHeight - top - el.clientHeight;
      const bottom = distance <= FOLLOW_THRESHOLD_PX;
      atBottomRef.current = bottom;
      setAtBottom(bottom);
    };
    el.addEventListener('scroll', update, { passive: true });
    return () => {
      el.removeEventListener('scroll', update);
      if (windowRaf !== null) {
        cancelAnimationFrame(windowRaf);
        windowRaf = null;
      }
      // 切会话/进入加载/卸载前兜底保存最新位置。
      // 视口已被骨架屏替换时，真实浏览器里旧节点的 scrollTop 会归零，不能用 0 覆盖
      // 此前记录的位置（此时由 effect 1 用 latestTopRef 兜底保存）；若旧节点仍保留
      // 非零位置（例如最后一次滚动没来得及触发 scroll 事件），仍将其保存。
      const top = el.scrollTop;
      if (viewport.current === el || top > 0) {
        latestTopRef.current = top;
        recordScroll(sessionKey, top, loadedRanges.get(sessionKey) ?? visibleFromRef.current);
      }
    };
  }, [hasContent, loading, sessionKey]);

  // 4) 恢复：加载完成且内容就绪时恢复一次保存的位置；没有记录则落到底部。
  //    若只渲染了尾部一页、保存位置超出当前可滚范围，先逐页展开更早消息再恢复。
  useEffect(() => {
    if (loading || !hasContent || !needsRestoreRef.current) return;
    // 虚拟模式的恢复由虚拟布局 effect 按行模型/锚点完成；这里只负责非虚拟 DOM 路径。
    if (isVirtualRef.current) return;
    const el = viewport.current;
    if (!el) return;
    needsRestoreRef.current = false;
    skipFollowRef.current = true;
    const saved = scrollPositions.get(sessionKey);
    if (saved === undefined) {
      // 首次访问该会话：落到底部（与旧行为一致），后续流式输出自动跟随
      el.scrollTop = el.scrollHeight;
      latestTopRef.current = el.scrollTop;
      recordScroll(sessionKey, el.scrollTop, visibleFromRef.current);
      atBottomRef.current = true;
      setAtBottom(true);
      return;
    }
    const apply = (target: number) => {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const top = Math.min(Math.max(0, target), maxTop);
      if (Math.abs(el.scrollTop - top) > 0.5) el.scrollTop = top;
      latestTopRef.current = top;
      recordScroll(sessionKey, top, visibleFromRef.current);
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const bottom = distance <= FOLLOW_THRESHOLD_PX;
      atBottomRef.current = bottom;
      setAtBottom(bottom);
      // 程序化改 scrollTop 在部分环境不一定触发 scroll 事件：这里同步一次大纲高亮。
      setActiveTurnIndex(computeActiveTurn());
    };
    const initialMax = Math.max(0, el.scrollHeight - el.clientHeight);
    if (saved <= initialMax + 0.5 || visibleFromRef.current <= 0) {
      // 目标在当前可滚范围内（或更早消息已全部渲染）：直接恢复；历史变短则夹紧后收尾。
      apply(saved);
      restoreTargetRef.current = null;
      return;
    }
    // 保存位置超出尾部一页的可滚范围：逐页展开更早消息，直到可达（有界重试）。
    restoreTargetRef.current = saved;
    let frames = 0;
    const tick = () => {
      if (restoreTargetRef.current !== saved || viewport.current !== el) return;
      frames += 1;
      // 上一页展开的提交还没落地时先等锚点补偿完成，避免拿旧高度提前 apply(saved)、
      // 清掉恢复目标，随后又被 layout effect 的锚点补偿覆盖到错误位置。
      if (anchorRef.current !== null && frames < RESTORE_MAX_FRAMES) {
        requestAnimationFrame(tick);
        return;
      }
      if (anchorRef.current !== null) anchorRef.current = null;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (saved > maxTop + 0.5 && visibleFromRef.current > 0 && frames < RESTORE_MAX_FRAMES) {
        // 上一页还没提交时先等一帧，避免在旧高度上连续展开多页。
        if (anchorRef.current === null) {
          anchorRef.current = {
            sessionKey: sessionKeyRef.current,
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
          };
          const nextFrom = Math.max(0, visibleFromRef.current - HISTORY_PAGE_SIZE);
          visibleFromRef.current = nextFrom;
          recordScroll(sessionKey, el.scrollTop, nextFrom);
          setPagination({ epoch: pageEpochRef.current, from: nextFrom });
        }
        requestAnimationFrame(tick);
        return;
      }
      // 可达（或没有更早消息 / 重试到上限）：应用保存位置。
      apply(saved);
      if (saved <= maxTop + 0.5 || visibleFromRef.current <= 0 || frames >= RESTORE_MAX_FRAMES) {
        restoreTargetRef.current = null;
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
    // 字体/表格等异步布局撑高内容时补一次重应用（后台窗口 rAF 可能被节流）。
    const fonts = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
    void fonts?.ready?.then(() => {
      if (restoreTargetRef.current === saved && viewport.current === el) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (saved <= maxTop + 0.5) apply(saved);
      }
    });
  }, [loading, hasContent, sessionKey]);

  // 5) 内容变化（blocks 引用每次流式增量/工具输出都会变，含长度不变的尾部更新）：
  // 只有用户停在底部时才跟随到底；上翻阅读时不抢滚动。
  useEffect(() => {
    if (loading || !hasContent) return;
    if (isVirtualRef.current) {
      // 虚拟模式：贴底时由布局 effect 固定在模型最大 scrollTop；恢复/待处理意图期间不抢位置。
      if (pendingScrollRef.current !== null || needsRestoreRef.current) return;
      if (skipFollowRef.current) {
        skipFollowRef.current = false;
        return;
      }
      if (!atBottomRef.current) return;
      const el = viewport.current;
      if (!el) return;
      const top = currentVirtualMaxTop(el);
      if (Math.abs(el.scrollTop - top) > 0.5) el.scrollTop = top;
      const actual = el.scrollTop;
      latestTopRef.current = actual;
      scrollTopRef.current = actual;
      recordScroll(sessionKey, actual, visibleFromRef.current);
      rememberVirtualAnchor(el, true);
      return;
    }
    if (restoreTargetRef.current !== null) {
      // 恢复目标仍在钳制中：由恢复流程负责位置，本次提交不再走跟随逻辑。
      skipFollowRef.current = false;
      return;
    }
    if (skipFollowRef.current) {
      // 本次提交刚做过位置恢复（或无记录时已落底）：保持恢复结果，不被跟随逻辑覆盖
      skipFollowRef.current = false;
      return;
    }
    const el = viewport.current;
    if (!el || !atBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
    latestTopRef.current = el.scrollTop;
    recordScroll(sessionKey, el.scrollTop, visibleFromRef.current);
  }, [blocks, waiting, streaming, hasContent, loading, sessionKey]);

  // 6) 大纲 active 回合：blocks / 分页 / 加载变化后重新计算。
  useEffect(() => {
    if (loading) return;
    setActiveTurnIndex(computeActiveTurn());
  }, [blocks, visibleFrom, loading, sessionKey]);

  // 7) 大纲 active 回合：滚动时 rAF 节流更新。
  useEffect(() => {
    if (!hasContent || loading) return;
    const el = viewport.current;
    if (!el) return;
    let raf: number | null = null;
    const onScroll = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        setActiveTurnIndex(computeActiveTurn());
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [hasContent, loading, sessionKey]);

  // 7b) 回合很多时让 active 圆点留在 rail 的可视范围内（只改 rail 的 scrollTop，不碰时间线）。
  useEffect(() => {
    const nav = outlineRef.current;
    if (!nav || turns.length < 2) return;
    const dot = nav.querySelector<HTMLElement>(
      `[data-testid="turn-outline-dot"][data-turn-index="${activeTurnIndex}"]`,
    );
    if (!dot) return;
    const top = dot.offsetTop;
    const bottom = top + dot.offsetHeight;
    if (top < nav.scrollTop) nav.scrollTop = top;
    else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
  }, [activeTurnIndex, turns.length]);

  // 8) 外部跳转请求（搜索 / 右侧步骤 / 检查点）：目标块被分页折叠时由 Timeline 展开并滚动。
  useEffect(() => {
    const onJump = (event: Event) => {
      const detail = (event as CustomEvent<TimelineJumpDetail>).detail;
      if (!detail) return;
      if (typeof detail.record === 'number') runJump({ kind: 'record', record: detail.record });
      else if (typeof detail.blockId === 'string') runJump({ kind: 'blockId', blockId: detail.blockId });
      else if (typeof detail.blockIndex === 'number') runJump({ kind: 'index', index: detail.blockIndex });
    };
    window.addEventListener(TIMELINE_JUMP_EVENT, onJump);
    return () => {
      window.removeEventListener(TIMELINE_JUMP_EVENT, onJump);
      cancelPendingJump();
    };
    // runJump 通过 refs 读取最新 blocks/visibleFrom；只注册一次，避免重复监听。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 9) 分页展开（加载更早 / 恢复展开更早页）DOM 提交后补偿 scrollTop：
  //    新内容插在上方，把 scrollTop 增加相同高度差，原有内容视觉上停在原位。
  useLayoutEffect(() => {
    if (isVirtualRef.current) return;
    const anchor = anchorRef.current;
    if (!anchor) return;
    anchorRef.current = null;
    if (anchor.sessionKey !== sessionKey) return;
    const el = viewport.current;
    if (!el) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    const top = anchor.scrollTop + delta;
    if (Math.abs(el.scrollTop - top) > 0.5) {
      // 真实浏览器会按可滚范围钳制，随后从 DOM 读回真实值。
      el.scrollTop = top;
    }
    latestTopRef.current = el.scrollTop;
    scrollTopRef.current = el.scrollTop;
    if (restoreTargetRef.current !== null) {
      // 恢复流程自己会设置最终位置；这里只维持锚点，不覆盖保存的位置/底部状态。
      return;
    }
    recordScroll(sessionKey, el.scrollTop, visibleFrom);
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const bottom = distance <= FOLLOW_THRESHOLD_PX;
    atBottomRef.current = bottom;
    setAtBottom(bottom);
  }, [visibleFrom, sessionKey]);

  // 9b) 虚拟滚动布局 effect：每次提交后同步行高实测、应用滚动意图、维持贴底/锚点并收敛窗口。
  useLayoutEffect(() => {
    if (loading || !hasContent) return;
    const el = viewport.current;
    if (!el) return;

    if (!isVirtual) {
      if (wasVirtualRef.current) {
        // 虚拟 → 非虚拟（回退/截断到阈值以下）：按最近锚点把 DOM 滚到正确位置。
        wasVirtualRef.current = false;
        const remembered = liveAnchorRef.current;
        if (remembered && remembered.sessionKey === sessionKey) {
          if (remembered.anchor.atBottom) {
            el.scrollTop = el.scrollHeight;
          } else {
            const node = findBlockElement(el, remembered.anchor.blockId);
            if (node) {
              el.scrollTop = Math.max(
                0,
                measureBlockTop(node, el) - remembered.anchor.offset,
              );
            }
          }
          const actual = el.scrollTop;
          latestTopRef.current = actual;
          scrollTopRef.current = actual;
          recordScroll(sessionKey, actual, visibleFromRef.current);
          const bottom = el.scrollHeight - actual - el.clientHeight <= FOLLOW_THRESHOLD_PX;
          atBottomRef.current = bottom;
          setAtBottom(bottom);
        }
      }
      // 接近阈值时记录 DOM 锚点，供下一次提交跨入虚拟模式时衔接。
      if (blocksLenRef.current >= VIRTUAL_THRESHOLD - 8) {
        const domAnchor = captureDomAnchor(el);
        if (domAnchor) {
          liveAnchorRef.current = {
            sessionKey,
            anchor: { ...domAnchor, atBottom: atBottomRef.current },
          };
        }
      }
      return;
    }

    const enteringVirtual = !wasVirtualRef.current;
    wasVirtualRef.current = true;
    rowsTopRef.current = measureRowsTop(virtualRowsRef.current, el);

    // 内容收缩（截断/回滚/清空后重载）时浏览器会把 scrollTop 钳进新范围；jsdom / 旧值
    // 可能仍是越界值，这里主动钳制并标记，让窗口与贴底状态复位。
    let clampedToEnd = false;
    if (pendingScrollRef.current === null) {
      const maxTopNow = currentVirtualMaxTop(el);
      if (el.scrollTop > maxTopNow + 0.5) {
        el.scrollTop = maxTopNow;
        latestTopRef.current = el.scrollTop;
        scrollTopRef.current = el.scrollTop;
        clampedToEnd = true;
      }
    }

    // (a) 恢复意图：切会话/首次进入/加载完成时消费一次。锚点优先，其次像素，最后落底。
    if (needsRestoreRef.current) {
      needsRestoreRef.current = false;
      lastAppliedTopRef.current = null;
      const remembered = scrollAnchors.get(sessionKey);
      if (remembered && rowIndexForBlockId(remembered.blockId) >= 0) {
        pendingScrollRef.current = remembered.atBottom
          ? { kind: 'bottom', sessionKey }
          : {
              kind: 'anchor',
              sessionKey,
              blockId: remembered.blockId,
              offset: remembered.offset,
            };
      } else {
        const saved = scrollPositions.get(sessionKey);
        pendingScrollRef.current =
          saved === undefined
            ? { kind: 'bottom', sessionKey }
            : { kind: 'absolute', sessionKey, top: saved, keep: true };
      }
    } else if (
      enteringVirtual &&
      pendingScrollRef.current === null &&
      liveAnchorRef.current?.sessionKey === sessionKey
    ) {
      // 非虚拟 → 虚拟（流式增长跨过阈值）：用上一帧 DOM 锚点衔接。
      const anchored = liveAnchorRef.current.anchor;
      pendingScrollRef.current = anchored.atBottom
        ? { kind: 'bottom', sessionKey }
        : {
            kind: 'anchor',
            sessionKey,
            blockId: anchored.blockId,
            offset: anchored.offset,
          };
      lastAppliedTopRef.current = null;
    }

    // (b) 实测当前已挂载行（真实布局）；有变化则写回模型并触发下一轮同步。
    const items: { id: string; height: number }[] = [];
    for (const [id, rowEl] of rowElsRef.current) {
      if (!rowEl.isConnected) continue;
      const rect = rowEl.getBoundingClientRect();
      const height = rect.height || rowEl.offsetHeight;
      if (height > 0) items.push({ id, height });
    }
    if (items.length > 0 && applyMeasuredItems(items)) {
      setLayoutVersion((v) => v + 1);
    }

    // (c) 应用待处理的滚动意图。
    const pending = pendingScrollRef.current;
    let applied = false;
    let kept = false;
    if (pending && pending.sessionKey === sessionKey) {
      const status = applyVirtualPending(el, pending);
      if (status === 'applied') {
        pendingScrollRef.current = null;
        applied = true;
      } else {
        kept = true;
      }
    } else if (pending && pending.sessionKey !== sessionKey) {
      pendingScrollRef.current = null;
    }

    // (d) 无待处理意图且处于贴底态：把窗口钉在模型底部（新块/高度增长都保持贴底）。
    if (
      !applied &&
      !kept &&
      pendingScrollRef.current === null &&
      (atBottomRef.current || clampedToEnd)
    ) {
      const maxTop = currentVirtualMaxTop(el);
      if (Math.abs(el.scrollTop - maxTop) > 0.5) el.scrollTop = maxTop;
      const actual = el.scrollTop;
      latestTopRef.current = actual;
      scrollTopRef.current = actual;
      recordScroll(sessionKey, actual, visibleFromRef.current);
      rememberVirtualAnchor(el, true);
    } else if (!applied && !kept && pendingScrollRef.current === null) {
      // 阅读中：持续更新锚点（切会话/切模式恢复用）。内容收缩到不足一屏时也在这里
      // 复位贴底态（真实浏览器会因 scrollTop 被钳制触发 scroll；无布局环境不一定触发）。
      const actual = el.scrollTop;
      scrollTopRef.current = actual;
      const atEnd = currentVirtualAtBottom(el);
      if (atEnd !== atBottomRef.current) {
        atBottomRef.current = atEnd;
        setAtBottom(atEnd);
      }
      rememberVirtualAnchor(el, atEnd);
    }

    // (e) 位置变化后窗口可能已不同：必要时触发一次窗口重算（布局阶段，绘制前完成）。
    const range = currentVirtualRange(el, true);
    const rendered = renderedRangeRef.current;
    if (range.start !== rendered.start || range.end !== rendered.end) {
      setWindowTick((v) => v + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  // 9c) 卸载时释放虚拟行 ResizeObserver；清空行元素映射（重挂载后由回调重建）。
  useEffect(() => {
    return () => {
      rowObserverRef.current?.disconnect();
      rowObserverRef.current = null;
      rowElsRef.current.clear();
    };
  }, []);

  function scrollToBottom() {
    restoreTargetRef.current = null;
    cancelPendingJump();
    anchorRef.current = null;
    const el = viewport.current;
    if (isVirtualRef.current) {
      if (el) {
        pendingScrollRef.current = { kind: 'bottom', sessionKey: sessionKeyRef.current };
        const top = currentVirtualMaxTop(el);
        if (Math.abs(el.scrollTop - top) > 0.5) el.scrollTop = top;
        const actual = el.scrollTop;
        latestTopRef.current = actual;
        scrollTopRef.current = actual;
        lastAppliedTopRef.current = actual;
        recordScroll(sessionKey, actual, visibleFromRef.current);
        rememberVirtualAnchor(el, true);
        setActiveTurnIndex(computeActiveTurn());
        setLayoutVersion((v) => v + 1);
        setWindowTick((v) => v + 1);
      }
      pendingScrollRef.current = null;
      atBottomRef.current = true;
      setAtBottom(true);
      return;
    }
    pendingScrollRef.current = null;
    if (el) {
      el.scrollTop = el.scrollHeight;
      latestTopRef.current = el.scrollTop;
      scrollTopRef.current = el.scrollTop;
      recordScroll(sessionKey, el.scrollTop, visibleFrom);
      setActiveTurnIndex(computeActiveTurn());
    }
    atBottomRef.current = true;
    setAtBottom(true);
  }

  if (loading) {
    return <TimelineSkeleton />;
  }

  if (!hasContent) {
    return <EmptyState onPickPrompt={onPickPrompt} />;
  }

  // 虚拟窗口：渲染阶段按（待处理意图优先的）视口位置计算需挂载的行窗口。
  // 真正挂载的范围写入 renderedRangeRef，供 scroll/layout effect 判断是否需要重算。
  const virtualRows = isVirtual ? rowModel.rows : [];
  const virtualWindow = isVirtual
    ? currentVirtualRange(viewport.current, true)
    : { start: 0, end: virtualRows.length - 1 };
  if (isVirtual) renderedRangeRef.current = virtualWindow;
  const virtualWaitingHeightPx = waiting ? waitingHeightRef.current : 0;
  const virtualRowsHeight = isVirtual
    ? currentLayout().totalHeight + virtualWaitingHeightPx
    : 0;
  const virtualWindowRows = isVirtual
    ? virtualRows.slice(virtualWindow.start, virtualWindow.end + 1)
    : [];

  const renderBlock = (b: Block, index: number) => (
    <BlockView
      key={b.id}
      block={b}
      blockIndex={index}
      active={streaming && index === blocks.length - 1 && b.kind === 'thinking'}
      decisions={decisions}
      onDecide={handleDecide}
      onAnswer={handleAnswer}
      onRewind={handleRewind}
      readOnly={readOnly}
      onEditUser={editUserProp}
      onRegenerate={regenerateProp}
      onFork={forkProp}
      onOpenAttachment={openAttachmentProp}
      canEdit={canEdit}
      streaming={streaming}
      waiting={waiting}
    />
  );

  const renderGroup = (row: ToolGroupRow, expanded: boolean) => (
    <ToolGroupView row={row} expanded={expanded} onToggle={toggleGroup} />
  );

  return (
    <div className="mew-timeline-shell">
      <ScrollArea
        h="100%"
        viewportRef={viewport}
        viewportProps={{ 'data-testid': 'timeline-viewport' } as unknown as ComponentProps<'div'>}
        type="auto"
        className="mew-timeline"
      >
        <div className="mew-timeline-inner">
          {visibleFrom > 0 ? (
            <div className="mew-load-earlier">
              <button
                type="button"
                className="mew-load-earlier-btn"
                data-testid="timeline-load-earlier"
                onClick={handleLoadEarlier}
              >
                <ChevronUp size={13} strokeWidth={2.2} aria-hidden="true" />
                <span>加载更早的消息（还有 {visibleFrom} 条）</span>
              </button>
            </div>
          ) : null}
          {isVirtual ? (
            <div
              ref={virtualRowsRef}
              className="mew-timeline-virtual"
              data-testid="timeline-virtual"
              style={{ height: virtualRowsHeight }}
            >
              {virtualWindowRows.map((row, offset) => {
                const rowIndex = virtualWindow.start + offset;
                const group = isToolGroupRow(row);
                const rowId = row.id;
                const blockId = group ? row.blocks[0]!.id : row.id;
                const absoluteIndex = group
                  ? row.firstBlockIndex
                  : (rowModel.blockIndexByBlockId.get(row.id) ?? visibleFrom + rowIndex);
                const inGroup = !group && rowModel.groupOfBlockId.has(row.id);
                return (
                  <div
                    key={rowId}
                    ref={(node) => registerRow(rowId, node)}
                    className="mew-vrow"
                    data-vrow-id={rowId}
                    data-row-index={rowIndex}
                    data-block-id={blockId}
                    data-kind={row.kind}
                    data-in-group={inGroup ? 'true' : undefined}
                    style={{ top: currentLayout().offsetOf(rowIndex) }}
                  >
                    {/* 分隔线在用户块上方，与块同处 .mew-vrow：行高实测自动包含分隔线。 */}
                    {!group && row.id === forkBlockId && fork ? <ForkDivider fork={fork} /> : null}
                    {group
                      ? renderGroup(row, expandedGroups.has(row.id))
                      : renderBlock(row, absoluteIndex)}
                  </div>
                );
              })}
              {waiting ? (
                <div
                  ref={(node) => registerRow(WAITING_ROW_ID, node)}
                  className="mew-vrow mew-vrow-waiting"
                  data-vrow-id={WAITING_ROW_ID}
                  data-testid="timeline-waiting-row"
                  style={{ top: currentLayout().totalHeight }}
                >
                  <WaitingHint />
                </div>
              ) : null}
            </div>
          ) : (
            <Stack gap={0} style={{ gap: 0 }}>
              {rowModel.rows.map((row) => {
                if (isToolGroupRow(row)) {
                  return (
                    <div
                      key={row.id}
                      className="mew-row mew-tool-group-row"
                      data-kind="tool-group"
                    >
                      {renderGroup(row, expandedGroups.has(row.id))}
                    </div>
                  );
                }
                const blockIndex = rowModel.blockIndexByBlockId.get(row.id) ?? 0;
                const block = renderBlock(row, blockIndex);
                const inGroup = rowModel.groupOfBlockId.has(row.id);
                if (row.id !== forkBlockId || !fork) {
                  return (
                    <div
                      key={row.id}
                      className={inGroup ? 'mew-row mew-row-in-group' : 'mew-row'}
                      data-kind={row.kind}
                    >
                      {block}
                    </div>
                  );
                }
                return (
                  <div key={row.id} className="mew-row mew-fork-row" data-kind={row.kind}>
                    <ForkDivider fork={fork} />
                    {block}
                  </div>
                );
              })}
              {waiting ? <WaitingHint /> : null}
            </Stack>
          )}
        </div>
      </ScrollArea>
      {turns.length >= 2 ? (
        <nav
          className="mew-turn-outline"
          data-testid="turn-outline"
          aria-label="回合大纲"
          ref={outlineRef}
        >
          {turns.map((turn, index) => {
            const label = `跳到第 ${index + 1} 回合：${turn.text}`;
            return (
              <button
                key={`${turn.record}-${turn.blockIndex}`}
                type="button"
                className="mew-turn-dot"
                data-testid="turn-outline-dot"
                data-active={activeTurnIndex === index ? 'true' : 'false'}
                data-turn-index={index}
                aria-label={label}
                title={label}
                onClick={() => jumpToTurn(index)}
              />
            );
          })}
        </nav>
      ) : null}
      {!atBottom && (
        <button
          type="button"
          className="mew-scroll-bottom"
          data-testid="scroll-to-bottom"
          aria-label="回到底部"
          title="回到底部"
          onClick={scrollToBottom}
        >
          <ArrowDown size={13} strokeWidth={2.2} aria-hidden="true" />
          <span>回到底部</span>
        </button>
      )}
    </div>
  );
}

/** 加载骨架屏：历史回放完成前占位，避免闪出空态或上一个会话的旧 blocks。 */
function TimelineSkeleton() {
  return (
    <div className="mew-timeline-shell" data-testid="timeline-skeleton" aria-busy="true">
      <span className="mew-skeleton-note" role="status">
        正在加载会话…
      </span>
      <div className="mew-skeleton-list" aria-hidden="true">
        {[0, 1, 2, 3].map((row) => (
          <div className="mew-skeleton-row" key={row}>
            <span className="mew-skeleton-avatar" />
            <div className="mew-skeleton-lines">
              <span
                className="mew-skeleton-bar"
                style={{ width: row % 2 === 0 ? '72%' : '54%' }}
              />
              <span
                className="mew-skeleton-bar"
                style={{ width: row % 2 === 0 ? '88%' : '64%' }}
              />
              <span
                className="mew-skeleton-bar"
                style={{ width: row % 2 === 0 ? '46%' : '36%' }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 空态：产品说明 + 可点击示例 prompt + 上手提示（含 @ 引用）。 */
function EmptyState({ onPickPrompt }: { onPickPrompt?: (text: string) => void }) {
  return (
    <div className="mew-empty" data-testid="timeline-empty">
      <div className="mew-empty-mark">
        <MessageSquareText size={22} strokeWidth={1.8} />
      </div>
      <div className="mew-empty-title">还没有消息，发一句话开始</div>
      <p className="mew-empty-sub">
        描述你的任务，mewcode 会读取仓库、执行命令、修改文件，把每一步摊开给你看。
      </p>
      <div className="mew-empty-examples" data-testid="empty-examples">
        <div className="mew-empty-examples-title">试着这样问</div>
        <div className="mew-empty-examples-grid">
          {EXAMPLE_PROMPTS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="mew-empty-example"
              data-testid="empty-example"
              onClick={() => onPickPrompt?.(prompt)}
            >
              <span className="mew-empty-example-text">{prompt}</span>
              <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
      <div className="mew-empty-hints">
        <div className="mew-empty-hints-row">
          <Command size={13} strokeWidth={1.9} />
          <span>
            输入 <span className="mew-kbd">/</span> 查看可用命令
          </span>
        </div>
        <div className="mew-empty-hints-row">
          <AtSign size={13} strokeWidth={1.9} />
          <span>
            <span className="mew-kbd">@</span> 引用工作区文件
          </span>
        </div>
        <div className="mew-empty-hints-row">
          <Keyboard size={13} strokeWidth={1.9} />
          <span>
            <span className="mew-kbd">Enter</span> 发送，<span className="mew-kbd">Shift+Enter</span> 换行
          </span>
        </div>
        <div className="mew-empty-hints-row">
          <Terminal size={13} strokeWidth={1.9} />
          <span>
            <span className="mew-kbd">Ctrl+`</span> 开关终端面板
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * 「等待模型响应…」占位：发送到第一个思考/正文/工具事件之间可能静默几十秒
 * （服务商排队 / 大上下文首字慢），这段原先界面完全静止。带已等待秒数，
 * 让用户能区分"在等"和"卡死"。
 */
function WaitingHint() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="mew-waiting" data-testid="waiting-hint" role="status">
      <span className="mew-waiting-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span>
        等待模型响应…{seconds > 0 ? ` 已 ${seconds}s` : ''}
      </span>
    </div>
  );
}

/** 分叉分隔线：位于命中 forkRecord 的用户块上方，样式见 virtual-timeline.css。 */
function ForkDivider({ fork }: { fork: TimelineFork }) {
  const sourceTitle = fork.sourceTitle.trim();
  const label = sourceTitle ? `分叉自「${sourceTitle}」· 从此处继续` : '分叉自另一会话';
  return (
    <div className="mew-fork-divider" data-testid="fork-divider" role="separator" aria-label={label}>
      <span className="mew-fork-divider-label">{label}</span>
    </div>
  );
}

/** 行内渲染所需的 props（BlockView 与 renderBlockView 共用）。 */
type BlockViewProps = {
  block: Block;
  /** 该块在完整 blocks 中的绝对下标（分页后仍用于大纲/跳转定位）。 */
  blockIndex: number;
  active: boolean;
  decisions: Record<string, Decision>;
  onDecide: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  onAnswer: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  onRewind: (checkpoint: Checkpoint, mode: string) => void;
  readOnly: boolean;
  onEditUser?: (record: number, content: string) => void | Promise<void>;
  onRegenerate?: (record: number) => void | Promise<void>;
  onFork?: (record: number) => void;
  onOpenAttachment?: (id: string) => void;
  canEdit?: boolean;
  streaming: boolean;
  waiting: boolean;
};

/**
 * 行级 memo：流式追加/工具输出更新时 store 只替换变化的块（其余块保持引用），
 * 这里对未变化块直接跳过重渲染；父级回调已代理为稳定引用，decisions 只比较本块相关的 key。
 */
function areBlockViewPropsEqual(prev: BlockViewProps, next: BlockViewProps): boolean {
  if (prev.block !== next.block) return false;
  if (prev.blockIndex !== next.blockIndex) return false;
  if (prev.active !== next.active) return false;
  if (prev.readOnly !== next.readOnly) return false;
  if (prev.canEdit !== next.canEdit) return false;
  if (
    prev.onDecide !== next.onDecide ||
    prev.onAnswer !== next.onAnswer ||
    prev.onRewind !== next.onRewind ||
    prev.onEditUser !== next.onEditUser ||
    prev.onRegenerate !== next.onRegenerate ||
    prev.onFork !== next.onFork ||
    prev.onOpenAttachment !== next.onOpenAttachment
  ) {
    return false;
  }
  switch (next.block.kind) {
    case 'user':
      // 执行中隐藏操作入口并退出编辑态：busy 变化时用户块必须重渲染。
      return (prev.streaming || prev.waiting) === (next.streaming || next.waiting);
    case 'permission': {
      const permissionId = next.block.permission?.id;
      if (permissionId === undefined) return true;
      return prev.decisions[permissionId] === next.decisions[permissionId];
    }
    case 'question': {
      const askId = next.block.askId ?? '';
      return (prev.decisions[askId] !== undefined) === (next.decisions[askId] !== undefined);
    }
    default:
      return true;
  }
}

const BlockView = memo(function BlockView(props: BlockViewProps) {
  const { block } = props;
  return (
    <Box
      data-testid="timeline-block"
      // 搜索跳转按块序号定位 DOM：别依赖 ScrollArea 内部层级，认这个属性就行。
      data-record={typeof block.record === 'number' ? block.record : undefined}
      data-block-id={block.id}
      data-kind={block.kind}
      data-block-index={props.blockIndex}
    >
      {renderBlockView(props)}
    </Box>
  );
}, areBlockViewPropsEqual);

/**
 * 工具汇总行 memo：buildTimelineRowModel 每次都会新建组行对象，但成员块引用与聚合结果
 * 未变时（流式追加到别处）跳过重渲染。
 */
const ToolGroupView = memo(
  function ToolGroupView({
    row,
    expanded,
    onToggle,
  }: {
    row: ToolGroupRow;
    expanded: boolean;
    onToggle: (groupId: string) => void;
  }) {
    return (
      <div
        className="mew-tool-group"
        data-testid="tool-group"
        data-expanded={expanded ? 'true' : 'false'}
        data-failed={row.failed ? 'true' : 'false'}
      >
        <button
          type="button"
          className="mew-tool-group-toggle"
          data-testid="tool-group-toggle"
          aria-expanded={expanded}
          title={expanded ? '收起工具明细' : '展开工具明细'}
          onClick={() => onToggle(row.id)}
        >
          <span
            className={row.failed ? 'mew-tool-group-dot is-failed' : 'mew-tool-group-dot'}
            aria-hidden="true"
          />
          <span className="mew-tool-group-label">{groupRowLabel(row)}</span>
          <span className="mew-tool-group-meta">
            {formatGroupElapsed(row.elapsedSeconds)
              ? `用时 ${formatGroupElapsed(row.elapsedSeconds)} · `
              : ''}
            {groupToolNames(row)}
          </span>
          <ChevronRight size={13} className="mew-tool-group-chevron" aria-hidden="true" />
        </button>
      </div>
    );
  },
  (prev, next) => {
    if (prev.expanded !== next.expanded || prev.onToggle !== next.onToggle) return false;
    const a = prev.row;
    const b = next.row;
    return (
      a.id === b.id &&
      a.failed === b.failed &&
      a.elapsedSeconds === b.elapsedSeconds &&
      a.blocks.length === b.blocks.length &&
      a.blocks.every((block, index) => block === b.blocks[index])
    );
  },
);

function renderBlockView(props: BlockViewProps) {
  const { block } = props;
  switch (block.kind) {
    case 'user':
      return (
        <UserMessage
          text={block.text}
          images={block.images}
          files={block.files}
          ts={block.ts}
          record={typeof block.record === 'number' ? block.record : undefined}
          readOnly={props.readOnly}
          canEdit={props.canEdit}
          busy={props.streaming || props.waiting}
          onEditUser={props.onEditUser}
          onRegenerate={props.onRegenerate}
          onFork={props.onFork}
          onOpenAttachment={props.onOpenAttachment}
        />
      );
    case 'assistant':
      return <AssistantMessage text={block.text ?? ''} ts={block.ts} />;
    case 'thinking':
      return <ThinkingBlock text={block.text ?? ''} active={props.active} />;
    case 'tool':
      return <ToolCard block={block} />;
    case 'permission': {
      const permission = block.permission;
      if (!permission) return null;
      // 会话层 decisions（旧会话/兜底）优先；重启后没有 decisions 时用块内回放结算结论。
      const decision = props.decisions[permission.id] ?? permission.decision;
      // 拒绝反馈只在拒绝态透传：旧会话只有 decisions 时没有块内 feedback，自然不显示。
      const feedback = decision === 'deny' ? permission.feedback : undefined;
      return (
        <ApprovalCard
          // 事件里可能带 patternPreview（后端新字段），Block 类型暂未声明，这里透传给审批卡。
          permission={permission as NonNullable<Block['permission']> & { patternPreview?: string }}
          decision={decision}
          feedback={feedback}
          onDecide={props.onDecide}
          readOnly={props.readOnly}
        />
      );
    }
    case 'question': {
      const askId = block.askId ?? '';
      // 旧会话/兜底看 decisions；回放或实时 settled 帧则直接看块内 answers。
      const settled =
        (askId ? props.decisions[askId] !== undefined : false) || block.answers !== undefined;
      return (
        <QuestionCard
          id={askId}
          questions={block.questions ?? []}
          settled={settled}
          answers={block.answers}
          onAnswer={props.onAnswer}
          readOnly={props.readOnly}
        />
      );
    }
    case 'checkpoint': {
      const checkpoint = block.checkpoint;
      if (!checkpoint) return null;
      return (
        <CheckpointMarker
          checkpoint={checkpoint}
          onRewind={(mode) => props.onRewind(checkpoint, mode)}
          disabled={props.readOnly}
        />
      );
    }
    case 'error':
      return (
        <div className="mew-msg-error">
          <AlertTriangle size={15} strokeWidth={1.9} aria-hidden="true" />
          <span className="mew-msg-error-text" role="alert">
            {block.text}
          </span>
          <CopyButton
            text={block.text ?? ''}
            testId="copy-error"
            label="复制错误信息"
            feedbackTestId="copy-error-feedback"
          />
        </div>
      );
    case 'compact':
      return (
        <div className="mew-meta-row">
          <span>
            {block.compact
              ? `上下文已压缩 · 保留 ${block.compact.keepCount} 条 · 摘要 ${block.compact.summaryChars} 字`
              : block.text}
          </span>
        </div>
      );
    case 'retry':
      return (
        <div className="mew-meta-row" data-tone="warning">
          <span>
            {block.retry?.reason || '重试'}（{block.retry?.waitMs ?? 0}ms 后）
          </span>
        </div>
      );
    case 'system':
      return (
        <div className="mew-meta-row">
          <span>{block.text}</span>
        </div>
      );
    default:
      return null;
  }
}

/** 消息元信息行：角色 + 本地时间（缺失则不显示）+ 可选操作（复制）。 */
function MessageMeta({
  role,
  time,
  align = 'start',
  children,
}: {
  role: string;
  time: string | null;
  align?: 'start' | 'end';
  children?: ReactNode;
}) {
  return (
    <div className={`mew-msg-meta mew-msg-meta-${align}`}>
      <span className="mew-msg-role">{role}</span>
      {time ? (
        <time className="mew-msg-time" data-testid="message-time" dateTime={time}>
          {time}
        </time>
      ) : null}
      {children}
    </div>
  );
}

/** 助手消息：元信息行（mewcode + 时间 + 复制）+ Markdown 正文（复制原始 markdown）。 */
function AssistantMessage({ text, ts }: { text: string; ts?: number }) {
  const time = formatClockTime(ts);
  return (
    <div className="mew-assistant">
      <MessageMeta role="mewcode" time={time}>
        {text ? <CopyButton text={text} testId="copy-message" label="复制消息" /> : null}
      </MessageMeta>
      <Markdown text={text} />
    </div>
  );
}

/**
 * 用户消息：可选文字 + 图片缩略图网格 + 通用文件卡片（纯图片/纯文件消息不出空气泡）。
 * 点击图片进入轻量预览层：Esc / 点击遮罩关闭，多图时可左右切换；文件卡片不提供预览。
 * 带 record 且父级提供回调时支持行内编辑并重发 / 重新生成：
 * 观察窗等只读态显示为禁用并带 title 说明，本轮执行中隐藏入口并退出编辑态。
 */
function UserMessage({
  text,
  images,
  files,
  ts,
  record,
  readOnly = false,
  canEdit,
  busy = false,
  onEditUser,
  onRegenerate,
  onFork,
  onOpenAttachment,
}: {
  text?: string;
  images?: UserImage[];
  files?: UserFile[];
  ts?: number;
  /** 历史记录下标：有 record 的用户消息才可编辑/重新生成/分叉。 */
  record?: number;
  readOnly?: boolean;
  canEdit?: boolean;
  /** 本轮正在执行（streaming/waiting）：隐藏操作入口并退出编辑态。 */
  busy?: boolean;
  onEditUser?: (record: number, content: string) => void | Promise<void>;
  onRegenerate?: (record: number) => void | Promise<void>;
  onFork?: (record: number) => void;
  /** 点击文件卡片预览附件；缺省时按钮禁用（保持旧调用不出现可点但无反应的入口）。 */
  onOpenAttachment?: (id: string) => void;
}) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text ?? '');
  const [saving, setSaving] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editRecordRef = useRef(record);
  const imageList = images ?? [];
  const count = imageList.length;
  const fileList = files ?? [];
  const fileCount = fileList.length;
  const activeIndex =
    lightboxIndex !== null && lightboxIndex >= 0 && lightboxIndex < count ? lightboxIndex : null;
  const activeImage = activeIndex !== null ? imageList[activeIndex] : undefined;
  const time = formatClockTime(ts);
  /** 观察窗/只读或父级显式 canEdit=false 时显示为禁用，并用 title 说明原因。 */
  const actionsEnabled = (canEdit ?? true) && !readOnly && !busy;
  /**
   * 分叉入口仅在提供 onFork 且允许编辑时显示（canEdit 缺省按可用处理）；
   * 只读/执行中/父级显式禁用不渲染，避免出现不可用按钮。
   */
  const showFork =
    typeof onFork === 'function' &&
    typeof record === 'number' &&
    (canEdit ?? true) &&
    !readOnly &&
    !busy;
  /** 执行中不展示操作入口；回调缺失时也不展示（保持旧调用/旧测试干净）。 */
  const showActions =
    typeof record === 'number' &&
    !busy &&
    (onEditUser !== undefined || onRegenerate !== undefined || showFork);
  const editDisabledTitle = readOnly ? '观察窗只读，不能编辑消息' : '当前状态不能编辑消息';
  const regenDisabledTitle = readOnly ? '观察窗只读，不能重新生成' : '当前状态不能重新生成';
  const showMeta = Boolean(time || text || showActions || editing);

  useEffect(() => {
    if (activeIndex === null) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setLightboxIndex(null);
      } else if (event.key === 'ArrowRight' && count > 1) {
        event.preventDefault();
        setLightboxIndex((current) => (current === null ? null : (current + 1) % count));
      } else if (event.key === 'ArrowLeft' && count > 1) {
        event.preventDefault();
        setLightboxIndex((current) =>
          current === null ? null : (current - 1 + count) % count,
        );
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, count]);

  // 本轮开始执行 / 进入只读：退出编辑态（成功时父级会以 replay 覆盖块内容）。
  useEffect(() => {
    if (busy || readOnly) setEditing(false);
  }, [busy, readOnly]);

  // 块被截断/替换导致 record 变化：退出编辑态并丢弃草稿。
  useEffect(() => {
    if (editRecordRef.current === record) return;
    editRecordRef.current = record;
    setEditing(false);
    setSaving(false);
    setDraft(text ?? '');
  }, [record, text]);

  // 进入编辑态时聚焦文本框并把光标放到末尾。
  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {
      /* 某些环境（disabled/隐藏）不支持 setSelectionRange，忽略 */
    }
  }, [editing]);

  function startEdit() {
    if (typeof record !== 'number' || busy || readOnly) return;
    setDraft(text ?? '');
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setSaving(false);
    setDraft(text ?? '');
  }

  function submitEdit() {
    if (typeof record !== 'number' || saving || busy || readOnly) return;
    const blank = draft.trim().length === 0;
    if (blank && count === 0 && fileCount === 0) return;
    const content = blank ? '' : draft;
    const result = onEditUser?.(record, content);
    if (result && typeof (result as Promise<void>).then === 'function') {
      setSaving(true);
      void Promise.resolve(result).then(
        () => setSaving(false),
        () => setSaving(false),
      );
    }
  }

  function handleEditKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    // 中文输入法组词时的回车不触发保存（isComposing / keyCode 229）。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelEdit();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submitEdit();
    }
  }

  function handleRegenerate() {
    if (typeof record !== 'number' || !onRegenerate) return;
    const result = onRegenerate(record);
    if (result && typeof (result as Promise<void>).then === 'function') {
      void Promise.resolve(result).catch(() => undefined);
    }
  }

  function handleFork() {
    if (typeof record !== 'number' || !onFork) return;
    onFork(record);
  }

  const saveDisabled = (draft.trim().length === 0 && count === 0 && fileCount === 0) || saving;

  return (
    <div className="mew-msg-user">
      {showMeta ? (
        <MessageMeta role="你" time={time} align="end">
          {text && !editing ? (
            <CopyButton text={text} testId="copy-message" label="复制消息" />
          ) : null}
          {showActions && !editing ? (
            <span className="mew-msg-actions" data-testid="user-actions">
              {onEditUser ? (
                <button
                  type="button"
                  className="mew-msg-action"
                  data-testid="user-edit"
                  aria-label="编辑消息"
                  title={actionsEnabled ? '编辑消息并重新发送' : editDisabledTitle}
                  disabled={!actionsEnabled || saving}
                  onClick={startEdit}
                >
                  <Pencil size={12} strokeWidth={1.9} aria-hidden="true" />
                  <span>编辑</span>
                </button>
              ) : null}
              {onRegenerate ? (
                <button
                  type="button"
                  className="mew-msg-action"
                  data-testid="user-regenerate"
                  aria-label="重新生成回复"
                  title={actionsEnabled ? '重新生成这条回复' : regenDisabledTitle}
                  disabled={!actionsEnabled || saving}
                  onClick={handleRegenerate}
                >
                  <RefreshCw size={12} strokeWidth={1.9} aria-hidden="true" />
                  <span>重新生成</span>
                </button>
              ) : null}
              {showFork ? (
                <button
                  type="button"
                  className="mew-msg-action"
                  data-testid="user-action-fork"
                  aria-label="从此消息分叉出新会话"
                  title="从此消息分叉出新会话"
                  onClick={handleFork}
                >
                  <GitFork size={12} strokeWidth={1.9} aria-hidden="true" />
                  <span>分叉</span>
                </button>
              ) : null}
            </span>
          ) : null}
        </MessageMeta>
      ) : null}
      {count > 0 && (
        <div
          className="mew-user-images"
          data-testid="timeline-user-images"
          data-count={count}
          data-layout={count === 1 ? 'single' : 'grid'}
        >
          {imageList.map((image, index) => (
            <button
              key={`${index}-${image.media_type}`}
              type="button"
              className="mew-user-image-btn"
              data-testid="timeline-user-image"
              aria-label={`查看图片 ${index + 1}（共 ${count} 张）`}
              onClick={() => setLightboxIndex(index)}
            >
              <img
                className="mew-user-image"
                src={imageDataUrl(image)}
                alt={`用户发送的图片 ${index + 1}`}
                loading="lazy"
                draggable={false}
              />
            </button>
          ))}
        </div>
      )}
      {fileCount > 0 && (
        <div className="mew-user-files" data-testid="timeline-user-files" data-count={fileCount}>
          {fileList.map((file, index) => (
            <div
              key={`${index}-${file.id}`}
              className="mew-user-file"
              data-testid="timeline-user-file"
              data-media-type={file.media_type}
            >
              {/* 整张卡片是按钮：点击打开 FileViewer 预览（文本/图片/二进制提示）；旧 testid 仍保留在外层。 */}
              <button
                type="button"
                className="mew-user-file-btn"
                data-testid="timeline-user-file-open"
                aria-label={`预览文件 ${file.name}`}
                title={`预览 ${file.name}`}
                disabled={!onOpenAttachment}
                onClick={() => onOpenAttachment?.(file.id)}
              >
                <span className="mew-user-file-icon" aria-hidden="true">
                  <FileText size={15} strokeWidth={1.8} />
                </span>
                <span className="mew-user-file-body">
                  <span
                    className="mew-user-file-name"
                    data-testid="timeline-user-file-name"
                    title={file.name}
                  >
                    {file.name}
                  </span>
                  <span className="mew-user-file-meta" data-testid="timeline-user-file-meta">
                    {fileMediaLabel(file.media_type, file.name)} · {formatFileSize(file.size)}
                  </span>
                </span>
              </button>
            </div>
          ))}
        </div>
      )}
      {editing ? (
        <div className="mew-msg-edit" data-testid="user-edit-form">
          <textarea
            ref={textareaRef}
            className="mew-msg-edit-input"
            data-testid="user-edit-input"
            aria-label="编辑消息内容"
            value={draft}
            rows={Math.min(10, Math.max(2, draft.split('\n').length))}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleEditKeyDown}
          />
          {count > 0 || fileCount > 0 ? (
            <div className="mew-msg-edit-note" data-testid="user-edit-images-note">
              {count > 0 && fileCount > 0
                ? '图片与附件将随消息保留'
                : count > 0
                  ? '图片将随消息保留'
                  : '文件将随消息保留'}
            </div>
          ) : null}
          <div className="mew-msg-edit-actions">
            <button
              type="button"
              className="mew-msg-edit-cancel"
              data-testid="user-edit-cancel"
              disabled={saving}
              onClick={cancelEdit}
            >
              取消
            </button>
            <button
              type="button"
              className="mew-msg-edit-save"
              data-testid="user-edit-save"
              disabled={saveDisabled}
              onClick={submitEdit}
            >
              保存并重发
            </button>
          </div>
        </div>
      ) : text ? (
        <div className="mew-bubble-user">{text}</div>
      ) : null}
      {activeImage && activeIndex !== null &&
        createPortal(
          <div
            className="mew-image-lightbox"
            data-testid="image-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label="图片预览"
            onClick={() => setLightboxIndex(null)}
          >
            <button
              type="button"
              className="mew-image-lightbox-close"
              aria-label="关闭图片预览"
              onClick={(event) => {
                event.stopPropagation();
                setLightboxIndex(null);
              }}
            >
              <X size={18} strokeWidth={2} />
            </button>
            <img
              className="mew-image-lightbox-img"
              src={imageDataUrl(activeImage)}
              alt={`用户发送的图片 ${activeIndex + 1}`}
              onClick={(event) => event.stopPropagation()}
            />
            {count > 1 && (
              <div
                className="mew-image-lightbox-nav"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  className="mew-image-lightbox-step"
                  aria-label="上一张"
                  onClick={() =>
                    setLightboxIndex((current) =>
                      current === null ? null : (current - 1 + count) % count,
                    )
                  }
                >
                  上一张
                </button>
                <span className="mew-image-lightbox-count">
                  {activeIndex + 1} / {count}
                </span>
                <button
                  type="button"
                  className="mew-image-lightbox-step"
                  aria-label="下一张"
                  onClick={() =>
                    setLightboxIndex((current) => (current === null ? null : (current + 1) % count))
                  }
                >
                  下一张
                </button>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** 复制按钮：默认悬停/聚焦显示，点击后短暂显示「已复制」（aria-live 播报）。 */
function CopyButton({
  text,
  testId,
  label,
  feedbackTestId = 'copy-feedback',
}: {
  text: string;
  testId: string;
  label: string;
  feedbackTestId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  async function handleCopy() {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, COPY_FEEDBACK_MS);
  }

  return (
    <span className={`mew-copy${copied ? ' is-copied' : ''}`}>
      <button
        type="button"
        className="mew-copy-btn"
        data-testid={testId}
        aria-label={label}
        title={label}
        onClick={(event) => {
          event.stopPropagation();
          void handleCopy();
        }}
      >
        {copied ? (
          <Check size={12} strokeWidth={2.2} aria-hidden="true" />
        ) : (
          <Copy size={12} strokeWidth={1.9} aria-hidden="true" />
        )}
      </button>
      <span
        className="mew-copy-status"
        data-testid={feedbackTestId}
        aria-live="polite"
        aria-atomic="true"
      >
        {copied ? '已复制' : null}
      </span>
    </span>
  );
}

function ThinkingBlock({ text, active = false }: { text: string; active?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mew-thinking">
      <button
        type="button"
        className="mew-thinking-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg
          className="mew-thinking-icon"
          data-active={active ? 'true' : 'false'}
          data-testid="thinking-icon"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <ellipse
            cx="12"
            cy="12"
            rx="10"
            ry="4.3"
            stroke="currentColor"
            strokeWidth="1.4"
            opacity="0.5"
            transform="rotate(28 12 12)"
          />
          <ellipse
            cx="12"
            cy="12"
            rx="10"
            ry="4.3"
            stroke="currentColor"
            strokeWidth="1.4"
            opacity="0.8"
            transform="rotate(-28 12 12)"
          />
          <circle className="mew-thinking-core" cx="12" cy="12" r="2.6" fill="currentColor" />
          <circle className="mew-thinking-electron" cx="19.2" cy="6.6" r="1.6" fill="currentColor" />
        </svg>
        <span>思考</span>
        <ChevronRight
          size={13}
          strokeWidth={2}
          style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform .15s ease' }}
        />
      </button>
      {open && (
        <div className="mew-thinking-body" data-testid="thinking-content">
          {text}
        </div>
      )}
    </div>
  );
}
