package com.mewcode.remote;

import com.mewcode.agent.Agent;
import com.mewcode.agent.StreamingExecutor;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.remote.protocol.EventEnvelope;
import com.mewcode.remote.protocol.SseHub;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.lang.reflect.Field;
import java.net.http.WebSocket;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * RemoteServer 取消链路集成测试（真实 Javalin + WS cancel + REST /messages）。
 *
 * <p>验证用户报告的两个问题：取消必须落到真正运行 agentLoop 的 Agent 上；取消期间旧 run 未结束前
 * {@code streaming} 仍为 true，第二条消息得到 409 busy，不会出现两个 Agent loop 并行。</p>
 */
class RemoteServerCancelTest {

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
    private WebSocket ws;

    /** 可脚本化的假 LLM：blockForever 时空队列模拟慢流；useTool 时首轮发起 Stubborn 工具调用。 */
    private static final class ScriptedClient implements LlmClient {
        volatile boolean blockForever;
        volatile boolean useTool;
        final AtomicInteger calls = new AtomicInteger();

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
            int n = calls.getAndIncrement();
            var q = new LinkedBlockingQueue<StreamEvent>();
            if (blockForever) return q;
            if (useTool && n == 0) {
                q.add(new StreamEvent.ToolCallComplete("t1", "Stubborn", Map.of()));
                q.add(new StreamEvent.StreamEnd("tool_use", 1, 1));
            } else {
                q.add(new StreamEvent.TextDelta("done"));
                q.add(new StreamEvent.StreamEnd("end_turn", 1, 1));
            }
            return q;
        }

        @Override
        public void setSystemPrompt(String prompt) {}
    }

    /** 无视中断的慢工具：取消后仍坚持到宽限期结束，用来制造「取消中但 Agent 尚未结束」的窗口。 */
    private static final class StubbornTool implements Tool {
        final AtomicInteger invocations = new AtomicInteger();
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);

        @Override public String name() { return "Stubborn"; }
        @Override public String description() { return "ignores interrupts"; }
        @Override public ToolCategory category() { return ToolCategory.READ; }
        @Override public Map<String, Object> schema() {
            return Map.of("name", "Stubborn", "description", "slow",
                    "input_schema", Map.of("type", "object", "properties", Map.of()));
        }

        @Override
        public ToolResult execute(Map<String, Object> args) {
            invocations.incrementAndGet();
            started.countDown();
            while (true) {
                try {
                    release.await();
                    return ToolResult.success("late");
                } catch (InterruptedException ignored) {
                    // 故意不响应中断：验证取消宽限与 busy 保持
                }
            }
        }
    }

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        System.setProperty("user.dir", workDir.toString());
        server = new RemoteServer(List.of(), List.of(), List.of(), "127.0.0.1", false, false);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
        ws = openWs();
    }

    @AfterEach
    void tearDown() {
        try {
            closeWs();
            if (app != null) app.stop();
        } finally {
            System.setProperty("user.dir", previousUserDir);
        }
    }

    // ── 夹具 ────────────────────────────────────────────────────────────

    private WebSocket openWs() throws Exception {
        String wsUrl = baseUrl.replaceFirst("^http", "ws") + "/ws?token=" + token;
        return HTTP.newWebSocketBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .buildAsync(URI.create(wsUrl), new WebSocket.Listener() {
                    @Override
                    public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
                        webSocket.request(1);
                        return null;
                    }
                }).get(5, TimeUnit.SECONDS);
    }

    /** 下行事件统一走 SSE 总线（/ws 只收上行指令）：直接读 SseHub 的补发缓冲，等价于订阅 /events。 */
    private List<EventEnvelope> envelopes() {
        try {
            Field f = RemoteServer.class.getDeclaredField("hub");
            f.setAccessible(true);
            SseHub hub = (SseHub) f.get(server);
            return hub.buffered();
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }

    private void closeWs() {
        if (ws == null) return;
        try {
            ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").get(2, TimeUnit.SECONDS);
        } catch (Exception ignored) {
            ws.abort();
        }
    }

    private HttpResponse<String> postMessage(String content) throws Exception {
        return HTTP.send(HttpRequest.newBuilder(URI.create(baseUrl + "/messages"))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{\"content\":\"" + content + "\"}"))
                .build(), HttpResponse.BodyHandlers.ofString());
    }

    private void sendCancel() throws Exception {
        ws.sendText("{\"type\":\"cancel\"}", true).get(2, TimeUnit.SECONDS);
    }

    private List<Map<String, Object>> framesOfType(String type) {
        var out = new ArrayList<Map<String, Object>>();
        for (var e : envelopes()) {
            if (type.equals(e.type())) {
                out.add(Map.of("type", e.type(), "data", e.data() != null ? e.data() : Map.of()));
            }
        }
        return out;
    }

    private Map<String, Object> waitForFrame(String type, long timeoutMs) throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            var list = framesOfType(type);
            if (!list.isEmpty()) return list.get(list.size() - 1);
            Thread.sleep(20);
        }
        return null;
    }

    private static void awaitTrue(java.util.function.BooleanSupplier condition, long timeoutMs, String message)
            throws Exception {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (condition.getAsBoolean()) return;
            Thread.sleep(20);
        }
        assertTrue(condition.getAsBoolean(), message);
    }

    private static RemoteServerCancelTest.TestAgent buildAgent(ScriptedClient client, ToolRegistry registry, Path dir) {
        var agent = new Agent(client, registry, "anthropic", new ProviderConfig());
        agent.setWorkDir(dir.toString());
        return new RemoteServerCancelTest.TestAgent(agent, new ConversationManager());
    }

    /** Agent + 会话的小捆绑，避免测试里反复声明两个变量。 */
    private record TestAgent(Agent agent, ConversationManager conversation) {}

    // ── 测试 ────────────────────────────────────────────────────────────

    @Test
    void cancelWhileToolRunningKeepsBusyUntilAgentEndsAndRejectsSecondMessage() throws Exception {
        var tool = new StubbornTool();
        var registry = new ToolRegistry();
        registry.register(tool);
        var client = new ScriptedClient();
        client.useTool = true;
        var bundle = buildAgent(client, registry, workDir);
        server.setAgentForTest(bundle.agent(), bundle.conversation(), "cancel-session-tool");

        // 第一条消息：Agent 调用 Stubborn 工具并卡在工具里
        HttpResponse<String> first = postMessage("run");
        assertEquals(202, first.statusCode(), first.body());
        assertTrue(tool.started.await(5, TimeUnit.SECONDS), "Stubborn 工具应已开始执行");
        awaitTrue(server::isStreamingForTest, 2000, "工具执行期间 streaming 应为 true");

        // WS cancel：应取消 Agent（而不是只中断消费线程）
        sendCancel();
        awaitTrue(() -> bundle.agent().isCancelRequested(), 2000, "cancel 应落到 Agent 的取消标志");
        assertTrue(bundle.agent().isRunning(), "工具仍在宽限期内收尾，Agent 应仍在运行");
        assertTrue(server.isStreamingForTest(), "旧 run 未结束前 streaming 必须保持 true");

        // 取消期间第二条消息必须被拒（409 busy）——不会出现两个 Agent loop 并行
        HttpResponse<String> duringCancel = postMessage("second during cancel");
        assertEquals(409, duringCancel.statusCode(), duringCancel.body());
        assertTrue(duringCancel.body().contains("busy"), duringCancel.body());

        // Stubborn 工具无视中断：等 StreamingExecutor 宽限期(1.5s)到点后 loop_complete
        Map<String, Object> loopComplete = waitForFrame("loop_complete", 6000);
        assertNotNull(loopComplete, "取消后应收到 loop_complete，实际帧类型：" + frameTypes());
        assertTrue(tool.invocations.get() >= 1);

        // 工具卡片不能卡在「执行中」：必须下发配对的取消结果
        var toolResults = framesOfType("tool_result");
        assertEquals(1, toolResults.size(), "应有一个配对的 tool_result 帧");
        @SuppressWarnings("unchecked")
        Map<String, Object> tr = (Map<String, Object>) toolResults.get(0).get("data");
        assertEquals("t1", tr.get("toolId"));
        assertEquals(Boolean.TRUE, tr.get("isError"));
        assertEquals(StreamingExecutor.CANCELLED_OUTPUT, tr.get("output"));
        assertTrue(framesOfType("error").isEmpty(), "取消不应产生 error 帧：" + framesOfType("error"));

        // Agent 真正结束（endStreaming）后才释放 busy
        awaitTrue(() -> !server.isStreamingForTest(), 3000, "loop_complete 后 streaming 应恢复 false");
        tool.release.countDown();

        // 取消结束后，新消息可正常开始新一轮
        HttpResponse<String> second = postMessage("second after cancel");
        assertEquals(202, second.statusCode(), second.body());
        awaitTrue(() -> framesOfType("loop_complete").size() >= 2, 5000, "第二轮应正常 loop_complete");
        awaitTrue(() -> !server.isStreamingForTest(), 3000, "第二轮结束后 streaming 应为 false");
        assertEquals(2, client.calls.get(), "两轮各一次 LLM 调用，取消的旧 run 不应继续调用 LLM");
        assertEquals(1, tool.invocations.get(), "第二轮不应再次执行 Stubborn 工具");
        assertEquals(0, framesOfType("error").size(), "整个过程不应出现 error 帧：" + framesOfType("error"));
    }

    @Test
    void cancelWhileWaitingOnLlmStreamEndsPromptlyAndNextMessageRuns() throws Exception {
        var client = new ScriptedClient();
        client.blockForever = true;
        var bundle = buildAgent(client, new ToolRegistry(), workDir);
        server.setAgentForTest(bundle.agent(), bundle.conversation(), "cancel-session-stream");

        HttpResponse<String> first = postMessage("hello");
        assertEquals(202, first.statusCode(), first.body());
        awaitTrue(() -> client.calls.get() >= 1, 5000, "应已进入 LLM 流等待");
        awaitTrue(server::isStreamingForTest, 2000, "LLM 流等待期间 streaming 应为 true");

        long cancelAt = System.nanoTime();
        sendCancel();
        Map<String, Object> loopComplete = waitForFrame("loop_complete", 3000);
        long elapsedMs = (System.nanoTime() - cancelAt) / 1_000_000;
        assertNotNull(loopComplete, "等待慢流时取消应收到 loop_complete，实际帧类型：" + frameTypes());
        assertTrue(elapsedMs < 2000, "取消等待中的流应在 2s 内收尾，实际 " + elapsedMs + "ms");
        assertTrue(framesOfType("error").isEmpty(), "取消不应产生 error 帧：" + framesOfType("error"));
        awaitTrue(() -> !server.isStreamingForTest(), 2000, "取消收尾后 streaming 应为 false");
        assertFalse(bundle.agent().isRunning(), "取消收尾后 Agent 不应仍在运行");

        // 下一轮正常开始并完成：证明取消标志复位、旧 run 不会阻塞新 run
        client.blockForever = false;
        HttpResponse<String> second = postMessage("after cancel");
        assertEquals(202, second.statusCode(), second.body());
        awaitTrue(() -> framesOfType("stream_text").stream().anyMatch(f -> {
            Object data = f.get("data");
            return data instanceof Map<?, ?> m && "done".equals(m.get("text"));
        }), 5000, "下一轮应正常收到流文本");
        awaitTrue(() -> framesOfType("loop_complete").size() >= 2, 5000, "下一轮应正常 loop_complete");
        awaitTrue(() -> !server.isStreamingForTest(), 3000, "下一轮结束后 streaming 应为 false");
        assertEquals(0, framesOfType("error").size(), "整个过程不应出现 error 帧：" + framesOfType("error"));
    }

    @Test
    void messageWithoutConfiguredProviderPublishesErrorAndEndsTurn() throws Exception {
        // 首次启动欢迎页、尚未在设置里配置模型服务：直接点发送不能把界面卡在“任务正在执行…”。
        HttpResponse<String> first = postMessage("你好");
        assertEquals(202, first.statusCode(), first.body());
        Map<String, Object> error = waitForFrame("error", 3000);
        assertNotNull(error, "无 provider 应收到 error 帧，实际帧类型：" + frameTypes());
        assertTrue(String.valueOf(error.get("data")).contains("尚未配置模型服务"),
                "error 文案应提示去设置里配置模型：" + error.get("data"));
        Map<String, Object> loopComplete = waitForFrame("loop_complete", 3000);
        assertNotNull(loopComplete, "无 provider 回合必须补 loop_complete 让界面复位，实际帧类型：" + frameTypes());
        awaitTrue(() -> !server.isStreamingForTest(), 2000, "无 provider 回合不应占用 streaming");
        assertTrue(framesOfType("replay_user").isEmpty(), "无 provider 消息不应落盘/回显成用户消息");

        // 未占用 streaming：再点一次发送仍会被受理并同样快速收尾，不会被 409 busy 卡住。
        HttpResponse<String> second = postMessage("再试一次");
        assertEquals(202, second.statusCode(), second.body());
        awaitTrue(() -> framesOfType("loop_complete").size() >= 2, 3000, "第二次发送也应补 loop_complete");
        assertEquals(2, framesOfType("error").size(), "两次都应给出配置提示");
    }

    private List<Object> frameTypes() {
        var out = new ArrayList<Object>();
        for (var e : envelopes()) out.add(e.type());
        return out;
    }
}
