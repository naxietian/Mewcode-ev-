package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.permission.PermissionMode;
import com.mewcode.session.AttachmentStore;
import com.mewcode.session.SessionManager;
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
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 附件治理 REST 契约测试（桌面端功能 9）：
 * <ul>
 *   <li>{@code POST /attachments/cleanup}（`?dryRun=true` 只统计、鉴权、{error} 形状、只删孤儿）；</li>
 *   <li>上传/发消息配额超限返回 413（{@code attachment_workspace_quota_exceeded} /
 *       {@code attachment_session_quota_exceeded}）且不落盘、无残余；去重不重复计费；</li>
 *   <li>{@code DELETE /sessions/{id}} 回收独享附件、保留共享附件；归档不删文件；</li>
 *   <li>配置热重载 {@code POST /config/reload} 更新 {@code attachments.*} 配额，
 *       非法值被拒绝且旧配额继续生效。</li>
 * </ul>
 */
class AttachmentGovernanceApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    private static final long DEFAULT_WORKSPACE = 500L * 1024 * 1024;
    private static final long DEFAULT_SESSION = 200L * 1024 * 1024;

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
        writeHomeConfig(yaml(""));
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

    private static String yaml(String extra) {
        return "providers:\n"
                + "  - name: 'Test'\n"
                + "    protocol: openai-compat\n"
                + "    base_url: 'http://127.0.0.1:9/v1'\n"
                + "    api_key: 'sk-test'\n"
                + "    model: 'test-model'\n"
                + "    context_window: 128000\n"
                + "    max_output_tokens: 1024\n"
                + "permission_mode: default\n"
                + extra;
    }

    private Path homeConfigFile() {
        return homeDir.resolve(".mewcode").resolve("config.yaml");
    }

    private void writeHomeConfig(String content) throws Exception {
        Path file = homeConfigFile();
        Files.createDirectories(file.getParent());
        Files.writeString(file, content);
    }

    private void startBare(long maxWorkspaceBytes, long maxSessionBytes) {
        server = new RemoteServer(List.of(testProvider()), List.of(), List.of(),
                "127.0.0.1", false, false, null, PermissionMode.DEFAULT, true,
                maxWorkspaceBytes, maxSessionBytes);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    private void startWithAgent(long maxWorkspaceBytes, long maxSessionBytes) throws Exception {
        server = new RemoteServer(List.of(testProvider()), List.of(), List.of(),
                "127.0.0.1", false, false, null, PermissionMode.DEFAULT, true,
                maxWorkspaceBytes, maxSessionBytes);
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

    private HttpResponse<String> requestNoAuth(String method, String path, String body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20));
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

    private static String b64(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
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

    private String uploadOk(String mediaType, String data, String name) throws Exception {
        HttpResponse<String> r = upload(mediaType, data, name);
        assertEquals(200, r.statusCode(), r.body());
        return (String) json(r).get("id");
    }

    private static Map<String, Object> ref(String id) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", id);
        return m;
    }

    private static List<SessionManager.AttachmentRef> refs(String... ids) {
        List<SessionManager.AttachmentRef> out = new ArrayList<>();
        for (String id : ids) {
            out.add(new SessionManager.AttachmentRef(id, "text/plain", 0, null));
        }
        return out;
    }

    private Path attachmentsDir() {
        return workDir.resolve(".mewcode").resolve("attachments");
    }

    private List<String> attachmentEntries() throws Exception {
        if (!Files.isDirectory(attachmentsDir())) return List.of();
        try (Stream<Path> files = Files.list(attachmentsDir())) {
            return files.map(p -> p.getFileName().toString()).sorted().toList();
        }
    }

    private Map<String, Object> reload() throws Exception {
        HttpResponse<String> r = request("POST", "/config/reload", null);
        assertEquals(200, r.statusCode(), r.body());
        return json(r);
    }

    private void awaitIdle() throws Exception {
        long deadline = System.currentTimeMillis() + 20_000;
        while (Boolean.TRUE.equals(field(server, "streaming"))) {
            if (System.currentTimeMillis() > deadline) throw new AssertionError("turn did not finish in time");
            Thread.sleep(20);
        }
    }

    // ── 孤儿清理：鉴权、dryRun、只删孤儿 ────────────────────────────────

    @Test
    void cleanupEndpointRequiresAuthAndUsesErrorShape() throws Exception {
        startBare(DEFAULT_WORKSPACE, DEFAULT_SESSION);

        // 无令牌 / 错误令牌 → 401（全局 before 鉴权）
        assertEquals(401, requestNoAuth("POST", "/attachments/cleanup", null).statusCode());
        HttpRequest wrong = HttpRequest.newBuilder(URI.create(baseUrl + "/attachments/cleanup"))
                .header("Authorization", "Bearer wrong-token")
                .POST(HttpRequest.BodyPublishers.noBody()).build();
        assertEquals(401, HTTP.send(wrong, HttpResponse.BodyHandlers.ofString()).statusCode());
        // 未认证请求不改变磁盘状态
        assertEquals(List.of(), attachmentEntries());
    }

    @Test
    void cleanupEndpointDryRunThenDeletesOnlyOrphansAndKeepsReferencedShared() throws Exception {
        startBare(DEFAULT_WORKSPACE, DEFAULT_SESSION);
        String keepData = "keep-me-content";
        String sharedData = "shared-content";
        String orphanBData = "orphan-b-content";
        String orphanCData = "orphan-c-content-xx";
        String keepId = uploadOk("text/plain", b64(keepData), "keep.txt");
        String sharedId = uploadOk("text/plain", b64(sharedData), "shared.txt");
        String orphanBId = uploadOk("text/plain", b64(orphanBData), "ob.txt");
        String orphanCId = uploadOk("text/plain", b64(orphanCData), "oc.txt");
        assertEquals(4, attachmentEntries().size() / 2, "每个附件应有数据文件 + .json 元数据");

        // 两个会话：s1 引用 keep + shared；s2 也引用 shared（共享附件）
        String s1 = SessionManager.newId();
        String s2 = SessionManager.newId();
        SessionManager.saveMessage(workDir.toString(), s1, "user", "会话一", List.of(),
                refs(keepId, sharedId));
        SessionManager.saveMessage(workDir.toString(), s2, "user", "会话二", List.of(),
                refs(sharedId));
        long orphanBytes = orphanBData.length() + orphanCData.length();

        // dryRun=true：只统计不删除
        HttpResponse<String> dryResp = request("POST", "/attachments/cleanup?dryRun=true", null);
        assertEquals(200, dryResp.statusCode(), dryResp.body());
        Map<String, Object> dry = json(dryResp);
        assertEquals(2, ((Number) dry.get("removed")).intValue());
        assertEquals(orphanBytes, ((Number) dry.get("removedBytes")).longValue());
        assertEquals(2, ((Number) dry.get("kept")).intValue());
        assertEquals(Boolean.TRUE, dry.get("dryRun"));
        assertEquals(8, attachmentEntries().size(), "dryRun 不得删除任何文件");
        assertEquals(200, request("GET", "/attachments/" + orphanBId, null).statusCode());

        // 真正清理：只删两个孤儿（数据 + .json），被引用与共享的保留
        HttpResponse<String> realResp = request("POST", "/attachments/cleanup", null);
        assertEquals(200, realResp.statusCode(), realResp.body());
        Map<String, Object> real = json(realResp);
        assertEquals(2, ((Number) real.get("removed")).intValue());
        assertEquals(orphanBytes, ((Number) real.get("removedBytes")).longValue());
        assertEquals(2, ((Number) real.get("kept")).intValue());
        assertEquals(Boolean.FALSE, real.get("dryRun"));
        assertFalse(Files.exists(attachmentsDir().resolve(orphanBId + ".txt")));
        assertFalse(Files.exists(attachmentsDir().resolve(orphanBId + ".json")));
        assertFalse(Files.exists(attachmentsDir().resolve(orphanCId + ".txt")));
        assertFalse(Files.exists(attachmentsDir().resolve(orphanCId + ".json")));
        assertTrue(Files.exists(attachmentsDir().resolve(keepId + ".txt")));
        assertTrue(Files.exists(attachmentsDir().resolve(keepId + ".json")));
        assertTrue(Files.exists(attachmentsDir().resolve(sharedId + ".txt")));
        assertTrue(Files.exists(attachmentsDir().resolve(sharedId + ".json")));
        // 已删孤儿 GET → 404 attachment_not_found；保留的仍可读
        HttpResponse<String> gone = request("GET", "/attachments/" + orphanBId, null);
        assertEquals(404, gone.statusCode());
        assertEquals("attachment_not_found", json(gone).get("error"));
        assertEquals(200, request("GET", "/attachments/" + keepId, null).statusCode());
        assertEquals(200, request("GET", "/attachments/" + sharedId, null).statusCode());

        // 幂等：再次清理没有孤儿
        Map<String, Object> again = json(request("POST", "/attachments/cleanup", null));
        assertEquals(0, ((Number) again.get("removed")).intValue());
        assertEquals(0L, ((Number) again.get("removedBytes")).longValue());
        assertEquals(2, ((Number) again.get("kept")).intValue());
    }

    // ── 配额：工作区上限 ────────────────────────────────────────────────

    @Test
    void workspaceQuotaRejectsWith413AndLeavesNoResidueAndDedupCostsZero() throws Exception {
        startBare(100, 1000);
        createSession();
        String firstData = b64("A".repeat(60));
        String firstId = uploadOk("text/plain", firstData, "a.txt");
        assertEquals(2, attachmentEntries().size());

        // 60 + 50 > 100：工作区超限 → 413，不落盘（无数据文件、无 .json、无临时文件）
        String rejectedData = b64("B".repeat(50));
        String rejectedId = sha256Hex(rejectedData);
        HttpResponse<String> rejected = upload("text/plain", rejectedData, "b.txt");
        assertEquals(413, rejected.statusCode(), rejected.body());
        assertEquals("attachment_workspace_quota_exceeded", json(rejected).get("error"));
        assertEquals(2, attachmentEntries().size(), "被拒绝的上传不得留下任何残余文件");
        assertFalse(Files.exists(attachmentsDir().resolve(rejectedId + ".txt")));
        assertFalse(Files.exists(attachmentsDir().resolve(rejectedId + ".json")));
        assertEquals(404, request("GET", "/attachments/" + rejectedId, null).statusCode());

        // 去重命中既有内容：增量 0，即使 60 + 60 > 100 也允许（返回同一 id）
        HttpResponse<String> dup = upload("text/plain", firstData, "a-again.txt");
        assertEquals(200, dup.statusCode(), dup.body());
        assertEquals(firstId, json(dup).get("id"));
        assertEquals(2, attachmentEntries().size());

        // 恰好到上限（60 + 40 = 100）允许；再传 1 字节超限
        String boundaryId = uploadOk("text/plain", b64("C".repeat(40)), "c.txt");
        assertEquals(4, attachmentEntries().size());
        assertEquals(200, request("GET", "/attachments/" + boundaryId, null).statusCode());
        String overData = b64("D");
        HttpResponse<String> over = upload("text/plain", overData, "d.txt");
        assertEquals(413, over.statusCode(), over.body());
        assertEquals("attachment_workspace_quota_exceeded", json(over).get("error"));
        assertEquals(4, attachmentEntries().size());
        assertFalse(Files.exists(attachmentsDir().resolve(sha256Hex(overData) + ".txt")));
    }

    // ── 配额：单会话上限（上传 + 发消息） ────────────────────────────────

    @Test
    void sessionQuotaRejectsUploadAndMessageWith413WithoutPersistingOrStreaming() throws Exception {
        startWithAgent(1000, 100);
        String sid = createSession();
        String aData = b64("A".repeat(60));
        String aId = uploadOk("text/plain", aData, "a.txt");
        String bData = b64("B".repeat(50));
        String bId = uploadOk("text/plain", bData, "b.txt");
        assertEquals(4, attachmentEntries().size(), "引用前两次上传都只受会话配额约束（各 60/50 ≤ 100）");

        // 把 a 记入当前会话引用（会话已用 = 60 字节）
        AttachmentStore store = new AttachmentStore(workDir);
        AttachmentStore.LoadedAttachment aLoaded = store.load(aId).orElseThrow();
        SessionManager.saveMessage(workDir.toString(), sid, "user", "引用 a", List.of(),
                List.of(new SessionManager.AttachmentRef(aId, "text/plain", aLoaded.bytes().length, "a.txt")));
        long recordsBefore = SessionManager.recordCount(workDir.toString(), sid);

        // 上传新内容 50 字节：60 + 50 = 110 > 100 → 413 session quota，不落盘
        String cData = b64("C".repeat(50));
        String cId = sha256Hex(cData);
        HttpResponse<String> cRejected = upload("text/plain", cData, "c.txt");
        assertEquals(413, cRejected.statusCode(), cRejected.body());
        assertEquals("attachment_session_quota_exceeded", json(cRejected).get("error"));
        assertFalse(Files.exists(attachmentsDir().resolve(cId + ".txt")));
        assertFalse(Files.exists(attachmentsDir().resolve(cId + ".json")));
        assertEquals(4, attachmentEntries().size());

        // 去重上传已引用的 a：会话增量 0 → 允许
        HttpResponse<String> dupA = upload("text/plain", aData, "a-dup.txt");
        assertEquals(200, dupA.statusCode(), dupA.body());
        assertEquals(aId, json(dupA).get("id"));

        // 恰好到会话上限：上传新内容 40 字节（60 + 40 = 100）→ 允许
        String dId = uploadOk("text/plain", b64("D".repeat(40)), "d.txt");
        assertEquals(6, attachmentEntries().size());

        // POST /messages 携带未引用的 b（50 字节）：60 + 50 > 100 → 413，不写日志、不进入流式
        HttpResponse<String> msgRejected = request("POST", "/messages",
                JSON.writeValueAsString(Map.of("content", "hi", "attachments", List.of(ref(bId)))));
        assertEquals(413, msgRejected.statusCode(), msgRejected.body());
        assertEquals("attachment_session_quota_exceeded", json(msgRejected).get("error"));
        assertEquals(recordsBefore, SessionManager.recordCount(workDir.toString(), sid),
                "被配额拒绝的消息不得写入会话日志");
        assertEquals(false, field(server, "streaming"), "被配额拒绝的消息不得进入流式回合");
        // 被拒绝的 b 仍是未引用附件（后续可由孤儿清理回收）
        assertTrue(Files.exists(attachmentsDir().resolve(bId + ".txt")));
        assertTrue(Files.exists(attachmentsDir().resolve(dId + ".txt")));
    }

    // ── 会话回收：DELETE /sessions/{id} 与归档 ──────────────────────────

    @Test
    void deleteSessionViaRestRecyclesExclusiveAttachmentsAndKeepsSharedThenArchiveKeepsFiles() throws Exception {
        startBare(DEFAULT_WORKSPACE, DEFAULT_SESSION);
        // 会话 s1：shared + exclusive1；会话 s2：shared + exclusive2；会话 s3（归档）：archivedOnly
        String sharedId = uploadOk("text/plain", b64("shared-between-sessions"), "shared.txt");
        String exclusive1Id = uploadOk("text/plain", b64("only-session-1"), "e1.txt");
        String exclusive2Id = uploadOk("text/plain", b64("only-session-2"), "e2.txt");
        String archivedId = uploadOk("text/plain", b64("archived-session-only"), "arch.txt");
        String s1 = SessionManager.newId();
        String s2 = SessionManager.newId();
        String s3 = SessionManager.newId();
        SessionManager.saveMessage(workDir.toString(), s1, "user", "s1", List.of(), refs(sharedId, exclusive1Id));
        SessionManager.saveMessage(workDir.toString(), s2, "user", "s2", List.of(), refs(sharedId, exclusive2Id));
        SessionManager.saveMessage(workDir.toString(), s3, "user", "s3", List.of(), refs(archivedId));

        // 归档 s3：只改元数据，不删附件
        HttpResponse<String> archived = request("PATCH", "/sessions/" + s3,
                JSON.writeValueAsString(Map.of("archived", true)));
        assertEquals(200, archived.statusCode(), archived.body());
        assertEquals(Boolean.TRUE, json(archived).get("archived"));
        assertTrue(Files.exists(attachmentsDir().resolve(archivedId + ".txt")), "归档不得删除附件");
        assertTrue(Files.exists(attachmentsDir().resolve(archivedId + ".json")));

        // 孤儿清理：s1/s2/s3 都还在，所有附件都被引用 → 全部保留
        Map<String, Object> cleanup = json(request("POST", "/attachments/cleanup", null));
        assertEquals(0, ((Number) cleanup.get("removed")).intValue());
        assertEquals(4, ((Number) cleanup.get("kept")).intValue());

        // 删除 s1（非当前会话）：exclusive1 回收；shared 仍被 s2 引用 → 保留；exclusive2/s3 的保留
        HttpResponse<String> del1 = request("DELETE", "/sessions/" + s1, null);
        assertEquals(200, del1.statusCode(), del1.body());
        assertEquals(Boolean.TRUE, json(del1).get("deleted"));
        assertFalse(Files.exists(attachmentsDir().resolve(exclusive1Id + ".txt")), "s1 独享附件应回收");
        assertFalse(Files.exists(attachmentsDir().resolve(exclusive1Id + ".json")));
        assertTrue(Files.exists(attachmentsDir().resolve(sharedId + ".txt")), "共享附件保留");
        assertTrue(Files.exists(attachmentsDir().resolve(sharedId + ".json")));
        assertTrue(Files.exists(attachmentsDir().resolve(exclusive2Id + ".txt")));
        assertTrue(Files.exists(attachmentsDir().resolve(archivedId + ".txt")), "归档会话仍存在，附件保留");

        // 删除 s2：shared 与 exclusive2 都无引用 → 回收；s3 的归档附件依然保留
        HttpResponse<String> del2 = request("DELETE", "/sessions/" + s2, null);
        assertEquals(200, del2.statusCode(), del2.body());
        assertFalse(Files.exists(attachmentsDir().resolve(sharedId + ".txt")), "最后一个引用者删除后共享附件回收");
        assertFalse(Files.exists(attachmentsDir().resolve(exclusive2Id + ".txt")));
        assertTrue(Files.exists(attachmentsDir().resolve(archivedId + ".txt")));

        // 删除 s3：归档附件回收
        HttpResponse<String> del3 = request("DELETE", "/sessions/" + s3, null);
        assertEquals(200, del3.statusCode(), del3.body());
        assertFalse(Files.exists(attachmentsDir().resolve(archivedId + ".txt")));
        assertFalse(Files.exists(attachmentsDir().resolve(archivedId + ".json")));

        // 删除未知会话 → 404 unknown_session，不动任何附件
        HttpResponse<String> unknown = request("DELETE", "/sessions/no-such-session", null);
        assertEquals(404, unknown.statusCode(), unknown.body());
        assertEquals("unknown_session", json(unknown).get("error"));
    }

    // ── 配置热重载 ──────────────────────────────────────────────────────

    @Test
    void configReloadUpdatesAttachmentQuotaAndRejectsInvalidValuesKeepingOldLimits() throws Exception {
        startWithAgent(DEFAULT_WORKSPACE, DEFAULT_SESSION);
        Map<String, Object> currentBefore = json(request("GET", "/config/current", null));
        @SuppressWarnings("unchecked")
        Map<String, Object> attachmentsBefore = (Map<String, Object>) currentBefore.get("attachments");
        assertEquals(DEFAULT_WORKSPACE, ((Number) attachmentsBefore.get("maxWorkspaceBytes")).longValue());
        assertEquals(DEFAULT_SESSION, ((Number) attachmentsBefore.get("maxSessionBytes")).longValue());

        // 热重载为很小的配额（100 / 1000）→ 立即对后续上传生效
        writeHomeConfig(yaml("attachments:\n  max_workspace_bytes: 100\n  max_session_bytes: 1000\n"));
        Map<String, Object> reloaded = reload();
        @SuppressWarnings("unchecked")
        Map<String, Object> attachmentsReloaded = (Map<String, Object>) reloaded.get("attachments");
        assertEquals(100L, ((Number) attachmentsReloaded.get("maxWorkspaceBytes")).longValue());
        assertEquals(1000L, ((Number) attachmentsReloaded.get("maxSessionBytes")).longValue());
        @SuppressWarnings("unchecked")
        Map<String, Object> currentAfter = (Map<String, Object>) json(
                request("GET", "/config/current", null)).get("attachments");
        assertEquals(100L, ((Number) currentAfter.get("maxWorkspaceBytes")).longValue());
        assertEquals(1000L, ((Number) currentAfter.get("maxSessionBytes")).longValue());

        String sid = createSession();
        String firstId = uploadOk("text/plain", b64("A".repeat(60)), "a.txt");
        assertEquals(2, attachmentEntries().size());
        HttpResponse<String> overWorkspace = upload("text/plain", b64("B".repeat(50)), "b.txt");
        assertEquals(413, overWorkspace.statusCode(), overWorkspace.body());
        assertEquals("attachment_workspace_quota_exceeded", json(overWorkspace).get("error"));
        assertEquals(2, attachmentEntries().size());
        assertEquals(200, request("GET", "/attachments/" + firstId, null).statusCode());
        // 把 firstId 记入当前会话引用：此后该会话已用 = 60 字节（1000 配额下合法）
        AttachmentStore.LoadedAttachment firstLoaded = new AttachmentStore(workDir).load(firstId).orElseThrow();
        SessionManager.saveMessage(workDir.toString(), sid, "user", "引用 a", List.of(),
                List.of(new SessionManager.AttachmentRef(
                        firstId, "text/plain", firstLoaded.bytes().length, "a.txt")));

        // 非法配额（0）→ reload 400，旧配额（100）继续生效
        writeHomeConfig(yaml("attachments:\n  max_workspace_bytes: 0\n"));
        HttpResponse<String> bad = request("POST", "/config/reload", null);
        assertEquals(400, bad.statusCode(), bad.body());
        assertFalse(bad.body().isBlank());
        HttpResponse<String> stillRejected = upload("text/plain", b64("C".repeat(50)), "c.txt");
        assertEquals(413, stillRejected.statusCode(), stillRejected.body());
        assertEquals("attachment_workspace_quota_exceeded", json(stillRejected).get("error"));
        assertEquals(2, attachmentEntries().size());

        // 再重载为工作区放宽、单会话收紧（64 字节）：单次 70 字节新上传 → 413 会话配额
        writeHomeConfig(yaml("attachments:\n  max_workspace_bytes: 100000\n  max_session_bytes: 64\n"));
        @SuppressWarnings("unchecked")
        Map<String, Object> tightened = (Map<String, Object>) reload().get("attachments");
        assertEquals(100000L, ((Number) tightened.get("maxWorkspaceBytes")).longValue());
        assertEquals(64L, ((Number) tightened.get("maxSessionBytes")).longValue());
        HttpResponse<String> overSession = upload("text/plain", b64("D".repeat(70)), "d.txt");
        assertEquals(413, overSession.statusCode(), overSession.body());
        assertEquals("attachment_session_quota_exceeded", json(overSession).get("error"));
        assertEquals(2, attachmentEntries().size(), "配额拒绝不得留下残余");

        // 再把单会话配额收紧到 32 字节（低于当前已用 60）：只拦新增占用，幂等重传/重发仍放行
        writeHomeConfig(yaml("attachments:\n  max_workspace_bytes: 100000\n  max_session_bytes: 32\n"));
        @SuppressWarnings("unchecked")
        Map<String, Object> tightenedSession = (Map<String, Object>) reload().get("attachments");
        assertEquals(32L, ((Number) tightenedSession.get("maxSessionBytes")).longValue());
        HttpResponse<String> dupOverQuota = upload("text/plain", b64("A".repeat(60)), "a-again.txt");
        assertEquals(200, dupOverQuota.statusCode(), dupOverQuota.body());
        assertEquals(firstId, json(dupOverQuota).get("id"));
        assertEquals(2, attachmentEntries().size(), "幂等重传不得新增文件");
        HttpResponse<String> newOverSession = upload("text/plain", b64("E".repeat(10)), "e.txt");
        assertEquals(413, newOverSession.statusCode(), newOverSession.body());
        assertEquals("attachment_session_quota_exceeded", json(newOverSession).get("error"));
        assertEquals(2, attachmentEntries().size());
        // 重发已被本会话引用的附件（增量 0）：即使已用 > 上限也放行，不因配置收紧卡死重发
        HttpResponse<String> resend = request("POST", "/messages",
                JSON.writeValueAsString(Map.of("content", "重发", "attachments", List.of(ref(firstId)))));
        assertEquals(202, resend.statusCode(), resend.body());
        awaitIdle();
    }

    private static Object field(Object target, String name) throws Exception {
        var f = target.getClass().getDeclaredField(name);
        f.setAccessible(true);
        return f.get(target);
    }
}
