/**
 * 1000 块渲染烟测（jsdom 近似；真实帧率见 scripts/perf/timeline-stress.mjs）。
 *
 * 虚拟滚动落地后，这里防的是两类回归：
 * 1. 1000 个工具卡全部展开后，DOM 中仍只挂载视口附近的窗口行（远小于 1000），而不是全量挂载；
 * 2. 逐页「加载更早」直到完整历史展开、再滚到中段，挂载行数与耗时仍受控（不抛错、不爆炸）。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { expect, it } from 'vitest';
import { Timeline } from '../components/Timeline';
import { buildTimelineRowModel } from '../components/toolGrouping';
import type { Block } from '../stores/reduce';
import { VirtualLayout } from './virtualTimeline';

function makeBlocks(n: number): Block[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `b${i}`,
    kind: 'tool' as const,
    toolId: `t${i}`,
    toolName: 'Bash',
    args: { cmd: `echo ${i}` },
    output: `line ${i}`,
    outputStream: 'stdout' as const,
    isError: false,
    elapsed: 12,
  }));
}

it('1000 个工具卡：全部展开后 DOM 只挂载窗口行，滚动/展开耗时受控', async () => {
  const blocks = makeBlocks(1000);
  const started = performance.now();
  const { container } = render(
    <MantineProvider>
      <Timeline blocks={blocks} decisions={{}} onDecide={() => undefined} onAnswer={() => undefined} />
    </MantineProvider>,
  );
  const viewport = screen.getByTestId('timeline-viewport');
  // jsdom 没有布局：给出固定视口高度，让窗口按 800px 视口计算。
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 800 });

  // 初始只加载尾部一页（30 个连续完成的工具）：自动折叠成一条「已执行 30 个工具」汇总行。
  expect(container.querySelectorAll('[data-testid="tool-card"]').length).toBe(0);
  expect(container.querySelectorAll('[data-testid="tool-group"]').length).toBe(1);
  expect(screen.getByTestId('tool-group-toggle').getAttribute('aria-expanded')).toBe('false');

  // 逐页「加载更早」直到 1000 块全部进入已加载范围（970 / 30 → 33 次）。
  let clicks = 0;
  let loadEarlier = container.querySelector<HTMLButtonElement>(
    '[data-testid="timeline-load-earlier"]',
  );
  while (loadEarlier) {
    fireEvent.click(loadEarlier);
    clicks += 1;
    loadEarlier = container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-load-earlier"]',
    );
    expect(clicks).toBeLessThanOrEqual(40);
  }
  expect(clicks).toBe(33);
  expect(screen.queryByTestId('timeline-load-earlier')).not.toBeInTheDocument();

  // 1000 个连续完成工具折叠为单条汇总行：容器高度只需一条 30+14=44px 的行。
  const collapsed = buildTimelineRowModel(blocks, 0, new Set());
  expect(collapsed.rows).toHaveLength(1);
  expect(collapsed.rows[0]!.kind).toBe('tool-group');
  const groupId = collapsed.rows[0]!.id;
  const virtual = screen.getByTestId('timeline-virtual');
  const collapsedLayout = new VirtualLayout();
  collapsedLayout.sync(collapsed.rows);
  expect(parseFloat(virtual.style.height)).toBe(collapsedLayout.totalHeight);
  expect(collapsedLayout.totalHeight).toBe(44);
  expect(container.querySelectorAll('[data-testid="tool-group"]').length).toBe(1);

  // 点开汇总行：组头 + 1000 张工具卡 = 1001 行；虚拟窗口只挂载附近的工具卡。
  fireEvent.click(screen.getByTestId('tool-group-toggle'));
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  const expanded = buildTimelineRowModel(blocks, 0, new Set([groupId]));
  expect(expanded.rows).toHaveLength(1001);
  const allLayout = new VirtualLayout();
  allLayout.sync(expanded.rows);
  expect(parseFloat(virtual.style.height)).toBe(allLayout.totalHeight);
  // 汇总行 30+14，工具卡每行 64+36+14=114。
  expect(allLayout.totalHeight).toBe(44 + 1000 * 114);

  const expandedToolCards = container.querySelectorAll('[data-testid="tool-card"]').length;
  expect(expandedToolCards).toBeGreaterThan(0);
  expect(expandedToolCards).toBeLessThanOrEqual(80);
  expect(container.querySelectorAll('[data-testid="timeline-block"]').length).toBeLessThanOrEqual(80);

  // 滚到中段（第 500 行）：窗口跟随，中间行挂载、尾部行卸载，行数仍受控。
  const middle = 500;
  viewport.scrollTop = allLayout.offsetOf(middle);
  fireEvent.scroll(viewport);
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  const mounted = Array.from(
    viewport.querySelectorAll<HTMLElement>('[data-row-index]'),
  ).map((el) => Number(el.getAttribute('data-row-index')));
  expect(mounted.length).toBeGreaterThan(0);
  expect(mounted.length).toBeLessThanOrEqual(80);
  expect(mounted.some((i) => i >= middle - 10 && i <= middle + 10)).toBe(true);
  expect(mounted).not.toContain(1000);
  expect(container.querySelectorAll('[data-testid="tool-card"]').length).toBeLessThanOrEqual(80);

  const elapsed = performance.now() - started;
  // 输出到控制台，验收脚本会记录这些数字
  console.log(
    `[perf] 1000 blocks virtualized: ${elapsed.toFixed(0)}ms expandedRows=${expandedToolCards} mountedAfterScroll=${mounted.length} domNodes=${container.querySelectorAll('*').length}`,
  );
  expect(elapsed).toBeLessThan(8000);
}, 20_000);
