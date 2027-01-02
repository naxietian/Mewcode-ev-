package com.mewcode.tool.impl;

import com.mewcode.sandbox.SandboxConfig;
import com.mewcode.sandbox.WindowsSandbox;
import com.mewcode.tool.ToolOutput;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

class BashToolTest {

    @AfterEach
    void cleanup() {
        ToolOutput.clear();
    }

    @Test
    void streamsChunksBeforeCompletion() {
        List<String> chunks = new CopyOnWriteArrayList<>();
        ToolOutput.install((text, stream) -> chunks.add(text));

        ToolResult result = new BashTool().execute(Map.of(
                "command", "echo first; sleep 1; echo second",
                "timeout", 15));

        assertFalse(result.isError(), result.output());
        assertTrue(result.output().contains("first"), result.output());
        assertTrue(result.output().contains("second"), result.output());
        // 逐行刷：第一行在上报后就不该再等到命令结束，所以必然 ≥2 块（与 shell 无关）。
        assertTrue(chunks.size() >= 2, "执行期间应至少收到两块增量，实际：" + chunks);
        assertTrue(chunks.stream().anyMatch(c -> c.contains("first")), chunks.toString());
        assertTrue(chunks.stream().anyMatch(c -> c.contains("second")), chunks.toString());
    }

    @Test
    void timeoutKillsHungCommandInsteadOfBlockingForever() {
        long start = System.nanoTime();
        ToolResult result = new BashTool().execute(Map.of(
                "command", "sleep 30",
                "timeout", 1));
        long elapsedMs = (System.nanoTime() - start) / 1_000_000;

        assertTrue(result.isError(), result.output());
        assertTrue(result.output().contains("timed out after 1s"), result.output());
        assertTrue(elapsedMs < 8000, "超时后应快速返回，实际 " + elapsedMs + "ms");
    }

    @Test
    void interruptKillsChildProcessTreeAndReturnsPromptly() throws Exception {
        String marker = "sleep 31";
        AtomicReference<ToolResult> resultRef = new AtomicReference<>();
        CountDownLatch finished = new CountDownLatch(1);
        Thread runner = new Thread(() -> {
            resultRef.set(new BashTool().execute(Map.of(
                    "command", marker,
                    "timeout", 60)));
            finished.countDown();
        }, "bash-interrupt-test");
        // 记录启动前已有的后代进程；BashTool 拉起的 shell 及其 sleep 子进程是之后新出现的后代。
        // 本环境下 ProcessHandle.info().commandLine() 读不到，按 pid 差集识别即可。
        java.util.Set<Long> beforePids = ProcessHandle.current().descendants()
                .map(ProcessHandle::pid)
                .collect(java.util.stream.Collectors.toSet());

        runner.setDaemon(true);
        runner.start();

        List<ProcessHandle> spawned = List.of();
        long findDeadline = System.currentTimeMillis() + 3000;
        while (System.currentTimeMillis() < findDeadline) {
            spawned = ProcessHandle.current().descendants()
                    .filter(h -> !beforePids.contains(h.pid()))
                    .toList();
            if (!spawned.isEmpty()) break;
            Thread.sleep(30);
        }
        // 多等一会儿让 shell 把真正的命令子进程（sleep）拉起来
        Thread.sleep(400);
        spawned = ProcessHandle.current().descendants()
                .filter(h -> !beforePids.contains(h.pid()))
                .toList();
        List<ProcessHandle> tracked = spawned;
        if (tracked.isEmpty()) {
            System.out.println("[BashToolTest] 未在进程树中找到 BashTool 拉起的子进程，仅校验快速返回");
        }

        long interruptAt = System.nanoTime();
        runner.interrupt();
        assertTrue(finished.await(6, TimeUnit.SECONDS), "interrupt 后 BashTool 应快速返回");
        long elapsedMs = (System.nanoTime() - interruptAt) / 1_000_000;

        ToolResult result = resultRef.get();
        assertNotNull(result, "应返回 ToolResult");
        assertTrue(result.isError(), result.output());
        assertTrue(result.output().contains("interrupted"), result.output());
        assertTrue(elapsedMs < 5000, "中断后应快速返回，实际 " + elapsedMs + "ms");

        for (ProcessHandle handle : tracked) {
            long deadline = System.currentTimeMillis() + 3000;
            while (handle.isAlive() && System.currentTimeMillis() < deadline) {
                Thread.sleep(50);
            }
            assertFalse(handle.isAlive(),
                    "中断后子进程树应被强制结束，仍在运行 pid=" + handle.pid());
        }
    }

    @Test
    void windowsSandboxWrapsCommandAndPreservesStreamingAndExitCode() {
        assumeTrue(System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win"),
                "仅在 Windows 上验证 WindowsSandbox 接线");
        WindowsSandbox sandbox = new WindowsSandbox();
        assumeTrue(sandbox.isAvailable(), "Windows 沙箱 helper 不可用（需要 Windows PowerShell 5.1）");

        List<String> chunks = new CopyOnWriteArrayList<>();
        ToolOutput.install((text, stream) -> chunks.add(text));
        BashTool tool = new BashTool();
        tool.setSandbox(sandbox);
        tool.setSandboxConfig(new SandboxConfig(List.of(), List.of(), true));

        ToolResult result = tool.execute(Map.of(
                "command", "echo first; sleep 1; echo second; exit 5",
                "timeout", 30));

        assertFalse(result.isError(), result.output());
        assertTrue(result.output().contains("first"), result.output());
        assertTrue(result.output().contains("second"), result.output());
        assertTrue(result.output().contains("Exit code 5"), "沙箱内退出码应透传: " + result.output());
        assertTrue(chunks.size() >= 2, "沙箱包装后仍应流式分块上报，实际：" + chunks);
        assertTrue(chunks.stream().anyMatch(c -> c.contains("first")), chunks.toString());
        assertTrue(chunks.stream().anyMatch(c -> c.contains("second")), chunks.toString());
    }
}
