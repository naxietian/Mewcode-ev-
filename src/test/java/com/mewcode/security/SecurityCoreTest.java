package com.mewcode.security;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 安全基础组件单元测试：审计日志（脱敏/查询/损坏行/轮转）、限流器（窗口/Retry-After/隔离）、
 * TLS PEM 校验（缺失/成对/不可解析提示）。
 */
class SecurityCoreTest {

    @TempDir
    Path tempDir;

    @Test
    @SuppressWarnings("unchecked")
    void auditLogRedactsSensitiveFieldsAndSupportsTailAndBefore() throws Exception {
        Path file = tempDir.resolve("audit.log");
        AuditLog log = new AuditLog(file);
        Map<String, Object> detail = new LinkedHashMap<>();
        detail.put("password", "super-secret");
        detail.put("X-Bot-Token", "bot-token");
        detail.put("note", "ok");
        detail.put("nested", Map.of("api_key", "k", "path", "a.txt"));
        log.record("plugin.install", "local", "127.0.0.1", detail);
        log.record("config.reload", "bearer", "10.0.0.2", Map.of("outcome", "ok"));

        List<Map<String, Object>> tail = log.tail(10, null);
        assertEquals(2, tail.size());
        Map<String, Object> first = tail.get(0);
        assertEquals("plugin.install", first.get("event"));
        assertEquals("local", first.get("actor"));
        Map<String, Object> d = (Map<String, Object>) first.get("detail");
        assertEquals("[redacted]", d.get("password"));
        assertEquals("[redacted]", d.get("X-Bot-Token"));
        assertEquals("ok", d.get("note"));
        Map<String, Object> nested = (Map<String, Object>) d.get("nested");
        assertEquals("[redacted]", nested.get("api_key"));
        assertEquals("a.txt", nested.get("path"));

        assertEquals(1, log.tail(1, null).size());
        assertEquals("config.reload", log.tail(1, null).get(0).get("event"));
        // before 只返回更早的记录
        assertTrue(log.tail(10, System.currentTimeMillis() - 60_000).isEmpty());
        assertEquals(2, log.tail(10, System.currentTimeMillis() + 60_000).size());
        // 越界 limit 夹紧到 1..500
        assertEquals(1, log.tail(0, null).size());
        assertEquals(2, log.tail(999, null).size());

        // 损坏行被忽略，不影响其余记录
        Files.writeString(file, "{broken\n", StandardCharsets.UTF_8,
                java.nio.file.StandardOpenOption.APPEND);
        assertEquals(2, log.count());
        assertEquals(2, log.tail(10, null).size());
    }

    @Test
    void auditLogRotatesOversizedFileAndCreatesParentDirs() throws Exception {
        Path file = tempDir.resolve("nested").resolve("audit.log");
        // 预置一个超过上限的文件（轮转阈值 10 MiB）
        Files.createDirectories(file.getParent());
        Files.write(file, new byte[(int) AuditLog.MAX_BYTES + 16]);
        AuditLog log = new AuditLog(file);
        log.record("remote.start", "local", "127.0.0.1", Map.of("outcome", "ok"));
        assertTrue(Files.exists(file.resolveSibling("audit.log.1")));
        assertEquals(1, log.tail(10, null).size());
        assertEquals("remote.start", log.tail(10, null).get(0).get("event"));
    }

    @Test
    void rateLimiterWindowRetryAfterAndIsolation() {
        AtomicLong now = new AtomicLong(1_000_000L);
        RateLimiter limiter = new RateLimiter(2, 10_000L, now::get);
        assertTrue(limiter.allow("a").allowed());
        assertTrue(limiter.allow("a").allowed());
        RateLimiter.Decision denied = limiter.allow("a");
        assertFalse(denied.allowed());
        assertEquals(10, denied.retryAfterSeconds());
        // 不同 key 独立计数
        assertTrue(limiter.allow("b").allowed());
        // 窗口滑过后恢复
        now.addAndGet(10_000L);
        assertTrue(limiter.allow("a").allowed());
        // limit<=0 表示关闭
        RateLimiter off = new RateLimiter(0, 10_000L, now::get);
        for (int i = 0; i < 100; i++) assertTrue(off.allow("x").allowed());
    }

    @Test
    void tlsValidateRejectsMissingOrUnpairedFiles() {
        IllegalArgumentException both = assertThrows(IllegalArgumentException.class,
                () -> TlsSupport.validate(null, null));
        assertTrue(both.getMessage().contains("必须同时提供"));
        IllegalArgumentException missing = assertThrows(IllegalArgumentException.class,
                () -> TlsSupport.validate(tempDir.resolve("no-cert.pem").toString(),
                        tempDir.resolve("no-key.pem").toString()));
        assertTrue(missing.getMessage().contains("证书文件不存在"));
    }
}
