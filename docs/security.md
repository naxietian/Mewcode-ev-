# 安全指南

> 面向使用者的安全说明：MewCode 在本机做什么、暴露哪些入口、如何加固、哪些风险需要你自己判断。
> 面向漏洞报告与安全模型，见仓库根目录的 [`SECURITY.md`](../SECURITY.md)；机器人回调的算法细节见 [`docs/02-protocol/bots-webhook-verification.md`](02-protocol/bots-webhook-verification.md)。

MewCode 是一个**单机、本地优先**的 AI 编程助手：Agent 就在你的机器上读写文件、执行命令，会话、配置与密钥都保存在本机。它默认**不监听公网、不上传遥测**。安全边界主要靠四件事：

1. **入口收敛**：Web/桌面远程服务默认只监听 `127.0.0.1`，并且除静态资源与健康检查外都要 Bearer 令牌。
2. **动作可控**：权限模式 + 审批卡片 + 命令规则白名单 + 可选 OS 沙箱。
3. **高危操作显式确认**：插件安装、机器人入站、远程监听、备份加密。
4. **可追溯**：审计日志记录关键安全事件（不记密钥）。

---

## 1. 快速加固清单

| 建议 | 做法 |
| --- | --- |
| API Key 不落盘 | 用 `api_key_env` 引用环境变量；或保证 `config.yaml` 权限为 `0600`（MewCode 会自动收紧） |
| 远程只在本机用 | `--remote` 保持默认 `127.0.0.1:18888` |
| 需要跨机访问 | 显式 `--allow-remote` + 配 `--tls-cert`/`--tls-key`，并放在受信网络/反向代理后 |
| 不写危险白名单 | 不要随手把 `rm`/`curl`/`powershell` 加进允许规则 |
| 只装可信插件 | 每次安装都会弹出信任确认；不要用来源不明的 `.zip` 或目录 |
| 机器人公网暴露 | 配 `encrypt_key`/`encoding_aes_key`/`secret` 等官方验签字段，别只靠共享 token |
| 导出备份带密码 | 设置 `X-Backup-Password`（≥8 位），尤其备份含 `config.yaml` 时 |
| 留意审计日志 | 定期看 `~/.mewcode/audit.log` 或 `GET /audit` |

---

## 2. 本地服务、令牌与远程访问

### 2.1 默认只监听回环

`--remote` 启动的 HTTP 服务（Web 界面 + REST + SSE + WS + 终端 WS）默认绑定 `127.0.0.1:18888`。启动后终端会打印带令牌的访问 URL：

```
http://127.0.0.1:18888/?token=<一次性随机令牌>
```

- 每次启动生成新的随机令牌（`ServerToken`，常量时间比较），不写入磁盘。
- **不提供令牌轮换/吊销 API**：令牌每次启动随机生成、不落盘；需要更换令牌时重启远程服务（旧令牌随进程退出失效，已打开的页面需用新 URL/令牌重新访问）。
- 除静态资源（`/`、`/assets/*`、`/favicon.ico`）、`/healthz` 与机器人回调 `/bots/events/*` 外，所有 `/` 与 SSE/WS 端点都要求 `Authorization: Bearer <token>`（SSE/WS 也接受 `?token=` 或 `Sec-WebSocket-Protocol`）。
- 同时校验 `Origin`/`Host`（`OriginPolicy`）：跨源请求返回 `403 forbidden_origin`，防止恶意网页借浏览器打你的本地服务。
- 静态资源与 `/healthz` 有意免鉴权（页面加载需要），它们不返回会话或文件数据；不要把它们当 API 用。

### 2.2 暴露到非回环地址：必须显式 `--allow-remote`

当绑定地址不是 `127.0.0.1` / `localhost` / `::1`（例如 `--remote=0.0.0.0:18888` 或 `--remote=192.168.1.20:18888`）时：

- **未传 `--allow-remote`**：服务拒绝启动，打印清晰错误并以非零码退出，**不会静默降级为回环**（避免你以为在公网其实没启动，或以为本地其实暴露了）。
- **传了 `--allow-remote`**：按你给的地址监听，并写审计事件 `remote.start`。请同时配 TLS，见下节。

等价地，可以在 `config.yaml` 的 `security:` 段配置（见 §2.6）：`allow_remote: true` 与 `--allow-remote` 等价，`bind_host` 指定监听地址（默认 `127.0.0.1`）；未显式允许时，非回环的 `bind_host` 会被配置校验拒绝（`security.bind_host 'x' requires security.allow_remote: true`）。

> 风险提示：`--allow-remote` 意味着同网段（甚至公网，取决于绑定地址与防火墙）的其他主机可以访问该端口。服务本身仍有 Bearer 令牌与 Origin 校验，但明文 HTTP 的令牌可被链路嗅探，因此**非回环部署务必启用 TLS**，并优先使用 VPN / 内网 / 带认证的反向代理。

### 2.3 TLS

```bash
# 启动远程服务并启用 HTTPS/WSS
java -jar build/libs/mewcode.jar --remote=0.0.0.0:18888 --allow-remote \
  --tls-cert /path/to/cert.pem --tls-key /path/to/key.pem
```

- `--tls-cert` 与 `--tls-key` 必须成对提供，且文件存在、可读；否则启动失败（不会半开）。
- 启用后监听 HTTPS/WSS，启动日志中的访问 URL 与令牌入口同步为 `https://`。
- 证书需为 PEM 格式；自签证书请由客户端/浏览器信任或放到反向代理后终结 TLS。
- TLS 仅作用于远程服务（Web/桌面远程模式），不影响 TUI 与 `-p` 打印模式。

### 2.4 安全响应头

所有 HTTP 响应统一加：

| 响应头 | 值 | 作用 |
| --- | --- | --- |
| `X-Content-Type-Options` | `nosniff` | 禁止 MIME 嗅探 |
| `X-Frame-Options` | `DENY` | 禁止被 iframe 嵌入（防点击劫持） |
| `Referrer-Policy` | `no-referrer` | 不向第三方泄露地址 |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` | 禁用不需要的浏览器能力 |
| `Cross-Origin-Opener-Policy` | `same-origin` | 隔离跨源窗口引用 |
| `Cross-Origin-Resource-Policy` | `same-origin` | 禁止跨源读取资源 |

HTML 文档额外返回严格 CSP：

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; connect-src 'self' ws: wss:;
font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
```

说明：`'unsafe-inline'` 仅用于样式（Mantine 等运行期内联样式）；脚本只允许同源。`connect-src` 允许同源 `ws:`/`wss:` 以支持 SSE/WebSocket 与终端。若你自行在反向代理上添加 CSP，请保留上述放宽项以免界面白屏。

### 2.5 宿主/容器提示

- 服务没有内置用户体系与多租户隔离：令牌持有者即拥有本机 MewCode 的全部能力（读写工作区、执行命令、管理插件与备份）。**不要把同一个令牌给不信任的人或服务。**
- 不要把 `--remote` 直接暴露在公网而不加 TLS 与访问控制。
- 进程以当前系统用户权限运行；OS 沙箱不是权限边界（见第 6 节）。

### 2.6 `security:` 配置段

所有安全开关都可以写在 `config.yaml`（或 `config.local.yaml` 覆盖）的 `security:` 段，与命令行参数等价：

```yaml
security:
  allow_remote: false          # 默认 false；true 等价于 --allow-remote
  bind_host: 127.0.0.1         # 默认 127.0.0.1；非回环（含 0.0.0.0/::）必须 allow_remote: true
  tls_cert: ""                 # 与 tls_key 成对配置才启用 HTTPS/WSS；启动期参数
  tls_key: ""
  audit_log: true              # 默认 true（审计常开）；false 关闭
  rate_limit_requests: 0       # 非机器人 API 的限流请求数/窗口；0=关闭（机器人 webhook 限流默认 60/60s，不受此字段影响）
  rate_limit_window_seconds: 60
  plugin_trust: null           # null=信任本机全部插件；配置列表后只有名单内的插件可安装/启用/加载组件
  backup_encryption: optional  # optional（默认，带密码才加密）| required（无密码导出 400 password_required）| off（带密码导出 400 encryption_disabled）
  protect_sensitive_files: true  # 拒绝通过工作区文件 API 读取 .env、密钥等敏感文件
  cors_origins: []             # 仅 allow_remote 时附加允许的跨源来源
```

- `audit_log`、`rate_limit_*`、`plugin_trust`、`backup_encryption`、`protect_sensitive_files`、`cors_origins` 等随 `POST /config/reload` 热重载生效；`allow_remote`、`bind_host`、`tls_cert`/`tls_key` 是启动期参数，修改后需重启远程服务。
- `config.local.yaml` 覆盖会合并 `security:` 段；工作区级的 `config.local.yaml` 若来自不受信仓库，请先检查其中的 `security:` 与 `permissions` 设置。
- `plugin_trust` 不是"安装确认"的替代品：每次安装仍须带 `trusted:true`（见 §5.1），二者叠加。

---

## 3. 审计日志

**默认常开**，不需要额外开关。位置：

- 默认 `~/.mewcode/audit.log`（`~` 为当前用户主目录）。
- 环境变量 `MEWCODE_AUDIT_LOG` 可覆盖为其他路径。
- 文件权限 `0600`（仅当前用户可读写）；位于用户目录，**不写入项目工作区**（避免被提交或泄露）。

格式为 JSON Lines，每行一条事件：

```json
{"ts":"2026-12-30T09:12:03.123Z","event":"auth.failed","actor":"none","ip":"127.0.0.1","detail":{"outcome":"failed","error":"missing_token","path":"/sessions"}}
{"ts":"2026-12-30T09:12:10.456Z","event":"bot.inbound","actor":"bot:feishu-bot","ip":"203.0.113.7","detail":{"outcome":"ok","channel":"feishu-bot","type":"feishu"}}
```

- `ts`：ISO-8601 UTC 时间字符串；`event`：事件名；`actor`：`bearer` / `none` / `bot:<name>` / `local` / `unknown`；`ip`：来源地址；`detail`：事件细节对象。
- 结果字段约定：成功事件在 `detail` 中带 `"outcome":"ok"`；失败事件带 `"outcome":"failed"` 与 `"error":"<原因>"`（例如 `rate_limited`、`invalid_token`、`invalid_signature`、`trust_required`、`plugin_untrusted`、`password_required`、`encryption_disabled`、`invalid_password`）。
- 机器人事件（`bot.inbound` / `bot.reject`）的 `detail` 含 `channel`、`type`、`outcome`，被拒时含 `reason`（如 `invalid_signature`、`invalid_token`、`sender_not_allowed`、`channel_disabled` 等）。
- **敏感值脱敏**：令牌、API Key、密码、`Authorization` 头、`X-Backup-Password`、机器人 `secret`/`encrypt_key` 等不写入；备份/插件/机器人事件只记录名称、路径与结果。
- 会记录的事件（便于你排查与取证）：

| 事件 | 触发时机 |
| --- | --- |
| `auth.failed` | Bearer 令牌缺失/错误、Origin 被拒 |
| `rate_limit` | 请求触发限流（机器人入站或非机器人 API 限流） |
| `plugin.install` / `plugin.toggle` / `plugin.uninstall` | 插件安装、启用/停用、卸载 |
| `backup.export` / `backup.import` | 备份导出/导入（不记密码） |
| `bot.inbound` / `bot.reject` | 机器人入站成功/被拒（签名、token、限流、停用、来源不在白名单等；`detail` 含 `channel`/`type`/`reason`） |
| `tool.begin` / `tool.end` | 工具调用开始/结束（按工具粒度，不写完整文件内容） |
| `config.reload` | 配置热重载 |
| `remote.start` / `remote.bind_denied` | 远程服务启动 / 非回环绑定被拒 |
| `hook.blocked` / `hook.error` | Hook 拦截了工具调用 / Hook 执行出错 |
| `security.violation` | 触发安全策略限制（如经文件 API 读取受保护的敏感文件） |

读取方式（需本机 Bearer 令牌）：

```http
GET /audit?limit=100&before=1798621923000
Authorization: Bearer <token>
```

- `limit`：1..500，默认 100，返回最近的 N 条（按时间升序）。`before`：可选，毫秒时间戳，只取该时刻之前的记录。
- 响应：`{"ok":true,"entries":[...],"total":<文件总条数>}`。

限制：审计日志是本地纯文本 JSONL，**不远程上报、不防篡改**。单个文件超过 10 MiB 时会轮转为 `audit.log.1`（只保留一份历史；Windows 上文件被占用时可能跳过轮转并继续追加）；`GET /audit` 只读取当前的 `audit.log`，更早的记录请直接查看 `audit.log.1`。它记录的是"发生了什么"，本机持有写权限的进程都可修改或删除，不能当作不可抵赖的取证依据。

---

## 4. 机器人（IM Webhook）安全

机器人让飞书/Lark、企业微信、QQ OneBot 或通用 Webhook 把消息送进 MewCode 会话。入站入口 `POST /bots/events/{name}` 是**唯一免 Bearer 令牌**的写入口（还有企业微信的 `GET /bots/events/{name}` 验证），因此单独加固：

### 4.1 入站限流

- 只作用于 `/bots/events/*`（`GET` 验证与 `POST` 回调都算），**不影响**其他 API。
- 按「来源 IP + 渠道名」计数，60 秒滑动窗口，默认 **60 次/分钟**。
- 环境变量 `MEWCODE_BOT_RATE_LIMIT` 可改为正整数；设为 `0` 关闭限流（不建议）。
- 超限返回：

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 12
Content-Type: application/json

{"error":"rate_limited","message":"请求过于频繁，请稍后再试"}
```

并写审计事件 `rate_limit`。注意：多实例/多进程各自计数，限流是单进程内存级的。机器人 webhook 限流**始终默认 60 次/60 秒**，与 `security.rate_limit_requests`（非机器人 API 的限流，默认 0=关闭）相互独立；后者开启后超限同样返回 `429 {"error":"rate_limited",...}`。

### 4.2 共享令牌（基础层）

未配置"官方安全字段"的渠道，仍必须通过共享令牌校验：`X-Bot-Token: <token>`、`?token=<token>`（或 OneBot 的 `Authorization: Bearer <token>`）。**未配置 token 的渠道一律拒绝**（fail-closed），不存在"无认证模式"。令牌比较为常量时间。

### 4.3 官方验签/解密（推荐）

配置了官方安全字段后，渠道进入"官方安全"路径：飞书/企业微信**不再接受**共享 token 作为身份依据，而是校验平台签名并解密载荷；OneBot 仍在共享 token 之外校验 HMAC 签名。**未配置这些字段时保持向后兼容**（仅共享 token）。

| 渠道 | 配置字段 | 作用 |
| --- | --- | --- |
| 飞书 / Lark | `verification_token` | 校验事件体 `token`（`url_verification` 与事件回调） |
| 飞书 / Lark | `encrypt_key` | 启用加密事件：`X-Lark-Signature` 校验 + 解密 `encrypt` 字段（AES-256-CBC） |
| 企业微信 | `encoding_aes_key` | 校验 `msg_signature` + 解密 `Encrypt` 字段（AES-256-CBC） |
| 企业微信 | `corp_id` | 校验解密后的 `receiveid` 与 `corp_id` 一致 |
| OneBot | `secret` | 校验 `X-Signature: sha1=<HMAC-SHA1 hex>`（对原始请求体） |

错误码：

| 情况 | HTTP | `error` |
| --- | --- | --- |
| 签名/令牌不匹配 | 401 | `invalid_signature` |
| 解密失败、密文损坏、`receiveid` 不符 | 400 | `decrypt_failed` |
| 缺少/错误的机器人令牌（共享 token 或 OneBot Bearer） | 401 | `invalid_token` |

> 飞书/企业微信的签名与解密算法、字段布局、示例载荷见 [`docs/02-protocol/bots-webhook-verification.md`](02-protocol/bots-webhook-verification.md)。配置后请用「设置 → 机器人 → 发送测试消息」或平台自带的"回调测试/验证 URL"确认。

### 4.4 其他机器人防线与风险

- `bots.enabled` 总开关、渠道级 `enabled`、`allow_from`（允许的来源 ID，留空表示不限制来源）都在入站时校验。
- 机器人消息会**以当前活动会话的权限执行**（等同有人替你发消息）。因此：把机器人接进有写权限的会话前，先想清楚谁能在 IM 里给它发消息；`allow_from` 应尽量收紧。
- 交互审批在机器人路径下**不支持**（自动拒绝并在回复中提示），所以不要用机器人跑依赖审批的高危操作。
- 仅支持文本出入站，无持久队列/失败重试；出站 Webhook 使用应用 HTTP 客户端（不走应用 `proxy` 配置）。
- 回调 URL 若暴露在公网，至少配共享 token；能配官方验签就配官方验签。回调地址中不含你的远程令牌。

---

## 5. 插件、Skills、Hooks 与 MCP 的风险

### 5.1 插件信任确认

插件可以往 `~/.mewcode/plugins/<name>/` 安装，并带入技能、斜杠命令、智能体、Hooks、MCP 服务。**它们等价于你本机执行的代码/配置**，因此：

- `POST /plugins/install` 必须显式声明信任：
  - 目录安装：`{"path":"/abs/dir","replace":false,"trusted":true}`
  - zip 安装：`POST /plugins/install?replace=true&trusted=true`（原始 zip 请求体）
- **未受信任插件 → `403 plugin_untrusted`**：`security.plugin_trust` 配置为非空名单后，名单外的插件在**安装、启用与加载组件**时都会被拒绝，返回 `403 {"error":"plugin_untrusted", ...}`（不是 `400`）。卸载不受白名单限制（便于移除不再信任的插件）；已加载的组件在下次热重载/重启后不再生效。
- **缺少信任确认 → `400 trust_required`**（与白名单是两个独立检查）：缺少或非 `true` 的 `trusted` 返回 `400 {"error":"trust_required", ...}`。该确认不落盘、没有配置/环境变量可以绕过；每次安装或上传 zip 都要重新确认。
- 白名单：`security.plugin_trust` 为 `null`（默认）时信任本机全部插件；配置非空列表后，只有匹配名单的插件可被安装/启用/加载（支持 `*` / `**` 通配，如 `**` 表示全部）。
- 设置页「插件」在安装前有确认弹窗；安装、启停、卸载都会写审计事件。

安装限制（降低但不消除风险）：单插件解压后 ≤ 64 MiB、zip ≤ 32 MiB、条目数 ≤ 2000、拒绝路径穿越与非法名称。

**建议**：只安装你读得懂或信任来源的插件；安装前检查 `mewcode-plugin.json`、`hooks` 与 `mcp_servers` 段；不要安装来源不明的 zip。插件没有签名校验，也没有市场与自动更新。

### 5.2 Skills / 自定义命令 / 智能体

`.mewcode/skills|commands|agents/` 与 `~/.mewcode/...` 下的 Markdown 会被注入提示词或展开为命令/子智能体。它们不能直接执行代码，但会**影响模型的决策与提示内容**——恶意指令（提示注入）可以诱导 Agent 调用工具。来自外部仓库的 `.mewcode/` 内容应像代码一样审查。

### 5.3 Hooks

`hooks` 在 `session_start` / `session_end` / `pre_tool_use` / `post_tool_use` 时执行你配置的命令。`pre_tool_use` 返回拒绝可阻止工具执行（`reject`/`once`/`async`）。Hook 命令以当前用户权限运行——**只配置你自己写的或可信的命令**；不要从不受信来源复制 hooks 配置。

### 5.4 MCP 服务

`mcp_servers` 会启动 stdio 子进程或连接 HTTP MCP 服务，并把它们的工具暴露给模型。MCP 服务可能是任意第三方代码，能返回恶意工具描述/结果来影响模型。只接入可信的 MCP 服务；用 `node.exe` 等绝对路径启动时同样要确认其来源。

### 5.5 审批与 YOLO 模式

- `default` / `accept-edits` / `plan` 模式下，写文件与执行命令需逐项审批（`plan` 只允许写计划文件）。
- `bypass`（YOLO）模式**全部自动批准**，包括命令执行；仅在隔离环境或你完全清楚后果时使用。
- "Yes, and don't ask again for this pattern" 会把对应命令模式写入白名单（`~/.mewcode` 配置）；请避免加入宽泛模式（如 `rm *`、`curl *`、`powershell *`）。
- `/sandbox` 可快捷切换权限模式。

---

## 6. 沙箱与权限（含未覆盖范围）

- 权限系统（`PermissionChecker` + `PermissionMode`）负责"要不要问"，沙箱（`BwrapSandbox` / `SeatbeltSandbox` / `SandboxFactory`）负责"即使批准了也尽量限制影响面"。
- **Linux**：依赖 `bwrap`（bubblewrap）；**macOS**：依赖 `sandbox-exec`；**Windows**：沙箱不可用（工具按常规用户权限与审批执行）。
- 沙箱不是强隔离边界：网络、pty、部分路径与工具行为可能不在覆盖范围内；`sandbox.enabled=false`、`auto_allow`、`network_enabled` 可放宽。
- TUI、`-p` 打印模式与 Web/桌面共享同一套权限与沙箱逻辑；但机器人路径无法进行交互审批（见 4.4）。
- 真正敏感的操作请放到容器/虚拟机/独立用户账户中运行，而不是只依赖审批卡片。

---

## 7. 备份与加密

- **导出**：`GET /backup/export`（`?settingsOnly=true` 只含配置；默认包含会话、记忆、技能、命令、智能体、附件以及 `config.yaml`，`?includeConfig=false` 可让完整备份排除 `config.yaml`，此时备份不含 API Key）。普通导出为 zip；带密码（请求头 `X-Backup-Password` 或查询参数 `?password=`，二者任选其一，推荐请求头，避免密码进入 URL/访问日志）时返回加密容器，响应 `Content-Type: application/octet-stream`，下载文件名 `*.mewbackup`。
- **加密容器**（`.mewbackup`）：8 字节魔数 `MEWENC01` + 16 字节 salt + 12 字节 nonce + AES-256-GCM 密文（含认证 tag）。密钥由 PBKDF2-HMAC-SHA256（210000 次迭代）从密码派生。密码 8–128 字符。
- **导入**：`POST /backup/import`（zip 体；`?mode=replace|merge`、`?settingsOnly=true`）。自动识别加密/普通 zip。密文缺密码或密码错误 → `400 {"error":"invalid_password"}`；密码长度非法 → `400 {"error":"invalid_request"}`。
- **自动快照**：每次导入前会在 `~/.mewcode/backups/` 生成快照，便于回滚：无密码时写 `pre-import-<时间戳>.zip`；带密码（或策略要求加密）时快照本身也会加密为 `pre-import-<时间戳>.mewbackup`，避免把明文密钥留在磁盘。快照失败则中止导入。
- 限制：清单校验、路径穿越拒绝、128 MiB 上限、单条目/解压上限；但导入仍会覆盖 `replace` 模式下的数据——先确认来源。
- 密码不会写入审计日志或磁盘；**忘记密码无法恢复**加密备份。
- `security.backup_encryption` 策略：`optional`（默认，仅当请求带密码才加密，不带密码仍导出普通 zip）、`required`（导出必须带密码，无密码 → `400 {"error":"password_required"}`；导入必须使用加密备份并提供密码，否则 → `400 {"error":"invalid_password"}`）、`off`（禁用加密，带密码导出 → `400 {"error":"encryption_disabled"}`，只允许普通 zip）。浏览器/桌面端在 `required` 下会要求你输入密码。

```bash
# 导出加密备份
curl -sS -H "Authorization: Bearer $TOKEN" -H "X-Backup-Password: my-strong-pass" \
  -o backup.mewbackup "http://127.0.0.1:18888/backup/export"

# 导入（自动识别加密）
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H "X-Backup-Password: my-strong-pass" \
  --data-binary @backup.mewbackup "http://127.0.0.1:18888/backup/import?mode=replace"
```

> API Key 若被包含在导出中（默认包含配置，且配置里是明文 key；`?includeConfig=false` 可让完整备份排除配置），加密备份能保护它；但仍建议用 `api_key_env` 从环境变量提供密钥。

---

## 8. 配置与密钥

### 8.1 `api_key_env`（推荐）

`config.yaml` 的 provider 支持 `api_key_env`，从环境变量读取密钥，避免明文落盘：

```yaml
providers:
  - name: deepseek
    protocol: openai-compat
    base_url: https://api.deepseek.com
    model: deepseek-chat
    api_key_env: DEEPSEEK_API_KEY     # 推荐；启动/重载时从环境变量读取
    # api_key: sk-...                 # 或直接写明文（仅在你接受风险时）
```

- 环境变量优先于同名字段的明文 `api_key`（推荐只留其一）。
- 环境变量通过桌面启动器/系统环境/`dev.ps1` 传入；改环境变量后需重启或触发热重载（`POST /config/reload`）。
- 注意：环境变量仍可能被同用户的其他进程读取；不要把 key 提交进仓库。

### 8.2 配置文件权限 `0600`

- 桌面端在保存 `config.yaml` 后、后端在成功加载 `config.yaml` 后，都会尝试将其权限收紧为 `0600`（POSIX；Windows 忽略权限位差异，依赖用户目录 ACL）。
- 这能减少同机其他用户读取密钥的机会，但不防同用户恶意进程；**真正敏感的环境建议用 `api_key_env` + 受控环境**。
- `config.local.yaml`（工作区本地覆盖）也建议保持 `0600`；项目 `.mewcode/config.yaml` 通常不含密钥，共享时请确认没有 key。

### 8.3 其他

- 不要提交 `~/.mewcode/` 或含 key 的 `config.yaml`；`.gitignore` 已忽略常见本地文件，但请自行检查。
- 环境变量方式（`DEEPSEEK_API_KEY` 等）需要你的 shell/服务管理器能提供它；桌面端从图形环境启动时，环境变量取决于登录会话。

---

## 9. 安装包、更新与供应链

- **安装包未做代码签名**：Windows SmartScreen 会提示"未知发布者"，macOS 未签名/未公证。请从 GitHub Releases 下载，并核对 `SHA256SUMS`（`node scripts/verify-release.mjs <dir|version>` 或 `sha256sum -c`）。不要从第三方镜像获取安装包。
- **自动更新**：`electron-updater` 基于 GitHub Releases 的 `latest.yml`；使用**系统代理**，不读取应用内 `proxy` 配置。macOS 无自动更新（未签名/未公证）。
- **macOS 安装**：未签名应用可能被 Gatekeeper 拦截，需要手动允许（右键 → 打开，或系统设置 → 隐私与安全性）。
- **SBOM 与依赖审计**：`node scripts/sbom.mjs` 生成 CycloneDX JSON（Java + Node 依赖）；`docs/testing.md` 记录了依赖审计与构建验证流程。Java 依赖由 Gradle 解析（`build.gradle.kts` + `gradle.lockfile`/依赖清单以仓库为准），Node 依赖见 `frontend/package-lock.json`、`desktop/package-lock.json`。
- **CI**：`CI` 工作流执行后端测试、前端测试与覆盖率、桌面测试与类型检查、构建；`Release` 工作流在 `v*` tag 上带测试门禁发布。发布流水线不签署二进制。
- **第三方内容**：模型服务、MCP 服务、插件、机器人平台、Webhook 目标、托管技能都是信任边界之外的；它们返回的数据/指令应视为不可信输入，不要盲目执行。

---

## 10. 数据位置与清理

| 路径 | 内容 |
| --- | --- |
| `~/.mewcode/config.yaml` | 全局配置（含 provider、权限、代理、机器人、插件注册表等）；`0600` |
| `~/.mewcode/audit.log` | 审计日志（JSONL，`0600`） |
| `~/.mewcode/crash.log` | 崩溃日志（无堆栈时提示路径） |
| `~/.mewcode/prompt_history.jsonl` | TUI 输入历史 |
| `~/.mewcode/backups/` | 备份与导入前自动快照（无密码 `pre-import-*.zip`；带密码 `pre-import-*.mewbackup`，加密） |
| `~/.mewcode/plugins/`、`skills/`、`commands/`、`agents/` | 用户级扩展 |
| `~/.mewcode/memory` 等 | 自动记忆与相关状态 |
| `<workspace>/.mewcode/sessions/*.jsonl` | 会话记录（JSONL） |
| `<workspace>/.mewcode/attachments/` | 会话附件 |
| `<workspace>/.mewcode/plans/` | 计划模式计划文件 |
| `<workspace>/.mewcode/config.local.yaml` | 工作区本地配置覆盖 |
| 桌面偏好（`userData` JSON） | 窗口/侧栏/输入框尺寸等界面偏好 |

清理：删除对应会话/附件/日志即可；`/clear` 只是新开会话，不会删除旧会话文件。卸载桌面端不会自动删除 `~/.mewcode/`，需要手工清理。

---

## 11. 未覆盖范围（明确不保证）

- 没有操作系统 keychain/keyring 集成：密钥要么在 `api_key_env` 指向的环境变量里，要么以明文（`0600`）存在配置中。
- 安装包未签名；没有 macOS 公证；自动更新没有独立签名校验（依赖 HTTPS 与 release 资产）。
- Windows 无 OS 沙箱；Linux/macOS 沙箱依赖外部工具且非强隔离。
- 审计日志为本地 JSONL，不防篡改、不上报；单文件 10 MiB 轮转到 `audit.log.1`（仅保留一份，`GET /audit` 只读当前文件）；`GET /audit` 需要 Bearer 令牌。
- 限流只在单进程内存内生效，不防分布式/多连接洪泛；机器人 webhook 默认限流 60 次/60 秒，非机器人 API 限流默认关闭（`security.rate_limit_requests` 可开启）。
- 机器人无持久队列与重试；出站 Webhook 不走应用代理；审批在机器人路径自动拒绝。
- 插件无签名、无市场、无自动更新；信任确认是"人肉白名单"。
- 本地服务无用户体系：令牌=全部权限；不要共享令牌。
- 远程服务没有内置的暴力破解防护（令牌为高熵随机值，但请限制网络暴露面）。

---

## 12. 报告安全问题

请**不要**在公开 Issue 中披露漏洞细节。使用 GitHub Security Advisories 私密报告：

<https://github.com/naxietian/Mewcode-ev-/security/advisories/new>

支持版本、响应流程与安全模型见 [`SECURITY.md`](../SECURITY.md)。
