package com.mewcode.agent;

import com.mewcode.agent.AgentEvent.ToolResultEvent;
import com.mewcode.agent.StreamingExecutor.ToolCallInfo;
import com.mewcode.agent.StreamingExecutor.ToolExecResult;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * StreamingExecutor 取消语义测试：在途工具被中断、宽限后不再等待、每个 tool_call 恰好一个有结果的
 * ToolExecResult 与一个匹配的 ToolResultEvent（顺序一致），未执行的调用补取消结果。
 */
class StreamingExecutorCancelTest {

    /** 响应中断的只读工具：被中断时返回错误结果。 */
    private static final class InterruptibleReadTool implements Tool {
        final AtomicInteger invocations = new AtomicInteger();
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);

        @Override public String name() { return "InterruptibleRead"; }
        @Override public String description() { return "blocks until interrupted"; }
        @Override public ToolCategory category() { return ToolCategory.READ; }
        @Override public Map<String, Object> schema() { return Map.of("name", "InterruptibleRead", "description", "x"); }
        @Override public ToolResult execute(Map<String, Object> args) {
            invocations.incrementAndGet();
            started.countDown();
            try {
                release.await(30, TimeUnit.SECONDS);
                return ToolResult.success("completed");
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return ToolResult.error("interrupted while waiting");
            }
        }
    }

    /** 故意无视中断的只读工具：验证宽限期到点后执行器不再阻塞等待。 */
    private static final class StubbornReadTool implements Tool {
        final AtomicInteger invocations = new AtomicInteger();
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);

        @Override public String name() { return "StubbornRead"; }
        @Override public String description() { return "ignores interrupts"; }
        @Override public ToolCategory category() { return ToolCategory.READ; }
        @Override public Map<String, Object> schema() { return Map.of("name", "StubbornRead", "description", "x"); }
        @Override public ToolResult execute(Map<String, Object> args) {
            invocations.incrementAndGet();
            started.countDown();
            while (true) {
                try {
                    release.await();
                    return ToolResult.success("completed");
                } catch (InterruptedException ignored) {
                    // 故意不响应
                }
            }
        }
    }

    /** 不可并发的写工具（独占批次）；正常执行会立刻返回，用于验证取消后不再派发新批次。 */
    private static final class NonSafeWriteTool implements Tool {
        final AtomicInteger invocations = new AtomicInteger();

        @Override public String name() { return "NonSafeWrite"; }
        @Override public String description() { return "write tool"; }
        @Override public ToolCategory category() { return ToolCategory.WRITE; }
        @Override public Map<String, Object> schema() { return Map.of("name", "NonSafeWrite", "description", "x"); }
        @Override public ToolResult execute(Map<String, Object> args) {
            invocations.incrementAndGet();
            return ToolResult.success("written");
        }
    }

    /** 按入参分批顺序执行：测试里慢写工具先跑（独占顺序批次），后面的只读工具批被推迟。 */
    private static final class StubbornWriteTool implements Tool {
        final AtomicInteger invocations = new AtomicInteger();
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);

        @Override public String name() { return "StubbornWrite"; }
        @Override public String description() { return "ignores interrupts"; }
        @Override public ToolCategory category() { return ToolCategory.WRITE; }
        @Override public Map<String, Object> schema() { return Map.of("name", "StubbornWrite", "description", "x"); }
        @Override public ToolResult execute(Map<String, Object> args) {
            invocations.incrementAndGet();
            started.countDown();
            while (true) {
                try {
                    release.await();
                    return ToolResult.success("completed");
                } catch (InterruptedException ignored) {
                    // 故意不响应
                }
            }
        }
    }

    private static List<ToolResultEvent> drainEvents(BlockingQueue<AgentEvent> queue) {
        var out = new ArrayList<ToolResultEvent>();
        AgentEvent ev;
        while ((ev = queue.poll()) != null) {
            if (ev instanceof ToolResultEvent tre) out.add(tre);
        }
        return out;
    }

    @Test
    void parallelBatchCancelReturnsPromptlyWithOneResultPerCallAndSkippedBatchResults() throws Exception {
        var stubborn = new StubbornReadTool();
        var notStarted = new NonSafeWriteTool();
        var registry = new ToolRegistry();
        registry.register(stubborn);
        registry.register(notStarted);
        var queue = new LinkedBlockingQueue<AgentEvent>();
        var executor = new StreamingExecutor(registry, null, null, queue);

        var calls = List.of(
                new ToolCallInfo("t1", "StubbornRead", Map.of()),
                new ToolCallInfo("t2", "StubbornRead", Map.of()),
                new ToolCallInfo("t3", "NonSafeWrite", Map.of()));
        var resultRef = new AtomicReference<List<ToolExecResult>>();
        var elapsedMsRef = new AtomicReference<Long>();
        Thread runner = new Thread(() -> {
            long t0 = System.nanoTime();
            resultRef.set(executor.executeAll(calls));
            elapsedMsRef.set((System.nanoTime() - t0) / 1_000_000);
        }, "executor-cancel-test");
        runner.start();

        assertTrue(stubborn.started.await(3, TimeUnit.SECONDS), "只读工具应已启动");
        long bothStarted = System.currentTimeMillis() + 2000;
        while (stubborn.invocations.get() < 2 && System.currentTimeMillis() < bothStarted) {
            Thread.sleep(10);
        }
        assertEquals(2, stubborn.invocations.get(), "同批两个只读调用都应并发启动");
        Thread.sleep(100);
        executor.cancel();
        runner.join(5000);
        assertFalse(runner.isAlive(), "取消后 executeAll 必须及时返回，不能无限等待顽固工具");
        stubborn.release.countDown();

        long elapsedMs = elapsedMsRef.get();
        assertTrue(elapsedMs < 3500, "应在宽限(1.5s)左右收尾，实际 " + elapsedMs + "ms");
        List<ToolExecResult> results = resultRef.get();
        assertNotNull(results);
        assertEquals(3, results.size(), "必须为每个 tool_call 返回一个结果");
        assertEquals(List.of("t1", "t2", "t3"), results.stream().map(ToolExecResult::toolId).toList(),
                "结果顺序必须与入参一致");
        for (ToolExecResult r : results) {
            assertTrue(r.isError(), "被取消的调用应标记为错误：" + r);
            assertEquals(StreamingExecutor.CANCELLED_OUTPUT, r.output());
        }
        assertEquals(0, notStarted.invocations.get(), "取消后不应再启动新批次的工具");

        List<ToolResultEvent> events = drainEvents(queue);
        assertEquals(List.of("t1", "t2", "t3"), events.stream().map(ToolResultEvent::toolId).toList(),
                "每个 tool_call 必须发出唯一且顺序匹配的 ToolResultEvent");
        for (ToolResultEvent e : events) {
            assertTrue(e.isError());
            assertEquals(StreamingExecutor.CANCELLED_OUTPUT, e.output());
        }
    }

    @Test
    void sequentialToolCancelInterruptsWorkerAndEmitsMatchingEvent() throws Exception {
        var stubborn = new StubbornWriteTool();
        var registry = new ToolRegistry();
        registry.register(stubborn);
        var queue = new LinkedBlockingQueue<AgentEvent>();
        var cancelFlag = new AtomicBoolean(false);
        var executor = new StreamingExecutor(registry, null, null, queue, null, null, cancelFlag::get);

        var calls = List.of(new ToolCallInfo("seq1", "StubbornWrite", Map.of()));
        var resultRef = new AtomicReference<List<ToolExecResult>>();
        var elapsedMsRef = new AtomicReference<Long>();
        // 模拟 Agent 工作线程：等待方是独立线程，取消时既置外部标志也中断它
        Thread runner = new Thread(() -> {
            long t0 = System.nanoTime();
            resultRef.set(executor.executeAll(calls));
            elapsedMsRef.set((System.nanoTime() - t0) / 1_000_000);
        }, "seq-cancel-test");
        runner.start();

        assertTrue(stubborn.started.await(3, TimeUnit.SECONDS), "顺序工具应已启动");
        Thread.sleep(100);
        cancelFlag.set(true);
        runner.interrupt();
        runner.join(5000);
        assertFalse(runner.isAlive(), "顺序工具取消后必须及时返回");
        stubborn.release.countDown();

        long elapsedMs = elapsedMsRef.get();
        assertTrue(elapsedMs < 3500, "应在宽限(1.5s)左右收尾，实际 " + elapsedMs + "ms");
        List<ToolExecResult> results = resultRef.get();
        assertNotNull(results);
        assertEquals(1, results.size());
        assertEquals("seq1", results.get(0).toolId());
        assertTrue(results.get(0).isError());
        assertEquals(StreamingExecutor.CANCELLED_OUTPUT, results.get(0).output());

        List<ToolResultEvent> events = drainEvents(queue);
        assertEquals(1, events.size(), "顺序取消也必须发出配对的 ToolResultEvent");
        assertEquals("seq1", events.get(0).toolId());
        assertTrue(events.get(0).isError());
        assertEquals(StreamingExecutor.CANCELLED_OUTPUT, events.get(0).output());
    }

    @Test
    void preCancelledExecutorInvokesNothingButStillReturnsAndEmitsPerCall() {
        var notStarted = new NonSafeWriteTool();
        var read = new InterruptibleReadTool();
        var registry = new ToolRegistry();
        registry.register(notStarted);
        registry.register(read);
        var queue = new LinkedBlockingQueue<AgentEvent>();
        var executor = new StreamingExecutor(registry, null, null, queue);
        executor.cancel();

        var calls = List.of(
                new ToolCallInfo("c1", "InterruptibleRead", Map.of()),
                new ToolCallInfo("c2", "NonSafeWrite", Map.of()),
                new ToolCallInfo("c3", "InterruptibleRead", Map.of()));
        List<ToolExecResult> results = executor.executeAll(calls);

        assertEquals(0, notStarted.invocations.get());
        assertEquals(0, read.invocations.get());
        assertEquals(3, results.size());
        assertEquals(List.of("c1", "c2", "c3"), results.stream().map(ToolExecResult::toolId).toList());
        for (ToolExecResult r : results) {
            assertTrue(r.isError());
            assertEquals(StreamingExecutor.CANCELLED_OUTPUT, r.output());
        }
        List<ToolResultEvent> events = drainEvents(queue);
        assertEquals(List.of("c1", "c2", "c3"), events.stream().map(ToolResultEvent::toolId).toList());
        for (ToolResultEvent e : events) {
            assertTrue(e.isError());
            assertEquals(StreamingExecutor.CANCELLED_OUTPUT, e.output());
        }
    }
}
