import { describe, expect, it } from 'vitest';
import type { Block } from '../stores/reduce';
import {
  buildTimelineRowModel,
  formatGroupElapsed,
  groupRowId,
  groupRowLabel,
  groupToolNames,
  isToolGroupRow,
  isToolRunning,
} from './toolGrouping';

function tool(id: string, extra: Partial<Block> = {}): Block {
  return {
    id,
    kind: 'tool',
    toolId: `t-${id}`,
    toolName: 'Read',
    args: {},
    output: 'ok',
    isError: false,
    elapsed: 1,
    ...extra,
  } as Block;
}

describe('toolGrouping（连续工具自动折叠）', () => {
  it('4 个连续已完成工具折叠为一条；不足 4 个不折叠', () => {
    const three = [tool('a'), tool('b'), tool('c')];
    expect(buildTimelineRowModel(three, 0, new Set()).rows).toHaveLength(3);
    const four = [...three, tool('d')];
    const model = buildTimelineRowModel(four, 0, new Set());
    expect(model.rows).toHaveLength(1);
    const row = model.rows[0]!;
    expect(isToolGroupRow(row)).toBe(true);
    if (!isToolGroupRow(row)) return;
    expect(row.blocks.map((b) => b.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(row.firstBlockIndex).toBe(0);
    expect(row.id).toBe(groupRowId('a'));
    expect(model.collapsedGroupByBlockId.get('b')).toBe(row.id);
    expect(model.rowIndexByBlockId.get('c')).toBe(0);
    expect(model.blockIndexByBlockId.get('d')).toBe(3);
    expect(model.rows).toHaveLength(1);
  });

  it('展开的组：组头行后紧跟 4 个工具块行，块下标保持绝对位置', () => {
    const blocks = [
      { id: 'u0', kind: 'user', text: 'hi' } as Block,
      tool('a'),
      tool('b'),
      tool('c'),
      tool('d'),
      { id: 'a0', kind: 'assistant', text: 'done' } as Block,
    ];
    const collapsed = buildTimelineRowModel(blocks, 0, new Set());
    expect(collapsed.rows.map((r) => r.id)).toEqual(['u0', groupRowId('a'), 'a0']);
    expect(isToolGroupRow(collapsed.rows[1])).toBe(true);

    const groupId = groupRowId('a');
    const expanded = buildTimelineRowModel(blocks, 0, new Set([groupId]));
    expect(expanded.rows.map((r) => r.id)).toEqual(['u0', groupId, 'a', 'b', 'c', 'd', 'a0']);
    expect(expanded.rows[1]!.kind).toBe('tool-group');
    expect(expanded.rowIndexByBlockId.get('a')).toBe(2);
    expect(expanded.groupOfBlockId.get('a')).toBe(groupId);
    expect(expanded.groupOfBlockId.get('a0')).toBeUndefined();
    expect(expanded.blockIndexByBlockId.get('a')).toBe(1);
    expect(expanded.blockIndexByBlockId.get('d')).toBe(4);
    expect(expanded.rowIndexByBlockIndex.get(4)).toBe(5);
    expect(expanded.collapsedGroupByBlockId.size).toBe(0);
  });

  it('运行中的工具不参与折叠，已完成的连续 4 个仍折叠', () => {
    const blocks = [
      tool('a'),
      tool('b'),
      tool('c'),
      tool('d'),
      tool('e', { output: undefined }),
    ];
    const model = buildTimelineRowModel(blocks, 0, new Set());
    expect(model.rows).toHaveLength(2);
    expect(isToolGroupRow(model.rows[0])).toBe(true);
    expect(isToolGroupRow(model.rows[1])).toBe(false);
    expect(model.rows[1]!.id).toBe('e');
    expect(isToolRunning(blocks[4]!)).toBe(true);
    expect(isToolRunning(tool('f', { output: 'exit code 2', isError: true }))).toBe(false);
  });

  it('运行中的工具把前后两段完成工具分开折叠', () => {
    const blocks = [
      tool('a'),
      tool('b'),
      tool('c'),
      tool('d'),
      tool('e', { output: undefined }),
      tool('f'),
      tool('g'),
      tool('h'),
      tool('i'),
    ];
    const model = buildTimelineRowModel(blocks, 0, new Set());
    expect(model.rows.map((r) => r.id)).toEqual([
      groupRowId('a'),
      'e',
      groupRowId('f'),
    ]);
  });

  it('组内有失败工具时标为部分失败并统计失败数', () => {
    const blocks = [
      tool('a'),
      tool('b', { output: 'Exit code 2', isError: true }),
      tool('c'),
      tool('d'),
    ];
    const model = buildTimelineRowModel(blocks, 0, new Set());
    const row = model.rows[0]!;
    expect(isToolGroupRow(row)).toBe(true);
    if (!isToolGroupRow(row)) return;
    expect(row.failed).toBe(true);
    expect(groupRowLabel(row)).toBe('部分失败');
    expect(groupRowLabel({ ...row, failed: false })).toBe('已执行 4 个工具');
    expect(groupToolNames(row)).toBe('Read');
  });

  it('组信息：工具名去重、耗时格式与运行时分数', () => {
    const blocks = [
      tool('a', { toolName: 'Read', elapsed: 1.2 }),
      tool('b', { toolName: 'Read', elapsed: 2.3 }),
      tool('c', { toolName: 'Bash', elapsed: 0.5 }),
      tool('d', { toolName: 'Grep', elapsed: 0.1 }),
      tool('e', { toolName: 'Edit', elapsed: 0.2 }),
    ];
    const row = buildTimelineRowModel(blocks, 0, new Set()).rows[0]!;
    if (!isToolGroupRow(row)) throw new Error('expected group');
    expect(row.elapsedSeconds).toBeCloseTo(4.3, 5);
    expect(groupToolNames(row)).toBe('Read / Bash / Grep 等');
    expect(groupToolNames({ ...row, blocks: blocks.slice(0, 4) })).toBe('Read / Bash / Grep');
    expect(formatGroupElapsed(4.3)).toBe('4.3s');
    expect(formatGroupElapsed(12)).toBe('12.0s');
    expect(formatGroupElapsed(65)).toBe('1m 5s');
    expect(formatGroupElapsed(120)).toBe('2m 0s');
    expect(formatGroupElapsed(0)).toBe('');
  });

  it('分页起点：只对已加载范围内的完整连续工具分组', () => {
    const blocks = Array.from({ length: 10 }, (_, i) => tool(`t${i}`));
    // visibleFrom=4 时只渲染 t4..t9（6 个）：组内首块绝对下标为 4。
    const model = buildTimelineRowModel(blocks, 4, new Set());
    expect(model.rows).toHaveLength(1);
    const row = model.rows[0]!;
    if (!isToolGroupRow(row)) throw new Error('expected group');
    expect(row.firstBlockIndex).toBe(4);
    expect(row.blocks.map((b) => b.id)).toEqual(['t4', 't5', 't6', 't7', 't8', 't9']);
    expect(model.rowIndexByBlockId.get('t9')).toBe(0);
    // 页面边界把 10 个切成 6 个：旧的已加载页（t0..t3）不在当前分组内。
    expect(model.collapsedGroupByBlockId.get('t0')).toBeUndefined();
  });

  it('失败/权限/用户/助手等非工具块不会并入组', () => {
    const blocks = [
      tool('a'),
      tool('b'),
      tool('c'),
      tool('d'),
      { id: 'err', kind: 'error', text: 'boom' } as Block,
      tool('e'),
      tool('f'),
      tool('g'),
      tool('h'),
    ];
    const model = buildTimelineRowModel(blocks, 0, new Set());
    expect(model.rows.map((r) => r.id)).toEqual([groupRowId('a'), 'err', groupRowId('e')]);
  });
});
