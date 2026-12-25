package com.mewcode.agent;

import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolOutput;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.LinkedBlockingQueue;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class StreamingExecutorTest {

    /** 执行时上报两块增量，再返回终态。 */
    private static final class StreamingFakeTool implements Tool {
        @Override public String name() { return "FakeStream"; }
        @Override public String description() { return "fake streaming tool"; }
        @Override public ToolCategory category() { return ToolCategory.COMMAND; }
        @Override public Map<String, Object> schema() { return Map.of(); }
        @Override public ToolResult execute(Map<String, Object> args) {
            ToolOutput.emit("第一块\n", "stdout");
            ToolOutput.emit("第二块\n", "stderr");
            return new ToolResult("第一块\n第二块\n", false);
        }
    }

    private static final class ThrowingFakeTool implements Tool {
        @Override public String name() { return "FakeBoom"; }
        @Override public String description() { return "boom"; }
        @Override public ToolCategory category() { return ToolCategory.COMMAND; }
        @Override public Map<String, Object> schema() { return Map.of(); }
        @Override public ToolResult execute(Map<String, Object> args) {
            throw new IllegalStateException("boom");
        }
    }

    @Test
    void chunksArriveBeforeToolResultInOrder() {
        var registry = new ToolRegistry();
        registry.register(new StreamingFakeTool());
        var queue = new LinkedBlockingQueue<AgentEvent>();
        var executor = new StreamingExecutor(registry, null, null, queue);

        executor.executeAll(List.of(new StreamingExecutor.ToolCallInfo("t1", "FakeStream", Map.of())));

        List<AgentEvent> events = new ArrayList<>();
        queue.drainTo(events);
        assertEquals(3, events.size(), "应为 2 个 chunk + 1 个 result");
        assertTrue(events.get(0) instanceof AgentEvent.ToolOutputChunkEvent);
        assertTrue(events.get(1) instanceof AgentEvent.ToolOutputChunkEvent);
        assertTrue(events.get(2) instanceof AgentEvent.ToolResultEvent);

        var c1 = (AgentEvent.ToolOutputChunkEvent) events.get(0);
        var c2 = (AgentEvent.ToolOutputChunkEvent) events.get(1);
        assertEquals("t1", c1.toolId());
        assertEquals("stdout", c1.stream());
        assertEquals("第一块\n", c1.chunk());
        assertEquals("stderr", c2.stream());

        var result = (AgentEvent.ToolResultEvent) events.get(2);
        assertEquals("第一块\n第二块\n", result.output());
        assertEquals(false, result.isError());
    }

    @Test
    void sinkIsClearedEvenWhenToolThrows() {
        var registry = new ToolRegistry();
        registry.register(new ThrowingFakeTool());
        var queue = new LinkedBlockingQueue<AgentEvent>();
        var executor = new StreamingExecutor(registry, null, null, queue);

        executor.executeAll(List.of(new StreamingExecutor.ToolCallInfo("t2", "FakeBoom", Map.of())));

        // 异常被 executor 捕获成错误结果；执行线程上的 sink 必须已清掉，不会影响后续调用
        List<AgentEvent> events = new ArrayList<>();
        queue.drainTo(events);
        assertEquals(1, events.size());
        assertTrue(((AgentEvent.ToolResultEvent) events.get(0)).isError());
        // 当前测试线程从没 install 过 sink，这里应当静默丢弃
        ToolOutput.emit("leak", "stdout");
        queue.drainTo(events);
        assertEquals(1, events.size(), "sink 泄漏会让外部 emit 进入事件队列");
    }

    @Test
    void hiddenToolIsRejectedAtExecutionTimeWithoutRunning() {
        var registry = new ToolRegistry();
        var executed = new java.util.concurrent.atomic.AtomicBoolean(false);
        registry.register(new Tool() {
            @Override public String name() { return "Agent"; }
            @Override public String description() { return "fake agent"; }
            @Override public ToolCategory category() { return ToolCategory.READ; }
            @Override public Map<String, Object> schema() { return Map.of(); }
            @Override public ToolResult execute(Map<String, Object> args) {
                executed.set(true);
                return ToolResult.success("ran");
            }
        });
        var queue = new LinkedBlockingQueue<AgentEvent>();
        // 只隐藏 Agent，其余工具放行（模拟子智能体关闭时 RemoteServer 的过滤器）
        var executor = new StreamingExecutor(registry, null, null, queue, null,
                name -> !"Agent".equals(name));

        var results = executor.executeAll(List.of(
                new StreamingExecutor.ToolCallInfo("t3", "Agent", Map.of())));

        assertFalse(executed.get(), "被隐藏的工具不能真的执行");
        assertEquals(1, results.size());
        assertTrue(results.get(0).isError());
        assertEquals("Tool 'Agent' is not available in the current mode", results.get(0).output());

        List<AgentEvent> events = new ArrayList<>();
        queue.drainTo(events);
        assertEquals(1, events.size());
        var event = (AgentEvent.ToolResultEvent) events.get(0);
        assertTrue(event.isError());
        assertEquals("t3", event.toolId());
        assertEquals("Agent", event.toolName());
        assertEquals("Tool 'Agent' is not available in the current mode", event.output());
    }

    @Test
    void alwaysAllowPatternIsSingleSourceOfTruthForPreviewAndRule() {
        // 短命令：整条命令 + 通配符
        assertEquals("git push origin main*",
                StreamingExecutor.alwaysAllowPattern("Bash", Map.of("command", "git push origin main")));
        // 恰好 60 字符不截断
        String exact60 = "x".repeat(60);
        assertEquals(exact60 + "*",
                StreamingExecutor.alwaysAllowPattern("Bash", Map.of("command", exact60)));
        // 超过 60 字符：截到前 60 字再加 *（与落盘规则一致）
        String long61 = "y".repeat(61);
        assertEquals("y".repeat(60) + "*",
                StreamingExecutor.alwaysAllowPattern("Bash", Map.of("command", long61)));
        // 文件工具取 file_path
        assertEquals("src/Main.java*",
                StreamingExecutor.alwaysAllowPattern("WriteFile", Map.of("file_path", "src/Main.java")));
        // 没有可记住的内容 -> null（预览为空串，ALLOW_ALWAYS 不写规则）
        assertNull(StreamingExecutor.alwaysAllowPattern("Bash", Map.of()));
        assertNull(StreamingExecutor.alwaysAllowPattern("UnknownTool", Map.of("command", "ls")));
        assertNull(StreamingExecutor.alwaysAllowPattern("Bash", null));
        assertNull(StreamingExecutor.alwaysAllowPattern(null, Map.of("command", "ls")));
    }
}
