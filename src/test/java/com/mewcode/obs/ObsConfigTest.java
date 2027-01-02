package com.mewcode.obs;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ObsConfigTest {

    @Test
    void recordNormalizesDefaultsAndClampsValues() {
        ObsConfig defaults = ObsConfig.defaults();
        assertTrue(defaults.enabled());
        assertNull(defaults.otlpEndpoint());
        assertEquals("mewcode", defaults.serviceName());
        assertEquals(1.0, defaults.sampleRate());
        assertEquals(1000, defaults.spanCapacity());

        ObsConfig normalized = new ObsConfig(true, "   ", "  ", 5.0, 0);
        assertEquals("mewcode", normalized.serviceName());
        assertNull(normalized.otlpEndpoint());
        assertEquals(1.0, normalized.sampleRate());
        assertEquals(1, normalized.spanCapacity());

        ObsConfig other = new ObsConfig(false, " http://localhost:4318 ", " my-svc ", -2.0, 999_999);
        assertFalse(other.enabled());
        assertEquals("http://localhost:4318", other.otlpEndpoint());
        assertEquals("my-svc", other.serviceName());
        assertEquals(0.0, other.sampleRate());
        assertEquals(100_000, other.spanCapacity());

        assertEquals(0.25, new ObsConfig(true, null, null, 0.25, 10).sampleRate());
        assertEquals(1.0, new ObsConfig(true, null, null, Double.NaN, 10).sampleRate());
    }

    @Test
    void envParsersHandleDefaultsAndInvalidInput() {
        assertTrue(ObsConfig.parseEnabled(null));
        assertTrue(ObsConfig.parseEnabled(""));
        assertTrue(ObsConfig.parseEnabled("1"));
        assertTrue(ObsConfig.parseEnabled("true"));
        assertTrue(ObsConfig.parseEnabled("on"));
        assertTrue(ObsConfig.parseEnabled("yes"));
        assertFalse(ObsConfig.parseEnabled("0"));
        assertFalse(ObsConfig.parseEnabled("false"));
        assertFalse(ObsConfig.parseEnabled("OFF"));
        assertFalse(ObsConfig.parseEnabled(" no "));
        // 未知值按默认开启，不因笔误把可观测性整个关掉
        assertTrue(ObsConfig.parseEnabled("maybe"));

        assertEquals(1.0, ObsConfig.parseRate(null, 1.0));
        assertEquals(1.0, ObsConfig.parseRate("  ", 1.0));
        assertEquals(0.25, ObsConfig.parseRate("0.25", 1.0));
        assertEquals(0.0, ObsConfig.parseRate("-1", 1.0));
        assertEquals(1.0, ObsConfig.parseRate("2.5", 1.0));
        assertEquals(0.5, ObsConfig.parseRate("abc", 0.5));
        assertEquals(0.5, ObsConfig.parseRate("NaN", 0.5));

        assertEquals(1000, ObsConfig.parseInt(null, 1000, 1, 100_000));
        assertEquals(1000, ObsConfig.parseInt("", 1000, 1, 100_000));
        assertEquals(250, ObsConfig.parseInt("250", 1000, 1, 100_000));
        assertEquals(1, ObsConfig.parseInt("0", 1000, 1, 100_000));
        assertEquals(100_000, ObsConfig.parseInt("999999", 1000, 1, 100_000));
        assertEquals(1000, ObsConfig.parseInt("abc", 1000, 1, 100_000));
    }
}
