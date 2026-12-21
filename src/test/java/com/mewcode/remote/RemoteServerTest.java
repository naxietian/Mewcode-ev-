package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;
import com.mewcode.session.SessionManager;
import com.mewcode.tui.dialog.AskUserDialog;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 会话元数据（PATCH）、会话删除（DELETE）、文件搜索（GET /files）与审批/追问结算落盘/广播/回放的
 * HTTP 集成测试。
 *
 * <p>只走 {@code buildApp()} 启动真实的 Javalin（不 {@code initAgent()}，无需 LLM/工具注册表），
 * 每个测试用独立 {@link TempDir} 作为 {@code user.dir} 并监听随机空闲端口（{@code port 0}）。
 * 审批/追问请求用包级接缝 {@link RemoteServer#beginPermission}/{@link RemoteServer#beginAskUser}
 * 登记（与 Agent 事件循环同一入口），再用 REST/结算 helper 走完生命周期。
 */
class RemoteServerTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    @TempDir
    Path workDir;

    private String previousUserDir;
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        System.setProperty("user.dir", workDir.toString());
        server = new RemoteServer(List.of(), List.of(), List.of(), "127.0.0.1", false, false);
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
        }
    }

    // ── HTTP 测试夹具 ────────────────────────────────────────────────────

    private HttpResponse<String> request(String method, String path, String body) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(15))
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

    private Map<String, Object> ok(String method, String path, String body) throws Exception {
        HttpResponse<String> response = request(method, path, body);
        assertEquals(200, response.statusCode(), response.body());
        return json(response);
    }

    private List<Map<String, Object>> sessionList() throws Exception {
        HttpResponse<String> response = request("GET", "/sessions", null);
        assertEquals(200, response.statusCode(), response.body());
        return JSON.readValue(response.body(), new TypeReference<>() {});
    }

    private static Map<String, Object> sessionItem(List<Map<String, Object>> list, String id) {
        for (Map<String, Object> item : list) {
            if (id.equals(item.get("sessionId"))) return item;
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object raw) {
        return (Map<String, Object>) raw;
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> sessionEvents(String sessionId) throws Exception {
        Map<String, Object> body = ok("GET", "/sessions/" + sessionId + "/messages", null);
        List<Map<String, Object>> result = new ArrayList<>();
        for (Object e : (List<?>) body.get("events")) {
            result.add((Map<String, Object>) e);
        }
        return result;
    }

    private static List<Map<String, Object>> dataOf(List<Map<String, Object>> events, String type) {
        List<Map<String, Object>> out = new ArrayList<>();
        for (Map<String, Object> e : events) {
            if (type.equals(e.get("type"))) out.add(map(e.get("data")));
        }
        return out;
    }

    private static List<String> typesOf(List<Map<String, Object>> events) {
        return events.stream().map(e -> String.valueOf(e.get("type"))).toList();
    }

    private static Map<String, Object> single(List<Map<String, Object>> events, String type) {
        List<Map<String, Object>> found = dataOf(events, type);
        assertEquals(1, found.size(), "应恰好有一条 " + type + "，实际 types=" + typesOf(events));
        return found.get(0);
    }

    // ── PATCH /sessions/{id} ─────────────────────────────────────────────

    @Test
    void patchSessionRenamesPinsArchivesAndClearsTitle() throws Exception {
        String sid = "20260101-100000-patch";
        SessionManager.saveMessage(workDir.toString(), sid, "user", "原始问题");
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "原始回答");

        // 重命名：title 去首尾空白，响应与 /sessions 列表项同构（含 current）
        Map<String, Object> renamed = ok("PATCH", "/sessions/" + sid, "{\"title\":\"  自定义标题  \"}");
        assertEquals(sid, renamed.get("sessionId"));
        assertEquals("自定义标题", renamed.get("title"));
        assertEquals(false, renamed.get("pinned"));
        assertEquals(false, renamed.get("archived"));
        assertEquals(false, renamed.get("current"));
        assertEquals(2, renamed.get("messageCount"), "审批/追问不计入消息数，此处仅两条对话");
        assertTrue(((Number) renamed.get("updatedAt")).longValue() > 0, "磁盘会话的 updatedAt 取 mtime");

        // 置顶 → 只改 pinned；归档 → 自动取消置顶
        Map<String, Object> pinned = ok("PATCH", "/sessions/" + sid, "{\"pinned\":true}");
        assertEquals(true, pinned.get("pinned"));
        assertEquals(false, pinned.get("archived"));
        assertEquals("自定义标题", pinned.get("title"), "未传的字段保持原值");

        Map<String, Object> archived = ok("PATCH", "/sessions/" + sid, "{\"archived\":true}");
        assertEquals(true, archived.get("archived"));
        assertEquals(false, archived.get("pinned"), "归档必须取消置顶");

        // 对已归档会话置顶：pinned=true ⇒ archived=false（单字段请求覆盖互斥状态）
        Map<String, Object> repinned = ok("PATCH", "/sessions/" + sid, "{\"pinned\":true}");
        assertEquals(true, repinned.get("pinned"));
        assertEquals(false, repinned.get("archived"), "置顶必须取消归档");

        // title 与 archived 同时给：改名 + 归档
        Map<String, Object> both = ok("PATCH", "/sessions/" + sid,
                "{\"title\":\"归档下的改名\",\"archived\":true}");
        assertEquals("归档下的改名", both.get("title"));
        assertEquals(true, both.get("archived"));
        assertEquals(false, both.get("pinned"));

        // 空 title（空串/纯空白）清除重命名，title 回退首条 user 消息
        Map<String, Object> cleared = ok("PATCH", "/sessions/" + sid, "{\"title\":\"\"}");
        assertEquals("原始问题", cleared.get("title"), "清除 meta.title 后回退首条 user 消息");
        assertEquals(true, cleared.get("archived"), "清标题不影响归档状态");
        assertEquals(false, cleared.get("pinned"));
        assertEquals("", SessionManager.loadMeta(workDir.toString(), sid).title());

        Map<String, Object> blankCleared = ok("PATCH", "/sessions/" + sid, "{\"title\":\"   \"}");
        assertEquals("原始问题", blankCleared.get("title"));
        assertEquals("", SessionManager.loadMeta(workDir.toString(), sid).title());

        // 未知字段忽略，不报错也不改状态
        Map<String, Object> unknown = ok("PATCH", "/sessions/" + sid,
                "{\"unknownField\":123,\"another\":{\"x\":1}}");
        assertEquals("原始问题", unknown.get("title"));
        assertEquals(true, unknown.get("archived"));

        // GET /sessions 反映同一份 meta；磁盘上有对话 → title 取 meta，pinned/archived 为布尔
        List<Map<String, Object>> list = sessionList();
        Map<String, Object> item = sessionItem(list, sid);
        assertNotNull(item, "列表应包含磁盘会话: " + list);
        assertEquals("原始问题", item.get("title"));
        assertEquals(false, item.get("pinned"));
        assertEquals(true, item.get("archived"));
        assertEquals(false, item.get("current"));
        assertEquals(2, item.get("messageCount"));

        // 同时置顶+取消归档再回来：最终状态可读
        Map<String, Object> finalState = ok("PATCH", "/sessions/" + sid,
                "{\"title\":\"最终标题\",\"pinned\":true,\"archived\":false}");
        assertEquals("最终标题", finalState.get("title"));
        assertEquals(true, finalState.get("pinned"));
        assertEquals(false, finalState.get("archived"));
        var meta = SessionManager.loadMeta(workDir.toString(), sid);
        assertEquals("最终标题", meta.title());
        assertTrue(meta.pinned());
        assertFalse(meta.archived());
        assertTrue(Files.exists(workDir.resolve(".mewcode/sessions/" + sid + ".meta.json")));
    }

    @Test
    void patchCurrentUnpersistedSessionReadsMetaAndReflectsInList() throws Exception {
        Map<String, Object> created = ok("POST", "/sessions", null);
        String sid = (String) created.get("sessionId");
        assertNotNull(sid);
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl")),
                "新会话尚未落盘");

        // 当前会话即使未落盘也可 PATCH，响应 current=true、标题/置顶来自 meta
        Map<String, Object> patched = ok("PATCH", "/sessions/" + sid,
                "{\"title\":\"未落盘的重命名\",\"pinned\":true}");
        assertEquals(sid, patched.get("sessionId"));
        assertEquals(true, patched.get("current"));
        assertEquals("未落盘的重命名", patched.get("title"));
        assertEquals(true, patched.get("pinned"));
        assertEquals(false, patched.get("archived"));
        assertEquals(0, patched.get("messageCount"));
        assertEquals(0, ((Number) patched.get("updatedAt")).intValue());
        assertTrue(Files.exists(workDir.resolve(".mewcode/sessions/" + sid + ".meta.json")));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl")));

        // GET /sessions 的当前项也合并 meta（不是"新会话"）
        List<Map<String, Object>> list = sessionList();
        Map<String, Object> item = sessionItem(list, sid);
        assertNotNull(item, "当前未落盘会话应出现在列表: " + list);
        assertEquals(true, item.get("current"));
        assertEquals("未落盘的重命名", item.get("title"));
        assertEquals(true, item.get("pinned"));
        assertEquals(false, item.get("archived"));
        assertEquals(0, item.get("messageCount"));
        assertEquals(0, ((Number) item.get("updatedAt")).intValue());

        // 归档当前会话：取消置顶，列表与 PATCH 响应同步
        Map<String, Object> archived = ok("PATCH", "/sessions/" + sid, "{\"archived\":true}");
        assertEquals(true, archived.get("current"));
        assertEquals(true, archived.get("archived"));
        assertEquals(false, archived.get("pinned"));
        Map<String, Object> after = sessionItem(sessionList(), sid);
        assertNotNull(after);
        assertEquals(true, after.get("archived"));
        assertEquals(false, after.get("pinned"));
        assertEquals("未落盘的重命名", after.get("title"));
    }

    @Test
    void patchUnknownSessionReturns404AndBadBodiesReturn400() throws Exception {
        // 未知会话（无主日志也无 meta，也不是当前会话）→ 404
        HttpResponse<String> unknown = request("PATCH", "/sessions/no-such-session", "{\"title\":\"x\"}");
        assertEquals(404, unknown.statusCode(), unknown.body());
        assertEquals("unknown_session", json(unknown).get("error"));

        // 先建一个磁盘会话，后续坏请求都不应创建/修改 meta
        String sid = "20260101-110000-bad";
        SessionManager.saveMessage(workDir.toString(), sid, "user", "原始问题");

        for (String badBody : List.of(
                "{\"title\":123}",
                "{\"title\":null}",
                "{\"pinned\":\"true\"}",
                "{\"pinned\":null}",
                "{\"archived\":1}",
                "{\"archived\":\"false\"}",
                "[]",
                "\"just-a-string\"",
                "{bad-json",
                "")) {
            HttpResponse<String> response = request("PATCH", "/sessions/" + sid, badBody);
            assertEquals(400, response.statusCode(), "body=" + badBody + " → " + response.body());
            assertEquals("invalid_request", json(response).get("error"), "body=" + badBody);
        }

        // 类型校验失败发生在保存之前：meta 仍为空、列表标题仍回退首条 user 消息
        assertEquals(SessionManager.SessionMeta.EMPTY, SessionManager.loadMeta(workDir.toString(), sid));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + sid + ".meta.json")));
        Map<String, Object> item = sessionItem(sessionList(), sid);
        assertNotNull(item);
        assertEquals("原始问题", item.get("title"));
        assertEquals(false, item.get("pinned"));
        assertEquals(false, item.get("archived"));
    }

    // ── DELETE /sessions/{id} ────────────────────────────────────────────

    @Test
    void deleteNonCurrentSessionRemovesLogAndMetaSidecar() throws Exception {
        String keep = "20260101-120000-keep";
        String drop = "20260101-120001-drop";
        String metaOnly = "20260101-120002-metaonly";
        SessionManager.saveMessage(workDir.toString(), keep, "user", "保留的会话");
        SessionManager.saveMessage(workDir.toString(), drop, "user", "要删的会话");
        SessionManager.saveMeta(workDir.toString(), drop, new SessionManager.SessionMeta("要删的会话", true, false));
        SessionManager.saveMeta(workDir.toString(), metaOnly, new SessionManager.SessionMeta("仅元数据", false, true));

        // 非当前会话：删除主日志 + meta，返回 {ok, deleted}（无 currentSessionId）
        Map<String, Object> deleted = ok("DELETE", "/sessions/" + drop, null);
        assertEquals(true, deleted.get("ok"));
        assertEquals(true, deleted.get("deleted"));
        assertFalse(deleted.containsKey("currentSessionId"), "非当前会话删除不应返回 currentSessionId");
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + drop + ".jsonl")));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + drop + ".meta.json")));
        assertFalse(SessionManager.existsOnDisk(workDir.toString(), drop));
        assertTrue(SessionManager.existsOnDisk(workDir.toString(), keep), "其他会话不受影响");

        List<Map<String, Object>> list = sessionList();
        assertNotNull(sessionItem(list, keep));
        assertNullItem(list, drop);

        // 只有 meta 的已知会话也能删：meta 侧车一并清掉
        Map<String, Object> metaDeleted = ok("DELETE", "/sessions/" + metaOnly, null);
        assertEquals(true, metaDeleted.get("deleted"));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + metaOnly + ".meta.json")));
        assertFalse(SessionManager.existsOnDisk(workDir.toString(), metaOnly));
        assertNullItem(sessionList(), metaOnly);

        // 未知会话 → 404
        HttpResponse<String> unknown = request("DELETE", "/sessions/no-such-session", null);
        assertEquals(404, unknown.statusCode(), unknown.body());
        assertEquals("unknown_session", json(unknown).get("error"));
    }

    private static void assertNullItem(List<Map<String, Object>> list, String id) {
        for (Map<String, Object> item : list) {
            assertNotEquals(id, item.get("sessionId"), "已删除会话不应出现在列表: " + list);
        }
    }

    @Test
    void deleteCurrentIdleSessionResetsToFreshSessionAndBroadcastsConnected() throws Exception {
        String current = "20260101-130000-current";
        SessionManager.saveMessage(workDir.toString(), current, "user", "当前会话的问题");
        SessionManager.saveMessage(workDir.toString(), current, "assistant", "当前会话的回答");
        SessionManager.saveMeta(workDir.toString(), current, new SessionManager.SessionMeta("当前会话", false, false));
        Map<String, Object> activated = ok("POST", "/sessions/" + current + "/activate", null);
        assertEquals(current, activated.get("sessionId"));

        // 删除前：老会话的消息流可读
        List<Map<String, Object>> before = sessionEvents(current);
        assertTrue(typesOf(before).contains("replay_user"));

        // 当前空闲会话：删盘 + 新建会话 + 广播 connected；返回新 currentSessionId
        Map<String, Object> deleted = ok("DELETE", "/sessions/" + current, null);
        assertEquals(true, deleted.get("ok"));
        assertEquals(true, deleted.get("deleted"));
        String fresh = (String) deleted.get("currentSessionId");
        assertNotNull(fresh, "删除当前会话必须返回新 currentSessionId");
        assertNotEquals(current, fresh);

        // 旧会话文件与 meta 被清掉；新会话尚未落盘
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + current + ".jsonl")));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + current + ".meta.json")));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + fresh + ".jsonl")));
        assertFalse(SessionManager.existsOnDisk(workDir.toString(), current));

        // 新会话的总线上有 connected 帧（resetSession 广播），session 指向新 id
        List<Map<String, Object>> freshEvents = sessionEvents(fresh);
        Map<String, Object> connected = single(freshEvents, "connected");
        assertEquals(fresh, connected.get("session"));
        assertEquals(workDir.toString(), connected.get("cwd"));
        assertTrue(typesOf(freshEvents).contains("commands"), "新会话应重新广播 commands");
        assertTrue(typesOf(freshEvents).contains("todo_update"));

        // 列表：旧会话消失，新会话成为 current，标题回退「新会话」
        List<Map<String, Object>> list = sessionList();
        assertNullItem(list, current);
        Map<String, Object> freshItem = sessionItem(list, fresh);
        assertNotNull(freshItem, "新当前会话应出现在列表: " + list);
        assertEquals(true, freshItem.get("current"));
        assertEquals("新会话", freshItem.get("title"));
        assertEquals(false, freshItem.get("pinned"));
        assertEquals(false, freshItem.get("archived"));
        assertEquals(0, freshItem.get("messageCount"));

        // 未落盘的当前会话再删一次：仍然 200，只换新 id（无文件可删）
        Map<String, Object> deletedAgain = ok("DELETE", "/sessions/" + fresh, null);
        assertEquals(true, deletedAgain.get("deleted"));
        String fresh2 = (String) deletedAgain.get("currentSessionId");
        assertNotEquals(fresh, fresh2);
        assertNullItem(sessionList(), fresh);
    }

    @Test
    void deleteCurrentSessionWhileStreamingReturns409Busy() throws Exception {
        String current = (String) ok("POST", "/sessions", null).get("sessionId");
        // 另建一个非当前磁盘会话：流式期间删它不应被 busy 拦住
        String other = "20260101-140000-other";
        SessionManager.saveMessage(workDir.toString(), other, "user", "其他会话");

        server.setStreamingForTest(true);
        try {
            HttpResponse<String> busy = request("DELETE", "/sessions/" + current, null);
            assertEquals(409, busy.statusCode(), busy.body());
            assertEquals("busy", json(busy).get("error"));
            // 当前会话未被删/未被替换
        Map<String, Object> still = sessionItem(sessionList(), current);
            assertNotNull(still, "busy 时当前会话必须保持不变");
            assertEquals(true, still.get("current"));

            Map<String, Object> otherDeleted = ok("DELETE", "/sessions/" + other, null);
            assertEquals(true, otherDeleted.get("deleted"));
            assertFalse(SessionManager.existsOnDisk(workDir.toString(), other));
        } finally {
            server.setStreamingForTest(false);
        }

        // 空闲后同一会话可正常删除
        Map<String, Object> deleted = ok("DELETE", "/sessions/" + current, null);
        assertEquals(true, deleted.get("deleted"));
        assertNotEquals(current, deleted.get("currentSessionId"));
    }

    // ── GET /files ───────────────────────────────────────────────────────

    @Test
    void getFilesFiltersSortsSkipsDirsAndClampsLimit() throws Exception {
        String wd = workDir.toString();
        for (String rel : List.of(
                "app/a.txt",
                "src/apple.txt",
                "docs/app-guide.md",
                "src/other.txt",
                "node_modules/app/index.js",
                ".git/app/config",
                "build/app/out.class",
                "target/app/target.txt",
                "dist/app/dist.js")) {
            Path file = workDir.resolve(rel);
            Files.createDirectories(file.getParent());
            Files.writeString(file, "x");
        }

        // q=app：路径前缀优先（app/a.txt）→ 文件名前缀（src/apple.txt）→ 仅包含（docs/app-guide.md）；
        // 跳过目录里的文件不出现
        Map<String, Object> all = ok("GET", "/files?q=app", null);
        assertEquals(List.of("app/a.txt", "src/apple.txt", "docs/app-guide.md"), all.get("files"));

        // 大小写不敏感
        assertEquals(List.of("app/a.txt", "src/apple.txt", "docs/app-guide.md"),
                ok("GET", "/files?q=APP", null).get("files"));

        // limit 生效；超过 50 钳到 50（这里只匹配 3 个）
        assertEquals(List.of("app/a.txt", "src/apple.txt"),
                ok("GET", "/files?q=app&limit=2", null).get("files"));
        assertEquals(List.of("app/a.txt", "src/apple.txt", "docs/app-guide.md"),
                ok("GET", "/files?q=app&limit=999", null).get("files"));

        // 空 q：按字典序前 limit 个；q 缺省同样按空处理
        List<String> allFiles = List.of("app/a.txt", "docs/app-guide.md", "src/apple.txt", "src/other.txt");
        assertEquals(allFiles, ok("GET", "/files", null).get("files"));
        assertEquals(allFiles, ok("GET", "/files?q=", null).get("files"));
        assertEquals(allFiles, ok("GET", "/files?limit=abc", null).get("files"), "非法 limit 回落默认 20");
        assertEquals(List.of("app/a.txt"), ok("GET", "/files?limit=0", null).get("files"), "limit=0 钳到 1");
        assertEquals(List.of("app/a.txt", "docs/app-guide.md"),
                ok("GET", "/files?limit=2", null).get("files"));

        // 鉴权与现有路由一致：没带令牌 → 401
        HttpResponse<String> noAuth = HTTP.send(HttpRequest.newBuilder(
                        URI.create(baseUrl + "/files?q=app")).GET().build(),
                HttpResponse.BodyHandlers.ofString());
        assertEquals(401, noAuth.statusCode(), noAuth.body());
    }

    // ── 审批结算：落盘 + 广播 + 回放 ────────────────────────────────────

    @Test
    void permissionSettlementPersistsBroadcastsAndRejectsDuplicate() throws Exception {
        String sid = (String) ok("POST", "/sessions", null).get("sessionId");

        CompletableFuture<PermissionReply> future = new CompletableFuture<>();
        String permId = server.beginPermission("Bash", "执行 ls 查看目录", "ls *", future);
        assertTrue(permId.startsWith("perm_"), permId);

        // 实时广播：permission_request 带详情与 seq
        List<Map<String, Object>> requested = sessionEvents(sid);
        Map<String, Object> reqFrame = single(requested, "permission_request");
        Map<String, Object> req = map(reqFrame);
        assertEquals(permId, req.get("id"));
        assertEquals("Bash", req.get("toolName"));
        assertEquals("执行 ls 查看目录", req.get("description"));
        assertEquals("ls *", req.get("patternPreview"));
        int reqSeq = ((Number) requested.stream()
                .filter(e -> "permission_request".equals(e.get("type"))).findFirst().orElseThrow()
                .get("seq")).intValue();

        // 拒绝并带反馈：REST 结算成功，等待中的 future 被唤醒
        Map<String, Object> settled = ok("POST", "/approvals/" + permId,
                "{\"response\":\"deny\",\"feedback\":\"太危险，换个只读命令\"}");
        assertEquals(true, settled.get("ok"));
        assertTrue(future.isDone(), "结算必须唤醒等待中的 Agent future");
        PermissionReply reply = future.get(2, TimeUnit.SECONDS);
        assertEquals(PermissionResponse.DENY, reply.response());
        assertEquals("太危险，换个只读命令", reply.feedback());

        // 实时广播：permission_settled 紧接着发出，seq 递增；settledPermissions 向后兼容
        Map<String, Object> messages = ok("GET", "/sessions/" + sid + "/messages", null);
        List<Map<String, Object>> after = sessionEvents(sid);
        Map<String, Object> settledFrame = single(after, "permission_settled");
        Map<String, Object> settledData = map(settledFrame);
        assertEquals(permId, settledData.get("id"));
        assertEquals("deny", settledData.get("response"));
        assertEquals("太危险，换个只读命令", settledData.get("feedback"));
        int settledSeq = ((Number) after.stream()
                .filter(e -> "permission_settled".equals(e.get("type"))).findFirst().orElseThrow()
                .get("seq")).intValue();
        assertTrue(settledSeq > reqSeq, "permission_settled 的 seq 必须大于 permission_request");
        assertEquals(Map.of(permId, "deny"), messages.get("settledPermissions"));
        assertTrue(messages.containsKey("settledQuestions"), "settledQuestions 字段保留");

        // 落盘：主日志一条 permission 记录，字段与广播/待结算详情一致
        var loaded = SessionManager.loadSession(workDir.toString(), sid);
        assertEquals(1, loaded.size());
        var record = loaded.get(0);
        assertEquals("system", record.role());
        assertEquals("permission", record.type());
        assertEquals("", record.content());
        assertTrue(record.timestamp() > 0, "ts 为 epoch 秒");
        assertTrue(record.isPermission());
        assertEquals(new SessionManager.PermissionRecord(
                        permId, "Bash", "执行 ls 查看目录", "ls *", "deny", "太危险，换个只读命令"),
                record.permission());

        var lines = Files.readAllLines(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl"));
        assertEquals(1, lines.size());
        String raw = lines.get(0);
        assertTrue(raw.contains("\"role\":\"system\""), raw);
        assertTrue(raw.contains("\"type\":\"permission\""), raw);
        assertTrue(raw.contains("\"content\":\"\""), raw);
        assertTrue(raw.contains("\"permission\":{\"id\":\"" + permId + "\""), raw);
        assertTrue(raw.contains("\"toolName\":\"Bash\""), raw);
        assertTrue(raw.contains("\"response\":\"deny\""), raw);
        assertTrue(raw.contains("\"feedback\":\"太危险，换个只读命令\""), raw);

        // 重复结算：409 already_settled，不重复写盘、不重复广播
        HttpResponse<String> duplicate = request("POST", "/approvals/" + permId, "{\"response\":\"allow\"}");
        assertEquals(409, duplicate.statusCode(), duplicate.body());
        assertEquals("already_settled", json(duplicate).get("error"));
        assertEquals(1, Files.readAllLines(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl")).size(),
                "重复结算不得重复追加 JSONL");
        List<Map<String, Object>> afterDuplicate = sessionEvents(sid);
        assertEquals(1, dataOf(afterDuplicate, "permission_settled").size(), "重复结算不得重复广播");
        assertEquals(1, dataOf(afterDuplicate, "permission_request").size());
        // 直接调 helper 也返回 false（WS 路径同源）
        assertFalse(server.settlePermission(permId, "allow", ""));
        assertEquals(1, Files.readAllLines(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl")).size());
    }

    @Test
    void permissionFeedbackOnlyKeptOnDenyAndAllowAlwaysIsPersisted() throws Exception {
        String sid = (String) ok("POST", "/sessions", null).get("sessionId");

        String allowId = server.beginPermission("ReadFile", "读配置", "**/*.yml", new CompletableFuture<>());
        ok("POST", "/approvals/" + allowId, "{\"response\":\"allow\",\"feedback\":\"allow 时的反馈应被忽略\"}");

        String alwaysId = server.beginPermission("Bash", "运行测试", "gradlew test", new CompletableFuture<>());
        ok("POST", "/approvals/" + alwaysId, "{\"response\":\"allowAlways\"}");

        var loaded = SessionManager.loadSession(workDir.toString(), sid);
        assertEquals(2, loaded.size());
        assertEquals("allow", loaded.get(0).permission().response());
        assertEquals("", loaded.get(0).permission().feedback(), "允许时 feedback 应为空");
        assertEquals("allowAlways", loaded.get(1).permission().response());
        assertEquals("", loaded.get(1).permission().feedback());

        List<Map<String, Object>> events = sessionEvents(sid);
        var settled = dataOf(events, "permission_settled");
        assertEquals(2, settled.size());
        assertEquals("allow", settled.get(0).get("response"));
        assertEquals("", settled.get(0).get("feedback"));
        assertEquals("allowAlways", settled.get(1).get("response"));
        assertEquals("", settled.get(1).get("feedback"));
        assertEquals("ReadFile", dataOf(events, "permission_request").get(0).get("toolName"));
        assertEquals("Bash", dataOf(events, "permission_request").get(1).get("toolName"));
    }

    // ── 追问结算：落盘 + 广播 + replay ──────────────────────────────────

    private static List<AskUserDialog.Question> sampleQuestions() {
        return List.of(
                new AskUserDialog.Question("选哪个环境？", "环境",
                        List.of(new AskUserDialog.Option("dev", "开发"), new AskUserDialog.Option("prod", "生产")),
                        false),
                new AskUserDialog.Question("要哪些附加项？", "附加",
                        List.of(new AskUserDialog.Option("日志", ""), new AskUserDialog.Option("指标", "")),
                        true));
    }

    @Test
    void askUserSettlementPersistsBroadcastsReplayAndRejectsDuplicate() throws Exception {
        String sid = (String) ok("POST", "/sessions", null).get("sessionId");

        CompletableFuture<Map<String, String>> future = new CompletableFuture<>();
        String askId = server.beginAskUser(sampleQuestions(), future);
        assertTrue(askId.startsWith("ask_"), askId);

        // 实时广播的 ask_user：questions 与落盘/回放同构
        Map<String, Object> asked = single(sessionEvents(sid), "ask_user");
        assertEquals(askId, asked.get("id"));
        List<?> questions = (List<?>) asked.get("questions");
        assertEquals(2, questions.size());
        Map<String, Object> q0 = map(questions.get(0));
        assertEquals("选哪个环境？", q0.get("question"));
        assertEquals("环境", q0.get("header"));
        assertEquals(List.of("dev", "prod"), q0.get("options"));
        assertEquals(false, q0.get("multiSelect"));
        Map<String, Object> q1 = map(questions.get(1));
        assertEquals("要哪些附加项？", q1.get("question"));
        assertEquals("附加", q1.get("header"));
        assertEquals(List.of("日志", "指标"), q1.get("options"));
        assertEquals(true, q1.get("multiSelect"));

        // 结算（WS ask_user_response 与测试共用 settleQuestion）：首次返回 true 并唤醒 future
        Map<String, String> answers = new LinkedHashMap<>();
        answers.put("0", "dev");
        answers.put("1", "日志,指标");
        assertTrue(server.settleQuestion(askId, answers), "首次结算应成功");
        assertTrue(future.isDone());
        assertEquals(answers, future.get(2, TimeUnit.SECONDS));

        // 实时广播 ask_user_settled：id + answers，seq 递增；settledQuestions 保留
        Map<String, Object> messages = ok("GET", "/sessions/" + sid + "/messages", null);
        List<Map<String, Object>> events = sessionEvents(sid);
        Map<String, Object> settled = single(events, "ask_user_settled");
        assertEquals(askId, settled.get("id"));
        assertEquals(answers, settled.get("answers"));
        assertEquals(Map.of(askId, "answered"), messages.get("settledQuestions"));
        assertTrue(messages.containsKey("settledPermissions"), "settledPermissions 字段保留");
        int askSeq = ((Number) events.stream()
                .filter(e -> "ask_user".equals(e.get("type"))).findFirst().orElseThrow().get("seq")).intValue();
        int settledSeq = ((Number) events.stream()
                .filter(e -> "ask_user_settled".equals(e.get("type"))).findFirst().orElseThrow().get("seq")).intValue();
        assertTrue(settledSeq > askSeq, "ask_user_settled 的 seq 必须大于 ask_user");

        // 落盘：主日志一条 ask_user 记录，questions/answers 与广播一致
        var loaded = SessionManager.loadSession(workDir.toString(), sid);
        assertEquals(1, loaded.size());
        var record = loaded.get(0);
        assertEquals("system", record.role());
        assertEquals("ask_user", record.type());
        assertEquals("", record.content());
        assertTrue(record.timestamp() > 0);
        assertTrue(record.isAskUser());
        assertNotNull(record.askUser());
        assertEquals(askId, record.askUser().id());
        assertEquals(2, record.askUser().questions().size());
        assertEquals(new SessionManager.QuestionRecord("选哪个环境？", "环境", List.of("dev", "prod"), false),
                record.askUser().questions().get(0));
        assertEquals(new SessionManager.QuestionRecord("要哪些附加项？", "附加", List.of("日志", "指标"), true),
                record.askUser().questions().get(1));
        assertEquals(answers, record.askUser().answers());

        var lines = Files.readAllLines(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl"));
        assertEquals(1, lines.size());
        String raw = lines.get(0);
        assertTrue(raw.contains("\"role\":\"system\""), raw);
        assertTrue(raw.contains("\"type\":\"ask_user\""), raw);
        assertTrue(raw.contains("\"content\":\"\""), raw);
        assertTrue(raw.contains("\"ask_user\":{\"id\":\"" + askId + "\""), raw);
        assertTrue(raw.contains("\"answers\":{\"0\":\"dev\",\"1\":\"日志,指标\"}"), raw);

        // 重复结算：返回 false，不重复写盘、不重复广播，答案保持首次结果
        assertFalse(server.settleQuestion(askId, Map.of("0", "prod")));
        assertEquals(1, Files.readAllLines(workDir.resolve(".mewcode/sessions/" + sid + ".jsonl")).size());
        List<Map<String, Object>> eventsAfter = sessionEvents(sid);
        assertEquals(1, dataOf(eventsAfter, "ask_user").size());
        assertEquals(1, dataOf(eventsAfter, "ask_user_settled").size());
        assertEquals(answers, loaded.get(0).askUser().answers());
        assertEquals(answers, SessionManager.loadSession(workDir.toString(), sid).get(0).askUser().answers());
    }

    // ── 回放：从磁盘记录成对带出互动帧（record 锚点）────────────────────

    @Test
    void activateReplaysPairedInteractionFramesWithRecordAnchorsFromDisk() throws Exception {
        String sid = "20260101-150000-replay";
        SessionManager.saveMessage(workDir.toString(), sid, "user", "先跑个命令");
        SessionManager.savePermission(workDir.toString(), sid, new SessionManager.PermissionRecord(
                "perm_9", "Bash", "执行 rm -rf", "rm -rf *", "deny", "太危险"));
        SessionManager.saveAskUser(workDir.toString(), sid, new SessionManager.AskUserRecord(
                "ask_9",
                List.of(new SessionManager.QuestionRecord("选环境？", "环境", List.of("dev", "prod"), false)),
                Map.of("0", "dev")));
        SessionManager.saveMessage(workDir.toString(), sid, "assistant", "完成");

        // 启动/切换恢复路径：新总线从磁盘回放（publishHistory → replayFrames）
        Map<String, Object> activated = ok("POST", "/sessions/" + sid + "/activate", null);
        assertEquals(sid, activated.get("sessionId"));

        List<Map<String, Object>> events = sessionEvents(sid);
        List<String> types = typesOf(events);
        // 成对出现且顺序固定：request → settled、ask_user → ask_user_settled
        int userIdx = types.indexOf("replay_user");
        int permReqIdx = types.indexOf("permission_request");
        int permSetIdx = types.indexOf("permission_settled");
        int askIdx = types.indexOf("ask_user");
        int askSetIdx = types.indexOf("ask_user_settled");
        int assistantIdx = types.indexOf("replay_assistant");
        assertTrue(userIdx >= 0 && permReqIdx > userIdx, "types=" + types);
        assertEquals(permReqIdx + 1, permSetIdx, "permission_request 后必须紧跟 permission_settled: " + types);
        assertEquals(permSetIdx + 1, askIdx, "types=" + types);
        assertEquals(askIdx + 1, askSetIdx, "ask_user 后必须紧跟 ask_user_settled: " + types);
        assertTrue(assistantIdx > askSetIdx, "types=" + types);
        assertEquals(1, dataOf(events, "permission_request").size());
        assertEquals(1, dataOf(events, "permission_settled").size());
        assertEquals(1, dataOf(events, "ask_user").size());
        assertEquals(1, dataOf(events, "ask_user_settled").size());

        // permission：request/retled 都带 record=1（主日志下标：0=user,1=permission,2=ask_user,3=assistant）
        Map<String, Object> permReq = dataOf(events, "permission_request").get(0);
        assertEquals("perm_9", permReq.get("id"));
        assertEquals("Bash", permReq.get("toolName"));
        assertEquals("执行 rm -rf", permReq.get("description"));
        assertEquals("rm -rf *", permReq.get("patternPreview"));
        assertEquals(1, permReq.get("record"));

        Map<String, Object> permSet = dataOf(events, "permission_settled").get(0);
        assertEquals("perm_9", permSet.get("id"));
        assertEquals("deny", permSet.get("response"));
        assertEquals("太危险", permSet.get("feedback"));
        assertEquals(1, permSet.get("record"));

        // ask_user：questions 与 answers 都带出，record=2
        Map<String, Object> ask = dataOf(events, "ask_user").get(0);
        assertEquals("ask_9", ask.get("id"));
        assertEquals(1, ((List<?>) ask.get("questions")).size());
        Map<String, Object> q0 = map(((List<?>) ask.get("questions")).get(0));
        assertEquals("选环境？", q0.get("question"));
        assertEquals("环境", q0.get("header"));
        assertEquals(List.of("dev", "prod"), q0.get("options"));
        assertEquals(false, q0.get("multiSelect"));
        assertEquals(2, ask.get("record"));

        Map<String, Object> askSet = dataOf(events, "ask_user_settled").get(0);
        assertEquals("ask_9", askSet.get("id"));
        assertEquals(Map.of("0", "dev"), askSet.get("answers"));
        assertEquals(2, askSet.get("record"));

        // 普通消息的 record 锚点同步：user=0、assistant=3
        assertEquals(0, dataOf(events, "replay_user").get(0).get("record"));
        assertEquals(3, dataOf(events, "replay_assistant").get(0).get("record"));

        // /messages 的 settledPermissions/settledQuestions 仍保留（回放不依赖审批注册表，故为空）
        Map<String, Object> messages = ok("GET", "/sessions/" + sid + "/messages", null);
        assertEquals(Map.of(), messages.get("settledPermissions"));
        assertEquals(Map.of(), messages.get("settledQuestions"));

        // 切走再切回：切走时旧总线历史留档，切回命中缓存不重灌（成对帧只出现一次）
        String other = (String) ok("POST", "/sessions", null).get("sessionId");
        assertNotEquals(sid, other);
        ok("POST", "/sessions/" + sid + "/activate", null);

        List<Map<String, Object>> afterSwitchBack = sessionEvents(sid);
        assertEquals(1, dataOf(afterSwitchBack, "permission_request").size(),
                "切回缓存命中时不得重复回放: " + typesOf(afterSwitchBack));
        assertEquals(1, dataOf(afterSwitchBack, "permission_settled").size());
        assertEquals(1, dataOf(afterSwitchBack, "ask_user").size());
        assertEquals(1, dataOf(afterSwitchBack, "ask_user_settled").size());
        assertEquals(1, dataOf(afterSwitchBack, "replay_user").size());
        assertEquals(1, dataOf(afterSwitchBack, "replay_assistant").size());
    }
}
