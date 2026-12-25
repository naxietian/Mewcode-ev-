package com.mewcode.tool;

import java.util.Set;
import java.util.regex.Pattern;

/**
 * 真正只读的安全命令白名单。
 *
 * <p>两处在用：计划模式（PLAN）下放行只读调研命令，以及调度层判断 Bash 能不能
 * 与其他只读工具并发。默认模式（界面「仅可查看」）与「工作区内修改」模式下
 * Bash 一律按 COMMAND 类走审批，不在这里放行。
 *
 * <p>白名单只收「本身不会写盘、不会联网、不会执行其他程序」的命令；带写入或
 * 执行能力的工具（sed/awk/find/xargs/tee/sort -o/npx/env/git branch 等）都
 * 不能算只读，曾因混入这里导致只读模式能悄悄改文件，已移除。
 */
public final class SafeCommands {

    private static final Set<String> SAFE = Set.of(
            "ls", "dir", "pwd", "echo", "cat", "head", "tail", "wc",
            "which", "whereis", "whoami", "hostname", "uname",
            "date", "cal", "uptime", "df", "du", "free", "printenv",
            "file", "stat", "readlink", "realpath", "basename", "dirname",
            "tr", "cut", "grep", "egrep", "fgrep", "diff", "comm",
            "true", "false", "test",
            "git status", "git log", "git diff", "git show", "git rev-parse",
            "git ls-files", "git blame", "git stash list",
            "go version", "node -v", "npm -v",
            "python --version", "pip list",
            "cargo --version", "rustc --version",
            "java -version", "java --version"
    );

    /** git 的这几个只读子命令支持写盘/外调参数，命中就不算安全。 */
    private static final Set<String> GIT_WRITE_FLAGS = Set.of(
            "--output", "--ext-diff", "--textconv", "--output-indicator-new"
    );

    /**
     * 绝对路径、家目录、盘符、UNC、上级目录。Bash 不经过文件工具的相对路径沙箱，
     * 因此带这些路径的命令不算安全（计划模式自动放行时不能读工作区外文件）。
     */
    private static final Pattern OUTSIDE_PATH = Pattern.compile(
            "(^|\\s)(/|~|[A-Za-z]:[\\\\/]|\\\\\\\\|\\.\\.([\\\\/]|$))");

    private SafeCommands() {}

    /**
     * 判断一条命令是不是只读的安全命令。
     *
     * <p>白名单前缀命中还不够，命令里出现重定向、管道、命令串联或命令替换就一律不算
     * 安全：cat 这种前缀不能成为拼接任意命令的入口。
     */
    public static boolean isSafe(String command) {
        if (command == null) return false;
        String trimmed = command.trim();
        // 管道、串联、后台执行、重定向/输入重定向、命令替换、换行都可能是拼接入口
        if (trimmed.contains("|") || trimmed.contains(";") || trimmed.contains("&")
                || trimmed.contains(">") || trimmed.contains("<")
                || trimmed.contains("$(") || trimmed.contains("`")
                || trimmed.contains("\n") || trimmed.contains("\r")) {
            return false;
        }
        if ((trimmed.startsWith("git log ") || trimmed.startsWith("git diff ") || trimmed.startsWith("git show "))
                && GIT_WRITE_FLAGS.stream().anyMatch(trimmed::contains)) {
            return false;
        }
        if (OUTSIDE_PATH.matcher(trimmed).find()) {
            return false;
        }
        for (var safe : SAFE) {
            if (trimmed.equals(safe) || trimmed.startsWith(safe + " ")) {
                return true;
            }
        }
        return false;
    }
}
