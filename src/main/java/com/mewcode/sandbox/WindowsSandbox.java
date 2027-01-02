package com.mewcode.sandbox;

import com.mewcode.tool.impl.ShellResolver;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;

/**
 * Windows Job Object 沙箱实现。
 *
 * <p>通过 PowerShell 5.1 + 内嵌 C# helper（{@code windows-sandbox-helper.ps1}）创建 Job Object，
 * 把命令的 shell 进程以挂起状态创建、加入作业后再恢复执行。作业启用：
 * <ul>
 *   <li>{@code JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE}：helper 退出/被杀/取消/超时后，作业内所有进程立即终止；</li>
 *   <li>{@code JOB_OBJECT_LIMIT_ACTIVE_PROCESS}：进程数上限（{@link SandboxConfig#getMaxProcesses()}）；</li>
 *   <li>{@code JOB_OBJECT_LIMIT_JOB_MEMORY}：作业提交内存上限（{@link SandboxConfig#getMemoryLimitMb()}）；</li>
 *   <li>{@code JOB_OBJECT_LIMIT_JOB_TIME}：作业用户态 CPU 时间上限（{@link SandboxConfig#getCpuLimitMs()}）。</li>
 * </ul>
 * 另外携带父进程 PID：Java 进程退出后 helper 会终止作业，避免孤儿进程。
 *
 * <p><b>能力边界</b>：Job Object 只提供资源与生命周期隔离，<b>不提供文件系统写入隔离与网络隔离</b>，
 * 因此 {@link #restrictsFilesystem()} / {@link #restrictsNetwork()} 返回 {@code false}，
 * {@code allowWrite/denyWrite/networkEnabled} 在该实现下不生效（如实上报到状态与文档）。
 * 采用 Job Object 而非 AppContainer 是有意取舍：AppContainer 需要包身份、能力声明与文件系统 ACL 授权，
 * 实现复杂度与误伤风险高，当前版本不做。
 */
public class WindowsSandbox implements Sandbox {

    /** 默认进程数上限（可被 SandboxConfig#getMaxProcesses() 覆盖）。 */
    public static final int DEFAULT_MAX_PROCESSES = 64;
    /** 默认作业内存上限 MB（可被 SandboxConfig#getMemoryLimitMb() 覆盖）。 */
    public static final long DEFAULT_MEMORY_LIMIT_MB = 4096;
    /** 默认不额外限制 CPU 时间，由 BashTool 的命令超时兜底（可被 SandboxConfig#getCpuLimitMs() 覆盖）。 */
    public static final long DEFAULT_CPU_LIMIT_MS = 0;

    private static final String HELPER_RESOURCE = "/com/mewcode/sandbox/windows-sandbox-helper.ps1";

    private static volatile Path extractedHelper;

    private final int defaultMaxProcesses;
    private final long defaultMemoryLimitMb;
    private final long defaultCpuLimitMs;

    public WindowsSandbox() {
        this(DEFAULT_MAX_PROCESSES, DEFAULT_MEMORY_LIMIT_MB, DEFAULT_CPU_LIMIT_MS);
    }

    public WindowsSandbox(int defaultMaxProcesses, long defaultMemoryLimitMb, long defaultCpuLimitMs) {
        this.defaultMaxProcesses = Math.max(0, defaultMaxProcesses);
        this.defaultMemoryLimitMb = Math.max(0, defaultMemoryLimitMb);
        this.defaultCpuLimitMs = Math.max(0, defaultCpuLimitMs);
    }

    @Override
    public String driverName() {
        return "job-object";
    }

    @Override
    public boolean restrictsFilesystem() {
        return false;
    }

    @Override
    public boolean restrictsNetwork() {
        return false;
    }

    @Override
    public boolean isAvailable() {
        return isWindows()
                && Files.isRegularFile(powershellPath())
                && WindowsSandbox.class.getResource(HELPER_RESOURCE) != null;
    }

    @Override
    public SandboxLaunch prepare(List<String> shellCommand, String command, SandboxConfig config,
                                 String workingDirectory) {
        return prepareForParent(shellCommand, command, config, workingDirectory, ProcessHandle.current().pid());
    }

    /** 包内可见：允许测试注入 parentPid 以验证父进程 watchdog。 */
    SandboxLaunch prepareForParent(List<String> shellCommand, String command, SandboxConfig config,
                                   String workingDirectory, long parentPid) {
        List<String> argv = new ArrayList<>(shellCommand);
        argv.add(command);
        String cwd = workingDirectory == null
                ? null
                : Path.of(workingDirectory).toAbsolutePath().normalize().toString();
        Path payload = writePayload(argv, cwd, config, parentPid);
        try {
            return new SandboxLaunch(helperArgv(payload), List.of(payload));
        } catch (RuntimeException e) {
            try {
                Files.deleteIfExists(payload);
            } catch (IOException ignored) {
                // 清理失败不覆盖原始异常
            }
            throw e;
        }
    }

    @Override
    public String wrap(String command, SandboxConfig config) {
        List<String> argv = new ArrayList<>(ShellResolver.command());
        argv.add(command);
        String cwd = Path.of(System.getProperty("user.dir", ".")).toAbsolutePath().normalize().toString();
        Path payload = writePayload(argv, cwd, config, ProcessHandle.current().pid());
        payload.toFile().deleteOnExit();
        StringBuilder sb = new StringBuilder();
        for (String arg : helperArgv(payload)) {
            if (sb.length() > 0) {
                sb.append(' ');
            }
            sb.append(shellQuote(arg));
        }
        return sb.toString();
    }

    /** 生成 helper 的 argv（payload 以文件路径经 base64 传递，避免命令行长度与转义问题）。 */
    private List<String> helperArgv(Path payload) {
        String payloadB64 = Base64.getEncoder().encodeToString(payload.toString().getBytes(StandardCharsets.UTF_8));
        return List.of(
                powershellPath().toString(),
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy", "Bypass",
                "-File", helperScript().toString(),
                "-PayloadB64", payloadB64);
    }

    /**
     * 写入 helper payload：每行一个 key=value，argv 与 cwd 用 base64(UTF-8) 避免换行/编码问题。
     */
    private Path writePayload(List<String> argv, String cwd, SandboxConfig config, long parentPid) {
        List<String> lines = new ArrayList<>();
        for (String arg : argv) {
            lines.add("arg=" + base64(arg));
        }
        lines.add("maxProcesses=" + effectiveMaxProcesses(config));
        lines.add("memoryLimitMb=" + effectiveMemoryLimitMb(config));
        lines.add("cpuLimitMs=" + effectiveCpuLimitMs(config));
        lines.add("parentPid=" + parentPid);
        if (cwd != null && !cwd.isBlank()) {
            lines.add("cwd=" + base64(cwd));
        }
        try {
            Path payload = Files.createTempFile("mewcode-sandbox-", ".payload");
            Files.writeString(payload, String.join("\n", lines) + "\n", StandardCharsets.UTF_8);
            return payload;
        } catch (IOException e) {
            throw new UncheckedIOException("写入 Windows 沙箱 payload 失败", e);
        }
    }

    private int effectiveMaxProcesses(SandboxConfig config) {
        return config != null && config.getMaxProcesses() > 0 ? config.getMaxProcesses() : defaultMaxProcesses;
    }

    private long effectiveMemoryLimitMb(SandboxConfig config) {
        return config != null && config.getMemoryLimitMb() > 0 ? config.getMemoryLimitMb() : defaultMemoryLimitMb;
    }

    private long effectiveCpuLimitMs(SandboxConfig config) {
        return config != null && config.getCpuLimitMs() > 0 ? config.getCpuLimitMs() : defaultCpuLimitMs;
    }

    private static String base64(String value) {
        return Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    /**
     * 把 helper argv 拼成可在 bash / PowerShell 中执行的单行命令（仅用于兼容 {@link #wrap}）。
     * 参数统一用双引号包裹；路径与 base64 串不含 shell 元字符。
     */
    private static String shellQuote(String arg) {
        if (!arg.isEmpty() && arg.matches("[A-Za-z0-9_./:=+\\\\-]+")) {
            return arg;
        }
        return "\"" + arg.replace("\"", "\\\"") + "\"";
    }

    static Path powershellPath() {
        String root = System.getenv("SystemRoot");
        if (root == null || root.isBlank()) {
            root = System.getenv("windir");
        }
        if (root == null || root.isBlank()) {
            root = "C:\\Windows";
        }
        return Path.of(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
    }

    /** 把 classpath 中的 helper 脚本释放到临时文件（每个 JVM 一次，JVM 退出时删除）。 */
    static Path helperScript() {
        Path cached = extractedHelper;
        if (cached != null && Files.isRegularFile(cached)) {
            return cached;
        }
        synchronized (WindowsSandbox.class) {
            if (extractedHelper != null && Files.isRegularFile(extractedHelper)) {
                return extractedHelper;
            }
            try (InputStream in = WindowsSandbox.class.getResourceAsStream(HELPER_RESOURCE)) {
                if (in == null) {
                    throw new IllegalStateException("缺少 Windows 沙箱 helper 资源: " + HELPER_RESOURCE);
                }
                Path tmp = Files.createTempFile("mewcode-windows-sandbox-", ".ps1");
                Files.copy(in, tmp, StandardCopyOption.REPLACE_EXISTING);
                tmp.toFile().deleteOnExit();
                extractedHelper = tmp;
                return tmp;
            } catch (IOException e) {
                throw new UncheckedIOException("释放 Windows 沙箱 helper 失败", e);
            }
        }
    }
}
