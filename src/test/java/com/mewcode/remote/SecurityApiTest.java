package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.config.SecurityYamlConfig;
import com.mewcode.permission.PermissionMode;
import com.mewcode.security.AuditLog;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 安全加固 HTTP 端到端测试（v0.4.0）：安全响应头与 Origin 校验、鉴权/限流/敏感文件审计、
 * 备份加密策略（required/off/includeConfig）、插件显式信任与白名单、配置热重载安全项。
 */
class SecurityApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    @TempDir
    Path tempDir;

    private String previousUserDir;
    private String previousUserHome;
    private Path homeDir;
    private Path workDir;
    private Path configFile;
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        previousUserHome = System.getProperty("user.home");
        homeDir = tempDir.resolve("home");
        workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir);
        Files.createDirectories(workDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty("user.dir", workDir.toString());

        configFile = homeDir.resolve(".mewcode").resolve("config.yaml");
        Files.createDirectories(configFile.getParent());
        Files.writeString(configFile, """
                providers:
                  - name: 'Acme'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'test-key'
                    model: 'm1'
                    context_window: 4096
                    max_output_tokens: 512
                permission_mode: default
                """);

        ProviderConfig p = new ProviderConfig();
        p.setName("Acme");
        p.setProtocol("openai");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setModel("m1");
        p.setApiKey("test-key");
        p.setContextWindow(4096);
        p.setMaxOutputTokens(512);
        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1",
                false, false, configFile.toString(), PermissionMode.DEFAULT, true);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        server.applySecurityConfig(new SecurityYamlConfig());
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
            // 还原静态安全开关，避免影响其它测试
            server.applySecurityConfig(new SecurityYamlConfig());
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
        }
    }

    private HttpResponse<String> request(String method, String path, String body, Map<String, String> headers)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20))
                .header("Authorization", "Bearer " + token);
        if (headers != null) for (var e : headers.entrySet()) builder.header(e.getKey(), e.getValue());
        if (body == null) {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            builder.method(method, HttpRequest.BodyPublishers.ofString(body));
        }
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> get(String path) throws Exception {
        return request("GET", path, null, null);
    }

    private HttpResponse<String> postJson(String path, String body) throws Exception {
        return request("POST", path, body, Map.of("Content-Type", "application/json"));
    }

    private Map<String, Object> map(String body) throws Exception {
        return JSON.readValue(body, new TypeReference<>() {
        });
    }

    private List<Map<String, Object>> auditEntries() throws Exception {
        Path file = AuditLog.resolveDefaultPath();
        if (!Files.isRegularFile(file)) return List.of();
        List<Map<String, Object>> out = new ArrayList<>();
        for (String line : Files.readAllLines(file, StandardCharsets.UTF_8)) {
            if (line.isBlank()) continue;
            out.add(JSON.readValue(line, new TypeReference<>() {
            }));
        }
        return out;
    }

    private static SecurityYamlConfig sec(java.util.function.Consumer<SecurityYamlConfig> customizer) {
        SecurityYamlConfig s = new SecurityYamlConfig();
        customizer.accept(s);
        return s;
    }

    @Test
    void securityHeadersOriginValidationAndAuthAudit() throws Exception {
        // 无 Origin 的未鉴权请求 → 401 + 安全响应头
        HttpResponse<String> unauth = HTTP.send(HttpRequest.newBuilder(URI.create(baseUrl + "/sessions"))
                .timeout(Duration.ofSeconds(20)).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertTrue(unauth.statusCode() == 401 || unauth.statusCode() == 403, unauth.body());
        assertEquals("nosniff", unauth.headers().firstValue("X-Content-Type-Options").orElse(""));
        assertEquals("DENY", unauth.headers().firstValue("X-Frame-Options").orElse(""));
        assertEquals("no-referrer", unauth.headers().firstValue("Referrer-Policy").orElse(""));
        assertTrue(unauth.headers().firstValue("Content-Security-Policy").orElse("").contains("default-src 'self'"));

        // 非回环 Origin 被拒绝并审计
        HttpResponse<String> evil = request("GET", "/sessions", null, Map.of("Origin", "http://evil.example"));
        assertEquals(403, evil.statusCode(), evil.body());
        // 回环 Origin 放行
        HttpResponse<String> local = request("GET", "/sessions", null, Map.of("Origin", "http://127.0.0.1:5173"));
        assertEquals(200, local.statusCode(), local.body());

        List<Map<String, Object>> entries = auditEntries();
        boolean sawMissingToken = entries.stream().anyMatch(e -> "auth.failed".equals(e.get("event"))
                && "missing_token".equals(((Map<?, ?>) e.get("detail")).get("error")));
        boolean sawForbiddenOrigin = entries.stream().anyMatch(e -> "auth.failed".equals(e.get("event"))
                && "forbidden_origin".equals(((Map<?, ?>) e.get("detail")).get("error")));
        assertTrue(sawMissingToken, "审计应记录 missing_token: " + entries);
        assertTrue(sawForbiddenOrigin, "审计应记录 forbidden_origin: " + entries);

        // /audit 需令牌；带令牌可查询
        HttpResponse<String> noTokenAudit = HTTP.send(HttpRequest.newBuilder(URI.create(baseUrl + "/audit"))
                .timeout(Duration.ofSeconds(20)).GET().build(), HttpResponse.BodyHandlers.ofString());
        assertEquals(401, noTokenAudit.statusCode());
        HttpResponse<String> auditResp = get("/audit?limit=50");
        assertEquals(200, auditResp.statusCode(), auditResp.body());
        Map<String, Object> auditBody = map(auditResp.body());
        assertEquals(Boolean.TRUE, auditBody.get("ok"));
        assertTrue(((List<?>) auditBody.get("entries")).size() >= 2);
        // limit 非法/越界不炸
        assertEquals(200, get("/audit?limit=9999").statusCode());
        assertEquals(400, get("/audit?before=not-a-number").statusCode());
    }

    @Test
    void apiRateLimitReturns429AndAudits() throws Exception {
        server.applySecurityConfig(sec(s -> s.setRateLimitRequests(2)));
        assertEquals(200, get("/config/current").statusCode());
        assertEquals(200, get("/config/current").statusCode());
        HttpResponse<String> limited = get("/config/current");
        assertEquals(429, limited.statusCode(), limited.body());
        assertTrue(limited.headers().firstValue("Retry-After").isPresent());
        Map<String, Object> body = map(limited.body());
        assertEquals("rate_limited", body.get("error"));
        assertTrue(((Number) body.get("retryAfter")).intValue() >= 1);
        boolean audited = auditEntries().stream().anyMatch(e -> "rate_limit".equals(e.get("event"))
                && "rate_limited".equals(((Map<?, ?>) e.get("detail")).get("error")));
        assertTrue(audited, "限流应写入审计");
    }

    @Test
    void sensitiveFileAccessIsBlockedAndAuditedUnlessDisabled() throws Exception {
        Files.writeString(workDir.resolve(".env"), "SECRET=1\n");
        HttpResponse<String> read = get("/files/read?path=.env");
        assertEquals(403, read.statusCode(), read.body());
        assertEquals("sensitive_file", map(read.body()).get("error"));
        HttpResponse<String> write = postJson("/files/write", "{\"path\":\".env\",\"content\":\"x\"}");
        assertEquals(403, write.statusCode(), write.body());
        assertEquals("sensitive_file", map(write.body()).get("error"));
        long violations = auditEntries().stream().filter(e -> "security.violation".equals(e.get("event"))
                && "sensitive_file".equals(((Map<?, ?>) e.get("detail")).get("error"))).count();
        assertEquals(2, violations, "读写敏感文件各记一条审计");

        // 关闭保护后可读取
        server.applySecurityConfig(sec(s -> s.setProtectSensitiveFiles(false)));
        HttpResponse<String> allowed = get("/files/read?path=.env");
        assertEquals(200, allowed.statusCode(), allowed.body());
        assertTrue(allowed.body().contains("SECRET=1"));
    }

    @Test
    void backupIncludeConfigAndRequiredEncryptionPolicy() throws Exception {
        Files.createDirectories(workDir.resolve(".mewcode/sessions"));
        Files.writeString(workDir.resolve(".mewcode/sessions/s1.jsonl"), "{\"type\":\"message\"}\n");

        // 默认 optional：includeConfig=false 排除 config.yaml；缺省包含
        HttpResponse<byte[]> raw = HTTP.send(HttpRequest.newBuilder(
                        URI.create(baseUrl + "/backup/export?includeConfig=false"))
                .header("Authorization", "Bearer " + token)
                .timeout(Duration.ofSeconds(20)).GET().build(), HttpResponse.BodyHandlers.ofByteArray());
        assertEquals(200, raw.statusCode());
        Path zipNoConfig = tempDir.resolve("no-config.zip");
        Files.write(zipNoConfig, raw.body());
        try (ZipFile zf = new ZipFile(zipNoConfig.toFile())) {
            assertNull(zf.getEntry("config.yaml"));
            assertNotNull(zf.getEntry("workspace/sessions/s1.jsonl"));
        }

        // required：无密码导出 400 password_required；带密码导出加密 .mewbackup
        server.applySecurityConfig(sec(s -> s.setBackupEncryption("required")));
        HttpResponse<String> noPwd = get("/backup/export");
        assertEquals(400, noPwd.statusCode(), noPwd.body());
        assertEquals("password_required", map(noPwd.body()).get("error"));

        HttpResponse<byte[]> encrypted = HTTP.send(HttpRequest.newBuilder(URI.create(baseUrl + "/backup/export"))
                .header("Authorization", "Bearer " + token)
                .header("X-Backup-Password", "s3cret-pass")
                .timeout(Duration.ofSeconds(20)).GET().build(), HttpResponse.BodyHandlers.ofByteArray());
        assertEquals(200, encrypted.statusCode());
        assertEquals("application/octet-stream", encrypted.headers().firstValue("content-type").orElse(""));
        assertTrue(encrypted.headers().firstValue("content-disposition").orElse("").contains(".mewbackup"));
        byte[] magic = "MEWENC01".getBytes(StandardCharsets.US_ASCII);
        for (int i = 0; i < magic.length; i++) assertEquals(magic[i], encrypted.body()[i]);

        // 导入：无密码 400 invalid_password；错密码 400 invalid_password；正确密码 200
        HttpResponse<byte[]> importNoPwd = HTTP.send(HttpRequest.newBuilder(
                        URI.create(baseUrl + "/backup/import?mode=replace"))
                .header("Authorization", "Bearer " + token)
                .timeout(Duration.ofSeconds(20))
                .POST(HttpRequest.BodyPublishers.ofByteArray(encrypted.body())).build(),
                HttpResponse.BodyHandlers.ofByteArray());
        assertEquals(400, importNoPwd.statusCode());
        assertEquals("invalid_password", JSON.readValue(importNoPwd.body(), Map.class).get("error"));

        HttpResponse<byte[]> importWrong = HTTP.send(HttpRequest.newBuilder(
                        URI.create(baseUrl + "/backup/import?mode=replace"))
                .header("Authorization", "Bearer " + token)
                .header("X-Backup-Password", "wrong-pass-1")
                .timeout(Duration.ofSeconds(20))
                .POST(HttpRequest.BodyPublishers.ofByteArray(encrypted.body())).build(),
                HttpResponse.BodyHandlers.ofByteArray());
        assertEquals(400, importWrong.statusCode());
        assertEquals("invalid_password", JSON.readValue(importWrong.body(), Map.class).get("error"));

        HttpResponse<byte[]> importOk = HTTP.send(HttpRequest.newBuilder(
                        URI.create(baseUrl + "/backup/import?mode=replace"))
                .header("Authorization", "Bearer " + token)
                .header("X-Backup-Password", "s3cret-pass")
                .timeout(Duration.ofSeconds(20))
                .POST(HttpRequest.BodyPublishers.ofByteArray(encrypted.body())).build(),
                HttpResponse.BodyHandlers.ofByteArray());
        assertEquals(200, importOk.statusCode(), new String(importOk.body(), StandardCharsets.UTF_8));
        Map<String, Object> ok = JSON.readValue(importOk.body(), new TypeReference<>() {
        });
        assertEquals(Boolean.TRUE, ok.get("ok"));
        assertTrue(String.valueOf(ok.get("snapshot")).endsWith(".mewbackup"), String.valueOf(ok.get("snapshot")));
        assertTrue(Files.exists(Path.of(String.valueOf(ok.get("snapshot")))));

        // off：带密码导出 400 encryption_disabled；无密码仍可导出
        server.applySecurityConfig(sec(s -> s.setBackupEncryption("off")));
        HttpResponse<String> offPwd = request("GET", "/backup/export", null, Map.of("X-Backup-Password", "s3cret-pass"));
        assertEquals(400, offPwd.statusCode(), offPwd.body());
        assertEquals("encryption_disabled", map(offPwd.body()).get("error"));
    }

    private Path pluginSource(String name) throws Exception {
        Path dir = tempDir.resolve("src-" + name);
        Files.createDirectories(dir.resolve("skills/hello"));
        Files.writeString(dir.resolve("skills/hello/SKILL.md"),
                "---\nname: hello\ndescription: hi\n---\nbody\n");
        Files.writeString(dir.resolve("mewcode-plugin.json"), """
                {"name": "%s", "version": "1.0.0", "description": "test plugin"}
                """.formatted(name));
        return dir;
    }

    @Test
    void pluginTrustWhitelistBlocksUntrustedInstall() throws Exception {
        server.applySecurityConfig(sec(s -> s.setPluginTrust(List.of("allowed-*"))));
        String allowed = JSON.writeValueAsString(Map.of(
                "path", pluginSource("allowed-plugin").toString(), "replace", false, "trusted", true));
        HttpResponse<String> ok = postJson("/plugins/install", allowed);
        assertEquals(200, ok.statusCode(), ok.body());
        assertTrue(Files.isDirectory(homeDir.resolve(".mewcode/plugins/allowed-plugin")));

        String blocked = JSON.writeValueAsString(Map.of(
                "path", pluginSource("blocked-plugin").toString(), "replace", false, "trusted", true));
        HttpResponse<String> denied = postJson("/plugins/install", blocked);
        assertEquals(403, denied.statusCode(), denied.body());
        assertEquals("plugin_untrusted", map(denied.body()).get("error"));
        assertFalse(Files.exists(homeDir.resolve(".mewcode/plugins/blocked-plugin")));

        // 白名单外插件被拒绝，且安装前仍要求显式 trusted=true
        String noTrust = JSON.writeValueAsString(Map.of(
                "path", pluginSource("allowed-nope").toString(), "replace", false));
        HttpResponse<String> untrusted = postJson("/plugins/install", noTrust);
        assertEquals(400, untrusted.statusCode(), untrusted.body());
        assertEquals("trust_required", map(untrusted.body()).get("error"));
    }

    @Test
    void configReloadAppliesReloadableSecurityAndKeepsStartupBinding() throws Exception {
        // 启动安全项：回环绑定 + 审计开
        Files.writeString(configFile, """
                providers:
                  - name: 'Acme'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'test-key'
                    model: 'm1'
                    context_window: 4096
                    max_output_tokens: 512
                permission_mode: default
                security:
                  allow_remote: true
                  bind_host: '0.0.0.0'
                  audit_log: false
                  rate_limit_requests: 1
                  rate_limit_window_seconds: 60
                  protect_sensitive_files: false
                  backup_encryption: off
                  plugin_trust: ['allowed-*']
                  cors_origins: ['https://app.example']
                """);
        HttpResponse<String> reload = postJson("/config/reload", "{}");
        assertEquals(200, reload.statusCode(), reload.body());
        Map<String, Object> body = map(reload.body());
        assertEquals(Boolean.TRUE, body.get("ok"));
        @SuppressWarnings("unchecked")
        Map<String, Object> security = (Map<String, Object>) body.get("security");
        assertNotNull(security, "reload 响应应包含 security: " + body);
        // 启动绑定/TLS 参数保持不变（文件里 allow_remote=true 仅热重载提示、不生效）
        assertEquals(Boolean.FALSE, security.get("allowRemote"));
        assertEquals("127.0.0.1", security.get("bindHost"));
        assertEquals(Boolean.FALSE, security.get("auditLog"));
        assertEquals(1, ((Number) security.get("rateLimitRequests")).intValue());
        assertEquals(60, ((Number) security.get("rateLimitWindowSeconds")).intValue());
        assertEquals("off", security.get("backupEncryption"));
        assertEquals(Boolean.FALSE, security.get("protectSensitiveFiles"));
        assertEquals(List.of("allowed-*"), security.get("pluginTrust"));
        assertEquals(List.of("https://app.example"), security.get("corsOrigins"));
        assertFalse(Files.exists(AuditLog.resolveDefaultPath()) && Files.size(AuditLog.resolveDefaultPath()) > 0
                && auditEntries().stream().anyMatch(e -> "config.reload".equals(e.get("event"))),
                "audit_log=false 时热重载不应写审计");

        // 热重载后的限流生效（1 次/分钟），且 /config/current 反映新值
        HttpResponse<String> first = get("/config/current");
        assertEquals(200, first.statusCode(), first.body());
        Map<String, Object> current = map(first.body());
        @SuppressWarnings("unchecked")
        Map<String, Object> secOut = (Map<String, Object>) current.get("security");
        assertEquals(1, ((Number) secOut.get("rateLimitRequests")).intValue());
        assertEquals(429, get("/config/current").statusCode());
    }
}
