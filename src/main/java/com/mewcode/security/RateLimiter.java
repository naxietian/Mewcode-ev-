package com.mewcode.security;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.LongSupplier;

/**
 * 轻量滑动窗口限流器（v0.4.0 安全加固，当前用于机器人 webhook 防刷）。
 *
 * <p>每个 key 独立一个 60 秒滑动窗口，默认 60 次/分钟；窗口内请求数达到上限后拒绝，
 * 并返回建议的 Retry-After 秒数。实现为进程内单机限流，不依赖外部存储。
 */
public final class RateLimiter {

    /** 默认每分钟允许的请求数（MEWCODE_BOT_RATE_LIMIT 未设置时）。 */
    public static final int DEFAULT_PER_MINUTE = 60;
    public static final long WINDOW_MILLIS = 60_000L;

    /** 一次判定结果：allowed=false 时 retryAfterSeconds >= 1。 */
    public record Decision(boolean allowed, long retryAfterSeconds) {}

    private final int limitPerMinute;
    private final long windowMillis;
    private final LongSupplier clock;
    private final Map<String, Deque<Long>> hits = new ConcurrentHashMap<>();

    public RateLimiter(int limitPerMinute) {
        this(limitPerMinute, WINDOW_MILLIS, System::currentTimeMillis);
    }

    /** 测试可注入时钟。 */
    public RateLimiter(int limitPerMinute, LongSupplier clock) {
        this(limitPerMinute, WINDOW_MILLIS, clock);
    }

    /** 自定义窗口长度（毫秒）；limit<=0 表示关闭。 */
    public RateLimiter(int limitPerMinute, long windowMillis, LongSupplier clock) {
        this.limitPerMinute = Math.max(0, limitPerMinute);
        this.windowMillis = windowMillis <= 0 ? WINDOW_MILLIS : windowMillis;
        this.clock = clock == null ? System::currentTimeMillis : clock;
    }

    public long windowMillis() {
        return windowMillis;
    }

    /**
     * 从环境变量构建：{@code MEWCODE_BOT_RATE_LIMIT} 为每分钟请求数（正整数；0 = 关闭限流）。
     * 未设置/非法值回退默认 60。
     */
    public static RateLimiter forBotsFromEnvironment() {
        return new RateLimiter(envLimit());
    }

    /** 当前生效的机器人限流值（0 表示关闭）。 */
    public int limitPerMinute() {
        return limitPerMinute;
    }

    public static int envLimit() {
        String raw = System.getenv("MEWCODE_BOT_RATE_LIMIT");
        if (raw == null || raw.isBlank()) {
            return DEFAULT_PER_MINUTE;
        }
        try {
            int n = Integer.parseInt(raw.trim());
            return Math.max(0, n);
        } catch (NumberFormatException e) {
            return DEFAULT_PER_MINUTE;
        }
    }

    /**
     * 尝试放行一次请求。窗口 [now-60s, now] 内已有 {@code limitPerMinute} 次则拒绝并返回
     * 最早一次请求滑出窗口所需的等待秒数（向上取整，至少 1 秒）。
     */
    public Decision allow(String key) {
        if (limitPerMinute <= 0) {
            return new Decision(true, 0);
        }
        String k = key == null || key.isBlank() ? "unknown" : key;
        long now = clock.getAsLong();
        Deque<Long> deque = hits.computeIfAbsent(k, ignored -> new ArrayDeque<>());
        synchronized (deque) {
            while (!deque.isEmpty() && now - deque.peekFirst() >= windowMillis) {
                deque.pollFirst();
            }
            if (deque.size() >= limitPerMinute) {
                long oldest = deque.peekFirst();
                long waitMs = Math.max(1L, oldest + windowMillis - now);
                return new Decision(false, (waitMs + 999L) / 1000L);
            }
            deque.addLast(now);
            return new Decision(true, 0);
        }
    }

    /** 测试/运维：清空全部窗口计数。 */
    public void reset() {
        hits.clear();
    }
}
