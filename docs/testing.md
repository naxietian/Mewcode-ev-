# 测试与质量保障（Testing）

本文是 mewcode 的测试总览：分层与职责、全部运行命令、覆盖率策略、真实模型契约测试、Electron E2E、性能基准、SBOM，以及 CI 与本地统一门禁。各专项脚本的细节见对应目录的 README：

- 真实模型契约：[`scripts/contract/README.md`](../scripts/contract/README.md)
- Electron E2E 与打包冒烟：[`scripts/e2e/README.md`](../scripts/e2e/README.md)
- 性能基准：[`scripts/perf/README.md`](../scripts/perf/README.md)
- 发布流程：[`docs/release-process.md`](release-process.md)

> 快速结论：日常提交跑 `node scripts/qa.mjs`（或 CI 的 `.github/workflows/ci.yml`）；改模型/协议/升级 provider 后手动跑一次契约测试；发版前跑 E2E、打包冒烟、性能基准与 SBOM。**E2E、契约测试、性能基准、SBOM 不进默认 CI**（需要图形环境 / 真实 key / 结果随机器波动 / 生成物不入库），只做本机或发布前验证。

## 1. 测试金字塔与现状

| 层级 | 位置 | 框架 / 工具 | 规模（2026-12 基线） | 何时跑 |
| --- | --- | --- | --- | --- |
| 后端单元 / 集成 | `src/test/java/**` | JUnit 5 + Gradle | 129 个测试类 / 922 项（0 失败，9 skipped，2026-12 基线） | 每次提交、CI、qa.mjs |
| 前端单元 / 组件 | `frontend/src/**/*.test.{ts,tsx}` | Vitest 5（jsdom + Testing Library） | 47 个文件 / 916 项 | 每次提交、CI、qa.mjs |
| 前端类型 / 构建 | `frontend/` | `tsc --noEmit` + Vite 8 | — | 每次提交、CI、qa.mjs |
| 桌面单元 | `desktop/test/*.test.ts` | Vitest 3（Node 环境） | 20 个文件 / 190 通过 + 1 skipped | 每次提交、CI、qa.mjs |
| 桌面类型 / 构建 | `desktop/` | `tsc -p tsconfig.json` | — | 类型检查每次提交；构建在打包时 |
| 真实模型契约 | `scripts/contract/llm-contract.mjs` | 真实 provider + `-p stream-json` | 1 条端到端链路 | 手动（换 provider/模型/协议后、发版前） |
| Electron E2E | `scripts/e2e/` | CDP 真实鼠标事件 + Electron | 侧栏 / 输入框 / 终端拖拽与持久化 | 手动（发版前，需图形环境） |
| 打包产物冒烟 | `scripts/e2e/run-smoke.mjs` → `pkg-smoke.ps1` | win-unpacked 内置 JRE + REST | 5 项端点检查 | 手动（Windows 打包后） |
| 性能基准 | `scripts/perf/`、`frontend/src/lib/*.bench.ts` | Vitest bench（tinybench）、CDP 压测 | 14 项 CPU 基准 + 1000/5000 块浏览器压测 | 手动（改虚拟滚动/时间线后） |
| 供应链物料 | `scripts/sbom.mjs` | lockfile + Gradle 依赖树 | CycloneDX 1.4 JSON（约 830 组件） | 手动 / 发版前 |
| CI 门禁 | `.github/workflows/ci.yml` | GitHub Actions（ubuntu-latest） | 3 个 job | push main / PR / 手动 |
| 发布门禁 | `.github/workflows/release.yml` | GitHub Actions（三平台） | test → build → publish | tag `v*` / 手动 |

原则：

1. **快测留在提交路径，慢测留给发布路径**。单测/组件测总时长控制在分钟级；凡依赖显示环境、真实外网或机器性能的验证都不阻塞日常提交。
2. **测试不 mock 被测对象本身**。后端测试用假 SSE/假 HTTP 服务覆盖协议解析；前端组件测试用 Testing Library 走真实交互；桌面测试只测纯 Node 逻辑（进程管理、配置、安装器、更新器），不启动 Electron 窗口。
3. **契约测试补单测覆盖不到的那层**：真实服务端的响应格式、鉴权、模型名与错误语义。
4. **覆盖率是护栏不是目标**：阈值按实测基线低 2–3 个百分点设置，拦截明显下滑，不追求百分比。
5. **CI 与本地命令一致**：CI 跑的就是 `./gradlew test`、`npm ci && npx tsc --noEmit && npm test && npm run test:coverage && npm run build`、`npm run typecheck && npm test`，本地可逐条复现，也可用 `scripts/qa.mjs` 一次跑完。

最新的精确用例数以后端 Gradle 输出、Vitest 摘要和 CI 日志为准（上表为 2026-12 基线，用例数会随功能增长）。

## 2. 命令速查

所有命令均以仓库根 `D:\develop\mewcode-java` 为起点（`cd frontend` / `cd desktop` 的除外）。

```powershell
# ── 本地统一门禁（推荐）──
node scripts/qa.mjs                    # 全量：后端 test + 前端 tsc/test/build + 桌面 typecheck/test
node scripts/qa.mjs --fast             # 快速冒烟（代表性测试子集，不构建）
node scripts/qa.mjs --no-backend       # 只跑前端 + 桌面（--no-frontend / --no-desktop 同理）
node scripts/qa.mjs --coverage         # 前端改跑覆盖率（含阈值检查）
node scripts/qa.mjs --list             # 只打印将执行的步骤

# ── 分项 ──
.\gradlew.bat test                     # 后端（Windows）；Linux/macOS: ./gradlew test
cd frontend; npm ci; npm test          # 前端单测（Vitest）
cd frontend; npx tsc --noEmit          # 前端类型检查
cd frontend; npm run build             # 前端生产构建（tsc + vite build → dist/）
cd frontend; npm run test:coverage     # 前端覆盖率 + 阈值（v8）
cd frontend; npm run bench             # 性能基准（Vitest bench）
cd desktop; npm ci; npm run typecheck  # 桌面类型检查
cd desktop; npm test                   # 桌面单测
cd desktop; npm run build              # 桌面编译产物 desktop/dist

# ── 可选的真实验证（不进 CI）──
node scripts/contract/llm-contract.mjs # 真实模型契约（缺 env 自动 SKIP，exit 0）
node scripts/e2e/start-app.mjs         # 起 mock LLM + dev Electron（等 CDP 就绪）
node scripts/e2e/drag-e2e.mjs          # 拖拽 E2E（需已启动 app 或加 --app dev|dist）
node scripts/e2e/run-smoke.mjs         # win-unpacked 打包产物冒烟（Windows）
node scripts/perf/timeline-stress.mjs  # 真实浏览器虚拟滚动压测
node scripts/perf/record-bench-baseline.mjs  # 跑 bench 并更新 scripts/perf/baseline.json
node scripts/sbom.mjs                  # 生成 build/sbom/sbom.cdx.json
```

跨平台说明：CI 在 `ubuntu-latest` 上运行；本机为 Windows 11 + Node 24。`scripts/qa.mjs`、`sbom.mjs`、`llm-contract.mjs`、`e2e/*` 均已做 Windows/POSIX 兼容（`gradlew` 在 POSIX 下通过 `bash ./gradlew` 执行，避免仓库里 100644 权限位导致 Permission denied）。E2E 的进程树清理在 Windows 用 `taskkill /T /F`，macOS/Linux 走 `SIGTERM` 且未在 CI 验证。

## 3. 后端（Java 21 / Gradle / JUnit 5）

```powershell
.\gradlew.bat test                                   # 全量
.\gradlew.bat test --tests "com.mewcode.config.*"    # 按类/包过滤
.\gradlew.bat test --console=plain                   # CI 同款输出
```

- JDK 21（`build.gradle.kts` 使用 toolchain 21；命令行 `java -version` 显示 17 时 Gradle 会自动选用已配置的 21）。
- 报告：HTML `build/reports/tests/test/index.html`；JUnit XML `build/test-results/test/*.xml`（CI 以 artifact `backend-test-results` 上传，保留 7 天）。
- 覆盖范围：配置加载/校验、协议客户端（OpenAI-compat / Anthropic / OpenAI Responses，mock SSE）、PrintMode 与事件输出、工具系统（文件/Shell/搜索/任务/技能/子代理等）、记忆与指令加载、会话与检查点/回退、Remote HTTP/WS 服务、Bots 与 webhook 验签、备份、插件管理、安全策略、权限审批等。
- 终端测试依赖 ConPTY；无控制台的受限环境会自动跳过（如 `TerminalSmokeTest`），不是失败。
- 失败排查：Gradle 默认只打印失败用例摘要；完整堆栈看 `build/reports/tests/test/` 或 XML。CI 失败时 workflow 会把 XML 中的失败用例转成 `::error` annotation 便于直接查看。

## 4. 前端（React 19 / Vite 8 / Vitest 5）

### 4.1 单测与构建

```powershell
cd frontend
npm ci                # 首次或 lockfile 变更后（CI 同款）
npm test              # vitest run：47 文件 / 916 项（2026-12 基线）
npx tsc --noEmit      # 类型检查（npm run build 已包含）
npm run build         # tsc --noEmit && vite build → frontend/dist
```

- 配置在 `frontend/vite.config.ts` 的 `test` 段：`environment: 'jsdom'`、`globals: true`、`setupFiles: ['./src/setupTests.ts']`、`include: ['src/**/*.test.{ts,tsx}']`。
- 基准文件命名 `*.bench.ts`，不会被 `npm test` 收集；`npm run bench` = `vitest bench --run`。
- 测试文件与被测组件同目录（`*.test.ts` / `*.test.tsx`）；`src/lib/` 放纯逻辑与 hooks，组件测试用 Testing Library 走真实交互（mock `fetch` / WebSocket，不 mock 组件自身）。
- `frontend/dist` 由 `shadowJar` 打进 `build/libs/mewcode.jar` 的 `web/`（顺序：先前端构建再后端打包），所以 CI 的前端 job 会跑 `npm run build`。

### 4.2 覆盖率策略

工具：`@vitest/coverage-v8`（与 `vitest` 同版本 `^5.1.2`，更新 vitest 时须同步升级），配置在 `frontend/vite.config.ts` 的 `test.coverage`：

| 配置 | 值 | 说明 |
| --- | --- | --- |
| `provider` | `v8` | 与 Vitest 5 配套、速度快；不需要额外 babel/istanbul 插件 |
| `reporter` | `text`、`json-summary`、`lcov` | 控制台摘要 + `coverage-summary.json`（机器可读）+ `lcov.info`（可接 Codecov / Coveralls / IDE） |
| `reportsDirectory` | `./coverage` | 输出在 `frontend/coverage/`（已 gitignore） |
| `include` | `src/**/*.{ts,tsx}` | 只统计产品源码 |
| `exclude` | `src/**/*.test.{ts,tsx}`、`src/**/*.bench.ts`、`src/setupTests.ts`、`src/**/*.d.ts`、`src/main.tsx`、`src/perf/timeline-stress.tsx` | 测试、基准、类型声明、入口与压测页不计入分母 |

**实测基线（2026-12-30，916 项测试，`npm run test:coverage`）**：

| 指标 | 基线 | 阈值（低于基线约 2–3 个百分点） | 余量 |
| --- | ---: | ---: | ---: |
| Statements | 86.06%（7656 / 8896） | 84 | 2.06 |
| Branches | 78.55%（6194 / 7885） | 76 | 2.55 |
| Functions | 91.64%（1602 / 1748） | 89 | 2.64 |
| Lines | 89.83%（6869 / 7646） | 87 | 2.83 |

规则与约定：

- `npm run test:coverage` 在任一指标低于阈值时以非零退出，CI 的前端 job 用它做门禁；`npm test` 不启用覆盖率，保持日常测试快速。
- 阈值是**防下滑护栏**：如果确实因删除代码/重构导致基线变化，应先跑 `npm run test:coverage` 记录新基线，再按「新基线向下取整低 2–3 个百分点」调整阈值，并同步更新本节与 `vite.config.ts` 注释；不要为了过门禁直接大幅调低。
- 新功能/修复应带测试；纯展示组件、样式常量、复杂 Canvas/WebGL 路径等难以单测的代码不要靠覆盖率百分比强行补无意义断言。
- 基线快照目录 `frontend/coverage-baseline/` 仅本地临时对照用（已 gitignore），不随仓库分发；权威基线是本节表格与 `vite.config.ts` 的 thresholds。
- CI 会把 `coverage-summary.json`、`lcov.info`、`lcov-report/` 作为 `frontend-coverage` artifact 上传（保留 14 天）。

常用排查：

```powershell
cd frontend
npm run test:coverage                       # 看 text 摘要与阈值报错
npm run test:coverage -- --coverage.reporter=html   # 生成 coverage/index.html（当前配置不含 html；临时加）
```

## 5. 桌面端（Electron 壳 / Vitest 3）

```powershell
cd desktop
npm ci
npm run typecheck      # tsc -p tsconfig.json --noEmit
npm test               # vitest run：20 文件 / 190 通过 + 1 skipped（191 项，2026-12 基线）
npm run build          # tsc -p tsconfig.json → desktop/dist（dev 启动/打包用）
```

- 桌面测试是**纯 Node 单测**（`environment: 'node'`，不启动 Electron 窗口、不需要显示器），覆盖主进程逻辑：`setup`/安装器、更新器、进程管理（后端 jar 启停/端口/健康检查/退出清理）、配置与路径解析、单实例/托盘、菜单与 IPC 相关纯函数等。
- 测试会 mock `electron` 模块与外部命令；不要在新测试里真正 `app.whenReady()` 或加载 Electron 原生二进制。
- Electron 真实行为由 `scripts/e2e/` 的 CDP 拖拽 E2E 与打包冒烟覆盖（手动）。
- CI 的 desktop job 跑 `npm ci` + `npm run typecheck` + `npm test`；`npm ci` 会下载 Electron 二进制（约 100MB），属预期。

## 6. 真实模型契约测试

脚本：`scripts/contract/llm-contract.mjs`；详细说明（配置字段、三种协议、base_url 约定、报告格式、mock 演练）见 [`scripts/contract/README.md`](../scripts/contract/README.md)。

作用：用真实 provider 跑一次 `java -jar build/libs/mewcode.jar -p "Reply with exactly: OK" --output-format stream-json`，验证 `config.yaml` → 协议客户端 → SSE → `stream-json` 事件 → 退出码整条链路，断言：进程退出码 0、输出含 `OK`、事件流中没有 `error` 事件。

```bash
# 先构建 fat jar（产物是 build/libs/mewcode.jar，无版本后缀）
./gradlew shadowJar

# 环境变量（openai-compat 为默认协议）
export MEWCODE_CONTRACT_BASE_URL=https://api.deepseek.com/v1
export MEWCODE_CONTRACT_API_KEY=sk-...
export MEWCODE_CONTRACT_MODEL=deepseek-chat
# 可选：MEWCODE_CONTRACT_PROTOCOL=openai-compat|anthropic|openai（默认 openai-compat）
node scripts/contract/llm-contract.mjs --verbose --keep --report build/contract/report.json
```

- 四个环境变量：`MEWCODE_CONTRACT_BASE_URL`、`MEWCODE_CONTRACT_API_KEY`、`MEWCODE_CONTRACT_MODEL`、`MEWCODE_CONTRACT_PROTOCOL`（默认 `openai-compat`，可选 `anthropic` / `openai`）。
- **任何必填项缺失时打印 `SKIP` 并以 0 退出**，不会阻塞本地构建或 CI。
- 不进 CI：需要外网与真实 key、有 token 成本；换 provider、升级模型、改协议客户端或发版前手动跑。
- 可选参数：`--jar <path>`（等价 `MEWCODE_CONTRACT_JAR`）、`--report <path>`（JSON 报告，不含 key）、`--verbose`、`--keep`（保留临时目录，内含 config.yaml 与 key，用完手动删）。
- 脚本会生成临时 `config.yaml`（`permission_mode: bypassPermissions` 等）并隔离工作目录，不会动仓库里的 `config.yaml`。
- 已用**本地 OpenAI-compat mock 服务**验证过脚本全链路（通过/失败/缺 env SKIP 三种路径）；**未用真实厂商 key 实跑**（本机无 key），首次使用真实端点时建议先加 `--verbose --keep` 观察事件流与报告。
- 常见失败：jar 不存在（先 `shadowJar`）、鉴权 401/模型名错误（检查 base_url 与 key/模型）、网络/代理问题、端点不支持流式或工具调用、返回内容未含 `OK`（模型不遵循指令；重试或换模型）。

## 7. Electron E2E 与打包产物冒烟

脚本：`scripts/e2e/`；完整先决条件、端口、mock 场景、断言清单与已知限制见 [`scripts/e2e/README.md`](../scripts/e2e/README.md)。

| 脚本 | 作用 |
| --- | --- |
| `mock-llm.mjs` | 零依赖 OpenAI-compat 流式 mock LLM（默认端口 19014；支持 `CALL_BASH`/`CALL_SKILL`/`CALL_AGENT` 等场景） |
| `start-app.mjs` | 起 mock + 启动 app（dev Electron 或打包产物），等 CDP 就绪；`--stop` / `--status` |
| `drag-e2e.mjs` | 拖拽 E2E：真实 CDP 鼠标事件验证侧栏 / 输入框 / 终端拖拽与持久化（由 `.cache/verify/r76-drag-e2e.mjs` 整理而来） |
| `pkg-smoke.ps1` / `run-smoke.mjs` | win-unpacked 打包产物冒烟：内置 JRE 起 jar `--remote`，校验 REST 端点（Windows） |

不硬编码绝对路径：输出统一在 `build/e2e/<profile>/`（app.log、mock.log、state.json、workspace/、userdata/、home/）与 `build/e2e/drag/`（截图 + `drag-report.json`），已 `.gitignore`；参数 `--cdp-port`（默认 9276）、`--mock-port`（默认 19014）、`--out`、`--app dev|dist` 等均可覆盖。

先决条件（dev E2E）：

1. 构建顺序：`cd frontend && npm run build` → `./gradlew shadowJar`（或 `gradlew.bat shadowJar`，产物 `build/libs/mewcode.jar`）→ `cd desktop && npm run build`。
2. Node 22+（`drag-e2e.mjs` 用内置 `WebSocket` 走 CDP；`start-app.mjs`/`mock-llm.mjs` 单独跑 Node 20+ 即可）。
3. 图形环境（建议 1280×800 以上窗口；无头/小窗口可能导致终端 70vh 断言失败）。

```powershell
node scripts/e2e/start-app.mjs                 # 后台起 mock + dev Electron，等 CDP 就绪
node scripts/e2e/drag-e2e.mjs                  # 跑拖拽断言，输出 build/e2e/drag/
node scripts/e2e/start-app.mjs --stop          # 停止
# 或一条命令：node scripts/e2e/drag-e2e.mjs --app dev --out build/e2e/drag
# 打包产物冒烟（先 cd desktop; npm run pack）
node scripts/e2e/run-smoke.mjs
```

E2E **不在 CI 跑**（需要 Electron 图形环境与真实鼠标事件）；建议发版前在 Windows 本机跑一次并保留报告/截图。E2E 用 mock LLM，不覆盖真实模型；真实模型走第 6 节契约测试。

## 8. 性能基准（Perf）

完整说明与基线表见 [`scripts/perf/README.md`](../scripts/perf/README.md)；基线数据在 [`scripts/perf/baseline.json`](../scripts/perf/baseline.json)。

两层基准：

1. **Vitest CPU 基准**（`frontend/src/lib/virtualTimeline.bench.ts`，`npm run bench`）：纯计算，1000 / 5000 块混合会话下测 `buildTimelineRowModel`、`VirtualLayout.sync`、`virtualWindowRange` 与组合路径，共 14 项；本机一次约 7–15 秒，结果波动 ±10% 内属正常。
2. **真实浏览器压测**（`scripts/perf/timeline-stress.mjs`）：启动 Vite dev + headless Chrome/Edge，打开 `frontend/src/perf/timeline-stress.html?count=N`，测首屏时间、DOM 节点数、挂载行数、滚动 rAF 帧率；依赖本机浏览器与显示合成器（headless rAF 上限约 60fps），结果默认写 `.cache/verify/timeline-stress.json`。

复现步骤（CPU 基准）：

```powershell
cd frontend
npm run bench                                       # 直接看表格
cd ..
node scripts/perf/record-bench-baseline.mjs         # 重新记录 → scripts/perf/baseline.json（--raw 保留原始 JSON）
```

基线要点（本机 Windows 11 / Node 24 / Vitest 5.1.2，2026-12-30）：

- `buildTimelineRowModel`：1000 块混合约 0.13–0.17ms；5000 块混合约 1.1–1.25ms；5000 块全展开约 1.2–1.5ms。
- `VirtualLayout.sync`：1000 块约 0.03ms；5000 块约 0.13–0.17ms；5000 块全展开约 1.4–1.85ms；仅首屏 80 行约 0.004ms。
- `virtualWindowRange`：单次约 0.004ms（100 次约 0.4ms）。
- 组合路径（一次渲染纯计算，5000 块全展开）约 1.1–1.2ms，远低于 16ms 帧预算。

约定：

- 基准**不进 CI**、不设硬门禁；改虚拟滚动/时间线/行高估算后手动跑并对比 `baseline.json`。
- `baseline.json` 是机器相关单次记录，更新基线时在同一台机器、关掉重负载程序、连跑 2–3 次取中位数；提交时在 PR 说明机器与负载情况。
- `npm run bench` 会打印 “module runner overhead… Tracked exports” 提示，是 Vitest 对 ESM 导出 getter 开销的提醒，不影响结果；`*.bench.ts` 不会进入 `npm test` 与覆盖率统计。
- 压测脚本只作为端到端体感/帧率参考，不用于绝对性能比较（受 GPU/合成器/窗口大小影响）。

## 9. SBOM（CycloneDX 1.4）

```powershell
node scripts/sbom.mjs                          # → build/sbom/sbom.cdx.json
node scripts/sbom.mjs --quiet                  # 只打印摘要
node scripts/sbom.mjs --out build/sbom/x.json  # 自定义输出
node scripts/sbom.mjs --no-gradle              # 只生成 npm 组件（不推荐用于发布）
node scripts/sbom.mjs --gradle-tree <file>     # 离线：复用已抓取的 gradle dependencies 输出
```

数据来源与字段：

- **npm**：`frontend/package-lock.json` 与 `desktop/package-lock.json`（lockfileVersion 3 的 `packages` 表，逐条 `node_modules/...` 路径解析 name/version）；PURL `pkg:npm/<name>@<version>`，`type: "library"`；`scope` 按 lockfile 标记区分 `required` / `optional`（含平台可选依赖）/ `excluded`（dev 依赖）。
- **Maven**：`./gradlew dependencies --configuration runtimeClasspath --console=plain`（Windows 用 `gradlew.bat`；POSIX 用 `./gradlew`）。解析依赖树中的 `group:artifact:version`，`x -> y` 取已解析版本 `y`，忽略 `(c)` 约束项与 `(*)` 重复项；PURL `pkg:maven/<group>/<artifact>@<version>`，`type: "library"`。
- **元数据**：`bomFormat: "CycloneDX"`、`specVersion: "1.4"`、`version: 1`、`metadata.tools`、根组件 `mewcode`（版本优先取 `git describe --tags --always --dirty`，否则 `desktop/package.json` 的 version；本机记录为 `0.3.1-1-g960387c9-dirty`）、`serialNumber` 为确定性 `urn:uuid:...`（由版本 + 时间戳 + 组件集合哈希生成，同一输入可复现）。
- 每个组件至少包含 `type`、`name`、`version`、`purl`；`bom-ref` 等于 purl。输出前会校验 JSON 合法、组件数非零并打印分类统计。

本机一次运行结果（2026-12-30，依赖未变时可复现）：**826 个组件** = Maven 78 + npm 748；npm 中 required 235 / optional 115 / excluded（dev）476；文件约 470KB，写入 `build/sbom/sbom.cdx.json`。

局限（有意为之，写入脚本注释与输出说明）：

- 扁平清单，不含 `dependencies` 依赖图边；
- 不解析许可证、哈希、CPE（npm 侧 `license` 可留空，Maven 侧不解析 POM）；需要许可证字段时用专门工具（如 `cyclonedx-gradle-plugin`、`@cyclonedx/cyclonedx-npm`）补；
- Maven 侧仅覆盖主 source set 的 `runtimeClasspath`，不含 test/build 配置与 Gradle 插件自身依赖；Gradle 版本冲突已解析为最终版本，但多版本共存/classifier 信息不保留；
- 不查询在线漏洞库；漏洞扫描请在生成 SBOM 后交给 OSV/Grype/Dependency-Track 等工具。

SBOM 产物在 `build/sbom/`（`build/` 已 gitignore），**不入库**；发版时可作为 CI artifact 或附加到 Release。

## 10. CI 说明（`.github/workflows/ci.yml`）

触发：`push` 到 `main`、任意 `pull_request`、`workflow_dispatch`。权限 `contents: read`（最小权限）；并发组 `ci-<workflow>-<ref>` 且 `cancel-in-progress: true`（同分支新推送取消旧 CI）。

| job | runs-on | 超时 | 步骤 |
| --- | --- | --- | --- |
| `backend` | ubuntu-latest | 30 min | `actions/checkout@v4` → `setup-java@v4`（temurin 21 + gradle 缓存）→ `chmod +x gradlew` → `./gradlew test --no-daemon --console=plain` → 上传 `build/test-results/test/*.xml`（artifact `backend-test-results`，always，7 天） |
| `frontend` | ubuntu-latest | 25 min | `checkout` → `setup-node@v4`（Node 20 + npm 缓存，`frontend/package-lock.json`）→ `npm ci` → `npx tsc --noEmit` → `npm test` → `npm run test:coverage`（阈值门禁）→ `npm run build` → 上传 `frontend/coverage`（artifact `frontend-coverage`，always，14 天） |
| `desktop` | ubuntu-latest | 20 min | `checkout` → `setup-node@v4`（Node 20 + npm 缓存，`desktop/package-lock.json`）→ `npm ci` → `npm run typecheck` → `npm test` |

设计要点：

- 三个 job 并行、互不依赖；任一失败即 CI 红灯，失败步骤日志 + artifact 足够定位问题。缓存只缓存 Gradle wrapper/依赖与 npm 下载缓存，不缓存 `node_modules`/`build`。
- 不跑：Electron E2E（需图形环境）、打包产物冒烟（Windows 打包后）、真实模型契约（需 key/外网）、性能基准（结果抖动）、SBOM 生成（产物不入库）、前端/桌面打包。这些留给本地手动或发布流程。
- 不需要 Windows runner：后端测试/前端构建/桌面单测在 Linux 上等价通过；Windows 专属路径由 `release.yml` 的三平台构建与本机 E2E 覆盖。CI 不安装 Playwright 浏览器。
- 与 `release.yml` 的关系：`ci.yml` 是日常门禁；`release.yml` 由 tag `v*` 触发，自带 `test` 门禁（与 CI 相同的三端测试思路）后做三平台打包与发布，**两者互不依赖、互不修改**。`concurrency` 组名带 workflow 前缀，不互相取消。
- Node 版本：CI 用 Node 20（与 `actions/setup-node` 及 release.yml 一致）；本机验证用 Node 24。基准脚本与 E2E 的 CDP 代码要求 Node 22+，因此不进 CI。
- 安全：`permissions: contents: read`；不打印任何 secrets；`ci.yml` 不写仓库内容、不发布 Release。

## 11. 本地统一门禁 `scripts/qa.mjs`

用途：一条命令复现 CI 的三端检查，并给出彩色、带耗时的步骤摘要。零第三方依赖，跨平台（Windows 用 `cmd` shell 执行 `.cmd`/`.bat`；POSIX 直接 spawn，`gradlew` 经 `bash` 执行）。

```powershell
node scripts/qa.mjs                 # 全量（后端 test + 前端 tsc/test/build + 桌面 typecheck/test）
node scripts/qa.mjs --fast          # 快速冒烟：后端/前端代表性测试子集 + 桌面全量，跳过 tsc 与构建
node scripts/qa.mjs --coverage      # 前端用 npm run test:coverage（含阈值）
node scripts/qa.mjs --no-backend    # 跳过 Gradle（前端 + 桌面）
node scripts/qa.mjs --no-frontend   # 跳过前端
node scripts/qa.mjs --no-desktop    # 跳过桌面
node scripts/qa.mjs --no-build      # 跳过前端 vite build
node scripts/qa.mjs --bail          # 首个失败即停（默认跑完全部步骤再汇总）
node scripts/qa.mjs --quiet         # 不实时透传输出，仅失败时打印末尾日志
node scripts/qa.mjs --list          # 只列出将执行的步骤
node scripts/qa.mjs --help
```

| 选项 | 说明 |
| --- | --- |
| `--fast` | 后端只跑 `com.mewcode.config.*`、`InstructionLoaderTest`、`PrintModeToolFilterTest`；前端只跑 `base64`、`prefs`、`toolGrouping`、`virtual-timeline` 四个测试文件；桌面仍全量；跳过 `tsc` 与 `vite build`。用于快速冒烟（约 1 分钟内）。 |
| `--coverage` | 前端测试步骤换成 `npm run test:coverage`（v8 覆盖率 + 阈值门禁）；`--fast` 下忽略。 |
| `--no-backend` / `--no-frontend` / `--no-desktop` | 跳过对应分组，便于只跑改动的部分。 |
| `--no-build` | 跳过前端 `npm run build`（`--fast` 本身也不构建）。 |
| `--bail` | 首个步骤失败后立即停止（默认继续跑完，最后统一汇总失败步骤与耗时）。 |
| `--quiet` | 子进程输出不实时透传，仅在步骤失败时打印末尾约 16KB 日志。 |
| `--timeout <sec>` | 单步超时（默认 1800s；`0` 不限时；超时会结束进程树）。 |
| `--list` | 只打印计划步骤（不执行），便于确认参数。 |
| `--color` / `--no-color` | 强制开/关 ANSI 颜色（默认跟随 TTY 与 `NO_COLOR`）。 |

行为与退出码：

- 依次执行计划步骤（顺序：后端 → 前端 tsc → 前端 test/coverage → 前端 build → 桌面 typecheck → 桌面 test），实时透传输出（`--quiet` 除外），每步结束打印 `PASS/FAIL + 耗时`，最后打印汇总表、总耗时与失败步骤名。
- 退出码：`0` 全部通过；`1` 有步骤失败/超时；`2` 参数错误。
- 失败时保留完整日志由终端 scrollback 提供（`--quiet` 时打印末尾 16KB）；步骤失败不会删除任何测试报告/产物。
- 后端在前端之前、前端 build 在测试之后；`--fast` 下仍会跑桌面 typecheck/test（桌面改动小且快）。

## 12. 产物、报告与 `.gitignore`

| 产物 | 路径 | 是否入库 |
| --- | --- | --- |
| 后端 JUnit XML / HTML 报告 | `build/test-results/test/`、`build/reports/tests/test/` | 否（`build/` 已忽略） |
| 前端覆盖率 | `frontend/coverage/`（`coverage-summary.json`、`lcov.info`、`lcov-report/`） | 否（已加入 `.gitignore`） |
| 覆盖率临时基线目录 | `frontend/coverage-baseline/` | 否（已加入 `.gitignore`） |
| 前端构建 | `frontend/dist/` | 否 |
| 桌面构建/打包 | `desktop/dist/`、`desktop/release/`、`desktop/build/` | 否 |
| fat jar | `build/libs/mewcode.jar` | 否（`*.jar` + `build/`） |
| SBOM | `build/sbom/sbom.cdx.json` | 否（`build/`） |
| E2E 输出 | `build/e2e/<profile>/`、`build/e2e/drag/` | 否（`build/`） |
| 压测/基准原始 JSON | `.cache/perf/`、`.cache/verify/` | 否（`.cache/`） |
| 性能基线 | `scripts/perf/baseline.json` | **是**（小文件、机器相关参考） |

## 13. 排障与常见问题

- **`./gradlew: Permission denied`（Linux/macOS/CI）**：仓库里 `gradlew` 的 git mode 是 100644；用 `bash ./gradlew test`（`qa.mjs` 已如此处理）或 `chmod +x gradlew`。
- **Windows 下 `spawn npm ENOENT/EINVAL`**：`npm` 在 Windows 是 `npm.cmd`，直接 spawn 会失败；`qa.mjs` 用 shell 执行命令行；`sbom.mjs` / `llm-contract.mjs` 各自处理了平台差异。自己写脚本时优先参考这些实现。
- **覆盖率偶发刚好低于阈值**：先看 `coverage-summary.json` 哪项最低；若因删测试/重构导致基线确实下降，按第 4.2 节更新基线并同步阈值与文档，禁止只改阈值不说明。
- **`npm test` 正常但 `npm run test:coverage` 失败**：阈值门禁或 v8 provider 与 vitest 版本不匹配（`@vitest/coverage-v8` 须与 `vitest` 同版本）；报错文本会给出各指标实际值与阈值。
- **`TerminalSmokeTest` 被跳过**：无控制台/ConPTY 的受限环境自动跳过，属预期。
- **契约测试直接 `SKIP`**：四个环境变量未配齐；按第 6 节设置后重跑。缺 jar 会以非零退出并提示先 `shadowJar`。
- **E2E 找不到 app / CDP 连接失败**：确认先构建前端 → `shadowJar`（`build/libs/mewcode.jar`）→ `desktop npm run build`，且 `start-app.mjs` 已就绪；端口冲突时换 `--cdp-port`/`--mock-port` 或 `--stop` 清理。详见 `scripts/e2e/README.md`。
- **`npm run bench` 报 `bench is not a function`**：Vitest 5 已移除顶层 `bench` 导出，bench 是 `test` 回调的 fixture（`test(name, async ({ bench }) => { await bench(...).run() })`）；升级 Vitest 时注意此 API 变更。
- **Windows 长路径 / 行尾**：仓库 `.gitattributes` 未强制 CRLF；`qa.mjs`、E2E 脚本不依赖行尾。CI 在 Linux 上运行，若新增脚本依赖 Windows 专属工具需显式判断平台并在文档说明。
