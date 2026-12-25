package com.mewcode.agent;

import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;

import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 子 Agent 交互请求的中继：把子 Agent 事件队列里出现的审批 / 追问请求转给父级
 * {@link AgentInteractionHandler}，并记录是否还有未决请求。
 *
 * <p>没有处理器时按 fail-closed 处理：审批直接拒绝、追问返回空答案，绝不让子 Agent
 * 在无人审批的情况下自动放行，也绝不让 future 悬空（否则消费线程会永久阻塞）。
 * 处理器抛异常时同样按 fail-closed 兜底完成 future。
 *
 * <p>子 Agent 的消费循环用 {@link #hasPending()} 感知「正在等用户审批」，在审批未决
 * 期间不触发空闲超时（人做决定可能超过 60 秒）。
 */
public final class InteractionRelay {

    /** 无交互界面时的拒绝说明，会拼进工具错误交给子 Agent 的模型。 */
    public static final String NO_UI_DENY_FEEDBACK = "当前运行模式无法处理子 Agent 的审批请求，已拒绝该操作";

    private final AgentInteractionHandler handler;
    private final AtomicInteger pending = new AtomicInteger();

    public InteractionRelay(AgentInteractionHandler handler) {
        this.handler = handler;
    }

    public AgentInteractionHandler handler() {
        return handler;
    }

    /** 当前是否有尚未得到答复的审批 / 追问请求。 */
    public boolean hasPending() {
        return pending.get() > 0;
    }

    /** 未决请求数（测试与诊断用）。 */
    public int pendingCount() {
        return pending.get();
    }

    /**
     * 转发一次审批请求。无处理器时立即写入拒绝答复；有处理器时登记未决计数，
     * future 完成（无论由谁完成）后自动减计数。
     */
    public void forward(AgentEvent.PermissionRequestEvent event) {
        if (event == null || event.future() == null || event.future().isDone()) return;
        if (handler == null) {
            completeQuietly(event.future(), denyReply());
            return;
        }
        AtomicBoolean released = new AtomicBoolean(false);
        pending.incrementAndGet();
        event.future().whenComplete((reply, err) -> {
            if (released.compareAndSet(false, true)) pending.decrementAndGet();
        });
        try {
            handler.onPermissionRequest(event);
        } catch (RuntimeException ex) {
            if (released.compareAndSet(false, true)) pending.decrementAndGet();
            completeQuietly(event.future(), denyReply());
        }
    }

    /**
     * 转发一次追问请求。无处理器时返回空答案；有处理器时计入未决（用户可能思考很久）。
     */
    public void forward(AgentEvent.AskUserRequestEvent event) {
        if (event == null || event.future() == null || event.future().isDone()) return;
        if (handler == null) {
            completeQuietly(event.future(), Map.of());
            return;
        }
        AtomicBoolean released = new AtomicBoolean(false);
        pending.incrementAndGet();
        event.future().whenComplete((answers, err) -> {
            if (released.compareAndSet(false, true)) pending.decrementAndGet();
        });
        try {
            handler.onAskUserRequest(event);
        } catch (RuntimeException ex) {
            if (released.compareAndSet(false, true)) pending.decrementAndGet();
            completeQuietly(event.future(), Map.of());
        }
    }

    private static PermissionReply denyReply() {
        return new PermissionReply(PermissionResponse.DENY, NO_UI_DENY_FEEDBACK);
    }

    private static <T> void completeQuietly(java.util.concurrent.CompletableFuture<T> future, T value) {
        try {
            if (!future.isDone()) {
                future.complete(value);
            }
        } catch (RuntimeException ignored) {
            // future 已完成或被并发完成：无需处理
        }
    }
}
