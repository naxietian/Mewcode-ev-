package com.mewcode.agent;

import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.Message;
import com.mewcode.conversation.ToolResultBlock;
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
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Agent 级取消测试：中断真正运行 agentLoop 的工作线程（而不是事件消费线程），
 * 取消后必须及时发出 LoopComplete、不弹 Agent error，且同一 Agent 实例可以正常跑下一轮。
 */
class AgentCancelTest {

    /** 可控的假 LLM：blocking=true 时返回永不产出的队列（模拟慢流/等首字）；否则立即给出完整回答。 */
    private static final class SwitchableClient implements LlmClient {
        volatile boolean blocking = true;
        final AtomicInteger calls = new AtomicInteger();

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            calls.incrementAndGet();
            var q = new LinkedBlockingQueue<StreamEvent>();
            if (!blocking) {
                q.add(new StreamEvent.TextDelta("done"));
                q.add(new StreamEvent.StreamEnd("end_turn", 1, 1));
            }
            return q;
        }

        @Override
        public void setSystemPrompt(String prompt) {}
    }

    /** 无视中断、只等测试放行的慢工具（READ 类别 → 与其它工具并发执行）。 */
    private static final class StubbornTool implements Tool {
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        final AtomicInteger invocations = new AtomicInteger();

        @Override public String name() { return "Stubborn"; }
        @Override public String description() { return "blocks until released"; }
        @Override public ToolCategory category() { return ToolCategory.READ; }
        @Override public Map<String, Object> schema() {
            return Map.of("name", "Stubborn", "description", "slow",
                    "input_schema", Map.of("type", "object", "properties", Map.of()));
        }
        @Override public ToolResult execute(Map<String, Object> args) {
            invocations.incrementAndGet();
            started.countDown();
            while (true) {
                try {
                    release.await();
                    return ToolResult.success("late");
                } catch (InterruptedException ignored) {
                    // 故意不响应中断：验证取消路径的宽限上限
                }
            }
        }
    }

    private static Agent newAgent(LlmClient client, ToolRegistry registry) {
        return new Agent(client, registry, "anthropic", new ProviderConfig());
    }

    @Test
    void cancelWhileWaitingForSlowStreamEndsPromptlyWithoutErrorAndResetsFlag(@TempDir Path dir) throws Exception {
        var client = new SwitchableClient();
        var registry = new ToolRegistry();
        var agent = newAgent(client, registry);
        agent.setWorkDir(dir.toString());
        var conv = new ConversationManager();
        conv.addUserMessage("hi");

        BlockingQueue<AgentEvent> queue = agent.run(conv);
        long deadline = System.currentTimeMillis() + 3000;
        while (!agent.isRunning() && System.currentTimeMillis() < deadline) {
            Thread.sleep(10);
        }
        assertTrue(agent.isRunning(), "run 应已启动工作线程");
        // 等到真正进入 client.stream（blocking=true 时流队列永不产出），确保取消打在等待流事件上
        long waitStreamDeadline = System.currentTimeMillis() + 5000;
        while (client.calls.get() < 1 && System.currentTimeMillis() < waitStreamDeadline) {
            Thread.sleep(10);
        }
        assertEquals(1, client.calls.get(), "应已进入 LLM 流等待");
        Thread.sleep(50);

        long cancelAt = System.nanoTime();
        agent.cancel();
        List<AgentEvent> events = drainUntilTerminal(queue, 2500);
        long elapsedMs = (System.nanoTime() - cancelAt) / 1_000_000;

        assertTrue(agent.isCancelRequested(), "取消标志应保持到本轮结束");
        assertTrue(elapsedMs < 2000, "取消后应在 2s 内收尾，实际 " + elapsedMs + "ms");
        assertTrue(events.stream().anyMatch(e -> e instanceof AgentEvent.LoopComplete),
                "取消后必须发出 LoopComplete，实际事件：" + events);
        assertFalse(events.stream().anyMatch(e -> e instanceof AgentEvent.ErrorEvent),
                "取消不应产生 Agent error，实际事件：" + events);
        assertFalse(agent.isRunning(), "收尾后不应仍标记为运行中");
        assertEquals(1, client.calls.get(), "只应发起一次 LLM 调用");

        // 下一轮：取消标志必须在 run 开始时复位，同一实例可正常再次运行
        client.blocking = false;
        var conv2 = new ConversationManager();
        conv2.addUserMessage("again");
        BlockingQueue<AgentEvent> q2 = agent.run(conv2);
        List<AgentEvent> events2 = drainUntilTerminal(q2, 5000);

        assertFalse(agent.isCancelRequested(), "新 run 必须重置取消标志");
        assertTrue(events2.stream().anyMatch(e -> e instanceof AgentEvent.StreamText td && "done".equals(td.text())),
                "下一轮应正常收到流文本，实际事件：" + events2);
        assertTrue(events2.stream().anyMatch(e -> e instanceof AgentEvent.LoopComplete),
                "下一轮应正常结束，实际事件：" + events2);
        assertFalse(events2.stream().anyMatch(e -> e instanceof AgentEvent.ErrorEvent),
                "下一轮不应报错，实际事件：" + events2);
        assertEquals(2, client.calls.get());
    }

    @Test
    void cancelDuringToolExecutionEmitsCancelledToolResultAndEndsWithoutError(@TempDir Path dir) throws Exception {
        var tool = new StubbornTool();
        var registry = new ToolRegistry();
        registry.register(tool);
        var scripted = new LlmClient() {
            final AtomicInteger calls = new AtomicInteger();
            @Override
            public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
                var q = new LinkedBlockingQueue<StreamEvent>();
                if (calls.getAndIncrement() == 0) {
                    q.add(new StreamEvent.ToolCallComplete("t1", "Stubborn", Map.of()));
                    q.add(new StreamEvent.StreamEnd("tool_use", 1, 1));
                } else {
                    q.add(new StreamEvent.TextDelta("should not reach"));
                    q.add(new StreamEvent.StreamEnd("end_turn", 1, 1));
                }
                return q;
            }
            @Override public void setSystemPrompt(String prompt) {}
        };
        var agent = newAgent(scripted, registry);
        agent.setWorkDir(dir.toString());
        var conv = new ConversationManager();
        conv.addUserMessage("run slow tool");

        BlockingQueue<AgentEvent> queue = agent.run(conv);
        assertTrue(tool.started.await(3, TimeUnit.SECONDS), "工具应已开始执行");
        Thread.sleep(100);

        long cancelAt = System.nanoTime();
        agent.cancel();
        List<AgentEvent> events = drainUntilTerminal(queue, 4000);
        long elapsedMs = (System.nanoTime() - cancelAt) / 1_000_000;
        tool.release.countDown();

        assertTrue(elapsedMs < 3000, "工具取消应在宽限内收尾，实际 " + elapsedMs + "ms");
        assertTrue(events.stream().anyMatch(e -> e instanceof AgentEvent.LoopComplete),
                "取消后必须发出 LoopComplete，实际事件：" + events);
        assertFalse(events.stream().anyMatch(e -> e instanceof AgentEvent.ErrorEvent),
                "取消不应产生 Agent error，实际事件：" + events);
        // 工具卡片不能卡在「执行中」：必须有配对的取消结果事件
        var toolResults = events.stream().filter(e -> e instanceof AgentEvent.ToolResultEvent)
                .map(e -> (AgentEvent.ToolResultEvent) e).toList();
        assertEquals(1, toolResults.size(), "应为被取消的调用发出 1 个 ToolResultEvent");
        assertEquals("t1", toolResults.get(0).toolId());
        assertTrue(toolResults.get(0).isError());
        assertEquals(StreamingExecutor.CANCELLED_OUTPUT, toolResults.get(0).output());

        // 取消结果必须照常写入对话历史，保证 tool_use / tool_result 配对完整
        Message toolMsg = conv.getMessages().stream()
                .filter(m -> m.getToolResults() != null && !m.getToolResults().isEmpty())
                .findFirst().orElse(null);
        assertNotNull(toolMsg, "取消的工具结果应写入对话历史");
        ToolResultBlock block = toolMsg.getToolResults().get(0);
        assertEquals("t1", block.toolUseId());
        assertTrue(block.isError());
        assertEquals(StreamingExecutor.CANCELLED_OUTPUT, block.content());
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
