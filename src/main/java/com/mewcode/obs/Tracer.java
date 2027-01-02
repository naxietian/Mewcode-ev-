package com.mewcode.obs;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Lightweight in-process tracer backed by a bounded ring buffer of finished spans.
 *
 * <p>Spans are cheap to create and are only retained when sampled (which requires both the tracer
 * to be enabled and the sampling decision to pass). Finished spans are stored newest-last in a
 * ring buffer of configurable capacity; when full, the oldest span is evicted. All mutating
 * operations and {@link #recentSpans(int)} are thread-safe.</p>
 */
public final class Tracer {

    public static final int DEFAULT_CAPACITY = 1000;
    public static final double DEFAULT_SAMPLE_RATE = 1.0;

    private final int capacity;
    private final double sampleRate;
    private final boolean enabled;
    private final Object lock = new Object();
    private final ArrayDeque<SpanRecord> spans = new ArrayDeque<>();
    private long totalRecorded;

    public Tracer() {
        this(DEFAULT_CAPACITY, DEFAULT_SAMPLE_RATE, true);
    }

    public Tracer(int capacity, double sampleRate) {
        this(capacity, sampleRate, true);
    }

    public Tracer(int capacity, double sampleRate, boolean enabled) {
        this.capacity = Math.max(1, Math.min(100_000, capacity));
        this.sampleRate = Double.isFinite(sampleRate) ? Math.max(0.0, Math.min(1.0, sampleRate))
                : DEFAULT_SAMPLE_RATE;
        this.enabled = enabled;
    }

    public boolean isEnabled() {
        return enabled;
    }

    public int capacity() {
        return capacity;
    }

    public double sampleRate() {
        return sampleRate;
    }

    /** Number of spans currently retained in the ring buffer. */
    public int size() {
        synchronized (lock) {
            return spans.size();
        }
    }

    /** Monotonic count of spans ever stored (used by exporters to batch only new spans). */
    public long totalRecorded() {
        synchronized (lock) {
            return totalRecorded;
        }
    }

    /** Drops all retained spans and resets {@link #totalRecorded()}. */
    public void clear() {
        synchronized (lock) {
            spans.clear();
            totalRecorded = 0L;
        }
    }

    /**
     * Starts a new root span (a fresh trace). The trace is sampled according to
     * {@link #sampleRate()} when the tracer is enabled.
     */
    public Span newTrace(String name) {
        String traceId = newTraceId();
        return new Span(traceId, newSpanId(), "", normalizeName(name), System.currentTimeMillis(),
                System.nanoTime(), shouldSample());
    }

    /**
     * Starts a child span under {@code parent}, inheriting its trace id and sampling decision. If
     * {@code parent} is null this behaves like {@link #newTrace(String)}.
     */
    public Span newSpan(Span parent, String name) {
        if (parent == null) {
            return newTrace(name);
        }
        return new Span(parent.traceId, newSpanId(), parent.spanId, normalizeName(name),
                System.currentTimeMillis(), System.nanoTime(), parent.sampled);
    }

    /** Starts a span with an explicit trace id / parent span id (empty parent id means root). */
    public Span newSpan(String traceId, String parentSpanId, String name) {
        String tid = (traceId == null || traceId.isBlank()) ? newTraceId() : traceId.trim();
        String pid = parentSpanId == null ? "" : parentSpanId.trim();
        return new Span(tid, newSpanId(), pid, normalizeName(name), System.currentTimeMillis(),
                System.nanoTime(), shouldSample());
    }

    /** Ends a span and stores it if sampled and enabled. Ending twice is a no-op. */
    public Span endSpan(Span span) {
        return endSpan(span, null);
    }

    /**
     * Ends a span, optionally merging extra attributes before the span is stored. Ending twice is
     * a no-op.
     */
    public Span endSpan(Span span, Map<String, ?> extraAttributes) {
        if (span == null) {
            return null;
        }
        SpanRecord record = null;
        synchronized (span) {
            if (span.ended) {
                return span;
            }
            if (extraAttributes != null && !extraAttributes.isEmpty()) {
                span.putAttributes(extraAttributes);
            }
            long durationNs = Math.max(0L, System.nanoTime() - span.startNs);
            span.durationMs = Metrics.round3(durationNs / 1_000_000.0);
            span.ended = true;
            if (span.sampled && enabled) {
                record = new SpanRecord(span.traceId, span.spanId, span.parentId, span.name,
                        span.startMs, span.durationMs, span.copyAttributes());
            }
        }
        if (record != null) {
            synchronized (lock) {
                if (spans.size() >= capacity) {
                    spans.removeFirst();
                }
                spans.addLast(record);
                totalRecorded++;
            }
        }
        return span;
    }

    /**
     * Returns up to {@code limit} most recent spans, newest first. Each span is a map with exactly
     * the keys {@code traceId}, {@code spanId}, {@code parentId}, {@code name}, {@code startMs},
     * {@code durationMs} and {@code attributes}.
     */
    public List<Map<String, Object>> recentSpans(int limit) {
        if (limit <= 0) {
            return List.of();
        }
        synchronized (lock) {
            int n = Math.min(limit, spans.size());
            List<Map<String, Object>> out = new ArrayList<>(n);
            Iterator<SpanRecord> it = spans.descendingIterator();
            while (it.hasNext() && out.size() < n) {
                out.add(it.next().toMap());
            }
            return out;
        }
    }

    private boolean shouldSample() {
        if (!enabled) {
            return false;
        }
        if (sampleRate >= 1.0) {
            return true;
        }
        if (sampleRate <= 0.0) {
            return false;
        }
        return ThreadLocalRandom.current().nextDouble() < sampleRate;
    }

    private static String normalizeName(String name) {
        return (name == null || name.isBlank()) ? "span" : name.trim();
    }

    private static String newTraceId() {
        return UUID.randomUUID().toString().replace("-", "");
    }

    private static String newSpanId() {
        return String.format("%016x", ThreadLocalRandom.current().nextLong());
    }

    /** A live span being timed. Obtain instances from {@link Tracer#newTrace} / {@link #newSpan}. */
    public static final class Span {
        private final String traceId;
        private final String spanId;
        private final String parentId;
        private final boolean sampled;
        private final long startMs;
        private final long startNs;
        private final Map<String, Object> attributes = new LinkedHashMap<>();
        private volatile String name;
        private volatile boolean ended;
        private volatile double durationMs;

        private Span(String traceId, String spanId, String parentId, String name, long startMs,
                long startNs, boolean sampled) {
            this.traceId = traceId;
            this.spanId = spanId;
            this.parentId = parentId == null ? "" : parentId;
            this.name = name;
            this.startMs = startMs;
            this.startNs = startNs;
            this.sampled = sampled;
        }

        public String traceId() {
            return traceId;
        }

        public String spanId() {
            return spanId;
        }

        public String parentId() {
            return parentId;
        }

        public String name() {
            return name;
        }

        /** Renames this span (useful when the route is only known after matching). */
        public Span name(String newName) {
            if (newName != null && !newName.isBlank()) {
                this.name = newName.trim();
            }
            return this;
        }

        public long startMs() {
            return startMs;
        }

        public double durationMs() {
            return durationMs;
        }

        public boolean isEnded() {
            return ended;
        }

        public boolean isSampled() {
            return sampled;
        }

        /** Adds or replaces a single attribute. Null keys/values are ignored. */
        public Span attribute(String key, Object value) {
            if (key == null || key.isBlank() || value == null) {
                return this;
            }
            synchronized (attributes) {
                attributes.put(key, value);
            }
            return this;
        }

        /** Adds all non-null entries from {@code attrs} (null map is ignored). */
        public Span attributes(Map<String, ?> attrs) {
            if (attrs == null || attrs.isEmpty()) {
                return this;
            }
            putAttributes(attrs);
            return this;
        }

        private void putAttributes(Map<String, ?> attrs) {
            synchronized (attributes) {
                for (Map.Entry<String, ?> e : attrs.entrySet()) {
                    if (e.getKey() != null && !e.getKey().isBlank() && e.getValue() != null) {
                        attributes.put(e.getKey(), e.getValue());
                    }
                }
            }
        }

        private Map<String, Object> copyAttributes() {
            synchronized (attributes) {
                return new LinkedHashMap<>(attributes);
            }
        }

        /** Returns a copy of this span's attributes. */
        public Map<String, Object> attributes() {
            return copyAttributes();
        }
    }

    private static final class SpanRecord {
        final String traceId;
        final String spanId;
        final String parentId;
        final String name;
        final long startMs;
        final double durationMs;
        final Map<String, Object> attributes;

        SpanRecord(String traceId, String spanId, String parentId, String name, long startMs,
                double durationMs, Map<String, Object> attributes) {
            this.traceId = traceId;
            this.spanId = spanId;
            this.parentId = parentId;
            this.name = name;
            this.startMs = startMs;
            this.durationMs = durationMs;
            this.attributes = attributes;
        }

        Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("traceId", traceId);
            m.put("spanId", spanId);
            m.put("parentId", parentId);
            m.put("name", name);
            m.put("startMs", startMs);
            m.put("durationMs", durationMs);
            m.put("attributes", new LinkedHashMap<>(attributes));
            return m;
        }
    }
}
