package com.mewcode.obs;

import java.lang.management.ManagementFactory;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

/**
 * Thread-safe in-process metrics registry for the local performance panel and OTLP export.
 *
 * <p>Counters are cumulative for the lifetime of the instance (or since {@link #reset()}). All
 * durations are stored in milliseconds and rounded to three decimals in snapshots. The
 * {@link #snapshot()} map always has the same top-level keys ({@code enabled}, {@code generatedAt},
 * {@code uptimeMs}, {@code http}, {@code tools}, {@code llm}, {@code turns}, {@code sse},
 * {@code jvm}) regardless of whether any traffic has been recorded, so JSON consumers get a stable
 * structure.</p>
 */
public final class Metrics {

    private final boolean enabled;
    private final long startedAtMs;
    private final Object lock = new Object();

    private long httpActive;
    private long sseActive;
    private long sseTotal;

    private final Stat httpTotal = new Stat();
    private final Map<String, RouteStat> httpByRoute = new TreeMap<>();
    private final Map<Integer, Long> httpByStatus = new TreeMap<>();

    private final Stat toolTotal = new Stat();
    private final Map<String, Stat> tools = new TreeMap<>();

    private final Stat llm = new Stat();
    private long llmInputTokens;
    private long llmOutputTokens;

    private final Stat turns = new Stat();

    public Metrics() {
        this(true);
    }

    public Metrics(boolean enabled) {
        this.enabled = enabled;
        this.startedAtMs = System.currentTimeMillis();
    }

    public boolean isEnabled() {
        return enabled;
    }

    // ---------------------------------------------------------------- HTTP

    /** Marks the start of a regular (non-SSE) HTTP request that will be completed by {@link #recordHttp}. */
    public void httpStarted() {
        if (!enabled) {
            return;
        }
        synchronized (lock) {
            httpActive++;
        }
    }

    /**
     * Records a completed HTTP request. Also leaves the in-flight counter (clamped at zero, so
     * direct callers that never called {@link #httpStarted()} remain consistent).
     */
    public void recordHttp(String method, String route, int status, double durationMs) {
        if (!enabled) {
            return;
        }
        String m = normalizeMethod(method);
        String r = normalizeRoute(route);
        String key = m + " " + r;
        double ms = sanitize(durationMs);
        boolean error = status >= 400;
        synchronized (lock) {
            if (httpActive > 0) {
                httpActive--;
            }
            httpTotal.add(ms, error);
            httpByRoute.computeIfAbsent(key, k -> new RouteStat()).add(status, ms, error);
            httpByStatus.merge(status, 1L, Long::sum);
        }
    }

    // ---------------------------------------------------------------- SSE

    /** Marks a new SSE connection as opened (increments active and total). */
    public void sseOpened() {
        if (!enabled) {
            return;
        }
        synchronized (lock) {
            sseActive++;
            sseTotal++;
        }
    }

    /** Marks an SSE connection as closed (decrements active, clamped at zero). */
    public void sseClosed() {
        if (!enabled) {
            return;
        }
        synchronized (lock) {
            if (sseActive > 0) {
                sseActive--;
            }
        }
    }

    // ---------------------------------------------------------------- Tools

    /** Records one completed tool execution. {@code durationMs} is milliseconds. */
    public void recordTool(String toolName, double durationMs, boolean error) {
        if (!enabled) {
            return;
        }
        String name = (toolName == null || toolName.isBlank()) ? "unknown" : toolName.trim();
        double ms = sanitize(durationMs);
        synchronized (lock) {
            toolTotal.add(ms, error);
            tools.computeIfAbsent(name, k -> new Stat()).add(ms, error);
        }
    }

    // ---------------------------------------------------------------- LLM

    /** Records one completed LLM call with its latency and token usage. */
    public void recordLlmCall(double durationMs, int inputTokens, int outputTokens) {
        if (!enabled) {
            return;
        }
        double ms = sanitize(durationMs);
        synchronized (lock) {
            llm.add(ms, false);
            llmInputTokens += Math.max(0, inputTokens);
            llmOutputTokens += Math.max(0, outputTokens);
        }
    }

    /** Records one failed LLM call (does not increment the completed-call count). */
    public void recordLlmError() {
        if (!enabled) {
            return;
        }
        synchronized (lock) {
            llm.error();
        }
    }

    // ---------------------------------------------------------------- Turns

    /** Records one completed agent turn and its duration in milliseconds. */
    public void recordTurn(double durationMs) {
        if (!enabled) {
            return;
        }
        double ms = sanitize(durationMs);
        synchronized (lock) {
            turns.add(ms, false);
        }
    }

    /** Records a turn-level error event. */
    public void recordTurnError() {
        if (!enabled) {
            return;
        }
        synchronized (lock) {
            turns.error();
        }
    }

    // ---------------------------------------------------------------- Snapshot

    /** Clears all accumulated data (JVM gauges are always live and not cleared). */
    public void reset() {
        synchronized (lock) {
            httpActive = 0;
            sseActive = 0;
            sseTotal = 0;
            httpTotal.reset();
            httpByRoute.clear();
            httpByStatus.clear();
            toolTotal.reset();
            tools.clear();
            llm.reset();
            llmInputTokens = 0;
            llmOutputTokens = 0;
            turns.reset();
        }
    }

    /** Returns a stable, JSON-friendly snapshot of all metrics. */
    public Map<String, Object> snapshot() {
        long now = System.currentTimeMillis();
        Map<String, Object> root = new LinkedHashMap<>();
        root.put("enabled", enabled);
        root.put("generatedAt", now);
        root.put("uptimeMs", Math.max(0L, now - startedAtMs));

        Map<String, Object> http = new LinkedHashMap<>();
        Map<String, Object> toolsMap = new LinkedHashMap<>();
        Map<String, Object> llmMap = new LinkedHashMap<>();
        Map<String, Object> turnsMap = new LinkedHashMap<>();
        Map<String, Object> sse = new LinkedHashMap<>();

        synchronized (lock) {
            http.put("total", httpTotal.count);
            http.put("errors", httpTotal.errors);
            http.put("active", httpActive);
            http.put("totalMs", round3(httpTotal.totalMs));
            http.put("avgMs", httpTotal.count > 0 ? round3(httpTotal.totalMs / httpTotal.count) : 0.0);
            http.put("maxMs", round3(httpTotal.maxMs));
            Map<String, Object> byRoute = new LinkedHashMap<>();
            for (Map.Entry<String, RouteStat> e : httpByRoute.entrySet()) {
                byRoute.put(e.getKey(), e.getValue().toMap());
            }
            http.put("byRoute", byRoute);
            Map<String, Object> byStatus = new LinkedHashMap<>();
            for (Map.Entry<Integer, Long> e : httpByStatus.entrySet()) {
                byStatus.put(String.valueOf(e.getKey()), e.getValue());
            }
            http.put("byStatus", byStatus);

            toolsMap.put("total", toolTotal.count);
            toolsMap.put("errors", toolTotal.errors);
            toolsMap.put("totalMs", round3(toolTotal.totalMs));
            toolsMap.put("avgMs", toolTotal.count > 0 ? round3(toolTotal.totalMs / toolTotal.count) : 0.0);
            toolsMap.put("maxMs", round3(toolTotal.maxMs));
            Map<String, Object> byName = new LinkedHashMap<>();
            for (Map.Entry<String, Stat> e : tools.entrySet()) {
                byName.put(e.getKey(), e.getValue().toMap());
            }
            toolsMap.put("byName", byName);

            llmMap.put("calls", llm.count);
            llmMap.put("errors", llm.errors);
            llmMap.put("totalMs", round3(llm.totalMs));
            llmMap.put("avgMs", llm.count > 0 ? round3(llm.totalMs / llm.count) : 0.0);
            llmMap.put("maxMs", round3(llm.maxMs));
            llmMap.put("inputTokens", llmInputTokens);
            llmMap.put("outputTokens", llmOutputTokens);
            llmMap.put("totalTokens", llmInputTokens + llmOutputTokens);

            turnsMap.put("count", turns.count);
            turnsMap.put("errors", turns.errors);
            turnsMap.put("totalMs", round3(turns.totalMs));
            turnsMap.put("avgMs", turns.count > 0 ? round3(turns.totalMs / turns.count) : 0.0);
            turnsMap.put("maxMs", round3(turns.maxMs));

            sse.put("active", sseActive);
            sse.put("total", sseTotal);
        }

        root.put("http", http);
        root.put("tools", toolsMap);
        root.put("llm", llmMap);
        root.put("turns", turnsMap);
        root.put("sse", sse);
        root.put("jvm", jvmSnapshot());
        return root;
    }

    // ---------------------------------------------------------------- Internals

    private static Map<String, Object> jvmSnapshot() {
        Map<String, Object> jvm = new LinkedHashMap<>();
        Runtime rt = Runtime.getRuntime();
        long heapUsed = Math.max(0L, rt.totalMemory() - rt.freeMemory());
        jvm.put("heapUsedBytes", heapUsed);
        jvm.put("heapCommittedBytes", Math.max(0L, rt.totalMemory()));
        jvm.put("heapMaxBytes", Math.max(0L, rt.maxMemory()));
        long nonHeapUsed = 0L;
        try {
            nonHeapUsed = ManagementFactory.getMemoryMXBean().getNonHeapMemoryUsage().getUsed();
        } catch (Throwable ignored) {
            // best-effort gauge
        }
        jvm.put("nonHeapUsedBytes", Math.max(0L, nonHeapUsed));
        int threads = 0;
        try {
            threads = ManagementFactory.getThreadMXBean().getThreadCount();
        } catch (Throwable ignored) {
            // best-effort gauge
        }
        jvm.put("threadCount", threads);
        long jvmUptime = 0L;
        try {
            jvmUptime = ManagementFactory.getRuntimeMXBean().getUptime();
        } catch (Throwable ignored) {
            // best-effort gauge
        }
        jvm.put("uptimeMs", Math.max(0L, jvmUptime));
        jvm.put("availableProcessors", rt.availableProcessors());
        return jvm;
    }

    private static String normalizeMethod(String method) {
        if (method == null || method.isBlank()) {
            return "GET";
        }
        return method.trim().toUpperCase(Locale.ROOT);
    }

    private static String normalizeRoute(String route) {
        if (route == null || route.isBlank()) {
            return "/";
        }
        String r = route.trim();
        return r.startsWith("/") ? r : "/" + r;
    }

    private static double sanitize(double ms) {
        if (!Double.isFinite(ms) || ms < 0.0) {
            return 0.0;
        }
        return ms;
    }

    static double round3(double v) {
        if (!Double.isFinite(v)) {
            return 0.0;
        }
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static final class Stat {
        long count;
        long errors;
        double totalMs;
        double maxMs;

        void add(double ms, boolean error) {
            count++;
            if (error) {
                errors++;
            }
            totalMs += ms;
            if (ms > maxMs) {
                maxMs = ms;
            }
        }

        void error() {
            errors++;
        }

        void reset() {
            count = 0;
            errors = 0;
            totalMs = 0.0;
            maxMs = 0.0;
        }

        Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("count", count);
            m.put("errors", errors);
            m.put("totalMs", round3(totalMs));
            m.put("avgMs", count > 0 ? round3(totalMs / count) : 0.0);
            m.put("maxMs", round3(maxMs));
            return m;
        }
    }

    private static final class RouteStat {
        final Stat all = new Stat();
        final Map<Integer, Stat> byStatus = new TreeMap<>();

        void add(int status, double ms, boolean error) {
            all.add(ms, error);
            byStatus.computeIfAbsent(status, k -> new Stat()).add(ms, error);
        }

        Map<String, Object> toMap() {
            Map<String, Object> m = all.toMap();
            Map<String, Object> statuses = new LinkedHashMap<>();
            for (Map.Entry<Integer, Stat> e : byStatus.entrySet()) {
                statuses.put(String.valueOf(e.getKey()), e.getValue().toMap());
            }
            m.put("byStatus", statuses);
            return m;
        }
    }
}
