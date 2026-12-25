package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ImageBlock;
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
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * 图片输入端到端（HTTP 层）测试：{@code POST /messages} 的 {@code {content, images}} 契约、
 * 校验错误码、仅图片消息的空文本与标题回退、带图片的斜杠文本按普通消息处理、落盘与
 * {@code replay_user} 帧（实时与重启后 activate 回放）都携带 {@code images}。
 *
 * <p>启动真实 Agent（openai-compat 指向不可达端口），图片能走到真实 LLM 客户端构造路径；
 * 回合因连接失败迅速结束，测试只依赖用户消息相关的落盘/回放行为。
 */
class RemoteImageMessageTest {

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

    /** 启动带 Agent 的服务器（等价于桌面端完整启动，但省去 MCP/终端后台任务）。 */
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
                .timeout(Duration.ofSeconds(20))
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

    private HttpResponse<String> postMessage(Object body) throws Exception {
        return request("POST", "/messages", JSON.writeValueAsString(body));
    }

    private static Map<String, Object> image(String mediaType, String data) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("media_type", mediaType);
        m.put("data", data);
        return m;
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
    private Map<String, Object> replayUserData(String sessionId) throws Exception {
        for (int i = 0; i < 400; i++) {
            for (Map<String, Object> e : sessionEvents(sessionId)) {
                if ("replay_user".equals(e.get("type"))) {
                    return (Map<String, Object>) e.get("data");
                }
            }
            Thread.sleep(25);
        }
        fail("replay_user frame not observed for session " + sessionId);
        return null;
    }

    private boolean isStreaming() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("streaming");
        f.setAccessible(true);
        return f.getBoolean(server);
    }

    /** 等后台回合自然结束，避免测试结束时虚拟线程还在跑。 */
    private void awaitIdle() throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (isStreaming()) {
            if (System.nanoTime() > deadline) fail("turn did not finish in time");
            Thread.sleep(20);
        }
    }

    private Path sessionFile(String sid) {
        return workDir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    private List<String> jsonlLines(String sid) throws Exception {
        return Files.readAllLines(sessionFile(sid));
    }

    private Map<String, Object> sessionItem(String sid) throws Exception {
        HttpResponse<String> r = request("GET", "/sessions", null);
        assertEquals(200, r.statusCode(), r.body());
        List<Map<String, Object>> list = JSON.readValue(r.body(), new TypeReference<>() {});
        for (Map<String, Object> item : list) {
            if (sid.equals(item.get("sessionId"))) return item;
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> imagesOf(Map<String, Object> frame) {
        return (List<Map<String, Object>>) frame.get("images");
    }

    // ── 接受路径 ─────────────────────────────────────────────────────

    @Test
    void imageOnlyMessageIsAcceptedPersistedAndReplayed() throws Exception {
        startAgentServer();
        String sid = createSession();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("images", List.of(image("image/png", PNG_B64), image("image/webp", WEBP_B64)));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());
        assertEquals(Boolean.TRUE, json(resp).get("accepted"));

        Map<String, Object> replay = replayUserData(sid);
        assertEquals("", replay.get("text"), "image-only message must have empty text");
        List<Map<String, Object>> images = imagesOf(replay);
        assertNotNull(images, "replay_user frame must carry images");
        assertEquals(2, images.size());
        assertEquals("image/png", images.get(0).get("media_type"));
        assertEquals(PNG_B64, images.get(0).get("data"));
        assertEquals("image/webp", images.get(1).get("media_type"));
        assertEquals(WEBP_B64, images.get(1).get("data"));
        assertEquals(0, ((Number) replay.get("record")).intValue(),
                "live replay_user frame carries record anchor so new bubbles are editable");

        awaitIdle();

        // 落盘：用户记录带 images 字段（media_type/data），assistant 侧没有/不写图片
        List<String> lines = jsonlLines(sid);
        assertFalse(lines.isEmpty());
        Map<String, Object> firstLine = JSON.readValue(lines.get(0), new TypeReference<>() {});
        assertEquals("user", firstLine.get("role"));
        assertEquals("", firstLine.get("content"));
        assertNotNull(firstLine.get("images"), "user JSONL record must contain images");
        List<Map<String, Object>> saved = SessionManager.loadSession(workDir.toString(), sid).get(0).images()
                .stream().map(r -> Map.<String, Object>of("media_type", r.mediaType(), "data", r.data()))
                .toList();
        assertEquals(2, saved.size());
        assertEquals("image/png", saved.get(0).get("media_type"));

        // 会话列表标题回退为「图片消息」（首条消息正文为空）
        Map<String, Object> item = sessionItem(sid);
        assertNotNull(item, "session must be listed after first message");
        assertEquals("图片消息", item.get("title"));
    }

    @Test
    void textAndImagesAreBothPreserved() throws Exception {
        startAgentServer();
        String sid = createSession();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "看看这张图");
        body.put("images", List.of(image("image/png", PNG_B64)));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());

        Map<String, Object> replay = replayUserData(sid);
        assertEquals("看看这张图", replay.get("text"));
        assertEquals(1, imagesOf(replay).size());

        awaitIdle();
        var loaded = SessionManager.loadSession(workDir.toString(), sid);
        assertEquals("看看这张图", loaded.get(0).content());
        assertEquals(1, loaded.get(0).images().size());
        assertEquals("看看这张图", sessionItem(sid).get("title"));
    }

    @Test
    void slashTextWithImageIsTreatedAsNormalMessageNotCommand() throws Exception {
        startAgentServer();
        String sid = createSession();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "/plan 帮我看看这个设计");
        body.put("images", List.of(image("image/png", PNG_B64)));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());

        // 命令分支只发一条纯文本 replay_user 且不落盘；普通消息分支必须带 images 并落盘
        Map<String, Object> replay = replayUserData(sid);
        assertEquals("/plan 帮我看看这个设计", replay.get("text"));
        assertEquals(1, imagesOf(replay).size(), "leading slash with image must not trigger command path");

        awaitIdle();

        List<String> lines = jsonlLines(sid);
        Map<String, Object> firstLine = JSON.readValue(lines.get(0), new TypeReference<>() {});
        assertEquals("user", firstLine.get("role"));
        assertEquals("/plan 帮我看看这个设计", firstLine.get("content"));
        assertEquals(1, SessionManager.loadSession(workDir.toString(), sid).get(0).images().size());
    }

    @Test
    void textOnlyMessageContractIsUnchanged() throws Exception {
        startAgentServer();
        String sid = createSession();

        HttpResponse<String> resp = postMessage(Map.of("content", "hello"));
        assertEquals(202, resp.statusCode(), resp.body());

        Map<String, Object> replay = replayUserData(sid);
        assertEquals("hello", replay.get("text"));
        assertFalse(replay.containsKey("images"), "text-only replay_user frame must omit images key");

        awaitIdle();
        String raw = Files.readString(sessionFile(sid)).trim();
        assertFalse(raw.contains("\"images\""), "text-only JSONL record must not write images key");
        assertEquals("hello", sessionItem(sid).get("title"));
    }

    // ── 校验错误 ─────────────────────────────────────────────────────

    @Test
    void validationRejectsMissingContentEmptyImagesAndInvalidPayloads() throws Exception {
        startAgentServer();
        String sid = createSession();

        assertError(postMessage(Map.of("content", "   ")), "content_required");
        assertError(postMessage(Map.of()), "content_required");
        assertError(postMessage(Map.of("images", List.of())), "content_required");

        // images 必须是数组
        assertError(postMessage(Map.of("content", "x", "images", "not-an-array")), "image_invalid");

        // 非法 media_type / 空 data / 非法 base64 / 带 data: 前缀
        assertError(postMessage(Map.of("content", "x",
                "images", List.of(image("image/bmp", PNG_B64)))), "image_invalid");
        assertError(postMessage(Map.of("content", "x",
                "images", List.of(image("image/png", "")))), "image_invalid");
        assertError(postMessage(Map.of("content", "x",
                "images", List.of(image("image/png", "not base64!!")))), "image_invalid");
        assertError(postMessage(Map.of("content", "x",
                "images", List.of(image("image/png", "data:image/png;base64," + PNG_B64)))), "image_invalid");
        // 图片项缺字段 / 非对象
        Map<String, Object> missingData = new LinkedHashMap<>();
        missingData.put("media_type", "image/png");
        assertError(postMessage(Map.of("content", "x", "images", List.of(missingData))), "image_invalid");
        assertError(postMessage(Map.of("content", "x", "images", List.of("nope"))), "image_invalid");

        // 超过 4 张
        assertError(postMessage(Map.of("content", "x", "images", List.of(
                image("image/png", PNG_B64), image("image/png", PNG_B64),
                image("image/png", PNG_B64), image("image/png", PNG_B64),
                image("image/png", PNG_B64)))), "too_many_images");

        // 恰好 4 张允许
        HttpResponse<String> four = postMessage(Map.of("images", List.of(
                image("image/png", PNG_B64), image("image/jpeg", PNG_B64),
                image("image/webp", WEBP_B64), image("image/gif", PNG_B64))));
        assertEquals(202, four.statusCode(), four.body());
        assertEquals(4, imagesOf(replayUserData(sid)).size());
        awaitIdle();

        // 校验失败的请求不能落盘、不能触发回合
        long userRecords = jsonlLines(sid).stream()
                .filter(l -> l.contains("\"role\":\"user\"")).count();
        assertEquals(1, userRecords, "rejected requests must not persist user records");
    }

    @Test
    void imageOverFiveMebibytesIsRejectedAsTooLarge() throws Exception {
        startAgentServer();
        String sid = createSession();

        // 5 MiB + 1 字节 → 解码后超限
        byte[] tooBig = new byte[(int) ImageBlock.MAX_BYTES + 1];
        String bigB64 = Base64.getEncoder().encodeToString(tooBig);
        HttpResponse<String> resp = postMessage(Map.of("content", "x",
                "images", List.of(image("image/png", bigB64))));
        assertError(resp, "image_too_large");

        // 恰好 5 MiB 允许进入回合（之后仍可正常发送/落盘；agent 回合因不可达 provider 结束）
        byte[] atLimit = new byte[(int) ImageBlock.MAX_BYTES];
        String limitB64 = Base64.getEncoder().encodeToString(atLimit);
        HttpResponse<String> ok = postMessage(Map.of("images", List.of(image("image/png", limitB64))));
        assertEquals(202, ok.statusCode(), ok.body());
        replayUserData(sid); // 等回合真正开始并发布 replay_user，避免 awaitIdle 抢跑
        awaitIdle();
        assertEquals(1, SessionManager.loadSession(workDir.toString(), sid).get(0).images().size());
    }

    // ── 重启后的历史回放 ─────────────────────────────────────────────

    @Test
    void replayAfterRestartIncludesImagesAndRecordAnchor() throws Exception {
        startAgentServer();
        String sid = createSession();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "重启前发的图");
        body.put("images", List.of(image("image/png", PNG_B64), image("image/webp", WEBP_B64)));
        assertEquals(202, postMessage(body).statusCode());
        replayUserData(sid);
        awaitIdle();

        // 模拟重启：新 RemoteServer 实例 + 同一磁盘目录（字节流不共享任何内存缓冲）
        app.stop();
        app = null;
        startAgentServer();
        HttpResponse<String> activate = request("POST", "/sessions/" + sid + "/activate", "{}");
        assertEquals(200, activate.statusCode(), activate.body());

        Map<String, Object> replay = replayUserData(sid);
        assertEquals("重启前发的图", replay.get("text"));
        assertEquals(2, imagesOf(replay).size(), "restart replay must carry images");
        assertEquals(PNG_B64, imagesOf(replay).get(0).get("data"));
        assertEquals(WEBP_B64, imagesOf(replay).get(1).get("data"));
        assertEquals(0, ((Number) replay.get("record")).intValue(),
                "disk replay_user frame anchors to the record index");
    }

    private static void assertError(HttpResponse<String> resp, String expectedCode) throws Exception {
        assertEquals(400, resp.statusCode(), resp.body());
        Map<String, Object> error = JSON.readValue(resp.body(), new TypeReference<>() {});
        assertEquals(expectedCode, error.get("error"), resp.body());
    }
}
