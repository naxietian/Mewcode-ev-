package com.mewcode.agent;

import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.Message;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 运行中引导（Guide）的 Agent 级行为：工具执行期间排入的引导消息不结束回合，
 * 在工具结果落入对话后作为普通 user 消息注入、落盘并发出 {@link AgentEvent.GuideInjected}，
 * 下一轮 LLM 调用立刻看到它；取消时未注入的引导被丢弃。
 */
class AgentGuideTest {

    /** 可阻塞的工具：用于在工具执行期间排入引导消息。 */
    private static final class SlowTool implements Tool {
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);

        @Override public String name() { return "GuideSlow"; }
        @Override public String description() { return "blocks until released"; }
        @Override public ToolCategory category() { return ToolCategory.READ; }
        @Override public Map<String, Object> schema() {
            return Map.of("name", "GuideSlow", "description", "slow",
                    "input_schema", Map.of("type", "object", "properties", Map.of()));
        }
        @Override public ToolResult execute(Map<String, Object> args) {
            started.countDown();
            try {
                release.await(5, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return ToolResult.success("工具结果");
        }
    }

    /** 第一轮调工具，第二轮返回最终答复；记录每次调用时对话里已有的消息。 */
    private static final class ScriptedClient implements LlmClient {
        final AtomicInteger calls = new AtomicInteger();
        final List<List<Message>> snapshots = Collections.synchronizedList(new ArrayList<>());

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            snapshots.add(List.copyOf(conv.getMessages()));
            var q = new LinkedBlockingQueue<StreamEvent>();
            if (calls.getAndIncrement() == 0) {
                q.add(new StreamEvent.TextDelta("先查一下"));
                q.add(new StreamEvent.ToolCallComplete("t1", "GuideSlow", Map.of()));
                q.add(new StreamEvent.StreamEnd("tool_use", 5, 2));
            } else {
                q.add(new StreamEvent.TextDelta("按引导回答"));
                q.add(new StreamEvent.StreamEnd("end_turn", 5, 2));
            }
            return q;
        }
        @Override public void setSystemPrompt(String prompt) {}
    }

    private static Agent newAgent(LlmClient client, ToolRegistry registry) {
        return new Agent(client, registry, "anthropic", new ProviderConfig());
    }

    @Test
    void queuedGuideIsInjectedAfterToolStepAndNextCallSeesIt(@TempDir Path dir) throws Exception {
        var slow = new SlowTool();
        var registry = new ToolRegistry();
        registry.register(slow);
        var client = new ScriptedClient();
        var agent = newAgent(client, registry);
        agent.setWorkDir(dir.toString());
        agent.setSessionId("guide-session");
        var conv = new ConversationManager();
        conv.addUserMessage("hi");

        BlockingQueue<AgentEvent> queue = agent.run(conv);
        assertTrue(slow.started.await(3, TimeUnit.SECONDS), "工具应已开始执行");
        assertTrue(agent.isRunning(), "工具执行期间 Agent 仍应在运行");
        assertTrue(agent.queueGuide("改为回答 GUIDE-OK"), "引导应入队");

        slow.release.countDown();
        List<AgentEvent> events = drainUntilTerminal(queue, 5000);

        assertFalse(events.stream().anyMatch(e -> e instanceof AgentEvent.ErrorEvent),
                "引导路径不应产生 Agent error，实际事件：" + events);
        assertTrue(events.stream().anyMatch(e -> e instanceof AgentEvent.GuideInjected g
                        && "改为回答 GUIDE-OK".equals(g.text()) && g.record() >= 0),
                "应发出 GuideInjected 且带落盘 record，实际事件：" + events);
        assertTrue(events.stream().anyMatch(e -> e instanceof AgentEvent.StreamText t
                        && t.text().contains("按引导回答")),
                "第二轮应产出按引导的答复，实际事件：" + events);
        assertEquals(2, client.calls.get(), "工具后应多一轮 LLM 调用");

        // 引导必须在第二轮 LLM 调用前进入对话（作为普通 user 消息，排在工具结果之后）
        List<Message> secondCall = client.snapshots.get(1);
        boolean seen = secondCall.stream().anyMatch(m -> "user".equals(m.getRole())
                && m.getContent() != null && m.getContent().contains("GUIDE-OK"));
        assertTrue(seen, "第二轮调用应看到引导消息，实际：" + secondCall);
        // 会话日志里也应有该条引导记录
        assertTrue(com.mewcode.session.SessionManager.recordCount(dir.toString(), "guide-session") >= 1,
                "引导应落盘到会话 JSONL");
    }

    @Test
    void cancelDiscardsQueuedGuideWithoutInjecting(@TempDir Path dir) throws Exception {
        var blocking = new LlmClient() {
            @Override public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
                return new LinkedBlockingQueue<>(); // 永不产出，直到被取消
            }
            @Override public void setSystemPrompt(String prompt) {}
        };
        var agent = newAgent(blocking, new ToolRegistry());
        agent.setWorkDir(dir.toString());
        agent.setSessionId("guide-cancel");
        var conv = new ConversationManager();
        conv.addUserMessage("hi");

        BlockingQueue<AgentEvent> queue = agent.run(conv);
        long waitDeadline = System.currentTimeMillis() + 3000;
        while (!agent.isRunning() && System.currentTimeMillis() < waitDeadline) Thread.sleep(10);
        assertTrue(agent.isRunning(), "run 应已启动");
        Thread.sleep(50);
        assertTrue(agent.queueGuide("不应注入的引导"));

        agent.cancel();
        List<AgentEvent> events = drainUntilTerminal(queue, 3000);
        assertTrue(events.stream().anyMatch(e -> e instanceof AgentEvent.LoopComplete),
                "取消后仍应发出 LoopComplete，实际：" + events);
        assertFalse(events.stream().anyMatch(e -> e instanceof AgentEvent.GuideInjected),
                "取消时未注入的引导必须丢弃，实际：" + events);
        assertFalse(events.stream().anyMatch(e -> e instanceof AgentEvent.ErrorEvent),
                "取消不应报 Agent error，实际：" + events);
    }

    private static List<AgentEvent> drainUntilTerminal(BlockingQueue<AgentEvent> q, long timeoutMs) throws Exception {
        List<AgentEvent> events = new ArrayList<>();
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            AgentEvent ev = q.poll(100, TimeUnit.MILLISECONDS);
            if (ev == null) continue;
            events.add(ev);
            if (ev instanceof AgentEvent.LoopComplete) return events;
        }
        return events;
    }
}
