# 架构

> 面向贡献者与二次开发者的架构说明（v0.4.0）。描述**代码在哪里、请求怎么走、状态存在哪、安全边界在哪**。
> 旧的协议/界面规范仍是细节权威：[`01-architecture.md`](01-architecture.md)（v1.0 四方边界）、[`02-protocol/transport.md`](02-protocol/transport.md)（传输契约）、[`02-protocol/events.md`](02-protocol/events.md)（事件契约）、[`03-frontend/`](03-frontend/)（前端规范）。

## 1. 一句话模型

**一个 Java 21 内核（Agent 循环 + 工具 + 权限 + 会话 + 远程服务），三种外壳**：

- **TUI**：`com.mewcode.tui` 直接驱动内核，JLine + 自研 TEA 循环；
- **Web**：`--remote` 启动 Javalin，浏览器通过 REST + SSE + WebSocket 连接；
- **桌面**：Electron 套壳（`desktop/`），管理一个内嵌 JRE 的 `mewcode.jar --remote` 子进程，界面复用同一套前端。

三种形态共享同一套 Agent、工具、权限、会话文件与配置格式；差异只在外壳交互与少量能力（附件、待办面板、终端面板等，见 [`tui.md`](tui.md) §9）。

## 2. 组件图

```mermaid
flowchart LR
  subgraph Clients["外壳 / 客户端"]
    TUI["TUI<br/>com.mewcode.tui"]
    WEB["Web 前端<br/>frontend/ (React 19 + Mantine)"]
    DESK["Electron 桌面<br/>desktop/ (main/preload)"]
    BOT["IM 机器人平台<br/>飞书/企业微信/OneBot/Webhook"]
  end

  subgraph Remote["远程服务层 com.mewcode.remote"]
    RS["RemoteServer<br/>Javalin 6 (HTTP/SSE/WS)"]
    AUTH["鉴权与入口防护<br/>ServerToken · OriginPolicy"]
    SEC["安全组件<br/>security.AuditLog · RateLimiter · TlsSupport"]
    HUB["SseHub / SessionHubs<br/>EventRingBuffer · SeqAllocator"]
    WS["WS /ws 上行 · WS /terminal"]
    BOTM["bot.BotManager<br/>BotSecurity"]
  end

  subgraph Core["内核 com.mewcode"]
    AG["agent.Agent<br/>StreamingExecutor"]
    TOOLS["tool.ToolRegistry<br/>内置工具 + MCP + Skills"]
    PERM["permission.PermissionChecker<br/>PermissionMode"]
    SBX["sandbox.SandboxFactory<br/>Bwrap / Seatbelt"]
    HOOK["hook.HookEngine"]
    SUB["subagent / teams<br/>AgentTool · Coordinator"]
    MEM["memory / compact / prompt"]
    LLM["llm.*<br/>Anthropic / OpenAI / Compat"]
    CFG["config.*<br/>ConfigLoader · AppConfig"]
    SES["session.SessionManager<br/>AttachmentStore · SessionSearch"]
    BK["backup.BackupService"]
    PLG["plugin.PluginManager"]
    MCP["mcp.McpManager"]
    TERM["terminal.TerminalRegistry<br/>PTY"]
  end

  subgraph Disk["本机数据"]
    USR["~/.mewcode/<br/>config.yaml · audit.log · backups/ · plugins/ · skills/"]
    WSP["<workspace>/.mewcode/<br/>sessions/ · attachments/ · plans/ · config.local.yaml"]
  end

  TUI --> AG
  WEB -->|REST + SSE + WS| RS
  DESK --> WEB
  DESK -->|spawn --remote| RS
  BOT -->|POST /bots/events/{name}| RS
  RS --> AUTH --> SEC
  RS --> HUB
  RS --> WS
  RS --> BOTM
  RS --> AG
  RS --> CFG
  RS --> BK
  RS --> PLG
  RS --> SES
  RS --> TERM
  RS --> HUB
  AG --> LLM
  AG --> TOOLS
  AG --> PERM
  AG --> HOOK
  AG --> SUB
  AG --> MEM
  TOOLS --> PERM
  TOOLS --> SBX
  TOOLS --> MCP
  TOOLS --> HOOK
  SUB --> AG
  SES --> WSP
  CFG --> USR
  CFG --> WSP
  BK --> USR
  PLG --> USR
  SEC --> USR
  TERM --> WSP
```

要点：

- **事件只下行（SSE `/events`），指令只上行（WS `/ws` + REST）**；`seq` 单调递增是回放/重连的真相来源（`SeqAllocator`、`EventRingBuffer`）。这是 [`01-architecture.md`](01-architecture.md) 与 events 契约的核心不变量。
- 远程服务不直接实现 Agent 逻辑，只做协议适配：把 REST/WS 指令翻译成对 `Agent`/`SessionManager` 的调用，把 `AgentEvent` 编码成 SSE 帧（`EventCodec`）。
- 机器人入站经 `BotManager`/`BotSecurity` 校验后，**复用同一个 RemoteServer 的 Agent 会话路径**——不是另一套 Agent。
- `desktop/` 不包含 Java 逻辑：它只负责窗口、菜单、内嵌 JRE、子进程生命周期、偏好存储和更新（`electron-updater`）。

## 3. 一次请求的旅程

### 3.1 SSE + WS 连接（Web/桌面）

```mermaid
sequenceDiagram
  participant C as 客户端 (前端)
  participant RS as RemoteServer
  participant H as SseHub/SessionHubs
  participant A as Agent
  participant L as LLM 提供商

  C->>RS: GET /events (Bearer 或 ?token=)，带 Last-Event-ID/seq 重连
  RS->>H: 注册 sink，补发 ring buffer 中缺失事件
  H-->>C: SSE: connected / 回放 / 后续事件（seq 递增）
  C->>RS: WS /ws 连接（token 校验）
  C->>RS: POST /messages {text, images?, files?, guide?}
  RS->>A: 提交用户消息（运行中则作为 guide 注入）
  A->>L: 流式请求（system prompt + 历史 + 工具定义）
  L-->>A: 文本/思考/工具调用增量
  A-->>H: AgentEvent(stream_text, stream_thinking, stream_tool_use, ...)
  H-->>C: SSE 事件帧
  A->>A: 工具执行（经权限/审批/沙箱/Hook）
  A-->>H: tool_use / tool_result / tool_output_chunk / file_change / todo_update / checkpoint ...
  A-->>H: turn_usage / loop_complete / error
  C->>RS: 审批答复 POST /approvals/{id}
  RS->>A: 唤醒挂起的审批未来
  C->>RS: 运行中引导 POST /messages {guide:true}
  RS->>A: 注入到当前回合
```

- **静态资源**：`GET /`、`/index.html`、`/assets/{name}`、`/favicon.ico` 从 jar 内 `web/`（构建时嵌入的 `frontend/dist`）提供，免鉴权；`/healthz` 返回存活状态，免鉴权。
- **鉴权**：`ServerToken` 每次启动生成随机令牌，常量时间比较；除上述公开路径与 `/bots/events/*` 外，所有请求需 `Authorization: Bearer <token>`。SSE/WS 还接受 `?token=` 与 `Sec-WebSocket-Protocol`（浏览器 EventSource/WebSocket 不能自定义头）。
- **Origin 防护**：全局 before 过滤器调用 `OriginPolicy.isAllowed(origin, host)`；浏览器跨源请求被 `403 forbidden_origin` 拒绝（无 Origin 的非浏览器客户端如 curl/桌面主进程可正常携带 Bearer 访问）。
- **安全响应头/CSP**：全局 after 过滤器统一加头（见 [`security.md`](security.md) §2.4）；HTML 文档额外加 CSP。
- **协议细节**：端点表、帧格式、状态码、幂等与错误码以 [`02-protocol/transport.md`](02-protocol/transport.md) 与 [`02-protocol/events.md`](02-protocol/events.md) 为准；v0.4.0 在传输层新增的是 `GET /audit`、`/bots/events/*` 的限流与官方验签错误码、`/plugins/install` 的 `trusted` 要求、备份加密（`X-Backup-Password`），以及远程/TLS 启动参数。

### 3.2 TUI 回合

```mermaid
sequenceDiagram
  participant U as 用户
  participant M as MewCodeModel (TUI)
  participant A as Agent
  participant T as 工具/权限
  U->>M: 输入 + Enter（/命令 或 @ 文件菜单）
  M->>A: 提交消息（或分发斜杠命令）
  A-->>M: AgentEvent 流（回调/队列）
  M->>M: 局部重渲染（TEA Update → View）
  U->>M: 审批对话框选择（Enter / Esc / 打字拒绝理由）
  M->>A: 审批结果
  A->>T: 执行工具（PermissionChecker + Sandbox + Hook）
  T-->>A: 结果/错误
  A-->>M: loop_complete
```

- TUI 不使用 RemoteServer：`MewCode.java` 直接构造 `Agent`、`SessionManager`、`McpManager` 等，把 `AgentEvent` 转成 TUI 状态；会话仍写同一 `<cwd>/.mewcode/sessions/*.jsonl`。
- `-p` 打印模式：`PrintMode` 使用同一个 Agent，把事件转为文本或 `stream-json` 行输出到 stdout；无交互审批。
- `--teammate`：队友进程入口，读 `--team-name`/`--agent-name`，走非 TUI 的队友模式（`teams.*`）。

### 3.3 机器人入站

`POST /bots/events/{name}`（及企业微信 `GET` 验证）→ 限流（`RateLimiter`，60/60s per IP+channel）→ 渠道/启用检查 → `BotSecurity`（共享 token 或官方验签/解密；OneBot 额外 HMAC-SHA1）→ 提取文本/来源 → `BotManager` 投递到当前活动会话（异步 Agent 回合）→ 回复经渠道 Webhook 发出。全程写 `audit.log`（`bot.inbound`/`bot.reject`/`rate_limit`）。细节见 [`02-protocol/bots-webhook-verification.md`](02-protocol/bots-webhook-verification.md)。

### 3.4 备份与插件

- 备份（`backup/BackupService`）：导出打 zip（`?includeConfig=false` 可排除 `config.yaml`；`?settingsOnly=true` 只含配置），或带密码时输出 `MEWENC01` 加密容器（PBKDF2-HMAC-SHA256 210000 + AES-256-GCM）；导入校验清单/路径/大小，导入前自动快照到 `~/.mewcode/backups/pre-import-<时间戳>.zip`（无密码）或 `.mewbackup`（带密码，加密快照）；`replace`/`merge`/`settingsOnly` 语义见 transport 契约。
- 插件（`plugin/PluginManager`）：`POST /plugins/install` 必须 `trusted=true`；校验大小/条目/路径后安装到 `~/.mewcode/plugins/<name>/`，写 `registry.json`；启动与热重载时把插件内的 skills/commands/agents/hooks/mcp 合并进运行时。插件本身没有进程隔离——信任确认是唯一门槛。

## 4. 模块地图

### 4.1 Java（`src/main/java/com/mewcode/`）

| 包 | 职责 | 关键类 |
| --- | --- | --- |
| `MewCode.java` | 入口：参数解析、配置加载、代理安装、分派 TUI / `-p` / `--remote` / `--teammate` | — |
| `agent/` | Agent 循环、流式执行、事件定义、文件变更探测、子智能体工具策略 | `Agent`, `AgentEvent`, `StreamingExecutor`, `FileChangeProbe` |
| `tool/` | 工具注册表与内置工具（文件、Bash、Glob/Grep、Todo、追问、工作树等）、安全命令集 | `ToolRegistry`, `Tool`, `SafeCommands` |
| `permission/` | 权限模式、规则/白名单、审批判定 | `PermissionChecker`, `PermissionMode` |
| `sandbox/` | OS 沙箱适配 | `SandboxFactory`, `BwrapSandbox`, `SeatbeltSandbox` |
| `llm/` | 三种协议客户端、模型解析、推理等级、用量 | `AnthropicClient`, `OpenAIClient`, `OpenAiCompatClient`, `ModelResolver` |
| `session/` | 会话持久化、附件存储、跨会话搜索、检查点 | `SessionManager`, `AttachmentStore`, `SessionSearch` |
| `remote/` | Javalin 服务、REST、SSE、WS、终端 WS、回放、文件/配置/模型/插件/机器人/备份端点 | `RemoteServer`, `FileLister`, `WorkspaceFileService`, `RewindService` |
| `remote/protocol/` | 令牌、Origin、事件编码/缓冲/序列、SSE 下沉 | `ServerToken`, `OriginPolicy`, `EventCodec`, `SseHub`, `SessionHubs`, `EventRingBuffer`, `SeqAllocator`, `ApprovalRegistry` |
| `security/` | 审计日志、机器人限流、TLS 载入 | `AuditLog`, `RateLimiter`, `TlsSupport` |
| `config/` | YAML 配置模型、加载/合并/校验、热重载、代理/沙箱/安全配置 | `AppConfig`, `ConfigLoader`, `ProviderConfig`, `NetworkProxy`, `ProxyYamlConfig`, `SandboxYamlConfig`, `AttachmentYamlConfig`, `SecurityYamlConfig`, `HookConfig`, `McpServerConfig` |
| `bot/` | 渠道模型、机器人管理器、官方验签/解密 | `BotManager`, `BotChannel`, `BotSecurity`, `BotException`, `BotSettings` |
| `plugin/` | 插件包解析、安装/启停/卸载、组件合并 | `PluginManager` |
| `backup/` | 导出/导入、加密容器、快照 | `BackupService` |
| `hook/` | Hook 生命周期与拦截 | `HookEngine` |
| `mcp/` | MCP 客户端管理（stdio/HTTP） | `McpManager`, `McpServerClient` |
| `memory/` | 自动记忆、召回、整理、指令加载 | `MemoryManager`, `MemoryRecall`, `MemoryConsolidator`, `InstructionLoader` |
| `subagent/` | 子智能体定义/工具/任务管理/工具过滤 | `AgentTool`, `SubAgentSpec`, `SubAgentTaskManager`, `ToolFilter` |
| `teams/` | 协调者、团队任务、tmux/iTerm 后端、工作树共享 | `Coordinator`, `TeamManager`, `TmuxBackend`, `ITermBackend`, `SharedTaskStore` |
| `terminal/` | PTY 会话与帧编码 | `TerminalSession`, `TerminalRegistry`, `TerminalFrames`, `Pty4jFactory` |
| `worktree/` | Git 工作树管理 | `WorktreeManager` |
| `command/` | 斜杠命令注册与 Markdown 命令加载 | `CommandRegistry`, `CommandLoader` |
| `skill/` | 技能目录、执行、安装 | `SkillCatalog`, `SkillExecutor`, `SkillInstaller` |
| `conversation/` | 对话消息与内容块模型 | `ConversationManager`, `Message` |
| `compact/` | 上下文压缩 | `ContextCompactor` |
| `prompt/` | 系统提示词、协调者/计划模式提示 | `PromptBuilder`, `CoordinatorPrompt`, `PlanModePrompt` |
| `tui/` | TUI 状态机、渲染、Markdown、TEA、对话框 | `MewCodeModel`, `AppState`, `tea/*`, `dialog/*` |

### 4.2 前端（`frontend/src/`）

- React 19 + TypeScript + Mantine 9 + Zustand；`lib/api.ts` 封装 REST/SSE/WS 与令牌；`lib/` 下有事件归约、命令面板、拖拽尺寸（`resizeDrag.ts`）、i18n 等；`components/` 为聊天时间线、输入框、侧栏、设置页（模型服务/高级设置/插件/机器人/备份/诊断等）、终端面板、文件查看器等；`*.test.ts(x)` 与源码同目录。
- 构建产物 `frontend/dist` 在 Gradle `processResources` 阶段嵌入 jar 的 `web/`；`--remote` 直接托管，无需单独 Node 服务。

### 4.3 桌面（`desktop/src/`）

- Electron 主进程：单实例锁、窗口与无边框标题栏、启动/重启/退出后端（`--remote` 子进程，随机端口 + 令牌）、偏好读写、配置保存（`0600` 收紧）、更新检查（`electron-updater`）、日志/诊断、桥接 IPC。
- preload 暴露受限通道给前端；渲染层仍是 `frontend/` 构建产物。
- 打包：`electron-builder`（Windows NSIS + zip、macOS dmg/zip、Linux AppImage/deb），内嵌 JRE（`desktop/build` 下 JRE 产物）。

### 4.4 脚本与工程（仓库根）

`dev.ps1`（本地构建/运行/测试入口）、`scripts/qa.mjs`（统一质量门禁）、`scripts/release.mjs` / `verify-release.mjs`（发布与产物校验）、`scripts/sbom.mjs`（CycloneDX SBOM）、`scripts/e2e/`、`scripts/perf/`、`scripts/contract/`。说明见 [`testing.md`](testing.md) 与 [`release-process.md`](release-process.md)。

## 5. 权限、审批与沙箱

- **模式**：`default`、`accept-edits`、`plan`、`bypass`（YOLO）。`PermissionChecker` 在工具执行前判定：读类工具通常自动允许；写/执行类按模式询问；`plan` 仅放行计划文件；`bypass` 全部放行。`Shift+Tab`（TUI）/设置页/`POST /permission/mode` 可切换。
- **审批**：需要询问时 Agent 发 `permission_request` 事件并挂起（`ApprovalRegistry`），等待 `POST /approvals/{id}` 或 TUI 对话框结果；超时/取消发 `approval_expired`/`approval_cancelled`；审批结果与拒绝反馈会落盘并可在回放中还原（v0.4.0 会话历史）。"don't ask again" 写白名单规则。
- **危险命令与规则**：`SafeCommands` 提供只读/安全命令判断；规则白名单按工具/命令前缀匹配；宽泛规则会扩大自动批准面，文档与界面均提示谨慎配置。
- **沙箱**：`SandboxFactory` 按平台选择 `BwrapSandbox`（Linux，`bwrap`）或 `SeatbeltSandbox`（macOS，`sandbox-exec`）；Windows 无沙箱实现。`sandbox.enabled`、`auto_allow`、`network_enabled` 可配置；`/sandbox` 可查看/切换。**沙箱不是强隔离**：受平台工具可用性、网络、pty、工具实现限制。
- **Hooks**：`HookEngine` 在 `session_start`/`session_end`/`pre_tool_use`/`post_tool_use` 执行命令；`pre_tool_use` 的 `reject`/`once`/`async` 可阻止或延迟工具；被拦截记审计 `hook.blocked`。
- **子智能体与团队**：`AgentTool` 受 `max_subagent_depth`（0–5，默认 1）、`enable_subagents`、`enable_coordinator_mode`、`enable_fork` 的有效值约束（联动见事件契约 §3.7）；`teams/` 在协调者模式下用 tmux/iTerm 拉起 `--teammate` 进程并共享任务板。

## 6. 配置与热重载

- **来源与合并**（`ConfigLoader`）：显式路径（位置参数/`MEWCODE_CONFIG`）只读该文件；否则 `~/.mewcode/config.yaml` → `<cwd>/.mewcode/config.yaml` → `<cwd>/.mewcode/config.local.yaml` 深度合并（后者覆盖）。`--remote` 允许零 provider 启动；TUI/`-p` 要求至少一个。
- **热重载**：`POST /config/reload` 重新读取配置并应用可热更新的部分（模型/供应商、权限模式、MCP、Hooks、沙箱、代理、附件配额、机器人、智能体开关、递归深度、插件注册、`security.audit_log`/`rate_limit_*`/`plugin_trust`/`backup_encryption`/`protect_sensitive_files`/`cors_origins` 等），成功后广播 `config`/`model` 相关事件并写审计 `config.reload`；保存设置后桌面桥会先写 `config.yaml` 再通知后端。`security.allow_remote`/`bind_host`/`tls_cert`/`tls_key` 属启动期参数，重启远程服务后生效。
- **代理**（`NetworkProxy`）：`config.yaml` 的 `proxy` → `MEWCODE_PROXY` → 标准 `HTTP(S)_PROXY`；`no_proxy` 支持主机/后缀/`*`；在创建 LLM 客户端/MCP/Hook HTTP 前安装到 JVM 默认选路；仅 HTTP 代理，不支持认证。自动更新器（Electron 侧）与出站机器人 Webhook 不走该配置（见已知限制）。
- **配置权限**：桌面端保存后与后端加载成功后尝试将**实际加载的** `config.yaml` 收紧为 `0600`（POSIX；Windows 忽略失败）。
- **安全相关键**：`security`（`allow_remote`/`bind_host`/`tls_cert`/`tls_key`/`audit_log`/`rate_limit_requests`/`rate_limit_window_seconds`/`plugin_trust`/`backup_encryption`/`protect_sensitive_files`/`cors_origins`，校验逻辑在 `ConfigLoader`，模型为 `SecurityYamlConfig`）、`bots[].verification_token`/`encrypt_key`/`encoding_aes_key`/`corp_id`/`secret`、`proxy`、`permission_mode`、`sandbox`、`hooks`、`mcp_servers`、`api_key_env`。`security:` 字段同时支持 `config.local.yaml` 覆盖，语义与默认值见 [`security.md`](security.md) §2.6；`plugin_trust` 由 `ConfigLoader` 同步到 `PluginManager.setTrustedPlugins`。详见 [`security.md`](security.md) 与 README 的「配置」章节。

## 7. 会话、事件与持久化

- **会话文件**：`<cwd>/.mewcode/sessions/<timestamp>-<hex>.jsonl`，每行一条消息/事件（含审批/追问结算、回放锚点）；`SessionManager` 追加写。桌面端与 TUI 共享该格式，可互相 `/resume`。
- **事件流**：`AgentEvent` → `EventCodec` → `EventEnvelope{seq,...}` → `SseHub` 广播（可选 `?session=` 观察模式）→ 前端归约；断线重连带 `Last-Event-ID`/`seq`，由 `EventRingBuffer` 补发，缺口过大时发 `resync_required` 并触发全量回放（`clear` + 会话消息）。
- **回放与还原**：`GET /sessions/{id}/messages`、回放事件（`replay_user`、`truncate`、`tool_*`）还原时间线；审批/追问结果落盘后回放包含其明细；旧会话缺少明细时优雅降级。
- **检查点/回退**：`GET /sessions/{id}/checkpoints`、`/preview`、`POST /sessions/{id}/rewind`、`/rewind/undo`；文件历史与回滚撤销；`/rewind` TUI 仅回退文件。
- **附件**：`AttachmentStore` 存 `<workspace>/.mewcode/attachments/`；配额（工作区 500 MiB / 单会话 200 MiB）可配；`POST /attachments/cleanup` 清理孤儿。
- **检查点之外的状态**：用量统计（`GET /sessions/{id}/usage`）、跨会话搜索（`GET /search`）、计划文件（`.mewcode/plans/`）、自动记忆（`~/.mewcode/memory` 等）、TUI 历史（`~/.mewcode/prompt_history.jsonl`）、崩溃日志（`~/.mewcode/crash.log`）。

## 8. 数据目录

| 位置 | 内容 | 写入方 |
| --- | --- | --- |
| `~/.mewcode/config.yaml` | 全局配置（`0600`） | 设置页/桌面桥/手工 |
| `~/.mewcode/audit.log`（或 `MEWCODE_AUDIT_LOG`） | 审计 JSONL（`0600`，常开；条目 `{ts,event,actor,ip,detail}`；单文件 10 MiB 轮转到 `audit.log.1`） | `AuditLog` |
| `~/.mewcode/crash.log`、`prompt_history.jsonl` | 崩溃日志、TUI 输入历史 | `CrashLog` / TUI |
| `~/.mewcode/backups/` | 备份与导入前自动快照 | `BackupService` |
| `~/.mewcode/plugins/` | 已安装插件与 `registry.json` | `PluginManager` |
| `~/.mewcode/skills|commands|agents/` | 用户级扩展 | 用户/技能安装器 |
| `~/.mewcode/memory` 等 | 自动记忆与运行时缓存 | `MemoryManager` 等 |
| `<cwd>/.mewcode/sessions/` | 会话 JSONL | `SessionManager` |
| `<cwd>/.mewcode/attachments/` | 会话附件 | `AttachmentStore` |
| `<cwd>/.mewcode/plans/` | 计划模式文件 | Agent |
| `<cwd>/.mewcode/config.yaml`、`config.local.yaml` | 工作区配置/本地覆盖 | 用户 |
| `<cwd>/.mewcode/skills|commands|agents/` | 工作区级扩展 | 用户 |
| 桌面 `userData` JSON | 窗口/侧栏/输入框偏好、i18n 等 | Electron 主进程/preload |

## 9. 安全边界

```mermaid
flowchart TB
  subgraph Untrusted["不可信 / 外部"]
    NET["网络上的未认证请求"]
    WEBPAGE["恶意网页（CSRF/跨源）"]
    IMM["IM 平台/机器人消息"]
    EXT["外部仓库内容（.mewcode/、插件 zip、MCP 服务）"]
    LLM["模型输出（可能提示注入）"]
  end
  subgraph Boundary["本地进程边界（同一 OS 用户）"]
    RSTE["RemoteServer 入口<br/>回环默认 · Bearer · Origin · 限流 · 验签 · 安全头/CSP"]
    AGT["Agent + 工具<br/>权限模式 · 审批 · 白名单 · Hook"]
    SBX["OS 沙箱（Linux/macOS；Windows 无）"]
    PLG2["插件 / Skills / Hooks / MCP<br/>信任确认 + 本地执行"]
    DATA["~/.mewcode + workspace/.mewcode"]
  end
  NET -->|仅显式 allow-remote + TLS| RSTE
  WEBPAGE -->|Origin 校验拒绝| RSTE
  IMM -->|共享 token / 官方验签 / 限流| RSTE
  RSTE --> AGT --> SBX
  AGT --> PLG2
  AGT --> DATA
  EXT -->|用户确认/信任| PLG2
  LLM -->|工具参数仍需权限判定| AGT
```

边界要点：

1. **网络入口**：默认回环；非回环需 `--allow-remote`；Bearer 令牌 + Origin 校验 + 安全头/CSP；机器人入口额外限流、共享 token、官方验签/解密。无内置用户体系，令牌即全权。
2. **动作入口**：审批/权限模式是第一道闸，OS 沙箱是第二道（且仅 Linux/macOS 可用）；YOLO 模式与宽泛白名单会移除闸门。
3. **扩展入口**：插件安装必须 `trusted=true`（不可绕过，每次确认）；Hooks/MCP/自定义命令与技能以当前用户权限运行或影响提示词，必须来自可信来源。插件**没有**进程/文件隔离。
4. **数据**：`~/.mewcode` 与工作区 `.mewcode` 是本机明文（除加密备份容器与 `0600` 权限外）；未接入 OS keychain；`api_key_env` 可避免密钥落盘。
5. **供应链**：安装包未签名；自动更新依赖 GitHub Releases + HTTPS；`SHA256SUMS` + `scripts/verify-release.mjs` + `scripts/sbom.mjs` 用于人工校验。
6. **未覆盖**：审计日志不防篡改（10 MiB 轮转一份 `audit.log.1`）；限流是单进程内存级；机器人无持久队列/重试；更新器用系统代理；Windows 无沙箱。完整列表见 [`security.md`](security.md) §11 与 [`SECURITY.md`](../SECURITY.md)。

## 10. 扩展点（想改代码时看这里）

| 目标 | 入口 |
| --- | --- |
| 加一个工具 | `tool/` 新增 `Tool` 实现并在 `ToolRegistry` 注册；前端/TUI 事件走既有 `stream_tool_use`/`tool_result`；注意权限判定与沙箱分支 |
| 加一个 LLM 协议 | `llm/` 新增客户端 + `ModelResolver`/`ProviderConfig` 分支；`ReasoningEffort` 映射；测试用 `scripts/contract/llm-contract.mjs` |
| 加一个 REST 端点 | `remote/RemoteServer.java` 路由 + `frontend/src/lib/api.ts` + 更新 [`02-protocol/transport.md`](02-protocol/transport.md)；注意鉴权/Origin/安全头/审计 |
| 加一个 SSE 事件 | `agent/AgentEvent` 新子类 + `EventCodec` + `frontend/src/lib/` 归约 + [`02-protocol/events.md`](02-protocol/events.md)（只加不改） |
| 加一个设置项 | `config/AppConfig` + `ConfigLoader` + `frontend` 设置页 + 热重载接线 + 审计（如涉安全） |
| 加一个机器人渠道 | `bot/BotChannel` 实现 + `BotSecurity`（如需验签） + `BotManager` 分派 + 文档 [`02-protocol/bots-webhook-verification.md`](02-protocol/bots-webhook-verification.md) |
| 改 TUI 键位/界面 | `tui/MewCodeModel.java`；命令在 `command/CommandRegistry.java`；同步 [`tui.md`](tui.md) |

## 11. 相关文档

- 协议：[`02-protocol/transport.md`](02-protocol/transport.md)、[`02-protocol/events.md`](02-protocol/events.md)、[`02-protocol/bots-webhook-verification.md`](02-protocol/bots-webhook-verification.md)
- 安全：[`security.md`](security.md)、[`SECURITY.md`](../SECURITY.md)
- 界面：[`03-frontend/`](03-frontend/)、[`tui.md`](tui.md)
- 测试与发布：[`testing.md`](testing.md)、[`release-process.md`](release-process.md)、[`releases/`](releases/)
- 历史与决策：[`00-progress.md`](00-progress.md)、[`01-architecture.md`](01-architecture.md)、[`03-frontend/proposal-m6-c-missing-features.md`](03-frontend/proposal-m6-c-missing-features.md)（已归档）
