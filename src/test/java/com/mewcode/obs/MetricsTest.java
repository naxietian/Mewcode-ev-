package com.mewcode.obs;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class MetricsTest {

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object o) {
        return (Map<String, Object>) o;
    }

    private static long longOf(Object o) {
        return ((Number) o).longValue();
    }

    private static double doubleOf(Object o) {
        return ((Number) o).doubleValue();
    }

    @Test
    void snapshotHasStableStructureWithZeros() {
        Metrics m = new Metrics();
        Map<String, Object> snap = m.snapshot();
        assertTrue((Boolean) snap.get("enabled"));
        assertNotNull(snap.get("generatedAt"));
        assertTrue(longOf(snap.get("uptimeMs")) >= 0L);
        for (String key : List.of("http", "tools", "llm", "turns", "sse", "jvm")) {
            assertTrue(snap.containsKey(key), "missing section " + key);
            assertNotNull(snap.get(key), "null section " + key);
        }
        Map<String, Object> http = map(snap.get("http"));
        assertEquals(0L, longOf(http.get("total")));
        assertEquals(0L, longOf(http.get("errors")));
        assertEquals(0L, longOf(http.get("active")));
        assertEquals(0.0, doubleOf(http.get("totalMs")));
        assertEquals(0.0, doubleOf(http.get("avgMs")));
        assertEquals(0.0, doubleOf(http.get("maxMs")));
        assertTrue(map(http.get("byRoute")).isEmpty());
        assertTrue(map(http.get("byStatus")).isEmpty());

        Map<String, Object> tools = map(snap.get("tools"));
        assertEquals(0L, longOf(tools.get("total")));
        assertTrue(map(tools.get("byName")).isEmpty());

        Map<String, Object> llm = map(snap.get("llm"));
        assertEquals(0L, longOf(llm.get("calls")));
        assertEquals(0L, longOf(llm.get("inputTokens")));
        assertEquals(0L, longOf(llm.get("outputTokens")));
        assertEquals(0L, longOf(llm.get("totalTokens")));

        Map<String, Object> turns = map(snap.get("turns"));
        assertEquals(0L, longOf(turns.get("count")));
        assertEquals(0L, longOf(turns.get("errors")));

        Map<String, Object> sse = map(snap.get("sse"));
        assertEquals(0L, longOf(sse.get("active")));
        assertEquals(0L, longOf(sse.get("total")));

        Map<String, Object> jvm = map(snap.get("jvm"));
        assertTrue(longOf(jvm.get("heapUsedBytes")) >= 0L);
        assertTrue(longOf(jvm.get("heapCommittedBytes")) > 0L);
        assertTrue(longOf(jvm.get("heapMaxBytes")) > 0L);
        assertTrue(longOf(jvm.get("threadCount")) > 0L);
        assertTrue(longOf(jvm.get("availableProcessors")) > 0L);
    }

    @Test
    void recordsHttpByRouteStatusAndErrors() {
        Metrics m = new Metrics();
        m.recordHttp("GET", "/audit", 200, 10.0);
        m.recordHttp("GET", "/audit", 500, 30.0);
        m.recordHttp("POST", "/messages", 200, 5.0);
        // route 归一化：缺前导斜杠补齐、小写 method 转大写
        m.recordHttp("post", "messages", 201, 1.5);

        Map<String, Object> http = map(m.snapshot().get("http"));
        assertEquals(4L, longOf(http.get("total")));
        assertEquals(1L, longOf(http.get("errors")));
        assertEquals(46.5, doubleOf(http.get("totalMs")), 1e-9);
        assertEquals(11.625, doubleOf(http.get("avgMs")), 1e-9);
        assertEquals(30.0, doubleOf(http.get("maxMs")), 1e-9);
        assertEquals(0L, longOf(http.get("active")));

        Map<String, Object> byRoute = map(http.get("byRoute"));
        Map<String, Object> audit = map(byRoute.get("GET /audit"));
        assertEquals(2L, longOf(audit.get("count")));
        assertEquals(1L, longOf(audit.get("errors")));
        assertEquals(40.0, doubleOf(audit.get("totalMs")), 1e-9);
        assertEquals(20.0, doubleOf(audit.get("avgMs")), 1e-9);
        assertEquals(30.0, doubleOf(audit.get("maxMs")), 1e-9);

        Map<String, Object> auditStatuses = map(audit.get("byStatus"));
        assertEquals(1L, longOf(map(auditStatuses.get("200")).get("count")));
        assertEquals(1L, longOf(map(auditStatuses.get("500")).get("errors")));
        assertEquals(10.0, doubleOf(map(auditStatuses.get("200")).get("totalMs")), 1e-9);
        assertEquals(30.0, doubleOf(map(auditStatuses.get("500")).get("totalMs")), 1e-9);

        Map<String, Object> messages = map(byRoute.get("POST /messages"));
        assertEquals(2L, longOf(messages.get("count")));
        Map<String, Object> msgStatuses = map(messages.get("byStatus"));
        assertEquals(1L, longOf(map(msgStatuses.get("200")).get("count")));
        assertEquals(1L, longOf(map(msgStatuses.get("201")).get("count")));

        Map<String, Object> byStatus = map(http.get("byStatus"));
        assertEquals(2L, longOf(byStatus.get("200")));
        assertEquals(1L, longOf(byStatus.get("201")));
        assertEquals(1L, longOf(byStatus.get("500")));
    }

    @Test
    void tracksHttpActiveAndSseConnections() {
        Metrics m = new Metrics();
        m.httpStarted();
        m.httpStarted();
        assertEquals(2L, longOf(map(m.snapshot().get("http")).get("active")));
        m.recordHttp("GET", "/sessions", 200, 1.0);
        assertEquals(1L, longOf(map(m.snapshot().get("http")).get("active")));
        m.recordHttp("GET", "/sessions", 200, 1.0);
        assertEquals(0L, longOf(map(m.snapshot().get("http")).get("active")));
        // 没有 httpStarted 直接 recordHttp 也不会把 active 减成负数
        m.recordHttp("GET", "/sessions", 200, 1.0);
        assertEquals(0L, longOf(map(m.snapshot().get("http")).get("active")));

        m.sseOpened();
        m.sseOpened();
        Map<String, Object> sse = map(m.snapshot().get("sse"));
        assertEquals(2L, longOf(sse.get("active")));
        assertEquals(2L, longOf(sse.get("total")));
        m.sseClosed();
        sse = map(m.snapshot().get("sse"));
        assertEquals(1L, longOf(sse.get("active")));
        assertEquals(2L, longOf(sse.get("total")));
        m.sseClosed();
        m.sseClosed();
        sse = map(m.snapshot().get("sse"));
        assertEquals(0L, longOf(sse.get("active")));
        assertEquals(2L, longOf(sse.get("total")));
    }

    @Test
    void recordsToolsLlmTokensAndTurns() {
        Metrics m = new Metrics();
        m.recordTool("Read", 12.5, false);
        m.recordTool("Read", 7.5, true);
        m.recordTool("Bash", 3.0, false);
        m.recordTool(null, 1.0, false);

        Map<String, Object> tools = map(m.snapshot().get("tools"));
        assertEquals(4L, longOf(tools.get("total")));
        assertEquals(1L, longOf(tools.get("errors")));
        assertEquals(24.0, doubleOf(tools.get("totalMs")), 1e-9);
        assertEquals(6.0, doubleOf(tools.get("avgMs")), 1e-9);
        assertEquals(12.5, doubleOf(tools.get("maxMs")), 1e-9);
        Map<String, Object> byName = map(tools.get("byName"));
        Map<String, Object> read = map(byName.get("Read"));
        assertEquals(2L, longOf(read.get("count")));
        assertEquals(1L, longOf(read.get("errors")));
        assertEquals(20.0, doubleOf(read.get("totalMs")), 1e-9);
        assertEquals(10.0, doubleOf(read.get("avgMs")), 1e-9);
        assertEquals(12.5, doubleOf(read.get("maxMs")), 1e-9);
        assertEquals(1L, longOf(map(byName.get("Bash")).get("count")));
        assertEquals(1L, longOf(map(byName.get("unknown")).get("count")));

        m.recordLlmCall(100.0, 10, 20);
        m.recordLlmCall(200.0, 5, 7);
        m.recordLlmError();
        Map<String, Object> llm = map(m.snapshot().get("llm"));
        assertEquals(2L, longOf(llm.get("calls")));
        assertEquals(1L, longOf(llm.get("errors")));
        assertEquals(300.0, doubleOf(llm.get("totalMs")), 1e-9);
        assertEquals(150.0, doubleOf(llm.get("avgMs")), 1e-9);
        assertEquals(200.0, doubleOf(llm.get("maxMs")), 1e-9);
        assertEquals(15L, longOf(llm.get("inputTokens")));
        assertEquals(27L, longOf(llm.get("outputTokens")));
        assertEquals(42L, longOf(llm.get("totalTokens")));

        m.recordTurn(1000.5);
        m.recordTurn(499.5);
        m.recordTurnError();
        Map<String, Object> turns = map(m.snapshot().get("turns"));
        assertEquals(2L, longOf(turns.get("count")));
        assertEquals(1L, longOf(turns.get("errors")));
        assertEquals(1500.0, doubleOf(turns.get("totalMs")), 1e-9);
        assertEquals(750.0, doubleOf(turns.get("avgMs")), 1e-9);
        assertEquals(1000.5, doubleOf(turns.get("maxMs")), 1e-9);
    }

    @Test
    void disabledMetricsAreNoOpsButKeepStructure() {
        Metrics m = new Metrics(false);
        m.httpStarted();
        m.recordHttp("GET", "/sessions", 500, 10.0);
        m.sseOpened();
        m.sseClosed();
        m.recordTool("Read", 5.0, true);
        m.recordLlmCall(10.0, 5, 5);
        m.recordLlmError();
        m.recordTurn(20.0);
        m.recordTurnError();

        Map<String, Object> snap = m.snapshot();
        assertFalse((Boolean) snap.get("enabled"));
        for (String key : List.of("http", "tools", "llm", "turns", "sse", "jvm")) {
            assertNotNull(snap.get(key), "missing section " + key);
        }
        Map<String, Object> http = map(snap.get("http"));
        assertEquals(0L, longOf(http.get("total")));
        assertEquals(0L, longOf(http.get("errors")));
        assertEquals(0L, longOf(http.get("active")));
        assertTrue(map(http.get("byRoute")).isEmpty());
        assertEquals(0L, longOf(map(snap.get("tools")).get("total")));
        assertEquals(0L, longOf(map(snap.get("llm")).get("calls")));
        assertEquals(0L, longOf(map(snap.get("llm")).get("inputTokens")));
        assertEquals(0L, longOf(map(snap.get("turns")).get("count")));
        assertEquals(0L, longOf(map(snap.get("sse")).get("active")));
        assertEquals(0L, longOf(map(snap.get("sse")).get("total")));
    }

    @Test
    void resetClearsAllCounters() {
        Metrics m = new Metrics();
        m.httpStarted();
        m.recordHttp("GET", "/sessions", 200, 1.0);
        m.sseOpened();
        m.recordTool("Read", 1.0, false);
        m.recordLlmCall(1.0, 1, 1);
        m.recordTurn(1.0);
        m.reset();
        Map<String, Object> snap = m.snapshot();
        assertEquals(0L, longOf(map(snap.get("http")).get("total")));
        assertEquals(0L, longOf(map(snap.get("tools")).get("total")));
        assertEquals(0L, longOf(map(snap.get("llm")).get("calls")));
        assertEquals(0L, longOf(map(snap.get("turns")).get("count")));
        Map<String, Object> sse = map(snap.get("sse"));
        assertEquals(0L, longOf(sse.get("active")));
        assertEquals(0L, longOf(sse.get("total")));
        assertTrue(map(map(snap.get("http")).get("byRoute")).isEmpty());
    }

    @Test
    void concurrentRecordingIsThreadSafe() throws Exception {
        Metrics m = new Metrics();
        int threads = 8;
        int perThread = 500;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch go = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        List<Throwable> failures = new ArrayList<>();
        for (int t = 0; t < threads; t++) {
            pool.submit(() -> {
                ready.countDown();
                try {
                    go.await();
                    for (int i = 0; i < perThread; i++) {
                        m.httpStarted();
                        m.recordHttp("GET", "/concurrent", 200, 1.0);
                        m.sseOpened();
                        m.sseClosed();
                        m.recordTool("T", 2.0, false);
                        m.recordLlmCall(3.0, 1, 2);
                        m.recordTurn(4.0);
                    }
                } catch (Throwable e) {
                    synchronized (failures) {
                        failures.add(e);
                    }
                } finally {
                    done.countDown();
                }
            });
        }
        assertTrue(ready.await(5, TimeUnit.SECONDS));
        go.countDown();
        assertTrue(done.await(15, TimeUnit.SECONDS));
        pool.shutdownNow();
        assertTrue(failures.isEmpty(), "worker failures: " + failures);

        long expected = (long) threads * perThread;
        Map<String, Object> snap = m.snapshot();
        Map<String, Object> http = map(snap.get("http"));
        assertEquals(expected, longOf(http.get("total")));
        assertEquals(0L, longOf(http.get("errors")));
        assertEquals(0L, longOf(http.get("active")));
        assertEquals((double) expected, doubleOf(http.get("totalMs")), 1e-6);
        assertEquals(1.0, doubleOf(http.get("avgMs")), 1e-9);
        assertEquals(expected, longOf(map(http.get("byRoute")).get("GET /concurrent") != null
                ? map(map(http.get("byRoute")).get("GET /concurrent")).get("count") : -1L));

        Map<String, Object> tools = map(snap.get("tools"));
        assertEquals(expected, longOf(tools.get("total")));
        assertEquals((double) expected * 2.0, doubleOf(tools.get("totalMs")), 1e-6);
        assertEquals(expected, longOf(map(tools.get("byName")).get("T") != null
                ? map(map(tools.get("byName")).get("T")).get("count") : -1L));

        Map<String, Object> llm = map(snap.get("llm"));
        assertEquals(expected, longOf(llm.get("calls")));
        assertEquals(expected, longOf(llm.get("inputTokens")));
        assertEquals(expected * 2, longOf(llm.get("outputTokens")));
        assertEquals(expected * 3, longOf(llm.get("totalTokens")));
        assertEquals((double) expected * 3.0, doubleOf(llm.get("totalMs")), 1e-6);

        Map<String, Object> turns = map(snap.get("turns"));
        assertEquals(expected, longOf(turns.get("count")));
        assertEquals((double) expected * 4.0, doubleOf(turns.get("totalMs")), 1e-6);

        Map<String, Object> sse = map(snap.get("sse"));
        assertEquals(0L, longOf(sse.get("active")));
        assertEquals(expected, longOf(sse.get("total")));
    }
}
