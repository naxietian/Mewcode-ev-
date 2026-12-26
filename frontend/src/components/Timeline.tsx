import {
  useEffect,
  useLayoutEffect,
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
import { ApprovalCard } from './ApprovalCard';
import { QuestionCard, type Answer } from './QuestionCard';
import { CheckpointMarker } from './CheckpointMarker';
import { TIMELINE_JUMP_EVENT, type TimelineJumpDetail } from '../lib/timelineJump';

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
}

/** 距底部多少像素内仍视为「在底部」：流式输出时自动跟随。 */
const FOLLOW_THRESHOLD_PX = 48;
/** 历史分页：每次只渲染尾部 N 条；点「加载更早」/跳转时按页向前展开。 */
export const HISTORY_PAGE_SIZE = 30;
/** 跳到某块时让目标停在视口顶部下方约 80px，既保留上下文又落在 active 判定阈值内。 */
const JUMP_OFFSET_PX = 80;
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

/** 时间线：块按到达顺序渲染；思考块默认折叠；在底部时自动跟随流式输出。 */
export function Timeline({
  blocks,
  decisions = {},
  onDecide = () => undefined,
  onAnswer = () => undefined,
  onRewind = () => undefined,
  readOnly = false,
  waiting = false,
  streaming = false,
  onPickPrompt,
  loading = false,
  sessionId,
  onEditUser,
  onRegenerate,
  canEdit,
}: TimelineProps) {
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
    const threshold = el.scrollTop + Math.max(120, el.clientHeight * 0.35);
    const atViewportBottom =
      el.scrollHeight > el.clientHeight &&
      el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
    if (atViewportBottom) return rendered[rendered.length - 1]!.index;
    let chosen = -1;
    for (const item of rendered) {
      if (item.top <= threshold) chosen = item.index;
    }
    return chosen >= 0 ? chosen : rendered[0]!.index;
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
    anchorRef.current = {
      sessionKey: sessionKeyRef.current,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
    };
    const next = Math.max(0, visibleFromRef.current - HISTORY_PAGE_SIZE);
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
      const clamped = Math.min(Math.max(0, prev.from), Math.max(0, blocks.length - 1));
      return clamped === prev.from ? prev : { epoch: prev.epoch, from: clamped };
    });
  }, [blocks.length, pageEpoch]);

  // 0c) 记录当前会话实际展示的已加载范围；加载骨架屏/空列表不写入，避免用旧 blocks 夹错范围。
  useLayoutEffect(() => {
    if (loading || sessionKey === '' || blocks.length === 0) return;
    loadedRanges.set(sessionKey, visibleFrom);
  }, [loading, sessionKey, blocks.length, visibleFrom]);

  // 1) 切换会话：记录离开会话的滚动位置，标记新会话需要恢复一次。
  useEffect(() => {
    if (keyRef.current === sessionKey) return;
    const oldKey = keyRef.current;
    const oldTop = viewport.current ? viewport.current.scrollTop : latestTopRef.current;
    const oldFrom = oldKey === '' ? undefined : loadedRanges.get(oldKey);
    if (oldFrom !== undefined) recordScroll(oldKey, oldTop, oldFrom);
    else scrollPositions.set(oldKey, oldTop);
    keyRef.current = sessionKey;
    latestTopRef.current = 0;
    restoreTargetRef.current = null;
    anchorRef.current = null;
    cancelPendingJump();
    lastJumpTurnRef.current = null;
    needsRestoreRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
  }, [sessionKey]);

  // 2) 进入加载态或回到空态：下次内容就绪时重新恢复一次（rewind/重载同一会话也能回到原位置）。
  useEffect(() => {
    if (loading || !hasContent) {
      needsRestoreRef.current = true;
      restoreTargetRef.current = null;
      anchorRef.current = null;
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
    const update = () => {
      const top = el.scrollTop;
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
      const distance = el.scrollHeight - top - el.clientHeight;
      const bottom = distance <= FOLLOW_THRESHOLD_PX;
      atBottomRef.current = bottom;
      setAtBottom(bottom);
    };
    el.addEventListener('scroll', update, { passive: true });
    return () => {
      el.removeEventListener('scroll', update);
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

  function scrollToBottom() {
    restoreTargetRef.current = null;
    cancelPendingJump();
    anchorRef.current = null;
    const el = viewport.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      latestTopRef.current = el.scrollTop;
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
          <Stack gap={0} style={{ gap: 14 }}>
            {blocks.slice(visibleFrom).map((b, offset) => {
              const index = visibleFrom + offset;
              return (
                <BlockView
                  key={b.id}
                  block={b}
                  blockIndex={index}
                  active={streaming && index === blocks.length - 1 && b.kind === 'thinking'}
                  decisions={decisions}
                  onDecide={onDecide}
                  onAnswer={onAnswer}
                  onRewind={onRewind}
                  readOnly={readOnly}
                  onEditUser={onEditUser}
                  onRegenerate={onRegenerate}
                  canEdit={canEdit}
                  streaming={streaming}
                  waiting={waiting}
                />
              );
            })}
            {waiting ? <WaitingHint /> : null}
          </Stack>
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

function BlockView(props: {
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
  canEdit?: boolean;
  streaming: boolean;
  waiting: boolean;
}) {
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
}

function renderBlockView(props: {
  block: Block;
  active: boolean;
  decisions: Record<string, Decision>;
  onDecide: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  onAnswer: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  onRewind: (checkpoint: Checkpoint, mode: string) => void;
  readOnly: boolean;
  onEditUser?: (record: number, content: string) => void | Promise<void>;
  onRegenerate?: (record: number) => void | Promise<void>;
  canEdit?: boolean;
  streaming: boolean;
  waiting: boolean;
}) {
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
}: {
  text?: string;
  images?: UserImage[];
  files?: UserFile[];
  ts?: number;
  /** 历史记录下标：有 record 的用户消息才可编辑/重新生成。 */
  record?: number;
  readOnly?: boolean;
  canEdit?: boolean;
  /** 本轮正在执行（streaming/waiting）：隐藏操作入口并退出编辑态。 */
  busy?: boolean;
  onEditUser?: (record: number, content: string) => void | Promise<void>;
  onRegenerate?: (record: number) => void | Promise<void>;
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
  /** 执行中不展示操作入口；回调缺失时也不展示（保持旧调用/旧测试干净）。 */
  const showActions =
    typeof record === 'number' && !busy && (onEditUser !== undefined || onRegenerate !== undefined);
  /** 观察窗/只读或父级显式 canEdit=false 时显示为禁用，并用 title 说明原因。 */
  const actionsEnabled = (canEdit ?? true) && !readOnly && !busy;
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
