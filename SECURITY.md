# 安全策略

## 报告漏洞

**请不要在公开 Issue、PR 或讨论中披露安全漏洞的细节。** 请使用 GitHub Security Advisories 私密报告：

👉 **<https://github.com/naxietian/Mewcode-ev-/security/advisories/new>**

（仓库 `Security` 标签页 → `Report a vulnerability`。项目不使用邮件列表或安全邮箱，所有报告都通过该私密渠道处理。）

报告时请尽量包含：

- 受影响的版本（如 `v0.4.0`）与运行形态（TUI / `--remote` Web / Electron 桌面 / 机器人回调 / 插件 / 备份导入）；
- 漏洞类型与影响（例如：未授权访问、权限绕过、沙箱逃逸、命令注入、路径穿越、密钥泄露、XSS/CSRF、DoS）；
- 最小复现步骤或 PoC（测试用、非破坏性为佳）、配置片段（**去掉真实密钥与令牌**）；
- 你是如何发现的，以及是否已公开或告知第三方。

### 处理流程与时限

本项目由维护者利用业余时间维护，**不承诺 SLA**，但会尽力：

1.  **3 个工作日内**确认收到并给出初步判断（是否在范围内、是否需要更多信息）；
2.  与报告者私下协作复现、评估影响并制定修复方案；修复会尽量包含测试与文档更新；
3.  修复发布后，经报告者同意，在 GitHub Security Advisory 中公开致谢（默认仅公开致谢 GitHub 用户名，或在报告者要求下匿名）；
4.  若 90 天内未发布修复，报告者可按协调安全披露（coordinated disclosure）原则自行决定公开时机。

请**不要**进行以下行为：对公网服务进行无授权扫描/拒绝服务测试、访问或破坏他人数据、在真实生产环境验证、在修复前公开细节。在本地运行 MewCode 复现最安全。

### 赏金

项目没有漏洞赏金计划，也无法提供经济报酬。范围合理的报告会在 Release/CHANGELOG 与 Advisory 中致谢。

## 支持版本

| 版本 | 是否接收安全修复 |
| --- | --- |
| `0.4.x`（当前） | ✅ 是 |
| `0.3.x` | ⚠️ 仅严重问题，建议升级到 `0.4.x`（安全能力从 v0.4.0 起） |
| `<= 0.2.x` | ❌ 否；请升级 |
| `main` 分支 | ✅ 是（下一个版本的预发布内容） |

历史版本（`v0.1.x`、`v0.2.x`、`v0.3.x`）在 v0.4.0 之前缺少审计日志、机器人限流/官方验签、插件信任确认、备份加密、远程 TLS/`--allow-remote` 等默认防线；在可比较的攻击面上，**建议始终使用最新版本**。

## 安全模型

MewCode 是**单机、本地优先**的 AI 编程助手，不是多租户在线服务。它的安全模型可以概括为：

> 能访问你的本机用户会话，就能控制 MewCode；安全目标是在"本机可信、网络不可信、模型/扩展可能被诱导"的前提下，**默认收敛入口、限制高风险动作、并让关键动作可追溯**。

### 信任边界

| 在边界内（可信） | 在边界外（按不可信处理） |
| --- | --- |
| 当前 OS 用户与其本地进程、`~/.mewcode/` 数据 | 网络上的未认证请求 |
| 用户明确安装并信任的插件、Hooks、MCP 服务 | 恶意网页（CSRF/跨源/点击劫持） |
| 用户选择信任的模型提供商端点 | IM 消息发送者（取决于 `allow_from` 与平台） |
| 用户自己编写的 `.mewcode/` 扩展 | 外部仓库内容、来源不明的插件 zip、第三方 MCP 服务 |
| 用户本机的浏览器会话 | 模型输出与工具返回内容（可能提示注入） |

**关键前提**：服务没有内置用户体系与多租户隔离；Bearer 令牌持有者 = 本机 MewCode 的全部能力（读写工作区、执行命令、管理插件/备份/配置）。不要把令牌分享给不信任的人或服务，也不要在公网裸奔（无 TLS/无访问控制）。

### 默认防线（v0.4.0）

| 面 | 默认与加固 | 实现位置 |
| --- | --- | --- |
| 远程监听 | 默认仅 `127.0.0.1:18888`；非回环地址必须显式 `--allow-remote`，否则拒绝启动（不静默降级）；`--tls-cert`/`--tls-key` 成对校验并启用 HTTPS/WSS | `MewCode.java`, `RemoteServer.java`, `security/TlsSupport.java` |
| 鉴权 | 每次启动随机高熵令牌（常量时间比较）；除静态资源/`/healthz`/`/bots/events/*` 外全部 Bearer 鉴权；`OriginPolicy` 校验 `Origin`/`Host` | `remote/protocol/ServerToken.java`, `OriginPolicy.java` |
| 响应加固 | 全响应安全头（`nosniff`、`DENY`、`no-referrer`、`Permissions-Policy`、COOP/CORP）；HTML 文档严格 CSP | `RemoteServer.java` |
| 审计 | 默认常开，`~/.mewcode/audit.log`（`0600`，JSONL）；记录鉴权失败、限流、插件/备份/机器人/工具调用、配置重载、远程启动、Hook 拦截等；不记密钥；`GET /audit` 需 Bearer | `security/AuditLog.java`, `RemoteServer.java` |
| 机器人入站 | 仅 `/bots/events/*` 限流（默认 60 次/60 秒/IP+渠道，429 + `Retry-After`）；共享 token fail-closed；飞书 `verification_token`/`encrypt_key`、企业微信 `encoding_aes_key`/`corp_id`、OneBot `secret`（HMAC-SHA1）官方验签/解密；错误码 `invalid_signature`/`decrypt_failed`/`invalid_token` | `security/RateLimiter.java`, `bot/BotSecurity.java`, `bot/BotManager.java` |
| 插件 | `POST /plugins/install` 必须 `trusted=true`（每次安装确认，不可绕过）；大小/条目/路径穿越校验；安装/启停/卸载入审计 | `plugin/PluginManager.java`, `RemoteServer.java` |
| 备份 | 可选 `X-Backup-Password`（8–128 字符）→ `MEWENC01` 加密容器（PBKDF2-HMAC-SHA256 210000 + AES-256-GCM）；导入自动识别；导入前自动快照；大小/路径校验；`security.backup_encryption` 可设为 `required`（无密码导出 400 `password_required`）或 `off`（带密码导出 400 `encryption_disabled`） | `backup/BackupService.java` |
| 配置/密钥 | `api_key_env` 从环境变量读取；桌面保存与后端加载后尝试将 `config.yaml` 收紧为 `0600`（POSIX） | `config/ConfigLoader.java`, `desktop/src/` |
| 动作控制 | 四种权限模式 + 审批/拒绝反馈 + 命令白名单 + Linux/macOS OS 沙箱（`bwrap`/`sandbox-exec`）+ Hooks 拦截 | `permission/`, `sandbox/`, `hook/HookEngine.java` |
| 发布/供应链 | `CI` 门禁；`Release` 自动发布（`v*` tag、测试门禁、产物校验、`SHA256SUMS`）；`scripts/sbom.mjs` 生成 CycloneDX SBOM；`scripts/verify-release.mjs` 校验产物 | `.github/workflows/`, `scripts/` |

面向使用者的详细说明、命令示例与配置见 [`docs/security.md`](docs/security.md)；机器人验签/解密算法与示例见 [`docs/02-protocol/bots-webhook-verification.md`](docs/02-protocol/bots-webhook-verification.md)。

### 明确的非目标 / 未覆盖范围

以下内容**不在**当前安全保证内（报告时请说明为何仍构成现实风险）：

- **操作系统级隔离**：MewCode 以当前用户权限运行；沙箱在 Windows 不可用，在 Linux/macOS 依赖外部工具且非强隔离（网络、pty、工具行为可能不受限）。不提供容器/VM 级隔离。
- **多用户/多租户**：无用户体系、无 RBAC、无每会话权限隔离；令牌即全权；不面向不可信共享环境。
- **密钥保管**：未接入 OS keychain/安全 enclave；API Key 要么在环境变量（`api_key_env`），要么以 `0600` 明文存在 `config.yaml`；不防同用户恶意进程、内存抓取、管理员权限读取。
- **插件安全**：插件无签名、无沙箱、无市场审核；`trusted=true` 是人工确认而非技术隔离。恶意插件可执行任意代码——这属于用户明确信任后的预期能力，而不是漏洞（除非信任确认可被绕过）。
- **模型/提示注入**：模型输出与工具返回、MCP 工具描述、技能/命令文本都可能被诱导执行危险动作；防线是权限/审批/沙箱/用户判断，而非"模型不会犯错"。在 YOLO 模式或宽泛白名单下，提示注入可导致任意命令执行——这是按设计工作，不属于漏洞。
- **机器人/Webhook**：仅支持文本、无持久队列/重试；出站 Webhook 不走应用代理；机器人消息以会话权限执行且无法交互审批；未配置官方密钥时仅共享 token（已知的兼容模式）。
- **限流与审计**：限流为单进程内存级，不防分布式/多连接洪泛、不覆盖非机器人 API；审计日志是本地 JSONL，不防篡改、不上报（单文件 10 MiB 轮转一份 `audit.log.1`）。
- **安装包/更新**：安装包未签名、macOS 未公证；自动更新使用系统代理、无独立签名校验；不防 GitHub Releases 账号或 TLS 被攻破的供应链攻击。
- **浏览器与依赖**：不保证第三方依赖无漏洞；通过定期升级与依赖审计降低风险（见 `docs/testing.md`）。
- **物理/本机攻击**：能物理访问或已控制当前 OS 用户会话的攻击者可读取 `~/.mewcode/`、修改配置与日志、注入进程——不在威胁模型内。
- **拒绝服务**：本地进程可由本机用户任意终止；远程服务没有面向公网的 DoS 防护（不要在公网裸露）。
- **内容/合规**：不审查模型生成内容；模型提供商的数据处理由其政策决定。

### 报告前自查（降低误报）

- 是否访问的是**默认回环**服务且未带令牌？（应当 401，属正常）
- 是否使用了 `--allow-remote` 且未配 TLS？（这是用户显式选择的风险；若你认为默认值/提示/文档有误导，仍欢迎报告）
- 是否安装了来源不明插件或配置了恶意 Hook/MCP？（这是被信任的代码，按设计可执行任意操作；除非信任确认可绕过）
- 是否在 YOLO 模式/白名单下看到命令自动执行？（按设计；若权限模式可被非预期地改变/绕过，则是漏洞，请报告）
- 是否把本地服务的令牌泄露到了浏览器历史/Referer？请检查 `Referrer-Policy`、日志与文档；若令牌可通过非预期渠道泄露，请报告。
- 是否已确认问题存在于最新版本（`0.4.x` / `main`）？

## 安全相关变更的贡献

- 安全修复请尽量附带回归测试，并同步更新 [`docs/security.md`](docs/security.md)、本文件或协议文档。
- 涉及新端点/新配置/新机器人渠道的 PR，请说明鉴权、审计、限流与输入校验考量（见 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)）。
- 不要在 PR 中提交真实密钥/token；测试用占位值。

## 致谢

感谢所有私下报告并协助修复问题的研究者。已公开的漏洞会在对应 GitHub Security Advisory 与 Release Notes 中致谢（除非报告者要求匿名）。

---

最后更新：2026-12-30（v0.4.0）
