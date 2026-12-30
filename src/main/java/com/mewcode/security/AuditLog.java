package com.mewcode.security;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Instant;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 追加式 JSONL 审计日志（v0.4.0 安全加固）。
 *
 * <p>默认写入 {@code ~/.mewcode/audit.log}，可用环境变量 {@code MEWCODE_AUDIT_LOG} 覆盖。
 * 每行一个 JSON 对象：{@code {"ts":"...","event":"...","actor":"...","ip":"...","detail":{...}}}。
 * 写入过程脱敏：调用方不得把 token、密码、API Key、Authorization 头等敏感值放进 detail；
 * 本类会再过滤一层常见敏感字段名（password/token/secret/apiKey/authorization）。
 *
 * <p>并发：文件追加与读取均在同一把锁内，避免多线程写坏行；单文件超过 {@link #MAX_BYTES}
 * 时轮转为 {@code audit.log.1}（只保留一份历史）。读取时忽略无法解析的损坏行。
 */
public final class AuditLog {

    /** 单个审计文件上限：超过后轮转到 audit.log.1。 */
    public static final long MAX_BYTES = 10L * 1024 * 1024;
    private static final int READ_HARD_LIMIT = 50_000;

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS =
            DateTimeFormatter.ISO_INSTANT;

    private final Path file;
    private final Object lock = new Object();

    public AuditLog() {
        this(resolveDefaultPath());
    }

    public AuditLog(Path file) {
        this.file = file.toAbsolutePath().normalize();
    }

    /** 解析默认审计文件：MEWCODE_AUDIT_LOG 优先，否则 ~/.mewcode/audit.log。 */
    public static Path resolveDefaultPath() {
        String override = System.getenv("MEWCODE_AUDIT_LOG");
        if (override != null && !override.isBlank()) {
            return Path.of(override.trim());
        }
        return Path.of(System.getProperty("user.home"), ".mewcode", "audit.log");
    }

    public Path file() {
        return file;
    }

    /**
     * 追加一条审计记录。任何 IO 失败都只输出警告，不影响主流程（审计不能把服务打挂）。
     *
     * @param event  事件名，如 auth.failure / plugin.install / backup.import
     * @param actor  操作者：bearer / none / bot:&lt;name&gt; / local
     * @param ip     来源 IP（可为 null）
     * @param detail 事件详情（可为 null；敏感字段会被过滤/替换）
     */
    public void record(String event, String actor, String ip, Map<String, ?> detail) {
        Map<String, Object> line = new LinkedHashMap<>();
        line.put("ts", TS.format(Instant.now()));
        line.put("event", event == null ? "unknown" : event);
        line.put("actor", actor == null ? "unknown" : actor);
        line.put("ip", ip == null ? "" : ip);
        line.put("detail", sanitize(detail));
        String json;
        try {
            json = MAPPER.writeValueAsString(line);
        } catch (Exception e) {
            System.err.println("[audit] serialize failed: " + e.getMessage());
            return;
        }
        synchronized (lock) {
            try {
                Path parent = file.getParent();
                if (parent != null) {
                    Files.createDirectories(parent);
                }
                rotateIfNeeded();
                Files.writeString(file, json + "\n", StandardCharsets.UTF_8,
                        StandardOpenOption.CREATE, StandardOpenOption.APPEND);
                tightenPermissions();
            } catch (Exception e) {
                System.err.println("[audit] write failed (" + file + "): " + e.getMessage());
            }
        }
    }

    /**
     * 读取最近的审计记录（按文件顺序=时间升序）。
     *
     * @param limit        最多返回条数（1..500，越界夹紧）
     * @param beforeMillis 可选：只返回 ts 早于该毫秒时间戳的记录
     * @return 记录列表（旧→新）；total 见 {@link #count()}
     */
    public List<Map<String, Object>> tail(int limit, Long beforeMillis) {
        int clamped = Math.max(1, Math.min(500, limit));
        List<Map<String, Object>> all = new ArrayList<>();
        synchronized (lock) {
            if (!Files.isRegularFile(file)) {
                return List.of();
            }
            try {
                List<String> lines = Files.readAllLines(file, StandardCharsets.UTF_8);
                for (String raw : lines) {
                    if (all.size() >= READ_HARD_LIMIT) {
                        break;
                    }
                    if (raw == null || raw.isBlank()) {
                        continue;
                    }
                    try {
                        @SuppressWarnings("unchecked")
                        Map<String, Object> entry = MAPPER.readValue(raw, LinkedHashMap.class);
                        if (beforeMillis != null) {
                            Object ts = entry.get("ts");
                            if (ts instanceof String s && Instant.parse(s).toEpochMilli() >= beforeMillis) {
                                continue;
                            }
                        }
                        all.add(entry);
                    } catch (Exception ignored) {
                        // 损坏行（如进程崩溃截断）直接跳过，不影响其余审计记录
                    }
                }
            } catch (IOException e) {
                System.err.println("[audit] read failed (" + file + "): " + e.getMessage());
                return List.of();
            }
        }
        int from = Math.max(0, all.size() - clamped);
        return List.copyOf(all.subList(from, all.size()));
    }

    /** 文件中的有效审计记录总数（忽略损坏行；文件不存在返回 0）。 */
    public long count() {
        synchronized (lock) {
            if (!Files.isRegularFile(file)) {
                return 0;
            }
            try {
                long n = 0;
                for (String raw : Files.readAllLines(file, StandardCharsets.UTF_8)) {
                    if (raw == null || raw.isBlank()) {
                        continue;
                    }
                    try {
                        MAPPER.readTree(raw);
                        n++;
                    } catch (Exception ignored) {
                        // 损坏行不计
                    }
                }
                return n;
            } catch (IOException e) {
                return 0;
            }
        }
    }

    private void rotateIfNeeded() throws IOException {
        if (!Files.isRegularFile(file)) {
            return;
        }
        if (Files.size(file) < MAX_BYTES) {
            return;
        }
        Path older = file.resolveSibling(file.getFileName() + ".1");
        try {
            Files.move(file, older, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException e) {
            // Windows 上被占用等场景：忽略轮转，继续追加（文件会略超上限）
        }
    }

    private void tightenPermissions() {
        try {
            if (file.getFileSystem().supportedFileAttributeViews().contains("posix")) {
                Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------"));
            }
        } catch (Exception ignored) {
            // Windows / 不支持 POSIX 权限的文件系统：忽略
        }
    }

    /** 敏感字段名（小写包含匹配）→ 值替换为 "[redacted]"。 */
    private static final List<String> SENSITIVE_KEYS = List.of(
            "password", "passwd", "token", "secret", "apikey", "api_key",
            "authorization", "cookie", "privatekey", "private_key", "verification_token", "encrypt_key");

    @SuppressWarnings("unchecked")
    private static Map<String, Object> sanitize(Map<String, ?> detail) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (detail == null) {
            return out;
        }
        for (Map.Entry<String, ?> e : detail.entrySet()) {
            String key = String.valueOf(e.getKey());
            String lower = key.toLowerCase();
            boolean sensitive = false;
            for (String s : SENSITIVE_KEYS) {
                if (lower.contains(s)) {
                    sensitive = true;
                    break;
                }
            }
            Object value = e.getValue();
            if (sensitive) {
                out.put(key, "[redacted]");
            } else if (value instanceof Map<?, ?> m) {
                out.put(key, sanitize((Map<String, ?>) m));
            } else if (value instanceof List<?> list) {
                out.put(key, sanitizeList(list));
            } else {
                out.put(key, value);
            }
        }
        return out;
    }

    private static List<Object> sanitizeList(List<?> list) {
        List<Object> out = new ArrayList<>();
        for (Object item : list) {
            if (item instanceof Map<?, ?> m) {
                out.add(sanitize((Map<String, ?>) m));
            } else if (item instanceof List<?> l) {
                out.add(sanitizeList(l));
            } else {
                out.add(item);
            }
        }
        return out;
    }
}
