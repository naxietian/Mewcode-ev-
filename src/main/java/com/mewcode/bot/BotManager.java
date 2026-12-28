package com.mewcode.bot;

import com.fasterxml.jackson.databind.ObjectMapper;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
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
 * <p>自托管 webhook 网关，不做飞书/企微官方 OAuth 回调校验（签名校验由各渠道自定义机器人
 * 的 webhook 侧完成）；入站仅校验每个渠道自己的共享 token。</p>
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
