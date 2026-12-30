# 性能基准（Perf）

本目录包含两类性能验证，均**不进入 CI 门禁**（结果强依赖机器与负载，只做本地回归参考）：

| 脚本 | 类型 | 测什么 | 依赖 |
| --- | --- | --- | --- |
| `frontend/src/lib/virtualTimeline.bench.ts`（`npm run bench`） | CPU 微基准（Vitest bench / tinybench） | 长会话时间线的纯计算：`buildTimelineRowModel`、`VirtualLayout.sync`、`virtualWindowRange`，1000 / 5000 块 | 仅 Node + `frontend/node_modules` |
| `scripts/perf/timeline-stress.mjs` | 浏览器端到端压测（CDP） | 真实 `Timeline` 组件在 1000/5000 条消息下的首屏时间、DOM 节点数、挂载行数、滚动 rAF 帧率 | 本机 Chrome/Edge + Vite dev |
| `scripts/perf/record-bench-baseline.mjs` | 工具 | 跑 Vitest bench 并把结果汇总写入 `baseline.json` | 同上（bench） |

回归基线记录在 [`baseline.json`](./baseline.json)（机器相关，由 `record-bench-baseline.mjs` 生成），复现步骤见 [`docs/testing.md`](../../docs/testing.md#性能基准perf)。

## 1. Vitest CPU 基准（`virtualTimeline.bench.ts`）

覆盖 4 条真实热路径（`frontend/src/perf/virtualTimeline.ts` 与 `frontend/src/components/toolGrouping.ts`）：

1. `buildTimelineRowModel(blocks, visibleFrom, expanded)`：blocks → 渲染行 + 多张 index Map（折叠连续工具段为 tool-group）。
2. `VirtualLayout.sync(rows)`：行高估算 + 前缀和重建（仓库内即 `buildVirtualRows` 的布局构建语义）。
3. `virtualWindowRange(layout, top, height)`：给定 scrollTop 计算需挂载的行窗口（滚动/渲染高频调用）。
4. 组合路径：`model → layout.sync → window`（一次渲染的纯计算部分）。

夹具为混合块（每轮 user → assistant → thinking → 1~8 个连续工具）；`5000 块 · 全部展开` 是最坏情况（行数接近块数、连续工具不再折叠）。

### 运行

```bash
cd frontend
npm run bench                                              # = vitest bench --run
npm run bench -- src/lib/virtualTimeline.bench.ts           # 只跑本文件
npm run bench -- --reporter=json --outputFile=../.cache/perf/bench-raw.json
# 或直接更新汇总基线（仓库根）：
node scripts/perf/record-bench-baseline.mjs                # → scripts/perf/baseline.json
node scripts/perf/record-bench-baseline.mjs --raw          # 另存原始 JSON 到 .cache/perf/bench-raw.json
```

**提示**

- Vitest 5 的 bench API：`bench` 不再是顶层导出，而是 `test` 回调的 fixture：`test(name, async ({ bench }) => { await bench(name, fn).run({ time: 300, warmupTime: 100 }) })`。
- 当前每个基准时间预算 300ms、预热 100ms、最少 64 次迭代；一次完整 `npm run bench` 约 7~15 秒。
- bench 输出开头若出现 “module runner overhead… Tracked exports” 警告，是 Vitest 对 ESM 导出 getter 开销的提示（本基准直接 import 源码模块），不影响数值，可忽略；要绝对精确可改为打包后测。
- 机器负载会明显影响结果（尤其 `5000 块` 系列样本少、rme 可达 ±10%）；对比回归时请关闭其它重负载程序，同一机器连跑 2~3 次看中位数。
- 基准文件命名 `*.bench.ts`，不会被执行普通 `npm test`（Vitest 默认只收集 `*.{test,spec}.*`），`npm run test:coverage` 也不包含它。
- 吞吐换算：如 `1000 块 · 混合块` 的 hz 约 7000~8700 次/秒，即单次 build 约 0.12~0.15ms；`5000 块 · 全展开` 约 0.9~1.2ms/次。每帧滚动只需一次 `virtualWindowRange`（约 0.004ms），开销可忽略。

### 基线（本机，2026-12-30 记录，详见 `baseline.json`）

环境：Node v24.x、Windows 11 x64、Vitest 5.1.2、14 项基准。

| 基准（suite / name） | hz（次/秒） | mean（ms） | p99（ms） | rme | samples |
| --- | ---: | ---: | ---: | ---: | ---: |
| buildTimelineRowModel · 1000 块 · 混合块（连续工具折叠） | 7,528 | 0.153 | 0.42 | ±4.5% | 1,965 |
| buildTimelineRowModel · 5000 块 · 混合块（连续工具折叠） | 901 | 1.246 | 6.22 | ±8.4% | 241 |
| buildTimelineRowModel · 1000 块 · 全部工具组展开 | 6,978 | 0.164 | 0.50 | ±4.6% | 1,829 |
| buildTimelineRowModel · 5000 块 · 全部工具组展开 | 751 | 1.517 | 6.87 | ±9.1% | 198 |
| buildTimelineRowModel · 5000 块 · visibleFrom=2500 | 2,210 | 0.508 | 2.28 | ±5.0% | 591 |
| VirtualLayout.sync · 1000 块 | 39,249 | 0.029 | 0.09 | ±2.0% | 10,458 |
| VirtualLayout.sync · 5000 块 | 6,722 | 0.165 | 0.55 | ±2.5% | 1,814 |
| VirtualLayout.sync · 5000 块全展开 | 589 | 1.850 | 6.44 | ±7.1% | 163 |
| VirtualLayout.sync · 5000 块首屏 80 行窗口 | 283,872 | 0.0045 | 0.013 | ±2.1% | 67,171 |
| virtualWindowRange · 1000 块 × 100 个滚动位置 | 268,479 | 0.0040 | 0.007 | ±1.0% | 75,699 |
| virtualWindowRange · 5000 块 × 100 个滚动位置 | 249,986 | 0.0042 | 0.007 | ±1.1% | 71,137 |
| 组合路径 · 1000 块 · 折叠态首屏 + 滚到中部 | 8,192 | 0.141 | 0.59 | ±4.6% | 2,129 |
| 组合路径 · 5000 块 · 折叠态首屏 + 滚到中部 | 1,043 | 1.062 | 5.56 | ±7.7% | 284 |
| 组合路径 · 5000 块 · 全展开 + 首屏窗口 + 滚到中部 | 917 | 1.217 | 4.98 | ±7.4% | 249 |

解读：5000 块全展开单次行模型构建约 1.2~1.5ms，布局 sync 约 1.4~1.8ms，均远低于 16ms 帧预算；滚动窗口查询为 O(log n) 级别，可忽略。基线为单次记录，示例值存在 ±10% 波动属正常。

`baseline.json` 字段：`meta`（generatedAt / node / platform / cpu / totalMemGiB / vitest / command / durationSec / benchmarkCount）+ `benchmarks[]`（suite、name、hz、meanMs、medianMs、p99Ms、rmePct、samples）。

## 2. 浏览器压力测试（`timeline-stress.mjs`）

真实 Timeline 组件（真实布局 / ResizeObserver / 虚拟滚动）在 headless Chrome/Edge 中测量端到端表现：

```bash
# 仓库根目录
node scripts/perf/timeline-stress.mjs
node scripts/perf/timeline-stress.mjs --counts 1000,5000 --out .cache/verify/timeline-stress.json
# 指定浏览器（找不到时）
CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe" node scripts/perf/timeline-stress.mjs
```

流程：启动 Vite dev（`frontend`，默认端口 5199）→ 启动 Chrome headless（CDP 默认 9333）→ 打开 `frontend/src/perf/timeline-stress.html?count=N` → 采样首屏（readyAt / FCP）、DOM 节点数、挂载行数 → 逐次点击「加载更早」展开全部历史 → 再采样并做约 2.5s rAF 滚动帧率采样（平均 fps、p95/max 帧间隔、每帧挂载行数上下界），结果默认写到 `.cache/verify/timeline-stress.json`。

参数：`--counts 1000,5000`、`--port 5199`、`--cdp-port 9333`、`--out <file>`、`--scroll-ms 2500`。依赖本机 Chrome/Edge（可用 `CHROME_PATH` / `EDGE_PATH` 指定）；headless 下 rAF 上限约 60fps。
