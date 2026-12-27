package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.ProviderConfig;
import com.mewcode.llm.LlmClient;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.permission.PermissionMode;
import com.mewcode.remote.protocol.SessionHubs;
import com.mewcode.session.SessionManager;
import com.mewcode.subagent.AgentTool;
import com.mewcode.tool.ToolRegistry;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.WebSocket;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 运行时 HTTP API 集成测试：
 * <ul>
 *   <li>{@code POST /permission/mode}：审批模式切换与事件、计划模式退出（含计划中忙时 409）；</li>
 *   <li>{@code POST /model}：模型热切换（保留会话/上下文）、未知模型/忙时/非法请求；</li>
 *   <li>{@code connected} 与 {@code GET /config/current} 的模型/审批模式字段；</li>
 *   <li>{@code DELETE /sessions/{id}} 删除当前会话后回落到另一个未归档会话，或重置为新会话。</li>
 * </ul>
 *
 * <p>沿用 {@code ConfigReloadTest} 的夹具：临时 {@code user.home}/{@code user.dir} + 真实
 * Javalin 端口 + {@code startWithAgent} 反射初始化 Agent。
 */
class FeatureApiTest {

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
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;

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
    }

    @AfterEach
    void tearDown() {
        try {
            if (app != null) app.stop();
        } finally {
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
        }
    }

    // ── 测试夹具 ────────────────────────────────────────────────────────

    private static ProviderConfig provider(String name, String protocol, String baseUrl,
                                           String model, String apiKey,
                                           int contextWindow, int maxOutputTokens) {
        ProviderConfig p = new ProviderConfig();
        p.setName(name);
        p.setProtocol(protocol);
        p.setBaseUrl(baseUrl);
        p.setModel(model);
        p.setApiKey(apiKey);
        p.setContextWindow(contextWindow);
        p.setMaxOutputTokens(maxOutputTokens);
        return p;
    }

    private static ProviderConfig providerWithModels(String... models) {
        ProviderConfig p = provider("Acme", "openai", "http://127.0.0.1:9/v1", models[0], "test-key", 4096, 512);
        p.setModels(List.of(models));
        return p;
    }

    private static String yaml(ProviderConfig... providers) {
        StringBuilder sb = new StringBuilder("providers:\n");
        for (ProviderConfig p : providers) {
            sb.append("  - name: '").append(p.getName()).append("'\n");
            sb.append("    protocol: ").append(p.getProtocol()).append('\n');
            sb.append("    base_url: '").append(p.getBaseUrl()).append("'\n");
            sb.append("    api_key: '").append(p.getApiKey()).append("'\n");
            sb.append("    model: '").append(p.getModel()).append("'\n");
            if (p.getContextWindow() > 0) {
                sb.append("    context_window: ").append(p.getContextWindow()).append('\n');
            }
            if (p.getMaxOutputTokens() > 0) {
                sb.append("    max_output_tokens: ").append(p.getMaxOutputTokens()).append('\n');
            }
        }
        sb.append("permission_mode: default\n");
        return sb.toString();
    }

    private Path homeConfigFile() {
        return homeDir.resolve(".mewcode").resolve("config.yaml");
    }

    private void writeHomeConfig(String content) throws Exception {
        Path file = homeConfigFile();
        Files.createDirectories(file.getParent());
        Files.writeString(file, content);
    }

    /** 完整启动：先初始化 Agent/registry/会话等，再启动 HTTP 层。 */
    private void startWithAgent(ProviderConfig... providers) throws Exception {
        writeHomeConfig(yaml(providers));
        startWithAgentUsing(PermissionMode.DEFAULT, null, providers);
    }

    private void startWithAgentUsing(PermissionMode initialMode, String configPath,
                                     ProviderConfig... providers) throws Exception {
        server = new RemoteServer(List.of(providers), List.of(), List.of(),
                "127.0.0.1", false, false, configPath, initialMode);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    private HttpResponse<String> request(String method, String path, String body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(15))
                .header("Authorization", "Bearer " + token);
        if (body == null) {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            builder.header("Content-Type", "application/json");
            builder.method(method, HttpRequest.BodyPublishers.ofString(body));
        }
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> requestNoAuth(String method, String path) throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(15))
                .method(method, HttpRequest.BodyPublishers.noBody())
                .build();
        return HTTP.send(request, HttpResponse.BodyHandlers.ofString());
    }

    private Map<String, Object> json(HttpResponse<String> response) throws Exception {
        return JSON.readValue(response.body(), new TypeReference<>() {
        });
    }

    private Map<String, Object> current() throws Exception {
        HttpResponse<String> response = request("GET", "/config/current", null);
        assertEquals(200, response.statusCode(), response.body());
        return json(response);
    }

    /** 新建会话（resetSession），返回新 sessionId。 */
    private String newSession() throws Exception {
        HttpResponse<String> created = request("POST", "/sessions", "{}");
        assertEquals(200, created.statusCode(), created.body());
        String sid = (String) json(created).get("sessionId");
        assertNotNull(sid);
        return sid;
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> eventsOf(String sid) throws Exception {
        HttpResponse<String> response = request("GET", "/sessions/" + sid + "/messages", null);
        assertEquals(200, response.statusCode(), response.body());
        return (List<Map<String, Object>>) json(response).get("events");
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> dataOf(Map<String, Object> frame) {
        return (Map<String, Object>) frame.get("data");
    }

    private static List<Map<String, Object>> framesOf(List<Map<String, Object>> events, String type) {
        return events.stream().filter(e -> type.equals(e.get("type"))).toList();
    }

    private Map<String, Object> lastEvent(String sid, String type) throws Exception {
        List<Map<String, Object>> frames = eventsOf(sid);
        for (int i = frames.size() - 1; i >= 0; i--) {
            if (type.equals(frames.get(i).get("type"))) return frames.get(i);
        }
        return null;
    }

    private static int indexOfEvent(List<Map<String, Object>> frames, String type, String key, String value) {
        for (int i = 0; i < frames.size(); i++) {
            Map<String, Object> f = frames.get(i);
            if (type.equals(f.get("type")) && value.equals(dataOf(f).get(key))) return i;
        }
        return -1;
    }

    private PermissionMode checkerMode() throws Exception {
        PermissionChecker checker = (PermissionChecker) field(server, "permChecker");
        assertNotNull(checker);
        return checker.getMode();
    }

    /** 打开一条 WS 连接（令牌走 query），用于发送 /plan 这类内建斜杠命令。 */
    private WebSocket openWs() throws Exception {
        String wsUrl = baseUrl.replaceFirst("^http", "ws") + "/ws?token=" + token;
        return HTTP.newWebSocketBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .buildAsync(URI.create(wsUrl), new WebSocket.Listener() {
                    @Override
                    public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
                        webSocket.request(1);
                        return null;
                    }
                }).get(5, TimeUnit.SECONDS);
    }

    private static void closeWs(WebSocket ws) {
        if (ws == null) return;
        try {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(2, TimeUnit.SECONDS);
        } catch (Exception ignored) {
            ws.abort();
        }
    }

    private boolean hasFrame(String sid, String type, String key, String value) throws Exception {
        return indexOfEvent(eventsOf(sid), type, key, value) >= 0;
    }

    // ── 反射读取内部状态（仅测试用；不污染生产 API） ─────────────────────

    private static Object field(Object target, String name) throws Exception {
        Field f = target.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.get(target);
    }

    private static int intField(Object target, String name) throws Exception {
        return ((Number) field(target, name)).intValue();
    }

    // ── connected / config/current 字段 ─────────────────────────────────

    @Test
    void connectedAndConfigCurrentExposeModelAndPermissionFields() throws Exception {
        startWithAgent(providerWithModels("m1", "m2"));
        String sid = newSession();

        Map<String, Object> connected = dataOf(lastEvent(sid, "connected"));
        assertEquals(sid, connected.get("session"));
        assertEquals(workDir.toString(), connected.get("cwd"));
        assertEquals("m1", connected.get("model"));
        assertEquals("Acme", connected.get("provider"));
        assertEquals(List.of("m1", "m2"), connected.get("models"));
        assertEquals(4096, ((Number) connected.get("contextWindow")).intValue());
        assertEquals("default", connected.get("permissionMode"));
        assertEquals(false, connected.get("plan"));

        Map<String, Object> c = current();
        assertEquals(true, c.get("ok"));
        assertEquals("Acme", c.get("provider"));
        assertEquals("m1", c.get("model"));
        assertEquals("openai", c.get("protocol"));
        assertEquals(List.of("m1", "m2"), c.get("models"));
        assertEquals(4096, ((Number) c.get("contextWindow")).intValue());
        assertEquals("default", c.get("permissionMode"));
        assertEquals(false, c.get("plan"));
        assertEquals(sid, c.get("sessionId"));
    }

    // ── 审批模式 API ────────────────────────────────────────────────────

    @Test
    void startupRestoresPersistedPermissionModeFromConfig() throws Exception {
        // 配置解析：permission_mode 支持三种可选审批模式；plan/未知/空回退 DEFAULT。
        assertEquals(PermissionMode.ACCEPT_EDITS, PermissionMode.fromConfig("acceptEdits"));
        assertEquals(PermissionMode.BYPASS, PermissionMode.fromConfig("bypassPermissions"));
        assertEquals(PermissionMode.DEFAULT, PermissionMode.fromConfig("default"));
        assertEquals(PermissionMode.DEFAULT, PermissionMode.fromConfig("plan"));
        assertEquals(PermissionMode.DEFAULT, PermissionMode.fromConfig("nope"));
        assertEquals(PermissionMode.DEFAULT, PermissionMode.fromConfig("  "));
        assertEquals(PermissionMode.DEFAULT, PermissionMode.fromConfig(null));

        // 与真实启动路径一致：配置里的 permission_mode → ConfigLoader → fromConfig → RemoteServer。
        writeHomeConfig(yaml(providerWithModels("m1", "m2"))
                .replace("permission_mode: default", "permission_mode: acceptEdits"));
        var loaded = ConfigLoader.load(homeConfigFile().toString());
        assertEquals("acceptEdits", loaded.getPermissionMode());
        startWithAgentUsing(
                PermissionMode.fromConfig(loaded.getPermissionMode()),
                homeConfigFile().toString(),
                providerWithModels("m1", "m2"));
        String sid = newSession();

        // 启动后 checker 与对外状态、connected / config/current 都应是恢复的模式，而非 DEFAULT。
        assertEquals(PermissionMode.ACCEPT_EDITS, checkerMode());
        Map<String, Object> connected = dataOf(lastEvent(sid, "connected"));
        assertEquals("acceptEdits", connected.get("permissionMode"));
        assertEquals(false, connected.get("plan"));
        Map<String, Object> c = current();
        assertEquals("acceptEdits", c.get("permissionMode"));
        assertEquals(false, c.get("plan"));

        // 进入 /plan 后，对外 permissionMode 仍应是恢复的 acceptEdits（不暴露 plan），计划态由 plan 表达。
        WebSocket ws = openWs();
        try {
            ws.sendText("{\"type\":\"user_message\",\"data\":{\"content\":\"/plan\"}}", true)
                    .get(5, TimeUnit.SECONDS);
            long deadline = System.currentTimeMillis() + 5000;
            while (!hasFrame(sid, "mode", "mode", "plan") && System.currentTimeMillis() < deadline) {
                Thread.sleep(50);
            }
            assertTrue(hasFrame(sid, "mode", "mode", "plan"));
        } finally {
            closeWs(ws);
        }
        assertEquals(PermissionMode.PLAN, checkerMode());
        Map<String, Object> inPlan = current();
        assertEquals("acceptEdits", inPlan.get("permissionMode"));
        assertEquals(true, inPlan.get("plan"));
        // 退出计划并选 acceptEdits：恢复为可继续工作的审批模式。
        HttpResponse<String> back = request("POST", "/permission/mode", "{\"mode\":\"acceptEdits\"}");
        assertEquals(200, back.statusCode(), back.body());
        assertEquals(PermissionMode.ACCEPT_EDITS, checkerMode());
        Map<String, Object> after = current();
        assertEquals("acceptEdits", after.get("permissionMode"));
        assertEquals(false, after.get("plan"));
    }

    @Test
    void permissionModeSwitchesAndBroadcastsEvents() throws Exception {
        startWithAgent(providerWithModels("m1", "m2"));
        String sid = newSession();

        HttpResponse<String> accept = request("POST", "/permission/mode", "{\"mode\":\"acceptEdits\"}");
        assertEquals(200, accept.statusCode(), accept.body());
        Map<String, Object> acceptBody = json(accept);
        assertEquals(true, acceptBody.get("ok"));
        assertEquals("acceptEdits", acceptBody.get("mode"));
        assertEquals(false, acceptBody.get("plan"));
        assertEquals(PermissionMode.ACCEPT_EDITS, checkerMode());
        assertEquals("acceptEdits", current().get("permissionMode"));
        Map<String, Object> acceptEvent = dataOf(lastEvent(sid, "permission_mode"));
        assertEquals("acceptEdits", acceptEvent.get("mode"));

        HttpResponse<String> bypass = request("POST", "/permission/mode", "{\"mode\":\"bypassPermissions\"}");
        assertEquals(200, bypass.statusCode(), bypass.body());
        assertEquals("bypassPermissions", json(bypass).get("mode"));
        assertEquals(PermissionMode.BYPASS, checkerMode());
        assertEquals("bypassPermissions", current().get("permissionMode"));
        assertEquals("bypassPermissions", dataOf(lastEvent(sid, "permission_mode")).get("mode"));

        // 非计划模式下流式中也允许切换审批模式
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> back = request("POST", "/permission/mode", "{\"mode\":\"default\"}");
            assertEquals(200, back.statusCode(), back.body());
            assertEquals("default", json(back).get("mode"));
            assertEquals(PermissionMode.DEFAULT, checkerMode());
        } finally {
            server.setStreamingForTest(false);
        }
        assertEquals("default", dataOf(lastEvent(sid, "permission_mode")).get("mode"));
        assertEquals("default", current().get("permissionMode"));
        assertEquals(false, current().get("plan"));
    }

    @Test
    void permissionModeRejectsPlanInvalidAndBadJson() throws Exception {
        startWithAgent(providerWithModels("m1", "m2"));
        String sid = newSession();
        int before = eventsOf(sid).size();

        for (String body : List.of("{\"mode\":\"plan\"}", "{\"mode\":\"nope\"}", "{\"mode\":123}", "{}")) {
            HttpResponse<String> bad = request("POST", "/permission/mode", body);
            assertEquals(400, bad.statusCode(), body + " -> " + bad.body());
            Map<String, Object> err = json(bad);
            assertEquals("invalid_mode", err.get("error"), body);
            assertNotNull(err.get("message"), body);
        }
        for (String body : List.of("not-json", "[]")) {
            HttpResponse<String> bad = request("POST", "/permission/mode", body);
            assertEquals(400, bad.statusCode(), body + " -> " + bad.body());
            assertEquals("invalid_request", json(bad).get("error"), body);
        }
        // 非法请求不改变状态、不广播事件
        assertEquals(PermissionMode.DEFAULT, checkerMode());
        assertEquals(before, eventsOf(sid).size());
        assertEquals(0, framesOf(eventsOf(sid), "permission_mode").size());
        assertEquals("default", current().get("permissionMode"));
        assertEquals(false, current().get("plan"));

        // 需要鉴权
        assertEquals(401, requestNoAuth("POST", "/permission/mode").statusCode());
        assertEquals(401, requestNoAuth("POST", "/model").statusCode());
    }

    @Test
    void permissionModeInPlanExitsPlanAndRejectsBusy() throws Exception {
        startWithAgent(providerWithModels("m1", "m2"));
        String sid = newSession();

        // 先切到 acceptEdits，进入计划后 permissionMode 仍应暴露非计划模式 acceptEdits + plan=true
        HttpResponse<String> accept = request("POST", "/permission/mode", "{\"mode\":\"acceptEdits\"}");
        assertEquals(200, accept.statusCode(), accept.body());

        WebSocket ws = openWs();
        try {
            ws.sendText("{\"type\":\"user_message\",\"data\":{\"content\":\"/plan\"}}", true)
                    .get(5, TimeUnit.SECONDS);
            long deadline = System.currentTimeMillis() + 5000;
            while (!hasFrame(sid, "mode", "mode", "plan") && System.currentTimeMillis() < deadline) {
                Thread.sleep(50);
            }
            assertTrue(hasFrame(sid, "mode", "mode", "plan"),
                    "WS /plan 未进入计划模式: " + eventsOf(sid));
        } finally {
            closeWs(ws);
        }

        // 进入计划：mode=plan，且 permission_mode 维持进入前的 acceptEdits（不暴露 plan）
        List<Map<String, Object>> inPlan = eventsOf(sid);
        int planIdx = indexOfEvent(inPlan, "mode", "mode", "plan");
        assertTrue(planIdx >= 0, "未找到 mode=plan 事件: " + inPlan);
        assertEquals("permission_mode", inPlan.get(planIdx + 1).get("type"),
                "计划进入后应广播 permission_mode: " + inPlan);
        assertEquals("acceptEdits", dataOf(inPlan.get(planIdx + 1)).get("mode"));
        assertEquals(PermissionMode.PLAN, checkerMode());

        Map<String, Object> planCurrent = current();
        assertEquals("acceptEdits", planCurrent.get("permissionMode"));
        assertEquals(true, planCurrent.get("plan"));

        // 计划中流式回合：切换审批模式 409 busy，且不广播、不改状态
        int beforeBusy = eventsOf(sid).size();
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("POST", "/permission/mode", "{\"mode\":\"default\"}");
            assertEquals(409, busy.statusCode(), busy.body());
            Map<String, Object> busyBody = json(busy);
            assertEquals("busy", busyBody.get("error"));
            assertEquals("当前有任务在执行，请等待结束后再切换模式", busyBody.get("message"));
            assertEquals(PermissionMode.PLAN, checkerMode());
            assertEquals(beforeBusy, eventsOf(sid).size());
            assertEquals(true, current().get("plan"));
        } finally {
            server.setStreamingForTest(false);
        }

        // 通过审批模式接口退出计划：广播 permission_mode + mode=default，并清 plan
        HttpResponse<String> exit = request("POST", "/permission/mode", "{\"mode\":\"bypassPermissions\"}");
        assertEquals(200, exit.statusCode(), exit.body());
        Map<String, Object> exitBody = json(exit);
        assertEquals(true, exitBody.get("ok"));
        assertEquals("bypassPermissions", exitBody.get("mode"));
        assertEquals(false, exitBody.get("plan"));
        assertEquals(PermissionMode.BYPASS, checkerMode());

        List<Map<String, Object>> afterExit = eventsOf(sid);
        int pmIdx = -1;
        int defaultIdx = -1;
        for (int i = planIdx + 1; i < afterExit.size(); i++) {
            Map<String, Object> f = afterExit.get(i);
            if ("permission_mode".equals(f.get("type"))
                    && "bypassPermissions".equals(dataOf(f).get("mode"))) pmIdx = i;
            if ("mode".equals(f.get("type")) && "default".equals(dataOf(f).get("mode"))) defaultIdx = i;
        }
        assertTrue(pmIdx > planIdx, "退出计划应广播 permission_mode=bypassPermissions: " + afterExit);
        assertTrue(defaultIdx > planIdx, "退出计划应广播 mode=default 熄灭 planActive: " + afterExit);

        Map<String, Object> after = current();
        assertEquals("bypassPermissions", after.get("permissionMode"));
        assertEquals(false, after.get("plan"));
    }

    // ── 模型热切换 API ──────────────────────────────────────────────────

    @Test
    void modelSwitchHotSwapsModelAndPreservesSession() throws Exception {
        ProviderConfig p = providerWithModels("m1", "m2");
        startWithAgent(p);
        String sid = newSession();

        Agent agentBefore = (Agent) field(server, "agent");
        ToolRegistry registryBefore = (ToolRegistry) field(server, "registry");
        AgentTool agentTool = (AgentTool) registryBefore.get("Agent");
        LlmClient clientBefore = (LlmClient) field(server, "client");
        Object conversationBefore = field(server, "conversation");
        Object fileHistoryBefore = field(server, "fileHistory");
        assertNotNull(agentTool);
        assertSame(clientBefore, field(agentTool, "client"));

        HttpResponse<String> switched = request("POST", "/model", "{\"model\":\"m2\"}");
        assertEquals(200, switched.statusCode(), switched.body());
        Map<String, Object> body = json(switched);
        assertEquals(true, body.get("ok"));
        assertEquals("m2", body.get("model"));
        assertEquals("Acme", body.get("provider"));
        assertEquals(List.of("m1", "m2"), body.get("models"));
        assertEquals("m2", p.getModel());

        LlmClient newClient = (LlmClient) field(server, "client");
        assertNotNull(newClient);
        assertNotEquals(clientBefore, newClient);
        // 会话/上下文保留：agent、conversation、fileHistory、sessionId 均未重建
        assertSame(agentBefore, field(server, "agent"));
        assertSame(registryBefore, field(server, "registry"));
        assertSame(conversationBefore, field(server, "conversation"));
        assertSame(fileHistoryBefore, field(server, "fileHistory"));
        assertEquals(sid, field(server, "sessionId"));
        // 持有 client 的组件同步换新
        assertSame(newClient, field(agentBefore, "client"));
        assertSame(newClient, field(agentTool, "client"));
        assertEquals("openai", agentBefore.getProtocol());

        // model 事件形状与 /config/current 一致
        Map<String, Object> modelEvent = lastEvent(sid, "model");
        assertNotNull(modelEvent, "模型切换应广播 model 事件: " + eventsOf(sid));
        Map<String, Object> data = dataOf(modelEvent);
        assertEquals("m2", data.get("model"));
        assertEquals("Acme", data.get("provider"));
        assertEquals(List.of("m1", "m2"), data.get("models"));
        assertEquals(4096, ((Number) data.get("contextWindow")).intValue());
        assertEquals("openai", data.get("protocol"));

        Map<String, Object> c = current();
        assertEquals("m2", c.get("model"));
        assertEquals("Acme", c.get("provider"));
        assertEquals(List.of("m1", "m2"), c.get("models"));
        assertEquals(4096, ((Number) c.get("contextWindow")).intValue());
        assertEquals("openai", c.get("protocol"));
        assertEquals(sid, c.get("sessionId"));

        // 后续 connected 事件带新模型
        String sid2 = newSession();
        Map<String, Object> connected = dataOf(lastEvent(sid2, "connected"));
        assertEquals("m2", connected.get("model"));
        assertEquals(List.of("m1", "m2"), connected.get("models"));
        assertEquals(4096, ((Number) connected.get("contextWindow")).intValue());
    }

    @Test
    void modelSwitchRejectsUnknownModelBusyAndBadRequests() throws Exception {
        ProviderConfig p = providerWithModels("m1", "m2");
        startWithAgent(p);
        String sid = newSession();

        for (String body : List.of("{\"model\":\"\"}", "{\"model\":\"   \"}", "{}",
                "{\"model\":123}", "not-json", "[]")) {
            HttpResponse<String> bad = request("POST", "/model", body);
            assertEquals(400, bad.statusCode(), body + " -> " + bad.body());
            assertEquals("invalid_request", json(bad).get("error"), body);
        }

        HttpResponse<String> unknown = request("POST", "/model", "{\"model\":\"ghost\"}");
        assertEquals(400, unknown.statusCode(), unknown.body());
        Map<String, Object> unknownBody = json(unknown);
        assertEquals("unknown_model", unknownBody.get("error"));
        assertTrue(((String) unknownBody.get("message")).contains("ghost"),
                "message should name unknown model: " + unknownBody.get("message"));
        assertEquals("m1", p.getModel());
        assertEquals("m1", current().get("model"));

        // 流式回合中：409 busy，模型不变、不广播 model 事件
        int before = framesOf(eventsOf(sid), "model").size();
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("POST", "/model", "{\"model\":\"m2\"}");
            assertEquals(409, busy.statusCode(), busy.body());
            Map<String, Object> busyBody = json(busy);
            assertEquals("busy", busyBody.get("error"));
            assertEquals("当前有任务在执行，请等待结束后再切换模型", busyBody.get("message"));
            assertEquals("m1", p.getModel());
            assertEquals("m1", current().get("model"));
            assertEquals(before, framesOf(eventsOf(sid), "model").size());
        } finally {
            server.setStreamingForTest(false);
        }

        HttpResponse<String> ok = request("POST", "/model", "{\"model\":\"m2\"}");
        assertEquals(200, ok.statusCode(), ok.body());
        assertEquals("m2", p.getModel());
        assertEquals("m2", current().get("model"));
    }

    // ── 推理等级热切换 API ──────────────────────────────────────────────

    @Test
    void reasoningEffortSwitchHotSwapsClientAndBroadcastsModelEvent() throws Exception {
        ProviderConfig p = providerWithModels("m1", "m2");
        p.setReasoningEffort("high");
        startWithAgent(p);
        String sid = newSession();

        // 启动时的 /config/current 与 connected 事件就带出当前推理等级
        assertEquals("high", current().get("reasoningEffort"));
        Map<String, Object> connected = dataOf(lastEvent(sid, "connected"));
        assertEquals("high", connected.get("reasoningEffort"));

        Agent agentBefore = (Agent) field(server, "agent");
        LlmClient clientBefore = (LlmClient) field(server, "client");
        ToolRegistry registryBefore = (ToolRegistry) field(server, "registry");
        AgentTool agentTool = (AgentTool) registryBefore.get("Agent");
        assertNotNull(agentTool);
        assertSame(clientBefore, field(agentTool, "client"));

        HttpResponse<String> switched = request("POST", "/model/reasoning", "{\"reasoningEffort\":\"low\"}");
        assertEquals(200, switched.statusCode(), switched.body());
        Map<String, Object> body = json(switched);
        assertEquals(true, body.get("ok"));
        assertEquals("low", body.get("reasoningEffort"));
        assertEquals("m1", body.get("model"));
        assertEquals("low", p.getReasoningEffort());

        // 只换 client 引用；会话、agent、注册表、sessionId 都不重建
        LlmClient newClient = (LlmClient) field(server, "client");
        assertNotNull(newClient);
        assertNotSame(clientBefore, newClient);
        assertSame(newClient, field(agentBefore, "client"));
        assertSame(newClient, field(agentTool, "client"));
        assertSame(agentBefore, field(server, "agent"));
        assertSame(registryBefore, field(server, "registry"));
        assertEquals(sid, field(server, "sessionId"));

        Map<String, Object> modelEvent = lastEvent(sid, "model");
        assertNotNull(modelEvent, "推理等级切换应广播 model 事件: " + eventsOf(sid));
        Map<String, Object> data = dataOf(modelEvent);
        assertEquals("low", data.get("reasoningEffort"));
        assertEquals("m1", data.get("model"));
        assertEquals("Acme", data.get("provider"));
        assertEquals("low", current().get("reasoningEffort"));

        // 空字符串 = 恢复默认；客户端再次重建，事件与诊断都回到空串
        HttpResponse<String> reset = request("POST", "/model/reasoning", "{\"reasoningEffort\":\"\"}");
        assertEquals(200, reset.statusCode(), reset.body());
        assertEquals("", json(reset).get("reasoningEffort"));
        assertEquals("", p.getReasoningEffort());
        assertEquals("", current().get("reasoningEffort"));
        LlmClient defaultClient = (LlmClient) field(server, "client");
        assertNotSame(newClient, defaultClient);
        assertSame(defaultClient, field(agentBefore, "client"));
        assertSame(defaultClient, field(agentTool, "client"));
        assertEquals("", dataOf(lastEvent(sid, "model")).get("reasoningEffort"));

        // 新会话的 connected 也带默认推理等级
        String sid2 = newSession();
        assertEquals("", dataOf(lastEvent(sid2, "connected")).get("reasoningEffort"));
    }

    @Test
    void reasoningEffortSwitchRejectsInvalidBusyAndNoProvider() throws Exception {
        ProviderConfig p = providerWithModels("m1", "m2");
        p.setReasoningEffort("high");
        startWithAgent(p);
        String sid = newSession();

        for (String bad : List.of("{\"reasoningEffort\":\"max\"}", "{\"reasoningEffort\":\"none\"}",
                "{\"reasoningEffort\":123}", "{\"reasoningEffort\":null}", "{}", "not-json", "[]")) {
            HttpResponse<String> resp = request("POST", "/model/reasoning", bad);
            assertEquals(400, resp.statusCode(), bad + " -> " + resp.body());
            assertEquals("invalid_request", json(resp).get("error"), bad);
        }
        assertEquals("high", p.getReasoningEffort());
        assertEquals("high", current().get("reasoningEffort"));

        // 流式回合中 409 busy，等级不变、不广播 model 事件
        int before = framesOf(eventsOf(sid), "model").size();
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("POST", "/model/reasoning", "{\"reasoningEffort\":\"low\"}");
            assertEquals(409, busy.statusCode(), busy.body());
            Map<String, Object> busyBody = json(busy);
            assertEquals("busy", busyBody.get("error"));
            assertTrue(((String) busyBody.get("message")).contains("推理等级"),
                    "busy 文案应说明推理等级: " + busyBody.get("message"));
            assertEquals("high", p.getReasoningEffort());
            assertEquals("high", current().get("reasoningEffort"));
            assertEquals(before, framesOf(eventsOf(sid), "model").size());
        } finally {
            server.setStreamingForTest(false);
        }

        // 大小写/空白归一化
        HttpResponse<String> ok = request("POST", "/model/reasoning", "{\"reasoningEffort\":\"  Medium \"}");
        assertEquals(200, ok.statusCode(), ok.body());
        assertEquals("medium", json(ok).get("reasoningEffort"));
        assertEquals("medium", p.getReasoningEffort());
        assertEquals("medium", current().get("reasoningEffort"));
    }

    @Test
    void reasoningEffortSwitchWithoutProviderReturnsNoProvider() throws Exception {
        startWithAgent();
        String sid = newSession();
        assertEquals("", current().get("reasoningEffort"));
        assertEquals("", dataOf(lastEvent(sid, "connected")).get("reasoningEffort"));

        HttpResponse<String> resp = request("POST", "/model/reasoning", "{\"reasoningEffort\":\"high\"}");
        assertEquals(400, resp.statusCode(), resp.body());
        assertEquals("no_provider", json(resp).get("error"));
        assertEquals("", current().get("reasoningEffort"));
    }

    // ── 删除当前会话回落 ────────────────────────────────────────────────

    private void seedSession(String id, String text) {
        SessionManager.saveMessage(workDir.toString(), id, "user", text);
    }

    private Path sessionLog(String id) {
        return workDir.resolve(".mewcode").resolve("sessions").resolve(id + ".jsonl");
    }

    private void touchSession(String id, long epochMillis) throws Exception {
        Files.setLastModifiedTime(sessionLog(id), FileTime.fromMillis(epochMillis));
    }

    @Test
    void deleteCurrentFallsBackToMostRecentActiveSession() throws Exception {
        startWithAgent(providerWithModels("m1", "m2"));
        newSession(); // 先建立活动会话/总线

        seedSession("sess-old", "older message");
        seedSession("sess-recent", "newer message");
        seedSession("sess-archived", "archived but newest");
        SessionManager.saveMeta(workDir.toString(), "sess-archived",
                new SessionManager.SessionMeta("", false, true));
        touchSession("sess-old", 1_700_000_000_000L);
        touchSession("sess-recent", 1_700_000_100_000L);
        touchSession("sess-archived", 1_700_000_200_000L);

        // 激活 sess-recent 作为当前会话
        HttpResponse<String> activated = request("POST", "/sessions/sess-recent/activate", null);
        assertEquals(200, activated.statusCode(), activated.body());
        assertEquals("sess-recent", json(activated).get("sessionId"));
        assertEquals("sess-recent", field(server, "sessionId"));

        // 删除当前会话：跳过归档，回落到剩余未归档会话 sess-old
        HttpResponse<String> deleted = request("DELETE", "/sessions/sess-recent", null);
        assertEquals(200, deleted.statusCode(), deleted.body());
        Map<String, Object> deleteBody = json(deleted);
        assertEquals(true, deleteBody.get("ok"));
        assertEquals(true, deleteBody.get("deleted"));
        assertEquals("sess-old", deleteBody.get("currentSessionId"));

        assertEquals("sess-old", field(server, "sessionId"));
        SessionHubs hubs = (SessionHubs) field(server, "hubs");
        assertSame(field(server, "hub"), hubs.existing("sess-old"));
        assertNull(hubs.existing("sess-recent"), "被删除会话的总线应清理");
        assertFalse(Files.exists(sessionLog("sess-recent")));
        assertTrue(Files.exists(sessionLog("sess-old")));
        assertTrue(Files.exists(sessionLog("sess-archived")), "归档会话不应被删除/回落");

        // 回落会话收到 connected（且只发一次），字段为当前运行时状态
        List<Map<String, Object>> fallbackEvents = eventsOf("sess-old");
        assertEquals(1, framesOf(fallbackEvents, "connected").size(),
                "回落切换应只广播一次 connected: " + fallbackEvents);
        Map<String, Object> connected = dataOf(lastEvent("sess-old", "connected"));
        assertEquals("sess-old", connected.get("session"));
        assertEquals(workDir.toString(), connected.get("cwd"));
        assertEquals("m1", connected.get("model"));
        assertEquals("Acme", connected.get("provider"));
        assertEquals(List.of("m1", "m2"), connected.get("models"));
        assertEquals("default", connected.get("permissionMode"));
        assertEquals(false, connected.get("plan"));
        // 回落会话的历史被回放
        assertTrue(fallbackEvents.stream().anyMatch(e -> "replay_user".equals(e.get("type"))
                        && "older message".equals(dataOf(e).get("text"))),
                "回落切换应回放目标会话历史: " + fallbackEvents);

        // 再删除当前 sess-old：只剩归档会话，不回落，重置为新会话
        HttpResponse<String> deleteAgain = request("DELETE", "/sessions/sess-old", null);
        assertEquals(200, deleteAgain.statusCode(), deleteAgain.body());
        String freshId = (String) json(deleteAgain).get("currentSessionId");
        assertNotNull(freshId);
        assertNotEquals("sess-old", freshId);
        assertNotEquals("sess-archived", freshId);
        assertEquals(freshId, field(server, "sessionId"));
        assertNull(hubs.existing("sess-old"));
        assertTrue(Files.exists(sessionLog("sess-archived")));
    }

    @Test
    void deleteOnlyCurrentSessionResetsToFreshSession() throws Exception {
        startWithAgent(providerWithModels("m1", "m2"));
        newSession();

        seedSession("sess-only", "only message");
        HttpResponse<String> activated = request("POST", "/sessions/sess-only/activate", null);
        assertEquals(200, activated.statusCode(), activated.body());
        assertEquals("sess-only", field(server, "sessionId"));

        HttpResponse<String> deleted = request("DELETE", "/sessions/sess-only", null);
        assertEquals(200, deleted.statusCode(), deleted.body());
        Map<String, Object> body = json(deleted);
        assertEquals(true, body.get("ok"));
        assertEquals(true, body.get("deleted"));
        String freshId = (String) body.get("currentSessionId");
        assertNotNull(freshId);
        assertNotEquals("sess-only", freshId);
        assertEquals(freshId, field(server, "sessionId"));
        assertFalse(Files.exists(sessionLog("sess-only")));

        SessionHubs hubs = (SessionHubs) field(server, "hubs");
        assertNull(hubs.existing("sess-only"), "被删除会话的总线应清理");
        assertSame(field(server, "hub"), hubs.existing(freshId));

        Map<String, Object> connected = dataOf(lastEvent(freshId, "connected"));
        assertEquals(freshId, connected.get("session"));
        assertEquals(false, connected.get("plan"));
        assertEquals("default", connected.get("permissionMode"));
        assertEquals("m1", connected.get("model"));
    }
}
