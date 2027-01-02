package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.tool.ToolRegistry;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 可观测性 API 集成：/metrics、/traces、/diagnostics/crash 鉴权与结构，HTTP 请求计数与 span，
 * Agent 事件（ToolUse/ToolResult/Usage/TurnComplete/LoopComplete）对工具/LLM/turns 指标和 span 的更新，
 * 以及 crash.log 解析容错。可观测性端点自身不计入 HTTP 指标与 span。
 */
class MetricsApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5)).build();

    @TempDir
    Path tempDir;

    private String previousUserDir;
    private String previousUserHome;
    private Path workDir;
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;
    private FakeAgent fake;

    private static final class NoopClient implements LlmClient {
        @Override public BlockingQueue<StreamEvent> stream(ConversationManager conv,
                List<Map<String, Object>> tools) {
            return new LinkedBlockingQueue<>();
        }
        @Override public void setSystemPrompt(String prompt) {}
    }

    /** 假的 Agent：不跑真实循环，但走真实 startAgentRun / consumeAgentEvents / endStreaming 路径。 */
    private static final class FakeAgent extends Agent {
        final BlockingQueue<AgentEvent> queue = new LinkedBlockingQueue<>();
        volatile boolean running;

        FakeAgent() {
            super(new NoopClient(), new ToolRegistry(), "anthropic", new ProviderConfig());
        }
        @Override public BlockingQueue<AgentEvent> run(ConversationManager conv) {
            running = true;
            return queue;
        }
        @Override public boolean isRunning() { return running; }
        @Override public boolean queueGuide(String text) { return true; }
        @Override public void cancel() {}
    }

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        previousUserHome = System.getProperty("user.home");
        Path homeDir = tempDir.resolve("home");
        workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir);
        Files.createDirectories(workDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty("user.dir", workDir.toString());
        Path cfg = homeDir.resolve(".mewcode").resolve("config.yaml");
        Files.createDirectories(cfg.getParent());
        Files.writeString(cfg, """
                providers:
                  - name: 'Test'
                    protocol: openai-compat
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'sk-test'
                    model: 'test-model'
                    context_window: 128000
                    max_output_tokens: 1024
                permission_mode: default
                """);

        ProviderConfig p = new ProviderConfig();
        p.setName("Test");
        p.setProtocol("openai-compat");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setApiKey("sk-test");
        p.setModel("test-model");
        p.setContextWindow(128_000);
        p.setMaxOutputTokens(1024);
        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1", false, false);
        fake = new FakeAgent();
        server.setAgentForTest(fake, new ConversationManager(), "obs-sess");
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    @AfterEach
    void tearDown() {
        try {
            if (app != null) app.stop();
        } finally {
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
        }
    }

    // ------------------------------------------------------------ helpers

    private HttpResponse<String> get(String path, boolean withToken) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(10))
                .GET();
        if (withToken) {
            builder.header("Authorization", "Bearer " + token);
        }
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> post(String path, String body) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        return HTTP.send(req, HttpResponse.BodyHandlers.ofString());
    }

    private Map<String, Object> json(HttpResponse<String> response) throws Exception {
        return JSON.readValue(response.body(), new TypeReference<>() {});
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object o) {
        return (Map<String, Object>) o;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> list(Object o) {
        return (List<Map<String, Object>>) o;
    }

    private void await(java.util.function.BooleanSupplier condition, String message) throws Exception {
        long deadline = System.currentTimeMillis() + 5000;
        while (!condition.getAsBoolean() && System.currentTimeMillis() < deadline) {
            Thread.sleep(15);
        }
        assertTrue(condition.getAsBoolean(), message);
    }

    // ------------------------------------------------------------ tests

    @Test
    void observabilityEndpointsRequireAuthAndReturnStableStructure() throws Exception {
        // 无 token / 错误 token 均 401
        assertEquals(401, get("/metrics", false).statusCode());
        assertEquals(401, get("/traces", false).statusCode());
        assertEquals(401, get("/diagnostics/crash", false).statusCode());
        HttpRequest badToken = HttpRequest.newBuilder(URI.create(baseUrl + "/metrics"))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer not-the-token")
                .GET().build();
        assertEquals(401, HTTP.send(badToken, HttpResponse.BodyHandlers.ofString()).statusCode());

        // 鉴权后的 /metrics：完整稳定结构；可观测性端点自身未计入 HTTP 指标
        HttpResponse<String> metricsResp = get("/metrics", true);
        assertEquals(200, metricsResp.statusCode(), metricsResp.body());
        Map<String, Object> m = json(metricsResp);
        assertEquals(Boolean.TRUE, m.get("enabled"));
        assertTrue(((Number) m.get("generatedAt")).longValue() > 0L, "generatedAt");
        assertTrue(((Number) m.get("uptimeMs")).longValue() >= 0L, "uptimeMs");

        Map<String, Object> http = map(m.get("http"));
        for (String key : List.of("total", "errors", "active", "totalMs", "avgMs", "maxMs")) {
            assertTrue(http.containsKey(key), "http." + key + " missing");
        }
        assertEquals(0L, ((Number) http.get("total")).longValue());
        assertEquals(0L, ((Number) http.get("errors")).longValue());
        assertEquals(0L, ((Number) http.get("active")).longValue());
        assertTrue(map(http.get("byRoute")).isEmpty());
        assertTrue(map(http.get("byStatus")).isEmpty());

        Map<String, Object> tools = map(m.get("tools"));
        assertEquals(0L, ((Number) tools.get("total")).longValue());
        assertEquals(0L, ((Number) tools.get("errors")).longValue());
        assertTrue(map(tools.get("byName")).isEmpty());

        Map<String, Object> llm = map(m.get("llm"));
        for (String key : List.of("calls", "errors", "totalMs", "avgMs", "maxMs",
                "inputTokens", "outputTokens", "totalTokens")) {
            assertTrue(llm.containsKey(key), "llm." + key + " missing");
        }
        assertEquals(0L, ((Number) llm.get("calls")).longValue());
        assertEquals(0L, ((Number) llm.get("inputTokens")).longValue());
        assertEquals(0L, ((Number) llm.get("totalTokens")).longValue());

        Map<String, Object> turns = map(m.get("turns"));
        assertEquals(0L, ((Number) turns.get("count")).longValue());
        assertEquals(0L, ((Number) turns.get("errors")).longValue());

        Map<String, Object> sse = map(m.get("sse"));
        assertEquals(0L, ((Number) sse.get("active")).longValue());
        assertEquals(0L, ((Number) sse.get("total")).longValue());

        Map<String, Object> jvm = map(m.get("jvm"));
        for (String key : List.of("heapUsedBytes", "heapCommittedBytes", "heapMaxBytes",
                "nonHeapUsedBytes", "threadCount", "uptimeMs", "availableProcessors")) {
            assertTrue(jvm.containsKey(key), "jvm." + key + " missing");
        }
        assertTrue(((Number) jvm.get("heapUsedBytes")).longValue() > 0L);
        assertTrue(((Number) jvm.get("threadCount")).longValue() > 0L);
        assertTrue(((Number) jvm.get("availableProcessors")).longValue() > 0L);

        Map<String, Object> spans = map(m.get("spans"));
        assertTrue(spans.containsKey("count"));
        assertTrue(spans.containsKey("capacity"));
        assertTrue(spans.containsKey("sampleRate"));
        assertEquals(Boolean.TRUE, spans.get("enabled"));
        assertEquals(0L, ((Number) spans.get("count")).longValue());
        assertTrue(((Number) spans.get("capacity")).intValue() >= 1);
        assertEquals(1.0, ((Number) spans.get("sampleRate")).doubleValue(), 1e-9);

        // 空 /traces
        HttpResponse<String> tracesResp = get("/traces", true);
        assertEquals(200, tracesResp.statusCode(), tracesResp.body());
        Map<String, Object> t = json(tracesResp);
        assertEquals(Boolean.TRUE, t.get("ok"));
        assertEquals(100L, ((Number) t.get("limit")).longValue());
        assertEquals(0L, ((Number) t.get("total")).longValue());
        assertEquals(Boolean.TRUE, t.get("enabled"));
        assertTrue(list(t.get("spans")).isEmpty());

        // 没有 crash.log：200 + exists:false + 空 entries
        HttpResponse<String> crashResp = get("/diagnostics/crash", true);
        assertEquals(200, crashResp.statusCode(), crashResp.body());
        Map<String, Object> c = json(crashResp);
        assertEquals(Boolean.TRUE, c.get("ok"));
        assertEquals(Boolean.FALSE, c.get("exists"));
        assertEquals(".mewcode/crash.log", c.get("path"));
        assertEquals(0L, ((Number) c.get("total")).longValue());
        assertEquals(0L, ((Number) c.get("count")).longValue());
        assertTrue(list(c.get("entries")).isEmpty());
    }

    @Test
    void httpMetricsAndTracesTrackRequestsButExcludeObservabilityAndAudit() throws Exception {
        // 未带 token：401，计入错误与 route
        assertEquals(401, get("/sessions", false).statusCode());
        // 带 token：200
        HttpResponse<String> sessions = get("/sessions", true);
        assertEquals(200, sessions.statusCode(), sessions.body());
        // /audit 与三个可观测性端点本身都不计入
        assertEquals(200, get("/audit", true).statusCode());
        assertEquals(200, get("/metrics", true).statusCode());
        assertEquals(200, get("/diagnostics/crash", true).statusCode());

        Map<String, Object> m = json(get("/metrics", true));
        Map<String, Object> http = map(m.get("http"));
        assertEquals(2L, ((Number) http.get("total")).longValue());
        assertEquals(1L, ((Number) http.get("errors")).longValue());
        assertEquals(0L, ((Number) http.get("active")).longValue());
        assertTrue(((Number) http.get("totalMs")).doubleValue() >= 0.0);
        assertTrue(((Number) http.get("maxMs")).doubleValue() >= ((Number) http.get("avgMs")).doubleValue());

        Map<String, Object> byRoute = map(http.get("byRoute"));
        assertEquals(1, byRoute.size(), "only GET /sessions should be counted, got " + byRoute.keySet());
        assertTrue(byRoute.containsKey("GET /sessions"));
        for (String ignored : List.of("GET /audit", "GET /metrics", "GET /traces",
                "GET /diagnostics/crash")) {
            assertFalse(byRoute.containsKey(ignored), ignored + " must not be counted");
        }
        Map<String, Object> route = map(byRoute.get("GET /sessions"));
        assertEquals(2L, ((Number) route.get("count")).longValue());
        assertEquals(1L, ((Number) route.get("errors")).longValue());
        assertEquals(1L, ((Number) map(map(route.get("byStatus")).get("200")).get("count")).longValue());
        assertEquals(1L, ((Number) map(map(route.get("byStatus")).get("401")).get("count")).longValue());

        Map<String, Object> byStatus = map(http.get("byStatus"));
        assertEquals(1L, ((Number) byStatus.get("200")).longValue());
        assertEquals(1L, ((Number) byStatus.get("401")).longValue());

        // /traces：最近 span 倒序，包含 route 与状态码；不含被排除的端点
        HttpResponse<String> tracesResp = get("/traces?limit=50", true);
        assertEquals(200, tracesResp.statusCode(), tracesResp.body());
        Map<String, Object> t = json(tracesResp);
        assertEquals(Boolean.TRUE, t.get("ok"));
        assertEquals(50L, ((Number) t.get("limit")).longValue());
        assertEquals(2L, ((Number) t.get("total")).longValue());
        List<Map<String, Object>> spans = list(t.get("spans"));
        assertEquals(2, spans.size());
        Map<String, Object> newest = spans.get(0);
        Map<String, Object> oldest = spans.get(1);
        assertEquals("GET /sessions", newest.get("name"));
        assertEquals("GET /sessions", oldest.get("name"));
        assertEquals(200L, ((Number) map(newest.get("attributes")).get("http.status_code")).longValue());
        assertEquals(401L, ((Number) map(oldest.get("attributes")).get("http.status_code")).longValue());
        assertEquals("GET", map(newest.get("attributes")).get("http.method"));
        assertEquals("/sessions", map(newest.get("attributes")).get("http.route"));
        assertTrue(map(newest.get("attributes")).get("http.duration_ms") instanceof Number);
        assertEquals("", newest.get("parentId"));
        assertTrue(String.valueOf(newest.get("traceId")).matches("[0-9a-f]{32}"));
        assertTrue(String.valueOf(newest.get("spanId")).matches("[0-9a-f]{16}"));
        assertTrue(((Number) newest.get("startMs")).longValue() > 0L);
        assertTrue(((Number) newest.get("durationMs")).doubleValue() >= 0.0);
        for (Map<String, Object> span : spans) {
            String name = String.valueOf(span.get("name"));
            for (String ignored : List.of("/audit", "/metrics", "/traces", "/diagnostics/crash")) {
                assertFalse(name.contains(ignored), "span for excluded route: " + name);
            }
        }

        // limit 归一化：上限 500、下限 1、非法回退 100
        assertEquals(500L, ((Number) json(get("/traces?limit=9999", true)).get("limit")).longValue());
        assertEquals(1L, ((Number) json(get("/traces?limit=0", true)).get("limit")).longValue());
        assertEquals(1, list(json(get("/traces?limit=1", true)).get("spans")).size());
        Map<String, Object> fallback = json(get("/traces?limit=abc", true));
        assertEquals(100L, ((Number) fallback.get("limit")).longValue());
        assertEquals(2, list(fallback.get("spans")).size());
    }

    @Test
    void agentEventsUpdateToolLlmTurnMetricsAndSpans() throws Exception {
        HttpResponse<String> start = post("/messages", "{\"content\":\"hi\"}");
        assertEquals(202, start.statusCode(), start.body());
        await(() -> fake.running && server.isStreamingForTest(), "普通消息应进入执行态");

        // 第一轮：Usage → ToolUse → ToolResult → TurnComplete
        fake.queue.add(new AgentEvent.UsageEvent(100, 20));
        fake.queue.add(new AgentEvent.ToolUseEvent("t1", "Read", Map.of("file_path", "a.txt")));
        fake.queue.add(new AgentEvent.ToolResultEvent("t1", "Read", "content", false, 0.05));
        fake.queue.add(new AgentEvent.TurnComplete(1));
        // 第二轮：Usage（累计值） → 失败的 Bash → ToolResult → TurnComplete → LoopComplete
        fake.queue.add(new AgentEvent.UsageEvent(150, 30));
        fake.queue.add(new AgentEvent.ToolUseEvent("t2", "Bash", Map.of("command", "false")));
        fake.queue.add(new AgentEvent.ToolResultEvent("t2", "Bash", "boom", true, 0.25));
        fake.queue.add(new AgentEvent.TurnComplete(2));
        fake.queue.add(new AgentEvent.LoopComplete(2));

        await(() -> !server.isStreamingForTest(), "LoopComplete 后应释放 streaming");

        Map<String, Object> m = null;
        long deadline = System.currentTimeMillis() + 5000;
        while (System.currentTimeMillis() < deadline) {
            m = json(get("/metrics", true));
            Map<String, Object> tools = map(m.get("tools"));
            if (((Number) tools.get("total")).longValue() == 2L
                    && ((Number) map(m.get("turns")).get("count")).longValue() == 2L) {
                break;
            }
            Thread.sleep(20);
        }
        assertNotNull(m);

        Map<String, Object> tools = map(m.get("tools"));
        assertEquals(2L, ((Number) tools.get("total")).longValue());
        assertEquals(1L, ((Number) tools.get("errors")).longValue());
        assertEquals(300.0, ((Number) tools.get("totalMs")).doubleValue(), 0.01);
        Map<String, Object> byName = map(tools.get("byName"));
        Map<String, Object> read = map(byName.get("Read"));
        Map<String, Object> bash = map(byName.get("Bash"));
        assertNotNull(read, "Read tool stat missing: " + byName.keySet());
        assertNotNull(bash, "Bash tool stat missing: " + byName.keySet());
        assertEquals(1L, ((Number) read.get("count")).longValue());
        assertEquals(0L, ((Number) read.get("errors")).longValue());
        assertEquals(50.0, ((Number) read.get("totalMs")).doubleValue(), 0.01);
        assertEquals(1L, ((Number) bash.get("count")).longValue());
        assertEquals(1L, ((Number) bash.get("errors")).longValue());
        assertEquals(250.0, ((Number) bash.get("totalMs")).doubleValue(), 0.01);

        Map<String, Object> llm = map(m.get("llm"));
        assertEquals(2L, ((Number) llm.get("calls")).longValue());
        assertEquals(0L, ((Number) llm.get("errors")).longValue());
        assertEquals(150L, ((Number) llm.get("inputTokens")).longValue());
        assertEquals(30L, ((Number) llm.get("outputTokens")).longValue());
        assertEquals(180L, ((Number) llm.get("totalTokens")).longValue());
        assertTrue(((Number) llm.get("totalMs")).doubleValue() >= 0.0);

        Map<String, Object> turns = map(m.get("turns"));
        assertEquals(2L, ((Number) turns.get("count")).longValue());
        assertEquals(0L, ((Number) turns.get("errors")).longValue());
        assertTrue(((Number) turns.get("totalMs")).doubleValue() >= 0.0);

        // /traces：HTTP POST /messages span + agent.run 根 span + 两个 tool 子 span
        Map<String, Object> t = json(get("/traces?limit=50", true));
        List<Map<String, Object>> spans = list(t.get("spans"));
        assertEquals(4, spans.size(),
                "expected POST /messages + agent.run + tool Read + tool Bash, got " + spans);

        Map<String, Object> httpSpan = null;
        Map<String, Object> runSpan = null;
        Map<String, Object> readSpan = null;
        Map<String, Object> bashSpan = null;
        for (Map<String, Object> span : spans) {
            String name = String.valueOf(span.get("name"));
            if ("POST /messages".equals(name)) httpSpan = span;
            if ("agent.run".equals(name)) runSpan = span;
            if ("tool Read".equals(name)) readSpan = span;
            if ("tool Bash".equals(name)) bashSpan = span;
        }
        assertNotNull(httpSpan, "POST /messages http span missing");
        assertNotNull(runSpan, "agent.run span missing");
        assertNotNull(readSpan, "tool Read span missing");
        assertNotNull(bashSpan, "tool Bash span missing");
        Map<String, Object> httpAttrs = map(httpSpan.get("attributes"));
        assertEquals("POST", httpAttrs.get("http.method"));
        assertEquals("/messages", httpAttrs.get("http.route"));
        assertEquals(202L, ((Number) httpAttrs.get("http.status_code")).longValue());
        assertEquals("", httpSpan.get("parentId"));

        Map<String, Object> runAttrs = map(runSpan.get("attributes"));
        assertEquals("obs-sess", runAttrs.get("session.id"));
        assertEquals(2L, ((Number) runAttrs.get("turns")).longValue());
        assertEquals(Boolean.FALSE, runAttrs.get("cancelled"));
        assertTrue(((Number) runAttrs.get("elapsed_ms")).doubleValue() >= 0.0);
        assertEquals("", runSpan.get("parentId"));

        String runSpanId = String.valueOf(runSpan.get("spanId"));
        String runTraceId = String.valueOf(runSpan.get("traceId"));
        assertEquals(runSpanId, readSpan.get("parentId"));
        assertEquals(runSpanId, bashSpan.get("parentId"));
        assertEquals(runTraceId, readSpan.get("traceId"));
        assertEquals(runTraceId, bashSpan.get("traceId"));

        Map<String, Object> readAttrs = map(readSpan.get("attributes"));
        assertEquals("Read", readAttrs.get("tool.name"));
        assertEquals(Boolean.FALSE, readAttrs.get("tool.is_error"));
        assertEquals(50.0, ((Number) readAttrs.get("tool.elapsed_ms")).doubleValue(), 0.01);
        assertEquals("obs-sess", readAttrs.get("session.id"));

        Map<String, Object> bashAttrs = map(bashSpan.get("attributes"));
        assertEquals("Bash", bashAttrs.get("tool.name"));
        assertEquals(Boolean.TRUE, bashAttrs.get("tool.is_error"));
        assertEquals(250.0, ((Number) bashAttrs.get("tool.elapsed_ms")).doubleValue(), 0.01);
    }

    @Test
    void crashDiagnosticsParsesEntriesTolerantlyAndHonorsLimit() throws Exception {
        Path crashPath = workDir.resolve(".mewcode").resolve("crash.log");
        Files.createDirectories(crashPath.getParent());
        Files.writeString(crashPath, """
                [2026-01-02T03:04:05] IllegalStateException: boom
                \tat com.mewcode.Foo.bar(Foo.java:10)
                Caused by: java.lang.RuntimeException: inner
                [2026-01-02T03:05:06] OutOfMemoryError: second
                more detail line
                """);

        Map<String, Object> c = json(get("/diagnostics/crash", true));
        assertEquals(Boolean.TRUE, c.get("ok"));
        assertEquals(Boolean.TRUE, c.get("exists"));
        assertEquals(".mewcode/crash.log", c.get("path"));
        assertEquals(2L, ((Number) c.get("total")).longValue());
        assertEquals(2L, ((Number) c.get("count")).longValue());
        List<Map<String, Object>> entries = list(c.get("entries"));
        assertEquals(2, entries.size());
        assertEquals("2026-01-02T03:04:05", entries.get(0).get("timestamp"));
        assertTrue(String.valueOf(entries.get(0).get("text")).contains("IllegalStateException: boom"));
        assertTrue(String.valueOf(entries.get(0).get("text")).contains("at com.mewcode.Foo.bar(Foo.java:10)"));
        assertTrue(String.valueOf(entries.get(0).get("text")).contains("Caused by: java.lang.RuntimeException"));
        assertEquals("2026-01-02T03:05:06", entries.get(1).get("timestamp"));
        assertTrue(String.valueOf(entries.get(1).get("text")).contains("OutOfMemoryError: second"));
        assertTrue(String.valueOf(entries.get(1).get("text")).contains("more detail line"));

        // limit=1 取最近一条
        Map<String, Object> latest = json(get("/diagnostics/crash?limit=1", true));
        assertEquals(2L, ((Number) latest.get("total")).longValue());
        assertEquals(1L, ((Number) latest.get("count")).longValue());
        List<Map<String, Object>> latestEntries = list(latest.get("entries"));
        assertEquals(1, latestEntries.size());
        assertEquals("2026-01-02T03:05:06", latestEntries.get(0).get("timestamp"));

        // 非法 limit 回退默认 20；超过上限按 100 处理
        Map<String, Object> fallback = json(get("/diagnostics/crash?limit=abc", true));
        assertEquals(2L, ((Number) fallback.get("count")).longValue());
    }
}
