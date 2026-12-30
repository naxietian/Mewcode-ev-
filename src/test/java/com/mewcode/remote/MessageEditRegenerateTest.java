package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.Message;
import com.mewcode.filehistory.FileHistory;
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
 * 消息编辑 / 重新生成（Phase 2 A）测试：截断会话记录、回滚文件历史到不晚于编辑点的检查点、
 * 重建内存对话、{@code truncate}/{@code replay_user} 事件顺序与 record 锚点、守卫与错误码、
 * 以及附件引用在编辑（省略 images 保留 / 空数组清空）与重生成中的保留语义。
 */
class MessageEditRegenerateTest {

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

    private boolean isStreaming() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("streaming");
        f.setAccessible(true);
        return f.getBoolean(server);
    }

    private void setStreaming(boolean value) throws Exception {
        Field f = RemoteServer.class.getDeclaredField("streaming");
        f.setAccessible(true);
        f.setBoolean(server, value);
    }

    private ConversationManager conversation() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("conversation");
        f.setAccessible(true);
        return (ConversationManager) f.get(server);
    }

    private void awaitIdle() throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
        while (isStreaming()) {
            if (System.nanoTime() > deadline) fail("turn did not finish in time");
            Thread.sleep(20);
        }
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> events(String sessionId) throws Exception {
        HttpResponse<String> r = request("GET", "/sessions/" + sessionId + "/messages", null);
        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = JSON.readValue(r.body(), new TypeReference<>() {});
        List<Map<String, Object>> out = new ArrayList<>();
        for (Object e : (List<?>) body.get("events")) out.add((Map<String, Object>) e);
        return out;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> waitReplayUser(String sessionId, int expectedRecord, String expectedText) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            for (Map<String, Object> e : events(sessionId)) {
                if (!"replay_user".equals(e.get("type"))) continue;
                Map<String, Object> data = (Map<String, Object>) e.get("data");
                if (data.get("record") instanceof Number n && n.intValue() == expectedRecord
                        && expectedText.equals(data.get("text"))) {
                    return data;
                }
            }
            Thread.sleep(25);
        }
        fail("replay_user frame (record=" + expectedRecord + ", text=" + expectedText + ") not observed");
        return null;
    }

    private Path sessionFile(String sid) {
        return workDir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    private String uploadPng(String base64, String name) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("media_type", "image/png");
        body.put("data", base64);
        if (name != null) body.put("name", name);
        HttpResponse<String> r = request("POST", "/attachments", JSON.writeValueAsString(body));
        assertEquals(200, r.statusCode(), r.body());
        return (String) json(r).get("id");
    }

    // ── 测试 ──────────────────────────────────────────────────────────

    @Test
    void editTruncatesRestoresFileRebuildsConversationAndEmitsTruncateFirst() throws Exception {
        startAgentServer();
        String sid = createSession();
        String workDirStr = workDir.toString();

        // ── 种子：两条记录 + 检查点 1；文件改写 + 两条记录 + 检查点 2
        // 用服务端当前的 FileHistory 实例（等价于真实运行中由工具/Agent 产生的检查点），
        // 避免另建实例只写盘、服务端内存仍旧为空而在下一回合把种子检查点覆盖掉。
        Path file = workDir.resolve("notes.txt");
        Files.writeString(file, "v1");
        Field fhField = RemoteServer.class.getDeclaredField("fileHistory");
        fhField.setAccessible(true);
        FileHistory fh = (FileHistory) fhField.get(server);
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDirStr, sid, "user", "第一问");
        SessionManager.saveMessage(workDirStr, sid, "assistant", "第一答");
        var snap1 = fh.makeSnapshot(1, 2, "第一问");

        Files.writeString(file, "v2");
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDirStr, sid, "user", "第二问");
        SessionManager.saveMessage(workDirStr, sid, "assistant", "第二答");
        var snap2 = fh.makeSnapshot(3, 4, "第二问");
        assertEquals(4, SessionManager.recordCount(workDirStr, sid));

        // ── 现场发送一条新消息：replay_user 必须带 record 锚点（= 发送前的记录数 4）
        HttpResponse<String> send = request("POST", "/messages", "{\"content\":\"追加\"}");
        assertEquals(202, send.statusCode(), send.body());
        Map<String, Object> liveReplay = waitReplayUser(sid, 4, "追加");
        assertEquals("追加", liveReplay.get("text"));
        awaitIdle();
        assertTrue(SessionManager.recordCount(workDirStr, sid) >= 5);

        // ── 编辑索引 2（第二条用户消息）：内容首尾空白被 strip
        HttpResponse<String> edit = request("POST", "/sessions/" + sid + "/messages/2/edit",
                "{\"content\":\"  第二问改  \"}");
        assertEquals(202, edit.statusCode(), edit.body());
        assertEquals(Boolean.TRUE, json(edit).get("ok"));

        // 截断是同步完成的：旧记录（第二答/追加）立即从磁盘消失，文件回滚到 v1。
        // 注意：编辑请求返回 202 后新回合在虚拟线程里立即开始，可能已经写入新的用户记录
        //（"第二问改"，索引 2）甚至完成回合并追加新检查点。所以这里只校验旧记录已消失、
        // 前缀不变，以及若新记录已出现其内容必须是编辑后的文本。
        List<SessionManager.SessionMessage> after = SessionManager.loadSession(workDirStr, sid);
        assertTrue(after.size() >= 2 && after.size() <= 4, "records after edit: " + after.size());
        assertEquals("第一问", after.get(0).content());
        assertEquals("第一答", after.get(1).content());
        if (after.size() > 2) {
            assertEquals("第二问改", after.get(2).content(),
                    "record at index 2 may only be the edited user message when the new turn already started");
        }
        for (SessionManager.SessionMessage m : after) {
            assertFalse("第二答".equals(m.content()), "old assistant record must be truncated");
            assertFalse("追加".equals(m.content()), "post-checkpoint records must be truncated");
            assertFalse("第二问".equals(m.content()), "old user record must be replaced by the edited text");
        }
        assertEquals("v1", Files.readString(file), "file must be restored to the checkpoint at/before edit point");
        // 新回合结束时会创建自己的检查点（userText=第二问改，recordCount 更大），且可能抢在
        // 断言之前完成；因此只能校验旧快照 snap2 已被丢弃、snap1 仍在，且剩余快照只能是
        // snap1 或新回合的检查点。
        List<FileHistory.Snapshot> remainingSnaps = new FileHistory(workDirStr, sid).getSnapshots();
        assertTrue(remainingSnaps.stream().anyMatch(s -> s.id() == snap1.id() && s.recordCount() == 2),
                "snap1 must survive the edit: " + remainingSnaps);
        assertTrue(remainingSnaps.stream().noneMatch(s -> s.id() == snap2.id()
                        && s.recordCount() == snap2.recordCount()
                        && "第二问".equals(s.userText())),
                "snapshots at/after the restore checkpoint must be discarded: " + remainingSnaps);
        assertTrue(remainingSnaps.stream().allMatch(s -> s.id() == snap1.id() || "第二问改".equals(s.userText())),
                "only snap1 and the new turn's checkpoint may remain: " + remainingSnaps);

        // GET checkpoints 同步反映：snap1 仍在，snap2（"第二问"）已消失；新回合检查点可出现
        HttpResponse<String> cps = request("GET", "/sessions/" + sid + "/checkpoints", null);
        assertEquals(200, cps.statusCode(), cps.body());
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> cpItems = (List<Map<String, Object>>) json(cps).get("checkpoints");
        Map<String, Object> cp1 = cpItems.stream()
                .filter(m -> ((Number) m.get("id")).longValue() == snap1.id())
                .findFirst().orElse(null);
        assertNotNull(cp1, "checkpoint snap1 must be listed: " + cpItems);
        assertEquals(2, ((Number) cp1.get("recordCount")).intValue());
        assertTrue(cpItems.stream().noneMatch(m -> ((Number) m.get("id")).longValue() == snap2.id()
                        && ((Number) m.get("recordCount")).intValue() == snap2.recordCount()
                        && "第二问".equals(m.get("userText"))),
                "snap2 must be removed from checkpoint list: " + cpItems);
        assertTrue(cpItems.stream().allMatch(m -> ((Number) m.get("id")).longValue() == snap1.id()
                        || "第二问改".equals(m.get("userText"))),
                "only snap1 and the new turn's checkpoint may be listed: " + cpItems);

        // 事件顺序：truncate{record:2} 必须先于新的 replay_user{record:2, text:"第二问改"}
        Map<String, Object> replay = waitReplayUser(sid, 2, "第二问改");
        assertNotNull(replay);
        List<Map<String, Object>> frames = events(sid);
        int truncateIdx = -1;
        int replayIdx = -1;
        for (int i = 0; i < frames.size(); i++) {
            Map<String, Object> f = frames.get(i);
            if ("truncate".equals(f.get("type"))) {
                @SuppressWarnings("unchecked")
                Map<String, Object> data = (Map<String, Object>) f.get("data");
                if (data.get("record") instanceof Number n && n.intValue() == 2 && truncateIdx < 0) truncateIdx = i;
            }
            if ("replay_user".equals(f.get("type"))) {
                @SuppressWarnings("unchecked")
                Map<String, Object> data = (Map<String, Object>) f.get("data");
                if (data.get("record") instanceof Number n && n.intValue() == 2
                        && "第二问改".equals(data.get("text")) && replayIdx < 0) replayIdx = i;
            }
        }
        assertTrue(truncateIdx >= 0, "truncate event {record:2} must be published");
        assertTrue(replayIdx > truncateIdx, "truncate must be published before the new replay_user");

        awaitIdle();

        // 内存对话已重建：[第一问, 第一答, 第二问改, (新回复…)]，旧轮次不再出现
        List<Message> conv = conversation().getMessages();
        assertTrue(conv.size() >= 3, "conversation size: " + conv.size());
        assertEquals("第一问", conv.get(0).getContent());
        assertEquals("第一答", conv.get(1).getContent());
        assertEquals("user", conv.get(2).getRole());
        assertEquals("第二问改", conv.get(2).getContent());
        for (Message m : conv) {
            assertFalse("第二问".equals(m.getContent()));
            assertFalse("第二答".equals(m.getContent()));
            assertFalse("追加".equals(m.getContent()));
        }
        // 落盘：新用户记录位于索引 2
        List<SessionManager.SessionMessage> finalRecords = SessionManager.loadSession(workDirStr, sid);
        assertEquals("第二问改", finalRecords.get(2).content());
        assertEquals("v1", Files.readString(file));
    }

    @Test
    void editFirstMessageWithoutCheckpointDiscardsFutureSnapshotsButKeepsFiles() throws Exception {
        startAgentServer();
        String sid = createSession();
        String workDirStr = workDir.toString();

        Path file = workDir.resolve("keep.txt");
        Files.writeString(file, "changed-after-first-turn");
        FileHistory fh = new FileHistory(workDirStr, sid);
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDirStr, sid, "user", "首问");
        SessionManager.saveMessage(workDirStr, sid, "assistant", "首答");
        var snap1 = fh.makeSnapshot(1, 2, "首问");   // recordCount=2 > index(0)
        SessionManager.saveMessage(workDirStr, sid, "user", "次问");

        HttpResponse<String> edit = request("POST", "/sessions/" + sid + "/messages/0/edit",
                "{\"content\":\"首问改\"}");
        assertEquals(202, edit.statusCode(), edit.body());

        // 没有 recordCount <= 0 的检查点：只丢弃未来快照，不触碰文件（已知限制）
        assertEquals("changed-after-first-turn", Files.readString(file),
                "no checkpoint at/before index 0 => files are not rolled back");
        assertEquals(0, new FileHistory(workDirStr, sid).getSnapshots().size());
        assertEquals(0, snap1.id(), "first snapshot id starts at 0");
        assertEquals(0, SessionManager.loadSession(workDirStr, sid).stream()
                .filter(m -> "首答".equals(m.content()) || "次问".equals(m.content())).count());

        waitReplayUser(sid, 0, "首问改");
        awaitIdle();

        List<SessionManager.SessionMessage> records = SessionManager.loadSession(workDirStr, sid);
        assertEquals("首问改", records.get(0).content());
        assertTrue(records.size() <= 2, "only the edited turn remains: " + records.size());
        assertEquals("changed-after-first-turn", Files.readString(file));
    }

    @Test
    void regenerateReusesOriginalContentAndAttachments() throws Exception {
        startAgentServer();
        String sid = createSession();
        String workDirStr = workDir.toString();

        Map<String, Object> webpBody = new LinkedHashMap<>();
        webpBody.put("media_type", "image/webp");
        webpBody.put("data", WEBP_B64);
        webpBody.put("name", "pic.webp");
        HttpResponse<String> webpUp = request("POST", "/attachments", JSON.writeValueAsString(webpBody));
        assertEquals(200, webpUp.statusCode(), webpUp.body());
        String attachmentId = (String) json(webpUp).get("id");

        // 首轮：内联 PNG + 附件 WEBP
        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("content", "带图问题");
        msg.put("images", List.of(Map.of("media_type", "image/png", "data", PNG_B64)));
        msg.put("attachments", List.of(Map.of("id", attachmentId, "name", "pic.webp")));
        HttpResponse<String> send = request("POST", "/messages", JSON.writeValueAsString(msg));
        assertEquals(202, send.statusCode(), send.body());
        Map<String, Object> firstReplay = waitReplayUser(sid, 0, "带图问题");
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> firstImages = (List<Map<String, Object>>) firstReplay.get("images");
        assertEquals(2, firstImages.size());
        assertEquals(PNG_B64, firstImages.get(0).get("data"));
        assertEquals(WEBP_B64, firstImages.get(1).get("data"));
        awaitIdle();

        // ── regenerate 索引 0：无 body，复用原文 + 内联图 + 附件引用
        HttpResponse<String> regen = request("POST", "/sessions/" + sid + "/messages/0/regenerate", null);
        assertEquals(202, regen.statusCode(), regen.body());
        assertEquals(Boolean.TRUE, json(regen).get("ok"));

        // 同步截断：索引 0 之前没有快照 => 记录立即清空/随后重新保存用户记录，旧助手记录消失
        Map<String, Object> replay = waitReplayUser(sid, 0, "带图问题");
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> replayImages = (List<Map<String, Object>>) replay.get("images");
        assertNotNull(replayImages);
        assertEquals(2, replayImages.size());
        assertEquals(PNG_B64, replayImages.get(0).get("data"));
        assertEquals(WEBP_B64, replayImages.get(1).get("data"));
        awaitIdle();

        List<SessionManager.SessionMessage> regenRecords = SessionManager.loadSession(workDirStr, sid);
        assertEquals("带图问题", regenRecords.get(0).content());
        assertEquals(1, regenRecords.get(0).images().size(), "inline image preserved");
        assertEquals(PNG_B64, regenRecords.get(0).images().get(0).data());
        assertEquals(1, regenRecords.get(0).attachments().size(), "attachment ref preserved");
        assertEquals(attachmentId, regenRecords.get(0).attachments().get(0).id());
        String rawAfterRegen = Files.readString(sessionFile(sid));
        assertFalse(rawAfterRegen.contains(WEBP_B64), "attachment base64 must stay out of JSONL");

        // 内存对话以重生成结果开头
        List<Message> conv = conversation().getMessages();
        assertEquals("user", conv.get(0).getRole());
        assertEquals("带图问题", conv.get(0).getContent());
        assertEquals(2, conv.get(0).getImages().size(), "regenerated turn materializes inline + attachment");

        // ── 编辑：省略 images → 内联图与附件引用都保留
        HttpResponse<String> editText = request("POST", "/sessions/" + sid + "/messages/0/edit",
                "{\"content\":\"只改文字\"}");
        assertEquals(202, editText.statusCode(), editText.body());
        Map<String, Object> editReplay = waitReplayUser(sid, 0, "只改文字");
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> editImages = (List<Map<String, Object>>) editReplay.get("images");
        assertEquals(2, editImages.size(), "omitting images must preserve inline + attachment");
        awaitIdle();

        List<SessionManager.SessionMessage> edited = SessionManager.loadSession(workDirStr, sid);
        assertEquals("只改文字", edited.get(0).content());
        assertEquals(1, edited.get(0).images().size());
        assertEquals(1, edited.get(0).attachments().size());
        assertEquals(attachmentId, edited.get(0).attachments().get(0).id());

        // ── 编辑：images: [] → 内联图与附件引用一起清空
        HttpResponse<String> clear = request("POST", "/sessions/" + sid + "/messages/0/edit",
                "{\"content\":\"都不带\",\"images\":[]}");
        assertEquals(202, clear.statusCode(), clear.body());
        Map<String, Object> clearReplay = waitReplayUser(sid, 0, "都不带");
        assertFalse(clearReplay.containsKey("images"), "empty images must omit the images key");
        awaitIdle();

        List<SessionManager.SessionMessage> cleared = SessionManager.loadSession(workDirStr, sid);
        assertEquals("都不带", cleared.get(0).content());
        assertTrue(cleared.get(0).images().isEmpty(), "inline images cleared");
        assertTrue(cleared.get(0).attachments().isEmpty(), "attachment refs cleared");
        String rawCleared = Files.readString(sessionFile(sid));
        assertFalse(rawCleared.contains(WEBP_B64));
        assertFalse(rawCleared.contains(PNG_B64), "no images remain in JSONL after clearing");
    }

    @Test
    void guardsAndErrorCodes() throws Exception {
        startAgentServer();
        String sid = createSession();
        String workDirStr = workDir.toString();
        SessionManager.saveMessage(workDirStr, sid, "user", "u0");
        SessionManager.saveMessage(workDirStr, sid, "assistant", "a0");
        SessionManager.saveMessage(workDirStr, sid, "user", "u1");
        assertEquals(3, SessionManager.recordCount(workDirStr, sid));

        // 错误会话 → 409 wrong_session
        HttpResponse<String> wrong = request("POST", "/sessions/other-session/messages/2/edit",
                "{\"content\":\"x\"}");
        assertEquals(409, wrong.statusCode(), wrong.body());
        assertEquals("wrong_session", json(wrong).get("error"));
        HttpResponse<String> wrongRegen = request("POST", "/sessions/other-session/messages/2/regenerate", null);
        assertEquals(409, wrongRegen.statusCode(), wrongRegen.body());
        assertEquals("wrong_session", json(wrongRegen).get("error"));

        // streaming → 409 busy（编辑与重生成都先检查 busy）
        setStreaming(true);
        try {
            HttpResponse<String> busyEdit = request("POST", "/sessions/" + sid + "/messages/2/edit",
                    "{\"content\":\"x\"}");
            assertEquals(409, busyEdit.statusCode(), busyEdit.body());
            assertEquals("busy", json(busyEdit).get("error"));
            HttpResponse<String> busyRegen = request("POST", "/sessions/" + sid + "/messages/2/regenerate", null);
            assertEquals(409, busyRegen.statusCode(), busyRegen.body());
            assertEquals("busy", json(busyRegen).get("error"));
        } finally {
            setStreaming(false);
        }

        // 非法索引 / 非用户记录 → 400 invalid_message；越界 → 404 not_found
        assertEquals(400, request("POST", "/sessions/" + sid + "/messages/abc/edit", "{\"content\":\"x\"}").statusCode());
        assertEquals("invalid_message", json(request("POST", "/sessions/" + sid + "/messages/abc/edit",
                "{\"content\":\"x\"}")).get("error"));
        HttpResponse<String> neg = request("POST", "/sessions/" + sid + "/messages/-1/edit", "{\"content\":\"x\"}");
        assertEquals(400, neg.statusCode(), neg.body());
        assertEquals("invalid_message", json(neg).get("error"));
        HttpResponse<String> oob = request("POST", "/sessions/" + sid + "/messages/99/edit", "{\"content\":\"x\"}");
        assertEquals(404, oob.statusCode(), oob.body());
        assertEquals("not_found", json(oob).get("error"));
        HttpResponse<String> oobRegen = request("POST", "/sessions/" + sid + "/messages/99/regenerate", null);
        assertEquals(404, oobRegen.statusCode(), oobRegen.body());
        assertEquals("not_found", json(oobRegen).get("error"));
        HttpResponse<String> assistantTarget = request("POST", "/sessions/" + sid + "/messages/1/edit",
                "{\"content\":\"x\"}");
        assertEquals(400, assistantTarget.statusCode(), assistantTarget.body());
        assertEquals("invalid_message", json(assistantTarget).get("error"));
        HttpResponse<String> assistantRegen = request("POST", "/sessions/" + sid + "/messages/1/regenerate", null);
        assertEquals(400, assistantRegen.statusCode(), assistantRegen.body());
        assertEquals("invalid_message", json(assistantRegen).get("error"));

        // 坏 JSON / content 非字符串 → 400 invalid_message
        HttpResponse<String> badJson = request("POST", "/sessions/" + sid + "/messages/2/edit", "{");
        assertEquals(400, badJson.statusCode(), badJson.body());
        assertEquals("invalid_message", json(badJson).get("error"));
        HttpResponse<String> badContent = request("POST", "/sessions/" + sid + "/messages/2/edit",
                "{\"content\":123}");
        assertEquals(400, badContent.statusCode(), badContent.body());
        assertEquals("invalid_message", json(badContent).get("error"));

        // 空消息 / 非法图片 / 图片超限
        HttpResponse<String> empty = request("POST", "/sessions/" + sid + "/messages/2/edit",
                "{\"content\":\"   \"}");
        assertEquals(400, empty.statusCode(), empty.body());
        assertEquals("empty_message", json(empty).get("error"));
        HttpResponse<String> emptyClear = request("POST", "/sessions/" + sid + "/messages/2/edit",
                "{\"content\":\"   \",\"images\":[]}");
        assertEquals(400, emptyClear.statusCode(), emptyClear.body());
        assertEquals("empty_message", json(emptyClear).get("error"));
        HttpResponse<String> badImage = request("POST", "/sessions/" + sid + "/messages/2/edit",
                "{\"content\":\"ok\",\"images\":[{\"media_type\":\"image/svg+xml\",\"data\":\"AAAA\"}]}");
        assertEquals(400, badImage.statusCode(), badImage.body());
        assertEquals("image_invalid", json(badImage).get("error"));
        StringBuilder five = new StringBuilder("{\"content\":\"ok\",\"images\":[");
        for (int i = 0; i < 5; i++) {
            if (i > 0) five.append(',');
            five.append("{\"media_type\":\"image/png\",\"data\":\"").append(PNG_B64).append("\"}");
        }
        five.append("]}");
        HttpResponse<String> tooMany = request("POST", "/sessions/" + sid + "/messages/2/edit", five.toString());
        assertEquals(400, tooMany.statusCode(), tooMany.body());
        assertEquals("too_many_images", json(tooMany).get("error"));

        // 所有被拒绝的请求都没有改动会话记录
        assertEquals(3, SessionManager.recordCount(workDirStr, sid));
        assertEquals("u1", SessionManager.loadSession(workDirStr, sid).get(2).content());
        assertFalse(isStreaming(), "rejected requests must not leave streaming=true");

        // 合法 regenerate（无需 body）：同步截断到索引 2，再重新保存并流式执行
        HttpResponse<String> ok = request("POST", "/sessions/" + sid + "/messages/2/regenerate", null);
        assertEquals(202, ok.statusCode(), ok.body());
        Map<String, Object> replay = waitReplayUser(sid, 2, "u1");
        assertEquals("u1", replay.get("text"));
        awaitIdle();
        List<SessionManager.SessionMessage> after = SessionManager.loadSession(workDirStr, sid);
        assertEquals("u0", after.get(0).content());
        assertEquals("a0", after.get(1).content());
        assertEquals("u1", after.get(2).content());
        assertTrue(after.size() <= 4, "old post-index records must be gone: " + after.size());
    }
}
