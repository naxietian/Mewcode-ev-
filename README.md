# MewCode

[![CI](https://github.com/naxietian/Mewcode-ev-/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/naxietian/Mewcode-ev-/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/naxietian/Mewcode-ev-?display_name=tag&sort=semver)](https://github.com/naxietian/Mewcode-ev-/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Java 21+](https://img.shields.io/badge/Java-21%2B-orange.svg)](https://adoptium.net/)
[![Electron](https://img.shields.io/badge/Electron-38-47848F.svg)](https://www.electronjs.org/)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#安装)
[![GitHub stars](https://img.shields.io/github/stars/naxietian/Mewcode-ev-?style=social)](https://github.com/naxietian/Mewcode-ev-/stargazers)

> **MewCode** 是一个用 **Java 21** 从零编写的本地优先 AI 编程助手：一个内核，三种形态——终端 **TUI**、浏览器 **Web** 界面与 **Electron 桌面应用**。它不只聊天，而是把文件读写、命令执行、权限审批、子智能体、MCP / Skills / Hooks、IM 机器人与备份恢复都做成可控的工具：会话留在本机，API Key 交给系统钥匙串，默认不采集遥测。

**中文** · [English](README.en.md) · [更新日志](CHANGELOG.md) · [安全指南](docs/security.md) · [架构](docs/architecture.md) · [TUI 手册](docs/tui.md) · [发布流程](docs/release-process.md)

---

## 界面预览

![MewCode 桌面端主界面：侧栏、对话时间线、输入框与底部内置终端](docs/03-frontend/screenshots/m23-release74-final.png)

*桌面端主界面：左侧会话侧栏、对话/工具时间线、底部内置 PTY 终端与输入区（模型/权限/用量一目了然）。*

| 终端可拖到窗口 70% 高度（跨栏拖拽） | 侧栏宽度可拖拽调节（200–480px） |
| --- | --- |
| ![终端拖拽到最大高度](docs/03-frontend/screenshots/m23-release74-terminal-max.png) | ![侧栏拖拽与对话区](docs/03-frontend/screenshots/m23-release74-sidebar.png) |

| 插件包管理（设置 → 插件） | IM 机器人（设置 → 机器人） |
| --- | --- |
| ![插件设置页](docs/03-frontend/screenshots/m22-release73-plugins.png) | ![机器人设置页](docs/03-frontend/screenshots/m22-release73-bots.png) |

| 沙箱与审批（设置 → 高级；Windows 显示 Job Object 能力边界） | 性能与观测（设置 → 诊断） |
| --- | --- |
| ![沙箱与审批设置](docs/03-frontend/screenshots/m24-release76-sandbox.png) | ![性能与观测面板](docs/03-frontend/screenshots/m24-release76-performance.png) |

| 备份与恢复（设置 → 高级） | 桌面端主界面（含终端与侧栏） |
| --- | --- |
| ![备份与恢复设置](docs/03-frontend/screenshots/m24-release76-backup.png) | ![桌面端主界面](docs/03-frontend/screenshots/m23-release74-final.png) |

*更多截图（含 v0.4.0 安全与质量加固、v0.5.0 凭据/沙箱/可观测性）见 [`docs/03-frontend/screenshots/`](docs/03-frontend/screenshots/)。*

---

## 目录

- [核心特性](#核心特性)
- [v0.5.0 更新亮点](#v050-更新亮点)
- [安装](#安装)
- [快速开始](#快速开始)
- [配置](#配置)
- [命令行](#命令行)
- [安全与隐私](#安全与隐私)
- [文档索引](#文档索引)
- [架构概览](#架构概览)
- [开发指南](#开发指南)
- [发布流程](#发布流程)
- [已知限制](#已知限制)
- [贡献](#贡献)
- [许可证](#许可证)
- [Star History](#star-history)

---

## 核心特性

**一个内核，三种形态**

- 同一份 Java 21 后端同时服务 **TUI**（JLine raw mode + mordant Markdown 渲染）、**Web 界面**（React 19 + Vite + Mantine）与 **桌面应用**（Electron 38 壳 + 内置 jlink 精简 JRE + 同一个 fat jar，安装即用、无需装 Java）。
- 所有形态共享会话、记忆、权限、工具、技能、MCP 与配置文件；TUI、`-p` 非交互模式、Web 与桌面端行为一致。
- 流式输出、会话持久化（JSONL）、断线重连与历史回放。

**工具驱动，而不是聊天套壳**

- 完整工具集：文件读写/编辑、Glob/Grep、Bash、TodoWrite、AskUserQuestion、ToolSearch、McpCall、EnterWorktree/ExitWorktree、ExitPlanMode、LoadSkill/InstallSkill、Agent、任务与团队协作工具、SyntheticOutput。
- 四档权限（仅可查看 / 工作区内修改 / 计划模式 / 完全权限）+ 规则文件，每一步放行可控。
- Linux（bubblewrap）与 macOS（Seatbelt）命令沙箱：超时、输出上限、网络开关、临时目录隔离；**Windows（v0.5.0）** 使用 Job Object 做进程数 / 作业内存 / CPU 时间限制与父子进程清理，但**不提供文件系统与网络隔离**，`auto_allow` 在 Windows 不生效、命令仍走审批。
- 计划模式、Git worktree 隔离、上下文压缩（可检索、可还原）、文件历史与检查点回滚。
- **大仓库工具性能（v0.5.0）**：`WorkspaceIndex` 工作区索引进程内缓存 + 按 mtime/size 增量刷新，Glob / Grep 复用同一份索引，避免每次调用都重扫整棵目录树。

**可扩展的智能体系统**

- 子智能体 / 协调者模式 / 会话分叉三个开关，可热切换并持久化，且按"有效值"联动校验。
- **子智能体递归深度可配置**：`max_subagent_depth` 0–5，默认 1 层；`Agent` 工具与执行链路双重守卫。
- 任务清单、团队协作（`--teammate` 队友进程）、自定义 Agent（`.mewcode/agents/*.md`）。
- 技能（`SKILL.md`、GitHub / skills.sh 安装、`mode: fork`）、MCP 客户端（stdio 与 Streamable HTTP）、Hooks（命令 / 消息 / HTTP）、长期记忆与自动召回。
- **插件包**（v0.3.0）：从本地目录或 zip 安装、启停与卸载；一个插件可打包技能、命令、Agent、Hooks 与 MCP 服务器（v0.4.0 起安装需显式信任确认）。
- **IM 机器人**（v0.3.0）：通用 Webhook / 飞书 / 企业微信 / OneBot 渠道接入，入站 token 或官方验签校验后驱动 Agent 回合并把回复发回渠道；设置页可查看脱敏状态并发送测试消息。
- **中 / 英界面**：设置 → 通用 → 语言实时切换并持久化，覆盖欢迎页、输入框、审批/提问卡片、横幅与状态栏等核心交互界面。

**模型服务**

- 内置 9 家厂商预设（DeepSeek、OpenCode、智谱、LongCat、基元律动、Kimi、MiniMax、MiMo、通义千问）与自定义供应商（`anthropic` / `openai` / `openai-compat`），支持按 Base URL / API Key 拉取 `/models` 动态刷新模型列表。
- 推理等级（默认 / Low / Medium / High）：供应商级默认 + 输入框模型菜单临时切换，热生效不打断会话。
- 上下文窗口自动推断/探测，`context_window`、`max_output_tokens` 可显式覆盖；API Key 可存入**系统凭据存储**（Windows DPAPI / macOS Keychain / Linux Secret Service，回退 AES-256-GCM 加密文件），也可只存环境变量名（`api_key_env`）；`config.yaml` 默认不再写明文 Key。

**桌面与 Web 体验**

- **输入框 / 侧栏 / 终端高度可拖拽调节**：拖输入框上边缘调高度（默认 104px，56–520px）、拖侧栏右边缘调宽度（默认 272px，200–480px）、拖终端上边缘调高度（默认 300px，140px–70vh）。拖拽中只更新 DOM、松手才写偏好，支持键盘 ←/→/↑/↓/Home/End 与双击复位；移动端自适应并隐藏拖拽手柄。
- **会话管理**：侧栏「…」菜单重命名 / 置顶 / 归档 / 删除；会话分叉（保留前缀对话、待办与文件历史）；消息编辑与重新生成；检查点回滚与撤销；`@` 引用工作区文件与文件搜索。
- **附件**：图片与任意文件附件（配额 500 MiB / 200 MiB，可调），文件查看器支持预览与编辑（`baseHash` 冲突保护）。
- **运行中引导（Guide）**：执行期间把纯文本消息注入当前任务、在步骤边界生效；普通队列则等当前回合结束。
- **终端面板**：内置 PTY（ConPTY / Unix pty），可拖拽调高、多标签、与对话区并排。
- **命令面板**：`⌘K` / `Ctrl+K` 打开全局命令面板（新建/切换会话、设置、主题等）。
- **阅读与效率**：长会话虚拟滚动（v0.5.0 增量布局与行高缓存，滚动更稳）、回合大纲与步骤跳转、工具卡片紧凑化与连续自动折叠、思考块、Markdown 表格/代码块折叠与复制、字号缩放、主题切换。
- **设置中心**：模型服务、智能体开关、MCP、Hooks、沙箱与审批、附件配额、网络代理、备份与恢复、插件、机器人、诊断（含「性能与观测」面板）、日志、快捷键、存储与路径、关于。
- **凭据与钥匙串（v0.5.0）**：模型服务里填写 API Key 后，保存时由前端/桌面端写入系统凭据存储；设置页显示「已由凭据存储托管」状态并可一键移除已保存密钥；桌面保存时若凭据写入失败会中止写盘并提示，不会把明文 Key 落进 `config.yaml`。
- **备份与恢复**：一键导出/导入工作区数据与配置（`?includeConfig=false` 可让完整备份排除 `config.yaml`，`?settingsOnly=true` 只含配置），校验清单并防路径穿越；v0.4.0 支持密码加密导出（`.mewbackup`）与加密导入，导入前自动快照（带密码时快照同样加密）。
- **应用级 HTTP 代理**：模型请求、MCP HTTP、Hooks HTTP、技能安装等后端 HTTP 请求统一走代理；未配置时回退环境变量。
- **自动更新（桌面端）**：启动后延迟检查、横幅/设置页提示、手动确认下载与「重启并安装」。

**本地优先**

- 无遥测、无统计、不主动上传数据；对话、会话、文件历史、附件与日志全部留在本机。可观测性（指标 / trace / 崩溃日志）默认只在本机内存与 `.mewcode/crash.log` 内，**只有显式配置 `MEWCODE_OTLP_ENDPOINT` 才会外发**。
- 本机服务默认只监听 `127.0.0.1`，接口要求 Bearer 令牌、校验 `Origin`、下发安全头与 CSP；v0.4.0 起增加审计日志、机器人限流、TLS 与显式远程开关；v0.5.0 起 API Key 默认进入系统凭据存储。

---

## v0.5.0 更新亮点

> **主题：凭据安全、Windows 沙箱、可观测性与大仓库性能**。完整清单见 [CHANGELOG.md](CHANGELOG.md#050---2027-01-02)，面向使用者的操作指南见 [docs/security.md](docs/security.md)，发布说明见 [docs/releases/v0.5.0.md](docs/releases/v0.5.0.md)。

| 领域 | 变化 |
| --- | --- |
| 凭据加密 | API Key 保存进**系统凭据存储**：Windows DPAPI、macOS Keychain（`security` CLI）、Linux Secret Service（`secret-tool`），不可用时回退 `~/.mewcode/credentials.enc`（AES-256-GCM）+ `credentials.key`（`0600`）；`config.yaml` 只写 `api_key_stored` 标记、不再落明文 Key；`GET/PUT/DELETE /credentials` 只返回元数据与已存 provider 列表，审计 `credential.set` / `credential.delete` 不含密钥；设置页显示钥匙串状态并可移除已保存密钥 |
| Windows 沙箱 | 新增 `WindowsSandbox`（Job Object 驱动 `job-object`）：通过 PowerShell 5.1 + 内嵌 C# helper 把命令加入作业，限制进程数（默认 64）、作业提交内存（默认 4096 MB）、作业 CPU 时间（默认不限，由命令超时兜底），并在父进程退出 / 取消 / 超时后终止整个作业；**不提供文件系统写入隔离与网络隔离**，`auto_allow` 在 Windows 不生效（`autoAllowEnforced=false`），命令仍按审批执行；`/config/current` 新增 `driver` / `filesystemRestricted` / `networkRestricted` / `autoAllowEnforced`，设置页如实提示能力边界 |
| 可观测性 | 后端新增 `GET /metrics`、`GET /traces?limit=`（默认 100、上限 500）、`GET /diagnostics/crash?limit=`（读取 `.mewcode/crash.log`），均需 Bearer；本地指标覆盖 HTTP 请求、工具调用、LLM 调用、回合耗时与 JVM；`MEWCODE_OBSERVABILITY` / `MEWCODE_OTLP_ENDPOINT` / `MEWCODE_OTEL_SERVICE_NAME` / `MEWCODE_OBSERVABILITY_SAMPLE_RATE` / `MEWCODE_OBSERVABILITY_SPAN_CAPACITY` 控制开关、采样与 OTLP 导出；**仅显式配置 `MEWCODE_OTLP_ENDPOINT` 才外发**。设置 → 诊断 →「性能与观测」面板只读展示本机数据（每 5 秒自动刷新，可关闭） |
| 大仓库性能 | 新增 `tool.impl.WorkspaceIndex`：进程内索引缓存按工作区哈希落盘 `~/.mewcode/cache/index-<hash>.json`，按文件 mtime/size 增量刷新并周期校验；Glob / Grep 复用索引（跳过 `.git`、`node_modules` 等目录，Grep 跳过二进制与超大文件），大仓库下首次扫描后显著减少重复遍历 |
| 长会话虚拟滚动 | `frontend/src/perf/virtualTimeline.ts` 深化：增量布局与行高缓存、可见窗口计算与二分定位，避免长会话滚动时反复全量测量 DOM；配套 `scripts/perf/timeline-stress.mjs` 压力脚本 |
| 设置与提示 | 模型服务：钥匙串状态提示、移除已保存密钥、保存流程与桌面端一致；高级 → 沙箱：按驱动显示能力说明（`job-object` 不自动放行）；诊断组新增「性能与观测」 |
| 测试与文档 | 新增后端测试（`CredentialStoreTest`、`CredentialApiTest`、`MetricsApiTest`、沙箱 / 索引 / Glob / Grep 测试）与前端/桌面测试（`PerformancePanel.test.tsx`、`credentials.test.ts` 等）；文档同步更新 README（中/英）、`docs/security.md`、`docs/architecture.md`、`docs/tui.md`、`docs/releases/v0.5.0.md` |

> v0.4.0 的远程访问收敛、审计日志、机器人验签/限流、插件信任、备份加密、CI 与发布自动化保持不变，详见 [CHANGELOG.md](CHANGELOG.md#040---2026-12-30)。

---

## 安装

### 环境要求

| 使用方式 | 要求 |
| --- | --- |
| 桌面安装版 | Windows 10/11 x64 / macOS / Linux；**无需安装 Java / Node**（安装包内置 jlink 精简 JRE 与 fat jar） |
| 免安装 zip | Windows 10/11 x64；解压后通过 `启动-mewcode.cmd` 启动 |
| 源码运行 / 自行打包 | JDK 21+、Node.js 20+、Git（Windows 建议 Git Bash 或 Windows Terminal） |
| Web / 远程模式 | JDK 21+ 运行 `mewcode.jar`，或使用桌面端内置后端 |
| 命令沙箱（可选） | Linux：`bwrap`（bubblewrap）；macOS：系统自带 `sandbox-exec`；Windows：Job Object 资源 / 生命周期沙箱（需系统自带 PowerShell 5.1，**无文件系统与网络隔离**） |

> 发布产物由 GitHub Actions 在 `windows-latest` / `macos-latest` / `ubuntu-latest` 上构建。**Windows 是主要验证平台**；macOS / Linux 提供构建矩阵与实机冒烟，但覆盖度低于 Windows。安装包当前**未签名**（见[已知限制](#已知限制)）。

### 三种形态

| 形态 | 入口 | 说明 |
| --- | --- | --- |
| 终端 TUI | `java -jar mewcode.jar`（或 `.\dev.ps1`） | JLine raw mode + mordant Markdown 渲染，纯终端可用。见 [TUI 手册](docs/tui.md) |
| Web 界面 | `java -jar mewcode.jar --remote`（或 `.\dev.ps1 --remote`） | 内置 Javalin 服务默认监听 `127.0.0.1:18888`，终端打印带令牌的访问地址 |
| 桌面应用 | `mewcode-<版本>-setup.exe` / `mewcode-<版本>-win-unpacked.zip` / macOS dmg / Linux AppImage、deb | Electron 壳 + 内置 jlink 精简 JRE + 同一个 fat jar，双击即用、无需装 Java |

### A. 下载安装包（推荐）

1. 到 [Releases](https://github.com/naxietian/Mewcode-ev-/releases) 下载最新版本对应的安装包：
   - **Windows**：`mewcode-<版本>-setup.exe`（安装版）或 `mewcode-<版本>-win-unpacked.zip`（免安装版）
   - **macOS**：`.dmg`（x64 / arm64；未签名/未公证，首次需在「系统设置 → 隐私与安全性」允许，或右键 → 打开）
   - **Linux**：`.AppImage` 或 `.deb`
2. 校验下载完整性（可选但推荐）：`SHA256SUMS` 随 Release 提供，`node scripts/verify-release.mjs <dir|version>` 可校验目录与校验和。
3. Windows 安装包**未做代码签名**，SmartScreen 会提示「未知发布者」→ 更多信息 → 仍要运行。
4. 首次启动直接进入欢迎页（不需要先填 Key）；点「配置模型服务」或左下角设置 →「模型服务」，在「推荐预设」里选厂商或添加自定义供应商，填入 API Key（保存时存入系统凭据存储）或只填环境变量名，保存后即可开始对话。
5. 免安装版解压后**双击 `启动-mewcode.cmd`**（直接双击 `mewcode.exe` 在部分机器上会因缺 `--no-sandbox` 闪退）。

> 数据与配置的具体位置见[数据与隐私](#数据与隐私)。桌面端会优先使用内置 JRE 与本地 `mewcode.jar`，无需系统 Java。

### B. 从源码运行（TUI / Web）

需要 **JDK 21+**、**Node.js 20+**。

```powershell
# 1. 前端（产物会打进 jar 的 web/）
cd frontend
npm ci
npm run build

# 2. 后端 fat jar（产物：build\libs\mewcode.jar）
cd ..
.\gradlew.bat shadowJar          # Linux/macOS: ./gradlew shadowJar

# 3. 启动
.\dev.ps1                        # 增量构建并在当前终端启动 TUI
.\dev.ps1 --remote               # 启动 Web 模式，默认 127.0.0.1:18888
.\dev.ps1 -p "解释一下这个项目"   # 非交互模式（PrintMode）
```

- Web 模式启动后，终端会打印带访问令牌的入口，例如 `Remote UI: http://127.0.0.1:18888/?token=...`；请使用该地址打开（接口要求 `Authorization: Bearer <token>`）。默认只绑定 `127.0.0.1`；端口被占用时可用 `--remote=127.0.0.1:端口` 指定。
- TUI 必须有真实控制台（tty）才能进入 raw mode；在 IDEA 的 Run 窗口里启动会退化成 dumb terminal，请用 IDEA 底部 Terminal 或 Windows Terminal 运行 `.\dev.ps1`。
- `dev.ps1` 只负责构建 `shadowJar` 与启动后端：`-Test` 运行测试，`-BuildOnly` 只构建后退出，`-Java <path>` 指定 JDK，其余参数透传给程序。

### C. 自行打桌面安装包

```powershell
# 顺序不能颠倒：frontend\dist → shadowJar → npm run dist
cd desktop
npm ci
npm run dist          # tsc 构建 + jlink 运行时 + electron-builder（setup / zip / dmg / AppImage / deb）
```

- 默认产物在 `desktop\release\`；也可用 `-c.directories.output=releaseNN` 指定独立输出目录。
- 正式发布推荐使用 `scripts/release.mjs` 与 `Release` 工作流（见[发布流程](#发布流程)）：本地 `npm run dist` 不会自动生成 `SHA256SUMS` 等发布元数据。

---

## 快速开始

### 1. 配置模型服务

- 打开 **设置 → 模型 → 模型服务**，在「推荐预设」里选一家：**DeepSeek、OpenCode、智谱、LongCat、基元律动、Kimi、MiniMax、MiMo、通义千问**；也可以新增自定义供应商，填写名称、协议（`anthropic` / `openai` / `openai-compat`）、Base URL、模型与 API Key。
- API Key 可以直接填写，也可以只填环境变量名（`api_key_env`），把密钥留在系统环境变量里；不填 `api_key_env` 时按协议回退到 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。**优先级**：`config.yaml` 明文 `api_key`（旧配置兼容）> 系统凭据存储（按 provider name 索引）> `api_key_env` > 协议默认环境变量。
- **保存密钥**：桌面端与 Web 设置页在保存时先把新填写的 Key 写入系统凭据存储（Windows DPAPI / macOS Keychain / Linux Secret Service，回退 `~/.mewcode/credentials.enc` 加密文件）；成功后才写 `config.yaml`（只写 `api_key_stored: true` 等元数据，不含明文 Key）。凭据写入失败/后端不可达会中止保存并提示，避免明文落盘；仅当服务名含不支持字符（无法作为钥匙串标识）时仍按旧方式明文写入，并在保存成功后明确告警。
- 预设列表支持「拉取模型」：按当前 Base URL / API Key 请求厂商 `/models` 动态刷新并合并去重，已选/已有模型不会丢失。
- 保存后由桌面端写入 `config.yaml` 并调用 `POST /config/reload` 热重载，无需重启进程。
- 没有任何可用供应商时，`--remote` 模式仍可启动并进入欢迎页，由界面引导配置；TUI 与 `-p` 模式要求至少配置一个可用供应商。

### 2. 开始对话

- `Enter` 发送，`Shift+Enter` 换行（TUI 为 `Ctrl+J`）；`/` 唤起斜杠命令菜单，`@` 引用工作区文件。
- 输入框下方的权限选择器可在「仅可查看 / 工作区内修改 / 完全权限」间切换（TUI 用 `Shift+Tab` 循环；`/plan` 进入计划模式）。
- 输入框右下角模型菜单可切换模型与推理等级；输入框左下角可添加图片/文件附件（Web 与桌面端）。
- 对话输入框上边缘可上下拖动调节高度；侧栏右边缘可左右拖动调节宽度；终端上边缘可拖动调高（最大 70vh）。
- 执行期间可开启队列条「引导模式」，把纯文本消息插入当前任务、在步骤边界生效；普通队列则等当前回合结束后发送。
- `⌘K` / `Ctrl+K` 打开全局命令面板（新建/切换会话、设置、主题等）。
- `/` 斜杠菜单：输入即过滤，`↑/↓` 选择、`Enter` 执行、`Tab` 补全、`Esc` 关闭。

| 想做什么 | 怎么做 |
| --- | --- |
| 换模型 | 输入框模型菜单；或 `POST /model`（热切换，不打断会话） |
| 调推理等级 | 输入框模型菜单里临时切换；供应商级默认在 设置 → 模型服务 → 高级 |
| 切权限 | 输入框权限选择器；TUI `Shift+Tab`；或 `POST /permission/mode` |
| 计划模式 | 输入 `/plan`，调研后给出方案，`ExitPlanMode` 经批准后退出并按当前权限模式执行 |
| 回滚 | 消息检查点 / `/rewind`；回滚后可撤销 |
| 分叉会话 | 在用户消息上分叉为独立会话（保留前缀对话、待办与文件历史） |
| 重命名/置顶/归档/删除会话 | 侧栏会话项「…」菜单 |
| 备份 | 设置 → 备份与恢复（v0.4.0 支持密码加密） |
| 代理 | 设置 → 网络代理 |
| 插件 | 设置 → 插件（目录路径或 zip 安装、启停、卸载；安装前需确认信任） |
| 机器人 | 设置 → 机器人（查看状态、发送测试消息）；入站 webhook 为 `POST /bots/events/<渠道名>` |
| 语言 | 设置 → 通用 → 语言（简体中文 / English） |
| 更新 | 桌面端窗口横幅或 设置 → 关于 |

---

## 配置

### 查找顺序

配置文件按以下顺序查找，后者覆盖前者（按字段合并）：

1. 命令行位置参数 `configPath`（`-p` 之外的第一个位置参数）；
2. 环境变量 `MEWCODE_CONFIG` 指定的路径；
3. `~/.mewcode/config.yaml`（用户级）；
4. `./.mewcode/config.yaml`（当前工作区）；
5. `./.mewcode/config.local.yaml`（当前工作区本地覆盖，通常不入库）。

> 显式指定路径（1 或 2）时只读该文件，不再合并 3–5。桌面端用户数据/主目录发生重定向时，会先按 `MEWCODE_HOME` → 用户目录 → `%LOCALAPPDATA%\mewcode-home` → exe 旁 `data\` → 临时目录的优先级确定 home，再读取 `<home>/.mewcode/config.yaml`；桌面端设置页保存配置时写入该配置文件。

### 示例

```yaml
# .mewcode/config.yaml（字段为 snake_case）
providers:
  - name: deepseek
    protocol: openai-compat       # anthropic | openai | openai-compat
    base_url: https://api.deepseek.com
    model: deepseek-chat
    api_key_env: DEEPSEEK_API_KEY # 推荐：只存环境变量名，不把 Key 写进配置文件
    # api_key: sk-xxx             # 旧版兼容：明文落盘（不推荐；新保存的密钥默认进系统凭据存储）
    # api_key_stored: true        # 桌面端保存时写入的标记：密钥已存入凭据存储（仅标记，不充当密钥）
    thinking: false
    reasoning_effort: high        # 可选：low | medium | high（默认跟随模型/供应商）
    context_window: 128000        # 不填则自动探测/按模型名推断，再回退默认
    max_output_tokens: 8192

permission_mode: default          # default | acceptEdits | bypassPermissions（plan 由 /plan 进入）

enable_subagents: true            # 智能体三开关（默认：子智能体开、协调者关、fork 开）
enable_coordinator_mode: false
enable_fork: true
max_subagent_depth: 1             # 0–5，默认 1；0 禁止派生，1 只允许一层子智能体

sandbox:
  enabled: true
  auto_allow: true                 # 仅当沙箱提供文件系统隔离（Linux/macOS）时生效；Windows Job Object 下不自动放行
  network_enabled: false           # 仅 Linux/macOS 生效；Windows Job Object 不隔离网络

attachments:
  max_workspace_bytes: 524288000  # 工作区附件总量上限（默认 500 MiB）
  max_session_bytes: 209715200    # 单会话已引用附件上限（默认 200 MiB）

proxy:
  enabled: false                  # true 或填写 host（省略 enabled）时启用；false 显式关闭
  host: 127.0.0.1
  port: 7890
  no_proxy: "localhost,127.0.0.1,::1,.internal"

security:                          # 安全开关（等价于命令行参数；完整语义见 docs/security.md §2.6）
  allow_remote: false              # true 等价于 --allow-remote；非回环 bind_host 必须显式开启
  bind_host: 127.0.0.1             # 默认 127.0.0.1
  audit_log: true                  # 默认常开；false 关闭
  rate_limit_requests: 0           # 非机器人 API 限流（次/窗口），0=关闭；机器人 webhook 默认 60 次/60 秒，不受此影响
  plugin_trust: null               # null=信任本机全部插件；配置列表后仅名单内插件可安装/启用
  backup_encryption: optional      # optional（默认）| required | off
  protect_sensitive_files: true    # 工作区文件 API 拒绝读取 .env 等敏感文件
  # tls_cert: /path/cert.pem       # 与 tls_key 成对配置启用 HTTPS/WSS（启动期参数）
  # tls_key: /path/key.pem
  # cors_origins: []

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
      type: generic               # generic | feishu | lark | wecom | onebot
      enabled: true
      webhook_url: https://example.com/hook
      token: change-me            # 入站校验：X-Bot-Token / ?token= / OneBot Authorization: Bearer
      # 官方验签/解密（v0.4.0，强烈建议公网回调配置；字段语义见 docs/security.md §4）：
      # verification_token: <飞书/Lark 事件校验 token>
      # encrypt_key: <飞书/Lark 事件加密 key>
      # encoding_aes_key: <企业微信 EncodingAESKey>
      # corp_id: <企业微信 CorpID>
      # secret: <OneBot HMAC-SHA1 签名密钥>
      allow_from: []
      project: D:/work/demo
```

### 配置项速查

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `providers[]` | — | 模型服务列表；`name` / `protocol` / `base_url` / `model` / `api_key`（旧版兼容）/ `api_key_stored`（凭据存储标记）/ `api_key_env` / `thinking` / `reasoning_effort` / `context_window` / `max_output_tokens` / `models`；首个供应商为默认 |
| `permission_mode` | `default` | `default` / `acceptEdits` / `bypassPermissions`（`plan` 由 `/plan` 或 TUI `Shift+Tab` 进入） |
| `enable_subagents` | `true` | 子智能体总开关；关闭时协调者模式与会话分叉同步失效 |
| `enable_coordinator_mode` | `false` | 协调者模式；开启时优先于 fork，fork 不生效 |
| `enable_fork` | `true` | 会话分叉；需子智能体开启且协调者关闭 |
| `max_subagent_depth` | `1` | 子智能体递归深度 0–5；达到上限隐藏 `Agent` 并由服务端守卫；热重载生效 |
| `sandbox.enabled` | `false`（未配置时关闭） | 命令沙箱：Linux `bwrap` / macOS `seatbelt`（文件系统 + 网络隔离）；Windows `job-object`（进程数 / 作业内存 / CPU 时间限制与父子进程清理，**无文件系统 / 网络隔离**）。可在 `config.yaml` 或 设置 → 高级 → 沙箱 开启 |
| `sandbox.auto_allow` | `true` | 沙箱内命令自动放行（仍先受规则文件 deny/ask 约束）；仅当沙箱真正提供文件系统隔离时生效，**Windows Job Object 下不生效**（仍走审批） |
| `sandbox.network_enabled` | `false` | 沙箱内是否允许网络（仅 Linux/macOS；Windows 不隔离网络） |
| `attachments.max_workspace_bytes` | `524288000` | 工作区附件总量上限（500 MiB） |
| `attachments.max_session_bytes` | `209715200` | 单会话附件上限（200 MiB） |
| `proxy.enabled` | 由 `host` 推断 | `false` 显式关闭；`true` 或省略且填写 `host` 时启用；未配置回退环境变量 |
| `proxy.host` / `proxy.port` | — | 代理主机与端口（启用时 `host` 必填，`port` 1–65535） |
| `proxy.no_proxy` | 空 | 逗号分隔的绕过主机/域名后缀；默认始终绕过 `localhost` / `127.0.0.1` / `::1` |
| `security.allow_remote` | `false` | 等价于 `--allow-remote`；非回环 `bind_host` 未开启时配置校验失败 |
| `security.bind_host` | `127.0.0.1` | 监听地址；非回环需 `allow_remote: true` |
| `security.tls_cert` / `tls_key` | 空 | 成对配置启用 HTTPS/WSS；启动期参数 |
| `security.audit_log` | `true` | 审计日志常开；`false` 关闭 |
| `security.rate_limit_requests` / `rate_limit_window_seconds` | `0` / `60` | 非机器人 API 的限流（次/窗口）；`0` 关闭。机器人 webhook 限流固定默认 60 次/60 秒 |
| `security.plugin_trust` | `null` | `null`=信任本机全部插件；列表=仅名单内插件可安装/启用/加载组件 |
| `security.backup_encryption` | `optional` | `optional`（带密码才加密）/ `required`（无密码导出 400 `password_required`）/ `off`（带密码导出 400 `encryption_disabled`） |
| `security.protect_sensitive_files` | `true` | 拒绝经工作区文件 API 读取敏感文件（`.env`、密钥等） |
| `security.cors_origins` | `[]` | 仅 `allow_remote` 时附加允许的跨源来源 |
| `mcp_servers[]` | `[]` | MCP 服务器：`name` + `command`/`args`/`env`（stdio）或 `url`/`headers`（HTTP） |
| `hooks[]` | `[]` | Hooks：`id` / `event` / `condition` / `type` / `command` / `message` / `url` / `method` / `headers` / `body` / `reject` / `once` / `async` / `on_error` / `timeout` |
| `bots.enabled` | `true` | IM 机器人总开关；仍受各渠道 `enabled` 约束 |
| `bots.default_project` | 空 | 渠道未指定 `project` 时使用的默认工作区 |
| `bots.channels[]` | `[]` | 渠道：`name`（唯一）/ `type`（`generic`/`feishu`/`lark`/`wecom`/`onebot`）/ `enabled` / `webhook_url` / `token` / `allow_from` / `project`；OneBot 出站用 `api_url`；官方安全字段见上例与 [docs/security.md](docs/security.md) §4 |

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | 对应协议供应商的默认 API Key（`api_key_env` 可覆盖） |
| `MEWCODE_CREDENTIAL_BACKEND` | 凭据存储后端：`auto`（默认）/ `dpapi` / `keychain` / `secret-service` / `file`；也可用 `-Dmewcode.credential.backend=...` 指定 |
| `MEWCODE_OBSERVABILITY` | 可观测性总开关（默认开启；`0` / `false` / `off` / `no` 关闭，指标与 span 记录变为空操作） |
| `MEWCODE_OTLP_ENDPOINT` | OTLP/HTTP 基础端点（如 `http://localhost:4318`）；**设置后才会外发**指标与 span，不设置则完全本地 |
| `MEWCODE_OTEL_SERVICE_NAME` | OTLP `service.name` 资源属性（默认 `mewcode`） |
| `MEWCODE_OBSERVABILITY_SAMPLE_RATE` | trace 采样率 `[0, 1]`（默认 `1.0`） |
| `MEWCODE_OBSERVABILITY_SPAN_CAPACITY` | 最近 span 环形缓冲容量（默认 `1000`，范围 1–100000） |
| `MEWCODE_CONFIG` | 指定配置文件路径 |
| `MEWCODE_HOME` | 覆盖桌面端/运行时的 home（配置与用户级数据所在目录） |
| `MEWCODE_USER_DATA` | 覆盖桌面端 userData 目录（日志、更新缓存、临时文件等） |
| `MEWCODE_AUDIT_LOG` | 覆盖审计日志路径（默认 `~/.mewcode/audit.log`，`0600`） |
| `MEWCODE_BOT_RATE_LIMIT` | 机器人入站限流阈值（次/分钟，默认 60；正整数；`0` 关闭） |
| `MEWCODE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | 未在配置中启用 `proxy` 时的代理回退 |
| `MEWCODE_NO_PROXY` / `NO_PROXY` | 代理绕过列表（`MEWCODE_NO_PROXY` 优先） |
| `MEWCODE_JAVA` | 指定运行/构建使用的 JDK（`dev.ps1` 优先识别） |
| `MEWCODE_UPDATE_AUTOCHECK` / `MEWCODE_UPDATE_CHECK_DELAY_MS` | 关闭自动更新检查 / 调整检查延迟（桌面端） |
| `MEWCODE_UPDATE_FEED` / `MEWCODE_UPDATE_CACHE_DIR` | 覆盖更新源 / 更新缓存目录（桌面端） |
| `WIN_CSC_LINK` / `CSC_KEY_PASSWORD` | 发布构建时启用 Windows 代码签名（可选；未设置则跳过签名） |

> 另有 `MEWCODE_ALLOW_MULTI=1`（允许桌面端多实例）与 `MEWCODE_SANDBOX=1`（桌面端强制启用沙箱环境）等桌面端运行开关。配置中的 `api_key_env` 指向的环境变量在启动/热重载时读取；可观测性环境变量在 `--remote` 服务启动时解析一次。

### 配置热重载

- 桌面端设置页保存会写入 `config.yaml` 并调用 `POST /config/reload`，同时刷新界面内配置快照，不关闭弹窗、不刷新页面；写入后尝试将配置文件权限收紧为 `0600`。
- `POST /config/reload` 重新读取启动时使用的配置文件，校验通过后一次性应用可热重载项：供应商/模型、MCP 服务、Hooks、沙箱、附件配额、智能体三开关与递归深度、代理、机器人等；失败时保留旧配置并返回错误；成功后写审计事件 `config.reload`。
- TUI 直接编辑配置文件后需重启进程生效；Web 模式下可在设置里点「重新加载配置」触发重载（纯浏览器模式后端不写配置文件，模型服务等配置请直接编辑 `config.yaml`）。
- 监听端口、TLS 证书、数据目录等启动期参数修改后仍需重启。

---

## 命令行

```text
mewcode [options] [configPath]

  -p "prompt"               单次非交互执行，输出结果后退出
  --output-format <fmt>     text | stream-json（配合 -p；stream-json 每行输出一个事件）
  --remote[=addr]           启动远程服务（Web + API + SSE/WS + 终端），默认 127.0.0.1:18888
  --allow-remote            仅 --remote：显式允许绑定非回环地址（如 0.0.0.0:18888）
  --tls-cert <pem>          仅 --remote：TLS 证书（PEM）；必须与 --tls-key 成对提供
  --tls-key <pem>           仅 --remote：TLS 私钥（PEM）；启用后服务为 HTTPS/WSS
  --teammate                队友进程入口（由主代理/协调者拉起，非手动使用）
  [configPath]              指定配置文件路径（等价于 MEWCODE_CONFIG）
```

- **TUI**：无参数运行（或 `.\dev.ps1`）。键位、斜杠命令、权限模式与限制详见 [docs/tui.md](docs/tui.md)。
- **`-p` 打印模式**：一次性执行，适合脚本/CI；`stream-json` 便于程序解析工具调用与结果事件。
- **`--remote`**：启动后终端打印 `Remote UI: http://127.0.0.1:<port>/?token=<token>` 与 Bearer 令牌；Web 端与桌面端均通过该令牌访问 REST / SSE / WebSocket。
  - 默认只监听 `127.0.0.1`；端口被占用或指定地址用 `--remote=127.0.0.1:9000` / `--remote=0.0.0.0:9000`。
  - 绑定非回环地址（`0.0.0.0`、局域网 IP、主机名、`::` 等）**必须**同时传 `--allow-remote`，否则拒绝启动并非零退出。仅在你确实需要跨机访问时使用；**请同时启用 TLS**。
- **TLS**：

```bash
# 本机自用：保持默认回环即可
java -jar build/libs/mewcode.jar --remote

# 跨机访问：显式允许 + TLS（证书需 PEM）
java -jar build/libs/mewcode.jar --remote=0.0.0.0:18888 --allow-remote \
  --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem
```

  `--tls-cert` 与 `--tls-key` 必须成对且可读；否则启动失败。启用后访问地址与令牌入口变为 `https://`。安全语义、审计与限流见 [docs/security.md](docs/security.md)。
- **`--teammate`**：内部入口（`--teammate --team-name <t> --agent-name <n>`），由协调者模式拉起，不需要手动调用。
- 没有 `--help` / `--version`；参数与配置错误会打印 `Configuration error: ...` 并退出非零。

---

## 安全与隐私

**本地优先**是默认设计：无遥测、无统计、不主动上传；会话、附件、文件历史、日志与密钥留在本机。只有这些网络访问，均由你显式配置或触发：模型提供商 `base_url`、MCP 服务、Hooks HTTP、技能安装（GitHub / skills.sh）、桌面端更新检查（GitHub Releases）、IM 机器人渠道 Webhook、启用代理时的转发（Electron 更新器与机器人出站不走应用 `proxy`），以及显式配置 `MEWCODE_OTLP_ENDPOINT` 时的 OTLP 指标/trace 导出。

v0.4.0 起，安全默认值包括：

- **入口收敛**：`--remote` 只监听回环；非回环必须 `--allow-remote`；可选 TLS。
- **鉴权与响应加固**：随机高熵 Bearer 令牌（常量时间比较）、`Origin`/`Host` 校验、全响应安全头与严格 CSP。
- **审计**：默认常开写 `~/.mewcode/audit.log`（`0600`，JSONL 条目 `{ts,event,actor,ip,detail}`，不记密钥/密码），`GET /audit` 可查。
- **机器人**：`/bots/events/*` 限流（60 次/分钟/IP+渠道，429 + `Retry-After`）；共享 token fail-closed；飞书/企业微信/OneBot 官方验签与解密。
- **安全配置段**：`security:` 统一管理监听/远程开关、TLS、审计、API 限流、插件白名单、备份加密策略与敏感文件保护（见 [docs/security.md](docs/security.md) §2.6）。
- **插件**：安装必须 `trusted=true`（每次确认，不可绕过），可叠加 `security.plugin_trust` 白名单；插件可执行任意命令/进程，**只安装可信来源**。
- **备份**：可选密码加密（`.mewbackup`：PBKDF2-HMAC-SHA256 210000 + AES-256-GCM）；导入前自动快照（无密码 `pre-import-*.zip`，带密码 `pre-import-*.mewbackup` 加密）；`?includeConfig=false` 可让完整备份不含配置，`?settingsOnly=true` 只含配置。
- **配置**：`api_key_env` 推荐；`config.yaml` 保存/加载后收紧为 `0600`（POSIX）。
- **动作可控**：权限模式 + 审批/白名单 + Hooks 拦截；Linux/macOS 可选 OS 沙箱（文件系统 / 网络隔离）；Windows 可选 Job Object 沙箱（资源 / 生命周期隔离，**无文件系统 / 网络隔离**，`auto_allow` 不生效、仍按常规审批）。
- **供应链**：CI 门禁、自动发布与产物校验、`SHA256SUMS`、CycloneDX SBOM（`scripts/sbom.mjs`）、依赖审计；安装包未签名（诚实提示）。

v0.5.0 起，新增：

- **凭据存储**：API Key 默认写入系统凭据存储（Windows DPAPI / macOS Keychain / Linux Secret Service），回退 `~/.mewcode/credentials.enc`（AES-256-GCM）+ `credentials.key`（`0600`）；`config.yaml` 只保留 `api_key_stored` 标记；`/credentials` 只返回元数据，审计 `credential.set` / `credential.delete` 不含密钥。
- **Windows 沙箱**：Job Object 限制进程数、作业内存与 CPU 时间，并在父进程退出 / 取消 / 超时后清理整个作业；**不提供文件系统与网络隔离**，`auto_allow` 在 Windows 不生效（命令仍按审批执行）。
- **可观测性**：`GET /metrics`、`GET /traces`、`GET /diagnostics/crash` 与设置页「性能与观测」面板全部只读本机数据；默认无外发，仅显式设置 `MEWCODE_OTLP_ENDPOINT` 时才向该端点导出；`MEWCODE_OBSERVABILITY=0` 可整体关闭。

**未覆盖/务必了解**：凭据存储的边界——macOS 通过 `security` CLI 写入时 `-w <secret>` 会短暂出现在进程命令行；系统钥匙串 / `secret-tool` 不可用时回退到加密文件（密钥文件与数据文件同为当前用户可读，不防同用户恶意进程）；旧配置中的明文 `api_key` 仍兼容且不会自动迁移。安装包未签名，macOS 无自动更新；Windows 沙箱仅资源与生命周期隔离（无文件系统 / 网络隔离，`auto_allow` 不生效），Linux/macOS 沙箱非强隔离；审计不防篡改（10 MiB 轮转一份 `audit.log.1`）；限流为单进程内存级；可观测性数据为进程内内存 + 本地 `crash.log`，OTLP 外发内容（路由、工具名、耗时、状态码等）由你配置的端点接收；插件无签名/市场；机器人仅文本、无持久队列/重试、出站不走应用代理；更新器用系统代理；本地服务无用户体系（令牌=全部权限），不要共享令牌或把 `--remote` 裸暴公网。

- 用户向完整安全指南（命令、示例、算法口径、错误码、清单）：[`docs/security.md`](docs/security.md)
- 漏洞报告与安全模型、支持版本、范围外项：[`SECURITY.md`](SECURITY.md)（请通过 [GitHub Security Advisories](https://github.com/naxietian/Mewcode-ev-/security/advisories/new) 私下报告，**不要**公开开 Issue）
- 机器人官方验签/解密字段与示例：[`docs/02-protocol/bots-webhook-verification.md`](docs/02-protocol/bots-webhook-verification.md)

### 数据与隐私

| 数据 | 位置 |
| --- | --- |
| 用户配置 | `~/.mewcode/config.yaml`（`0600`；或按上文查找顺序命中的工作区配置） |
| 凭据存储 | Windows：`~/.mewcode/credentials.dpapi`（DPAPI）；macOS：登录钥匙串（service `com.mewcode.credentials`，account 为 provider name）；Linux：Secret Service（`secret-tool`，属性 `service=com.mewcode.credentials`）；回退：`~/.mewcode/credentials.enc`（AES-256-GCM）+ `~/.mewcode/credentials.key`（`0600`）；`~/.mewcode/credentials.index` 仅记录已存 provider 列表 |
| 审计日志 | `~/.mewcode/audit.log`（`0600`，可用 `MEWCODE_AUDIT_LOG` 覆盖；不写工作区） |
| 可观测性数据 | 指标与最近 span 仅保存在进程内存（默认 1000 条，重启清空）；崩溃日志 `<cwd>/.mewcode/crash.log`（`/diagnostics/crash` 读取最近记录）；仅当配置 `MEWCODE_OTLP_ENDPOINT` 时向该端点导出 |
| 工作区索引缓存 | `~/.mewcode/cache/index-<工作区哈希>.json`（Glob/Grep 复用，删除后自动重建） |
| 用户级扩展数据 | `~/.mewcode/` 下的 `memory/`、`skills/`、`commands/`、`agents/`、`permissions.yaml`、`prompt_history.jsonl`、`backups/`、`plugins/` 等 |
| 工作区数据 | `<工作区>/.mewcode/`：`sessions/`（会话 JSONL 与工具结果）、`attachments/`（附件字节）、`file-history/`（检查点与回滚快照）、`memory/`、`skills/`、`commands/`、`agents/`、`plans/`、`tasks/`、`teams/`、`worktrees/`、`permissions.yaml`、`permissions.local.yaml` 等 |
| 桌面端运行数据 | `%LOCALAPPDATA%\mewcode-desktop`（`logs/`、`update-cache/`、`tmp/` 等）；可用 `MEWCODE_USER_DATA` 覆盖 |
| 桌面端 home | 按 `MEWCODE_HOME` → 用户目录 → `%LOCALAPPDATA%\mewcode-home` → exe 旁 `data\` → 临时目录回退；配置为 `<home>/.mewcode/config.yaml` |
| 插件包 | `~/.mewcode/plugins/<name>/`；启用状态在 `~/.mewcode/plugins/registry.json`；不包含在备份包中 |
| 备份包 | 导出时由你保存/下载的 zip 或 `.mewbackup`；含配置（及 API Key）时请按敏感文件保管 |

> 工作区的 `.mewcode/` 建议加入项目 `.gitignore`；会话、附件、检查点与计划文件默认都在其中。对话、会话历史、文件历史、附件与日志全部留在本机，删除对应目录即彻底清除；附件字节保存在 `.mewcode/attachments/`（不写入会话 JSONL，只存引用与哈希）。API Key 不写入日志；v0.5.0 起新保存的密钥默认不写入 `config.yaml`，完整备份默认不含 Key；**旧配置中的明文 `api_key` 仍会随 `includeConfig` 进入备份**（加密导出时受密码保护）。对话、会话、附件不会被上传，除非你配置的模型/机器人/MCP/OTLP 等目标收到相应内容。

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 架构：组件图/请求流（Mermaid）、模块地图（含凭据存储、沙箱驱动、可观测性、工作区索引）、事件/SSE/WS、权限与沙箱、配置热重载、数据目录、安全边界、扩展点 |
| [docs/tui.md](docs/tui.md) | TUI 使用手册（基于源码核对）：启动、参数、键位、13 个内置命令、自定义命令、权限与计划模式、与 Web/桌面差异、故障排查 |
| [docs/security.md](docs/security.md) | 用户向安全指南：回环/令牌、`--allow-remote`/TLS、审计、限流、安全头、插件信任、Hooks/MCP 风险、机器人验签、加密备份、**凭据存储**、`api_key_env`、`0600`、**Windows 沙箱与可观测性数据面**、SBOM、未覆盖范围 |
| [SECURITY.md](SECURITY.md) | 漏洞报告（GitHub Security Advisories）、支持版本、安全模型与默认防线、范围外项 |
| [CHANGELOG.md](CHANGELOG.md) | 版本历史（Keep a Changelog；v0.1.0 → v0.5.0） |
| [docs/testing.md](docs/testing.md) | 测试分层与运行：JUnit、Vitest/覆盖率基线、Electron E2E、性能基准、模型契约测试、SBOM、质量门禁 `qa.mjs` |
| [docs/release-process.md](docs/release-process.md) | 发布流程：版本号、tag、CI 自动发布、产物校验、回滚、hotfix、签名现状 |
| [docs/02-protocol/transport.md](docs/02-protocol/transport.md) | HTTP / SSE / WebSocket 传输契约与端点清单（v1.16） |
| [docs/02-protocol/events.md](docs/02-protocol/events.md) | 事件契约：类型、字段、回放与兼容规则（v1.15） |
| [docs/02-protocol/bots-webhook-verification.md](docs/02-protocol/bots-webhook-verification.md) | 机器人官方验签/解密：字段、算法、示例、错误码 |
| [docs/releases/](docs/releases/) | 各版本发布说明（v0.1.8 起；v0.5.0 见 `v0.5.0.md`） |
| [docs/01-architecture.md](docs/01-architecture.md) | 早期四方边界与不变量（v1.0，历史参考） |
| [docs/04-tui-manual.md](docs/04-tui-manual.md) | 旧版 TUI 手册（v0.3.x 快照；新文档见 `docs/tui.md`） |
| [docs/03-frontend/](docs/03-frontend/) | 前端设计、验收资料、截图（`screenshots/`）与历史提案（已归档） |
| [docs/00-progress.md](docs/00-progress.md) | 开发进度、里程碑与验证记录（含 v0.4.0、v0.5.0） |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献指南：环境、构建、测试、代码风格、PR 流程、提交信息、许可证 |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | 行为准则（Contributor Covenant 2.1） |
| [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/) · [PR 模板](.github/PULL_REQUEST_TEMPLATE.md) | Issue 表单（Bug / 功能 / 配置）与 PR 模板 |

---

## 架构概览

```mermaid
flowchart LR
    subgraph Clients["外壳（共用同一内核）"]
        TUI["TUI<br/>JLine + TEA"]
        WEB["Web 前端<br/>React 19 + Mantine"]
        DESK["Electron 桌面<br/>内嵌 JRE + 子进程管理"]
        BOT["IM 机器人<br/>飞书 / 企业微信 / OneBot / Webhook"]
    end

    subgraph Remote["远程服务层（--remote）"]
        RS["RemoteServer<br/>Javalin：REST + SSE + WS + 终端 WS"]
        SEC["安全组件<br/>Bearer · Origin · 安全头/CSP · 审计 · 限流 · TLS"]
        CRED["CredentialStore<br/>DPAPI · Keychain · Secret Service · AES-GCM 回退"]
        OBS["可观测性<br/>Metrics · Tracer · OTLP 导出"]
        BOTM["BotManager / BotSecurity<br/>验签 · 解密 · 渠道"]
    end

    subgraph Core["Java 21 内核"]
        AG["Agent 循环<br/>流式执行"]
        TOOLS["工具集<br/>文件 / Bash / MCP / Skills / 子智能体"]
        PERM["权限与审批<br/>+ 沙箱 + Hooks"]
        CFG["配置 / 会话 / 记忆 / 压缩"]
        LLM["LLM 客户端<br/>Anthropic / OpenAI / Compat"]
    end

    TUI --> AG
    WEB --> RS
    DESK --> WEB
    DESK --> RS
    BOT --> BOTM
    BOTM --> RS
    RS --> SEC
    RS --> CRED
    RS --> OBS
    RS --> AG
    RS --> CFG
    CFG --> CRED
    AG --> LLM
    AG --> TOOLS --> PERM
    AG --> CFG
```

- 一句话模块：**`remote/`** 负责协议与入口安全；**`agent/`** 是 Agent 循环；**`tool/` + `permission/` + `sandbox/` + `hook/`** 决定"能做什么"（`sandbox/` 含 Windows Job Object 实现，`tool/impl/WorkspaceIndex` 负责大仓库索引）；**`llm/`** 适配三家协议；**`session/` + `memory/` + `compact/` + `prompt/`** 管理上下文与持久化；**`subagent/` + `teams/`** 负责多智能体；**`plugin/` + `skill/` + `command/` + `mcp/`** 是可扩展面；**`bot/`、`backup/`、`security/`** 分别对应机器人、备份与审计/限流/TLS/**凭据存储**；**`obs/`** 是指标、trace 与 OTLP 导出；**`tui/`** 是终端外壳；`frontend/` 与 `desktop/` 是 Web/桌面外壳。
- 详细组件图、一次请求的时序、会话事件/SSE/WS、配置热重载、数据目录与安全边界见 [`docs/architecture.md`](docs/architecture.md)。

---

## 开发指南

### 环境与构建

- **JDK 21+**、**Node.js 20+**、Git。
- 构建顺序：`frontend`（`npm run build` 生成 `frontend/dist`，打包进 jar 的 `web/`）→ `gradlew shadowJar`（生成 `build/libs/mewcode.jar`）→ 桌面端 `npm run dist`（jlink 运行时 + `electron-builder`）。
- 统一质量门禁：`node scripts/qa.mjs`（后端测试 + 前端测试/覆盖率 + 桌面测试/类型检查 + 构建）。

```powershell
# 统一门禁
node scripts/qa.mjs

# 分项
.\gradlew.bat test              # 后端测试（JUnit 5）
cd frontend; npm test           # 前端测试（Vitest）
cd frontend; npm run test:coverage
cd desktop; npm test            # 桌面测试
cd desktop; npm run typecheck

# 可选的真实验证
node scripts/e2e/drag-e2e.mjs        # Electron + CDP 拖拽 E2E（依赖显示环境）
node scripts/contract/llm-contract.mjs   # 真实模型契约测试（需自备 provider key 手动运行；缺环境变量自动 SKIP；本地以 mock OpenAI-compat 验证全链路）
node scripts/sbom.mjs                    # 生成 CycloneDX SBOM
```

- `.\dev.ps1 -Test` 运行测试；`-BuildOnly` 只构建；`-SkipBuild` 跳过构建直接启动。
- 端到端与验收脚本位于 `scripts/`（`e2e/`、`perf/`、`contract/`、`accept-*`、`smoke-terminal` 等）与 `desktop/scripts/`；部分脚本依赖真实桌面会话或 mock 模型，详见 [`docs/testing.md`](docs/testing.md)。
- 终端功能依赖 ConPTY，无控制台的受限环境会自动跳过相关测试（如 `TerminalSmokeTest`）。

### 目录结构

```text
src/main/java/com/mewcode/
  MewCode.java   入口：参数解析与 TUI / -p / --remote / --teammate 分派
  agent/         Agent 主循环、流式执行与事件
  tool/          工具注册表与内置工具（impl/，含 WorkspaceIndex 工作区索引）
  permission/    权限裁决、模式与规则文件
  sandbox/       沙箱与命令执行约束（bwrap / seatbelt / Windows Job Object）
  llm/           模型客户端（Anthropic / OpenAI / openai-compat）与推理等级
  remote/        Javalin 服务、SSE/WS、静态资源、文件/备份/配置等接口
  remote/protocol/  令牌、Origin、事件编码/缓冲/序列、SSE 下沉
  security/      审计日志、机器人限流、TLS 载入、凭据存储（CredentialStore）
  obs/           可观测性：指标（Metrics）、trace（Tracer）与 OTLP 导出（OtlpExporter）
  bot/           IM 机器人渠道、BotManager、官方验签/解密
  plugin/        插件包管理；backup/ 备份与加密
  tui/           JLine TUI（tea 运行时与 dialog）
  subagent/ teams/ worktree/ skill/ mcp/ hook/ memory/ command/
  compact/       上下文压缩
  session/ history/ filehistory/ plan/ todo/ task/ teams/
  config/        配置加载、校验、NetworkProxy、AppConfig
frontend/        React 19 + Vite + Mantine + CodeMirror + xterm 的 Web 界面
desktop/         Electron 壳：进程管理、窗口、配置持久化、打包与更新
docs/            架构、协议、TUI 手册、安全、测试、发布说明与验收记录
scripts/         qa / release / verify-release / sbom / e2e / perf / contract 等脚本
.github/workflows/  ci.yml（CI 门禁）与 release.yml（自动发布）
```

### 贡献

环境要求、代码风格、提交信息、PR 流程与许可证说明见 [`CONTRIBUTING.md`](CONTRIBUTING.md)；参与即表示遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。Bug 与功能建议请使用 [Issue 模板](.github/ISSUE_TEMPLATE/)；安全漏洞请走私密渠道（[`SECURITY.md`](SECURITY.md)）。

---

## 发布流程

完整步骤、回滚与 hotfix 处理见 [`docs/release-process.md`](docs/release-process.md)。要点：

1. 版本号与 `docs/releases/<tag>.md` 准备就绪（v0.4.0 起由 `scripts/release.mjs` 辅助校验/递增与构建）。
2. 打 tag 并推送（`git tag vX.Y.Z && git push origin vX.Y.Z`），或在 Actions 手动触发 `Release` 工作流。
3. `Release` 在 `windows-latest` / `macos-latest` / `ubuntu-latest` 上构建：前端 → shadowJar → 后端测试 → 桌面端打包 → 产物/校验和 → 校验 `verify-release`；测试门禁不通过则不发布。
4. 工作流直接发布正式 Release（`draft: false`），附带 `docs/releases/<tag>.md` 作为发布说明；自动更新读取已发布 Release。
5. 签名：设置 `WIN_CSC_LINK` 与 `CSC_KEY_PASSWORD` 时 Windows 构建调用 `signtool`，未设置则跳过（不阻断构建）；macOS 当前未签名/未公证。
6. 本地构建用 `scripts/release.mjs`（`--dry-run` 预演）或 `desktop/npm run dist`；正式产物以 CI 为准。

---

## 已知限制

- **安装包未签名**：Windows 首次运行有 SmartScreen 提示；macOS 未签名/未公证，自动更新在 macOS 不可用（需手动安装新版本）。macOS / Linux 属于发布矩阵中的次级验证平台，Windows 是主要验证平台。
- **凭据存储有边界**：已接入系统钥匙串 / DPAPI / Secret Service，并支持 AES-256-GCM 加密文件回退；但 macOS 通过 `security` CLI 写入时 `-w <secret>` 会短暂出现在进程参数中，`security` / `secret-tool` 不可用时回退加密文件（密钥文件 `0600`，仅当前用户可读），均不防同用户恶意进程；旧配置中的明文 `api_key` 仍兼容且不会自动迁移。
- **Windows 沙箱仅资源 / 生命周期隔离**：Job Object（`driver=job-object`）限制进程数（默认 64）、作业提交内存（默认 4096 MB）与可选 CPU 时间（默认不限，由命令超时兜底），并在父进程退出 / 取消 / 超时后终止整个作业；**不提供文件系统写入隔离与网络隔离**（`filesystemRestricted` / `networkRestricted` 恒为 `false`），`sandbox.auto_allow` 在 Windows 不生效，命令仍按审批流程执行；未采用 AppContainer。Linux/macOS 沙箱依赖 `bwrap` / `sandbox-exec` 且非强隔离。
- **可观测性数据在内存与本地日志中**：指标与最近 span（默认 1000 条）保存在进程内存，重启即清空；`/diagnostics/crash` 只解析 `.mewcode/crash.log`；OTLP 导出仅在显式配置 `MEWCODE_OTLP_ENDPOINT` 时启用且为尽力而为（失败只记日志、不阻塞请求），导出内容可能包含路由、工具名、耗时、状态码等，请自行评估接收端隐私；`MEWCODE_OBSERVABILITY=0` 可整体关闭。
- **工作区索引为进程内缓存**：按工作区哈希缓存到 `~/.mewcode/cache/`，按 mtime/size 增量刷新并周期校验；同一秒内被外部改写且大小不变的文件可能短暂命中旧条目；`.git`、`node_modules` 等目录与二进制/超大文件不参与 Grep；索引不跨进程共享。
- **TUI 不支持图片/文件附件与设置/插件/机器人/备份界面**：附件与设置页只在 Web 与桌面端提供；TUI 需要真实控制台（tty）；终端面板、待办面板也在 Web/桌面端。详见 [`docs/tui.md`](docs/tui.md)。
- **多语言仅覆盖核心交互**：欢迎页、输入框、审批/提问卡片、横幅、状态栏与语言选择器已支持中/英；设置页其余分区、侧栏与部分辅助面板仍以中文为主。
- **插件包为本地管理**：支持目录/zip 安装、启停、卸载；**暂无插件市场、依赖解析、签名校验与自动更新**；每次安装需信任确认（`trusted=true`）；`security.plugin_trust` 名单外安装/启用返回 `403 plugin_untrusted`（卸载不受限）；插件 Hooks 可执行任意命令、MCP 可启动任意进程，只安装可信来源；插件不随备份导出；安装/启停/卸载后需重载配置或重启生效。
- **IM 机器人仅支持文本**：不支持图片/文件/卡片按钮等富媒体；覆盖通用 Webhook、飞书、企业微信与 OneBot 的基础消息回调，不保证各平台全部事件类型；同一渠道消息串行处理，**无持久队列与失败重试**；出站 Webhook 不走应用 `proxy` 配置；**未配置官方安全字段时仅共享 token 校验**；交互审批在机器人路径自动拒绝；公网回调请配置官方验签/解密与 TLS/反向代理。
- **自动更新使用系统代理**：Electron 更新器不读取应用内 `proxy` 配置；自动更新只检查并提示，下载与安装需手动确认；修改代理后已有连接可能需下一条请求或重启才完全生效。
- **应用代理仅支持 HTTP**：`enabled` / `host` / `port` / `no_proxy`，不支持代理认证（用户名/密码），不支持 SOCKS/HTTPS 代理类型。
- **模型回答质量与排版依赖模型本身**；上下文窗口按模型名推断可能滞后于厂商更新，可用 `context_window` 显式覆盖。
- **备份包大小受限**：导出/导入上限 128 MiB；包含附件与配置时请自行妥善保管（旧配置含明文 `api_key` 时 Key 也会随 `includeConfig` 进入备份，加密导出可降低风险；v0.5.0 起新保存的密钥默认不写入 `config.yaml`）；导入后需重载/重启生效；插件目录不在备份白名单内；忘记加密密码无法恢复。
- **审计日志为本地 JSONL**：不防篡改、不远程上报；单文件 10 MiB 轮转到 `audit.log.1`（只保留一份，`GET /audit` 只读当前 `audit.log`）；`GET /audit` 需 Bearer 令牌；限流为单进程内存级，机器人 webhook 默认限流 60 次/60 秒，非机器人 API 限流默认关闭（`security.rate_limit_requests` 开启）。
- **终端功能依赖桌面会话**：无控制台的受限环境建不了 ConPTY（`TerminalSmokeTest` 会自动跳过）。
- **部分安全软件拦截 `%TEMP%` 写入**：已通过 `-Djava.io.tmpdir=<userData>\tmp` 规避；免安装版请使用 `启动-mewcode.cmd`。
- **纯浏览器 Web 模式不能通过设置页写入 `config.yaml`**：模型服务等配置需直接编辑配置文件（桌面端保存会自动落盘并热重载）。
- **本地服务无用户体系**：令牌=全部权限；不要共享令牌，不要把 `--remote` 直接暴露公网而不加 TLS/访问控制；不提供令牌轮换/吊销 API（更换令牌 = 重启远程服务，并重新打开带新令牌的 URL）。

---

## 贡献

欢迎任何形式的贡献：Bug 报告、功能建议、文档修正、测试补充、代码 PR。

- 先读 [`CONTRIBUTING.md`](CONTRIBUTING.md)：环境要求、构建/测试命令、代码风格、提交信息、PR 流程、DCO/CLA 现状（当前不要求签署，MIT 许可）。
- 参与即表示同意遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)（Contributor Covenant 2.1）。
- Issue：使用 [Bug 报告](.github/ISSUE_TEMPLATE/bug_report.yml) / [功能请求](.github/ISSUE_TEMPLATE/feature_request.yml) 模板；提交前请脱敏日志与配置，并先看「已知限制」。
- PR：请填写 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)，附验证命令与结果、UI 截图（如有）与安全/兼容性检查。
- 安全漏洞：**不要**公开开 Issue，请通过 [GitHub Security Advisories](https://github.com/naxietian/Mewcode-ev-/security/advisories/new) 私密报告（见 [`SECURITY.md`](SECURITY.md)）。
- 维护者：[@naxietian](https://github.com/naxietian)（单人维护，所有变更与发布由其复核）。

---

## 许可证

[MIT](LICENSE) © 2026 naxietian

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=naxietian/Mewcode-ev-&type=Date)](https://star-history.com/#naxietian/Mewcode-ev-&Date)

> 图表由第三方 [star-history.com](https://star-history.com) 根据仓库公开的 Star 数据生成；仅在仓库为公开仓库时可见。
