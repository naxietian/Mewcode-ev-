package com.mewcode.subagent;

import com.mewcode.agent.AgentEvent;
import com.mewcode.agent.InteractionRelay;
import com.mewcode.config.ProviderConfig;
import com.mewcode.llm.LlmClient;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.tool.ToolRegistry;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * In-memory task manager for tracking background sub-agent tasks.
 * Accumulates notifications that the parent agent can drain between turns.
 */
public class SubAgentTaskManager {

    public enum TaskStatus { PENDING, RUNNING, COMPLETED, FAILED, CANCELLED }

    public record Task(String id, String name, TaskStatus status, String output, String error) {}

    public record TaskNotification(String taskId, String name, TaskStatus status, String output) {}

    private final Map<String, TaskEntry> tasks = new LinkedHashMap<>();

    private final List<TaskNotification> notifications = new ArrayList<>();
    private final AtomicInteger nextId = new AtomicInteger();

    private static class TaskEntry {
        final String id;
        final String name;
        volatile TaskStatus status;
        volatile String output;
        volatile String error;
        volatile Thread thread;

        TaskEntry(String id, String name) {
            this.id = id;
            this.name = name;
            this.status = TaskStatus.PENDING;
        }
    }

    public synchronized String createTask(String name) {
        String id = "task_" + nextId.incrementAndGet();
        tasks.put(id, new TaskEntry(id, name));
        return id;
    }

    public synchronized void setRunning(String id, Thread thread) {
        TaskEntry t = tasks.get(id);
        if (t != null) {
            t.status = TaskStatus.RUNNING;
            t.thread = thread;
        }
    }

    public synchronized void setCompleted(String id, String output) {
        TaskEntry t = tasks.get(id);
        if (t != null) {
            t.status = TaskStatus.COMPLETED;
            t.output = output;
            notifications.add(new TaskNotification(id, t.name, TaskStatus.COMPLETED, output));
        }
    }

    public synchronized void setFailed(String id, String errMsg) {
        TaskEntry t = tasks.get(id);
        if (t != null) {
            t.status = TaskStatus.FAILED;
            t.error = errMsg;
            notifications.add(new TaskNotification(id, t.name, TaskStatus.FAILED, errMsg));
        }
    }

    public synchronized void cancelTask(String id) {
        TaskEntry t = tasks.get(id);
        if (t != null && t.status == TaskStatus.RUNNING) {
            t.status = TaskStatus.CANCELLED;
            if (t.thread != null) {
                t.thread.interrupt();
            }
            notifications.add(new TaskNotification(id, t.name, TaskStatus.CANCELLED, ""));
        }
    }

    public synchronized List<TaskNotification> drainNotifications() {
        var result = new ArrayList<>(notifications);
        notifications.clear();
        return result;
    }

    public synchronized Task getTask(String id) {
        TaskEntry t = tasks.get(id);
        if (t == null) return null;
        return new Task(t.id, t.name, t.status, t.output, t.error);
    }

    public synchronized List<Task> listTasks() {
        return tasks.values().stream()
                .map(t -> new Task(t.id, t.name, t.status, t.output, t.error))
                .toList();
    }

    /**
     * Spawn a sub-agent in a background virtual thread, tracked by this manager.
     * 兼容旧调用：不带检查器与交互中继（子 Agent 无审批需求）。
     */
    public String spawnSubAgent(
            LlmClient client,
            ToolRegistry registry,
            String protocol,
            ProviderConfig cfg,
            SubAgentSpec spec,
            String prompt
    ) {
        return spawnSubAgent(client, registry, protocol, cfg, spec, prompt, null, null);
    }

    /**
     * Spawn a background sub-agent with the parent's permission checker and the
     * interaction relay that forwards approval / ask-user requests to the parent UI.
     *
     * @param checker 子 Agent 的权限检查器；null 表示不做权限检查
     * @param relay   审批 / 追问中继；null 时按 fail-closed 处理（拒绝审批、空答案）
     */
    public String spawnSubAgent(
            LlmClient client,
            ToolRegistry registry,
            String protocol,
            ProviderConfig cfg,
            SubAgentSpec spec,
            String prompt,
            PermissionChecker checker,
            InteractionRelay relay
    ) {
        String taskId = createTask(spec.name() + ": " + truncate(prompt, 50));
        Thread thread = Thread.ofVirtual().name("subagent-" + taskId).unstarted(() ->
                runBackgroundTask(taskId, client, registry, protocol, cfg, spec, prompt,
                        true, checker, relay));
        // 先登记线程再启动：避免极短任务在 setRunning 之前就完成，状态被回写成 RUNNING
        setRunning(taskId, thread);
        thread.start();
        return taskId;
    }

    /**
     * Fork 专用：用已经 clone 好的注册表（不再过滤）生成后台子 Agent。
     * 与 {@link #spawnSubAgent} 的区别：跳过 ToolFilter，maxTurns 固定 200。
     */
    public String spawnForkAgent(
            LlmClient client,
            ToolRegistry registry,
            String protocol,
            ProviderConfig cfg,
            String prompt
    ) {
        return spawnForkAgent(client, registry, protocol, cfg, prompt, null, null);
    }

    /**
     * Fork 专用（带权限检查器与交互中继）：fork 子 Agent 的审批 / 追问同样回到父级界面。
     */
    public String spawnForkAgent(
            LlmClient client,
            ToolRegistry registry,
            String protocol,
            ProviderConfig cfg,
            String prompt,
            PermissionChecker checker,
            InteractionRelay relay
    ) {
        String taskId = createTask("fork: " + truncate(prompt, 50));
        Thread thread = Thread.ofVirtual().name("subagent-fork-" + taskId).unstarted(() ->
                runBackgroundTask(taskId, client, registry, protocol, cfg, SubAgentSpec.GENERAL_PURPOSE,
                        prompt, false, checker, relay));
        setRunning(taskId, thread);
        thread.start();
        return taskId;
    }

    /**
     * 后台 / fork 子 Agent 的公共消费循环。
     *
     * <p>审批 / 追问事件交给 {@code relay} 转发到父级界面；有未决审批时不触发 60 秒
     * 空闲超时（等待人工决策可能很久）。只有真正连续 60 秒无事件且无未决审批才失败。
     */
    private void runBackgroundTask(String taskId, LlmClient client, ToolRegistry registry,
                                   String protocol, ProviderConfig cfg, SubAgentSpec spec,
                                   String prompt, boolean filterTools,
                                   PermissionChecker checker, InteractionRelay relay) {
        InteractionRelay effectiveRelay = relay != null ? relay : new InteractionRelay(null);
        try {
            ToolRegistry subRegistry = filterTools ? ToolFilter.filterForAgent(registry, spec) : registry;
            var subAgent = new com.mewcode.agent.Agent(client, subRegistry, protocol, cfg);
            int maxTurns = filterTools && spec.maxTurns() > 0 ? spec.maxTurns() : 200;
            subAgent.setMaxIterations(maxTurns);
            subAgent.setChecker(checker);

            var conv = new com.mewcode.conversation.ConversationManager();
            if (filterTools && spec.systemPromptOverride() != null && !spec.systemPromptOverride().isEmpty()) {
                conv.addSystemReminder(spec.systemPromptOverride());
            }
            conv.addUserMessage(prompt);

            var output = new StringBuilder();
            BlockingQueue<AgentEvent> queue = subAgent.run(conv);

            final long idleTimeoutNanos = TimeUnit.SECONDS.toNanos(60);
            long idleSince = System.nanoTime();

            while (!Thread.currentThread().isInterrupted()) {
                AgentEvent event;
                try {
                    event = queue.poll(1, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    // 后台子 Agent 与父 Agent 可能共用 LlmClient：只终止自身循环，不 cancel 共享流
                    subAgent.cancelLocal();
                    setFailed(taskId, "Interrupted");
                    return;
                }
                if (event == null) {
                    if (effectiveRelay.hasPending()) {
                        // 正在等用户审批 / 回答：重置空闲计时，不误判超时
                        idleSince = System.nanoTime();
                        continue;
                    }
                    if (System.nanoTime() - idleSince < idleTimeoutNanos) {
                        continue;
                    }
                    subAgent.cancelLocal();
                    setFailed(taskId, "Timeout");
                    return;
                }
                idleSince = System.nanoTime();

                switch (event) {
                    case AgentEvent.PermissionRequestEvent pre -> effectiveRelay.forward(pre);
                    case AgentEvent.AskUserRequestEvent aur -> effectiveRelay.forward(aur);
                    case AgentEvent.StreamText st -> output.append(st.text());
                    case AgentEvent.ErrorEvent err -> {
                        // Agent 可能处于可重试错误中，任务已判失败，终止循环避免孤儿线程继续跑
                        subAgent.cancelLocal();
                        setFailed(taskId, err.message());
                        return;
                    }
                    case AgentEvent.LoopComplete lc -> {
                        setCompleted(taskId, output.toString().isEmpty()
                                ? "(agent produced no output)" : output.toString());
                        return;
                    }
                    default -> {}
                }
            }
            subAgent.cancelLocal();
            setFailed(taskId, "Interrupted");
        } catch (RuntimeException e) {
            // 防御：任务线程内未捕获异常不能让任务永远停在 RUNNING
            setFailed(taskId, "Task failed: " + (e.getMessage() != null ? e.getMessage() : e.toString()));
        }
    }

    private static String truncate(String s, int n) {
        return s.length() > n ? s.substring(0, n) + "..." : s;
    }
}
