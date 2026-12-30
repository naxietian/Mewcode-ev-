# M6-C 提案差距审计（2026-12-24）

> **历史归档说明（2026-12-30）**：本文是 2026-12-24 针对 M6-C 提案与当时 `release50` 基线的差距审计，属于历史记录，**不再代表当前实现状态**。文中标注"已在 release51 补齐"以及后续版本（v0.2.0–v0.4.0）已完成的条目均已落地；当前功能、架构与安全口径请以 [`README.md`](../../README.md)、[`docs/architecture.md`](../architecture.md)、[`docs/security.md`](../security.md) 与 [`CHANGELOG.md`](../../CHANGELOG.md) 为准。保留本文仅用于追溯当时的审计范围与结论。

对照 `docs/03-frontend/proposal-m6-ui-refresh.md`（M6-A/B/C）与 2026-12-24 上午的当前实现（release50 基线），逐项核验“提案写了但实际没做/做了一半”的条目。

审计方式：静态检索 + 组件/状态逐文件核对 + 现有测试覆盖检查；不把“看起来有样式”当作已实现（必须有真实数据流/交互/测试）。

## 一、P0（真实缺失，已在 release51 补齐）

| 项 | 审计时的实际状况 | release51 修复 |
|---|---|---|
| 错误反馈闭环 | `App.tsx` 的 `lastError` 只写不读，导出失败/配置重载失败等无任何可见反馈 | 订阅 `lastError` 并在时间线上方显示可关闭的红色 Banner；5s 自动清除，新错误重置计时；与断线/重连横幅并存互不覆盖 |
| 流式阅读跟随 | 时间线不会跟随新输出；用户看长回答时看不到底部新内容，也没有“回到底部”入口 | 48px 阈值自动跟随（贴底才跟随）；上翻后暂停跟随并显示“回到底部”浮动按钮；历史加载/换会话回到最新 |
| 空态引导 | 空会话只有一句“还没有消息” | 3 个可点击示例 prompt（填入输入框并聚焦，不自动发送）+ `@ 引用工作区文件` 提示 |

## 二、P1（已在 release51 补齐）

| 项 | 审计时的实际状况 | release51 修复 |
|---|---|---|
| Markdown 代码块 | 只做了高亮前的纯 `<pre>`，无语言标签、无复制、长代码不可折叠 | highlight.js 14 种常用语言、语言标签、复制按钮、>12 行折叠（`Markdown.tsx` + `markdown.css` + 8 tests） |
| 终端面板 | 硬编码深色背景，不跟主题；固定 300px 不可调 | 跟随亮/暗 token（含主题切换即时更新）；拖拽/键盘调高 200–600px 并持久化；尺寸自适应（`terminal.css` + 10 tests） |
| 消息元信息 | 用户/助手消息无角色与时间；无复制 | 显示 `你 / mewcode HH:mm`；用户原始文本与助手 Markdown 均可复制；错误块可复制；时间来自服务端 `ts` |
| Banner | 只能整块展示，不可关闭 | 增加关闭按钮、`aria-live`，保持原样式与既有测试 |
| 发现性 | 底栏“搜索/回收站/设置”图标按钮无 tooltip；空会话无 `@` 提示 | 三个图标按钮加 data-tip 悬停提示；空态加 `@` 提示 |

## 三、仍未做（明确记录，不假装完成）

### M6-C 提案中仍未实现
- ⌘K 命令面板（当前 ⌘K 只聚焦侧栏搜索，不是全局命令面板）。
- 回合大纲 rail / 长会话目录导航。
- 检查点撤销横幅（已有检查点回滚入口与 `checkpoint-trigger` 弹层，但无“刚回滚了，撤销”横幅）。
- 消息编辑与重新生成（需要截断/重发协议契约，未实现）。
- 队列行内编辑/拖拽（当前队列可显示、可移除，不支持拖动排序/行内编辑）。
- 字号缩放（设置里无一键字号档）。
- 虚拟列表（长会话仍全量渲染；当前有 `content-visibility` 等局部优化，无真正虚拟滚动）。
- 历史分页缓存、DOM 预算等长会话性能工程。
- 附件上传 API：当前图片走 `POST /messages` 内联 base64（每张 ≤5MiB、最多 4 张、请求体上限 32MiB），未做独立上传/对象存储；含大量图片的会话 JSONL 会变大。
- Guide 教学模式、运行中消息的 Guide 语义（只有普通排队发送）。

### P2 体验项（审计发现，未在 release51 范围）
- Markdown 标题锚点、表格横向滚动与窄屏表现；链接外链安全提示。
- 会话切换骨架屏/加载态优化、列表滚动位置记忆。
- 原提案提到但本轮未审计/未做的后端能力：分叉对话、语音/图像生成、多用户/遥测等（均不在 M6-C 必做列表内；如需要单独立项）。
- IME 组合输入保护等历史条目需按实际代码再核（release50 前 Composer 已多轮改造，不能直接沿用提案里的旧结论）。

## 四、建议的下一批优先级
1. **P2 低风险批次**：字号缩放、会话切换骨架屏/滚动记忆、队列行内编辑与取消按钮增强、Markdown 表格/标题锚点。
2. **需要协议/数据设计**：消息编辑重发（截断契约）、检查点撤销横幅（复用 rewind API）、附件上传 API 与会话体积治理。
3. **长会话性能**：虚拟列表 + 历史分页、回合大纲 rail。
4. **交互增强**：⌘K 全局命令面板、Guide 教学卡。

每项落地前先补测试与实机/打包验证；未验证项不写入发布说明。

## 五、2026-12-26 状态更新（v0.1.2，release56–release64）

> 本页是 2026-12-24 的审计快照，保留作历史。下列为后续实际落地情况（逐项均有测试与打包版/E2E 记录，详见 `desktop/release56…63/README-release*.md` 与 `docs/00-progress.md`）。

**已实现**
- P2 低风险批次（release56）：字号缩放（设置 → 外观，`sm/md/lg/xl`，`zoom` 只作用于聊天主体）；会话切换骨架屏与滚动位置记忆（含内容懒加载后的恢复重试）；队列行内编辑/保存/取消；Markdown GFM 表格（横向滚动+复制）与标题锚点/外链安全；`markdown` 预览对齐修复；TUI 读取 `permission_mode` / `enable_subagents` 并过滤工具。
- 协议/数据（release57/60/63）：消息编辑与重新生成（`POST /messages/{index}/edit|regenerate`、`truncate` 事件、文件历史回退、重跑与失败回滚）；检查点撤销横幅（`POST /rewind/undo`，一次性 `undoToken`，恢复会话/快照/文件）；附件上传 API（`POST/GET /attachments`，图片沿用 `images`，任意文件进 `files`，`.mewcode/attachments/<sha256>` 去重存储，JSONL 只存引用；模型看到工作区路径块并按需读取）；模型供应商配置落 `config.yaml` 并支持热重载（`api_key_env` 引用，旧配置兼容）。
- 长会话性能（release58）：虚拟列表（仅渲染视口附近）、历史分页（`/messages?before=&limit=` 向前加载）、回合大纲 rail（点击跳转并高亮当前回合）、滚动位置记忆。
- 平台配置（release59）：保存后热重载模型服务/供应商、审批模式、子智能体、MCP、hooks、协调者等；删除/会话操作不再要求重启后端。
- 交互/引导（release61/62）：删除首启强制 API Key 向导；无配置直接进入 Reasonix 式欢迎页；设置 → 模型服务提供 9 家厂商推荐预设、自定义供应商、模型列表拉取/多选、`api_key_env`；右侧工作面板新装默认折叠。
- 交互/引导（release65）：运行中引导 Guide 教学模式——队列条开关，纯文本引导在工具/回合边界注入当前任务并继续（`POST /messages guide:true`，`GuideInjected`，SSE `stream_end`+`replay_user {text,record}`，无新事件类型）；带图片/文件或 `409 not_running` 自动降级普通排队。
- 自动更新与跨平台（release66/67）：`electron-updater` 启动检查 + 横幅/设置页提示 + 用户手动下载/重启安装（不静默）；`MEWCODE_UPDATE_FEED` generic 源覆盖、`MEWCODE_UPDATE_AUTOCHECK`/`MEWCODE_UPDATE_CHECK_DELAY_MS`；更新缓存 `<userData>/update-cache`（`MEWCODE_UPDATE_CACHE_DIR` 可覆盖）；`electron-builder.yml` 增 GitHub publish 与 macOS(dmg/zip)/Linux(AppImage/deb) 目标，`release.yml` 三平台矩阵 + 正式 Release。本机 release67 验证更新检查/下载；CI `v0.1.5` 三平台构建并发布正式 Release（Windows setup/zip、macOS dmg/zip、Linux AppImage/deb + `latest*.yml`），`docs/00-progress.md` 有哈希/资产清单。未做：预设动态刷新、文件预览/编辑。

**仍未做（明确保留）**
- ~~预设列表动态刷新（拉取厂商模型列表）；文件预览/编辑~~ → **2026-12-26 release68 已实现**（功能 6：`ModelPresetGallery` 拉取/合并模型；功能 7：`GET /files/read`、`POST /files/write` + `FileViewer`，协议 v1.13）；TUI 的图片/文件附件输入；不把旧 `config.json` 的模型字段自动迁移进 `config.yaml`（新配置写入以 YAML 为准，旧 `~/.mewcode/config.yaml` 仍优先）；语音/图像生成、多用户/遥测等不在 M6-C 范围内。
- 安装包签名（A2 自签缺证书；SignPath 未申请）；macOS 未签名（自动更新在 macOS 不可用）；`v0.1.2` 无正式 Release，正式发布为 `v0.1.5`。

## 六、2026-12-26 18:00 收尾（v0.1.6，release68）

- 桌面端功能 6（预设列表动态刷新）与 7（文件预览/编辑）已在 release68 落地并验证（详见 `desktop/release68/README-release68.md`、`docs/00-progress.md`）；至此 m30055 列出的桌面端功能 1–9 全部实现。
- 仍明确保留：安装包签名（缺证书）、macOS 自动更新（未签名）、TUI 附件输入、旧配置模型迁移。

## 七、2026-12-27 推理等级（v0.1.7，release69）

- 用户反馈（m33074）主要使用 DeepSeek，希望有 DSH 式「推理等级」。实现：provider 配置 `reasoning_effort`（low/medium/high，缺省=默认不发送）+ 设置页「高级 → 推理等级」+ 输入框模型菜单四档（默认/Low/Medium/High，当前项高亮、非默认显示徽标）；`openai-compat` 发送 `reasoning_effort`（DeepSeek 路径），`openai`/`anthropic` 映射对应 effort；新增 `POST /model/reasoning`（不重启、不打断会话，409 busy/400 invalid/no_provider，重建失败回滚），`connected`/`model`/`GET /config/current`/`POST /model` 增 `reasoningEffort`；桌面桥 `desktop.setReasoningEffort` 写 `config.yaml` 并通知后端。
- 文档：`docs/02-protocol/transport.md` v1.14（§5.13）、`events.md` v1.13；`README.md`、`docs/00-progress.md` 同步。
- 验证：后端 815 项 / 117 类、前端 790 项 / 40 文件、桌面 169 项 / 20 文件；打包版 E2E（release69，fresh home）：设置 High→保存→`reasoning_effort: high`→请求体带 high；菜单切 Low→配置/徽标/请求体 low；切默认→配置无字段、请求体无 `reasoning_effort`；冒烟 5/5；截图 `docs/03-frontend/screenshots/m21-release69-*.png`。
- 仍保留/未做：推理等级按供应商而非按模型；无显式「关闭思考」档（默认=不发送字段）；安装包签名、macOS 自动更新（未签名）依旧。

## 八、2026-12-27 19:20 工具卡片紧凑化与自动折叠（v0.1.8，release70）

- 用户 m34062 反馈工具调用等卡片过大，要求给出 Reasonix/DSH 式改进方案并截图；m34304 要求同时盘点设置项、为 v0.1.8 打 tag/草稿 Release 并写改动说明。
- 已实现 A（紧凑卡片：`ToolCard`/`ThinkingBlock`/`ApprovalCard` + `cards.css`/`virtual-timeline.css` + 行高估算）与 B（连续 ≥4 个已完成工具自动折叠；`toolGrouping.ts` + `Timeline.tsx` + `virtualTimeline.ts`；运行中独立、失败标「部分失败」、跳转命中折叠组自动展开）并打包 release70 / E2E / 冒烟验证（详见 `docs/00-progress.md`、`desktop/release70/README-release70.md`、`docs/releases/v0.1.8.md`）。
- 设置项盘点结论：现有 10 项（通用/外观/模型偏好/模型服务/用量统计/日志/诊断/快捷键/存储与路径/关于）；后端已有但无设置 UI 的 MCP、Hooks、Skills、记忆、权限/沙箱、协调者/fork；从零未做：网络/代理、SSH、插件、机器人、浏览器；另发现 Skills 桌面端未注册工具、自动记忆未接线、自定义命令/agent 加载器未接线。
- 发布流程变更：`v0.1.8` 改为 GitHub **draft Release**（说明 `docs/releases/v0.1.8.md`），确认后手动 Publish；草稿期间自动更新不生效。
- 保留：安装包签名、macOS 自动更新（未签名）；折叠规则为前端常量；TUI 不支持附件。

## 九、2026-12-28 高级设置与 P0/P1 接线（v0.1.9，release71）

- 用户 m34803 询问 fork / 协调者是否与子 agent 冲突；调研后用户 m34883 确认方案 A（三开关联动）并要求 P0/P1，P2 暂缓。
- **P0**：设置新增高级设置（MCP 增删改与逐项错误、Hooks 四类与 reject/once/async、沙箱与审批、附件配额）与智能体三开关（子智能体/协调者/fork，关闭子智能体联动关协调者、协调者开启 fork 置灰）；后端 `POST /agents` + 有效值语义 + `agent_settings`/`subagents` 事件 + `sandbox` 热重载 + `McpManager.windowsSafe`（`node.exe`）；修复协调者模式下工具被全部过滤、TUI/PrintMode/Web 工具过滤不一致。
- **P1**：Web/桌面端注册 `LoadSkill`/`InstallSkill` 与 `/skills` 命令；自动记忆（长期注入、每轮异步召回、回合结束异步提取/整理）；`.mewcode/commands/*.md` 自定义命令（`$ARGUMENTS`）；`.mewcode/agents/*.md` 自定义 Agent 注入 `Agent` 工具 `subagent_type`；`/skills reload` 与 `/config/reload` 整体重建。
- **验证**：后端 835 项 / 120 类（0 fail / 0 err / 9 skipped，含 `P1WiringTest` 5 项）、前端 42 文件 / 835 项、桌面 20 文件 / 184 项；P0/P1 打包前 E2E 全过、打包冒烟 5/5；release71（v0.1.9）本地包与文档（`docs/releases/v0.1.9.md`、`desktop/release71/README-release71.md`、截图 `m21-release71-*.png`）。
- **仍保留/未做**：安装包签名、macOS 自动更新需签名；记忆 system-reminder 不落盘（回放不可见）；fork 技能共享 registry/client（60s 超时/中断、无全局锁）；自定义 Agent 非 inherit 模型现建 side client；Windows 沙箱不可用；P2 新平台能力（网络/代理、SSH、插件、机器人、浏览器等）未做；TUI 附件输入仍缺。

## 十、2026-12-28 拖拽/递归深度/代理/备份与 P2 插件、机器人、多语言（v0.2.0 release72 + v0.3.0 release73）

- **用户 m36494 需求**：①输入框上下拖动（默认偏大）、侧栏左右拖动；②README 完整版（Reasonix 风格）；③子智能体递归深度可配置（默认 1 层、允许再派生）；④P2：代理、备份/导入导出、插件、机器人、多语言。
- **v0.2.0（release72）**：输入框上边缘拖拽（默认 104，56–520）、侧栏右边缘拖拽（默认 272，200–480），写入 `mewcode.prefs`；`max_subagent_depth`（0–5，默认 1）贯穿 `AppConfig`→`ConfigLoader`→`AgentTool.cloneForChild`/`ToolFilter`/`RemoteServer`/`MewCode`/`PrintMode`/`MewCodeModel` + 设置页/桌面写盘；应用级 HTTP 代理 `proxy`（`ProxyYamlConfig` + `NetworkProxy` + 回退环境变量 + 热重载/失败恢复 + 设置页网络面板 + 桌面写盘）；备份与恢复 `BackupService`（zip v1/manifest/白名单/路径穿越防护/128 MiB/replace 前快照/merge 不覆盖），接口 `GET /backup/export`、`POST /backup/import`；报告与测试见 `docs/00-progress.md` 同日记录。
- **v0.3.0（release73）**：插件包管理（`PluginManager` + 设置 → 插件 + `/plugins/*` + 加载器接入插件目录 + Hooks/MCP 合并 + 64/32 MiB 与路径穿越限制）；IM 机器人（`BotManager` + 设置 → 机器人 + 通用 Webhook/飞书/企业微信/OneBot + `/bots/events/{name}` token 校验 fail-closed + `allow_from` + 异步回合 + webhook 回发 + 无队列/富媒体限制）；多语言（`i18n.ts` + `LanguageSelect` + 设置 → 通用语言，核心交互中/英切换，其余仍中文）；README 完整重写并更新至 v0.3.0、protocol docs v1.16/v1.15、release notes 与截图。
- **验证**：后端 128 类 / 898 项（0 fail / 9 skipped）、前端 45 文件 / 893 项、桌面 20 文件 / 189 项，tsc 0；release73 冒烟 5/5、打包版 E2E r75 ALL PASS（`m22-release73-*.png`）。
- **仍保留/未做**：插件市场/依赖解析/签名校验/自动更新；插件不随备份导出；机器人仅文本、无持久队列/重试、出站不走应用代理、多平台事件不保证全覆盖；多语言全量覆盖（设置页其余分区/侧栏仍中文）；SSH/浏览器工具等未做；macOS 签名/自动更新、Windows 沙箱、TUI 附件等既有保留项不变。

## 十一、2026-12-29 三处拖拽修复（v0.3.1 release74）

- **用户反馈（m39437/m39439）**：终端高度拖拽卡顿/发黏且最大可拖高度很小（希望像 Reasonix 一样跟手）；侧栏拖拽没实现；审计其它功能遗漏。
- **修复**：①终端：`.mew-terminal` 补 `flex: 0 0 auto` 防压缩；新增 `resizeDrag.ts`（pointer capture、blur/pointercancel 清理、全局游标）；拖拽中只改 DOM（height/data-height/ARIA/localStorage）并暂停 xterm fit，松手提交并补一次 fit；手柄 12px 热区、2× 双击复位 300px、最高 70vh。②侧栏：`.mew-sidebar` 补 `position: relative` 修复手柄错位；11px 热区 + 1px 细线 + hover/focus/拖拽高亮；拖拽中直改 width/flexBasis、松手写 `mewcode.prefs.sidebarWidth`；←/→/Home/End 与双击复位 272px。③输入框：整条 18px 上缘热区；拖拽中直改 textarea 高度、松手写偏好；↑/↓/Home/End 与双击复位 104px。
- **审计**：递归深度、代理、备份恢复、插件、机器人、多语言均已接线并有测试/文档，未发现新的功能遗漏；统一三处手柄视觉/交互并补拖拽专项测试。
- **验证**：前端 47 文件 / 905 项 + tsc 0；真实 Electron CDP 拖拽 E2E（`r76-drag-e2e.mjs`）侧栏/输入框/终端全部 ALL PASS（终端 300→560=70vh 且真实渲染高度一致）；截图 `m23-release74-*.png`；后端未改（沿用 898 项基线）；release74 冒烟 5/5。
- **仍保留/未做**：v0.3.0 既有保留项不变（插件市场、机器人富媒体/队列、多语言全量覆盖、SSH/浏览器工具、签名等）。
