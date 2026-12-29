<div align="center">

# mewcode

**用 Java 21 从零实现的 AI 编码助手 —— 一个内核，三种形态：TUI · Web · 桌面端**

[![Release](https://img.shields.io/badge/release-v0.3.1-2f9e44?style=flat-square)](https://github.com/naxietian/Mewcode-ev-/releases)
[![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
[![Java](https://img.shields.io/badge/Java-21%2B-orange?style=flat-square)](https://adoptium.net/)
[![Electron](https://img.shields.io/badge/Electron-38-47848F?style=flat-square)](https://www.electronjs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square)](#安装)

[特性](#特性) · [安装](#安装) · [快速开始](#快速开始) · [核心功能](#核心功能) · [配置](#配置) · [命令行](#命令行) · [数据与隐私](#数据与隐私) · [文档索引](#文档索引) · [架构](#架构) · [开发指南](#开发指南) · [已知限制与路线图](#已知限制与路线图) · [许可证](#许可证)

</div>

> **当前版本：v0.3.1**（上一个版本：v0.3.0）。安装包、历史版本与更新说明见 [Releases](https://github.com/naxietian/Mewcode-ev-/releases)。

mewcode 是一款**本地优先**的 AI 编码助手：Agent 循环、工具调用、权限与沙箱、上下文压缩、子智能体、技能、MCP 都实现在同一个 Java 21 内核里，终端 TUI、浏览器 Web 界面与 Windows 桌面应用共用这一套内核和协议。

它与「套壳聊天框」的区别在于：shell、文件读写、搜索这些动作由内核里的工具真正执行，模型只负责决策；每一步是否放行由权限层裁决，而不是靠用户盯着屏幕。

---

## 特性

**一个内核，三种形态**

- 同一份 Java 21 后端同时服务 **TUI**（JLine raw mode + mordant Markdown 渲染）、**Web 界面**（React 19 + Vite + Mantine）与 **桌面应用**（Electron 38 壳 + 内置 jlink 精简 JRE + 同一个 fat jar，安装即用、无需装 Java）。
- 所有形态共享会话、记忆、权限、工具、技能、MCP 与配置文件；TUI、`-p` 非交互模式、Web 与桌面端行为一致。
- 流式输出、会话持久化（JSONL）、断线重连与历史回放。

**工具驱动，而非聊天套壳**

- 完整工具集：文件读写/编辑、Glob/Grep、Bash、TodoWrite、AskUserQuestion、ToolSearch、McpCall、EnterWorktree/ExitWorktree、ExitPlanMode、LoadSkill/InstallSkill、Agent、任务与团队协作工具、SyntheticOutput（详见[工具集](#工具集)）。
- 四档权限（仅可查看 / 工作区内修改 / 计划模式 / 完全权限）+ 规则文件，每一步放行可控。
- Linux（bubblewrap）与 macOS（Seatbelt）命令沙箱：超时、输出上限、网络开关、临时目录隔离；Windows 回退到常规权限检查。
- 计划模式、Git worktree 隔离、上下文压缩（可检索、可还原）、文件历史与检查点回滚。

**可扩展的智能体系统**

- 子智能体 / 协调者模式 / 会话分叉三个开关，可热切换并持久化。
- **子智能体递归深度可配置**（v0.2.0）：`max_subagent_depth` 0–5，默认 1 层，允许子智能体继续派生子智能体，`Agent` 工具与执行链路双重守卫生效。
- 任务清单、团队协作（`--teammate` 队友进程）、自定义 Agent（`.mewcode/agents/*.md`）。
- 技能（`SKILL.md`、GitHub / skills.sh 安装、`mode: fork`）、MCP 客户端（stdio 与 Streamable HTTP）、Hooks（命令 / 消息 / HTTP）、长期记忆与自动召回。

**插件、机器人与多语言（v0.3.0）**

- **本地插件包**：从目录或 zip 安装、启停与卸载；一个插件可打包技能、命令、Agent、Hooks 与 MCP 服务器，经设置页或 HTTP 接口管理。
- **IM 机器人**：通用 Webhook / 飞书 / 企业微信 / OneBot 渠道接入，入站 token 校验后驱动 Agent 回合并把回复发回渠道；设置页可查看脱敏状态并发送测试消息。
- **中 / 英界面**：设置 → 通用 → 语言实时切换并持久化，覆盖欢迎页、输入框、审批/提问卡片、横幅与状态栏等核心交互界面。

**模型服务**

- 内置 9 家厂商预设与自定义供应商（`anthropic` / `openai` / `openai-compat`），支持按 Base URL / API Key 拉取 `/models` 动态刷新模型列表。
- 推理等级（默认 / Low / Medium / High）：供应商级默认 + 输入框模型菜单临时切换，热生效不打断会话。
- 上下文窗口自动推断/探测，`context_window`、`max_output_tokens` 可显式覆盖；API Key 可只存环境变量名。

**桌面与 Web 体验**

- **输入框 / 侧栏 / 终端高度可拖拽调节**（v0.3.1 重做）：拖输入框上边缘调高度（默认 104px，56–520px）、拖侧栏右边缘调宽度（默认 272px，200–480px）、拖终端上边缘调高度（默认 300px，140px–70vh）。拖拽中只更新 DOM、松手才写偏好，支持键盘 ←/→/↑/↓/Home/End 与双击复位；移动端自适应并隐藏拖拽手柄。
- **应用级 HTTP 代理**（设置 → 网络）：模型请求、MCP HTTP、Hooks HTTP、技能安装等后端 HTTP 请求统一走代理；未配置时回退环境变量。
- **备份与恢复**（设置 → 备份与恢复）：一键导出/导入工作区数据与可选配置，导入前自动保留当前数据快照，校验清单并防路径穿越。
- 图片/文件附件（配额 500 MiB / 200 MiB，可调）、消息编辑/重生成、检查点回滚与撤销、会话分叉、内置文件查看与编辑（冲突保护）、运行中引导模式、待发送队列。
- `⌘K` / `Ctrl+K` 命令面板、长会话虚拟滚动与回合大纲、工具卡片自动折叠、Markdown 表格与代码块折叠复制、字号缩放、主题切换。
- 桌面端自动更新（只检查并提示，手动确认下载与安装）。

**本地优先**

- 无遥测、无统计、不主动上传数据；对话、会话、文件历史、附件与日志全部留在本机。
- 本机 Web 服务仅监听 `127.0.0.1`，接口要求 Bearer 令牌、校验 `Origin` 并下发 CSP。

## 更新亮点（v0.3.1）

| 变化 | 摘要 |
| --- | --- |
| 终端拖拽跟手 + 可拖高 | 手柄改为整宽 12px 热区并支持 pointer capture / 失焦清理；拖拽中暂停 xterm `fit()` 与 `ResizeObserver` 重排，松手只补一次 fit；修复 `.mew-terminal` 被 flex 压缩导致“最大高度很小”、拖拽区域卡住的问题，现在可 1:1 跟手拖到 70vh |
| 侧栏拖拽真正可用 | 修复 `.mew-sidebar` 缺 `position: relative` 导致右缘手柄错位到主区域的问题；拖拽中直接更新宽度、松手写 `mewcode.prefs`，新增 ←/→/Home/End 键盘调整与双击复位 272px |
| 输入框拖拽重构 | 上边缘改为整条 18px 热区，拖拽中只更新 textarea 高度、松手写偏好，避免逐帧触发整页重渲染；新增 ↑/↓/Home/End 与双击复位 104px |
| 三处手柄统一 | 细线抓握条 + hover/focus 青色高亮 + 拖拽时全局游标与文本选择锁定；新增 4 组拖拽专项测试（`resizeDrag`、终端、侧栏、输入框）与真实 Electron CDP 鼠标拖拽验证 |

## 更新亮点（v0.3.0）

| 变化 | 摘要 |
| --- | --- |
| 插件包管理 | 设置 → 插件：从本地目录或 zip 安装、启停、卸载；包内可含技能、命令、Agent、Hooks 与 MCP；安装到 `~/.mewcode/plugins/`，重载后生效；安全限制与错误提示见[插件包管理](#插件包管理v030) |
| IM 机器人 | `bots:` 配置 + 设置 → 机器人：通用 Webhook / 飞书 / 企业微信 / OneBot；入站 token 校验、`allow_from`、异步 Agent 回合与 Webhook 回发；支持测试消息与状态查看 |
| 多语言界面 | 设置 → 通用 → 语言切换简体中文 / English，持久化并同步 `<html lang>`；覆盖欢迎页、输入框、审批/提问卡片、横幅、状态栏等核心界面 |
| 既有能力 | 输入框/侧栏拖拽、子智能体递归深度、应用级 HTTP 代理、备份与恢复（v0.2.0 引入，见对应章节） |
| 已知限制与路线图 | 插件市场、机器人富媒体与多语言全量覆盖等状态更新（见[已知限制与路线图](#已知限制与路线图)） |

## 安装

### 环境要求

| 使用方式 | 要求 |
| --- | --- |
| 桌面安装版 | Windows 10/11 x64；**无需安装 Java / Node**（安装包内置 jlink 精简 JRE 与 fat jar） |
| 免安装 zip | Windows 10/11 x64；解压后通过 `启动-mewcode.cmd` 启动 |
| 源码运行 / 自行打包 | JDK 21+、Node.js 20+、Git（Windows 建议使用 Git Bash 或 Windows Terminal） |
| macOS / Linux | 发布工作流包含构建矩阵，但当前未做完整实机验证（见[已知限制](#已知限制与路线图)） |

### 三种形态

| 形态 | 入口 | 说明 |
| --- | --- | --- |
| 终端 TUI | `java -jar mewcode.jar`（或 `.\dev.ps1`） | JLine raw mode + mordant Markdown 渲染，纯终端可用 |
| Web 界面 | `java -jar mewcode.jar --remote`（或 `.\dev.ps1 --remote`） | 内置 Javalin 服务默认监听 `127.0.0.1:18888`，终端打印带令牌的访问地址 |
| 桌面应用 | `mewcode-<版本>-setup.exe` / `mewcode-<版本>-win-unpacked.zip` | Electron 壳 + 内置 jlink 精简 JRE + 同一个 fat jar，双击即用、无需装 Java |

### A. 桌面版（Windows，推荐）

1. 到 [Releases](https://github.com/naxietian/Mewcode-ev-/releases) 下载最新的 `mewcode-<版本>-setup.exe`（安装版）或 `mewcode-<版本>-win-unpacked.zip`（免安装版）。
2. 双击安装 / 解压。当前安装包**未做代码签名**，SmartScreen 会提示「未知发布者」→ 更多信息 → 仍要运行。
3. 首次启动直接进入欢迎页（不需要先填 Key）；点「配置模型服务」或左下角设置 →「模型服务」，在「推荐预设」里选厂商或添加自定义供应商，填入 API Key（或只填环境变量名）保存后即可开始对话。
4. 免安装版解压后**双击 `启动-mewcode.cmd`**（直接双击 `mewcode.exe` 在部分机器上会因缺 `--no-sandbox` 闪退）。

> 数据与配置的具体位置见[数据与隐私](#数据与隐私)。

### B. 从源码运行（TUI / Web）

需要 **JDK 21+**、**Node.js 20+**。

```powershell
# 1. 前端（产物要打进 jar 的 web/）
cd frontend
npm install
npm run build

# 2. 后端 fat jar（产物：build\libs\mewcode.jar）
cd ..
.\gradlew.bat shadowJar

# 3. 启动
.\dev.ps1                        # 增量构建并在当前终端启动 TUI
.\dev.ps1 --remote               # 启动 Web 模式，默认 127.0.0.1:18888
.\dev.ps1 -p "解释一下这个项目"   # 非交互模式（PrintMode）
```

- Web 模式启动后，终端会打印带访问令牌的入口，例如 `Remote UI: http://127.0.0.1:18888/?token=...`；请使用该地址打开（接口要求 `Authorization: Bearer <token>`）。默认只绑定 `127.0.0.1`；端口被占用时可用 `--remote=127.0.0.1:端口` 指定。
- TUI 必须有真实控制台（tty）才能进入 raw mode；在 IDEA 的 Run 窗口里启动会退化成 dumb terminal，请用 IDEA 底部 Terminal 或 Windows Terminal 运行 `.\dev.ps1`。
- `dev.ps1` 只负责构建 `shadowJar` 与启动后端：`-Test` 仅运行 `gradlew test`，`-BuildOnly` 只构建后退出，`-Java <path>` 指定 JDK，其余参数透传给程序。

### C. 自行打桌面安装包

```powershell
# 顺序不能颠倒：frontend\dist → shadowJar → npm run dist
cd desktop
npm install
npm run dist          # tsc 构建 + jlink 运行时 + electron-builder（NSIS）
```

- 默认产物在 `desktop\release\`；也可以用 `-c.directories.output=releaseNN` 指定独立输出目录（历史上多次本地构建即用这种方式隔离）。本次 v0.3.1 的本地构建目录为 `desktop\release74`。
- 安装包、免安装 zip、`latest*.yml`、`SHA256SUMS.txt` 由 GitHub Actions 发布工作流生成与上传（见[发布流程](#发布流程)）。

## 快速开始

### 1. 配置模型服务

- 打开 设置 → 模型 → 模型服务，在「推荐预设」里选一家：**DeepSeek、OpenCode、智谱、LongCat、基元律动、Kimi、MiniMax、MiMo、通义千问**；也可以新增自定义供应商，填写名称、协议（`anthropic` / `openai` / `openai-compat`）、Base URL、模型与 API Key。
- API Key 可以直接填写，也可以只填环境变量名（`api_key_env`），把密钥留在系统环境变量里；不填 `api_key_env` 时按协议回退到 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。
- 预设列表支持「拉取模型」：按当前 Base URL / API Key 请求厂商 `/models` 动态刷新并合并去重，已选/已有模型不会丢失。
- 保存后由桌面端写入 `config.yaml` 并调用 `POST /config/reload` 热重载，无需重启进程。
- 没有任何可用供应商时，`--remote` 模式仍可启动并进入欢迎页，由界面引导配置；TUI 与 `-p` 模式要求至少配置一个可用供应商。

### 2. 开始对话

- `Enter` 发送，`Shift+Enter` 换行；`/` 唤起命令补全，`@` 引用工作区文件。
- 输入框下方的权限选择器可在「仅可查看 / 工作区内修改 / 完全权限」间切换（TUI 用 `Shift+Tab` 循环；`/plan` 进入计划模式）。
- 输入框右下角模型菜单可切换模型与推理等级；输入框左下角可添加图片/文件附件（Web 与桌面端）。
- 对话输入框上边缘可上下拖动调节高度；侧栏右边缘可左右拖动调节宽度（v0.2.0）。
- 执行期间可开启队列条「引导模式」，把纯文本消息插入当前任务、在步骤边界生效；普通队列则等当前回合结束后发送。
- `⌘K` / `Ctrl+K` 打开全局命令面板（新建/切换会话、设置、主题等）。

| 想做什么 | 怎么做 |
| --- | --- |
| 换模型 | 输入框模型菜单；或 `POST /model`（热切换，不打断会话） |
| 调推理等级 | 输入框模型菜单里临时切换；供应商级默认在 设置 → 模型服务 → 高级 |
| 切权限 | 输入框权限选择器；TUI `Shift+Tab`；或 `POST /permission/mode` |
| 计划模式 | 输入 `/plan`，调研后给出方案，`ExitPlanMode` 经批准后退出并按当前权限模式执行 |
| 回滚 | 消息检查点 / `/rewind`；回滚后可撤销 |
| 分叉会话 | 在用户消息上分叉为独立会话（保留前缀对话、待办与文件历史） |
| 备份 | 设置 → 备份与恢复 |
| 代理 | 设置 → 网络 |
| 插件 | 设置 → 插件（目录路径或 zip 安装、启停、卸载） |
| 机器人 | 设置 → 机器人（查看状态、发送测试消息）；入站 webhook 为 `POST /bots/events/<渠道名>` |
| 语言 | 设置 → 通用 → 语言（简体中文 / English） |
| 更新 | 桌面端窗口横幅或 设置 → 关于 |

## 核心功能

### 权限、审批与沙箱

按工具类别（读 / 写 / 命令）裁决，四种模式：

| 档位（配置值） | 界面名称 | 读 | 写 | 命令 |
| --- | --- | --- | --- | --- |
| `default` | 仅可查看 | 放行 | 询问/按规则 | 询问/按规则 |
| `acceptEdits` | 工作区内修改 | 放行 | 放行（工作区内） | 询问/按规则 |
| `plan` | 计划模式（`/plan` 进入） | 放行 | 仅允许写 `.mewcode/plans/` 下的方案文件 | 仅安全只读命令 |
| `bypassPermissions` | 完全权限 | 放行 | 放行 | 放行 |

- **规则文件**：用户级规则、工作区 `.mewcode/permissions.yaml`、工作区 `.mewcode/permissions.local.yaml` 合并生效，`deny > ask > allow`；示例：

```yaml
- rule: "Bash(git push *)"
  effect: ask
- rule: "Bash(rm -rf *)"
  effect: deny
- rule: "mcp_call(linear__*)"
  effect: allow
```

- **计划模式**：只读调研，可写 `.mewcode/plans/` 下的方案文件并运行安全只读命令；`ExitPlanMode` 需用户批准，批准后退出计划模式，之后的读写仍按当前权限档位与规则裁决。
- **沙箱**：Linux 使用 bubblewrap（`bwrap`），macOS 使用 Seatbelt（`sandbox-exec`）；提供命令超时、输出上限、网络开关（`sandbox.network_enabled`，默认关）与临时目录隔离。开启沙箱且 `auto_allow: true`（默认）时，命令在沙箱内自动放行（规则文件中显式 `deny` / `ask` 的命令仍先被规则拦截）。**Windows 命令沙箱不可用**，界面会提示并按常规权限检查执行。
- **Git worktree 隔离**：长任务可用 `EnterWorktree` / `ExitWorktree` 在独立 worktree 中运行，不污染当前工作树。

### 子智能体与递归深度（v0.2.0）

三个开关（子智能体、协调者模式、会话分叉）继续控制智能体行为；新增**递归深度**配置：

- **配置项**：`max_subagent_depth`，取值 `0`–`5`，默认 `1`。根 Agent 深度为 `0`。
  - `0`：禁止派生子智能体；
  - `1`（默认）：只允许一层子智能体，子智能体不能再派生（保持旧行为）；
  - `2`：允许子智能体再派生子智能体（最多 2 级嵌套）；依次至 `5`。
- **设置界面**：设置 → 高级 → 智能体（「智能体开关」面板）→「子智能体递归深度」下拉（0–5 层）。修改后立即生效并持久化，无需点击保存；关闭子智能体时递归深度不生效（可预先配置）。
- **递归计数与守卫**：按 fork 子智能体（`Agent` 工具）链路计算深度。达到上限后，子智能体工具表中隐藏 `Agent`；服务端执行时再做一次守卫，超限返回错误 `subagent delegation depth limit reached (max_subagent_depth=N)`。协调者模式与团队协作仍由三个开关控制，递归深度只管 fork 链路。
- **跨端一致**：TUI、PrintMode、Web、桌面端使用同一套规则与守卫。
- **协议与热重载**：`POST /agents` 支持 `maxSubagentDepth`（0–5 整数；非法返回 `400 invalid_request`）；`GET /config/current`、`connected` 事件、`agent_settings` / `subagents` 事件均带生效值与 `configured` 值（两者不一致时设置页提示配置漂移）；`POST /config/reload` 热重载同样读取并生效；配置警告与联动规则保持一致。

### 应用级 HTTP 代理（v0.2.0）

- **配置**：`config.yaml` 新增 `proxy: { enabled, host, port, no_proxy }`；`no_proxy` 为逗号分隔的主机/域名后缀。对应界面为 设置 → 网络，可启用 HTTP 代理并填写主机、端口与绕过列表。
- **优先级**：
  1. 配置中 `enabled: false` 显式关闭（即使环境变量里设置了代理）；
  2. 配置 `enabled: true`（或省略 `enabled` 但填写了 `host`）时使用 `host:port`；
  3. 未配置时回退环境变量：`MEWCODE_PROXY` → `HTTPS_PROXY` → `HTTP_PROXY` → `ALL_PROXY`（大小写均可）。
- **绕过列表**：配置 `no_proxy` 与 `NO_PROXY`（`MEWCODE_NO_PROXY` 优先）合并生效；默认始终绕过 `localhost`、`127.0.0.1`、`::1`，自定义绕过列表时请注意保留本地地址。
- **生效范围**：模型请求（`openai-compat` / OpenAI / Anthropic）、MCP HTTP、Hooks HTTP、技能安装等**后端 HTTP 请求**。本机 Web UI 与后端之间的本地通信不走代理。
- **限制**：当前只支持 HTTP 代理（`enabled` / `host` / `port` / `no_proxy`），**不支持代理认证**（无用户名/密码字段）；**Electron 更新器使用系统代理，不读取应用 `proxy` 配置**。
- **热重载**：修改配置保存后热重载重新解析代理并应用到新客户端；已有连接/长连接（如进行中的模型流、已建立的 MCP 连接）可能要到下一条请求或重启进程后才完全按新代理生效。

### 备份与恢复（v0.2.0）

入口：设置 → 备份与恢复。

- **导出**：一键导出 zip 备份，包含当前工作区 `.mewcode/` 下的 **sessions（会话）、memory（记忆）、skills（技能）、commands（自定义命令）、agents（自定义 Agent）、attachments（附件，包含附件）**，以及可选配置文件（`config.yaml`，也可选择「仅设置」）。附件较大时 zip 会相应变大；选择包含配置时，**配置里的 API Key 等敏感信息会一并进入备份包**，请妥善保管。
- **导入**：先自动保留一份当前数据快照，再恢复工作区数据。导入时校验 `mewcode-backup.json` 清单（format/version），并严格校验条目名：拒绝绝对路径、`..`、反斜杠、盘符/ADS 与白名单之外的路径，防止 zip-slip 路径穿越；非法条目会整包拒绝、不改动磁盘。恢复支持覆盖与合并两种模式（合并只补缺失文件、不改配置）。
- **限制与提示**：导出与导入上限均为 **128 MiB**（超限返回 `backup_too_large` / 「备份超过 128 MiB 上限」）。导入完成后会提示重载或重启应用，让恢复的数据与配置生效。
- **协议接口**（详见 `docs/02-protocol/transport.md`）：`GET /backup/export?settingsOnly=true|false`、`POST /backup/import?mode=replace|merge&settingsOnly=true|false`（请求体为 zip 二进制）。

### 输入框与侧栏尺寸（v0.2.0）

- **输入框高度**：拖动对话输入框上边缘上下调节，默认 **104px**，范围 **56–520px**；重启后保留。
- **侧栏宽度**：拖动侧栏右边缘左右调节，默认 **272px**，范围 **200–480px**；重启后保留。
- 尺寸写入本地偏好（浏览器 / 桌面端 `localStorage` 的 `mewcode.prefs`），不污染 `config.yaml`；异常或越界值会回退/夹紧到合法范围。移动端仍使用自适应宽度并隐藏拖拽手柄。

### 插件包管理（v0.3.0）

入口：设置 → 插件。

- **插件包结构**：包根目录包含 `mewcode-plugin.json`（也支持 `.mewcode-plugin/plugin.json`），可包含 `skills/`、`commands/`、`agents/` 子目录，以及 manifest 中内联的 `hooks` 与 `mcp_servers`。最小 manifest：

  ```json
  {
    "name": "my-plugin",
    "version": "1.0.0",
    "description": "示例插件",
    "author": "you",
    "hooks": [],
    "mcp_servers": []
  }
  ```

  `name` 只能包含小写字母、数字、`.`、`_`、`-`（≤ 64 字符）；技能/命令/Agent 直接放在对应子目录即可被加载器发现。
- **安装方式**：设置页可填本地**目录或 zip 文件路径**，或选择 `.zip` 上传；也可用 `POST /plugins/install?replace=true`（JSON `{"path": "..."}` 或 `Content-Type: application/zip`）。同名插件默认拒绝覆盖，`replace=true` 时替换。
- **启停与卸载**：`POST /plugins/toggle` 修改启用状态，`POST /plugins/uninstall` 删除插件目录；停用后其技能/命令/Agent/Hooks/MCP 不再加载。安装/启停/卸载后需**重载配置或重启**生效（设置页会提示并触发重载）。
- **存储与限制**：插件安装到 `~/.mewcode/plugins/<name>/`，启用状态记录在 `~/.mewcode/plugins/registry.json`。单插件解压后 ≤ 64 MiB、zip 上传 ≤ 32 MiB、条目 ≤ 2000，拒绝绝对路径与 `..` 路径穿越；错误插件会在列表中标出错误信息，不影响其余插件。
- **安全提示**：插件 Hooks 可执行任意命令、MCP 可启动任意进程，等价于本机可执行扩展；请只安装可信来源的插件。插件目录不包含在备份白名单内。
- **协议接口**：`GET /plugins`、`POST /plugins/install`、`POST /plugins/toggle`、`POST /plugins/uninstall`（详见 `docs/02-protocol/transport.md`）。

### IM 机器人（v0.3.0）

入口：设置 → 机器人（只读状态 + 测试消息）；渠道配置写在 `config.yaml` 的 `bots:` 段，修改后点刷新或重新加载配置。

```yaml
bots:
  enabled: true
  default_project: D:/work/demo       # 可选；渠道未指定 project 时使用
  channels:
    - name: my-bot
      type: generic                  # generic | feishu | lark | wecom | onebot
      enabled: true
      webhook_url: https://example.com/hook   # 出站：把回复 POST 到这里
      token: change-me               # 入站校验：X-Bot-Token 或 ?token=
      allow_from: []                 # 空数组不限制；填写后只允许列出的 user 标识
      project: D:/work/demo          # 可选：该渠道的默认工作区
```

- **渠道类型**：`generic`（通用 JSON Webhook）、`feishu` / `lark`（飞书消息回调与签名）、`wecom`（企业微信文本回调）、`onebot`（OneBot / QQ 风格事件）。
- **入站**：`POST /bots/events/<渠道名>`。`X-Bot-Token` 头或 `?token=` 查询参数做常量时间校验；token 为空或未配置一律拒绝（fail-closed）；随后校验 `bots.enabled`、渠道启用与 `allow_from`。飞书 `url_verification` 回显 `challenge`；合法消息返回 `202 {"ok":true,"accepted":true}` 并异步执行 Agent 回合，回复通过渠道 Webhook 发出。
- **回合行为**：同一渠道的对话按会话串行执行；回合中权限请求自动拒绝、`ask_user` 自动跳过，流式文本聚合为最终回复后一次发送。不支持的富媒体消息（图片/文件/卡片按钮）不会处理，仅支持文本。
- **测试与状态**：设置页显示各渠道启用状态、Webhook/Token/Secret 是否配置（脱敏不显示明文）并支持发送「连通性测试消息」；`POST /bots/test {"name":"my-bot"}` 等价。
- **安全提示**：`/bots/events/*` 是唯一免 Bearer 令牌的写入口，只依赖渠道 token；请使用高强度随机 token，不要把 `--remote` 暴露到公网。

### 多语言界面（v0.3.0）

- 设置 → 通用 → 语言：**简体中文 / English**，切换后立即生效、写入本地偏好并同步 `<html lang>`。
- 当前覆盖核心交互界面：欢迎页、输入框与模型/权限/发送控件、审批卡片、提问卡片、错误横幅、状态栏、语言选择器；设置页其余分区、侧栏与部分辅助面板仍以中文为主，后续版本逐步补全。
- 文案集中在 `frontend/src/lib/i18n.ts`，缺失文案回退中文；语言偏好不写入 `config.yaml`。

### 模型服务、推理等级与上下文

- **9 家内置预设**：DeepSeek、OpenCode、智谱、LongCat、基元律动、Kimi、MiniMax、MiMo、通义千问（内置各厂商模型清单与默认模型）；另有自定义供应商（`anthropic` / `openai` / `openai-compat`）。
- **推理等级**：类似「推理强度」——设置 → 模型服务 → 高级可为每个供应商配置默认等级（默认不发送 / Low / Medium / High）；输入框模型菜单可临时切换（默认 / Low / Medium / High，当前项高亮，非默认时模型按钮显示「推理 High」徽标）。`openai-compat` 发送 `reasoning_effort`，OpenAI Responses / Anthropic 映射为对应强度；默认不发送该字段；切换写配置并热生效、不打断会话。
- **上下文窗口**：解析顺序为 配置 `context_window` → 自动探测（Anthropic `/v1/models`）→ 内置模型名表 → 保守默认（Claude 200k，其余 128k）；`max_output_tokens` 可按供应商显式设置。

### 工具集

| 类别 | 工具 |
| --- | --- |
| 文件与搜索 | `ReadFile`、`WriteFile`、`EditFile`、`Glob`、`Grep` |
| 命令与交互 | `Bash`、`TodoWrite`、`AskUserQuestion`、`EnterWorktree`、`ExitWorktree`、`ExitPlanMode`、`SyntheticOutput` |
| 智能体协作 | `Agent`；任务 `TaskCreate` / `TaskGet` / `TaskList` / `TaskUpdate`；团队 `TeamCreate` / `TeamDelete` / `TaskStop` / `SendMessage` |
| 扩展与发现 | `ToolSearch`、`McpCall`、`LoadSkill`、`InstallSkill` |

> 没有内置 `WebFetch` / `WebSearch`；需要联网检索时通过 MCP 接入对应服务。MCP 工具以 `mcp__<服务器>__<工具>` 命名并动态并入工具表，工具较多时可通过 `ToolSearch` 按需发现；子智能体达到递归上限时会从子智能体工具表中隐藏 `Agent`。

### 斜杠命令与自定义命令

- 内置命令：`/help`、`/status`、`/clear`、`/compact`、`/plan`、`/memory`、`/session`、`/resume`、`/rewind`、`/skills`、`/review`、`/sandbox`、`/mcp`（各命令参数与快捷键见 [TUI 手册](docs/04-tui-manual.md)）。
- 自定义命令：`.mewcode/commands/*.md`，文件名即命令名，子目录用 `:` 连接（如 `git:log`）；正文中的 `$ARGUMENTS` 会被替换为调用参数。启动与热重载时自动加载，Web/桌面命令面板同步可用。
- 技能也可注册为斜杠命令；`/skills` 支持重载技能目录。

### 技能、MCP、Hooks、记忆与自定义 Agent

| 扩展点 | 位置 / 格式 | 说明 |
| --- | --- | --- |
| 技能（Skills） | `.mewcode/skills/<name>/SKILL.md`（用户级 `~/.mewcode/skills/`） | `LoadSkill` / `InstallSkill` 加载或从 GitHub / skills.sh 安装；支持 `mode: fork` 技能；Web / 桌面端与 TUI 共用技能目录 |
| 自定义 Agent | `.mewcode/agents/*.md` | 注入 `Agent` 工具的 `subagent_type`；另有内置 `general-purpose` / `plan` / `explore` |
| MCP 服务器 | `mcp_servers`（YAML） | stdio（`command` / `args` / `env`）与 Streamable HTTP（`url` / `headers`）；工具动态并入工具表，连接错误逐项提示 |
| Hooks | `hooks`（YAML） | 事件 `session_start` / `session_end` / `pre_tool_use` / `post_tool_use`；动作支持命令、消息或 HTTP 请求；支持 `reject` / `once` / `async` / `on_error` 与占位符替换 |
| 长期记忆 | `.mewcode/memory/`（及用户级 `~/.mewcode/memory/`） | 系统提示注入、每轮异步召回与回合结束后的自动提取/整理；`/memory` 查看或清理 |
| 会话与文件历史 | `.mewcode/sessions/`、`.mewcode/file-history/` | 会话 JSONL、检查点快照、回滚与撤销；文件历史支撑 rewind 与分叉 |

Hooks 示例（具体字段以配置校验为准）：

```yaml
hooks:
  - id: protect-main
    event: pre_tool_use
    type: command
    command: "echo blocked"
    reject: true
```

### 会话、附件与文件预览

- **附件**：输入框可粘贴/选择图片（缩略图预览、点击看大图）与任意文件（复制进工作区 `.mewcode/attachments/`，模型按需用文件工具读取）；图片/文件随会话 JSONL 持久化（只存引用与哈希，字节不写入 JSONL），历史回放一致；工作区默认 500 MiB / 单会话 200 MiB 配额，可调，提供孤儿附件清理接口 `POST /attachments/cleanup`。TUI 暂不支持图片/文件附件。
- **会话操作**：消息编辑、重新生成、检查点回滚与撤销回滚（回滚前快照，可恢复对话与文件）；消息分叉（从任意用户消息分出独立会话，保留前缀对话/待办/文件历史，源会话不受影响）。
- **文件预览与编辑**：右侧面板「文件」页签与用户消息里的文件卡片可点开内置查看器：文本带行号、图片可缩放、二进制给出提示；文本文件可编辑保存（`baseHash` 冲突保护，保存前校验磁盘是否被改动，冲突时提示重载），附件只读；读写走 `GET /files/read`、`POST /files/write`，不写会话记录与文件历史。

### 界面与效率

- 欢迎页示例提示、流式输出跟随与「回到最新」、长会话虚拟滚动 + 回合大纲、Markdown 表格/标题锚点/代码块折叠复制、字号缩放、会话切换骨架屏与滚动位置记忆。
- 工具/思考/审批卡片紧凑化：连续 ≥4 个已完成工具自动折叠为一行汇总（点击展开；运行中的工具单独显示；组内含失败标「部分失败」；步骤/搜索/大纲跳转命中折叠组时自动展开）。
- 引导模式与待发送队列行内编辑、拖拽/键盘重排。
- 设置面板分区：偏好设置（通用 / 外观）、模型（模型偏好 / 模型服务 / 用量统计）、高级（智能体开关、MCP 服务、Hooks、沙箱与审批、附件配额、网络）、诊断（日志 / 诊断）、应用（快捷键 / 存储与路径 / 备份与恢复 / 关于）。

### 自动更新（桌面端）

桌面版内置 `electron-updater`：

- 启动后延迟约 6 秒检查一次更新；`MEWCODE_UPDATE_AUTOCHECK=0` 可关闭，`MEWCODE_UPDATE_CHECK_DELAY_MS` 可调延迟。
- 只**检查并提示**：在窗口横幅或 设置 → 关于 点「下载更新」，下载完成后点「重启并安装」才退出并升级，不静默下载/安装。
- 默认源是 GitHub Releases 中已发布的版本（读取 `latest*.yml`）；`MEWCODE_UPDATE_FEED=http://…` 可覆盖为 generic 源（`latest.yml` + 安装包），`MEWCODE_UPDATE_CACHE_DIR` 可覆盖更新缓存目录（默认 `<userData>/update-cache`，避免受限机器写 `%LOCALAPPDATA%` 被拒）。
- **更新器走系统代理**，不读取应用内 `proxy` 配置；`v*` tag 触发的 draft Release 在手动 Publish 之前不会被客户端视为可用更新。
- macOS 自动更新要求应用签名；当前未签名构建只能手动安装。Windows 未签名安装包首次运行会有 SmartScreen 提示。

## 配置

### 查找顺序

配置文件按以下顺序查找，后者覆盖前者（按字段合并）：

1. 命令行位置参数 `configPath`（`-p` 之外的第一个位置参数）；
2. 环境变量 `MEWCODE_CONFIG` 指定的路径；
3. `~/.mewcode/config.yaml`（用户级）；
4. `./.mewcode/config.yaml`（当前工作区）；
5. `./.mewcode/config.local.yaml`（当前工作区本地覆盖，通常不入库）。

桌面端用户数据/主目录发生重定向时，桌面端会先按 `MEWCODE_HOME` → 用户目录 → `%LOCALAPPDATA%\mewcode-home` → exe 旁 `data\` → 临时目录的优先级确定 home，再读取 `<home>/.mewcode/config.yaml`；桌面端设置页保存配置时写入该配置文件。

### 示例

```yaml
# .mewcode/config.yaml（字段为 snake_case）
providers:
  - name: claude
    protocol: anthropic          # anthropic | openai | openai-compat
    base_url: https://api.anthropic.com
    model: claude-sonnet-4-5
    api_key: sk-ant-xxx          # 留空则回退到 api_key_env 或 ANTHROPIC_API_KEY / OPENAI_API_KEY
    api_key_env: ANTHROPIC_API_KEY   # 可选：只存环境变量名，不把 Key 写进配置文件
    thinking: true
    context_window: 200000       # 不填则自动探测/按模型名推断，再回退默认
    max_output_tokens: 64000

permission_mode: default         # default | acceptEdits | bypassPermissions（plan 由 /plan 进入）

enable_subagents: true           # 智能体三开关（默认：子智能体开、协调者关、fork 开）
enable_coordinator_mode: false
enable_fork: true
max_subagent_depth: 1            # 0–5，默认 1；0 禁止派生，1 只允许一层子智能体

sandbox:
  enabled: true
  auto_allow: true
  network_enabled: false

attachments:
  max_workspace_bytes: 524288000   # 工作区附件总量上限（默认 500 MiB）
  max_session_bytes: 209715200     # 单会话已引用附件上限（默认 200 MiB）

proxy:
  enabled: false                   # true 或填写 host（省略 enabled）时启用；false 显式关闭
  host: 127.0.0.1
  port: 7890
  no_proxy: "localhost,127.0.0.1,::1,.internal"

mcp_servers:
  - name: filesystem
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."]

hooks: []

bots:
  enabled: true
  default_project: D:/work/demo
  channels:
    - name: my-bot
      type: generic                 # generic | feishu | lark | wecom | onebot
      enabled: true
      webhook_url: https://example.com/hook
      token: change-me               # 入站校验：X-Bot-Token 或 ?token=
      allow_from: []
      project: D:/work/demo
```

### 配置项速查

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `providers[]` | — | 模型服务列表；`name` / `protocol` / `base_url` / `model` / `api_key` / `api_key_env` / `thinking` / `reasoning_effort` / `context_window` / `max_output_tokens` / `models`；首个供应商为默认 |
| `permission_mode` | `default` | `default` / `acceptEdits` / `bypassPermissions` |
| `enable_subagents` | `true` | 子智能体总开关；关闭时协调者模式与会话分叉同步失效 |
| `enable_coordinator_mode` | `false` | 协调者模式；开启时优先于 fork，fork 不生效 |
| `enable_fork` | `true` | 会话分叉；需子智能体开启且协调者关闭 |
| `max_subagent_depth` | `1` | 子智能体递归深度 0–5；达到上限隐藏 `Agent` 并由服务端守卫；热重载生效 |
| `sandbox.enabled` | `true` | 命令沙箱（Linux bwrap / macOS seatbelt；Windows 不可用） |
| `sandbox.auto_allow` | `true` | 沙箱内命令自动放行（仍先受规则文件 deny/ask 约束） |
| `sandbox.network_enabled` | `false` | 沙箱内是否允许网络 |
| `attachments.max_workspace_bytes` | `524288000` | 工作区附件总量上限（500 MiB） |
| `attachments.max_session_bytes` | `209715200` | 单会话附件上限（200 MiB） |
| `proxy.enabled` | 由 `host` 推断 | `false` 显式关闭；`true` 或省略且填写 `host` 时启用；未配置回退环境变量 |
| `proxy.host` / `proxy.port` | — | 代理主机与端口（启用时 `host` 必填，`port` 1–65535） |
| `proxy.no_proxy` | 空 | 逗号分隔的绕过主机/域名后缀；默认始终绕过 `localhost` / `127.0.0.1` / `::1` |
| `mcp_servers[]` | `[]` | MCP 服务器：`name` + `command`/`args`/`env`（stdio）或 `url`/`headers`（HTTP） |
| `hooks[]` | `[]` | Hooks：`id` / `event` / `condition` / `type` / `command` / `message` / `url` / `method` / `headers` / `body` / `reject` / `once` / `async` / `on_error` / `timeout` |
| `bots.enabled` | `true` | IM 机器人总开关；仍受各渠道 `enabled` 约束 |
| `bots.default_project` | 空 | 渠道未指定 `project` 时使用的默认工作区 |
| `bots.channels[]` | `[]` | 渠道：`name`（唯一）/ `type`（`generic`/`feishu`/`lark`/`wecom`/`onebot`）/ `enabled` / `webhook_url` / `token` / `allow_from` / `project`；`token` 与 `webhook_url` 为空时该渠道不可用 |

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | 对应协议供应商的默认 API Key（`api_key_env` 可覆盖） |
| `MEWCODE_CONFIG` | 指定配置文件路径 |
| `MEWCODE_JAVA` | 指定运行/构建使用的 JDK（`dev.ps1` 优先识别） |
| `MEWCODE_HOME` | 覆盖桌面端/运行时的 home（配置与用户级数据所在目录） |
| `MEWCODE_USER_DATA` | 覆盖桌面端 userData 目录（日志、更新缓存、临时文件等） |
| `MEWCODE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | 未在配置中启用 `proxy` 时的代理回退 |
| `MEWCODE_NO_PROXY` / `NO_PROXY` | 代理绕过列表（`MEWCODE_NO_PROXY` 优先） |
| `MEWCODE_UPDATE_AUTOCHECK` / `MEWCODE_UPDATE_CHECK_DELAY_MS` | 关闭自动更新检查 / 调整检查延迟（桌面端） |
| `MEWCODE_UPDATE_FEED` / `MEWCODE_UPDATE_CACHE_DIR` | 覆盖更新源 / 更新缓存目录（桌面端） |
| `WIN_CSC_LINK` / `CSC_KEY_PASSWORD` | 发布构建时启用 Windows 代码签名（见[代码签名](#代码签名)） |

> 另有 `MEWCODE_ALLOW_MULTI=1`（允许桌面端多实例）与 `MEWCODE_SANDBOX=1`（桌面端强制启用沙箱环境）等桌面端运行开关。

### 配置热重载

- 桌面端设置页保存会写入 `config.yaml` 并调用 `POST /config/reload`，同时刷新界面内配置快照，不关闭弹窗、不刷新页面。
- `POST /config/reload` 重新读取启动时使用的配置文件，校验通过后一次性应用可热重载项：供应商/模型、MCP 服务、Hooks、沙箱、附件配额、智能体三开关与递归深度、代理等；失败时保留旧配置并返回错误。
- TUI 直接编辑配置文件后需重启进程生效；Web 模式下可在设置里点「重新加载配置」触发重载（后端不负责写配置文件，纯浏览器模式下模型服务等配置请直接编辑 `config.yaml`）。
- 监听端口、数据目录等启动期参数修改后仍需重启。

## 命令行

```text
mewcode [options] [configPath]

  -p "prompt"              单次非交互执行，输出结果后退出
  --output-format <fmt>    text | stream-json（配合 -p；stream-json 每行输出一个事件）
  --remote[=addr]          启动 Web 模式，默认监听 127.0.0.1:18888（可写 --remote=127.0.0.1:9000）
  --teammate               队友进程入口（由主代理/协调者拉起，非手动使用）
  [configPath]             指定配置文件路径（等价于 MEWCODE_CONFIG）
```

- `--remote` 启动后终端会打印 `Remote UI: http://127.0.0.1:<port>/?token=<token>` 与 Bearer 令牌；Web 端与桌面端均通过该令牌访问 REST / SSE / WebSocket 接口。
- `-p` 为一次性执行，适合脚本/CI；`stream-json` 便于程序解析工具调用与结果事件。

## 数据与隐私

### 本机数据位置

| 数据 | 位置 |
| --- | --- |
| 用户配置 | `~/.mewcode/config.yaml`（或按上文查找顺序命中的工作区配置；桌面端重定向 home 时见[查找顺序](#查找顺序)） |
| 用户级扩展数据 | `~/.mewcode/` 下的 `memory/`、`skills/`、`commands/`、`agents/`、`permissions.yaml`、`prompt_history.jsonl` 等 |
| 工作区数据 | `<工作区>/.mewcode/`：`sessions/`（会话 JSONL 与工具结果）、`attachments/`（附件字节）、`file-history/`（检查点与回滚快照）、`memory/`、`skills/`、`commands/`、`agents/`、`plans/`、`tasks/`、`teams/`、`worktrees/`、`permissions.yaml`、`permissions.local.yaml` 等 |
| 桌面端运行数据 | `%LOCALAPPDATA%\mewcode-desktop`（`logs/`、`update-cache/`、`tmp/` 等）；可用 `MEWCODE_USER_DATA` 覆盖；写入受限时回退到 exe 旁 `data\userdata` 或 `%TEMP%\mewcode-desktop-data` |
| 桌面端 home | 按 `MEWCODE_HOME` → 用户目录 → `%LOCALAPPDATA%\mewcode-home` → exe 旁 `data\` → 临时目录回退；配置为 `<home>/.mewcode/config.yaml` |
| 插件包 | 安装到 `~/.mewcode/plugins/<name>/`；启用状态记录在 `~/.mewcode/plugins/registry.json`；不包含在备份包中 |
| 备份包 | 导出时由你保存/下载的 zip；包含工作区数据与可选配置，请妥善保管 |

> 工作区的 `.mewcode/` 建议加入项目 `.gitignore`；会话、附件、检查点与计划文件默认都在其中。

### 网络访问与隐私

- **不会**主动上传任何数据，也**没有**遥测或统计。
- 只有以下几类网络访问，均由你显式触发或配置：
  1. 你配置的模型提供商 `base_url`（对话、拉取模型、Anthropic 上下文窗口探测等）；
  2. 你自己配置的 MCP 服务器（stdio 本地进程或 HTTP 服务）；
  3. 你自己配置的 Hooks HTTP 动作；
  4. 使用 `InstallSkill` / `/skills` 安装技能时访问 GitHub / skills.sh；
  5. 桌面端启动约 6 秒后检查一次更新（GitHub Releases 的 `latest*.yml` 或 `MEWCODE_UPDATE_FEED`），只提示不下载；
  6. 你配置的 IM 机器人渠道：Agent 回复通过渠道 `webhook_url` 出站发送；`/bots/events/<渠道名>` 是唯一免 Bearer 令牌的入站接口，依赖渠道 token 校验（未配置 token 一律拒绝）；
  7. 若启用了代理，上述后端 HTTP 请求经代理转发（Electron 更新器与机器人出站 webhook 不经过应用 `proxy` 配置）。
- 对话、会话历史、文件历史、附件与日志全部留在本机，删除对应目录即彻底清除；图片/文件附件字节保存在 `.mewcode/attachments/`（不写入会话 JSONL，只存引用与哈希）。
- API Key 只存在于本地配置文件和系统环境变量，不写入日志；但**若导出备份时选择包含配置文件**，Key 会进入备份 zip，请按敏感文件保管。
- 本机 Web 服务只监听 `127.0.0.1`，除静态资源与 `/healthz` 外均要求 Bearer 令牌，并校验 `Origin`、下发 CSP；请勿将 `--remote` 暴露到公网。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/01-architecture.md](docs/01-architecture.md) | 总体架构、模块划分与数据流 |
| [docs/02-protocol/transport.md](docs/02-protocol/transport.md) | HTTP / SSE / WebSocket 传输协议与接口清单 |
| [docs/02-protocol/events.md](docs/02-protocol/events.md) | 事件类型与字段说明 |
| [docs/04-tui-manual.md](docs/04-tui-manual.md) | TUI 使用手册：快捷键、命令、界面说明 |
| [docs/03-frontend/signing.md](docs/03-frontend/signing.md) | 代码签名与发布签名流程 |
| [docs/releases/v0.3.1.md](docs/releases/v0.3.1.md) | v0.3.1 发布说明（[v0.3.0](docs/releases/v0.3.0.md)、[v0.2.0](docs/releases/v0.2.0.md)、[v0.1.9](docs/releases/v0.1.9.md)） |
| [docs/03-frontend/](docs/03-frontend/) | 前端设计与验收资料（含 `proposal-m6-c-missing-features.md`、`proposal-m6-ui-refresh.md`、`screenshots/`） |
| [docs/00-progress.md](docs/00-progress.md) | 开发进度与维护者交接记录 |

## 架构

```mermaid
flowchart LR
    subgraph Clients["客户端（共用同一后端内核）"]
        TUI["TUI<br/>JLine raw mode"]
        WEB["Web / 桌面端<br/>React 19 · Electron 38"]
        CLI["PrintMode<br/>-p / --output-format"]
    end

    WEB -- "REST + SSE + WebSocket<br/>127.0.0.1:18888 · Bearer 令牌" --> SERVER

    subgraph Core["Java 21 内核（单 JVM 进程）"]
        SERVER["RemoteServer<br/>Javalin · 鉴权 · 静态资源"]
        AGENT["Agent 循环<br/>模型 ⇄ 工具"]
        LLM["LLM 客户端<br/>Anthropic / OpenAI / openai-compat"]
        TOOLS["工具层<br/>文件 · Bash · Agent · 任务"]
        GUARD["权限与沙箱<br/>PermissionChecker · bwrap / seatbelt"]
        DATA["会话 · 记忆 · 压缩<br/>JSONL · 附件 · 文件历史"]
        EXT["扩展<br/>MCP · Skills · Hooks · 自定义命令/Agent<br/>PluginManager · BotManager"]
        PROXY["应用级代理<br/>NetworkProxy → 默认 ProxySelector"]
    end

    TUI --> AGENT
    CLI --> AGENT
    SERVER --> AGENT
    AGENT --> LLM
    AGENT --> TOOLS
    TOOLS --> GUARD
    AGENT --> DATA
    AGENT --> EXT
    LLM -. "HTTP(S)" .-> PROXY
    EXT -. "MCP HTTP / Hooks HTTP" .-> PROXY
```

- **单内核多形态**：TUI 与 PrintMode 直接在进程内调用 `Agent`；Web 与桌面端通过 `RemoteServer` 暴露同一套能力。桌面端由 Electron 主进程拉起内置 JRE + fat jar，并以子进程方式管理后端生命周期、更新与本地配置写入。
- **一次 run 的数据流**：用户消息 → 构造上下文（系统提示、记忆召回、技能、待办）→ 调模型（流式）→ 工具批次（权限/沙箱裁决）→ 结果回填、文件历史快照、用量统计 → 下一轮，直至结束；事件经 SSE/WS 实时推送到前端，并落盘为会话 JSONL。
- **安全边界**：本机回环监听 + Bearer 令牌 + `Origin` 校验 + CSP；命令类工具经权限层与（可用时）沙箱；备份导入做清单校验与 zip-slip 防护；插件包限制大小并拒绝路径穿越；机器人入站仅凭渠道 token 且 fail-closed。
- **扩展与多语言（v0.3.0）**：`PluginManager` 管理 `~/.mewcode/plugins/` 下的技能/命令/Agent/Hooks/MCP 组件并接入配置热重载；`BotManager` 经 `POST /bots/events/{name}` 驱动异步 Agent 回合并回发 webhook；前端 `i18n.ts` 提供中/英文案，语言偏好存本地 `mewcode.prefs`。

## 开发指南

### 环境与构建

- **JDK 21+**、**Node.js 20+**、Git。
- 构建顺序：`frontend`（`npm run build` 生成 `frontend/dist`，打包进 jar 的 `web/`）→ `gradlew shadowJar`（生成 `build/libs/mewcode.jar`）→ 桌面端 `npm run dist`（jlink 运行时 + `electron-builder`）。

```powershell
# 后端测试（JUnit）
.\gradlew.bat test

# 前端测试（Vitest）
cd frontend
npm test

# 桌面端测试与类型检查（Vitest / tsc）
cd desktop
npm test
npm run typecheck
```

- `.\dev.ps1 -Test` 只运行 `gradlew test`（随后仍会构建并启动 TUI）；`-BuildOnly` 只构建。
- 端到端与验收脚本位于 `scripts/`（如 `accept-*`、`smoke-terminal` 等）与 `desktop/scripts/`（打包、签名、后端冒烟等）；部分脚本依赖真实桌面会话或测试用 mock 模型，详见脚本内说明。
- 终端功能依赖 ConPTY，无控制台的受限环境会自动跳过相关测试（如 `TerminalSmokeTest`）。

### 目录结构

```text
src/main/java/com/mewcode/
  agent/         Agent 主循环、流式执行与工具调度
  tool/impl/     具体工具实现
  permission/    权限裁决与规则文件
  sandbox/       沙箱与命令执行约束（bwrap / seatbelt）
  llm/           模型客户端（Anthropic / OpenAI / openai-compat）
  remote/        Javalin 服务、SSE/WS、静态资源、备份/配置等接口
  tui/           JLine TUI（tea 运行时与 dialog）
  subagent/ teams/ worktree/ skill/ mcp/ hook/ memory/
  compact/       上下文压缩
  session/ history/ filehistory/ plan/ todo/ task/
  backup/        备份导出/导入（清单校验、zip-slip 防护）
  config/        配置加载、校验、NetworkProxy、AppConfig
frontend/        React 19 + Vite + Mantine + CodeMirror + xterm 的 Web 界面
desktop/         Electron 壳：进程管理、窗口、托盘、配置持久化、打包与签名脚本
docs/            架构、协议、TUI 手册、发布说明与验收记录
scripts/         本地验收/冒烟脚本
.github/workflows/release.yml  发布工作流（tag v* 或手动触发）
```

### 发布流程

1. 更新 `desktop/package.json` 的版本号（需要时同步 `frontend/package.json`），并补写 `docs/releases/<tag>.md` 作为 Release 说明。
2. 提交后打 tag 并推送：`git tag vX.Y.Z && git push origin vX.Y.Z`；也可以在 Actions 里手动触发 `release.yml`。
3. 工作流在 `windows-latest` / `macos-latest` / `ubuntu-latest` 上构建：前端 → shadowJar → Windows 后端测试 → 桌面端 `npm ci` + `npm run dist`；Windows 额外生成免安装 zip 与 `SHA256SUMS.txt`，并上传 artifact。
4. 发布 job 使用 `docs/releases/<tag>.md` 创建 **draft Release**（不会自动对外发布）。
5. 维护者核对 Release 产物（`mewcode-<版本>-setup.exe`、`mewcode-<版本>-win-unpacked.zip`、macOS dmg/zip、Linux AppImage/deb、`latest*.yml`、`SHA256SUMS.txt`）后**手动 Publish**；自动更新只读取已 Published 的 Release。
6. 签名：设置 `WIN_CSC_LINK` 与 `CSC_KEY_PASSWORD` 时 Windows 构建调用 `signtool`，未设置则跳过并写入 `signing-skipped.txt`（不阻断构建）；macOS 构建关闭自动签名发现（`CSC_IDENTITY_AUTO_DISCOVERY=false`），当前未签名。
7. 本地构建默认输出到 `desktop/release/`；本次 v0.3.1 本地构建目录为 `desktop/release74`。本地构建不会自动打免安装 zip 或 `SHA256SUMS.txt`，这些由 CI 完成。

## 代码签名

本项目的 Windows 可执行文件目前**未签名**，因此首次运行会出现 SmartScreen「未知发布者」提示。发布流程里已预留签名步骤：设置了 `WIN_CSC_LINK` 与 `CSC_KEY_PASSWORD` 时自动调用 `signtool` 签名，未设置时跳过并在产物目录写 `signing-skipped.txt`，不会阻断构建。

若后续通过 [SignPath Foundation](https://signpath.org) 获得免费签名，本节将更新为：

> Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- **Committers / Reviewers / Approvers**：[@naxietian](https://github.com/naxietian)（单人维护，所有变更与发布签名由其本人复核）
- **隐私政策**：见上文「数据与隐私」——除用户显式请求或配置的目标外，本程序不会向任何其他联网系统传输信息。

## 已知限制与路线图

### 已知限制

- **安装包未签名**：Windows 首次运行有 SmartScreen 提示；macOS 自动更新需签名，当前未签名构建只能手动安装。macOS / Linux 目标已加入发布矩阵，但当前未做完整实机验证，Windows 是主要验证平台。
- **自动更新只检查并提示**，下载与安装需手动点击；`v0.3.1` 的发布包以 GitHub Releases 的实际发布状态为准，本地构建产物在 `desktop/release74`。
- **非 draft 才会被客户端视为更新**：`release.yml` 默认创建 draft Release，维护者未手动 Publish 前，自动更新不会提示该版本。
- **应用代理仅支持 HTTP**（`enabled` / `host` / `port` / `no_proxy`），不支持代理认证（用户名/密码）；**Electron 更新器使用系统代理**，不读取应用 `proxy` 配置；修改代理后已有连接/长连接可能需下一条请求或重启才完全生效。
- **命令沙箱在 Windows 不可用**：Windows 回退到常规权限检查（读/写/命令按权限档位与规则裁决），界面会提示沙箱不可用。
- **TUI 不支持图片/文件附件与插件/机器人设置界面**：附件功能与设置页只在 Web 与桌面端提供；TUI 的终端交互需要真实控制台（tty）。
- **多语言仅覆盖核心交互**：欢迎页、输入框、审批/提问卡片、横幅、状态栏与语言选择器已支持中/英；设置页其余分区、侧栏与部分辅助面板仍为中文，后续版本补全。
- **插件包为本地管理**：支持目录/zip 安装、启停、卸载与有错隔离；**暂无插件市场、依赖解析、签名校验与自动更新**；同名覆盖需 `replace=true`；插件 Hooks 可执行任意命令、MCP 可启动任意进程，仅安装可信来源；插件不随备份导出；安装/启停/卸载后需重载配置或重启生效。
- **IM 机器人仅支持文本**：不支持图片/文件/卡片按钮等富媒体；渠道适配覆盖通用 Webhook、飞书、企业微信与 OneBot 的基础消息回调，不保证各平台全部事件类型；同一渠道消息按到达顺序串行处理，**无持久队列与失败重试**；出站 webhook 不走应用 `proxy` 配置；`/bots/events/*` 免 Bearer 令牌、仅凭渠道 token 校验，未配置 token 一律拒绝，请勿将 `--remote` 暴露到公网。
- **模型回答质量与排版依赖模型本身**；上下文窗口按模型名推断可能滞后于厂商更新，可用 `context_window` 显式覆盖。
- **备份包大小受限**：导出/导入上限 128 MiB；包含附件与配置（含 API Key）时请自行妥善保管；导入后需重载/重启生效；插件目录不在备份白名单内。
- **终端功能依赖桌面会话**：无控制台的受限环境建不了 ConPTY（`TerminalSmokeTest` 会自动跳过）。
- **部分安全软件拦截 `%TEMP%` 写入**：已通过 `-Djava.io.tmpdir=<userData>\tmp` 规避；免安装版请使用 `启动-mewcode.cmd`。
- **纯浏览器 Web 模式不能通过设置页写入 `config.yaml`**：模型服务等配置需直接编辑配置文件（桌面端保存会自动落盘并热重载）。

### 路线图

以下为规划方向，不构成时间承诺，实际以 [Releases](https://github.com/naxietian/Mewcode-ev-/releases) 与文档更新为准：

- **插件市场与包管理增强**：插件包现已支持本地目录/zip 安装、启停与卸载；后续提供在线市场/分发、依赖解析、签名校验与自动更新。
- **IM 机器人能力扩展**：现有通用 Webhook / 飞书 / 企业微信 / OneBot 文本接入；后续支持图片/文件/卡片等富媒体、更多平台事件、持久队列与失败重试、出站代理。
- **多语言全量覆盖**：核心交互界面已支持中/英；继续补齐设置页其余分区、侧栏、辅助面板与更多语言。
- **macOS 签名与自动更新**：完成签名后启用 macOS 自动更新；逐步补齐 macOS / Linux 实机验证。
- **代理能力增强**：代理认证、SOCKS/HTTPS 代理类型与更细的生效范围控制（当前仅 HTTP 代理，无认证；更新器与机器人出站暂不经过应用代理）。
- **Windows 沙箱与 TUI 附件**：补齐 Windows 命令沙箱、TUI 图片/文件附件支持。

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=naxietian/Mewcode-ev-&type=Date)](https://star-history.com/#naxietian/Mewcode-ev-&Date)

> 图表由第三方 [star-history.com](https://star-history.com) 根据仓库公开的 Star 数据生成；仅在仓库为公开仓库时可见。

## 许可证

[MIT](LICENSE) © 2026 naxietian

---

## English

**mewcode** is a local-first AI coding assistant implemented from scratch in **Java 21**, with one shared core for three clients: a terminal TUI, a browser Web UI, and a Windows desktop app (Electron + bundled jlink JRE).

- **Tools, not chat**: file read/write/edit, Glob/Grep, Bash, TodoWrite, AskUserQuestion, worktree tools, skills, MCP, subagents, and team tools are executed by the kernel; a permission layer (4 modes + rule files) and Linux/macOS sandboxes decide what may run.
- **Agents**: configurable subagent recursion depth (`max_subagent_depth`, 0–5, default 1), coordinator mode, session forking, tasks, teams, custom agents, hooks, and long-term memory.
- **Models**: 9 built-in provider presets plus custom `anthropic` / `openai` / `openai-compat` providers, dynamic model discovery, and per-provider / per-turn reasoning effort.
- **New in v0.3.1**: reworked terminal, sidebar, and composer drag-to-resize — pointer-captured drag handles, DOM-only updates during drag with state commit on release, xterm `fit()` paused while dragging, keyboard adjustments and double-click reset, and the terminal now reaches 70% of the window height instead of being squeezed by flex layout. Ships the v0.3.0 features: local plugin packages (install from a directory or zip, enable/disable, uninstall; bundles of skills, commands, agents, hooks, and MCP servers; settings → Plugins and `/plugins/*` APIs); IM bots (generic webhook / Feishu / WeCom / OneBot, inbound token auth at `POST /bots/events/<channel>`, async agent turns and webhook replies; settings → Bots); Chinese/English UI toggle for core interactions (settings → General → Language). Also includes v0.2.0's configurable subagent recursion depth, application-level HTTP proxy, and workspace backup/restore.
- **Privacy**: no telemetry or uploads; all sessions, attachments, file history, and logs stay on your machine; local Web API binds `127.0.0.1` and requires a Bearer token — except `POST /bots/events/<channel>`, which is token-protected per channel and fails closed when no token is configured.
- **Known limits**: installers are unsigned (SmartScreen / manual macOS updates); Windows command sandbox unavailable (falls back to normal permissions); TUI has no image/file attachments; i18n covers only core interactions (settings panels/sidebar remain Chinese); plugins are local-only (no marketplace/dependency resolution/signature verification) and are not included in backups; bots support text only with no persistent queue/retry, and bot webhooks / the Electron updater ignore the app proxy setting; the Electron updater uses the system proxy.

Build from source with JDK 21+ and Node.js 20+ (`frontend` build → `gradlew shadowJar` → `desktop/npm run dist`). See [Releases](https://github.com/naxietian/Mewcode-ev-/releases) for downloads and [LICENSE](LICENSE) (MIT © 2026 naxietian).
