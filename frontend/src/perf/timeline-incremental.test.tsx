/**
 * 增量渲染 / 滚动节流 / 搜索跳转准确性的回归测试（jsdom）。
 *
 * 把 Markdown 替换成可计数的替身：BlockView 被 memo 命中时 Markdown 不会被调用，
 * 所以「正文渲染次数」就是「有多少个已完成块被重新渲染」的精确代理指标。
 * 几何沿用 virtualTimeline 的估算模型（与 virtual-timeline.test.tsx 相同的受控视口）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Timeline, type TimelineProps } from '../components/Timeline';
import { TIMELINE_JUMP_EVENT } from '../lib/timelineJump';
import type { Block } from '../stores/reduce';
import { VIRTUAL_BOTTOM_PADDING_PX, VirtualLayout } from './virtualTimeline';

const mdCounters = vi.hoisted(() => ({
  renders: new Map<string, number>(),
  total: 0,
}));

// 替身不渲染真实 Markdown 语法，只记录「哪个正文被渲染了几次」；真实解析由 Markdown.test.tsx 覆盖。
vi.mock('../components/Markdown', async () => {
  const { createElement } = await import('react');
  return {
    Markdown: ({ text }: { text: string }) => {
      mdCounters.renders.set(text, (mdCounters.renders.get(text) ?? 0) + 1);
      mdCounters.total += 1;
      return createElement('div', { 'data-testid': 'md-stub', 'data-md-text': text }, text);
    },
  };
});

const VIEWPORT_H = 800;

beforeEach(() => {
  mdCounters.renders.clear();
  mdCounters.total = 0;
});

afterEach(() => {
  cleanup();
});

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

/** 每 10 块一个回合（用户记录块在下标 0,10,20...），共 100 回合，用于搜索/大纲跳转。 */
function turnHistory(count: number): Block[] {
  return Array.from({ length: count }, (_, i) =>
    i % 10 === 0
      ? b({ id: `u${i}`, kind: 'user', text: `问题 ${i}`, record: i / 10 })
      : b({ id: `a${i}`, kind: 'assistant', text: `回复 ${i}` }),
  );
}

/**
 * 工具折叠场景（1040 块）：
 * - 0..959：480 对用户/助手消息（q0/a0 … q479/a479，用户块带 record）
 * - 960..1019：60 个连续已完成工具（t960..t1019）
 * - 1020..1039：10 对尾部用户/助手消息
 * 初始只加载尾部一页（1010 起）：1010..1019 是 10 个工具折叠成的组 `grp:t1010`。
 */
function toolHistory(): Block[] {
  const blocks: Block[] = [];
  for (let i = 0; i < 480; i += 1) {
    blocks.push(b({ id: `q${i}`, kind: 'user', text: `问题 ${i}`, record: i }));
    blocks.push(b({ id: `a${i}`, kind: 'assistant', text: `答复 ${i}` }));
  }
  for (let i = 0; i < 60; i += 1) {
    blocks.push(
      b({
        id: `t${960 + i}`,
        kind: 'tool',
        toolId: `tool-${960 + i}`,
        toolName: 'Bash',
        args: { cmd: `echo ${960 + i}` },
        output: 'ok',
        outputStream: 'stdout',
        isError: false,
        elapsed: 3,
      }),
    );
  }
  for (let i = 0; i < 10; i += 1) {
    blocks.push(b({ id: `tu${i}`, kind: 'user', text: `尾消息 ${i}` }));
    blocks.push(b({ id: `ta${i}`, kind: 'assistant', text: `尾回复 ${i}` }));
  }
  return blocks;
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

/** 与 virtual-timeline.test.tsx 相同的受控视口：scrollHeight 来自虚拟容器高度 + 底部内边距。 */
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

function rowTop(viewport: HTMLElement, id: string): number {
  const el = rowByBlockId(viewport, id);
  if (!el) throw new Error(`未挂载行 ${id}`);
  return parseFloat(el.style.top || '0');
}

function dispatchJump(detail: { blockId?: string; record?: number; blockIndex?: number }): void {
  fireEvent(
    window,
    new CustomEvent(TIMELINE_JUMP_EVENT, {
      detail,
    }),
  );
}

describe('增量渲染与滚动节流', () => {
  it('1000 块流式追加：已完成块不重渲染，只渲染变化的尾块与新块', async () => {
    const base = longHistory(1000, 'inc');
    const { rerender } = renderTimeline(base, { sessionId: 'inc-stream', streaming: true });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    // 首屏：只挂载尾部一页（30 行），正文各渲染一次
    expect(mdCounters.renders.get('回复 999')).toBe(1);
    const rowsBefore = mountedRowIndices(viewport);
    expect(rowsBefore.length).toBeGreaterThan(0);
    expect(rowsBefore.length).toBeLessThanOrEqual(30);
    const beforeCounts = new Map(mdCounters.renders);
    const beforeTotal = mdCounters.total;

    // 1) 尾块流式增长（仍为单行估算、不改窗口）：只有该块重渲染一次
    const grown = [...base.slice(0, 999), { ...base[999]!, text: '回复 999，流式追加内容' }];
    rerender(timelineUi(grown, { sessionId: 'inc-stream', streaming: true }));
    await settle();

    expect(mdCounters.renders.get('回复 999，流式追加内容')).toBe(1);
    expect(mdCounters.renders.get('回复 999')).toBe(1); // 旧正文不再渲染
    for (const [text, count] of beforeCounts) {
      expect(mdCounters.renders.get(text)).toBe(count);
    }
    expect(mdCounters.total - beforeTotal).toBe(1);
    expect(mountedRowIndices(viewport)).toEqual(rowsBefore);

    // 2) 追加新用户/助手块：旧行保持挂载且不重渲染，只有新助手块渲染一次
    const totalBeforeAppend = mdCounters.total;
    const countsBeforeAppend = new Map(mdCounters.renders);
    const appended = [
      ...grown,
      b({ id: 'inc-u1000', kind: 'user', text: '消息 1000' }),
      b({ id: 'inc-a1001', kind: 'assistant', text: '回复 1001 流式' }),
    ];
    rerender(timelineUi(appended, { sessionId: 'inc-stream', streaming: true }));
    const newMax =
      layoutOf(appended.slice(970)).totalHeight + VIRTUAL_BOTTOM_PADDING_PX - VIEWPORT_H;
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(newMax);
    });
    await settle();

    expect(rowByBlockId(viewport, 'inc-a1001')).not.toBeNull();
    expect(mdCounters.renders.get('回复 1001 流式')).toBe(1);
    expect(mdCounters.total - totalBeforeAppend).toBe(1);
    for (const [text, count] of countsBeforeAppend) {
      expect(mdCounters.renders.get(text)).toBe(count);
    }
    // 没有任何旧行被渲染两次（窗口移动没有导致重新挂载重渲染）
    expect(Math.max(...mdCounters.renders.values())).toBe(1);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(30);
  });

  it('同一帧内连续滚动只按最终位置重算一次窗口（rAF 合并），中间窗口不渲染', async () => {
    const blocks = longHistory(1000, 'thr');
    renderTimeline(blocks, { sessionId: 'thr-scroll' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();

    // 先滚到中段（top=500，窗口 0..20），等帧稳定后记下基线与已渲染计数
    ctrl.setTop(500);
    fireEvent.scroll(viewport);
    await settle();
    const anchoredRows = mountedRowIndices(viewport);
    expect(anchoredRows[0]).toBe(0);
    expect(anchoredRows[anchoredRows.length - 1]).toBe(20);
    // 初始底部窗口(15..29)渲染过 991/993/997；锚点窗口(0..20)补挂行 0..14（971/973 各渲染一次）
    expect(mdCounters.renders.get('回复 971')).toBe(1);
    expect(mdCounters.renders.get('回复 973')).toBe(1);
    expect(mdCounters.renders.get('回复 991')).toBe(1);
    const countsAtAnchor = new Map(mdCounters.renders);
    const totalAtAnchor = mdCounters.total;

    // 同一帧内连续滚到多个位置再回到原位：rAF 合并后只按最终位置(500)判断窗口
    ctrl.setTop(1000);
    fireEvent.scroll(viewport);
    ctrl.setTop(1500);
    fireEvent.scroll(viewport);
    ctrl.setTop(900);
    fireEvent.scroll(viewport);
    ctrl.setTop(500);
    fireEvent.scroll(viewport);
    await settle();
    await settle();

    expect(viewport.scrollTop).toBe(500);
    expect(screen.queryByTestId('scroll-to-bottom')).not.toBeNull(); // 仍在底部之外
    // 逐事件同步重算窗口的旧实现会先渲染 1000/1500/900 处的窗口：行 0..3 与 21..29
    // 会被反复卸载/重挂载，导致这些正文的渲染次数增加。
    for (const text of ['回复 971', '回复 973', '回复 991', '回复 993', '回复 997']) {
      expect(mdCounters.renders.get(text)).toBe(countsAtAnchor.get(text));
    }
    expect(mdCounters.total).toBe(totalAtAnchor);
    expect(mountedRowIndices(viewport)).toEqual(anchoredRows);

    // 对照：下一帧最终停在其他窗口（top=1000 → 行 4..25）时会正常重算并挂载新窗口行
    ctrl.setTop(1000);
    fireEvent.scroll(viewport);
    await settle();
    await settle();
    expect(viewport.scrollTop).toBe(1000);
    expect(mountedRowIndices(viewport)).toContain(25);
    expect(rowByBlockId(viewport, 'thr-a995')).not.toBeNull();
  });
});

describe('搜索/大纲跳转准确性与折叠组展开', () => {
  it('record 跳转命中更早未加载页：按页展开后挂载目标并定位到顶部下方 80px，高亮不被重渲染冲掉', async () => {
    const blocks = turnHistory(1000);
    const { rerender } = renderTimeline(blocks, { sessionId: 'jump-record' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    expect(screen.queryByText(/还有 \d+ 条/)).not.toBeNull();
    expect(rowByBlockId(viewport, 'u200')).toBeNull();

    dispatchJump({ record: 20 });
    await waitFor(() => {
      expect(rowByBlockId(viewport, 'u200')).not.toBeNull();
    });
    await settle();

    // 目标块 200 = u200（record 20），分页从 970 展开到 190
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 190 条');
    const loaded = layoutOf(blocks.slice(190));
    const targetTop = loaded.offsetOf(200 - 190);
    expect(viewport.scrollTop).toBe(targetTop - 80);
    expect(rowTop(viewport, 'u200') - viewport.scrollTop).toBe(80);
    expect(rowByBlockId(viewport, 'u190')).toBeNull();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
    // 右侧大纲同步到目标回合
    const dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[20]).toHaveAttribute('data-active', 'true');

    // 模拟 App 搜索跳转后给目标块打上高亮 class：后续重渲染（同数据）不能把节点换掉
    const recordEl = viewport.querySelector<HTMLElement>('[data-record="20"]');
    expect(recordEl).not.toBeNull();
    recordEl!.classList.add('mew-search');
    rerender(timelineUi([...blocks], { sessionId: 'jump-record' }));
    await settle();
    expect(recordEl!.isConnected).toBe(true);
    expect(recordEl!.classList.contains('mew-search')).toBe(true);
    expect(rowByBlockId(viewport, 'u200')).not.toBeNull();
    expect(rowTop(viewport, 'u200') - viewport.scrollTop).toBe(80);
  });

  it('blockId 跳转命中更早页里折叠组内的工具块：自动展开组并挂载目标行', async () => {
    const blocks = toolHistory();
    renderTimeline(blocks, { sessionId: 'jump-group-unloaded' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    // 初始尾页只挂载折叠组行 grp:t1010 与尾部消息，目标工具行不存在
    expect(rowByBlockId(viewport, 't1000')).toBeNull();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 1010 条');

    dispatchJump({ blockId: 't1000' }); // 绝对下标 1000，位于更早页的 60 工具长串中
    await waitFor(() => {
      expect(rowByBlockId(viewport, 't1000')).not.toBeNull();
    });
    await settle();

    // visibleFrom 1010 → 980：工具串 980..1019 折叠成 grp:t980，但目标块需要展开组才有独立行
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 980 条');
    // 展开后组行 0（44px）后 t980..t1019 依次为行 1..40；t1000 是组内第 21 个（行 21）。
    expect(viewport.scrollTop).toBe(44 + 20 * 114 - 80);
    expect(rowTop(viewport, 't1000') - viewport.scrollTop).toBe(80);
    // 目标工具行已展开（组内成员行带 data-in-group）且只挂载窗口附近的行
    expect(rowByBlockId(viewport, 't1000')).toHaveAttribute('data-in-group', 'true');
    expect(
      viewport.querySelector('[data-testid="timeline-block"][data-block-id="t1000"]'),
    ).not.toBeNull();
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
    // 未加载页里更早的工具块仍不挂载
    expect(rowByBlockId(viewport, 't960')).toBeNull();
  });

  it('blockId 跳转命中当前页折叠组内的工具块：展开组并把目标滚到顶部下方 80px', async () => {
    const blocks = toolHistory();
    renderTimeline(blocks, { sessionId: 'jump-group-loaded' });
    const viewport = screen.getByTestId('timeline-viewport');
    const ctrl = installVirtualViewport(viewport);
    ctrl.primeBottom();
    await settle();
    expect(rowByBlockId(viewport, 't1015')).toBeNull();
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 1010 条');

    dispatchJump({ blockId: 't1015' }); // 绝对下标 1015，在当前页折叠组 grp:t1010 内
    await waitFor(() => {
      expect(rowByBlockId(viewport, 't1015')).not.toBeNull();
    });
    await settle();

    // 组内行：组行 0（44px）之后 t1010..t1019 依次为行 1..10，t1015 是行 6
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent('还有 1010 条');
    const groupRow = viewport.querySelector<HTMLElement>('[data-vrow-id="grp:t1010"]');
    expect(groupRow).not.toBeNull();
    expect(groupRow).toHaveAttribute('data-kind', 'tool-group');
    expect(rowByBlockId(viewport, 't1015')).toHaveAttribute('data-in-group', 'true');
    expect(rowTop(viewport, 't1015')).toBe(44 + 5 * 114);
    expect(viewport.scrollTop).toBe(44 + 5 * 114 - 80);
    expect(rowTop(viewport, 't1015') - viewport.scrollTop).toBe(80);
    expect(mountedRowIndices(viewport).length).toBeLessThanOrEqual(40);
    // 折叠组已展开：组内工具卡进入 DOM
    expect(screen.getAllByTestId('tool-card').length).toBeGreaterThan(0);
  });
});
