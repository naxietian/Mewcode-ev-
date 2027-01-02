/**
 * 长会话虚拟滚动测试：模型单测 + jsdom DOM 行为 + 2000 块压力。
 *
 * 说明：jsdom 没有真实布局（getBoundingClientRect / offsetTop 全为 0），
 * 因此虚拟时间线的几何由「估算高度模型」驱动（见 virtualTimeline.ts），
 * 本文件用受控的 scrollTop / scrollHeight / clientHeight 模拟浏览器视口，
 * 真实帧率/首屏时间由 scripts/perf/virtual-scroll-cdp.mjs 在浏览器里测量。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Timeline, type TimelineProps } from '../components/Timeline';
import { buildTimelineRowModel } from '../components/toolGrouping';
import type { Block } from '../stores/reduce';
import {
  VIRTUAL_BOTTOM_PADDING_PX,
  VIRTUAL_GAP_PX,
  VIRTUAL_MAX_ROW_PX,
  VIRTUAL_OVERSCAN_ROWS,
  VIRTUAL_THRESHOLD,
  WAITING_HINT_ESTIMATE_PX,
  VirtualLayout,
  estimateRowHeight,
  isVirtualAtBottom,
  virtualContentHeight,
  virtualMaxScrollTop,
  virtualWindowRange,
} from './virtualTimeline';

afterEach(() => {
  cleanup();
});

const VIEWPORT_H = 800;

function b(partial: Partial<Block> & Pick<Block, 'kind'>): Block {
  return { id: partial.id ?? 'x', ...partial } as Block;
}

function timelineUi(blocks: Block[], props: Partial<TimelineProps> = {}) {
  return (
    <MantineProvider>
      <Timeline blocks={blocks} {...props} />
    </MantineProvider>
  );
}

function renderTimeline(blocks: Block[], props: Partial<TimelineProps> = {}) {
  return render(timelineUi(blocks, props));
}

/** N 块交替用户/助手消息（短文本），偶数下标用户块带 record，共 N/2 个回合。 */
function longHistory(count: number, prefix: string): Block[] {
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? b({ id: `${prefix}-u${i}`, kind: 'user', text: `消息 ${i}`, record: i / 2 })
      : b({ id: `${prefix}-a${i}`, kind: 'assistant', text: `回复 ${i}` }),
  );
}

/** 每 10 块一个回合（用户记录块在下标 0,10,20...），回合间距约 980px，用于大纲跳转。 */
function turnHistory(count: number): Block[] {
  return Array.from({ length: count }, (_, i) =>
    i % 10 === 0
      ? b({ id: `u${i}`, kind: 'user', text: `问题 ${i}`, record: i / 10 })
      : b({ id: `a${i}`, kind: 'assistant', text: `回复 ${i}` }),
  );
}

/** 2000 块压力历史：无 record（不渲染大纲圆点），文本长度固定。 */
function stressHistory(count: number): Block[] {
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? b({ id: `s-u${i}`, kind: 'user', text: `第 ${i} 条用户消息` })
      : b({ id: `s-a${i}`, kind: 'assistant', text: `第 ${i} 条助手回复，包含一些内容。` }),
  );
}

function layoutOf(rows: Block[]): VirtualLayout {
  const layout = new VirtualLayout();
  layout.sync(rows);
  return layout;
}

function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await nextFrame();
  });
}

interface VirtualViewport {
  readonly top: number;
  readonly maxTop: number;
  setTop(value: number): void;
  primeBottom(): void;
}

/**
 * 用模型高度模拟真实浏览器的滚动视口：
 * scrollHeight = 虚拟行容器高度 + 底部内边距；scrollTop 读取时自动钳进可滚范围
 * （与真实浏览器内容收缩时的行为一致）；非虚拟/空态时 scrollHeight = 0。
 */
function installVirtualViewport(
  viewport: HTMLElement,
  clientHeight = VIEWPORT_H,
): VirtualViewport {
  let top = viewport.scrollTop;
  const contentHeight = () => {
    const rows = viewport.querySelector<HTMLElement>('[data-testid="timeline-virtual"]');
    if (!rows) return 0;
    return (parseFloat(rows.style.height) || 0) + VIRTUAL_BOTTOM_PADDING_PX;
  };
  const maxTop = () => Math.max(0, contentHeight() - clientHeight);
  Object.defineProperty(viewport, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(viewport, 'scrollHeight', {
    configurable: true,
    get: () => contentHeight(),
  });
  Object.defineProperty(viewport, 'scrollTop', {
    configurable: true,
    get: () => Math.min(Math.max(0, top), maxTop()),
    set: (value: number) => {
      top = Math.min(Math.max(0, value), maxTop());
    },
  });
  return {
    get top() {
      return Math.min(Math.max(0, top), maxTop());
    },
    get maxTop() {
      return maxTop();
    },
    setTop(value: number) {
      top = Math.min(Math.max(0, value), maxTop());
    },
    primeBottom() {
      top = maxTop();
      fireEvent.scroll(viewport);
    },
  };
}

function mountedRowIndices(viewport: HTMLElement): number[] {
  return Array.from(viewport.querySelectorAll<HTMLElement>('[data-row-index]'))
    .map((el) => Number(el.getAttribute('data-row-index')))
    .sort((a, b) => a - b);
}

function rowByBlockId(viewport: HTMLElement, id: string): HTMLElement | null {
  return viewport.querySelector<HTMLElement>(`[data-block-id="${id}"]`);
}

function rowAt(viewport: HTMLElement, rowIndex: number): HTMLElement | null {
  return viewport.querySelector<HTMLElement>(`[data-row-index="${rowIndex}"]`);
}

function rowTop(viewport: HTMLElement, id: string): number {
  const el = rowByBlockId(viewport, id);
  if (!el) throw new Error(`未挂载行 ${id}`);
  return parseFloat(el.style.top || '0');
}

function mockRowHeight(row: HTMLElement, height: number): void {
  row.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 600,
      bottom: height,
      width: 600,
      height,
      toJSON: () => ({}),
    }) as DOMRect;
}

// ---------------------------------------------------------------------------
// 模型单测
// ---------------------------------------------------------------------------

describe('virtualTimeline 模型', () => {
  it('估算行高：按类型/内容增长并包含行间距，且有上下限保护', () => {
    const plainUser = estimateRowHeight(b({ kind: 'user', text: 'hi' }));
    expect(plainUser).toBe(50 + 22 + VIRTUAL_GAP_PX);
    expect(estimateRowHeight(b({ kind: 'assistant', text: 'hi' }))).toBe(62 + 22 + VIRTUAL_GAP_PX);
    expect(estimateRowHeight(b({ kind: 'assistant', text: 'a'.repeat(44 * 5) }))).toBe(
      62 + 5 * 22 + VIRTUAL_GAP_PX,
    );
    expect(estimateRowHeight(b({ kind: 'assistant', text: 'a'.repeat(100000) }))).toBeLessThanOrEqual(
      VIRTUAL_MAX_ROW_PX,
    );
    // 输出/图片会撑高行
    expect(estimateRowHeight(b({ kind: 'tool', text: '', output: 'ok' }))).toBeGreaterThan(
      estimateRowHeight(b({ kind: 'tool', text: '' })),
    );
    expect(
      estimateRowHeight(
        b({
          kind: 'user',
          text: 'hi',
          images: [{ media_type: 'image/png', data: 'x' }],
        }),
      ),
    ).toBeGreaterThan(plainUser);
  });

  it('VirtualLayout：行内附加高度（分叉分隔线）计入估算，实测优先且移除 extras 后重建', () => {
    const rows = [
      b({ id: 'r0', kind: 'user', text: 'x' }),
      b({ id: 'r1', kind: 'assistant', text: 'x' }),
    ];
    const layout = new VirtualLayout();
    layout.sync(rows, new Map([['r0', 34]]));
    expect(layout.heightOf('r0')).toBe(86 + 34);
    expect(layout.offsetOf(1)).toBe(120);
    expect(layout.totalHeight).toBe(120 + 98);
    // 实测高度已包含分隔线，写回后不再叠加附加估算
    expect(layout.setMeasured('r0', 150)).toBe(true);
    expect(layout.heightOf('r0')).toBe(150);
    expect(layout.offsetOf(1)).toBe(150);
    // extras 变化即使行引用不变也重建（实测行仍以实测为准）
    expect(layout.setMeasured('r1', 102)).toBe(true);
    layout.sync(rows, null);
    expect(layout.heightOf('r0')).toBe(150);
    expect(layout.heightOf('r1')).toBe(102);
    // 没有 extras 的新布局回到纯估算
    const base = new VirtualLayout();
    base.sync(rows);
    expect(base.heightOf('r0')).toBe(86);
    expect(base.totalHeight).toBe(86 + 98);
    // 同一 extras 重复 sync 幂等；不同高度会触发重建
    const stable = new VirtualLayout();
    stable.sync(rows, new Map([['r0', 34]]));
    const before = stable.totalHeight;
    stable.sync(rows, new Map([['r0', 34]]));
    expect(stable.totalHeight).toBe(before);
    stable.sync(rows, new Map([['r0', 50]]));
    expect(stable.totalHeight).toBe(before + 16);
  });

  it('VirtualLayout：前缀和、二分定位、实测高度写回与估算一致时避免无谓重排', () => {
    const rows = [
      b({ id: 'r0', kind: 'user', text: 'x' }),
      b({ id: 'r1', kind: 'assistant', text: 'x' }),
      b({ id: 'r2', kind: 'user', text: 'x' }),
      b({ id: 'r3', kind: 'assistant', text: 'x' }),
    ];
    const layout = layoutOf(rows);
    expect(layout.rowCount).toBe(4);
    expect(layout.totalHeight).toBe(86 + 98 + 86 + 98);
    expect(layout.offsetOf(0)).toBe(0);
    expect(layout.offsetOf(1)).toBe(86);
    expect(layout.offsetOf(2)).toBe(184);
    expect(layout.offsetOf(4)).toBe(layout.totalHeight);
    expect(layout.rowIndexOf('r2')).toBe(2);
    expect(layout.rowIndexOf('missing')).toBe(-1);
    expect(layout.indexAt(-10)).toBe(0);
    expect(layout.indexAt(0)).toBe(0);
    expect(layout.indexAt(85.9)).toBe(0);
    expect(layout.indexAt(86)).toBe(1);
    expect(layout.indexAt(183.9)).toBe(1);
    expect(layout.indexAt(184)).toBe(2);
    expect(layout.indexAt(layout.totalHeight)).toBe(3);
    expect(layout.indexAt(1e9)).toBe(3);

    // 实测与估算相差 < 1px：缓存实测值但不触发重排（返回 false，避免亚像素抖动）
    expect(layout.setMeasured('r0', 86.4)).toBe(false);
    expect(layout.isMeasured('r0')).toBe(true);
    expect(layout.heightOf('r0')).toBeCloseTo(86.4, 5);
    // 未触发 rebuild，前缀和保持旧值（下次重建时才采用缓存的亚像素实测值）
    expect(layout.offsetOf(1)).toBe(86);

    // 实测大幅变化：返回 true，后续行偏移整体顺延
    expect(layout.setMeasured('r1', 200)).toBe(true);
    expect(layout.offsetOf(2)).toBe(86 + 200);
    expect(layout.totalHeight).toBe(86 + 200 + 86 + 98);
    // 亚像素抖动忽略
    expect(layout.setMeasured('r1', 200.3)).toBe(false);
    expect(layout.setMeasured('r1', 201)).toBe(true);
    expect(layout.heightOf('r1')).toBe(201);
    // 行被移出渲染范围后回收实测值
    layout.sync([rows[0]!]);
    layout.sync(rows);
    expect(layout.isMeasured('r1')).toBe(false);
    expect(layout.heightOf('r1')).toBe(98);
    // 下限保护
    expect(layout.setMeasured('r2', 2)).toBe(true);
    expect(layout.heightOf('r2')).toBe(24);
  });

  it('VirtualLayout：增量 sync 保留实测高度，只重建受影响的前缀和（流式追加/加载更早/extras/结构变化）', () => {
    const rows = Array.from({ length: 6 }, (_, i) =>
      b({ id: `inc${i}`, kind: 'assistant', text: 'x' }),
    );
    const layout = new VirtualLayout();
    layout.sync(rows);
    expect(layout.rebuildCount).toBe(1);
    expect(layout.totalHeight).toBe(6 * 98);

    // 1) 同一行引用重复 sync：O(1) 返回，不重建
    layout.sync(rows);
    expect(layout.rebuildCount).toBe(1);

    // 2) 实测高度写回后流式只改尾部行：只从变化行开始重建，之前行的实测/偏移/高度全部保留
    expect(layout.setMeasured('inc1', 200)).toBe(true);
    const measuredRebuilds = layout.rebuildCount;
    const streamed = rows.slice();
    streamed[5] = { ...rows[5]!, text: 'x'.repeat(44 * 3) };
    layout.sync(streamed);
    expect(layout.rebuildCount).toBe(measuredRebuilds + 1);
    expect(layout.lastRebuildFromIndex).toBe(5);
    expect(layout.isMeasured('inc1')).toBe(true);
    expect(layout.heightOf('inc1')).toBe(200);
    expect(layout.offsetOf(1)).toBe(98);
    expect(layout.offsetOf(2)).toBe(298);
    expect(layout.offsetOf(5)).toBe(98 + 200 + 98 * 3);
    expect(layout.heightOf('inc5')).toBe(62 + 3 * 22 + VIRTUAL_GAP_PX);
    expect(layout.totalHeight).toBe(98 + 200 + 98 * 3 + 142);

    // 3) 尾部追加新行：保留旧前缀和与实测值，只为新行补齐
    const appended = [...streamed, b({ id: 'inc6', kind: 'user', text: '新消息' })];
    layout.sync(appended);
    expect(layout.lastRebuildFromIndex).toBe(6);
    expect(layout.offsetOf(6)).toBe(734);
    expect(layout.totalHeight).toBe(734 + 86);
    expect(layout.heightOf('inc1')).toBe(200);

    // 4) 头部加载更早页：平移旧前缀和，实测高度随行移动
    const prepended = [b({ id: 'inc-head', kind: 'assistant', text: 'y' }), ...appended];
    layout.sync(prepended);
    expect(layout.rebuildCount).toBe(measuredRebuilds + 3);
    expect(layout.rowIndexOf('inc1')).toBe(2);
    expect(layout.offsetOf(1)).toBe(98);
    expect(layout.offsetOf(2)).toBe(98 + 98);
    expect(layout.offsetOf(3)).toBe(98 + 298);
    expect(layout.heightOf('inc1')).toBe(200);
    expect(layout.totalHeight).toBe(98 + 734 + 86);

    // 5) 同一行引用、仅 extras 变化（fork 分隔线出现/消失）：从受影响行开始重建
    layout.sync(prepended, new Map([['inc5', 34]]));
    expect(layout.rebuildCount).toBe(measuredRebuilds + 4);
    expect(layout.lastRebuildFromIndex).toBe(6);
    expect(layout.offsetOf(6)).toBe(98 + 200 + 98 * 3 + 98);
    expect(layout.totalHeight).toBe(98 + 734 + 86 + 34);
    layout.sync(prepended, new Map([['inc5', 34]]));
    expect(layout.rebuildCount).toBe(measuredRebuilds + 4);

    // 6) 中间行被移除：结构变化走全量重建；消失行回收实测值，仍在渲染行内的实测高度保留
    expect(layout.setMeasured('inc2', 120)).toBe(true);
    expect(layout.setMeasured('inc3', 111)).toBe(true);
    const structureRebuilds = layout.rebuildCount;
    layout.sync(prepended.filter((row) => row.id !== 'inc3'));
    expect(layout.rebuildCount).toBe(structureRebuilds + 1);
    expect(layout.lastRebuildFromIndex).toBe(0);
    expect(layout.isMeasured('inc3')).toBe(false);
    expect(layout.isMeasured('inc2')).toBe(true);
    expect(layout.heightOf('inc2')).toBe(120);
    expect(layout.rowIndexOf('inc2')).toBe(3);
  });

  it('VirtualLayout：行模型重建产生新的组行包装对象时，仍保留实测高度且不重建前缀和', () => {
    const tools = Array.from({ length: 5 }, (_, i) =>
      b({ id: `tg${i}`, kind: 'tool', toolName: 'Bash', output: 'ok' }),
    );
    const blocks = [b({ id: 'head', kind: 'user', text: 'hi' }), ...tools];
    const model1 = buildTimelineRowModel(blocks, 0, new Set());
    const layout = new VirtualLayout();
    layout.sync(model1.rows);
    expect(model1.rows.map((row) => row.kind)).toEqual(['user', 'tool-group']);
    expect(layout.setMeasured('grp:tg0', 77)).toBe(true);
    const rebuilds = layout.rebuildCount;

    // 新一次 buildTimelineRowModel：组行对象/blocks 数组都是新引用，但块引用不变
    const model2 = buildTimelineRowModel(blocks, 0, new Set());
    expect(model2.rows[1]).not.toBe(model1.rows[1]);
    layout.sync(model2.rows);
    expect(layout.rebuildCount).toBe(rebuilds);
    expect(layout.heightOf('grp:tg0')).toBe(77);
    expect(layout.totalHeight).toBe(86 + 77);
    expect(layout.rowIndexOf('grp:tg0')).toBe(1);
  });

  it('virtualWindowRange：视口 + overscan 的窗口受控，起止与边界正确', () => {
    const rows = Array.from({ length: 1000 }, (_, i) =>
      b({
        id: `w${i}`,
        kind: i % 2 === 0 ? 'user' : 'assistant',
        text: 'x',
      }),
    );
    const layout = layoutOf(rows);
    expect(layout.totalHeight).toBe(500 * 86 + 500 * 98);

    const top = virtualWindowRange(layout, 0, VIEWPORT_H, VIRTUAL_OVERSCAN_ROWS);
    expect(top.start).toBe(0);
    expect(top.end).toBe(Math.min(999, layout.indexAt(VIEWPORT_H - 0.5) + VIRTUAL_OVERSCAN_ROWS));
    expect(top.end - top.start + 1).toBeLessThanOrEqual(30);

    const mid = virtualWindowRange(layout, 5000, VIEWPORT_H, VIRTUAL_OVERSCAN_ROWS);
    expect(mid.start).toBe(layout.indexAt(5000) - VIRTUAL_OVERSCAN_ROWS);
    expect(mid.end).toBe(
      Math.min(999, layout.indexAt(5000 + VIEWPORT_H - 0.5) + VIRTUAL_OVERSCAN_ROWS),
    );
    expect(mid.end - mid.start + 1).toBeLessThanOrEqual(30);
    expect(mid.start).toBeGreaterThan(0);
    expect(mid.end).toBeLessThan(999);

    const bottom = virtualWindowRange(
      layout,
      layout.totalHeight - VIEWPORT_H,
      VIEWPORT_H,
      VIRTUAL_OVERSCAN_ROWS,
    );
    expect(bottom.end).toBe(999);
    expect(bottom.end - bottom.start + 1).toBeLessThanOrEqual(30);

    // 视口比内容还高：全部挂载
    expect(virtualWindowRange(layout, 0, 200000, VIRTUAL_OVERSCAN_ROWS)).toEqual({
      start: 0,
      end: 999,
    });
    // 空布局
    expect(virtualWindowRange(new VirtualLayout(), 0, VIEWPORT_H)).toEqual({ start: 0, end: -1 });
  });

  it('内容高度 / 最大滚动 / 贴底判定与等待行一致', () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      b({ id: `c${i}`, kind: 'assistant', text: 'x' }),
    );
    const layout = layoutOf(rows); // 10 * 98 = 980
    expect(virtualContentHeight(layout, 26, 0)).toBe(26 + 980 + VIRTUAL_BOTTOM_PADDING_PX);
    expect(virtualContentHeight(layout, 26, 60)).toBe(26 + 980 + 60 + VIRTUAL_BOTTOM_PADDING_PX);
    expect(virtualMaxScrollTop(layout, 26, 500, 0)).toBe(26 + 980 + 20 - 500);
    expect(virtualMaxScrollTop(layout, 26, 5000, 0)).toBe(0);
    expect(virtualMaxScrollTop(layout, 26, 500, 60)).toBe(26 + 980 + 60 + 20 - 500);
    expect(isVirtualAtBottom(layout, 26, 500, 26 + 980 + 20 - 500, 0)).toBe(true);
    expect(isVirtualAtBottom(layout, 26, 500, 26 + 980 + 20 - 500 - 60, 0)).toBe(false);
    expect(isVirtualAtBottom(layout, 26, 500, 26 + 980 + 20 - 500 - 40, 0)).toBe(true);
    expect(isVirtualAtBottom(layout, 26, 500, 26 + 980 + 20 - 500 - 60, 0, 100)).toBe(true);
    // 等待行计入底部
    expect(isVirtualAtBottom(layout, 26, 500, 26 + 980 + 60 + 20 - 500, 60)).toBe(true);
    expect(isVirtualAtBottom(layout, 26, 500, 26 + 980 + 60 + 20 - 500 - 100, 60)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DOM 行为（jsdom）
// ---------------------------------------------------------------------------

describe('Timeline 虚拟滚动（DOM）', () => {
  it('阈值边界：短会话保持全量渲染；跨过阈值后只挂载窗口行', async () => {
    const short = longHistory(VIRTUAL_THRESHOLD - 1, 'vt-thr');
    const { rerender } = renderTimeline(short, { sessionId: 'vt-thr' });
    expect(screen.queryByTestId('timeline-virtual')).toBeNull();
    // 短会话不启用窗口化：仍是历史分页（尾部一页 30 块全量挂载）
    const shortBlocks = screen.getAllByTestId('timeline-block');
    expect(shortBlocks).toHaveLength(30);
    expect(shortBlocks[0]).toHaveAttribute('data-block-index', '89');
    expect(shortBlocks[29]).toHaveAttribute('data-block-index', '118');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 89 条');

    const full = longHistory(VIRTUAL_THRESHOLD, 'vt-thr');
    rerender(timelineUi(full, { sessionId: 'vt-thr' }));
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    expect(screen.getByTestId('timeline-virtual')).toBeInTheDocument();
    const mounted = screen.getAllByTestId('timeline-block');
    expect(mounted.length).toBeLessThanOrEqual(30);
    expect(
      mounted.some((el) => el.getAttribute('data-block-index') === String(VIRTUAL_THRESHOLD - 1)),
    ).toBe(true);
    // 首屏之前的行不挂载
    expect(document.querySelector('[data-block-index="0"]')).toBeNull();
    expect(screen.queryByText('消息 0')).not.toBeInTheDocument();
  });

  it('1000 块：容器高度反映全部已加载内容，滚动时窗口跟随且 DOM 行数受控', async () => {
    const blocks = longHistory(1000, 'vt-win');
    renderTimeline(blocks, { sessionId: 'vt-win' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    const virtual = screen.getByTestId('timeline-virtual');
    const tail = layoutOf(blocks.slice(970));
    // 尾部一页（30 行）的全部内容高度进入容器与 scrollHeight，而不是只算挂载的十几行
    expect(parseFloat(virtual.style.height)).toBe(tail.totalHeight);
    expect(viewport.scrollHeight).toBe(tail.totalHeight + VIRTUAL_BOTTOM_PADDING_PX);
    expect(viewport.scrollTop).toBe(ctrl.maxTop);
    expect(ctrl.maxTop).toBe(tail.totalHeight + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H);

    let rows = mountedRowIndices(viewport);
    expect(rows.length).toBeLessThanOrEqual(30);
    expect(rows[rows.length - 1]).toBe(29);
    expect(rowByBlockId(viewport, 'vt-win-a999')).not.toBeNull();

    // 滚到尾部页中段：窗口按视口位置重算，仅挂载附近行
    ctrl.setTop(1000);
    fireEvent.scroll(viewport);
    await settle();
    const idxMid = tail.indexAt(1000);
    const expectedStart = Math.max(0, idxMid - VIRTUAL_OVERSCAN_ROWS);
    const expectedEnd = Math.min(
      29,
      tail.indexAt(1000 + VIEWPORT_H - 0.5) + VIRTUAL_OVERSCAN_ROWS,
    );
    rows = mountedRowIndices(viewport);
    expect(rows[0]).toBe(expectedStart);
    expect(rows[rows.length - 1]).toBe(expectedEnd);
    expect(rows).toContain(idxMid);
    expect(rows).not.toContain(29);
    expect(new Set(rows).size).toBe(rows.length);
    expect(rows.length).toBeLessThanOrEqual(30);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
    // 挂载的块数据 = 绝对下标（visibleFrom 970 + 行号）
    const mountedBlockIndices = screen
      .getAllByTestId('timeline-block')
      .map((el) => Number(el.getAttribute('data-block-index')))
      .sort((a, b) => a - b);
    expect(mountedBlockIndices).toEqual(rows.map((r) => 970 + r));
    expect(document.querySelector('[data-block-index="0"]')).toBeNull();
    expect(document.querySelector('[data-block-index="999"]')).toBeNull();

    // 向上加载更早两页：视觉锚点不跳（scrollTop 增加新插入行的总高）
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    await settle();
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    await settle();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 910 条');
    const addedHeight = layoutOf(blocks.slice(910, 970)).totalHeight;
    expect(viewport.scrollTop).toBe(1000 + addedHeight);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 已加载 90 行（910..999）时滚到中段：挂载行仍远少于 90
    ctrl.setTop(3000);
    fireEvent.scroll(viewport);
    await settle();
    const loaded = layoutOf(blocks.slice(910));
    const idx90 = loaded.indexAt(3000);
    rows = mountedRowIndices(viewport);
    expect(rows.length).toBeLessThanOrEqual(30);
    expect(rows).toContain(idx90);
    expect(rows).not.toContain(0);
    expect(rows).not.toContain(89);
    expect(rowByBlockId(viewport, blocks[910 + idx90]!.id)).not.toBeNull();
    expect(document.querySelector('[data-block-index="999"]')).toBeNull();

    // 滚到底：最后一行挂载、回到底部按钮消失
    ctrl.setTop(ctrl.maxTop);
    fireEvent.scroll(viewport);
    await settle();
    rows = mountedRowIndices(viewport);
    expect(rows[rows.length - 1]).toBe(89);
    expect(rowByBlockId(viewport, 'vt-win-a999')).not.toBeNull();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
  });

  it('流式：贴底跟随新增/尾部增长；上翻暂停；回到底部按钮恢复跟随', async () => {
    const base = longHistory(1000, 'vt-follow');
    const { rerender } = renderTimeline(base, { sessionId: 'vt-follow' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    expect(viewport.scrollTop).toBe(ctrl.maxTop);

    // 1) 贴底时新增块：窗口与 scrollTop 跟随新内容底部
    const withNew = [...base, b({ id: 'stream-new', kind: 'assistant', text: '流式新回复' })];
    rerender(timelineUi(withNew, { sessionId: 'vt-follow' }));
    const newMax = layoutOf(withNew.slice(970)).totalHeight + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H;
    await waitFor(() => expect(viewport.scrollTop).toBe(newMax));
    expect(rowByBlockId(viewport, 'stream-new')).not.toBeNull();
    expect(screen.getByText('流式新回复')).toBeInTheDocument();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 2) 贴底时最后一块流式增长：行高估算增长后仍保持贴底
    const grownText = '流式新回复'.repeat(40);
    const grown = withNew.map((blk) =>
      blk.id === 'stream-new' ? { ...blk, text: grownText } : blk,
    );
    rerender(timelineUi(grown, { sessionId: 'vt-follow' }));
    const grownMax = layoutOf(grown.slice(970)).totalHeight + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H;
    expect(grownMax).toBeGreaterThan(newMax);
    await waitFor(() => expect(viewport.scrollTop).toBe(grownMax));
    expect(rowByBlockId(viewport, 'stream-new')).not.toBeNull();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 3) 上翻阅读：暂停跟随；新增块不改变 scrollTop，也不挂载新块
    ctrl.setTop(ctrl.maxTop - 1200);
    fireEvent.scroll(viewport);
    await settle();
    const pausedTop = viewport.scrollTop;
    expect(pausedTop).toBe(grownMax - 1200);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    const appended = [
      ...grown,
      b({ id: 'stream-later', kind: 'assistant', text: '上翻后新回复' }),
    ];
    rerender(timelineUi(appended, { sessionId: 'vt-follow' }));
    await settle();
    expect(viewport.scrollTop).toBe(pausedTop);
    expect(rowByBlockId(viewport, 'stream-later')).toBeNull();
    expect(screen.queryByText('上翻后新回复')).not.toBeInTheDocument();
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 4) 点「回到底部」：恢复跟随、新块可见、按钮消失
    fireEvent.click(screen.getByTestId('scroll-to-bottom'));
    const finalMax =
      layoutOf(appended.slice(970)).totalHeight + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H;
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(finalMax);
      expect(rowByBlockId(viewport, 'stream-later')).not.toBeNull();
    });
    expect(screen.getByText('上翻后新回复')).toBeInTheDocument();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(30);
  });

  it('大纲跳转：目标在更早未展开页或窗口外时，先展开页再滚动定位并高亮', async () => {
    const blocks = turnHistory(1000);
    renderTimeline(blocks, { sessionId: 'vt-jump' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    expect(screen.getAllByTestId('turn-outline-dot')).toHaveLength(100);

    // 跳到被分页折叠的回合 20（块 200；初始 from=970）：展开到 from=190 后定位
    fireEvent.click(screen.getAllByTestId('turn-outline-dot')[20]!);
    await waitFor(() => {
      expect(rowByBlockId(viewport, 'u200')).not.toBeNull();
      expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 190 条');
    });
    await settle();
    const loaded = layoutOf(blocks.slice(190));
    const targetTop = loaded.offsetOf(200 - 190);
    expect(viewport.scrollTop).toBe(targetTop - 80);
    expect(rowTop(viewport, 'u200')).toBe(targetTop);
    expect(rowTop(viewport, 'u200') - viewport.scrollTop).toBe(80);
    // 目标行挂载；更早的行在窗口之外未挂载；DOM 行数受控
    expect(document.querySelector('[data-block-id="u190"]')).toBeNull();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
    let dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[20]).toHaveAttribute('data-active', 'true');
    expect(dots[19]).toHaveAttribute('data-active', 'false');
    expect(dots[21]).toHaveAttribute('data-active', 'false');

    // 跳到已加载范围内的远端回合 99（块 990）：无需再展开页，窗口直接跳过去
    fireEvent.click(screen.getAllByTestId('turn-outline-dot')[99]!);
    await waitFor(() => expect(rowByBlockId(viewport, 'u990')).not.toBeNull());
    await settle();
    const targetTop99 = loaded.offsetOf(990 - 190);
    expect(viewport.scrollTop).toBe(targetTop99 - 80);
    expect(rowTop(viewport, 'u990') - viewport.scrollTop).toBe(80);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
    dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[99]).toHaveAttribute('data-active', 'true');
    expect(dots[20]).toHaveAttribute('data-active', 'false');

    // 跳回最早的回合 0（块 0）：从 from=190 逐页展开到 0
    fireEvent.click(screen.getAllByTestId('turn-outline-dot')[0]!);
    await waitFor(() => {
      expect(rowByBlockId(viewport, 'u0')).not.toBeNull();
      expect(screen.queryByTestId('timeline-load-earlier')).toBeNull();
    });
    await settle();
    expect(viewport.scrollTop).toBe(0);
    expect(rowTop(viewport, 'u0')).toBe(0);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
    expect(document.querySelector('[data-block-id="u990"]')).toBeNull();
    dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[0]).toHaveAttribute('data-active', 'true');
  });

  it('动态行高：视口上方行变高时补偿 scrollTop 不跳动；下方行变高不影响阅读位置', async () => {
    const blocks = longHistory(1000, 'vt-dyn');
    const { rerender } = renderTimeline(blocks, { sessionId: 'vt-dyn' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    // 展开两页（910..999，共 90 行），再滚到中段
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    await settle();
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    await settle();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 910 条');

    ctrl.setTop(3000);
    fireEvent.scroll(viewport);
    await settle();
    const base = layoutOf(blocks.slice(910));
    const anchorIdx = base.indexAt(3000);
    const anchorId = blocks[910 + anchorIdx]!.id;
    const anchorOffset = 3000 - base.offsetOf(anchorIdx);
    const anchorVisualOffset = base.offsetOf(anchorIdx) - 3000; // 负数：行顶部在视口上方
    const growIdx = anchorIdx - 1;
    const growEl = rowAt(viewport, growIdx);
    expect(growEl).not.toBeNull();
    const growId = growEl!.getAttribute('data-block-id')!;
    const growBase = estimateRowHeight(blocks[910 + growIdx]!);
    mockRowHeight(growEl!, growBase + 200);

    // 重渲染触发实测：上方行 +200px，anchor 行被下推 200px，scrollTop 同步 +200
    rerender(timelineUi([...blocks], { sessionId: 'vt-dyn' }));
    await settle();
    const afterGrow = layoutOf(blocks.slice(910));
    afterGrow.setMeasured(growId, growBase + 200);
    const expectedTop = afterGrow.offsetOf(anchorIdx) + anchorOffset;
    expect(expectedTop).toBe(3000 + 200);
    expect(viewport.scrollTop).toBe(expectedTop);
    const anchorEl = rowByBlockId(viewport, anchorId)!;
    expect(anchorEl).not.toBeNull();
    expect(parseFloat(anchorEl.style.top)).toBe(afterGrow.offsetOf(anchorIdx));
    // 锚点行相对视口的视觉位置不变（不跳动）
    expect(parseFloat(anchorEl.style.top) - viewport.scrollTop).toBe(anchorVisualOffset);
    // 稳定后不继续漂移
    await settle();
    expect(viewport.scrollTop).toBe(expectedTop);

    // 下方行 +300px：不影响 anchor 行位置，scrollTop 保持不动
    const belowIdx = anchorIdx + 1;
    const belowEl = rowAt(viewport, belowIdx);
    expect(belowEl).not.toBeNull();
    const belowBase = estimateRowHeight(blocks[910 + belowIdx]!);
    mockRowHeight(belowEl!, belowBase + 300);
    rerender(timelineUi([...blocks], { sessionId: 'vt-dyn' }));
    await settle();
    expect(viewport.scrollTop).toBe(expectedTop);
    const anchorEl2 = rowByBlockId(viewport, anchorId)!;
    expect(parseFloat(anchorEl2.style.top) - viewport.scrollTop).toBe(anchorVisualOffset);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
  });

  it('滚动记忆：切走再切回恢复已加载页、锚点/像素位置与贴底跟随状态', async () => {
    const A = longHistory(400, 'vt-rest-a');
    const B = longHistory(5, 'vt-rest-b');
    const { rerender } = renderTimeline(A, { sessionId: 'vt-rest-a' });
    let viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    // A：展开两页（310..399 共 90 行）并停在中段 5000
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    await settle();
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    await settle();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 310 条');
    ctrl.setTop(5000);
    fireEvent.scroll(viewport);
    await settle();
    const rowsModel = layoutOf(A.slice(310));
    const anchorIdx = rowsModel.indexAt(5000);
    const anchorId = A[310 + anchorIdx]!.id;
    const anchorVisualOffset = rowsModel.offsetOf(anchorIdx) - 5000;
    expect(anchorVisualOffset).toBeLessThan(0);

    // 切到短会话 B 再切回 A：已加载范围与阅读位置一并恢复
    rerender(timelineUi(B, { sessionId: 'vt-rest-b' }));
    expect(screen.queryByTestId('timeline-virtual')).toBeNull();
    rerender(timelineUi(A, { sessionId: 'vt-rest-a' }));
    await waitFor(() => {
      expect(screen.getByTestId('timeline-virtual')).toBeInTheDocument();
      expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 310 条');
      expect(rowByBlockId(viewport, anchorId)).not.toBeNull();
      expect(viewport.scrollTop).toBe(5000);
    });
    expect(
      parseFloat(rowByBlockId(viewport, anchorId)!.style.top) - viewport.scrollTop,
    ).toBe(anchorVisualOffset);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
    expect(screen.getAllByTestId('timeline-block').length).toBeLessThanOrEqual(40);

    // 滚到底后切走再切回：直接落底并恢复跟随（不出现回到底部按钮）
    ctrl.setTop(ctrl.maxTop);
    fireEvent.scroll(viewport);
    await settle();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    expect(rowByBlockId(viewport, A[399]!.id)).not.toBeNull();

    rerender(timelineUi(B, { sessionId: 'vt-rest-b' }));
    rerender(timelineUi(A, { sessionId: 'vt-rest-a' }));
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(ctrl.maxTop);
      expect(rowByBlockId(viewport, A[399]!.id)).not.toBeNull();
    });
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 310 条');
    expect(screen.getAllByTestId('timeline-block').length).toBeLessThanOrEqual(40);
  });

  it('清空回空态后再回来：恢复保存的锚点；虚拟模式内截断到更少块时窗口与贴底复位', async () => {
    const sessionId = 'vt-clear';
    const initial = longHistory(200, 'vt-clear');
    const { rerender } = renderTimeline(initial, { sessionId });
    let viewport = screen.getByTestId('timeline-viewport');
    let ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    ctrl.setTop(1200);
    fireEvent.scroll(viewport);
    await settle();
    const model = layoutOf(initial.slice(170));
    const anchorIdx = model.indexAt(1200);
    const anchorId = initial[170 + anchorIdx]!.id;
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 清空 → 空态（虚拟容器与行全部卸载）
    rerender(timelineUi([], { sessionId }));
    expect(screen.getByText('还没有消息，发一句话开始')).toBeInTheDocument();
    expect(screen.queryByTestId('timeline-virtual')).toBeNull();
    expect(screen.queryAllByTestId('timeline-block')).toHaveLength(0);

    // 内容回来（新的视口元素）：恢复锚点与已加载范围
    rerender(timelineUi(initial, { sessionId }));
    viewport = screen.getByTestId('timeline-viewport');
    ctrl = installVirtualViewport(viewport);
    await waitFor(() => {
      expect(screen.getByTestId('timeline-virtual')).toBeInTheDocument();
      expect(rowByBlockId(viewport, anchorId)).not.toBeNull();
      expect(viewport.scrollTop).toBe(1200);
    });
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 170 条');
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
    expect(screen.getAllByTestId('timeline-block').length).toBeLessThanOrEqual(30);
  });

  it('虚拟模式内历史截断（1000→500）：已加载页夹紧、scrollTop 归零、窗口回到尾部并贴底', async () => {
    const blocks = longHistory(1000, 'vt-trunc');
    const { rerender } = renderTimeline(blocks, { sessionId: 'vt-trunc' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    ctrl.setTop(1000);
    fireEvent.scroll(viewport);
    await settle();
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    const truncated = longHistory(500, 'vt-trunc');
    rerender(timelineUi(truncated, { sessionId: 'vt-trunc' }));
    await settle();
    // 仍为虚拟模式：from 从 970 夹到 499，只渲染最后一块；窗口与贴底状态复位
    expect(screen.getByTestId('timeline-virtual')).toBeInTheDocument();
    const mounted = screen.getAllByTestId('timeline-block');
    expect(mounted).toHaveLength(1);
    expect(mounted[0]).toHaveAttribute('data-block-index', '499');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 499 条');
    expect(viewport.scrollTop).toBe(0);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    // 再追加到 700 块：从夹紧后的 499 继续，窗口在尾部、贴底跟随
    const grown = longHistory(700, 'vt-trunc');
    rerender(timelineUi(grown, { sessionId: 'vt-trunc' }));
    await settle();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 499 条');
    const lastIdx = 699;
    await waitFor(() => {
      expect(rowByBlockId(viewport, 'vt-trunc-a699')).not.toBeNull();
      expect(viewport.scrollTop).toBe(ctrl.maxTop);
    });
    expect(
      screen
        .getAllByTestId('timeline-block')
        .some((el) => el.getAttribute('data-block-index') === String(lastIdx)),
    ).toBe(true);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
  });

  it('等待提示在虚拟模式下作为独立行渲染并计入底部高度，行数仍受控', async () => {
    const blocks = longHistory(1000, 'vt-wait');
    renderTimeline(blocks, { sessionId: 'vt-wait', waiting: true, streaming: true });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    expect(screen.getByTestId('timeline-waiting-row')).toBeInTheDocument();
    expect(rowByBlockId(viewport, 'vt-wait-a999')).not.toBeNull();
    const tail = layoutOf(blocks.slice(970));
    const expectedMax =
      tail.totalHeight + WAITING_HINT_ESTIMATE_PX + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H;
    expect(ctrl.maxTop).toBe(expectedMax);
    expect(viewport.scrollTop).toBe(expectedMax);
    expect(screen.getAllByTestId('timeline-block').length).toBeLessThanOrEqual(30);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
  });

  it('2000 块压力：首屏挂载与 DOM 节点受控，逐页展开与滚动后仍不爆炸', async () => {
    const blocks = stressHistory(2000);
    const started = performance.now();
    const { container, rerender } = renderTimeline(blocks, { sessionId: 'vt-stress' });
    const firstScreenMs = performance.now() - started;
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    const rowsAtBottom = mountedRowIndices(viewport);
    expect(rowsAtBottom.length).toBeLessThanOrEqual(30);
    expect(rowsAtBottom[rowsAtBottom.length - 1]).toBe(29);
    expect(container.querySelectorAll('[data-testid="timeline-block"]').length).toBeLessThanOrEqual(
      30,
    );
    expect(container.querySelectorAll('[data-vrow-id]').length).toBeLessThanOrEqual(40);
    const nodesAtBottom = container.querySelectorAll('*').length;
    // 2000 块若全量挂载会有数万节点；虚拟化后只保留窗口行与大纲（此处无回合）
    expect(nodesAtBottom).toBeLessThan(2000);
    expect(rowByBlockId(viewport, 's-a1999')).not.toBeNull();
    expect(document.querySelector('[data-block-id="s-u0"]')).toBeNull();

    // 滚动到尾部页中段：行数保持受控
    ctrl.setTop(1000);
    fireEvent.scroll(viewport);
    await settle();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(30);
    expect(mountedRowIndices(viewport)).not.toContain(29);

    // 逐页展开 10 页（从 1970 到 1670）：已加载 330 行，但挂载仍只有窗口附近
    for (let i = 0; i < 10; i += 1) {
      fireEvent.click(screen.getByTestId('timeline-load-earlier'));
      await settle();
    }
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 1670 条');
    const expanded = layoutOf(blocks.slice(1670));
    expect(parseFloat(screen.getByTestId('timeline-virtual').style.height)).toBe(
      expanded.totalHeight,
    );
    expect(viewport.scrollHeight).toBe(expanded.totalHeight + VIRTUAL_BOTTOM_PADDING_PX);
    const rowsAfterExpand = mountedRowIndices(viewport);
    expect(rowsAfterExpand.length).toBeLessThanOrEqual(40);
    expect(rowsAfterExpand.every((r) => r >= 0 && r < 330)).toBe(true);
    expect(container.querySelectorAll('[data-testid="timeline-block"]').length).toBeLessThanOrEqual(
      40,
    );
    // 已加载范围内滚动：窗口跟随
    ctrl.setTop(500);
    fireEvent.scroll(viewport);
    await settle();
    const rowsTop = mountedRowIndices(viewport);
    expect(rowsTop.length).toBeLessThanOrEqual(40);
    expect(rowsTop[0]).toBe(0);
    expect(rowByBlockId(viewport, 's-u1670')).not.toBeNull();

    // 贴底后追加一块：跟随新底部
    ctrl.setTop(ctrl.maxTop);
    fireEvent.scroll(viewport);
    await settle();
    const grown = [...blocks, b({ id: 'stress-new', kind: 'assistant', text: '最后一条流式回复' })];
    rerender(timelineUi(grown, { sessionId: 'vt-stress' }));
    await settle();
    const newMax =
      layoutOf(grown.slice(1670)).totalHeight + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H;
    await waitFor(() => expect(viewport.scrollTop).toBe(newMax));
    expect(rowByBlockId(viewport, 'stress-new')).not.toBeNull();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);

    const totalMs = performance.now() - started;
    console.log(
      `[perf] 2000 blocks: firstScreen=${firstScreenMs.toFixed(0)}ms total=${totalMs.toFixed(
        0,
      )}ms nodes=${nodesAtBottom} mountedRows=${rowsAtBottom.length}`,
    );
    expect(firstScreenMs).toBeLessThan(5000);
  }, 30_000);

  it('分叉分隔线：挂在命中用户块的虚拟行内、估算高度计入分隔线且不破坏贴底定位', async () => {
    const blocks = longHistory(130, 'fork');
    // forkRecord 63 → 用户块 fork-u126（尾页 100..129 内、行下标 26，贴底时已挂载）
    const fork = {
      sourceSessionId: 'src',
      sourceTitle: '来源会话',
      forkRecord: 63,
      forkedAt: 1,
    };
    const { container, rerender } = renderTimeline(blocks, { sessionId: 'vt-fork', fork });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    const rows = blocks.slice(100);
    const forkRow = rowByBlockId(viewport, 'fork-u126')!;
    expect(forkRow).not.toBeNull();
    expect(forkRow).toHaveClass('mew-vrow');
    const divider = forkRow.querySelector<HTMLElement>('[data-testid="fork-divider"]')!;
    expect(divider).not.toBeNull();
    expect(divider).toHaveTextContent('分叉自「来源会话」· 从此处继续');
    // 分隔线在用户块之前，且同处一个 .mew-vrow（随行一起测量高度）
    const userBlock = forkRow.querySelector<HTMLElement>(
      '[data-testid="timeline-block"][data-block-id="fork-u126"]',
    )!;
    expect(userBlock).not.toBeNull();
    expect(
      divider.compareDocumentPosition(userBlock) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByTestId('fork-divider')).toHaveLength(1);

    // 模型：命中行估算 +34，其自身 top 不变、后续行顺延；容器总高包含分隔线
    const plain = layoutOf(rows);
    const forked = new VirtualLayout();
    forked.sync(rows, new Map([['fork-u126', 34]]));
    expect(forked.heightOf('fork-u126')).toBe((plain.heightOf('fork-u126') ?? 0) + 34);
    expect(rowTop(viewport, 'fork-u126')).toBe(plain.offsetOf(26));
    expect(rowTop(viewport, 'fork-a127')).toBe(plain.offsetOf(27) + 34);
    expect(parseFloat(screen.getByTestId('timeline-virtual').style.height)).toBe(
      forked.totalHeight,
    );
    expect(viewport.scrollHeight).toBe(forked.totalHeight + VIRTUAL_BOTTOM_PADDING_PX);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);

    // 贴底追加新块：仍跟随新底部，分隔线计数与行数保持受控
    const grown = [...blocks, b({ id: 'fork-new', kind: 'assistant', text: '新回复' })];
    rerender(timelineUi(grown, { sessionId: 'vt-fork', fork }));
    await settle();
    await waitFor(() => expect(viewport.scrollTop).toBe(ctrl.maxTop));
    expect(rowByBlockId(viewport, 'fork-new')).not.toBeNull();
    expect(screen.getAllByTestId('fork-divider')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="timeline-block"]').length).toBeLessThanOrEqual(
      40,
    );
  });

  it('分叉分隔线：目标块在更早未展开页时先不渲染，展开到该页并滚到顶部后出现在用户块上方', async () => {
    // 130 块：尾页 100..129；fork 目标 record 5 → 用户块 fork-u10（下标 10，更早页）
    const blocks = longHistory(130, 'fork');
    const fork = {
      sourceSessionId: 'src',
      sourceTitle: '更早的会话',
      forkRecord: 5,
      forkedAt: 1,
    };
    renderTimeline(blocks, { sessionId: 'vt-fork-earlier', fork });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    expect(screen.queryByTestId('fork-divider')).not.toBeInTheDocument();

    // 加载更早 3 页：100 → 70 → 40 → 10；目标块 fork-u10 成为已加载范围第 0 行
    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(screen.getByTestId('timeline-load-earlier'));
      await settle();
    }
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 10 条');
    // 滚到顶部使目标行进入窗口：分隔线随行挂载并位于用户块上方
    ctrl.setTop(0);
    fireEvent.scroll(viewport);
    await settle();
    const forkRow = rowByBlockId(viewport, 'fork-u10')!;
    expect(forkRow).not.toBeNull();
    const divider = forkRow.querySelector<HTMLElement>('[data-testid="fork-divider"]')!;
    expect(divider).not.toBeNull();
    expect(divider).toHaveTextContent('分叉自「更早的会话」· 从此处继续');
    const userBlock = forkRow.querySelector<HTMLElement>(
      '[data-testid="timeline-block"][data-block-id="fork-u10"]',
    )!;
    expect(
      divider.compareDocumentPosition(userBlock) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getAllByTestId('fork-divider')).toHaveLength(1);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
  });
});
