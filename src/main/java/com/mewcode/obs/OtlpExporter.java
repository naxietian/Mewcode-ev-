package com.mewcode.obs;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Best-effort OTLP/HTTP JSON exporter for local traces and metrics.
 *
 * <p>Every {@code intervalMs} (10 seconds by default) the exporter sends newly finished spans to
 * {@code <endpoint>/v1/traces} and the current metrics snapshot to {@code <endpoint>/v1/metrics}.
 * Export runs on a single daemon background thread; HTTP timeouts are short and all failures are
 * logged as a single concise line on stderr without throwing, so the exporter can never block or
 * break the main request/agent flow. When no endpoint is configured the exporter is inert: no
 * thread is started and no HTTP request is made.</p>
 */
public final class OtlpExporter {

    public static final long DEFAULT_INTERVAL_MS = 10_000L;

    private static final String SCOPE_NAME = "com.mewcode.obs";
    private static final String SCOPE_VERSION = "1.0.0";
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final String endpoint;
    private final String serviceName;
    private final Metrics metrics;
    private final Tracer tracer;
    private final long intervalMs;
    private final String startTimeUnixNano;
    private final HttpClient httpClient;
    private final AtomicBoolean started = new AtomicBoolean(false);
    private volatile ScheduledExecutorService scheduler;
    private volatile boolean active;
    private long exportedTraceTotal;

    public OtlpExporter(String endpoint, String serviceName, Metrics metrics, Tracer tracer) {
        this(endpoint, serviceName, metrics, tracer, DEFAULT_INTERVAL_MS);
    }

    public OtlpExporter(String endpoint, String serviceName, Metrics metrics, Tracer tracer,
            long intervalMs) {
        this.endpoint = normalizeEndpoint(endpoint);
        this.serviceName = (serviceName == null || serviceName.isBlank())
                ? ObsConfig.DEFAULT_SERVICE_NAME : serviceName.trim();
        this.metrics = metrics;
        this.tracer = tracer;
        this.intervalMs = Math.max(10L, intervalMs);
        this.startTimeUnixNano = Long.toString(System.currentTimeMillis() * 1_000_000L);
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2))
                .version(HttpClient.Version.HTTP_1_1)
                .build();
    }

    /** Starts the periodic export thread. No-op when no endpoint is configured or already started. */
    public void start() {
        if (endpoint == null || !started.compareAndSet(false, true)) {
            return;
        }
        if (!isValidEndpoint(endpoint)) {
            log("OTLP export disabled: invalid endpoint " + endpoint);
            return;
        }
        ScheduledExecutorService exec = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "mewcode-otlp-exporter");
            t.setDaemon(true);
            return t;
        });
        this.scheduler = exec;
        this.active = true;
        exec.scheduleWithFixedDelay(() -> {
            try {
                exportOnce();
            } catch (Throwable t) {
                log("export tick failed: " + t.getClass().getSimpleName() + ": " + t.getMessage());
            }
        }, intervalMs, intervalMs, TimeUnit.MILLISECONDS);
    }

    /** Stops the periodic export thread (if running). Safe to call multiple times. */
    public void stop() {
        ScheduledExecutorService exec = this.scheduler;
        this.scheduler = null;
        this.active = false;
        if (exec != null) {
            exec.shutdownNow();
            try {
                exec.awaitTermination(1, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /** True once the background export thread is running with a valid endpoint. */
    public boolean isActive() {
        return active;
    }

    /** True when a non-blank endpoint was supplied (the exporter is configured). */
    public boolean isConfigured() {
        return endpoint != null;
    }

    /** Base endpoint actually used (without trailing slash), or null when unconfigured. */
    public String endpoint() {
        return endpoint;
    }

    /**
     * Performs one export tick synchronously: sends pending spans (if any) and the current metrics
     * snapshot. Never throws; returns {@code false} when unconfigured or any request failed.
     */
    public boolean exportOnce() {
        if (endpoint == null || !isValidEndpoint(endpoint)) {
            return false;
        }
        boolean tracesOk;
        boolean metricsOk;
        try {
            tracesOk = exportTraces();
        } catch (Exception e) {
            log("trace payload failed: " + e.getClass().getSimpleName() + ": " + e.getMessage());
            tracesOk = false;
        }
        try {
            metricsOk = metrics == null ? true : exportMetrics();
        } catch (Exception e) {
            log("metrics payload failed: " + e.getClass().getSimpleName() + ": " + e.getMessage());
            metricsOk = false;
        }
        return tracesOk && metricsOk;
    }

    private boolean exportTraces() throws Exception {
        if (tracer == null) {
            return true;
        }
        long total = tracer.totalRecorded();
        long previous = exportedTraceTotal;
        if (total < previous) {
            // Tracer was cleared: restart from zero.
            previous = 0L;
            exportedTraceTotal = 0L;
        }
        long pending = total - previous;
        if (pending <= 0) {
            return true;
        }
        int n = (int) Math.min(pending, (long) tracer.size());
        if (n <= 0) {
            exportedTraceTotal = total;
            return true;
        }
        List<Map<String, Object>> newestFirst = tracer.recentSpans(n);
        List<Map<String, Object>> batch = new ArrayList<>(newestFirst);
        Collections.reverse(batch); // chronological order for OTLP
        String body = MAPPER.writeValueAsString(buildTracesPayload(batch));
        boolean ok = post("/v1/traces", body);
        if (ok) {
            exportedTraceTotal = total;
        }
        return ok;
    }

    private boolean exportMetrics() throws Exception {
        String body = MAPPER.writeValueAsString(buildMetricsPayload(metrics.snapshot()));
        return post("/v1/metrics", body);
    }

    private boolean post(String path, String body) {
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(endpoint + path))
                    .timeout(Duration.ofSeconds(5))
                    .header("Content-Type", "application/json")
                    .header("User-Agent", "mewcode-obs/1.0")
                    .POST(HttpRequest.BodyPublishers.ofString(body, StandardCharsets.UTF_8))
                    .build();
            HttpResponse<String> response = httpClient.send(request,
                    HttpResponse.BodyHandlers.ofString());
            int code = response.statusCode();
            if (code >= 200 && code < 300) {
                return true;
            }
            log("POST " + path + " -> HTTP " + code);
            return false;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            log("POST " + path + " interrupted");
            return false;
        } catch (Exception e) {
            log("POST " + path + " failed: " + e.getClass().getSimpleName() + ": "
                    + e.getMessage());
            return false;
        }
    }

    // ------------------------------------------------------------ OTLP traces JSON

    private Map<String, Object> buildTracesPayload(List<Map<String, Object>> spans) {
        List<Map<String, Object>> otlpSpans = new ArrayList<>(spans.size());
        for (Map<String, Object> span : spans) {
            Map<String, Object> out = new LinkedHashMap<>();
            String traceId = String.valueOf(span.get("traceId"));
            String spanId = String.valueOf(span.get("spanId"));
            String parentId = span.get("parentId") == null ? "" : String.valueOf(span.get("parentId"));
            out.put("traceId", traceId);
            out.put("spanId", spanId);
            if (!parentId.isEmpty()) {
                out.put("parentSpanId", parentId);
            }
            out.put("name", String.valueOf(span.get("name")));
            out.put("kind", 1); // SPAN_KIND_INTERNAL
            long startMs = asLong(span.get("startMs"));
            double durationMs = asDouble(span.get("durationMs"));
            long startNano = startMs * 1_000_000L;
            long endNano = startNano + Math.max(0L, Math.round(durationMs * 1_000_000.0));
            out.put("startTimeUnixNano", Long.toString(startNano));
            out.put("endTimeUnixNano", Long.toString(endNano));
            out.put("attributes", otlpAttributes(span.get("attributes")));
            otlpSpans.add(out);
        }

        Map<String, Object> scope = new LinkedHashMap<>();
        scope.put("name", SCOPE_NAME);
        scope.put("version", SCOPE_VERSION);
        Map<String, Object> scopeSpans = new LinkedHashMap<>();
        scopeSpans.put("scope", scope);
        scopeSpans.put("spans", otlpSpans);

        Map<String, Object> resource = new LinkedHashMap<>();
        resource.put("attributes", otlpAttributes(Map.of("service.name", serviceName)));
        Map<String, Object> resourceSpans = new LinkedHashMap<>();
        resourceSpans.put("resource", resource);
        resourceSpans.put("scopeSpans", List.of(scopeSpans));

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("resourceSpans", List.of(resourceSpans));
        return payload;
    }

    // ------------------------------------------------------------ OTLP metrics JSON

    @SuppressWarnings("unchecked")
    private Map<String, Object> buildMetricsPayload(Map<String, Object> snapshot) {
        List<Map<String, Object>> metricList = new ArrayList<>();

        Map<String, Object> http = asMap(snapshot.get("http"));
        Map<String, Object> byRoute = asMap(http.get("byRoute"));
        List<Map<String, Object>> httpRequestPoints = new ArrayList<>();
        List<Map<String, Object>> httpErrorPoints = new ArrayList<>();
        List<Map<String, Object>> httpDurationPoints = new ArrayList<>();
        for (Map.Entry<String, Object> routeEntry : byRoute.entrySet()) {
            String routeKey = routeEntry.getKey();
            String method = "GET";
            String route = routeKey;
            int split = routeKey.indexOf(' ');
            if (split > 0) {
                method = routeKey.substring(0, split);
                route = routeKey.substring(split + 1);
            }
            Map<String, Object> routeStat = asMap(routeEntry.getValue());
            Map<String, Object> byStatus = asMap(routeStat.get("byStatus"));
            for (Map.Entry<String, Object> statusEntry : byStatus.entrySet()) {
                long status = parseLong(statusEntry.getKey(), 0L);
                Map<String, Object> statusStat = asMap(statusEntry.getValue());
                List<Map<String, Object>> attrs = new ArrayList<>();
                attrs.add(strAttr("http.method", method));
                attrs.add(strAttr("http.route", route));
                attrs.add(intAttr("http.status_code", status));
                httpRequestPoints.add(intPoint(attrs, asLong(statusStat.get("count"))));
                httpErrorPoints.add(intPoint(attrs, asLong(statusStat.get("errors"))));
                httpDurationPoints.add(doublePoint(attrs, asDouble(statusStat.get("avgMs"))));
            }
        }
        if (!httpRequestPoints.isEmpty()) {
            metricList.add(sumMetric("mewcode.http.requests", "1", httpRequestPoints));
            metricList.add(sumMetric("mewcode.http.errors", "1", httpErrorPoints));
            metricList.add(gaugeMetric("mewcode.http.duration_ms", "ms", httpDurationPoints));
        }

        Map<String, Object> tools = asMap(snapshot.get("tools"));
        Map<String, Object> byName = asMap(tools.get("byName"));
        List<Map<String, Object>> toolCallPoints = new ArrayList<>();
        List<Map<String, Object>> toolErrorPoints = new ArrayList<>();
        List<Map<String, Object>> toolDurationPoints = new ArrayList<>();
        for (Map.Entry<String, Object> toolEntry : byName.entrySet()) {
            Map<String, Object> toolStat = asMap(toolEntry.getValue());
            List<Map<String, Object>> attrs = List.of(strAttr("tool.name", toolEntry.getKey()));
            toolCallPoints.add(intPoint(attrs, asLong(toolStat.get("count"))));
            toolErrorPoints.add(intPoint(attrs, asLong(toolStat.get("errors"))));
            toolDurationPoints.add(doublePoint(attrs, asDouble(toolStat.get("avgMs"))));
        }
        if (!toolCallPoints.isEmpty()) {
            metricList.add(sumMetric("mewcode.tool.calls", "1", toolCallPoints));
            metricList.add(sumMetric("mewcode.tool.errors", "1", toolErrorPoints));
            metricList.add(gaugeMetric("mewcode.tool.duration_ms", "ms", toolDurationPoints));
        }

        List<Map<String, Object>> noAttrs = List.of();
        Map<String, Object> llm = asMap(snapshot.get("llm"));
        metricList.add(sumMetric("mewcode.llm.calls", "1",
                List.of(intPoint(noAttrs, asLong(llm.get("calls"))))));
        metricList.add(sumMetric("mewcode.llm.errors", "1",
                List.of(intPoint(noAttrs, asLong(llm.get("errors"))))));
        metricList.add(sumMetric("mewcode.llm.tokens.input", "1",
                List.of(intPoint(noAttrs, asLong(llm.get("inputTokens"))))));
        metricList.add(sumMetric("mewcode.llm.tokens.output", "1",
                List.of(intPoint(noAttrs, asLong(llm.get("outputTokens"))))));
        metricList.add(gaugeMetric("mewcode.llm.duration_ms", "ms",
                List.of(doublePoint(noAttrs, asDouble(llm.get("avgMs"))))));

        Map<String, Object> turns = asMap(snapshot.get("turns"));
        metricList.add(sumMetric("mewcode.turns.count", "1",
                List.of(intPoint(noAttrs, asLong(turns.get("count"))))));
        metricList.add(sumMetric("mewcode.turns.errors", "1",
                List.of(intPoint(noAttrs, asLong(turns.get("errors"))))));
        metricList.add(gaugeMetric("mewcode.turns.duration_ms", "ms",
                List.of(doublePoint(noAttrs, asDouble(turns.get("avgMs"))))));

        Map<String, Object> sse = asMap(snapshot.get("sse"));
        metricList.add(gaugeMetric("mewcode.sse.active", "1",
                List.of(intPoint(noAttrs, asLong(sse.get("active"))))));

        Map<String, Object> jvm = asMap(snapshot.get("jvm"));
        metricList.add(gaugeMetric("mewcode.jvm.memory.heap_used_bytes", "By",
                List.of(intPoint(noAttrs, asLong(jvm.get("heapUsedBytes"))))));
        metricList.add(gaugeMetric("mewcode.jvm.memory.heap_max_bytes", "By",
                List.of(intPoint(noAttrs, asLong(jvm.get("heapMaxBytes"))))));
        metricList.add(gaugeMetric("mewcode.jvm.memory.nonheap_used_bytes", "By",
                List.of(intPoint(noAttrs, asLong(jvm.get("nonHeapUsedBytes"))))));
        metricList.add(gaugeMetric("mewcode.jvm.threads", "1",
                List.of(intPoint(noAttrs, asLong(jvm.get("threadCount"))))));

        Map<String, Object> scope = new LinkedHashMap<>();
        scope.put("name", SCOPE_NAME);
        scope.put("version", SCOPE_VERSION);
        Map<String, Object> scopeMetrics = new LinkedHashMap<>();
        scopeMetrics.put("scope", scope);
        scopeMetrics.put("metrics", metricList);

        Map<String, Object> resource = new LinkedHashMap<>();
        resource.put("attributes", otlpAttributes(Map.of("service.name", serviceName)));
        Map<String, Object> resourceMetrics = new LinkedHashMap<>();
        resourceMetrics.put("resource", resource);
        resourceMetrics.put("scopeMetrics", List.of(scopeMetrics));

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("resourceMetrics", List.of(resourceMetrics));
        return payload;
    }

    private Map<String, Object> sumMetric(String name, String unit,
            List<Map<String, Object>> dataPoints) {
        Map<String, Object> sum = new LinkedHashMap<>();
        sum.put("dataPoints", dataPoints);
        sum.put("aggregationTemporality", 2); // CUMULATIVE
        sum.put("isMonotonic", true);
        Map<String, Object> metric = new LinkedHashMap<>();
        metric.put("name", name);
        metric.put("unit", unit);
        metric.put("sum", sum);
        return metric;
    }

    private Map<String, Object> gaugeMetric(String name, String unit,
            List<Map<String, Object>> dataPoints) {
        Map<String, Object> gauge = new LinkedHashMap<>();
        gauge.put("dataPoints", dataPoints);
        Map<String, Object> metric = new LinkedHashMap<>();
        metric.put("name", name);
        metric.put("unit", unit);
        metric.put("gauge", gauge);
        return metric;
    }

    private Map<String, Object> intPoint(List<Map<String, Object>> attributes, long value) {
        Map<String, Object> point = new LinkedHashMap<>();
        point.put("attributes", attributes);
        point.put("startTimeUnixNano", startTimeUnixNano);
        point.put("timeUnixNano", nowUnixNano());
        point.put("asInt", Long.toString(value));
        return point;
    }

    private Map<String, Object> doublePoint(List<Map<String, Object>> attributes, double value) {
        Map<String, Object> point = new LinkedHashMap<>();
        point.put("attributes", attributes);
        point.put("startTimeUnixNano", startTimeUnixNano);
        point.put("timeUnixNano", nowUnixNano());
        point.put("asDouble", Double.isFinite(value) ? value : 0.0);
        return point;
    }

    private static String nowUnixNano() {
        return Long.toString(System.currentTimeMillis() * 1_000_000L);
    }

    private static Map<String, Object> strAttr(String key, String value) {
        Map<String, Object> attr = new LinkedHashMap<>();
        attr.put("key", key);
        Map<String, Object> any = new LinkedHashMap<>();
        any.put("stringValue", value == null ? "" : value);
        attr.put("value", any);
        return attr;
    }

    private static Map<String, Object> intAttr(String key, long value) {
        Map<String, Object> attr = new LinkedHashMap<>();
        attr.put("key", key);
        Map<String, Object> any = new LinkedHashMap<>();
        any.put("intValue", Long.toString(value));
        attr.put("value", any);
        return attr;
    }

    private static List<Map<String, Object>> otlpAttributes(Object raw) {
        if (!(raw instanceof Map<?, ?> map) || map.isEmpty()) {
            return List.of();
        }
        List<Map<String, Object>> out = new ArrayList<>(map.size());
        for (Map.Entry<?, ?> e : map.entrySet()) {
            if (e.getKey() == null || e.getValue() == null) {
                continue;
            }
            Map<String, Object> attr = new LinkedHashMap<>();
            attr.put("key", String.valueOf(e.getKey()));
            Map<String, Object> any = new LinkedHashMap<>();
            Object v = e.getValue();
            if (v instanceof Integer || v instanceof Long || v instanceof Short || v instanceof Byte) {
                any.put("intValue", Long.toString(((Number) v).longValue()));
            } else if (v instanceof Float || v instanceof Double) {
                double d = ((Number) v).doubleValue();
                any.put("doubleValue", Double.isFinite(d) ? d : 0.0);
            } else if (v instanceof Boolean) {
                any.put("boolValue", v);
            } else {
                any.put("stringValue", String.valueOf(v));
            }
            attr.put("value", any);
            out.add(attr);
        }
        return out;
    }

    // ------------------------------------------------------------ helpers

    static String normalizeEndpoint(String raw) {
        if (raw == null) {
            return null;
        }
        String s = raw.trim();
        if (s.isEmpty()) {
            return null;
        }
        while (s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        for (String suffix : new String[] {"/v1/traces", "/v1/metrics"}) {
            if (s.endsWith(suffix)) {
                s = s.substring(0, s.length() - suffix.length());
                while (s.endsWith("/")) {
                    s = s.substring(0, s.length() - 1);
                }
                break;
            }
        }
        return s.isEmpty() ? null : s;
    }

    private static boolean isValidEndpoint(String endpoint) {
        if (endpoint == null || endpoint.isBlank()) {
            return false;
        }
        try {
            URI uri = URI.create(endpoint);
            String scheme = uri.getScheme();
            if (scheme == null
                    || (!scheme.equalsIgnoreCase("http") && !scheme.equalsIgnoreCase("https"))) {
                return false;
            }
            String host = uri.getHost();
            return host != null && !host.isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    private static void log(String message) {
        try {
            System.err.println("[obs] OTLP export: " + message);
        } catch (Throwable ignored) {
            // logging must never break the caller
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
    }

    private static long asLong(Object value) {
        if (value instanceof Number n) {
            return n.longValue();
        }
        return parseLong(value, 0L);
    }

    private static double asDouble(Object value) {
        if (value instanceof Number n) {
            return n.doubleValue();
        }
        try {
            return value == null ? 0.0 : Double.parseDouble(String.valueOf(value));
        } catch (NumberFormatException e) {
            return 0.0;
        }
    }

    private static long parseLong(Object value, long fallback) {
        if (value instanceof Number n) {
            return n.longValue();
        }
        try {
            return value == null ? fallback : Long.parseLong(String.valueOf(value).trim());
        } catch (NumberFormatException e) {
            return fallback;
        }
    }
}
