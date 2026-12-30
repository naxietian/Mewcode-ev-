package com.mewcode.bot;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;
import org.xml.sax.ErrorHandler;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.SAXParseException;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import java.io.StringReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 机器人（IM 网关）运行时：渠道状态、入站解析、出站 webhook 发送。
 *
 * <p>入站支持两种模式：</p>
 * <ul>
 *   <li>旧模式（兼容）：由 handler 校验渠道共享 token，{@link #parseInbound} 解析统一 JSON 或
 *       飞书/OneBot/企微的简化 JSON 形态；</li>
 *   <li>官方回调模式：{@link #verifyAndParse} 按平台官方规则验签/解密后再解析
 *       （飞书/Lark 事件签名与 AES 解密、企业微信 msg_signature 与 AES 解密、OneBot HMAC-SHA1），
 *       渠道是否启用由 {@link #usesOfficialSecurity} 判定。</li>
 * </ul>
 */
public final class BotManager {

    public static final String TEST_TEXT = "✅ MewCode 机器人连通性测试成功";

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Duration HTTP_TIMEOUT = Duration.ofSeconds(10);

    private final BotSettings settings;
    private final Map<String, BotChannel> channels = new LinkedHashMap<>();
    private final HttpClient http;

    public BotManager(BotSettings settings) {
        this.settings = settings != null ? settings : new BotSettings();
        if (this.settings.getChannels() != null) {
            for (BotChannel ch : this.settings.getChannels()) {
                if (ch == null || ch.getName() == null || ch.getName().isBlank()) continue;
                channels.put(ch.getName().trim(), ch);
            }
        }
        this.http = HttpClient.newBuilder()
                .connectTimeout(HTTP_TIMEOUT)
                .build();
    }

    public BotSettings settings() {
        return settings;
    }

    public boolean isEnabled() {
        return settings.isEnabled();
    }

    /** 按名称查找渠道；不存在返回 null。 */
    public BotChannel findChannel(String name) {
        if (name == null) return null;
        return channels.get(name.trim());
    }

    /** 按名称查找渠道；不存在抛 channel_not_found。 */
    public BotChannel requireChannel(String name) {
        BotChannel ch = findChannel(name);
        if (ch == null) {
            throw new BotException("channel_not_found", "机器人渠道不存在: " + (name == null ? "" : name));
        }
        return ch;
    }

    /**
     * 脱敏状态：绝不返回 webhookUrl / secret / token 明文，只返回是否已配置。
     */
    public Map<String, Object> status() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("enabled", settings.isEnabled());
        List<Map<String, Object>> list = new ArrayList<>();
        for (BotChannel ch : channels.values()) {
            Map<String, Object> c = new LinkedHashMap<>();
            c.put("name", ch.getName());
            c.put("type", ch.getType());
            c.put("enabled", ch.isEnabled());
            c.put("project", effectiveProject(ch));
            c.put("webhookConfigured", !isBlank(ch.getWebhookUrl()));
            c.put("apiUrl", ch.getApiUrl() == null ? "" : ch.getApiUrl());
            c.put("tokenConfigured", !isBlank(ch.getToken()));
            c.put("secretConfigured", !isBlank(ch.getSecret()));
            c.put("verificationTokenConfigured", !isBlank(ch.getVerificationToken()));
            c.put("encryptKeyConfigured", !isBlank(ch.getEncryptKey()));
            c.put("encodingAesKeyConfigured", !isBlank(ch.getEncodingAesKey()));
            c.put("corpIdConfigured", !isBlank(ch.getCorpId()));
            c.put("allowFrom", ch.getAllowFrom() == null ? List.of() : List.copyOf(ch.getAllowFrom()));
            list.add(c);
        }
        out.put("channels", list);
        return out;
    }

    private String effectiveProject(BotChannel ch) {
        if (!isBlank(ch.getProject())) return ch.getProject().trim();
        if (!isBlank(settings.getDefaultProject())) return settings.getDefaultProject().trim();
        return "";
    }

    // ────────────────────────────────────────────────────────────────────
    // 入站解析
    // ────────────────────────────────────────────────────────────────────

    /**
     * 解析入站请求体：支持统一格式 {text,user,conversation}、飞书/Lark 事件（含 url_verification），
     * 并兼容常见 OneBot 事件与企微文本回调形态。
     */
    public Inbound parseInbound(String channelName, String rawBody) {
        return parseInbound(requireChannel(channelName), rawBody);
    }

    public Inbound parseInbound(BotChannel channel, String rawBody) {
        if (rawBody == null || rawBody.isBlank()) {
            throw new BotException("invalid_request", "请求体不能为空");
        }
        Map<?, ?> root;
        try {
            Object parsed = MAPPER.readValue(rawBody, Object.class);
            if (!(parsed instanceof Map<?, ?> m)) {
                throw new BotException("invalid_request", "请求体必须是 JSON 对象");
            }
            root = m;
        } catch (BotException e) {
            throw e;
        } catch (Exception e) {
            throw new BotException("invalid_request", "请求体不是合法 JSON");
        }

        // 飞书 / Lark URL 校验：{type:"url_verification", challenge:"..."}
        if ("url_verification".equals(str(root.get("type")))
                || "url_verification".equals(headerEventType(root))) {
            String challenge = str(root.get("challenge"));
            if (isBlank(challenge)) {
                throw new BotException("invalid_request", "url_verification 缺少 challenge");
            }
            return Inbound.urlVerification(challenge);
        }

        String text;
        String user;
        String conversation;

        Map<?, ?> event = root.get("event") instanceof Map<?, ?> m ? m : null;
        if (event != null) {
            // 飞书 / Lark 事件
            Map<?, ?> message = event.get("message") instanceof Map<?, ?> m ? m : null;
            if (message == null) {
                throw new BotException("invalid_request", "飞书事件缺少 event.message");
            }
            String msgType = str(message.get("message_type"));
            String content = str(message.get("content"));
            text = (msgType == null || msgType.isBlank() || "text".equalsIgnoreCase(msgType))
                    ? extractFeishuText(content)
                    : null;
            Map<?, ?> sender = event.get("sender") instanceof Map<?, ?> m ? m : null;
            Map<?, ?> senderId = sender != null && sender.get("sender_id") instanceof Map<?, ?> m ? m : null;
            user = firstNonBlank(
                    senderId == null ? null : str(senderId.get("open_id")),
                    senderId == null ? null : str(senderId.get("user_id")));
            conversation = str(message.get("chat_id"));
            if (isBlank(text)) {
                throw new BotException("empty_message", "消息文本不能为空");
            }
        } else if (root.get("post_type") != null
                && (root.get("message") != null || root.get("raw_message") != null)) {
            // OneBot 事件（兼容）：{post_type:"message", message_type:"private"|"group", user_id, group_id, raw_message}
            text = extractOneBotText(root);
            user = firstNonBlank(str(root.get("user_id")), null);
            String groupId = str(root.get("group_id"));
            String msgType = str(root.get("message_type"));
            if (!isBlank(groupId) && ("group".equalsIgnoreCase(msgType) || msgType == null)) {
                conversation = "group:" + groupId;
            } else {
                conversation = "private:" + (user == null ? "" : user);
            }
        } else if (root.get("text") instanceof Map<?, ?> textObj && textObj.get("content") != null) {
            // 企业微信风格文本回调（兼容）：{msgtype:"text", text:{content:"..."}, from:{userid:"..."}}
            text = str(textObj.get("content"));
            Map<?, ?> from = root.get("from") instanceof Map<?, ?> m ? m : Map.of();
            user = firstNonBlank(str(from.get("userid")), str(from.get("user")), str(root.get("user")));
            conversation = firstNonBlank(str(root.get("chatid")), str(root.get("conversation")),
                    str(root.get("chat_id")));
        } else {
            // 统一格式 {text,user,conversation}
            if (!root.containsKey("text")) {
                throw new BotException("invalid_request", "缺少 text 字段");
            }
            Object rawText = root.get("text");
            if (rawText != null && !(rawText instanceof String)) {
                throw new BotException("invalid_request", "text 必须是字符串");
            }
            text = str(rawText);
            user = str(root.get("user"));
            conversation = str(root.get("conversation"));
        }

        text = text == null ? "" : text.trim();
        user = user == null ? "" : user.trim();
        conversation = conversation == null ? "" : conversation.trim();
        if (text.isEmpty()) {
            throw new BotException("empty_message", "消息文本不能为空");
        }

        if (channel != null && channel.getAllowFrom() != null && !channel.getAllowFrom().isEmpty()) {
            boolean allowed = false;
            for (String entry : channel.getAllowFrom()) {
                if (entry == null || entry.isBlank()) continue;
                String trimmed = entry.trim();
                if ("*".equals(trimmed) || trimmed.equals(user)) {
                    allowed = true;
                    break;
                }
            }
            if (!allowed) {
                throw new BotException("sender_not_allowed",
                        "发送者不在 allow_from 白名单中: " + user);
            }
        }
        return Inbound.message(text, user, conversation);
    }

    private static String headerEventType(Map<?, ?> root) {
        if (root.get("header") instanceof Map<?, ?> header) {
            return str(header.get("event_type"));
        }
        return null;
    }

    /** 飞书 message.content 是 JSON 字符串：{"text":"..."}。容忍直接给纯文本。 */
    private static String extractFeishuText(String content) {
        if (content == null) return null;
        String trimmed = content.trim();
        if (trimmed.startsWith("{")) {
            try {
                Map<?, ?> m = MAPPER.readValue(trimmed, Map.class);
                Object t = m.get("text");
                if (t instanceof String s) return s;
                return null;
            } catch (Exception ignored) {
                return content;
            }
        }
        return content;
    }

    private static String extractOneBotText(Map<?, ?> root) {
        Object raw = root.get("raw_message");
        if (raw instanceof String s && !s.isBlank()) return s;
        Object msg = root.get("message");
        if (msg instanceof String s) return s;
        if (msg instanceof List<?> list) {
            StringBuilder sb = new StringBuilder();
            for (Object seg : list) {
                if (seg instanceof Map<?, ?> sm && sm.get("data") instanceof Map<?, ?> dm) {
                    Object t = dm.get("text");
                    if (t != null) sb.append(t);
                }
            }
            return sb.toString();
        }
        return raw == null ? null : String.valueOf(raw);
    }

    // ────────────────────────────────────────────────────────────────────
    // 平台官方回调验签 / 解密
    // ────────────────────────────────────────────────────────────────────

    /**
     * 该渠道是否启用了平台官方回调安全（验签/解密）：
     * <ul>
     *   <li>飞书/Lark：配置了 encrypt_key 或 verification_token；</li>
     *   <li>企业微信：配置了 encoding_aes_key；</li>
     *   <li>OneBot：配置了 secret（HMAC-SHA1 签名）；</li>
     *   <li>generic 或未配置官方密钥：false（沿用共享 token / parseInbound 旧行为）。</li>
     * </ul>
     */
    public boolean usesOfficialSecurity(BotChannel channel) {
        if (channel == null) return false;
        return switch (normalizedType(channel)) {
            case "feishu", "lark" -> !isBlank(channel.getEncryptKey()) || !isBlank(channel.getVerificationToken());
            case "wecom" -> !isBlank(channel.getEncodingAesKey());
            case "onebot" -> !isBlank(channel.getSecret());
            default -> false;
        };
    }

    /**
     * 入站入口（官方安全版本）：按渠道类型先做官方回调验签/解密，再复用 {@link #parseInbound} 解析。
     *
     * <p>headers 的 key 不区分大小写（内部统一转小写）；query 的 key 同样统一转小写。
     * 未启用官方安全的渠道（generic、或未配置官方密钥的飞书/企微/OneBot）直接委托
     * {@link #parseInbound(BotChannel, String)}，保持旧行为。</p>
     *
     * <p>token 归属：飞书/Lark 官方模式只校验 verification_token（payload token / header）与签名/解密，
     * 不要求 channel.token；企微官方模式用 channel.token 参与 msg_signature；OneBot 官方模式只验
     * X-Signature（channel.token 由 handler 另行校验）。</p>
     *
     * @throws BotException invalid_signature（签名/token 校验失败或缺失）、decrypt_failed（解密失败）、
     *                      invalid_request（请求体/参数不合法），以及 parseInbound 的既有错误码
     */
    public Inbound verifyAndParse(BotChannel channel, Map<String, String> headers, String rawBody,
                                  Map<String, String> query) {
        if (channel == null) {
            throw new BotException("channel_not_found", "机器人渠道不存在");
        }
        String type = normalizedType(channel);
        Map<String, String> h = lowerKeys(headers);
        Map<String, String> q = lowerKeys(query);
        return switch (type) {
            case "feishu", "lark" -> usesOfficialSecurity(channel)
                    ? verifyFeishu(channel, h, rawBody)
                    : parseInbound(channel, rawBody);
            case "wecom" -> verifyWeCom(channel, rawBody, q);
            case "onebot" -> verifyOneBot(channel, h, rawBody);
            default -> parseInbound(channel, rawBody);
        };
    }

    /**
     * 企业微信 GET 回调 URL 验证（echostr）：校验 msg_signature/timestamp/nonce/echostr，
     * 解密 echostr 并返回明文。
     *
     * <p>仅 wecom 渠道且配置了 encoding_aes_key 时可用；其它情况抛 invalid_request。
     * 失败抛 BotException：invalid_signature / decrypt_failed / invalid_request。</p>
     */
    public String verifyEcho(BotChannel channel, Map<String, String> query) {
        if (channel == null) {
            throw new BotException("channel_not_found", "机器人渠道不存在");
        }
        if (!"wecom".equals(normalizedType(channel))) {
            throw new BotException("invalid_request", "仅企微渠道支持 GET 回调 echostr 验证");
        }
        String aesKey = trimToNull(channel.getEncodingAesKey());
        if (aesKey == null) {
            throw new BotException("invalid_request", "企微渠道未配置 encoding_aes_key，无法验证 echostr");
        }
        Map<String, String> q = lowerKeys(query);
        String echostr = trimToNull(q.get("echostr"));
        if (echostr == null) {
            throw new BotException("invalid_request", "缺少 echostr 查询参数");
        }
        String token = trimToNull(channel.getToken());
        if (token == null) {
            throw new BotException("invalid_request", "企微渠道未配置 token，无法验签");
        }
        String timestamp = requiredWeComParam(q, "timestamp");
        String nonce = requiredWeComParam(q, "nonce");
        String signature = requiredWeComParam(q, "msg_signature");
        String expected = BotSecurity.weComSignature(token, timestamp, nonce, echostr);
        if (!BotSecurity.constantTimeHexEquals(expected, signature)) {
            throw new BotException("invalid_signature", "企微 msg_signature 校验失败");
        }
        return BotSecurity.decryptWeCom(aesKey, trimToNull(channel.getCorpId()), echostr);
    }

    // ── 飞书 / Lark ─────────────────────────────────────────────────────

    private Inbound verifyFeishu(BotChannel channel, Map<String, String> headers, String rawBody) {
        if (rawBody == null || rawBody.isBlank()) {
            throw new BotException("invalid_request", "请求体不能为空");
        }
        String encryptKey = trimToNull(channel.getEncryptKey());
        String verificationToken = trimToNull(channel.getVerificationToken());

        // 1) 配置了 encrypt_key：必须先校验 X-Lark-Signature（对原始请求体，含加密外层）。
        if (encryptKey != null) {
            String timestamp = trimToNull(headers.get("x-lark-request-timestamp"));
            String nonce = trimToNull(headers.get("x-lark-request-nonce"));
            String signature = trimToNull(headers.get("x-lark-signature"));
            if (timestamp == null || nonce == null || signature == null) {
                throw new BotException("invalid_signature",
                        "缺少飞书回调签名请求头（X-Lark-Signature/X-Lark-Request-Timestamp/X-Lark-Request-Nonce）");
            }
            String expected = BotSecurity.feishuEventSignature(timestamp, nonce, encryptKey, rawBody);
            if (!BotSecurity.constantTimeHexEquals(expected, signature)) {
                throw new BotException("invalid_signature", "飞书回调 X-Lark-Signature 校验失败");
            }
        }

        // 2) JSON 含 encrypt 字段则解密；否则按明文 JSON 处理。
        Map<?, ?> outer = readJsonObject(rawBody);
        String payload;
        if (outer.containsKey("encrypt")) {
            Object rawEncrypt = outer.get("encrypt");
            if (!(rawEncrypt instanceof String encryptBase64) || encryptBase64.isBlank()) {
                throw new BotException("invalid_request", "飞书回调 encrypt 字段必须是非空字符串");
            }
            if (encryptKey == null) {
                throw new BotException("decrypt_failed", "收到加密飞书回调但未配置 encrypt_key");
            }
            payload = BotSecurity.decryptFeishu(encryptBase64, encryptKey);
        } else {
            payload = rawBody;
        }
        Map<?, ?> root = payload.equals(rawBody) ? outer : readJsonObject(payload);

        // 3) 配置了 verification_token：payload.token / header.token / X-Lark-Request-Token 都必须匹配。
        if (verificationToken != null) {
            List<String> candidates = new ArrayList<>();
            addNonBlank(candidates, str(root.get("token")));
            if (root.get("header") instanceof Map<?, ?> header) {
                addNonBlank(candidates, str(header.get("token")));
            }
            addNonBlank(candidates, trimToNull(headers.get("x-lark-request-token")));
            if (candidates.isEmpty()) {
                throw new BotException("invalid_signature", "飞书回调缺少 verification token");
            }
            for (String candidate : candidates) {
                if (!BotSecurity.constantTimeEquals(verificationToken, candidate)) {
                    throw new BotException("invalid_signature", "飞书 verification_token 校验失败");
                }
            }
        }

        return parseInbound(channel, payload);
    }

    // ── 企业微信 ─────────────────────────────────────────────────────────

    private Inbound verifyWeCom(BotChannel channel, String rawBody, Map<String, String> query) {
        if (rawBody == null || rawBody.isBlank()) {
            throw new BotException("invalid_request", "请求体不能为空");
        }
        String aesKey = trimToNull(channel.getEncodingAesKey());
        if (aesKey == null) {
            // 旧行为：JSON/纯文本委托 parseInbound；企微明文 XML 简单兼容（依赖共享 token 或旧 signature）。
            if (rawBody.trim().startsWith("<")) {
                return parseWeComPlainXml(channel, rawBody, query);
            }
            return parseInbound(channel, rawBody);
        }

        Element root = parseXmlRoot(rawBody);
        String encrypt = trimToNull(xmlChildText(root, "Encrypt"));
        if (encrypt == null) {
            throw new BotException("invalid_request", "企微加密回调缺少 Encrypt 字段");
        }
        String token = trimToNull(channel.getToken());
        if (token == null) {
            throw new BotException("invalid_request", "企微加密回调要求配置 token（用于 msg_signature 验签）");
        }
        // WeCom 通常把签名参数放 query；兼容部分实现把它们放在 XML 里。
        String msgSignature = firstNonBlank(
                trimToNull(query.get("msg_signature")),
                trimToNull(xmlChildText(root, "MsgSignature")));
        String timestamp = firstNonBlank(
                trimToNull(query.get("timestamp")),
                trimToNull(xmlChildText(root, "TimeStamp")),
                trimToNull(xmlChildText(root, "Timestamp")));
        String nonce = firstNonBlank(
                trimToNull(query.get("nonce")),
                trimToNull(xmlChildText(root, "Nonce")));
        if (msgSignature == null || timestamp == null || nonce == null) {
            throw new BotException("invalid_signature",
                    "缺少企微回调签名参数（msg_signature/timestamp/nonce）");
        }
        String expected = BotSecurity.weComSignature(token, timestamp, nonce, encrypt);
        if (!BotSecurity.constantTimeHexEquals(expected, msgSignature)) {
            throw new BotException("invalid_signature", "企微 msg_signature 校验失败");
        }
        String plaintextXml = BotSecurity.decryptWeCom(aesKey, trimToNull(channel.getCorpId()), encrypt);
        return inboundFromWeComXml(channel, parseXmlRoot(plaintextXml));
    }

    /** 企微明文 XML 回调（未配置 encoding_aes_key 时的兼容路径）。 */
    private Inbound parseWeComPlainXml(BotChannel channel, String rawBody, Map<String, String> query) {
        Element root = parseXmlRoot(rawBody);
        String encrypt = trimToNull(xmlChildText(root, "Encrypt"));
        if (encrypt != null) {
            throw new BotException("invalid_request", "收到加密企微回调但未配置 encoding_aes_key");
        }
        // 旧版明文回调签名：signature = SHA1(sort(token, timestamp, nonce))。
        // 未携带 signature 时保持旧行为（由 handler 的共享 token 鉴权兜底）。
        String signature = trimToNull(query.get("signature"));
        if (signature != null) {
            String token = trimToNull(channel.getToken());
            if (token == null) {
                throw new BotException("invalid_request", "企微明文回调带 signature 但渠道未配置 token，无法验签");
            }
            String timestamp = trimToNull(query.get("timestamp"));
            String nonce = trimToNull(query.get("nonce"));
            if (timestamp == null || nonce == null) {
                throw new BotException("invalid_signature", "缺少企微明文回调签名参数（timestamp/nonce）");
            }
            String expected = BotSecurity.weComPlainSignature(token, timestamp, nonce);
            if (!BotSecurity.constantTimeHexEquals(expected, signature)) {
                throw new BotException("invalid_signature", "企微明文回调 signature 校验失败");
            }
        }
        return inboundFromWeComXml(channel, root);
    }

    /** 把企微消息 XML 转为统一格式再走 parseInbound（复用空消息校验与 allow_from）。 */
    private Inbound inboundFromWeComXml(BotChannel channel, Element root) {
        String msgType = trimToNull(xmlChildText(root, "MsgType"));
        if (msgType != null && !"text".equalsIgnoreCase(msgType)) {
            throw new BotException("empty_message", "仅支持企微文本消息，收到 MsgType=" + msgType);
        }
        String content = xmlChildText(root, "Content");
        String fromUser = trimToNull(xmlChildText(root, "FromUserName"));
        String conversation = firstNonBlank(
                trimToNull(xmlChildText(root, "ChatId")),
                trimToNull(xmlChildText(root, "ToUserName")));
        return parseTextViaUnified(channel, content, fromUser, conversation);
    }

    private Inbound parseTextViaUnified(BotChannel channel, String text, String user, String conversation) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("text", text == null ? "" : text);
        body.put("user", user == null ? "" : user);
        body.put("conversation", conversation == null ? "" : conversation);
        try {
            return parseInbound(channel, MAPPER.writeValueAsString(body));
        } catch (BotException e) {
            throw e;
        } catch (Exception e) {
            throw new BotException("invalid_request", "构造企微入站消息失败: " + e.getMessage());
        }
    }

    // ── OneBot ───────────────────────────────────────────────────────────

    private Inbound verifyOneBot(BotChannel channel, Map<String, String> headers, String rawBody) {
        if (rawBody == null || rawBody.isBlank()) {
            throw new BotException("invalid_request", "请求体不能为空");
        }
        String secret = trimToNull(channel.getSecret());
        if (secret != null) {
            String header = trimToNull(headers.get("x-signature"));
            if (header == null) {
                throw new BotException("invalid_signature", "缺少 OneBot 签名请求头 X-Signature");
            }
            if (!header.regionMatches(true, 0, "sha1=", 0, "sha1=".length())) {
                throw new BotException("invalid_signature", "OneBot X-Signature 格式非法，应为 sha1=<hex>");
            }
            String provided = header.substring("sha1=".length()).trim();
            String expected = BotSecurity.hmacSha1Hex(secret, rawBody);
            if (!BotSecurity.constantTimeHexEquals(expected, provided)) {
                throw new BotException("invalid_signature", "OneBot X-Signature 校验失败");
            }
        }
        return parseInbound(channel, rawBody);
    }

    // ── 通用小工具 ───────────────────────────────────────────────────────

    private static Map<String, String> lowerKeys(Map<String, String> src) {
        if (src == null || src.isEmpty()) return Map.of();
        Map<String, String> out = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : src.entrySet()) {
            if (entry.getKey() == null) continue;
            out.put(entry.getKey().toLowerCase(Locale.ROOT), entry.getValue());
        }
        return out;
    }

    private static String requiredWeComParam(Map<String, String> query, String key) {
        String value = trimToNull(query.get(key));
        if (value == null) {
            throw new BotException("invalid_signature", "缺少企微签名参数: " + key);
        }
        return value;
    }

    private static String trimToNull(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static void addNonBlank(List<String> list, String value) {
        if (value != null && !value.isBlank()) list.add(value);
    }

    private static Map<?, ?> readJsonObject(String rawBody) {
        try {
            Object parsed = MAPPER.readValue(rawBody, Object.class);
            if (!(parsed instanceof Map<?, ?> m)) {
                throw new BotException("invalid_request", "请求体必须是 JSON 对象");
            }
            return m;
        } catch (BotException e) {
            throw e;
        } catch (Exception e) {
            throw new BotException("invalid_request", "请求体不是合法 JSON");
        }
    }

    /**
     * 安全解析回调 XML：禁用 DTD 与外部实体（防 XXE），不允许 DOCTYPE 声明。
     */
    private static Element parseXmlRoot(String xml) {
        if (xml == null || xml.isBlank()) {
            throw new BotException("invalid_request", "XML 请求体不能为空");
        }
        try {
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(false);
            factory.setXIncludeAware(false);
            factory.setExpandEntityReferences(false);
            factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
            factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
            factory.setFeature("http://apache.org/xml/features/nonvalidating/load-external-dtd", false);
            factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD, "");
            factory.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA, "");
            DocumentBuilder builder = factory.newDocumentBuilder();
            builder.setEntityResolver((publicId, systemId) -> {
                throw new SAXException("禁止解析外部实体");
            });
            builder.setErrorHandler(new ErrorHandler() {
                @Override
                public void warning(SAXParseException exception) {
                    // 忽略告警
                }

                @Override
                public void error(SAXParseException exception) throws SAXException {
                    throw exception;
                }

                @Override
                public void fatalError(SAXParseException exception) throws SAXException {
                    throw exception;
                }
            });
            Document document = builder.parse(new InputSource(new StringReader(xml)));
            Element root = document.getDocumentElement();
            if (root == null) {
                throw new BotException("invalid_request", "回调 XML 缺少根元素");
            }
            return root;
        } catch (BotException e) {
            throw e;
        } catch (Exception e) {
            String detail = e.getMessage() == null || e.getMessage().isBlank()
                    ? e.getClass().getSimpleName() : e.getMessage();
            throw new BotException("invalid_request", "回调请求体不是合法 XML: " + detail);
        }
    }

    /** 读取 root 的直接子元素文本（同名取第一个非空）；不存在或空白返回 null。 */
    private static String xmlChildText(Element root, String tag) {
        if (root == null || tag == null) return null;
        NodeList children = root.getChildNodes();
        for (int i = 0; i < children.getLength(); i++) {
            Node node = children.item(i);
            if (node.getNodeType() == Node.ELEMENT_NODE && tag.equals(node.getNodeName())) {
                String text = node.getTextContent();
                if (text != null && !text.isBlank()) {
                    return text;
                }
            }
        }
        return null;
    }

    // ────────────────────────────────────────────────────────────────────
    // 出站发送
    // ────────────────────────────────────────────────────────────────────

    /** 发送连通性测试文本。 */
    public void test(String channelName) {
        test(requireChannel(channelName));
    }

    /** 发送连通性测试文本。 */
    public void test(BotChannel channel) {
        if (channel == null) {
            throw new BotException("channel_not_found", "机器人渠道不存在");
        }
        String type = normalizedType(channel);
        Inbound probe = "onebot".equals(type)
                ? Inbound.message("", "0", "private:0")
                : Inbound.message("", "", "");
        sendOutbound(channel, probe, TEST_TEXT);
    }

    public void sendOutbound(String channelName, Inbound incoming, String text) {
        sendOutbound(requireChannel(channelName), incoming, text);
    }

    /**
     * 按渠道类型向配置的 webhook/api 地址发送消息；10s 超时，HTTP 非 2xx 抛 send_failed。
     */
    public void sendOutbound(BotChannel channel, Inbound incoming, String text) {
        if (channel == null) {
            throw new BotException("channel_not_found", "机器人渠道不存在");
        }
        String type = normalizedType(channel);
        String message = text == null ? "" : text;
        String user = incoming == null || incoming.user() == null ? "" : incoming.user();
        String conversation = incoming == null || incoming.conversation() == null
                ? "" : incoming.conversation();

        switch (type) {
            case "feishu", "lark" -> {
                String webhook = channel.getWebhookUrl();
                if (isBlank(webhook)) {
                    throw new BotException("send_failed", "渠道 " + channel.getName() + " 未配置 webhook_url");
                }
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("msg_type", "text");
                body.put("content", feishuContent(message));
                if (!isBlank(channel.getSecret())) {
                    String timestamp = String.valueOf(Instant.now().getEpochSecond());
                    body.put("timestamp", timestamp);
                    body.put("sign", feishuSign(timestamp, channel.getSecret()));
                }
                postJson(webhook.trim(), body, "飞书 webhook");
            }
            case "wecom" -> {
                String webhook = channel.getWebhookUrl();
                if (isBlank(webhook)) {
                    throw new BotException("send_failed", "渠道 " + channel.getName() + " 未配置 webhook_url");
                }
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("msgtype", "markdown");
                body.put("markdown", Map.of("content", message));
                postJson(webhook.trim(), body, "企业微信 webhook");
            }
            case "onebot" -> {
                String apiUrl = channel.getApiUrl();
                if (isBlank(apiUrl)) {
                    throw new BotException("send_failed", "渠道 " + channel.getName() + " 未配置 api_url");
                }
                String conv = conversation.trim();
                Map<String, Object> body = new LinkedHashMap<>();
                Map<String, Object> params = new LinkedHashMap<>();
                if (conv.startsWith("group:")) {
                    String gid = conv.substring("group:".length()).trim();
                    if (gid.isEmpty()) {
                        throw new BotException("send_failed", "OneBot 群会话缺少 group_id");
                    }
                    body.put("action", "send_group_msg");
                    params.put("group_id", oneBotId(gid));
                    params.put("message", message);
                } else {
                    String uid;
                    if (conv.startsWith("private:")) uid = conv.substring("private:".length()).trim();
                    else if (!conv.isEmpty()) uid = conv;
                    else uid = user.trim();
                    if (uid.isEmpty()) {
                        throw new BotException("send_failed", "OneBot 私聊消息缺少 user_id");
                    }
                    body.put("action", "send_private_msg");
                    params.put("user_id", oneBotId(uid));
                    params.put("message", message);
                }
                body.put("params", params);
                body.put("echo", "mewcode:" + channel.getName());
                postJson(apiUrl.trim(), body, "OneBot API");
            }
            case "generic" -> {
                String webhook = channel.getWebhookUrl();
                if (isBlank(webhook)) {
                    throw new BotException("send_failed", "渠道 " + channel.getName() + " 未配置 webhook_url");
                }
                Map<String, Object> body = new LinkedHashMap<>();
                body.put("text", message);
                body.put("channel", channel.getName());
                body.put("user", user);
                body.put("conversation", conversation);
                postJson(webhook.trim(), body, "通用 webhook");
            }
            default -> throw new BotException("send_failed",
                    "渠道 " + channel.getName() + " 类型不受支持: " + channel.getType());
        }
    }

    private static String normalizedType(BotChannel channel) {
        String t = channel.getType();
        return t == null ? "" : t.trim().toLowerCase(Locale.ROOT);
    }

    private static String feishuContent(String text) {
        try {
            return MAPPER.writeValueAsString(Map.of("text", text));
        } catch (Exception e) {
            throw new BotException("send_failed", "飞书消息体序列化失败: " + e.getMessage());
        }
    }

    /**
     * 飞书自定义机器人签名：stringToSign = timestamp + "\n" + secret 作为 HMAC-SHA256 key，
     * 对空串做 HMAC 后 Base64。
     */
    static String feishuSign(String timestamp, String secret) {
        try {
            String stringToSign = timestamp + "\n" + secret;
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(stringToSign.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return Base64.getEncoder().encodeToString(mac.doFinal(new byte[0]));
        } catch (Exception e) {
            throw new BotException("send_failed", "飞书签名计算失败: " + e.getMessage());
        }
    }

    private static Object oneBotId(String raw) {
        String s = raw.trim();
        if (s.matches("\\d{1,18}")) {
            try {
                return Long.parseLong(s);
            } catch (NumberFormatException ignored) {
                // fall through to string
            }
        }
        return s;
    }

    private void postJson(String url, Object payload, String label) {
        URI uri;
        try {
            uri = URI.create(url);
        } catch (Exception e) {
            throw new BotException("send_failed", label + " 地址非法: " + url);
        }
        String json;
        try {
            json = MAPPER.writeValueAsString(payload);
        } catch (Exception e) {
            throw new BotException("send_failed", label + " 请求体序列化失败: " + e.getMessage());
        }
        HttpRequest request;
        try {
            request = HttpRequest.newBuilder(uri)
                    .timeout(HTTP_TIMEOUT)
                    .header("Content-Type", "application/json; charset=utf-8")
                    .POST(HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8))
                    .build();
        } catch (Exception e) {
            throw new BotException("send_failed", label + " 请求构造失败: " + e.getMessage());
        }
        try {
            HttpResponse<String> resp = http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
                String snippet = resp.body() == null ? "" : resp.body().trim();
                if (snippet.length() > 300) snippet = snippet.substring(0, 300);
                throw new BotException("send_failed",
                        label + " 返回 HTTP " + resp.statusCode() + (snippet.isEmpty() ? "" : ": " + snippet));
            }
        } catch (BotException e) {
            throw e;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new BotException("send_failed", label + " 请求被中断");
        } catch (Exception e) {
            String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            throw new BotException("send_failed", label + " 请求失败: " + msg);
        }
    }

    private static String str(Object o) {
        if (o == null) return null;
        if (o instanceof String s) return s;
        if (o instanceof Number || o instanceof Boolean) return String.valueOf(o);
        return null;
    }

    private static String firstNonBlank(String... values) {
        for (String v : values) {
            if (!isBlank(v)) return v;
        }
        return null;
    }

    private static boolean isBlank(String s) {
        return s == null || s.isBlank();
    }
}
