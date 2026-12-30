package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.config.ProviderConfig;
import com.mewcode.llm.LlmClient;
import com.mewcode.subagent.AgentTool;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.impl.ToolSearchTool;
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
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@code POST /config/reload} + {@code GET /config/current} 集成测试。
 *
 * <p>配置热重载必须：带鉴权；流式回合中返回 409；配置非法/缺失返回 400 且旧配置继续生效；
 * 成功时只替换 providers 派生状态（client / protocol / contextWindow / maxOutput / system prompt
 * 以及 ToolSearchTool / AgentTool 持有的 provider 相关引用），不重启 JVM，也不重置
 * session / conversation / registry / 终端 / 文件历史 / 权限检查器 / 内存管理。
 *
 * <p>测试用临时 {@code user.home} 与 {@code user.dir}，真实复刻桌面端“写
 * {@code <user.home>/.mewcode/config.yaml} 后调用热重载”的流程，不会污染真实用户目录。
 */
class ConfigReloadTest {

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

    private static ProviderConfig oldProvider() {
        return provider("Old", "openai", "http://127.0.0.1:9/v1", "old-model", "old-key", 1111, 222);
    }

    private static ProviderConfig newProvider() {
        return provider("New", "openai-compat", "https://api.example.test/v1",
                "new-model", "sk-new", 4096, 512);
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

    /** 只启动 HTTP 层（不 initAgent），与 RemoteServerTest 的裸服务器模式一致。 */
    private void startBare(ProviderConfig... providers) throws Exception {
        writeHomeConfig(yaml(providers));
        server = new RemoteServer(List.of(providers), List.of(), List.of(),
                "127.0.0.1", false, false);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    /** 完整启动：先初始化 Agent/registry/会话等，再启动 HTTP 层，用于验证热切换不重置运行时状态。 */
    private void startWithAgent(ProviderConfig... providers) throws Exception {
        writeHomeConfig(yaml(providers));
        server = new RemoteServer(List.of(providers), List.of(), List.of(),
                "127.0.0.1", false, false);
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

    private void assertCurrent(String provider, String model, String protocol,
                               int contextWindow, int providerCount) throws Exception {
        Map<String, Object> c = current();
        assertEquals(true, c.get("ok"));
        assertEquals(provider, c.get("provider"));
        assertEquals(model, c.get("model"));
        assertEquals(protocol, c.get("protocol"));
        assertEquals(contextWindow, ((Number) c.get("contextWindow")).intValue());
        assertEquals(providerCount, ((Number) c.get("providerCount")).intValue());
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

    // ── 测试 ────────────────────────────────────────────────────────────

    @Test
    void reloadRequiresAuthenticationAndKeepsPublicRoutes() throws Exception {
        startBare(oldProvider());
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        HttpResponse<String> unauthorizedReload = requestNoAuth("POST", "/config/reload");
        assertEquals(401, unauthorizedReload.statusCode(), unauthorizedReload.body());
        HttpResponse<String> unauthorizedCurrent = requestNoAuth("GET", "/config/current");
        assertEquals(401, unauthorizedCurrent.statusCode(), unauthorizedCurrent.body());

        // 公开路径不受影响
        HttpResponse<String> health = requestNoAuth("GET", "/healthz");
        assertEquals(200, health.statusCode(), health.body());

        // 未认证请求不能改变状态
        assertCurrent("Old", "old-model", "openai", 1111, 1);
    }

    @Test
    void invalidOrMissingConfigReturns400AndKeepsOldProvider() throws Exception {
        startBare(oldProvider());
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        // 1) 缺必填字段（model）
        writeHomeConfig("""
                providers:
                  - name: 'Broken'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'k'
                """);
        HttpResponse<String> missingField = request("POST", "/config/reload", null);
        assertEquals(400, missingField.statusCode(), missingField.body());
        Map<String, Object> missingErr = json(missingField);
        assertEquals(false, missingErr.get("ok"));
        assertTrue(((String) missingErr.get("error")).contains("missing fields"),
                "error should explain missing fields: " + missingErr.get("error"));
        assertTrue(((String) missingErr.get("error")).contains("model"),
                "error should name the missing field: " + missingErr.get("error"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        // 2) 非法 protocol
        writeHomeConfig("""
                providers:
                  - name: 'Broken'
                    protocol: gemini
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'k'
                    model: 'm'
                """);
        HttpResponse<String> badProtocol = request("POST", "/config/reload", null);
        assertEquals(400, badProtocol.statusCode(), badProtocol.body());
        Map<String, Object> badProtocolErr = json(badProtocol);
        assertEquals(false, badProtocolErr.get("ok"));
        assertTrue(((String) badProtocolErr.get("error")).contains("invalid protocol"),
                "error should explain invalid protocol: " + badProtocolErr.get("error"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        // 3) YAML 解析失败
        writeHomeConfig("providers: [\n");
        HttpResponse<String> malformed = request("POST", "/config/reload", null);
        assertEquals(400, malformed.statusCode(), malformed.body());
        assertEquals(false, json(malformed).get("ok"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        // 4) 空 providers
        writeHomeConfig("providers: []\n");
        HttpResponse<String> emptyProviders = request("POST", "/config/reload", null);
        assertEquals(400, emptyProviders.statusCode(), emptyProviders.body());
        Map<String, Object> emptyErr = json(emptyProviders);
        assertEquals(false, emptyErr.get("ok"));
        assertTrue(((String) emptyErr.get("error")).contains("No providers configured"),
                "error should explain empty providers: " + emptyErr.get("error"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        // 5) 配置文件缺失
        Files.delete(homeConfigFile());
        HttpResponse<String> missingFile = request("POST", "/config/reload", null);
        assertEquals(400, missingFile.statusCode(), missingFile.body());
        Map<String, Object> missingFileErr = json(missingFile);
        assertEquals(false, missingFileErr.get("ok"));
        assertTrue(((String) missingFileErr.get("error")).contains("No config file found"),
                "error should explain missing config: " + missingFileErr.get("error"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        // 6) 修复配置后仍可正常热重载（错误不会卡死服务）
        writeHomeConfig(yaml(newProvider()));
        HttpResponse<String> recovered = request("POST", "/config/reload", null);
        assertEquals(200, recovered.statusCode(), recovered.body());
        assertCurrent("New", "new-model", "openai-compat", 4096, 1);
    }

    @Test
    void busyReloadReturns409WithoutChangingState() throws Exception {
        startBare(oldProvider());
        writeHomeConfig(yaml(newProvider()));
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("POST", "/config/reload", null);
            assertEquals(409, busy.statusCode(), busy.body());
            // 契约要求的固定 JSON 形状（字段顺序固定）
            assertEquals("{\"ok\":false,\"error\":\"当前有任务正在执行，请等待结束后再保存\"}",
                    busy.body());
            Map<String, Object> body = json(busy);
            assertEquals(false, body.get("ok"));
            assertEquals("当前有任务正在执行，请等待结束后再保存", body.get("error"));
            // 状态未变
            assertCurrent("Old", "old-model", "openai", 1111, 1);
        } finally {
            server.setStreamingForTest(false);
        }

        // 回合结束后即可热重载
        HttpResponse<String> after = request("POST", "/config/reload", null);
        assertEquals(200, after.statusCode(), after.body());
        assertCurrent("New", "new-model", "openai-compat", 4096, 1);
    }

    @Test
    void successfulReloadAppliesNewProviderAndPreservesSession() throws Exception {
        startBare(oldProvider());

        // 先建立一个会话（裸服务器下 sessionId 由 POST /sessions 产生）
        HttpResponse<String> created = request("POST", "/sessions", null);
        assertEquals(200, created.statusCode(), created.body());
        String sessionId = (String) json(created).get("sessionId");
        assertNotNull(sessionId);
        Object conversationBefore = field(server, "conversation");
        Object hubBefore = field(server, "hub");
        Object terminalsBefore = field(server, "terminals");
        assertCurrent("Old", "old-model", "openai", 1111, 1);
        assertEquals(sessionId, current().get("sessionId"));

        writeHomeConfig(yaml(newProvider()));
        HttpResponse<String> reloaded = request("POST", "/config/reload", null);
        assertEquals(200, reloaded.statusCode(), reloaded.body());
        // 契约要求的成功响应形状（字段顺序固定）
        assertEquals("{\"ok\":true,\"provider\":\"New\",\"model\":\"new-model\",\"protocol\":\"openai-compat\","
                        + "\"subagentsEnabled\":true,\"permissionMode\":\"default\",\"plan\":false,"
                        + "\"coordinatorMode\":false,\"forkEnabled\":true,\"maxSubagentDepth\":1,\"hooks\":0,"
                        + "\"mcpServers\":[],\"mcpErrors\":[],"
                        + "\"attachments\":{\"maxWorkspaceBytes\":524288000,\"maxSessionBytes\":209715200},"
                        + "\"proxy\":{\"enabled\":false,\"host\":\"\",\"port\":0,\"noProxy\":\"\",\"source\":\"none\"},"
                        + "\"security\":{\"allowRemote\":false,\"bindHost\":\"127.0.0.1\",\"tlsEnabled\":false,"
                        + "\"tlsConfigured\":false,\"auditLog\":true,\"rateLimitRequests\":0,"
                        + "\"rateLimitWindowSeconds\":60,\"pluginTrust\":[\"**\"],"
                        + "\"backupEncryption\":\"optional\",\"protectSensitiveFiles\":true,\"corsOrigins\":[]},"
                        + "\"configured\":{\"subagentsEnabled\":true,\"coordinatorMode\":false,\"forkEnabled\":true,"
                        + "\"maxSubagentDepth\":1},"
                        + "\"reloaded\":true}",
                reloaded.body());
        Map<String, Object> body = json(reloaded);
        assertEquals(true, body.get("ok"));
        assertEquals("New", body.get("provider"));
        assertEquals("new-model", body.get("model"));
        assertEquals("openai-compat", body.get("protocol"));

        assertCurrent("New", "new-model", "openai-compat", 4096, 1);
        assertEquals(sessionId, current().get("sessionId"));
        // 会话/事件总线/终端等运行时对象未被重建
        assertSame(conversationBefore, field(server, "conversation"));
        assertSame(hubBefore, field(server, "hub"));
        assertSame(terminalsBefore, field(server, "terminals"));
    }

    @Test
    void reloadHotSwapsClientProtocolToolsAndPreservesInitializedState() throws Exception {
        startWithAgent(oldProvider());

        Agent agentBefore = (Agent) field(server, "agent");
        ToolRegistry registryBefore = (ToolRegistry) field(server, "registry");
        Object conversationBefore = field(server, "conversation");
        Object fileHistoryBefore = field(server, "fileHistory");
        Object permCheckerBefore = field(server, "permChecker");
        Object terminalsBefore = field(server, "terminals");
        Object memoryBefore = field(server, "memoryManager");
        LlmClient oldClient = (LlmClient) field(server, "client");
        String sessionIdBefore = (String) field(server, "sessionId");
        assertNotNull(agentBefore);
        assertNotNull(registryBefore);
        assertNotNull(oldClient);
        assertNotNull(sessionIdBefore);
        assertEquals("openai", agentBefore.getProtocol());
        assertEquals(1111, intField(agentBefore, "contextWindow"));
        assertEquals(222, intField(agentBefore, "maxOutput"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);

        ToolSearchTool toolSearch = (ToolSearchTool) registryBefore.get(ToolSearchTool.TOOL_SEARCH_TOOL_NAME);
        AgentTool agentTool = (AgentTool) registryBefore.get("Agent");
        assertNotNull(toolSearch);
        assertNotNull(agentTool);
        assertSame(oldClient, field(agentTool, "client"));

        // ── 流式回合中：409，client / agent / registry 一律不动 ──
        writeHomeConfig(yaml(newProvider()));
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("POST", "/config/reload", null);
            assertEquals(409, busy.statusCode(), busy.body());
            Map<String, Object> busyBody = json(busy);
            assertEquals(false, busyBody.get("ok"));
            assertEquals("当前有任务正在执行，请等待结束后再保存", busyBody.get("error"));
            assertSame(oldClient, field(server, "client"));
            assertSame(agentBefore, field(server, "agent"));
            assertSame(registryBefore, field(server, "registry"));
            assertSame(oldClient, field(agentBefore, "client"));
            assertEquals("openai", agentBefore.getProtocol());
            assertEquals(1111, intField(agentBefore, "contextWindow"));
            assertEquals(222, intField(agentBefore, "maxOutput"));
            assertCurrent("Old", "old-model", "openai", 1111, 1);
        } finally {
            server.setStreamingForTest(false);
        }

        // ── 成功热切换：openai → openai-compat，model / contextWindow / maxOutput 全变 ──
        HttpResponse<String> reloaded = request("POST", "/config/reload", null);
        assertEquals(200, reloaded.statusCode(), reloaded.body());
        Map<String, Object> body = json(reloaded);
        assertEquals(true, body.get("ok"));
        assertEquals("New", body.get("provider"));
        assertEquals("new-model", body.get("model"));
        assertEquals("openai-compat", body.get("protocol"));

        // 运行时对象/会话保持不变
        assertSame(agentBefore, field(server, "agent"));
        assertSame(registryBefore, field(server, "registry"));
        assertSame(conversationBefore, field(server, "conversation"));
        assertSame(fileHistoryBefore, field(server, "fileHistory"));
        assertSame(permCheckerBefore, field(server, "permChecker"));
        assertSame(terminalsBefore, field(server, "terminals"));
        assertSame(memoryBefore, field(server, "memoryManager"));
        assertEquals(sessionIdBefore, field(server, "sessionId"));
        assertCurrent("New", "new-model", "openai-compat", 4096, 1);
        assertEquals(sessionIdBefore, current().get("sessionId"));

        // Agent 的 provider 相关状态已更新
        LlmClient newClient = (LlmClient) field(server, "client");
        assertNotSame(oldClient, newClient);
        assertSame(newClient, field(agentBefore, "client"));
        assertEquals("openai-compat", agentBefore.getProtocol());
        assertEquals(4096, intField(agentBefore, "contextWindow"));
        assertEquals(512, intField(agentBefore, "maxOutput"));

        // 工具持有的 provider 引用已更新（子 Agent / ToolSearch 使用新 protocol）
        assertEquals("openai-compat", field(toolSearch, "protocol"));
        assertSame(newClient, field(agentTool, "client"));
        assertEquals("openai-compat", field(agentTool, "protocol"));
        List<?> providersNow = (List<?>) field(server, "providers");
        assertEquals(1, providersNow.size());
        assertSame(providersNow.get(0), field(agentTool, "providerConfig"));
        assertEquals("New", ((ProviderConfig) providersNow.get(0)).getName());

        // ── 再切回 openai：验证 protocol 双向切换同样生效，且状态仍不被重置 ──
        writeHomeConfig(yaml(oldProvider()));
        HttpResponse<String> back = request("POST", "/config/reload", null);
        assertEquals(200, back.statusCode(), back.body());
        Map<String, Object> backBody = json(back);
        assertEquals(true, backBody.get("ok"));
        assertEquals("Old", backBody.get("provider"));
        assertEquals("old-model", backBody.get("model"));
        assertEquals("openai", backBody.get("protocol"));

        LlmClient backClient = (LlmClient) field(server, "client");
        assertNotSame(newClient, backClient);
        assertSame(backClient, field(agentBefore, "client"));
        assertEquals("openai", agentBefore.getProtocol());
        assertEquals(1111, intField(agentBefore, "contextWindow"));
        assertEquals(222, intField(agentBefore, "maxOutput"));
        assertEquals("openai", field(toolSearch, "protocol"));
        assertSame(backClient, field(agentTool, "client"));
        assertEquals("openai", field(agentTool, "protocol"));
        List<?> providersBack = (List<?>) field(server, "providers");
        assertSame(providersBack.get(0), field(agentTool, "providerConfig"));
        assertEquals("Old", ((ProviderConfig) providersBack.get(0)).getName());

        assertSame(agentBefore, field(server, "agent"));
        assertSame(registryBefore, field(server, "registry"));
        assertSame(conversationBefore, field(server, "conversation"));
        assertEquals(sessionIdBefore, field(server, "sessionId"));
        assertCurrent("Old", "old-model", "openai", 1111, 1);
        assertEquals(sessionIdBefore, current().get("sessionId"));
    }

    @Test
    void successfulReloadBroadcastsModelEvent() throws Exception {
        startBare(oldProvider());
        HttpResponse<String> created = request("POST", "/sessions", "{}");
        assertEquals(200, created.statusCode(), created.body());
        String sessionId = (String) json(created).get("sessionId");
        assertNotNull(sessionId);

        writeHomeConfig(yaml(newProvider()));
        HttpResponse<String> reloaded = request("POST", "/config/reload", null);
        assertEquals(200, reloaded.statusCode(), reloaded.body());

        HttpResponse<String> messages = request("GET", "/sessions/" + sessionId + "/messages", null);
        assertEquals(200, messages.statusCode(), messages.body());
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> events = (List<Map<String, Object>>) json(messages).get("events");
        Map<String, Object> modelEvent = events.stream()
                .filter(e -> "model".equals(e.get("type")))
                .reduce((first, second) -> second)
                .orElse(null);
        assertNotNull(modelEvent, "成功热重载应广播 model 事件: " + events);
        @SuppressWarnings("unchecked")
        Map<String, Object> data = (Map<String, Object>) modelEvent.get("data");
        assertEquals("new-model", data.get("model"));
        assertEquals("New", data.get("provider"));
        assertEquals(List.of("new-model"), data.get("models"));
        assertEquals(4096, ((Number) data.get("contextWindow")).intValue());
        assertEquals("openai-compat", data.get("protocol"));
    }
}
