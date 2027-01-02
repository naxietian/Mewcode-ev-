package com.mewcode.tool.impl;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Grep 工具测试：输出格式/行号、include 过滤、路径基准、二进制与超大文件跳过、
 * 截断上限、索引路径与 walk 回退路径一致、索引失效可见性与并行扫描稳定性。
 */
class GrepToolTest {

    private static final String TRUNCATION_LINE = "... output truncated (max 10000 chars)";

    @TempDir
    Path tempDir;

    private Path root;
    private Path cache;
    private long nextMtime = 1_600_000_000_000L;
    private final Map<String, Long> mtimes = new HashMap<>();

    @AfterEach
    void tearDown() {
        System.clearProperty("mewcode.index.enabled");
        WorkspaceIndex.resetInstances();
    }

    private Path workspace() {
        root = tempDir.resolve("repo");
        cache = tempDir.resolve("cache");
        return root;
    }

    private Path write(String rel, String content) throws IOException {
        Path p = root.resolve(rel);
        Files.createDirectories(p.getParent());
        Files.writeString(p, content);
        long mtime = nextMtime;
        nextMtime += 1_000L;
        Files.setLastModifiedTime(p, FileTime.fromMillis(mtime));
        mtimes.put(rel, mtime);
        return p;
    }

    private static String nativePath(String slashRel) {
        return slashRel.replace('/', File.separatorChar);
    }

    private static List<String> lines(String output) {
        if (output.isEmpty()) return List.of();
        return Arrays.asList(output.split("\\R"));
    }

    /** 关掉索引执行一次（即旧行为 walk），用来做逐字节对照。 */
    private String walkOnly(GrepTool tool, Map<String, Object> args) {
        System.setProperty("mewcode.index.enabled", "false");
        try {
            var r = tool.execute(args);
            assertFalse(r.isError(), r.output());
            return r.output();
        } finally {
            System.clearProperty("mewcode.index.enabled");
        }
    }

    /**
     * 旧 GrepTool 的逐文件顺序扫描 + 截断算法，用来精确验证输出不变量。
     */
    private static List<String> expectedByOldAlgorithm(List<Path> sortedFiles, Path baseAbs, Pattern regex)
            throws IOException {
        List<String> results = new ArrayList<>();
        int totalChars = 0;
        for (Path file : sortedFiles) {
            String rel = baseAbs.relativize(file).toString();
            List<String> fileLines = Files.readAllLines(file);
            int lineNum = 0;
            for (String line : fileLines) {
                lineNum++;
                if (regex.matcher(line).find()) {
                    String entry = rel + ":" + lineNum + ":" + line;
                    totalChars += entry.length() + 1;
                    if (totalChars > 10_000) {
                        results.add(TRUNCATION_LINE);
                        return results;
                    }
                    results.add(entry);
                }
            }
        }
        if (results.isEmpty()) return List.of("No matches found.");
        return results;
    }

    // =========================================================================
    // 1. 基本搜索 + 行号 + 路径排序
    // =========================================================================

    @Test
    void findsMatchesWithLineNumbersAcrossFilesSortedByPath() throws IOException {
        workspace();
        write("src/a.txt", "alpha\nfoo bar\nbeta\n");
        write("src/sub/b.txt", "foo1\nnope\nfoo2\n");
        write("z.txt", "foo last\n");

        GrepTool tool = new GrepTool(root, cache);
        var result = tool.execute(Map.of("pattern", "foo"));
        assertFalse(result.isError(), result.output());

        List<String> expected = List.of(
                nativePath("src/a.txt") + ":2:foo bar",
                nativePath("src/sub/b.txt") + ":1:foo1",
                nativePath("src/sub/b.txt") + ":3:foo2",
                nativePath("z.txt") + ":1:foo last");
        assertEquals(expected, lines(result.output()));
        // 与旧行为 walk 顺序逐字节一致
        assertEquals(walkOnly(tool, Map.of("pattern", "foo")), result.output());
    }

    @Test
    void includeFilterAndSubdirectoryBasePath() throws IOException {
        workspace();
        write("a.java", "needle a\n");
        write("b.txt", "needle b\n");
        write("src/c.java", "needle c\n");
        write("src/d.txt", "needle d\n");
        write("src/nested/e.java", "needle deep\n");

        GrepTool tool = new GrepTool(root, cache);
        Map<String, Object> all = Map.of("pattern", "needle");
        Map<String, Object> javaOnly = Map.of("pattern", "needle", "include", "*.java");
        Map<String, Object> inSrc = Map.of("pattern", "needle", "path", "src");
        Map<String, Object> inSrcJava = Map.of("pattern", "needle", "path", "src", "include", "*.java");
        Map<String, Object> inNested = Map.of("pattern", "needle", "path", "src/nested");

        // 无 include：按路径排序，全部 5 个文件
        assertEquals(List.of(
                        nativePath("a.java") + ":1:needle a",
                        nativePath("b.txt") + ":1:needle b",
                        nativePath("src/c.java") + ":1:needle c",
                        nativePath("src/d.txt") + ":1:needle d",
                        nativePath("src/nested/e.java") + ":1:needle deep"),
                lines(tool.execute(all).output()));

        // include 仅按文件名过滤
        assertEquals(List.of(
                        nativePath("a.java") + ":1:needle a",
                        nativePath("src/c.java") + ":1:needle c",
                        nativePath("src/nested/e.java") + ":1:needle deep"),
                lines(tool.execute(javaOnly).output()));

        // 子目录基准：相对路径以 basePath 为基准
        assertEquals(List.of(
                        nativePath("c.java") + ":1:needle c",
                        nativePath("d.txt") + ":1:needle d",
                        nativePath("nested/e.java") + ":1:needle deep"),
                lines(tool.execute(inSrc).output()));

        assertEquals(List.of(
                        nativePath("c.java") + ":1:needle c",
                        nativePath("nested/e.java") + ":1:needle deep"),
                lines(tool.execute(inSrcJava).output()));

        assertEquals(List.of(nativePath("e.java") + ":1:needle deep"),
                lines(tool.execute(inNested).output()));

        // 所有组合都与 walk 回退逐字节一致
        for (Map<String, Object> args : List.of(all, javaOnly, inSrc, inSrcJava, inNested)) {
            assertEquals(walkOnly(tool, args), tool.execute(args).output(), "parity for " + args);
        }
    }

    @Test
    void skipsSkippedDirectories() throws IOException {
        workspace();
        write("src/ok.txt", "needle ok\n");
        write(".git/config.txt", "needle git\n");
        write("node_modules/pkg/index.js", "needle nm\n");
        write("__pycache__/x.txt", "needle pyc\n");
        write("build/out.txt", "needle build\n");
        write("dist/bundle.txt", "needle dist\n");

        GrepTool tool = new GrepTool(root, cache);
        var result = tool.execute(Map.of("pattern", "needle"));
        assertFalse(result.isError(), result.output());
        assertEquals(List.of(nativePath("src/ok.txt") + ":1:needle ok"), lines(result.output()));
        assertEquals(walkOnly(tool, Map.of("pattern", "needle")), result.output());
    }

    // =========================================================================
    // 2. 二进制 / 超大文件 / 截断 / 错误分支
    // =========================================================================

    @Test
    void skipsBinaryAndOversizedFiles() throws IOException {
        workspace();
        write("ok.txt", "needle here\n");
        Path bin = root.resolve("bin.dat");
        Files.write(bin, new byte[] {'n', 'e', 'e', 'd', 'l', 'e', 0, 1, 2, 3});
        // 超过 2MB 的文本文件：即使命中也不能读入扫描
        Path big = root.resolve("big.txt");
        Files.writeString(big, "needle\n" + "x".repeat(2 * 1024 * 1024 + 128));

        GrepTool tool = new GrepTool(root, cache);
        var result = tool.execute(Map.of("pattern", "needle"));
        assertFalse(result.isError(), result.output());
        assertEquals(List.of(nativePath("ok.txt") + ":1:needle here"), lines(result.output()));
        // walk 回退路径同样跳过二进制与超大文件
        assertEquals(walkOnly(tool, Map.of("pattern", "needle")), result.output());
    }

    @Test
    void truncatesAtMaxMatchCharsExactlyLikeOldAlgorithm() throws IOException {
        workspace();
        StringBuilder a = new StringBuilder();
        for (int i = 0; i < 240; i++) {
            a.append("needle ").append("a".repeat(20)).append('\n');
        }
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < 60; i++) {
            b.append("needle ").append("b".repeat(20)).append('\n');
        }
        Path pa = write("a.txt", a.toString());
        Path pb = write("b.txt", b.toString());

        GrepTool tool = new GrepTool(root, cache);
        var result = tool.execute(Map.of("pattern", "needle"));
        assertFalse(result.isError(), result.output());

        List<Path> sorted = new ArrayList<>(List.of(pa, pb));
        sorted.sort(Path::compareTo);
        List<String> expected = expectedByOldAlgorithm(sorted, root, Pattern.compile("needle"));

        List<String> actual = lines(result.output());
        assertEquals(expected, actual);
        assertEquals(TRUNCATION_LINE, actual.get(actual.size() - 1), "超限时最后一行为截断提示");
        assertTrue(actual.size() < 500, "输出应被截断而不是全量返回");
        // 截断后的输出与 walk 回退一致（同一扫描/合并流水线）
        assertEquals(walkOnly(tool, Map.of("pattern", "needle")), result.output());
    }

    @Test
    void noMatchesAndErrorCases() throws IOException {
        workspace();
        write("a.txt", "hello world\n");

        GrepTool tool = new GrepTool(root, cache);

        assertEquals("No matches found.", tool.execute(Map.of("pattern", "zzz-never")).output());
        assertFalse(tool.execute(Map.of("pattern", "zzz-never")).isError());

        var noPattern = tool.execute(Map.of());
        assertTrue(noPattern.isError());
        assertEquals("Error: pattern is required", noPattern.output());

        var badRegex = tool.execute(Map.of("pattern", "[unclosed"));
        assertTrue(badRegex.isError());
        assertTrue(badRegex.output().startsWith("Error: invalid regex:"), badRegex.output());

        var missingPath = tool.execute(Map.of("pattern", "hello", "path", "no-such-dir"));
        assertTrue(missingPath.isError());
        assertTrue(missingPath.output().startsWith("Error: path not found: no-such-dir"));
    }

    // =========================================================================
    // 3. 索引复用 / 增量 / 失效 / 并行确定性
    // =========================================================================

    @Test
    void parallelScanIsDeterministicAndIndexIsBuiltOnlyOnce() throws IOException {
        workspace();
        for (int i = 0; i < 20; i++) {
            write("src/f" + String.format("%02d", i) + ".txt",
                    "header " + i + "\nneedle row " + i + "\ntail " + i + "\n");
        }
        GrepTool tool = new GrepTool(root, cache);
        Map<String, Object> args = Map.of("pattern", "needle", "include", "*.txt");

        String first = tool.execute(args).output();
        String second = tool.execute(args).output();
        String third = tool.execute(args).output();
        assertEquals(first, second);
        assertEquals(first, third);
        assertEquals(20, lines(first).size());
        // 结果按路径稳定排序
        List<String> actual = lines(first);
        List<String> sorted = new ArrayList<>(actual);
        sorted.sort(String::compareTo);
        assertEquals(sorted, actual);

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        assertEquals(1, index.fullScanCount(), "重复 Grep 不应重复全量扫描索引");

        // 新增文件 + 还原目录 mtime（只靠 WriteFileTool 的显式失效）→ 立即能被搜到
        Path srcDir = root.resolve("src");
        long dirTime = Files.getLastModifiedTime(srcDir).toMillis();
        Path fresh = srcDir.resolve("fresh.txt");
        var writeResult = new WriteFileTool().execute(Map.of(
                "file_path", fresh.toString(),
                "content", "fresh needle line\n"));
        assertFalse(writeResult.isError(), writeResult.output());
        Files.setLastModifiedTime(srcDir, FileTime.fromMillis(dirTime));

        String fourth = tool.execute(args).output();
        assertTrue(lines(fourth).contains(nativePath("src/fresh.txt") + ":1:fresh needle line"), fourth);
        assertEquals(1, index.fullScanCount(), "显式失效不应触发全量重建");
    }

    @Test
    void editFileInvalidationRefreshesIndexedMetadataImmediately() throws IOException {
        workspace();
        Path file = write("e.txt", "old token\n");
        GrepTool tool = new GrepTool(root, cache);

        var before = tool.execute(Map.of("pattern", "old token"));
        assertFalse(before.isError(), before.output());
        assertTrue(before.output().contains("e.txt:1:old token"), before.output());

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        assertEquals(1, index.fullScanCount());
        long oldFileMtime = Files.getLastModifiedTime(file).toMillis();
        long oldRootMtime = Files.getLastModifiedTime(root).toMillis();

        // 同大小、同 mtime 语义下的原地修改：改长度后把文件 mtime 与目录 mtime 都还原，
        // 让自动扫描（目录 mtime / TTL）无法发现，只有 EditFileTool 的显式失效能刷新元数据。
        var editResult = new EditFileTool().execute(Map.of(
                "file_path", file.toString(),
                "old_string", "old token",
                "new_string", "old token extended content"));
        assertFalse(editResult.isError(), editResult.output());
        Files.setLastModifiedTime(file, FileTime.fromMillis(oldFileMtime));
        Files.setLastModifiedTime(root, FileTime.fromMillis(oldRootMtime));

        WorkspaceIndex.FileEntry entry = index.entries().stream()
                .filter(e -> e.path().equals("e.txt"))
                .findFirst().orElse(null);
        assertNotNull(entry, "e.txt should remain indexed");
        assertEquals("old token extended content\n".length(), entry.size(),
                "显式失效后索引元数据（size）必须立即刷新");
        assertEquals(oldFileMtime, entry.mtimeMs(), "mtime 还原后以实际 stat 为准");

        // 内容变化本身由后续 Grep 实时读取；文件候选仍在索引中
        var after = tool.execute(Map.of("pattern", "extended content"));
        assertFalse(after.isError(), after.output());
        assertEquals(List.of("e.txt:1:old token extended content"), lines(after.output()));
        assertEquals(1, index.fullScanCount(), "显式失效不应触发全量重建");
    }

    // =========================================================================
    // 4. 大目录：walk 回退 vs 索引首次/重复查询的时间证据（只打印，不做脆性时间断言）
    // =========================================================================

    @Test
    void largeWorkspacePerformanceEvidence() throws IOException {
        workspace();
        int dirs = 30;
        int filesPerDir = 20;
        for (int d = 0; d < dirs; d++) {
            for (int f = 0; f < filesPerDir; f++) {
                int idx = d * filesPerDir + f;
                StringBuilder sb = new StringBuilder();
                for (int line = 0; line < 8; line++) {
                    sb.append("line ").append(idx).append('-').append(line);
                    if (idx % 5 == 0 && line == 3) {
                        sb.append(" needle");
                    }
                    sb.append('\n');
                }
                write("pkg" + d + "/file" + f + ".txt", sb.toString());
            }
        }
        int total = dirs * filesPerDir;
        Map<String, Object> args = Map.of("pattern", "needle", "include", "*.txt");
        GrepTool tool = new GrepTool(root, cache);

        // 旧行为：walk 收集候选 + 顺序扫描
        long t0 = System.nanoTime();
        System.setProperty("mewcode.index.enabled", "false");
        String walked;
        long walkMs;
        try {
            walked = tool.execute(args).output();
        } finally {
            System.clearProperty("mewcode.index.enabled");
        }
        walkMs = (System.nanoTime() - t0) / 1_000_000L;

        // 索引：首次全量构建 + 并行扫描
        t0 = System.nanoTime();
        String first = tool.execute(args).output();
        long firstMs = (System.nanoTime() - t0) / 1_000_000L;

        // 索引：重复查询（只 stat 目录 + 并行扫描）
        t0 = System.nanoTime();
        String repeat = tool.execute(args).output();
        long repeatMs = (System.nanoTime() - t0) / 1_000_000L;

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        System.out.printf(
                "[GrepToolTest] %d files / %d dirs: walk-each-query=%d ms, index-first=%d ms, "
                        + "index-repeat=%d ms, matches=%d (fullScan=%d, incremental=%d, dirLists=%d, fileStats=%d)%n",
                total, dirs + 1, walkMs, firstMs, repeatMs, lines(first).size(),
                index.fullScanCount(), index.incrementalScanCount(),
                index.dirListCount(), index.fileStatCount());

        assertEquals(total / 5, lines(first).size());
        assertEquals(walked, first, "索引与 walk 回退结果逐字节一致");
        assertEquals(first, repeat);
        assertEquals(1, index.fullScanCount());
        assertTrue(index.incrementalScanCount() >= 1);
    }
}
