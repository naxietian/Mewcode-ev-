package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.permission.PermissionMode;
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
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipFile;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 备份 HTTP 接口（{@code GET /backup/export}、{@code POST /backup/import}）端到端测试：
 * zip 下载、导入前自动快照、replace 清空替换、settingsOnly 导出/合并、非法 zip 400。
 */
class BackupApiTest {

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

        Path configFile = homeDir.resolve(".mewcode").resolve("config.yaml");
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
                false, false, null, PermissionMode.DEFAULT, true);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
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

    private void seedWorkspace() throws Exception {
        Files.createDirectories(workDir.resolve(".mewcode/sessions"));
        Files.writeString(workDir.resolve(".mewcode/sessions/s1.jsonl"), "{\"type\":\"message\"}\n");
        Files.createDirectories(workDir.resolve(".mewcode/skills/demo"));
        Files.writeString(workDir.resolve(".mewcode/skills/demo/SKILL.md"), "# skill\n");
        Files.createDirectories(workDir.resolve(".mewcode/memory"));
        Files.writeString(workDir.resolve(".mewcode/memory/MEMORY.md"), "mem\n");
    }

    private HttpResponse<byte[]> raw(String method, String path, byte[] body, String contentType)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20))
                .header("Authorization", "Bearer " + token);
        if (body == null) {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            if (contentType != null) builder.header("Content-Type", contentType);
            builder.method(method, HttpRequest.BodyPublishers.ofByteArray(body));
        }
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray());
    }

    private HttpResponse<String> postJson(String path, String body) throws Exception {
        HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20))
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        return HTTP.send(request, HttpResponse.BodyHandlers.ofString());
    }

    private Map<String, Object> json(HttpResponse<String> response) throws Exception {
        return JSON.readValue(response.body(), new TypeReference<>() {
        });
    }

    @Test
    void exportReplaceImportCreatesPreImportSnapshot() throws Exception {
        seedWorkspace();
        HttpResponse<byte[]> exported = raw("GET", "/backup/export", null, null);
        assertEquals(200, exported.statusCode(), new String(exported.body()));
        assertEquals("application/zip", exported.headers().firstValue("content-type").orElse(""));
        String disposition = exported.headers().firstValue("content-disposition").orElse("");
        assertTrue(disposition.contains("mewcode-backup-"), disposition);
        byte[] zip = exported.body();
        assertTrue(zip.length > 0);

        // 导出后篡改工作区：删 s1、新增 s2；导入 replace 应恢复 s1 并清掉 s2
        Files.delete(workDir.resolve(".mewcode/sessions/s1.jsonl"));
        Files.writeString(workDir.resolve(".mewcode/sessions/s2.jsonl"), "{\"type\":\"message\",\"id\":\"s2\"}\n");

        HttpResponse<byte[]> importResp = raw("POST", "/backup/import?mode=replace", zip, "application/zip");
        assertEquals(200, importResp.statusCode(), new String(importResp.body()));
        Map<String, Object> result = JSON.readValue(importResp.body(), new TypeReference<>() {
        });
        assertEquals(Boolean.TRUE, result.get("ok"));
        assertEquals(Boolean.TRUE, result.get("replaced"));
        assertEquals(Boolean.TRUE, result.get("settingsImported"));
        assertEquals(4, ((Number) result.get("imported")).intValue());
        assertTrue(result.get("snapshot") instanceof String && !((String) result.get("snapshot")).isBlank());
        assertTrue(Files.exists(workDir.resolve(".mewcode/sessions/s1.jsonl")));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/s2.jsonl")));
        assertTrue(Files.exists(homeDir.resolve(".mewcode/backups")));
        try (var stream = Files.list(homeDir.resolve(".mewcode/backups"))) {
            assertTrue(stream.anyMatch(p -> p.getFileName().toString().startsWith("pre-import-")));
        }
    }

    @Test
    void settingsOnlyExportAndMergeAreReportedAndInvalidZipRejected() throws Exception {
        seedWorkspace();
        HttpResponse<byte[]> exported = raw("GET", "/backup/export?settingsOnly=true", null, null);
        assertEquals(200, exported.statusCode(), new String(exported.body()));
        try (ZipFile zf = new ZipFile(writeTempZip(exported.body()).toFile())) {
            assertNotNull(zf.getEntry("config.yaml"));
            assertNull(zf.getEntry("workspace/sessions/s1.jsonl"));
        }

        // 仅设置备份 + merge：config 已存在 → skipped=1、不覆盖、imported=0
        HttpResponse<byte[]> mergeResp = raw("POST", "/backup/import?mode=merge&settingsOnly=true",
                exported.body(), "application/zip");
        assertEquals(200, mergeResp.statusCode(), new String(mergeResp.body()));
        Map<String, Object> merge = JSON.readValue(mergeResp.body(), new TypeReference<>() {
        });
        assertEquals(0, ((Number) merge.get("imported")).intValue());
        assertEquals(1, ((Number) merge.get("skipped")).intValue());
        assertEquals(Boolean.FALSE, merge.get("settingsImported"));
        assertEquals(Boolean.FALSE, merge.get("replaced"));
        assertTrue(merge.get("snapshot") instanceof String);

        // 非法 zip（缺 manifest / 不是 zip）
        HttpResponse<byte[]> bad = raw("POST", "/backup/import?mode=replace",
                "not a zip".getBytes(), "application/zip");
        assertEquals(400, bad.statusCode(), new String(bad.body()));
        Map<String, Object> error = JSON.readValue(bad.body(), new TypeReference<>() {
        });
        assertEquals("backup_failed", error.get("error"));
        assertNotNull(error.get("message"));
    }

    private Path writeTempZip(byte[] bytes) throws Exception {
        Path file = tempDir.resolve("export-" + System.nanoTime() + ".zip");
        Files.write(file, bytes);
        return file;
    }
}
