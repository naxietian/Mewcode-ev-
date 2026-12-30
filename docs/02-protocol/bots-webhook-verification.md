# 机器人官方回调验签/解密（Webhook Verification）

> 状态：已实现（v1.16 扩展，2026-12-30）。上位文件：[transport.md](transport.md)（§5.17 IM 机器人）。
> 实现：`com.mewcode.bot.BotManager`（`verifyAndParse` / `verifyEcho` / `usesOfficialSecurity`）、
> `com.mewcode.bot.BotSecurity`（包内密码学原语）、`com.mewcode.config.ConfigLoader`（配置合并/校验）。
> 测试：`src/test/java/com/mewcode/bot/BotWebhookVerificationTest.java`。

## 1. 概述

旧版 `POST /bots/events/{name}` 仅凭渠道共享 `token`（`X-Bot-Token` 或 `?token=`）鉴权，请求体按
`BotManager.parseInbound` 的简化 JSON 形态解析。本扩展在保留旧行为的前提下，支持各 IM 平台的**官方回调
验签/解密**：

- **飞书 / Lark**：`X-Lark-Signature`（SHA-256）验签；`{"encrypt":"..."}` 的 AES-256-CBC 解密；
  `verification_token` 校验；支持明文/加密的 `url_verification` challenge 与文本消息事件。
- **企业微信**：`msg_signature`（SHA-1 字典序）验签；AES-256-CBC 解密（32 字节分组 PKCS#7）；
  `receiveid`（`corp_id`）校验；GET 回调 URL `echostr` 验证与 POST 加密 XML 文本消息。
- **OneBot**：`X-Signature: sha1=<hex>` 的 HMAC-SHA1 验签。
- **generic** 以及**未配置官方密钥**的渠道：直接委托 `parseInbound`，与旧行为完全一致。

关键设计：**官方安全是否启用由渠道是否配置对应密钥决定**，无需额外开关；两者可并存，便于灰度与回滚。

## 2. 模式判定：`usesOfficialSecurity(channel)`

| `type` | 启用官方安全的条件 | 说明 |
| --- | --- | --- |
| `feishu` / `lark` | `encrypt_key` 或 `verification_token` 非空 | 两者都为空 → 旧行为（`parseInbound`） |
| `wecom` | `encoding_aes_key` 非空 | 为空 → 旧行为（`parseInbound` + 企微明文 XML 兼容） |
| `onebot` | `secret` 非空 | 为空 → 旧行为（不验 `X-Signature`） |
| `generic` | 始终 `false` | 始终委托 `parseInbound` |

`BotManager.verifyAndParse(channel, headers, rawBody, query)` 按上述判定分派；`headers` / `query` 的 key
不区分大小写（内部统一转小写）。渠道不存在（`channel == null`）时抛 `channel_not_found`。

### 2.1 token 校验归属

| 渠道/模式 | `verifyAndParse` 负责 | `channel.token` 的去向 |
| --- | --- | --- |
| 飞书/Lark 官方安全 | `verification_token`（payload/header）、签名、解密 | **不要求**；入站 handler 不因官方安全强制 `X-Bot-Token` |
| 企微官方安全（加密） | `msg_signature`（用 `channel.token` 参与）、解密、`receiveid` | **必须配置**，参与 `msg_signature`；不单独要求 `X-Bot-Token` |
| OneBot 官方安全（`secret` 非空） | `X-Signature`（HMAC-SHA1） | 仍由入站 handler 用 `X-Bot-Token` / `?token=` / `Authorization: Bearer` 校验；`verifyAndParse` 不验 token |
| generic、或未配置官方密钥的飞书/企微/OneBot | 无（委托 `parseInbound`） | 由入站 handler 走旧共享 token 鉴权 |

> 注意：`ConfigLoader` 现有 fail-closed 校验不变——**已启用**渠道仍必须配置非空 `token`。飞书官方安全模式下
> 该 `token` 只作配置兼容保留，不参与 `verifyAndParse`；企微作为签名 token；OneBot 作为 Bearer token。

## 3. 配置字段（`bots.channels[]`）

SnakeYAML 下划线到驼峰自动映射（`verification_token` ↔ `verificationToken` 等）。新字段全部可选；
生产环境对接公网回调时**建议配置对应平台的密钥**。

| YAML 字段 | Java 属性 | 类型 | 适用渠道 | 校验 / 说明 |
| --- | --- | --- | --- | --- |
| `verification_token` | `verificationToken` | string | feishu / lark | 任意非空字符串（空白视为未配置）；飞书事件订阅的 Verification Token |
| `encrypt_key` | `encryptKey` | string | feishu / lark | 任意非空字符串（空白视为未配置）；飞书事件订阅的 Encrypt Key |
| `encoding_aes_key` | `encodingAesKey` | string | wecom | 非空时必须是 **43 位 Base64 字符**（`[A-Za-z0-9+/]{43}`，补 `=` 解码后 32 字节）；空白视为未配置 |
| `corp_id` | `corpId` | string | wecom | 字符串，不得含首尾空白；配置后运行时校验解密结果中的 `receiveid` 必须相等 |
| `secret` | `secret` | string | onebot | 既有字段；OneBot 官方安全模式下的 HMAC-SHA1 密钥 |
| `token` | `token` | string | 全部 | 既有字段；共享 token / 企微签名 token / OneBot Bearer token；已启用渠道必填（fail-closed） |

- **配置深合并**：`config.local.yaml` 等 override 层对 `verification_token` / `encrypt_key` /
  `encoding_aes_key` / `corp_id` 按"override 显式提供（非 null）才覆盖，否则保留 base"的规则合并，
  与 `token` / `secret` 一致。
- 校验错误码：`ConfigLoader.ConfigException`（加载失败），消息包含 `encoding_aes_key 非法`、`corp_id 非法` 等。
- `GET /bots` 的脱敏状态新增 4 个布尔：`verificationTokenConfigured`、`encryptKeyConfigured`、
  `encodingAesKeyConfigured`、`corpIdConfigured`；**不返回**任何密钥/明文。

## 4. 飞书 / Lark

### 4.1 验签（`encrypt_key` 非空时强制）

请求头（大小写不敏感）：

| Header | 说明 |
| --- | --- |
| `X-Lark-Request-Timestamp` | 必填，时间戳字符串（原样参与签名，不校验时钟窗口） |
| `X-Lark-Request-Nonce` | 必填，随机串 |
| `X-Lark-Signature` | 必填，`hex(SHA-256(timestamp + nonce + encrypt_key + rawBody))` |

- `rawBody` 是**原始请求体字节串**（UTF-8 解码后的字符串），含加密外层时对 `{"encrypt":"..."}` 整体计算。
- 常量时间比较；十六进制大小写不敏感。
- 任一 header 缺失或签名不符 → `BotException("invalid_signature")`（401）。

### 4.2 `verification_token`（非空时强制）

从以下来源收集候选 token（存在即参与校验，**每个候选都必须与配置相等**）：

1. payload 顶层 `token`（事件 v1 形态）；
2. payload `header.token`（事件 v2 形态）；
3. 请求头 `X-Lark-Request-Token`。

没有任何候选 → `invalid_signature`（"缺少 verification token"）；任一候选不符 → `invalid_signature`。
`channel.token` 不参与飞书官方模式校验。

### 4.3 加密回调解密（JSON 含 `encrypt` 字段时）

- 密钥：`key = SHA-256(encryptKey)`，32 字节（`AES-256`）。
- 密文：`Base64.decode(encrypt)` = `IV(16 字节) || AES-256-CBC/PKCS#7 密文`；`iv = 前 16 字节`。
- 解密得到明文 JSON 后，再按明文执行 4.2 的 token 校验与事件解析（`url_verification` / 文本消息）。
- 失败语义：
  - 配置了 `encrypt_key` 但签名缺失/不匹配 → `invalid_signature`（401）；
  - 收到 `encrypt` 但渠道未配置 `encrypt_key` → `decrypt_failed`（400）；
  - Base64/填充/密钥错误导致解密失败 → `decrypt_failed`（400）。
- 未加密的明文 JSON（无 `encrypt`）：若配置了 `encrypt_key` 仍需通过 4.1 验签；token 校验按 4.2。

### 4.4 `url_verification`

明文与加密形式均支持。明文：

```json
{"type":"url_verification","challenge":"chal-123","token":"<verification_token>"}
```

加密形式：上述 JSON 作为明文加密后包成 `{"encrypt":"<Base64>"}`，并附带 4.1 的签名头。
`verifyAndParse` 返回 `Inbound`（`isUrlVerification()==true`，`challenge()` 为明文 challenge），
由入站 handler 回显 `{"challenge":"..."}`（`text/plain` 或 JSON 以 handler 现有实现为准）。

### 4.5 请求示例

```bash
# rawBody.json 内容（已加密）：{"encrypt":"<Base64(iv || AES-CBC(...))>"}
# timestamp=1730000002, nonce=nonce-msg, encrypt_key=feishu-encrypt-key-123
# sig = hex(SHA-256("1730000002" + "nonce-msg" + "feishu-encrypt-key-123" + rawBody))
curl -X POST 'http://127.0.0.1:<port>/bots/events/feishu-main' \
  -H 'Content-Type: application/json' \
  -H 'X-Lark-Request-Timestamp: 1730000002' \
  -H 'X-Lark-Request-Nonce: nonce-msg' \
  -H 'X-Lark-Signature: <sig>' \
  --data-binary @rawBody.json
```

签名步骤（伪代码）：

```text
body = 原始请求体 UTF-8 字符串
sig  = lowercase(hex(SHA-256(timestamp + nonce + encrypt_key + body)))
```

## 5. 企业微信

### 5.1 GET 回调 URL 验证（`verifyEcho`）

仅 `type=wecom` 且配置了 `encoding_aes_key` 时可用（否则 `invalid_request`，handler 可映射 400/405）。
Query 参数（大小写不敏感）：

| 参数 | 说明 |
| --- | --- |
| `msg_signature` | 必填，`SHA1(sort(token, timestamp, nonce, echostr) 字典序拼接)` 的小写 hex |
| `timestamp` | 必填 |
| `nonce` | 必填 |
| `echostr` | 必填，加密的随机字符串（Base64） |

流程：校验 `msg_signature`（`channel.token` 必须非空，否则 `invalid_request`）→ 解密 `echostr` →
校验 `receiveid`（若配置了 `corp_id`）→ 返回明文字符串。handler 需将其作为 `text/plain` 响应体回显。

```bash
curl 'http://127.0.0.1:<port>/bots/events/wecom-main?msg_signature=<sha1>&timestamp=1730000100&nonce=wecom-nonce-1&echostr=<base64>'
```

### 5.2 POST 加密回调

请求形态（WeCom 官方）：

- Query（优先）或 body XML 中携带 `msg_signature` / `timestamp` / `nonce`
  （本实现兼容 `MsgSignature` / `TimeStamp|Timestamp` / `Nonce` XML 字段）；
- Body：

```xml
<xml>
  <ToUserName><![CDATA[ww1234567890abcdef]]></ToUserName>
  <Encrypt><![CDATA[<Base64 密文>]]></Encrypt>
  <AgentID><![CDATA[1000002]]></AgentID>
</xml>
```

- `msg_signature = hex(SHA1(sort(token, timestamp, nonce, Encrypt) 字典序拼接))`，其中 `token` 为渠道
  `token`（必须配置，否则 `invalid_request`）。
- 密文解密：
  - `key = Base64.decode(encoding_aes_key + "=")`（32 字节）；`iv = key[0..16)`；
  - 密文 `Base64.decode(Encrypt)` 为 AES-256-CBC（**32 字节分组 PKCS#7**，填充值 1..32）密文；
  - 明文结构：`random(16 字节) || msg_len(4 字节大端) || msg(UTF-8) || receiveid`；
  - 校验 `msg_len` 不越界；若配置 `corp_id`，`receiveid` 必须相等，否则 `decrypt_failed`；
  - msg 即消息 XML 字符串，二次安全解析。
- 消息 XML 字段映射：

| 消息 XML | 统一入站字段 | 说明 |
| --- | --- | --- |
| `Content` | `text` | 文本内容（trim 后不得为空，否则 `empty_message`） |
| `FromUserName` | `user` | 发送者 userid |
| `ChatId` | `conversation` | 群聊会话 ID（优先） |
| `ToUserName` | `conversation` | 无 `ChatId` 时回退 |
| `MsgType` | — | 仅支持 `text`；非 `text` 抛 `empty_message`（400） |

解析结果复用统一 JSON 形态交给 `parseInbound`，因此 `allow_from` 白名单与文本 trim/空文本校验一致生效。

### 5.3 XML 安全

回调 XML 使用 `DocumentBuilderFactory` 安全配置：禁用 DOCTYPE（`disallow-doctype-decl`）、禁用外部通用/参数
实体、禁用 XInclude 与外部 DTD/Schema、拒绝外部实体解析（`EntityResolver` 直接抛错）。含 `<!DOCTYPE ...>`
或外部实体的请求体一律 `invalid_request`（400），不会读取本地文件或发起外部请求。

### 5.4 未配置 `encoding_aes_key`（旧行为兼容）

- JSON / 纯文本请求：委托 `parseInbound`（旧简化 JSON 形态，如 `{"text":"...","user":"...","conversation":"..."}`）。
- 企微**明文 XML**（无 `Encrypt`）：简单兼容解析（`Content`/`FromUserName`/`ChatId`/`ToUserName`/`MsgType`
  映射同上）。若 query 携带旧版 `signature`（`SHA1(sort(token, timestamp, nonce))`），会用 `channel.token`
  验签；未携带 `signature` 时保持旧行为（由 handler 的共享 token 鉴权兜底）。
- 若收到含 `Encrypt` 的 XML 但未配置 `encoding_aes_key`：`invalid_request`（提示需配置密钥）。

### 5.5 请求示例（POST）

```bash
# timestamp=1730000200, nonce=wecom-nonce-2, token=wecom-token-123
# msg_signature = SHA1(sort("wecom-token-123","1730000200","wecom-nonce-2","<Encrypt>") 拼接)
curl -X POST 'http://127.0.0.1:<port>/bots/events/wecom-main?msg_signature=<sha1>&timestamp=1730000200&nonce=wecom-nonce-2' \
  -H 'Content-Type: application/xml' \
  --data-binary @wecom-callback.xml
```

## 6. OneBot

- `secret` 非空时启用：要求请求头 `X-Signature: sha1=<hex>`（`sha1=` 前缀与 hex 大小写不敏感），
  其中 `<hex> = HMAC-SHA1(secret, rawBody)` 的小写十六进制（`rawBody` 为原始请求体）。
- 缺失请求头、前缀非法（非 `sha1=`）或 HMAC 不符 → `invalid_signature`（401）。
- 校验通过后委托 `parseInbound` 解析 OneBot 事件（`post_type=message`、`raw_message`、`user_id`、
  `group_id`、`message_type` 等）。
- `secret` 为空：不验 `X-Signature`，直接 `parseInbound`（旧行为）。
- `channel.token` 不参与本方法；仍由入站 handler 按 `X-Bot-Token` / `?token=` / `Authorization: Bearer`
  校验（Bearer 方式兼容 OneBot 上报配置）。

```bash
sig=$(printf '%s' "$body" | openssl dgst -sha1 -hmac "$secret" -hex | awk '{print $NF}')
curl -X POST 'http://127.0.0.1:<port>/bots/events/onebot-main' \
  -H "X-Signature: sha1=$sig" \
  -H 'Content-Type: application/json' \
  --data-binary "$body"
```

## 7. generic 与未配置官方密钥的渠道

`verifyAndParse` 直接委托 `parseInbound(channel, rawBody)`，与旧版完全一致：入站 handler 负责共享 token
鉴权（`X-Bot-Token` / `?token=` / `Authorization: Bearer`，由 handler 实现），随后按统一 JSON / 飞书 / OneBot /
企微简化 JSON 形态解析；`parseInbound` 原方法签名与行为保持不变（现有调用与测试兼容）。

## 8. 错误码

`BotException`（`code()` / `httpStatus()`；`RemoteServer` 映射保持既有约定）：

| code | HTTP | 触发场景 |
| --- | --- | --- |
| `invalid_request` | 400 | 请求体为空/非 JSON 对象/非 XML；飞书 `encrypt` 非字符串或缺少 challenge；`url_verification` 缺 challenge；企微缺 `Encrypt`、缺 `echostr`、加密模式缺 `token` 配置、非 wecom 调用 `verifyEcho`、wecom 未配 `encoding_aes_key` 调用 `verifyEcho`；XML 含 DOCTYPE/外部实体；解密后 XML 不合法；缺 `text` 等 |
| `invalid_signature` | 401 | 飞书 `X-Lark-Signature` 缺失/不符、`verification_token` 缺失/不符；企微 `msg_signature`/`timestamp`/`nonce` 缺失或不符、旧版明文 `signature` 不符或参数缺失；OneBot `X-Signature` 缺失/格式非法/不符 |
| `decrypt_failed` | 400 | 飞书收到 `encrypt` 但未配置 `encrypt_key`、密文/密钥/填充错误；企微 AES 解密失败、`receiveid` 与 `corp_id` 不匹配、消息长度字段非法、PKCS#7 填充非法 |
| `empty_message` | 400 | 文本为空；企微 `MsgType` 非 `text`；飞书非文本消息解析为空 |
| `invalid_token` | 401 | 入站 handler 的共享 token 校验失败（旧模板错误码） |
| `sender_not_allowed` | 403 | 发送者不在 `allow_from` 白名单 |
| `channel_not_found` | 404 | 渠道名不存在 / `channel == null` |
| `send_failed` | 502 | 出站 webhook 发送失败（与本扩展无关，沿用） |

## 9. 局限与说明

- **仅文本**：飞书/Lark 事件、企微回调、OneBot 事件只解析文本消息；图片/文件/卡片/语音等富媒体返回
  `empty_message`（企微非 text 明确报错）或沿用旧解析行为，不做富媒体处理。
- **飞书/Lark**：按官方事件回调格式（事件 v1 顶层 `token` / v2 `header.token`、`event.message.content` 为
  JSON 字符串、`url_verification`）；`X-Lark-Signature` 算法按 `timestamp + nonce + encrypt_key + rawBody`
  的 SHA-256（本仓库约定）；不校验 timestamp 时钟窗口、不做 nonce 去重（防重放由部署侧/网关负责）。
- **企业微信**：支持官方加密 XML 回调与 GET `echostr` 验证；仅 `wecom` 渠道支持 `verifyEcho`。未加密 XML
  仅做简单兼容（可选旧 `signature` 校验），不覆盖会话存档、审批等其它回调类型。
- **OneBot**：按 `X-Signature: sha1=<HMAC-SHA1(secret, rawBody)>` 校验；要求原始请求体字节与发送方一致
  （不要在验签前对 JSON 做重排/格式化）。
- **兼容性**：`parseInbound(BotChannel, String)` / `parseInbound(String, String)` 保持原签名与行为；
  未配置官方密钥的渠道、`generic` 渠道完全走旧路径；新字段均有默认空值，旧配置文件无需修改即可加载。
- **不持久化/不重试**：与既有机器人入站一致，无持久队列与失败重试；验签失败直接拒绝，不进入 Agent 回合。
- 常量时间比较用于签名/token/`msg_signature`；密钥、`token`、`corp_id` 明文不会出现在 `GET /bots` 状态中。
