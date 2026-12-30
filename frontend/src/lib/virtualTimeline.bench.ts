/**
 * 长会话时间线虚拟滚动的 CPU 基准（vitest bench，纯计算，不渲染 DOM）。
 *
 * 运行：
 *   cd frontend && npm run bench                      # = vitest bench --run
 *   npm run bench -- src/lib/virtualTimeline.bench.ts # 只跑本文件
 *   npm run bench -- --reporter=json --outputFile=../scripts/perf/bench-result.json
 *
 * 说明：
 * - 基准覆盖 1000 / 5000 块两种规模的真实行模型与窗口计算路径：
 *   1. `buildTimelineRowModel`（`src/components/toolGrouping.ts`）：blocks → 渲染行 + 多张 index Map；
 *   2. `VirtualLayout.sync`（`src/perf/virtualTimeline.ts`）：行高估算 + 前缀和重建（`buildVirtualRows` 语义的布局构建，
 *      仓库内实际导出为 `VirtualLayout`，窗口计算为 `virtualWindowRange`）；
 *   3. `virtualWindowRange`：给定视口 scrollTop / 高度 / overscan，计算需要挂载的行窗口（每次滚动/渲染都会调用）；
 *   4. 组合路径：`buildTimelineRowModel → new VirtualLayout().sync → virtualWindowRange`（Timeline 一次渲染的纯计算部分）。
 * - 夹具为混合块（user / assistant / thinking / 连续工具段），连续工具段 ≥4 个会折叠为 tool-group；
 *   `expanded` 变体把最前面的组展开（模拟用户点开工具汇总行，行数显著增加）。
 * - 数值含义：vitest bench 输出 hz（次/秒）与 mean/median（毫秒/次）。吞吐 = 单次调用处理的行/块数 ÷ 平均耗时。
 *   基线记录见 `scripts/perf/README.md` 与 `scripts/perf/baseline.json`（机器相关，仅作回归参考，不设 CI 硬门禁）。
 * - Vitest 5 的 bench API：`bench` 不再是顶层导出，而是 `test` 回调的 fixture：
 *   `test(name, async ({ bench }) => { await bench(name, fn).run(runOptions) })`。
 */
import { describe, test } from 'vitest';
import { buildTimelineRowModel } from '../components/toolGrouping';
import { VirtualLayout, virtualWindowRange } from '../perf/virtualTimeline';
import type { Block } from '../stores/reduce';

/** 构造贴近真实会话的混合块：每轮 user → assistant → thinking → 1~8 个连续工具（其中 ≥4 的段会折叠成组）。 */
function mixedBlocks(n: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  let toolRuns = 0;
  while (blocks.length < n) {
    const turn = blocks.length;
    blocks.push({
      id: `u${i}`,
      kind: 'user',
      text: `第 ${turn} 轮用户消息：请检查项目里的测试状态并总结最近一次改动。`,
    });
    blocks.push({
      id: `a${i}`,
      kind: 'assistant',
      text:
        '好的，我先运行测试并查看最近改动，然后给出结论。这是一段用于行高估算的较长助手文本，' +
        '包含若干中文与 English 混合内容，用于覆盖 estimateRowHeight 的多行估算分支。',
    });
    blocks.push({ id: `t${i}`, kind: 'thinking', text: '先看测试结果，再决定是否要读文件。' });
    // 连续工具段：长度 1~8 循环，≥4 的段在未展开时折叠为一条 tool-group 行。
    const runLen = (toolRuns % 8) + 1;
    toolRuns += 1;
    for (let k = 0; k < runLen && blocks.length < n; k += 1) {
      blocks.push({
        id: `tool-${turn}-${k}`,
        kind: 'tool',
        toolId: `tid-${turn}-${k}`,
        toolName: k % 2 === 0 ? 'Bash' : 'Read',
        args: { command: `echo ${turn}-${k}` },
        output: k % 3 === 0 ? `line ${turn}-${k}\nExit code 0` : `line ${turn}-${k}`,
        outputStream: 'stdout',
        isError: false,
        elapsed: 0.12,
      });
    }
    i += 1;
  }
  return blocks;
}

const blocks1000 = mixedBlocks(1000);
const blocks5000 = mixedBlocks(5000);
const emptySet: ReadonlySet<string> = new Set();

/** 第一次构建得到各组 id；展开「第一组」用于 expanded 变体（行数最多的一类）。 */
function modelFor(blocks: Block[], expanded: ReadonlySet<string>) {
  return buildTimelineRowModel(blocks, 0, expanded);
}

const model1000 = modelFor(blocks1000, emptySet);
const model5000 = modelFor(blocks5000, emptySet);
// 全展开：所有 tool-group 都展开（最坏情况：行数接近块数）。
const allGroups1000 = new Set<string>(model1000.rows.filter((r) => r.kind === 'tool-group').map((r) => r.id));
const allGroups5000 = new Set<string>(model5000.rows.filter((r) => r.kind === 'tool-group').map((r) => r.id));

const layout1000 = new VirtualLayout();
layout1000.sync(model1000.rows);
const layout5000 = new VirtualLayout();
layout5000.sync(model5000.rows);

// 固定一组滚动位置（0 → 内容底部），模拟一次快速滚动过程中的窗口查询。
function scrollOffsets(layout: VirtualLayout, count = 100): number[] {
  return Array.from({ length: count }, (_, k) => Math.floor(((layout.totalHeight - 800) * k) / (count - 1)));
}
const offsets1000 = scrollOffsets(layout1000);
const offsets5000 = scrollOffsets(layout5000);

/**
 * 单次运行预算：每个基准最少 64 次迭代（tinybench 默认），时间预算 300ms、预热 100ms。
 * 一次完整 `npm run bench`（15 个基准）在本机约 10~15 秒；CI 不跑基准，仅本地手动执行。
 */
const BENCH_RUN_OPTS = { time: 300, warmupTime: 100 } as const;

/** 注册一个 bench 用例（Vitest 5：bench 来自 test 回调的 fixture）。 */
function benchCase(name: string, fn: () => void): void {
  test(name, async ({ bench }) => {
    await bench(name, fn).run(BENCH_RUN_OPTS);
  });
}

describe('buildTimelineRowModel（blocks → rows + index maps）', () => {
  benchCase('1000 块 · 混合块（连续工具折叠）', () => {
    buildTimelineRowModel(blocks1000, 0, emptySet);
  });

  benchCase('5000 块 · 混合块（连续工具折叠）', () => {
    buildTimelineRowModel(blocks5000, 0, emptySet);
  });

  benchCase('1000 块 · 全部工具组展开（行数最多）', () => {
    buildTimelineRowModel(blocks1000, 0, allGroups1000);
  });

  benchCase('5000 块 · 全部工具组展开（行数最多）', () => {
    buildTimelineRowModel(blocks5000, 0, allGroups5000);
  });

  benchCase('5000 块 · visibleFrom=2500（加载更早/翻页后半段）', () => {
    buildTimelineRowModel(blocks5000, 2500, emptySet);
  });
});

describe('VirtualLayout.sync（行高估算 + 前缀和重建；即 buildVirtualRows 语义）', () => {
  benchCase('1000 块的行模型 sync', () => {
    const layout = new VirtualLayout();
    layout.sync(model1000.rows);
  });

  benchCase('5000 块的行模型 sync', () => {
    const layout = new VirtualLayout();
    layout.sync(model5000.rows);
  });

  benchCase('5000 块 · 全部展开后的行模型 sync', () => {
    const expanded = buildTimelineRowModel(blocks5000, 0, allGroups5000);
    const layout = new VirtualLayout();
    layout.sync(expanded.rows);
  });

  benchCase('5000 块 · 仅首屏窗口行 sync（Timeline 实际只挂载可见行）', () => {
    const windowRows = model5000.rows.slice(0, 80);
    const layout = new VirtualLayout();
    layout.sync(windowRows);
  });
});

describe('virtualWindowRange（滚动/渲染时的窗口计算）', () => {
  benchCase('1000 块 · 100 个滚动位置的窗口查询', () => {
    for (const top of offsets1000) virtualWindowRange(layout1000, top, 800);
  });

  benchCase('5000 块 · 100 个滚动位置的窗口查询', () => {
    for (const top of offsets5000) virtualWindowRange(layout5000, top, 800);
  });
});

describe('组合路径：model → layout.sync → window（一次渲染的纯计算）', () => {
  benchCase('1000 块 · 折叠态首屏 + 滚到中部', () => {
    const model = buildTimelineRowModel(blocks1000, 0, emptySet);
    const layout = new VirtualLayout();
    layout.sync(model.rows.slice(-80));
    virtualWindowRange(layout, layout.totalHeight / 2, 800);
  });

  benchCase('5000 块 · 折叠态首屏 + 滚到中部', () => {
    const model = buildTimelineRowModel(blocks5000, 0, emptySet);
    const layout = new VirtualLayout();
    layout.sync(model.rows.slice(-80));
    virtualWindowRange(layout, layout.totalHeight / 2, 800);
  });

  benchCase('5000 块 · 全展开 + 首屏窗口 + 滚到中部', () => {
    const model = buildTimelineRowModel(blocks5000, 0, allGroups5000);
    const layout = new VirtualLayout();
    layout.sync(model.rows.slice(-80));
    virtualWindowRange(layout, layout.totalHeight / 2, 800);
  });
});
