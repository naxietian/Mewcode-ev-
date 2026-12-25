/**
 * 1000 块渲染烟测（N3 的 jsdom 近似）。
 *
 * 真帧率要在浏览器里量（checklist AC8）；这里只防"块数一多就渲染爆炸"的回归：
 * 渲染 1000 个工具卡必须在 8 秒内完成，且不抛错。
 */
import { expect, it } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Timeline } from '../components/Timeline';
import type { Block } from '../stores/reduce';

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

it('1000 个工具卡渲染在 8 秒内完成', () => {
  const blocks = makeBlocks(1000);
  const started = performance.now();
  const { container } = render(
    <MantineProvider>
      <Timeline blocks={blocks} decisions={{}} onDecide={() => undefined} onAnswer={() => undefined} />
    </MantineProvider>,
  );
  // 历史分页后初始只挂载尾部一页（30 块）；逐页「加载更早」直到 1000 块全部挂载，
  // 继续验证全量渲染不爆炸（同时覆盖反复展开更早页的路径）。
  let loadEarlier = container.querySelector<HTMLButtonElement>(
    '[data-testid="timeline-load-earlier"]',
  );
  while (loadEarlier) {
    fireEvent.click(loadEarlier);
    loadEarlier = container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-load-earlier"]',
    );
  }
  const elapsed = performance.now() - started;
  // 输出到控制台，验收脚本会记录这个数字
  console.log(`[perf] 1000 blocks render: ${elapsed.toFixed(0)}ms`);
  expect(container.querySelectorAll('[data-testid="tool-card"]').length).toBe(1000);
  expect(elapsed).toBeLessThan(8000);
}, 20_000);