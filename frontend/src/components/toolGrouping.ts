import type { Block } from '../stores/reduce';

/** 连续工具自动折叠成汇总行所需的最少工具数。 */
export const TOOL_GROUP_MIN = 4;
/** 汇总行 id 前缀（组内首个工具块 id 作后缀，流式期间保持稳定）。 */
export const TOOL_GROUP_PREFIX = 'grp:';

/** 一段连续工具块折叠后的汇总行（虚拟行模型与非虚拟渲染共用）。 */
export interface ToolGroupRow {
  id: string;
  kind: 'tool-group';
  blocks: Block[];
  /** 组内首个块在完整 blocks 数组里的绝对下标。 */
  firstBlockIndex: number;
  failed: boolean;
  /** 组内工具耗时合计（秒；后端 tool_result.elapsed 单位为秒）。 */
  elapsedSeconds: number;
}

export type TimelineRow = Block | ToolGroupRow;

export function isToolGroupRow(row: TimelineRow): row is ToolGroupRow {
  return row.kind === 'tool-group';
}

function exitFailed(output?: string): boolean {
  return output ? /(^|\n)Exit code [1-9]\d*/.test(output) : false;
}

/** 与 ToolCard 保持一致：失败（isError / 非零 Exit code）不算运行中；无 output 才算运行中。 */
export function isToolRunning(block: Block): boolean {
  if (block.isError || exitFailed(block.output)) return false;
  return block.output === undefined;
}

export function groupRowId(firstBlockId: string): string {
  return `${TOOL_GROUP_PREFIX}${firstBlockId}`;
}

export function groupRowLabel(row: ToolGroupRow): string {
  return row.failed ? '部分失败' : `已执行 ${row.blocks.length} 个工具`;
}

/** 汇总行里展示的工具名（去重、最多 3 个，超出加“等”）。 */
export function groupToolNames(row: ToolGroupRow): string {
  const names: string[] = [];
  for (const block of row.blocks) {
    const name = block.toolName?.trim() || '工具';
    if (!names.includes(name)) names.push(name);
  }
  const shown = names.slice(0, 3).join(' / ');
  return names.length > 3 ? `${shown} 等` : shown;
}

export function formatGroupElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds - minutes * 60);
    return `${minutes}m ${rest}s`;
  }
  return `${seconds.toFixed(1)}s`;
}

export interface TimelineRowModel {
  rows: TimelineRow[];
  /** 块 id → 行下标（折叠组内任一工具块都指向该组行）。 */
  rowIndexByBlockId: Map<string, number>;
  /** 块绝对下标 → 行下标。 */
  rowIndexByBlockIndex: Map<number, number>;
  /** 块 id → 块绝对下标。 */
  blockIndexByBlockId: Map<string, number>;
  /** 折叠组内块 id → 组行 id（跳转时用于自动展开）。 */
  collapsedGroupByBlockId: Map<string, string>;
  /** 已展开组内块 id → 组行 id（渲染时用于缩进标记）。 */
  groupOfBlockId: Map<string, string>;
}

/**
 * 把已加载的块（blocks.slice(visibleFrom)）映射成渲染行：
 * - 连续 ≥ TOOL_GROUP_MIN 个工具块且全部结束时，折叠为一条汇总行；
 * - 组已展开时，汇总行后紧跟各工具块行（虚拟列表据此只挂载窗口内的工具卡）；
 * - 运行中的工具序列逐行显示（不折叠，避免看不到当前步骤）；
 * - 其它块原样一行。
 */
export function buildTimelineRowModel(
  blocks: Block[],
  visibleFrom: number,
  expandedGroups: ReadonlySet<string>,
  min = TOOL_GROUP_MIN,
): TimelineRowModel {
  const rows: TimelineRow[] = [];
  const rowIndexByBlockId = new Map<string, number>();
  const rowIndexByBlockIndex = new Map<number, number>();
  const blockIndexByBlockId = new Map<string, number>();
  const collapsedGroupByBlockId = new Map<string, string>();
  const groupOfBlockId = new Map<string, string>();
  let i = Math.max(0, visibleFrom);
  while (i < blocks.length) {
    const block = blocks[i]!;
    if (block.kind !== 'tool') {
      const rowIndex = rows.length;
      rows.push(block);
      rowIndexByBlockId.set(block.id, rowIndex);
      rowIndexByBlockIndex.set(i, rowIndex);
      blockIndexByBlockId.set(block.id, i);
      i += 1;
      continue;
    }
    let j = i;
    while (j < blocks.length && blocks[j]!.kind === 'tool') j += 1;

    const pushSingle = (k: number): void => {
      const item = blocks[k]!;
      const rowIndex = rows.length;
      rows.push(item);
      rowIndexByBlockId.set(item.id, rowIndex);
      rowIndexByBlockIndex.set(k, rowIndex);
      blockIndexByBlockId.set(item.id, k);
    };

    const pushGroup = (from: number, to: number): void => {
      const run = blocks.slice(from, to);
      const first = run[0]!;
      const id = groupRowId(first.id);
      const group: ToolGroupRow = {
        id,
        kind: 'tool-group',
        blocks: run,
        firstBlockIndex: from,
        failed: run.some((item) => item.isError || exitFailed(item.output)),
        elapsedSeconds: run.reduce(
          (sum, item) =>
            sum + (typeof item.elapsed === 'number' && Number.isFinite(item.elapsed) ? item.elapsed : 0),
          0,
        ),
      };
      const groupRowIndex = rows.length;
      rows.push(group);
      rowIndexByBlockId.set(group.id, groupRowIndex);
      blockIndexByBlockId.set(first.id, from);
      if (expandedGroups.has(id)) {
        for (let k = from; k < to; k += 1) {
          const item = blocks[k]!;
          const rowIndex = rows.length;
          rows.push(item);
          rowIndexByBlockId.set(item.id, rowIndex);
          rowIndexByBlockIndex.set(k, rowIndex);
          blockIndexByBlockId.set(item.id, k);
          groupOfBlockId.set(item.id, id);
        }
      } else {
        for (let k = from; k < to; k += 1) {
          const item = blocks[k]!;
          rowIndexByBlockId.set(item.id, groupRowIndex);
          rowIndexByBlockIndex.set(k, groupRowIndex);
          blockIndexByBlockId.set(item.id, k);
          collapsedGroupByBlockId.set(item.id, id);
        }
      }
    };

    // 运行中的工具自己成行，并把前后已完成的工具切分成独立段（前后段满足数量仍折叠）。
    let start = i;
    for (let k = i; k <= j; k += 1) {
      const running = k < j && isToolRunning(blocks[k]!);
      if (k === j || running) {
        if (k - start >= min) pushGroup(start, k);
        else for (let m = start; m < k; m += 1) pushSingle(m);
        if (running) pushSingle(k);
        start = k + 1;
      }
    }
    i = j;
  }
  return {
    rows,
    rowIndexByBlockId,
    rowIndexByBlockIndex,
    blockIndexByBlockId,
    collapsedGroupByBlockId,
    groupOfBlockId,
  };
}
