# 传输契约 v1.16（附件、消息编辑/重生成、回滚撤销、会话分叉、运行中引导、工作区文件读写、推理等级、高级设置与智能体开关、代理/备份/递归深度、插件与机器人已实现）

> 状态：**v1.0 已批准（2026-12-07）；v1.1 `/terminal` 终端帧；v1.2 观察模式；v1.3 终审对齐；v1.4 检查点/回滚/搜索/用量端点；v1.5 终端重开重绘；v1.6 `PATCH`/`DELETE /sessions/{id}`、`GET /files`、会话 `pinned`/`archived`/`title` 元数据与审批/追问结算事件；v1.7 图片输入；v1.8 配置热重载；v1.9 通用文件附件、消息编辑/重新生成、回滚撤销；v1.10 附件治理（配额/孤儿清理）；v1.11 会话分叉；v1.12 运行中引导 `guide`；v1.13 工作区文件读取/写入（预览与编辑）；v1.14 推理等级（provider `reasoning_effort` 与 `POST /model/reasoning`，DeepSeek 等 OpenAI 兼容接口优先）；v1.15 高级设置接线与智能体开关；v1.16 配置代理/备份导出导入/递归深度 `maxSubagentDepth`、插件包管理（`/plugins/*`）与 IM 机器人（`/bots/*`、`POST /bots/events/{name}`）（见版本记录）**。上位文件：[events.md](events.md)、[architecture.md](../01-architecture.md)
> 内容：端点表、SSE 细节、WS 帧、REST 约定、鉴权、生命周期时序、幂等与错误处理。
> 与 events.md 的分工：events.md 定义**事件语义**，本文定义**它们怎么在路上走**。

## 1. 端点总表

| 方法 | 路径 | 用途 | 谁调用 |
|---|---|---|---|
| `GET` | `/` | 托管前端单页 | 壳/浏览器 |
| `GET` | `/events` | SSE 下行事件流；带 `?session=<id>` 时跟随指定会话（观察模式） | 前端 |
| `WS` | `/ws` | 上行指令 | 前端 |
| `WS` | `/terminal` | 终端字节流（base64 帧，独立连接） | 前端（阶段 4） |
| `POST` | `/messages` | 发送用户消息（v1.12 `guide:true` 运行中引导） | 前端 |
| `POST` | `/approvals/{id}` | 审批答复 | 前端 |
| `GET` | `/approvals` | 查询未决审批 | 前端（重连/刷新时） |
| `GET` | `/sessions` | 会话列表 | 前端（F1） |
| `PATCH` | `/sessions/{id}` | 更新会话元数据（重命名/置顶/归档） | 前端（v1.6） |
| `DELETE` | `/sessions/{id}` | 删除会话（当前会话则重置为新会话；回收仅被该会话引用的附件） | 前端（v1.6） |
| `GET` | `/sessions/{id}/messages` | 会话历史 | 前端（F1，可选走重放） |
| `GET` | `/sessions/{id}/checkpoints` | 检查点列表（时间线分隔标记） | 前端（阶段 5） |
| `GET` | `/sessions/{id}/checkpoints/{cid}/preview` | 检查点预览（受影响文件清单） | 前端（阶段 5） |
| `POST` | `/sessions/{id}/rewind` | 回滚到检查点（对话/代码三档） | 前端（阶段 5） |
| `POST` | `/sessions/{id}/rewind/undo` | 撤销上一次回滚（按 rewind 返回的 `undoToken`） | 前端（v1.9） |
| `POST` | `/sessions/{id}/messages/{index}/edit` | 编辑用户消息并重发 | 前端（v1.9） |
| `POST` | `/sessions/{id}/messages/{index}/regenerate` | 重新生成用户消息的回复 | 前端（v1.9） |
| `POST` | `/sessions/{id}/fork` | 从指定用户消息分叉出新会话（复制前缀记录） | 前端（v1.11） |
| `POST` | `/attachments` | 上传图片/任意文件（base64，内容寻址） | 前端（v1.9） |
| `GET` | `/attachments/{id}` | 读取附件元数据与 base64 原文 | 前端（v1.9） |
| `POST` | `/attachments/cleanup` | 孤儿附件清理（`?dryRun=true` 只统计不删） | 前端/运维（功能 9） |
| `GET` | `/sessions/{id}/usage` | 会话 token 用量（逐轮 + 累计） | 前端（阶段 5） |
| `GET` | `/search` | 跨会话全文搜索 | 前端（阶段 5） |
| `GET` | `/files` | 工作区文件搜索（路径补全/过滤） | 前端（v1.6） |
| `GET` | `/files/read` | 读取工作区文本/图片（`?path=`）或附件内容（`?attachment=`） | 前端文件查看器（v1.13） |
| `POST` | `/files/write` | 写入工作区文本文件（`baseHash` 乐观锁） | 前端文件查看器（v1.13） |
| `POST` | `/model/reasoning` | 运行时切换推理等级（`low`/`medium`/`high`；空串=默认） | 前端/桌面端（v1.14） |
| `POST` | `/agents` | 运行时切换智能体三开关（子智能体/协调者/会话分叉）与递归深度，带联动校验 | 前端/桌面端（v1.15/v1.16） |
| `GET` | `/backup/export` | 导出工作区数据（及可选配置）为 zip 二进制 | 前端/桌面端（v1.16） |
| `POST` | `/backup/import` | 导入备份 zip（`mode=replace|merge`，`settingsOnly` 可选） | 前端/桌面端（v1.16） |
| `GET` | `/plugins` | 列出已安装插件、启用状态、组件统计与错误 | 前端/桌面端（v1.16） |
| `POST` | `/plugins/install` | 从路径（JSON `{"path"}`）或 zip 上传（`application/zip`）安装插件，`replace=true` 覆盖 | 前端/桌面端（v1.16） |
| `POST` | `/plugins/toggle` | 启用/停用插件 | 前端/桌面端（v1.16） |
| `POST` | `/plugins/uninstall` | 卸载插件并清理目录 | 前端/桌面端（v1.16） |
| `GET` | `/bots` | 查看机器人渠道脱敏状态 | 前端/桌面端（v1.16） |
| `POST` | `/bots/test` | 向指定渠道发送连通性测试消息 | 前端/桌面端（v1.16） |
| `POST` | `/bots/events/{name}` | IM 渠道入站回调；**免 Bearer 令牌**，仅凭渠道 token（`X-Bot-Token` 或 `?token=`）校验，未配置 token 一律拒绝 | 外部 IM 平台（v1.16） |
| `GET` | `/healthz` | 就绪探测 | 壳 |

**不做**：`GET /events` 之外的第二条下行通道；`WS` 上的事件回放；任何写操作走 `GET`。

> `GET /events?session=<id>`：不带参数 = 主窗口跟随当前会话；带参数 = 只读跟随指定会话（多窗口观察用）。未知会话 404；SSE 上从不接受写操作。

## 2. SSE 下行（`GET /events`）

### 2.1 帧

```
id: 1042
event: tool_use
data: {"type":"tool_use","seq":1042,"sessionId":"s_...","ts":1767000000123,"data":{...}}
```

- `id` = `seq`（十进制字符串）。浏览器据此自动带 `Last-Event-ID`。
- `event` = `type`，便于 EventSource 按类型订阅；不写 `event:` 视为 `message`。
- `data` 是**完整帧 JSON**（含 `type/seq/sessionId/ts/data`），不是裸 `data`。
- 多行文本必须编码为单个 JSON 字符串，禁止在 SSE 里出现裸换行。

### 2.2 连接与心跳

- 连接后 200ms 内下发 `connected`（含 `session`、`cwd`；`serverVersion` 未实现，已从契约删除）。
- 每 15s 下发 `: keep-alive` 注释行（或 `event: ping`），防止中间设备断连。
- `retry: 2000` 由服务端首帧给出，覆盖浏览器默认退避。
- 客户端**不**在断线时轮询；完全依赖 `EventSource` 自动重连 + 补发。

### 2.3 补发与重放

- 请求带 `Last-Event-ID: N` → 补发 `seq > N` 且仍在缓冲区内的帧，然后转实时。
- 缓冲区按会话保留最近 **N 帧**（默认 2000，待定）；超界下发 `resync_required`（待定是否引入）。
- **同帧不重复投递**：补发与实时推送之间以 `seq` 为界，服务端保证一次投递。
- 若 `Last-Event-ID` 比缓冲区最新值还新（客户端被回滚/换了后端），服务端从当前最新开始实时推送，并在首帧告知 `resync_required`。

### 2.4 边界

- 一个标签页一条 SSE；多标签页各自独立，`seq` 在会话内共享，不影响正确性。
- 单连接最长空闲不受限；服务端不主动关闭，除非进程退出。

## 3. WS 上行（`/ws`）

### 3.1 帧

```json
{ "type": "cancel", "data": {} }
```

- **没有 `seq`、没有 `sessionId` 回显**；WS 是纯指令通道。
- 服务端不回显事件；对无效指令回 `{"type":"command_error","data":{"code":"...","message":"..."}}`（仅此一种下行，且只回给该连接）。

### 3.2 指令

| type | data | 幂等 | 说明 |
|---|---|---|---|
| `user_message` | `content` | 否 | v1 主用 `POST /messages`；WS 版本保留兼容 |
| `cancel` | `{}` | 是 | 中断当前生成；无生成时为 no-op |
| `ping` | `{}` | 是 | 保活；回 `pong` 走 SSE 还是 WS 待定 |

连接鉴权：token 走 `?token=`（浏览器 WS 不能带 `Authorization` 头；服务只监听回环）。Javalin 的 WS 升级不走 HTTP `before` 链，服务端在 `onConnect` 校验 `Origin` 与 token，失败以 `1008` 关闭；非回环 Origin（含同 Host 的 DNS rebinding 情形）一律拒绝。

## 4. 鉴权与网络边界

1. 服务只 bind `127.0.0.1`，不可从局域网访问（N5）。
2. 启动生成**一次性 token**，有效期 = 进程生命周期；写入壳可读位置，前端随每个请求带上（`Authorization: Bearer <token>`）。
3. 校验 `Origin` 白名单：只允许回环 host（`127.0.0.1`/`localhost`/`::1`，端口不限）；无 Origin 的非浏览器客户端放行、由 token 兜底；`"null"` 不放行。WS 在 `onConnect` 复核同一策略。
4. 设置 CSP：默认 `default-src 'self'`；`img-src 'self' data:`；禁止 `unsafe-eval`。
5. token 现实上走 URL query（SSE `/events?token=`、WS `/ws?token=`）：浏览器 EventSource/WebSocket 带不了自定义头，这是阶段 1 的既定取舍；日志脱敏列为阶段 3 项。
6. 壳层 `nodeIntegration: false`、`contextIsolation: true`，仅通过 preload 暴露白名单方法。

## 5. REST 约定

### 5.1 审批

```http
POST /approvals/{id}
{ "response": "allow" | "allowAlways" | "deny", "feedback": "可选理由" }
```

- 200 → `{ "status": "answered", "response": "allow" }`
- 404 → 审批不存在；409 → 已答复/已过期/已取消（`code: already_settled`）。
- 幂等：同一 `id` 重复提交返回首次结果，不二次执行。
- `GET /approvals` → `{ "pending": [ {id, toolName, description, createdAt, expiresAt} ] }`，仅未决项。

### 5.2 消息

```http
POST /messages
{ "content": "…", "conversationId": "可选",
  "guide": true,                       // v1.12：运行中引导（仅纯文本；普通消息省略）
  "images": [ { "media_type": "image/png", "data": "<base64 原始字节，无 data: 前缀>" } ],
  "attachments": [ { "id": "<sha256>", "name": "可选", "media_type": "可选" } ] }
```

- 202 → `{ "accepted": true }`（不含 `seq`，实现如此；要 seq 用 `GET /sessions/{id}/messages`）；后续全部经 SSE 下发（服务端会先发一条 `replay_user` 进缓冲，刷新后可恢复用户气泡）。
- 生成中重复提交：**409**（`code: busy`），前端提示"上一轮还在执行"；带 `"guide": true` 的纯文本请求例外，见下条。
- **运行中引导（v1.12）**：请求体 `{ "content": "…", "guide": true }` 用于在 Agent 执行期间插话，当前工具批次/回合结束后由 Agent 作为普通 user 消息注入并继续，而不是排队等整轮结束。约束：只有纯文本——带 `images`/`attachments`（含空数组以外的任意值）或 `content` 为空白 → `400 {"error":"invalid_guide"}`；正在执行（`streaming` 且 Agent 运行中且队列接受）→ `202 {"accepted":true,"guide":true}`，不入待发送队列、不立即落盘；空闲/刚结束竞态 → `409 {"error":"not_running"}`（前端收到后转为普通待发送排队）。注入时 Agent 追加 user 记录并落盘，服务端先发 `stream_end`（若当前有流式文本）再广播 `replay_user {text, record}`（`record` 为该 user 记录下标），随后继续同一回合的 `stream_text`/工具/`turn_complete`/`loop_complete`；引导不产生新的 SSE 类型（events.md §3.6）。Agent 被取消时丢弃未注入的引导；前端带图片/文件的引导意图直接按普通待发送排队，不发送 `guide:true`。
- **图片（v1.7）**：`images` 可选；每个元素 `{media_type, data}`，`media_type` ∈ `image/png` / `image/jpeg` / `image/webp` / `image/gif`，`data` 为原始字节的 base64（不带 `data:` 前缀）。最多 **4** 张，每张解码后 ≤ **5 MiB**（5×1024×1024 字节）。
- **附件（v1.9）**：`attachments` 可选，元素为 `{id, name?, media_type?}` 引用（由 `POST /attachments` 上传得到）；`id` 必填，缺失/形状非法 → `400 {"error":"invalid_attachment"}`；引用不存在的附件 → `404 {"error":"attachment_not_found"}`。图片白名单类型（png/jpeg/webp/gif）的引用物化为图片并**与内联 `images` 合并计数**；其余一律按普通文件（`FileAttachment`）处理。上限：图片（内联 + 图片类附件）≤ **4**（`too_many_images`），文件类附件 ≤ **8**，引用总数 ≤ **12**（均 `too_many_attachments`）；超限 400 且不落盘、不触发回合。
- **空消息与斜杠**：文本、图片、附件至少一项非空；三者都为空（`content` 空/缺省且 `images: []`/缺省、`attachments: []`/缺省）→ `400 {"error":"content_required"}`。仅图片/仅附件消息允许 `content` 为空/纯空白，此时 `text` 为 `""`；会话列表 `title` 在首条 user 消息为空且带图片/附件时回退为「图片消息」/「附件消息」。斜杠命令（`/plan`、`/compact`、`/model` 等）只在**纯文本且无附件**的消息时生效；带图片或附件的消息即使以 `/` 开头也按普通文本消息处理。
- **图片/附件校验错误**：`images` 非数组/含非法项/非法 media_type/空 data/非法 base64 或单张解码后超 5 MiB → `400 {"error":"image_invalid"}` / `{"error":"image_too_large"}`；超过 4 张 → `400 {"error":"too_many_images"}`。
- **回放与落盘**：`replay_user` 帧（实时与 activate/重启回放）带图片时增加 `images: [{media_type, data}]`，带文件附件时增加 `files: [{id, name, media_type, size}]`（为空省略该键，旧前端不受影响）；实时帧 `{text, images?, files?}`、磁盘回放帧 `{text, images?, files?, record}`。会话 jsonl 的 user 记录落 `images`（内联图片）与 `attachments`（只落引用元数据，**不落 base64**）；文件附件字节存于 `<workDir>/.mewcode/attachments/<sha256>`（内容寻址、去重），图片类附件同样存于该目录并在回放时按引用物化（物化后的图片并入回放帧 `images`，文件元数据进 `files`）。旧记录没有该字段按空列表读取；历史/压缩保留的 user 消息（`CompactBoundary.keep`）保留图片与附件引用。
- 请求体整体上限 32 MiB（Javalin/Jetty `maxRequestSize` 已从默认 1 MB 调高）；超过由容器直接返回 413。

### 5.3 会话

- `GET /sessions` → **JSON 数组** `[ {sessionId, title, updatedAt, messageCount, current, pinned, archived, fork?} ]`（v1.4 勘误：实现返回数组、无 `currentId` 外层对象；`current` 标记服务端当前激活的会话，当前会话未落盘时补在首位；v1.6 起 `pinned`/`archived` 恒为布尔，`title`/`pinned`/`archived` 合并 `.mewcode/sessions/<id>.meta.json` 侧车；v1.11 起分叉出的会话额外带 `fork: {sourceSessionId, sourceTitle, forkRecord, forkedAt}`，普通会话无该键）。`title` 取值：meta.title 非空则用之，否则首条 user 消息（首条为空且仅图片时为「图片消息」），再否则「新会话」。磁盘会话按 `updatedAt`（文件 mtime 毫秒）倒序。
- `GET /sessions/{id}/messages` → 本进程缓冲的历史事件（与 SSE 同结构、带 `seq`，可直接 `apply` 回放）；额外带 `settledPermissions`（id → `allow`/`allowAlways`/`deny`）与 `settledQuestions`（id → `answered`），供前端把刷新前的旧审批/追问卡置灰（v1.6 起已结算记录也会随主日志回放，见 events.md §3.5，这两个字段保留兼容）。回放缓冲里审批/追问是成对帧：`permission_request`+`permission_settled`、`ask_user`+`ask_user_settled`，共用同一条主日志记录的 `record` 锚点。
- `POST /sessions` → 新建会话 `{ "sessionId": "…", "seq": 0 }`；执行中返回 409 `busy`。
- `POST /sessions/{id}/activate` → 切到该会话并回放历史 `{ "sessionId": "…", "seq": n }`；执行中 409 `busy`；**目标会话没有落盘消息时按"新建同 id 空会话"处理**（2026-12-11 改：先前 404 会让前端在"新建后没发消息就切走/重启"时卡住）。切换后下行会先发 `commands`、`connected`，再发 `replay_user` / `replay_assistant`、工具 `tool_use` / `tool_result` 与按记录位置补发的 `checkpoint`（v1.4 起工具块也回放，见下条）。
- **存储来源**：列表与 activate 都读项目目录下 `.mewcode/sessions/<id>.jsonl`（每行一条消息；空文件/坏行跳过，不占列表）。远程服务只读这份文件，写入仍由 Agent 落盘。
- activate 会把磁盘消息转成 `replay_user` / `replay_assistant` 以及工具 `tool_use` / `tool_result` 帧灌入当前会话总线（目标总线已持有该会话完整历史时跳过重灌，避免 `replay_*` 帧重复），因此 `GET .../messages` 返回的是"激活后的缓冲"，与 SSE 同构。v1.4 起回放帧带 `record` 锚点（0-based，见 events.md §3.4.3），并按记录位置补发 `checkpoint` 帧；`compact` / `usage` / `context_usage` 不重放（events.md §3.4.4）。
- v1.6 起 activate/重启恢复/`/resume` 还会从主日志回放 `permission_request`+`permission_settled`、`ask_user`+`ask_user_settled` 成对帧（`record` 锚点指向同一条互动记录，events.md §3.5）；旧会话没有这类记录时回放序列与 v1.5 一致。

### 5.3.2 `/clear` 与 `/resume`（输入框斜杠命令，无 REST 响应体）

- `/clear` 是**新会话**而不是"清空视图"：服务端分配新 `sessionId`（`SessionManager.newId()`），对话、用量序号、检查点记录空间全部从 0 重新开始；旧会话文件原样保留、可 `/resume` 回来（TUI 同语义）。旧总线上先发 `clear`、再发 `connected{session: 新 id}`，前端据此切 `currentId` 并重连；`POST /messages` 仍只回 `{ "accepted": true }`。
- `/resume <n|session-id>` 与 `activate` 走**同一条回放路径**（`switchToSession` → `replayFrames`）：`text` 键 + `record` 锚点、`tool_use`/`tool_result`、`checkpoint` 完全一致；同时切事件总线，`GET /sessions/{id}/messages` 与后续实时 SSE 都指向目标会话。对当前会话重复 `/resume` 与 activate 一样不重建、不重放。
- 两条命令的新会话 id 都通过旧总线上的 `connected` 事件下发（前端只认主窗口，观察窗不跟随）。

### 5.3.3 会话元数据、删除与文件搜索（v1.6 新增）

- **元数据侧车**：`<workDir>/.mewcode/sessions/<sid>.meta.json`，内容 `{"title":"…","pinned":false,"archived":false}`；缺失/损坏按默认（空标题、未置顶、未归档）容错，不报错。`title` 保存前 trim，空串表示清除重命名；规范化：`archived=true ⇒ pinned=false`、`pinned=true ⇒ archived=false`。`DELETE /sessions/{id}` 会同步删掉 meta。
- `PATCH /sessions/{id}`：body `{ "title"?: string, "pinned"?: boolean, "archived"?: boolean }`，字段可为任意子集，未知字段忽略。`title` 必须是 string、`pinned`/`archived` 必须是 boolean；非 JSON 对象、不可解析、字段类型不符（含 `null`）→ `400 {"error":"invalid_request"}`，不落盘。合并后按互斥规则规范化再保存 meta（只传 `archived:true` 会清掉已有 `pinned`；只传 `pinned:true` 会清掉已有 `archived`）。已知会话 = 当前会话或主日志/meta 存在；否则 `404 {"error":"unknown_session"}`。`200` 返回与 `/sessions` 列表项同构的 SessionInfo：`{sessionId, title, updatedAt, messageCount, current, pinned, archived}`；当前会话即使未落盘也可读写 meta（此时 `current:true`、`messageCount:0`、`updatedAt:0`）。
- `DELETE /sessions/{id}`：
  - 未知会话 → `404 {"error":"unknown_session"}`。
  - 非当前会话 → 删除 `<sid>.jsonl` 与 `<sid>.meta.json`（并安全清理该会话的总线/缓冲），`200 {"ok":true,"deleted":true}`（不含 `currentSessionId`）。
  - 当前会话且空闲 → 删除其会话文件与 meta，创建新会话（与 `/clear` 同语义：新 `sessionId`、新记录空间/总线，并在新总线上广播 `connected`），`200 {"ok":true,"deleted":true,"currentSessionId":"<新id>"}`。
  - 当前会话且正在流式执行 → `409 {"error":"busy"}`（不删文件、不切会话）；流式期间非当前会话仍可删。
- `GET /files?q=<query>&limit=<n>` → `200 { "files": ["src/main/...", "frontend/src/..."] }`：相对 workDir（`user.dir`）的 POSIX 正斜杠路径（目录用 `/` 分隔）。
  - 扫描：跳过目录名 `.git`/`.mewcode`/`.cache`/`.gradle`/`.idea`/`node_modules`/`target`/`build`/`dist`/`out`/`coverage`/`.next` 与符号链接；最多扫描 5000 个文件、目录深度 8；IO 错误容忍。会话文件与构建产物不会出现在结果里。
  - 匹配与排序：`q` 大小写不敏感子串匹配路径；排序优先级 = 路径前缀匹配 > 文件名前缀匹配 > 仅包含；同档按路径长度、再字典序。`limit` 默认 20、钳制 1..50（非数字按默认 20）；`q` 为空/缺省 → 按字典序的前 `limit` 个文件。

### 5.3.1 工具输出流（`tool_output_chunk`）

- 数据：`{ "toolId": "...", "chunk": "...", "stream": "stdout" }`；`stream` 目前只有 `stdout`（Bash 合并了 stderr）。
- 时机：工具执行期间增量下发，约 100 ms 一批、单块 ≤4 KB；**保证先于同一 `toolId` 的 `tool_result`**。
- 上限：单次工具累计 256 KB，超出后不再发增量，最终输出以 `tool_result` 为准（不截断语义由工具自己负责）。
- 前端：执行中把增量追加到工具卡（`outputStream`），`tool_result` 到达后显示终态（`output`）。

### 5.4 通用

- 所有响应 `Content-Type: application/json`。**已实现的 REST 错误体统一是 `{ "error": "<snake_case>" }`**（`busy` / `wrong_session` / `invalid_request` / `invalid_checkpoint_id` / `invalid_mode` / `snapshot_expired` / `unknown_session` / `content_required` / `too_many_images` / `image_invalid` / `image_too_large` / `too_many_attachments` / `invalid_attachment` / `attachment_not_found` / `invalid_guide` / `not_running` / `attachment_workspace_quota_exceeded` / `attachment_session_quota_exceeded` / `attachment_cleanup_failed` / `invalid_message` / `empty_message` / `not_found` / `edit_failed` / `undo_capture_failed` / `undo_expired` / `undo_failed` / `already_settled` / `search_failed` / `no_provider` / `unknown_model` / `invalid_model`），不带 `message`；401 由 Javalin 默认错误体渲染。events.md §7 的 `{code, message}` 表是 v1 设计稿、实现未采用，新增端点一律按 `{error}` 形态。配置热重载端点例外：固定 `{"ok": false, "error": "..."}`（§5.8）。附件配额超限为 `413`（`attachment_workspace_quota_exceeded` / `attachment_session_quota_exceeded`，§5.9）。
- 不接受 `text/plain` 隐式转换；缺 `Content-Type` 视为 400。

### 5.5 检查点与回滚（v1.4 新增）

- `GET /sessions/{id}/checkpoints` → `200 { "checkpoints": [ { "id": 3, "recordCount": 18, "userText": "…", "ts": 1767000000123, "files": ["D:/proj/src/Main.java"] } ] }`；`ts` 为毫秒 epoch，`files[]` 是纳入快照的已跟踪文件**绝对路径**（`FileHistory.trackEdit` 存 `toAbsolutePath()`）。未知会话返回空列表，不 404。
- `GET /sessions/{id}/checkpoints/{cid}/preview` → 只读预览，不落盘：
  - 200 → `{ "userText": "…", "recordCount": 18, "files": [ { "path": "D:/proj/src/Main.java", "status": "modified" } ] }`；`status` ∈ `modified` / `deleted` / `created`，内容未变的文件不列出。
  - 400 → `{ "error": "invalid_checkpoint_id" }`（`cid` 非数字）。
  - 410 → `{ "error": "snapshot_expired" }`（检查点不存在或快照已被丢弃）。
- `POST /sessions/{id}/rewind` 请求体 `{ "id": 3, "mode": "code_and_conversation" }`（字段是 `id`，不是 `checkpointId`；`mode` 三档见 events.md §3.4.1）：
  - 200 → `{ "changedFiles": ["D:/proj/src/Main.java"], "truncatedRecords": 18, "mode": "code_and_conversation", "undoToken": "<uuid>" }`。`truncatedRecords` 是**截断后实际保留的记录数**（字段名沿用历史命名；`code_only` 不动对话，恒为 0）；`changedFiles` 为实际回滚/删除的文件绝对路径（`conversation_only` 为空）；`mode` 为生效模式；`undoToken` 用于 v1.9 `POST /sessions/{id}/rewind/undo` 撤销本次回滚（见 §5.10）。成功后 SSE 追加下发 `rewind` 事件。
  - 400 → `{ "error": "invalid_checkpoint_id" }`（`id` 缺失/非数字）或 `{ "error": "invalid_mode" }`（`mode` 不在三档内）。
  - 409 → `{ "error": "busy" }`（正在执行回合）或 `{ "error": "wrong_session" }`（目标不是当前活动会话；回滚只作用于活动会话）。
  - 410 → `{ "error": "snapshot_expired" }`（检查点不存在/已过期）。
  - 500 → `{ "error": "undo_capture_failed" }`（回滚前捕获撤销状态失败；此时**不执行回滚**）。
- 执行顺序固定：先截断对话并重建上下文，再回滚文件，最后丢弃该检查点之后的快照（`code_only` 也不允许再回到"未来"）；代码回滚失败只影响 `changedFiles`，对话已停在检查点。
- 已知限制（v1.4 终审记录，本迭代不修）：
  - 检查点 `recordCount` 取会话 JSONL 的**物理非空行数**：正常等于 `loadSession` 记录下标，`max_tokens` 恢复写入空 assistant 记录时会漂移（events.md §3.4.3）。
  - `rewind` 只截断会话 JSONL 与检查点快照，**不回滚 `.usage.jsonl`**：回滚后 `/usage` 累计值仍含被截掉轮次。
  - 新增的检查点/预览/回滚/用量/搜索端点不校验 `sessionId` 的路径合法性，会话 id 直接在 sessions 目录下解析：存在理论上的路径穿越读面，但只能读到会话 JSONL/快照，攻击面窄。

### 5.6 用量（v1.4 新增）

- `GET /sessions/{id}/usage` → `200 { "turns": [ { "turn": 1, "input": 1234, "output": 567 } ], "totals": { "input": 1234, "output": 567 } }`。
- 数据来自 `.mewcode/sessions/<id>.usage.jsonl` 侧车（每轮一行，重启后仍在）；`turns` 是逐轮增量，`totals` 为累计。`input`/`output` 只统计 token，不算钱。
- 侧车缺失或会话未知 → **200 + 空 `turns` + 零 `totals`**（不 404，前端安全降级为"暂无数据"）；`usage` SSE 事件仍是 run 累计值，两者口径不同。

### 5.7 跨会话搜索（v1.4 新增）

- `GET /search?q=<关键词>&limit=<n>` → `200 { "results": [ { "sessionId": "…", "title": "…", "mtime": 1767000000123, "matches": [ { "role": "user", "snippet": "…【关键词】…", "record": 3 } ] } ] }`。
- 扫描范围：会话目录下最近 200 个 `.jsonl`（跳过 >8MB 的文件），按文件 mtime 倒序；单会话最多 3 条命中；`limit` 限制返回的会话数（默认 50，夹到 1..100）。
- `q` 缺失/空白 → `200 { "results": [] }`（**不报 400**，前端空查询不展示结果）；扫描异常 → `500 { "error": "search_failed" }`。
- `record` 口径同 events.md §3.4.3（`loadSession` 记录空间，不是 JSONL 物理行号）；`snippet` 把命中文本用 `【】` 包裹、前后各留约 40 字；命中工具/系统记录时前端按记录粒度跳到下一条可见用户/助手块（events.md §3.4.3）。
- 互动记录不参与搜索：`role=system` 的审批/追问记录（`permission`/`ask_user`）被 `SessionSearch` 跳过，不会产生命中，也不计入会话摘要/标题；旧会话搜索行为不变。

### 5.8 配置热重载（v1.8 新增）

- `POST /config/reload`：重新读取启动时使用的同一配置文件（显式 `configPath` 或 `ConfigLoader` 默认候选），校验通过后一次性应用可热重载项：providers / 系统提示词 / client / protocol、`permission_mode`、`hooks`、`mcp_servers`、`enable_subagents`、`enable_coordinator_mode`、`enable_fork`、`sandbox`、`attachments`（`max_workspace_bytes` / `max_session_bytes`，须为正整数，否则 400 且旧配额继续生效）。不重启 JVM，不重置会话 / 终端 / 文件历史 / 待办 / 子 Agent 任务等运行时状态。
- 原子性：持 `providerReloadLock`（与回合启动 `tryBeginStreaming`、`/permission/mode`、`/model`、`/model/reasoning` 互斥）；进入提交前先构建新 client、HookEngine、MCP 连接，全部就绪后才替换内存快照；任一步失败都不产生副作用。
- 智能体三开关（v1.15）：配置读取 `enable_subagents` / `enable_coordinator_mode` / `enable_fork` 后按**有效值**归一化：`有效协调者 = 配置协调者 && 子智能体`；`有效分叉 = 配置分叉 && 子智能体 && !有效协调者`（`forkEnabled` 响应字段是有效值，配置里的原始值见 `configured`，见 §5.14）。`enable_coordinator_mode` 为 true 而子智能体关闭时记录 warning 并按关处理（不使重载失败）；`enable_fork: true` 与有效协调者同开时同样按分叉不生效处理并 warning。
- 沙箱（v1.15）：`sandbox` 参与热重载；`enabled: true` 且当前平台存在可用沙箱（`SandboxFactory.create()` 非 null 且 `isAvailable()`）时才接线到 `BashTool` 与 `PermissionChecker.setSandboxEnabled(autoAllow)`，`network_enabled` 与 `auto_allow` 随之生效；未配置/关闭/平台不支持（如 Windows）时清空沙箱并关闭自动放行，保持常规权限行为。
- `200` → `{ "ok": true, "provider", "model", "protocol", "subagentsEnabled", "permissionMode", "plan", "coordinatorMode", "forkEnabled", "hooks", "mcpServers", "mcpErrors", "attachments": { "maxWorkspaceBytes", "maxSessionBytes" }, "configured": { "subagentsEnabled", "coordinatorMode", "forkEnabled" }, "reloaded": true }`（`attachments` 为功能 9 新增；`configured` 为 v1.15 新增，保存配置里的原始三值；`coordinatorMode`/`forkEnabled` 为有效值）。
- `409` → `{ "ok": false, "error": "当前有任务正在执行，请等待结束后再保存" }`：回合流式中，不改任何状态。
- `400` → `{ "ok": false, "error": "…" }`：读取 / 校验 / 创建客户端 / 构建 hooks / 连接 MCP 失败，旧配置与旧 MCP 继续可用；单个 MCP 服务器失败记入 `mcpErrors` 并继续（部分成功可用），不使整个重载失败。注意重载错误固定带 `ok:false`，与通用 `{ "error": "..." }` 错误体不同。
- 不热重载 / 不受影响：工作区目录、当前会话、终端与文件历史等运行时状态。配置里 `permission_mode` 缺失/空白保持当前模式，未知值 / `plan` 回退 `DEFAULT`。
- `GET /config/current`：诊断/设置页回显用，`{ "ok": true, "provider", "model", "protocol", "models", "contextWindow", "reasoningEffort", "permissionMode", "plan", "providerCount", "sessionId", "subagentsEnabled", "coordinatorMode", "forkEnabled", "hooks": [HookConfig…], "mcpServers": [McpServerConfig…], "mcpErrors", "attachments": { "maxWorkspaceBytes", "maxSessionBytes" }, "configured": { "subagentsEnabled", "coordinatorMode", "forkEnabled" }, "sandbox": { "enabled", "autoAllow", "networkEnabled" } }`（v1.15：`hooks`/`mcpServers` 为全量对象数组供设置页编辑；`configured` 为配置原始三值；`sandbox` 三字段为生效值/配置值，`enabled` 在平台不支持或未启用时为 false）。
- 桌面壳：设置页“高级设置”保存经 `config:saveAdvanced` IPC 写入 `config.yaml` 后调用 `POST /config/reload`（409 忙碌时保留原文件并报错）；智能体三开关经 `POST /agents` 切运行时，再用 `agents:set` 把后端返回的 `configured` 写回 `config.yaml`（写盘失败只提示、生效态保持）。`configWatcher` 监听 `~/.mewcode` 目录中的 `config.yaml` / `config.yml`（防抖 350ms；自身写盘后 1s 时间窗内忽略事件；409 忙碌按 2500ms 间隔重试最多 5 次，下一次文件变化重置预算；文件删除不触发，重建后继续）。失败/忙碌时保留旧配置并提示，成功后重新拉取配置快照。
- “重新加载配置”按钮继续经 `config:reload` IPC 调后端，行为同 v1.8。

### 5.9 附件（v1.9 新增）

- `POST /attachments`：请求体 `{ "media_type": "可选", "data": "<base64 原始字节>", "name": "可选" }`。
  - 图片白名单类型（`image/png`、`image/jpeg`、`image/webp`、`image/gif`）按**图片**处理：`media_type` 必须合法、解码后 ≤ **5 MiB**；错误 `invalid_image`（空/非法 base64、非图片白名单之外的错误类型等）与 `image_too_large`。
  - 其他任何 `media_type`（缺失/非法/非图片）统一规范为 `application/octet-stream` 按**普通文件**处理，解码后 ≤ **20 MiB**；错误 `invalid_attachment` / `attachment_too_large`。`name` 清洗换行、截断至 255 字符，解码与元数据校验失败同样归入 `invalid_attachment`。
  - `200` → `{ "id": "<sha256 hex>", "media_type": "…", "size": 123, "name": "可选" }`（`file` 内部字段不下发）。
  - 存储：`<workDir>/.mewcode/attachments/<id>.<ext>`（图片按 media_type 映射扩展名，文件按 media_type/原文件名推断扩展名，未知则 `bin`）+ `<id>.json` 侧车（`{id, media_type, size, name, file}`）；内容寻址天然去重，同字节重复上传返回已有记录，缺失 name 时回填。
- `GET /attachments/{id}`：`200` → `{ "id", "media_type", "data": "<base64>", "size", "name?" }`；未知或非法 id → `404 {"error":"attachment_not_found"}`。
- **配额（桌面端功能 9）**：配置项 `attachments.max_workspace_bytes`（工作区附件数据文件总量上限，默认 **500 MiB**）与 `attachments.max_session_bytes`（单会话已引用附件总量上限，默认 **200 MiB**），置于 `~/.mewcode/config.yaml` 或项目 `.mewcode/config.yaml` 的 `attachments` 段，正整数；随 `POST /config/reload` 热生效并回显于 `attachments: {maxWorkspaceBytes, maxSessionBytes}`（§5.8）。上传与 `POST /messages` 时复核：工作区「现有数据文件字节 + 本次新增去重字节」超限 → `413 {"error":"attachment_workspace_quota_exceeded"}`；当前会话「已引用附件字节 + 本次新增去重字节」超限 → `413 {"error":"attachment_session_quota_exceeded"}`；`POST /messages` 被拒时不写会话日志、不触发回合。重复上传已有内容增量按 0 计；仅当本次确实新增占用（增量 > 0）且合计超限时才拒绝，因此配额热重载下调后对既有内容的幂等重传/重发仍放行（不新增字节）；拒绝时不落盘、不残留数据文件 / sidecar / 临时文件。单文件与引用数上限（5 MiB / 20 MiB、图片 ≤4 / 文件 ≤8 / 引用 ≤12）保持不变。
- **孤儿清理（桌面端功能 9）**：`POST /attachments/cleanup`（`?dryRun=true` 只统计不删）扫描 `<workDir>/.mewcode/sessions/*.jsonl`（全部会话主日志，含归档；排除 `.usage.jsonl`/`.changes.jsonl` 侧车）中出现的附件 id（兼容 `attachments[].id` 与 `<id>.<ext>` 文件名形态），删除 `.mewcode/attachments/` 中未被任何会话引用的数据文件与 `<id>.json` 元数据；`200` → `{ "removed", "removedBytes", "kept", "dryRun" }`（`removed`/`kept` 按附件 id 计数，`removedBytes` 只计数据文件字节）；内部异常 → `500 {"error":"attachment_cleanup_failed"}`。清理后 `GET /attachments/{id}` 对已删 id 返回 `404 attachment_not_found`。
- **会话回收（桌面端功能 9）**：`DELETE /sessions/{id}` 与 30 天过期会话清理会回收**仅被该会话引用、且不再被其它会话引用**的附件（共享附件保留，最后一个引用者删除后才回收）；`PATCH /sessions/{id}` 归档只改元数据、不删附件；rewind / edit / regenerate 的日志截断不删附件（undo 恢复日志后引用仍有效），仅孤儿清理或会话删除/过期才回收。
- 鉴权与日志：与其他端点相同（`?token=` / `Authorization`）；上传与读取都会写诊断日志，但不记录 base64 内容。
- **模型可见形态**：非图片文件**不把原始字节发给模型**；`Message.modelContent()` 在用户文本后追加文件块（`FileAttachment.promptBlock`），格式：
  ```
  [用户附加的文件（已保存在工作区，请按需使用文件读取工具查看，不要仅凭文件名猜测内容）]
  - 报告.pdf（application/pdf，1.2 MB）：<绝对路径>
  ```
  图片类附件物化为 `ImageBlock` 与内联 `images` 合并后按图片发送（OpenAI-compat `image_url` data URL、Responses `input_image`、Anthropic `image` 块）。纯文件消息文本为空时 `modelContent()` 仅含文件块；`OpenAiCompatClient` 以纯文本 content 发送（文件块已在文本里），`OpenAiClient` 以 `input_text` 分块发送，`AnthropicClient` 以 text block 发送。

### 5.10 消息编辑 / 重新生成与回滚撤销（v1.9 新增）

**编辑**：`POST /sessions/{id}/messages/{index}/edit`，请求体可选：

```json
{ "content": "改后的文本", "images": [ { "media_type": "image/png", "data": "<base64>" } ] }
```

- `index` 是会话记录下标（与 `replay_user.record` 同口径）；目标必须是一条真实 user 记录（非互动记录、非压缩边界），否则 `400 {"error":"invalid_message"}`；下标越界/记录不存在 → `404 {"error":"not_found"}`；`index` 非数字或 <0 → `400 {"error":"invalid_message"}`。
- 未传 `content` 时沿用原文本并 strip；未传 `images` 时沿用原内联图片；**显式传 `images`（含 `[]`）表示整体替换图片**：原图片类附件引用一并清空，但保留文件类附件。`content`/`images` 类型非法 → `400 {"error":"invalid_message"}`（图片形状/大小错误沿用 `image_invalid`/`image_too_large`）。
- 上限与 `/messages` 共用：图片（内联 + 图片类附件）≤4、文件类附件 ≤8、引用总数 ≤12，否则 `400 {"error":"too_many_images"}` / `{"error":"too_many_attachments"}`；文本、图片、附件全为空 → `400 {"error":"empty_message"}`。
- 守卫：非当前活动会话 → `409 {"error":"wrong_session"}`；正在执行回合或并发抢占 → `409 {"error":"busy"}`。校验全部通过后才原子占位 `streaming`。
- 成功后 `202 {"ok":true}`，同步动作与异步回合：
  1. 会话 JSONL 保留 `[0, index)` 条记录（`SessionManager.truncateTo`）；
  2. 文件历史回滚到 `recordCount <= index` 的最近检查点（没有则只丢弃未来快照，不还原文件；编辑第一轮消息时第一轮已做的文件修改无法回滚——已知限制），并重新绑定实例；
  3. 按剩余记录重建内存对话、清用量锚点与 LTM 标记；
  4. 先广播 `truncate { "record": index }`（前端裁掉 `record >= index` 的块及 `recordCount > index` 的检查点）；
  5. 虚拟线程运行改写后的用户回合：`replay_user`（`record = index`）→ 落盘 user 记录 → 重建模型输入并驱动 Agent → 正常 `loop_complete` / `endStreaming`。
- 截断失败 → `500 {"error":"edit_failed"}`（`streaming` 复位，原记录在截断前未被改写时保持不变）；响应发出前的新用户回合事件由 SSE 正常下发。编辑会使用户当前的回滚撤销 token 失效（`rewind/undo` 入参被替换为新 token 或清除）。

**重新生成**：`POST /sessions/{id}/messages/{index}/regenerate`，无请求体（忽略 body）；目标校验同上，沿用目标 user 消息的**原文本、原内联图片、原附件引用**截断重跑（不替换内容）。响应与错误码同编辑。

**回滚撤销**：`POST /sessions/{id}/rewind/undo`，请求体 `{ "token": "<rewind 返回的 undoToken>" }`。

- `200` → `{ "ok": true, "restored": true }`；随后 SSE 下发 `clear`（前端清时间线/检查点）与完整回放帧（`replay_user`/`replay_assistant`/工具/检查点/互动），并刷新上下文占用。
- 恢复内容：会话 JSONL 原始字节；回滚前已存在/修改/删除的文件按字节还原（回滚前不存在的文件删除）；`FileHistory` 状态（快照列表、trackedFiles、nextId、`snapshots.jsonl` 原始字节）；按恢复后的记录重建内存对话并重新注入 MCP 指令提醒。用量锚点清空、LTM 标记重置。
- 约束：仅活动会话（否则 `409 {"error":"wrong_session"}`）；回合执行中 `409 {"error":"busy"}`；每个会话只保留**最近一次**回滚的撤销记录，再次回滚/发新消息/编辑/重生成/切换或删除会话会使旧 token 失效；未知/缺失/不匹配 token → `410 {"error":"undo_expired"}`；恢复会话或文件写入失败 → `500 {"error":"undo_failed"}`。token 一次性，成功后清空。
- 限制：`.usage.jsonl` 不随回滚/撤销恢复（与 §5.5 已知限制一致）；撤销恢复依赖内存/磁盘快照捕获，进程重启后 token 不存在（410）。

### 5.11 会话分叉（v1.11 新增）

`POST /sessions/{id}/fork`，请求体：

```json
{ "messageIndex": 2, "title": "可选的新会话标题" }
```

- `messageIndex` 必须是会话记录下标（0-based，与 `replay_user.record` 同口径），目标必须是真实 user 记录（非互动记录、非压缩边界）；缺失、非整数或负数 → `400 {"error":"invalid_message"}`；目标非 user / 下标越界 / 源会话未落盘 → `400 {"error":"invalid_message"}`；`title` 不是字符串或请求体非 JSON 对象 → `400 {"error":"invalid_request"}`；源会话未知 → `404 {"error":"unknown_session"}`（源会话是当前尚未落盘的空会话时按 `400 invalid_message`）；回合执行中 → `409 {"error":"busy"}`；内部失败 → `500 {"error":"fork_failed"}`。
- `200` → `{ "sessionId": "<新会话 id>", "title": "<新标题>", "sourceSessionId": "<源 id>", "forkRecord": 2, "forkedAt": 1798266462791 }`。
- 行为：
  1. 新会话主日志 `<newId>.jsonl` 原样复制源会话前 `messageIndex+1` 行（`0..messageIndex`，按原始行保留未知字段）；源会话不被修改。
  2. 元数据 `.meta.json` 标题 = 请求 `title`（trim 后非空）否则 `源标题（分叉）`；源标题取 `meta.title` → 首条 user 文本（首条仅图片/附件回退「图片消息」/「附件消息」）→「新会话」。
  3. 侧车 `<newId>.fork.json` `{ "sourceSessionId", "sourceTitle", "forkRecord", "forkedAt" }`；`GET /sessions`、`PATCH` 返回项与 `sessionSummary` 带 `fork` 对象。
  4. 复制会话级状态到新会话：`.todos.json` 整份复制；`.changes.jsonl` 只保留前缀内 `toolUses`/`toolResults` 的 `toolUseId` 命中的条目；`.mewcode/file-history/<src>` 整目录复制并丢弃 `recordCount > messageIndex` 的快照（`discardSnapshotsWithRecordCountAfter`）。快照复制/裁剪失败不影响分叉可用（旁路）。
  5. 服务端立即 `switchToSession(newId, 前缀记录)`，新会话成为当前会话；后续 SSE 回放/续聊均在新会话上进行；不调用 `activate`、不发 `clear`，前端仅需切换 `currentId` 并重载历史（前端实现：`App.handleFork` 成功后 `setCurrent(result.sessionId)` + `listSessions` + `loadHistory`）。
- 边界：不属于会话的运行时状态（进行中的子 Agent、等待中的审批/追问、用量锚点）不会带入新会话；分叉会话再分叉以其自身标题为来源；附件文件内容寻址在工作区 `.mewcode/attachments/`，前缀内附件引用仍可解析。

### 5.12 工作区文件读取/写入（v1.13 新增）

供桌面端内置文件查看器/编辑器使用（不经过模型、不写会话日志、不改文件历史）。两个端点都需要 `Authorization: Bearer <token>`，路径相对于当前活动工作区（`workDir`）。

**读取**：`GET /files/read?path=<相对路径>` 或 `GET /files/read?attachment=<附件 id>`（二选一；同时缺失或同时给出 → `400 {"error":"invalid_path"}`）。

- `200` 文本文件：

```json
{ "path": "notes/demo.txt", "name": "demo.txt", "size": 42, "kind": "text",
  "content": "第一版内容\nline2\n", "truncated": false,
  "hash": "<sha256 hex>", "mtime": 1798266462791 }
```

- `200` 图片（png/jpeg/webp/gif）：同上但 `kind:"image"`，带 `dataUrl:"data:<mime>;base64,..."`，无 `content`。
- `200` 其他二进制/非法 UTF-8/含 NUL 的文本：`kind:"binary"`，无 `content`/`dataUrl`（查看器只显示大小与「不可预览」提示）。
- `path` 支持工作区相对路径与工作区内绝对路径；含 `..` 段、目录、工作区外路径、符号链接逃逸 → `400 {"error":"invalid_path"}` 或 `400 {"error":"outside_workspace"}`；文件不存在 → `404 {"error":"file_not_found"}`；超过上限（文本 2 MiB、图片 8 MiB）→ `413 {"error":"file_too_large","maxBytes":...}`。文本二进制判定含 UTF-8 解码失败与 NUL 字节；`hash` 为原始字节 sha256（同一文件重读稳定），`mtime` 为毫秒时间戳。
- `?attachment=<id>` 读取的是工作区 `.mewcode/attachments/<id>.<ext>` 的内容（只读；`path` 返回该附件路径、`name` 为原始文件名、`attachmentId` 为 id）；未知/非法 id → `404 {"error":"attachment_not_found"}`；图片附件同样返回 `dataUrl`。

**写入**：`POST /files/write`，请求体：

```json
{ "path": "notes/demo.txt", "content": "第二版内容\nline2\nline3\n", "baseHash": "<可选：读取时拿到的 sha256>" }
```

- `200` → `{ "ok": true, "path": "notes/demo.txt", "size": 51, "hash": "<新 sha256>", "mtime": 1798266500000 }`；`size` 为 UTF-8 字节数。
- 原子写（同目录临时文件 + rename），已存在文件保留原 POSIX 权限位（新文件继承默认权限）；父目录不存在时创建；内容按 UTF-8 原样写入（不做换行转换）。
- `baseHash` 可选：若提供且与磁盘当前文件 sha256 不一致 → `409 {"error":"hash_mismatch","hash":"<当前 sha256>"}`；文件不存在但传了 `baseHash` 同样 409（`hash` 为 `null`）；不传则直接覆盖/创建。
- 只能写文本：目标为图片/二进制/无法解码为 UTF-8 或 `content` 含 NUL → `400 {"error":"not_text"}`；`content` 非字符串/缺 `path`/请求体非法 → `400 {"error":"invalid_request"}`；`path` 非法/越界同读取；写入后超过 2 MiB → `413 {"error":"file_too_large","maxBytes":2097152}`。
- 不允许写附件（`path` 指到 `.mewcode/attachments/...` 或 `?attachment=` 风格目标 → `400 {"error":"invalid_path"}`）。
- 写入只改磁盘文件，**不**写会话 JSONL、不产生检查点、不进 FileHistory（`rewind` 不会恢复查看器里的手工编辑，已知限制）；下一轮模型读取会看到最新磁盘内容。

### 5.13 推理等级（v1.14 新增）

- **配置字段**：`providers[]` 新增可选 `reasoning_effort`（`low` / `medium` / `high`；缺省、空串或 `null` = 默认，不发送该字段）。`ConfigLoader` 启动与 `POST /config/reload` 均校验，非法值报 `ConfigException`（热重载 400，旧配置继续生效）；该字段随 providers 一起热重载。
- **运行时切换**：`POST /model/reasoning`，请求体 `{ "reasoningEffort": "low" | "medium" | "high" | "" }`（空串恢复默认）。需 `Authorization`；成功不重启、不中断 SSE/会话、不重置当前回合：
  - `200` → `{ "ok": true, "model", "provider", "models", "reasoningEffort" }`（`reasoningEffort` 为生效值，`""` 表示默认）；同时广播 `model` 事件（data 含 `reasoningEffort`），与 `POST /model` 同一提交路径（重建 `LlmClient`、`Agent`/`AgentTool` reconfigure；失败回滚旧值 + 旧 client）。
  - `400 invalid_request`：`reasoningEffort` 非字符串或不是 `low`/`medium`/`high`/空串；`400 no_provider`：未配置可用供应商；`400 invalid_model`：重建客户端失败（已回滚）；`409 busy`：当前有任务正在执行（`{"error":"busy"}`）。
  - 持久化由调用方负责：桌面端经 `desktop.setReasoningEffort` 先写 `config.yaml` 再通知后端；纯 Web/直接调用只改内存，需自行写配置（或使用 `/config/reload`）。
- **协议映射**（后端 `LlmClient` 各实现）：
  - `openai-compat`：有等级时在 Chat Completions 请求体加 `"reasoning_effort": "low"|"medium"|"high"`；默认不发送该字段。DeepSeek 官方 API（`https://api.deepseek.com/v1`）即走此路径。
  - `openai`（Responses API）：有等级时 `reasoning.effort` 取对应值并启用推理；默认沿用 `thinking` 布尔（true → high）。
  - `anthropic`：有等级时启用 adaptive thinking 并取对应 effort；默认沿用 `thinking`/budget 逻辑。
- **事件**：`connected`、`model` 事件 data 增加 `reasoningEffort`（`""` 或 `low`/`medium`/`high`）；`GET /config/current`、`POST /model` 响应同步返回。见 events.md §3.1。
- **前端**：设置 → 模型服务 → 高级 → 推理等级；输入框模型菜单新增一行四档（默认/Low/Medium/High）+ 触发按钮徽标。见 README「推理等级」。

### 5.14 智能体三开关与联动（v1.15 新增）

- **配置字段**：`enable_subagents`（默认 true）、`enable_coordinator_mode`（默认 false）、`enable_fork`（默认 true）；均可省略。`AppConfig` 同时提供原始值与有效值：有效协调者 = 原始协调者 && 子智能体；有效分叉 = 原始分叉 && 子智能体 && !有效协调者。**所有运行时行为（工具过滤、协调者提示词、fork 路径、TUI/PrintMode、事件字段）一律消费有效值**；`enable_fork` 关闭时 `Agent` 工具省略 `subagent_type` 不再走 fork；`enable_coordinator_mode` 有效开启时 `Agent` 工具默认 `team_name`、`team` 工具组与协调者提示词启用，且 fork 不生效（避免 TeamCreate 与 fork 子代理混用）。
- **`POST /agents`**：请求体 JSON 对象，至少含 `subagentsEnabled`、`coordinatorMode`、`forkEnabled` 之一或 `maxSubagentDepth`（整数 0–5；v1.16；布尔/整数字段类型或范围非法 → `400 {"error":"invalid_request","message":"…"}`）。未提供的字段保持当前存储值。语义：
  - 关闭 `subagentsEnabled`：同时把协调者存储值置 `false`；fork 存储值保留（有效分叉随之为 false）。
  - `subagentsEnabled: false` 时请求 `coordinatorMode: true` → `400 {"error":"subagents_disabled","message":"…"}`。
  - 结果中有效协调者开启且 fork 存储值为 true（且请求未显式 `forkEnabled: false`）→ `400 {"error":"coordinator_active","message":"…"}`；因此“开启协调者”须同时提交 `forkEnabled: false`（前端已自动带上）。
  - 成功不重启、不中断会话；同步 `AgentTool`（`forkDisabled`、协调者默认 `team_name`、`maxSubagentDepth`），广播 `agent_settings` 事件（data = 有效三值 + `maxSubagentDepth` + `configured`），子智能体原始值变化或 `maxSubagentDepth` 变化时额外广播旧版 `subagents` 事件（`enabled` + 有效三值 + `maxSubagentDepth` + `configured`）；返回 `200 {"ok":true,"subagentsEnabled","coordinatorMode","forkEnabled","maxSubagentDepth","configured":{"subagentsEnabled","coordinatorMode","forkEnabled","maxSubagentDepth"}}`（前三者为有效值，`configured` 为存储原始值，深度为生效值）。存储仅内存，持久化由调用方写 `config.yaml`（桌面端随后写盘，不触发 reload）。
- **递归深度（v1.16）**：配置字段 `max_subagent_depth`（0–5，默认 1）；`GET /config/current` 的 `maxSubagentDepth` 为生效值、`configured.maxSubagentDepth` 为配置原始值（旧后端缺省回退 1）；`/config/reload`、`connected`、`model`、`agent_settings`、`subagents` 均回显。达到上限时子智能体工具表隐藏 `Agent`，执行层 `AgentTool` 再做守卫（`0` 禁止派生、`1` 仅允许一层子智能体）。`max_subagent_depth` 非法值（非 0–5 整数）在配置加载时按 `invalid_request` 校验失败。
- **`POST /subagents`** 兼容保留：`{enabled:boolean}`；成功固定 `200 {"ok":true,"enabled":<enabled>}`（旧客户端字段不变），内部同样联动关闭协调者存储并广播 `subagents` + `agent_settings`。
- **错误体**：`/agents` 错误体为 `{"error":"<code>","message":"<中文说明>"}`，`code` 为 `invalid_request` / `subagents_disabled` / `coordinator_active`；`message` 用于设置页提示。
- **桌面端持久化**：`agents:set` IPC 写 `enable_subagents` / `enable_coordinator_mode` / `enable_fork` 三个顶层键（保留其余配置），不调用 `/config/reload`；`configWatcher` 抑制窗口避免重复重载。设置 → “智能体” 卡片展示三开关（子智能体关闭时协调者/分叉置灰；协调者开启时分叉置灰并提示），响应式读取 `connected` / `model` / `agent_settings` 事件。

### 5.15 应用代理、备份与恢复（v1.16 新增）

- **配置字段**：`proxy: { enabled?, host, port, no_proxy? }`。`enabled=false` 显式关闭；`enabled=true` 或省略 `enabled` 且填写 `host` 时启用；启用时 `host` 必填、`port` 1–65535，否则加载校验失败（`invalid_request`）。未配置或 `enabled=false` 时回退环境变量 `MEWCODE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`；`no_proxy` 与 `MEWCODE_NO_PROXY` / `NO_PROXY` 合并，且始终绕过 `localhost` / `127.0.0.1` / `::1`。`/config/reload` 热重载代理（失败时恢复旧代理设置）；`GET /config/current` 返回 `proxy`（生效值：`enabled/host/port/noProxy/source`，不暴露凭据）与 `proxyConfigured`（配置原始块）。Electron 更新器与机器人出站 webhook 不经过应用代理。
- **`GET /backup/export?settingsOnly=true|false`**：返回 `application/zip` 二进制（`Content-Disposition: attachment`）。包含 `manifest.json`、`workspace/` 白名单数据（会话、记忆、技能、命令、Agent、附件等）以及 `settingsOnly=false` 时的 `settings/config.yaml`；**不含**插件目录、MCP 凭证以外的运行期私有目录等。导出上限 128 MiB。
- **`POST /backup/import?mode=replace|merge&settingsOnly=true|false`**：请求体为 zip 二进制（上限 128 MiB，超出 `413 backup_too_large`）。校验 manifest 版本、条目白名单、拒绝绝对路径与 `..` 穿越、单条目与总解压大小限制（`400 backup_failed`）。`replace` 先保留当前数据快照（`~/.mewcode/backups/`）再替换白名单目录；`merge` 不覆盖已有文件、不写配置。响应 `200 {"ok":true,"imported":N,"skipped":M,"settingsImported":bool,"replaced":bool,"settingsOnly":bool}`。导入后需 `/config/reload` 或重启使配置生效。
- **鉴权**：上述备份接口与其他 REST 一样要求 Bearer 令牌（仅 `/bots/events/*` 例外）。

### 5.16 插件包管理（v1.16 新增）

- **`GET /plugins`** → `200 {"ok":true,"plugins":[{"name","version","description","author","enabled","installedPath","installedAt","components":{"skills","commands","agents","hooks","mcpServers"},"error"?,"updateAvailable"?}]}`。`components` 为该插件内可加载组件计数；坏插件带 `error`，不影响其他插件。
- **`POST /plugins/install`**：两种请求形态——`Content-Type: application/json` body `{"path":"<本地目录或 .zip 路径>","replace":false}`；或 `Content-Type: application/zip` 请求体为 zip 二进制（上限 32 MiB，`X-Plugin-Name` 可选）。安装到 `~/.mewcode/plugins/<name>/` 并写 `registry.json`。成功 `200 {"ok":true,"installed":<name>,"plugins":[...]}`；错误 `400`（`invalid_request` / `plugin_invalid` / `plugin_exists`（同名且 `replace=false`） / `plugin_too_large` / `plugin_install_failed`）。解压后 ≤ 64 MiB、条目 ≤ 2000，拒绝路径穿越与绝对路径；manifest 必填 `name`（`[a-z0-9._-]{1,64}`）、可选 `version/description/author/hooks/mcp_servers`，组件目录 `skills/` `commands/` `agents/`。
- **`POST /plugins/toggle`** `{"name":"...","enabled":true|false}` → `200 {"ok":true,"plugins":[...]}`；不存在 `404 plugin_not_found`。
- **`POST /plugins/uninstall`** `{"name":"..."}` → `200 {"ok":true,"uninstalled":<name>,"plugins":[...]}`；不存在 `404 plugin_not_found`。
- **生效方式**：安装/启停/卸载本身不重建工具表；成功后前端提示并触发 `/config/reload`（或重启）。重载时 `ConfigLoader` 合并启用插件内联的 Hooks/MCP，`SkillCatalog`/`CommandLoader`/`AgentLoader` 扫描插件目录中的组件。
- **安全**：插件 Hooks 可执行任意命令、MCP 可启动任意进程，等价于本机可执行扩展；插件目录不进入备份白名单。

### 5.17 IM 机器人（v1.16 新增）

- **配置字段**：`bots: { enabled? (默认 true), default_project?, channels: [{ name, type, enabled?, webhook_url?, token?, allow_from?, project? }] }`；`type` ∈ `generic` / `feishu` / `lark` / `wecom` / `onebot`；`name` 唯一。缺 `token` 或 `webhook_url` 的渠道不可用（入站 fail-closed）。`/config/reload` 与 `GET /config/current` 回显 `bots` 与脱敏后的渠道状态。
- **`GET /bots`** → `200 {"ok":true,"enabled":true,"channels":[{"name","type","enabled","project","webhookConfigured","tokenConfigured","allowFrom"}]}`（不返回 token/webhook 明文）。
- **`POST /bots/test`** `{"name":"<渠道名>"}` → 向该渠道 `webhook_url` 发送文本「✅ MewCode 机器人连通性测试成功」；成功 `200 {"ok":true,"sent":true}`；渠道不存在 `404`；未配置 `webhook_url` `400`；发送失败 `502`。
- **`POST /bots/events/{name}`**：唯一**免 Bearer 令牌**的写入口。鉴权：`X-Bot-Token` 头或 `?token=` 查询参数，与渠道 token 常量时间比较；渠道未配置 token 或校验失败一律 `401 {"error":"unauthorized"}`。随后校验总开关/渠道启用、`allow_from` 与渠道消息格式；飞书 `url_verification` 回显 `{"challenge":"..."}`；有效文本消息 `202 {"ok":true,"accepted":true}` 并异步执行 Agent 回合。同渠道消息按到达顺序串行；回合中权限请求自动拒绝、`ask_user` 自动跳过；流式文本聚合为最终回复后按渠道格式 POST 到 `webhook_url`。不支持图片/文件/卡片等富媒体（返回 202 但忽略或错误体视渠道而定），无持久队列与重试。
- **安全提示**：`/bots/events/*` 仅依赖渠道 token 校验，请使用高强度随机 token，不要把 `--remote` 暴露到公网。

## 6. 生命周期时序

**冷启动**：Java 起 → 选端口 → 生成 token → 打印就绪行 → 壳读端口/token → 建窗口加载 URL → 前端建 SSE → `connected` → 拉 `/sessions`。

**生成中刷新页面**：SSE 断 → 页面重建 → `GET /events?lastEventId=<最后 seq>`（或浏览器自动带）→ 补发 → 渲染恢复；审批 pending 通过 `GET /approvals` 补列。v1.6 起已结算的审批/追问会随 `activate`/恢复的成对回放帧重建（events.md §3.5），`GET /approvals` 只补未决项。

**拔网线 5s**：SSE 自动重连（`retry` 间隔）→ 带 `Last-Event-ID` → 补发 → 前端去重；期间上行指令失败则提示重试，不静默丢。

**进程退出**：壳监听子进程退出 → 显示错误页（不静默白屏）；下次启动重来。

## 7. 幂等、重试、背压

- 下行帧天然按 `seq` 幂等（重复帧丢弃）。
- 上行：`cancel`/`ping` 幂等；`user_message` 用客户端生成的 `clientId` 去重（**新增字段，待定**）。
- 结算幂等：审批首次结算（REST 或 WS）落盘一次并广播一次 `permission_settled`，重复提交 `409 already_settled` 且不重复写盘/广播；追问重复 `settleQuestion` 直接忽略，同样不重复写盘/广播 `ask_user_settled`。
- 背压：事件队列有界，满时**丢弃 `stream_text` 中间帧**（可合并），**保留** `tool_use`/`tool_result`/`permission_request`/`turn_complete` 等结构事件。
- 超时：REST 默认 10s；SSE/WS 不设单次超时，靠心跳判活。

## 8. 与选型清单 D4 的差异（需确认）

| D4 原说法 | 本文细化 | 原因 |
|---|---|---|
| "事件流走 SSE，带 id + seq" | id 即 seq；帧体含完整 JSON | 前端一次解析即可得到 seq |
| "WS 负责上行" | WS 仅指令，且对无效指令有 `command_error` 回包 | 否则前端无法区分"断开"与"被拒" |
| "REST 做审批答复" | 补 `GET /approvals` 与幂等语义 | F12 刷新恢复必须有查询端点 |
| 无 | 新增 `/sessions`、`/healthz` | F1、壳就绪探测 |

## 9. 待定项

- [ ] 缓冲区容量与是否落盘
- [ ] `resync_required` 是否引入
- [ ] `user_message` 是否带 `clientId` 去重
- [ ] 生成中重复提交：排队 / 409
- [ ] 历史消息走 `/sessions/{id}/messages` 还是 SSE 重放
- [ ] token 走 cookie 还是 `Authorization` 头
- [ ] `pong` 走 WS 还是 SSE

## 10. 终端 WebSocket（`/terminal`，v1.1 新增）

### 10.1 为什么单独一条 WS

终端是**任意字节流 + 高频按键 + 大块输出**（构建日志可能一次几十 KB），
塞进 `/ws` 的 JSON 指令主干会拖慢事件通道。因此：独立连接、独立帧、互不影响
（spec C5：终端不可用不影响聊天）。

### 10.2 上行帧（前端 → 服务端）

全部是文本 JSON；字节数据一律 **base64**（不假设 UTF-8，ANSI 转义照原样）。

```json
{"type":"terminal_open","sessionId":"2026-12-13-1430-ab12","cols":120,"rows":30}
{"type":"terminal_input","data":"ZWNobyBoaQ0K"}
{"type":"terminal_resize","cols":100,"rows":40}
{"type":"terminal_close"}
```

| 帧 | 必填 | 说明 |
|---|---|---|
| `terminal_open` | `sessionId`；`cols`/`rows` 可选（默认 120×30，夹取 2–1000） | 首次打开或切回该会话：复用已有进程，但**不回放历史输出**（C4 由用户 2026-12-14 定：重开呈现新终端）。重开一个**仍存活**的会话时，服务端在 `terminal_ready` 之后补一次屏幕重绘（尺寸抖动 + Ctrl+L，见 10.4），让新面板立刻看到当前提示符，而不是黑屏等按键 |
| `terminal_input` | `data`（base64，解码后 ≤ 256KB） | 按键/粘贴；写入 PTY |
| `terminal_resize` | `cols`/`rows` | 窗口尺寸变化 |
| `terminal_close` | — | 只停止跟随（进程保留）；关应用才回收 |

### 10.3 下行帧（服务端 → 前端）

```json
{"type":"terminal_ready","sessionId":"…","shell":"pwsh.exe","cols":120,"rows":30,"buffered":"<base64>"}
{"type":"terminal_output","data":"<base64>"}
{"type":"terminal_exit","code":-1}
{"type":"terminal_error","message":"终端不可用：ConPTY 不可用"}
```

| 帧 | 触发 |
|---|---|
| `terminal_ready` | `terminal_open` 成功的确认；`buffered` 恒为空串（不回放，见 `terminal_open`） |
| `terminal_output` | PTY 有新输出（大小不定，前端追加到 xterm） |
| `terminal_exit` | 进程退出（`code` 未知时为 -1）；前端标"进程已退出"，可重开 |
| `terminal_error` | 打不开/写失败；**只影响终端面板**，事件流与聊天继续（C6） |

### 10.4 鉴权与边界

- 与 `/ws` 相同：仅回环监听；`onConnect` 校验 `Origin` 与 `?token=`，失败 `closeSession(1008)`。
- 同一连接同时只跟随一个会话；对未 open 的连接发 input/resize → 回 `terminal_error`，不崩连接。
- 断开连接（关面板/断网）只解除跟随，PTY 存活；重新 open 复用进程（C3 的核心验收点）。
- 不做逐帧 `seq`：终端语义是"字节流"，增量即可；**不做重放**（`buffered` 字段保留但恒为空串，见 10.2/10.3）。
- **重开活会话触发一次重绘**（2026-12-16 修黑屏）：只解除跟随不会让 PowerShell 重新打印提示符，而 `buffered` 恒空，新接上的 xterm 就是空白。服务端检测到 open 复用了仍存活的 `TerminalSession` 时，向 PTY 发一次"重绘触发"：行数先 −1 再还原（ConPTY 对同尺寸 resize 是 no-op，抖动才会重排/重发屏幕缓冲）+ Ctrl+L（0x0C，PSReadLine 的 `ClearScreen`：清屏并重绘当前行；不是回车，不会执行行编辑缓冲）。它只重绘**当前屏幕**，滚动缓冲仍不回放，因此不违反 C4 的"不回放历史输出"；新建会话（首次 open）不发，由新 shell 自己打印提示符。

### 10.5 版本记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0 | 2026-12-07 | 初版（SSE/WS/REST/鉴权） |
| v1.1 | 2026-12-13 | 新增 `/terminal` 终端帧（§10）；端点表补一行 |
| v1.2 | 2026-12-13 | 新增观察模式（§11）：`/events?session=` 路由、只读规则 |
| v1.3 | 2026-12-14 | 终审对齐：`connected` 删 `serverVersion`；`POST /messages` 实际只回 `{accepted:true}`；终端 open 不再回放历史（`buffered` 恒空） |
| v1.4 | 2026-12-15 | 阶段 5 D 方向：新增 §5.5 检查点/预览/回滚、§5.6 用量、§5.7 跨会话搜索；勘误 `GET /sessions` 实为数组、回滚体字段为 `id`、空 `q` 不报 400 |
| v1.5 | 2026-12-16 | 终端重开黑屏修复：`terminal_open` 复用仍存活的会话时，服务端补一次重绘触发（`buffered` 仍恒空、不回放历史） |
| v1.6 | 2026-12-20 | M6-C：新增 `PATCH /sessions/{id}`（重命名/置顶/归档，400 `invalid_request`/404 `unknown_session`）、`DELETE /sessions/{id}`（非当前/当前空闲重置并返回 `currentSessionId`/当前 busy 409/未知 404）、`GET /files`（q/limit、跳过目录与符号链接、排序规则）；会话列表与响应新增 `pinned`/`archived` 并合并 meta `title`（§5.3、§5.3.3）；`GET /sessions/{id}/messages` 回放含成对审批/追问帧，搜索跳过互动记录；错误体清单补 `invalid_request` |
| v1.7 | 2026-12-24 | 图片输入：`POST /messages` 支持 `{content, images}`（最多 4 张、单张 ≤5 MiB、png/jpeg/webp/gif），新增 `too_many_images` / `image_invalid` / `image_too_large`；仅图片消息、带图斜杠文本按普通消息、会话标题回退「图片消息」；`replay_user` 帧与 jsonl 记录携带 `images`，旧记录兼容；压缩边界保留图片；请求体上限 32 MiB（§5.2） |
| v1.8 | 2026-12-25 | 配置热重载：`POST /config/reload`（providers/prompt/client/protocol、`permission_mode`、hooks、MCP、子智能体/协调/fork 开关；原子应用，忙碌 409、校验失败 400 `{ok:false,error}`、部分 MCP 失败进 `mcpErrors`）与 `GET /config/current`；桌面 `configWatcher` 自动热重载（§5.8） |
| v1.9 | 2026-12-26 | 通用附件与消息操作：`POST /attachments`、`GET /attachments/{id}`（图片 ≤5 MiB、任意文件 ≤20 MiB，内容寻址去重，JSONL 只落引用）；`POST /messages` 支持 `attachments` 引用与纯附件消息、图片/文件上限；`POST /sessions/{id}/messages/{index}/edit|regenerate`（截断+文件回滚+`truncate` 事件+重跑回合）；`POST /sessions/{id}/rewind/undo` 与 rewind 响应 `undoToken`（一次性撤销回滚）；`replay_user` 增加 `attachments`；错误体清单补 `too_many_attachments`/`invalid_attachment`/`attachment_not_found`/`invalid_message`/`empty_message`/`not_found`/`edit_failed`/`undo_*`（§5.2、§5.4、§5.5、§5.9、§5.10） |
| v1.10 | 2026-12-26 | 附件治理（桌面端功能 9）：新增 `POST /attachments/cleanup`（`?dryRun=true` 只统计，返回 `{removed, removedBytes, kept, dryRun}`，500 `attachment_cleanup_failed`）；工作区/单会话附件配额 `attachments.max_workspace_bytes`（默认 500 MiB）/ `attachments.max_session_bytes`（默认 200 MiB），超限 413 `attachment_workspace_quota_exceeded`/`attachment_session_quota_exceeded`，随 `POST /config/reload` 热生效；`DELETE /sessions/{id}` 与过期会话清理回收独享附件、保留共享附件，归档与 rewind 不删文件；`/config/reload` 响应与 `GET /config/current` 增 `attachments` 字段（§5.8、§5.9） |
| v1.11 | 2026-12-26 | 会话分叉（桌面端功能 4）：新增 `POST /sessions/{id}/fork`（复制 0..messageIndex 前缀、标题 `源标题（分叉）`、`.fork.json` 侧车、复制 todos/changes/file-history 并裁剪到分叉点、成功后切到新会话）；`GET /sessions`/`PATCH` 返回项增 `fork` 字段；错误 `invalid_message`/`invalid_request`/`unknown_session`/`busy`/`fork_failed`（§5.11） |
| v1.12 | 2026-12-26 | 运行中引导（桌面端功能 3）：`POST /messages` 支持 `"guide": true` 纯文本引导（`202 {"accepted":true,"guide":true}`；`400 invalid_guide`；非运行中 `409 not_running`）；当前步骤结束后由 Agent 注入为普通 user 消息，SSE 先 `stream_end` 再 `replay_user {text, record}` 并继续回合；其余不变（§5.2） |
| v1.13 | 2026-12-26 | 工作区文件预览/编辑（桌面端功能 7）：新增 `GET /files/read`（`?path=` 文本/图片/二进制，或 `?attachment=` 只读附件）与 `POST /files/write`（`baseHash` 乐观锁，原子写、2 MiB 上限、不可写附件）；错误 `invalid_path`/`outside_workspace`/`file_not_found`/`file_too_large`/`hash_mismatch`/`not_text`/`invalid_request`（§5.12） |
| v1.14 | 2026-12-27 | 推理等级（DeepSeek 优先）：provider 配置新增 `reasoning_effort`（low/medium/high，缺省=默认）；新增 `POST /model/reasoning`（`busy`/`no_provider`/`invalid_model`/`invalid_request`，成功重建 client 并广播 `model` 事件，不重启）；`openai-compat` 发送 `reasoning_effort`，Responses/Anthropic 映射对应 effort；`connected`/`model`/`GET /config/current`/`POST /model` 增 `reasoningEffort`（§5.13） |
| v1.15 | 2026-12-27 | 高级设置接线与智能体开关（P0）：新增 `POST /agents`（三开关最小 patch、联动校验、`subagents_disabled`/`coordinator_active`、`agent_settings` 事件、错误体带 `message`）；三开关统一按有效值语义（协调者需子智能体、fork 需子智能体且非协调者），`/config/reload`/`GET /config/current`/`connected`/`model` 输出有效值并回显 `configured` 原始三值；`sandbox` 接入 remote 并经 `/config/reload` 热重载；`GET /config/current` 的 `hooks`/`mcpServers` 改为全量对象数组、新增 `sandbox` 有效值（§5.8、§5.14） |
| v1.16 | 2026-12-28 | v0.2.0 + v0.3.0：`POST /agents`、`/config/reload`、`GET /config/current`、`connected`/`model`/`agent_settings`/`subagents` 增 `maxSubagentDepth`（0–5，默认 1）；配置新增 `proxy` 并热重载、`GET /config/current` 回显 `proxy`/`proxyConfigured`；新增 `GET /backup/export`、`POST /backup/import`（128 MiB、replace/merge、manifest/zip-slip 校验）；新增 `/plugins` 列表/安装/启停/卸载与 `/bots` 状态/测试/入站事件（`POST /bots/events/{name}` 免 Bearer、渠道 token 校验）；请求体上限由 32 MiB 提升至 128 MiB（§5.2、§5.8、§5.14–§5.17） |

## 11. 观察模式（`?session=`，v1.2 新增）

### 11.1 约定

- 主窗口：`GET /events`（无 `session`）——沿用原语义。
- 观察窗：`GET /events?session=<id>`——服务端路由到该会话自己的 `SseHub`（§7.2），未知会话回 `404`。
- 观察窗是**只读视图**：前端不发 `POST /messages`、`POST /approvals/{id}`、`/ws` 写帧；审批/提问卡片置灰并显示"观察窗只读"。
- 观察窗不发 `POST /sessions/{id}/activate`，不切换主窗口会话。
- 打开方式：桌面壳右键会话 → `observe:open`（preload `openObserve`）；无桌面壳时回退 `window.open(...?observe=1&session=<id>)`。

### 11.2 URL 参数

| 参数 | 必填 | 说明 |
|---|---|---|
| `observe=1` | 是 | 标识观察模式 |
| `session` | 是 | 目标会话 id；与 `observe=1` 同时缺失/非法 → 前端不进入观察模式 |
| `token` | 是 | 与主窗口相同；前端消费后从地址栏剥离 |

### 11.3 版本记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.2 | 2026-12-13 | 新增观察模式（§11）：`/events?session=` 路由、只读规则 |
