# mewcode

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Java](https://img.shields.io/badge/Java-21-orange.svg)](https://adoptium.net/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey.svg)](#快速开始)

用 **Java 21** 从零实现的 AI 编码助手：终端 TUI、浏览器 Web 界面、Windows 桌面应用三种形态共用同一套内核（Agent 循环、工具调用、权限与沙箱、上下文压缩、子代理、技能、MCP）。

和「套壳聊天框」的区别在于，shell / 文件编辑 / 搜索这些动作都由内核里的工具完成，模型只负责决策；每一步是否放行由权限层决定，而不是靠用户盯着屏幕。

## 三种形态

| 形态 | 入口 | 说明 |
| --- | --- | --- |
| 终端 TUI | `java -jar mewcode.jar` | JLine raw mode + mordant Markdown 渲染，纯终端可用 |
| Web 界面 | `java -jar mewcode.jar --remote` | 内置 Javalin 服务监听 `:18888`，浏览器打开 `http://127.0.0.1:18888` |
| 桌面应用 | `mewcode-<版本>-setup.exe` | Electron 壳 + 内置 jlink 精简 JRE + 同一个 fat jar，双击即用、无需装 Java |

## 功能

- **工具集**：`ReadFile` / `WriteFile` / `EditFile` / `Glob` / `Grep` / `Bash` / `TodoWrite` / `AskUser` / `ToolSearch` / `EnterWorktree` / `ExitWorktree` / `ExitPlanMode` / `InstallSkill` / `LoadSkill` / `McpCall`
- **权限层**：按工具类别（读 / 写 / 命令）裁决，四种模式——`DEFAULT`（读放行，写与命令询问）、`ACCEPT_EDITS`（写也放行，命令仍询问）、`PLAN`（按 DEFAULT 裁决且不落盘）、`BYPASS`（全部放行）
- **沙箱**：命令执行的超时、输出上限、网络开关与临时目录隔离
- **计划模式**：`/plan` 先出方案再落盘，退出计划模式前不写文件
- **Git worktree 隔离**：长任务在独立 worktree 里跑，`EnterWorktree` / `ExitWorktree` 进出
- **子代理与团队**：`--teammate` 队友进程（tmux / iTerm 分屏拉起），主代理分派、回收结果
- **技能系统**：从 `skills.sh` / GitHub 仓库 / `SKILL.md` 安装或加载任务专用指令
- **MCP 客户端**：接任意 Model Context Protocol 服务，工具动态并入工具表
- **hooks、记忆、会话历史、文件历史**：可回放、可回溯、可撤销的编辑轨迹
- **上下文压缩**：接近窗口上限时按重要性折叠历史，压缩结果可检索、可还原
- **斜杠命令**：内置命令 + `.mewcode/commands/*.md` 自定义命令（文件名即命令名，子目录用 `:` 连接，如 `git:log`）
- **模型服务与预设**：内置 9 家厂商预设（DeepSeek、OpenCode、智谱、LongCat、基元律动、Kimi、MiniMax、MiMo、通义千问，内置各厂商模型清单与默认模型）和自定义供应商（`openai-compat` / `openai` / `anthropic`）；支持填 API Key 或只填环境变量名；预设列表支持「拉取模型」按当前 Base URL/API Key 从厂商 `/models` 动态刷新并合并去重（已选/已有模型不丢），保存后热重载，无需重启；未配置时进入欢迎页，不阻塞启动
- **推理等级（DeepSeek 优先）**：类似 DSH 的「推理等级」——设置 → 模型服务 → 高级可为每个供应商配置默认等级（默认不发送 / Low / Medium / High）；输入框模型菜单里可临时切换（默认/Low/Medium/High，当前项高亮，非默认时模型按钮显示「推理 High」徽标）。`openai-compat`（DeepSeek 官方等）发送 `reasoning_effort`，Responses/Anthropic 映射为对应 effort；默认不发送该字段；切换写配置并热生效、不打断会话（`POST /model/reasoning`，见 `docs/02-protocol/transport.md` §5.13）
- **图片与文件附件**：输入框可粘贴/选择图片（缩略图预览、点击看大图）和任意文件（复制进工作区 `.mewcode/attachments/`，模型按需用文件工具读取）；图片/文件随会话 JSONL 持久化，历史回放一致；工作区/单会话附件配额与孤儿附件清理 API（`POST /attachments/cleanup`）
- **会话操作**：消息编辑、重新生成、检查点回滚与撤销回滚（回滚前快照，可一键恢复对话与文件）；消息分叉（从任意用户消息分出独立会话，保留前缀对话/待办/文件历史，源会话不受影响）；`/` 命令补全、`@` 引用工作区文件
- **文件预览与编辑**：右侧面板「文件」页签与用户消息里的文件卡片可点开内置查看器：文本带行号、图片可缩放、二进制给出提示；文本文件可编辑保存（`baseHash` 冲突保护，保存前校验磁盘是否被改动，冲突时提示重载），附件只读；文件读取/写入走 `GET /files/read`、`POST /files/write`，不写会话记录与文件历史
- **运行中引导（Guide）**：执行期间可开启队列条“引导模式”，把纯文本消息直接插入当前任务，在工具批次/回合结束后的步骤边界注入为普通用户消息并继续执行（不进待发送队列、不产生并行流；带图片/文件或空闲竞态自动降级为普通排队）
- **高级设置（设置 → 高级设置）**：把后端已有能力接成 UI，保存后写配置并热重载——**MCP 服务**（增删改 stdio/HTTP、工具名/条件、连接错误逐项提示）、**Hooks**（`session_start`/`session_end`/`pre_tool_use`/`post_tool_use`，命令或消息、reject/once/async）、**沙箱**（`enabled`/`auto_allow`/`network_enabled`；Linux/macOS 生效，Windows 显示不可用并按常规权限执行）、**默认审批模式**（`default`/`acceptEdits`/`bypassPermissions`）、**附件配额**（工作区 500 MiB / 单会话 200 MiB，可调）
- **智能体三开关与联动（设置 → 智能体）**：子智能体、协调者模式、会话分叉三个开关——关闭子智能体时协调者自动关闭并置灰、fork 失效；协调者开启时 fork 置灰（后端同样按有效值校验，`POST /agents`）。协调者模式下 `Agent` 工具默认走团队协作（`team_name`），关闭 fork 后省略 `subagent_type` 不再走 fork；TUI/PrintMode/Web 行为一致
- **Skills / 自动记忆 / 自定义命令与 Agent（Web 与桌面端）**：`LoadSkill`/`InstallSkill` 工具与 `.mewcode/skills/*/SKILL.md`（含 `mode: fork` 技能）在 Web/桌面端可用，`/skills` 斜杠命令同步注册；`.mewcode/commands/*.md` 启动与热重载自动加载并展开 `$ARGUMENTS`；`.mewcode/agents/*.md` 注入 `Agent` 工具 `subagent_type`；`memory/` 目录提供长期记忆注入、每轮异步召回与回合结束后的自动提取/整理（`/memory` 命令仍可用）
- **界面与效率**：欢迎页示例提示、流式输出跟随与回到最新、长会话虚拟滚动 + 回合大纲、Markdown 表格/标题锚点/代码块折叠复制、字号缩放、会话切换骨架屏与滚动位置记忆；`⌘K`/`Ctrl+K` 全局命令面板（新建/切换会话、设置、主题等）；待发送队列行内编辑与拖拽/键盘重排；工具/思考/审批卡片紧凑化，连续 ≥4 个已完成工具自动折叠为一行汇总（点击展开；运行中的工具单独显示；组内含失败标「部分失败」；右侧步骤/搜索/大纲跳转命中折叠组时自动展开）

## 快速开始

### 一、Windows 桌面版（推荐）

1. 到 [Releases](https://github.com/naxietian/Mewcode-ev-/releases) 下载最新的 `mewcode-<版本>-setup.exe`（免安装版是 `mewcode-<版本>-win-unpacked.zip`）；
2. 双击安装。当前包**未做代码签名**，SmartScreen 会提示「未知发布者」→ 更多信息 → 仍要运行；
3. 首次启动直接进入欢迎页（不需要先填 Key）；点「配置模型服务」或左下角设置 → 「模型服务」，在「推荐预设」里选厂商（DeepSeek / OpenCode / 智谱 / LongCat / 基元律动 / Kimi / MiniMax / MiMo / 通义千问）或加自定义供应商，填 API Key（或 `api_key_env` 环境变量名）保存即可开始对话。

安装版数据在 `%LOCALAPPDATA%\mewcode-desktop`（模型配置写入 `%LOCALAPPDATA%\mewcode-desktop\config.yaml`，也可放 `~/.mewcode/config.yaml` 或项目 `.mewcode/config.yaml`）；免安装版解压后**双击 `启动-mewcode.cmd`**（直接双击 `mewcode.exe` 会因为缺 `--no-sandbox` 在部分机器上闪退）。

### 二、从源码运行（TUI）

需要 **JDK 21+**、**Node.js 20+**。

```powershell
# 1. 前端（产物要打进 jar 的 web/）
cd frontend
npm install
npm run build

# 2. 后端 fat jar
cd ..
.\gradlew.bat shadowJar          # 产物：build\libs\mewcode.jar

# 3. 启动
.\dev.ps1                        # 增量构建并在当前终端启动 TUI
.\dev.ps1 --remote               # 启动 Web 界面
.\dev.ps1 -p "解释一下这个项目"   # 非交互模式
```

> TUI 必须有真实控制台（tty）才能进 raw mode；在 IDEA 的 Run 窗口里启动会退化成 dumb terminal，请用 IDEA 底部 Terminal 或 Windows Terminal 运行 `.\dev.ps1`。

### 三、打桌面安装包

```powershell
cd desktop
npm install
npm run dist          # = tsc 构建 + jlink 运行时 + electron-builder NSIS
```

产物落在 `desktop\release\`。**顺序不能颠倒**：`frontend\dist` → `shadowJar`（把前端塞进 jar 的 `web/`）→ `npm run dist`（把 jar 塞进安装包），否则安装包里是空前端或旧 jar。

## 配置

配置文件按 `-p` 之外的第一个位置参数 → `MEWCODE_CONFIG` → `~/.mewcode/config.yaml` → `./.mewcode/config.yaml` → `./.mewcode/config.local.yaml` 的顺序查找，后者覆盖前者。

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
    context_window: 200000       # 不填则按模型名推断，再回退到 200k/128k
    max_output_tokens: 64000

permission_mode: default         # default（读放行，写/命令询问）| acceptEdits（写放行）| bypassPermissions（全部放行）；也可用 /permission 临时切换

# 智能体三开关（默认：子智能体开、协调者关、fork 开）；有效值规则见「智能体三开关与联动」
enable_subagents: true
enable_coordinator_mode: false
enable_fork: true

sandbox:
  enabled: true
  auto_allow: true
  network_enabled: false

attachments:
  max_workspace_bytes: 524288000   # 工作区附件总量上限（默认 500 MiB）
  max_session_bytes: 209715200     # 单会话已引用附件上限（默认 200 MiB）

mcp_servers: []
hooks: []
```

环境变量：`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`MEWCODE_CONFIG`、`MEWCODE_JAVA`、`MEWCODE_HOME`。

## 命令行

```
mewcode [options] [configPath]

  -p "prompt"              单次非交互执行，输出结果后退出
  --output-format <fmt>    text | json（配合 -p）
  --remote[=addr]          启动 Web 模式，默认 :18888
  --teammate               队友进程入口（由主代理拉起，非手动使用）
```

## 目录结构

```
src/main/java/com/mewcode/
  agent/         Agent 主循环与工具调度
  tool/impl/     具体工具实现
  permission/    权限裁决
  sandbox/       沙箱与命令执行约束
  llm/           模型客户端（Anthropic / OpenAI 协议）
  remote/        Javalin 服务、SSE、前端资源
  tui/           JLine TUI（含 tea 运行时与 dialog）
  subagent/ teams/ worktree/ skill/ mcp/ hook/ memory/
  compact/       上下文压缩
  session/ history/ filehistory/ plan/ todo/ task/
frontend/        React 19 + Vite + Mantine + CodeMirror + xterm 的 Web 界面
desktop/         Electron 壳：进程管理、窗口、托盘、打包与安装脚本
docs/            架构、协议、TUI 手册、验收记录
```

## 自动更新

桌面版内置 `electron-updater`：

- 启动后延迟约 6 秒检查一次更新；`MEWCODE_UPDATE_AUTOCHECK=0` 可关闭，`MEWCODE_UPDATE_CHECK_DELAY_MS` 可调延迟。
- 只**检查并提示**：在窗口横幅或「设置 → 关于」点「下载更新」，下载完成后点「重启并安装」才退出并升级，不静默下载/安装。
- 默认源是 GitHub Releases（`.github/workflows/release.yml` 在推送 `v*` tag 时构建并发布）；`MEWCODE_UPDATE_FEED=http://…` 可覆盖为 generic 源（`latest.yml` + 安装包），`MEWCODE_UPDATE_CACHE_DIR` 可覆盖更新缓存目录（默认 `<userData>/update-cache`，避免受限机器写 `%LOCALAPPDATA%` 被拒）。
- 发布新版本：改 `desktop/package.json` 版本号 → 提交 → `git tag vX.Y.Z && git push origin vX.Y.Z`；工作流会构建 Windows/macOS/Linux 产物、生成 `SHA256SUMS.txt` 并发布正式 Release（含 `latest*.yml` 供自动更新读取）。
- macOS 自动更新要求应用签名，当前未签名构建只能手动安装；Windows 未签名安装包首次运行会有 SmartScreen 提示。

## 数据与隐私

- **不会**主动上传任何数据，也**没有**遥测或统计。桌面端启动后约 6 秒会检查一次 GitHub Releases 的 `latest*.yml`（或 `MEWCODE_UPDATE_FEED` 指定的源），只提示不下载；下载/安装都由你手动点击触发（见「自动更新」）。
- 只有以下几类网络访问，且都由你显式触发或配置：① 你配置的模型提供商 `base_url`；② 你自己配置的 MCP 服务器；③ 使用 `InstallSkill` 安装技能时访问 GitHub / skills.sh。
- 对话、会话历史、文件历史、日志全部留在本机（安装版在 `%LOCALAPPDATA%\mewcode-desktop`），删除目录即彻底清除；图片/文件附件保存在工作区的 `.mewcode/attachments/`（附件字节不写进会话 JSONL，只存引用与哈希）。
- API Key 只存在于本地配置文件和系统环境变量，不写入日志。

## Code signing policy

本项目的 Windows 可执行文件目前**未签名**，因此首次运行会出现 SmartScreen「未知发布者」提示。发布流程里已预留签名步骤：设置了 `WIN_CSC_LINK` 与 `CSC_KEY_PASSWORD` 时自动调用 `signtool` 签名，未设置时跳过并在产物目录写 `signing-skipped.txt`，不会阻断构建。

若后续通过 [SignPath Foundation](https://signpath.org) 获得免费签名，本节将更新为：

> Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- **Committers / Reviewers / Approvers**：[@naxietian](https://github.com/naxietian)（单人维护，所有变更与发布签名由其本人复核）
- **隐私政策**：见上文「数据与隐私」——除用户显式请求或配置的目标外，本程序不会向任何其他联网系统传输信息。

## 已知限制

- 安装包未签名（见上节）；从源码构建的 exe 同样未签名；正式发布包见 GitHub Releases（Windows setup/免安装 zip、macOS dmg/zip、Linux AppImage/deb + `latest*.yml`；`v0.1.7` 已发布；`v0.1.8` 于 2026-12-27 以草稿 Release 提交，确认后发布），本地构建见 `desktop/release70`。自动更新默认走 GitHub Releases，可用 `MEWCODE_UPDATE_FEED` 指向本地/镜像 generic 源。
- 自动更新只在用户点击后下载/安装；macOS 自动更新需签名；macOS/Linux 目标已加入 `release.yml` 矩阵但本机未实机验证。
- 界面为中文；回答排版依赖模型本身。
- 图片/文件附件目前只在 Web 与桌面端提供，TUI 暂不支持附件；文件附件只复制进工作区并按需交给模型读取，不做全文内联。
- 终端功能需要正常的桌面会话，无控制台的受限环境建不了 ConPTY（`TerminalSmokeTest` 会自动跳过）。
- 部分安全软件会拦截 `%TEMP%` 写入，已通过 `-Djava.io.tmpdir=<userData>\tmp` 规避。

## 许可证

[MIT](LICENSE) © 2026 naxietian
