# 事件契约 v1.15（高级设置、智能体三开关与联动、递归深度、Skills/记忆/自定义 Agent、插件与机器人已实现）

> 状态：**v1.15（2026-12-28：递归深度与 v0.2.0/v0.3.0——`connected`/`model`/`agent_settings`/`subagents` 事件新增 `maxSubagentDepth` 与 `configured.maxSubagentDepth`（§3.7）；插件包与 IM 机器人不新增 SSE 事件类型，REST 契约见 transport §5.15–§5.17；`/config/reload` 成功后按既有事件广播）；v1.14（2026-12-27：高级设置与智能体三开关——`connected`/`model`/`agent_settings`/`subagents` 事件新增有效三值 `subagentsEnabled`/`coordinatorMode`/`forkEnabled` 与 `configured` 原始配置（§3.7），`POST /agents` 见 transport §5.14）；v1.13（2026-12-27：推理等级不新增事件类型；`connected` 与 `model` 事件 data 新增 `reasoningEffort`（`""` / `low` / `medium` / `high`），REST `POST /model/reasoning` 见 transport §5.13）；v1.12（2026-12-26：v1.9 `replay_user` 增 `images`/`files` 与回放锚点、`truncate` 截断时间线、`clear` 兼作回滚撤销清屏重放；v1.12 运行中引导由 `replay_user {text, record}` 实时注入表达，不新增事件类型；v1.11 会话分叉不新增事件，切换会话沿用 `clear`+完整回放；图片/附件、消息编辑/重新生成、回滚撤销、会话分叉、运行中引导的 REST 契约见 [transport.md](transport.md) §5.2、§5.9–§5.11）**；v1.6 起审批/追问结算落盘与成对回放见 §3.5。v1.0 字段与命名仍冻结。此后只允许"加字段/加类型"，不允许改名或改语义。
> 上位文件：[spec-visual-v1.md](../03-frontend/spec-visual-v1.md)；选型依据：[frontend-selection-checklist.md](../frontend-selection-checklist.md) §1.5、§4
> 机器可读版本：`schema/`（待生成）；本文与 schema 冲突时以 schema 为准。

## 1. 传输分工（一句话规则）

**Agent 事件只走 SSE 下行；WS 只承载上行指令，永不回显事件；请求-响应型操作（审批答复、发消息）走 REST。**

| 通道 | 用途 | 不用它做什么 |
|---|---|---|
| `GET /events`（SSE） | 全部下行事件，带 `id` = `seq` | 不作为上行，不承载审批答复 |
| `WS /ws` | 只上行：中断、追加输入、终端按键 | 不回显事件，不重复下发 |
| `POST /messages` | 用户发消息 | 不返回事件流 |
| `POST /approvals/{id}`、`GET /approvals` | 审批答复 / 查询未决项 | 不阻塞等待 |
| `GET /healthz` | 壳层就绪探测 | — |

理由：上行要低延迟与顺序（WS），下行要断线重连与补发（SSE 自带 `Last-Event-ID`）。两条通道各管一个方向，从结构上消除双发、去重与乱序。

## 2. 帧格式

现状是 `{type, data}`，无序号、无会话标识、无时间戳。目标 v1：

```json
{
  "type": "tool_use",
  "seq": 1042,
  "sessionId": "s_20261207_ab12",
  "ts": 1767000000123,
  "data": { }
}
```

| 字段 | 必有 | 语义 |
|---|---|---|
| `type` | 是 | 事件类型，蛇形命名，稳定不变 |
| `seq` | 是 | 服务端分配，会话内单调递增、不跳号；**全局唯一顺序源** |
| `sessionId` | 是 | 事件所属会话；前端按它路由，A 会话事件不得进入 B |
| `ts` | 是 | 服务端毫秒时间戳，仅用于展示，不用于排序 |
| `data` | 是 | 类型专属负载；无负载时为 `{}`，不省略 |

`seq` 规则：从 1 开始；服务端只增不减；同一 `seq` 永不重复下发；环形缓冲按会话保留最近 N 帧（建议 2000，待定）。**前端只能以 `seq` 判断连续性**，不得依赖时间戳。

## 3. 下行事件

### 3.1 已有（沿用，补字段）

| type | data 字段 | 语义 |
|---|---|---|
| `connected` | `session`, `cwd`, `reasoningEffort`, `subagentsEnabled`, `coordinatorMode`, `forkEnabled`, `maxSubagentDepth` 等 | 建连后首个事件；可重复下发（`serverVersion` 曾列、实现未下发，已删）；`reasoningEffort` 为 `""`（默认）或 `low`/`medium`/`high`（v1.13）；v1.14 起 `subagentsEnabled`/`coordinatorMode`/`forkEnabled` 为**有效值**（见 §3.7）；v1.15 起含 `maxSubagentDepth`（0–5，默认 1） |
| `model` | `model`, `provider`, `models`, `contextWindow`, `protocol`, `reasoningEffort`, `subagentsEnabled`, `coordinatorMode`, `forkEnabled`, `maxSubagentDepth` | 当前模型/推理等级/智能体开关/递归深度变化后广播（`POST /model`、`POST /model/reasoning`、`POST /config/reload`、`POST /agents`、`POST /subagents` 成功时）；v1.13 起含 `reasoningEffort`；v1.14 起含有效三值；v1.15 起含 `maxSubagentDepth` |
| `subagents` | `enabled`, `subagentsEnabled`, `coordinatorMode`, `forkEnabled`, `maxSubagentDepth`, `configured{subagentsEnabled, coordinatorMode, forkEnabled, maxSubagentDepth}` | v1.14 兼容旧事件：`enabled` 同 `subagentsEnabled`；其余为有效值；`POST /subagents`、`POST /agents`、`POST /config/reload` 成功时广播（`model` 事件同时更新）；v1.15 起含 `maxSubagentDepth` 及 `configured.maxSubagentDepth` |
| `agent_settings` | `subagentsEnabled`, `coordinatorMode`, `forkEnabled`, `maxSubagentDepth`, `configured{subagentsEnabled, coordinatorMode, forkEnabled, maxSubagentDepth}` | v1.14：智能体三开关变化后广播；三值为有效值，`configured` 为配置/运行时存储的原始值（与有效值可能因联动规则不同，供设置页提示配置漂移）；v1.15 起增 `maxSubagentDepth`（生效值）与 `configured.maxSubagentDepth`；`POST /agents`、`POST /subagents`、`POST /config/reload` 成功时广播 |
| `commands` | `commands[]` | 可用命令列表 |
| `stream_text` | `text` | 助手增量文本；需按 `seq` 拼接到当前助手消息 |
| `thinking_text` | `text` | 思考增量文本 |
| `stream_end` | `text`（本段全文） | 一段流式文本结束；可多次出现 |
| `tool_use` | `toolId`, `toolName`, `args`（回放时另带 `record`） | 工具开始；`toolId` 为本次调用唯一标识 |
| `tool_result` | `toolId`, `toolName`, `output`, `isError`, `elapsed`（回放时另带 `record`） | 工具结束 |
| `permission_request` | `id`, `toolName`, `description`, `patternPreview`（回放时另带 `record`，见 §3.5） | 审批请求；`patternPreview` 是点「始终允许」后实际会写入本地规则的精确模式（与落盘规则同一来源，无对应内容时为空串）。超时（实现为 5 分钟）后自动 DENY，**不**另发 `approval_expired`/`approval_cancelled` |
| `ask_user` | `id`, `questions[{question, header, options: string[], multiSelect}]`（回放时另带 `record`，见 §3.5） | 追问请求；`header` 缺省为空串，`options` 为选项 label 数组，`multiSelect` 表示是否可多选。`Option.description` 仍不过 Web 通道 |
| `file_change` | `path`, `kind`(create/modify/delete), `before`, `after`, `toolId` | 结构化文件变更（全量 before/after，空串兜底）；实时广播并落盘 `.changes.jsonl` 侧车，回放时按 `toolId` 紧随所属工具块补发（§3.4.4） |
| `turn_complete` | `turn` | 一轮结束 |
| `loop_complete` | `totalTurns` | 整个循环结束 |
| `usage` | `inputTokens`, `outputTokens`, `cacheReadTokens?`, `cacheWriteTokens?` | 用量；缓存字段待定 |
| `error` | `message`, `code?` | 错误；`code` 待定 |
| `compact` | `message`, `summaryChars`, `keepCount`, `beforeTokens`, `afterTokens` | 上下文压缩提示 + 压缩指标（详见 §3.4） |
| `retry` | `reason`, `waitMs` | LLM 重试提示 |
| `system` | `message` | 系统提示文本 |
| `command_done` | `{}` | 命令执行完成（替代超时猜测） |
| `clear` | `{}` | 清空当前会话视图并切到**新会话**：服务端给 `/clear` 分配新 `sessionId`（新记录空间/新事件总线），旧会话文件原样保留、可 `/resume` 回来。旧总线上紧接着还会下发一条 `connected`（新会话 id），前端据此切换（transport.md §5.3.2） |
| `replay_user` / `replay_assistant` | `text`, `record`（另见 §3.6：`replay_user` 可带 `images?`/`files?`） | 历史回放（实现与前端均按 `text`，旧写 `content` 已更正）；`record` 为 0-based 记录下标（§3.4.3） |
| `pong` | `{}` | 应用层心跳应答 |

### 3.2 新增（v1 必须）

| type | data 字段 | 语义 | 服务的需求 |
|---|---|---|---|
| `tool_output_chunk` | `toolId`, `chunk`, `stream`(stdout/stderr) | 工具执行中的增量输出（Bash 流式管道已接产生点） | F8 |
| `todo_update` | `items[{id, content, status(pending/in_progress/completed), priority?}]` | 待办整表更新（每次都是完整列表，不是增量） | spec-m4 B2 |
| `mode` | `mode`(`plan`/`default`) | 计划模式进入/退出通知；前端据此显示「计划模式（只读）」徽章。重放不含该事件，刷新后按默认处理 | spec-m4 B5 |

### 3.3 预留（v1 不下发，前端须忽略）

`plan_update`、`subagent_progress`、`a2ui_chunk`、`resync_required`。

终端下行帧（`terminal_ready`/`terminal_output`/`terminal_exit`/`terminal_error`）走 `/terminal` WS，**已实现**，契约见 [transport.md](transport.md) §10。

`file_change` 已接产生点（阶段 4），`context_usage` 已实现（阶段 5，见 §3.4）；仅 `approval_expired`、`approval_cancelled` **仍是契约、实现未接**（审批超时只自动 DENY，不下发过期事件）。

### 3.4 v1.4 新增事件（阶段 5 D 方向）

字段以**当前实现**为准；v1.0 冻结字段一个没动，只加类型/字段。

#### 3.4.1 新增类型

| type | data 字段 | 语义 |
|---|---|---|
| `checkpoint` | `id`, `recordCount`, `userText`, `ts`, `files[]` | 每轮正常完成后生成的检查点。`id` 会话内自增且稳定；`ts` 为毫秒 epoch（与帧头 `ts` 同单位）；`recordCount` 为该检查点对应的对话记录数（记录空间见 §3.4.3）；`files[]` 为纳入快照的已跟踪文件路径。会话激活/重放时也按记录位置补发，前端据此在时间线上插入分隔标记 |
| `rewind` | `id`, `mode`, `userText`, `recordCount` | 回滚成功的**实时**通知（不重放、不落盘）。`id` 为回滚到的检查点；`mode` ∈ `code_and_conversation` / `conversation_only` / `code_only`；`recordCount` 为该检查点的记录数（**不是被删掉的条数**：`code_only` 时 REST 的 `truncatedRecords` 恒为 0，但本字段仍是检查点记录数） |
| `context_usage` | `used`, `window` | 每轮结束、回滚后各下发一次。`used` 是按当前对话消息估算的 token 数，`window` 是模型解析出的上下文窗口；统计失败只记日志、不发事件，不影响正常回合 |

#### 3.4.2 扩展字段

| type | 新增字段 | 语义 |
|---|---|---|
| `compact` | `summaryChars`, `keepCount`, `beforeTokens`, `afterTokens`（外加原有 `message`） | 压缩摘要字符数、原样保留的近期消息条数、压缩前后 token 估算。自动压缩与手动 `/compact` 成功都发此事件；手动成功不再用 `system` 消息承载压缩结果（跳过/失败仍发 `system`/`error`） |
| `replay_user` / `replay_assistant` | `record` | 回放锚点：0-based 记录下标（§3.4.3）；实时发送的用户消息帧不带该字段（例外：v1.12 运行中引导注入的 `replay_user` 实时帧带 `record`，见 §3.6） |
| `tool_use` / `tool_result` | `record` | 同上，**仅回放时**带；实时工具帧不带 |

#### 3.4.3 `record` 与 `recordCount` 的口径

- 下标空间 = `SessionManager.loadSession` 返回的记录列表（从 0 开始）：读会话 JSONL 时跳过空行、坏行、**既无文本又无工具块**的记录，所以**不是 JSONL 物理行号**。
- 检查点的 `recordCount`、回放帧的 `record`、搜索命中的 `record` 全部同一口径。
- 搜索命中的 `record` 可能指向工具/系统记录：它们没有独立的可见块，前端跳转按"第一个 `record >= 命中值` 的块"定位，落点通常是后一条用户/助手消息；命中片段仍在搜索面板展示。
- **已知漂移**：写入检查点时取的是会话 JSONL 的**物理非空行数**；正常情况下它等于 `loadSession` 下标，但 `max_tokens` 恢复可能多写空 assistant 记录（`loadSession` 会跳过），此时 `recordCount` 会略大于真实下标，检查点在时间线上的插入位置也跟着后移同样行数。

#### 3.4.4 回放限制

- `GET /sessions/{id}/messages` 只返回**本进程 SSE 环形缓冲**；进程重启后缓冲为空。
- 重启后首次激活/恢复会话时，服务端从磁盘重放 `replay_*`、`tool_use`/`tool_result`、`checkpoint` 与 `file_change`，但**不重放** `compact` / `usage` / `context_usage`（这些帧只存在于进程内缓冲，未落盘）。因此刷新后压缩分隔条与上下文占用条会消失，这是已知取舍；`/usage` 的累计值来自 `.usage.jsonl` 侧车，重启后仍在（见 [transport.md](transport.md) §5.6）。
- `file_change` 回放锚点：会话主日志没有它的记录位，变更落在 `<sid>.changes.jsonl` 侧车；回放时按 `toolId` 挂回所属工具块——某条记录的 `tool_use`/`tool_result` 帧发完后，紧跟补发 `toolId` 命中的 `file_change`（侧车顺序不参与定位）；对不上任何工具块（含 `toolId` 为空）的变更在全部记录回放完后兜底补发。旧会话没有侧车时为空列表，回放序列与 v1.4 完全一致。
- **`/resume` 与 activate 是同一条回放路径**：输入框里的 `/resume <n|id>` 走 `RemoteServer.switchToSession` → `replayFrames`，与 `POST /sessions/{id}/activate`、重启后首次激活完全一致——消息帧用 `text` 键、带 0-based `record` 锚点，按序回放 `tool_use`/`tool_result`，并在 `recordCount` 对应消息之前补发 `checkpoint`。`/resume` 还会切换事件总线（`GET /sessions/{id}/messages` 与之后的实时 SSE 都指向目标会话），并通过旧总线上的 `clear` + `connected`（新会话 id）通知客户端重连；对当前会话重复 `/resume` 与 activate 一样不重建/不重放。
- 回放帧的生成是纯逻辑（`RemoteServer.replayFrames`），由 `RemoteReplayTest` 锁住 `text` 键、`record` 锚点、检查点插入位置与工具帧顺序，防止再次出现"Web UI `/resume` 空块"这类跨端口径分叉。
- 互动记录（审批/追问）：v1.6 起主日志会追加 `type=permission` / `type=ask_user` 的 system 记录；回放时按 §3.5 成对发出 `permission_request`+`permission_settled` / `ask_user`+`ask_user_settled`，两条帧共用同一条记录的 `record` 下标。`publishHistory` 命中本进程历史缓存时跳过重灌，因此切走再切回不会重复出现这些帧。

### 3.5 v1.6 新增事件（审批/追问结算持久化与回放）

| type | data 字段 | 语义 |
|---|---|---|
| `permission_settled` | `id`, `response`(allow/allowAlways/deny), `feedback` | 审批**已结算**通知。实时：`POST /approvals/{id}` 或 WS `permission_response` 首次结算成功后，经当前会话事件总线广播一次（带 `seq`）；`feedback` 仅 `deny` 时可能非空，`allow`/`allowAlways` 恒为空串。重复/迟到的答复返回 `409 already_settled`，**不**重复广播、不重复落盘 |
| `ask_user_settled` | `id`, `answers{问题: 选项}` | 追问**已作答**通知。实时：WS `ask_user_response` 首次结算成功后广播一次（带 `seq`）；`answers` 的键是问题索引字符串（`"0"`、`"1"`…），值是所选选项 label（多选为前端约定格式）。重复结算忽略（不重复广播/不重复落盘） |

**回放语义（成对出现，`record` 指向同一条主日志记录）**

- 审批：首次结算落盘一条主日志记录
  `{"role":"system","type":"permission","content":"","ts":<epoch秒>,"permission":{"id","toolName","description","patternPreview","response","feedback"}}`。
  激活/恢复/`/resume` 回放时，对 `record` 为 `i` 的这条记录**先**发 `permission_request`（data `{"id","toolName","description","patternPreview","record":i}`），**紧接着**发 `permission_settled`（data `{"id","response","feedback","record":i}`）。两条帧共用同一 `record` 锚点（`i` = `SessionManager.loadSession` 的 0-based 下标，与 `replay_user`/`replay_assistant`、检查点同一口径，§3.4.3），前端据此把审批卡挂到时间线的同一位置并渲染为已结算态（`allowAlways` 可区分）。
- 追问：首次结算落盘一条主日志记录
  `{"role":"system","type":"ask_user","content":"","ts":<epoch秒>,"ask_user":{"id","questions":[{"question","header","options":["a","b"],"multiSelect"}],"answers":{"0":"a"}}}`。
  回放时**先**发 `ask_user`（data `{"id","questions","record":i}`），**紧接着**发 `ask_user_settled`（data `{"id","answers","record":i}`）。`questions` 的 JSON 形状与实时 `ask_user` 完全一致。
- **实时 vs 回放字段差异**：实时 `permission_request`/`ask_user` 不带 `record`；回放时 request/ask_user 与对应的 settled 帧都带 `record`。回放中的 `permission_settled`/`ask_user_settled` 是历史记录的重建，不是新的结算动作。
- **旧会话兼容**：v1.6 之前落盘的 JSONL 没有 `permission`/`ask_user` 记录（旧会话里只有 `replay_user`/`replay_assistant`、工具块与检查点），回放序列与 v1.5 完全一致，不会凭空出现 `permission_settled`/`ask_user_settled`；`GET /sessions/{id}/messages` 的 `settledPermissions`/`settledQuestions` 继续保留作为兜底。
- **已知取舍**：未结算的待办（进程崩溃或重启时还挂着、从未答复的审批/追问）不落盘也不恢复——只有已结算的成对记录会回放。互动记录 `content` 为空但带 `permission`/`askUser` 字段，`loadSession` 会保留、`rebuildConversation` 与跨会话搜索会跳过，不污染对话与搜索命中。

### 3.6 v1.7–v1.12 增量（图片/附件、消息编辑/重生成、回滚撤销、运行中引导）

| type | data 字段 | 语义 |
|---|---|---|
| `replay_user` | `text`, `record`（仅回放）, `images?`, `files?` | v1.7 起带图片时增加 `images: [{media_type, data}]`；v1.9 起带文件附件时增加 `files: [{id, name, media_type, size}]`（只含元数据，不含磁盘路径）；为空时省略对应键，纯文本帧形状严格保持 `{text}` / `{text, record}`。图片类附件在回放时物化为图片并入 `images`；文件块由前端按 `files` 渲染为附件卡片。实时帧不带 `record`；编辑/重生成/回滚撤销的重放帧带 `record` 锚点（编辑后的用户帧 `record = index`）。 |
| `truncate` | `{ "record": index }` | v1.9 新增，**仅实时**（不落盘、不重放）。消息编辑或重新生成被受理后、新的 `replay_user` 之前下发：`record >= index` 的用户/助手/工具/互动/检查点块，以及 `recordCount > index` 的检查点失效；前端收到后裁掉时间线对应块并清掉失效检查点，再接收随后的新回合帧。重复/乱序帧须幂等（找不到可截断块时原样返回）。 |
| `replay_user`（引导注入） | `{ "text", "record" }` | v1.12 运行中引导：Agent 在当前步骤（工具批次/回合）结束后把 `POST /messages {"guide":true}` 的纯文本作为普通 user 消息落盘并注入对话。**不新增 SSE type**：服务端先发 `stream_end`（若当前有未收尾的流式文本，`data.text` 为该段），再广播 `replay_user {text, record}`（形状同回放帧，`record` 为注入后的 user 记录下标）；随后同一回合继续 `stream_text`/工具/`turn_complete`/`loop_complete`。心跳/重放不单独标记“这是引导”；`guide` 请求失败语义见 transport §5.2（`400 invalid_guide`、`409 not_running`）。 |
| `clear` | `{}` | v1.9 起除 `/clear`（切新会话）外，`POST /sessions/{id}/rewind/undo` 成功也先发 `clear` 再发完整回放：清时间线/检查点后按恢复后的 JSONL 重放 `replay_user`/`replay_assistant`/`tool_use`/`tool_result`/`checkpoint` 与互动记录成对帧，最后补 `context_usage`。与 `/clear` 的区分：撤销回滚**不换会话**，随后的 `replay_*` 与 `record` 锚点指向原会话；`/clear` 之后旧总线还会紧跟 `connected`（新 sessionId）。 |

- 回放一致性：`replay_user` 的 `images`/`files` 只描述该消息实际可用的内容；附件字节缺失时跳过并记日志（不阻断回放）。`GET /sessions/{id}/messages` 的缓冲帧与 SSE 同构，带同样的 `images`/`files`。
- 编辑/重生成后的时间线：`truncate` → `replay_user(record=index)` → 正常 `stream_text`/`thinking_text`/`tool_use`/`tool_result`/`turn_complete`/`loop_complete`；检查点按记录位置重新补发。
- 运行动中引导后的时间线：`replay_user(record=n)` 出现在当前工具块之后、后续 `stream_text` 之前；前端按普通用户消息渲染（不打断正在流式的助手块，因为注入前已用 `stream_end` 收尾）。
- 回滚撤销后的 `checkpoint`：来自恢复后的 JSONL 与快照列表，`recordCount` 口径同 §3.4.3。
- `rewind` 事件本身字段不变（`id`/`mode`/`userText`/`recordCount`）；用于撤销的 `undoToken` 只在 REST `POST /sessions/{id}/rewind` 响应里返回，不进入 SSE 帧。

### 3.7 v1.14 增量（高级设置与智能体三开关联动）

- 有效值规则（Web/桌面/TUI/PrintMode 一致）：`effectiveCoordinator = coordinatorMode && subagentsEnabled`；`effectiveFork = forkEnabled && subagentsEnabled && !effectiveCoordinator`。关闭子智能体时协调者与 fork 均失效；开启协调者时 fork 失效。
- `agent_settings` 与 `subagents` 事件的 `coordinatorMode`/`forkEnabled` 是**有效值**，`configured` 是存储原始值；`POST /agents` 的 200 响应字段与 `agent_settings` data 一致（另带 `ok:true`）。
- 最小化保留旧 `subagents {enabled}`：旧客户端只读 `enabled` 仍可用；新前端以 `agent_settings` 为准。
- `POST /config/reload` 成功后固定广播 `model`；智能体开关变化时广播 `agent_settings`（子智能体存储值变化时同时广播旧 `subagents`）；命令表重建后广播 `commands`。
- P1（Skills / 自动记忆 / 自定义命令与 Agent）不新增事件类型：`/skills reload` 与每轮消息前检测到 Skill 目录变化时整体重建命令表并广播 `commands`；`LoadSkill` / `InstallSkill` 作为普通工具调用走 `tool_use` / `tool_result`（安装成功后命令表重建并广播 `commands`）；`Agent` 工具的 `subagent_type` 集合在启动与 `/config/reload` 时由 `.mewcode/agents/*.md` 重建。
- v1.15 递归深度：`maxSubagentDepth` 为生效值（0–5，默认 1），出现于 `connected` / `model` / `agent_settings` / `subagents` 及 `configured`；`POST /agents` 与 `/config/reload` 修改后按上述事件广播。`POST /agents` 响应与 `agent_settings` 结构一致（另带 `ok:true`）。
- v0.2.0/0.3.0 其余能力不新增 SSE 事件类型：代理、备份、插件、机器人的状态变更通过各自 REST 响应回显，`/config/reload` 成功后仍按既有 `model`/`commands`/`agent_settings` 等事件广播；插件产生的技能/命令/Agent/Hooks/MCP 生效后走既有工具与 `commands` 通道。

## 4. 上行指令

| type | data | 说明 |
|---|---|---|
| `user_message` | `content`, `conversationId?` | 发消息（REST `POST /messages` 为 v1 正式入口；WS 版本保留兼容） |
| `permission_response` | `id`, `response`(allow/allowAlways/deny), `feedback` | 建议走 `POST /approvals/{id}`；WS 与 REST 共用同一结算 helper，首次结算成功后落盘并广播 `permission_settled` |
| `ask_user_response` | `id`, `answers{问题: 选项}` | 首次结算成功后落盘并广播 `ask_user_settled`；重复结算忽略、不重复写盘/广播（部分回答是否允许待定） |
| `cancel` | `{}` | 中断当前生成 |
| `ping` | `{}` | 保活 |

## 5. 重放

- 客户端首次连接：`GET /events`，可选 `?lastEventId=<seq>`。
- 浏览器原生重连：`EventSource` 自动带 `Last-Event-ID`，服务端据此补发 `seq > lastEventId` 的帧。
- 补发只发缓冲区内仍存在的帧；超出缓冲区时下发 `resync_required`（**新增事件，需确认**），前端据此整会话重拉历史。
- 补发与实时推送不得重复：同一 `seq` 至多投递一次（服务端保证，前端以 `seq` 去重）。

## 6. 审批状态机

```
                 ┌──────────── allow / allowAlways / deny ────────────► answered
pending ─────────┤
                 ├──────────── 超时（默认 120s，待定）──────────────► expired
                 └──────────── 生成被中断 / 会话关闭 ──────────────► cancelled
```

- 只有 `pending` 可答复；对 `answered/expired/cancelled` 的答复返回 `409`。
- `GET /approvals` 返回该会话全部未决项，用于刷新/重连后恢复。
- 已结算审批的 verdict 取值：`ALLOW` → `allow`、`ALLOW_ALWAYS` → `allowAlways`、`DENY` → `deny`（`ApprovalRegistry.settledPermissionVerdicts()`，用于历史回放时把卡片置灰并区分「始终允许」）。
- 答复幂等：同一 `id` 重复提交返回首次结果，不二次执行。
- 结算持久化（v1.6）：首次结算成功后，服务端把审批详情与答复作为一条 `type=permission` 的 system 记录追加进会话主 JSONL（`SessionManager.savePermission`）并广播 `permission_settled`；追问同理（`type=ask_user` + `ask_user_settled`）。重启/激活后由主日志成对回放恢复卡片与已结算态（§3.5），`ApprovalRegistry` 仍只负责本进程内的未决项与首答幂等。

## 7. 错误码（REST）

| HTTP | code | 场景 |
|---|---|---|
| 400 | `bad_request` | 帧结构不合法 |
| 400 | `invalid_request` | `PATCH /sessions/{id}` 请求体不是 JSON 对象、字段类型不符或不可解析 |
| 401 | `unauthorized` | token 缺失/失效 |
| 404 | `not_found` | 会话或审批 id 不存在 |
| 404 | `unknown_session` | `PATCH`/`DELETE /sessions/{id}` 的会话未知（既非当前会话，也无主日志/meta） |
| 409 | `busy` | 当前会话正在流式执行时 `DELETE /sessions/{id}` |
| 409 | `already_settled` | 审批已答复/已过期 |
| 429 | `too_many` | 上行过频 |
| 500 | `internal` | 未分类 |
| 400 | `content_required` / `empty_message` | 文本、图片、附件全为空（`/messages` 用 `content_required`，编辑/重生成用 `empty_message`） |
| 400 | `invalid_message` | 编辑/重生成下标非法或目标不是真实 user 记录 |
| 400 | `invalid_guide` | 运行中引导请求带图片/附件或文本为空（`guide:true` 仅接受纯文本） |
| 409 | `not_running` | 运行中引导发出时 Agent 不在执行（空闲或刚结束的竞态；前端转为普通排队） |
| 400 | `too_many_images` / `too_many_attachments` / `image_invalid` / `image_too_large` / `invalid_attachment` / `attachment_too_large` | 图片/附件校验或上限失败（详见 transport §5.2、§5.9） |
| 404 | `attachment_not_found` | 附件引用或 `GET /attachments/{id}` 不存在 |
| 404 | `not_found` | 编辑/重生成目标记录不存在 |
| 409 | `busy` / `wrong_session` | 执行中或目标不是活动会话（编辑/重生成/回滚撤销/附件上限外的会话操作） |
| 410 | `snapshot_expired` / `undo_expired` | 检查点不存在或回滚撤销 token 已失效 |
| 500 | `edit_failed` / `undo_capture_failed` / `undo_failed` | 编辑截断失败 / 回滚前撤销状态捕获失败 / 撤销恢复失败 |
| 413 | `attachment_workspace_quota_exceeded` / `attachment_session_quota_exceeded` | 附件库工作区/单会话配额超限（`POST /attachments`、`POST /messages`；不落盘、不写会话日志、不触发回合，详见 transport §5.9） |
| 500 | `attachment_cleanup_failed` | 孤儿附件清理内部失败（`POST /attachments/cleanup`） |

> 实现权威清单与响应体形状见 [transport.md](transport.md) §5.4：REST 错误体是 `{ "error": "<snake_case>" }`（配置热重载例外为 `{ "ok": false, "error": "..." }`）；本表补充 v1.6–v1.10 新增场景，旧行保留为设计稿参考。

## 8. 兼容规则

1. `type` 只增不改；语义变更必须新类型（如 `tool_result_v2`）并双发一个版本周期。
2. `data` 只加字段，不删不改类型；前端必须容忍未知字段。
3. 未知 `type` 前端静默忽略并计数（便于发现协议漂移），不弹错。
4. 每个事件类型在 `schema/` 有对应 JSON Schema；快照测试锁住"字段集合 + 必填性"。
5. 旧会话回放不含 `permission_settled`/`ask_user_settled`（§3.5），前端不得假定每张审批/追问卡都有这两条新帧；新会话的成对帧也不应被当作新的实时结算事件重复处理。

## 9. 待定项（审批时逐条确认）

- [ ] 缓冲容量 N 与是否需要落盘（决定"刷新后能否恢复正在跑的任务"）
- [ ] 审批超时时长，以及超时后 Agent 侧的行为（拒绝？重问？）
- [x] `usage` 与 `context_usage` 是否合并为一个类型 —— **不合并**（阶段 5 已落地：`usage` 是逐轮 run 增量，`context_usage` 是当前上下文估算，口径不同）
- [ ] `resync_required` 是否引入
- [ ] 追问是否允许部分回答
- [x] `file_change` 的 `before/after` 是全量内容还是补丁 —— **全量内容**（M6-B：`toolId/path/kind/before/after` 落 `.changes.jsonl` 并随回放补发）
- [ ] 是否需要 `session_list` / `session_history` 的 REST 端点（F1 依赖）

## 10. 版本记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-07 | 冻结首版：帧格式、15 个下行 type、6 个上行指令、重放与审批状态机 |
| v1.1 | 2026-12-13 | 新增下行 `todo_update`（阶段 4 待办面板）；其余不变，旧客户端忽略未知 type 即可 |
| v1.2 | 2026-12-14 | `mode`（计划模式进入/退出）落地并为前端徽章所依赖；`tool_output_chunk` 接上 Bash 流式产生点 |
| v1.3 | 2026-12-14 | 终审对齐：`connected` 删 `serverVersion`；`replay_*` 字段 `content`→`text`；`ask_user` 明确为 `options: string[]`；`permission_request` 去掉未实现的 `expiresAt`；`terminal_*` 移出租留区并指向 transport §10 |
| v1.4 | 2026-12-15 | 阶段 5 D 方向：新增 `checkpoint`/`rewind`，`context_usage` 转已实现（§3.4）；`compact` 加 `summaryChars/keepCount/beforeTokens/afterTokens`；`replay_user`/`replay_assistant` 与回放期 `tool_use`/`tool_result` 加 `record` 锚点。终审勘误（同日）：`/resume` 回放与 activate 同路径（§3.4.4）；`/clear` 改为新会话语义（`clear` 行）；补 `recordCount` 物理行数漂移限制（§3.4.3） |
| v1.5 | 2026-12-18 | M6-B：`permission_request` 加 `patternPreview`；`ask_user` questions 加 `header`/`multiSelect`（options 仍为 label 数组）；`file_change` 落盘 `.changes.jsonl` 并按 `toolId` 随回放补发；已结算审批 verdict 区分 `allowAlways`；`file_change` before/after 定为全量内容 |
| v1.6 | 2026-12-20 | M6-C：新增 `permission_settled`/`ask_user_settled`（§3.5）；审批与追问结算结果分别以 `type=permission` / `type=ask_user` 的 system 记录追加进主 JSONL；激活/恢复/`/resume` 回放时成对发出 request+settled 并共用 `record` 锚点；回放字段新增 `permission_request`/`ask_user` 的 `record`；旧会话无记录时回放与 v1.5 一致 |
| v1.7 | 2026-12-24 | 图片输入：`replay_user` 增加可选 `images: [{media_type, data}]`（实时/磁盘回放同构）与 `record` 锚点；会话 JSONL user 记录落 `images`；压缩边界保留图片（§3.6） |
| v1.8 | 2026-12-25 | 配置热重载不改变事件类型；`model`/`subagents`/`permission_mode` 广播仍沿用既有类型（`POST /config/reload` 响应见 transport §5.8） |
| v1.9 | 2026-12-26 | 附件与消息操作：`replay_user` 增加可选 `files: [{id, name, media_type, size}]`（图片类附件的物化图片并入 `images`）；新增实时事件 `truncate {record}`（编辑/重新生成截断时间线）；`clear` 兼作回滚撤销的清屏重放；`rewind` 不变、REST 响应加 `undoToken`（§3.6、transport §5.10） |
| v1.10 | 2026-12-26 | 附件治理不影响事件类型；`DELETE /sessions/{id}` 回收独享附件、`POST /attachments/cleanup` 只清孤儿（transport §5.9、§5.3） |
| v1.11 | 2026-12-26 | 会话分叉不新增事件类型；`POST /sessions/{id}/fork` 成功后切到新会话，沿用 `clear` + 完整回放（与切换会话一致），`GET /sessions` 项增 `fork`（transport §5.11、§5.3） |
| v1.12 | 2026-12-26 | 运行中引导：不新增 SSE type；注入时先 `stream_end` 再 `replay_user {text, record}` 并继续同一回合（§3.6、transport §5.2） |
| v1.13 | 2026-12-27 | 推理等级：不新增事件类型；`connected` 与 `model` 事件 data 新增 `reasoningEffort`（`""`/`low`/`medium`/`high`）；REST `POST /model/reasoning` 见 transport §5.13 |
| v1.14 | 2026-12-27 | 高级设置与智能体三开关：`connected`/`model` 增有效三值；新增 `agent_settings`；`subagents` 事件增有效三值与 `configured`；联动规则见 §3.7、transport §5.14 |
| v1.15 | 2026-12-28 | 递归深度：`connected`/`model`/`agent_settings`/`subagents` 与 `configured` 增 `maxSubagentDepth`（0–5，默认 1）；`/config/reload` 与 `POST /agents` 变更时广播；代理、备份、插件、机器人为 REST 能力，不新增 SSE 类型（§3.7、transport §5.14–§5.17） |

## 附录：Java 侧对照（非规范，仅供实现参考）

| 契约 type | 现有 AgentEvent record |
|---|---|
| `stream_text` | `StreamText(text)` |
| `thinking_text` | `ThinkingText(text)` |
| （无下行） | `ThinkingComplete(thinking, signature)` |
| `tool_use` | `ToolUseEvent(toolId, toolName, args)` |
| `tool_result` | `ToolResultEvent(toolId, toolName, output, isError, elapsed)` |
| `turn_complete` | `TurnComplete(turn)` |
| `loop_complete` | `LoopComplete(totalTurns)` |
| `usage` | `UsageEvent(inputTokens, outputTokens)` |
| `error` | `ErrorEvent(message)` |
| `compact` | `CompactEvent(message)` |
| `retry` | `RetryEvent(reason, waitMs)` |
| `permission_request` | `PermissionRequestEvent(toolName, description, patternPreview, CompletableFuture<PermissionReply>)`（保留三参构造兼容旧调用点） |
| `ask_user` | `AskUserRequestEvent(questions, CompletableFuture<Map<String,String>>)` |
| `file_change` | `FileChangeEvent(path, kind, before, after, toolId)`；侧车记录 `SessionManager.FileChangeRecord(toolId, path, kind, before, after)` |
| `permission_settled`（回放重建） | 主日志 `SessionManager.PermissionRecord(id, toolName, description, patternPreview, response, feedback)`（`SessionMessage.permission`） |
| `ask_user_settled`（回放重建） | 主日志 `SessionManager.AskUserRecord(id, questions, answers)`（`SessionMessage.askUser`）；问题为 `SessionManager.QuestionRecord(question, header, options, multiSelect)` |

缺口：`seq`/`sessionId`/`ts` 需在桥接层注入；`context_usage` 已由桥接层直接构造 `{used, window}`（阶段 5）；`file_change` 已接产生点；仅审批超时/取消事件（`approval_expired`/`approval_cancelled`）**未实现**；`tool_output_chunk` 已接产生点；`permission_settled`/`ask_user_settled` 的实时产生点在 `RemoteServer.consumeAgentEvents` + `settlePermission`/`settleQuestion`，回放产生点在 `RemoteServer.replayFrames`。
