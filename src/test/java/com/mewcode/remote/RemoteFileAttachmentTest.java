package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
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
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * 通用文件附件端到端（HTTP 层）测试：{@code POST /attachments} 任意文件上传契约、
 * {@code POST /messages} 的混合图片/文件引用、上限校验、落盘只存引用、实时与重启后的
 * {@code replay_user} 帧（{@code {text, images?, files?, record}}）、以及 edit/regenerate
 * 对文件附件的保留。
 */
class RemoteFileAttachmentTest {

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
                .timeout(Duration.ofSeconds(60))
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

    private static String b64(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    private static Map<String, Object> uploadBody(String mediaType, String data, String name) {
        Map<String, Object> m = new LinkedHashMap<>();
        if (mediaType != null) m.put("media_type", mediaType);
        m.put("data", data);
        if (name != null) m.put("name", name);
        return m;
    }

    private HttpResponse<String> upload(String mediaType, String data, String name) throws Exception {
        return request("POST", "/attachments", JSON.writeValueAsString(uploadBody(mediaType, data, name)));
    }

    private Map<String, Object> uploadOk(String mediaType, String data, String name) throws Exception {
        HttpResponse<String> r = upload(mediaType, data, name);
        assertEquals(200, r.statusCode(), r.body());
        return json(r);
    }

    private static Map<String, Object> ref(String id) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", id);
        return m;
    }

    private static Map<String, Object> image(String mediaType, String data) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("media_type", mediaType);
        m.put("data", data);
        return m;
    }

    private Path attachmentsDir() {
        return workDir.resolve(".mewcode").resolve("attachments");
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
    private Map<String, Object> waitReplayFrame(String sessionId, int record) throws Exception {
        for (int i = 0; i < 400; i++) {
            for (Map<String, Object> e : sessionEvents(sessionId)) {
                if ("replay_user".equals(e.get("type"))) {
                    Map<String, Object> data = (Map<String, Object>) e.get("data");
                    if (data.get("record") instanceof Number n && n.intValue() == record) {
                        return data;
                    }
                }
            }
            Thread.sleep(25);
        }
        fail("replay_user frame for record " + record + " not observed for session " + sessionId);
        return null;
    }

    private boolean isStreaming() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("streaming");
        f.setAccessible(true);
        return f.getBoolean(server);
    }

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

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> filesOf(Map<String, Object> frame) {
        return (List<Map<String, Object>>) frame.get("files");
    }

    /** 用磁盘上的会话记录跑确定的回放（不经 SSE 缓冲），返回 record → replay_user data。 */
    private Map<Integer, Map<String, Object>> replayUserFrames(String sid) throws Exception {
        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir.toString(), sid);
        Map<Integer, Map<String, Object>> out = new LinkedHashMap<>();
        RemoteServer.replayFrames(loaded, List.<FileHistory.Snapshot>of(),
                List.<SessionManager.FileChangeRecord>of(), (type, data) -> {
                    if ("replay_user".equals(type) && data.get("record") instanceof Number n) {
                        out.put(n.intValue(), data);
                    }
                }, workDir.toString());
        return out;
    }

    private static void assertError(HttpResponse<String> resp, int status, String expectedCode) throws Exception {
        assertEquals(status, resp.statusCode(), resp.body());
        Map<String, Object> error = JSON.readValue(resp.body(), new TypeReference<>() {});
        assertEquals(expectedCode, error.get("error"), resp.body());
    }

    // ── POST /attachments：通用文件上传 ───────────────────────────────

    @Test
    void uploadGenericFileStoresContentAddressedFileAndSidecar() throws Exception {
        startAgentServer();
        byte[] bytes = "PDF-CONTENT-123".getBytes(StandardCharsets.UTF_8);
        String data = Base64.getEncoder().encodeToString(bytes);

        HttpResponse<String> resp = upload("application/pdf", data, "报告.pdf");
        assertEquals(200, resp.statusCode(), resp.body());
        Map<String, Object> meta = json(resp);
        String id = (String) meta.get("id");
        assertNotNull(id);
        assertEquals(64, id.length(), "id must be sha256 hex: " + id);
        assertEquals("application/pdf", meta.get("media_type"));
        assertEquals((long) bytes.length, ((Number) meta.get("size")).longValue());
        assertEquals("报告.pdf", meta.get("name"));
        assertFalse(meta.containsKey("file"), "wire shape must stay {id, media_type, size, name?}");

        Path stored = attachmentsDir().resolve(id + ".pdf");
        assertTrue(Files.exists(stored), "stored file must use original extension: " + stored);
        assertArrayEquals(bytes, Files.readAllBytes(stored));

        JsonNode sidecar = JSON.readTree(Files.readString(attachmentsDir().resolve(id + ".json")));
        assertEquals(id + ".pdf", sidecar.path("file").asText());
        assertEquals("application/pdf", sidecar.path("media_type").asText());
        assertEquals("报告.pdf", sidecar.path("name").asText());

        HttpResponse<String> get = request("GET", "/attachments/" + id, null);
        assertEquals(200, get.statusCode(), get.body());
        Map<String, Object> loaded = json(get);
        assertEquals(id, loaded.get("id"));
        assertEquals("application/pdf", loaded.get("media_type"));
        assertEquals("报告.pdf", loaded.get("name"));
        assertEquals((long) bytes.length, ((Number) loaded.get("size")).longValue());
        assertArrayEquals(bytes, Base64.getDecoder().decode((String) loaded.get("data")));
        assertFalse(loaded.containsKey("file"));

        assertError(request("GET", "/attachments/" + "0".repeat(64), null), 404, "attachment_not_found");
        assertError(request("GET", "/attachments/not-an-id", null), 404, "attachment_not_found");
    }

    @Test
    void missingOrMalformedMediaTypeNormalizesToOctetStream() throws Exception {
        startAgentServer();

        // media_type 缺失 → application/octet-stream，扩展名取原始文件名后缀
        HttpResponse<String> noType = upload(null, b64("plain text"), "notes.txt");
        assertEquals(200, noType.statusCode(), noType.body());
        Map<String, Object> notes = json(noType);
        assertEquals("application/octet-stream", notes.get("media_type"));
        String notesId = (String) notes.get("id");
        assertTrue(Files.exists(attachmentsDir().resolve(notesId + ".txt")), "suffix txt from original name");
        JsonNode notesSidecar = JSON.readTree(Files.readString(attachmentsDir().resolve(notesId + ".json")));
        assertEquals(notesId + ".txt", notesSidecar.path("file").asText());
        assertEquals("application/octet-stream", notesSidecar.path("media_type").asText());

        // 非法 media_type 不报错 → octet-stream，后缀取最后一个匹配段
        HttpResponse<String> badType = upload("not a mime", b64("tar bytes"), "archive.tar.gz");
        assertEquals(200, badType.statusCode(), badType.body());
        Map<String, Object> archive = json(badType);
        assertEquals("application/octet-stream", archive.get("media_type"));
        String archiveId = (String) archive.get("id");
        assertTrue(Files.exists(attachmentsDir().resolve(archiveId + ".gz")), "suffix gz from archive.tar.gz");

        // 无 media_type 且无 name → 扩展名回退 bin
        Map<String, Object> noNameBody = new LinkedHashMap<>();
        noNameBody.put("data", b64("raw"));
        HttpResponse<String> rawResp = request("POST", "/attachments", JSON.writeValueAsString(noNameBody));
        assertEquals(200, rawResp.statusCode(), rawResp.body());
        Map<String, Object> raw = json(rawResp);
        assertEquals("application/octet-stream", raw.get("media_type"));
        assertFalse(raw.containsKey("name"), "name omitted when not supplied and not stored");
        String rawId = (String) raw.get("id");
        assertTrue(Files.exists(attachmentsDir().resolve(rawId + ".bin")), "fallback ext must be bin");
    }

    @Test
    void uploadErrorsFollowAttachmentAndImageContracts() throws Exception {
        startAgentServer();

        // 非图片：空/缺失/非法 base64、非字符串 data → invalid_attachment
        assertError(upload("text/plain", "", "a.txt"), 400, "invalid_attachment");
        assertError(request("POST", "/attachments", JSON.writeValueAsString(Map.of("media_type", "text/plain"))),
                400, "invalid_attachment");
        assertError(upload("text/plain", "not base64!!", "a.txt"), 400, "invalid_attachment");
        Map<String, Object> numericData = new LinkedHashMap<>();
        numericData.put("media_type", "text/plain");
        numericData.put("data", 123);
        assertError(request("POST", "/attachments", JSON.writeValueAsString(numericData)),
                400, "invalid_attachment");
        assertError(request("POST", "/attachments", "not-json"), 400, "invalid_attachment");

        // 图片契约保持：空 data → invalid_image；>5 MiB → image_too_large
        assertError(upload("image/png", "", "a.png"), 400, "invalid_image");
        byte[] bigImage = new byte[(int) ImageBlock.MAX_BYTES + 1];
        assertError(upload("image/png", Base64.getEncoder().encodeToString(bigImage), "big.png"),
                400, "image_too_large");

        // 文件 >20 MiB → attachment_too_large（20 MiB + 1 字节）
        byte[] bigFile = new byte[(int) AttachmentStore.MAX_FILE_BYTES + 1];
        assertError(upload("text/plain", Base64.getEncoder().encodeToString(bigFile), "big.txt"),
                400, "attachment_too_large");

        // 失败的上传不落盘
        if (Files.exists(attachmentsDir())) {
            try (var files = Files.list(attachmentsDir())) {
                assertEquals(0, files.count(), "failed uploads must not leave files behind");
            }
        }
    }

    // ── POST /messages：文件消息与混合消息 ───────────────────────────

    @Test
    void fileOnlyMessageIsAcceptedPersistedReplayedAndSurvivesRestart() throws Exception {
        startAgentServer();
        String sid = createSession();
        String pdfText = "PDF-CONTENT-UNIQUE-123";
        String txtText = "TXT-CONTENT-UNIQUE-456";
        Map<String, Object> pdf = uploadOk("application/pdf", b64(pdfText), "报告.pdf");
        Map<String, Object> txt = uploadOk("text/plain", b64(txtText), "notes.txt");
        String pdfId = (String) pdf.get("id");
        String txtId = (String) txt.get("id");

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("attachments", List.of(ref(pdfId), ref(txtId)));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());

        Map<String, Object> replay = waitReplayFrame(sid, 0);
        assertEquals("", replay.get("text"), "file-only message must have empty text");
        assertFalse(replay.containsKey("images"), "file-only replay frame must omit images key");
        List<Map<String, Object>> files = filesOf(replay);
        assertNotNull(files, "replay_user frame must carry files");
        assertEquals(2, files.size());
        assertEquals(pdfId, files.get(0).get("id"));
        assertEquals("报告.pdf", files.get(0).get("name"));
        assertEquals("application/pdf", files.get(0).get("media_type"));
        assertEquals((long) txtText.length(), ((Number) files.get(0).get("size")).longValue());
        assertEquals(txtId, files.get(1).get("id"));
        assertEquals("notes.txt", files.get(1).get("name"));
        assertEquals("text/plain", files.get(1).get("media_type"));
        assertFalse(files.get(0).containsKey("path"), "replay frame must not leak absolute paths");
        assertEquals(0, ((Number) replay.get("record")).intValue());

        awaitIdle();

        // JSONL：只存附件引用，不内联 base64
        String raw = Files.readString(sessionFile(sid));
        assertFalse(raw.contains(b64(pdfText)), "file bytes must not be inlined: " + raw);
        assertFalse(raw.contains(b64(txtText)), "file bytes must not be inlined: " + raw);
        Map<String, Object> firstLine = JSON.readValue(jsonlLines(sid).get(0), new TypeReference<>() {});
        assertEquals("user", firstLine.get("role"));
        assertEquals("", firstLine.get("content"));
        assertFalse(firstLine.containsKey("images"), "file-only JSONL record must not write images");
        List<?> savedAttachments = (List<?>) firstLine.get("attachments");
        assertNotNull(savedAttachments);
        assertEquals(2, savedAttachments.size());
        assertEquals("文件消息", sessionItem(sid).get("title"));

        // 重建内存对话：文件物化为绝对路径
        ConversationManager conv = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir.toString(), sid), workDir.toString());
        Message user = conv.getMessages().get(0);
        assertEquals(2, user.getFiles().size());
        Path expectedPdf = attachmentsDir().resolve(pdfId + ".pdf").toAbsolutePath().normalize();
        assertEquals(expectedPdf.toString(), user.getFiles().get(0).path());
        assertTrue(Files.exists(Path.of(user.getFiles().get(0).path())));
        assertTrue(user.modelContent().startsWith("[用户附加的文件"), user.modelContent());
        assertTrue(user.modelContent().contains("- 报告.pdf（application/pdf，"), user.modelContent());
        assertTrue(user.modelContent().contains(expectedPdf.toString()), user.modelContent());
        assertEquals("", user.getContent(), "UI content stays empty; model content carries file block");

        // 模拟重启：新 RemoteServer + 同一磁盘目录
        app.stop();
        app = null;
        startAgentServer();
        HttpResponse<String> activate = request("POST", "/sessions/" + sid + "/activate", "{}");
        assertEquals(200, activate.statusCode(), activate.body());
        Map<String, Object> diskReplay = waitReplayFrame(sid, 0);
        assertEquals("", diskReplay.get("text"));
        assertFalse(diskReplay.containsKey("images"));
        List<Map<String, Object>> diskFiles = filesOf(diskReplay);
        assertNotNull(diskFiles, "restart replay must carry files");
        assertEquals(2, diskFiles.size());
        assertEquals(pdfId, diskFiles.get(0).get("id"));
        assertEquals("报告.pdf", diskFiles.get(0).get("name"));
        assertEquals("application/pdf", diskFiles.get(0).get("media_type"));
        assertEquals(txtId, diskFiles.get(1).get("id"));
        assertEquals("notes.txt", diskFiles.get(1).get("name"));
    }

    @Test
    void mixedImageAndFileMessageSplitsImagesAndFilesInReplayAndRebuild() throws Exception {
        startAgentServer();
        String sid = createSession();
        String pdfText = "MIXED-PDF-CONTENT";
        Map<String, Object> pdf = uploadOk("application/pdf", b64(pdfText), "报告.pdf");
        // 图片作为附件上传：字节不能出现在 JSONL 里（与内联图片区分）
        Map<String, Object> webp = uploadOk("image/webp", WEBP_B64, "pic.webp");

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "图文混合");
        body.put("images", List.of(image("image/png", PNG_B64)));
        body.put("attachments", List.of(ref((String) pdf.get("id")), ref((String) webp.get("id"))));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());

        Map<String, Object> replay = waitReplayFrame(sid, 0);
        assertEquals("图文混合", replay.get("text"));
        List<Map<String, Object>> images = imagesOf(replay);
        assertNotNull(images);
        assertEquals(2, images.size(), "inline image first, then attachment image");
        assertEquals("image/png", images.get(0).get("media_type"));
        assertEquals(PNG_B64, images.get(0).get("data"));
        assertEquals("image/webp", images.get(1).get("media_type"));
        assertEquals(WEBP_B64, images.get(1).get("data"));
        List<Map<String, Object>> files = filesOf(replay);
        assertNotNull(files, "mixed frame must carry files");
        assertEquals(1, files.size(), "image attachment must not appear in files");
        assertEquals("报告.pdf", files.get(0).get("name"));
        assertEquals("application/pdf", files.get(0).get("media_type"));
        assertEquals(0, ((Number) replay.get("record")).intValue());

        awaitIdle();

        // JSONL：images 只含内联图片；图片附件仅在 attachments 中；附件图片字节不内联
        String raw = Files.readString(sessionFile(sid));
        assertTrue(raw.contains(PNG_B64), "inline image bytes are persisted in images");
        assertFalse(raw.contains(WEBP_B64), "attachment image bytes must not be inlined: " + raw);
        assertFalse(raw.contains(b64(pdfText)), "file bytes must not be inlined: " + raw);
        Map<String, Object> firstLine = JSON.readValue(jsonlLines(sid).get(0), new TypeReference<>() {});
        List<?> inlineImages = (List<?>) firstLine.get("images");
        assertNotNull(inlineImages);
        assertEquals(1, inlineImages.size(), "only inline image in images field");
        List<?> savedAttachments = (List<?>) firstLine.get("attachments");
        assertNotNull(savedAttachments);
        assertEquals(2, savedAttachments.size());

        ConversationManager conv = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir.toString(), sid), workDir.toString());
        Message user = conv.getMessages().get(0);
        assertEquals(2, user.getImages().size());
        assertEquals(PNG_B64, user.getImages().get(0).data());
        assertEquals(WEBP_B64, user.getImages().get(1).data());
        assertEquals(1, user.getFiles().size());
        assertEquals("报告.pdf", user.getFiles().get(0).name());
    }

    @Test
    void slashTextWithFileAttachmentIsTreatedAsNormalMessageNotCommand() throws Exception {
        startAgentServer();
        String sid = createSession();
        Map<String, Object> txt = uploadOk("text/plain", b64("slash file"), "notes.txt");
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "/plan 看看这个文件");
        body.put("attachments", List.of(ref((String) txt.get("id"))));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());

        Map<String, Object> replay = waitReplayFrame(sid, 0);
        assertEquals("/plan 看看这个文件", replay.get("text"));
        assertEquals(1, filesOf(replay).size(), "leading slash with file must not trigger command path");
        awaitIdle();

        Map<String, Object> firstLine = JSON.readValue(jsonlLines(sid).get(0), new TypeReference<>() {});
        assertEquals("user", firstLine.get("role"));
        assertEquals("/plan 看看这个文件", firstLine.get("content"));
        assertEquals(1, SessionManager.loadSession(workDir.toString(), sid).get(0).attachments().size());
    }

    // ── 上限与错误码 ─────────────────────────────────────────────────

    @Test
    void limitsSeparateImageAndFileAttachmentsAndRejectMissingIds() throws Exception {
        startAgentServer();
        String sid = createSession();
        List<String> fileIds = new ArrayList<>();
        for (int i = 0; i < 9; i++) {
            fileIds.add((String) uploadOk("text/plain", b64("file-content-" + i), "f" + i + ".txt").get("id"));
        }
        String imageId = (String) uploadOk("image/webp", WEBP_B64, "pic.webp").get("id");
        List<Map<String, Object>> nineFiles = fileIds.stream().map(RemoteFileAttachmentTest::ref).toList();

        // 9 个文件类附件 > 8 → too_many_attachments
        assertError(postMessage(Map.of("content", "x", "attachments", nineFiles)), 400, "too_many_attachments");

        // 5 个图片类附件 > 4 → too_many_images
        List<Map<String, Object>> fiveImages = List.of(ref(imageId), ref(imageId), ref(imageId),
                ref(imageId), ref(imageId));
        assertError(postMessage(Map.of("content", "x", "attachments", fiveImages)), 400, "too_many_images");

        // 4 张内联图片 + 1 个图片类附件 = 5 > 4 → too_many_images
        List<Map<String, Object>> fourInline = List.of(image("image/png", PNG_B64), image("image/png", PNG_B64),
                image("image/png", PNG_B64), image("image/png", PNG_B64));
        assertError(postMessage(Map.of("content", "x", "images", fourInline,
                "attachments", List.of(ref(imageId)))), 400, "too_many_images");

        // 总引用数 > 12（8 文件 + 5 图片引用 = 13）→ too_many_attachments
        List<Map<String, Object>> thirteen = new ArrayList<>(nineFiles.subList(0, 8));
        thirteen.addAll(fiveImages);
        assertError(postMessage(Map.of("content", "x", "attachments", thirteen)), 400, "too_many_attachments");

        // 缺失附件 → 404 attachment_not_found
        assertError(postMessage(Map.of("content", "x", "attachments", List.of(ref("0".repeat(64))))),
                404, "attachment_not_found");

        // 文本、图片、附件全空 → content_required
        assertError(postMessage(Map.of("attachments", List.of())), 400, "content_required");
        assertError(postMessage(Map.of("content", "   ")), 400, "content_required");

        // 恰好 8 个文件类附件允许（空文本）
        List<Map<String, Object>> eightFiles = nineFiles.subList(0, 8);
        int record = SessionManager.recordCount(workDir.toString(), sid);
        HttpResponse<String> ok = postMessage(Map.of("attachments", eightFiles));
        assertEquals(202, ok.statusCode(), ok.body());
        Map<String, Object> replay = waitReplayFrame(sid, record);
        assertEquals(8, filesOf(replay).size());
        assertFalse(replay.containsKey("images"));
        awaitIdle();

        // 8 文件 + 4 内联图片 = 12 个引用（图片 4、文件 8）→ 恰好到上限，允许
        int record2 = SessionManager.recordCount(workDir.toString(), sid);
        Map<String, Object> boundary = new LinkedHashMap<>();
        boundary.put("content", "边界");
        boundary.put("images", fourInline);
        boundary.put("attachments", eightFiles);
        HttpResponse<String> ok2 = postMessage(boundary);
        assertEquals(202, ok2.statusCode(), ok2.body());
        Map<String, Object> replay2 = waitReplayFrame(sid, record2);
        assertEquals(4, imagesOf(replay2).size());
        assertEquals(8, filesOf(replay2).size());
        awaitIdle();

        // 被拒绝的请求不落盘：只有两条被接受的用户记录
        long userRecords = jsonlLines(sid).stream()
                .filter(l -> l.contains("\"role\":\"user\"")).count();
        assertEquals(2, userRecords, "rejected requests must not persist user records");
    }

    // ── edit / regenerate 保留附件 ───────────────────────────────────

    @Test
    void editAndRegeneratePreserveFileAttachmentsAndImageAttachmentSplit() throws Exception {
        startAgentServer();
        String sid = createSession();
        String pdfText = "EDIT-PDF-CONTENT";
        Map<String, Object> pdf = uploadOk("application/pdf", b64(pdfText), "报告.pdf");
        String pdfId = (String) pdf.get("id");
        Map<String, Object> webp = uploadOk("image/webp", WEBP_B64, "pic.webp");
        String webpId = (String) webp.get("id");

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("content", "原始");
        body.put("attachments", List.of(ref(pdfId), ref(webpId)));
        HttpResponse<String> resp = postMessage(body);
        assertEquals(202, resp.statusCode(), resp.body());
        Map<String, Object> firstReplay = waitReplayFrame(sid, 0);
        assertEquals(1, imagesOf(firstReplay).size());
        assertEquals(WEBP_B64, imagesOf(firstReplay).get(0).get("data"));
        assertEquals(1, filesOf(firstReplay).size());
        assertEquals("报告.pdf", filesOf(firstReplay).get(0).get("name"));
        awaitIdle();

        // regenerate：沿用原正文与附件引用
        HttpResponse<String> regen = request("POST", "/sessions/" + sid + "/messages/0/regenerate", null);
        assertEquals(202, regen.statusCode(), regen.body());
        awaitIdle();
        SessionManager.SessionMessage user0 = SessionManager.loadSession(workDir.toString(), sid).get(0);
        assertEquals("原始", user0.content());
        assertTrue(user0.images().isEmpty());
        assertEquals(2, user0.attachments().size());
        assertFalse(Files.readString(sessionFile(sid)).contains(WEBP_B64),
                "attachment image bytes must stay out of JSONL after regenerate");
        Map<Integer, Map<String, Object>> frames = replayUserFrames(sid);
        assertEquals("原始", frames.get(0).get("text"));
        assertEquals(1, frames.get(0).containsKey("images") ? imagesOf(frames.get(0)).size() : 0);
        assertEquals(1, filesOf(frames.get(0)).size());
        assertFalse(Files.readString(sessionFile(sid)).contains(b64(pdfText)));

        // edit 只改正文：文件与图片附件引用都保留
        HttpResponse<String> edit1 = request("POST", "/sessions/" + sid + "/messages/0/edit",
                JSON.writeValueAsString(Map.of("content", "改过")));
        assertEquals(202, edit1.statusCode(), edit1.body());
        awaitIdle();
        user0 = SessionManager.loadSession(workDir.toString(), sid).get(0);
        assertEquals("改过", user0.content());
        assertTrue(user0.images().isEmpty());
        assertEquals(2, user0.attachments().size());
        frames = replayUserFrames(sid);
        assertEquals("改过", frames.get(0).get("text"));
        assertEquals(WEBP_B64, imagesOf(frames.get(0)).get(0).get("data"));
        assertEquals(1, filesOf(frames.get(0)).size());

        // edit 显式替换 images：内联图片生效，图片类附件被替换掉，但文件类附件保留
        Map<String, Object> editBody = new LinkedHashMap<>();
        editBody.put("content", "改过图");
        editBody.put("images", List.of(image("image/png", PNG_B64)));
        HttpResponse<String> edit2 = request("POST", "/sessions/" + sid + "/messages/0/edit",
                JSON.writeValueAsString(editBody));
        assertEquals(202, edit2.statusCode(), edit2.body());
        awaitIdle();
        user0 = SessionManager.loadSession(workDir.toString(), sid).get(0);
        assertEquals("改过图", user0.content());
        assertEquals(1, user0.images().size());
        assertEquals(PNG_B64, user0.images().get(0).data());
        assertEquals(1, user0.attachments().size(), "only the file attachment survives image replacement");
        assertEquals("application/pdf", user0.attachments().get(0).mediaType());
        frames = replayUserFrames(sid);
        assertEquals(1, imagesOf(frames.get(0)).size());
        assertEquals(PNG_B64, imagesOf(frames.get(0)).get(0).get("data"));
        assertEquals(1, filesOf(frames.get(0)).size());
        assertEquals("报告.pdf", filesOf(frames.get(0)).get(0).get("name"));

        // edit 显式清空 images（[]）：内联图片清空，文件类附件仍保留
        HttpResponse<String> edit3 = request("POST", "/sessions/" + sid + "/messages/0/edit",
                JSON.writeValueAsString(Map.of("content", "只正文", "images", List.of())));
        assertEquals(202, edit3.statusCode(), edit3.body());
        awaitIdle();
        user0 = SessionManager.loadSession(workDir.toString(), sid).get(0);
        assertEquals("只正文", user0.content());
        assertTrue(user0.images().isEmpty());
        assertEquals(1, user0.attachments().size());
        assertEquals("application/pdf", user0.attachments().get(0).mediaType());
        frames = replayUserFrames(sid);
        assertEquals("只正文", frames.get(0).get("text"));
        assertFalse(frames.get(0).containsKey("images"), "no image refs left → images key omitted");
        assertEquals(1, filesOf(frames.get(0)).size());
        assertEquals(1, filesOf(frames.get(0)).size());
        assertFalse(Files.readString(sessionFile(sid)).contains(WEBP_B64));
    }
}
