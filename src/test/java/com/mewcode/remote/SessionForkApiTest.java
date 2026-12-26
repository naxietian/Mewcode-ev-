package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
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
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@code POST /sessions/{id}/fork} 端到端契约：分叉前缀、标题、来源标记、切换为当前会话、
 * 列表带 fork、busy/未知会话/非法分叉点/非法请求体的错误码。
 */
class SessionForkApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5)).build();

    @TempDir
    Path tempDir;

    private String previousUserDir;
    private String previousUserHome;
    private Path workDir;
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        previousUserHome = System.getProperty("user.home");
        Path homeDir = tempDir.resolve("home");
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

    private void setStreaming(boolean value) throws Exception {
        Field f = RemoteServer.class.getDeclaredField("streaming");
        f.setAccessible(true);
        f.setBoolean(server, value);
    }

    private String currentSession() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("sessionId");
        f.setAccessible(true);
        return (String) f.get(server);
    }

    private ConversationManager conversation() throws Exception {
        Field f = RemoteServer.class.getDeclaredField("conversation");
        f.setAccessible(true);
        return (ConversationManager) f.get(server);
    }

    private void seed(String sid) {
        String wd = workDir.toString();
        SessionManager.saveMeta(wd, sid, new SessionManager.SessionMeta("原会话", false, false));
        SessionManager.saveMessage(wd, sid, "user", "第一问");
        SessionManager.saveMessage(wd, sid, "assistant", "第一答");
        SessionManager.saveMessage(wd, sid, "user", "第二问");
        SessionManager.saveMessage(wd, sid, "assistant", "第二答");
        SessionManager.saveMessage(wd, sid, "user", "第三问");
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

    // ── 测试 ──────────────────────────────────────────────────────────

    @Test
    @SuppressWarnings("unchecked")
    void forkCreatesPrefixSidecarSwitchesCurrentAndListsFork() throws Exception {
        startAgentServer();
        String src = createSession();
        seed(src);

        HttpResponse<String> r = request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":2}");
        assertEquals(200, r.statusCode(), r.body());
        Map<String, Object> body = json(r);
        String newId = (String) body.get("sessionId");
        assertNotNull(newId);
        assertTrue(!newId.equals(src));
        assertEquals("原会话（分叉）", body.get("title"));
        assertEquals(src, body.get("sourceSessionId"));
        assertEquals(2, ((Number) body.get("forkRecord")).intValue());
        assertTrue(((Number) body.get("forkedAt")).longValue() > 0);

        // 新会话文件为 3 条前缀，源会话 5 条不变
        List<SessionManager.SessionMessage> forked = SessionManager.loadSession(workDir.toString(), newId);
        assertEquals(3, forked.size());
        assertEquals("第一问", forked.get(0).content());
        assertEquals("第二问", forked.get(2).content());
        assertEquals(5, SessionManager.loadSession(workDir.toString(), src).size());

        // 已切为当前会话，内存对话同步为 3 条
        assertEquals(newId, currentSession());
        assertEquals(3, conversation().size());

        // 列表：两个会话，分叉项带 fork 且 current=true
        HttpResponse<String> listResp = request("GET", "/sessions", null);
        assertEquals(200, listResp.statusCode(), listResp.body());
        List<Map<String, Object>> list = JSON.readValue(listResp.body(), new TypeReference<>() {});
        Map<String, Object> forkItem = list.stream()
                .filter(m -> newId.equals(m.get("sessionId"))).findFirst().orElseThrow();
        assertEquals(Boolean.TRUE, forkItem.get("current"));
        Map<String, Object> fork = (Map<String, Object>) forkItem.get("fork");
        assertNotNull(fork);
        assertEquals(src, fork.get("sourceSessionId"));
        assertEquals("原会话", fork.get("sourceTitle"));
        assertEquals(2, ((Number) fork.get("forkRecord")).intValue());

        // 历史回放：2 条 user + 1 条 assistant 被灌入新会话总线
        List<Map<String, Object>> frames = events(newId);
        long users = frames.stream().filter(e -> "replay_user".equals(e.get("type"))).count();
        long assistants = frames.stream().filter(e -> "replay_assistant".equals(e.get("type"))).count();
        assertEquals(2, users, "replay_user frames=" + frames);
        assertEquals(1, assistants, "replay_assistant frames=" + frames);
    }

    @Test
    void forkTitleOverrideAndInvalidRequests() throws Exception {
        startAgentServer();
        String src = createSession();
        seed(src);

        // 自定义标题
        HttpResponse<String> ok = request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":0,\"title\":\"自定义标题\"}");
        assertEquals(200, ok.statusCode(), ok.body());
        Map<String, Object> okBody = json(ok);
        assertEquals("自定义标题", okBody.get("title"));
        // 回退到源会话再测错误码
        assertEquals(200, request("POST", "/sessions/" + src + "/activate", null).statusCode());

        // 非法 JSON / 缺 messageIndex / 非数字 / 负数 / 小数 / 非字符串 title
        assertEquals(400, request("POST", "/sessions/" + src + "/fork", "{bad").statusCode());
        assertEquals("invalid_message", json(request("POST", "/sessions/" + src + "/fork", "{}")).get("error"));
        assertEquals("invalid_message", json(request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":\"2\"}")).get("error"));
        assertEquals("invalid_message", json(request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":-1}")).get("error"));
        assertEquals("invalid_message", json(request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":1.5}")).get("error"));
        assertEquals("invalid_request", json(request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":0,\"title\":123}")).get("error"));

        // 越界 / 非 user 目标
        assertEquals("invalid_message", json(request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":99}")).get("error"));
        assertEquals("invalid_message", json(request("POST", "/sessions/" + src + "/fork",
                "{\"messageIndex\":1}")).get("error"));
        // 未知会话
        HttpResponse<String> unknown = request("POST", "/sessions/nope/fork", "{\"messageIndex\":0}");
        assertEquals(404, unknown.statusCode());
        assertEquals("unknown_session", json(unknown).get("error"));
    }

    @Test
    void forkReturnsBusyWhileStreaming() throws Exception {
        startAgentServer();
        String src = createSession();
        seed(src);
        setStreaming(true);
        HttpResponse<String> busy = request("POST", "/sessions/" + src + "/fork", "{\"messageIndex\":0}");
        assertEquals(409, busy.statusCode(), busy.body());
        assertEquals("busy", json(busy).get("error"));
        // 未切换会话
        assertEquals(src, currentSession());
    }
}
