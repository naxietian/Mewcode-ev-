package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.permission.PermissionMode;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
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
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * 子智能体开关（{@code enable_subagents} / {@code POST /subagents}）端到端测试。
 *
 * <p>覆盖：配置持久化的初始值；运行时热切换；SSE {@code subagents} 事件、{@code connected} 与
 * {@code GET /config/current} 的回显；模型工具列表按开关隐藏/恢复；被隐藏工具（含 coordinator
 * 过滤掉的工具）的直接执行在 {@code StreamingExecutor} 被拒绝；coordinator 过滤仍然生效；
 * {@code POST /config/reload} 读取配置变化后同步运行时并广播。测试用临时 {@code user.home} /
 * {@code user.dir}，不污染真实用户目录。
 */
class SubagentsToggleTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();
    private static final List<String> SUBAGENT_TOOLS = List.of(
            "Agent", "TeamCreate", "TeamDelete", "TaskStop", "SendMessage", "SyntheticOutput");
    private static final List<String> TODO_TOOLS = List.of(
            "TaskCreate", "TaskGet", "TaskList", "TaskUpdate");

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

    private static ProviderConfig provider() {
        ProviderConfig p = new ProviderConfig();
        p.setName("Acme");
        p.setProtocol("openai");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setModel("m1");
        p.setApiKey("test-key");
        p.setContextWindow(4096);
        p.setMaxOutputTokens(512);
        return p;
    }

    private static String yaml(Boolean subagents) {
        StringBuilder sb = new StringBuilder("providers:\n");
        sb.append("  - name: 'Acme'\n");
        sb.append("    protocol: openai\n");
        sb.append("    base_url: 'http://127.0.0.1:9/v1'\n");
        sb.append("    api_key: 'test-key'\n");
        sb.append("    model: 'm1'\n");
        sb.append("    context_window: 4096\n");
        sb.append("    max_output_tokens: 512\n");
        sb.append("permission_mode: default\n");
        if (subagents != null) sb.append("enable_subagents: ").append(subagents).append('\n');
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

    /** 启动完整服务器（含 initAgent + HTTP 层）。 */
    private void start(boolean coordinator, String configPath, boolean subagents) throws Exception {
        ProviderConfig p = provider();
        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1",
                coordinator, false, configPath, PermissionMode.DEFAULT, subagents);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    /** 兼容旧构造器（6 参）的启动方式：没有显式传子智能体开关，应默认开启。 */
    private void startLegacy() throws Exception {
        ProviderConfig p = provider();
        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1", false, false);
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

    private HttpResponse<String> requestNoAuth(String method, String path, String body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(15));
        if (body == null) {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            builder.header("Content-Type", "application/json");
            builder.method(method, HttpRequest.BodyPublishers.ofString(body));
        }
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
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

    private static Object field(Object target, String name) throws Exception {
        Field f = target.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.get(target);
    }

    // ── 配置 JSON 断言 ─────────────────────────────────────────────────

    private void assertInvalidBody(String body) throws Exception {
        HttpResponse<String> response = request("POST", "/subagents", body);
        assertEquals(400, response.statusCode(), "body=" + body + " resp=" + response.body());
        assertEquals("{\"error\":\"invalid_request\",\"message\":\"enabled 必须是布尔值\"}",
                response.body(), "body=" + body);
    }

    // ── Agent 直跑夹具（捕获发给模型的实际工具列表 / 验证执行守卫）─────────

    /** 固定脚本的 LlmClient：记录每次请求的 tools，并依次吐出预设的流事件。 */
    private static final class ScriptedClient implements LlmClient {
        private final List<List<StreamEvent>> responses;
        private final List<List<Map<String, Object>>> toolsSnapshots = new ArrayList<>();

        ScriptedClient(List<List<StreamEvent>> responses) {
            this.responses = responses;
        }

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            toolsSnapshots.add(List.copyOf(tools));
            BlockingQueue<StreamEvent> queue = new LinkedBlockingQueue<>();
            int index = toolsSnapshots.size() - 1;
            if (index < responses.size()) {
                queue.addAll(responses.get(index));
            } else {
                queue.add(new StreamEvent.StreamEnd("end_turn", 0, 0));
            }
            return queue;
        }

        @Override
        public void setSystemPrompt(String prompt) {
        }

        List<Map<String, Object>> toolsAt(int callIndex) {
            return toolsSnapshots.get(callIndex);
        }

        List<Map<String, Object>> lastTools() {
            return toolsSnapshots.get(toolsSnapshots.size() - 1);
        }
    }

    private static List<StreamEvent> textResponse(String text) {
        return List.of(new StreamEvent.TextDelta(text), new StreamEvent.StreamEnd("end_turn", 1, 1));
    }

    private static List<String> toolNames(List<Map<String, Object>> tools) {
        return tools.stream().map(t -> String.valueOf(t.get("name"))).toList();
    }

    private List<AgentEvent> runAgent(Agent agent, ScriptedClient client, ConversationManager conv) throws Exception {
        agent.reconfigure(client, "openai", provider());
        BlockingQueue<AgentEvent> queue = new LinkedBlockingQueue<>();
        agent.run(conv, queue);
        List<AgentEvent> events = new ArrayList<>();
        long deadline = System.currentTimeMillis() + 15_000;
        while (System.currentTimeMillis() < deadline) {
            AgentEvent event = queue.poll(200, TimeUnit.MILLISECONDS);
            if (event == null) continue;
            events.add(event);
            if (event instanceof AgentEvent.ErrorEvent err) {
                fail("agent loop failed: " + err.message() + " events=" + events);
            }
            if (event instanceof AgentEvent.LoopComplete) break;
        }
        assertTrue(events.stream().anyMatch(e -> e instanceof AgentEvent.LoopComplete),
                "agent loop 未完成，已收到事件: " + events);
        return events;
    }

    /** 发一条纯文本回合，返回这次请求实际发给模型的工具名列表。 */
    @SuppressWarnings("unchecked")
    private List<String> captureSchemaNames() throws Exception {
        Agent agent = (Agent) field(server, "agent");
        ScriptedClient client = new ScriptedClient(List.of(textResponse("ok")));
        ConversationManager conv = new ConversationManager();
        conv.addUserMessage("ping");
        runAgent(agent, client, conv);
        return toolNames(client.lastTools());
    }

    /** 让 Agent 尝试直接调用名为 {@code Agent} 的假工具，返回工具结果事件与调用次数。 */
    private record DirectRun(List<AgentEvent.ToolResultEvent> results, int invocations) {
    }

    private DirectRun runDirectAgentTool(Agent agent, AtomicInteger invocations) throws Exception {
        ScriptedClient client = new ScriptedClient(List.of(
                List.of(new StreamEvent.ToolCallComplete("t1", "Agent", Map.of()),
                        new StreamEvent.StreamEnd("tool_use", 1, 1)),
                textResponse("done")));
        ConversationManager conv = new ConversationManager();
        conv.addUserMessage("run agent");
        List<AgentEvent> events = runAgent(agent, client, conv);
        List<AgentEvent.ToolResultEvent> results = events.stream()
                .filter(e -> e instanceof AgentEvent.ToolResultEvent)
                .map(e -> (AgentEvent.ToolResultEvent) e)
                .toList();
        return new DirectRun(results, invocations.get());
    }

    private static Tool stubAgentTool(AtomicInteger invocations) {
        return new Tool() {
            @Override
            public String name() {
                return "Agent";
            }

            @Override
            public String description() {
                return "stub Agent";
            }

            @Override
            public ToolCategory category() {
                return ToolCategory.READ;
            }

            @Override
            public Map<String, Object> schema() {
                return Map.of(
                        "name", name(),
                        "description", description(),
                        "input_schema", Map.of("type", "object", "properties", Map.of()));
            }

            @Override
            public ToolResult execute(Map<String, Object> args) {
                invocations.incrementAndGet();
                return ToolResult.success("executed");
            }
        };
    }

    // ── 测试 ───────────────────────────────────────────────────────────

    @Test
    void 旧构造器默认子智能体开启() throws Exception {
        startLegacy();

        String sid = newSession();
        Map<String, Object> connected = dataOf(lastEvent(sid, "connected"));
        assertEquals(Boolean.TRUE, connected.get("subagentsEnabled"));
        assertEquals(Boolean.TRUE, current().get("subagentsEnabled"));

        List<String> names = captureSchemaNames();
        assertTrue(names.containsAll(SUBAGENT_TOOLS), "默认应暴露全部子智能体工具，实际: " + names);
        assertTrue(names.containsAll(TODO_TOOLS), "todo 工具应始终可用，实际: " + names);
    }

    @Test
    void 配置里写false时启动即关闭() throws Exception {
        writeHomeConfig(yaml(false));
        var loaded = ConfigLoader.load(homeConfigFile().toString());
        assertFalse(loaded.isSubagentsEnabled());
        start(false, homeConfigFile().toString(), loaded.isSubagentsEnabled());

        String sid = newSession();
        Map<String, Object> connected = dataOf(lastEvent(sid, "connected"));
        assertEquals(Boolean.FALSE, connected.get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, current().get("subagentsEnabled"));

        List<String> names = captureSchemaNames();
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(names.contains(tool), "关闭时不应暴露 " + tool + "，实际: " + names);
        }
        assertTrue(names.containsAll(TODO_TOOLS), "关闭子智能体后 todo 工具仍应可用，实际: " + names);
    }

    @Test
    void POST_toggle切换状态并广播且回显到connected与current() throws Exception {
        start(false, null, true);
        String sid = newSession();
        assertEquals(Boolean.TRUE, dataOf(lastEvent(sid, "connected")).get("subagentsEnabled"));

        // 需要鉴权
        HttpResponse<String> noAuth = requestNoAuth("POST", "/subagents", "{\"enabled\":false}");
        assertEquals(401, noAuth.statusCode(), noAuth.body());
        assertEquals(0, framesOf(eventsOf(sid), "subagents").size());

        // 非法 body：400 + 固定错误形状，且不改变状态、不广播
        assertInvalidBody("not-json");
        assertInvalidBody("[]");
        assertInvalidBody("{}");
        assertInvalidBody("{\"enabled\":\"yes\"}");
        assertInvalidBody("{\"enabled\":1}");
        assertInvalidBody("{\"enabled\":null}");
        assertInvalidBody("{\"enabled\":true");
        assertEquals(0, framesOf(eventsOf(sid), "subagents").size(), "非法请求不能广播 subagents 事件");
        assertEquals(Boolean.TRUE, current().get("subagentsEnabled"));
        assertTrue(captureSchemaNames().contains("Agent"));

        // 关
        HttpResponse<String> off = request("POST", "/subagents", "{\"enabled\":false}");
        assertEquals(200, off.statusCode(), off.body());
        assertEquals("{\"ok\":true,\"enabled\":false}", off.body());
        Map<String, Object> subagentsEvent = lastEvent(sid, "subagents");
        assertNotNull(subagentsEvent, "切换关闭应广播 subagents 事件: " + eventsOf(sid));
        assertEquals(Boolean.FALSE, dataOf(subagentsEvent).get("enabled"));
        assertEquals(Boolean.FALSE, current().get("subagentsEnabled"));
        List<String> offSchema = captureSchemaNames();
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(offSchema.contains(tool), "关闭后模型工具列表不应包含 " + tool + ": " + offSchema);
        }
        assertTrue(offSchema.containsAll(TODO_TOOLS), "关闭后 todo 工具必须保留: " + offSchema);

        // 新建会话的 connected 也要反映关闭状态
        String sid2 = newSession();
        assertEquals(Boolean.FALSE, dataOf(lastEvent(sid2, "connected")).get("subagentsEnabled"));

        // 开
        HttpResponse<String> on = request("POST", "/subagents", "{\"enabled\":true}");
        assertEquals(200, on.statusCode(), on.body());
        assertEquals("{\"ok\":true,\"enabled\":true}", on.body());
        assertEquals(Boolean.TRUE, dataOf(lastEvent(sid2, "subagents")).get("enabled"));
        assertEquals(Boolean.TRUE, current().get("subagentsEnabled"));
        List<String> onSchema = captureSchemaNames();
        assertTrue(onSchema.containsAll(SUBAGENT_TOOLS), "重新开启后应恢复全部子智能体工具: " + onSchema);
        assertTrue(onSchema.containsAll(TODO_TOOLS), onSchema.toString());
    }

    @Test
    void 关闭时直接执行隐藏工具被拒绝且不真正运行() throws Exception {
        start(false, null, true);
        ToolRegistry registry = (ToolRegistry) field(server, "registry");
        AtomicInteger invocations = new AtomicInteger();
        registry.register(stubAgentTool(invocations));
        Agent agent = (Agent) field(server, "agent");

        // 关闭后直接调用 Agent：执行守卫应拦截
        assertEquals(200, request("POST", "/subagents", "{\"enabled\":false}").statusCode());
        DirectRun rejected = runDirectAgentTool(agent, invocations);
        assertEquals(0, rejected.invocations(), "被隐藏的工具不应真正执行");
        assertEquals(1, rejected.results().size(), "应产生一条错误 ToolResult");
        AgentEvent.ToolResultEvent err = rejected.results().get(0);
        assertTrue(err.isError());
        assertEquals("t1", err.toolId());
        assertEquals("Agent", err.toolName());
        assertEquals("Tool 'Agent' is not available in the current mode", err.output());

        // 重新开启后同一工具可正常执行
        assertEquals(200, request("POST", "/subagents", "{\"enabled\":true}").statusCode());
        DirectRun allowed = runDirectAgentTool(agent, invocations);
        assertEquals(1, allowed.invocations(), "开启后 Agent 应正常执行");
        assertEquals(1, allowed.results().size());
        assertFalse(allowed.results().get(0).isError());
        assertEquals("executed", allowed.results().get(0).output());
    }

    @Test
    void coordinator过滤与子智能体开关叠加() throws Exception {
        start(true, null, true);
        newSession();

        // coordinator 开启且子智能体开启：只剩 coordinator 白名单 5 个（顺序不保证）
        List<String> coordinatorNames = captureSchemaNames();
        assertEquals(java.util.Set.of("Agent", "SendMessage", "TaskStop", "SyntheticOutput", "TeamDelete"),
                java.util.Set.copyOf(coordinatorNames), "coordinator 模式只应暴露其白名单工具");
        assertEquals(5, coordinatorNames.size(), "coordinator 模式工具数应为 5: " + coordinatorNames);
        assertFalse(coordinatorNames.contains("TeamCreate"), "TeamCreate 不在 coordinator 白名单内");

        // 关闭子智能体：coordinator 白名单也一起被隐藏
        assertEquals(200, request("POST", "/subagents", "{\"enabled\":false}").statusCode());
        List<String> offNames = captureSchemaNames();
        assertEquals(List.of(), offNames, "关闭子智能体后 coordinator 白名单工具也应全部隐藏");

        // 重新开启：恢复 coordinator 白名单
        assertEquals(200, request("POST", "/subagents", "{\"enabled\":true}").statusCode());
        List<String> restored = captureSchemaNames();
        assertEquals(java.util.Set.copyOf(coordinatorNames), java.util.Set.copyOf(restored),
                "重新开启后应恢复 coordinator 白名单");
        assertEquals(5, restored.size(), restored.toString());
    }

    @Test
    @SuppressWarnings("unchecked")
    void config_reload读取开关变化并更新运行时与广播() throws Exception {
        writeHomeConfig(yaml(false));
        var loaded = ConfigLoader.load(homeConfigFile().toString());
        assertFalse(loaded.isSubagentsEnabled());
        start(false, homeConfigFile().toString(), loaded.isSubagentsEnabled());

        String sid = newSession();
        assertEquals(Boolean.FALSE, dataOf(lastEvent(sid, "connected")).get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, current().get("subagentsEnabled"));
        assertFalse(captureSchemaNames().contains("Agent"));

        // 配置改为 true 后 reload：响应、广播、current、工具列表全部变为开启
        writeHomeConfig(yaml(true));
        HttpResponse<String> reloadOn = request("POST", "/config/reload", null);
        assertEquals(200, reloadOn.statusCode(), reloadOn.body());
        Map<String, Object> onBody = json(reloadOn);
        assertEquals(Boolean.TRUE, onBody.get("ok"));
        assertEquals(Boolean.TRUE, onBody.get("subagentsEnabled"), reloadOn.body());
        Map<String, Object> subagentsEvent = lastEvent(sid, "subagents");
        assertNotNull(subagentsEvent, "reload 改变开关后应广播 subagents 事件: " + eventsOf(sid));
        assertEquals(Boolean.TRUE, dataOf(subagentsEvent).get("enabled"));
        assertEquals(Boolean.TRUE, current().get("subagentsEnabled"));
        assertTrue(captureSchemaNames().contains("Agent"));
        String sid2 = newSession();
        assertEquals(Boolean.TRUE, dataOf(lastEvent(sid2, "connected")).get("subagentsEnabled"));

        // 配置再改为 false 后 reload：再次广播并关闭
        writeHomeConfig(yaml(false));
        HttpResponse<String> reloadOff = request("POST", "/config/reload", null);
        assertEquals(200, reloadOff.statusCode(), reloadOff.body());
        assertEquals(Boolean.FALSE, json(reloadOff).get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, dataOf(lastEvent(sid2, "subagents")).get("enabled"));
        assertEquals(Boolean.FALSE, current().get("subagentsEnabled"));
        assertFalse(captureSchemaNames().contains("Agent"));

        // 配置未变时 reload：不重复广播 subagents
        int before = framesOf(eventsOf(sid2), "subagents").size();
        HttpResponse<String> reloadSame = request("POST", "/config/reload", null);
        assertEquals(200, reloadSame.statusCode(), reloadSame.body());
        assertEquals(Boolean.FALSE, json(reloadSame).get("subagentsEnabled"));
        assertEquals(before, framesOf(eventsOf(sid2), "subagents").size(),
                "开关未变化时 reload 不应广播 subagents 事件");
        assertEquals(Boolean.FALSE, current().get("subagentsEnabled"));
    }
}
