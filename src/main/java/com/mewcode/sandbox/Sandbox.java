package com.mewcode.sandbox;

import java.util.ArrayList;
import java.util.List;

/**
 * OS 级沙箱的统一接口。
 * 不同平台（macOS seatbelt / Linux bubblewrap / Windows Job Object）各自实现。
 */
public interface Sandbox {

    /**
     * 将原始命令包装成沙箱内执行的命令字符串。
     *
     * @param command 原始 shell 命令
     * @param config  沙箱配置（允许写入路径、拒绝写入路径、网络控制、资源限制）
     * @return 包装后的命令字符串
     */
    String wrap(String command, SandboxConfig config);

    /**
     * 检查当前平台的沙箱工具是否可用。
     */
    boolean isAvailable();

    /**
     * 生成可直接交给 {@link ProcessBuilder} 的启动计划（argv 直传，不经过调用方 shell 二次拼接）。
     *
     * <p>默认实现沿用 {@link #wrap(String, SandboxConfig)}，把包装后的命令字符串追加到原始
     * shell 前缀之后，保持既有行为；需要 argv 级控制的实现（如 Windows Job Object helper）覆盖此方法。
     *
     * @param shellCommand     原始 shell 前缀（如 {@code ["bash", "-c"]}）
     * @param command          原始 shell 命令
     * @param config           沙箱配置
     * @param workingDirectory 命令的工作目录（可为 null，表示继承当前进程）
     * @return 启动计划
     */
    default SandboxLaunch prepare(List<String> shellCommand, String command, SandboxConfig config,
                                  String workingDirectory) {
        List<String> argv = new ArrayList<>(shellCommand);
        argv.add(wrap(command, config));
        return new SandboxLaunch(argv);
    }

    /**
     * 沙箱驱动名，用于状态上报（seatbelt / bwrap / job-object）。
     */
    default String driverName() {
        return getClass().getSimpleName();
    }

    /**
     * 操作系统层是否限制文件系统写入（allowWrite/denyWrite 语义）。
     * Windows Job Object 不提供该隔离，返回 false。
     */
    default boolean restrictsFilesystem() {
        return true;
    }

    /**
     * 操作系统层是否限制网络访问（networkEnabled=false 时阻断）。
     * Windows Job Object 不提供该隔离，返回 false。
     */
    default boolean restrictsNetwork() {
        return true;
    }
}
