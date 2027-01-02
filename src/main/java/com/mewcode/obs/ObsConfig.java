package com.mewcode.obs;

/**
 * Observability configuration resolved from environment variables.
 *
 * <p>Supported variables:</p>
 * <ul>
 *   <li>{@code MEWCODE_OBSERVABILITY} - master switch; {@code 0}/{@code false}/{@code off}/{@code no}
 *       disables all recording and OTLP export. Defaults to enabled.</li>
 *   <li>{@code MEWCODE_OTLP_ENDPOINT} - OTLP/HTTP base endpoint (for example
 *       {@code http://localhost:4318}). When unset or blank no export is performed.</li>
 *   <li>{@code MEWCODE_OTEL_SERVICE_NAME} - {@code service.name} resource attribute; defaults to
 *       {@code mewcode}.</li>
 *   <li>{@code MEWCODE_OBSERVABILITY_SAMPLE_RATE} - trace sampling ratio in {@code [0, 1]};
 *       defaults to {@code 1.0} (all traces stored/exported). Metrics are always recorded when
 *       observability is enabled.</li>
 *   <li>{@code MEWCODE_OBSERVABILITY_SPAN_CAPACITY} - ring buffer capacity for recent spans;
 *       defaults to {@value Tracer#DEFAULT_CAPACITY}.</li>
 * </ul>
 */
public record ObsConfig(
        boolean enabled,
        String otlpEndpoint,
        String serviceName,
        double sampleRate,
        int spanCapacity) {

    public static final String ENV_OBSERVABILITY = "MEWCODE_OBSERVABILITY";
    public static final String ENV_OTLP_ENDPOINT = "MEWCODE_OTLP_ENDPOINT";
    public static final String ENV_SERVICE_NAME = "MEWCODE_OTEL_SERVICE_NAME";
    public static final String ENV_SAMPLE_RATE = "MEWCODE_OBSERVABILITY_SAMPLE_RATE";
    public static final String ENV_SPAN_CAPACITY = "MEWCODE_OBSERVABILITY_SPAN_CAPACITY";

    public static final String DEFAULT_SERVICE_NAME = "mewcode";
    public static final double DEFAULT_SAMPLE_RATE = 1.0;
    public static final int DEFAULT_SPAN_CAPACITY = 1000;

    public ObsConfig {
        serviceName = (serviceName == null || serviceName.isBlank()) ? DEFAULT_SERVICE_NAME : serviceName.trim();
        otlpEndpoint = (otlpEndpoint == null || otlpEndpoint.isBlank()) ? null : otlpEndpoint.trim();
        if (!Double.isFinite(sampleRate)) {
            sampleRate = DEFAULT_SAMPLE_RATE;
        }
        sampleRate = Math.max(0.0, Math.min(1.0, sampleRate));
        spanCapacity = Math.max(1, Math.min(100_000, spanCapacity));
    }

    /** Reads the observability configuration from the process environment. */
    public static ObsConfig fromEnv() {
        boolean enabled = parseEnabled(System.getenv(ENV_OBSERVABILITY));
        String endpoint = trimToNull(System.getenv(ENV_OTLP_ENDPOINT));
        String serviceName = trimToNull(System.getenv(ENV_SERVICE_NAME));
        double sampleRate = parseRate(System.getenv(ENV_SAMPLE_RATE), DEFAULT_SAMPLE_RATE);
        int capacity = parseInt(System.getenv(ENV_SPAN_CAPACITY), DEFAULT_SPAN_CAPACITY, 1, 100_000);
        return new ObsConfig(enabled, endpoint, serviceName == null ? DEFAULT_SERVICE_NAME : serviceName,
                sampleRate, capacity);
    }

    /** Returns a config with defaults and observability enabled (useful for tests). */
    public static ObsConfig defaults() {
        return new ObsConfig(true, null, DEFAULT_SERVICE_NAME, DEFAULT_SAMPLE_RATE, DEFAULT_SPAN_CAPACITY);
    }

    static boolean parseEnabled(String raw) {
        if (raw == null || raw.isBlank()) {
            return true;
        }
        String v = raw.trim().toLowerCase(java.util.Locale.ROOT);
        return !(v.equals("0") || v.equals("false") || v.equals("off") || v.equals("no"));
    }

    static double parseRate(String raw, double fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        try {
            double v = Double.parseDouble(raw.trim());
            if (!Double.isFinite(v)) {
                return fallback;
            }
            return Math.max(0.0, Math.min(1.0, v));
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    static int parseInt(String raw, int fallback, int min, int max) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        try {
            int v = Integer.parseInt(raw.trim());
            return Math.max(min, Math.min(max, v));
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    private static String trimToNull(String raw) {
        if (raw == null) {
            return null;
        }
        String v = raw.trim();
        return v.isEmpty() ? null : v;
    }
}
