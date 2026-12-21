# M6 界面升级方案（对齐 Reasonix 的 UI/UX，按 mewcode 体量裁剪）

> 状态：方案稿，待确认范围后进入实现
> 参考项目：`D:\develop\DeepSeek-Reasonix-main-v2`（下文简称 Reasonix）
> 现状审计：`frontend/src`（第 4 轮重构后，M5 收尾版）

## 1. 参考项目分析：Reasonix 的界面为什么"不简陋"

### 1.1 骨架

Reasonix 桌面端由六块组成，全部通过 `desktop/frontend/src/app-shell/AppRuntimeView.tsx` 组合：

| 区域 | 内容 | 关键实现 |
|---|---|---|
| 左 Sidebar | 项目 → 分组 → 会话树、置顶/归档/搜索/重命名/时间 | `components/ProjectTree.tsx`、`ProjectTreeOrganization.tsx` |
| 顶 Topicbar | 当前会话标题（可原地改名）、worktree 徽标、侧栏开关 | `app-shell/TopicbarRegion.tsx` |
| 中 ChatPane | 消息流 + 审批/提问/待办/Composer；回合级跳转 rail | `harness-chat/*`、`TurnNavigator.tsx` |
| 右 WorkspaceDock | 可拖拽多标签：上下文、文件、终端、浏览器、任务监视 | `components/TabContainer/*`、`ContextPanel.tsx` |
| 底 StatusBar | cache 命中率、turn/session token、成本、上下文%、compact 阈值 | `StatusBar.tsx`、`ContextWindowRing.tsx` |
| 浮层 | ⌘K 命令面板、设置、历史、回收站、引导、toast | `CommandPalette.tsx`、`SettingsNavigation.tsx`、`toast.tsx` |

### 1.2 让它"像成品"的五个关键点

1. **语义 token 体系**：`styles.css` 用 `--bg / --bg-soft / --bg-elev / --sidebar-bg / --border / --border-soft / --fg / --fg-dim / --fg-faint / --accent / --accent-soft / --danger` 等变量统一派生亮/暗和多套主题（`default` 亮色：`#f7f8fb` 底、`#fff` 卡片、`#e5e8ef` 细边、`#111827` 主字、`#2f5fa8` 强调；暗色石墨：`#0c0d10` 底、`#15161a` 卡片、白 10% 边、`#f4f5f7` 主字、`#d97757` 暖强调）。组件不写死颜色。
2. **排版与信息密度**：正文 13–14px、侧栏/元信息 11–12px、1px 细边、8–10px 小圆角、大面积留白；代码、diff、表格有专门的等宽/行号/复制/高亮；阅读区有宽度上限，不是通栏跑马。
3. **每一类内容都有"体面的默认态"**：
   - 空态 `Welcome.tsx`：logo + `/`、`@`、`⏎` 快捷键提示 + 4 个可点击示例 prompt；
   - 思考 `ReasoningRow.tsx` 流式折叠成摘要；工具 `ToolRow/ToolCard` 有状态点、耗时、扫光、按读/写/搜索/终端分型；
   - 代码块带语言头 + 常显复制；diff 行级高亮；长输出 head-tail 截断；
   - 消息 hover 出现复制/重试/回滚等操作；`TurnResultSummary` 在回答后汇总净变更与检查结果；
   - 审批 `ApprovalModal`：Allow once / Allow rule for session / 拒绝理由；提问 `AskCard` 支持多题、多选、自定义答案、键盘操作。
4. **输入区 Composer** 是一个真正的控件（约 4600 行）：附件粘贴/拖拽、`/` 命令菜单（5 组）、`@` 文件引用、模型/推理档/权限三选择器、运行中排队/Guide、IME 保护、快捷键、草稿恢复。
5. **反馈闭环**：错误分类 + 可展开详情（`ErrorMessage`）、可关闭 toast、重连/恢复横幅、检查点撤销横幅、状态栏按来源 tooltip、⌘K 与大列表/大纲导航。

### 1.3 哪些不搬（体量不匹配）

- 1MB / 3.6 万行手写 `styles.css` 与 250 个手写 CSS 组件：与 Mantine 9 冲突，只借鉴 token 命名与布局。
- 主题包 ZIP/画廊、20-tab 设置中心、快捷键可重绑、三语言 i18n。
- 多标签 right dock（终端/浏览器/任务监视）、子代理面板、远程/IM、worktree、Automation、回收站、自更新/托盘/自绘标题栏。
- 队列行内编辑/拖拽（dnd-kit）、历史分页缓存、DOM 预算与虚拟滚动等长会话性能工程。

**结论**：抄四样——**布局骨架、语义 token、消息/工具/输入区的交互语法、空态/状态栏/错误反馈**；不抄重型面板。

## 2. 我们现状：为什么显得"简陋"

状态机与协议已完整，问题集中在表现层与交互收口。

### 2.1 没有全局视觉层

- 仅 37 行 `frontend/src/theme.ts`（青绿 `mew` 主色 + `defaultRadius: md`），几乎全是 Mantine 9 默认样式；**无全局 CSS**、**无图标库**（`package.json` 无 icon 依赖），全用 `▸▾ ✓▶○` Unicode 与文字按钮；等宽字体声明了 JetBrains Mono 但未加载。
- 顶栏/侧栏/卡片没有品牌化表面层级，主色高饱和导致"模板感"。
- Diff 用 CodeMirror 默认浅色主题，深色页面上是一块白（`DiffView.tsx:22-28`）；终端写死 `#1b1b1f` 与固定 300px（`TerminalPanel.tsx:28-33,100,119`）。

### 2.2 关键场景停在"能用"

| 场景 | 现状 | 证据 |
|---|---|---|
| 空会话 | 一行灰色小字；无欢迎语/示例/快捷键 | `Timeline.tsx:42-50` |
| 切换会话 | `reset()` 清空后无骨架屏，误显空态；主区不显示会话标题，只能靠状态栏 8 位 id | `App.tsx:375,499`、`StatusBar.tsx:40` |
| 错误 | `ui.lastError` 被写入 8 处但**全前端无读取**，审批/导出/连接失败静默消失 | `App.tsx:233,447,585,599,656,665,747,752,761` |
| 流式跟随 | 自动滚动只依赖 `[blocks.length, waiting]`，`stream_text`/`tool_output_chunk` 不改块数 → 正文与长输出不跟随；无"回到底部"按钮 | `Timeline.tsx:37-40`、`reduce.ts:123-131,180-186` |
| 消息 | 无角色名/头像/时间戳/复制/重试；助手消息通栏无宽度上限 | `Timeline.tsx:120-135`、`reduce.ts` 未保留事件 `ts` |
| Markdown | 仅 react-markdown+gfm，无高亮/语言头/复制/表格样式 | `Markdown.tsx:5-30` |
| 思考/工具 | 思考开关是 `Text role=button` 无 tabIndex，键盘不可达；工具卡永远全展开、输出无上限、无复制/耗时/执行中状态 | `Timeline.tsx:203-223`、`ToolCard.tsx:39-49` |
| 侧栏 | 只渲染首条消息截断标题；后端已返回 `messageCount/updatedAt` 却没显示；无时间/分组/置顶/重命名/删除；选中态弱 | `Shell.tsx:114-131`、`RemoteServer.java:1563-1569` |
| 顶栏 | 无会话标题、cwd、模型、主题切换、设置 | `Shell.tsx:58-87`、`App.tsx:265-275` |
| 状态栏 | 只有 8 位 id、未缩写 token 数、80px 条；无成本/缓存/按轮次明细 | `StatusBar.tsx:50-80` |
| Composer | 无 IME 保护（中文回车选词会误发）、流式期间发送按钮仍可点、斜杠提示不可点不可补全、无 `@文件`/附件/草稿/自动聚焦；离线 placeholder 仍显示可输入 | `Composer.tsx:16,49-74`、`App.tsx:830` |
| 审批/追问 | 只有允许/拒绝；未用后端已支持的 `allowAlways` 与 feedback；追问忽略 `header/multiSelect` | `ApprovalCard.tsx:27-33`、`QuestionCard.tsx:33-49` |
| 窄屏 | 有 breakpoint 无 Burger/collapsed；`<sm` 时 navbar 变 100% 宽固定层遮主区且无关闭入口 | `Shell.tsx:51-57` |

## 3. 目标形态（建议）

### 3.1 视觉方向

- 默认**亮色**：`#f7f8fb` 页面底、`#f4f5f7` 侧栏、`#fff` 卡片/浮层、`#e5e8ef` 1px 边、`#111827` 主文字、`#4b5563` 次文字、`#8a94a6` 弱文字、强调色 `#2f5fa8`（Reasonix 亮色蓝灰风格）。
- **暗色**：`#0d0f13` 底、`#0a0c10` 侧栏、`#15171c` 卡片、`rgba(255,255,255,.09)` 边、`#f4f5f7 / #c0c4cc / #858b96` 文字、暖强调 `#d97757`。
- 所有颜色/圆角/字号/阴影收敛到 `theme.ts` + `global.css` 的 token；`?theme=` 与设置里可切亮/暗/跟随系统并持久化。
- 字体：中文系统字体栈；等宽加载 `JetBrains Mono` 的本地 woff2（或退回 Cascadia/Consolas）；正文 14px、元信息 12px、侧栏 13px。
- 图标：引入 `lucide-react`（tree-shakable），替换所有 Unicode 符号。
- 阅读宽度：消息列 `max-width: 820px` 居中，用户消息仍右对齐气泡（更收敛的圆角与背景），助手消息为无气泡正文 + 角色行（头像/名称/时间），hover 显示操作按钮。

### 3.2 布局

- 左 260px 侧栏（可折叠）：顶部品牌 + 搜索/新会话；会话列表按"今天/昨天/更早"分组，显示标题（2 行截断 + tooltip）、`messageCount`、相对时间、选中左强调条；悬停显示 … 菜单（重命名/导出/删除——需后端接口）；底部设置/主题入口。
- 顶栏 48–52px：会话标题（可改名）+ 连接状态点 + cwd 面包屑（截断）+ 模型/模式 chip + 主题切换 + 侧栏开关。
- 右 300px 上下文面板（默认收起，可切换；替代/合并现有 Todos 面板与 SearchPanel）：上下文用量环 + token 明细（in/out/本轮 turns）、缓存（如后端提供）、待办、本轮变更文件。窄屏为抽屉。
- 主区：消息流 + 底部 Composer（内部工具栏：左侧连接/模式状态与 `/` `@` 提示，右侧发送/停止按钮）；StatusBar 精简为：连接状态、上下文环+百分比、本轮/累计 token（缩写 k/M）、点击展开详情。

### 3.3 组件级改造清单

**消息与 Markdown**
- 角色行 + 时间戳（从事件 `ts` 保留进块）；用户头像/助手头像（纯 CSS 圆形 + 图标）。
- 助手消息 hover 操作：复制、重试（最近一条）、"回到底部"由流容器提供；用户消息支持复制。
- 代码块：`highlight.js` + 语言标签 + 复制按钮 + 行号（可选）+ 最大高度折叠（> 400px 显示"展开"）；行内代码/表格/引用/链接样式；表格横向滚动。
- 长文本折叠：工具输出/代码块超过阈值折叠。

**思考与工具**
- 思考：折叠行（图标 + "思考 · 12s" + 摘要首行），可展开全文，流式时有脉冲；键盘可达（button + aria-expanded）。
- 工具卡：左侧状态点/图标（读/写/搜索/执行/网页分型）、工具名 + 单行摘要 + 状态（执行中扫光/成功/失败）+ 耗时；点击展开参数与输出（可折叠、可复制、最大高度）；未知工具显示原始参数（F7）；连续工具可紧凑排列（先不做分组折叠）。

**时间线与状态**
- 空态 Welcome：logo、一句引导、示例 prompt 卡片（点击填入/发送）、快捷键提示（`/`命令、`@`文件、`Enter`发送、`Shift+Enter`换行）。
- 首字等待占位保留并美化（已有秒数）；重试条加倒计时/手动"重试"按钮；错误卡带"重试/复制错误"。
- 压缩/系统消息样式化（分隔线 + 图标 + 摘要）。
- 切换会话加载骨架屏（3–4 条占位）。

**Composer**
- IME：`onCompositionStart/End` 判断，选词回车不发送。
- 流式期间：发送变为"停止"；运行中允许继续输入（草稿保留）；未连接时禁用并改 placeholder。
- 自动聚焦、`Ctrl/Cmd+Enter` 发送、`Shift+Enter` 换行、高度自适应（最高 ~40vh）。
- `/` 弹出命令列表（前端静态命令 + 后端可返回的 name/description），键鼠选择；`@` 文件补全（需要后端新增列文件接口，可放到 M6-B）。
- 附件/图片粘贴与拖拽（需要协议与上传支持，放 M6-C）。

**反馈**
- `lastError` 统一接入：右下 toast（可关闭、5s 自动消失）+ 关键错误（连接失败）用顶部 Banner（可关闭、aria-live）。
- Banner 加图标、动作按钮、可关闭。
- DiffView 跟随亮/暗主题（CodeMirror theme 或 hljs diff 只读视图）；终端主题与主界面一致、高度可拖拽（可选）。

**会话管理**
- 时间分组、messageCount、相对时间、长标题 tooltip（纯前端，数据已有）。
- 重命名/删除/置顶/归档：需要后端 `PATCH/DELETE /sessions/{id}` 与置顶字段；建议 M6-B 做。
- 搜索：把现有 `SearchPanel` 结果做成侧栏内的弹层/浮层（↑↓ + Enter + Esc），命中项用会话标题+时间而不是 8 位 id。

**审批与追问**
- 审批卡：允许一次 / 始终允许（`allowAlways`）/ 拒绝（可填理由 feedback，后端已支持）；提交中禁用；失败提示；待审批高亮 + 快捷键。
- 追问卡：支持多选、header、自定义"其他"（需要后端下发字段与答复契约，M6-B）。

**响应式**
- `<sm`：侧栏变抽屉（Burger 开关），右面板不显示或抽屉；`<md` 阅读区满宽。

## 4. 分期与工作量

| 阶段 | 内容 | 依赖 | 估算 |
|---|---|---|---|
| **M6-A 视觉底座 + 可用性修复** | token/全局样式、亮暗主题、lucide 图标、字体；Header/侧栏/主区布局；Welcome 空态 + 骨架屏；`lastError`/Banner 可关闭；流式自动跟随 + 回到底部；Markdown 高亮/代码块/复制；消息角色/时间/操作/宽度；思考与工具卡；Composer IME/停止/自动聚焦/快捷键/高度；Diff/终端主题；基础响应式 | 纯前端 | 约 2 天（1 人） |
| **M6-B 会话与工作台** | 会话重命名/删除/置顶/归档（后端小接口）；`@文件` 文件列表接口；右上下文面板（用量/上下文环/待办/本轮变更/多轮明细）；状态栏升级；审批 allowAlways/拒绝理由；追问 header/多选/其他；搜索弹层 | 小后端改动 + 前端 | 约 2–3 天 |
| **M6-C 体验深化** | ⌘K 命令面板、快捷键速查、回合大纲 rail、检查点撤销横幅（复用现有 rewind API）、消息编辑/重生（截断契约）、附件/图片（上传 API）、队列消息/Guide、设置弹层（模型/权限/关于/主题）、字号缩放、虚拟列表 | 协议/较大改动 | 按需，2–5 天 |

**建议**：先交付 **M6-A**（纯前端，约 80% 的观感提升、零协议风险），验收截图后再决定 M6-B 的范围；M6-C 除"检查点撤销横幅/⌘K 找会话"外暂缓。

## 5. 验收标准（M6-A）

1. 亮/暗两主题下：Welcome 空态、进行中会话、长 Markdown/代码/工具输出、审批卡、错误提示五类页面截图无"模板感"，无硬编码色块（Diff/终端随主题）。
2. 流式长回复与长工具输出时，消息流自动跟随；用户上翻后停止跟随并出现"回到底部"按钮。
3. 中文输入法组合输入中按 Enter 不触发发送；流式期间发送按钮变为停止且不可重复发送；离线时输入区禁用。
4. `lastError` 场景（如直接连接失败、审批提交失败）用户可见、可关闭、5s 自动消失。
5. 键盘可达：思考折叠、工具卡、侧栏项、消息操作、侧栏菜单均可 Tab 操作；关键交互有 aria-expanded / aria-live。
6. 760px 宽窗口：侧栏收为抽屉、主区可用、无横向溢出。
7. 前端单测 + e2e 更新全绿；不改动既有协议时后端测试保持全绿。

## 6. 风险与取舍

- **Mantine 9 vs 手写 CSS**：全局样式只写 token 变量、布局骨架与少量不可避免的类（如 markdown 排版、滚动条），不重写 Mantine 组件。
- **高亮库**：选 `highlight.js` + 既有 `react-markdown`（bundle 可控、无编辑需求）；Diff 继续 CodeMirror，仅替换主题；不引入全部语言包，按常用语言注册。
- **不做的**：主题包、多标签 dock、浏览器/任务监视、子代理、远程会话、i18n、虚拟滚动（除非 1000 块场景卡顿）。
- **协议不变原则**：M6-A 不改任何后端协议；M6-B 只加最小接口，全部向后兼容。

## 7. 待确认

1. 外观默认值是否按上述 Reasonix 蓝灰亮色 + 石墨暗色？还是保留 `mew` 青绿作为强调色（更品牌化）？
2. 范围：只做 M6-A，还是 A+B 一起排期？
3. 右上下文面板是否需要（默认收起）？还是只升级状态栏并保留现有 Todos 侧栏？
4. 会话重命名/删除/置顶是否本期就要（需要后端接口）？

## 8. M6-A 实现记录（2026-12-17）

**已落地**（用户确认：保留 mew 青绿作强调色，先交付 M6-A；M6-B 待验收截图后再定）：

- 样式底座：`frontend/src/styles/global.css`（语义 token、亮/暗两套、排版/布局/滚动条/响应式）、`cards.css`（工具/审批/追问/检查点/待办/横幅/差异）、`search.css`（搜索浮层）；`theme.ts` 映射 `mew` 调色板（light shade 8 / dark shade 5）与 JetBrains Mono 等宽字体；`main.tsx` 引入字体与样式。
- 组件：`Shell.tsx` 重写为三栏骨架 + 移动端抽屉/遮罩 + 主题切换；`Timeline.tsx`/`Composer.tsx`/`StatusBar.tsx`/`Markdown.tsx`/`App.tsx` 改版；`ApprovalCard`/`QuestionCard`/`CheckpointMarker`/`TodoPanel`/`ToolCard`/`Banner`/`DiffView`/`SearchPanel` 重写为 token 驱动；新增 `lucide-react`、`highlight.js`、`@fontsource-variable/jetbrains-mono`。
- 保留兼容：所有既有 `data-testid`、按钮/占位文案与交互约定不变；`MantineProvider` 由 `forceColorScheme` 驱动，`?theme=light|dark` 可强制主题。
- 顺手修复（回放/健壮性）：`stores/reduce.ts` 不再用 undefined 覆盖工具名、忽略空 `replay_user`；`lib/toolSchema.ts` 兼容 `file_path`/`path` 两种参数名。
- 预览/截图脚手架：`scripts/visual/seed-sessions.mjs`（5 个稳定 id 的种子会话，覆盖成功/失败/长输出/检查点/多天分组）、`scripts/visual/preview.mjs` + `preview.ps1` + `stop.ps1`（自动选 JDK 21、起服务、打印亮/暗 URL；**注意**：本机 PATH 的 java 是 17，脚本已改为优先找 ≥21 的 JDK，或设 `MEWCODE_JAVA`/`JAVA_HOME` 指向 21）。用法见 `scripts/visual/README.md`。
- 已知回放边界：`replayFrames` 目前只回放 user/assistant/tool/checkpoint，审批/追问/差异/待办/思考等块不会从 JSONL 回放；因此正式种子截图不含这些块。

**验证**：`tsc --noEmit` 0 error；`vitest run` 30 files / 197 tests 全绿（含新增 `cards-ui.test.tsx`、`SearchPanel.results.test.tsx`、`sessionGroups.test.ts`，以及 `reduce`/`toolSchema` 补充用例）；`vite build` 成功；`gradlew shadowJar -x test` 成功。实机 1280×800 亮/暗截图见 `docs/03-frontend/screenshots/m6a-{light,dark}-*.png`：
- 正式种子会话（`m6a-{light,dark}-01…04/05`）：总览、工具成功卡、失败输出、检查点 + 回滚浮层、长输出、最终 Markdown/表格/代码块；
- 另用临时的卡片验收页（vite dev，截完已删）实机核了 `m6a-{light,dark}-06-cards.png`（Banner/审批卡/追问卡/待办面板）与 `07-diff.png`（CodeMirror 并排 Diff），渲染与亮暗对比正常。

**已知取舍/待确认**：
- Header 汉堡按钮在桌面也保留（可折叠会话栏），不隐藏。
- 工具卡内长内容（代码/输出）内部滚动，外层卡片不无限拉高；长输出默认折叠/截断需按实际内容验收。
- 搜索命中按 M5 规格：结果 snippet 内关键词高亮 + 点击后滚动定位并让消息块高亮 1.5s；规格未要求消息正文内逐词 `<mark>`，本次未加。
- M6-B 的会话重命名/删除/置顶、审批 allowAlways、追问多选/header、搜索弹层、右上下文面板仍未做。

## 9. M6-B 实现记录（2026-12-18）

**范围确认**（用户 2026-12-18 决定）：本轮做原清单的 **2（审批/追问交互控制）+ 3（搜索高亮/浮层/跳转）+ 4/5 组合**（右上下文/工作台面板 + 状态栏升级，前端为主、后端补回放数据）；**1（会话重命名/删除/置顶/归档、`@文件` 文件列表补全）留作下一批**。

**已落地**：

- 审批卡 / 追问卡（前端 `ApprovalCard.tsx`、`QuestionCard.tsx`、`lib/approval.ts`、`App.tsx`、`stores/reduce.ts`）：待决三操作（允许一次/始终允许/拒绝）；「始终允许」展示后端下发的规则预览（`patternPreview`）；拒绝可填「告诉模型怎么改」反馈并确认/取消；提交中禁用并在失败时展示错误与「重试」；`409` 视为已结算（置灰并展示结论）；历史回放按 `settle` 记录置灰。追问卡支持 `header`、单选/多选、每题「其他」自由文本、整组提交与提交中/失败重试、提交后折叠摘要、观察窗只读；答案编码与 Java TUI `AskUserDialog` 对齐（Other 独占、多选用 `, ` 连接）。
- 后端配合（`ApprovalRegistry.java`、`StreamingExecutor.java`、`RemoteServer.java`、`EventCodec.java`、`agent/AgentEvent.java` 等）：审批 allowAlways 规则与拒绝反馈回传模型，审批/追问事件字段与前端契约统一，追问答案编码解析。
- 搜索（`SearchPanel.tsx`、`SearchPanel.test.tsx`、`lib/sessionGroups.ts`、`styles/search.css`）：`Ctrl/⌘+K` 聚焦搜索框；结果浮层按会话分组、显示角色与命中数、snippet 内 `<mark>` 高亮；键盘上下选择 + 回车跳转；点击命中跳到对应消息并定位高亮；点击外部或 Esc 收起（命中后不自动收起，保留键盘循环）。
- 右工作台面板（`RightPanel.tsx`、`DiffView.tsx`、`styles/panel.css`、`stores/reduce.ts`、`types/protocol.ts`）：四个页签「步骤 / 文件 / 上下文 / 待办」，标题显示步数与文件数；文件变更可展开查看行级 diff，面板内统一用单栏（`DiffView mode="unified"`）并隐藏重复 head、长行换行不横向裁剪；上下文页展示上下文窗口占比、累计/本轮 Token 与逐轮用量；待办页显示完成进度；面板可收起/展开（含 `aria` 状态）。
- 回放与后端数据补齐（`RemoteServer.java`、`FileHistory.java`、`FileChangeProbe.java`、`SessionManager.java`、`events.md`）：`replayFrames` 回放 `file_change`（含统一 diff 所需的 before/after 与路径状态），新增 `.changes.jsonl` 侧车与 `context_usage` 事件、`switchToSession` 后补发 `context_usage`，使历史会话在真实预览中可还原「文件 / 上下文」数据。
- 状态栏（`StatusBar.tsx`、`styles/global.css`、`stores/ui.ts`）：消息区与输入框之间新增紧凑状态条（会话 id/日期 · 块数 | 本轮用量 | 累计 ↑↓ | 上下文进度条 + 百分比 + 已用/窗口 | 展开）；展开后显示逐轮用量与详情；窄屏自适应。
- 顺带修复（真实浏览器验收发现）：`QuestionCard` 纯文本题输入时在 `setState` updater 里延迟读取 `e.currentTarget.value`，事件结束后 `currentTarget` 为 `null` 导致整页 React 树崩溃；改为在事件处理器内先取值，并补回归单测 `cards-ui.test.tsx`（无选项纯文本题输入并提交）。

**验证**（2026-12-18）：

- `tsc --noEmit`：0 error。
- `vitest run`：31 files / 290 tests 全绿（含新增/更新的 Approval、Question、SearchPanel、RightPanel、StatusBar、DiffView、App 历史回放用例）。
- `gradlew test`：全绿；`gradlew shadowJar -x test`：成功；`vite build`：成功。
- 真实浏览器 1280×800 亮/暗预览（`scripts/visual/preview.mjs --port 19077 --fresh`，种子 5 会话）验证：三栏布局、右面板四页签、文件统一 diff（`scrollWidth == clientWidth`，长行正常换行）、上下文逐轮用量、待办进度、状态栏紧凑/展开、搜索浮层与跳转、以及审批/追问各交互态。
- 截图（`docs/03-frontend/screenshots/`）：
  - `m6b-light-approval-question.png` / `m6b-dark-approval-question.png`：审批卡（待决/已允许/已拒绝）与追问卡（单选/多选/文本、已提交摘要）亮暗全貌；
  - `m6b-light-approval-reject.png`：拒绝反馈展开；`m6b-light-approval-error.png`：提交失败与重试；`m6b-light-question-filled.png`：多选题与自由文本作答；
  - `m6b-light-rightpanel-diff.png` / `m6b-dark-rightpanel-diff.png`：真实预览中的三栏全貌与右面板文件 diff。
  - 说明：审批/追问卡无法由当前 `replayFrames` 回放（未持久化审批/追问记录），上述卡片截图用临时 Vite 验收页（与真实应用共用 `theme` 与 `global.css`/`cards.css`）实机截取，截完已删除该临时页；其余截图来自真实预览种子。

**已知边界 / 下一批**：

- 原清单第 1 项（会话重命名/删除/置顶/归档、后端 `PATCH/DELETE /sessions/{id}`、`@文件` 补全）本轮未做。
- 审批/追问未写入会话 JSONL，历史会话只能通过回放数据中的 settle 记录置灰，无法回放当时的问题/选项/审批结论详情。
- 搜索命中后浮层保持打开（点外部/Esc 关闭）是键盘循环测试的既有契约；`Ctrl/⌘+K` 组合键在自动化浏览器中未按键验证（由单测覆盖）。

## 10. M6-C 实现记录（2026-12-20）

**范围确认**（用户 2026-12-19 决定）：本轮做原清单的 **1（会话管理：重命名/置顶/归档/删除 + 只读观察窗 + `@文件` 补全）**，并把 **审批/追问持久化并支持历史回放**。

**已落地**：

- 后端会话管理（`SessionManager.java`、`RemoteServer.java`、`SessionSearch.java`、`FileLister.java`、`SessionHubs.java`）：
  - 侧车 `<sid>.meta.json` 保存 `{title, pinned, archived}`；`title` 优先于「首条 user 记录」的派生标题，空串恢复默认标题；置顶与归档互斥（归档自动取消置顶，置顶自动取消归档）；
  - `PATCH /sessions/{id}`：接受 `{title?, pinned?, archived?}`（未知字段忽略），非对象 body 400 `invalid_request`、未知会话 404 `unknown_session`；200 返回 `{sessionId,title,updatedAt,messageCount,current,pinned,archived}`；
  - `DELETE /sessions/{id}`：非当前会话 `{ok:true, deleted:true}`；删除当前空闲会话时新建/切到最新会话并广播 `connected`（响应带 `currentSessionId`）；当前会话 busy 返回 409 `{"error":"busy"}`；未知 404；
  - `GET /files?q=&limit=`：工作目录文件列表（跳过 `.git`/`.mewcode`/`node_modules`/`build`/`dist` 等依赖、构建、缓存目录与符号链接，扫描上限 5000 文件、深度 8），POSIX 相对路径；匹配为大小写不敏感路径子串，排序为路径前缀 → 文件名前缀 → 包含（同档按长度、字典序）；`limit` 默认 20、钳制 1..50；返回 `{files:[...]}`；
  - `/sessions` 仍按 mtime 倒序（置顶/归档分组由前端完成）；`messageCount` 与 `SessionSearch` 均不把审批/追问记录当普通消息。
- 审批/追问持久化与回放（`SessionManager.java`、`RemoteServer.java`、`ApprovalRegistry.java`、`StreamingExecutor.java`、`AgentEvent.java`）：
  - 审批/追问以 `role:"system", type:"permission"|"ask_user"` 写入会话 JSONL；实时广播 `permission_request`/`permission_settled`、`ask_user`/`ask_user_settled`；`settledPermissions` 值 `allow|allowAlways|deny`；
  - `replayFrames` 将成对记录回放为 `permission_request`+`permission_settled` / `ask_user`+`ask_user_settled`；历史卡片置灰，可展示结论、拒绝反馈与已提交答案；重复提交审批幂等忽略（不写不播）；`POST /approvals/{id}` 成功保持 `{"ok":true}` 旧契约；
  - 协议文档升级：`docs/02-protocol/events.md` v1.6（审批/追问记录与回放帧、`settledPermissions`、`context_usage` 等）、`docs/02-protocol/transport.md` v1.6（`PATCH/DELETE /sessions/{id}`、`GET /files` 等）。
- 前端（`Shell.tsx`、`Composer.tsx`、`App.tsx`、`RightPanel.tsx`、`lib/api.ts`、`lib/observe.ts`、`stores/reduce.ts`、`types/protocol.ts`、`styles/`）：
  - 侧栏分组：置顶 / 今天 / 更早 / 已归档（默认折叠，带计数）；会话行「…」菜单：重命名（行内输入，Enter 保存/Esc 取消）、置顶/取消置顶、归档/取消归档、在新窗口打开（只读）、删除会话；菜单支持键盘操作；
  - 删除确认弹层：标题/说明、取消/删除；提交中禁用并显示「删除中…」，失败保留弹层并展示错误可重试；当前会话被删后自动切到后端返回的新当前会话；
  - 只读观察窗：`?observe=1&session=<id>`（桌面壳 `mewcodeDesktop.openObserve`，浏览器退回 `window.open`），固定被观察会话、隐藏输入/发送/重命名/删除/终端/回滚等写操作，顶部显示「只读」徽标；
  - `@文件` 补全：光标前 `(?:^|\s)@query` 触发浮层（邮箱 `a@b` 不触发），防抖查询 `GET /files`、丢弃过期响应；方向键/鼠标选择、Enter/Tab 替换为 `@path `、Esc/失焦关闭；支持加载中/无匹配/失败重试状态；
  - 审批/追问历史回放视图（依赖后端成对帧）：结算卡片置灰并展示结论、反馈与答案；审批卡保留「始终允许」规则预览。
- 种子与预览脚手架（`scripts/visual/seed-sessions.mjs`、`scripts/visual/README.md`）：
  - 5 个种子会话 id 按运行日生成；富内容会话末尾追加 3 条审批（允许一次/始终允许/拒绝+反馈）与 1 组追问（单选/多选/纯文本「备注」）；`*.meta.json` 示例（昨天置顶、最旧归档）；工作目录 9 个样例源码文件供 `@` 补全与右面板「文件」；
  - README 补充 M6-C 种子、回放能力与不可回放块说明（thinking/error/plan_mode/compact/elapsed）。

**验证**（2026-12-20）：

- 前端：`tsc --noEmit` 0 error；`vitest run` **31 files / 361 tests 全绿**（新增/更新会话管理、只读、`@` 补全、审批/追问回放、`GET /files` 与 App 集成用例）。
- 后端：`gradlew test --offline --no-daemon` **BUILD SUCCESSFUL**，测试报告 80 files / **506 tests / 0 failures / 5 skipped**（新增 27 项，覆盖在 `SessionManagerTest`、`SessionSearchTest`、`FileListerTest`、`RemoteServerTest`、`RemoteReplayTest`、`RemotePayloadTest`、`SessionFileChangeTest` 等）。
- 构建：`vite build` 成功；`gradlew shadowJar` 成功；预览启动时校验 jar 内嵌 `web/index.html` 与 `frontend/dist/index.html` 一致。
- 真实浏览器 1280×800 亮/暗预览（`node scripts/visual/preview.mjs --port 19077 --fresh --skip-build`，种子 5 会话，每次重播种后重测）：
  - 亮色：会话菜单 → 重命名（改名验收测试）→ 置顶 → 归档/取消归档与折叠展开 → 在新窗口打开（只读）→ 删除非当前 → 删除当前（红字确认弹层，删除后自动切到新会话）；`@` 补全（`@` 弹出、`@high` 过滤到 `src/lib/highlight.ts`、Enter 应用、浮层关闭）；审批/追问历史回放（已允许/始终允许/已拒绝+反馈/已提交答案，历史态置灰）。
  - 暗色：总览、用户气泡/检查点/工具卡、会话菜单、删除确认弹层、`@` 补全浮层；与亮色一致。
- 截图（`docs/03-frontend/screenshots/`，20 张）：
  - 亮色：`m6c-light-01-overview.png`、`02-replay-approvals`、`03-session-menu`、`04-rename`、`05-renamed`、`06-pinned`、`07-archived`、`08-archived-expanded`、`09-delete-dialog`、`10-deleted`、`11-delete-current-dialog`、`12-current-deleted`、`13-mention`、`14-mention-filter`、`15-mention-applied`；
  - 暗色：`m6c-dark-01-overview.png`、`02-top`、`03-session-menu`、`04-delete-dialog`、`05-mention`。

**已知边界 / 备注**：

- 置顶/归档分组由前端计算；`/sessions` 仍按 mtime 倒序，故置顶组内也是 mtime 倒序；
- 删除当前 busy 会话返回 409 `busy`，由前端提示；删除当前空闲会话会自动新建/切换到最新会话；
- 只读观察窗不提供写操作；历史回放不还原实时 thinking/错误/计划模式/压缩/工具耗时（同 M6-A/B，见 `README`）；
- 审批/追问历史帧为成对回放，历史卡片只读置灰；`answers` JSON 键序不保证（前端按问题标题匹配）；`CrashLogTest` 需在可写 `.mewcode` 环境运行（本次完整权限下全绿）；
- 自动化浏览器中 `Ctrl/⌘+K` 未按键验证（由单测覆盖，沿用 M6-B 说明）。
