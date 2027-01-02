package com.mewcode.sandbox;

import com.mewcode.tool.ToolOutput;
import com.mewcode.tool.ToolResult;
import com.mewcode.tool.impl.BashTool;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * Windows Job Object 沙箱的真实集成测试（非 Windows / helper 不可用时跳过）。
 *
 * <p>所有用例都真正启动 PowerShell helper 并创建 Job Object 运行子进程，不 mock 内核语义。
 */
class WindowsSandboxTest {

    private static final Path POWERSHELL = WindowsSandbox.powershellPath();
    private static final List<String> POWERSHELL_SHELL =
            List.of(POWERSHELL.toString(), "-NoProfile", "-NonInteractive", "-Command");

    private final WindowsSandbox sandbox = new WindowsSandbox();

    @BeforeEach
    void requireWindowsSandbox() {
        assumeTrue(System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win"),
                "仅在 Windows 上运行 Job Object 集成测试");
        assumeTrue(sandbox.isAvailable(), "Windows 沙箱 helper 不可用（需要 Windows PowerShell 5.1）");
    }

    @AfterEach
    void cleanupToolOutput() {
        ToolOutput.clear();
    }

    // ------------------------------------------------------------------
    // helper 层：sandbox.prepare(...) 直接驱动真实 Job Object
    // ------------------------------------------------------------------

    @Test
    void exitCodeStdoutStderrAndWorkingDirectory() throws Exception {
        Path workDir = Files.createTempDirectory("mewcode-sandbox-cwd-");
        try {
            SandboxConfig cfg = new SandboxConfig(List.of(workDir.toString()), List.of(), true);
            Run run = runViaHelper(List.of("cmd.exe", "/c"),
                    "echo out & echo err 1>&2 & echo probe>probe.txt & cd & exit /b 7",
                    cfg, workDir);

            assertEquals(7, run.exit, "退出码应原样透传; stderr=" + run.err);
            assertTrue(run.out.contains("out"), "stdout 应包含子进程输出: " + run.out);
            assertFalse(run.out.contains("err"), "stderr 不应混入 stdout: " + run.out);
            assertTrue(run.err.contains("err"), "stderr 应单独转发: " + run.err);
            assertTrue(Files.isRegularFile(workDir.resolve("probe.txt")),
                    "子进程应在指定工作目录内创建文件");
            assertTrue(run.out.toLowerCase(Locale.ROOT)
                            .replace("/", "\\").contains(workDir.toString().toLowerCase(Locale.ROOT)),
                    "子进程当前目录应为 " + workDir + "，实际 stdout=" + run.out);
        } finally {
            deleteQuietly(workDir);
        }
    }

    @Test
    void argumentsArePassedVerbatimWithoutShellConcatenation() throws Exception {
        // 用一个独立的 Java 程序（ArgEcho）回显 argv：不依赖 Git Bash / 具体 shell，
        // 验证 helper 的 Windows argv 引用规则对空格、引号、反斜杠都原样传递。
        String javaExe = Path.of(System.getProperty("java.home"), "bin", "java.exe").toString();
        List<String> shell = new ArrayList<>(List.of(
                javaExe, "-cp", System.getProperty("java.class.path"),
                "com.mewcode.sandbox.ArgEcho", "a b", "c\"d", "e\\"));
        // prepare 会把 command 追加为最后一个参数
        Run run = runViaHelper(shell, "tail arg", new SandboxConfig(List.of(), List.of(), true),
                Path.of(System.getProperty("user.dir")));

        assertEquals(0, run.exit, "stderr=" + run.err + " stdout=" + run.out);
        assertTrue(run.out.contains("count=4"), "应收到 4 个参数，实际: " + run.out);
        assertTrue(run.out.contains("[a b]"), "带空格参数应原样传递: " + run.out);
        assertTrue(run.out.contains("[c\"d]"), "带引号参数应原样传递: " + run.out);
        assertTrue(run.out.contains("[e\\]"), "带尾部反斜杠的参数应原样传递: " + run.out);
        assertTrue(run.out.contains("[tail arg]"), "末尾 command 参数应原样传递: " + run.out);
    }

    @Test
    void processLimitEnforcedByJobObject() throws Exception {
        // Job 里已有根 PowerShell 进程，maxProcesses=2 时只允许再起 1 个进程
        SandboxConfig cfg = new SandboxConfig(List.of(), List.of(), true, 2, 0, 0);
        String script = "$ok=0; $fail=0; 1..3 | ForEach-Object { try { "
                + "Start-Process -FilePath cmd.exe -ArgumentList '/c','ping -n 10 127.0.0.1 >nul' "
                + "-WindowStyle Hidden -ErrorAction Stop; $ok++ } catch { $fail++ } }; "
                + "Write-Output ('ok=' + $ok + ' fail=' + $fail)";
        Run run = runViaHelper(POWERSHELL_SHELL, script, cfg, Path.of(System.getProperty("user.dir")));

        assertTrue(run.out.contains("fail=2"), "超过进程上限的创建应失败，实际 stdout=" + run.out
                + " stderr=" + run.err);
        assertTrue(run.out.contains("ok=1"), "上限内应允许创建 1 个子进程，实际 stdout=" + run.out);
    }

    @Test
    void memoryLimitEnforcedByJobObject() throws Exception {
        SandboxConfig cfg = new SandboxConfig(List.of(), List.of(), true, 0, 160, 0);
        String script = "try { $a = New-Object byte[] (300MB); Write-Output 'allocated' } "
                + "catch { Write-Output 'alloc-failed' }";
        Run run = runViaHelper(POWERSHELL_SHELL, script, cfg, Path.of(System.getProperty("user.dir")));

        assertFalse(run.out.contains("allocated"),
                "160MB 作业上限下 300MB 分配不应成功: stdout=" + run.out + " stderr=" + run.err);
        assertTrue(run.out.contains("alloc-failed"), "应进入分配失败分支，实际 stdout=" + run.out
                + " stderr=" + run.err);
    }

    @Test
    void cpuTimeLimitTerminatesBusyLoop() throws Exception {
        SandboxConfig cfg = new SandboxConfig(List.of(), List.of(), true, 0, 0, 1500);
        long start = System.nanoTime();
        Run run = runViaHelper(POWERSHELL_SHELL, "$x=0; while($true){$x++}", cfg,
                Path.of(System.getProperty("user.dir")));
        long elapsedMs = (System.nanoTime() - start) / 1_000_000;

        assertTrue(elapsedMs < 20_000, "CPU 时间上限应触发作业终止，实际耗时 " + elapsedMs + "ms");
        assertTrue(run.exit != 0, "CPU 超限应返回非零退出码: " + run.exit);
        assertTrue(run.err.contains("CPU time limit"), "stderr 应说明 CPU 上限触发: " + run.err);
    }

    @Test
    void backgroundChildIsKilledWhenCommandExits() throws Exception {
        String script = "$p = Start-Process -FilePath ping.exe -ArgumentList '-n','60','127.0.0.1' "
                + "-WindowStyle Hidden -PassThru; Write-Output ('bgpid=' + $p.Id)";
        Run run = runViaHelper(POWERSHELL_SHELL, script,
                new SandboxConfig(List.of(), List.of(), true), Path.of(System.getProperty("user.dir")));

        Matcher m = Pattern.compile("bgpid=(\\d+)").matcher(run.out);
        assertTrue(m.find(), "应打印后台子进程 PID: " + run.out + " stderr=" + run.err);
        long bgPid = Long.parseLong(m.group(1));
        assertTrue(waitUntil(() -> ProcessHandle.of(bgPid).map(h -> !h.isAlive()).orElse(true), 5000),
                "命令退出后 Job 内后台子进程应被终止 pid=" + bgPid);
    }

    @Test
    void parentExitTerminatesJobViaWatchdog() throws Exception {
        // 用一个独立的 dummy 进程模拟"父进程"；helper 的 watchdog 在它退出后终止整个作业
        Process dummy = new ProcessBuilder("ping.exe", "-n", "60", "127.0.0.1")
                .redirectOutput(ProcessBuilder.Redirect.DISCARD)
                .redirectError(ProcessBuilder.Redirect.DISCARD)
                .start();
        SandboxLaunch launch = null;
        Process helper = null;
        try {
            Path workDir = Path.of(System.getProperty("user.dir"));
            launch = sandbox.prepareForParent(List.of("cmd.exe", "/c"),
                    "echo started & ping -n 60 127.0.0.1 >nul",
                    new SandboxConfig(List.of(), List.of(), true), workDir.toString(), dummy.pid());
            helper = new ProcessBuilder(launch.argv()).start();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            ByteArrayOutputStream err = new ByteArrayOutputStream();
            Thread outPump = pump(helper.getInputStream(), out);
            Thread errPump = pump(helper.getErrorStream(), err);

            assertTrue(waitUntil(() -> out.toString(StandardCharsets.UTF_8).contains("started"), 15_000),
                    "沙箱命令应已启动; stdout=" + out + " stderr=" + err);
            Thread.sleep(600);
            List<ProcessHandle> descendants = helper.descendants().toList();
            assertFalse(descendants.isEmpty(), "应能观察到 helper 的子进程树");

            dummy.destroyForcibly();
            dummy.waitFor(5, TimeUnit.SECONDS);
            assertTrue(helper.waitFor(15, TimeUnit.SECONDS),
                    "父进程退出后 watchdog 应终止作业并让 helper 退出; stdout=" + out + " stderr=" + err);
            outPump.join(3000);
            errPump.join(3000);

            for (ProcessHandle h : descendants) {
                long pid = h.pid();
                assertTrue(waitUntil(() -> ProcessHandle.of(pid).map(p -> !p.isAlive()).orElse(true), 5000),
                        "父进程退出后作业内进程应被终止 pid=" + pid);
            }
        } finally {
            dummy.destroyForcibly();
            if (helper != null) {
                helper.destroyForcibly();
            }
            if (launch != null) {
                launch.cleanup();
            }
        }
    }

    @Test
    void wrapCompatibilityReturnsRunnableCommandString() throws Exception {
        String wrapped = sandbox.wrap("Write-Output 'wrapped-ok'",
                new SandboxConfig(List.of(), List.of(), true));
        Process p = new ProcessBuilder(POWERSHELL.toString(), "-NoProfile", "-NonInteractive", "-Command", wrapped)
                .redirectErrorStream(true)
                .start();
        String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
        assertTrue(p.waitFor(30, TimeUnit.SECONDS), "wrap 命令应在超时内结束");
        assertEquals(0, p.exitValue(), "wrap 命令应成功，输出: " + out);
        assertTrue(out.contains("wrapped-ok"), "wrap 命令应经 Job Object 执行，输出: " + out);
    }

    // ------------------------------------------------------------------
    // BashTool 集成：流式输出、工作目录、退出码、取消、超时
    // ------------------------------------------------------------------

    @Test
    void bashToolRunsInSandboxWithStreamingAndWorkDir() throws Exception {
        Path workDir = Files.createTempDirectory("mewcode-sandbox-bash-");
        try {
            List<String> chunks = new java.util.concurrent.CopyOnWriteArrayList<>();
            ToolOutput.install((text, stream) -> chunks.add(text));
            BashTool tool = new BashTool(workDir.toString());
            tool.setSandbox(sandbox);
            tool.setSandboxConfig(new SandboxConfig(List.of(workDir.toString()), List.of(), true));

            ToolResult result = tool.execute(Map.of(
                    "command", "echo first; echo marker > marker.txt; sleep 1; echo second; exit 3",
                    "timeout", 30));

            assertFalse(result.isError(), result.output());
            assertTrue(result.output().contains("first"), result.output());
            assertTrue(result.output().contains("second"), result.output());
            assertTrue(result.output().contains("Exit code 3"), "应透传退出码: " + result.output());
            assertTrue(Files.isRegularFile(workDir.resolve("marker.txt")),
                    "工作目录应作用于沙箱内子进程");
            assertTrue(chunks.size() >= 2, "沙箱内命令也应流式分块上报，实际：" + chunks);
            assertTrue(chunks.stream().anyMatch(c -> c.contains("first")), chunks.toString());
            assertTrue(chunks.stream().anyMatch(c -> c.contains("second")), chunks.toString());
        } finally {
            deleteQuietly(workDir);
        }
    }

    @Test
    void bashToolInterruptKillsSandboxTreeAndLeavesNoOrphans() throws Exception {
        BashTool tool = new BashTool();
        tool.setSandbox(sandbox);
        tool.setSandboxConfig(new SandboxConfig(List.of(), List.of(), true));
        CountDownLatch started = new CountDownLatch(1);
        Set<Long> beforePids = ProcessHandle.current().descendants()
                .map(ProcessHandle::pid).collect(Collectors.toSet());
        AtomicReference<ToolResult> resultRef = new AtomicReference<>();
        CountDownLatch finished = new CountDownLatch(1);
        Thread runner = new Thread(() -> {
            // ToolOutput 按线程隔离，sink 必须安装在真正执行 BashTool 的线程上
            ToolOutput.install((text, stream) -> {
                if (text.contains("started")) {
                    started.countDown();
                }
            });
            try {
                resultRef.set(tool.execute(Map.of(
                        "command", "echo started; ping -n 60 127.0.0.1",
                        "timeout", 60)));
            } finally {
                ToolOutput.clear();
                finished.countDown();
            }
        }, "sandbox-interrupt-test");
        runner.setDaemon(true);
        runner.start();
        try {
            assertTrue(started.await(20, TimeUnit.SECONDS), "沙箱内命令应已开始输出 started");
            Thread.sleep(600);
            List<ProcessHandle> tracked = ProcessHandle.current().descendants()
                    .filter(h -> !beforePids.contains(h.pid()))
                    .toList();
            assertFalse(tracked.isEmpty(), "应能观察到沙箱 helper/shell/ping 进程树");

            long interruptAt = System.nanoTime();
            runner.interrupt();
            assertTrue(finished.await(6, TimeUnit.SECONDS), "interrupt 后 BashTool 应快速返回");
            long elapsedMs = (System.nanoTime() - interruptAt) / 1_000_000;

            ToolResult result = resultRef.get();
            assertNotNull(result);
            assertTrue(result.isError(), result.output());
            assertTrue(result.output().contains("interrupted"), result.output());
            assertTrue(elapsedMs < 5000, "中断后应快速返回，实际 " + elapsedMs + "ms");

            for (ProcessHandle handle : tracked) {
                long pid = handle.pid();
                assertTrue(waitUntil(() -> ProcessHandle.of(pid).map(h -> !h.isAlive()).orElse(true), 5000),
                        "取消后沙箱内进程应被 Job Object/kill 清理，仍在运行 pid=" + pid);
            }
            assertTrue(waitUntil(() -> ProcessHandle.current().descendants()
                            .filter(h -> !beforePids.contains(h.pid())).findAny().isEmpty(), 5000),
                    "取消后不应遗留后代进程（无孤儿）");
        } finally {
            // 断言失败时也要让 runner 走中断路径并等待清理，避免 60s 命令残留污染后续用例
            runner.interrupt();
            runner.join(8000);
        }
    }

    @Test
    void bashToolTimeoutKillsSandboxTree() throws Exception {
        BashTool tool = new BashTool();
        tool.setSandbox(sandbox);
        tool.setSandboxConfig(new SandboxConfig(List.of(), List.of(), true));
        Set<Long> beforePids = ProcessHandle.current().descendants()
                .map(ProcessHandle::pid).collect(Collectors.toSet());
        long start = System.nanoTime();
        ToolResult result = tool.execute(Map.of(
                "command", "ping -n 60 127.0.0.1",
                "timeout", 3));
        long elapsedMs = (System.nanoTime() - start) / 1_000_000;

        assertTrue(result.isError(), result.output());
        assertTrue(result.output().contains("timed out after 3s"), result.output());
        assertTrue(elapsedMs < 10_000, "超时后应快速返回并清理，实际 " + elapsedMs + "ms");
        assertTrue(waitUntil(() -> ProcessHandle.current().descendants()
                        .filter(h -> !beforePids.contains(h.pid())).findAny().isEmpty(), 5000),
                "超时后不应遗留后代进程");
    }

    // ------------------------------------------------------------------
    // 工具方法
    // ------------------------------------------------------------------

    private record Run(int exit, String out, String err, long ms) {}

    private Run runViaHelper(List<String> shell, String command, SandboxConfig cfg, Path workDir)
            throws Exception {
        SandboxLaunch launch = sandbox.prepare(shell, command, cfg, workDir.toString());
        long start = System.nanoTime();
        try {
            Process p = new ProcessBuilder(launch.argv()).start();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            ByteArrayOutputStream err = new ByteArrayOutputStream();
            Thread outPump = pump(p.getInputStream(), out);
            Thread errPump = pump(p.getErrorStream(), err);
            boolean finished = p.waitFor(60, TimeUnit.SECONDS);
            if (!finished) {
                p.destroyForcibly();
                p.waitFor(5, TimeUnit.SECONDS);
            }
            outPump.join(5000);
            errPump.join(5000);
            long ms = (System.nanoTime() - start) / 1_000_000;
            return new Run(p.isAlive() ? -999 : p.exitValue(),
                    out.toString(StandardCharsets.UTF_8), err.toString(StandardCharsets.UTF_8), ms);
        } finally {
            launch.cleanup();
        }
    }

    private static Thread pump(InputStream in, OutputStream out) {
        Thread t = new Thread(() -> {
            try {
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                }
            } catch (IOException ignored) {
                // 进程被终止导致管道关闭
            }
        }, "sandbox-test-pump");
        t.setDaemon(true);
        t.start();
        return t;
    }

    private static boolean waitUntil(java.util.function.BooleanSupplier condition, long timeoutMs)
            throws InterruptedException {
        long deadline = System.currentTimeMillis() + timeoutMs;
        while (System.currentTimeMillis() < deadline) {
            if (condition.getAsBoolean()) {
                return true;
            }
            Thread.sleep(50);
        }
        return condition.getAsBoolean();
    }

    private static void deleteQuietly(Path dir) {
        try (var walk = Files.walk(dir)) {
            walk.sorted(java.util.Comparator.reverseOrder()).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (IOException ignored) {
                }
            });
        } catch (IOException ignored) {
        }
    }
}
