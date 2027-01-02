package com.mewcode.obs;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class OtlpExporterTest {

    private static final ObjectMapper JSON = new ObjectMapper();

    private record Captured(String method, String path, String contentType, String body) {}

    private HttpServer server;
    private ExecutorService serverPool;
    private BlockingQueue<Captured> traces;
    private BlockingQueue<Captured> metrics;
    private String baseUrl;

    @BeforeEach
    void setUp() throws Exception {
        traces = new LinkedBlockingQueue<>();
        metrics = new LinkedBlockingQueue<>();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/traces", ex -> capture(ex, traces));
        server.createContext("/v1/metrics", ex -> capture(ex, metrics));
        server.createContext("/fail/v1/traces", ex -> respond(ex, 500, "{\"error\":\"boom\"}"));
        server.createContext("/fail/v1/metrics", ex -> respond(ex, 500, "{\"error\":\"boom\"}"));
        serverPool = Executors.newCachedThreadPool();
        server.setExecutor(serverPool);
        server.start();
        baseUrl = "http://127.0.0.1:" + server.getAddress().getPort();
    }

    @AfterEach
    void tearDown() {
        if (server != null) {
            server.stop(0);
        }
        if (serverPool != null) {
            serverPool.shutdownNow();
        }
    }

    private static void capture(HttpExchange exchange, BlockingQueue<Captured> queue)
            throws IOException {
        String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
        queue.add(new Captured(exchange.getRequestMethod(), exchange.getRequestURI().getPath(),
                contentType, body));
        respond(exchange, 200, "{\"partialSuccess\":{}}");
    }

    private static void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }

    // ------------------------------------------------------------ helpers

    private static Map<String, Object> json(String body) throws Exception {
        return JSON.readValue(body, new TypeReference<>() {});
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object o) {
        return (Map<String, Object>) o;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> list(Object o) {
        return (List<Map<String, Object>>) o;
    }

    private static boolean attributesContain(Object rawAttrs, String key, Object expected) {
        if (!(rawAttrs instanceof List<?> attrs)) {
            return false;
        }
        for (Object rawAttr : attrs) {
            if (!(rawAttr instanceof Map<?, ?> attr) || !key.equals(attr.get("key"))) {
                continue;
            }
            Object rawValue = attr.get("value");
            if (!(rawValue instanceof Map<?, ?> any)) {
                continue;
            }
            if (any.containsKey("stringValue")) {
                return String.valueOf(expected).equals(any.get("stringValue"));
            }
            if (any.containsKey("boolValue")) {
                return expected.equals(any.get("boolValue"));
            }
            if (any.containsKey("intValue")) {
                return String.valueOf(expected).equals(any.get("intValue"));
            }
            if (any.containsKey("doubleValue") && expected instanceof Number n) {
                return ((Number) any.get("doubleValue")).doubleValue() == n.doubleValue();
            }
        }
        return false;
    }

    private static Map<String, Object> findMetric(List<Map<String, Object>> metricList, String name) {
        for (Map<String, Object> metric : metricList) {
            if (name.equals(metric.get("name"))) {
                return metric;
            }
        }
        return null;
    }

    private static List<Map<String, Object>> dataPoints(Map<String, Object> metric) {
        Map<String, Object> holder = metric.containsKey("sum") ? map(metric.get("sum"))
                : map(metric.get("gauge"));
        return list(holder.get("dataPoints"));
    }

    private static Map<String, Object> findDataPoint(List<Map<String, Object>> points, String key,
            String expected) {
        for (Map<String, Object> point : points) {
            if (attributesContain(point.get("attributes"), key, expected)) {
                return point;
            }
        }
        return null;
    }

    // ------------------------------------------------------------ tests

    @Test
    void periodicExportSendsOtlpTracesAndMetrics() throws Exception {
        Metrics m = new Metrics();
        m.recordHttp("GET", "/sessions", 200, 12.5);
        m.recordHttp("GET", "/sessions", 500, 1.5);
        m.recordTool("Read", 50.0, false);
        m.recordLlmCall(120.0, 100, 20);
        m.recordTurn(200.0);
        m.sseOpened(); // active=1

        Tracer tracer = new Tracer(100, 1.0, true);
        Tracer.Span root = tracer.newTrace("agent.run");
        root.attribute("session.id", "sess-1");
        Tracer.Span tool = tracer.newSpan(root, "tool Read");
        tool.attribute("tool.name", "Read");
        tool.attribute("tool.is_error", false);
        tool.attribute("tool.elapsed_ms", 50.0);
        tracer.endSpan(tool);
        tracer.endSpan(root);

        OtlpExporter exporter = new OtlpExporter(baseUrl + "/", "test-service", m, tracer, 50L);
        assertTrue(exporter.isConfigured());
        assertEquals(baseUrl, exporter.endpoint());
        exporter.start();
        assertTrue(exporter.isActive());
        try {
            Captured tc = traces.poll(5, TimeUnit.SECONDS);
            assertNotNull(tc, "expected POST /v1/traces");
            assertEquals("POST", tc.method());
            assertEquals("/v1/traces", tc.path());
            assertTrue(tc.contentType() != null && tc.contentType().startsWith("application/json"),
                    "content-type=" + tc.contentType());

            Map<String, Object> tracesJson = json(tc.body());
            List<Map<String, Object>> resourceSpans = list(tracesJson.get("resourceSpans"));
            assertEquals(1, resourceSpans.size());
            Map<String, Object> rs = resourceSpans.get(0);
            assertTrue(attributesContain(map(rs.get("resource")).get("attributes"), "service.name",
                    "test-service"), "service.name resource attribute missing");

            List<Map<String, Object>> scopeSpans = list(rs.get("scopeSpans"));
            assertEquals(1, scopeSpans.size());
            Map<String, Object> ss = scopeSpans.get(0);
            assertEquals("com.mewcode.obs", map(ss.get("scope")).get("name"));
            List<Map<String, Object>> spans = list(ss.get("spans"));
            assertEquals(2, spans.size());

            // 按结束时间正序：tool 先结束、root 后结束
            Map<String, Object> toolSpan = spans.get(0);
            Map<String, Object> rootSpan = spans.get(1);
            assertEquals("tool Read", toolSpan.get("name"));
            assertEquals("agent.run", rootSpan.get("name"));
            assertEquals(root.traceId(), toolSpan.get("traceId"));
            assertEquals(root.traceId(), rootSpan.get("traceId"));
            assertEquals(root.spanId(), toolSpan.get("parentSpanId"));
            assertFalse(rootSpan.containsKey("parentSpanId"), "root span should omit parentSpanId");
            assertTrue(String.valueOf(toolSpan.get("traceId")).matches("[0-9a-f]{32}"));
            assertTrue(String.valueOf(toolSpan.get("spanId")).matches("[0-9a-f]{16}"));
            long start = Long.parseLong(String.valueOf(toolSpan.get("startTimeUnixNano")));
            long end = Long.parseLong(String.valueOf(toolSpan.get("endTimeUnixNano")));
            assertTrue(start > 0L);
            assertTrue(end >= start);
            assertEquals(1, ((Number) toolSpan.get("kind")).intValue());
            assertTrue(attributesContain(toolSpan.get("attributes"), "tool.name", "Read"));
            assertTrue(attributesContain(toolSpan.get("attributes"), "tool.is_error", Boolean.FALSE));
            assertTrue(attributesContain(toolSpan.get("attributes"), "tool.elapsed_ms", 50.0));
            assertTrue(attributesContain(rootSpan.get("attributes"), "session.id", "sess-1"));

            Captured mc = metrics.poll(5, TimeUnit.SECONDS);
            assertNotNull(mc, "expected POST /v1/metrics");
            assertEquals("POST", mc.method());
            assertEquals("/v1/metrics", mc.path());
            assertTrue(mc.contentType() != null && mc.contentType().startsWith("application/json"),
                    "content-type=" + mc.contentType());

            Map<String, Object> metricsJson = json(mc.body());
            List<Map<String, Object>> resourceMetrics = list(metricsJson.get("resourceMetrics"));
            assertEquals(1, resourceMetrics.size());
            Map<String, Object> rm = resourceMetrics.get(0);
            assertTrue(attributesContain(map(rm.get("resource")).get("attributes"), "service.name",
                    "test-service"), "service.name resource metric attribute missing");
            List<Map<String, Object>> scopeMetrics = list(rm.get("scopeMetrics"));
            assertEquals(1, scopeMetrics.size());
            Map<String, Object> sm = scopeMetrics.get(0);
            assertEquals("com.mewcode.obs", map(sm.get("scope")).get("name"));
            List<Map<String, Object>> metricList = list(sm.get("metrics"));
            assertTrue(metricList.size() >= 10, "expected core metrics, got " + metricList.size());

            Map<String, Object> httpReq = findMetric(metricList, "mewcode.http.requests");
            assertNotNull(httpReq, "mewcode.http.requests missing");
            Map<String, Object> sum = map(httpReq.get("sum"));
            assertEquals(2, ((Number) sum.get("aggregationTemporality")).intValue());
            assertEquals(Boolean.TRUE, sum.get("isMonotonic"));
            List<Map<String, Object>> dps = list(sum.get("dataPoints"));
            assertEquals(2, dps.size());
            Map<String, Object> dp200 = findDataPoint(dps, "http.status_code", "200");
            assertNotNull(dp200);
            assertEquals("1", dp200.get("asInt"));
            assertTrue(attributesContain(dp200.get("attributes"), "http.route", "/sessions"));
            assertTrue(attributesContain(dp200.get("attributes"), "http.method", "GET"));
            assertTrue(Long.parseLong(String.valueOf(dp200.get("startTimeUnixNano"))) > 0L);
            assertTrue(Long.parseLong(String.valueOf(dp200.get("timeUnixNano"))) > 0L);
            Map<String, Object> dp500 = findDataPoint(dps, "http.status_code", "500");
            assertNotNull(dp500);
            assertEquals("1", dp500.get("asInt"));

            Map<String, Object> httpErr = findMetric(metricList, "mewcode.http.errors");
            assertNotNull(httpErr);
            Map<String, Object> dpErr = findDataPoint(
                    list(map(httpErr.get("sum")).get("dataPoints")), "http.status_code", "500");
            assertNotNull(dpErr);
            assertEquals("1", dpErr.get("asInt"));

            Map<String, Object> httpDur = findMetric(metricList, "mewcode.http.duration_ms");
            assertNotNull(httpDur);
            Map<String, Object> dpDur = findDataPoint(
                    list(map(httpDur.get("gauge")).get("dataPoints")), "http.status_code", "200");
            assertNotNull(dpDur);
            assertEquals(12.5, ((Number) dpDur.get("asDouble")).doubleValue(), 1e-9);

            Map<String, Object> llmIn = findMetric(metricList, "mewcode.llm.tokens.input");
            assertNotNull(llmIn);
            assertEquals("100", dataPoints(llmIn).get(0).get("asInt"));
            Map<String, Object> llmOut = findMetric(metricList, "mewcode.llm.tokens.output");
            assertNotNull(llmOut);
            assertEquals("20", dataPoints(llmOut).get(0).get("asInt"));

            Map<String, Object> toolCalls = findMetric(metricList, "mewcode.tool.calls");
            assertNotNull(toolCalls);
            Map<String, Object> toolDp = findDataPoint(list(map(toolCalls.get("sum"))
                    .get("dataPoints")), "tool.name", "Read");
            assertNotNull(toolDp);
            assertEquals("1", toolDp.get("asInt"));

            Map<String, Object> sseActive = findMetric(metricList, "mewcode.sse.active");
            assertNotNull(sseActive);
            assertEquals("1", dataPoints(sseActive).get(0).get("asInt"));

            Map<String, Object> heap = findMetric(metricList, "mewcode.jvm.memory.heap_used_bytes");
            assertNotNull(heap);
            assertTrue(Long.parseLong(String.valueOf(dataPoints(heap).get(0).get("asInt"))) > 0L);
        } finally {
            exporter.stop();
        }
        assertFalse(exporter.isActive());

        // stop 后不再发送任何请求
        Thread.sleep(100);
        traces.clear();
        metrics.clear();
        tracer.endSpan(tracer.newTrace("after-stop"));
        m.recordTool("Bash", 1.0, false);
        Thread.sleep(220);
        assertNull(traces.poll(100, TimeUnit.MILLISECONDS), "traces exported after stop");
        assertNull(metrics.poll(100, TimeUnit.MILLISECONDS), "metrics exported after stop");
    }

    @Test
    void exportOnceBatchesOnlyNewSpansAndAlwaysSendsMetrics() throws Exception {
        Metrics m = new Metrics();
        Tracer tracer = new Tracer(100, 1.0, true);
        OtlpExporter exporter = new OtlpExporter(baseUrl, "svc", m, tracer, 10_000L);
        assertTrue(exporter.isConfigured());
        assertFalse(exporter.isActive());

        // 没有 span 时只发 metrics，不发 traces
        assertTrue(exporter.exportOnce());
        Captured mc0 = metrics.poll(2, TimeUnit.SECONDS);
        assertNotNull(mc0, "metrics should be posted every tick");
        Map<String, Object> mj0 = json(mc0.body());
        assertNotNull(mj0.get("resourceMetrics"));
        assertNull(traces.poll(200, TimeUnit.MILLISECONDS), "no trace POST when no pending spans");

        // 第一段 span
        Tracer.Span s1 = tracer.newTrace("first");
        s1.attribute("k", "v1");
        tracer.endSpan(s1);
        assertTrue(exporter.exportOnce());
        Captured t1 = traces.poll(2, TimeUnit.SECONDS);
        assertNotNull(t1);
        List<Map<String, Object>> spans1 = traceSpans(json(t1.body()));
        assertEquals(1, spans1.size());
        assertEquals("first", spans1.get(0).get("name"));
        assertTrue(attributesContain(spans1.get(0).get("attributes"), "k", "v1"));
        assertNotNull(metrics.poll(2, TimeUnit.SECONDS));

        // 只导出新增 span，不重复导出第一段
        Tracer.Span s2 = tracer.newTrace("second");
        s2.attribute("k", "v2");
        tracer.endSpan(s2);
        assertTrue(exporter.exportOnce());
        Captured t2 = traces.poll(2, TimeUnit.SECONDS);
        assertNotNull(t2);
        List<Map<String, Object>> spans2 = traceSpans(json(t2.body()));
        assertEquals(1, spans2.size());
        assertEquals("second", spans2.get(0).get("name"));
        assertTrue(attributesContain(spans2.get(0).get("attributes"), "k", "v2"));
        assertNotNull(metrics.poll(2, TimeUnit.SECONDS));

        // 没有新 span：不发 traces，但仍发 metrics
        assertTrue(exporter.exportOnce());
        assertNotNull(metrics.poll(2, TimeUnit.SECONDS));
        assertNull(traces.poll(200, TimeUnit.MILLISECONDS));

        // tracer.clear() 后新 span 仍能正常导出（基线重置）
        tracer.clear();
        tracer.endSpan(tracer.newTrace("after-clear"));
        assertTrue(exporter.exportOnce());
        Captured t3 = traces.poll(2, TimeUnit.SECONDS);
        assertNotNull(t3);
        List<Map<String, Object>> spans3 = traceSpans(json(t3.body()));
        assertEquals(1, spans3.size());
        assertEquals("after-clear", spans3.get(0).get("name"));
        assertNotNull(metrics.poll(2, TimeUnit.SECONDS));
    }

    @Test
    void normalizeEndpointStripsTrailingSlashesAndOtlpSuffixes() {
        assertEquals("http://localhost:4318", OtlpExporter.normalizeEndpoint("http://localhost:4318"));
        assertEquals("http://localhost:4318", OtlpExporter.normalizeEndpoint("http://localhost:4318/"));
        assertEquals("http://localhost:4318",
                OtlpExporter.normalizeEndpoint("  http://localhost:4318/v1/traces  "));
        assertEquals("http://localhost:4318",
                OtlpExporter.normalizeEndpoint("http://localhost:4318/v1/metrics/"));
        assertEquals("http://localhost:4318/otlp",
                OtlpExporter.normalizeEndpoint("http://localhost:4318/otlp/"));
        assertNull(OtlpExporter.normalizeEndpoint(null));
        assertNull(OtlpExporter.normalizeEndpoint("   "));
    }

    @Test
    void unconfiguredAndInvalidEndpointsAreInert() throws Exception {
        Metrics m = new Metrics();
        Tracer tracer = new Tracer();
        OtlpExporter unconfigured = new OtlpExporter(null, "svc", m, tracer);
        assertFalse(unconfigured.isConfigured());
        assertNull(unconfigured.endpoint());
        assertFalse(unconfigured.isActive());
        unconfigured.start();
        assertFalse(unconfigured.isActive());
        assertFalse(unconfigured.exportOnce());
        unconfigured.stop(); // 安全

        OtlpExporter invalid = new OtlpExporter("ftp://bad-host", "svc", m, tracer, 50L);
        assertTrue(invalid.isConfigured());
        invalid.start();
        assertFalse(invalid.isActive());
        assertFalse(invalid.exportOnce());
        invalid.stop();
        assertNull(traces.poll(150, TimeUnit.MILLISECONDS));
        assertNull(metrics.poll(150, TimeUnit.MILLISECONDS));
    }

    @Test
    void httpErrorsAreToleratedWithoutThrowing() throws Exception {
        Metrics m = new Metrics();
        Tracer tracer = new Tracer(10, 1.0, true);
        tracer.endSpan(tracer.newTrace("s"));
        m.recordTool("Read", 1.0, false);

        OtlpExporter exporter = new OtlpExporter(baseUrl + "/fail", "svc", m, tracer, 50L);
        exporter.start();
        assertTrue(exporter.isActive());
        try {
            assertFalse(exporter.exportOnce(), "HTTP 500 should report failure, not throw");
            Thread.sleep(250); // 后台 tick 也会遇到 500，应保持静默且不终止
            assertTrue(exporter.isActive(), "exporter must stay active after failed export");
        } finally {
            exporter.stop();
        }
        assertFalse(exporter.isActive());
    }

    private static List<Map<String, Object>> traceSpans(Map<String, Object> traceJson) {
        Map<String, Object> resourceSpan = list(traceJson.get("resourceSpans")).get(0);
        Map<String, Object> scopeSpan = list(resourceSpan.get("scopeSpans")).get(0);
        return list(scopeSpan.get("spans"));
    }
}
