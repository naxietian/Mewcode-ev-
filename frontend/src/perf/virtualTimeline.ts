/**
 * 长会话虚拟滚动核心模型（零依赖、纯计算，便于单测）。
 *
 * 设计：
 * - 只有「完整 blocks 数量 >= VIRTUAL_THRESHOLD」时才启用窗口化；短会话仍走原来的全量渲染。
 * - 行高 = 估算值（按块类型/文本长度）或 ResizeObserver / 布局实测值；行高包含行间距
 *   `VIRTUAL_GAP_PX`（行的 padding-bottom），因此所有行 top 可直接用前缀和。
 * - 每行用绝对定位 + `top = prefix[i]`，容器高度 = 总高度；窗口只挂载视口附近 ±overscan 行。
 * - 估算只影响尚未挂载的行；一旦挂载，实测高度写回模型并重建前缀和。行高变化时由
 *   Timeline 的布局效果按「视口顶部锚点」补偿 scrollTop（见 Timeline.tsx 虚拟布局 effect）。
 */
import type { TimelineRow } from '../components/toolGrouping';

/** 启用窗口化的块数阈值（完整 blocks 数；短会话保持现有全量渲染）。 */
export const VIRTUAL_THRESHOLD = 120;
/** 行间距：与原先 Stack gap 14 对齐；作为行容器 padding-bottom 计入行高。 */
export const VIRTUAL_GAP_PX = 14;
/** 视口上下各多挂载的行数（overscan）：兼顾快速滚动不白屏与 DOM 行数受控。 */
export const VIRTUAL_OVERSCAN_ROWS = 6;
/** 无布局环境（jsdom / 视口尚未测量）下用于计算窗口的兜底视口高度。 */
export const VIRTUAL_FALLBACK_VIEWPORT_PX = 800;
/** `.mew-timeline-inner` 的 padding-bottom（用于模型总高度 / 底部判定）。 */
export const VIRTUAL_BOTTOM_PADDING_PX = 20;
/** 等待提示行（WaitingHint）的估算高度；挂载后由 ResizeObserver 实测修正。 */
export const WAITING_HINT_ESTIMATE_PX = 60;
/** 等待提示行在行元素映射里的保留 id（不是真实 Block id）。 */
export const WAITING_ROW_ID = '__timeline_waiting__';
/** 行高的上下限保护（异常测量值不破坏前缀和）。 */
export const VIRTUAL_MIN_ROW_PX = 24;
export const VIRTUAL_MAX_ROW_PX = 20_000;

/** 按块类型与文本量估算行高（含行间距）。估算只影响首屏与未挂载区域。 */
export function estimateRowHeight(block: TimelineRow): number {
  const text = block.kind === 'tool-group' ? '' : (block.text ?? '');
  const lines = Math.min(40, Math.max(1, Math.ceil(text.length / 44)));
  let height: number;
  switch (block.kind) {
    case 'user': {
      const imageCount = block.images?.length ?? 0;
      const fileCount = block.files?.length ?? 0;
      const media =
        imageCount > 0 ? Math.ceil(imageCount / 3) * 96 + 8 : 0;
      height = 50 + Math.min(lines, 30) * 22 + media + (fileCount > 0 ? fileCount * 42 : 0);
      break;
    }
    case 'assistant':
      height = 62 + Math.min(lines, 40) * 22;
      break;
    case 'thinking':
      height = 42;
      break;
    case 'tool':
      height = 64 + (block.output ? 36 : 0);
      break;
    case 'tool-group':
      height = 30;
      break;
    case 'permission':
      height = 132;
      break;
    case 'question':
      height = 150;
      break;
    case 'error':
      height = 54;
      break;
    case 'compact':
    case 'retry':
    case 'system':
      height = 36;
      break;
    case 'checkpoint':
      height = 44;
      break;
    default:
      height = 64;
  }
  return Math.max(VIRTUAL_MIN_ROW_PX, Math.min(VIRTUAL_MAX_ROW_PX, height + VIRTUAL_GAP_PX));
}

/**
 * 行内容是否等价：rowModel 每次重建都会创建新的行包装对象，但块引用与组内容不变时
 * 估算高度与渲染结果完全相同，可据此定位「首个变化行」做增量前缀和重建。
 */
function sameRowContent(previous: TimelineRow, next: TimelineRow): boolean {
  if (previous === next) return true;
  if (previous.id !== next.id || previous.kind !== next.kind) return false;
  if (previous.kind === 'tool-group') {
    if (next.kind !== 'tool-group') return false;
    if (previous.failed !== next.failed || previous.elapsedSeconds !== next.elapsedSeconds) {
      return false;
    }
    if (previous.blocks.length !== next.blocks.length) return false;
    for (let i = 0; i < previous.blocks.length; i += 1) {
      if (previous.blocks[i] !== next.blocks[i]) return false;
    }
    return true;
  }
  // 非组行：只有块引用变化才视为内容变化（reducer 对未变块保持引用稳定）。
  return previous === next;
}

/** 行内附加高度表（fork 分隔线等）的稳定签名，用于判断 extras 是否变化。 */
function extrasKeyOf(extras: ReadonlyMap<string, number> | null): string {
  if (!extras) return '';
  return [...extras.entries()]
    .map(([id, height]) => `${id}:${height}`)
    .sort()
    .join('|');
}

/** extras 变化影响到的首个行下标；没有影响时返回 -1。 */
function firstExtrasChangeIndex(
  previous: ReadonlyMap<string, number> | null,
  next: ReadonlyMap<string, number> | null,
  indexById: ReadonlyMap<string, number>,
  limit: number,
): number {
  let first = -1;
  const consider = (id: string): void => {
    const index = indexById.get(id);
    if (index === undefined || index >= limit) return;
    if (first === -1 || index < first) first = index;
  };
  if (previous) {
    for (const [id, height] of previous) {
      if (next?.get(id) !== height) consider(id);
    }
  }
  if (next) {
    for (const [id, height] of next) {
      if (previous?.get(id) !== height) consider(id);
    }
  }
  return first;
}

/**
 * 虚拟行布局：维护「当前已渲染行（blocks.slice(visibleFrom)）」的估算/实测高度与前缀和。
 * 高度缓存按 block.id 保存：翻页/切回会话时已实测的行无需重新测量；行被移出渲染范围时回收。
 */
export class VirtualLayout {
  private rows: TimelineRow[] = [];
  private rowIds: string[] = [];
  private indexById = new Map<string, number>();
  /** id → 行高（含 VIRTUAL_GAP_PX，实测或估算）。 */
  private heights = new Map<string, number>();
  /** prefix[i] = 第 i 行顶部；长度 = 行数 + 1。 */
  private prefix: number[] = [0];
  /** 行内附加内容的估算高度（如分叉分隔线）：id → px；只影响未实测行的估算。 */
  private extras: ReadonlyMap<string, number> | null = null;
  private extrasKey = '';
  /** 诊断：自创建以来重建前缀和的次数，以及最近一次重建的起始行（0 表示全量）。 */
  private rebuilds = 0;
  private lastRebuildFrom = 0;

  /**
   * 用当前渲染行同步布局（幂等；每次渲染调用）。增量策略：
   * 1. rows 引用与 extras 都没变：O(1) 返回；
   * 2. 行 id 序列相同、仅尾部若干行内容变化（流式追加文本/工具输出）：只从首个变化行重建前缀和；
   * 3. 旧行序列是新序列的前缀（尾部追加新块/工具行）：保留旧前缀和与实测高度，只补齐新增行；
   * 4. 旧行序列是新序列的后缀（加载更早页）且估算不变：平移旧前缀和，从新头部补齐；
   * 5. 其余（工具组增删、展开/收起、回退、切会话）：全量重建并回收消失的行高。
   */
  sync(rows: TimelineRow[], extras?: ReadonlyMap<string, number> | null): void {
    const nextExtras = extras && extras.size > 0 ? extras : null;
    const nextExtrasKey = extrasKeyOf(nextExtras);

    if (rows === this.rows) {
      if (nextExtrasKey === this.extrasKey) return;
      // 行不变、仅 extras 变化（如 fork 目标出现/消失）：只重建受影响行之后的前缀和。
      const firstChanged = firstExtrasChangeIndex(
        this.extras,
        nextExtras,
        this.indexById,
        this.rowIds.length,
      );
      this.extras = nextExtras;
      this.extrasKey = nextExtrasKey;
      if (firstChanged >= 0) this.rebuild(firstChanged);
      return;
    }

    const prevRows = this.rows;
    const prevCount = prevRows.length;
    const nextCount = rows.length;
    const nextRowIds = new Array<string>(nextCount);
    for (let i = 0; i < nextCount; i += 1) nextRowIds[i] = rows[i]!.id;
    const minCount = Math.min(prevCount, nextCount);
    let head = 0;
    while (head < minCount && this.rowIds[head] === nextRowIds[head]) head += 1;
    let tail = 0;
    while (
      tail < minCount - head &&
      this.rowIds[prevCount - 1 - tail] === nextRowIds[nextCount - 1 - tail]
    ) {
      tail += 1;
    }
    const extrasChanged = nextExtrasKey !== this.extrasKey;
    const prevExtras = this.extras;

    // 1) 行 id 序列完全一致：只重建首个内容变化行之后的前缀和（流式增量核心路径）。
    if (head === prevCount && nextCount === prevCount) {
      let firstChanged = 0;
      while (
        firstChanged < prevCount &&
        sameRowContent(prevRows[firstChanged]!, rows[firstChanged]!)
      ) {
        firstChanged += 1;
      }
      if (extrasChanged) {
        const changed = firstExtrasChangeIndex(prevExtras, nextExtras, this.indexById, prevCount);
        if (changed >= 0 && changed < firstChanged) firstChanged = changed;
      }
      this.rows = rows;
      this.extras = nextExtras;
      this.extrasKey = nextExtrasKey;
      if (firstChanged < prevCount) this.rebuild(firstChanged);
      return;
    }

    // 2) 旧行序列是新序列的前缀：尾部追加，保留旧前缀和与实测高度，只补齐新增行。
    if (head === prevCount && nextCount > prevCount) {
      let firstChanged = prevCount;
      if (extrasChanged) {
        const changed = firstExtrasChangeIndex(prevExtras, nextExtras, this.indexById, prevCount);
        if (changed >= 0 && changed < firstChanged) firstChanged = changed;
      }
      this.rows = rows;
      this.rowIds = nextRowIds;
      this.extras = nextExtras;
      this.extrasKey = nextExtrasKey;
      for (let i = prevCount; i < nextCount; i += 1) this.indexById.set(nextRowIds[i]!, i);
      if (this.prefix.length !== nextCount + 1) this.prefix.length = nextCount + 1;
      this.rebuild(firstChanged);
      return;
    }

    // 3) 旧行序列是新序列的后缀：头部加载更早页；估算稳定时平移旧前缀和。
    if (nextCount > prevCount && tail === prevCount && !extrasChanged) {
      const prependCount = nextCount - prevCount;
      let estimatesStable = true;
      for (let i = 0; i < prevCount; i += 1) {
        if (estimateRowHeight(prevRows[i]!) !== estimateRowHeight(rows[prependCount + i]!)) {
          estimatesStable = false;
          break;
        }
      }
      if (estimatesStable) {
        const previousPrefix = this.prefix;
        this.rows = rows;
        this.rowIds = nextRowIds;
        this.extras = nextExtras;
        this.extrasKey = nextExtrasKey;
        this.indexById.clear();
        for (let i = 0; i < nextCount; i += 1) this.indexById.set(nextRowIds[i]!, i);
        const nextPrefix = new Array<number>(nextCount + 1).fill(0);
        this.rebuilds += 1;
        this.lastRebuildFrom = 0;
        let base = 0;
        for (let i = 0; i < prependCount; i += 1) {
          const id = nextRowIds[i]!;
          base += this.heights.get(id) ?? estimateRowHeight(rows[i]!);
          nextPrefix[i + 1] = base;
        }
        for (let k = 0; k <= prevCount; k += 1) {
          nextPrefix[prependCount + k] = base + previousPrefix[k]!;
        }
        this.prefix = nextPrefix;
        return;
      }
      // 估算变化（工具组合并/分叉位置变化等）：退化为全量重建，保留仍存在的行高缓存。
      this.replaceRows(rows, nextRowIds, nextExtras, nextExtrasKey);
      return;
    }

    // 4) 结构变化：全量重建并回收不再渲染的行高，避免长会话反复翻页时内存增长。
    this.replaceRows(rows, nextRowIds, nextExtras, nextExtrasKey);
  }

  /** 诊断：重建前缀和的累计次数（增量命中时每次 sync 至多 +1，同引用 sync 不增加）。 */
  get rebuildCount(): number {
    return this.rebuilds;
  }

  /** 诊断：最近一次重建前缀和的起始行下标（0 表示全量重建）。 */
  get lastRebuildFromIndex(): number {
    return this.lastRebuildFrom;
  }

  /** 全量替换行序列：重建索引、回收消失的行高并全量重算前缀和。 */
  private replaceRows(
    rows: TimelineRow[],
    rowIds: string[],
    extras: ReadonlyMap<string, number> | null,
    extrasKey: string,
  ): void {
    this.extras = extras;
    this.extrasKey = extrasKey;
    this.rows = rows;
    this.rowIds = rowIds;
    this.indexById.clear();
    for (let i = 0; i < rowIds.length; i += 1) this.indexById.set(rowIds[i]!, i);
    for (const id of [...this.heights.keys()]) {
      if (!this.indexById.has(id)) this.heights.delete(id);
    }
    this.rebuild();
  }

  get rowCount(): number {
    return this.rowIds.length;
  }

  get totalHeight(): number {
    return this.prefix[this.prefix.length - 1] ?? 0;
  }

  rowAt(index: number): TimelineRow | undefined {
    return this.rows[index];
  }

  rowIndexOf(id: string): number {
    return this.indexById.get(id) ?? -1;
  }

  /** 第 index 行顶部相对虚拟容器顶部的偏移。 */
  offsetOf(index: number): number {
    if (index <= 0) return 0;
    if (index >= this.prefix.length) return this.totalHeight;
    return this.prefix[index] ?? 0;
  }

  /** 某行当前采用的高度（实测优先，否则估算）。 */
  heightOf(id: string): number | undefined {
    const index = this.indexById.get(id);
    if (index === undefined) return undefined;
    return this.heights.get(id) ?? this.estimateForIndex(index);
  }

  /** 当前行是否已经实测（用于判断估算误差是否已消除）。 */
  isMeasured(id: string): boolean {
    return this.heights.has(id);
  }

  /**
   * 写入实测行高；返回布局是否发生变化（用于触发重渲染/锚点补偿）。
   * 高度变化小于 0.5px 忽略（避免亚像素抖动导致循环重渲染）。
   */
  setMeasured(id: string, height: number): boolean {
    const index = this.indexById.get(id);
    if (index === undefined) return false;
    const clamped = Math.max(VIRTUAL_MIN_ROW_PX, Math.min(VIRTUAL_MAX_ROW_PX, height));
    if (!Number.isFinite(clamped) || clamped <= 0) return false;
    const previous = this.heights.get(id);
    if (previous !== undefined && Math.abs(previous - clamped) < 0.5) return false;
    // 首次实测若与估算相差 < 1px 也视为无变化，避免首屏无谓重排。
    if (previous === undefined) {
      const estimate = this.estimateForIndex(index);
      if (Math.abs(estimate - clamped) < 1) {
        this.heights.set(id, clamped);
        // 估算与实测几乎一致：仍需把 cached 值写回，前缀和不变。
        return false;
      }
    }
    this.heights.set(id, clamped);
    this.rebuild(index);
    return true;
  }

  /** 返回第一个 top >= y 的行下标（夹在 [0, rowCount-1]）。 */
  indexAt(y: number): number {
    const count = this.rowIds.length;
    if (count === 0) return 0;
    if (y <= 0) return 0;
    if (y >= this.totalHeight) return count - 1;
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.prefix[mid] ?? 0) <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private estimateForIndex(index: number): number {
    const row = this.rows[index]!;
    return estimateRowHeight(row) + (this.extras?.get(row.id) ?? 0);
  }

  /** 从 startIndex 起重建前缀和（行数变化时按需扩展/重设；单行测量/追加/尾部变化时只重建其后）。 */
  private rebuild(startIndex = 0): void {
    const count = this.rowIds.length;
    this.rebuilds += 1;
    if (this.prefix.length !== count + 1) {
      this.prefix = new Array<number>(count + 1).fill(0);
      startIndex = 0;
    }
    if (startIndex < 0) startIndex = 0;
    if (startIndex > count) startIndex = count;
    this.lastRebuildFrom = startIndex;
    let base = startIndex === 0 ? 0 : (this.prefix[startIndex] ?? 0);
    for (let i = startIndex; i < count; i += 1) {
      const id = this.rowIds[i]!;
      const height = this.heights.get(id) ?? this.estimateForIndex(i);
      base += height;
      this.prefix[i + 1] = base;
    }
  }
}

export interface VirtualWindowRange {
  /** 起始行下标（含）。 */
  start: number;
  /** 结束行下标（含）；空列表时 end < start。 */
  end: number;
}

/** 给定视口相对内容坐标 y、视口高度与 overscan 行数，计算需要挂载的行窗口。 */
export function virtualWindowRange(
  layout: VirtualLayout,
  viewTop: number,
  viewportHeight: number,
  overscanRows = VIRTUAL_OVERSCAN_ROWS,
): VirtualWindowRange {
  const count = layout.rowCount;
  if (count === 0) return { start: 0, end: -1 };
  const height = Math.max(1, viewportHeight);
  const top = Math.max(0, viewTop);
  const bottom = top + height;
  const first = layout.indexAt(top);
  const last = layout.indexAt(Math.max(top, bottom - 0.5));
  const start = Math.max(0, first - overscanRows);
  const end = Math.min(count - 1, last + overscanRows);
  return { start, end: Math.max(start, end) };
}

/** 虚拟内容总高度模型：行容器顶部偏移 + 行总高 + 等待提示（若显示）+ 底部内边距。 */
export function virtualContentHeight(
  layout: VirtualLayout,
  rowsTop: number,
  waitingHeight = 0,
): number {
  return rowsTop + layout.totalHeight + waitingHeight + VIRTUAL_BOTTOM_PADDING_PX;
}

/** 虚拟滚动可滚到的最小 scrollTop（按模型高度与视口高度计算）。 */
export function virtualMaxScrollTop(
  layout: VirtualLayout,
  rowsTop: number,
  viewportHeight: number,
  waitingHeight = 0,
): number {
  return Math.max(0, virtualContentHeight(layout, rowsTop, waitingHeight) - Math.max(1, viewportHeight));
}

/** 是否贴底（与 Timeline 的 FOLLOW_THRESHOLD_PX=48 保持一致）。 */
export function isVirtualAtBottom(
  layout: VirtualLayout,
  rowsTop: number,
  viewportHeight: number,
  scrollTop: number,
  waitingHeight = 0,
  threshold = 48,
): boolean {
  return (
    virtualContentHeight(layout, rowsTop, waitingHeight) - scrollTop - Math.max(1, viewportHeight) <=
    threshold
  );
}
