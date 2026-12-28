package com.mewcode.bot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.AppConfig;
import com.mewcode.config.ConfigLoader;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 机器人（IM 网关）P2：配置校验/合并、脱敏状态、入站解析、出站 payload 与飞书签名。
 */
class BotManagerTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @TempDir
    Path tempDir;

    private HttpServer server;
    private String base;
    private final List<Captured> captured = new CopyOnWriteArrayList<>();

    private record Captured(String path, String body) {
    }

    @BeforeEach
    void startMockWebhook() throws Exception {
        captured.clear();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            captured.add(new Captured(path, body));
            int status = path.startsWith("/fail") ? 500 : 200;
            byte[] resp = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(status, resp.length);
            exchange.getResponseBody().write(resp);
            exchange.close();
        });
        server.start();
        base = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void stopMockWebhook() {
        if (server != null) server.stop(0);
    }

    // ── 配置解析 / 校验 / 合并 ───────────────────────────────────────────

    private static String providerYaml() {
        return "providers:\n"
                + "  - name: 'p'\n"
                + "    protocol: openai-compat\n"
                + "    base_url: 'http://127.0.0.1:1/v1'\n"
                + "    api_key: 'k'\n"
                + "    model: 'm'\n";
    }

    private String configWithBots(String botsYaml) {
        return providerYaml() + "bots:\n" + botsYaml;
    }

    private ConfigLoader.ConfigException loadExpectingError(String botsYaml) throws Exception {
        Path file = tempDir.resolve("cfg-" + System.nanoTime() + ".yaml");
        Files.writeString(file, configWithBots(botsYaml));
        return assertThrows(ConfigLoader.ConfigException.class, () -> ConfigLoader.load(file.toString()));
    }

    @Test
    void 合法bots配置解析() throws Exception {
        Path file = tempDir.resolve("valid.yaml");
        Files.writeString(file, configWithBots(
                "  enabled: true\n"
                        + "  default_project: proj-default\n"
                        + "  channels:\n"
                        + "    - name: feishu-main\n"
                        + "      type: feishu\n"
                        + "      enabled: true\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n"
                        + "      secret: s1\n"
                        + "      token: t1\n"
                        + "      allow_from: [ou_1, ou_2]\n"
                        + "    - name: onebot-main\n"
                        + "      type: onebot\n"
                        + "      api_url: http://127.0.0.1:2/api\n"
                        + "      token: t2\n"));

        AppConfig cfg = ConfigLoader.load(file.toString());
        BotSettings bots = cfg.getBots();
        assertNotNull(bots);
        assertTrue(bots.isEnabled());
        assertEquals("proj-default", bots.getDefaultProject());
        assertEquals(2, bots.getChannels().size());

        BotChannel feishu = bots.getChannels().get(0);
        assertEquals("feishu-main", feishu.getName());
        assertEquals("feishu", feishu.getType());
        assertTrue(feishu.isEnabled());
        assertEquals("http://127.0.0.1:1/hook", feishu.getWebhookUrl());
        assertEquals("s1", feishu.getSecret());
        assertEquals("t1", feishu.getToken());
        assertEquals(List.of("ou_1", "ou_2"), feishu.getAllowFrom());

        BotChannel onebot = bots.getChannels().get(1);
        assertEquals("onebot", onebot.getType());
        assertEquals("http://127.0.0.1:2/api", onebot.getApiUrl());
        assertNull(onebot.getWebhookUrl());
    }

    @Test
    void 渠道名非法() throws Exception {
        var e = loadExpectingError(
                "  channels:\n"
                        + "    - name: Feishu_Main\n"
                        + "      type: generic\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n");
        assertTrue(e.getMessage().contains("name 非法"), e.getMessage());
        assertTrue(e.getMessage().contains("[a-z0-9][a-z0-9_-]{0,31}"), e.getMessage());
    }

    @Test
    void 渠道名重复() throws Exception {
        var e = loadExpectingError(
                "  channels:\n"
                        + "    - name: dup\n"
                        + "      type: generic\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n"
                        + "    - name: dup\n"
                        + "      type: wecom\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n");
        assertTrue(e.getMessage().contains("渠道名重复"), e.getMessage());
    }

    @Test
    void 渠道类型非法() throws Exception {
        var e = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: slack\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n");
        assertTrue(e.getMessage().contains("type 非法"), e.getMessage());
        assertTrue(e.getMessage().contains("feishu|lark|wecom|onebot|generic"), e.getMessage());
    }

    @Test
    void 缺少webhook_url或非http地址() throws Exception {
        var missing = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: feishu\n");
        assertTrue(missing.getMessage().contains("缺少 webhook_url"), missing.getMessage());

        var bad = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: wecom\n"
                        + "      webhook_url: ftp://127.0.0.1/hook\n");
        assertTrue(bad.getMessage().contains("webhook_url 非法"), bad.getMessage());
    }

    @Test
    void onebot需要api_url() throws Exception {
        var missing = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: onebot\n");
        assertTrue(missing.getMessage().contains("缺少 api_url"), missing.getMessage());

        var bad = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: onebot\n"
                        + "      api_url: ws://127.0.0.1:3001\n");
        assertTrue(bad.getMessage().contains("api_url 非法"), bad.getMessage());
    }

    @Test
    void 启用渠道缺token报错但未启用可缺省() throws Exception {
        var missing = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: generic\n"
                        + "      enabled: true\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n");
        assertTrue(missing.getMessage().contains("缺少 token"), missing.getMessage());
        assertTrue(missing.getMessage().contains("fail-closed"), missing.getMessage());

        // 未启用（默认 enabled=false）时允许 token 为空
        Path ok = tempDir.resolve("disabled-no-token.yaml");
        Files.writeString(ok, configWithBots(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: generic\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n"));
        AppConfig cfg = ConfigLoader.load(ok.toString());
        assertFalse(cfg.getBots().getChannels().get(0).isEnabled());
        assertNull(cfg.getBots().getChannels().get(0).getToken());
    }

    @Test
    void 多层配置深合并bots() throws Exception {
        String previousUserDir = System.getProperty("user.dir");
        String previousUserHome = System.getProperty("user.home");
        Path homeDir = tempDir.resolve("home");
        Path workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir.resolve(".mewcode"));
        Files.createDirectories(workDir.resolve(".mewcode"));
        try {
            System.setProperty("user.home", homeDir.toString());
            System.setProperty("user.dir", workDir.toString());
            Files.writeString(homeDir.resolve(".mewcode/config.yaml"), configWithBots(
                    "  enabled: true\n"
                            + "  default_project: proj-a\n"
                            + "  channels:\n"
                            + "    - name: feishu-main\n"
                            + "      type: feishu\n"
                            + "      enabled: true\n"
                            + "      webhook_url: http://127.0.0.1:1/hook\n"
                            + "      secret: base-secret\n"
                            + "      token: base-token\n"
                            + "      allow_from: [u1]\n"));
            Files.writeString(workDir.resolve(".mewcode/config.local.yaml"),
                    "bots:\n"
                            + "  default_project: proj-b\n"
                            + "  channels:\n"
                            + "    - name: feishu-main\n"
                            + "      webhook_url: http://127.0.0.1:2/hook2\n"
                            + "      secret: override-secret\n"
                            + "    - name: wecom-main\n"
                            + "      type: wecom\n"
                            + "      webhook_url: http://127.0.0.1:2/wecom\n"
                            + "      token: wc-token\n");

            AppConfig cfg = ConfigLoader.load(null);
            BotSettings bots = cfg.getBots();
            assertNotNull(bots);
            assertTrue(bots.isEnabled(), "override 未显式写 enabled 时应保留 base 的 true");
            assertEquals("proj-b", bots.getDefaultProject());
            assertEquals(2, bots.getChannels().size());

            BotChannel feishu = bots.getChannels().get(0);
            assertEquals("feishu", feishu.getType(), "override 未写 type 时保留 base");
            assertTrue(feishu.isEnabled());
            assertEquals("base-token", feishu.getToken(), "override 未写 token 时保留 base");
            assertEquals("http://127.0.0.1:2/hook2", feishu.getWebhookUrl());
            assertEquals("override-secret", feishu.getSecret());
            assertEquals(List.of("u1"), feishu.getAllowFrom());

            BotChannel wecom = bots.getChannels().get(1);
            assertEquals("wecom-main", wecom.getName());
            assertEquals("wecom", wecom.getType());
            assertEquals("wc-token", wecom.getToken());

            // 再看一个显式覆盖 enabled=false 的合并分支
            Files.writeString(workDir.resolve(".mewcode/config.local.yaml"),
                    "bots:\n"
                            + "  enabled: false\n"
                            + "  channels:\n"
                            + "    - name: feishu-main\n"
                            + "      enabled: false\n");
            AppConfig cfg2 = ConfigLoader.load(null);
            assertFalse(cfg2.getBots().isEnabled());
            assertFalse(cfg2.getBots().getChannels().get(0).isEnabled());
            assertEquals("feishu", cfg2.getBots().getChannels().get(0).getType());
        } finally {
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
        }
    }

    // ── 脱敏状态 ──────────────────────────────────────────────────────

    @Test
    void status脱敏且不泄露敏感值() throws Exception {
        BotSettings settings = new BotSettings();
        settings.setEnabled(true);
        settings.setDefaultProject("proj-default");

        BotChannel feishu = channel("feishu-main", "feishu", true);
        feishu.setWebhookUrl(base + "/hook-secret-path");
        feishu.setSecret("super-secret-value");
        feishu.setToken("super-token-value");
        feishu.setAllowFrom(List.of("ou_1"));

        BotChannel onebot = channel("onebot-main", "onebot", false);
        onebot.setApiUrl(base + "/onebot-api-path");
        onebot.setProject("proj-explicit");
        settings.setChannels(new ArrayList<>(List.of(feishu, onebot)));

        BotManager manager = new BotManager(settings);
        Map<String, Object> status = manager.status();
        String json = MAPPER.writeValueAsString(status);

        assertEquals(true, status.get("enabled"));
        assertFalse(json.contains("super-secret-value"), "status 不应泄露 secret: " + json);
        assertFalse(json.contains("super-token-value"), "status 不应泄露 token: " + json);
        assertFalse(json.contains("hook-secret-path"), "status 不应泄露 webhookUrl: " + json);

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> channels = (List<Map<String, Object>>) status.get("channels");
        assertEquals(2, channels.size());
        Map<String, Object> f = channels.get(0);
        assertEquals("feishu-main", f.get("name"));
        assertEquals("feishu", f.get("type"));
        assertEquals(true, f.get("enabled"));
        assertEquals("proj-default", f.get("project"));
        assertEquals(true, f.get("webhookConfigured"));
        assertEquals(true, f.get("tokenConfigured"));
        assertEquals(true, f.get("secretConfigured"));
        assertEquals(List.of("ou_1"), f.get("allowFrom"));
        assertFalse(f.containsKey("webhookUrl"));
        assertFalse(f.containsKey("secret"));
        assertFalse(f.containsKey("token"));

        Map<String, Object> o = channels.get(1);
        assertEquals("proj-explicit", o.get("project"));
        assertEquals(false, o.get("enabled"));
        assertEquals(false, o.get("webhookConfigured"));
        assertEquals(false, o.get("tokenConfigured"));
        assertEquals(false, o.get("secretConfigured"));
        // 契约要求 status 输出 apiUrl（OneBot API 地址，非敏感凭证）
        assertEquals(base + "/onebot-api-path", o.get("apiUrl"));
    }

    // ── 入站解析 ──────────────────────────────────────────────────────

    @Test
    void 统一格式入站解析并trim() throws Exception {
        BotManager manager = new BotManager(settingsWith(channel("c1", "generic", false)));
        Inbound in = manager.parseInbound("c1",
                "{\"text\":\"  hello bot  \",\"user\":\" u1 \",\"conversation\":\" group:123 \"}");
        assertEquals("hello bot", in.text());
        assertEquals("u1", in.user());
        assertEquals("group:123", in.conversation());
        assertFalse(in.isUrlVerification());
    }

    @Test
    void 飞书url_verification与事件解析() throws Exception {
        BotManager manager = new BotManager(settingsWith(channel("feishu-main", "feishu", true)));
        Inbound verify = manager.parseInbound("feishu-main",
                "{\"type\":\"url_verification\",\"challenge\":\"abc123\"}");
        assertTrue(verify.isUrlVerification());
        assertEquals("abc123", verify.challenge());

        String event = "{\"schema\":\"2.0\",\"header\":{\"event_type\":\"im.message.receive_v1\"},"
                + "\"event\":{\"sender\":{\"sender_id\":{\"open_id\":\"ou_abc\",\"user_id\":\"u_abc\"}},"
                + "\"message\":{\"chat_id\":\"oc_chat\",\"message_type\":\"text\","
                + "\"content\":\"{\\\"text\\\":\\\" 你好 MewCode \\\"}\"}}}";
        Inbound in = manager.parseInbound("feishu-main", event);
        assertEquals("你好 MewCode", in.text());
        assertEquals("ou_abc", in.user());
        assertEquals("oc_chat", in.conversation());
    }

    @Test
    void 空文本与非法请求报错() throws Exception {
        BotManager manager = new BotManager(settingsWith(channel("c1", "generic", false)));

        var empty = assertThrows(BotException.class,
                () -> manager.parseInbound("c1", "{\"text\":\"   \",\"user\":\"u1\"}"));
        assertEquals("empty_message", empty.code());

        var missing = assertThrows(BotException.class,
                () -> manager.parseInbound("c1", "{\"user\":\"u1\"}"));
        assertEquals("invalid_request", missing.code());

        var badJson = assertThrows(BotException.class,
                () -> manager.parseInbound("c1", "not-json"));
        assertEquals("invalid_request", badJson.code());

        var unknown = assertThrows(BotException.class,
                () -> manager.parseInbound("nope", "{\"text\":\"hi\"}"));
        assertEquals("channel_not_found", unknown.code());
    }

    @Test
    void allow_from白名单校验() throws Exception {
        BotChannel ch = channel("c1", "generic", false);
        ch.setAllowFrom(List.of("ou_allowed"));
        BotManager manager = new BotManager(settingsWith(ch));

        BotException denied = assertThrows(BotException.class,
                () -> manager.parseInbound("c1", "{\"text\":\"hi\",\"user\":\"ou_other\"}"));
        assertEquals("sender_not_allowed", denied.code());

        Inbound ok = manager.parseInbound("c1", "{\"text\":\"hi\",\"user\":\"ou_allowed\"}");
        assertEquals("hi", ok.text());
    }

    // ── 出站 payload ──────────────────────────────────────────────────

    @Test
    void 飞书出站带签名且payload正确() throws Exception {
        BotChannel ch = channel("feishu-main", "feishu", true);
        ch.setWebhookUrl(base + "/feishu");
        ch.setSecret("my-secret");
        BotManager manager = new BotManager(settingsWith(ch));

        Inbound in = Inbound.message("hi", "ou_1", "oc_1");
        manager.sendOutbound("feishu-main", in, "你好飞书");

        assertEquals(1, captured.size());
        assertEquals("/feishu", captured.get(0).path());
        Map<?, ?> body = MAPPER.readValue(captured.get(0).body(), Map.class);
        assertEquals("text", body.get("msg_type"));
        Map<?, ?> content = MAPPER.readValue((String) body.get("content"), Map.class);
        assertEquals("你好飞书", content.get("text"));
        String ts = String.valueOf(body.get("timestamp"));
        assertTrue(ts.matches("\\d{10,}"), "timestamp 应为秒级: " + ts);
        assertEquals(expectedFeishuSign(ts, "my-secret"), body.get("sign"));
    }

    @Test
    void 飞书无secret时不带签名_lark同构() throws Exception {
        BotChannel lark = channel("lark-main", "lark", true);
        lark.setWebhookUrl(base + "/lark");
        BotManager manager = new BotManager(settingsWith(lark));

        manager.sendOutbound("lark-main", Inbound.message("hi", "u", "c"), "hello");

        Map<?, ?> body = MAPPER.readValue(captured.get(0).body(), Map.class);
        assertEquals("text", body.get("msg_type"));
        assertFalse(body.containsKey("sign"));
        assertFalse(body.containsKey("timestamp"));
    }

    @Test
    void 企微出站markdown_payload正确() throws Exception {
        BotChannel ch = channel("wecom-main", "wecom", true);
        ch.setWebhookUrl(base + "/wecom");
        BotManager manager = new BotManager(settingsWith(ch));

        manager.sendOutbound("wecom-main", Inbound.message("hi", "u", "c"), "**结果**");

        Map<?, ?> body = MAPPER.readValue(captured.get(0).body(), Map.class);
        assertEquals("markdown", body.get("msgtype"));
        assertEquals("**结果**", ((Map<?, ?>) body.get("markdown")).get("content"));
    }

    @Test
    void onebot群聊与私聊出站payload正确() throws Exception {
        BotChannel ch = channel("onebot-main", "onebot", true);
        ch.setApiUrl(base + "/onebot");
        BotManager manager = new BotManager(settingsWith(ch));

        manager.sendOutbound("onebot-main", Inbound.message("hi", "10001", "group:123"), "群消息");
        manager.sendOutbound("onebot-main", Inbound.message("hi", "10001", "private:456"), "私聊消息");
        manager.sendOutbound("onebot-main", Inbound.message("hi", "789", "789"), "纯数字会话");

        assertEquals(3, captured.size());
        Map<?, ?> group = MAPPER.readValue(captured.get(0).body(), Map.class);
        assertEquals("send_group_msg", group.get("action"));
        Map<?, ?> gp = (Map<?, ?>) group.get("params");
        assertEquals(123L, ((Number) gp.get("group_id")).longValue());
        assertEquals("群消息", gp.get("message"));
        assertNotNull(group.get("echo"));

        Map<?, ?> priv = MAPPER.readValue(captured.get(1).body(), Map.class);
        assertEquals("send_private_msg", priv.get("action"));
        assertEquals(456L, ((Number) ((Map<?, ?>) priv.get("params")).get("user_id")).longValue());
        assertEquals("私聊消息", ((Map<?, ?>) priv.get("params")).get("message"));

        Map<?, ?> plain = MAPPER.readValue(captured.get(2).body(), Map.class);
        assertEquals("send_private_msg", plain.get("action"));
        assertEquals(789L, ((Number) ((Map<?, ?>) plain.get("params")).get("user_id")).longValue());
    }

    @Test
    void generic出站payload正确() throws Exception {
        BotChannel ch = channel("generic-main", "generic", true);
        ch.setWebhookUrl(base + "/generic");
        BotManager manager = new BotManager(settingsWith(ch));

        manager.sendOutbound("generic-main", Inbound.message("hi", "u1", "conv1"), "通用文本");

        Map<?, ?> body = MAPPER.readValue(captured.get(0).body(), Map.class);
        assertEquals("通用文本", body.get("text"));
        assertEquals("generic-main", body.get("channel"));
        assertEquals("u1", body.get("user"));
        assertEquals("conv1", body.get("conversation"));
    }

    @Test
    void test发送固定测试文本() throws Exception {
        BotChannel ch = channel("feishu-main", "feishu", true);
        ch.setWebhookUrl(base + "/test");
        BotManager manager = new BotManager(settingsWith(ch));

        manager.test("feishu-main");

        assertEquals(1, captured.size());
        Map<?, ?> body = MAPPER.readValue(captured.get(0).body(), Map.class);
        Map<?, ?> content = MAPPER.readValue((String) body.get("content"), Map.class);
        assertEquals(BotManager.TEST_TEXT, content.get("text"));
        assertTrue(BotManager.TEST_TEXT.contains("连通性测试"));
    }

    @Test
    void 非2xx抛send_failed() throws Exception {
        BotChannel ch = channel("generic-main", "generic", true);
        ch.setWebhookUrl(base + "/fail");
        BotManager manager = new BotManager(settingsWith(ch));

        BotException e = assertThrows(BotException.class,
                () -> manager.sendOutbound("generic-main", Inbound.message("hi", "u", "c"), "x"));
        assertEquals("send_failed", e.code());
        assertEquals(502, e.httpStatus());
        assertTrue(e.getMessage().contains("HTTP 500"), e.getMessage());
    }

    @Test
    void 未知渠道发送报channel_not_found() {
        BotManager manager = new BotManager(settingsWith(channel("c1", "generic", false)));
        BotException e = assertThrows(BotException.class,
                () -> manager.sendOutbound("missing", Inbound.message("hi", "u", "c"), "x"));
        assertEquals("channel_not_found", e.code());
        assertEquals(404, e.httpStatus());
    }

    // ── helpers ──────────────────────────────────────────────────────

    private static BotSettings settingsWith(BotChannel... channels) {
        BotSettings s = new BotSettings();
        s.setEnabled(true);
        s.setChannels(new ArrayList<>(List.of(channels)));
        return s;
    }

    private static BotChannel channel(String name, String type, boolean enabled) {
        BotChannel c = new BotChannel();
        c.setName(name);
        c.setType(type);
        c.setEnabled(enabled);
        return c;
    }

    private static String expectedFeishuSign(String timestamp, String secret) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec((timestamp + "\n" + secret).getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        return Base64.getEncoder().encodeToString(mac.doFinal(new byte[0]));
    }
}
