package com.mewcode.agent;

import com.mewcode.compact.RecoveryState;
import com.mewcode.hook.HookEngine;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolOutput;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReferenceArray;

/**
 * Concurrent tool executor that partitions tool calls into read-only (parallel)
 * and write/command (sequential) batches.
 *
 * <p>支持取消：外部通过 {@link #cancel()}、构造时传入的取消标志、或中断等待线程来请求取消。
 * 取消后不再启动新工具；在途工具会被中断，并在 {@link #CANCEL_GRACE_MILLIS} 的宽限内等待其收尾；
 * 超时未完成或根本没启动的调用统一补一个「已停止（用户取消）」的错误结果并发送匹配的
 * {@link AgentEvent.ToolResultEvent}，保证每个 tool_use 都有配对的 tool_result。</p>
 */
public class StreamingExecutor {

    /** 取消后等待在途工具自行收尾的宽限；超过后不再等待，直接补取消结果。 */
    public static final long CANCEL_GRACE_MILLIS = 1500L;

    /** 未取消时轮询取消标志的间隔，保证外部只置 flag 不中断线程也能及时取消。 */
    private static final long CANCEL_POLL_MILLIS = 50L;

    /** 取消时补发的统一结果文案。 */
    public static final String CANCELLED_OUTPUT = "Error: 已停止（用户取消）";

    private final ToolRegistry registry;
    private final PermissionChecker checker;

    private final HookEngine hookEngine;
    private final BlockingQueue<AgentEvent> eventQueue;
    private final RecoveryState recoveryState;
    private final java.util.function.Predicate<String> toolFilter;
    private final java.util.function.BooleanSupplier cancelSupplier;
    /** 本执行器自身的取消标志（由 cancel() 置位，或等待线程被中断时置位）。 */
    private final AtomicBoolean cancelled = new AtomicBoolean(false);

    public record ToolCallInfo(String toolId, String toolName, Map<String, Object> args) {}
    public record ToolExecResult(String toolId, String output, boolean isError,
                                java.util.List<Map<String, Object>> contentBlocks) {

        public ToolExecResult(String toolId, String output, boolean isError) {
            this(toolId, output, isError, null);
        }
    }

    public StreamingExecutor(ToolRegistry registry, PermissionChecker checker,
                             HookEngine hookEngine, BlockingQueue<AgentEvent> eventQueue) {
        this(registry, checker, hookEngine, eventQueue, null, null, null);
    }

    public StreamingExecutor(ToolRegistry registry, PermissionChecker checker,
                             HookEngine hookEngine, BlockingQueue<AgentEvent> eventQueue,
                             RecoveryState recoveryState) {
        this(registry, checker, hookEngine, eventQueue, recoveryState, null, null);
    }

    public StreamingExecutor(ToolRegistry registry, PermissionChecker checker,
                             HookEngine hookEngine, BlockingQueue<AgentEvent> eventQueue,
                             RecoveryState recoveryState,
                             java.util.function.Predicate<String> toolFilter) {
        this(registry, checker, hookEngine, eventQueue, recoveryState, toolFilter, null);
    }

    /**
     * @param cancelSupplier 外部取消标志（Agent 传入自己的取消状态）；置位后本执行器立即进入取消流程。
     *                       测试也可以直接调用 {@link #cancel()} 或中断执行线程。
     */
    public StreamingExecutor(ToolRegistry registry, PermissionChecker checker,
                             HookEngine hookEngine, BlockingQueue<AgentEvent> eventQueue,
                             RecoveryState recoveryState,
                             java.util.function.Predicate<String> toolFilter,
                             java.util.function.BooleanSupplier cancelSupplier) {
        this.registry = registry;
        this.checker = checker;
        this.hookEngine = hookEngine;
        this.eventQueue = eventQueue;
        this.recoveryState = recoveryState;
        this.toolFilter = toolFilter;
        this.cancelSupplier = cancelSupplier;
    }

    /** 外部取消入口：立即停止派发新工具，并让正在等待的批次尽快退出。 */
    public void cancel() {
        cancelled.set(true);
    }

    /** 是否已请求取消：本执行器标志 / 外层取消供应器 / 当前线程被中断。 */
    public boolean isCancelled() {
        return cancelled.get()
                || (cancelSupplier != null && cancelSupplier.getAsBoolean())
                || Thread.currentThread().isInterrupted();
    }

    public List<ToolExecResult> executeAll(List<ToolCallInfo> calls) {
        var states = new ArrayList<CallState>(calls.size());
        for (var call : calls) {
            states.add(new CallState(call));
        }
        // 按相邻性分批：连续的只读工具合成一个并行批次，写/命令工具各自独占一批
        var batches = partitionToolCalls(states);
        var results = new ArrayList<ToolExecResult>(calls.size());
        boolean[] interrupted = {false};
        try {
            for (var batch : batches) {
                if (isCancelled()) {
                    // 取消后不再启动任何工具，直接给这一批补取消结果
                    for (var st : batch.states) {
                        results.add(settleCancelled(st));
                    }
                    continue;
                }
                results.addAll(runBatch(batch.states, interrupted));
            }
        } finally {
            // 若等待期间线程被中断过，恢复中断标志交给调用方（Agent 会据此/取消标志结束回合）。
            // 注意：必须在所有事件入队之后恢复，否则 putSafe 的 queue.put 会因中断立即抛异常。
            if (interrupted[0]) {
                Thread.currentThread().interrupt();
            }
        }
        return results;
    }

    /**
     * 执行一个批次（并行批次多个调用，顺序批次只有 1 个调用）。
     * 顺序工具也放到独立虚拟线程上执行，这样即使工具无视中断卡死，等待方也能按宽限期脱身。
     */
    private List<ToolExecResult> runBatch(List<CallState> states, boolean[] interrupted) {
        // 结果按下标回填，保证无论取消发生在提交前/执行中，返回顺序始终与入参 tool_calls 一致
        var results = new ArrayList<ToolExecResult>(
                java.util.Collections.nCopies(states.size(), (ToolExecResult) null));
        var futures = new ArrayList<Future<ToolExecResult>>(states.size());
        var threads = new AtomicReferenceArray<Thread>(states.size());
        var executor = Executors.newVirtualThreadPerTaskExecutor();
        long graceDeadlineNanos = 0L;
        boolean cancelTriggered = false;
        try {
            for (int i = 0; i < states.size(); i++) {
                final int idx = i;
                final var st = states.get(i);
                if (isCancelled()) {
                    results.set(i, settleCancelled(st));
                    futures.add(null);
                    continue;
                }
                futures.add(executor.submit(() -> {
                    threads.set(idx, Thread.currentThread());
                    if (isCancelled()) {
                        return settleCancelled(st);
                    }
                    try {
                        return executeSingle(st);
                    } catch (Throwable t) {
                        String msg = "Tool execution error: "
                                + (t.getMessage() != null ? t.getMessage() : t.toString());
                        return emitOnce(st, new ToolExecResult(st.call.toolId(), msg, true), 0);
                    }
                }));
            }

            for (int i = 0; i < states.size(); i++) {
                var st = states.get(i);
                var f = futures.get(i);
                if (f == null) {
                    continue; // 提交前已取消，结果已补
                }
                ToolExecResult r = null;
                while (true) {
                    if (f.isDone()) {
                        try {
                            r = f.get();
                        } catch (CancellationException | ExecutionException e) {
                            r = null;
                        } catch (InterruptedException ie) {
                            interrupted[0] = true;
                            cancelled.set(true);
                            continue;
                        }
                        break;
                    }
                    if (isCancelled() || interrupted[0]) {
                        if (!cancelTriggered) {
                            cancelTriggered = true;
                            graceDeadlineNanos = System.nanoTime() + CANCEL_GRACE_MILLIS * 1_000_000L;
                            // 中断在途工具线程（包括顺序批次里那个正在跑的工具）
                            for (int j = 0; j < states.size(); j++) {
                                Thread t = threads.get(j);
                                if (t != null) {
                                    t.interrupt();
                                }
                            }
                        }
                        long remain = graceDeadlineNanos - System.nanoTime();
                        if (remain <= 0) {
                            r = null;
                            break;
                        }
                        try {
                            r = f.get(remain, TimeUnit.NANOSECONDS);
                            break;
                        } catch (TimeoutException te) {
                            r = null;
                            break;
                        } catch (InterruptedException ie) {
                            interrupted[0] = true;
                            cancelled.set(true);
                            // 中断标志已清除，继续等剩余宽限
                        } catch (CancellationException | ExecutionException e) {
                            r = null;
                            break;
                        }
                    } else {
                        try {
                            r = f.get(CANCEL_POLL_MILLIS, TimeUnit.MILLISECONDS);
                            break;
                        } catch (TimeoutException te) {
                            // 轮询取消标志
                        } catch (InterruptedException ie) {
                            interrupted[0] = true;
                            cancelled.set(true);
                        } catch (CancellationException | ExecutionException e) {
                            r = null;
                            break;
                        }
                    }
                }
                if (r == null) {
                    if (isCancelled() || interrupted[0]) {
                        r = settleCancelled(st);
                    } else {
                        r = emitOnce(st, new ToolExecResult(st.call.toolId(), "Tool execution error", true), 0);
                    }
                } else if (st.settled && st.result != null) {
                    // 结果已由工具线程结算（含宽限期到点被取消路径先结算的情况），与事件保持一致
                    r = st.result;
                }
                results.set(i, r);
            }
        } finally {
            // 不等待残留任务：shutdownNow 只发中断，宽限期已在上面的等待逻辑里处理
            executor.shutdownNow();
        }
        return results;
    }

    private record ToolBatch(boolean concurrent, List<CallState> states) {}

    private List<ToolBatch> partitionToolCalls(List<CallState> states) {
        var batches = new ArrayList<ToolBatch>();
        for (var st : states) {
            var call = st.call;
            var tool = registry.get(call.toolName());
            // 安不安全按这一次调用的实际参数算，不是只看工具类别。ls 和 rm 都是 Bash，
            // 前者可以跟 ReadFile 一起并发，后者必须独占。
            boolean safe = tool != null && tool.isConcurrencySafe(call.args());

            if (safe && !batches.isEmpty() && batches.getLast().concurrent()) {
                batches.getLast().states().add(st);
            } else {
                batches.add(new ToolBatch(safe, new ArrayList<>(List.of(st))));
            }
        }
        return batches;
    }

    /** 单个调用的结算状态：保证每个 tool_use 恰好发出一个 ToolResultEvent，结果与事件一致。 */
    private static final class CallState {
        final ToolCallInfo call;
        volatile boolean settled;
        volatile ToolExecResult result;

        CallState(ToolCallInfo call) {
            this.call = call;
        }
    }

    /** 把候选结果记为最终结果并发送唯一一次 ToolResultEvent；若已被取消路径先结算，返回已结算结果。 */
    private ToolExecResult emitOnce(CallState st, ToolExecResult candidate, double elapsedSeconds) {
        synchronized (st) {
            if (st.settled) {
                return st.result != null ? st.result : candidate;
            }
            st.result = candidate;
            st.settled = true;
            putSafe(new AgentEvent.ToolResultEvent(
                    st.call.toolId(), st.call.toolName(), candidate.output(), candidate.isError(), elapsedSeconds));
            return candidate;
        }
    }

    /** 为尚未结算的调用补发取消结果；若工具已自行结算则返回已有结果。 */
    private ToolExecResult settleCancelled(CallState st) {
        synchronized (st) {
            if (st.settled) {
                return st.result != null ? st.result : new ToolExecResult(st.call.toolId(), CANCELLED_OUTPUT, true);
            }
            var cancelledResult = new ToolExecResult(st.call.toolId(), CANCELLED_OUTPUT, true);
            st.result = cancelledResult;
            st.settled = true;
            putSafe(new AgentEvent.ToolResultEvent(
                    st.call.toolId(), st.call.toolName(), CANCELLED_OUTPUT, true, 0));
            return cancelledResult;
        }
    }

    private ToolExecResult executeSingle(CallState st) {
        ToolCallInfo call = st.call;
        // 取消后不再启动新工具
        if (isCancelled()) {
            return settleCancelled(st);
        }

        // 模型可能在工具被隐藏前就已经发出了调用（或直接伪造调用）；隐藏的工具
        // 不能只从 schema 里拿掉，执行层也要拦住，返回错误结果而不是真的执行。
        if (toolFilter != null && !toolFilter.test(call.toolName())) {
            String msg = "Tool '" + call.toolName() + "' is not available in the current mode";
            return emitOnce(st, new ToolExecResult(call.toolId(), msg, true), 0);
        }
        Tool tool = registry.get(call.toolName());
        if (tool == null) {
            return emitOnce(st, new ToolExecResult(call.toolId(), "Error: unknown tool '" + call.toolName() + "'", true), 0);
        }

        // 权限检查优先于 hook：先拦截无权操作，再让 hook 介入
        if (checker != null) {
            var check = checker.check(tool, call.args());
            switch (check.decision()) {
                case DENY -> {
                    String msg = "Permission denied: " + check.reason();
                    return emitOnce(st, new ToolExecResult(call.toolId(), msg, true), 0);
                }
                case ASK -> {
                    var future = new CompletableFuture<PermissionReply>();
                    String desc = checker.describeToolAction(call.toolName(), call.args());
                    // 预览与 ALLOW_ALWAYS 落盘共用 alwaysAllowPattern，展示的规则就是会保存的规则
                    String preview = alwaysAllowPattern(call.toolName(), call.args());
                    putSafe(new AgentEvent.PermissionRequestEvent(
                            call.toolName(), desc, preview != null ? preview : "", future));
                    PermissionReply reply;
                    try {
                        // 轮询等待，取消时不用等用户答复也能及时退出
                        while (true) {
                            if (isCancelled()) {
                                return settleCancelled(st);
                            }
                            try {
                                reply = future.get(CANCEL_POLL_MILLIS, TimeUnit.MILLISECONDS);
                                break;
                            } catch (TimeoutException te) {
                                // 继续轮询
                            }
                        }
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return settleCancelled(st);
                    } catch (Exception e) {
                        reply = PermissionReply.of(PermissionResponse.DENY);
                    }
                    if (isCancelled()) {
                        return settleCancelled(st);
                    }
                    if (reply.response() == PermissionResponse.DENY) {
                        // 界面展示和交给模型的是同一段文字，用户输入的话一并带上
                        String rejected = com.mewcode.conversation.ToolPairing.rejectedToolResult(reply.feedback());
                        return emitOnce(st, new ToolExecResult(call.toolId(), rejected, true), 0);
                    }
                    if (reply.response() == PermissionResponse.ALLOW_ALWAYS) {
                        String pattern = alwaysAllowPattern(call.toolName(), call.args());
                        if (pattern != null) {
                            // 写入本地规则文件，写完立即重载，本轮之后即刻生效
                            checker.appendLocalRule(call.toolName(), pattern);
                        }
                    }
                }
                case ALLOW -> {}
            }
        }

        // Pre-tool hook 在权限通过后执行，可拦截特定工具调用
        if (hookEngine != null) {
            var hookResult = hookEngine.runPreToolHooks(call.toolName(), call.args());
            if (hookResult.rejected()) {
                String msg = "Rejected by hook: " + hookResult.message();
                return emitOnce(st, new ToolExecResult(call.toolId(), msg, true), 0);
            }
        }
        if (isCancelled()) {
            return settleCancelled(st);
        }

        long start = System.nanoTime();
        String fileBefore = FileChangeProbe.snapshot(call.toolName(), call.args());
        ToolResult result;
        // 工具执行期间的增量输出 → tool_output_chunk；累计上限 256 KB，超出只保留最终结果
        int[] emitted = {0};
        ToolOutput.install((text, stream) -> {
            if (emitted[0] >= 256 * 1024) {
                return;
            }
            emitted[0] += text.length();
            putSafe(new AgentEvent.ToolOutputChunkEvent(call.toolId(), text, stream));
        });
        try {
            result = tool.execute(call.args());
        } catch (Exception e) {
            result = ToolResult.error("Tool execution error: " + e.getMessage());
        } finally {
            ToolOutput.clear();
        }
        double elapsed = (System.nanoTime() - start) / 1_000_000_000.0;

        // 宽限期已过、取消结果已发出：不再追加任何事件或副作用（迟到的结果只回收不展示）
        if (st.settled) {
            return st.result != null ? st.result : new ToolExecResult(call.toolId(), CANCELLED_OUTPUT, true);
        }
        // 取消打断导致工具报错：统一成「已停止（用户取消）」，与未执行/超时未完成的调用一致
        if (isCancelled() && result.isError()) {
            return settleCancelled(st);
        }

        snapshotForRecovery(call, result);

        String output = result.output();
        var execResult = new ToolExecResult(call.toolId(), output, result.isError(), result.contentBlocks());
        ToolExecResult settledResult = emitOnce(st, execResult, elapsed);
        if (settledResult != execResult) {
            // 另一个线程（取消路径）先结算了，跳过文件变更与 post hook
            return settledResult;
        }

        // 写类工具的显式文件变更（契约 file_change，见 events.md §3.2）
        var fileChange = FileChangeProbe.diff(call.toolId(), call.toolName(), call.args(), fileBefore);
        if (fileChange != null) {
            putSafe(fileChange);
        }

        // Post-tool hooks
        if (hookEngine != null) {
            var ctx = new HookEngine.HookContext(
                    HookEngine.EventName.POST_TOOL_USE, call.toolName(), call.args(), null, null, null);
            hookEngine.runHooks(ctx);
        }

        return execResult;
    }

    private void putSafe(AgentEvent event) {
        // 工具可能已因取消被中断：不能让中断标志导致结果事件丢失。先暂存/清除中断状态，
        // 入队后再恢复，保证 tool_result 一定发给消费方。
        boolean wasInterrupted = Thread.interrupted();
        try {
            eventQueue.put(event);
        } catch (InterruptedException e) {
            wasInterrupted = true;
        } finally {
            if (wasInterrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /**
     * Capture what ReadFile just returned so the compact recovery block
     * can replay it after a Layer 2 summary wipes the transcript.
     * Re-reads from disk to keep the snapshot independent of how the tool
     * formats its output (e.g. line-number prefixes).
     */
    private void snapshotForRecovery(ToolCallInfo call, ToolResult result) {
        if (recoveryState == null || result.isError()) return;
        if (!"ReadFile".equals(call.toolName())) return;
        Object pathObj = call.args() == null ? null : call.args().get("file_path");
        if (!(pathObj instanceof String) || ((String) pathObj).isEmpty()) return;
        String path = (String) pathObj;
        try {
            String content = Files.readString(Path.of(path));
            recoveryState.recordFileRead(path, content);
        } catch (IOException ignored) {
            // Best-effort snapshot; if the file vanished between the tool
            // call and now, just skip — the model has the tool output it
            // already saw.
        }
    }

    /**
     * 「始终允许」会写入本地规则的模式：ASK 预览与 ALLOW_ALWAYS 落盘共用这一处，
     * 保证用户看到的规则与实际保存的规则不会分叉。无对应内容时返回 null。
     */
    static String alwaysAllowPattern(String toolName, Map<String, Object> args) {
        String content = extractContent(toolName, args);
        if (content == null) return null;
        return content.length() > 60 ? content.substring(0, 60) + "*" : content + "*";
    }

    private static String extractContent(String toolName, Map<String, Object> args) {
        if (toolName == null || args == null) return null;
        String field = switch (toolName) {
            case "Bash" -> "command";
            case "ReadFile", "WriteFile", "EditFile" -> "file_path";
            case "Glob", "Grep" -> "pattern";
            default -> null;
        };
        if (field == null) return null;
        var v = args.get(field);
        return v instanceof String s ? s : null;
    }
}
