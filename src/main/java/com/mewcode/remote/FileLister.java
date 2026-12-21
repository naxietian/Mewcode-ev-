package com.mewcode.remote;

import java.io.IOException;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * {@code GET /files?q=&limit=} 的纯逻辑实现：在 workDir 下按路径子串列出文件。
 *
 * <p>只读、无状态，方便独立单测；路由层只负责解析参数和拼 JSON。
 * 返回相对 workDir 的 POSIX 正斜杠路径；遍历时跳过依赖/构建/缓存目录与符号链接，
 * 并限制扫描文件数与深度，保证在大仓库里也能快速返回。
 */
public final class FileLister {

    /** 默认返回条数。 */
    public static final int DEFAULT_LIMIT = 20;
    /** 允许的最大返回条数（limit 钳制到 1..50）。 */
    public static final int MAX_LIMIT = 50;
    /** 单次请求最多扫描的文件数，避免超大仓库拖慢请求。 */
    static final int MAX_FILES = 5000;
    /** 最大相对路径深度（按路径段计，根目录下的文件为 1）。 */
    static final int MAX_DEPTH = 8;

    /** 遍历时整体跳过的目录名（任意层级）。 */
    private static final Set<String> SKIP_DIRS = Set.of(
            ".git", ".mewcode", ".cache", ".gradle", ".idea",
            "node_modules", "target", "build", "dist", "out", "coverage", ".next");

    private FileLister() {
    }

    /**
     * 解析并钳制 {@code limit} 查询参数：缺省/非法 → 20，负数/0 → 1，超过 50 → 50。
     */
    public static int normalizeLimit(String raw) {
        if (raw == null || raw.isBlank()) return DEFAULT_LIMIT;
        int parsed;
        try {
            parsed = Integer.parseInt(raw.trim());
        } catch (NumberFormatException e) {
            return DEFAULT_LIMIT;
        }
        return Math.max(1, Math.min(MAX_LIMIT, parsed));
    }

    /**
     * 列出 root 下匹配 query 的文件（相对路径、正斜杠）。
     *
     * <p>匹配：query 大小写不敏感子串匹配整条路径；空 query 表示全部文件。
     * 排序：路径前缀匹配优先，其次文件名前缀，再次包含；同档按路径长度、字典序。
     * 空 query 直接按字典序取前 limit 个。
     */
    public static List<String> list(Path root, String query, int limit) {
        if (root == null || !Files.isDirectory(root)) return List.of();
        int max = Math.max(1, Math.min(MAX_LIMIT, limit));
        String qLower = query == null || query.isBlank() ? "" : query.toLowerCase(Locale.ROOT);

        List<String> candidates = new ArrayList<>();
        scan(root, root, 1, new int[]{0}, candidates);
        if (!qLower.isEmpty()) {
            // 先按子串过滤（大小写不敏感），排序分档只对命中项生效
            candidates.removeIf(path -> !path.toLowerCase(Locale.ROOT).contains(qLower));
        }

        Comparator<String> order;
        if (qLower.isEmpty()) {
            order = Comparator.naturalOrder();
        } else {
            order = Comparator
                    .comparingInt((String path) -> bucket(path, qLower))
                    .thenComparingInt(String::length)
                    .thenComparing(Comparator.naturalOrder());
        }
        candidates.sort(order);
        return List.copyOf(candidates.subList(0, Math.min(max, candidates.size())));
    }

    /** 匹配档位：0=路径前缀，1=文件名前缀，2=路径包含。 */
    private static int bucket(String path, String qLower) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.startsWith(qLower)) return 0;
        int slash = path.lastIndexOf('/');
        String name = slash >= 0 ? path.substring(slash + 1) : path;
        if (name.toLowerCase(Locale.ROOT).startsWith(qLower)) return 1;
        return 2;
    }

    /**
     * 深度优先扫描；depth 从 1 开始（root 直接子项为 1）。超过 {@link #MAX_FILES}
     * 或 {@link #MAX_DEPTH} 即停止/不再下探；单个目录/文件 IO 错误直接跳过。
     */
    private static void scan(Path root, Path dir, int depth, int[] fileCount, List<String> out) {
        if (depth > MAX_DEPTH || fileCount[0] >= MAX_FILES) return;
        List<Path> entries = new ArrayList<>();
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(dir)) {
            for (Path entry : stream) {
                entries.add(entry);
            }
        } catch (IOException | SecurityException ignored) {
            return; // 目录不可读：跳过
        }
        // 目录项按名字排序，扫描上限触发时结果仍是确定的
        entries.sort(Comparator.comparing(p -> p.getFileName().toString()));
        for (Path entry : entries) {
            if (fileCount[0] >= MAX_FILES) return;
            try {
                if (Files.isSymbolicLink(entry)) continue; // 不跟随符号链接
                if (Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS)) {
                    String name = entry.getFileName().toString();
                    if (SKIP_DIRS.contains(name)) continue;
                    scan(root, entry, depth + 1, fileCount, out);
                } else if (Files.isRegularFile(entry, LinkOption.NOFOLLOW_LINKS)) {
                    fileCount[0]++;
                    out.add(toPosix(root.relativize(entry)));
                }
            } catch (SecurityException | java.nio.file.InvalidPathException ignored) {
                // 单个条目不可访问：跳过
            }
        }
    }

    private static String toPosix(Path relative) {
        return relative.toString().replace('\\', '/');
    }
}
