package com.mewcode;

import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.config.AppConfig;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.permission.PermissionMode;
import com.mewcode.tui.ChatMessage;
import com.mewcode.tui.MewCodeModel;
import com.mewcode.tui.tea.KeyPressMessage;
import com.mewcode.tui.tea.WindowSizeMessage;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * TUI 交互模式遵循 {@code config.yaml} 的端到端接线测试。
 *
 * <p>走真实启动路径：{@code ConfigLoader.load} → {@link MewCode#createTuiModel} → 首次
 * {@code update(WindowSizeMessage)} 触发 {@code initializeProvider()}，然后检查生产代码
 * 建出的 {@link Agent} 的审批模式与真实发给模型工具列表。测试用临时 {@code user.home} /
 * {@code user.dir}，不污染真实用户目录。
 */
class TuiConfigWiringTest {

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
    private int configSeq;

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
        System.setProperty("user.dir", previousUserDir);
        System.setProperty("user.home", previousUserHome);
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

    private static String yaml(String permissionMode, Boolean subagents) {
        StringBuilder sb = new StringBuilder("providers:\n");
        sb.append("  - name: 'Acme'\n");
        sb.append("    protocol: openai\n");
        sb.append("    base_url: 'http://127.0.0.1:9/v1'\n");
        sb.append("    api_key: 'test-key'\n");
        sb.append("    model: 'm1'\n");
        sb.append("    context_window: 4096\n");
        sb.append("    max_output_tokens: 512\n");
        if (permissionMode != null) sb.append("permission_mode: ").append(permissionMode).append('\n');
        if (subagents != null) sb.append("enable_subagents: ").append(subagents).append('\n');
        return sb.toString();
    }

    private AppConfig config(String permissionMode, Boolean subagents) throws Exception {
        Path file = tempDir.resolve("config-" + (++configSeq) + ".yaml");
        Files.writeString(file, yaml(permissionMode, subagents));
        return ConfigLoader.load(file.toString());
    }

    /** 走生产入口创建 TUI 模型，并像 Program 启动时那样送一个 WindowSizeMessage 完成初始化。 */
    private static MewCodeModel startTui(AppConfig config) {
        var model = MewCode.createTuiModel(config);
        model.update(new WindowSizeMessage(80, 24));
        return model;
    }

    /** 直接用带启动参数的构造器创建（验证构造器自身对 plan 的归一化）。 */
    private static MewCodeModel startTui(PermissionMode initialMode, boolean subagents) {
        var model = new MewCodeModel(List.of(provider()), null, null, false, false,
                initialMode, subagents);
        model.update(new WindowSizeMessage(80, 24));
        return model;
    }

    @SuppressWarnings("unchecked")
    private static String initErrors(MewCodeModel model) throws Exception {
        Field f = MewCodeModel.class.getDeclaredField("chatMessages");
        f.setAccessible(true);
        List<ChatMessage> messages = (List<ChatMessage>) f.get(model);
        return messages.stream().filter(m -> "error".equals(m.role))
                .map(m -> m.content).toList().toString();
    }

    private static Agent agentOf(MewCodeModel model) throws Exception {
        Agent agent = (Agent) field(model, "agent");
        assertNotNull(agent, "TUI 未完成初始化: " + initErrors(model));
        return agent;
    }

    private static Object field(Object target, String name) throws Exception {
        Field f = target.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.get(target);
    }

    // ── 权限模式 ────────────────────────────────────────────────────────

    @Test
    void tui初始权限模式跟随acceptEdits配置() throws Exception {
        var agent = agentOf(startTui(config("acceptEdits", null)));
        assertEquals(PermissionMode.ACCEPT_EDITS, agent.getChecker().getMode());
    }

    @Test
    void tui初始权限模式跟随bypassPermissions配置() throws Exception {
        var agent = agentOf(startTui(config("bypassPermissions", null)));
        assertEquals(PermissionMode.BYPASS, agent.getChecker().getMode());
    }

    @Test
    void tui初始权限模式对缺省空值非法和plan都回退Default() throws Exception {
        record Case(String label, String permissionMode) {
        }
        var cases = List.of(
                new Case("缺省", null),
                new Case("空串", ""),
                new Case("default", "default"),
                new Case("plan", "plan"),
                new Case("未知值", "bogus"));
        for (var c : cases) {
            var agent = agentOf(startTui(config(c.permissionMode(), null)));
            assertEquals(PermissionMode.DEFAULT, agent.getChecker().getMode(),
                    "permission_mode=" + c.label() + " 应回退 DEFAULT");
        }
    }

    @Test
    void tui构造器不会以plan作为启动模式() throws Exception {
        var agent = agentOf(startTui(PermissionMode.PLAN, true));
        assertEquals(PermissionMode.DEFAULT, agent.getChecker().getMode(),
                "plan 只是会话内临时状态，不能作为启动模式");
    }

    @Test
    void tui从配置的初始模式继续切换模式且退出plan恢复初始模式() throws Exception {
        var model = startTui(config("acceptEdits", null));
        var checker = agentOf(model).getChecker();
        assertEquals(PermissionMode.ACCEPT_EDITS, checker.getMode());

        // shift+tab：ACCEPT_EDITS -> PLAN，并记住进入 plan 前的模式
        model.update(new KeyPressMessage("shift+tab", new char[0]));
        assertEquals(PermissionMode.PLAN, checker.getMode());
        assertEquals(PermissionMode.ACCEPT_EDITS, field(model, "prePlanMode"),
                "退出 plan 时应恢复到配置的初始模式，而不是 DEFAULT");

        // 后续切换保持原有顺序：PLAN -> BYPASS -> DEFAULT -> ACCEPT_EDITS
        model.update(new KeyPressMessage("shift+tab", new char[0]));
        assertEquals(PermissionMode.BYPASS, checker.getMode());
        model.update(new KeyPressMessage("shift+tab", new char[0]));
        assertEquals(PermissionMode.DEFAULT, checker.getMode());
        model.update(new KeyPressMessage("shift+tab", new char[0]));
        assertEquals(PermissionMode.ACCEPT_EDITS, checker.getMode());
    }

    // ── 子 Agent 开关 ───────────────────────────────────────────────────

    @Test
    void tui开启或未配置子Agent时暴露子Agent工具() throws Exception {
        for (Boolean flag : new Boolean[]{true, null}) {
            var agent = agentOf(startTui(config(null, flag)));
            List<String> names = captureToolNames(agent);
            for (String tool : SUBAGENT_TOOLS) {
                assertTrue(names.contains(tool),
                        "enable_subagents=" + flag + " 时应暴露 " + tool + "，实际: " + names);
            }
            assertTrue(names.containsAll(TODO_TOOLS),
                    "enable_subagents=" + flag + " 时 todo 工具仍应可用，实际: " + names);
        }
    }

    @Test
    void tui关闭子Agent时不暴露子Agent工具() throws Exception {
        var agent = agentOf(startTui(config(null, false)));
        List<String> names = captureToolNames(agent);
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(names.contains(tool),
                    "enable_subagents: false 时不应暴露 " + tool + "，实际: " + names);
        }
        assertTrue(names.containsAll(TODO_TOOLS),
                "关闭子 Agent 后 todo 工具仍应可用，实际: " + names);
        assertTrue(names.containsAll(List.of("ReadFile", "WriteFile", "EditFile", "Bash", "Glob", "Grep")),
                "关闭子 Agent 不应影响其它内置工具，实际: " + names);
    }

    @Test
    void tui清空会话后仍保持关闭子Agent工具() throws Exception {
        var model = startTui(config(null, false));
        var agent = agentOf(model);
        assertFalse(captureToolNames(agent).contains("Agent"), "初始化后不应暴露 Agent");

        Method execute = MewCodeModel.class.getDeclaredMethod("executeSlashCommand",
                com.mewcode.command.Command.class, String.class);
        execute.setAccessible(true);
        var clear = new com.mewcode.command.Command(
                "clear", "Clear conversation and start fresh",
                new String[]{}, com.mewcode.command.Command.CommandType.LOCAL_UI, false);
        execute.invoke(model, clear, "");

        List<String> afterClear = captureToolNames(agent);
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(afterClear.contains(tool),
                    "/clear 后仍不应暴露 " + tool + "，实际: " + afterClear);
        }
        assertTrue(afterClear.containsAll(TODO_TOOLS),
                "/clear 后 todo 工具仍应可用，实际: " + afterClear);
    }

    @Test
    void tui仅有效协调者收窄工具且关闭子Agent时不做白名单() throws Exception {
        // enable_coordinator_mode: true 但 enable_subagents: false：有效协调者=false，
        // 只隐藏子智能体 / 团队工具，不能把其它工具白名单掉。
        Path coordOffFile = tempDir.resolve("config-coord-off.yaml");
        Files.writeString(coordOffFile, yaml(null, false) + "enable_coordinator_mode: true\n");
        List<String> coordOffNames = captureToolNames(agentOf(startTui(ConfigLoader.load(coordOffFile.toString()))));
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(coordOffNames.contains(tool),
                    "子 Agent 关闭时不应暴露 " + tool + "，实际: " + coordOffNames);
        }
        assertTrue(coordOffNames.containsAll(List.of("ReadFile", "Bash", "Glob")),
                "关闭子 Agent 后非子智能体工具应保留，实际: " + coordOffNames);
        assertTrue(coordOffNames.containsAll(TODO_TOOLS),
                "关闭子 Agent 后 todo 工具应保留，实际: " + coordOffNames);

        // 子智能体 + 协调者都开启：收窄到协调者白名单（5 个）
        Path coordOnFile = tempDir.resolve("config-coord-on.yaml");
        Files.writeString(coordOnFile, yaml(null, true) + "enable_coordinator_mode: true\n");
        List<String> coordOnNames = captureToolNames(agentOf(startTui(ConfigLoader.load(coordOnFile.toString()))));
        assertEquals(java.util.Set.of("Agent", "SendMessage", "TaskStop", "SyntheticOutput", "TeamDelete"),
                java.util.Set.copyOf(coordOnNames), "有效协调者开启后应只剩白名单工具: " + coordOnNames);
        assertEquals(5, coordOnNames.size(), coordOnNames.toString());
    }

    // ── 捕获真实发给模型的工具列表 ─────────────────────────────────────

    private static List<String> captureToolNames(Agent agent) throws Exception {
        ScriptedClient client = new ScriptedClient(List.of(List.of(
                new StreamEvent.TextDelta("ok"),
                new StreamEvent.StreamEnd("end_turn", 1, 1))));
        ConversationManager conv = new ConversationManager();
        conv.addUserMessage("ping");
        BlockingQueue<AgentEvent> queue = new LinkedBlockingQueue<>();
        agent.reconfigure(client, "openai", provider());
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
        return toolNames(client.lastTools());
    }

    private static List<String> toolNames(List<Map<String, Object>> tools) {
        return tools.stream().map(t -> String.valueOf(t.get("name"))).toList();
    }

    /** 固定脚本的 LlmClient：记录每次请求的 tools，并依次吐出预设的流事件。 */
    private static final class ScriptedClient implements LlmClient {
        private final List<List<StreamEvent>> responses;
        private final List<List<Map<String, Object>>> toolsSnapshots = new ArrayList<>();

        ScriptedClient(List<List<StreamEvent>> responses) {
            this.responses = responses;
        }

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv,
                                                 List<Map<String, Object>> tools) {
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
}
