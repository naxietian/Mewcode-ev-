package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.filehistory.FileHistory;
import com.mewcode.session.AttachmentStore;
import com.mewcode.session.SessionManager;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * 附件上传 API + 持久化（Phase 2 C）测试：{@code POST /attachments}（校验/去重/上限）、
 * {@code GET /attachments/{id}}、{@code POST /messages} 携带 {@code attachments} 时
 * 流内 {@code replay_user} 物化 base64、JSONL 只存引用不存 base64、重载后重建与回放可物化。
 */
class AttachmentApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    private static final String PNG_B64 = "iVBORw0KGgo=";
    private static final String WEBP_B64 = "UklGRg==";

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

    private void startAgentServer() throws Exception {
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

    private String createSession() throws Exception {
        HttpResponse<String> r = request("POST", "/sessions", "{}");
        assertEquals(200, r.statusCode(), r.body());
        String sid = (String) json(r).get("sessionId");
        assertNotNull(sid);
        return sid;
    }

    private static String sha256Hex(String base64) throws Exception {
        byte[] bytes = Base64.getDecoder().decode(base64);
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private HttpResponse<String> upload(String mediaType, String data, String name) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("media_type", mediaType);
        body.put("data", data);
        if (name != null) body.put("name", name);
        return request("POST", "/attachments", JSON.writeValueAsString(body));
    }

    private boolean isStreaming() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("streaming");
        f.setAccessible(true);
        return f.getBoolean(server);
    }

    private void awaitIdle() throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
        while (isStreaming()) {
            if (System.nanoTime() > deadline) fail("turn did not finish in time");
            Thread.sleep(20);
        }
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> sessionEvents(String sessionId) throws Exception {
        HttpResponse<String> r = request("GET", "/sessions/" + sessionId + "/messages", null);
        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = JSON.readValue(r.body(), new TypeReference<>() {});
        List<Map<String, Object>> out = new ArrayList<>();
        for (Object e : (List<?>) body.get("events")) out.add((Map<String, Object>) e);
        return out;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> waitReplayUser(String sessionId, int expectedRecord) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            for (Map<String, Object> e : sessionEvents(sessionId)) {
                if (!"replay_user".equals(e.get("type"))) continue;
                Map<String, Object> data = (Map<String, Object>) e.get("data");
                if (data.get("record") instanceof Number n && n.intValue() == expectedRecord) {
                    return data;
                }
            }
            Thread.sleep(25);
        }
        fail("replay_user frame with record=" + expectedRecord + " not observed for " + sessionId);
        return null;
    }

    private Path sessionFile(String sid) {
        return workDir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    // ── 测试 ──────────────────────────────────────────────────────────

    @Test
    void uploadGetDedupeAndLimits() throws Exception {
        startAgentServer();
        String expectedId = sha256Hex(PNG_B64);

        // 上传：返回内容寻址 id、size、name，落盘 <id>.png + <id>.json
        HttpResponse<String> up = upload("image/png", PNG_B64, "shot.png");
        assertEquals(200, up.statusCode(), up.body());
        Map<String, Object> meta = json(up);
        assertEquals(expectedId, meta.get("id"));
        assertEquals("image/png", meta.get("media_type"));
        assertEquals((long) Base64.getDecoder().decode(PNG_B64).length, ((Number) meta.get("size")).longValue());
        assertEquals("shot.png", meta.get("name"));
        Path bytesFile = workDir.resolve(".mewcode").resolve("attachments").resolve(expectedId + ".png");
        Path metaFile = workDir.resolve(".mewcode").resolve("attachments").resolve(expectedId + ".json");
        assertTrue(Files.exists(bytesFile), "raw bytes file must be stored");
        assertTrue(Files.exists(metaFile), "metadata sidecar must be stored");
        assertTrue(Files.readString(metaFile).contains("shot.png"));

        // 去重：同字节不同 name 返回同一 id，保留首次 name
        HttpResponse<String> dup = upload("image/png", PNG_B64, "other-name.png");
        assertEquals(200, dup.statusCode(), dup.body());
        assertEquals(expectedId, json(dup).get("id"));
        assertEquals("shot.png", json(dup).get("name"), "dedupe keeps the first name");
        assertEquals(1, Files.list(bytesFile.getParent()).filter(p -> p.toString().endsWith(".png")).count());

        // GET 取回 base64 原文与元数据
        HttpResponse<String> get = request("GET", "/attachments/" + expectedId, null);
        assertEquals(200, get.statusCode(), get.body());
        Map<String, Object> loaded = json(get);
        assertEquals(expectedId, loaded.get("id"));
        assertEquals("image/png", loaded.get("media_type"));
        assertEquals(PNG_B64, loaded.get("data"));
        assertEquals("shot.png", loaded.get("name"));
        assertEquals(((Number) meta.get("size")).longValue(), ((Number) loaded.get("size")).longValue());

        // 非白名单图片类型（如 svg）不再按图片报错，而是作为通用文件接受并保留真实 media_type
        // （用独立字节：同字节按 sha256 先到先得，会复用上面 png 的 sidecar）
        String svgB64 = Base64.getEncoder().encodeToString(
                "<svg xmlns=\"http://www.w3.org/2000/svg\"/>".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        HttpResponse<String> svg = upload("image/svg+xml", svgB64, "icon.svg");
        assertEquals(200, svg.statusCode(), svg.body());
        assertEquals("image/svg+xml", json(svg).get("media_type"));
        assertEquals("icon.svg", json(svg).get("name"));
        // 校验：图片类型非法 base64 / 缺字段 → 400 invalid_image
        HttpResponse<String> badData = upload("image/png", "!!!not-base64!!!", null);
        assertEquals(400, badData.statusCode(), badData.body());
        assertEquals("invalid_image", json(badData).get("error"));
        HttpResponse<String> missing = request("POST", "/attachments",
                JSON.writeValueAsString(Map.of("media_type", "image/png")));
        assertEquals(400, missing.statusCode(), missing.body());
        assertEquals("invalid_image", json(missing).get("error"));

        // 超过 5 MiB 解码上限 → 400 image_too_large
        String tooBig = Base64.getEncoder().encodeToString(new byte[5 * 1024 * 1024 + 1]);
        HttpResponse<String> big = upload("image/png", tooBig, "big.png");
        assertEquals(400, big.statusCode(), big.body());
        assertEquals("image_too_large", json(big).get("error"));

        // 404 / 非法 id：不泄露或穿越目录
        HttpResponse<String> unknown = request("GET", "/attachments/" + "a".repeat(64), null);
        assertEquals(404, unknown.statusCode(), unknown.body());
        assertEquals("attachment_not_found", json(unknown).get("error"));
        HttpResponse<String> malformed = request("GET", "/attachments/not-an-id", null);
        assertEquals(404, malformed.statusCode(), malformed.body());
        assertEquals("attachment_not_found", json(malformed).get("error"));

        // 存储层拒绝穿越与非法 id；不创建目录外文件
        AttachmentStore store = new AttachmentStore(workDir);
        assertTrue(store.load("../../etc/passwd").isEmpty());
        assertTrue(store.load("..\\..\\secret.png").isEmpty());
        assertTrue(store.load("ABCDEF" + "0".repeat(58)).isEmpty(), "uppercase hex id is not a safe id");
        assertFalse(AttachmentStore.isSafeId("../x"));
        assertTrue(Files.exists(bytesFile), "traversal attempt must not touch the real store");
    }

    @Test
    void messageWithAttachmentsPersistsRefsAndMaterializesOnReplay() throws Exception {
        startAgentServer();
        String sid = createSession();

        String pngId = (String) json(upload("image/png", PNG_B64, "one.png")).get("id");
        String webpId = (String) json(upload("image/webp", WEBP_B64, "two.webp")).get("id");

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "看这两张图");
        body.put("attachments", List.of(
                Map.of("id", pngId, "name", "one.png"),
                Map.of("id", webpId)));
        HttpResponse<String> resp = request("POST", "/messages", JSON.writeValueAsString(body));
        assertEquals(202, resp.statusCode(), resp.body());
        assertEquals(Boolean.TRUE, json(resp).get("accepted"));

        // 实时 replay_user：图片按附件顺序物化成 base64，并带 record 锚点
        Map<String, Object> replay = waitReplayUser(sid, 0);
        assertEquals("看这两张图", replay.get("text"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> images = (List<Map<String, Object>>) replay.get("images");
        assertNotNull(images, "replay_user must materialize attachment images");
        assertEquals(2, images.size());
        assertEquals("image/png", images.get(0).get("media_type"));
        assertEquals(PNG_B64, images.get(0).get("data"));
        assertEquals("image/webp", images.get(1).get("media_type"));
        assertEquals(WEBP_B64, images.get(1).get("data"));

        awaitIdle();

        // JSONL：只存 attachments 引用，不内联 base64 到 images
        String rawJsonl = Files.readString(sessionFile(sid));
        assertFalse(rawJsonl.contains(PNG_B64), "attachment base64 must not be persisted in session JSONL");
        assertFalse(rawJsonl.contains(WEBP_B64), "attachment base64 must not be persisted in session JSONL");
        String firstLine = Files.readAllLines(sessionFile(sid)).get(0);
        Map<String, Object> rec = JSON.readValue(firstLine, new TypeReference<>() {});
        assertEquals("user", rec.get("role"));
        assertEquals("看这两张图", rec.get("content"));
        assertNull(rec.get("images"), "attachment bytes must not be embedded in images");
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> refs = (List<Map<String, Object>>) rec.get("attachments");
        assertNotNull(refs, "JSONL user record must carry attachments refs");
        assertEquals(2, refs.size());
        assertEquals(pngId, refs.get(0).get("id"));
        assertEquals("image/png", refs.get(0).get("media_type"));
        assertEquals("one.png", refs.get(0).get("name"));
        assertEquals(webpId, refs.get(1).get("id"));
        assertEquals("image/webp", refs.get(1).get("media_type"));

        // 从磁盘重载：SessionMessage 暴露 AttachmentRef，重建对话与回放都能物化 base64
        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir.toString(), sid);
        assertEquals(2, loaded.get(0).attachments().size());
        assertEquals(pngId, loaded.get(0).attachments().get(0).id());
        assertEquals("one.png", loaded.get(0).attachments().get(0).name());
        assertTrue(loaded.get(0).images().isEmpty(), "attachments stay out of inline images");

        var rebuilt = SessionManager.rebuildConversation(loaded, workDir.toString());
        var userMsg = rebuilt.getMessages().get(0);
        assertEquals(2, userMsg.getImages().size(), "rebuild must materialize attachment images");
        assertEquals(PNG_B64, userMsg.getImages().get(0).data());
        assertEquals(WEBP_B64, userMsg.getImages().get(1).data());

        List<Map<String, Object>> frames = new ArrayList<>();
        RemoteServer.replayFrames(loaded, new FileHistory(workDir.toString(), sid).getSnapshots(),
                SessionManager.loadFileChanges(workDir.toString(), sid),
                (type, data) -> frames.add(Map.of("type", type, "data", data)), workDir.toString());
        Map<String, Object> replayed = frames.stream()
                .filter(f -> "replay_user".equals(f.get("type")))
                .map(f -> (Map<String, Object>) f.get("data"))
                .findFirst().orElseThrow();
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> replayImages = (List<Map<String, Object>>) replayed.get("images");
        assertEquals(2, replayImages.size());
        assertEquals(PNG_B64, replayImages.get(0).get("data"));
        assertEquals(WEBP_B64, replayImages.get(1).get("data"));
        assertEquals(0, ((Number) replayed.get("record")).intValue());

        // 附件文件缺失时：跳过 + 不崩溃，仍回放文本
        Files.delete(workDir.resolve(".mewcode").resolve("attachments").resolve(pngId + ".png"));
        var afterDelete = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir.toString(), sid), workDir.toString());
        assertEquals(1, afterDelete.getMessages().get(0).getImages().size(),
                "missing attachment bytes are skipped without failing");
        assertEquals(WEBP_B64, afterDelete.getMessages().get(0).getImages().get(0).data());
    }

    @Test
    void messageAttachmentErrorsAndMixedInlineLimit() throws Exception {
        startAgentServer();
        String sid = createSession();
        String pngId = (String) json(upload("image/png", PNG_B64, null)).get("id");

        // 不存在的附件 → 404 attachment_not_found
        Map<String, Object> missing = new LinkedHashMap<>();
        missing.put("content", "hi");
        missing.put("attachments", List.of(Map.of("id", "b".repeat(64))));
        HttpResponse<String> r404 = request("POST", "/messages", JSON.writeValueAsString(missing));
        assertEquals(404, r404.statusCode(), r404.body());
        assertEquals("attachment_not_found", json(r404).get("error"));

        // 形状非法 → 400 invalid_attachment
        Map<String, Object> badShape = new LinkedHashMap<>();
        badShape.put("content", "hi");
        badShape.put("attachments", "not-a-list");
        HttpResponse<String> r400 = request("POST", "/messages", JSON.writeValueAsString(badShape));
        assertEquals(400, r400.statusCode(), r400.body());
        assertEquals("invalid_attachment", json(r400).get("error"));

        // 内联图片 + 附件合计超过 4 → 400 too_many_images（未被接受，不占用 streaming）
        Map<String, Object> tooMany = new LinkedHashMap<>();
        tooMany.put("content", "hi");
        tooMany.put("images", List.of(
                Map.of("media_type", "image/png", "data", PNG_B64),
                Map.of("media_type", "image/png", "data", PNG_B64),
                Map.of("media_type", "image/png", "data", PNG_B64),
                Map.of("media_type", "image/png", "data", PNG_B64)));
        tooMany.put("attachments", List.of(Map.of("id", pngId)));
        HttpResponse<String> many = request("POST", "/messages", JSON.writeValueAsString(tooMany));
        assertEquals(400, many.statusCode(), many.body());
        assertEquals("too_many_images", json(many).get("error"));
        assertFalse(isStreaming(), "rejected message must not start a turn");

        // 纯附件（空文本）合法：202 + replay_user 带物化图片
        Map<String, Object> onlyAttachment = new LinkedHashMap<>();
        onlyAttachment.put("attachments", List.of(Map.of("id", pngId, "name", "only.png")));
        HttpResponse<String> ok = request("POST", "/messages", JSON.writeValueAsString(onlyAttachment));
        assertEquals(202, ok.statusCode(), ok.body());
        Map<String, Object> replay = waitReplayUser(sid, 0);
        assertEquals("", replay.get("text"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> images = (List<Map<String, Object>>) replay.get("images");
        assertEquals(1, images.size());
        assertEquals(PNG_B64, images.get(0).get("data"));
        awaitIdle();

        // 会话列表标题回退为「图片消息」
        HttpResponse<String> list = request("GET", "/sessions", null);
        assertEquals(200, list.statusCode(), list.body());
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> sessions = JSON.readValue(list.body(), new TypeReference<>() {});
        Map<String, Object> item = sessions.stream()
                .filter(s -> sid.equals(s.get("sessionId"))).findFirst().orElse(null);
        assertNotNull(item);
        assertEquals("图片消息", item.get("title"));
    }
}
