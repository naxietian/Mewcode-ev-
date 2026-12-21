# 视觉验收：预览脚手架 + 富内容种子会话

一条命令构建前端 + 后端 jar、生成 5 个种子会话、后台启动带富内容会话的预览服务，并打印
`URL / URL_LIGHT / URL_DARK / PORT / PID / TOKEN / LOG / STATE`。**不改任何应用源码**；本目录脚本只写
`scripts/visual/` 与 `.cache/visual/`。

## 快速开始

```powershell
# 推荐（Node 24 直接跑，零依赖；不受嵌套 pwsh 限制影响）
node scripts/visual/preview.mjs --port 19077 --fresh

# 或 PowerShell 封装（等价；脚本主体仍是 preview.mjs，-Java 会映射为 MEWCODE_JAVA）
pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 -Fresh
pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 -SkipBuild -Fresh
pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 -SkipBuild -Java D:\develop\jdk-21.0.13.1

# 只重建种子（保留已有会话目录，可加 --fresh 清空）
node scripts/visual/seed-sessions.mjs [--fresh] [--workdir <dir>]

# 停止（按端口 / 按 PID / 全部；只结束命令行含 mewcode 的 java，不误杀 gradle）
pwsh -NoProfile -File scripts/visual/stop.ps1 -Port 19077
node scripts/visual/preview.mjs --port 19077 --stop
pwsh -NoProfile -File scripts/visual/stop.ps1 -ProcessId <pid>
```

- 默认端口 `19077`（只监听 `127.0.0.1`）；`--port/--wait/--skip-build/--fresh/--stop/--java` 在
  `preview.mjs` 与 `preview.ps1` 中同名（PowerShell 风格 `-Port` 等也接受）。
- 退出码 `0` = token 已取到 + `/healthz` 200 + `/` 与 `/sessions` 冒烟通过；java 进程保持后台运行，脚本不 kill。
- `preview.ps1` / `stop.ps1` 以 **UTF-8 BOM** 保存：Windows PowerShell 5.1（`powershell.exe`）与 PowerShell 7（`pwsh`）都能直接运行；
  若改回无 BOM，5.1 会按 ANSI 解码中文注释并报 `ParserError`（已在 5.1 下实测通过）。
- 启动前若 `.cache/visual/<port>.json` 记录的 PID 仍存活（或该端口被 mewcode java 占用），先停旧进程。
- `--skip-build`：直接用现有 `frontend/dist` + `build/libs/mewcode.jar`。若 jar 内嵌 `web/index.html` 与
  `frontend/dist/index.html` 哈希一致则只提示一致；不一致/缺失或 dist 比源码旧、jar 比 dist 旧时给出明显警告。
- 输出同时写 `.cache/visual/<port>.json`（`url/urlLight/urlDark/token/pid/javaPath/javaVersion/sessions/...`）。

## 产物与目录布局

| 路径 | 说明 |
|---|---|
| `scripts/visual/seed-sessions.mjs` | 生成种子会话（纯 Node，直接写 JSONL；不依赖 java） |
| `scripts/visual/preview.mjs` | 构建（npm + gradlew）、种子、启动、取 token、冒烟、状态文件（真正实现） |
| `scripts/visual/preview.ps1` | 薄封装 → `preview.mjs`；支持 `-Port/-SkipBuild/-Fresh/-Stop/-Java/-WaitSeconds` |
| `scripts/visual/stop.ps1` | 按端口/PID/全部停止预览 java（CIM 不可用时退化为按 java 进程名） |
| `.cache/visual/workdir/` | 预览服务工作目录（`WorkingDirectory`）：`.mewcode/sessions/*.jsonl` 种子会话；`.mewcode/sessions/<sid>.{usage,changes,todos,meta}.json(l)` 侧车；`.mewcode/file-history/<sid>/` 检查点快照与备份；以及 9 个样例源码文件（`src/`、`docs/`、`README.md`…）供 `@文件` 补全与右面板「文件」查看 |
| `.cache/visual/<port>.json` | 启动状态（token、PID、URL、会话列表…） |
| `.cache/visual/preview-<port>.log` / `.err.log` | 服务日志；`Remote UI: http://127.0.0.1:<port>/?token=<token>` 与 `Access token` 在此 |
| `.cache/visual/build-frontend.log` / `build-gradle.log` / `seed.log` | 各阶段构建/种子日志 |
| `.cache/visual/fixtures.json` | 种子索引（会话 id → 时间、标题、消息数、检查点 record、覆盖的块类型） |

启动命令形态（与 `scripts/accept-m5.ps1` 的 `--remote` 一致）：

```
java -jar build\libs\mewcode.jar --remote=<port> D:\develop\mewcode-java\.mewcode\config.yaml
  WorkingDirectory = .cache\visual\workdir
  MEWCODE_CONFIG   = D:\develop\mewcode-java\.mewcode\config.yaml
```

配置通过**位置参数**传给 jar（`MewCode` 支持 positional config；`MEWCODE_CONFIG` 作为双保险）。
服务端会话目录为 `<WorkingDirectory>/.mewcode/sessions`（`SessionManager` 用 `user.dir`），
所以种子必须放在 workdir 的 `.mewcode/sessions` 下——脚本已按此布局生成；`.usage.jsonl` 不会被 `/sessions` 列出。

## 种子会话（5 个，历史回放形态）

| id | 分组 | 消息数 | 检查点 record | 说明 |
|---|---|---|---|---|
| `20261217-1540-23e9` | 今天（当前） | 32 | 1, 20, 25 | 富内容主会话：「为 mewcode 增加搜索高亮并修复移动端侧栏」（中文长标题）；末尾含 3 条审批 + 1 组追问记录 |
| `20261216-1042-2ac4` | 昨天 | 15 | 1, 12 | 同主题的短标题版本（验证长/短标题截断） |
| `20261214-1518-28f5` | 更早 | 10 | 1, 7 | 「给项目补一份架构文档，并把终端面板的截图流程写清楚」 |
| `20261212-0936-ac8c` | 更早 | 6 | 1, 5 | 「解释一下 /compact 的触发条件」 |
| `20261208-1108-5c81` | 更早 | 12 | 1, 11 | 「CI 上前端构建偶尔 OOM…」；带 `meta.json` 默认归档 |

- 会话 id 由运行当天日期 + 固定「月日-时分/序号」生成（如 `20261220-1540-23e9`，每次 `--fresh` 后从日志/`fixtures.json` 取实际 id）；同一会话在同日重跑覆盖同一文件；mtime 设为**当前时间**（`/sessions`
  按文件 mtime 倒序，当前会话排第一）。其余会话 mtime 固定为各自日期的时间（昨天/更早），不受重跑影响。
- M6-C 种子补充：
  - `*.meta.json`：昨天那条种子置顶（`pinned:true`），最旧那条归档（`archived:true`），其余无 meta（默认未置顶/未归档）；用于验收侧栏「置顶 / 归档」分组、重命名/删除/置顶/归档菜单。
  - 富内容会话末尾按真实落盘格式追加审批/追问记录（`role:"system", type:"permission"|"ask_user"`）：允许一次 / 始终允许 / 拒绝并带反馈各 1 条，追问 1 组（单选 + 多选 + 纯文本「备注」），回放时成对发出 `permission_request`/`permission_settled`、`ask_user`/`ask_user_settled`，用于验收历史回放卡片（历史态置灰）。
  - 工作目录源码样例 9 个文件：`README.md`、`src/App.tsx`、`src/components/{Shell,SearchPanel}.tsx`、`src/lib/{highlight,api}.ts`、`docs/{architecture,visual-qa}.md`、`scripts/accept.ps1`；用于 `@` 文件补全（`GET /files`）与右面板「文件」页签。
- `SessionManager.listSessions` 的规则：`title` = 首条 `role:"user"` 记录（完整内容，不截断）；
  `messageCount` = 非空 JSONL 记录数；`updatedAt` = 文件 mtime；按 mtime 倒序；空文件不列出。
  所以种子把首条 user 长消息作为标题（前端按宽度截断），工具结果的 `role:"user"` 记录不计入标题。
- 回放支持 `replay_user` / `replay_assistant` / `tool_use` / `tool_result` / `checkpoint` / `file_change`，
  以及 M6-C 新增的 `permission_request`/`permission_settled`、`ask_user`/`ask_user_settled`（见 `RemoteServer.replayFrames`）；
  以下块类型**已写入种子并能在 JSONL 里看到**，但当前 `replayFrames` 不会回放成对应 Block：
  - thinking 块（`role:"assistant"` 带 `thinking` 字段的记录）：被跳过；
  - 错误块（`error` 记录）：被忽略；
  - 计划模式（`plan_mode`/`ExitPlanMode` 结果）与压缩（`role:"system", type:"compact_boundary"`）：被跳过；
  - 工具耗时（`elapsed`）：`tool_result` 回放事件不带 `elapsed`，故工具卡「耗时」徽标不会显示（实时事件才有）。
  截图若必须出现这些块，需要实时交互触发（mock/注入已确认不做），或另行扩展回放契约。
- 富内容会话已覆盖且**可回放**的内容：用户气泡（真实长需求 + 多轮追问）、助手 Markdown（`##`/`###` 标题、段落、
  无序/有序列表、行内代码、带语言标注的代码块、GFM 表格、引用 `>`、行内/外链链接）、工具成功与失败
  （ReadFile/WriteFile/EditFile/Glob/Grep/Bash/TodoWrite 共 24 个 tool_use / 24 个 tool_result；失败含
  `Error: old_string not found in file` 的 EditFile（`is_error: true`，卡片「失败」）、`Exit code 2` 的 tsc、
  `Exit code 1` 的 vitest；长输出 6 个（>500 字符）：ReadFile 全文件、EditFile diff、`npm run build` 输出、
  vitest 失败/通过输出等）、3 个检查点（`record=1,20,25`，`ts` 为 epoch-millis；含 `.mewcode/file-history/`
  备份快照，支持 CheckpointMarker 与回滚/预览）。
- 工具调用参数与真实后端一致：`EditFile {file_path, old_string, new_string}`、`WriteFile {file_path, content}`、
  `ReadFile {file_path, offset, limit}`、`Bash {command, timeout}`、`Grep {pattern, path, include}`、`Glob {pattern}`、
  `TodoWrite {todos:[{content,status}]}`。`tool_results` 的 `content` 与真实工具输出同格式（ReadFile 带行号、
  EditFile 的 `Updated … with N additions…` + diff、Bash 失败 `Exit code N`、TodoWrite `待办已更新：…`）。

## 环境与排障

- **Java 21（必须）**：jar 由 Gradle toolchain 21 编译（class file 65.0）。本机 `JAVA_HOME=D:\develop\jdk` 是
  Java 17，直接 `java -jar` 会报 `UnsupportedClassVersionError: class file version 65.0`。
  `preview.mjs` 的 `resolveJava(21)` 顺序：
  `--java` / `MEWCODE_JAVA`（也可 `PREVIEW_JAVA`，可给 java.exe 或 JDK 目录）→ `JAVA_HOME`（读 `release`，<21 跳过）→
  扫描 `D:\develop\jdk-21*`（JAVA_HOME 同级）、`%USERPROFILE%\.jdks\*`、`C:\Program Files\Java\latest\jdk-*`、
  `Program Files\{Eclipse Adoptium,Microsoft,Zulu}\*` → PATH 上的 `java`（探测 ≥21）→ 报错并提示设 `MEWCODE_JAVA`。
  启动日志会打印 `Java 运行时：<路径>（Java <版本>）`。手写临时方案也可用：
  `$env:JAVA_HOME='D:\develop\jdk-21.0.13.1'; $env:Path='D:\develop\jdk-21.0.13.1\bin;'+$env:Path`。
- **gradle 需要写 `~/.gradle`**：在 `workspace-write` 沙箱里 `gradlew.bat shadowJar` 会失败
  （`gradle-8.13-bin.zip.lck (拒绝访问)`），脚本会在日志尾给出提示。请在能写用户目录的终端/完整权限下运行完整构建；
  受限时用 `--skip-build` 复用已有 jar（脚本会做 jar 内嵌 dist 哈希校验）。
- **`npm run build`**：`frontend/package.json` 的 `build = tsc --noEmit && vite build`；脚本优先 `npm run build`，
  失败自动回退 `node node_modules/typescript/bin/tsc --noEmit` + `node node_modules/vite/bin/vite.js build`。
- **嵌套 pwsh 被拒**：在某些受限沙箱里从 pwsh 再启动 `pwsh.exe` 会报
  `Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied`。此时直接跑 `node scripts/visual/preview.mjs ...`，
  功能完全一致。
- **后台进程被回收**：`preview.mjs` 以 `spawn(..., {detached:true, stdio: 文件, windowsHide:true}).unref()` 启动 java，
  正常终端里脚本退出后 java 继续运行（已验证：独立启动后跨调用存活）。若你的执行环境用 Windows Job Object
  在命令结束时回收整个进程树，java 会随命令一起退出——此时请在独立终端/持久化 shell 里跑启动命令，
  或把「启动 + 截图」放在同一次调用里。服务日志与 `.cache/visual/<port>.json` 可用来判断进程是否还活着。
- **端口冲突**：启动前自动停掉该端口上的旧预览（状态文件 PID + 监听端口兜底）；`stop.ps1` 只结束命令行含
  `mewcode` 的 java，不会误杀 gradle/其他 java。
- **会话目录不对**：确认 `.cache/visual/workdir/.mewcode/sessions` 有 5 个 `.jsonl`；`/sessions` 返回 0 说明
  WorkingDirectory 或 `--workdir` 不一致。`/sessions/<id>/messages` 是历史回放接口（不是 `/history`；
  `/history` 未注册，返回 404）。历史会话不是当前会话时，`/messages` 需先 `POST /sessions/<id>/activate` 才会回放
  （服务启动时默认激活最新的富内容会话）。

## 已验证（2026-12-17）

- `node scripts/visual/preview.mjs --port 19077 --skip-build`（16:02）：Java 自动选到 `jdk-21`（21.0.13.1），token 打印、
  `/healthz` 200、`/` 200（`<title>mewcode</title>` + `#root` + module 脚本）、`/sessions` 5 条（倒序、标题/消息数/
  updatedAt 正确）、`/sessions/20261217-1540-23e9/messages` 事件 82 条（replay_user 15、replay_assistant 13、
  tool_use 24、tool_result 24、checkpoint 3，另有 commands/connected/todo_update 各 1；其中 12 条空 `replay_user`
  由 `reduce.ts` 修复后不再入块）、`/sessions/<id>/checkpoints` 3 个（`ts` 为 epoch-millis）、检查点预览可读、`/search` 可用；
  工具结果里 `is_error` 1 个（EditFile `Error: old_string not found in file`）、`Exit code [1-9]` 2 个（tsc 2、vitest 1）、
  长输出 6 个。
- 历史会话 `20261216-1042-2ac4`：`POST /sessions/<id>/activate` 后 `/messages` 回放 54 条事件（replay_user 8、
  replay_assistant 7、tool_use/tool_result 17/17、checkpoint 2），`/sessions` 的 `current` 随之移动；切回富会话正常。
- 16:10 重建 `frontend/dist` 后，jar 内嵌 `web/index.html` 与 `dist/index.html` 字节一致（977 字节；`--skip-build` 哈希校验通过）。
- `npm run build`（tsc + vite）在本次会话成功；`gradlew.bat shadowJar` 因沙箱不可写 `~/.gradle` 未能在此会话完成，
  已由 lead 在完整权限下构建成功（`build/libs/mewcode.jar` 15:59）。
- Windows PowerShell 5.1 下 `powershell.exe -File scripts\visual\preview.ps1 -Port 19078 -SkipBuild -Java D:\develop\jdk-21.0.13.1`
  成功启动（`-Java` 选择 jdk-21、输出 URL/PORT/PID/LOG/STATE），`stop.ps1 -Port 19078` 成功结束 PID 后 `/healthz` 变为
  `ECONNREFUSED`；`preview.mjs --port 19079 --stop` 空闲时退出 0。
