package com.mewcode.obs;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class TracerTest {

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

    private static String str(Object o) {
        return String.valueOf(o);
    }

    @Test
    void rootSpanHasRequiredFieldsAndAttributes() throws Exception {
        Tracer tracer = new Tracer();
        long before = System.currentTimeMillis();
        Tracer.Span span = tracer.newTrace("GET /audit");
        span.attribute("http.method", "GET")
                .attribute("http.route", "/audit")
                .attribute("http.status_code", 200)
                .attribute("http.duration_ms", 1.25)
                .attribute("flag", true)
                .attribute("ignoredNull", null)
                .attribute(null, "ignoredKey");
        Thread.sleep(5);
        long after = System.currentTimeMillis();
        tracer.endSpan(span);

        assertTrue(span.isEnded());
        assertTrue(span.isSampled());
        assertEquals(1, tracer.size());
        assertEquals(1L, tracer.totalRecorded());

        List<Map<String, Object>> spans = tracer.recentSpans(10);
        assertEquals(1, spans.size());
        Map<String, Object> s = spans.get(0);
        assertEquals(Set.of("traceId", "spanId", "parentId", "name", "startMs", "durationMs",
                "attributes"), s.keySet());
        assertTrue(str(s.get("traceId")).matches("[0-9a-f]{32}"), "traceId=" + s.get("traceId"));
        assertTrue(str(s.get("spanId")).matches("[0-9a-f]{16}"), "spanId=" + s.get("spanId"));
        assertEquals("", s.get("parentId"));
        assertEquals("GET /audit", s.get("name"));
        long startMs = longOf(s.get("startMs"));
        assertTrue(startMs >= before && startMs <= after, "startMs out of range");
        assertTrue(doubleOf(s.get("durationMs")) >= 0.0);

        Map<String, Object> attrs = map(s.get("attributes"));
        assertEquals("GET", attrs.get("http.method"));
        assertEquals("/audit", attrs.get("http.route"));
        assertEquals(200, ((Number) attrs.get("http.status_code")).intValue());
        assertEquals(1.25, ((Number) attrs.get("http.duration_ms")).doubleValue(), 1e-9);
        assertEquals(Boolean.TRUE, attrs.get("flag"));
        assertFalse(attrs.containsKey("ignoredNull"));
        assertFalse(attrs.containsKey("ignoredKey"));
    }

    @Test
    void childSpanInheritsTraceIdAndParentId() {
        Tracer tracer = new Tracer();
        Tracer.Span root = tracer.newTrace("agent.run");
        root.attribute("session.id", "sess-1");
        Tracer.Span child = tracer.newSpan(root, "tool Read");
        child.attribute("tool.name", "Read");
        child.attribute("tool.is_error", false);
        Tracer.Span grandChild = tracer.newSpan(child, "inner");
        tracer.endSpan(grandChild);
        tracer.endSpan(child);
        tracer.endSpan(root);

        List<Map<String, Object>> spans = tracer.recentSpans(10);
        assertEquals(3, spans.size());
        // 最新在前：root 最后结束
        Map<String, Object> rootMap = spans.get(0);
        Map<String, Object> childMap = spans.get(1);
        Map<String, Object> grandMap = spans.get(2);

        assertEquals("agent.run", rootMap.get("name"));
        assertEquals("", rootMap.get("parentId"));
        assertEquals("tool Read", childMap.get("name"));
        assertEquals("inner", grandMap.get("name"));

        assertEquals(root.spanId(), childMap.get("parentId"));
        assertEquals(child.spanId(), grandMap.get("parentId"));
        assertEquals(root.traceId(), childMap.get("traceId"));
        assertEquals(root.traceId(), grandMap.get("traceId"));

        assertEquals("sess-1", map(rootMap.get("attributes")).get("session.id"));
        assertEquals("Read", map(childMap.get("attributes")).get("tool.name"));
        assertEquals(Boolean.FALSE, map(childMap.get("attributes")).get("tool.is_error"));
    }

    @Test
    void ringBufferEvictsOldestAndReturnsNewestFirst() {
        Tracer tracer = new Tracer(3, 1.0, true);
        for (int i = 0; i < 5; i++) {
            Tracer.Span span = tracer.newTrace("span-" + i);
            span.attribute("i", i);
            tracer.endSpan(span);
        }
        assertEquals(3, tracer.size());
        assertEquals(5L, tracer.totalRecorded());
        assertEquals(3, tracer.capacity());

        List<Map<String, Object>> spans = tracer.recentSpans(10);
        assertEquals(3, spans.size());
        assertEquals("span-4", spans.get(0).get("name"));
        assertEquals("span-3", spans.get(1).get("name"));
        assertEquals("span-2", spans.get(2).get("name"));

        List<Map<String, Object>> one = tracer.recentSpans(1);
        assertEquals(1, one.size());
        assertEquals("span-4", one.get(0).get("name"));
        assertTrue(tracer.recentSpans(0).isEmpty());
        assertTrue(tracer.recentSpans(-5).isEmpty());
    }

    @Test
    void samplingAndDisabledTracerRetainNothing() {
        // rate=0：不采样，不存储
        Tracer none = new Tracer(10, 0.0, true);
        Tracer.Span unsampled = none.newTrace("root");
        assertFalse(unsampled.isSampled());
        Tracer.Span unsampledChild = none.newSpan(unsampled, "child");
        assertFalse(unsampledChild.isSampled());
        none.endSpan(unsampledChild);
        none.endSpan(unsampled);
        assertEquals(0, none.size());
        assertEquals(0L, none.totalRecorded());

        // enabled=false：即使 rate=1 也不存储
        Tracer off = new Tracer(10, 1.0, false);
        Tracer.Span offSpan = off.newTrace("root");
        assertFalse(offSpan.isSampled());
        off.endSpan(offSpan);
        assertEquals(0, off.size());
        assertEquals(0L, off.totalRecorded());
        assertFalse(off.isEnabled());

        // rate=0.5：约一半被保留（10000 样本，极宽松边界）
        Tracer half = new Tracer(20_000, 0.5, true);
        for (int i = 0; i < 10_000; i++) {
            half.endSpan(half.newTrace("s"));
        }
        int kept = half.size();
        assertTrue(kept > 3500 && kept < 6500, "expected ~5000 sampled spans, got " + kept);
    }

    @Test
    void explicitTraceIdsAndNullParent() {
        Tracer tracer = new Tracer();
        Tracer.Span explicit = tracer.newSpan("trace-abc", "parent-1", "child");
        assertEquals("trace-abc", explicit.traceId());
        assertEquals("parent-1", explicit.parentId());
        tracer.endSpan(explicit);

        Tracer.Span orphan = tracer.newSpan((Tracer.Span) null, "orphan");
        assertTrue(orphan.traceId().matches("[0-9a-f]{32}"));
        assertEquals("", orphan.parentId());
        tracer.endSpan(orphan);

        Tracer.Span blankTrace = tracer.newSpan("  ", null, "blank");
        assertTrue(blankTrace.traceId().matches("[0-9a-f]{32}"));
        assertEquals("", blankTrace.parentId());
        tracer.endSpan(blankTrace);

        assertEquals(3, tracer.size());
    }

    @Test
    void endTwiceIsNoOpAndAttributesSnapshotIsStable() throws Exception {
        Tracer tracer = new Tracer();
        tracer.endSpan(null); // 不抛
        Tracer.Span span = tracer.newTrace("once");
        span.attribute("a", 1);
        tracer.endSpan(span);
        double firstDuration = span.durationMs();
        Thread.sleep(5);
        tracer.endSpan(span); // 第二次结束应无效
        assertEquals(1, tracer.size());
        assertEquals(1L, tracer.totalRecorded());
        assertEquals(firstDuration, span.durationMs(), 1e-9);

        // 结束后再改 live span 的 attributes，不应影响已存储快照
        span.attribute("b", 2);
        Map<String, Object> stored = map(tracer.recentSpans(1).get(0).get("attributes"));
        assertEquals(1, ((Number) stored.get("a")).intValue());
        assertFalse(stored.containsKey("b"));

        // endSpan 的 extra attributes 会合并进 span
        Tracer.Span extraSpan = tracer.newTrace("extra");
        tracer.endSpan(extraSpan, Map.of("k", "v", "n", 7));
        Map<String, Object> extraAttrs = map(tracer.recentSpans(1).get(0).get("attributes"));
        assertEquals("v", extraAttrs.get("k"));
        assertEquals(7, ((Number) extraAttrs.get("n")).intValue());
    }

    @Test
    void clearResetsBufferAndTotalRecorded() {
        Tracer tracer = new Tracer(10, 1.0, true);
        for (int i = 0; i < 4; i++) {
            tracer.endSpan(tracer.newTrace("s" + i));
        }
        assertEquals(4, tracer.size());
        assertEquals(4L, tracer.totalRecorded());
        tracer.clear();
        assertEquals(0, tracer.size());
        assertEquals(0L, tracer.totalRecorded());
        assertTrue(tracer.recentSpans(10).isEmpty());
        tracer.endSpan(tracer.newTrace("after"));
        assertEquals(1, tracer.size());
        assertEquals(1L, tracer.totalRecorded());
    }

    @Test
    void concurrentSpanCreationIsThreadSafe() throws Exception {
        int threads = 8;
        int perThread = 200;
        Tracer tracer = new Tracer(500, 1.0, true);
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch go = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(threads);
        Set<String> traceIds = ConcurrentHashMap.newKeySet();
        List<Throwable> failures = new ArrayList<>();
        for (int t = 0; t < threads; t++) {
            final int thread = t;
            pool.submit(() -> {
                ready.countDown();
                try {
                    go.await();
                    for (int i = 0; i < perThread; i++) {
                        Tracer.Span root = tracer.newTrace("root-" + thread);
                        traceIds.add(root.traceId());
                        root.attribute("thread", thread);
                        Tracer.Span child = tracer.newSpan(root, "child-" + thread);
                        child.attribute("i", i);
                        tracer.endSpan(child);
                        tracer.endSpan(root);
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
        assertTrue(done.await(20, TimeUnit.SECONDS));
        pool.shutdownNow();
        assertTrue(failures.isEmpty(), "worker failures: " + failures);

        int expectedSpans = threads * perThread * 2;
        assertEquals(500, tracer.size());
        assertEquals((long) expectedSpans, tracer.totalRecorded());
        assertEquals((long) threads * perThread, traceIds.size());

        List<Map<String, Object>> spans = tracer.recentSpans(1000);
        assertEquals(500, spans.size());
        Set<String> spanIds = ConcurrentHashMap.newKeySet();
        for (Map<String, Object> s : spans) {
            assertNotNull(s.get("traceId"));
            assertTrue(str(s.get("traceId")).matches("[0-9a-f]{32}"));
            assertTrue(str(s.get("spanId")).matches("[0-9a-f]{16}"));
            assertTrue(spanIds.add(str(s.get("spanId"))), "duplicate span id");
        }
        assertEquals(500, spanIds.size());
    }
}
