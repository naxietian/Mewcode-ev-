package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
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
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * 回滚撤销（Phase 2 B）HTTP 级测试：{@code POST /sessions/{id}/rewind} 返回 {@code undoToken}，
 * {@code POST /sessions/{id}/rewind/undo} 恢复会话 JSONL 原始字节、受影响文件、检查点与内存对话，
 * 并广播 {@code clear} + 恢复后的历史回放帧；覆盖 410 过期 token、409 busy/wrong_session、
 * 新消息/切换会话使 token 失效，以及撤销后下一轮消息能看到恢复后的历史。
 */
class RewindUndoTest {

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

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> sessionEvents(String sessionId) throws Exception {
        HttpResponse<String> r = request("GET", "/sessions/" + sessionId + "/messages", null);
        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = JSON.readValue(r.body(), new TypeReference<>() {});
        List<Map<String, Object>> out = new ArrayList<>();
        for (Object e : (List<?>) body.get("events")) out.add((Map<String, Object>) e);
        return out;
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
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (isStreaming()) {
            if (System.nanoTime() > deadline) fail("turn did not finish in time");
            Thread.sleep(20);
        }
    }

    private Path sessionFile(String sid) {
        return workDir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    /** 造一个带 3 个检查点、3 轮对话的会话，返回检查点 id（按 recordCount 2/4/6 递增）。 */
    private List<FileHistory.Snapshot> seedRewindSession(String sid, Path file) throws Exception {
        Files.writeString(file, "v1");
        FileHistory fh = new FileHistory(workDir.toString(), sid);
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第一轮");
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "回答一");
        FileHistory.Snapshot snap1 = fh.makeSnapshot(1, 2, "第一轮");

        Files.writeString(file, "v2");
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第二轮");
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "回答二");
        FileHistory.Snapshot snap2 = fh.makeSnapshot(3, 4, "第二轮");

        Files.writeString(file, "v3");
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第三轮");
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "回答三");
        FileHistory.Snapshot snap3 = fh.makeSnapshot(5, 6, "第三轮");
        return List.of(snap1, snap2, snap3);
    }

    private String activate(String sid) throws Exception {
        HttpResponse<String> r = request("POST", "/sessions/" + sid + "/activate", "{}");
        assertEquals(200, r.statusCode(), r.body());
        return sid;
    }

    private Map<String, Object> rewind(String sid, long checkpointId) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("id", checkpointId);
        body.put("mode", "code_and_conversation");
        HttpResponse<String> r = request("POST", "/sessions/" + sid + "/rewind",
                JSON.writeValueAsString(body));
        assertEquals(200, r.statusCode(), r.body());
        return json(r);
    }

    private HttpResponse<String> undo(String sid, String undoToken) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("token", undoToken);
        return request("POST", "/sessions/" + sid + "/rewind/undo", JSON.writeValueAsString(body));
    }

    // ── 测试 ──────────────────────────────────────────────────────────

    @Test
    void rewindThenUndoRestoresEverything() throws Exception {
        startAgentServer();
        String sid = "undo-restore";
        Path file = workDir.resolve("notes.txt");
        var snaps = seedRewindSession(sid, file);
        byte[] originalJsonl = Files.readAllBytes(sessionFile(sid));
        byte[] originalSnapshots = Files.readAllBytes(
                workDir.resolve(".mewcode").resolve("file-history").resolve(sid).resolve("snapshots.jsonl"));
        activate(sid);

        // 回滚到第 1 个检查点：文件回到 v1、JSONL 截断到 2 条、只剩 1 个检查点
        Map<String, Object> rewound = rewind(sid, snaps.get(0).id());
        String undoToken = (String) rewound.get("undoToken");
        assertNotNull(undoToken, "rewind response must include undoToken");
        assertEquals("v1", Files.readString(file));
        assertEquals(2, SessionManager.recordCount(workDir.toString(), sid));
        assertEquals(2, conversation().getMessages().size());

        // 撤销：JSONL 原始字节、文件、检查点、内存对话全部恢复
        HttpResponse<String> undoResp = undo(sid, undoToken);
        assertEquals(200, undoResp.statusCode(), undoResp.body());
        Map<String, Object> undoJson = json(undoResp);
        assertEquals(Boolean.TRUE, undoJson.get("ok"));
        assertEquals(Boolean.TRUE, undoJson.get("restored"));

        assertArrayEquals(originalJsonl, Files.readAllBytes(sessionFile(sid)),
                "undo must restore the session JSONL bytes exactly");
        assertEquals("v3", Files.readString(file), "undo must restore post-rewind file content");
        assertEquals(6, SessionManager.recordCount(workDir.toString(), sid));
        assertArrayEquals(originalSnapshots, Files.readAllBytes(
                        workDir.resolve(".mewcode").resolve("file-history").resolve(sid).resolve("snapshots.jsonl")),
                "undo must restore the persisted FileHistory snapshot state");
        assertEquals(6, conversation().getMessages().size(), "conversation must be rebuilt from restored records");

        // 检查点接口也恢复出 3 个检查点
        HttpResponse<String> cps = request("GET", "/sessions/" + sid + "/checkpoints", null);
        assertEquals(200, cps.statusCode(), cps.body());
        assertEquals(3, ((List<?>) json(cps).get("checkpoints")).size());

        // 撤销广播 clear，随后回放恢复后的历史（3 条用户帧 + 3 条助手帧 + 3 个检查点）
        List<Map<String, Object>> events = sessionEvents(sid);
        int clearIdx = -1;
        for (int i = events.size() - 1; i >= 0; i--) {
            if ("clear".equals(events.get(i).get("type"))) {
                clearIdx = i;
                break;
            }
        }
        assertTrue(clearIdx >= 0, "undo must publish a clear event");
        List<Map<String, Object>> afterClear = events.subList(clearIdx + 1, events.size());
        List<String> replayUserTexts = new ArrayList<>();
        int replayAssistants = 0;
        int replayCheckpoints = 0;
        for (Map<String, Object> e : afterClear) {
            switch (String.valueOf(e.get("type"))) {
                case "replay_user" -> replayUserTexts.add(String.valueOf(((Map<?, ?>) e.get("data")).get("text")));
                case "replay_assistant" -> replayAssistants++;
                case "checkpoint" -> replayCheckpoints++;
                default -> { }
            }
        }
        assertEquals(List.of("第一轮", "第二轮", "第三轮"), replayUserTexts,
                "replay after undo must contain the restored user frames");
        assertEquals(3, replayAssistants, "replay after undo must contain the restored assistant frames");
        assertEquals(3, replayCheckpoints, "replay after undo must contain the restored checkpoints");

        // 撤销后下一轮消息要看到恢复后的历史：新用户记录应落在 record 6
        HttpResponse<String> sent = request("POST", "/messages",
                JSON.writeValueAsString(Map.of("content", "恢复后的新消息")));
        assertEquals(202, sent.statusCode(), sent.body());
        awaitIdle();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        List<SessionManager.SessionMessage> restored;
        while (true) {
            restored = SessionManager.loadSession(workDir.toString(), sid);
            if (restored.size() >= 7) break;
            if (System.nanoTime() > deadline) fail("new user message not persisted after undo");
            Thread.sleep(20);
        }
        assertEquals("恢复后的新消息", restored.get(6).content());
        assertEquals("第三轮", restored.get(4).content());
        assertTrue(conversation().getMessages().size() >= 7,
                "conversation after undo + new message must include restored history");

        // 一次性 token：再用一次返回 410
        HttpResponse<String> again = undo(sid, undoToken);
        assertEquals(410, again.statusCode(), again.body());
        assertEquals("undo_expired", json(again).get("error"));
    }

    @Test
    void undoRestoresDeletedFileWhenRewindRecreatedIt() throws Exception {
        startAgentServer();
        String sid = "undo-delete";
        Path file = workDir.resolve("fresh.txt");
        FileHistory fh = new FileHistory(workDir.toString(), sid);
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第一轮");
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "回答一");
        // 检查点 1 时文件还不存在
        FileHistory.Snapshot snap1 = fh.makeSnapshot(1, 2, "第一轮");
        // 检查点之后新建文件并落检查点 2
        Files.writeString(file, "created later");
        fh.trackEdit(file.toString());
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第二轮");
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "回答二");
        fh.makeSnapshot(3, 4, "第二轮");
        activate(sid);

        Map<String, Object> rewound = rewind(sid, snap1.id());
        String undoToken = (String) rewound.get("undoToken");
        assertFalse(Files.exists(file), "rewind must delete the file that did not exist at the snapshot");

        HttpResponse<String> undoResp = undo(sid, undoToken);
        assertEquals(200, undoResp.statusCode(), undoResp.body());
        assertTrue(Files.exists(file), "undo must restore the file deleted by rewind");
        assertEquals("created later", Files.readString(file));
        assertEquals(4, SessionManager.recordCount(workDir.toString(), sid));
    }

    @Test
    void undoTokenExpiresAfterNewMessageOrSessionSwitch() throws Exception {
        startAgentServer();
        String sid = "undo-expire";
        Path file = workDir.resolve("expire.txt");
        var snaps = seedRewindSession(sid, file);
        activate(sid);

        // 新消息使 token 失效
        Map<String, Object> r1 = rewind(sid, snaps.get(0).id());
        String t1 = (String) r1.get("undoToken");
        HttpResponse<String> sent = request("POST", "/messages",
                JSON.writeValueAsString(Map.of("content", "新消息")));
        assertEquals(202, sent.statusCode(), sent.body());
        awaitIdle();
        HttpResponse<String> expired = undo(sid, t1);
        assertEquals(410, expired.statusCode(), expired.body());
        assertEquals("undo_expired", json(expired).get("error"));

        // 再次回滚 → 切换会话 → 切回后旧 token 仍过期
        Map<String, Object> r2 = rewind(sid, snaps.get(0).id());
        String t2 = (String) r2.get("undoToken");
        HttpResponse<String> created = request("POST", "/sessions", "{}");
        assertEquals(200, created.statusCode(), created.body());
        HttpResponse<String> wrong = undo(sid, t2);
        assertEquals(409, wrong.statusCode(), wrong.body());
        assertEquals("wrong_session", json(wrong).get("error"));
        activate(sid);
        HttpResponse<String> afterSwitch = undo(sid, t2);
        assertEquals(410, afterSwitch.statusCode(), afterSwitch.body());
        assertEquals("undo_expired", json(afterSwitch).get("error"));
    }

    @Test
    void undoGuardsReturnExpectedCodes() throws Exception {
        startAgentServer();
        String sid = "undo-guards";
        Path file = workDir.resolve("guards.txt");
        var snaps = seedRewindSession(sid, file);
        activate(sid);

        // 未知 token / 空 body → 410
        HttpResponse<String> badToken = undo(sid, "not-a-token");
        assertEquals(410, badToken.statusCode(), badToken.body());
        assertEquals("undo_expired", json(badToken).get("error"));
        HttpResponse<String> noBody = request("POST", "/sessions/" + sid + "/rewind/undo", null);
        assertEquals(410, noBody.statusCode(), noBody.body());

        // 当前没有 undo 记录时也返回 410
        HttpResponse<String> none = undo(sid, "whatever");
        assertEquals(410, none.statusCode(), none.body());

        // 有效 token 下的 wrong_session / busy
        Map<String, Object> r = rewind(sid, snaps.get(0).id());
        String t = (String) r.get("undoToken");
        HttpResponse<String> wrongSession = undo("some-other-session", t);
        assertEquals(409, wrongSession.statusCode(), wrongSession.body());
        assertEquals("wrong_session", json(wrongSession).get("error"));

        setStreaming(true);
        try {
            HttpResponse<String> busy = undo(sid, t);
            assertEquals(409, busy.statusCode(), busy.body());
            assertEquals("busy", json(busy).get("error"));
        } finally {
            setStreaming(false);
        }
        // busy 拒绝不应消费 token：解除后仍可撤销
        HttpResponse<String> ok = undo(sid, t);
        assertEquals(200, ok.statusCode(), ok.body());
        assertEquals(Boolean.TRUE, json(ok).get("restored"));
    }

    @Test
    void secondRewindReplacesPreviousUndoToken() throws Exception {
        startAgentServer();
        String sid = "undo-replace";
        Path file = workDir.resolve("replace.txt");
        var snaps = seedRewindSession(sid, file);
        activate(sid);

        String firstToken = (String) rewind(sid, snaps.get(2).id()).get("undoToken");
        // 第二次回滚（更早的检查点）应替换掉上一次的 undo 记录
        String secondToken = (String) rewind(sid, snaps.get(0).id()).get("undoToken");
        assertNotEquals(firstToken, secondToken);
        HttpResponse<String> old = undo(sid, firstToken);
        assertEquals(410, old.statusCode(), old.body());
        assertEquals("undo_expired", json(old).get("error"));
        HttpResponse<String> ok = undo(sid, secondToken);
        assertEquals(200, ok.statusCode(), ok.body());
        // 撤销第二次回滚回到 snap2 之后的状态：文件 v3、6 条记录
        assertEquals("v3", Files.readString(file));
        assertEquals(6, SessionManager.recordCount(workDir.toString(), sid));
    }

    @Test
    void undoIsLostAcrossRestart() throws Exception {
        startAgentServer();
        String sid = "undo-restart";
        Path file = workDir.resolve("restart.txt");
        var snaps = seedRewindSession(sid, file);
        activate(sid);
        String t = (String) rewind(sid, snaps.get(0).id()).get("undoToken");
        assertEquals("v1", Files.readString(file));

        // 模拟进程重启：新实例内存里没有 undo 记录
        app.stop();
        app = null;
        server = new RemoteServer(List.of(testProvider()), List.of(), List.of(),
                "127.0.0.1", false, false);
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
        activate(sid);

        HttpResponse<String> resp = undo(sid, t);
        assertEquals(410, resp.statusCode(), resp.body());
        assertEquals("undo_expired", json(resp).get("error"));
        assertEquals("v1", Files.readString(file), "rewind effect stays after restart");
    }
}
