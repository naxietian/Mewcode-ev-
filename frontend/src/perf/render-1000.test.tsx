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

  // 初始只加载尾部一页（30 行）：即使 1000 块也只会挂载视口附近的行。
  const initialToolCards = container.querySelectorAll('[data-testid="tool-card"]').length;
  expect(initialToolCards).toBeGreaterThan(0);
  expect(initialToolCards).toBeLessThanOrEqual(30);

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

  // 容器高度反映全部 1000 行（每行工具卡估算 64+36+14=114px）。
  const allLayout = new VirtualLayout();
  allLayout.sync(blocks);
  const virtual = screen.getByTestId('timeline-virtual');
  expect(parseFloat(virtual.style.height)).toBe(allLayout.totalHeight);
  expect(allLayout.totalHeight).toBe(1000 * 114);

  // 关键断言：全部展开后 DOM 中仍只有窗口附近的工具卡（不是 1000 张）。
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
  expect(mounted).not.toContain(999);
  expect(container.querySelectorAll('[data-testid="tool-card"]').length).toBeLessThanOrEqual(80);

  const elapsed = performance.now() - started;
  // 输出到控制台，验收脚本会记录这些数字
  console.log(
    `[perf] 1000 blocks virtualized: ${elapsed.toFixed(0)}ms expandedRows=${expandedToolCards} mountedAfterScroll=${mounted.length} domNodes=${container.querySelectorAll('*').length}`,
  );
  expect(elapsed).toBeLessThan(8000);
}, 20_000);
