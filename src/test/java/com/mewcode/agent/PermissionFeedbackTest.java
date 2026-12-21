package com.mewcode.agent;

import com.mewcode.conversation.ToolPairing;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.permission.PermissionMode;
import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.jupiter.api.Assertions.*;

class PermissionFeedbackTest {

    private final AtomicBoolean executed = new AtomicBoolean();
    /** 最近一次审批请求里下发的「始终允许」预览，供预览 == 落盘规则断言使用。 */
    private volatile String lastPreview;

    private final Tool bash = new Tool() {
        @Override public String name() { return "Bash"; }
        @Override public String description() { return ""; }
        @Override public ToolCategory category() { return ToolCategory.COMMAND; }
        @Override public Map<String, Object> schema() { return Map.of(); }
        @Override public ToolResult execute(Map<String, Object> args) {
            executed.set(true);
            return new ToolResult("pushed", false);
        }
    };

    /** 执行一次需要确认的调用，用 reply 答复确认请求，返回工具结果和界面收到的结果事件 */
    private Object[] runWithReply(Path tmpDir, PermissionReply reply) throws Exception {
        return runWithReply(tmpDir, "git push origin main", "Bash(git push origin main)", reply);
    }

    /** 同上，可指定需确认的命令与 ask 规则（用于验证截断后的预览与保存规则）。 */
    private Object[] runWithReply(Path tmpDir, String command, String askRule,
                                  PermissionReply reply) throws Exception {
        Path rulesDir = tmpDir.resolve(".mewcode");
        Files.createDirectories(rulesDir);
        Files.writeString(rulesDir.resolve("permissions.yaml"),
                "- rule: \"" + askRule + "\"\n  effect: ask\n");
        var checker = new PermissionChecker(PermissionMode.DEFAULT, tmpDir);
        var registry = new ToolRegistry();
        registry.register(bash);
        var queue = new LinkedBlockingQueue<AgentEvent>(64);
        var executor = new StreamingExecutor(registry, checker, null, queue);

        var resultFuture = CompletableFuture.supplyAsync(() -> executor.executeAll(List.of(
                new StreamingExecutor.ToolCallInfo("t1", "Bash", Map.of("command", command)))));

        AgentEvent.ToolResultEvent uiResult = null;
        boolean asked = false;
        while (uiResult == null) {
            var ev = queue.poll(5, TimeUnit.SECONDS);
            assertNotNull(ev, "executor produced no event in time");
            if (ev instanceof AgentEvent.PermissionRequestEvent p) {
                asked = true;
                lastPreview = p.patternPreview();
                p.future().complete(reply);
            } else if (ev instanceof AgentEvent.ToolResultEvent r) {
                uiResult = r;
            }
        }
        assertTrue(asked, "ask rule should trigger a permission request");
        var results = resultFuture.get(5, TimeUnit.SECONDS);
        return new Object[]{results.getFirst(), uiResult};
    }

    @Test
    void denyWithFeedbackIsSentToModel(@TempDir Path tmpDir) throws Exception {
        var got = runWithReply(tmpDir,
                new PermissionReply(PermissionResponse.DENY, "  push to a feature branch instead  "));
        var result = (StreamingExecutor.ToolExecResult) got[0];
        var uiResult = (AgentEvent.ToolResultEvent) got[1];

        String want = ToolPairing.REJECTED_TOOL_RESULT
                + " To tell you how to proceed, the user said:\npush to a feature branch instead";
        assertEquals(want, result.output());
        assertTrue(result.isError());
        assertEquals(want, uiResult.output(), "UI and model should see the same rejection text");
        assertFalse(executed.get(), "tool must not run after denial");
    }

    @Test
    void denyWithoutFeedbackKeepsPlainRejection(@TempDir Path tmpDir) throws Exception {
        var got = runWithReply(tmpDir, PermissionReply.of(PermissionResponse.DENY));
        var result = (StreamingExecutor.ToolExecResult) got[0];
        assertEquals(ToolPairing.REJECTED_TOOL_RESULT, result.output());
        assertFalse(executed.get());
    }

    @Test
    void allowIgnoresFeedbackAndRunsTool(@TempDir Path tmpDir) throws Exception {
        var got = runWithReply(tmpDir, PermissionReply.of(PermissionResponse.ALLOW));
        var result = (StreamingExecutor.ToolExecResult) got[0];
        assertEquals("pushed", result.output());
        assertTrue(executed.get());
    }

    @Test
    void rejectedToolResultHelper() {
        assertEquals(ToolPairing.REJECTED_TOOL_RESULT, ToolPairing.rejectedToolResult(null));
        assertEquals(ToolPairing.REJECTED_TOOL_RESULT, ToolPairing.rejectedToolResult("   "));
        assertTrue(ToolPairing.rejectedToolResult("用 git mv").endsWith("the user said:\n用 git mv"));
    }

    @Test
    void allowAlwaysPreviewMatchesTheRuleThatIsSaved(@TempDir Path tmpDir) throws Exception {
        String command = "git push origin main --force-with-lease --no-verify --tags --atomic";
        assertTrue(command.length() > 60, "测试命令必须超过 60 字以覆盖截断分支");
        String expected = command.substring(0, 60) + "*";

        var got = runWithReply(tmpDir, command, "Bash(git push *)",
                PermissionReply.of(PermissionResponse.ALLOW_ALWAYS));

        assertEquals("pushed", ((StreamingExecutor.ToolExecResult) got[0]).output());
        assertTrue(executed.get());
        // 用户点「始终允许」前看到的预览，必须就是实际写进本地规则文件的模式
        assertEquals(expected, lastPreview, "patternPreview 必须与实际保存的规则一致");
        // SnakeYAML 会把长规则折行，先把空白归一再比对，避免断言受排版影响
        String local = Files.readString(tmpDir.resolve(".mewcode").resolve("permissions.local.yaml"))
                .replaceAll("\\s+", " ");
        assertTrue(local.contains("Bash(" + expected + ")"),
                "本地规则文件应包含预览中的模式，实际内容：" + local);
        // 把保存的本地规则原样搬进一个没有 ask 规则干扰的干净项目根，验证它真的生效：
        // 项目级 ask 规则按 deny > ask > allow 裁决会压过本地 allow，所以不能直接用原项目根复查
        Path cleanRoot = Files.createTempDirectory(tmpDir, "clean-root");
        Files.createDirectories(cleanRoot.resolve(".mewcode"));
        Files.copy(tmpDir.resolve(".mewcode").resolve("permissions.local.yaml"),
                cleanRoot.resolve(".mewcode").resolve("permissions.local.yaml"));
        var fresh = new PermissionChecker(PermissionMode.DEFAULT, cleanRoot);
        assertEquals(PermissionMode.Decision.ALLOW,
                fresh.check(bash, Map.of("command", command)).decision(),
                "保存的规则应放行原命令");
        // 同一 60 字前缀的其它命令也命中预览模式；前缀不同的仍需询问
        assertEquals(PermissionMode.Decision.ALLOW,
                fresh.check(bash, Map.of("command", command.substring(0, 60) + " --notes=release"))
                        .decision());
        assertEquals(PermissionMode.Decision.ASK,
                fresh.check(bash, Map.of("command", "git push origin dev")).decision());
    }

    @Test
    void allowPreviewIsStillSentWhenOnlyAllowedOnce(@TempDir Path tmpDir) throws Exception {
        // 普通 ALLOW 也要带预览：前端在点按钮之前就要展示「始终允许会记住什么」
        var got = runWithReply(tmpDir, "git push origin main", "Bash(git push origin main)",
                PermissionReply.of(PermissionResponse.ALLOW));
        assertEquals("pushed", ((StreamingExecutor.ToolExecResult) got[0]).output());
        assertEquals("git push origin main*", lastPreview);
    }
}
