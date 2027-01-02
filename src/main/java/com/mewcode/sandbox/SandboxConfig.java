package com.mewcode.sandbox;

import java.util.List;

/**
 * 控制沙箱的读写、网络与资源限制。
 *
 * <p>文件系统与网络字段在 macOS/Linux 由 seatbelt/bwrap 强制执行；资源限制字段在 Windows
 * 由 Job Object 强制执行（0 表示不覆盖该平台默认值/不限制，由具体沙箱实现解释）。
 */
public class SandboxConfig {

    private final List<String> allowWrite;   // 允许写入的路径列表
    private final List<String> denyWrite;    // 始终只读的路径（优先级高于 allowWrite）
    private final boolean networkEnabled;    // 是否允许网络访问
    private final int maxProcesses;          // 进程数上限（0 = 使用沙箱默认值）
    private final long memoryLimitMb;        // 作业内存上限 MB（0 = 使用沙箱默认值）
    private final long cpuLimitMs;           // 作业 CPU 时间上限 ms（0 = 不额外限制，由命令超时兜底）

    public SandboxConfig(List<String> allowWrite, List<String> denyWrite, boolean networkEnabled) {
        this(allowWrite, denyWrite, networkEnabled, 0, 0, 0);
    }

    public SandboxConfig(List<String> allowWrite, List<String> denyWrite, boolean networkEnabled,
                         int maxProcesses, long memoryLimitMb, long cpuLimitMs) {
        this.allowWrite = allowWrite != null ? List.copyOf(allowWrite) : List.of();
        this.denyWrite = denyWrite != null ? List.copyOf(denyWrite) : List.of();
        this.networkEnabled = networkEnabled;
        this.maxProcesses = Math.max(0, maxProcesses);
        this.memoryLimitMb = Math.max(0, memoryLimitMb);
        this.cpuLimitMs = Math.max(0, cpuLimitMs);
    }

    public List<String> getAllowWrite() { return allowWrite; }
    public List<String> getDenyWrite() { return denyWrite; }
    public boolean isNetworkEnabled() { return networkEnabled; }
    public int getMaxProcesses() { return maxProcesses; }
    public long getMemoryLimitMb() { return memoryLimitMb; }
    public long getCpuLimitMs() { return cpuLimitMs; }
}
