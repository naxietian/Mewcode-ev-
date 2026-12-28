package com.mewcode.remote;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.command.CommandContext;
import com.mewcode.command.CommandRegistry;
import com.mewcode.config.HookConfig;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.Message;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.memory.MemoryManager;
import com.mewcode.memory.MemoryRecall;
import com.mewcode.permission.PermissionMode;
import com.mewcode.plan.PlanFile;
import com.mewcode.subagent.AgentTool;
import com.mewcode.subagent.SubAgentSpec;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import com.mewcode.tool.impl.InstallSkillTool;
import com.mewcode.tool.impl.LoadSkillTool;
import io.javalin.Javalin;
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
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.IntSupplier;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * P1 后端接线验收（Web/桌面模式 {@link RemoteServer} 补齐 TUI 已有能力）。
 *
 * <p>覆盖：
 * <ul>
 *   <li>启动接线：{@code /agents} 下 LoadSkill/InstallSkill 工具、skill 斜杠命令、自定义命令、
 *       自定义 Agent、memory section 注入、commands 广播、SESSION_START hook；</li>
 *   <li>自定义命令：{@code $ARGUMENTS} 展开、无占位符时追加 User Request、aliases 执行；</li>
 *   <li>{@code POST /config/reload} 后新命令 / 新 skill / 新 agent 生效且命令不重复，
 *       {@code /skills reload} 动态注册新 skill；</li>
 *   <li>AgentTool 按自定义 agent spec 运行（systemPromptOverride、model=inherit 复用父客户端）；</li>
 *   <li>自动记忆：memory section 注入与 {@code /config/reload} 刷新、无记忆时 recall prefetch
 *       快返空、{@link MemoryRecall} 选择/去重/reminder 渲染。</li>
 * </ul>
 */
class P1WiringTest {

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

    private Path homeConfigFile() {
        return homeDir.resolve(".mewcode").resolve("config.yaml");
    }

    private void writeHomeConfig(String content) throws Exception {
        Path file = homeConfigFile();
        Files.createDirectories(file.getParent());
        Files.writeString(file, content);
    }

    /** 启动服务器（含 initAgent + HTTP 层）。 */
    private void start(List<HookConfig> hooks) throws Exception {
        server = new RemoteServer(List.of(oldProvider()), List.of(), hooks, "127.0.0.1",
                false, true, homeConfigFile().toString(), PermissionMode.DEFAULT, true);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    private void writeSkill(String name, String description, String body) throws Exception {
        Path dir = workDir.resolve(".mewcode").resolve("skills").resolve(name);
        Files.createDirectories(dir);
        Files.writeString(dir.resolve("SKILL.md"),
                "---\nname: " + name + "\ndescription: " + description + "\n---\n\n" + body + "\n");
    }

    private void writeCommand(String name, String description, String extraFrontmatter, String body)
            throws Exception {
        Path dir = workDir.resolve(".mewcode").resolve("commands");
        Files.createDirectories(dir);
        StringBuilder sb = new StringBuilder("---\n");
        if (description != null) sb.append("description: ").append(description).append('\n');
        if (extraFrontmatter != null) sb.append(extraFrontmatter).append('\n');
        sb.append("---\n\n").append(body).append('\n');
        Files.writeString(dir.resolve(name + ".md"), sb.toString());
    }

    private void writeAgentFile(String name, String description, String extraFrontmatter, String prompt)
            throws Exception {
        Path dir = workDir.resolve(".mewcode").resolve("agents");
        Files.createDirectories(dir);
        StringBuilder sb = new StringBuilder("---\n");
        sb.append("name: ").append(name).append('\n');
        sb.append("description: ").append(description).append('\n');
        if (extraFrontmatter != null) sb.append(extraFrontmatter).append('\n');
        sb.append("---\n\n").append(prompt).append('\n');
        Files.writeString(dir.resolve(name + ".md"), sb.toString());
    }

    private void writeMemory(String name, String description, String type, String body) throws Exception {
        Path dir = workDir.resolve(".mewcode").resolve("memory");
        Files.createDirectories(dir);
        Files.writeString(dir.resolve(name + ".md"),
                "---\nname: " + name + "\ndescription: " + description + "\ntype: " + type
                        + "\n---\n" + body + "\n");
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
    private List<Map<String, Object>> lastCommandsFrame(String sid) throws Exception {
        List<Map<String, Object>> events = eventsOf(sid);
        for (int i = events.size() - 1; i >= 0; i--) {
            if ("commands".equals(events.get(i).get("type"))) {
                return (List<Map<String, Object>>) events.get(i).get("data");
            }
        }
        throw new AssertionError("events 中没有 commands 帧: " + events);
    }

    private static List<String> commandNames(List<Map<String, Object>> commands) {
        return commands.stream().map(c -> String.valueOf(c.get("name"))).toList();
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

    private CommandContext ctx(String args) {
        try {
            // 用生产接线构造命令上下文，验证 /memory、/skills 等内建命令确实读到服务端状态
            Method build = RemoteServer.class.getDeclaredMethod("buildCommandContext", String.class);
            build.setAccessible(true);
            return (CommandContext) build.invoke(server, args);
        } catch (ReflectiveOperationException e) {
            throw new RuntimeException(e);
        }
    }

    private static void awaitFileContains(Path file, String expected) throws Exception {
        long deadline = System.currentTimeMillis() + 10_000;
        String content = "";
        while (System.currentTimeMillis() < deadline) {
            if (Files.isRegularFile(file)) {
                // Windows 无 Git Bash 时 HookEngine 走 PowerShell，echo 重定向会写 UTF-16LE；
                // 按 BOM/零字节兼容两种编码。
                byte[] bytes = Files.readAllBytes(file);
                content = decodeText(bytes);
                if (content.contains(expected)) return;
            }
            Thread.sleep(100);
        }
        throw new AssertionError("等待 hook 输出超时: " + file + " 实际内容=" + content);
    }

    private static String decodeText(byte[] bytes) {
        boolean utf16 = (bytes.length >= 2 && (bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xFE)
                || (bytes.length >= 2 && bytes[1] == 0);
        String s = utf16
                ? new String(bytes, java.nio.charset.StandardCharsets.UTF_16LE)
                : new String(bytes, java.nio.charset.StandardCharsets.UTF_8);
        return s.startsWith("\uFEFF") ? s.substring(1) : s;
    }

    /** 记录最后一次 stream 对话的假 LLM。 */
    private static final class CapturingClient implements LlmClient {
        volatile List<Message> lastConversation = List.of();

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            lastConversation = List.copyOf(conv.getMessages());
            BlockingQueue<StreamEvent> queue = new LinkedBlockingQueue<>();
            queue.add(new StreamEvent.TextDelta("inherited-ok"));
            queue.add(new StreamEvent.StreamEnd("end_turn", 1, 1));
            return queue;
        }

        @Override
        public void setSystemPrompt(String prompt) {
        }
    }

    // ── 测试 ────────────────────────────────────────────────────────────

    @Test
    void startupWiresSkillsCommandsAgentsMemoryAndHooks() throws Exception {
        writeHomeConfig(yaml(oldProvider(), null));
        writeSkill("demo-skill", "Demo skill for P1", "Follow these demo steps.");
        writeCommand("hello", "Greet someone", "argument-hint: \"<name>\"\naliases: [hi, hey]",
                "Say hello to $ARGUMENTS in a friendly way.");
        writeCommand("plain", "Plain command", null, "Plain body line.");
        writeAgentFile("p1-helper", "P1 helper agent",
                "model: fake-model-x\ntools: [ReadFile, Grep]\nmaxTurns: 7",
                "You are the P1 helper agent.");
        writeAgentFile("p1-inherit", "P1 inherit agent",
                "model: inherit\ntools: [ReadFile, Grep]",
                "You are the P1 inherit agent.");
        writeMemory("p1-memory", "remembers P1 wiring", "project", "P1 memory body.");

        Path hookOut = tempDir.resolve("hook-session-start.txt");
        HookConfig hook = new HookConfig();
        hook.setId("p1-session-start");
        hook.setEvent("session_start");
        hook.setType("command");
        hook.setCommand("echo session_start_hook_ran > \""
                + hookOut.toAbsolutePath().toString().replace('\\', '/') + "\"");
        start(List.of(hook));

        // 1) Skills 工具注册
        ToolRegistry registry = (ToolRegistry) field(server, "registry");
        Tool loadSkill = registry.get("LoadSkill");
        Tool installSkill = registry.get("InstallSkill");
        assertNotNull(loadSkill, "LoadSkill 工具应已注册");
        assertNotNull(installSkill, "InstallSkill 工具应已注册");
        assertTrue(loadSkill instanceof LoadSkillTool);
        assertTrue(installSkill instanceof InstallSkillTool);
        ToolResult loaded = loadSkill.execute(Map.of("name", "demo-skill"));
        assertFalse(loaded.isError(), loaded.output());
        assertTrue(loaded.output().contains("# Skill: demo-skill"), loaded.output());
        assertTrue(loaded.output().contains("Follow these demo steps."), loaded.output());

        // 2) 自定义命令 + skill 命令 + 别名/参数展开
        CommandRegistry cmdRegistry = (CommandRegistry) field(server, "cmdRegistry");
        assertTrue(cmdRegistry.find("hello").isPresent());
        assertTrue(cmdRegistry.find("hi").isPresent(), "alias hi 应可解析");
        assertTrue(cmdRegistry.find("plain").isPresent());
        assertTrue(cmdRegistry.find("demo-skill").isPresent(), "skill 斜杠命令应已注册");
        assertTrue(cmdRegistry.find("memory").isPresent(), "内建 /memory 命令不应丢失");
        assertEquals("Say hello to P1 tester in a friendly way.",
                cmdRegistry.execute("hello", ctx("P1 tester")));
        assertEquals("Say hello to Ann in a friendly way.",
                cmdRegistry.execute("hi", ctx("Ann")));
        String plainOut = cmdRegistry.execute("plain", ctx("extra args"));
        assertTrue(plainOut.contains("Plain body line."), plainOut);
        assertTrue(plainOut.contains("## User Request"), plainOut);
        assertTrue(plainOut.contains("extra args"), plainOut);
        String skillOut = cmdRegistry.execute("demo-skill", ctx(""));
        assertTrue(skillOut.contains("Follow these demo steps."), skillOut);
        assertTrue(cmdRegistry.execute("memory", ctx("")).contains("p1-memory"));

        // 3) 自定义 Agent 注入 AgentTool
        AgentTool agentTool = (AgentTool) registry.get("Agent");
        assertNotNull(agentTool);
        @SuppressWarnings("unchecked")
        Map<String, SubAgentSpec> specs = (Map<String, SubAgentSpec>) field(agentTool, "agentSpecs");
        assertNotNull(specs, "AgentTool.agentSpecs 应已注入");
        assertTrue(specs.keySet().containsAll(
                Set.of("general-purpose", "plan", "explore", "p1-helper", "p1-inherit")), specs.keySet().toString());
        SubAgentSpec helper = specs.get("p1-helper");
        assertEquals(7, helper.maxTurns());
        assertEquals("fake-model-x", helper.model());
        assertEquals(List.of("ReadFile", "Grep"), helper.tools());
        assertTrue(helper.systemPromptOverride().contains("P1 helper agent"), helper.systemPromptOverride());
        assertEquals("inherit", specs.get("p1-inherit").model());

        // 4) 自定义 agent model 解析：未知 model 生成 side client；inherit/null 回退父 client
        Method resolve = RemoteServer.class.getDeclaredMethod("resolveSubagentModel", String.class);
        resolve.setAccessible(true);
        assertNotNull(resolve.invoke(server, "fake-model-x"), "非 inherit model 应解析出独立客户端");
        assertNull(resolve.invoke(server, "inherit"));
        assertNull(resolve.invoke(server, new Object[]{null}));
        assertNull(resolve.invoke(server, ""));

        // 5) memory section 与 skillSection 注入 Agent
        Agent agent = (Agent) field(server, "agent");
        String memoryContent = (String) field(agent, "memoryContent");
        assertTrue(memoryContent.contains("[project] p1-memory \u2014 remembers P1 wiring"), memoryContent);
        String skillSection = (String) field(agent, "skillSection");
        assertTrue(skillSection.contains("demo-skill"), skillSection);
        @SuppressWarnings("unchecked")
        Supplier<String> deltaFn = (Supplier<String>) field(agent, "skillDeltaFn");
        assertNotNull(deltaFn);
        assertTrue(deltaFn.get().isEmpty(), "启动时已补发的 skill 不应重复出现在 delta 中");

        // 6) commands 事件包含自定义命令与 skill 命令
        String sid = newSession();
        List<String> names = commandNames(lastCommandsFrame(sid));
        assertTrue(names.containsAll(List.of("hello", "plain", "demo-skill", "memory", "skills")), names.toString());

        // 7) SESSION_START hook 执行并写入文件
        awaitFileContains(hookOut, "session_start_hook_ran");
    }

    @Test
    void customCommandsExpandArgumentsAndAliases() throws Exception {
        writeHomeConfig(yaml(oldProvider(), null));
        writeCommand("greet", "Greet with args", "aliases: [hi, hey]",
                "Say hello to $ARGUMENTS in a friendly way.");
        writeCommand("note", "Note body", null, "Plain body line.");
        start(List.of());

        CommandRegistry registry = (CommandRegistry) field(server, "cmdRegistry");
        assertEquals("Say hello to P1 tester in a friendly way.", registry.execute("greet", ctx("P1 tester")));
        assertTrue(registry.find("hi").isPresent());
        assertTrue(registry.find("hey").isPresent());
        assertEquals("Say hello to Ann in a friendly way.", registry.execute("hi", ctx("Ann")));
        assertEquals("Say hello to Bob in a friendly way.", registry.execute("hey", ctx("Bob")));

        String noPlaceholder = registry.execute("note", ctx("extra args"));
        assertTrue(noPlaceholder.contains("Plain body line."), noPlaceholder);
        assertTrue(noPlaceholder.contains("## User Request"), noPlaceholder);
        assertTrue(noPlaceholder.contains("extra args"), noPlaceholder);
        assertEquals("Plain body line.", registry.execute("note", ctx("")).strip());
    }

    @Test
    void configReloadWiresNewCommandsSkillsAndAgents() throws Exception {
        writeHomeConfig(yaml(oldProvider(), null));
        start(List.of());
        String sid = newSession();

        // reload 前不存在
        CommandRegistry before = (CommandRegistry) field(server, "cmdRegistry");
        assertTrue(before.find("late-cmd").isEmpty());
        assertTrue(before.find("late-skill").isEmpty());

        writeSkill("late-skill", "Late skill", "Late skill body.");
        writeCommand("late-cmd", "Late command", "aliases: [lc]", "Late $ARGUMENTS");
        writeAgentFile("p1-late", "Late agent", "model: late-model\ntools: [ReadFile]",
                "You are the late agent.");
        reloadOk();

        CommandRegistry after = (CommandRegistry) field(server, "cmdRegistry");
        assertTrue(after.find("late-cmd").isPresent(), "reload 后应注册新命令");
        assertTrue(after.find("late-skill").isPresent(), "reload 后应注册新 skill 命令");
        assertEquals("Late value", after.execute("late-cmd", ctx("value")));

        AgentTool agentTool = (AgentTool) ((ToolRegistry) field(server, "registry")).get("Agent");
        @SuppressWarnings("unchecked")
        Map<String, SubAgentSpec> specs = (Map<String, SubAgentSpec>) field(agentTool, "agentSpecs");
        assertNotNull(specs);
        assertTrue(specs.containsKey("p1-late"), "reload 后应加载新 agent: " + specs.keySet());
        assertEquals("late-model", specs.get("p1-late").model());
        assertTrue(specs.get("p1-late").systemPromptOverride().contains("late agent"));

        List<String> names = commandNames(lastCommandsFrame(sid));
        assertTrue(names.contains("late-cmd"), names.toString());
        assertTrue(names.contains("late-skill"), names.toString());
        assertEquals(names.size(), Set.copyOf(names).size(), "commands 不应重复: " + names);

        // 动态新装 skill：/skills reload 应注册新命令并广播
        writeSkill("extra-skill", "Extra skill", "Extra skill body.");
        String reloaded = after.execute("skills", ctx("reload"));
        assertTrue(reloaded.contains("Skills reloaded."), reloaded);
        assertTrue(reloaded.contains("2 skill(s) available."), reloaded);
        // /skills reload 整体重建命令表并替换服务端 cmdRegistry，需重新读取字段
        CommandRegistry afterReload = (CommandRegistry) field(server, "cmdRegistry");
        assertTrue(afterReload.find("extra-skill").isPresent(), "动态 skill 应注册斜杠命令");
        assertTrue(afterReload.find("late-cmd").isPresent(), "重建后旧自定义命令不应丢失");
        List<String> namesAfter = commandNames(lastCommandsFrame(sid));
        assertTrue(namesAfter.contains("extra-skill"), namesAfter.toString());
        assertTrue(namesAfter.contains("late-skill"), namesAfter.toString());
        assertEquals(namesAfter.size(), Set.copyOf(namesAfter).size(), "commands 不应重复: " + namesAfter);
    }

    @Test
    void agentToolRunsCustomAgentSpec() throws Exception {
        writeHomeConfig(yaml(oldProvider(), null));
        writeAgentFile("p1-inherit", "P1 inherit agent",
                "model: inherit\ntools: [ReadFile, Grep]",
                "You are the P1 inherit agent.");
        start(List.of());

        ToolRegistry registry = (ToolRegistry) field(server, "registry");
        AgentTool agentTool = (AgentTool) registry.get("Agent");
        CapturingClient fake = new CapturingClient();
        Field clientField = AgentTool.class.getDeclaredField("client");
        clientField.setAccessible(true);
        clientField.set(agentTool, fake);

        ToolResult result = agentTool.execute(Map.of(
                "description", "custom p1 agent",
                "prompt", "say hi",
                "subagent_type", "p1-inherit"));
        assertFalse(result.isError(), result.output());
        assertTrue(result.output().contains("inherited-ok"), result.output());
        String conversation = fake.lastConversation.stream()
                .map(m -> m.getContent() == null ? "" : m.getContent())
                .collect(Collectors.joining("\n"));
        assertTrue(conversation.contains("P1 inherit agent"),
                "自定义 agent 的 systemPromptOverride 应注入子对话: " + conversation);
        assertTrue(conversation.contains("say hi"), conversation);
    }

    @Test
    void memorySectionAndRecallWiring() throws Exception {
        writeHomeConfig(yaml(oldProvider(), null));
        start(List.of());

        // 无记忆文件时 prefetch 直接返回空结果（不触网）
        Method prefetch = RemoteServer.class.getDeclaredMethod("prefetchRelevantMemories", String.class);
        prefetch.setAccessible(true);
        @SuppressWarnings("unchecked")
        CompletableFuture<MemoryRecall.RecallResult> future =
                (CompletableFuture<MemoryRecall.RecallResult>) prefetch.invoke(server, "anything");
        MemoryRecall.RecallResult empty = future.get(10, TimeUnit.SECONDS);
        assertNotNull(empty);
        assertTrue(empty.paths().isEmpty(), "无记忆文件时不应返回 memories");
        assertEquals("", empty.reminder());

        writeMemory("p1-memory", "remembers P1 wiring", "project", "P1 memory body.");

        // /config/reload 重建 memory section 并写回 agent
        reloadOk();
        Agent agent = (Agent) field(server, "agent");
        String memoryContent = (String) field(agent, "memoryContent");
        assertTrue(memoryContent.contains("[project] p1-memory \u2014 remembers P1 wiring"), memoryContent);

        MemoryManager manager = (MemoryManager) field(server, "memoryManager");
        assertTrue(manager.getMemories().stream().anyMatch(m -> m.contains("p1-memory")),
                manager.getMemories().toString());

        // selector 选择 + surfaced 去重 + reminder 渲染
        List<MemoryRecall.RelevantMemory> selected = MemoryRecall.findRelevantMemories(
                "p1", manager.userMemDir(), manager.projectMemDir(), List.of(), Set.of(),
                (systemPrompt, userMessage) -> "{\"selected_memories\":[\"p1-memory.md\"]}");
        assertEquals(1, selected.size(), selected.toString());
        assertTrue(selected.get(0).path().endsWith("p1-memory.md"), selected.get(0).path());

        MemoryRecall.RecallResult result = MemoryRecall.RecallResult.of(selected);
        assertTrue(result.reminder().contains("P1 memory body."), result.reminder());
        assertEquals(1, result.paths().size());

        List<MemoryRecall.RelevantMemory> afterSurfaced = MemoryRecall.findRelevantMemories(
                "p1", manager.userMemDir(), manager.projectMemDir(), List.of(),
                Set.of(result.paths().get(0)),
                (systemPrompt, userMessage) -> {
                    throw new AssertionError("候选已被 surfaced 过滤，不应调用 selector");
                });
        assertTrue(afterSurfaced.isEmpty());
    }
}
