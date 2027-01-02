# TUI 使用手册

> 本文档基于源码核对：`src/main/java/com/mewcode/MewCode.java`（入口与参数）、`src/main/java/com/mewcode/tui/MewCodeModel.java`（键位与界面）、`src/main/java/com/mewcode/command/CommandRegistry.java`（内置斜杠命令）、`src/main/java/com/mewcode/permission/`（权限模式）与 `src/main/java/com/mewcode/tui/tea/`（TEA 事件循环）。
> 适用于 v0.5.0。旧版快照见 [`04-tui-manual.md`](04-tui-manual.md)。
>
> v0.5.0 对 TUI 的影响：Windows 上可用 Job Object 沙箱（仅资源/生命周期限制，见 §5.4）；模型 Key 可由凭据存储托管，TUI 读取时按优先级解析（§1.2）；Glob/Grep 复用工作区索引（§7）；崩溃日志位置与排查（§10）；TUI 不提供凭据管理、性能面板与观测开关界面（§8、§9）。

## 1. 启动

```powershell
# 推荐：用仓库脚本启动（自动定位 Java 21 并先构建前端/后端）
.\dev.ps1

# 手动（已构建时）
java -jar build/libs/mewcode.jar
```

- TUI 需要**真实终端**（JLine 需要 raw mode）：PowerShell、Windows Terminal、cmd、macOS Terminal/iTerm2、Linux 终端。**不要在 IDEA 的 Run 窗口、Gradle `run` 或重定向输出里跑**，否则会出现"哑终端"或花屏。
- 找不到 Java 21 时 `dev.ps1` 会提示 `未找到 Java 21`；可设置 `MEWCODE_JAVA` 或 `JAVA_HOME`。
- 启动后显示 banner（猫、版本、模型、当前目录），随后进入输入区。
- Telegram 风格：按 Enter 发送；`Ctrl+J` 换行；输入区下方是状态栏。

### 1.1 命令行参数

| 参数 | 说明 |
| --- | --- |
| （无参数） | 进入 TUI |
| `-p "<prompt>"` / `-p=<prompt>` | 非交互打印模式：运行一轮并输出到 stdout，不进入 TUI（适合脚本/CI） |
| `--output-format text\|stream-json` | 配合 `-p`：`text`（默认）或 `stream-json`（逐行事件 JSON） |
| `--remote[=addr]` | 启动远程服务（Web + API + SSE/WS + 终端），默认 `127.0.0.1:18888`；不进入 TUI |
| `--allow-remote` | 仅 `--remote` 时有效：显式允许绑定非回环地址（如 `0.0.0.0:18888`）；未带时非回环地址会拒绝启动 |
| `--tls-cert <pem>` / `--tls-key <pem>` | 仅 `--remote` 时有效：成对提供，启用 HTTPS/WSS；文件缺失或不可读则启动失败 |
| `--teammate --team-name <t> --agent-name <n>` | 内部入口：被协调者拉起的队友进程，不是给用户用的 |
| `<path>`（其它位置参数） | 作为配置文件路径；也支持环境变量 `MEWCODE_CONFIG` |

说明：

- 没有 `--help`/`-h`/`--version`；参数未知时会落入"配置文件路径"或被忽略。查看版本请用 `java -jar build/libs/mewcode.jar -p "..."` 或看启动 banner。
- `--remote`、`--allow-remote`、`--tls-cert`/`--tls-key` 属于远程服务（Web/桌面）能力，不改变 TUI 行为；它们的安全语义见 [`security.md`](security.md)。
- `-p` 与 `--remote` 同时给出时，`-p` 优先（打印模式直接返回）。

### 1.2 配置文件查找

- **显式路径**（位置参数或 `MEWCODE_CONFIG`）：只读该文件；不存在则报 `Configuration error`。
- **未指定**：按顺序合并（后者覆盖前者）：
  1. `~/.mewcode/config.yaml`（全局）
  2. `<cwd>/.mewcode/config.yaml`（工作区）
  3. `<cwd>/.mewcode/config.local.yaml`（工作区本地覆盖，建议 `0600`）
- TUI / `-p` 模式要求至少一个可用 provider；一个都没有会报配置错误并退出。`--remote` 模式允许无 provider 启动（欢迎页引导配置）。
- **凭据解析（v0.5.0）**：provider 的 Key 按 `api_key`（明文）> 凭据存储（`api_key_stored: true` 时按 provider 名读取系统凭据存储 / 回退加密文件）> `api_key_env` > 协议默认环境变量 的顺序解析。TUI 本身不提供保存/删除凭据的界面；在 TUI 里仍需写 `api_key` 或 `api_key_env`，或先在 Web/桌面端「设置 → 模型服务」保存一次（保存后 `config.yaml` 只留 `api_key_stored: true`），TUI 即可直接使用。凭据后端由 `MEWCODE_CREDENTIAL_BACKEND` 选择（`auto`/`dpapi`/`keychain`/`secret-service`/`file`）。
- **可观测性环境变量**：`MEWCODE_OBSERVABILITY`、`MEWCODE_OTLP_ENDPOINT`、`MEWCODE_OTEL_SERVICE_NAME`、`MEWCODE_OBSERVABILITY_SAMPLE_RATE`、`MEWCODE_OBSERVABILITY_SPAN_CAPACITY` 只在 `--remote` 服务中解析并生效；TUI 进程本身不暴露 `/metrics` 等端点。

## 2. 界面

```
                                                                    ┌─ 顶部：banner（猫 / 版本 / 模型 / cwd）
  ❯ 你的输入                                                         │
  ─────────────────────────────────────────────────────────────────  │
  ● 运行中 · 1 个工具 · 0:12  · 权限 default (shift+tab) · deepseek-chat · mcp: 2/2
```

- **对话区**：Markdown 渲染（标题、列表、代码块、表格、引用等），用户/助手消息、工具调用（单行摘要，可折叠）、思考块、审批对话框、追问对话框、待办（TUI 不展示 todo 面板）、子智能体输出（缩进块）。
- **输入区**：单行变高，支持 `/` 命令菜单与 `@` 文件引用菜单；状态栏显示当前权限模式提示、模型名、MCP 连接状态、队友数（`· N teammates`）。
- **滚动**：PgUp / PgDn 或鼠标滚轮（每次 3 行）；新输出到达时自动贴底，手动上滚后停止跟随。
- **窗口尺寸**：自动适应终端；过窄时 Markdown 表格/代码块会按宽度折行。

## 3. 键位

以下键位在 `MewCodeModel.java` 中处理（空闲与运行中行为不同）：

| 按键 | 行为 |
| --- | --- |
| `Enter` | 发送当前输入（空闲时）；菜单打开时选中菜单项 |
| `Ctrl+J` | 在输入中插入换行（不发送） |
| `Tab` | 在菜单中补全/切换候选；普通输入时插入 4 个空格 |
| `↑` / `↓` | 空闲且输入为空：浏览输入历史（保存在 `~/.mewcode/prompt_history.jsonl`）；菜单打开：上下移动；运行中：不处理（滚动请用 PgUp/PgDn/滚轮/Home/End） |
| `PgUp` / `PgDn`、滚轮 | 滚动对话区（PgUp/PgDn 按屏；滚轮约 3 行/格）；`Home` / `End` 跳到顶部/底部 |
| `Ctrl+O` | 折叠/展开工具与子智能体的详细输出（"ctrl+o to expand" 提示处） |
| `Shift+Tab` | 循环切换权限模式：`default` → `accept-edits` → `plan` → `YOLO`（仅空闲时；运行中忽略） |
| `Esc` | 运行中：把当前 Agent 回合转到后台继续，回到输入区（不取消回合）；审批/追问对话框中：拒绝/取消；菜单打开：关闭菜单；`/resume` 选择器中：取消 |
| `Ctrl+C` | 退出（保存当前会话的部分输出）；在对话框或流式输出中：拒绝/取消当前操作 |
| `/`（行首） | 打开斜杠命令菜单：输入过滤、`↑`/`↓` 选择、`Enter` 执行、`Tab` 补全、`Esc` 关闭 |
| `@`（行首或词首） | 打开工作区文件引用菜单：输入过滤、`↑`/`↓` 选择、`Enter` 插入、`Esc` 关闭 |
| `j` / `k` | 仅在 `/resume` 选择器等列表界面中上下移动（不是聊天区滚动） |
| `Backspace` / `Ctrl+H` | 删除输入字符；菜单打开时从过滤词删除 |

说明：

- 没有 `Ctrl+R` 搜索、没有快捷键自定义、没有多行编辑器（`$EDITOR`）；输入历史仅当前用户文件。
- 运行中仍可输入并排队（输入框可编辑）；`Esc` 转后台后可以继续输入下一条。
- TUI 不处理鼠标点击菜单；菜单用键盘导航。

## 4. 斜杠命令

### 4.1 内置命令（13 个，`CommandRegistry.registerDefaults()`）

| 命令 | 别名 | 说明 |
| --- | --- | --- |
| `/help` | `/h`、`/?` | 列出所有已注册命令与说明（含自定义命令与技能） |
| `/status` | `/s` | 当前状态：模型、provider、会话、权限模式、目录、上下文占用等 |
| `/plan` | `/p` | 切换到 **plan** 模式（只读：只允许写计划文件；退出/批准计划见 §5.2） |
| `/compact` | `/c` | 立即压缩上下文（接近 `context_window` 时会自动压缩） |
| `/clear` | — | 清空当前对话并开新会话（不删除旧会话文件） |
| `/resume` | `/r` | 打开历史会话选择器（输入即搜索、`j`/`k` 或 ↑/↓ 移动、`Enter` 恢复、`Esc` 取消） |
| `/rewind` | — | 打开检查点回退选择器；仅回退**文件内容**（不回退对话历史） |
| `/session` | — | 会话管理：`/session list`、`/session info`（会话路径、消息数等） |
| `/memory` | — | 自动记忆：`/memory list`、`/memory clear` |
| `/mcp` | — | 查看 MCP 服务连接状态与工具数 |
| `/skills` | — | 列出可用技能（`/skills` 或 `/skills list`）；`/skills reload` 热重载 |
| `/review` | — | 审查当前代码变更（`/review [focus]`，focus 为可选关注点） |
| `/sandbox` | — | 查看/切换 OS 沙箱与权限相关设置（交互选项：1/2/3，语义见 §5.4） |

`/exit` 不是命令——退出请 `Ctrl+C`。`/help` 输出的命令列表是权威来源（含动态加载项）。

### 4.2 自定义命令

- 目录：`~/.mewcode/commands/**.md` 与 `<cwd>/.mewcode/commands/**.md`；子目录用 `:` 连接（`git/log.md` → `/git:log`）。
- 格式：Markdown 文件；可选 frontmatter 字段 `description`、`argument-hint`、`aliases`；正文中的 `$ARGUMENTS` 会替换为命令后的参数。
- 修改后新开会话或重新加载生效（无热重载命令；`/skills reload` 只重载技能）。
- 与内置命令同名会冲突：注册时会告警（alias 冲突抛异常），以内置为准。

### 4.3 技能（Skills）

- 目录：`~/.mewcode/skills/<name>/SKILL.md` 或 `<cwd>/.mewcode/skills/<name>/SKILL.md`。
- 技能注册为 `/<name>` 斜杠命令；`/skills reload` 可在不重启的情况下重新扫描。
- `SKILL.md` 可带 `mode: fork` 等元数据，按技能执行器语义执行。

## 5. 权限模式、审批与计划模式

### 5.1 四种权限模式

`Shift+Tab` 循环（空闲时）；`/sandbox` 或配置项 `permission_mode` 也可指定。

| 模式 | 读（Read/Glob/Grep 等） | 写（Write/Edit） | 执行（Bash 等） |
| --- | --- | --- | --- |
| `default` | 自动允许 | 询问 | 询问 |
| `accept-edits` | 自动允许 | 自动允许 | 询问 |
| `plan` | 自动允许 | 仅允许写计划文件 | 询问（只读命令可白名单） |
| `bypass`（YOLO） | 自动允许 | 自动允许 | 自动允许 |

- 审批对话框出现时：`←`/`→` 或 `Tab` 选择；`Enter` 确认；`Esc` 拒绝；在 "No" 上直接打字会把你的输入作为拒绝理由/修改意见发送（让 Agent 改方案）。
- 选项通常为：**Yes** / **Yes, and don't ask again for this pattern** / **No**（具体文案随工具与规则而定）。"don't ask again" 会为该命令模式建白名单（持久化到用户配置）；请谨慎使用宽泛模式。
- YOLO（`bypass`）不做任何审批；在共享/生产环境慎用。
- 危险命令检测与白名单：`PermissionChecker` 结合内置的只读/安全命令判断（`SafeCommands` 等）与白名单规则；白名单可按工具/命令前缀细化。

### 5.2 计划模式（Plan）

- 进入：`/plan` 或 `Shift+Tab` 到 `plan`，或配置 `permission_mode: plan`。
- 计划文件写到 `<cwd>/.mewcode/plans/<slug>.md`；Agent 只被允许写该计划文件，其余写/执行仍需审批。
- 计划完成后 Agent 调用 `exit_plan_mode`，弹出计划批准对话框：
  - **Yes, enter YOLO**：切到 `bypass` 并开始执行；
  - **Yes, manually approve edits**：保持逐项审批（相当于 `default`/`accept-edits`）；
  - **Tell MewCode what to change**：输入修改意见继续讨论。
- `Esc` 拒绝/返回计划模式。

### 5.3 追问与待办

- 模型调用 `AskUserQuestion` 时，TUI 弹出问答对话框：`↑`/`↓` 选选项、`Enter` 确认、可输入自定义回答；`Esc` 取消（本轮按"未回答"处理）。
- 待办（TodoWrite）在 TUI 中**不显示独立面板**；状态栏/事件中可看到进度提示（`TodoUpdateEvent` 不被 TUI 渲染）。Web/桌面端有待办面板。

### 5.4 沙箱（`/sandbox`，v0.5.0 更新）

- **启动时**：`SandboxFactory.create()` 若当前平台驱动可用（Linux `bwrap`、macOS `sandbox-exec`、Windows `WindowsSandbox` + PowerShell 5.1），TUI 会把沙箱注入 `BashTool`，默认配置为：允许写工作目录与 `/tmp`、禁止写敏感配置路径、**允许网络**（`networkEnabled=true`）；此时仍走常规权限审批。驱动不可用时 `/sandbox` 只显示"不可用（当前平台不支持或沙箱工具未安装）"。TUI 的沙箱启用**不读取** `config.yaml` 的 `sandbox` 节点（该节点及 `auto_allow`/`network_enabled` 主要作用于 `--remote` 服务），以 `/sandbox` 的交互选择为准。
- **交互选项**：
  - `1`：沙箱 + 自动放行（`PermissionChecker.setSandboxEnabled(true)`，Bash 命令不再逐条审批）；
  - `2`：沙箱 + 常规权限（启用沙箱但不自动放行）；
  - `3`：关闭沙箱（Bash 回到无沙箱执行，仍受常规审批约束）。
- **平台能力差异**：
  | 平台 | 驱动 | 文件系统隔离 | 网络隔离 | 说明 |
  | --- | --- | --- | --- | --- |
  | Linux | `bwrap` | 写白名单（工作目录、`/tmp`），敏感路径只读 | TUI 下允许网络 | 依赖 `bwrap` |
  | macOS | `seatbelt`（`sandbox-exec`） | 写白名单，敏感路径只读 | TUI 下允许网络 | 依赖系统 `sandbox-exec` |
  | Windows | `job-object` | **无** | **无** | 仅进程数（默认 64）/ 作业内存（默认 4096 MB）/ CPU 时间限制与父子进程清理；依赖 PowerShell 5.1 |
- **已知限制（Windows）**：`/sandbox 1` 在 Windows 上仍会直接启用"自动放行"，而 Job Object 并不隔离文件系统与网络——这等于让命令无审批执行。**在 Windows 上请使用 `/sandbox 2`（沙箱 + 常规权限）或 `3`（关闭）**；该路径尚未按 `restrictsFilesystem()` 降级，详见 [`security.md`](security.md) §6 与 §12。

## 6. 会话、上下文与回退

- 会话文件：`<cwd>/.mewcode/sessions/<timestamp>-<hex>.jsonl`（JSONL，每行一条消息/事件，可回放）。
- `/clear` 新开会话；`/resume` 从历史选择并恢复；`/session list` 列出；`/session info` 看当前会话详情。
- 上下文压缩：接近 provider 的 `context_window` 时自动压缩；也可 `/compact` 手动触发。失败会提示 `Compact failed: …`（常见原因：模型/网络/上下文异常）。压缩会总结较早消息，保留最近消息与关键状态。
- 回退（Rewind）：`/rewind` 列出检查点；只恢复文件内容到检查点状态，**不回退对话历史**；无检查点时显示 `No checkpoints to rewind to.`。回退后可通过再次 `/rewind` 或检查点快照恢复（取决于检查点保留策略）。
- 文件编辑：`Write`/`Edit` 工具的效果同时记录检查点，便于回退。
- 自动记忆：本轮结束异步提取/整理，下一轮按需召回（8s 超时）；`/memory` 查看/清理。敏感内容不要写进会触发记忆的对话（如密钥）。

## 7. 工具与扩展

- **工具**：Read、Write、Edit、Glob、Grep、Bash、TodoWrite、AskUserQuestion、Agent（子智能体）、计划/退出计划、MCP 工具、Skills（`LoadSkill`/`InstallSkill`）、工作树/团队任务等。工具列表受权限模式与配置影响（如禁用子智能体时隐藏 `Agent`）。
- **Glob / Grep 索引（v0.5.0）**：`tool.impl.WorkspaceIndex` 在进程内缓存工作区文件索引，首次扫描后按 mtime/size 增量刷新（并落盘到 `~/.mewcode/cache/index-<hash>.json`，每 60 秒校验一次）；Glob/Grep 复用该索引，Grep 跳过二进制与 >512 KB 文件，索引跳过 `.git`、`node_modules`、`target`、`dist` 等目录。缓存损坏或缺失会自动重建；同一秒内被外部改写且大小不变的文件可能短暂命中旧条目。
- **Bash 与沙箱**：Bash 命令经 `BashTool` 走 `Sandbox.prepare()` 统一处理超时、输出上限与取消/超时后的进程清理；TUI 沙箱默认配置见 §5.4（Windows Job Object 仅资源/生命周期限制，不隔离文件系统与网络）。
- **子智能体**：`Agent` 工具可派生子智能体（默认最大递归深度 1，`max_subagent_depth` 0–5）；TUI 中以缩进块显示子智能体输出；`Ctrl+O` 展开细节。协调者模式（`enable_coordinator_mode`）下优先走团队协作；`--teammate` 进程由协调者拉起。
- **MCP**：`mcp_servers` 中配置的 stdio（`command`/`args`）或 HTTP（`url`、`transport: sse`）服务在启动时并行连接；失败的会给出警告并在 `/mcp` 中显示未连接。MCP 工具以 `mcp__<server>__<tool>` 形式暴露给模型。
- **Hooks**：`hooks` 配置的 `session_start` / `session_end` / `pre_tool_use` / `post_tool_use` 命令在 TUI 中同样生效（`pre_tool_use` 可拒绝工具）。
- **Skills**：见 §4.3。
- **自定义 Agent**：`<cwd>/.mewcode/agents/*.md` 与 `~/.mewcode/agents/*.md` 作为 `Agent` 工具的 `subagent_type` 备选。

## 8. 已知限制（TUI 专属）

- **无附件**：不能粘贴图片或附加文件（Web/桌面端支持图片与任意文件附件；TUI 的 `@` 只是引用工作区路径）。
- **无待办面板**：TodoWrite 的状态不在 TUI 可视化（Web/桌面端展示）。
- **无设置界面**：TUI 没有设置页；修改 `config.yaml`（模型、权限、代理、MCP、Hooks、沙箱、`max_subagent_depth` 等）后重启生效，或对支持的项使用 `/sandbox`、`/plan`、`/skills reload` 等命令。
- **无凭据管理/观测面板（v0.5.0）**：TUI 不能保存或删除凭据存储中的 Key（需在 Web/桌面端「设置 → 模型服务」操作，或写 `api_key`/`api_key_env`）；也没有性能与观测面板（`/metrics`、`/traces`、`/diagnostics/crash` 只在 `--remote` 服务中提供，可用 curl/桌面端查看）。
- **Windows 沙箱注意**：`/sandbox 1` 在 Windows 上会启用自动放行，但 Job Object 不隔离文件系统/网络，建议改用 `/sandbox 2` 或 `/sandbox 3`（见 §5.4）。
- **无主题自定义/无快捷键自定义**：颜色随终端主题；键位固定。
- **无会话分叉/编辑/重新生成/回滚撤销**：这些交互在 Web/桌面端提供（TUI 有 `/rewind` 但仅文件回退）。
- **无机器人/插件/备份/审计的管理界面**：这些通过配置或 Web/桌面设置页、REST API 管理；TUI 本身不显示机器人/插件/备份面板。
- **多语言**：TUI 界面文案为中文/英文混排（模型输出语言由提示词决定）；i18n 主要覆盖 Web/桌面核心交互。
- `-p` 打印模式无交互审批（按配置的权限模式处理；被拒会报错/提示），适合只读或 YOLO 场景。

## 9. 与 Web / 桌面端的差异

| 能力 | TUI | Web / 桌面 |
| --- | --- | --- |
| 运行方式 | 终端内 JLine | 浏览器（`--remote`）或 Electron 桌面（内嵌 JRE） |
| 核心 Agent/工具/权限/沙箱 | 同一套 Java 内核 | 同一套 Java 内核（共享协议与会话格式） |
| 会话文件 | `<cwd>/.mewcode/sessions/*.jsonl` | 同一格式，同一目录；可互相恢复 |
| 图片/文件附件 | 不支持 | 支持（配额：工作区 500 MiB / 单会话 200 MiB） |
| 待办面板 / 审批卡片 / 追问卡片 | 终端对话框 | 图形卡片（含审批结果回放） |
| 会话重命名/置顶/归档/删除 | 不支持 | 支持（侧栏菜单，`PATCH`/`DELETE /sessions/{id}`） |
| 消息编辑 / 重新生成 / 回滚撤销 | 不支持 | 支持 |
| 终端面板 | 无（用的是当前终端） | 内置 PTY 终端面板（可拖拽、多标签） |
| 设置页 / 插件 / 机器人 / 备份 / 审计 | 无（改配置或 API） | 设置页可视化；备份支持加密导出 |
| 凭据存储（v0.5.0） | 只读取解析（`api_key_stored` 时按库取 Key），无保存/删除界面 | 设置 → 模型服务可保存到系统凭据存储并查看状态 |
| 性能与观测（v0.5.0） | 无面板；不暴露 `/metrics` 等端点 | 设置 → 诊断 → 性能与观测；`--remote` 提供 `/metrics` `/traces` `/diagnostics/crash` |
| 沙箱（v0.5.0） | 启动即注入平台沙箱（允许网络）、`/sandbox 1/2/3` 切换；不读 `sandbox` 配置节点 | 读 `sandbox` 配置节点，按驱动能力上报；Windows 不自动放行 |
| 多语言界面 | 中文/英文混排 | 简体中文 / English 实时切换（核心交互） |
| 斜杠命令 | 13 个内置 + 自定义 + 技能 | 同一注册表，额外提供 `/skills`、`/skills reload` 等（另见 Web 命令面板 ⌘K） |
| 远程安全特性 | 不适用（`--remote` 才涉及） | 回环监听、`--allow-remote`、TLS、审计、限流、安全头 |

`--remote` 模式启动后的远程服务同时服务 Web 前端与桌面端（桌面端是套壳的远程客户端 + 本地进程管理）；协议细节见 [`02-protocol/transport.md`](02-protocol/transport.md) 与 [`02-protocol/events.md`](02-protocol/events.md)。

## 10. 故障排查

| 现象 | 可能原因与处理 |
| --- | --- |
| 花屏 / 按键无响应 / 无法输入 | 不是真实 TTY（IDEA Run、重定向、管道、某些 CI 终端）。请用 Windows Terminal / PowerShell 直接运行，并确认 `TERM` 正常 |
| `Configuration error: ...` | 没有可用 provider、显式配置路径不存在或 YAML 语法/字段错误；检查 `~/.mewcode/config.yaml` |
| `未找到 Java 21` | 安装 JDK 21 并设置 `JAVA_HOME` / `MEWCODE_JAVA` |
| Gradle 构建卡住 | 首次构建下载依赖/前端；检查网络或代理（`HTTP(S)_PROXY` / `config.yaml` 的 `proxy`），删除 `.gradle` 下的锁/残留后重试 |
| 报错 `HTTP 403 access_denied` | 密钥/端点不匹配（不是网络问题，也不是模型 ID 错）——核对 `base_url`、`api_key`/`api_key_env`/`api_key_stored` 与该厂商权限 |
| `HTTP 401 invalid key` | API Key 错误/过期；重新设置 key。若配置里是 `api_key_stored: true`，确认本机凭据存储中仍有该 provider 的 Key（`MEWCODE_CREDENTIAL_BACKEND` 是否指向了不同后端，或 Key 被删除），可用 Web/桌面端重新保存 |
| `Configuration error: ... missing API key` | 三者都未配置：明文 `api_key`、凭据存储（`api_key_stored`）与 `api_key_env`；在 Web/桌面端保存 Key 或改用环境变量 |
| `HTTP 404 / 400 model not found` | `model` 名称不在该端点可用列表；用 `/models` 或厂商控制台核对 |
| 启动即崩溃 | TUI / `--remote` 进程崩溃看工作目录 `.mewcode/crash.log`（`CrashLog` 的 `start`/`exit`/`crash` 行，JVM 致命错误另有 `hs_err_pid*.log`），也可在 设置 → 诊断 → 性能与观测 查看 `/diagnostics/crash`；桌面主进程自身异常在 `<userData>/logs/crash.log`；会话文件在 `<cwd>/.mewcode/sessions/`，可从中恢复上下文（`/resume`） |
| 审批对话框卡住 | `Esc` 拒绝；`Ctrl+C` 退出并保存部分输出 |
| 上下文超限或压缩失败 | 减少附件/长工具输出；`/clear` 开新会话；`/compact` 重试；检查 `context_window` 配置 |

排障通用资料：[`00-progress.md`](00-progress.md) 记录历史缺陷修复与验证；[`releases/`](releases/) 有各版本已知问题列表。
