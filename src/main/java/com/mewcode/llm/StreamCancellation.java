package com.mewcode.llm;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 单次 LLM 流式调用的取消句柄：由 {@link LlmClient#cancelStream()} 触发，
 * 关闭底层 HTTP 响应并中断读流线程，避免用户停止后上游连接继续空耗。
 */
final class StreamCancellation {

    private final AtomicBoolean cancelled = new AtomicBoolean(false);
    private volatile AutoCloseable closeable;
    private volatile Thread thread;

    boolean isCancelled() {
        return cancelled.get();
    }

    void attachThread(Thread t) {
        this.thread = t;
        if (cancelled.get() && t != null) {
            t.interrupt();
        }
    }

    void attach(AutoCloseable c) {
        this.closeable = c;
        if (cancelled.get()) {
            closeQuietly(c);
        }
    }

    void cancel() {
        if (!cancelled.compareAndSet(false, true)) {
            return;
        }
        AutoCloseable c = closeable;
        if (c != null) {
            closeQuietly(c);
        }
        Thread t = thread;
        if (t != null) {
            t.interrupt();
        }
    }

    private static void closeQuietly(AutoCloseable c) {
        try {
            c.close();
        } catch (Exception ignored) {
            // 关闭取消中的流失败无关紧要
        }
    }
}
