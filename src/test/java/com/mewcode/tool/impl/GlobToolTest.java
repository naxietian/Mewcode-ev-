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

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Glob 工具测试：索引路径与 walk 回退路径的输出一致性、排序、过滤与失效可见性。
 */
class GlobToolTest {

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

    private void write(String rel, String content) throws IOException {
        Path p = root.resolve(rel);
        Files.createDirectories(p.getParent());
        Files.writeString(p, content);
        long mtime = nextMtime;
        nextMtime += 1_000L;
        Files.setLastModifiedTime(p, FileTime.fromMillis(mtime));
        mtimes.put(rel, mtime);
    }

    private static String nativePath(String slashRel) {
        return slashRel.replace('/', File.separatorChar);
    }

    private static List<String> lines(String output) {
        if (output.isEmpty()) return List.of();
        return Arrays.asList(output.split("\\R"));
    }

    private List<String> sortedLines(String output) {
        List<String> list = new ArrayList<>(lines(output));
        list.sort(String::compareTo);
        return list;
    }

    /** 关掉索引执行一次（即旧行为 walk），用来做逐字节对照。 */
    private String walkOnly(GlobTool tool, Map<String, Object> args) {
        System.setProperty("mewcode.index.enabled", "false");
        try {
            var r = tool.execute(args);
            assertFalse(r.isError(), r.output());
            return r.output();
        } finally {
            System.clearProperty("mewcode.index.enabled");
        }
    }

    // =========================================================================
    // 1. 基本匹配 + mtime 倒序 + 相对路径输出
    // =========================================================================

    @Test
    void findsNestedJavaFilesSortedByMtimeDescending() throws IOException {
        workspace();
        write("src/a.java", "class A {}");
        write("src/deep/b.java", "class B {}");
        write("c.java", "class C {}");
        write("README.md", "# readme");

        GlobTool tool = new GlobTool(root, cache);
        var result = tool.execute(Map.of("pattern", "**/*.java"));
        assertFalse(result.isError(), result.output());

        List<String> out = lines(result.output());
        // Java glob 中 **/*.java 不匹配顶层 c.java，只匹配嵌套文件；先验证嵌套结果按 mtime 倒序
        List<String> expected = new ArrayList<>(List.of("src/a.java", "src/deep/b.java"));
        expected.sort((x, y) -> Long.compare(mtimes.get(y), mtimes.get(x)));
        List<String> expectedNative = expected.stream().map(GlobToolTest::nativePath).toList();
        assertEquals(expectedNative, out);
        // 嵌套路径使用本机分隔符，相对工作区根
        assertTrue(out.contains("src" + File.separator + "deep" + File.separator + "b.java"));
        assertFalse(result.output().contains("README.md"));
        // 输出顺序与 mtime 一致（倒序）
        for (int i = 1; i < expected.size(); i++) {
            assertTrue(mtimes.get(expected.get(i - 1)) >= mtimes.get(expected.get(i)));
        }
        // Java glob 也按文件名匹配：*.java 匹配所有 .java（含嵌套），按 mtime 倒序
        List<String> allJava = new ArrayList<>(List.of("c.java", "src/a.java", "src/deep/b.java"));
        allJava.sort((x, y) -> Long.compare(mtimes.get(y), mtimes.get(x)));
        var topLevel = tool.execute(Map.of("pattern", "*.java"));
        assertEquals(allJava.stream().map(GlobToolTest::nativePath).toList(), lines(topLevel.output()));
    }

    @Test
    void indexedResultEqualsWalkFallbackForManyPatterns() throws IOException {
        workspace();
        write("a.txt", "a");
        write("b.md", "b");
        write("src/x.txt", "x");
        write("src/y.java", "y");
        write("src/nested/z.md", "z");
        write("src/nested/w.txt", "w");
        write("lib/q.txt", "q");

        GlobTool tool = new GlobTool(root, cache);
        String[] patterns = {"*.txt", "**/*.txt", "src/*.java", "**/nested/*.md", "**/*", "src/**/*"};
        for (String pattern : patterns) {
            for (String base : new String[] {".", "src", "src/nested"}) {
                Map<String, Object> args = Map.of("pattern", pattern, "path", base);
                String indexed = tool.execute(args).output();
                String walked = walkOnly(tool, args);
                assertEquals(walked, indexed, "indexed vs walk for pattern=" + pattern + " path=" + base);
            }
        }
    }

    // =========================================================================
    // 2. 跳过目录 / 子目录基准路径 / 空与错误分支
    // =========================================================================

    @Test
    void skipsSkippedDirectoriesLikeWalk() throws IOException {
        workspace();
        write("src/ok.js", "ok");
        write(".git/config", "git");
        write("node_modules/pkg/index.js", "nm");
        write("__pycache__/x.pyc", "pyc");
        write(".venv/lib/a.py", "venv");
        write("build/out.js", "build");
        write("dist/bundle.js", "dist");
        write(".idea/workspace.xml", "idea");

        GlobTool tool = new GlobTool(root, cache);
        var result = tool.execute(Map.of("pattern", "**/*"));
        assertFalse(result.isError());
        assertEquals(List.of(nativePath("src/ok.js")), lines(result.output()));
        assertEquals(walkOnly(tool, Map.of("pattern", "**/*")), result.output());
    }

    @Test
    void subdirectoryBasePathReturnsPathsRelativeToBase() throws IOException {
        workspace();
        write("src/a.java", "a");
        write("src/sub/b.java", "b");
        write("other/c.java", "c");

        GlobTool tool = new GlobTool(root, cache);
        var result = tool.execute(Map.of("pattern", "**/*.java", "path", "src"));
        assertFalse(result.isError(), result.output());
        List<String> out = lines(result.output());
        // **/*.java 只匹配 src 下的嵌套文件（src/sub/b.java），不匹配顶层 src/a.java
        assertEquals(List.of(nativePath("sub/b.java")), out);
        assertFalse(result.output().contains("other"));
        assertFalse(result.output().contains("src" + File.separator));
        assertEquals(walkOnly(tool, Map.of("pattern", "**/*.java", "path", "src")), result.output());
        // Java glob 也按文件名匹配：*.java 在 src 下匹配 a.java 与 sub/b.java（相对 src，按 mtime 倒序）
        List<String> expectedAll = new ArrayList<>(List.of("a.java", "sub/b.java"));
        expectedAll.sort((x, y) -> Long.compare(mtimes.get("src/" + y), mtimes.get("src/" + x)));
        var topLevel = tool.execute(Map.of("pattern", "*.java", "path", "src"));
        assertEquals(expectedAll.stream().map(GlobToolTest::nativePath).toList(), lines(topLevel.output()));
    }

    @Test
    void errorAndEmptyCases() throws IOException {
        workspace();
        write("a.txt", "a");

        GlobTool tool = new GlobTool(root, cache);

        var noPattern = tool.execute(Map.of());
        assertTrue(noPattern.isError());
        assertEquals("Error: pattern is required", noPattern.output());

        var emptyPattern = tool.execute(Map.of("pattern", ""));
        assertTrue(emptyPattern.isError());
        assertEquals("Error: pattern is required", emptyPattern.output());

        var missingPath = tool.execute(Map.of("pattern", "*", "path", "no-such-dir"));
        assertTrue(missingPath.isError());
        assertTrue(missingPath.output().startsWith("Error: path not found: no-such-dir"));

        var fileAsPath = tool.execute(Map.of("pattern", "*", "path", "a.txt"));
        assertTrue(fileAsPath.isError());
        assertTrue(fileAsPath.output().startsWith("Error: path not found: a.txt"));

        var noMatch = tool.execute(Map.of("pattern", "*.zzz"));
        assertFalse(noMatch.isError());
        assertEquals("No files matched the pattern.", noMatch.output());
    }

    // =========================================================================
    // 3. 索引复用 / 增量更新 / 显式失效 / 开关回退
    // =========================================================================

    @Test
    void repeatedQueriesBuildIndexOnceAndPickUpNewFiles() throws IOException {
        workspace();
        write("src/a.txt", "a");
        write("src/b.txt", "b");

        GlobTool tool = new GlobTool(root, cache);
        Map<String, Object> args = Map.of("pattern", "**/*.txt");
        String first = tool.execute(args).output();
        String second = tool.execute(args).output();
        String third = tool.execute(args).output();
        assertEquals(first, second);
        assertEquals(first, third);

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        assertEquals(1, index.fullScanCount(), "重复查询不应重复全量扫描");
        long incrementalAfterWarm = index.incrementalScanCount();

        // 新增文件并推进所在目录 mtime：增量扫描应只重列该目录，不触发全量重建
        Path srcDir = root.resolve("src");
        long dirTime = Files.getLastModifiedTime(srcDir).toMillis();
        write("src/new.txt", "new");
        Files.setLastModifiedTime(srcDir, FileTime.fromMillis(dirTime + 5_000L));

        String afterAdd = tool.execute(args).output();
        assertTrue(lines(afterAdd).contains(nativePath("src/new.txt")), afterAdd);
        assertEquals(1, index.fullScanCount());
        assertTrue(index.incrementalScanCount() > incrementalAfterWarm);
    }

    @Test
    void writeFileInvalidationMakesNewFileVisibleWithoutWaitingForTtlOrDirMtime() throws IOException {
        workspace();
        Path src = root.resolve("src");
        write("src/a.txt", "a");

        GlobTool tool = new GlobTool(root, cache);
        Map<String, Object> args = Map.of("pattern", "**/*.txt");
        String before = tool.execute(args).output();
        assertFalse(before.contains("new.txt"));

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        assertEquals(1, index.fullScanCount());
        long dirTime = Files.getLastModifiedTime(src).toMillis();

        // 通过 WriteFileTool 写入新文件（它内部会通知索引失效），然后还原目录 mtime：
        // 即使目录 mtime 没变、TTL 未过期，下一次查询也必须立即发现新文件。
        Path newFile = src.resolve("new.txt");
        var writeResult = new WriteFileTool().execute(Map.of(
                "file_path", newFile.toString(),
                "content", "hello"));
        assertFalse(writeResult.isError(), writeResult.output());
        Files.setLastModifiedTime(src, FileTime.fromMillis(dirTime));

        String after = tool.execute(args).output();
        assertTrue(lines(after).contains(nativePath("src/new.txt")), after);
        assertEquals(1, index.fullScanCount(), "显式失效不应触发全量重建");
    }

    @Test
    void indexDisabledFallsBackToWalkAndCreatesNoCache() throws IOException {
        workspace();
        write("src/a.txt", "a");
        write("b.txt", "b");
        System.setProperty("mewcode.index.enabled", "false");
        try {
            GlobTool tool = new GlobTool(root, cache);
            var result = tool.execute(Map.of("pattern", "*.txt"));
            assertFalse(result.isError(), result.output());
            assertEquals(2, lines(result.output()).size());
            Path cacheFile = WorkspaceIndex.cacheFileFor(root, cache);
            assertFalse(Files.exists(cacheFile), "索引关闭时不应落盘缓存");
            assertFalse(Files.exists(cacheDir()), "索引关闭时不应创建缓存目录");
        } finally {
            System.clearProperty("mewcode.index.enabled");
        }
    }

    private Path cacheDir() {
        return cache;
    }

    // =========================================================================
    // 4. 大目录：索引查询 vs 每轮 walk 的时间证据（只打印，不做脆性时间断言）
    // =========================================================================

    @Test
    void largeWorkspacePerformanceEvidence() throws IOException {
        workspace();
        int dirs = 40;
        int filesPerDir = 20;
        for (int d = 0; d < dirs; d++) {
            for (int f = 0; f < filesPerDir; f++) {
                write("pkg" + d + "/file" + f + ".txt", "content " + d + "-" + f);
            }
        }
        int total = dirs * filesPerDir;
        Map<String, Object> args = Map.of("pattern", "**/*.txt");
        GlobTool tool = new GlobTool(root, cache);

        // 旧行为：每轮 walk + 逐命中 stat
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

        // 索引：首次全量构建
        t0 = System.nanoTime();
        String first = tool.execute(args).output();
        long firstMs = (System.nanoTime() - t0) / 1_000_000L;

        // 索引：重复查询（目录 mtime 未变，只 stat 目录）
        t0 = System.nanoTime();
        String repeat = tool.execute(args).output();
        long repeatMs = (System.nanoTime() - t0) / 1_000_000L;

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        System.out.printf(
                "[GlobToolTest] %d files / %d dirs: walk-each-query=%d ms, index-first=%d ms, "
                        + "index-repeat=%d ms (fullScan=%d, incremental=%d, dirLists=%d, fileStats=%d)%n",
                total, dirs + 1, walkMs, firstMs, repeatMs,
                index.fullScanCount(), index.incrementalScanCount(),
                index.dirListCount(), index.fileStatCount());

        assertEquals(total, lines(first).size());
        assertEquals(total, lines(repeat).size());
        assertEquals(total, lines(walked).size());
        assertEquals(sortedLines(walked), sortedLines(first));
        assertEquals(first, repeat);
        assertEquals(1, index.fullScanCount());
    }
}
