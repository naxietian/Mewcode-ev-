# E2E 与打包产物冒烟

本目录把原先散落在 `.cache/verify/`、`.cache/` 的本机验收脚本整理成仓库内可维护、无硬编码绝对路径的版本。
E2E **不在 CI 中运行**（需要 Electron 图形环境 + 真实鼠标事件），由发版前在本机执行；CI 只跑单元/集成测试与构建（见 `.github/workflows/ci.yml`）。

| 脚本 | 作用 | 依赖 |
| --- | --- | --- |
| `mock-llm.mjs` | OpenAI-compat 流式 mock LLM（零依赖 Node http） | Node 20+ |
| `start-app.mjs` | 起 mock + 启动 app（dev Electron 或打包产物），等 CDP 就绪；`--stop` 停止；`--status` 查看 | Node 22+（全局 `fetch` 即可，无需 WebSocket）、已构建 app |
| `drag-e2e.mjs` | 拖拽 E2E：真实 CDP 鼠标事件验证侧栏 / 输入框 / 终端拖拽与持久化 | Node 22+（内置 `WebSocket`）、已启动的 app 与 mock |
| `pkg-smoke.ps1` | 打包产物冒烟：win-unpacked 内置 JRE 起 jar `--remote`，验 REST 端点 | Windows + PowerShell、`desktop && npm run pack` |
| `run-smoke.mjs` | 跨 shell 包装 `pkg-smoke.ps1`（自动找 `pwsh`/`powershell`） | Node 20+、Windows |

> 说明：`drag-e2e.mjs` 与 `start-app.mjs` 的 `--app` 自动启动路径使用 Node 22+ 内置 `WebSocket`
> （CDP 通信）；`start-app.mjs` 单独运行与 `mock-llm.mjs` 在 Node 20+ 即可。若本机 Node 为 20，
> 请先用 `start-app.mjs` 启动，再用自带 `ws` 的方式跑 E2E，或升级 Node 到 22+。
> 仓库 CI 使用 Node 20；本机验证环境为 Node 24。

## 先决条件

1. **构建前端并打入 jar**：先 `cd frontend && npm run build`（产出 `frontend/dist`），再
   `./gradlew shadowJar`（Windows：`gradlew.bat shadowJar`）。`build.gradle.kts` 的 `shadowJar` 会把 `frontend/dist`
   打进 jar 的 `web/` 目录（`RemoteServer` 从 `classpath:/web` 提供 UI），产物为 `build/libs/mewcode.jar`
   （`desktop/src/main.ts` 以 `desktop/../build/libs/mewcode.jar` 定位它；文件名就是 `mewcode.jar`，无版本后缀）。
   注意：`bootJar` 不是本项目的产物任务。
2. **构建桌面端 dist**（dev 启动必需）：`cd desktop && npm run build`（产出 `desktop/dist/main.js`）。
3. **UI 来源**：Electron 窗口不加载本地 `frontend/dist` 文件，而是连接后端 `http://127.0.0.1:<port>`，
   由后端从 jar 内 `web/` 提供页面；因此步骤 1 必须包含前端构建。E2E 脚本由 `start-app.mjs`
   在隔离工作区 `build/e2e/<profile>/workspace/.mewcode/config.yaml` 写入 mock provider 配置（见下）。
4. **端口**（均可通过参数/环境变量覆盖，避免与本机其他服务冲突）：
   - CDP：`9276`（`--cdp-port` / `MEWCODE_E2E_CDP_PORT`；`drag-e2e.mjs` 用 `--cdp http://127.0.0.1:9276`）
   - mock LLM：`19014`（`--mock-port` / `MEWCODE_E2E_MOCK_PORT`；`drag-e2e.mjs` 用 `--mock http://127.0.0.1:19014`）
   - `start-app.mjs` 会先检查端口占用并报错；占用时换端口或先 `--stop`。
5. **mock 配置**：`start-app.mjs` 会在隔离工作区 `build/e2e/<profile>/workspace/.mewcode/config.yaml`
   自动写入指向 mock 的 provider（`base_url: http://127.0.0.1:<mock-port>/v1`、`model: mock-model`），
   无需手动配置；若手动启动 app，请让 app 的工作区指向该 config（`MEWCODE_PROJECT` 或 cwd）。
6. **打包产物冒烟**（`run-smoke.mjs`）：先 `cd desktop && npm run pack`，生成
   `desktop/release/win-unpacked`（内含 `resources/runtime/bin/java.exe` 与 `resources/mewcode.jar`）。
   无 `desktop/release/win-unpacked` 时脚本会给出明确的构建提示并以 1 退出。
7. **Profile / 输出**：默认 profile `e2e`，输出在 `build/e2e/<profile>/`（`app.log`、`mock.log`、`state.json`、
   `workspace/`、`userdata/`、`home/`）；`drag-e2e.mjs` 截图与报告默认写 `build/e2e/drag/`。均已在 `.gitignore` 中忽略。

## 快速开始（dev Electron）

```powershell
# 1) 构建（顺序：前端 → jar → 桌面端）
cd frontend; npm run build; cd ..
./gradlew shadowJar          # 或 gradlew.bat shadowJar；产物 build/libs/mewcode.jar
cd desktop; npm run build; cd ..

# 2) 起 mock + dev Electron，等 CDP 就绪（进程保持后台运行）
node scripts/e2e/start-app.mjs

# 3) 跑拖拽 E2E（截图 + 报告）
node scripts/e2e/drag-e2e.mjs
# 输出：ALL PASS；build/e2e/drag/drag-report.json、drag-*.png

# 4) 停止
node scripts/e2e/start-app.mjs --stop
```

也可一条命令完成启动 + 测试 + 停止（`--app dev` 等价于不传 `--app`，走 dev Electron）：

```powershell
node scripts/e2e/drag-e2e.mjs --app dev --out build/e2e/drag
```

常用选项：

```powershell
# 端口/输出/消息自定义
node scripts/e2e/start-app.mjs --cdp-port 9277 --mock-port 19015 --profile e2e2
node scripts/e2e/drag-e2e.mjs --cdp http://127.0.0.1:9277 --mock http://127.0.0.1:19015 --out build/e2e/drag2 --prompt "你好"
node scripts/e2e/start-app.mjs --stop --profile e2e2

# 只看状态 / 保留数据排查
node scripts/e2e/start-app.mjs --status --profile e2e
node scripts/e2e/start-app.mjs --profile e2e --keep-data   # 不清理上次 workspace/userdata/home
```

## 打包产物冒烟（Electron 打包链路）

```powershell
cd desktop; npm run pack; cd ..
node scripts/e2e/run-smoke.mjs
# 或直接：pwsh -NoProfile -File scripts/e2e/pkg-smoke.ps1 -Pkg desktop/release/win-unpacked -KeepLogs
```

校验 5 项：`/healthz` 200、`/sessions` 能取到会话、`/sessions/:id/checkpoints` 200、`usage` 200/404、`search` 200、
`rewind` 410 `snapshot_expired`。脚本直接以 win-unpacked 内置 JRE 起 jar，不依赖 Electron 窗口；日志默认写系统临时目录并清理（`--keep-logs` 保留）。

## drag-e2e.mjs 断言清单

断言全部保留自原 `r76-drag-e2e.mjs` 验收脚本，使用 CDP `Input.dispatchMouseEvent`（真实指针事件，非合成 DOM 事件）：

- **侧栏**（`.mew-sidebar` / `[data-testid="sidebar-resizer"]`）：
  - 向右拖 100px 实时跟手（宽度在 `w+95..w+105`）；拖拽期间 `localStorage.mewcode.prefs` 不写 `sidebarWidth`；
  - 松手后宽度与拖拽中相差 ≤2px，`prefs.sidebarWidth` 与 `round(width)` 相差 ≤2px；
  - 聚焦手柄按 `Home` → 200；双击手柄 → 272。
- **消息**：工作区为空时发送 `--prompt`，等待 `[data-testid="timeline-block"]` 出现（45s 超时）。
- **输入框**（`[data-testid="composer-input"]` / `[data-testid="composer-resize"]`）：
  - 向上拖 80px 实时跟手（高度 `h+75..h+85`）；拖拽期间不写 `composerHeight`；
  - 松手不跳变、`prefs.composerHeight` 持久化（±2px）；双击手柄复位 104。
- **终端**（`[data-testid="terminal-panel"]` / `[data-testid="terminal-resize"]`）：
  - 展开后渲染高度 ≥280；拖拽 1:1 跟手（±4px），`data-height` 增加 160（±2）；
  - 拖到顶（y=4）→ `data-height === floor(innerHeight*0.7)`，且真实高度 ≥ `max-6`（不被 flex 压扁）；
  - 松手持久化到 `localStorage.mewcode.terminalHeight`，松手后不塌；双击复位 300。

失败时报告写 `<out>/drag-report.json`（含 `fail` 与已完成的步骤），截图仍在 `<out>/drag-*.png`，退出码 1。

## mock-llm.mjs 场景

OpenAI-compat（`POST /v1/chat/completions` 流式 SSE；`GET /v1/models`），零 npm 依赖，默认端口 19014：

| 用户消息（`CALL_*` / `Query:`） | 行为 |
| --- | --- |
| 普通文本 | 回显 `已收到：<前 60 字>`（分两段流式） |
| `CALL_BASH` | 第 1 轮返回 `Bash` tool call（`echo mewcode-tool-ok`），拿到 tool 结果后回 `BASH_RESULT: ...` |
| `CALL_SKILL:<name>` | 第 1 轮 `LoadSkill {name}`，之后回 `SKILL_RESULT: ...` |
| `CALL_AGENT_FORK` | 第 1 轮 `Agent`（fork 子代理），之后回 `AGENT_FORK_RESULT: ...` |
| `CALL_AGENT:<type>` | 第 1 轮 `Agent`（`subagent_type`），之后回 `AGENT_RESULT: ...` |
| 记忆召回 side-query（`Query:`） | 直接回 `{"selected_memories":[]}`（或 `--memory-file` 指定项），不计入任务消息 |

调试端点：`GET /__health`、`GET /__state`（请求列表：`n/text/tools/lastTool/toolNames/model`）、`POST /__reset`。
仅当请求带 `tools` 且是 `CALL_BASH` 等首轮时才发 tool call；工具结果通过后续请求中的 `role:"tool"` 消息回传。

## 与 `.cache/verify/` 旧脚本的差异

- 去除 `D:\develop\mewcode-java` 等硬编码路径，统一以仓库根为基准，输出进 `build/e2e/`。
- `r75-start.mjs` 的功能并入 `start-app.mjs`（参数化 `--app/--cdp-port/--mock-port/--profile/--out/--timeout/--stop/--status`）。
- `r74-mock.mjs` 的 r74 专用标记（`MEMORY_*` 等）改为通用 `CALL_*` 场景；去掉对 `.cache` 的写入。
- `r76-drag-e2e.mjs` 的全部拖拽断言保留；新增 `--app` 自动启动/停止与 mock 请求数记录（best-effort）。
- `pkg-smoke.ps1` 的仓库根由 `$PSScriptRoot` 推导，临时/日志文件移到系统临时目录。

## 已知限制

- 拖拽 E2E 依赖窗口尺寸（终端上限按 `innerHeight*0.7` 计算）；无头/小窗口可能失败，建议 1280×800 以上。
- `start-app.mjs` 以 Windows 为主要目标（使用 `taskkill /T /F` 清理进程树）；macOS/Linux 走 `SIGTERM` 分支，未在 CI 验证。
- 打包冒烟仅 Windows（内置 JRE 目录假设 `resources\runtime\bin\java.exe` 与 `resources\mewcode.jar`）。
- E2E 不覆盖真实 LLM；真实模型契约见 `scripts/contract/README.md`。
