package com.mewcode.tool.impl;

import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolResult;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.FileSystems;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.PathMatcher;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import java.util.regex.PatternSyntaxException;

/**
 * Grep 工具：按正则搜索文件内容，返回 file:line:content。
 *
 * <p>性能路径：候选文件来自 {@link WorkspaceIndex}（只含工作区内、非 SKIP_DIRS 的文件，
 * 跳过二进制与超过 {@link #MAX_FILE_BYTES} 的大文件），多个文件在一个小的 daemon 线程池上
 * 并行扫描；结果按文件路径顺序合并，输出顺序、行号格式、include 过滤与
 * {@link #MAX_MATCH_CHARS} 截断语义与逐文件顺序扫描完全一致。
 *
 * <p>basePath 不在工作区内、落在 SKIP_DIRS 目录之下或索引不可用时，回退到 walkFileTree
 * 收集候选（保留旧行为），扫描流水线不变。
 */
public class GrepTool implements Tool {

    /**
     * 匹配结果的输出上限。命中太多时截断并附一行提示，让模型收窄 pattern
     * 重搜，而不是把满屏匹配全塞进上下文。这是 Grep 自己的展示策略，和
     * 工具结果的溢写阈值是两回事。
     */
    private static final int MAX_MATCH_CHARS = 10_000;

    /** 大于该大小的文件直接跳过，不读内容（避免误扫构建产物/数据文件拖垮查询）。 */
    static final long MAX_FILE_BYTES = 2L * 1024 * 1024;

    private static final int BINARY_SNIFF_BYTES = 512;
    private static final int MAX_SEARCH_WORKERS = 4;
    private static final long WORKER_KEEP_ALIVE_SECONDS = 30L;

    private static final String DESCRIPTION = """
            Search file contents using a regex pattern, returning file:line:content matches.

            Usage notes:
            - Supports full regex syntax (e.g., "log.*Error", "func\\s+\\w+").
            - Filter files with the include parameter (e.g. "*.py", "*.go").
            - Search from "." or a specific path, never from "/".
            - Use this instead of grep or rg commands via Bash.
            - Automatically skips .git, node_modules, __pycache__, and similar directories.""";

    private final Path workspaceRoot;
    private final Path cacheDir;

    private volatile ExecutorService executor;

    public GrepTool() {
        this(Path.of("").toAbsolutePath().normalize(), null);
    }

    public GrepTool(Path workspaceRoot) {
        this(workspaceRoot, null);
    }

    /**
     * @param workspaceRoot 工作区根（相对路径按进程工作目录解析）
     * @param cacheDir      索引缓存目录，null 表示默认 {@code ~/.mewcode/cache}
     */
    public GrepTool(Path workspaceRoot, Path cacheDir) {
        this.workspaceRoot = (workspaceRoot == null ? Path.of("") : workspaceRoot).toAbsolutePath().normalize();
        this.cacheDir = cacheDir;
    }

    @Override
    public String name() {
        return "Grep";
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
        var properties = new LinkedHashMap<String, Object>();
        properties.put("pattern", Map.of("type", "string", "description", "Regex pattern to search for"));
        properties.put("path", Map.of("type", "string", "description", "Base directory to search from", "default", "."));
        properties.put("include", Map.of("type", "string", "description", "Glob filter for filenames (e.g. '*.py')"));

        return Map.of(
                "name", name(),
                "description", description(),
                "input_schema", Map.of(
                        "type", "object",
                        "properties", properties,
                        "required", List.of("pattern")
                )
        );
    }

    @Override
    public ToolResult execute(Map<String, Object> args) {
        String pattern = stringArg(args, "pattern", "");
        String basePath = stringArg(args, "path", ".");
        String include = stringArg(args, "include", "");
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

        Pattern regex;
        try {
            regex = Pattern.compile(pattern);
        } catch (PatternSyntaxException e) {
            return ToolResult.error("Error: invalid regex: " + e.getMessage());
        }

        PathMatcher includeMatcher = include.isEmpty()
                ? null
                : FileSystems.getDefault().getPathMatcher("glob:" + include);

        List<Candidate> candidates = null;
        if (WorkspaceIndex.canIndex(workspaceRoot, baseAbs)) {
            try {
                candidates = indexCandidates(baseAbs, includeMatcher);
            } catch (RuntimeException e) {
                // 索引不可用：回退 walk，不把索引故障暴露给调用方
                System.err.println("[GrepTool] workspace index unavailable, falling back to walk: " + e);
            }
        }
        if (candidates == null) {
            try {
                candidates = walkCandidates(baseAbs, includeMatcher);
            } catch (IOException e) {
                return ToolResult.error("Error: " + e.getMessage());
            }
        }

        List<FileScanResult> scanned = scanAll(candidates, regex, baseAbs);

        var results = new ArrayList<String>();
        int totalChars = 0;
        outer:
        for (FileScanResult fileResult : scanned) {
            for (String entry : fileResult.entries) {
                totalChars += entry.length() + 1; // +1 for newline
                if (totalChars > MAX_MATCH_CHARS) {
                    results.add("... output truncated (max " + MAX_MATCH_CHARS + " chars)");
                    break outer;
                }
                results.add(entry);
            }
        }

        if (results.isEmpty()) {
            return ToolResult.success("No matches found.");
        }
        return ToolResult.success(String.join("\n", results));
    }

    // =========================================================================
    // 候选文件收集
    // =========================================================================

    private record Candidate(Path file, long size) {
    }

    private record FileScanResult(List<String> entries) {
        static final FileScanResult EMPTY = new FileScanResult(List.of());
    }

    private List<Candidate> indexCandidates(Path baseAbs, PathMatcher includeMatcher) {
        WorkspaceIndex index = WorkspaceIndex.forRoot(workspaceRoot, cacheDir);
        List<WorkspaceIndex.FileEntry> entries = index.entries();
        Path indexRoot = index.root();
        Path searchRoot = baseAbs;
        boolean underRoot = baseAbs.startsWith(indexRoot);
        String prefix = underRoot ? WorkspaceIndex.toSlash(indexRoot.relativize(baseAbs)) : null;

        List<Candidate> candidates = new ArrayList<>();
        for (WorkspaceIndex.FileEntry entry : entries) {
            String relFromSearch;
            if (prefix == null) {
                // 不应发生（canIndex 已保证 baseAbs 在 workspaceRoot 内），保守跳过
                continue;
            }
            if (prefix.isEmpty()) {
                relFromSearch = entry.path();
            } else {
                if (!entry.path().startsWith(prefix + "/")) {
                    continue;
                }
                relFromSearch = entry.path().substring(prefix.length() + 1);
            }
            Path rel = Path.of(relFromSearch);
            Path name = rel.getFileName();
            if (name == null) {
                continue;
            }
            if (includeMatcher != null && !includeMatcher.matches(name)) {
                continue;
            }
            if (entry.size() > MAX_FILE_BYTES) {
                continue;
            }
            candidates.add(new Candidate(searchRoot.resolve(relFromSearch), entry.size()));
        }
        Collections.sort(candidates, Comparator.comparing(Candidate::file));
        return candidates;
    }

    private List<Candidate> walkCandidates(Path baseAbs, PathMatcher includeMatcher) throws IOException {
        List<Candidate> candidates = new ArrayList<>();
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
                if (includeMatcher != null && !includeMatcher.matches(file.getFileName())) {
                    return FileVisitResult.CONTINUE;
                }
                if (attrs.size() > MAX_FILE_BYTES) {
                    return FileVisitResult.CONTINUE;
                }
                candidates.add(new Candidate(file, attrs.size()));
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFileFailed(Path file, IOException exc) {
                return FileVisitResult.CONTINUE;
            }
        });
        Collections.sort(candidates, Comparator.comparing(Candidate::file));
        return candidates;
    }

    // =========================================================================
    // 并行扫描
    // =========================================================================

    private List<FileScanResult> scanAll(List<Candidate> candidates, Pattern regex, Path baseAbs) {
        int n = candidates.size();
        if (n == 0) {
            return List.of();
        }
        int workers = workerCount();
        if (workers <= 1 || n < 2) {
            return scanChunk(candidates, 0, n, regex, baseAbs);
        }
        int chunks = Math.min(workers, n);
        List<Future<List<FileScanResult>>> futures = new ArrayList<>(chunks);
        ExecutorService pool = executor();
        for (int c = 0; c < chunks; c++) {
            final int from = (int) ((long) n * c / chunks);
            final int to = (int) ((long) n * (c + 1) / chunks);
            if (from >= to) {
                continue;
            }
            futures.add(pool.submit(() -> scanChunk(candidates, from, to, regex, baseAbs)));
        }
        List<FileScanResult> all = new ArrayList<>(n);
        try {
            for (Future<List<FileScanResult>> f : futures) {
                all.addAll(f.get());
            }
            return all;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException | RuntimeException e) {
            // 并行执行异常：退回顺序扫描，保证结果不丢
        }
        for (Future<List<FileScanResult>> f : futures) {
            f.cancel(true);
        }
        return scanChunk(candidates, 0, n, regex, baseAbs);
    }

    private List<FileScanResult> scanChunk(List<Candidate> candidates, int from, int to,
                                           Pattern regex, Path baseAbs) {
        List<FileScanResult> out = new ArrayList<>(Math.max(0, to - from));
        for (int i = from; i < to; i++) {
            out.add(scanFile(candidates.get(i), regex, baseAbs));
        }
        return out;
    }

    private FileScanResult scanFile(Candidate candidate, Pattern regex, Path baseAbs) {
        if (candidate.size > MAX_FILE_BYTES) {
            return FileScanResult.EMPTY;
        }
        Path file = candidate.file;
        if (isBinaryFile(file)) {
            return FileScanResult.EMPTY;
        }
        String rel = baseAbs.relativize(file).toString();
        List<String> entries = new ArrayList<>();
        int collectedChars = 0;
        try (BufferedReader reader = Files.newBufferedReader(file)) {
            String line;
            int lineNum = 0;
            while ((line = reader.readLine()) != null) {
                lineNum++;
                if (regex.matcher(line).find()) {
                    String entry = rel + ":" + lineNum + ":" + line;
                    entries.add(entry);
                    collectedChars += entry.length() + 1;
                    // 全局预算只有 MAX_MATCH_CHARS：本文件自身累计已超预算时，
                    // 合并阶段必然在本文件内触发截断，无需继续读后面的行。
                    if (collectedChars > MAX_MATCH_CHARS) {
                        break;
                    }
                }
            }
        } catch (IOException e) {
            // Skip files that can't be read
            return FileScanResult.EMPTY;
        }
        return entries.isEmpty() ? FileScanResult.EMPTY : new FileScanResult(entries);
    }

    private int workerCount() {
        return Math.min(MAX_SEARCH_WORKERS, Math.max(1, Runtime.getRuntime().availableProcessors()));
    }

    private ExecutorService executor() {
        ExecutorService e = executor;
        if (e == null) {
            synchronized (this) {
                e = executor;
                if (e == null) {
                    int n = workerCount();
                    AtomicInteger seq = new AtomicInteger();
                    ThreadFactory factory = r -> {
                        Thread t = new Thread(r, "mewcode-grep-" + seq.incrementAndGet());
                        t.setDaemon(true);
                        return t;
                    };
                    ThreadPoolExecutor pool = new ThreadPoolExecutor(
                            n, n, WORKER_KEEP_ALIVE_SECONDS, TimeUnit.SECONDS,
                            new LinkedBlockingQueue<>(), factory);
                    pool.allowCoreThreadTimeOut(true);
                    e = pool;
                    executor = e;
                }
            }
        }
        return e;
    }

    /**
     * Check if a file is binary by reading up to 512 bytes and looking for null bytes.
     */
    private static boolean isBinaryFile(Path file) {
        try (InputStream is = Files.newInputStream(file)) {
            byte[] buf = new byte[BINARY_SNIFF_BYTES];
            int bytesRead = is.read(buf);
            if (bytesRead <= 0) {
                return false;
            }
            for (int i = 0; i < bytesRead; i++) {
                if (buf[i] == 0) {
                    return true;
                }
            }
            return false;
        } catch (IOException e) {
            return true; // Treat unreadable files as binary
        }
    }

    private static String stringArg(Map<String, Object> args, String key, String def) {
        var v = args.get(key);
        return v instanceof String s ? s : def;
    }
}
