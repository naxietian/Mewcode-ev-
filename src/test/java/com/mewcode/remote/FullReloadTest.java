package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.hook.HookEngine;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.mcp.McpManager;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.permission.PermissionMode;
import com.mewcode.plan.PlanFile;
import com.mewcode.subagent.AgentTool;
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
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * Phase 4 配置全量热重载端到端测试（{@code POST /config/reload} / {@code GET /config/current}）。
 *
 * <p>覆盖：
 * <ul>
 *   <li>{@code permission_mode} 热切换并广播；配置缺省时保持当前模式；PLAN 中只更新
 *       {@code prePlanMode}，退出计划（ExitPlanMode）后生效；</li>
 *   <li>{@code hooks} 热增删：经 Agent 真实回合验证 {@code pre_tool_use} prompt+reject hook 的拦截与解除；</li>
 *   <li>{@code enable_coordinator_mode} / {@code enable_fork} / {@code enable_subagents} 热切换：
 *       模型工具列表、{@code AgentTool.forkDisabled}、事件与响应字段；</li>
 *   <li>{@code mcp_servers}：空配置清空旧 {@code mcp__} 工具与 MCP 指令；连接失败按 mcpErrors 报告但
 *       不阻塞其余配置生效，且旧 MCP 工具/指令被整体替换；</li>
 *   <li>非法配置 400、streaming 中 409 均不改变任何生效状态（旧 provider / hooks / 权限 / MCP 继续可用），
 *       恢复后重试同一份合法配置可正常提交。</li>
 * </ul>
 *
 * <p>测试用临时 {@code user.home} / {@code user.dir}，不污染真实用户目录；不启动真实 MCP 子进程
 * （失败路径用一个不存在的命令）。
 */
class FullReloadTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();
    private static final Set<String> COORDINATOR_TOOLS = Set.of(
            "Agent", "SendMessage", "TaskStop", "SyntheticOutput", "TeamDelete");
    private static final List<String> SUBAGENT_TOOLS = List.of(
            "Agent", "TeamCreate", "TeamDelete", "TaskStop", "SendMessage", "SyntheticOutput");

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
        PlanFile.resetPlanPath();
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
        PlanFile.resetPlanPath();
        try {
            if (app != null) app.stop();
        } finally {
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
        }
    }

    // ── 夹具 ────────────────────────────────────────────────────────────

    private static ProviderConfig oldProvider() {
        ProviderConfig p = new ProviderConfig();
        p.setName("Old");
        p.setProtocol("openai");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setApiKey("old-key");
        p.setModel("old-model");
        p.setContextWindow(1111);
        p.setMaxOutputTokens(222);
        return p;
    }

    private static ProviderConfig newProvider() {
        ProviderConfig p = new ProviderConfig();
        p.setName("New");
        p.setProtocol("openai-compat");
        p.setBaseUrl("http://127.0.0.1:8/v1");
        p.setApiKey("new-key");
        p.setModel("new-model");
        p.setContextWindow(4096);
        p.setMaxOutputTokens(512);
        return p;
    }

    private static String yaml(ProviderConfig p, String extra) {
        StringBuilder sb = new StringBuilder("providers:\n");
        sb.append("  - name: '").append(p.getName()).append("'\n");
        sb.append("    protocol: ").append(p.getProtocol()).append('\n');
        sb.append("    base_url: '").append(p.getBaseUrl()).append("'\n");
        sb.append("    api_key: '").append(p.getApiKey()).append("'\n");
        sb.append("    model: '").append(p.getModel()).append("'\n");
        sb.append("    context_window: ").append(p.getContextWindow()).append('\n');
        sb.append("    max_output_tokens: ").append(p.getMaxOutputTokens()).append('\n');
        if (extra != null) sb.append(extra);
        return sb.toString();
    }

    private static String hookYaml(String id, String message) {
        return "hooks:\n"
                + "  - id: " + id + "\n"
                + "    event: pre_tool_use\n"
                + "    type: prompt\n"
                + "    message: '" + message + "'\n"
                + "    reject: true\n";
    }

    /**
     * 一个必然连接失败的 MCP 服务器。用本地未监听的 HTTP 地址而不是不存在的 stdio 命令：
     * 后者会让 SDK 走完 discover(10s) + initialize(60s) 两段超时，测试和 E2E 都得等 70s 才拿到失败结果。
     */
    private static String brokenMcpYaml() {
        return "mcp_servers:\n"
                + "  - name: broken\n"
                + "    url: 'http://127.0.0.1:9/mcp'\n";
    }

    private Path homeConfigFile() {
        return homeDir.resolve(".mewcode").resolve("config.yaml");
    }

    private void writeHomeConfig(String content) throws Exception {
        Path file = homeConfigFile();
        Files.createDirectories(file.getParent());
        Files.writeString(file, content);
    }

    /** 启动服务器（含 initAgent + HTTP 层）；配置文件由调用方先写好。 */
    private void start(boolean coordinator, boolean forkDisabled, PermissionMode initialPermissionMode,
                       boolean subagents) throws Exception {
        server = new RemoteServer(List.of(oldProvider()), List.of(), List.of(), "127.0.0.1",
                coordinator, forkDisabled, homeConfigFile().toString(), initialPermissionMode, subagents);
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
                .timeout(Duration.ofSeconds(90))
                .header("Authorization", "Bearer " + token);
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

    private Map<String, Object> reloadOk() throws Exception {
        HttpResponse<String> response = request("POST", "/config/reload", null);
        assertEquals(200, response.statusCode(), response.body());
        Map<String, Object> body = json(response);
        assertEquals(Boolean.TRUE, body.get("ok"), response.body());
        assertEquals(Boolean.TRUE, body.get("reloaded"), response.body());
        return body;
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

    private static void setField(Object target, String name, Object value) throws Exception {
        Field f = target.getClass().getDeclaredField(name);
        f.setAccessible(true);
        f.set(target, value);
    }

    private static boolean b(Object value) {
        return Boolean.TRUE.equals(value);
    }

    private static int intOf(Object value) {
        return ((Number) value).intValue();
    }

    /** /config/current 的 hooks 为全量对象数组；/config/reload 的 hooks 仍为数量（int）。 */
    private static List<?> hooksOf(Map<String, Object> body) {
        return (List<?>) body.get("hooks");
    }

    /** /config/current 的 mcpServers 为全量对象数组，这里提取名称列表便于断言。 */
    private static List<String> serverNamesOf(Map<String, Object> body) {
        Object raw = body.get("mcpServers");
        if (!(raw instanceof List<?> list)) return List.of();
        return list.stream().map(o -> String.valueOf(((Map<?, ?>) o).get("name"))).toList();
    }

    // ── Agent 直跑夹具（验证 hooks / 工具列表真实生效）───────────────────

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

        List<Map<String, Object>> lastTools() {
            return toolsSnapshots.get(toolsSnapshots.size() - 1);
        }
    }

    private static List<StreamEvent> textResponse(String text) {
        return List.of(new StreamEvent.TextDelta(text), new StreamEvent.StreamEnd("end_turn", 1, 1));
    }

    private List<AgentEvent> runAgent(Agent agent, ScriptedClient client, ConversationManager conv) throws Exception {
        agent.reconfigure(client, "openai", oldProvider());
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
    private List<String> captureSchemaNames() throws Exception {
        Agent agent = (Agent) field(server, "agent");
        ScriptedClient client = new ScriptedClient(List.of(textResponse("ok")));
        ConversationManager conv = new ConversationManager();
        conv.addUserMessage("ping");
        runAgent(agent, client, conv);
        return client.lastTools().stream().map(t -> String.valueOf(t.get("name"))).toList();
    }

    /** 让 Agent 真实调用一次 Glob（无匹配文件），返回对应的 ToolResultEvent。 */
    private AgentEvent.ToolResultEvent runGlob() throws Exception {
        Agent agent = (Agent) field(server, "agent");
        ScriptedClient client = new ScriptedClient(List.of(
                List.of(new StreamEvent.ToolCallComplete("t1", "Glob", Map.of("pattern", "*.never-match-xyz")),
                        new StreamEvent.StreamEnd("tool_use", 1, 1)),
                textResponse("done")));
        ConversationManager conv = new ConversationManager();
        conv.addUserMessage("ping");
        List<AgentEvent> events = runAgent(agent, client, conv);
        return events.stream()
                .filter(e -> e instanceof AgentEvent.ToolResultEvent)
                .map(e -> (AgentEvent.ToolResultEvent) e)
                .findFirst()
                .orElseThrow(() -> new AssertionError("未收到 ToolResultEvent: " + events));
    }

    private static Tool stubTool(String name) {
        return new Tool() {
            @Override
            public String name() {
                return name;
            }

            @Override
            public String description() {
                return "stub " + name;
            }

            @Override
            public ToolCategory category() {
                return ToolCategory.READ;
            }

            @Override
            public Map<String, Object> schema() {
                return Map.of(
                        "name", name,
                        "description", description(),
                        "input_schema", Map.of("type", "object", "properties", Map.of()));
            }

            @Override
            public ToolResult execute(Map<String, Object> args) {
                return ToolResult.success("stub");
            }
        };
    }

    // ── 测试 ────────────────────────────────────────────────────────────

    @Test
    void permissionModeReloadsFromConfigBroadcastsAndKeepsWhenOmitted() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        String sid = newSession();
        assertEquals("default", current().get("permissionMode"));
        assertFalse(b(current().get("plan")));

        // default -> acceptEdits：响应、/config/current、PermissionChecker、SSE 全部更新
        writeHomeConfig(yaml(newProvider(), "permission_mode: acceptEdits\n"));
        Map<String, Object> body = reloadOk();
        assertEquals("New", body.get("provider"));
        assertEquals("new-model", body.get("model"));
        assertEquals("openai-compat", body.get("protocol"));
        assertTrue(b(body.get("subagentsEnabled")));
        assertEquals("acceptEdits", body.get("permissionMode"), body.toString());
        assertFalse(b(body.get("plan")));
        assertEquals("acceptEdits", current().get("permissionMode"));
        assertFalse(b(current().get("plan")));
        PermissionChecker checker = (PermissionChecker) field(server, "permChecker");
        assertEquals(PermissionMode.ACCEPT_EDITS, checker.getMode());
        Map<String, Object> ev = lastEvent(sid, "permission_mode");
        assertNotNull(ev, "重载改变审批模式后应广播 permission_mode 事件: " + eventsOf(sid));
        assertEquals("acceptEdits", dataOf(ev).get("mode"));

        // 配置缺少 permission_mode：保持当前模式不动，不重复广播
        writeHomeConfig(yaml(newProvider(), null));
        Map<String, Object> omitted = reloadOk();
        assertEquals("acceptEdits", omitted.get("permissionMode"), omitted.toString());
        assertEquals(PermissionMode.ACCEPT_EDITS, checker.getMode());
        assertEquals(1, framesOf(eventsOf(sid), "permission_mode").size(),
                "permission_mode 未变化/缺省时不应再次广播");
        assertEquals("acceptEdits", current().get("permissionMode"));

        // acceptEdits -> bypassPermissions
        writeHomeConfig(yaml(oldProvider(), "permission_mode: bypassPermissions\n"));
        Map<String, Object> bypass = reloadOk();
        assertEquals("bypassPermissions", bypass.get("permissionMode"), bypass.toString());
        assertEquals("Old", bypass.get("provider"));
        assertEquals(PermissionMode.BYPASS, checker.getMode());
        assertEquals(2, framesOf(eventsOf(sid), "permission_mode").size());
        assertEquals("bypassPermissions", dataOf(lastEvent(sid, "permission_mode")).get("mode"));
        assertEquals("bypassPermissions", current().get("permissionMode"));
    }

    @Test
    void permissionModeReloadInPlanUpdatesPrePlanModeAndAppliesAfterExitPlanMode() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        String sid = newSession();

        // 进入 PLAN 并准备一份存在的计划文件，让 ExitPlanMode 可以真正执行
        PermissionChecker checker = (PermissionChecker) field(server, "permChecker");
        PlanFile.resetPlanPath();
        String planPath = PlanFile.getOrCreatePlanPath(workDir.toString());
        Files.createDirectories(Path.of(planPath).getParent());
        Files.writeString(Path.of(planPath), "# plan\n");
        checker.setMode(PermissionMode.PLAN);
        checker.setPlanFilePath(planPath);

        // PLAN 中重载 permission_mode=bypassPermissions：保持 PLAN，只更新 prePlanMode 并广播 permission_mode
        writeHomeConfig(yaml(newProvider(), "permission_mode: bypassPermissions\n"));
        Map<String, Object> body = reloadOk();
        assertEquals("bypassPermissions", body.get("permissionMode"), body.toString());
        assertTrue(b(body.get("plan")), "PLAN 中重载不应退出计划: " + body);
        assertEquals(PermissionMode.PLAN, checker.getMode(), "PLAN 模式不应被重载破坏");
        assertEquals(PermissionMode.BYPASS, field(server, "prePlanMode"));
        Map<String, Object> cur = current();
        assertEquals("bypassPermissions", cur.get("permissionMode"));
        assertTrue(b(cur.get("plan")));
        Map<String, Object> ev = lastEvent(sid, "permission_mode");
        assertNotNull(ev, "PLAN 中重载也应广播 permission_mode 以刷新下拉框: " + eventsOf(sid));
        assertEquals("bypassPermissions", dataOf(ev).get("mode"));
        assertTrue(framesOf(eventsOf(sid), "mode").isEmpty(), "PLAN 中重载不应广播 mode 事件");

        // ExitPlanMode 之后，配置写入的 prePlanMode 生效
        Tool exit = ((ToolRegistry) field(server, "registry")).get("ExitPlanMode");
        assertNotNull(exit);
        ToolResult result = exit.execute(Map.of());
        assertFalse(result.isError(), result.output());
        assertEquals(PermissionMode.BYPASS, checker.getMode(), "退出计划后应采用重载写入的 prePlanMode");
        assertEquals("bypassPermissions", current().get("permissionMode"));
        assertFalse(b(current().get("plan")));
        assertEquals("bypassPermissions", dataOf(lastEvent(sid, "permission_mode")).get("mode"));
        assertEquals("default", dataOf(lastEvent(sid, "mode")).get("mode"));
    }

    @Test
    void preToolUseHookHotAddAndRemoveTakesEffectInAgentRun() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);

        // 无 hook：Glob 正常执行
        AgentEvent.ToolResultEvent plain = runGlob();
        assertFalse(plain.isError(), plain.toString());
        assertEquals("No files matched the pattern.", plain.output());

        Object oldEngine = field(server, "hookEngine");

        // 热增 pre_tool_use prompt+reject hook
        writeHomeConfig(yaml(newProvider(),
                "permission_mode: default\n" + hookYaml("block-glob", "blocked by config hook")));
        Map<String, Object> body = reloadOk();
        assertEquals(1, intOf(body.get("hooks")), body.toString());
        assertEquals(1, hooksOf(current()).size());
        Object newEngine = field(server, "hookEngine");
        assertNotSame(oldEngine, newEngine, "重载应构建新的 HookEngine");
        Agent agent = (Agent) field(server, "agent");
        assertEquals(newEngine, agent.getHookEngine(), "新 HookEngine 应已挂到 Agent 上");

        AgentEvent.ToolResultEvent blocked = runGlob();
        assertTrue(blocked.isError(), "pre_tool_use reject hook 应拦截工具执行: " + blocked);
        assertTrue(blocked.output().startsWith("Rejected by hook"), blocked.output());
        assertTrue(blocked.output().contains("blocked by config hook"), blocked.output());

        // 热删（配置不再有 hooks）：旧 hook 清空，Glob 恢复可执行
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        Map<String, Object> cleared = reloadOk();
        assertEquals(0, intOf(cleared.get("hooks")), cleared.toString());
        assertEquals(0, hooksOf(current()).size());
        Object clearedEngine = field(server, "hookEngine");
        assertNotSame(newEngine, clearedEngine, "清空 hooks 也应替换 HookEngine");
        assertEquals(clearedEngine, agent.getHookEngine());
        AgentEvent.ToolResultEvent restored = runGlob();
        assertFalse(restored.isError(), "移除 hooks 后工具应恢复可执行: " + restored);
        assertEquals("No files matched the pattern.", restored.output());
    }

    @Test
    @SuppressWarnings("unchecked")
    void coordinatorForkAndSubagentsHotToggle() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        String sid = newSession();
        ToolRegistry registry = (ToolRegistry) field(server, "registry");
        AgentTool agentTool = (AgentTool) registry.get("Agent");
        assertNotNull(agentTool);

        List<String> initial = captureSchemaNames();
        assertTrue(initial.contains("Agent"), initial.toString());
        assertTrue(initial.contains("TeamCreate"), initial.toString());
        assertTrue(initial.contains("Glob"), initial.toString());
        assertEquals(Boolean.FALSE, field(agentTool, "forkDisabled"));

        // 1) coordinator 开启（配置从 false -> true 热切换）：只剩协调白名单 5 个工具；
        //    有效 fork 因有效协调者生效而关闭，但 fork 存储值（enable_fork 缺省 true）保留
        writeHomeConfig(yaml(newProvider(), "permission_mode: default\nenable_coordinator_mode: true\n"));
        Map<String, Object> coordBody = reloadOk();
        assertTrue(b(coordBody.get("coordinatorMode")), coordBody.toString());
        assertFalse(b(coordBody.get("forkEnabled")), "协调者生效时有效 fork 应为 false: " + coordBody);
        Map<String, Object> coordConfigured = (Map<String, Object>) coordBody.get("configured");
        assertTrue(b(coordConfigured.get("coordinatorMode")));
        assertTrue(b(coordConfigured.get("forkEnabled")), "enable_fork 缺省 true 的存储值应保留");
        assertTrue(b(current().get("coordinatorMode")));
        assertFalse(b(current().get("forkEnabled")));
        assertEquals(Boolean.FALSE, field(server, "forkDisabled"), "fork 存储值不应被改写");
        assertEquals(Boolean.TRUE, field(agentTool, "forkDisabled"), "有效 fork 关闭应同步到 AgentTool");
        List<String> coordNames = captureSchemaNames();
        assertEquals(COORDINATOR_TOOLS, Set.copyOf(coordNames), "coordinator 开启后应只剩白名单工具: " + coordNames);
        assertEquals(5, coordNames.size(), coordNames.toString());

        // 2) enable_fork=false：存储值变 false，响应/current 回显 forkEnabled=false
        writeHomeConfig(yaml(newProvider(),
                "permission_mode: default\nenable_coordinator_mode: true\nenable_fork: false\n"));
        Map<String, Object> forkOffBody = reloadOk();
        assertTrue(b(forkOffBody.get("coordinatorMode")));
        assertFalse(b(forkOffBody.get("forkEnabled")), forkOffBody.toString());
        assertFalse(b(((Map<String, Object>) forkOffBody.get("configured")).get("forkEnabled")));
        assertFalse(b(current().get("forkEnabled")));
        assertEquals(Boolean.TRUE, field(server, "forkDisabled"));
        assertEquals(Boolean.TRUE, field(agentTool, "forkDisabled"), "setForkDisabled 应同步到 AgentTool");
        assertEquals(COORDINATOR_TOOLS, Set.copyOf(captureSchemaNames()));

        // 3) coordinator 关、fork 开、subagents 关：有效协调者与有效 fork 均为 false；
        //    白名单解除，子智能体工具隐藏、其它工具保留；fork 存储值 true 保留
        writeHomeConfig(yaml(oldProvider(),
                "permission_mode: default\nenable_coordinator_mode: false\nenable_fork: true\nenable_subagents: false\n"));
        Map<String, Object> offBody = reloadOk();
        assertFalse(b(offBody.get("coordinatorMode")), offBody.toString());
        assertFalse(b(offBody.get("forkEnabled")), "子智能体关闭时有效 fork 应为 false: " + offBody);
        assertFalse(b(offBody.get("subagentsEnabled")), offBody.toString());
        Map<String, Object> offConfigured = (Map<String, Object>) offBody.get("configured");
        assertTrue(b(offConfigured.get("forkEnabled")), "关闭子智能体应保留 fork 存储值");
        Map<String, Object> cur = current();
        assertFalse(b(cur.get("coordinatorMode")));
        assertFalse(b(cur.get("forkEnabled")));
        assertFalse(b(cur.get("subagentsEnabled")));
        assertEquals(Boolean.FALSE, field(server, "forkDisabled"));
        assertEquals(Boolean.TRUE, field(agentTool, "forkDisabled"));
        Map<String, Object> subEvent = lastEvent(sid, "subagents");
        assertNotNull(subEvent, "subagents 变化应广播: " + eventsOf(sid));
        assertEquals(Boolean.FALSE, dataOf(subEvent).get("enabled"));
        Map<String, Object> agentSettings = lastEvent(sid, "agent_settings");
        assertNotNull(agentSettings, "开关变化应广播 agent_settings: " + eventsOf(sid));
        assertEquals(Boolean.TRUE,
                ((Map<String, Object>) dataOf(agentSettings).get("configured")).get("forkEnabled"));
        List<String> offNames = captureSchemaNames();
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(offNames.contains(tool), "关闭子智能体后不应暴露 " + tool + "，实际: " + offNames);
        }
        assertTrue(offNames.contains("Glob"), "非子智能体内建工具应保留: " + offNames);

        // 4) 全部恢复：coordinator 关、fork 开、subagents 开 → 有效 fork=true，全部工具恢复
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\nenable_subagents: true\n"));
        Map<String, Object> onBody = reloadOk();
        assertFalse(b(onBody.get("coordinatorMode")));
        assertTrue(b(onBody.get("forkEnabled")));
        assertTrue(b(onBody.get("subagentsEnabled")));
        assertEquals(Boolean.TRUE, dataOf(lastEvent(sid, "subagents")).get("enabled"));
        assertEquals(Boolean.FALSE, field(agentTool, "forkDisabled"));
        List<String> restored = captureSchemaNames();
        assertTrue(restored.containsAll(SUBAGENT_TOOLS), "恢复后应重新暴露子智能体工具: " + restored);
        assertTrue(restored.contains("Glob"), restored.toString());
    }

    @Test
    void mcpFakeToolsAndInstructionsClearedWhenReloadHasNoMcp() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        ToolRegistry registry = (ToolRegistry) field(server, "registry");
        String fake1 = McpManager.buildMcpToolName("fake", "ping");
        String fake2 = McpManager.buildMcpToolName("other", "run");
        registry.register(stubTool(fake1));
        registry.register(stubTool(fake2));
        registry.register(stubTool("custom_keep"));
        setField(server, "mcpInstructions", "# MCP Server Instructions\n\nold");
        setField(server, "mcpInstructionSeed", "# MCP Server Instructions\n\nold");
        assertNotNull(registry.get(fake1));

        // 重载到空 mcp_servers：MCP 前缀工具全部移除，非 MCP 工具与内建工具不动，旧指令清除
        writeHomeConfig(yaml(newProvider(), "permission_mode: default\n"));
        Map<String, Object> body = reloadOk();
        assertEquals(List.of(), body.get("mcpServers"), body.toString());
        assertEquals(List.of(), body.get("mcpErrors"), body.toString());
        assertEquals(0, intOf(body.get("hooks")));

        assertNull(registry.get(fake1), "旧 MCP 工具应被移除");
        assertNull(registry.get(fake2), "旧 MCP 工具应被移除");
        assertNotNull(registry.get("custom_keep"), "非 MCP 前缀工具不能被误删");
        assertNotNull(registry.get("Glob"), "内建工具不能被误删");
        assertNotNull(registry.get("Agent"), "内建工具不能被误删");
        assertEquals("", field(server, "mcpInstructions"), "无 MCP 配置时旧 MCP 指令应清空");
        assertEquals("", field(server, "mcpInstructionSeed"), "无 MCP 配置时旧 MCP 指令种子应清空");
        assertEquals(List.of(), field(server, "mcpServerNames"));
        assertEquals(List.of(), field(server, "mcpErrors"));
        assertNull(field(server, "mcpManager"), "空配置应把 mcpManager 置空");
        assertEquals(List.of(), current().get("mcpServers"));
        assertEquals(List.of(), current().get("mcpErrors"));
    }

    @Test
    void mcpConnectionFailureReportedWhileOtherConfigApplies() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        ToolRegistry registry = (ToolRegistry) field(server, "registry");
        String oldFake = McpManager.buildMcpToolName("old", "ping");
        registry.register(stubTool(oldFake));
        setField(server, "mcpInstructions", "old-mcp");
        setField(server, "mcpInstructionSeed", "old-mcp");

        String extra = "permission_mode: acceptEdits\n"
                + "enable_coordinator_mode: true\n"
                + "enable_fork: false\n"
                + hookYaml("block-glob", "blocked by config hook")
                + brokenMcpYaml();
        writeHomeConfig(yaml(newProvider(), extra));
        Map<String, Object> body = reloadOk();
        assertEquals("New", body.get("provider"));
        assertEquals("new-model", body.get("model"));
        assertEquals("openai-compat", body.get("protocol"));
        assertTrue(b(body.get("subagentsEnabled")));
        assertEquals("acceptEdits", body.get("permissionMode"), body.toString());
        assertFalse(b(body.get("plan")));
        assertTrue(b(body.get("coordinatorMode")), body.toString());
        assertFalse(b(body.get("forkEnabled")), body.toString());
        assertEquals(1, intOf(body.get("hooks")), body.toString());
        assertEquals(List.of(), body.get("mcpServers"), body.toString());
        List<?> errors = (List<?>) body.get("mcpErrors");
        assertEquals(1, errors.size(), "连接失败应记入 mcpErrors 但不使重载失败: " + errors);
        assertTrue(String.valueOf(errors.get(0)).contains("broken"), errors.toString());

        // 旧的假 MCP 工具被整体替换（失败的新服务器没有工具）；内建工具保留
        assertNull(registry.get(oldFake), "旧 MCP 工具应被移除");
        assertNotNull(registry.get("Glob"));
        assertNotNull(registry.get("Agent"));
        assertEquals("", field(server, "mcpInstructions"), "连接全部失败时旧 MCP 指令应清空");
        assertEquals("", field(server, "mcpInstructionSeed"));
        assertEquals(List.of(), field(server, "mcpServerNames"));
        List<?> serverErrors = (List<?>) field(server, "mcpErrors");
        assertEquals(1, serverErrors.size());

        // 其余配置已生效：权限、hook、fork、coordinator
        assertEquals(PermissionMode.ACCEPT_EDITS, ((PermissionChecker) field(server, "permChecker")).getMode());
        assertEquals(Boolean.TRUE, field(server, "forkDisabled"));
        AgentTool agentTool = (AgentTool) registry.get("Agent");
        assertNotNull(agentTool);
        assertTrue((Boolean) field(agentTool, "forkDisabled"));
        // coordinator 模式下 Glob 被隐藏，这里直接走 HookEngine 的可测 API 验证新 hook 已生效
        HookEngine hookEngine = (HookEngine) field(server, "hookEngine");
        assertNotNull(hookEngine);
        HookEngine.PreToolResult pre = hookEngine.runPreToolHooks("Glob", Map.of("pattern", "*.java"));
        assertTrue(pre.rejected(), "新 hook 应已生效: " + pre);
        assertTrue(pre.message() != null && pre.message().contains("blocked by config hook"),
                "hook 拒绝信息应带上配置里的 message: " + pre);

        // GET /config/current 回显同样的生效配置
        Map<String, Object> cur = current();
        assertEquals("acceptEdits", cur.get("permissionMode"));
        assertTrue(b(cur.get("coordinatorMode")));
        assertFalse(b(cur.get("forkEnabled")));
        assertEquals(1, hooksOf(cur).size());
        assertEquals(List.of("broken"), serverNamesOf(cur), "current 应回显全量 MCP 配置: " + cur.get("mcpServers"));
        List<?> curErrors = (List<?>) cur.get("mcpErrors");
        assertEquals(1, curErrors.size());
        assertTrue(String.valueOf(curErrors.get(0)).contains("broken"), curErrors.toString());
    }

    @Test
    void invalidConfig400AndBusy409KeepEffectiveStateAndOldMcp() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        newSession();
        ToolRegistry registry = (ToolRegistry) field(server, "registry");

        // 先成功应用 acceptEdits + 一个 pre_tool_use hook
        writeHomeConfig(yaml(oldProvider(),
                "permission_mode: acceptEdits\n" + hookYaml("block-glob", "blocked by config hook")));
        Map<String, Object> first = reloadOk();
        assertEquals("acceptEdits", first.get("permissionMode"));
        assertEquals(1, intOf(first.get("hooks")));
        AgentEvent.ToolResultEvent blocked = runGlob();
        assertTrue(blocked.isError(), blocked.toString());
        assertTrue(blocked.output().contains("blocked by config hook"), blocked.output());

        // 模拟旧 MCP 状态
        String fakeMcp = McpManager.buildMcpToolName("keep", "ping");
        registry.register(stubTool(fakeMcp));
        setField(server, "mcpInstructions", "old-mcp-instructions");
        setField(server, "mcpInstructionSeed", "old-mcp-instructions");

        // 400：非法配置（provider 缺 model）不改变任何生效状态
        writeHomeConfig("""
                providers:
                  - name: 'Bad'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'bad-key'
                permission_mode: acceptEdits
                """);
        HttpResponse<String> bad = request("POST", "/config/reload", null);
        assertEquals(400, bad.statusCode(), bad.body());
        Map<String, Object> badBody = json(bad);
        assertEquals(Boolean.FALSE, badBody.get("ok"), bad.body());
        assertNotNull(badBody.get("error"), bad.body());
        Map<String, Object> after400 = current();
        assertEquals("Old", after400.get("provider"));
        assertEquals("acceptEdits", after400.get("permissionMode"));
        assertEquals(1, hooksOf(after400).size());
        assertNotNull(registry.get(fakeMcp), "400 后旧 MCP 工具应继续可用");
        assertEquals("old-mcp-instructions", field(server, "mcpInstructions"));
        assertNotNull(registry.get("Glob"));
        AgentEvent.ToolResultEvent stillBlocked = runGlob();
        assertTrue(stillBlocked.isError(), "400 后旧 hook 应继续生效: " + stillBlocked);
        assertTrue(stillBlocked.output().contains("blocked by config hook"), stillBlocked.output());

        // 409：streaming 中不改变任何状态（即使配置文件已改成合法的新值）
        writeHomeConfig(yaml(newProvider(),
                "permission_mode: bypassPermissions\n" + brokenMcpYaml()));
        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("POST", "/config/reload", null);
            assertEquals(409, busy.statusCode(), busy.body());
            assertEquals(Boolean.FALSE, json(busy).get("ok"), busy.body());
            Map<String, Object> after409 = current();
            assertEquals("Old", after409.get("provider"));
            assertEquals("acceptEdits", after409.get("permissionMode"));
            assertEquals(1, hooksOf(after409).size());
            assertFalse(b(after409.get("coordinatorMode")));
            assertNotNull(registry.get(fakeMcp), "409 后旧 MCP 工具应继续可用");
            assertEquals("old-mcp-instructions", field(server, "mcpInstructions"));
            assertTrue(runGlob().isError(), "409 后旧 hook 应继续生效");
        } finally {
            server.setStreamingForTest(false);
        }

        // 流式结束后重试同一份合法配置 → 200，所有变化一次性提交
        Map<String, Object> second = reloadOk();
        assertEquals("New", second.get("provider"));
        assertEquals("bypassPermissions", second.get("permissionMode"), second.toString());
        assertEquals(0, intOf(second.get("hooks")));
        assertEquals(List.of(), second.get("mcpServers"));
        List<?> secondErrors = (List<?>) second.get("mcpErrors");
        assertEquals(1, secondErrors.size(), secondErrors.toString());
        assertNull(registry.get(fakeMcp), "成功重载后旧 MCP 工具应被移除");
        assertEquals("", field(server, "mcpInstructions"));
        assertEquals("", field(server, "mcpInstructionSeed"));
        assertEquals(PermissionMode.BYPASS, ((PermissionChecker) field(server, "permChecker")).getMode());
        AgentEvent.ToolResultEvent after = runGlob();
        assertFalse(after.isError(), "移除 hooks 后工具应恢复可执行: " + after);
        assertEquals("No files matched the pattern.", after.output());
        Map<String, Object> cur = current();
        assertEquals("bypassPermissions", cur.get("permissionMode"));
        assertEquals("New", cur.get("provider"));
        assertEquals(0, hooksOf(cur).size());
        assertEquals(List.of("broken"), serverNamesOf(cur));
        assertEquals(1, ((List<?>) cur.get("mcpErrors")).size());
    }

    @Test
    @SuppressWarnings("unchecked")
    void configCurrentExposesFullHooksMcpSandboxAndEffectiveConfigured() throws Exception {
        writeHomeConfig(yaml(oldProvider(), "permission_mode: default\n"));
        start(false, false, PermissionMode.DEFAULT, true);
        String sid = newSession();

        // 热重载到：无效组合（协调者开 + 子智能体关 + fork 开）、一个 hook、一个连接失败的 MCP、sandbox 配置
        writeHomeConfig(yaml(oldProvider(),
                "permission_mode: default\n"
                        + "enable_coordinator_mode: true\n"
                        + "enable_subagents: false\n"
                        + "enable_fork: true\n"
                        + "sandbox:\n  enabled: false\n  auto_allow: false\n  network_enabled: true\n"
                        + hookYaml("block-glob", "blocked by config hook")
                        + brokenMcpYaml()));
        Map<String, Object> body = reloadOk();

        // reload 响应：有效三值 + configured 原始三值
        assertEquals(Boolean.FALSE, body.get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, body.get("coordinatorMode"));
        assertEquals(Boolean.FALSE, body.get("forkEnabled"));
        Map<String, Object> configured = (Map<String, Object>) body.get("configured");
        assertEquals(Boolean.FALSE, configured.get("subagentsEnabled"));
        assertEquals(Boolean.TRUE, configured.get("coordinatorMode"), "协调者原始值应保留");
        assertEquals(Boolean.TRUE, configured.get("forkEnabled"), "fork 原始值应保留");
        // reload 保留旧字段：hooks 数量、mcpServers 已连接服务器名称数组、mcpErrors 字符串数组
        assertEquals(1, intOf(body.get("hooks")));
        assertEquals(List.of(), body.get("mcpServers"), "连接失败的服务器不应计入已连接名称数组");
        assertEquals(1, ((List<?>) body.get("mcpErrors")).size());

        // model 事件带有效三值（有效协调者/有效 fork 均因 subagents 关闭而失效）
        Map<String, Object> modelEvent = dataOf(lastEvent(sid, "model"));
        assertNotNull(modelEvent, "reload 应广播 model 事件: " + eventsOf(sid));
        assertEquals(Boolean.FALSE, modelEvent.get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, modelEvent.get("coordinatorMode"));
        assertEquals(Boolean.FALSE, modelEvent.get("forkEnabled"));

        Map<String, Object> cur = current();
        // /config/current 的有效三值与 configured 原始三值
        assertEquals(Boolean.FALSE, cur.get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, cur.get("coordinatorMode"));
        assertEquals(Boolean.FALSE, cur.get("forkEnabled"));
        Map<String, Object> curConfigured = (Map<String, Object>) cur.get("configured");
        assertEquals(Boolean.FALSE, curConfigured.get("subagentsEnabled"));
        assertEquals(Boolean.TRUE, curConfigured.get("coordinatorMode"));
        assertEquals(Boolean.TRUE, curConfigured.get("forkEnabled"));

        // hooks 为全量对象数组（字段对应 HookConfig，空值省略）
        List<Map<String, Object>> hooks = (List<Map<String, Object>>) cur.get("hooks");
        assertEquals(1, hooks.size(), cur.toString());
        Map<String, Object> hook = hooks.get(0);
        assertEquals("block-glob", hook.get("id"));
        assertEquals("pre_tool_use", hook.get("event"));
        assertEquals("prompt", hook.get("type"));
        assertEquals("blocked by config hook", hook.get("message"));
        assertEquals(Boolean.TRUE, hook.get("reject"));
        assertFalse(hook.containsKey("command"), "未配置的字段应省略: " + hook);

        // mcpServers 为全量对象数组（连接失败也回显配置）
        List<Map<String, Object>> servers = (List<Map<String, Object>>) cur.get("mcpServers");
        assertEquals(1, servers.size(), cur.toString());
        assertEquals("broken", servers.get(0).get("name"));
        assertEquals("http://127.0.0.1:9/mcp", servers.get(0).get("url"));
        assertFalse(servers.get(0).containsKey("command"), "未配置的字段应省略: " + servers.get(0));

        // sandbox 有效值（关闭时 enabled=false；autoAllow/networkEnabled 按配置）
        Map<String, Object> sandbox = (Map<String, Object>) cur.get("sandbox");
        assertEquals(Boolean.FALSE, sandbox.get("enabled"));
        assertEquals(Boolean.FALSE, sandbox.get("autoAllow"));
        assertEquals(Boolean.TRUE, sandbox.get("networkEnabled"));

        // attachments 现有有效配额
        Map<String, Object> attachments = (Map<String, Object>) cur.get("attachments");
        assertEquals(524288000, ((Number) attachments.get("maxWorkspaceBytes")).intValue());
        assertEquals(209715200, ((Number) attachments.get("maxSessionBytes")).intValue());

        // 新会话 connected 事件带有效三值
        String sid2 = newSession();
        Map<String, Object> connected = dataOf(lastEvent(sid2, "connected"));
        assertEquals(Boolean.FALSE, connected.get("subagentsEnabled"));
        assertEquals(Boolean.FALSE, connected.get("coordinatorMode"));
        assertEquals(Boolean.FALSE, connected.get("forkEnabled"));
    }
}
