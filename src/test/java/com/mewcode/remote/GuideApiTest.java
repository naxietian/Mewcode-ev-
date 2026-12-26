package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.tool.ToolRegistry;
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
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.LinkedBlockingQueue;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@code POST /messages {guide:true}} 契约：运行中纯文本引导 202 入队且不占用 streaming，
 * 带图片/附件或空文本 400 invalid_guide，非运行中 409 not_running，普通消息仍 409 busy。
 */
class GuideApiTest {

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
    private FakeAgent fake;

    private static final class NoopClient implements LlmClient {
        @Override public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            return new LinkedBlockingQueue<>();
        }
        @Override public void setSystemPrompt(String prompt) {}
    }

    /** 假的 Agent：不跑真实循环，但走真实 startAgentRun / consumeAgentEvents / endStreaming 路径。 */
    private static final class FakeAgent extends Agent {
        final BlockingQueue<AgentEvent> queue = new LinkedBlockingQueue<>();
        final List<String> guides = new CopyOnWriteArrayList<>();
        volatile boolean running;

        FakeAgent() {
            super(new NoopClient(), new ToolRegistry(), "anthropic", new ProviderConfig());
        }
        @Override public BlockingQueue<AgentEvent> run(ConversationManager conv) {
            running = true;
            return queue;
        }
        @Override public boolean isRunning() { return running; }
        @Override public boolean queueGuide(String text) {
            guides.add(text);
            return true;
        }
        @Override public void cancel() {}
    }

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

        ProviderConfig p = new ProviderConfig();
        p.setName("Test");
        p.setProtocol("openai-compat");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setApiKey("sk-test");
        p.setModel("test-model");
        p.setContextWindow(128_000);
        p.setMaxOutputTokens(1024);
        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1", false, false);
        fake = new FakeAgent();
        server.setAgentForTest(fake, new ConversationManager(), "guide-sess");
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

    private HttpResponse<String> post(String path, String body) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        return HTTP.send(req, HttpResponse.BodyHandlers.ofString());
    }

    private Map<String, Object> json(HttpResponse<String> response) throws Exception {
        return JSON.readValue(response.body(), new TypeReference<>() {});
    }

    private void await(java.util.function.BooleanSupplier condition, String message) throws Exception {
        long deadline = System.currentTimeMillis() + 4000;
        while (!condition.getAsBoolean() && System.currentTimeMillis() < deadline) Thread.sleep(15);
        assertTrue(condition.getAsBoolean(), message);
    }

    @Test
    void guideIsAcceptedWhileRunningWithoutOccupyingNewTurn() throws Exception {
        HttpResponse<String> start = post("/messages", "{\"content\":\"hi\"}");
        assertEquals(202, start.statusCode(), start.body());
        await(() -> fake.running && server.isStreamingForTest(), "普通消息应进入执行态");

        HttpResponse<String> guide = post("/messages", "{\"content\":\"改为回答 GUIDE-OK\",\"guide\":true}");
        assertEquals(202, guide.statusCode(), guide.body());
        assertEquals(Boolean.TRUE, json(guide).get("accepted"));
        assertEquals(Boolean.TRUE, json(guide).get("guide"));
        assertEquals(List.of("改为回答 GUIDE-OK"), fake.guides, "引导文本应交给运行中的 Agent 入队");
        assertTrue(server.isStreamingForTest(), "引导不应结束/重开 streaming（回合仍在继续）");

        // 引导期间普通消息仍被拒绝，不能并发两个 Agent loop
        HttpResponse<String> normal = post("/messages", "{\"content\":\"another\"}");
        assertEquals(409, normal.statusCode(), normal.body());
        assertEquals("busy", json(normal).get("error"));

        // 结束当前回合
        fake.queue.add(new AgentEvent.LoopComplete(1));
        await(() -> !server.isStreamingForTest(), "LoopComplete 后应释放 streaming");

        // 空闲后引导被拒（调用方应改为普通发送）
        HttpResponse<String> idle = post("/messages", "{\"content\":\"late\",\"guide\":true}");
        assertEquals(409, idle.statusCode(), idle.body());
        assertEquals("not_running", json(idle).get("error"));
        assertEquals(1, fake.guides.size(), "空闲拒绝不应把引导交给 Agent");
        assertFalse(fake.guides.contains("late"));
    }

    @Test
    void guideRejectsNonTextPayloads() throws Exception {
        HttpResponse<String> start = post("/messages", "{\"content\":\"hi\"}");
        assertEquals(202, start.statusCode(), start.body());
        await(() -> fake.running && server.isStreamingForTest(), "普通消息应进入执行态");

        HttpResponse<String> empty = post("/messages", "{\"content\":\"   \",\"guide\":true}");
        assertEquals(400, empty.statusCode(), empty.body());
        assertEquals("invalid_guide", json(empty).get("error"));

        HttpResponse<String> withImage = post("/messages",
                "{\"content\":\"看图\",\"guide\":true,\"images\":[{\"media_type\":\"image/png\",\"data\":\"aGVsbG8=\"}]}");
        assertEquals(400, withImage.statusCode(), withImage.body());
        assertEquals("invalid_guide", json(withImage).get("error"));

        HttpResponse<String> withAttachment = post("/messages",
                "{\"content\":\"看文件\",\"guide\":true,\"attachments\":[{\"id\":\"x\"}]}");
        assertEquals(400, withAttachment.statusCode(), withAttachment.body());
        assertEquals("invalid_guide", json(withAttachment).get("error"));

        assertTrue(fake.guides.isEmpty(), "非法引导不应入队，实际：" + fake.guides);

        fake.queue.add(new AgentEvent.LoopComplete(1));
        await(() -> !server.isStreamingForTest(), "LoopComplete 后应释放 streaming");
    }
}
