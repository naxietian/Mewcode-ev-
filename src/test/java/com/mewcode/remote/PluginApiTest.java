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

import java.io.ByteArrayOutputStream;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 插件 HTTP 接口：GET /plugins、POST /plugins/install（本地目录 / zip 上传）、
 * /plugins/toggle、/plugins/uninstall 及错误码映射。
 */
class PluginApiTest {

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

    private HttpResponse<String> request(String method, String path, byte[] body, String contentType)
            throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20))
                .header("Authorization", "Bearer " + token);
        if (contentType != null) builder.header("Content-Type", contentType);
        builder.method(method, body == null
                ? HttpRequest.BodyPublishers.noBody()
                : HttpRequest.BodyPublishers.ofByteArray(body));
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> postJson(String path, String body) throws Exception {
        return request("POST", path, body.getBytes(StandardCharsets.UTF_8), "application/json");
    }

    private Map<String, Object> json(String body) throws Exception {
        return JSON.readValue(body, new TypeReference<>() {
        });
    }

    private byte[] pluginZip(String name) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(bos)) {
            zos.putNextEntry(new ZipEntry("mewcode-plugin.json"));
            zos.write("""
                    {"name": "%s", "version": "2.0.0", "description": "zip plugin"}
                    """.formatted(name).getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("skills/zipskill/SKILL.md"));
            zos.write("---\nname: zipskill\ndescription: z\n---\nbody\n".getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
        }
        return bos.toByteArray();
    }

    @Test
    void listInstallToggleUninstallFlow() throws Exception {
        HttpResponse<String> empty = request("GET", "/plugins", null, null);
        assertEquals(200, empty.statusCode(), empty.body());
        assertEquals(List.of(), json(empty.body()).get("plugins"));

        Path src = pluginSource("demo-plugin");
        String body = JSON.writeValueAsString(Map.of("path", src.toString(), "replace", false, "trusted", true));
        HttpResponse<String> installed = postJson("/plugins/install", body);
        assertEquals(200, installed.statusCode(), installed.body());
        Map<String, Object> installBody = json(installed.body());
        @SuppressWarnings("unchecked")
        Map<String, Object> plugin = (Map<String, Object>) installBody.get("plugin");
        assertEquals("demo-plugin", plugin.get("name"));
        assertEquals(true, plugin.get("enabled"));
        assertEquals(List.of("hello"), plugin.get("skills"));

        // 重复安装 → 409 plugin_exists
        HttpResponse<String> dup = postJson("/plugins/install", body);
        assertEquals(409, dup.statusCode(), dup.body());
        assertEquals("plugin_exists", json(dup.body()).get("error"));

        // 启停
        HttpResponse<String> off = postJson("/plugins/toggle",
                JSON.writeValueAsString(Map.of("name", "demo-plugin", "enabled", false)));
        assertEquals(200, off.statusCode(), off.body());
        @SuppressWarnings("unchecked")
        Map<String, Object> offPlugin = (Map<String, Object>) json(off.body()).get("plugin");
        assertEquals(false, offPlugin.get("enabled"));

        // 非法请求
        assertEquals(400, postJson("/plugins/toggle", "{\"name\":\"demo-plugin\"}").statusCode());
        assertEquals(404, postJson("/plugins/toggle",
                "{\"name\":\"missing\",\"enabled\":true}").statusCode());

        // 卸载
        HttpResponse<String> removed = postJson("/plugins/uninstall", "{\"name\":\"demo-plugin\"}");
        assertEquals(200, removed.statusCode(), removed.body());
        assertFalse(Files.exists(homeDir.resolve(".mewcode/plugins/demo-plugin")));
        assertEquals(List.of(), json(request("GET", "/plugins", null, null).body()).get("plugins"));
    }

    @Test
    void installFromZipUploadAndRejectBadZip() throws Exception {
        byte[] zip = pluginZip("zip-plugin");
        HttpResponse<String> resp = request("POST", "/plugins/install?trusted=true", zip, "application/zip");
        assertEquals(200, resp.statusCode(), resp.body());
        @SuppressWarnings("unchecked")
        Map<String, Object> plugin = (Map<String, Object>) json(resp.body()).get("plugin");
        assertEquals("zip-plugin", plugin.get("name"));
        assertEquals("2.0.0", plugin.get("version"));
        assertEquals(List.of("zipskill"), plugin.get("skills"));

        // 非 zip 数据 → 400 invalid_plugin
        HttpResponse<String> bad = request("POST", "/plugins/install?trusted=true",
                "not a zip".getBytes(StandardCharsets.UTF_8), "application/zip");
        assertEquals(400, bad.statusCode(), bad.body());
        assertEquals("invalid_plugin", json(bad.body()).get("error"));

        // 缺少 path → 400 invalid_request
        HttpResponse<String> missing = postJson("/plugins/install", "{\"trusted\":true}");
        assertEquals(400, missing.statusCode(), missing.body());
        assertEquals("invalid_request", json(missing.body()).get("error"));
    }

    @Test
    void pluginInstallRequiresExplicitTrust() throws Exception {
        Path src = pluginSource("untrusted-plugin");
        String noTrust = JSON.writeValueAsString(Map.of("path", src.toString(), "replace", false));
        HttpResponse<String> jsonResp = postJson("/plugins/install", noTrust);
        assertEquals(400, jsonResp.statusCode(), jsonResp.body());
        assertEquals("trust_required", json(jsonResp.body()).get("error"));

        byte[] zip = pluginZip("untrusted-zip");
        HttpResponse<String> zipResp = request("POST", "/plugins/install", zip, "application/zip");
        assertEquals(400, zipResp.statusCode(), zipResp.body());
        assertEquals("trust_required", json(zipResp.body()).get("error"));

        // 未经确认安装失败的插件不应写入插件目录
        assertFalse(Files.exists(homeDir.resolve(".mewcode/plugins/untrusted-plugin")));
        assertFalse(Files.exists(homeDir.resolve(".mewcode/plugins/untrusted-zip")));
    }
}
