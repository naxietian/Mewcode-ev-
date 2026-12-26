package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 通用文件预览/编辑 REST 路由测试（桌面端功能 7）：{@code GET /files/read}（path / attachment）
 * 与 {@code POST /files/write}，真实 Javalin 服务器 + Bearer 鉴权 + 临时 user.dir。
 * 纯逻辑边界见 {@link WorkspaceFileServiceTest}。
 */
class WorkspaceFileApiTest {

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
    private Path outsideDir;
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
        outsideDir = tempDir.resolve("outside");
        Files.createDirectories(homeDir);
        Files.createDirectories(workDir);
        Files.createDirectories(outsideDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty("user.dir", workDir.toString());
        Path cfg = homeDir.resolve(".mewcode").resolve("config.yaml");
        Files.createDirectories(cfg.getParent());
        Files.writeString(cfg, """
                providers:
                  - name: 'Test'
                    protocol: openai-compat
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'sk-test'
                    model: 'test-model'
                    context_window: 128000
                    max_output_tokens: 1024
                permission_mode: default
                """);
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

    // ── 夹具 ──────────────────────────────────────────────────────────

    private static ProviderConfig testProvider() {
        ProviderConfig p = new ProviderConfig();
        p.setName("Test");
        p.setProtocol("openai-compat");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setApiKey("sk-test");
        p.setModel("test-model");
        p.setContextWindow(128_000);
        p.setMaxOutputTokens(1024);
        return p;
    }

    private void startServer() throws Exception {
        server = new RemoteServer(List.of(testProvider()), List.of(), List.of(),
                "127.0.0.1", false, false);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    private HttpResponse<String> request(String method, String path, String body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + token);
        if (body == null) {
            builder.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            builder.header("Content-Type", "application/json");
            builder.method(method, HttpRequest.BodyPublishers.ofString(body));
        }
        return HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    private Map<String, Object> json(HttpResponse<String> response) throws Exception {
        return JSON.readValue(response.body(), new TypeReference<>() {});
    }

    private static String enc(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    private HttpResponse<String> readPath(String path) throws Exception {
        return request("GET", "/files/read?path=" + enc(path), null);
    }

    private HttpResponse<String> readAttachment(String id) throws Exception {
        return request("GET", "/files/read?attachment=" + enc(id), null);
    }

    private HttpResponse<String> write(String path, String content, String baseHash) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("path", path);
        body.put("content", content);
        if (baseHash != null) body.put("baseHash", baseHash);
        return request("POST", "/files/write", JSON.writeValueAsString(body));
    }

    private HttpResponse<String> upload(String mediaType, byte[] bytes, String name) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("media_type", mediaType);
        body.put("data", Base64.getEncoder().encodeToString(bytes));
        if (name != null) body.put("name", name);
        return request("POST", "/attachments", JSON.writeValueAsString(body));
    }

    private String uploadId(String mediaType, byte[] bytes, String name) throws Exception {
        HttpResponse<String> r = upload(mediaType, bytes, name);
        assertEquals(200, r.statusCode(), r.body());
        Object id = json(r).get("id");
        assertNotNull(id);
        return (String) id;
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private Path writeFile(String relative, byte[] bytes) throws IOException {
        Path p = workDir.resolve(relative);
        Files.createDirectories(p.getParent());
        Files.write(p, bytes);
        return p;
    }

    private static void createSymlinkOrSkip(Path link, Path target) {
        try {
            Files.createSymbolicLink(link, target);
        } catch (UnsupportedOperationException | IOException | SecurityException e) {
            Assumptions.assumeTrue(false, "当前环境不允许创建符号链接: " + e.getMessage());
        }
    }

    // ── GET /files/read?path：读取 ────────────────────────────────────

    @Test
    void readTextFileReturnsJsonPayload() throws Exception {
        startServer();
        byte[] bytes = "第一行\nsecond line\n".getBytes(StandardCharsets.UTF_8);
        writeFile("docs/note.md", bytes);

        HttpResponse<String> r = readPath("docs/note.md");

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("docs/note.md", body.get("path"));
        assertEquals("note.md", body.get("name"));
        assertEquals(bytes.length, body.get("size"));
        assertEquals("text", body.get("kind"));
        assertEquals("第一行\nsecond line\n", body.get("content"));
        assertEquals(false, body.get("truncated"));
        assertEquals(sha256Hex(bytes), body.get("hash"));
        assertNotNull(body.get("mtime"));
        assertFalse(body.containsKey("dataUrl"));
    }

    @Test
    void readImageFileReturnsDataUrl() throws Exception {
        startServer();
        byte[] png = Base64.getDecoder().decode("iVBORw0KGgo=");
        writeFile("assets/pic.png", png);

        HttpResponse<String> r = readPath("assets/pic.png");

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("image", body.get("kind"));
        assertEquals("data:image/png;base64,iVBORw0KGgo=", body.get("dataUrl"));
        assertFalse(body.containsKey("content"));
        assertEquals("assets/pic.png", body.get("path"));
    }

    @Test
    void readBinaryFileReturnsBinaryWithoutContent() throws Exception {
        startServer();
        writeFile("data/blob.bin", new byte[]{0x00, 0x01, (byte) 0xFF, 0x10});

        HttpResponse<String> r = readPath("data/blob.bin");

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("binary", body.get("kind"));
        assertEquals(4, body.get("size"));
        assertFalse(body.containsKey("content"));
        assertFalse(body.containsKey("dataUrl"));
    }

    @Test
    void readEmptyFileReturnsTextWithEmptyContent() throws Exception {
        startServer();
        writeFile("empty.txt", new byte[0]);

        HttpResponse<String> r = readPath("empty.txt");

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("text", body.get("kind"));
        assertEquals("", body.get("content"));
        assertEquals(0, body.get("size"));
    }

    @Test
    void readRejectsPathOutsideWorkspace() throws Exception {
        startServer();
        Files.writeString(outsideDir.resolve("secret.txt"), "top secret");
        Files.writeString(tempDir.resolve("sibling.txt"), "sibling");

        HttpResponse<String> dotdot = readPath("../outside/secret.txt");
        assertEquals(400, dotdot.statusCode(), dotdot.body());
        assertEquals("outside_workspace", json(dotdot).get("error"));

        HttpResponse<String> sibling = readPath("../sibling.txt");
        assertEquals(400, sibling.statusCode(), sibling.body());
        assertEquals("outside_workspace", json(sibling).get("error"));

        HttpResponse<String> abs = readPath(outsideDir.resolve("secret.txt").toAbsolutePath().toString());
        assertEquals(400, abs.statusCode(), abs.body());
        assertEquals("outside_workspace", json(abs).get("error"));
    }

    @Test
    void readRejectsSymlinkEscape() throws Exception {
        startServer();
        Path secret = outsideDir.resolve("secret.txt");
        Files.writeString(secret, "top secret");
        createSymlinkOrSkip(workDir.resolve("escape.txt"), secret);

        HttpResponse<String> r = readPath("escape.txt");

        assertEquals(400, r.statusCode(), r.body());
        assertEquals("outside_workspace", json(r).get("error"));
    }

    @Test
    void readMissingFileReturns404() throws Exception {
        startServer();

        HttpResponse<String> r = readPath("docs/missing.md");

        assertEquals(404, r.statusCode(), r.body());
        assertEquals("file_not_found", json(r).get("error"));
    }

    @Test
    void readDirectoryReturns400InvalidPath() throws Exception {
        startServer();
        Files.createDirectories(workDir.resolve("src"));

        HttpResponse<String> r = readPath("src");

        assertEquals(400, r.statusCode(), r.body());
        assertEquals("invalid_path", json(r).get("error"));
    }

    @Test
    void readMissingOrBlankPathParamReturns400InvalidPath() throws Exception {
        startServer();

        HttpResponse<String> none = request("GET", "/files/read", null);
        assertEquals(400, none.statusCode(), none.body());
        assertEquals("invalid_path", json(none).get("error"));

        HttpResponse<String> blank = request("GET", "/files/read?path=" + enc("  "), null);
        assertEquals(400, blank.statusCode(), blank.body());
        assertEquals("invalid_path", json(blank).get("error"));

        HttpResponse<String> empty = request("GET", "/files/read?path=", null);
        assertEquals(400, empty.statusCode(), empty.body());
        assertEquals("invalid_path", json(empty).get("error"));
    }

    @Test
    void readTextOver2MiBReturns413FileTooLarge() throws Exception {
        startServer();
        byte[] big = new byte[(int) WorkspaceFileService.MAX_TEXT_BYTES + 1];
        java.util.Arrays.fill(big, (byte) 'a');
        writeFile("big.txt", big);

        HttpResponse<String> r = readPath("big.txt");

        assertEquals(413, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("file_too_large", body.get("error"));
        assertEquals(WorkspaceFileService.MAX_TEXT_BYTES, ((Number) body.get("maxBytes")).longValue());
    }

    @Test
    void readImageOver8MiBReturns413FileTooLarge() throws Exception {
        startServer();
        byte[] big = new byte[(int) WorkspaceFileService.MAX_IMAGE_BYTES + 1];
        big[0] = (byte) 0x89;
        big[1] = 'P';
        big[2] = 'N';
        big[3] = 'G';
        writeFile("huge.png", big);

        HttpResponse<String> r = readPath("huge.png");

        assertEquals(413, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("file_too_large", body.get("error"));
        assertEquals(WorkspaceFileService.MAX_IMAGE_BYTES, ((Number) body.get("maxBytes")).longValue());
    }

    @Test
    void readRequiresBearerToken() throws Exception {
        startServer();
        writeFile("a.txt", "x".getBytes(StandardCharsets.UTF_8));

        HttpResponse<String> r = HTTP.send(
                HttpRequest.newBuilder(URI.create(baseUrl + "/files/read?path=a.txt"))
                        .timeout(Duration.ofSeconds(10)).GET().build(),
                HttpResponse.BodyHandlers.ofString());

        assertEquals(401, r.statusCode(), r.body());
    }

    // ── GET /files/read?attachment：会话附件 ──────────────────────────

    @Test
    void readTextAttachmentReturnsOriginalNamePathAndId() throws Exception {
        startServer();
        byte[] bytes = "attachment text\n".getBytes(StandardCharsets.UTF_8);
        String id = uploadId("text/plain", bytes, "note.txt");

        HttpResponse<String> r = readAttachment(id);

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("text", body.get("kind"));
        assertEquals("attachment text\n", body.get("content"));
        assertEquals("note.txt", body.get("name"));
        assertEquals(id, body.get("attachmentId"));
        assertEquals(".mewcode/attachments/" + id + ".txt", body.get("path"));
        assertEquals(bytes.length, body.get("size"));
        assertEquals(sha256Hex(bytes), body.get("hash"));
        assertNotNull(body.get("mtime"));
    }

    @Test
    void readImageAttachmentReturnsDataUrl() throws Exception {
        startServer();
        byte[] png = Base64.getDecoder().decode("iVBORw0KGgo=");
        String id = uploadId("image/png", png, "screenshot.png");

        HttpResponse<String> r = readAttachment(id);

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("image", body.get("kind"));
        assertEquals("screenshot.png", body.get("name"));
        assertEquals(id, body.get("attachmentId"));
        assertEquals("data:image/png;base64,iVBORw0KGgo=", body.get("dataUrl"));
        assertFalse(body.containsKey("content"));
    }

    @Test
    void readUnknownAttachmentReturns404() throws Exception {
        startServer();

        HttpResponse<String> r = readAttachment("b".repeat(64));

        assertEquals(404, r.statusCode(), r.body());
        assertEquals("attachment_not_found", json(r).get("error"));
    }

    // ── POST /files/write ─────────────────────────────────────────────

    @Test
    void writeCreatesFileAndReturnsHash() throws Exception {
        startServer();

        HttpResponse<String> r = write("notes/new.md", "# 标题\n", null);

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals(true, body.get("ok"));
        assertEquals("notes/new.md", body.get("path"));
        byte[] bytes = "# 标题\n".getBytes(StandardCharsets.UTF_8);
        assertEquals(bytes.length, body.get("size"));
        assertEquals(sha256Hex(bytes), body.get("hash"));
        assertNotNull(body.get("mtime"));
        assertEquals("# 标题\n", Files.readString(workDir.resolve("notes/new.md")));
    }

    @Test
    void writeWithCurrentBaseHashSucceedsAndUpdates() throws Exception {
        startServer();
        writeFile("doc.txt", "v1".getBytes(StandardCharsets.UTF_8));
        String oldHash = sha256Hex("v1".getBytes(StandardCharsets.UTF_8));

        HttpResponse<String> r = write("doc.txt", "v2", oldHash);

        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("v2", Files.readString(workDir.resolve("doc.txt")));
        assertEquals(sha256Hex("v2".getBytes(StandardCharsets.UTF_8)), body.get("hash"));
    }

    @Test
    void writeWithStaleBaseHashReturns409AndKeepsFile() throws Exception {
        startServer();
        writeFile("doc.txt", "current".getBytes(StandardCharsets.UTF_8));

        HttpResponse<String> r = write("doc.txt", "overwrite", sha256Hex("old".getBytes(StandardCharsets.UTF_8)));

        assertEquals(409, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("hash_mismatch", body.get("error"));
        assertEquals(sha256Hex("current".getBytes(StandardCharsets.UTF_8)), body.get("hash"));
        assertEquals("current", Files.readString(workDir.resolve("doc.txt")));
    }

    @Test
    void writeOutsideWorkspaceReturns400AndCreatesNothing() throws Exception {
        startServer();

        HttpResponse<String> r = write("../outside/evil.txt", "x", null);

        assertEquals(400, r.statusCode(), r.body());
        assertEquals("outside_workspace", json(r).get("error"));
        assertFalse(Files.exists(outsideDir.resolve("evil.txt")));

        HttpResponse<String> abs = write(outsideDir.resolve("evil.txt").toAbsolutePath().toString(), "x", null);
        assertEquals(400, abs.statusCode(), abs.body());
        assertEquals("outside_workspace", json(abs).get("error"));
        assertFalse(Files.exists(outsideDir.resolve("evil.txt")));
    }

    @Test
    void writeToDirectoryReturns400InvalidPath() throws Exception {
        startServer();
        Files.createDirectories(workDir.resolve("dir"));

        HttpResponse<String> r = write("dir", "x", null);

        assertEquals(400, r.statusCode(), r.body());
        assertEquals("invalid_path", json(r).get("error"));
    }

    @Test
    void writeBinaryFileReturns400NotText() throws Exception {
        startServer();
        writeFile("blob.bin", new byte[]{0x00, 0x01, (byte) 0xFF});

        HttpResponse<String> r = write("blob.bin", "text", null);

        assertEquals(400, r.statusCode(), r.body());
        assertEquals("not_text", json(r).get("error"));
        assertEquals(3, Files.readAllBytes(workDir.resolve("blob.bin")).length);
    }

    @Test
    void writeContentOverLimitReturns413() throws Exception {
        startServer();

        HttpResponse<String> r = write("big.txt", "a".repeat((int) WorkspaceFileService.MAX_TEXT_BYTES + 1), null);

        assertEquals(413, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        assertEquals("file_too_large", body.get("error"));
        assertEquals(WorkspaceFileService.MAX_TEXT_BYTES, ((Number) body.get("maxBytes")).longValue());
        assertFalse(Files.exists(workDir.resolve("big.txt")));
    }

    @Test
    void writeMalformedRequestsReturn400() throws Exception {
        startServer();

        HttpResponse<String> badJson = request("POST", "/files/write", "{not json");
        assertEquals(400, badJson.statusCode(), badJson.body());
        assertEquals("invalid_request", json(badJson).get("error"));

        HttpResponse<String> nonStringContent = request("POST", "/files/write",
                JSON.writeValueAsString(Map.of("path", "a.txt", "content", 123)));
        assertEquals(400, nonStringContent.statusCode(), nonStringContent.body());
        assertEquals("invalid_request", json(nonStringContent).get("error"));

        HttpResponse<String> missingPath = request("POST", "/files/write",
                JSON.writeValueAsString(Map.of("content", "x")));
        assertEquals(400, missingPath.statusCode(), missingPath.body());
        assertEquals("invalid_path", json(missingPath).get("error"));

        HttpResponse<String> blankPath = write("  ", "x", null);
        assertEquals(400, blankPath.statusCode(), blankPath.body());
        assertEquals("invalid_path", json(blankPath).get("error"));

        HttpResponse<String> badBaseHash = request("POST", "/files/write",
                JSON.writeValueAsString(Map.of("path", "a.txt", "content", "x", "baseHash", 42)));
        assertEquals(400, badBaseHash.statusCode(), badBaseHash.body());
        assertEquals("invalid_request", json(badBaseHash).get("error"));
    }

    @Test
    void writeRequiresBearerToken() throws Exception {
        startServer();

        HttpResponse<String> r = HTTP.send(
                HttpRequest.newBuilder(URI.create(baseUrl + "/files/write"))
                        .timeout(Duration.ofSeconds(10))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString("{\"path\":\"a.txt\",\"content\":\"x\"}"))
                        .build(),
                HttpResponse.BodyHandlers.ofString());

        assertEquals(401, r.statusCode(), r.body());
        assertFalse(Files.exists(workDir.resolve("a.txt")));
    }

    @Test
    void fullReadEditSaveReadCycle() throws Exception {
        startServer();
        writeFile("cycle.txt", "start\n".getBytes(StandardCharsets.UTF_8));

        Map<String, Object> first = json(readPath("cycle.txt"));
        assertEquals("start\n", first.get("content"));
        String hash = (String) first.get("hash");

        HttpResponse<String> saved = write("cycle.txt", "edited by user\n", hash);
        assertEquals(200, saved.statusCode(), saved.body());
        String newHash = (String) json(saved).get("hash");

        Map<String, Object> second = json(readPath("cycle.txt"));
        assertEquals("edited by user\n", second.get("content"));
        assertEquals(newHash, second.get("hash"));
        assertTrue(!newHash.equals(hash));
    }
}
