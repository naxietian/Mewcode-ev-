package com.mewcode.tool.impl;

import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolResult;

import java.io.File;
import java.io.IOException;
import java.nio.file.FileSystems;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.PathMatcher;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Glob 工具：按 glob 匹配工作区文件，按 mtime 倒序返回相对路径。
 *
 * <p>默认从进程工作目录（工作区根）的 {@link WorkspaceIndex} 读取文件清单，
 * 不再每次全盘 walk + 逐文件 stat；basePath 不在工作区内或相对路径落在
 * {@link WorkspaceIndex#SKIP_DIRS} 之下的查询仍走 walkFileTree 回退，保持原有语义。
 * 索引不可用（异常/关闭）时同样回退 walk。
 */
public class GlobTool implements Tool {

    private static final String DESCRIPTION = """
            Find files matching a glob pattern, returning relative paths sorted by modification time (most recent first).

            Usage notes:
            - Supports patterns like "**/*.py", "src/**/*.ts", "*.go".
            - Search from "." or a specific path, never from "/".
            - Automatically skips .git, node_modules, __pycache__, and similar directories.
            - Use this instead of find or ls commands via Bash.""";

    private static final Comparator<Match> MTIME_DESC_THEN_PATH =
            (a, b) -> {
                int c = Long.compare(b.mtimeMs, a.mtimeMs);
                return c != 0 ? c : a.relSlash.compareTo(b.relSlash);
            };

    private final Path workspaceRoot;
    private final Path cacheDir;

    public GlobTool() {
        this(Path.of("").toAbsolutePath().normalize(), null);
    }

    public GlobTool(Path workspaceRoot) {
        this(workspaceRoot, null);
    }

    /**
     * @param workspaceRoot 工作区根（应为绝对路径；相对路径按进程工作目录解析）
     * @param cacheDir      索引缓存目录，null 表示默认 {@code ~/.mewcode/cache}
     */
    public GlobTool(Path workspaceRoot, Path cacheDir) {
        this.workspaceRoot = (workspaceRoot == null ? Path.of("") : workspaceRoot).toAbsolutePath().normalize();
        this.cacheDir = cacheDir;
    }

    private record Match(String relSlash, long mtimeMs) {
    }

    @Override
    public String name() {
        return "Glob";
    }

    @Override
    public String description() {
        return DESCRIPTION;
    }

    @Override
    public ToolCategory category() {
        return ToolCategory.READ;
    }

    @Override
    public Map<String, Object> schema() {
        return Map.of(
                "name", name(),
                "description", description(),
                "input_schema", Map.of(
                        "type", "object",
                        "properties", Map.of(
                                "pattern", Map.of("type", "string", "description", "Glob pattern to match (e.g. '**/*.py')"),
                                "path", Map.of("type", "string", "description", "Base directory to search from", "default", ".")
                        ),
                        "required", List.of("pattern")
                )
        );
    }

    @Override
    public ToolResult execute(Map<String, Object> args) {
        String pattern = stringArg(args, "pattern", "");
        String basePath = stringArg(args, "path", ".");
        if (basePath.isEmpty()) {
            basePath = ".";
        }
        if (pattern.isEmpty()) {
            return ToolResult.error("Error: pattern is required");
        }

        Path root = Path.of(basePath);
        // 相对 basePath 按工作区根解析（默认构造时工作区根即进程工作目录，与旧行为一致）
        Path baseAbs = (root.isAbsolute() ? root : workspaceRoot.resolve(root)).toAbsolutePath().normalize();
        if (!Files.exists(baseAbs) || !Files.isDirectory(baseAbs)) {
            return ToolResult.error("Error: path not found: " + basePath);
        }

        PathMatcher matcher = FileSystems.getDefault().getPathMatcher("glob:" + pattern);

        if (canUseIndex(baseAbs)) {
            try {
                return queryIndex(baseAbs, matcher);
            } catch (RuntimeException e) {
                // 索引不可用（缓存损坏、并发删除、路径异常等）：回退 walk，不把索引故障暴露给调用方
                System.err.println("[GlobTool] workspace index unavailable, falling back to walk: " + e);
            }
        }
        return walkExecute(baseAbs, matcher);
    }

    private boolean canUseIndex(Path baseAbs) {
        return WorkspaceIndex.canIndex(workspaceRoot, baseAbs);
    }

    private ToolResult queryIndex(Path baseAbs, PathMatcher matcher) {
        WorkspaceIndex index = WorkspaceIndex.forRoot(workspaceRoot, cacheDir);
        List<WorkspaceIndex.FileEntry> entries = index.entries();
        Path indexRoot = index.root();
        // baseAbs 必在 indexRoot 之内（canIndex 已保证）；前缀为空表示从工作区根搜索。
        String prefix = baseAbs.equals(indexRoot)
                ? ""
                : WorkspaceIndex.toSlash(indexRoot.relativize(baseAbs));
        List<Match> matches = new ArrayList<>();
        for (WorkspaceIndex.FileEntry entry : entries) {
            String relFromBase;
            if (prefix.isEmpty()) {
                relFromBase = entry.path();
            } else {
                if (!entry.path().startsWith(prefix + "/")) {
                    continue;
                }
                relFromBase = entry.path().substring(prefix.length() + 1);
            }
            Path relPath = Path.of(relFromBase);
            Path name = relPath.getFileName();
            if (name != null && (matcher.matches(name) || matcher.matches(relPath))) {
                matches.add(new Match(relFromBase, entry.mtimeMs()));
            }
        }
        return format(matches);
    }

    private ToolResult walkExecute(Path baseAbs, PathMatcher matcher) {
        List<Match> matches = new ArrayList<>();
        try {
            Files.walkFileTree(baseAbs, new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                    Path name = dir.getFileName();
                    if (name != null && WorkspaceIndex.SKIP_DIRS.contains(name.toString())) {
                        return FileVisitResult.SKIP_SUBTREE;
                    }
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                    Path rel = baseAbs.relativize(file);
                    if (matcher.matches(file.getFileName()) || matcher.matches(rel)) {
                        matches.add(new Match(WorkspaceIndex.toSlash(rel), attrs.lastModifiedTime().toMillis()));
                    }
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFileFailed(Path file, IOException exc) {
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (IOException e) {
            return ToolResult.error("Error: " + e.getMessage());
        }
        return format(matches);
    }

    private static ToolResult format(List<Match> matches) {
        if (matches.isEmpty()) {
            return ToolResult.success("No files matched the pattern.");
        }
        matches.sort(MTIME_DESC_THEN_PATH);
        StringBuilder sb = new StringBuilder();
        for (Match m : matches) {
            if (sb.length() > 0) {
                sb.append('\n');
            }
            sb.append(toNative(m.relSlash));
        }
        return ToolResult.success(sb.toString());
    }

    /** 索引/内部路径统一用 '/' 分隔，输出时还原为本机分隔符，与历史 walk 输出一致。 */
    private static String toNative(String relSlash) {
        return File.separatorChar == '/' ? relSlash : relSlash.replace('/', File.separatorChar);
    }

    private static String stringArg(Map<String, Object> args, String key, String def) {
        var v = args.get(key);
        return v instanceof String s ? s : def;
    }
}
