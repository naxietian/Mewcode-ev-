package com.mewcode.subagent;

import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.agent.AgentInteractionHandler;
import com.mewcode.agent.InteractionRelay;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.Message;
import com.mewcode.conversation.ToolPairing;
import com.mewcode.conversation.ToolResultBlock;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.permission.PermissionMode;
import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;
import com.mewcode.teams.TeamManager;
import com.mewcode.teams.TeammateRunner;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * 子 Agent 逐次审批端到端测试：ACCEPT_EDITS 下 sync / background / fork / 进程内队友
 * 的 Bash 调用必须作为 PermissionRequestEvent 转发给父级 handler；没有 handler 时
 * fail-closed 拒绝而不是静默放行；DEFAULT 的只读收窄与 BYPASS 的自动放行不被破坏。
 */
class SubAgentApprovalFlowTest {

    private static final String BASH_COMMAND = "touch out.txt";

    // ── 测试替身 ─────────────────────────────────────────────────────────

    /** 不真正执行命令的 Bash 替身，只记录调用次数。 */
    private static final class FakeBash implements Tool {
        final AtomicInteger runs = new AtomicInteger();

        @Override public String name() { return "Bash"; }
        @Override public String description() { return "fake bash"; }
        @Override public ToolCategory category() { return ToolCategory.COMMAND; }
        @Override public Map<String, Object> schema() { return Map.of("type", "object"); }

        @Override
        public ToolResult execute(Map<String, Object> args) {
            runs.incrementAndGet();
            return ToolResult.success("ran:" + args.get("command"));
        }
    }

    /** 按脚本逐轮返回事件的假客户端，记录每次调用看到的对话。 */
    private static final class ScriptedClient implements LlmClient {
        private final List<List<StreamEvent>> scripts;
        private int callIdx = 0;
        volatile ConversationManager lastConv;

        @SafeVarargs
        ScriptedClient(List<StreamEvent>... turns) {
            this.scripts = new ArrayList<>(List.of(turns));
        }

        static List<StreamEvent> bashCall(String command) {
            return List.of(
                    new StreamEvent.ToolCallComplete("t1", "Bash", Map.of("command", command)),
                    new StreamEvent.StreamEnd("tool_use", 1, 1));
        }

        static List<StreamEvent> endTurn() {
            return List.of(new StreamEvent.TextDelta("done"), new StreamEvent.StreamEnd("end_turn", 1, 1));
        }

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            lastConv = conv;
            var q = new LinkedBlockingQueue<StreamEvent>();
            List<StreamEvent> script = callIdx < scripts.size()
                    ? scripts.get(callIdx++)
                    : endTurn();
            q.addAll(script);
            return q;
        }

        @Override public void setSystemPrompt(String prompt) {}
    }

    /** 记录收到的审批 / 追问事件并按预设答复完成 future 的 handler。 */
    private static final class RecordingHandler implements AgentInteractionHandler {
        final List<AgentEvent.PermissionRequestEvent> permissionEvents = Collections.synchronizedList(new ArrayList<>());
        final List<AgentEvent.AskUserRequestEvent> askEvents = Collections.synchronizedList(new ArrayList<>());
        private final Function<AgentEvent.PermissionRequestEvent, PermissionReply> reply;

        RecordingHandler(PermissionReply fixed) {
            this(e -> fixed);
        }

        RecordingHandler(Function<AgentEvent.PermissionRequestEvent, PermissionReply> reply) {
            this.reply = reply;
        }

        @Override
        public void onPermissionRequest(AgentEvent.PermissionRequestEvent e) {
            permissionEvents.add(e);
            e.future().complete(reply.apply(e));
        }

        @Override
        public void onAskUserRequest(AgentEvent.AskUserRequestEvent e) {
            askEvents.add(e);
            e.future().complete(Map.of());
        }
    }

    private static ToolRegistry registryWith(FakeBash bash) {
        var registry = new ToolRegistry();
        registry.register(bash);
        return registry;
    }

    private static AgentTool agentTool(LlmClient client, ToolRegistry registry, Path projectRoot,
                                       PermissionMode mode, AgentInteractionHandler handler) {
        var tool = new AgentTool(client, registry, "anthropic", new ProviderConfig());
        tool.setPermissionChecker(new PermissionChecker(mode, projectRoot));
        tool.setTaskManager(new SubAgentTaskManager());
        if (handler != null) tool.setInteractionHandler(handler);
        return tool;
    }

    private static Map<String, Object> syncArgs() {
        return Map.of("description", "worker", "prompt", "run bash", "subagent_type", "general-purpose");
    }

    private static Map<String, Object> backgroundArgs() {
        return Map.of("description", "worker", "prompt", "run bash",
                "subagent_type", "general-purpose", "run_in_background", true);
    }

    private static String taskIdFrom(ToolResult result) {
        var m = Pattern.compile("task (task_\\d+)").matcher(result.output());
        assertTrue(m.find(), "result should mention a task id, was: " + result.output());
        return m.group(1);
    }

    private static void await(String what, BooleanSupplier condition) throws InterruptedException {
        long deadline = System.currentTimeMillis() + 10_000;
        while (System.currentTimeMillis() < deadline) {
            if (condition.getAsBoolean()) return;
            Thread.sleep(20);
        }
        fail("timed out waiting for " + what);
    }

    /** 对话里所有 tool_result 的文本拼接。 */
    private static String toolResultText(ConversationManager conv) {
        assertNotNull(conv, "fake client never saw the conversation");
        var sb = new StringBuilder();
        for (Message m : conv.getMessages()) {
            if (m.getToolResults() == null) continue;
            for (ToolResultBlock tr : m.getToolResults()) sb.append(tr.content()).append('\n');
        }
        return sb.toString();
    }

    private static void awaitTaskCompleted(SubAgentTaskManager mgr, String taskId) throws InterruptedException {
        await("task " + taskId + " to complete", () -> {
            var t = mgr.getTask(taskId);
            return t != null && (t.status() == SubAgentTaskManager.TaskStatus.COMPLETED
                    || t.status() == SubAgentTaskManager.TaskStatus.FAILED);
        });
        var t = mgr.getTask(taskId);
        assertEquals(SubAgentTaskManager.TaskStatus.COMPLETED, t.status(),
                "task should complete successfully, error=" + t.error());
    }

    // ── InteractionRelay 单元测试 ────────────────────────────────────────

    @Test
    void relayWithoutHandlerFailClosesBothRequestKinds() {
        var relay = new InteractionRelay(null);

        var perm = new AgentEvent.PermissionRequestEvent(
                "Bash", "run command", "", new CompletableFuture<>());
        relay.forward(perm);
        assertTrue(perm.future().isDone(), "permission future must be completed, not left dangling");
        assertEquals(PermissionResponse.DENY, perm.future().join().response());
        assertEquals(InteractionRelay.NO_UI_DENY_FEEDBACK, perm.future().join().feedback());
        assertFalse(relay.hasPending());

        var ask = new AgentEvent.AskUserRequestEvent(List.of(), new CompletableFuture<>());
        relay.forward(ask);
        assertTrue(ask.future().isDone());
        assertEquals(Map.of(), ask.future().join());
        assertFalse(relay.hasPending());
    }

    @Test
    void relayTracksPendingAndReleasesOnCompletion() {
        var pendingEvent = new CompletableFuture<AgentEvent.PermissionRequestEvent>();
        var relay = new InteractionRelay(new AgentInteractionHandler() {
            @Override
            public void onPermissionRequest(AgentEvent.PermissionRequestEvent e) {
                pendingEvent.complete(e);
            }

            @Override
            public void onAskUserRequest(AgentEvent.AskUserRequestEvent e) {}
        });

        var e = new AgentEvent.PermissionRequestEvent("Bash", "run", "", new CompletableFuture<>());
        relay.forward(e);
        assertTrue(relay.hasPending(), "pending approval must be visible to the poll loop");
        assertNotNull(pendingEvent.join());
        e.future().complete(PermissionReply.of(PermissionResponse.ALLOW));
        assertFalse(relay.hasPending(), "completion must release the pending count");
    }

    @Test
    void relayHandlerFailureFallsBackToDeny() {
        var relay = new InteractionRelay(new AgentInteractionHandler() {
            @Override
            public void onPermissionRequest(AgentEvent.PermissionRequestEvent e) {
                throw new IllegalStateException("UI exploded");
            }

            @Override
            public void onAskUserRequest(AgentEvent.AskUserRequestEvent e) {
                throw new IllegalStateException("UI exploded");
            }
        });

        var perm = new AgentEvent.PermissionRequestEvent("Bash", "run", "", new CompletableFuture<>());
        relay.forward(perm);
        assertTrue(perm.future().isDone());
        assertEquals(PermissionResponse.DENY, perm.future().join().response());
        assertEquals(InteractionRelay.NO_UI_DENY_FEEDBACK, perm.future().join().feedback());
        assertFalse(relay.hasPending());

        var ask = new AgentEvent.AskUserRequestEvent(List.of(), new CompletableFuture<>());
        relay.forward(ask);
        assertTrue(ask.future().isDone());
        assertFalse(relay.hasPending());
    }

    // ── Sync 子 Agent ────────────────────────────────────────────────────

    @Test
    void syncAllowRunsBashAfterApproval(@TempDir Path dir) {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, handler);

        var result = tool.execute(syncArgs());

        assertFalse(result.isError(), "sync agent should finish after approved tool: " + result.output());
        assertEquals(1, handler.permissionEvents.size(), "Bash call must be routed to the parent handler");
        assertEquals("Bash", handler.permissionEvents.getFirst().toolName());
        assertEquals(1, bash.runs.get(), "allowed Bash must execute");
    }

    @Test
    void syncDenyBlocksBashAndFeedbackReachesChild(@TempDir Path dir) {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(new PermissionReply(PermissionResponse.DENY, "先不要执行"));
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, handler);

        var result = tool.execute(syncArgs());

        assertFalse(result.isError(), "child should still complete after denial: " + result.output());
        assertEquals(1, handler.permissionEvents.size());
        assertEquals(0, bash.runs.get(), "denied Bash must not execute");
        String childResults = toolResultText(client.lastConv);
        assertTrue(childResults.contains(ToolPairing.REJECTED_TOOL_RESULT),
                "child should receive a rejected tool result, got: " + childResults);
        assertTrue(childResults.contains("先不要执行"),
                "denial feedback should reach the child model, got: " + childResults);
    }

    @Test
    void syncWithoutHandlerFailClosesDeny(@TempDir Path dir) {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, null);

        var result = tool.execute(syncArgs());

        assertFalse(result.isError(), "child completes after fail-closed denial: " + result.output());
        assertEquals(0, bash.runs.get(), "no handler means Bash must be denied, never auto-allowed");
        String childResults = toolResultText(client.lastConv);
        assertTrue(childResults.contains(InteractionRelay.NO_UI_DENY_FEEDBACK),
                "child should see the fail-closed denial, got: " + childResults);
    }

    // ── 后台 / fork ──────────────────────────────────────────────────────

    @Test
    void backgroundApprovalRoutesToHandlerAndCompletesTask(@TempDir Path dir) throws Exception {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, handler);
        var taskManager = new SubAgentTaskManager();
        tool.setTaskManager(taskManager);

        var launch = tool.execute(backgroundArgs());
        assertFalse(launch.isError(), launch.output());
        String taskId = taskIdFrom(launch);

        awaitTaskCompleted(taskManager, taskId);

        assertEquals(1, handler.permissionEvents.size(), "background Bash must be routed to the handler");
        assertEquals("Bash", handler.permissionEvents.getFirst().toolName());
        assertEquals(1, bash.runs.get(), "approved background Bash must execute");
    }

    @Test
    void agentRunInjectsParentConversationForFork(@TempDir Path dir) throws Exception {
        var client = new ScriptedClient(ScriptedClient.endTurn());
        var provider = new ProviderConfig();
        var tool = new AgentTool(client, new ToolRegistry(), "anthropic", provider);
        var registry = new ToolRegistry();
        registry.register(tool);
        var agent = new Agent(client, registry, "anthropic", provider);
        var conv = new ConversationManager();
        conv.addUserMessage("parent task");

        BlockingQueue<AgentEvent> queue = new LinkedBlockingQueue<>();
        agent.run(conv, queue);
        long deadline = System.currentTimeMillis() + 5000;
        boolean completed = false;
        while (System.currentTimeMillis() < deadline) {
            AgentEvent event = queue.poll(100, TimeUnit.MILLISECONDS);
            if (event instanceof AgentEvent.LoopComplete) {
                completed = true;
                break;
            }
        }

        assertTrue(completed, "agent run should complete");
        assertSame(conv, tool.getParentConversation(),
                "Agent.run must inject the parent conversation so fork works without manual wiring");
    }

    @Test
    void forkApprovalRoutesToHandlerAndCompletesTask(@TempDir Path dir) throws Exception {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var taskManager = new SubAgentTaskManager();
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, handler);
        tool.setTaskManager(taskManager);

        var parentConv = new ConversationManager();
        parentConv.addUserMessage("parent task");
        tool.setParentConversation(parentConv);

        var launch = tool.execute(Map.of("description", "forked", "prompt", "run bash"));
        assertFalse(launch.isError(), launch.output());
        String taskId = taskIdFrom(launch);

        awaitTaskCompleted(taskManager, taskId);

        assertEquals(1, handler.permissionEvents.size(), "forked Bash must be routed to the handler");
        assertEquals(1, bash.runs.get(), "approved forked Bash must execute");
    }

    @Test
    void backgroundDefaultModeStillFiltersToolsToReadOnly(@TempDir Path dir) throws Exception {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var taskManager = new SubAgentTaskManager();
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.DEFAULT, handler);
        tool.setTaskManager(taskManager);

        var launch = tool.execute(backgroundArgs());
        assertFalse(launch.isError(), launch.output());
        String taskId = taskIdFrom(launch);

        awaitTaskCompleted(taskManager, taskId);

        assertEquals(0, bash.runs.get(), "DEFAULT parent must not let a background child run Bash");
        assertTrue(handler.permissionEvents.isEmpty(),
                "Bash should be filtered out of the child registry, never reaching approval");
    }

    // ── 队友（进程内）────────────────────────────────────────────────────

    @Test
    void teammateInProcessRoutesApprovalWithParentChecker(@TempDir Path dir) throws Exception {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var teamMgr = new TeamManager();
        String teamName = "approval-test-" + System.nanoTime();
        teamMgr.createTeam(teamName, TeamManager.TeamMode.IN_PROCESS, TeammateRunner.LEAD_NAME, "test");
        try {
            var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, handler);
            tool.setTeamManager(teamMgr);

            var result = tool.execute(Map.of("description", "worker", "prompt", "run bash",
                    "subagent_type", "general-purpose", "team_name", teamName));
            assertFalse(result.isError(), result.output());

            await("teammate Bash to run", () -> bash.runs.get() == 1);
            assertEquals(1, handler.permissionEvents.size(),
                    "in-process teammate Bash must be forwarded to the parent handler");
            assertEquals("Bash", handler.permissionEvents.getFirst().toolName());

            var member = teamMgr.getTeam(teamName).getMember("worker");
            assertNotNull(member, "teammate member should be registered");
            assertNotNull(member.agent.getChecker(), "teammate must inherit the parent checker");
            assertEquals(PermissionMode.ACCEPT_EDITS, member.agent.getChecker().getMode());
        } finally {
            stopAndDelete(teamMgr, teamName);
        }
    }

    @Test
    void planModeTeammateUsesPlanCheckerAndStillForwardsApproval(@TempDir Path dir) throws Exception {
        var bash = new FakeBash();
        // PLAN 模式对非只读安全命令（touch）走审批，必须经 relay 回到父级，不能被静默放行
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var teamMgr = new TeamManager();
        String teamName = "approval-plan-" + System.nanoTime();
        teamMgr.createTeam(teamName, TeamManager.TeamMode.IN_PROCESS, TeammateRunner.LEAD_NAME, "test");
        try {
            var tool = agentTool(client, registryWith(bash), dir, PermissionMode.ACCEPT_EDITS, handler);
            tool.setTeamManager(teamMgr);

            var result = tool.execute(Map.of("description", "planner", "prompt", "run bash",
                    "subagent_type", "general-purpose", "team_name", teamName,
                    "plan_mode_required", true));
            assertFalse(result.isError(), result.output());

            await("plan teammate Bash to run after approval", () -> bash.runs.get() == 1);
            assertEquals(1, handler.permissionEvents.size(),
                    "PLAN teammate's sensitive Bash must be forwarded for approval");
            assertEquals("Bash", handler.permissionEvents.getFirst().toolName());

            var member = teamMgr.getTeam(teamName).getMember("planner");
            assertNotNull(member);
            assertNotNull(member.agent.getChecker());
            assertEquals(PermissionMode.PLAN, member.agent.getChecker().getMode(),
                    "plan_mode_required must still use the PLAN checker");
        } finally {
            stopAndDelete(teamMgr, teamName);
        }
    }

    private static void stopAndDelete(TeamManager teamMgr, String teamName) throws InterruptedException {
        var team = teamMgr.getTeam(teamName);
        if (team != null) {
            for (String name : team.memberNames()) {
                var member = team.getMember(name);
                if (member != null && member.thread != null) {
                    member.thread.interrupt();
                }
            }
            for (String name : team.memberNames()) {
                var member = team.getMember(name);
                if (member != null && member.thread != null) {
                    member.thread.join(3000);
                }
            }
        }
        teamMgr.deleteTeam(teamName);
    }

    // ── BYPASS / PrintMode 语义 ──────────────────────────────────────────

    @Test
    void bypassCheckerAutoAllowsWithoutApproval(@TempDir Path dir) {
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        // 模拟 PrintMode：BYPASS 检查器 + allow-all handler；BYPASS 本身不产生审批事件
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var tool = agentTool(client, registryWith(bash), dir, PermissionMode.BYPASS, handler);

        var result = tool.execute(syncArgs());

        assertFalse(result.isError(), result.output());
        assertEquals(1, bash.runs.get(), "BYPASS must keep auto-allowing subagent Bash");
        assertTrue(handler.permissionEvents.isEmpty(), "BYPASS should not emit approval requests");
    }

    @Test
    void planCheckerWithAllowAllHandlerRunsBash(@TempDir Path dir) throws Exception {
        // 模拟 PrintMode 下的 plan_mode_required 队友：父级 BYPASS 本身不产生审批事件，
        // 但队友使用 PLAN 检查器，敏感操作仍发审批事件，由 PrintMode 的 allow-all handler 自动放行。
        var bash = new FakeBash();
        var client = new ScriptedClient(ScriptedClient.bashCall(BASH_COMMAND), ScriptedClient.endTurn());
        var handler = new RecordingHandler(PermissionReply.of(PermissionResponse.ALLOW));
        var teamMgr = new TeamManager();
        String teamName = "approval-bypass-plan-" + System.nanoTime();
        teamMgr.createTeam(teamName, TeamManager.TeamMode.IN_PROCESS, TeammateRunner.LEAD_NAME, "test");
        try {
            var tool = agentTool(client, registryWith(bash), dir, PermissionMode.BYPASS, handler);
            tool.setTeamManager(teamMgr);

            var result = tool.execute(Map.of("description", "planner", "prompt", "run bash",
                    "subagent_type", "general-purpose", "team_name", teamName,
                    "plan_mode_required", true));
            assertFalse(result.isError(), result.output());

            await("plan teammate Bash to run with allow-all handler", () -> bash.runs.get() == 1);
            assertEquals(1, handler.permissionEvents.size(),
                    "PLAN teammate should still ask; PrintMode handler auto-allows it");
        } finally {
            stopAndDelete(teamMgr, teamName);
        }
    }
}
