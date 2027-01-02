package com.mewcode.sandbox;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

/**
 * 一次沙箱命令的启动计划：{@code argv} 直接交给 {@link ProcessBuilder}，不经过 shell 二次拼接。
 *
 * <p>部分沙箱实现需要落盘临时文件（例如 Windows helper 的 payload）；这些文件在
 * {@link #cleanup()} 中删除，调用方应在进程结束（或启动失败）后于 {@code finally} 中调用。
 */
public final class SandboxLaunch {

    private final List<String> argv;
    private final List<Path> tempFiles;

    public SandboxLaunch(List<String> argv) {
        this(argv, List.of());
    }

    public SandboxLaunch(List<String> argv, List<Path> tempFiles) {
        this.argv = List.copyOf(argv);
        this.tempFiles = tempFiles == null ? List.of() : List.copyOf(tempFiles);
    }

    /** 直接传给 ProcessBuilder 的参数列表（argv[0] 为可执行文件）。 */
    public List<String> argv() {
        return argv;
    }

    /** 需要在执行结束后删除的临时文件。 */
    public List<Path> tempFiles() {
        return tempFiles;
    }

    /** 尽力删除临时文件；幂等且不抛异常。 */
    public void cleanup() {
        for (Path file : tempFiles) {
            try {
                Files.deleteIfExists(file);
            } catch (IOException ignored) {
                // 临时文件清理失败不影响命令结果
            }
        }
    }
}
