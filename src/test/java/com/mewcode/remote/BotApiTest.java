package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.bot.BotManager;
import com.mewcode.config.AppConfig;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.ProviderConfig;
import com.mewcode.permission.PermissionMode;
import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;
import com.mewcode.tui.dialog.AskUserDialog;
import com.sun.net.httpserver.HttpServer;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 机器人 HTTP 接口端到端：GET /bots（脱敏）、POST /bots/test、POST /bots/events/{name} 鉴权与错误码，
 * 以及 events 异步驱动真实 Agent 回合后把回复发到 mock webhook 的完整链路。
 */
class BotApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    @TempDir
    Path tempDir;

    private String previousUserDir;
    private String previousUserHome;
    private Path homeDir;
    private Path workDir;

    private HttpServer llmServer;
    private HttpServer webhookServer;
    private final List<Captured> webhookCalls = new CopyOnWriteArrayList<>();
    private final CountDownLatch llmGate = new CountDownLatch(1);
    private final AtomicInteger llmCalls = new AtomicInteger();
    private final List<String> llmRequests = new CopyOnWriteArrayList<>();

    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;

    private record Captured(String path, String body) {
    }

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        previousUserHome = System.getProperty("user.home");
        homeDir = tempDir.resolve("home");
        workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir);
        Files.createDirectories(workDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty("user.dir", workDir.toString());

        startFakeLlm();
        startMockWebhook();

        String configYaml = """
                providers:
                  - name: 'Fake'
                    protocol: openai-compat
                    base_url: 'http://127.0.0.1:%d'
                    api_key: 'test-key'
                    model: 'test-model'
                    context_window: 8192
                    max_output_tokens: 512
                permission_mode: default
                bots:
                  enabled: true
                  default_project: proj-default
                  channels:
                    - name: feishu-main
                      type: feishu
                      enabled: true
                      webhook_url: 'http://127.0.0.1:%d/feishu'
                      token: 'bot-token'
                    - name: feishu-disabled
                      type: feishu
                      enabled: false
                      webhook_url: 'http://127.0.0.1:%d/disabled'
                      token: 'disabled-token'
                    - name: wecom-restricted
                      type: wecom
                      enabled: true
                      webhook_url: 'http://127.0.0.1:%d/wecom'
                      token: 'wecom-token'
                      allow_from: [ou_allowed]
                """.formatted(llmPort(), webhookPort(), webhookPort(), webhookPort());

        Path configFile = homeDir.resolve(".mewcode").resolve("config.yaml");
        Files.createDirectories(configFile.getParent());
        Files.writeString(configFile, configYaml);
        AppConfig cfg = ConfigLoader.load(configFile.toString());

        ProviderConfig p = new ProviderConfig();
        p.setName("Fake");
        p.setProtocol("openai-compat");
        p.setBaseUrl("http://127.0.0.1:" + llmPort());
        p.setModel("test-model");
        p.setApiKey("test-key");
        p.setContextWindow(8192);
        p.setMaxOutputTokens(512);

        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1",
                false, false, null, PermissionMode.DEFAULT, true);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        server.setBotManager(new BotManager(cfg.getBots()));
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    @AfterEach
    void tearDown() {
        try {
            if (app != null) app.stop();
        } finally {
            try {
                if (llmServer != null) llmServer.stop(0);
            } finally {
                try {
                    if (webhookServer != null) webhookServer.stop(0);
                } finally {
                    System.setProperty("user.dir", previousUserDir);
                    System.setProperty("user.home", previousUserHome);
                }
            }
        }
    }

    private int llmPort() {
        return llmServer.getAddress().getPort();
    }

    private int webhookPort() {
        return webhookServer.getAddress().getPort();
    }

    private void startFakeLlm() throws Exception {
        llmServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        llmServer.setExecutor(Executors.newCachedThreadPool());
        llmServer.createContext("/chat/completions", exchange -> {
            llmCalls.incrementAndGet();
            llmRequests.add(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            try {
                llmGate.await(10, TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            String sse = """
                    data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"content":"来自机器人的"},"finish_reason":null}]}

                    data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"test-model","choices":[{"index":0,"delta":{"content":"回复"},"finish_reason":"stop"}]}

                    data: [DONE]

                    """;
            byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            try (OutputStream os = exchange.getResponseBody()) {
                os.write(bytes);
                os.flush();
            }
            exchange.close();
        });
        llmServer.start();
    }

    private void startMockWebhook() throws Exception {
        webhookCalls.clear();
        webhookServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        webhookServer.setExecutor(Executors.newCachedThreadPool());
        webhookServer.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            webhookCalls.add(new Captured(path, body));
            byte[] resp = "{\"code\":0,\"msg\":\"ok\"}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, resp.length);
            exchange.getResponseBody().write(resp);
            exchange.close();
        });
        webhookServer.start();
    }

    // ── helpers ──────────────────────────────────────────────────────

    private HttpResponse<String> request(String method, String path, String body, boolean withBearer) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20));
        if (withBearer) builder.header("Authorization", "Bearer " + token);
        if (body != null) builder.header("Content-Type", "application/json");
        builder.method(method, body == null
                ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8));
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> postEvent(String channel, String tokenValue, String body, boolean inHeader)
            throws Exception {
        String path = "/bots/events/" + channel + (tokenValue != null && !inHeader ? "?token=" + tokenValue : "");
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20))
                .header("Content-Type", "application/json");
        if (tokenValue != null && inHeader) builder.header("X-Bot-Token", tokenValue);
        builder.POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8));
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private static Map<String, Object> json(String body) throws Exception {
        return JSON.readValue(body, new TypeReference<>() {
        });
    }

    private Captured awaitWebhook(java.util.function.Predicate<Captured> predicate, long timeoutMs)
            throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            for (Captured c : webhookCalls) {
                if (predicate.test(c)) return c;
            }
            Thread.sleep(50);
        }
        throw new AssertionError("等待 mock webhook 调用超时，已收到: " + webhookCalls);
    }

    private static String feishuText(Captured call) throws Exception {
        Map<?, ?> body = JSON.readValue(call.body(), Map.class);
        Map<?, ?> content = JSON.readValue((String) body.get("content"), Map.class);
        return String.valueOf(content.get("text"));
    }

    // ── GET /bots ────────────────────────────────────────────────────

    @Test
    void getBots需要桌面端鉴权且状态脱敏() throws Exception {
        HttpResponse<String> unauth = request("GET", "/bots", null, false);
        assertEquals(401, unauth.statusCode(), unauth.body());

        HttpResponse<String> resp = request("GET", "/bots", null, true);
        assertEquals(200, resp.statusCode(), resp.body());
        Map<String, Object> body = json(resp.body());
        assertEquals(true, body.get("ok"));
        assertEquals(true, body.get("enabled"));
        assertFalse(resp.body().contains("bot-token"), "不应泄露 channel token: " + resp.body());
        assertFalse(resp.body().contains("/feishu"), "不应泄露 webhookUrl: " + resp.body());
        assertFalse(resp.body().contains("wecom-token"), "不应泄露 channel token: " + resp.body());

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> channels = (List<Map<String, Object>>) body.get("channels");
        assertEquals(3, channels.size());
        Map<String, Object> feishu = channels.get(0);
        assertEquals("feishu-main", feishu.get("name"));
        assertEquals("feishu", feishu.get("type"));
        assertEquals(true, feishu.get("enabled"));
        assertEquals("proj-default", feishu.get("project"));
        assertEquals(true, feishu.get("webhookConfigured"));
        assertEquals(true, feishu.get("tokenConfigured"));
        assertEquals(false, feishu.get("secretConfigured"));
        assertFalse(feishu.containsKey("webhookUrl"));
        assertFalse(feishu.containsKey("token"));
        assertEquals("feishu-disabled", channels.get(1).get("name"));
        assertEquals(false, channels.get(1).get("enabled"));
    }

    @Test
    void 未注入BotManager时bots接口降级() throws Exception {
        server.setBotManager(null);
        try {
            HttpResponse<String> status = request("GET", "/bots", null, true);
            assertEquals(200, status.statusCode(), status.body());
            Map<String, Object> body = json(status.body());
            assertEquals(true, body.get("ok"));
            assertEquals(false, body.get("enabled"));
            assertEquals(List.of(), body.get("channels"));

            HttpResponse<String> test = request("POST", "/bots/test", "{\"name\":\"feishu-main\"}", true);
            assertEquals(403, test.statusCode(), test.body());
            assertEquals("bots_disabled", json(test.body()).get("error"));

            HttpResponse<String> event = postEvent("feishu-main", "bot-token", "{\"text\":\"hi\"}", true);
            assertEquals(403, event.statusCode(), event.body());
            assertEquals("bots_disabled", json(event.body()).get("error"));
        } finally {
            // 该测试用例结束后 @AfterEach 会停掉 server；无需恢复 manager
        }
    }

    // ── POST /bots/test ──────────────────────────────────────────────

    @Test
    void postBotsTest发送连通性测试文本() throws Exception {
        HttpResponse<String> missing = request("POST", "/bots/test", "{}", true);
        assertEquals(400, missing.statusCode(), missing.body());
        assertEquals("invalid_request", json(missing.body()).get("error"));

        HttpResponse<String> unknown = request("POST", "/bots/test", "{\"name\":\"nope\"}", true);
        assertEquals(404, unknown.statusCode(), unknown.body());
        assertEquals("channel_not_found", json(unknown.body()).get("error"));

        HttpResponse<String> resp = request("POST", "/bots/test", "{\"name\":\"feishu-main\"}", true);
        assertEquals(200, resp.statusCode(), resp.body());
        Map<String, Object> body = json(resp.body());
        assertEquals(true, body.get("ok"));
        assertEquals(true, body.get("sent"));

        Captured call = awaitWebhook(c -> c.path().equals("/feishu"), 5000);
        assertEquals(BotManager.TEST_TEXT, feishuText(call));
    }

    // ── POST /bots/events/{name} 鉴权与校验 ───────────────────────────

    @Test
    void events鉴权与渠道校验错误码() throws Exception {
        String hi = "{\"text\":\"hi\",\"user\":\"ou_1\",\"conversation\":\"oc_1\"}";

        // 缺 token / 错 token → 401 invalid_token（fail-closed）
        HttpResponse<String> noToken = postEvent("feishu-main", null, hi, true);
        assertEquals(401, noToken.statusCode(), noToken.body());
        assertEquals("invalid_token", json(noToken.body()).get("error"));

        HttpResponse<String> badToken = postEvent("feishu-main", "wrong-token", hi, true);
        assertEquals(401, badToken.statusCode(), badToken.body());
        assertEquals("invalid_token", json(badToken.body()).get("error"));

        // 未知渠道 → 404 channel_not_found
        HttpResponse<String> unknown = postEvent("nope", "bot-token", hi, true);
        assertEquals(404, unknown.statusCode(), unknown.body());
        assertEquals("channel_not_found", json(unknown.body()).get("error"));

        // 渠道未启用 → 403 channel_disabled
        HttpResponse<String> disabled = postEvent("feishu-disabled", "disabled-token", hi, true);
        assertEquals(403, disabled.statusCode(), disabled.body());
        assertEquals("channel_disabled", json(disabled.body()).get("error"));

        // 空文本 → 400 empty_message
        HttpResponse<String> empty = postEvent("feishu-main", "bot-token",
                "{\"text\":\"   \",\"user\":\"ou_1\"}", true);
        assertEquals(400, empty.statusCode(), empty.body());
        assertEquals("empty_message", json(empty.body()).get("error"));

        // allow_from 拒绝 → 403 sender_not_allowed
        HttpResponse<String> denied = postEvent("wecom-restricted", "wecom-token",
                "{\"text\":\"hi\",\"user\":\"ou_other\"}", true);
        assertEquals(403, denied.statusCode(), denied.body());
        assertEquals("sender_not_allowed", json(denied.body()).get("error"));

        // 飞书 url_verification 直接 200 返回 challenge（query token 形式也支持）
        HttpResponse<String> verify = postEvent("feishu-main", "bot-token",
                "{\"type\":\"url_verification\",\"challenge\":\"chal-xyz\"}", false);
        assertEquals(200, verify.statusCode(), verify.body());
        assertEquals("chal-xyz", json(verify.body()).get("challenge"));
    }

    @Test
    void bots总开关关闭时events返回bots_disabled() throws Exception {
        var settings = new com.mewcode.bot.BotSettings();
        settings.setEnabled(false);
        var ch = new com.mewcode.bot.BotChannel();
        ch.setName("feishu-main");
        ch.setType("feishu");
        ch.setEnabled(true);
        ch.setWebhookUrl("http://127.0.0.1:" + webhookPort() + "/feishu");
        ch.setToken("bot-token");
        settings.setChannels(new java.util.ArrayList<>(List.of(ch)));
        BotManager original = new BotManager(settings);
        // 用反射读取当前 manager 以便恢复
        var field = RemoteServer.class.getDeclaredField("botManager");
        field.setAccessible(true);
        Object previous = field.get(server);
        try {
            field.set(server, original);
            HttpResponse<String> ev = postEvent("feishu-main", "bot-token",
                    "{\"text\":\"hi\",\"user\":\"ou_1\"}", true);
            assertEquals(403, ev.statusCode(), ev.body());
            assertEquals("bots_disabled", json(ev.body()).get("error"));

            HttpResponse<String> status = request("GET", "/bots", null, true);
            assertEquals(false, json(status.body()).get("enabled"));
        } finally {
            field.set(server, previous);
        }
    }

    // ── 端到端：events → Agent 回合 → webhook 回复 ────────────────────

    @Test
    void events异步接受并驱动Agent回合回复到webhook() throws Exception {
        llmGate.countDown();
        int beforeCalls = llmCalls.get();
        HttpResponse<String> resp = postEvent("feishu-main", "bot-token",
                "{\"text\":\"  你好  \",\"user\":\"ou_1\",\"conversation\":\"oc_1\"}", true);
        assertEquals(202, resp.statusCode(), resp.body());
        Map<String, Object> accepted = json(resp.body());
        assertEquals(true, accepted.get("ok"));
        assertEquals(true, accepted.get("accepted"));

        Captured call = awaitWebhook(c -> c.path().equals("/feishu") && c.body().contains("来自机器人"), 20000);
        assertEquals("来自机器人的回复", feishuText(call));
        assertTrue(llmCalls.get() > beforeCalls, "应真实调用一次 mock LLM");
        // 回合结束后 streaming 应回收，允许下一条机器人消息
        long deadline = System.currentTimeMillis() + 5000;
        while (server.isStreamingForTest() && System.currentTimeMillis() < deadline) {
            Thread.sleep(50);
        }
        assertFalse(server.isStreamingForTest(), "loop_complete 后不应仍处于 streaming");
    }

    @Test
    void streaming中再次events回复稍后再试且不排队() throws Exception {
        // 第一条消息让 mock LLM 卡在 gate 上，保证 streaming 持续
        HttpResponse<String> first = postEvent("feishu-main", "bot-token",
                "{\"text\":\"第一条\",\"user\":\"ou_1\",\"conversation\":\"oc_1\"}", true);
        assertEquals(202, first.statusCode(), first.body());

        long deadline = System.currentTimeMillis() + 5000;
        while (!server.isStreamingForTest() && System.currentTimeMillis() < deadline) {
            Thread.sleep(20);
        }
        assertTrue(server.isStreamingForTest(), "第一条消息应已进入 streaming");

        HttpResponse<String> second = postEvent("feishu-main", "bot-token",
                "{\"text\":\"第二条\",\"user\":\"ou_2\",\"conversation\":\"oc_2\"}", true);
        assertEquals(202, second.statusCode(), second.body());

        Captured busy = awaitWebhook(c -> c.body().contains("当前有任务正在执行，请稍后再试"), 5000);
        assertEquals("/feishu", busy.path());

        // 放行第一条的 LLM 响应，最终回复应回到原始会话
        llmGate.countDown();
        Captured reply = awaitWebhook(c -> c.body().contains("来自机器人的回复"), 20000);
        assertEquals("来自机器人的回复", feishuText(reply));

        // 不应把第二条消息也执行成新回合：第二条消息的文本不能进入任何 LLM 请求
        Thread.sleep(500);
        assertFalse(llmRequests.stream().anyMatch(r -> r.contains("第二条")),
                "第二条消息只应收到“稍后再试”，不应启动新回合；实际 LLM 请求: " + llmRequests);
    }

    // ── 机器人回合：交互类事件的自动结算 ─────────────────────────────

    /** 发一条 events 消息并等待 Agent 真正发起 LLM 请求（此时 streaming=true 且 BotTurn 已登记）。 */
    private void awaitBotTurnEnteredLlm() throws Exception {
        HttpResponse<String> accepted = postEvent("feishu-main", "bot-token",
                "{\"text\":\"需要桌面端交互的任务\",\"user\":\"ou_1\",\"conversation\":\"oc_1\"}", true);
        assertEquals(202, accepted.statusCode(), accepted.body());
        long deadline = System.currentTimeMillis() + 5000;
        while (llmCalls.get() == 0 && System.currentTimeMillis() < deadline) {
            Thread.sleep(20);
        }
        assertTrue(llmCalls.get() >= 1, "Agent 应已发起 mock LLM 请求，当前 llmCalls=" + llmCalls.get());
    }

    @Test
    void 机器人回合自动拒绝权限请求并附加提示() throws Exception {
        awaitBotTurnEnteredLlm();

        CompletableFuture<PermissionReply> future = new CompletableFuture<>();
        server.beginPermission("Bash", "echo hi", "Bash(echo hi)", future);
        PermissionReply reply = future.get(3, TimeUnit.SECONDS);
        assertEquals(PermissionResponse.DENY, reply.response(), "机器人模式应自动拒绝审批请求");

        llmGate.countDown();
        Captured sent = awaitWebhook(c -> c.path().equals("/feishu")
                && c.body().contains("来自机器人的回复"), 20000);
        String text = feishuText(sent);
        assertTrue(text.contains("来自机器人的回复"), text);
        assertTrue(text.contains("机器人模式暂不支持交互审批，请在桌面端操作"),
                "回复末尾应附加自动拒绝提示: " + text);
    }

    @Test
    void 机器人回合自动跳过追问并附加提示() throws Exception {
        awaitBotTurnEnteredLlm();

        CompletableFuture<Map<String, String>> future = new CompletableFuture<>();
        server.beginAskUser(List.of(new AskUserDialog.Question("要继续吗？", "确认", List.of(), false)), future);
        Map<String, String> answers = future.get(3, TimeUnit.SECONDS);
        assertTrue(answers.isEmpty(), "机器人模式应以空答案跳过追问，实际: " + answers);

        llmGate.countDown();
        Captured sent = awaitWebhook(c -> c.path().equals("/feishu")
                && c.body().contains("来自机器人的回复"), 20000);
        String text = feishuText(sent);
        assertTrue(text.contains("来自机器人的回复"), text);
        assertTrue(text.contains("机器人模式暂不支持交互追问，已自动跳过，请在桌面端操作"),
                "回复末尾应附加自动跳过提示: " + text);
    }
}
