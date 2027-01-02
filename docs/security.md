# 安全指南

> 面向使用者的安全说明：MewCode 在本机做什么、暴露哪些入口、如何加固、哪些风险需要你自己判断。
> 面向漏洞报告与安全模型，见仓库根目录的 [`SECURITY.md`](../SECURITY.md)；机器人回调的算法细节见 [`docs/02-protocol/bots-webhook-verification.md`](02-protocol/bots-webhook-verification.md)。

MewCode 是一个**单机、本地优先**的 AI 编程助手：Agent 就在你的机器上读写文件、执行命令，会话、配置与密钥都保存在本机。它默认**不监听公网、不上传遥测**。安全边界主要靠五件事：

1. **入口收敛**：Web/桌面远程服务默认只监听 `127.0.0.1`，并且除静态资源与健康检查外都要 Bearer 令牌。
2. **动作可控**：权限模式 + 审批卡片 + 命令规则白名单 + 可选 OS 沙箱（Linux/macOS 文件系统与网络隔离；Windows Job Object 资源/生命周期隔离）。
3. **密钥不落盘**（v0.5.0）：API Key 默认存入系统凭据存储（DPAPI / Keychain / Secret Service），不可用时回退 AES-256-GCM 加密文件；`config.yaml` 只留 `api_key_stored` 标记。
4. **高危操作显式确认**：插件安装、机器人入站、远程监听、备份加密。
5. **可追溯**：审计日志记录关键安全事件（不记密钥），含 `credential.set` / `credential.delete`。

---

## 1. 快速加固清单

| 建议 | 做法 |
| --- | --- |
| API Key 不落盘 | v0.5.0 起在设置页/桌面端保存时自动存入系统凭据存储（DPAPI / Keychain / Secret Service），`config.yaml` 只写 `api_key_stored` 标记；也可继续用 `api_key_env` 引用环境变量；旧配置里的明文 `api_key` 建议手动删除或迁移 |
| 旧明文 Key 迁移 | 打开设置 → 模型服务，重新填写一次 Key 并保存（会写入凭据存储并重写为 `api_key_stored` 标记）；或手动把 `api_key` 改成 `api_key_env` |
| 远程只在本机用 | `--remote` 保持默认 `127.0.0.1:18888` |
| 需要跨机访问 | 显式 `--allow-remote` + 配 `--tls-cert`/`--tls-key`，并放在受信网络/反向代理后 |
| 不写危险白名单 | 不要随手把 `rm`/`curl`/`powershell` 加进允许规则 |
| 只装可信插件 | 每次安装都会弹出信任确认；不要用来源不明的 `.zip` 或目录 |
| 机器人公网暴露 | 配 `encrypt_key`/`encoding_aes_key`/`secret` 等官方验签字段，别只靠共享 token |
| 导出备份带密码 | 设置 `X-Backup-Password`（≥8 位），尤其备份含 `config.yaml` 或旧明文 `api_key` 时 |
| 不随意导出观测数据 | 可观测性默认只在本机；只在信任接收端时才设置 `MEWCODE_OTLP_ENDPOINT`，否则保持不设置 |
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
| `credential.set` / `credential.delete` | 凭据写入/删除（`detail` 含 `provider`、`backend`、`outcome`；**绝不记录密钥值**） |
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

- 权限系统（`PermissionChecker` + `PermissionMode`）负责"要不要问"，沙箱（`BwrapSandbox` / `SeatbeltSandbox` / `WindowsSandbox`，由 `SandboxFactory` 按平台选择）负责"即使批准了也尽量限制影响面"。二者独立：开启沙箱不改变审批模式；只有 `sandbox.auto_allow: true` **且沙箱真正提供文件系统隔离**时，才把沙箱内命令自动放行（规则文件的 deny/ask 仍先生效）。
- 平台驱动与能力边界（`GET /config/current` 的 `sandbox.driver` 如实上报）：

| 平台 | 驱动（`driver`） | 文件系统隔离 | 网络隔离 | 资源 / 生命周期 | `auto_allow` |
| --- | --- | --- | --- | --- | --- |
| Linux | bubblewrap（`bwrap`） | 是：根文件系统只读挂载，仅工作区与 `/tmp` 可写，敏感路径（`deny_write`）强制只读 | `network_enabled: false` 时 `--unshare-net` | 命令超时、输出上限、临时目录清理 | 生效（`autoAllowEnforced=true`） |
| macOS | seatbelt（`sandbox-exec`） | 是（同上的写入白名单/只读覆盖） | 由 `network_enabled` 控制 | 命令超时、输出上限、临时目录清理 | 生效（`autoAllowEnforced=true`） |
| Windows（v0.5.0） | Job Object（`job-object`） | **否**（`filesystemRestricted=false`） | **否**（`networkRestricted=false`） | 进程数上限（默认 64）、作业提交内存（默认 4096 MB）、作业 CPU 时间（默认不限）、父进程退出/取消/超时即终止整个作业 | **不生效**（`autoAllowEnforced=false`，命令仍走审批） |

- **Windows Job Object 沙箱（v0.5.0）**：`WindowsSandbox` 调用系统自带的 PowerShell 5.1 运行内嵌 C# helper（`windows-sandbox-helper.ps1`，打包在 jar 资源内，不依赖外部文件），以挂起方式创建命令 shell、加入 Job Object 后再恢复执行，并设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`、`JOB_OBJECT_LIMIT_ACTIVE_PROCESS`、`JOB_OBJECT_LIMIT_JOB_MEMORY`、可选的 `JOB_OBJECT_LIMIT_JOB_TIME`，同时用父进程 PID watchdog 避免孤儿作业。它**只做资源与生命周期隔离**：不限制文件系统写入、不隔离网络、不降权，也不改变环境变量/注册表/其他用户资源的可见性；未采用 AppContainer（需要包身份与 ACL 授权，复杂度和误伤风险高）。
- **状态如实上报**：`GET /config/current` 的 `sandbox` 为 `{enabled, autoAllow, autoAllowEnforced, networkEnabled, driver, filesystemRestricted, networkRestricted}`。`enabled` 表示实际生效（配置开启且驱动可用），`autoAllow`/`networkEnabled` 回显配置，`autoAllowEnforced` 仅在 `autoAllow` 开启且 `filesystemRestricted` 为真时为真。设置 → 高级 → 沙箱按驱动显示能力说明；Windows 下明确提示"不提供文件系统写入隔离与网络隔离，沙箱内自动放行不会生效（autoAllowEnforced=false），命令仍按审批流程执行"。
- 沙箱不是强隔离边界：`bwrap`/`seatbelt` 也不覆盖 pty、部分路径与工具行为，且依赖外部工具可用；`sandbox.enabled=false`（默认关闭，需在 `config.yaml` 或设置页开启）、`auto_allow`、`network_enabled` 可放宽。真正敏感的操作请放到容器/虚拟机/独立用户账户中运行，而不是只依赖审批卡片或沙箱。
- TUI、`-p` 打印模式与 Web/桌面共享同一套权限与沙箱逻辑；TUI 的 `/sandbox 1|2|3` 可切换"沙箱+自动放行 / 沙箱+常规权限 / 关闭"。**已知限制**：TUI 的 `/sandbox 1` 目前在 Windows 上仍会把"沙箱内自动放行"置为开启（未按 `restrictsFilesystem()` 降级）；Windows 上请使用 `/sandbox 2`、保持沙箱关闭，或依赖 Web/桌面设置页（其 `auto_allow` 已在服务端按能力降级）。机器人路径无法进行交互审批（见 4.4）。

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

> API Key 若被包含在导出中（默认包含配置；v0.5.0 起由凭据存储托管的 provider 在 `config.yaml` 里只有 `api_key_stored: true`，**不再导出明文 key**；旧配置里的明文 `api_key` 仍会随 `config.yaml` 导出，`?includeConfig=false` 可让完整备份排除配置），加密备份能保护它；系统凭据存储本身不在备份范围内，换机/重装后需要重新保存 Key 或改用 `api_key_env`。

---

## 8. 凭据存储与密钥（v0.5.0）

### 8.1 系统凭据存储（推荐，v0.5.0）

在设置页 / 桌面端保存模型服务时，新填写的 API Key 会先写入**系统凭据存储**，`config.yaml` 中只保留 `api_key_stored: true` 标记、不再写明文：

| 平台 | `backend` | 存储方式 | 说明 |
| --- | --- | --- | --- |
| Windows | `dpapi` | `~/.mewcode/credentials.dpapi`（DPAPI `CurrentUser` 范围整体加密） | 与当前 Windows 用户绑定；换用户/重装后需重新保存 |
| macOS | `keychain` | 登录钥匙串：`security add-generic-password -U -s com.mewcode.credentials -a <provider> -w <secret>` | 写入瞬间密钥会出现在 `security` 进程命令行（`ps` 可见） |
| Linux | `secret-service` | `secret-tool store --label=... service com.mewcode.credentials account <provider>` | 依赖可用的 Secret Service（gnome-keyring / KWallet 等） |
| 回退 | `file` | `~/.mewcode/credentials.enc`（AES-256-GCM，随机 salt/nonce，`MCRED1` 格式）+ `~/.mewcode/credentials.key`（32 字节随机密钥，`0600`） | 系统后端不可用/探测失败时自动回退 |

- 选择后端：`MEWCODE_CREDENTIAL_BACKEND=auto|dpapi|keychain|secret-service|file`（或 `-Dmewcode.credential.backend=...`）。`auto` 按平台探测可用性，不可用时回退 `file`；显式指定但不可用时同样回退 `file`，不会让保存直接失败。
- provider 的 `name` 同时作为凭据条目的 account，仅允许 `[A-Za-z0-9._-]+`、最长 128 字符；`~/.mewcode/credentials.index` 只保存"已存 provider 名称"列表（不含密钥），用于 `GET /credentials` 与快速判断。
- 接口（均需 Bearer 令牌）：
  - `GET /credentials` → `{ok, backend, available, stored:[...]}`，只返回后端、可用性与已存 provider 名列表，**不返回密钥**。
  - `PUT /credentials/<name>`，请求体 `{"apiKey":"..."}` → 写入凭据存储并更新索引，响应 `{ok, provider, backend, available, stored}`；错误码 `invalid_provider_id`（名称非法）、`invalid_request`（非 JSON 对象）、`empty_api_key`、`credential_store_error`（500）；写审计 `credential.set`（`detail` 含 `provider`/`backend`/`outcome`，不记密钥）。
  - `DELETE /credentials/<name>` → 幂等删除凭据并更新索引，响应含 `deleted` 与最新 `stored`；写审计 `credential.delete`。
- 解析优先级（`ProviderConfig.resolvedApiKey()`，每次调用实时查询）：**明文 `api_key`（旧兼容）> 系统凭据存储 > `api_key_env` > 协议默认环境变量**。`api_key_stored: true` 只是"已托管"标记，不等于密钥一定存在（凭据存储损坏/不可用时按未存处理并继续回退）；若配置里仍有明文 `api_key`，明文优先。
- 保存流程：桌面端 `prepareProvidersForSave` 与前端设置页先 `PUT /credentials/<name>`，成功后才写 `config.yaml`（写 `api_key_stored: true` 并移除明文 `api_key`）；凭据写入失败、后端不可达或 `stored` 未包含该服务名时**中止保存并提示**（错误文案不含密钥），不会悄悄退回明文。仅当服务名含不支持字符（无法作为钥匙串标识，`^[A-Za-z0-9._-]+$` 之外）时，才按旧方式明文写入 `config.yaml` 并在保存成功后给出告警；这是当前唯一的明文回退路径，建议改用合法服务名或 `api_key_env`。
- 限制与风险：macOS 通过 `security` CLI 写入时 `-w <secret>` 短暂暴露在进程命令行；回退文件模式下 `credentials.key` 与 `credentials.enc` 对同用户恶意进程可读（`0600` 只防其他用户）；系统凭据存储只保护静态密钥，不防同用户进程读取模型客户端内存；凭据存储不随备份导出，换机/重装/清理 `~/.mewcode` 后需重新保存；旧配置中的明文 `api_key` **不会自动迁移**。
- 迁移旧明文 Key：打开 设置 → 模型服务，重新填写 Key 并保存（会写入凭据存储并改为 `api_key_stored`），然后确认 `config.yaml` 里已无 `api_key` 明文；或改用 `api_key_env`。

### 8.2 `api_key_env`（仍推荐）

`config.yaml` 的 provider 支持 `api_key_env`，从环境变量读取密钥，避免明文落盘：

```yaml
providers:
  - name: deepseek
    protocol: openai-compat
    base_url: https://api.deepseek.com
    model: deepseek-chat
    api_key_env: DEEPSEEK_API_KEY     # 推荐；启动/重载时从环境变量读取
    # api_key: sk-...                 # 旧兼容明文（仅在你接受风险时）
```

- 优先级：明文 `api_key` > 凭据存储 > `api_key_env` > 协议默认环境变量（推荐只留其一，尤其不要同时保留明文与 `api_key_env`）。
- 环境变量通过桌面启动器/系统环境/`dev.ps1` 传入；改环境变量后需重启或触发热重载（`POST /config/reload`）。
- 注意：环境变量仍可能被同用户的其他进程读取；不要把 key 提交进仓库。

### 8.3 配置文件权限 `0600`

- 桌面端在保存 `config.yaml` 后、后端在成功加载 `config.yaml` 后，都会尝试将其权限收紧为 `0600`（POSIX；Windows 忽略权限位差异，依赖用户目录 ACL）。
- 这能减少同机其他用户读取密钥的机会，但不防同用户恶意进程；**真正敏感的环境建议用系统凭据存储或 `api_key_env` + 受控环境**。
- `config.local.yaml`（工作区本地覆盖）也建议保持 `0600`；项目 `.mewcode/config.yaml` 通常不含密钥，共享时请确认没有旧明文 key。

### 8.4 其他

- 不要提交 `~/.mewcode/`（含 `credentials.*`、`config.yaml`）或含 key 的 `config.yaml`；`.gitignore` 已忽略常见本地文件，但请自行检查。
- 环境变量方式（`DEEPSEEK_API_KEY` 等）需要你的 shell/服务管理器能提供它；桌面端从图形环境启动时，环境变量取决于登录会话。

---

## 9. 可观测性数据与 OTLP 导出（v0.5.0）

可观测性默认开启但**只在本机内存**；只有显式设置 `MEWCODE_OTLP_ENDPOINT` 才会向外导出。

- 环境变量：
  - `MEWCODE_OBSERVABILITY`：总开关，默认开启；`0`/`false`/`off`/`no` 关闭，关闭后指标与最近 trace 记录变为空操作，面板提示已关闭。
  - `MEWCODE_OTLP_ENDPOINT`：OTLP/HTTP 基地址（如 `http://localhost:4318`）；**未设置时不启用任何导出**。
  - `MEWCODE_OTEL_SERVICE_NAME`：OTLP `service.name` 资源属性，默认 `mewcode`。
  - `MEWCODE_OBSERVABILITY_SAMPLE_RATE`：trace 采样比例 `[0, 1]`，默认 `1.0`。
  - `MEWCODE_OBSERVABILITY_SPAN_CAPACITY`：最近 span 环形缓冲容量，默认 `1000`（范围 1–100000）。
  - 以上变量在 `--remote` 服务启动时读取一次；修改需重启远程服务。
- 数据面端点（均需 Bearer 令牌，与其余 API 同级保护）：
  - `GET /metrics`：本地指标快照（HTTP 请求数/耗时/错误、SSE 活跃与累计、工具调用、LLM 调用与 token、回合耗时、JVM 堆/线程/运行时长、Top 路由与 Top 工具）。
  - `GET /traces?limit=`：最近 span（默认 100，上限 500），返回 `spans`、`capacity`、`sampleRate`、`enabled` 等。
  - `GET /diagnostics/crash?limit=`：读取 `<cwd>/.mewcode/crash.log`（优先 `user.dir`，否则进程 cwd 相对路径）的最近记录（默认 20 条，范围 1–100）；只读这一个固定路径，**不接受任意文件路径**，用于查看后端 / TUI 进程的崩溃日志。
- 数据内容与隐私：
  - 指标与最近 span 只保存在**进程内存**中，重启即清空；不写数据库、不做持久化指标存储、无告警。
  - 观测字段主要包括路由、HTTP 方法、状态码、工具名、耗时、LLM 协议/token 统计、JVM 指标、trace/span 属性；**不包含 API Key、Authorization 头、提示词/文件正文**（不记录请求体与响应体）。
  - 崩溃日志来自本地 `.mewcode/crash.log`（`CrashLog` 记录的 `start`/`exit`/`crash` 行），可能含错误堆栈（可能间接包含路径或请求片段），注意分享前检查。
  - 设置页「性能与观测」面板只读调用上述端点，沿用同一 Bearer 令牌；数据不离开本机，除非配置了 OTLP 导出。
- **OTLP 外发是信任边界**：一旦设置 `MEWCODE_OTLP_ENDPOINT`，指标（含路由名、工具名、状态码、耗时）与 span 会周期性 POST 到该端点，接收端保存/转发行为不受 MewCode 控制。若使用第三方或云端收集器，请自行评估其隐私政策与访问控制；HTTP 端点不加密（生产环境请使用带 TLS 的反向代理或内网收集器）。导出为尽力而为：失败只记日志，不影响请求处理。
- 限制：无持久化指标/日志存储；`MEWCODE_OBSERVABILITY_SPAN_CAPACITY` 满后旧 span 被覆盖；采样率只影响 trace 记录，不影响指标计数；性能面板轮询间隔默认 5 秒，不是实时流。

---

## 10. 安装包、更新与供应链

- **安装包未做代码签名**：Windows SmartScreen 会提示"未知发布者"，macOS 未签名/未公证。请从 GitHub Releases 下载，并核对 `SHA256SUMS`（`node scripts/verify-release.mjs <dir|version>` 或 `sha256sum -c`）。不要从第三方镜像获取安装包。
- **自动更新**：`electron-updater` 基于 GitHub Releases 的 `latest.yml`；使用**系统代理**，不读取应用内 `proxy` 配置。macOS 无自动更新（未签名/未公证）。
- **macOS 安装**：未签名应用可能被 Gatekeeper 拦截，需要手动允许（右键 → 打开，或系统设置 → 隐私与安全性）。
- **SBOM 与依赖审计**：`node scripts/sbom.mjs` 生成 CycloneDX JSON（Java + Node 依赖）；`docs/testing.md` 记录了依赖审计与构建验证流程。Java 依赖由 Gradle 解析（`build.gradle.kts` + `gradle.lockfile`/依赖清单以仓库为准），Node 依赖见 `frontend/package-lock.json`、`desktop/package-lock.json`。
- **CI**：`CI` 工作流执行后端测试、前端测试与覆盖率、桌面测试与类型检查、构建；`Release` 工作流在 `v*` tag 上带测试门禁发布。发布流水线不签署二进制。
- **第三方内容**：模型服务、MCP 服务、插件、机器人平台、Webhook 目标、托管技能都是信任边界之外的；它们返回的数据/指令应视为不可信输入，不要盲目执行。

---

## 11. 数据位置与清理

| 路径 | 内容 |
| --- | --- |
| `~/.mewcode/config.yaml` | 全局配置（含 provider、权限、代理、机器人、插件注册表等）；`0600`；v0.5.0 起托管密钥只存 `api_key_stored: true` 标记 |
| `~/.mewcode/credentials.index` | 已保存到凭据存储的 provider 名称列表（不含密钥） |
| `~/.mewcode/credentials.dpapi` | Windows DPAPI 加密的凭据条目集合 |
| `~/.mewcode/credentials.enc`、`credentials.key` | 回退文件后端的 AES-256-GCM 密文与 32 字节密钥（`0600`） |
| `~/.mewcode/audit.log` | 审计日志（JSONL，`0600`；含 `credential.set` / `credential.delete`） |
| `<cwd>/.mewcode/crash.log` | 后端 / TUI 进程崩溃日志（`CrashLog`：`start`/`exit`/`crash` 行与未捕获异常堆栈）；`GET /diagnostics/crash` 只读此文件 |
| 桌面 `<userData>/logs/crash.log` | 桌面主进程 `uncaughtException` 堆栈（与后端 `crash.log` 独立） |
| `~/.mewcode/cache/index-<hash>.json` | 工作区索引缓存（按工作区哈希；v0.5.0） |
| `~/.mewcode/prompt_history.jsonl` | TUI 输入历史 |
| `~/.mewcode/backups/` | 备份与导入前自动快照（无密码 `pre-import-*.zip`；带密码 `pre-import-*.mewbackup`，加密） |
| `~/.mewcode/plugins/`、`skills/`、`commands/`、`agents/` | 用户级扩展 |
| `~/.mewcode/memory` 等 | 自动记忆与相关状态 |
| `<workspace>/.mewcode/sessions/*.jsonl` | 会话记录（JSONL） |
| `<workspace>/.mewcode/attachments/` | 会话附件 |
| `<workspace>/.mewcode/plans/` | 计划模式计划文件 |
| `<workspace>/.mewcode/config.local.yaml` | 工作区本地配置覆盖 |
| 桌面偏好（`userData` JSON） | 窗口/侧栏/输入框尺寸等界面偏好 |

清理：删除对应会话/附件/日志即可；`/clear` 只是新开会话，不会删除旧会话文件。卸载桌面端不会自动删除 `~/.mewcode/`，需要手工清理。**凭据**：只删 `config.yaml` 里的 `api_key_stored` 不会删除系统凭据存储里的条目，请在设置页「移除已保存密钥」或调用 `DELETE /credentials/<name>`；删除 `~/.mewcode/credentials.*` 只影响回退文件后端，系统钥匙串中的条目需用系统工具清理（macOS 钥匙串访问 / Windows 凭据管理器 / `secret-tool clear`）。**工作区索引缓存**：删除 `~/.mewcode/cache/index-*.json` 或整个 `cache/` 即可，下次调用 Glob/Grep 时会重建。

---

## 12. 未覆盖范围（明确不保证）

- **凭据存储**：不是硬件级保护——系统钥匙串/DPAPI 只保护静态密钥，不防同用户恶意进程读取内存或键盘记录；macOS `security` CLI 写入时 `-w <secret>` 会短暂出现在进程命令行；Linux 回退加密文件时密钥文件与数据文件 `credentials.key`/`credentials.enc` 对同用户可读（`0600` 仅隔离其他用户）；旧配置里的明文 `api_key` 不自动迁移；`MEWCODE_CREDENTIAL_BACKEND=file` 时等同"加密文件存密钥"，不等同硬件保护；凭据不随备份迁移。
- 安装包未签名；没有 macOS 公证；自动更新没有独立签名校验（依赖 HTTPS 与 release 资产）。
- **Windows 沙箱仅资源/生命周期隔离**：Job Object 不提供文件系统写入隔离、不隔离网络（`filesystemRestricted`/`networkRestricted` 恒为 `false`），`auto_allow` 在 Windows 不生效、命令仍走审批；未采用 AppContainer；依赖系统自带 PowerShell 5.1（被禁用/受限时沙箱不可用）。TUI 的 `/sandbox 1` 在 Windows 上仍会启用自动放行（该路径未按能力降级，已知限制）。Linux/macOS 沙箱依赖外部工具且非强隔离。
- **可观测性**：指标与最近 span 只在进程内存（重启清空），无持久化存储、无告警；OTLP 外发为尽力而为，导出内容含路由/工具名/耗时/状态码等但不含密钥与提示词正文，接收端行为不受控；`GET /traces`、`GET /metrics` 同样依赖 Bearer 令牌，令牌泄露即可读取这些本地诊断数据；崩溃日志可能含堆栈与路径片段。
- **工作区索引缓存**：同一秒内被外部改写且大小不变的文件可能短暂命中旧条目；不跨进程共享；首次扫描大仓库仍有成本；索引不是安全边界（只影响 Glob/Grep 的枚举结果，不绕过权限与敏感文件保护）。
- 审计日志为本地 JSONL，不防篡改、不上报；单文件 10 MiB 轮转到 `audit.log.1`（仅保留一份，`GET /audit` 只读当前文件）；`GET /audit` 需要 Bearer 令牌。
- 限流只在单进程内存内生效，不防分布式/多连接洪泛；机器人 webhook 默认限流 60 次/60 秒，非机器人 API 限流默认关闭（`security.rate_limit_requests` 可开启）。
- 机器人无持久队列与重试；出站 Webhook 不走应用代理；审批在机器人路径自动拒绝。
- 插件无签名、无市场、无自动更新；信任确认是"人肉白名单"。
- 本地服务无用户体系：令牌=全部权限；不要共享令牌。
- 远程服务没有内置的暴力破解防护（令牌为高熵随机值，但请限制网络暴露面）。

---

## 13. 报告安全问题

请**不要**在公开 Issue 中披露漏洞细节。使用 GitHub Security Advisories 私密报告：

<https://github.com/naxietian/Mewcode-ev-/security/advisories/new>

支持版本、响应流程与安全模型见 [`SECURITY.md`](../SECURITY.md)。
