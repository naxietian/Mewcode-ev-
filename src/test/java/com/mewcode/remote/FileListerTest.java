package com.mewcode.remote;

import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@code GET /files?q=&limit=} 的纯逻辑测试：过滤、排序、limit 钳制、跳过目录/符号链接、深度上限。
 * 不启动 Javalin，直接断言 {@link FileLister#list} 与 {@link FileLister#normalizeLimit}。
 */
class FileListerTest {

    private static void touch(Path root, String relative) throws IOException {
        Path file = root.resolve(relative);
        Files.createDirectories(file.getParent());
        Files.writeString(file, "x");
    }

    @Test
    void sortsPathPrefixThenNamePrefixThenContainsWithLengthAndLexicographicTieBreak(@TempDir Path root)
            throws IOException {
        // 档位 0（路径前缀）：app/one.txt、appendix.md（同长，按字典序：'/' < 'e'）
        // 档位 1（文件名前缀）：src/apple.txt、src/main/App.java（大小写不敏感）
        // 档位 2（仅包含）：docs/run-app.md、src/myapp/foo.txt
        for (String rel : List.of(
                "app/one.txt",
                "appendix.md",
                "src/apple.txt",
                "src/main/App.java",
                "docs/run-app.md",
                "src/myapp/foo.txt",
                "README.md")) {
            touch(root, rel);
        }

        List<String> expected = List.of(
                "app/one.txt",
                "appendix.md",
                "src/apple.txt",
                "src/main/App.java",
                "docs/run-app.md",
                "src/myapp/foo.txt");

        assertEquals(expected, FileLister.list(root, "app", 20));
        assertEquals(expected, FileLister.list(root, "APP", 20), "q 大小写不敏感");
        assertEquals(List.of("src/main/App.java"), FileLister.list(root, "MAIN/APP", 20));
        assertEquals(List.of(), FileLister.list(root, "不存在的词", 20));
    }

    @Test
    void emptyQueryReturnsFirstFilesLexicographically(@TempDir Path root) throws IOException {
        for (String rel : List.of("b.txt", "a.txt", "dir/c.txt", "Z.txt")) {
            touch(root, rel);
        }

        // 空/null/空白 q 都表示"全部文件"，直接按字典序取前 limit 个；大写字母字典序在前
        assertEquals(List.of("Z.txt", "a.txt", "b.txt", "dir/c.txt"), FileLister.list(root, "", 10));
        assertEquals(List.of("Z.txt", "a.txt", "b.txt", "dir/c.txt"), FileLister.list(root, null, 10));
        assertEquals(List.of("Z.txt", "a.txt", "b.txt", "dir/c.txt"), FileLister.list(root, "   ", 10));
        assertEquals(List.of("Z.txt", "a.txt"), FileLister.list(root, "", 2));
    }

    @Test
    void limitIsClampedToOneThroughFiftyWithDefaultTwenty(@TempDir Path root) throws IOException {
        for (int i = 0; i < 60; i++) {
            touch(root, String.format("file-%03d.txt", i));
        }

        assertEquals(20, FileLister.list(root, "", 20).size());
        assertEquals(FileLister.DEFAULT_LIMIT, FileLister.list(root, "", FileLister.DEFAULT_LIMIT).size());
        assertEquals(1, FileLister.list(root, "", 0).size());
        assertEquals(1, FileLister.list(root, "", -5).size());
        assertEquals(List.of("file-000.txt"), FileLister.list(root, "", 1));
        assertEquals(50, FileLister.list(root, "", 999).size(), "超过上限钳到 50");
        assertEquals("file-000.txt", FileLister.list(root, "", 999).get(0));
        assertEquals(50, FileLister.list(root, "", FileLister.MAX_LIMIT).size());

        assertEquals(FileLister.DEFAULT_LIMIT, FileLister.normalizeLimit(null));
        assertEquals(FileLister.DEFAULT_LIMIT, FileLister.normalizeLimit(""));
        assertEquals(FileLister.DEFAULT_LIMIT, FileLister.normalizeLimit("   "));
        assertEquals(FileLister.DEFAULT_LIMIT, FileLister.normalizeLimit("abc"));
        assertEquals(FileLister.DEFAULT_LIMIT, FileLister.normalizeLimit("99999999999999999999"));
        assertEquals(15, FileLister.normalizeLimit("15"));
        assertEquals(42, FileLister.normalizeLimit(" 42 "));
        assertEquals(1, FileLister.normalizeLimit("0"));
        assertEquals(1, FileLister.normalizeLimit("-3"));
        assertEquals(50, FileLister.normalizeLimit("51"));
        assertEquals(50, FileLister.normalizeLimit("999"));
    }

    @Test
    void skipsDependencyBuildCacheAndDotDirectoriesAtAnyDepth(@TempDir Path root) throws IOException {
        for (String dir : List.of(".git", ".mewcode", ".cache", ".gradle", ".idea",
                "node_modules", "target", "build", "dist", "out", "coverage", ".next")) {
            touch(root, dir + "/skipped.txt");
        }
        touch(root, "src/node_modules/skipped.js");
        touch(root, "src/target/skipped.class");
        touch(root, "src/keep.txt");
        touch(root, "visible.txt");

        List<String> files = FileLister.list(root, "", 50);

        assertEquals(List.of("src/keep.txt", "visible.txt"), files,
                "跳过目录（含任意层级）里的文件都不应出现");
        assertTrue(files.stream().noneMatch(p -> p.contains("node_modules") || p.contains("target")));
    }

    @Test
    void skipsSymbolicLinks(@TempDir Path root) throws IOException {
        touch(root, "visible.txt");
        touch(root, "target-dir/inside.txt");
        Path fileLink;
        Path dirLink;
        try {
            fileLink = Files.createSymbolicLink(root.resolve("link.txt"), root.resolve("visible.txt"));
            dirLink = Files.createSymbolicLink(root.resolve("linkdir"), root.resolve("target-dir"));
        } catch (UnsupportedOperationException | IOException | SecurityException e) {
            Assumptions.assumeTrue(false, "当前环境不允许创建符号链接: " + e.getMessage());
            return;
        }
        assertTrue(Files.isSymbolicLink(fileLink));
        assertTrue(Files.isSymbolicLink(dirLink));

        List<String> files = FileLister.list(root, "", 50);
        assertEquals(List.of("target-dir/inside.txt", "visible.txt"), files,
                "符号链接文件与目录都不应被跟随/列出");
        assertFalse(files.contains("link.txt"));
        assertTrue(files.stream().noneMatch(p -> p.startsWith("linkdir/")));
    }

    @Test
    void maxDepthCapsRecursion(@TempDir Path root) throws IOException {
        // 根目录直接子项深度 1；8 段路径的文件在深度 8（包含），9 段被截断
        touch(root, "a/b/c/d/e/f/g/inside8.txt");
        touch(root, "a/b/c/d/e/f/g/h/inside9.txt");

        List<String> files = FileLister.list(root, "", 50);

        assertEquals(List.of("a/b/c/d/e/f/g/inside8.txt"), files);
        assertTrue(files.stream().noneMatch(p -> p.endsWith("inside9.txt")));
    }

    @Test
    void missingOrNonDirectoryRootReturnsEmpty(@TempDir Path root) throws IOException {
        touch(root, "a.txt");

        assertEquals(List.of(), FileLister.list(root.resolve("does-not-exist"), "", 10));
        assertEquals(List.of(), FileLister.list(root.resolve("a.txt"), "", 10));
        assertEquals(List.of(), FileLister.list(null, "", 10));

        // 结果一定是相对路径且用正斜杠
        touch(root, "nested/deep/file.txt");
        List<String> files = new ArrayList<>(FileLister.list(root, "file", 10));
        assertEquals(List.of("nested/deep/file.txt"), files);
        assertTrue(files.stream().noneMatch(p -> p.contains("\\")));
    }
}
