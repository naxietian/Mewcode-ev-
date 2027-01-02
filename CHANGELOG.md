# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)（`MAJOR.MINOR.PATCH`）。

- 每个版本的完整发布说明与验证记录见 [`docs/releases/`](docs/releases/) 与 [`docs/00-progress.md`](docs/00-progress.md)。
- 早期版本（v0.1.0–v0.1.1）以 `v0.1.x` 里程碑形式发布，当时的详细记录在 `docs/00-progress.md` 与 `desktop/release*/README-release*.md` 中。
- 版本比较：[Unreleased](https://github.com/naxietian/Mewcode-ev-/compare/v0.5.0...HEAD) · [v0.5.0](https://github.com/naxietian/Mewcode-ev-/compare/v0.4.0...v0.5.0) · [v0.4.0](https://github.com/naxietian/Mewcode-ev-/compare/v0.3.1...v0.4.0)

## [0.5.0] - 2027-01-02

**凭据安全、Windows 沙箱、可观测性与大仓库性能**。本版把 API Key 从 `config.yaml` 明文迁移到系统凭据存储（DPAPI / Keychain / Secret Service，回退 AES-256-GCM 加密文件），为 Windows 补上 Job Object 资源与生命周期沙箱（明确不做文件系统/网络隔离），新增只读本地可观测性与可选 OTLP 导出，并优化工作区索引与长会话虚拟滚动。协议向后兼容，旧配置与明文 `api_key` 仍可读取；Windows 沙箱的能力边界如实上报，不做"看起来隔离"的假象。

### 安全（Security）

- **凭据存储（`security.CredentialStore`）**：API Key 保存进系统凭据存储——Windows DPAPI（`%USERPROFILE%\.mewcode\credentials.dpapi`，`CurrentUser` 范围）、macOS 登录钥匙串（`security` CLI，service `com.mewcode.credentials`）、Linux Secret Service（`secret-tool`，属性 `service=com.mewcode.credentials`）；系统存储不可用时回退 `~/.mewcode/credentials.enc`（AES-256-GCM，`credentials.key` 为 32 字节随机密钥、`0600`）；`~/.mewcode/credentials.index` 只记录已存 provider 列表（不含密钥）。可用 `MEWCODE_CREDENTIAL_BACKEND=auto|dpapi|keychain|secret-service|file`（或 `-Dmewcode.credential.backend`）强制后端；`GET /credentials` 返回 `{ok, backend, available, stored[]}`（仅元数据与已存 provider 名称，不含密钥），`PUT /credentials/<name>` 写入、`DELETE /credentials/<name>` 删除，均需 Bearer 鉴权；错误码 `invalid_provider_id` / `invalid_request` / `empty_api_key` / `credential_store_error`。
- **密钥不再落盘明文（新保存）**：桌面端保存模型服务时先把新填写的 `apiKey` 通过 `PUT /credentials/<name>` 写入凭据存储，成功后才写 `config.yaml`（只写 `api_key_stored: true` 标记，不含明文 Key）；凭据写入失败或后端不可达时**中止保存并提示**，避免明文落盘；错误信息不含密钥。Web 设置页同样先 `putCredential` 再保存配置，并支持移除已保存密钥（`DELETE /credentials/<name>`）。旧配置中的明文 `api_key` 保持兼容、不自动迁移；解析优先级为 明文 `api_key` > 凭据存储 > `api_key_env` > 协议默认环境变量。
- **凭据审计**：审计日志新增 `credential.set`（带 `provider`、`backend`、`outcome`）与 `credential.delete` 事件，绝不记录密钥值；`GET /credentials` 只返回元数据与 provider 名称。
- **Windows Job Object 沙箱（`sandbox.WindowsSandbox`）**：通过 PowerShell 5.1 + 内嵌 C# helper（`windows-sandbox-helper.ps1`）创建 Job Object，把命令 shell 以挂起状态创建、加入作业后再恢复执行；启用 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`（helper 退出/被杀/取消/超时即终止作业内全部进程）、`JOB_OBJECT_LIMIT_ACTIVE_PROCESS`（默认 64 个进程）、`JOB_OBJECT_LIMIT_JOB_MEMORY`（默认 4096 MB）、`JOB_OBJECT_LIMIT_JOB_TIME`（默认不限，由命令超时兜底），并携带父进程 PID watchdog 避免孤儿进程。**能力边界**：Job Object 只做资源与生命周期隔离，**不提供文件系统写入隔离与网络隔离**（`restrictsFilesystem()/restrictsNetwork()` 恒为 `false`）；`sandbox.auto_allow` 仅在沙箱真正提供文件系统隔离时生效，Windows 下 `autoAllowEnforced=false`，命令仍按审批流程执行；未采用 AppContainer（需包身份与 ACL 授权，复杂度和误伤风险高）。
- **沙箱状态如实上报**：`GET /config/current` 的 `sandbox` 新增 `driver`（`bwrap`/`seatbelt`/`job-object`/`null`）、`filesystemRestricted`、`networkRestricted`、`autoAllowEnforced`；`enabled` 反映实际生效（配置开启且平台驱动可用），`autoAllow`/`networkEnabled` 回显配置。设置 → 高级 → 沙箱按驱动显示能力说明，Windows 下提示"不提供文件系统写入隔离与网络隔离，自动放行不会生效"。
- **可观测性数据面**：`GET /metrics`、`GET /traces?limit=`、`GET /diagnostics/crash` 均需 Bearer 鉴权；`/diagnostics/crash` 只读取工作目录 `.mewcode/crash.log`（`user.dir` 相对路径），不暴露任意文件；OTLP 导出仅在显式配置 `MEWCODE_OTLP_ENDPOINT` 时启用，导出字段只含路由、工具名、耗时、状态码等观测数据，不含密钥与提示词正文。

### 新增（Added）

- **可观测性模块（`com.mewcode.obs`）**：
  - `ObsConfig`：`MEWCODE_OBSERVABILITY`（默认开启；`0`/`false`/`off`/`no` 关闭）、`MEWCODE_OTLP_ENDPOINT`、`MEWCODE_OTEL_SERVICE_NAME`（默认 `mewcode`）、`MEWCODE_OBSERVABILITY_SAMPLE_RATE`（0–1，默认 1.0）、`MEWCODE_OBSERVABILITY_SPAN_CAPACITY`（默认 1000，范围 1–100000）。
  - `Metrics`：本地计数器/直方图（HTTP 请求、工具调用、LLM 调用、回合耗时、JVM 堆/线程/运行时长），`GET /metrics` 输出 JSON 快照（总数、平均/最大耗时、SSE 活跃连接、各路由与工具排行、LLM tokens 等）。
  - `Tracer`：span 记录与最近 span 环形缓冲；过采样阈值与 `sampleRate` 在 `GET /traces` 中返回，供面板展示。
  - `OtlpExporter`：可选 OTLP/HTTP（JSON）导出器，周期性推送指标与 span 到 `MEWCODE_OTLP_ENDPOINT`；失败只记日志、不阻塞请求；未配置端点时不启用。
- **可观测性 API**：`GET /metrics`（本地指标快照）、`GET /traces?limit=`（默认 100，范围 1–500，返回 `{spans, capacity, sampleRate, enabled, ...}`）、`GET /diagnostics/crash?limit=`（读取 `<cwd>/.mewcode/crash.log` 最近记录，默认 20，范围 1–100）；均需本机 Bearer 令牌，且观测端点自身不计入 HTTP 指标/链路。
- **设置页「性能与观测」面板（`frontend/src/components/PerformancePanel.tsx`）**：设置 → 诊断 → 性能与观测，只读展示 HTTP 请求 / 工具调用 / LLM 调用 / 回合 / JVM 指标卡片、Top 路由与 Top 工具、最近 trace 列表与崩溃日志查看；支持 5 秒自动刷新与手动刷新；`MEWCODE_OBSERVABILITY=0` 时提示已关闭；`frontend/src/lib/obs.ts` 封装三个端点并沿用 Bearer 令牌。
- **设置页凭据交互**：模型服务编辑器中显示钥匙串后端/状态提示（"已由凭据存储托管"）、支持移除已保存密钥；保存时先对新填写的 Key 调 `PUT /credentials/<name>`，确认 `stored` 含该名称后才写配置；写入失败/后端不可达则中止保存并报错（不回退明文）；仅服务名含不支持字符时按旧方式明文写入并在保存成功后警告；凭据状态读取失败时显示告警提示；`settings-credential-row` / `settings-remove-stored-key` / `settings-credentials-error` 等测试钩子。
- **桌面端凭据模块（`desktop/src/credentials.ts`）**：`prepareProvidersForSave`/`putCredentialHttp`，作为前端未先存钥匙串时的兜底；`desktop/src/setup.ts` 支持 `api_key_stored` 标记与持久化保留逻辑。
- **工作区索引（`tool.impl.WorkspaceIndex`）**：进程内索引缓存，按工作区哈希落盘 `~/.mewcode/cache/index-<hash>.json`；首次扫描后按文件 mtime/size 增量刷新，并每 60 秒校验一次；Glob / Grep 工具复用索引（Grep 跳过二进制与 >512 KB 文件，索引跳过 `.git`、`node_modules`、`target`、`dist` 等目录）；索引失效/损坏时自动重建。
- **虚拟时间线增量布局（`frontend/src/perf/virtualTimeline.ts`）**：行高缓存、增量布局、可见窗口计算与二分定位；`Timeline.tsx` 接入，长会话滚动避免反复全量测量 DOM；`scripts/perf/timeline-stress.mjs` 压力脚本（已有）可复现验证。

### 变更（Changed）

- **`config.yaml` 中 provider 保存形态**：桌面端/设置页新保存的 provider 只写 `api_key_stored: true`，不再写明文 `api_key`；旧文件中的 `api_key` 仍按原优先级生效（明文 > 凭据存储 > 环境变量），不会被自动改写。
- **桌面端保存失败语义**：凭据写入失败/后端不可达时返回错误并中止写盘（旧行为是写盘后尝试重载），错误文案不含密钥。
- **Windows 沙箱可用**：`sandbox.enabled: true` 且 PowerShell 5.1 与 helper 资源可用时使用 Job Object 驱动（不再提示"沙箱不可用"）；未配置 `sandbox` 节点时沙箱仍默认关闭。`sandbox.auto_allow` 在 Windows 不生效：`/config/current` 的 `sandbox.enabled` 为 `true`、`autoAllowEnforced` 为 `false`，命令仍按审批流程执行。TUI 的 `/sandbox 1` 在 Windows 上仍会启用自动放行（未按能力降级，已知限制，建议使用 `/sandbox 2` 或经设置页开启）。
- **沙箱接口**：`Sandbox` 新增 `driverName()`、`restrictsFilesystem()`、`restrictsNetwork()` 默认方法；`SandboxConfig` 新增资源限制字段 `maxProcesses`/`memoryLimitMb`/`cpuLimitMs`（Linux/macOS 忽略，Windows Job Object 使用）；`SandboxLaunch` 统一承载 bwrap/seatbelt/Job Object 的启动包装与临时文件清理。
- **`BashTool`**：改为通过 `Sandbox.prepare()` 获取启动参数并统一处理超时、输出上限与取消清理。
- **协议**：`transport` v1.16 / `events` v1.15 保持不变；新增 `/credentials*`、`/metrics`、`/traces`、`/diagnostics/crash` 端点与 `GET /config/current` 的 sandbox 新字段均为向后兼容新增。
- **版本号**：发布时由 `node scripts/release.mjs 0.5.0` 统一更新 `frontend/package.json`、`desktop/package.json` 与 lock 的 `version` 字段；后端以 tag 与发布产物为准。
- **警告与提示**：`sandbox.auto_allow` 开启但当前沙箱不提供文件系统隔离时，设置页显示说明；凭据状态读取失败时显示告警，保存仍会先尝试写入凭据、失败则中止（仅非法服务名回退明文并警告）。

### 性能（Performance）

- **Glob / Grep 大仓库性能**：复用 `WorkspaceIndex` 的内存索引与磁盘缓存，避免每次调用重新遍历整棵工作树；增量刷新只重新 stat/扫描变化文件；索引缓存按工作区隔离，重启后命中磁盘缓存仍需校验 mtime/size。
- **长会话渲染**：`virtualTimeline.ts` 行高缓存与增量布局减少滚动时的 DOM 测量与全量重算；`Timeline` 仅在可见窗口变化时更新。
- **可观测性开销可控**：指标为内存计数器/直方图，trace 使用固定容量环形缓冲（默认 1000）；`MEWCODE_OBSERVABILITY=0` 时记录路径为空操作；OTLP 导出异步尽力而为，不阻塞请求。
- **目录索引正确性**：`WorkspaceIndex` 对最近 1 秒内修改过的目录启用 racy mtime 保护——Linux 粗粒度时间戳下，同一 tick 内“构建索引后立即新增/删除目录”可能得到与缓存相同的毫秒 mtime，仅比较 mtime 会漏检；测试通过回拨目录 mtime 保持增量计数断言的确定性。

### 测试（Testing）

- **后端新增测试**：`security/CredentialStoreTest`、`remote/CredentialApiTest`、`obs/MetricsTest`、`obs/ObsConfigTest`、`obs/TracerTest`、`obs/OtlpExporterTest`、`remote/MetricsApiTest`、`sandbox/WindowsSandboxTest`、`sandbox/SandboxFactoryTest`、`tool/impl/WorkspaceIndexTest`、`tool/impl/GlobToolTest`、`tool/impl/GrepToolTest`；同步扩充 `tool/impl/BashToolTest`（沙箱启动/超时/清理）。
- **前端新增/更新测试**：`components/PerformancePanel.test.tsx`、`perf/timeline-incremental.test.tsx`；更新 `SettingsDialog.test.tsx`（钥匙串状态/移除/保存流程）、`AdvancedSettings.test.tsx`（沙箱驱动提示）、`App.test.tsx`、`Markdown.test.tsx`、`lib/api.test.ts`。
- **桌面新增测试**：`desktop/test/credentials.test.ts`（保存前 PUT、失败中止、`api_key_stored` 持久化）、`desktop/test/recovery.test.ts`（崩溃记录与重启预算）；更新 `desktop/test/setup.test.ts`。
- **验证数字**：后端 1019 项（0 失败 / 10 跳过，143 套件）、前端 948 项（0 失败，49 文件）、桌面 210 通过 + 1 跳过（22 文件）；`node scripts/qa.mjs` 6/6 通过；`v05-e2e.mjs` 与 `drag-e2e.mjs` 均 ALL PASS。
- **CI 稳定性**：放宽前端 Vitest 的 `waitFor/findBy` 与单测/钩子超时（适配覆盖率插桩下较慢的 Linux runner），并重写性能面板假定时器轮询用例以去除 `vi.waitFor` 的环境敏感性；修复 Linux 粗粒度目录 mtime 导致的 `WorkspaceIndexTest` 偶发失败。

### 文档（Docs）

- 更新 [`README.md`](README.md) 与 [`README.en.md`](README.en.md) 至 v0.5.0：亮点表、凭据与钥匙串、Windows 沙箱能力边界、可观测性、工作区索引与虚拟滚动、配置与环境变量、安全与隐私、数据位置、已知限制。
- 更新 [`docs/security.md`](docs/security.md)：新增凭据存储章节（后端、回退、权限、审计、限制）、Windows Job Object 沙箱能力边界、可观测性数据面与 OTLP 外发风险、已知限制清单。
- 更新 [`docs/architecture.md`](docs/architecture.md)：凭据存储、沙箱驱动（bwrap/seatbelt/job-object）与 `SandboxLaunch`、可观测性模块与端点、工作区索引缓存、数据目录与安全边界。
- 更新 [`docs/tui.md`](docs/tui.md)：TUI 下的凭据/环境变量读取方式、Windows 沙箱提示、可观测性说明与限制。
- 新增 [`docs/releases/v0.5.0.md`](docs/releases/v0.5.0.md) 发布说明与验证记录；[`docs/00-progress.md`](docs/00-progress.md) 追加 v0.5.0 增量记录。

### 已知限制（v0.5.0）

- **Windows 沙箱仅资源 / 生命周期隔离**：Job Object 不限制文件系统写入、不隔离网络；`sandbox.auto_allow` 在 Windows 不生效（命令仍走审批）；未采用 AppContainer；依赖系统自带 PowerShell 5.1。
- **凭据存储边界**：macOS 通过 `security` CLI 写入时 `-w <secret>` 会短暂出现在进程命令行；Linux 依赖 `secret-tool`（Secret Service）；回退加密文件的密钥文件 `0600` 仅防其他用户，不防同用户恶意进程；旧配置明文 `api_key` 不自动迁移。
- **可观测性边界**：指标与最近 span 保存在进程内存（重启清空）；崩溃日志只读 `<cwd>/.mewcode/crash.log`（`CrashLog`；桌面主进程异常另写 `<userData>/logs/crash.log`）；OTLP 为尽力而为，导出内容不含密钥但含路由/工具名/耗时/状态码，需自行评估接收端隐私；无持久化指标存储与告警。
- **索引缓存边界**：同一秒内被外部改写且大小不变的文件可能短暂命中旧条目；不跨进程共享；首次扫描大仓库仍有成本。
- 沿用 v0.4.0 其余限制：安装包未签名（SmartScreen；macOS 未签名且无自动更新）；TUI 不支持图片/文件附件；多语言仅覆盖核心交互；插件本地安装、无市场/签名/自动更新；机器人仅文本、无持久队列/重试、出站不走应用代理；自动更新使用系统代理；审计日志不防篡改、单文件轮转；限流为进程内内存级；本地服务无用户体系。

---

## [0.4.0] - 2026-12-30

**安全与质量加固**。本版在不改变"单机、本地优先"定位的前提下，把远程访问、插件、备份、机器人与配置这几处高风险入口补齐了默认防线，并补齐 CI/发布自动化与社区文档。

### 安全（Security）

- **远程访问默认只监听回环**：`--remote` 默认绑定 `127.0.0.1:18888`；非回环地址（如 `--remote=0.0.0.0:18888`）必须显式传 `--allow-remote`，否则拒绝启动并退出非零（不静默降级）。
- **远程 TLS**：新增 `--tls-cert <pem>` / `--tls-key <pem>`，成对校验、文件缺失或不可读时启动失败；启用后监听 HTTPS/WSS，启动日志与令牌入口同步为 `https://`。
- **审计日志**：默认常开，写入 `~/.mewcode/audit.log`（可用 `MEWCODE_AUDIT_LOG` 覆盖；工作区不写），JSONL 条目 `{ts,event,actor,ip,detail}`、权限 `0600`，记录 `auth.failed`、`rate_limit`、`plugin.install/toggle/uninstall`、`backup.export/import`、`bot.inbound`/`bot.reject`、`tool.begin`/`tool.end`、`config.reload`、`remote.start`、`remote.bind_denied`、`hook.blocked`/`hook.error`、`security.violation` 等事件（`detail.outcome`/`detail.error` 表示结果；机器人事件含 `channel`/`type`/`reason`）；不写 token/密码/API Key。新增 `GET /audit`（Bearer 鉴权，`limit` 1..500、可选 `before` 毫秒时间戳，返回 `{ok,entries,total}`）读取最近审计记录。单文件 10 MiB 轮转到 `audit.log.1`，不防篡改、不远程上报。
- **机器人入站限流**：仅 `/bots/events/*`（含 GET 验证与 POST 回调），按「来源 IP + 渠道」60 秒滑动窗口，默认 60 次/分钟（`MEWCODE_BOT_RATE_LIMIT` 可调，0 关闭）；超限返回 `429 rate_limited` 与 `Retry-After`，并记审计。
- **`security:` 配置段**：新增 `SecurityYamlConfig`，统一配置 `allow_remote`、`bind_host`、`tls_cert`、`tls_key`、`audit_log`（默认 `true`）、`rate_limit_requests`/`rate_limit_window_seconds`、`plugin_trust`、`backup_encryption`（`optional`/`required`/`off`）、`protect_sensitive_files`、`cors_origins`；支持 `config.local.yaml` 覆盖与热重载（TLS/监听地址为启动期参数）；非回环 `bind_host` 未开启 `allow_remote` 时配置校验直接拒绝。
- **安全响应头**：所有 HTTP 响应统一加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`（禁用摄像头/麦克风/定位）、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`；HTML 文档另加严格 CSP（`default-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'` 等）。
- **插件安装信任确认**：`POST /plugins/install` 必须显式携带 `trusted=true`（JSON `{path, replace, trusted:true}` 或 zip 的 `?replace=true&trusted=true`），缺失返回 `400 trust_required`；每次安装/上传都要确认，不可用配置或环境变量绕过。可叠加 `security.plugin_trust` 白名单（名单外 `403 plugin_untrusted`；默认 `null` 信任本机全部插件）。插件仍可执行任意命令、启动任意进程，**只应安装可信来源**。
- **备份密码加密**：导出/导入支持可选密码（请求头 `X-Backup-Password` 或 `?password=`，8–128 字符）。带密码导出为 `.mewbackup` 加密容器（magic `MEWENC01` + 16 字节 salt + 12 字节 nonce + AES-256-GCM 密文与 tag；PBKDF2-HMAC-SHA256 210000 次派生密钥），响应 `application/octet-stream`；导入自动识别加密/普通 zip；密文缺密码或密码错误返回 `400 invalid_password`，普通 zip 仍向后兼容。`security.backup_encryption` 支持 `optional`（默认）、`required`（无密码导出 `400 password_required`；导入必须为加密备份并带密码，否则 `400 invalid_password`）与 `off`（带密码导出 `400 encryption_disabled`）；`?includeConfig=false` 可让完整备份排除 `config.yaml`（`?settingsOnly=true` 仍只含配置）；导入前自动快照在带密码（或策略要求加密）时同样加密为 `pre-import-*.mewbackup`，无密码为 `pre-import-*.zip`；密码不会出现在审计 `detail` 中。
- **机器人官方验签/解密**：飞书/Lark 支持 `verification_token` 与 `encrypt_key`（签名校验 + AES-256-CBC 解密 `encrypt` 字段，兼容 `url_verification`）；企业微信支持 `encoding_aes_key` 与 `corp_id`（`msg_signature` 校验 + AES-256-CBC 解密 + `receiveid` 校验，`GET` 回显明文 `echostr`）；OneBot 支持 `secret`（`X-Signature: sha1=<HMAC-SHA1 hex>`）与 `Authorization: Bearer` 作为 token 来源。新增错误码 `invalid_signature`(401)、`decrypt_failed`(400)、`invalid_token`(401)；未配置官方密钥时保持向后兼容。
- **API Key 与配置权限**：支持 `api_key_env` 从环境变量读取密钥（推荐）；桌面端与后端在加载/保存 `config.yaml` 后收紧为 `0600`（POSIX；Windows 安全忽略）；`security.protect_sensitive_files`（默认开启）拒绝经工作区文件 API 读取 `.env` 等敏感文件。
- **安全文档**：新增 [`docs/security.md`](docs/security.md)（用户向安全指南）、[`SECURITY.md`](SECURITY.md)（漏洞报告与安全模型）、[`docs/02-protocol/bots-webhook-verification.md`](docs/02-protocol/bots-webhook-verification.md)（机器人验签/解密算法与示例）。

### 新增（Added）

- **CI 与质量门禁**：新增 GitHub Actions `CI` 工作流（push / PR / 手动触发：后端测试、前端测试与覆盖率、桌面测试与类型检查、构建）；本地统一入口 `node scripts/qa.mjs`。
- **发布自动化**：新增 `scripts/release.mjs`（版本校验/递增、可选测试门禁、构建/打包/校验和/元数据、`--dry-run`）、`scripts/verify-release.mjs`（校验 release 目录产物、版本一致、重算 `SHA256SUMS`）；`Release` 工作流改为 tag `v*` 自动发布（`draft: false`，带测试门禁与三平台产物校验）。
- **SBOM 与依赖审计**：新增 `scripts/sbom.mjs` 生成 CycloneDX JSON（Java + Node 依赖）。
- **E2E / 性能 / 契约测试**：可移植的 Electron 拖拽 E2E（`scripts/e2e/`）、前端性能基准（`scripts/perf/`、`*.bench.ts`）、真实模型契约测试（`scripts/contract/llm-contract.mjs`：本地以 mock OpenAI-compat 服务验证通过/失败/SKIP 全链路；缺环境变量自动 SKIP；真实厂商端点需自备 key 手动运行）。
- **测试文档**：新增 [`docs/testing.md`](docs/testing.md)（测试分层、运行方式、覆盖率、E2E/性能/契约/SBOM）。
- **发布文档**：新增 [`docs/release-process.md`](docs/release-process.md)（版本、tag、CI 发布、回滚、hotfix、签名）。
- **社区文档**：重写 [`README.md`](README.md)，新增完整英文版 [`README.en.md`](README.en.md)；新增 [`CONTRIBUTING.md`](CONTRIBUTING.md)、[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)、[`docs/architecture.md`](docs/architecture.md)、[`docs/tui.md`](docs/tui.md)、[`docs/security.md`](docs/security.md)；新增 Issue 模板（Bug 报告 / 功能请求 / 配置）与 PR 模板。
- **既有能力补齐文档**：会话重命名/置顶/归档/删除、`@` 文件补全与搜索、审批/追问回放、TUI 斜杠菜单、工具折叠与思考块等能力在更早版本已实现，本次首次系统写入新版 README、架构与 TUI 文档（不计入 v0.4.0 功能新增）。

### 修复（Fixed）

- 修复机器人回调错误码不一致的问题（统一为 `invalid_signature` / `decrypt_failed` / `invalid_token`；未配置官方密钥时保持向后兼容）。
- 修复配置保存后权限过宽的问题（POSIX 下收紧为 `0600`）。
- 本次安全加固同时消除了插件安装缺少信任确认、备份明文落盘、机器人回调无限流、审计缺失等安全缺口（对应上文「安全」条目）。

### 变更（Changed）

- 协议版本保持 `transport` v1.16 / `events` v1.15 不变；安全配置与端点以 [`docs/security.md`](docs/security.md)、[`SECURITY.md`](SECURITY.md) 为准。
- 桌面端与后端版本号统一为 `0.4.0`；`frontend/package.json` 等版本元数据同步。
- `POST /plugins/install` 必须带 `trusted=true`；未带该字段的旧调用方会收到 `400 trust_required`（设置页安装流程已内置确认弹窗）。
- `v0.4.0` 起 `Release` 工作流直接发布正式 Release（不再先创建草稿）；发布说明由 `docs/releases/v0.4.0.md` 提供。
- 文档重组：README 删除逐版本手工发布流水账（历史仍保留在本文件、`docs/releases/` 与 `docs/00-progress.md`）。

### 已知限制（v0.4.0 仍保留）

- 安装包未做代码签名（SmartScreen 会提示"未知发布者"；macOS 未签名，自动更新在 macOS 不可用）。
- 未接入操作系统 keychain；API Key 可放在 `0600` 的 `config.yaml` 中，推荐用 `api_key_env`。
- Windows 上沙箱不可用（按常规权限与审批执行）；Linux/macOS 分别依赖 `bwrap` / `sandbox-exec`。
- TUI 不支持图片/文件附件；多语言仅覆盖核心交互界面（设置页其余分区、侧栏仍以中文为主）。
- 插件为本地安装，无插件市场、无签名校验、无自动更新；每个插件安装都需信任确认。
- 机器人仅支持纯文本消息，无持久队列/失败重试；出站 Webhook 不走应用代理。
- 自动更新（electron-updater）使用系统代理，不读取应用内 `proxy` 配置。
- 审计日志为本地 JSONL 文件，不防篡改/不远程上报；单文件 10 MiB 轮转到 `audit.log.1`（仅保留一份）；`GET /audit` 需要本机 Bearer 令牌且只读取当前文件。

---

## [0.3.1] - 2026-12-29

**三处拖拽修复**（`release74`）。

### 修复（Fixed）

- **终端拖拽**：`.mew-terminal` 缺少 `flex: 0 0 auto` 被弹性布局压缩，最大高度很小；现可拖到窗口高度 70%。拖拽改为整宽 12px 热区 + pointer capture，拖拽中只更新 DOM 并暂停 xterm `fit()`，松手后补一次 `fit()`，消除卡顿与抖动；支持 `blur` / `pointercancel` 清理、键盘 ↑/↓（Shift 60px）、Home/End 与双击复位 300px。
- **侧栏拖拽**：`.mew-sidebar` 缺少 `position: relative` 导致右缘手柄错位到主区域、无法拖动；已修复为贴边 11px 热区，范围 200–480px 且不超过窗口宽度 46%，支持 ←/→（Shift 60px）、Home/End 与双击复位 272px。
- **输入框拖拽**：上边缘改为整条 18px 热区 + 居中抓握条；拖拽中直接更新高度与 ARIA，松手才写偏好，避免逐帧整页重渲染；支持 ↑/↓、Home/End 与双击复位 104px。

### 文档与测试

- 新增 `frontend/src/lib/resizeDrag.test.ts`、`Shell.sidebarResize.test.tsx`，扩充 `TerminalPanel.test.tsx`、`Composer.test.tsx`；前端 **47 文件 / 905 项**通过。
- 真实 Electron + CDP 鼠标拖拽 E2E（`r76`）ALL PASS。
- 完整说明见 [`docs/releases/v0.3.1.md`](docs/releases/v0.3.1.md)。

---

## [0.3.0] - 2026-12-28

**插件包管理、IM 机器人、多语言界面**（`release73`）。

### 新增（Added）

- **插件包管理**（设置 → 插件）：从本地目录或 `.zip` 安装、启用/停用、卸载；展示插件包含的技能/命令/智能体/Hooks/MCP 组件与错误。插件包根目录含 `mewcode-plugin.json`（或 `.mewcode-plugin/plugin.json`），可选 `skills/`、`commands/`、`agents/` 子目录与内联 `hooks`/`mcp_servers`；安装到 `~/.mewcode/plugins/<name>/`，启用状态在 `registry.json`。安全限制：单插件解压 ≤ 64 MiB、zip ≤ 32 MiB、条目数 ≤ 2000、拒绝路径穿越。
- **IM 机器人**（设置 → 机器人）：新增 `bots:` 配置段，支持 `generic`（通用 Webhook）、`feishu` / `lark`、`wecom`（企业微信）、`onebot`（QQ 风格）；入站 `POST /bots/events/{name}`（`X-Bot-Token`/`?token=` 常量时间校验，未配置 token 一律拒绝；飞书 `url_verification` 回显 `challenge`；`allow_from` 与启用状态校验；异步 Agent 回合，回复经渠道 Webhook 发出）；`GET /bots` 状态（脱敏）、`POST /bots/test` 连通性测试。
- **多语言界面**（设置 → 通用 → 语言）：简体中文 / English 实时切换并持久化，覆盖欢迎页、输入框、模型/权限/发送控件、审批卡片、提问卡片、错误横幅、状态栏、语言选择器。

### 文档

- 新增 [`docs/releases/v0.3.0.md`](docs/releases/v0.3.0.md)；协议升级至 transport v1.16 / events v1.15；README 更新至 v0.3.0。

### 测试与验证

- 后端 **898 项 / 128 类**、前端 **45 文件 / 893 项**、桌面 **20 文件 / 189 项**；打包版 E2E `r75` ALL PASS；截图 `docs/03-frontend/screenshots/m22-release73-*.png`。

---

## [0.2.0] - 2026-12-28

**桌面体验、多智能体可控性、网络适配与数据安全**（`release72`）。

### 新增（Added）

- **输入框与侧栏拖拽**：输入框上边缘 56–520px（默认 104px）；侧栏右缘 200–480px（默认 272px）；偏好持久化，移动端自动隐藏手柄。
- **子智能体递归深度**：`max_subagent_depth`（0–5，默认 1）；达上限自动隐藏 `Agent` 工具并执行守卫；设置 → 高级设置可调，热重载与事件同步。
- **应用级 HTTP 代理**：`proxy: { enabled, host, port, no_proxy }`；解析优先级 `config.yaml` → `MEWCODE_PROXY` / 标准 `HTTP(S)_PROXY`；`NO_PROXY` 支持主机/域名后缀/`*`；作用于 LLM、MCP、更新器与工具 HTTP；仅支持 HTTP 代理、不支持认证。
- **备份与恢复**（设置 → 高级设置）：一键导出 zip（会话、记忆、技能、命令、智能体、附件，可选配置）；导入支持 `replace` / `merge` 与 `settingsOnly`；清单校验、路径穿越拒绝、128 MiB 限制；导入前自动快照 `~/.mewcode/backups/pre-import-*.zip`。
- **README 重写**：完整中文主文档（特性、安装、快速开始、核心功能、配置、命令行、数据与隐私、文档索引、架构、开发与测试、发布流程、已知限制、许可证）。
- 高级设置面板：MCP 服务、Hooks、沙箱与审批、附件配额、网络代理、备份与恢复的可视化配置。

### 修复（Fixed）

- 协调者/分叉/子智能体开关的配置漂移提示与有效值一致性。

### 文档与测试

- 后端 **861 项**、前端 **42 文件 / 856 项**、桌面 **20 文件 / 189 项**；完整说明见 [`docs/releases/v0.2.0.md`](docs/releases/v0.2.0.md)。

---

## [0.1.9] - 2026-12-28

**高级设置接入 + Skills / 自动记忆 / 自定义命令与 Agent**（`release71`）。

### 新增（Added）

- **设置 → 高级设置**：MCP 服务（stdio/HTTP 热重载）、Hooks（`session_start` / `session_end` / `pre_tool_use` / `post_tool_use`；`command`/`message`、`reject`/`once`/`async`）、沙箱与审批（`enabled`/`auto_allow`/`network_enabled`、默认审批模式）、附件配额（工作区 500 MiB / 单会话 200 MiB）；保存写 `config.yaml` 并触发热重载。
- **智能体三开关**（设置 → 智能体）：子智能体、协调者模式、会话分叉，切换即生效并持久化；联动规则：关子智能体 → 协调者关闭并置灰、fork 失效；开协调者 → fork 置灰；后端按有效值校验（`POST /agents`），广播 `agent_settings` / `subagents` 事件。
- **Skills 工具**（Web/桌面）：`LoadSkill` / `InstallSkill`；`.mewcode/skills/*/SKILL.md`（含 `mode: fork`）；`/skills`、`/skills reload` 热重载。
- **自动记忆**：长期记忆注入、每轮异步召回（8s 超时）、回合结束异步提取/整理。
- **自定义命令与 Agent**：`.mewcode/commands/*.md`（`$ARGUMENTS` 展开）；`.mewcode/agents/*.md` 注入 `Agent` 工具的 `subagent_type`。

### 修复（Fixed）

- 协调者模式下工具被错误全部过滤、`Agent` 工具缺默认 `team_name`、TUI/打印/Web 三处工具过滤不一致。
- Windows 下 MCP stdio 启动找不到 `node`（改用 `node.exe`）。
- 消息编辑/重新生成时误插入记忆提醒导致回放错位。

### 文档与测试

- 后端 **835 项 / 120 类**、前端 **42 文件 / 835 项**、桌面 **20 文件 / 184 项**；P0/P1 打包版 E2E（`r74`）ALL PASS；详见 [`docs/releases/v0.1.9.md`](docs/releases/v0.1.9.md)。

---

## [0.1.8] - 2026-12-27

**工具卡片紧凑化 + 连续工具自动折叠**（`release70`）。

### 新增（Added）

- 工具行改为紧凑单行（图标 + 名称 + 参数摘要 + 状态/耗时），默认折叠输出；思考块、审批卡片同步收紧。
- 连续 ≥ 4 个已完成工具自动折叠为一行「已执行 N 个工具 · 用时 · 名称」；运行中工具单独成行；组内含失败标「部分失败」；点击展开/收起，右侧步骤、搜索、大纲跳转命中时自动展开并定位。
- 1000 个连续工具默认只渲染 1 行；展开后 1001 行仍走虚拟滚动。

### 变更（Changed）

- 发布流程改为 **draft Release**：由 `release.yml` 生成草稿并附带 `docs/releases/v0.1.8.md` 说明，确认后手动 Publish。

### 文档与测试

- 前端 **41 文件 / 802 项**、桌面 169 项、后端 815 项；详见 [`docs/releases/v0.1.8.md`](docs/releases/v0.1.8.md)。

---

## [0.1.7] - 2026-12-27

**推理等级（DeepSeek 优先）**（`release69`）。

### 新增（Added）

- 供应商级推理等级 `low` / `medium` / `high`（缺省跟随模型/供应商默认）：`openai-compat` 发送 `reasoning_effort`，`openai`（Responses）映射 `reasoning.effort`，`anthropic` 使用 adaptive thinking + effort。
- 运行时切换：`POST /model/reasoning`（空串 = 默认；400 `invalid_request`/`no_provider`/`invalid_model`、409 `busy`）；成功后重建客户端与 Agent，失败回滚，不重启、不打断会话。
- 前端：设置 → 模型服务 → 高级 → 推理等级；输入框模型菜单新增「推理等级」四档与徽标；桌面桥先写 `config.yaml` 再通知后端。

### 文档与测试

- 后端 **815 项 / 117 类**、前端 **40 文件 / 790 项**、桌面 169 项；详见 [`docs/00-progress.md`](docs/00-progress.md)（release69 段，早期版本未单独生成 release 说明）。

---

## [0.1.6] - 2026-12-26

**预设模型动态刷新、工作区文件预览与编辑**（`release68`）。

### 新增（Added）

- 模型服务页按当前 Base URL / API Key 动态拉取 `/models`，与预设模型合并为候选列表。
- 工作区文件预览与编辑：`GET /files/read`、`POST /files/write`（文本 2 MiB / 图片 8 MiB、`baseHash` 乐观锁、原子写、附件只读）；前端 `FileViewer` 弹窗（行号、编辑/保存/冲突重载、图片缩放、二进制提示）。

### 测试与发布

- 后端 **806 项 / 116 类**、前端 **40 文件 / 784 项**、桌面 **20 文件 / 160 项**；三平台 Release `v0.1.6`（18 个资产）。

---

## [0.1.5] - 2026-12-26

**首个成功的三平台发布**（`release66` / `release67` 之后）。

### 新增（Added）

- 自动更新：`electron-updater` 延迟检查、横幅/设置页提示、手动下载与「重启并安装」、`MEWCODE_UPDATE_FEED` / `MEWCODE_UPDATE_AUTOCHECK` / `MEWCODE_UPDATE_CHECK_DELAY_MS` / `MEWCODE_UPDATE_CACHE_DIR`。
- 跨平台打包目标：Windows（setup / 免安装 zip）、macOS（dmg/zip，x64 + arm64）、Linux（AppImage / deb）。
- 运行中引导（Guide，`release65`）：输入框队列条开关，纯文本在工具/回合边界注入当前任务并继续（202 / `invalid_guide` / `not_running`）。

### 修复（Fixed）

- 非 Windows 平台 `chmod +x gradlew`；Node 版内置 JRE 构建脚本；Linux 包元数据（`homepage`/`repository`/`maintainer`）；`release.yml` 三平台矩阵与统一 `SHA256SUMS`。

> 说明：`v0.1.3` 与 `v0.1.4` 的 tag 因 CI 构建失败未生成 GitHub Release；`v0.1.5` 首次完成三平台构建与发布。

---

## [0.1.3] / [0.1.4] - 2026-12-26

- **v0.1.3**：版本号与自动更新、跨平台打包的首次接入（CI 构建失败，未发布 Release）。
- **v0.1.4**：CI 修复后重新触发发布（Linux 打包仍失败，未发布 Release）。

---

## [0.1.2] - 2026-12-26

**reasonix 风格设置与模型服务**（`release61`–`release63`）。

### 新增（Added）

- 设置侧栏（通用 / 外观 / 模型偏好 / 模型服务 / 用量统计 / 日志 / 诊断 / 快捷键 / 存储与路径 / 关于）。
- 模型服务：9 家厂商推荐预设（DeepSeek、OpenCode、智谱、LongCat、基元律动、Kimi、MiniMax、MiMo、通义千问）、自定义供应商、拉取模型列表、多选模型、`api_key_env` 环境变量引用；保存后热重载，模型/供应商配置落在 `config.yaml`。
- 无配置不再强制首启设置窗，直接进入欢迎页，发送前提示去设置。
- 图片输入与任意文件附件、消息编辑/重新生成、回滚撤销、运行中引导、命令面板等交互能力在 `release61`–`release65` 间陆续落地。

> 说明：`v0.1.2` 仅有构建运行，未生成正式 Release。

---

## [0.1.1] - 2026-12-15

### 修复（Fixed）

- 修正 `electron-builder` 覆盖项路径；构建失败时把日志尾巴写入 CI 注解，便于定位。

### 变更（Changed）

- `m5-close` 里程碑收尾：阶段 5（会话、记忆、检查点）A–F 全部通过。

---

## [0.1.0] - 2026-12-14

**首个公开版本**（`release30`）。

### 新增（Added）

- 一个 Java 21 内核，三种形态：JLine TUI、Web 前端（`--remote`）与 Electron 桌面端（内置 JRE）。
- Agent 循环与工具集：文件读写/编辑、Glob/Grep、Bash、TodoWrite、AskUserQuestion、子智能体 `Agent`、团队任务工具、工作树、计划模式、MCP 工具、Skills。
- 权限系统：`default` / `accept-edits` / `plan` / `bypass` 四种模式、审批卡片、规则白名单；Linux/macOS 沙箱（`bwrap` / `sandbox-exec`）接入。
- 会话、上下文压缩、检查点与回滚、文件历史、跨会话搜索、用量统计、自动记忆。
- 终端面板（PTY，ConPTY/Unix pty）、Markdown 渲染、待办面板、审批/追问卡片、虚拟滚动时间线、⌘K 命令面板、多会话观察窗。
- Electron 桌面壳：无边框标题栏、工作区切换、设置、日志/诊断、单实例锁、Windows 安装版与免安装 zip。
- MIT 许可证。

### 已知限制（当时）

- 仅 Windows 安装包；安装包未签名；macOS/Linux 尚无正式产物；TUI 不支持附件。

---

[0.4.0]: https://github.com/naxietian/Mewcode-ev-/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/naxietian/Mewcode-ev-/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/naxietian/Mewcode-ev-/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.9...v0.2.0
[0.1.9]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.8...v0.1.9
[0.1.8]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.2...v0.1.5
[0.1.2]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/naxietian/Mewcode-ev-/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/naxietian/Mewcode-ev-/releases/tag/v0.1.0
