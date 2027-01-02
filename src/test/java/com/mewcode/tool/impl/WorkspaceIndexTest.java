package com.mewcode.tool.impl;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.*;

/**
 * WorkspaceIndex 单元测试：跳过目录、增量新增/修改/删除、持久化 roundtrip、
 * 显式失效（含同毫秒写入与“先写后建索引”的 pending 失效）、并发安全、缓存损坏回退。
 */
class WorkspaceIndexTest {

    @TempDir
    Path tempDir;

    @AfterEach
    void tearDown() {
        WorkspaceIndex.resetInstances();
    }

    // =========================================================================
    // 辅助
    // =========================================================================

    private static Path write(Path root, String rel, String content) throws IOException {
        Path p = root.resolve(rel);
        Files.createDirectories(p.getParent());
        Files.writeString(p, content);
        return p;
    }

    /** 把路径 mtime 调整为当前值 + deltaMs，确保目录/文件 mtime 与缓存记录不同。 */
    private static FileTime bumpMtime(Path p, long deltaMs) throws IOException {
        FileTime old = Files.getLastModifiedTime(p);
        FileTime next = FileTime.fromMillis(old.toMillis() + deltaMs);
        Files.setLastModifiedTime(p, next);
        return next;
    }

    /**
     * 把整棵树的目录 mtime 回拨到过去，避开 WorkspaceIndex 的 racy mtime 保护窗口，
     * 让“目录未变化就不重列目录”的确定性计数断言在粗粒度文件系统上也能稳定成立。
     */
    private static void ageDirs(Path root, long ageMs) throws IOException {
        long old = System.currentTimeMillis() - ageMs;
        try (Stream<Path> s = Files.walk(root)) {
            for (Path p : s.filter(Files::isDirectory).sorted(Comparator.reverseOrder()).toList()) {
                Files.setLastModifiedTime(p, FileTime.fromMillis(old));
            }
        }
    }

    /** ttl=0（每次都 stat 目录）、全量校验 1 小时（只走增量目录扫描）、落盘不节流。 */
    private static WorkspaceIndex incrementalIndex(Path root, Path cacheDir) {
        return new WorkspaceIndex(root, cacheDir, 0L, 3_600_000L, 0L);
    }

    private static List<String> paths(List<WorkspaceIndex.FileEntry> entries) {
        return entries.stream().map(WorkspaceIndex.FileEntry::path).toList();
    }

    private static WorkspaceIndex.FileEntry entry(List<WorkspaceIndex.FileEntry> entries, String rel) {
        return entries.stream().filter(e -> e.path().equals(rel)).findFirst().orElse(null);
    }

    private static List<String> sortedPaths(Path root) throws IOException {
        try (Stream<Path> s = Files.walk(root)) {
            return s.filter(Files::isRegularFile)
                    .map(p -> root.relativize(p).toString().replace('\\', '/'))
                    .sorted()
                    .toList();
        }
    }

    // =========================================================================
    // 1. 排除目录 & 元数据
    // =========================================================================

    @Test
    void excludesSkippedDirectoriesAndRecordsMetadata() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        write(root, "README.md", "readme");
        write(root, "src/Main.java", "class Main {}");
        write(root, "src/sub/Util.java", "class Util {}");

        List<String> skipDirs = List.of(
                ".git", "node_modules", "__pycache__", ".venv", ".tox", ".mypy_cache",
                ".idea", ".gradle", "dist", "build");
        for (String d : skipDirs) {
            write(root, d + "/ignored.txt", "should not be indexed");
        }
        write(root, "node_modules/pkg/deep/index.js", "x");
        write(root, "build/classes/Main.class", "x");

        WorkspaceIndex index = incrementalIndex(root, cache);
        List<WorkspaceIndex.FileEntry> entries = index.entries();

        assertEquals(Set.of("README.md", "src/Main.java", "src/sub/Util.java"),
                new HashSet<>(paths(entries)));
        for (WorkspaceIndex.FileEntry e : entries) {
            for (String d : skipDirs) {
                assertFalse(e.path().equals(d) || e.path().startsWith(d + "/"),
                        "skip dir leaked into index: " + e.path());
            }
        }
        // 快照按路径字典序稳定排序
        assertEquals(paths(entries).stream().sorted().toList(), paths(entries));
        assertEquals(1, index.fullScanCount());
        assertEquals(0, index.diskLoadCount());

        // 元数据与真实文件一致
        WorkspaceIndex.FileEntry main = entry(entries, "src/Main.java");
        assertNotNull(main);
        assertEquals(Files.size(root.resolve("src/Main.java")), main.size());
        assertEquals(Files.getLastModifiedTime(root.resolve("src/Main.java")).toMillis(), main.mtimeMs());
    }

    @Test
    void workspaceRootNamedLikeSkippedDirIsEmpty() throws IOException {
        // 与 walkFileTree 的 preVisitDirectory(root) 行为一致：根目录名命中 SKIP_DIRS 时整棵跳过
        Path root = tempDir.resolve("build");
        write(root, "a.txt", "a");
        WorkspaceIndex index = incrementalIndex(root, tempDir.resolve("cache"));
        assertTrue(index.entries().isEmpty());
        assertEquals(1, index.fullScanCount());
        assertEquals(0, index.dirListCount());
    }

    // =========================================================================
    // 2. 增量新增 / 修改 / 删除
    // =========================================================================

    @Test
    void incrementalRefreshHandlesAddModifyAndDelete() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        write(root, "a.txt", "alpha");
        write(root, "src/b.txt", "beta");
        write(root, "src/nested/c.txt", "gamma");
        ageDirs(root, 120_000L);

        WorkspaceIndex index = incrementalIndex(root, cache);
        List<WorkspaceIndex.FileEntry> entries = index.entries();
        assertEquals(3, entries.size());
        assertEquals(1, index.fullScanCount());
        assertEquals(0, index.incrementalScanCount());
        long listsAfterBuild = index.dirListCount(); // root + src + src/nested
        assertEquals(3, listsAfterBuild);

        // --- 新增：新文件放进已有目录 src，只重扫 src（目录 mtime 变化） ---
        Path srcDir = root.resolve("src");
        FileTime srcTimeBefore = Files.getLastModifiedTime(srcDir);
        write(root, "src/new.txt", "new content");
        Files.setLastModifiedTime(srcDir, FileTime.fromMillis(srcTimeBefore.toMillis() + 5000));

        entries = index.entries();
        assertEquals(Set.of("a.txt", "src/b.txt", "src/nested/c.txt", "src/new.txt"),
                new HashSet<>(paths(entries)));
        assertEquals(1, index.fullScanCount(), "增量刷新不应触发全量重建");
        assertEquals(1, index.incrementalScanCount());
        assertEquals(listsAfterBuild + 1, index.dirListCount(), "只有 mtime 变化的 src 需要列目录");
        WorkspaceIndex.FileEntry newEntry = entry(entries, "src/new.txt");
        assertNotNull(newEntry);
        assertEquals("new content".length(), newEntry.size());

        // --- 原地修改：mtime 变了但目录 mtime 不变，TTL 防抖期间不重扫；显式 invalidate 立即生效 ---
        Path b = root.resolve("src/b.txt");
        long oldDirMtime = Files.getLastModifiedTime(srcDir).toMillis();
        FileTime oldFileMtime = Files.getLastModifiedTime(b);
        Files.writeString(b, "beta-beta");
        // 还原目录 mtime，模拟“目录 mtime 未变”的原地内容修改
        Files.setLastModifiedTime(srcDir, FileTime.fromMillis(oldDirMtime));
        Files.setLastModifiedTime(b, FileTime.fromMillis(oldFileMtime.toMillis() + 3000));

        long listsBeforeModify = index.dirListCount();
        long fullScansBeforeModify = index.fullScanCount();
        entries = index.entries();
        // 没有任何目录变化：增量目录扫描不列目录、不 stat 文件，条目仍缓存旧 size
        assertEquals(listsBeforeModify, index.dirListCount());
        assertEquals("beta".length(), entry(entries, "src/b.txt").size(),
                "目录 mtime 未变时，缓存条目保持旧 size，直到显式失效或全量校验");
        assertEquals(fullScansBeforeModify, index.fullScanCount());

        WorkspaceIndex.invalidatePath(b);
        entries = index.entries();
        WorkspaceIndex.FileEntry updated = entry(entries, "src/b.txt");
        assertNotNull(updated);
        assertEquals("beta-beta".length(), updated.size());
        assertEquals(oldFileMtime.toMillis() + 3000, updated.mtimeMs());
        assertEquals(fullScansBeforeModify, index.fullScanCount());
        assertEquals(listsBeforeModify, index.dirListCount(), "显式 invalidate 只看脏文件，不重列目录");

        // --- 删除文件：目录 mtime 变化被增量扫描发现 ---
        Path nestedDir = root.resolve("src/nested");
        long listsBeforeDelete = index.dirListCount();
        Files.delete(nestedDir.resolve("c.txt"));
        // 设为“过去且不同于缓存值”的 mtime：既让 mtime 变化可被增量发现，
        // 又避开 racy 窗口，避免后续查询重复列目录影响计数断言。
        Files.setLastModifiedTime(nestedDir, FileTime.fromMillis(System.currentTimeMillis() - 60_000));

        entries = index.entries();
        assertFalse(paths(entries).contains("src/nested/c.txt"));
        assertEquals(3, entries.size());
        assertEquals(1, index.fullScanCount());
        assertEquals(listsBeforeDelete + 1, index.dirListCount(), "只有被删文件所在目录被重扫");

        // --- 删除文件 + 显式 invalidate（不依赖目录 mtime，立即消失） ---
        Path a = root.resolve("a.txt");
        Files.delete(a);
        long listsBeforeInvalidateDelete = index.dirListCount();
        WorkspaceIndex.invalidatePath(a);
        entries = index.entries();
        assertFalse(paths(entries).contains("a.txt"));
        assertEquals(1, index.fullScanCount());
        // 显式失效删除会强制重扫父目录确认，因此根目录被重列一次
        assertEquals(listsBeforeInvalidateDelete + 1, index.dirListCount());

        // --- 删除整棵子树 ---
        write(root, "extra/x/y.txt", "deep");
        entries = index.entries();
        assertTrue(paths(entries).contains("extra/x/y.txt"));
        deleteRecursively(root.resolve("extra"));
        Files.setLastModifiedTime(root, FileTime.fromMillis(System.currentTimeMillis() - 60_000));
        entries = index.entries();
        assertFalse(paths(entries).stream().anyMatch(p -> p.startsWith("extra/")));
        assertEquals(1, index.fullScanCount());
    }

    @Test
    void detectsNewDirectoryCreatedImmediatelyAfterBuildInSameClockTick() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        write(root, "a.txt", "alpha");

        // 不 age、不 bump mtime、不 invalidate：目录 mtime 处在 racy 窗口内，
        // 即使 Linux 粗粒度时间戳与缓存相同，也必须重新列目录发现新增内容。
        WorkspaceIndex index = incrementalIndex(root, cache);
        assertEquals(List.of("a.txt"), paths(index.entries()));

        write(root, "fresh/deep/new.txt", "fresh");
        List<String> after = paths(index.entries());
        assertTrue(after.contains("fresh/deep/new.txt"), "same-tick directory change must be detected: " + after);
        assertEquals(1, index.fullScanCount(), "应走增量而不是全量重建");
    }

    private static void deleteRecursively(Path dir) throws IOException {
        try (Stream<Path> s = Files.walk(dir)) {
            for (Path p : s.sorted(Comparator.reverseOrder()).toList()) {
                Files.delete(p);
            }
        }
    }

    // =========================================================================
    // 3. 持久化 roundtrip
    // =========================================================================

    @Test
    void persistsToHashedCacheFileAndLoadsWithoutRescanning() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        write(root, "a.txt", "alpha");
        write(root, "src/b.txt", "beta");
        write(root, "src/nested/c.txt", "gamma");
        write(root, "node_modules/skip.js", "skip");
        ageDirs(root, 120_000L);

        WorkspaceIndex first = incrementalIndex(root, cache);
        List<WorkspaceIndex.FileEntry> expected = first.entries();
        assertEquals(3, expected.size());
        assertEquals(1, first.fullScanCount());

        // 缓存路径必须是 ~/.mewcode/cache/index-<sha256(workDir)>.json 这一命名方式的等价物
        String hash = WorkspaceIndex.sha256Hex(root.toAbsolutePath().normalize().toString());
        assertEquals(hash.length(), 64);
        assertEquals(cache.resolve("index-" + hash + ".json"), first.cacheFile());
        Path cacheFile = first.cacheFile();
        assertTrue(Files.isRegularFile(cacheFile), "cache file must exist after first query: " + cacheFile);

        String json = Files.readString(cacheFile);
        assertTrue(json.contains("\"version\""), "cache should be versioned JSON");
        assertTrue(json.contains("\"files\""), "cache should contain files");
        assertTrue(json.contains("\"dirs\""), "cache should contain dir mtimes");

        // 第二个实例（模拟新进程）：从缓存加载，只 stat 目录，不列目录、不 stat 文件、不做全量扫描
        WorkspaceIndex second = incrementalIndex(root, cache);
        List<WorkspaceIndex.FileEntry> actual = second.entries();
        assertEquals(expected, actual);
        assertTrue(second.isLoadedFromDisk());
        assertEquals(0, second.fullScanCount(), "命中缓存后不应全量重建");
        assertEquals(1, second.diskLoadCount());
        assertEquals(0, second.dirListCount(), "目录 mtime 全未变：不该列任何目录");
        assertEquals(0, second.fileStatCount(), "目录 mtime 全未变：不该 stat 任何文件");
        assertEquals(3, second.dirStatCount(), "只 stat 已知目录（root、src、src/nested）");
        assertEquals(1, second.incrementalScanCount());

        // 缓存加载后：新增文件走增量（不是全量重建）
        Path srcDir = root.resolve("src");
        FileTime srcTime = Files.getLastModifiedTime(srcDir);
        write(root, "src/d.txt", "delta");
        Files.setLastModifiedTime(srcDir, FileTime.fromMillis(srcTime.toMillis() + 5000));
        List<WorkspaceIndex.FileEntry> afterAdd = second.entries();
        assertTrue(paths(afterAdd).contains("src/d.txt"));
        assertEquals(0, second.fullScanCount());
        assertEquals(1, second.dirListCount());

        // 缓存加载后能发现“缓存落盘之后发生的删除”
        Path nestedDir = root.resolve("src/nested");
        Files.delete(nestedDir.resolve("c.txt"));
        bumpMtime(nestedDir, 4000);
        WorkspaceIndex third = incrementalIndex(root, cache);
        List<WorkspaceIndex.FileEntry> afterDelete = third.entries();
        assertTrue(third.isLoadedFromDisk());
        assertFalse(paths(afterDelete).contains("src/nested/c.txt"));
        assertTrue(paths(afterDelete).contains("src/d.txt"));
        assertEquals(0, third.fullScanCount());
    }

    @Test
    void corruptOrIncompatibleCacheFallsBackToFullScan() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        write(root, "a.txt", "alpha");
        write(root, "src/b.txt", "beta");

        WorkspaceIndex seed = incrementalIndex(root, cache);
        assertEquals(2, seed.entries().size());
        Path cacheFile = seed.cacheFile();

        // 1) 非法 JSON
        Files.writeString(cacheFile, "{ this is not json !!!");
        WorkspaceIndex corrupted = incrementalIndex(root, cache);
        List<WorkspaceIndex.FileEntry> entries = corrupted.entries();
        assertFalse(corrupted.isLoadedFromDisk());
        assertEquals(1, corrupted.fullScanCount());
        assertEquals(Set.of("a.txt", "src/b.txt"), new HashSet<>(paths(entries)));

        // 2) 版本不兼容
        Files.writeString(cacheFile, "{\"version\":999,\"root\":\"whatever\",\"files\":[],\"dirs\":[]}");
        WorkspaceIndex wrongVersion = incrementalIndex(root, cache);
        entries = wrongVersion.entries();
        assertFalse(wrongVersion.isLoadedFromDisk());
        assertEquals(1, wrongVersion.fullScanCount());
        assertEquals(2, entries.size());

        // 3) root 不匹配
        Files.writeString(cacheFile, "{\"version\":1,\"root\":\"C:/some/other/root\",\"files\":[],\"dirs\":[]}");
        WorkspaceIndex wrongRoot = incrementalIndex(root, cache);
        entries = wrongRoot.entries();
        assertFalse(wrongRoot.isLoadedFromDisk());
        assertEquals(1, wrongRoot.fullScanCount());
        assertEquals(Set.of("a.txt", "src/b.txt"), new HashSet<>(paths(entries)));
    }

    // =========================================================================
    // 4. 显式失效 / TTL / 同秒写入 / pending 失效
    // =========================================================================

    @Test
    void explicitInvalidateBypassesFreshTtlAndSameMillisecondMtime() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        Path file = write(root, "a.txt", "hello");

        // TTL 60s：不靠目录扫描，只靠显式失效
        WorkspaceIndex index = new WorkspaceIndex(root, cache, 60_000L, 3_600_000L, 0L);
        List<WorkspaceIndex.FileEntry> entries = index.entries();
        assertEquals(1, index.fullScanCount());
        assertEquals(0, index.incrementalScanCount());
        long oldMtime = entry(entries, "a.txt").mtimeMs();
        assertEquals("hello".length(), entry(entries, "a.txt").size());
        long listsAfterBuild = index.dirListCount();
        assertEquals(1, listsAfterBuild, "首次构建只列 root 一次");

        // 同毫秒内覆盖写：size 变了但 mtime 保持旧值（模拟粗粒度文件系统/快速连续写）
        Files.writeString(file, "hello world");
        Files.setLastModifiedTime(file, FileTime.fromMillis(oldMtime));

        // TTL 未过期：普通查询看不到（符合 TTL 防抖设计）
        entries = index.entries();
        assertEquals("hello".length(), entry(entries, "a.txt").size());
        assertEquals(0, index.incrementalScanCount(), "TTL 内不应 stat 目录");

        // 显式失效：立即生效，不受 TTL 限制，也不需要列目录
        WorkspaceIndex.invalidatePath(file);
        entries = index.entries();
        assertEquals("hello world".length(), entry(entries, "a.txt").size());
        assertEquals(oldMtime, entry(entries, "a.txt").mtimeMs(), "mtime 未变时也必须刷新 size");
        assertEquals(1, index.fullScanCount());
        assertEquals(listsAfterBuild, index.dirListCount(), "显式失效不应列目录");
    }

    @Test
    void invalidateBeforeAnyInstanceExistsIsAppliedOnFirstLoad() throws IOException {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        write(root, "a.txt", "alpha");
        Path srcDir = root.resolve("src");
        write(root, "src/b.txt", "beta");
        ageDirs(root, 120_000L);

        // 第一次查询：全量构建并落盘缓存
        WorkspaceIndex first = new WorkspaceIndex(root, cache, 0L, 3_600_000L, 0L);
        assertEquals(2, first.entries().size());
        assertTrue(Files.isRegularFile(first.cacheFile()));

        // 模拟进程内还没有索引实例的时刻（例如刚启动就 WriteFile），写新文件并还原目录 mtime，
        // 让增量目录扫描无法靠 mtime 发现它；只能靠 pending 失效
        WorkspaceIndex.resetInstances();
        FileTime rootTime = Files.getLastModifiedTime(root);
        FileTime srcTime = Files.getLastModifiedTime(srcDir);
        Path newFile = srcDir.resolve("new.txt");
        Files.writeString(newFile, "new");
        Files.setLastModifiedTime(srcDir, srcTime);
        Files.setLastModifiedTime(root, rootTime);
        WorkspaceIndex.invalidatePath(newFile); // 无实例覆盖 → 记录 pending

        WorkspaceIndex second = new WorkspaceIndex(root, cache, 0L, 3_600_000L, 0L);
        List<WorkspaceIndex.FileEntry> entries = second.entries();
        assertTrue(second.isLoadedFromDisk());
        assertEquals(0, second.fullScanCount());
        assertTrue(paths(entries).contains("src/new.txt"), "pending 失效必须在首次加载时补上");
        assertEquals(0, second.dirListCount(), "目录 mtime 未变：不是靠重列目录发现的");
        assertEquals(3, entries.size());
    }

    // =========================================================================
    // 5. 并发
    // =========================================================================

    @Test
    void concurrentFirstQueriesBuildIndexOnlyOnce() throws Exception {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        for (int d = 0; d < 30; d++) {
            for (int f = 0; f < 5; f++) {
                write(root, "d" + d + "/f" + f + ".txt", "content-" + d + "-" + f);
            }
        }
        int threads = 8;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<List<WorkspaceIndex.FileEntry>>> futures = new ArrayList<>();
        for (int i = 0; i < threads; i++) {
            futures.add(pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                return WorkspaceIndex.forRoot(root, cache).entries();
            }));
        }
        start.countDown();
        for (Future<List<WorkspaceIndex.FileEntry>> f : futures) {
            List<WorkspaceIndex.FileEntry> entries = f.get(30, TimeUnit.SECONDS);
            assertEquals(150, entries.size());
            assertEquals(paths(entries).stream().sorted().toList(), paths(entries));
        }
        pool.shutdownNow();
        pool.awaitTermination(5, TimeUnit.SECONDS);

        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        assertEquals(1, index.fullScanCount(), "并发首次查询只允许一次全量构建");
        assertEquals(150, index.entries().size());
    }

    @Test
    void concurrentReadersSeeConsistentSnapshotsWhileWriterInvalidates() throws Exception {
        Path root = tempDir.resolve("repo");
        Path cache = tempDir.resolve("cache");
        for (int d = 0; d < 10; d++) {
            for (int f = 0; f < 10; f++) {
                write(root, "d" + d + "/f" + f + ".txt", "content");
            }
        }
        WorkspaceIndex index = WorkspaceIndex.forRoot(root, cache);
        assertEquals(100, index.entries().size());

        int readers = 6;
        int writes = 20;
        ExecutorService pool = Executors.newFixedThreadPool(readers + 1);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<?>> futures = new ArrayList<>();
        for (int r = 0; r < readers; r++) {
            futures.add(pool.submit(() -> {
                start.await(5, TimeUnit.SECONDS);
                for (int i = 0; i < 40; i++) {
                    List<WorkspaceIndex.FileEntry> snapshot = index.entries();
                    List<String> p = paths(snapshot);
                    assertTrue(snapshot.size() >= 100 && snapshot.size() <= 100 + writes,
                            "unexpected snapshot size " + snapshot.size());
                    assertEquals(p.stream().sorted().toList(), p, "snapshot must be sorted");
                }
                return null;
            }));
        }
        Future<?> writer = pool.submit(() -> {
            start.await(5, TimeUnit.SECONDS);
            for (int i = 0; i < writes; i++) {
                Path f = root.resolve("gen-" + i + ".txt");
                Files.writeString(f, "generated-" + i);
                WorkspaceIndex.invalidatePath(f);
            }
            return null;
        });
        start.countDown();
        for (Future<?> f : futures) {
            f.get(30, TimeUnit.SECONDS);
        }
        writer.get(30, TimeUnit.SECONDS);
        pool.shutdownNow();
        pool.awaitTermination(5, TimeUnit.SECONDS);

        List<WorkspaceIndex.FileEntry> finalEntries = index.entries();
        assertEquals(100 + writes, finalEntries.size());
        for (int i = 0; i < writes; i++) {
            assertNotNull(entry(finalEntries, "gen-" + i + ".txt"), "gen-" + i + ".txt missing");
        }
        assertEquals(1, index.fullScanCount(), "并发读写过程中不应再次全量构建");
        assertEquals(paths(finalEntries).stream().sorted().toList(), paths(finalEntries));
    }

    // =========================================================================
    // 6. 大目录：增量只碰变化的目录
    // =========================================================================

    @Test
    void largeDirectoryIncrementalRefreshOnlyTouchesChangedDirectory() throws IOException {
        Path root = tempDir.resolve("large");
        Path cache = tempDir.resolve("cache");
        int dirs = 80;
        int filesPerDir = 10;
        for (int d = 0; d < dirs; d++) {
            for (int f = 0; f < filesPerDir; f++) {
                write(root, "d" + d + "/f" + f + ".txt", "content-" + d + "-" + f);
            }
        }
        ageDirs(root, 120_000L);

        WorkspaceIndex index = incrementalIndex(root, cache);
        long t0 = System.nanoTime();
        List<WorkspaceIndex.FileEntry> entries = index.entries();
        long fullBuildMs = (System.nanoTime() - t0) / 1_000_000L;
        assertEquals(dirs * filesPerDir, entries.size());
        assertEquals(1, index.fullScanCount());
        assertEquals(dirs + 1, index.dirListCount()); // root + 80 子目录
        // fileStatCount 统计列目录时对子项（800 文件 + 80 子目录）的 readAttributes 次数
        assertEquals(dirs * filesPerDir + dirs, index.fileStatCount());

        // 重复查询（目录 mtime 全未变）：只 stat 目录，不列目录、不 stat 文件
        long listsAfterBuild = index.dirListCount();
        long fileStatsAfterBuild = index.fileStatCount();
        long t1 = System.nanoTime();
        List<WorkspaceIndex.FileEntry> repeated = index.entries();
        long repeatMs = (System.nanoTime() - t1) / 1_000_000L;
        assertEquals(entries, repeated);
        assertEquals(1, index.fullScanCount(), "重复查询不应全量重建");
        assertEquals(1, index.incrementalScanCount());
        assertEquals(listsAfterBuild, index.dirListCount());
        assertEquals(fileStatsAfterBuild, index.fileStatCount());

        // 只改一个目录：仅该目录被重列，其余 81 个目录只 stat
        Path targetDir = root.resolve("d42");
        FileTime dirTime = Files.getLastModifiedTime(targetDir);
        write(root, "d42/new.txt", "new file");
        Files.setLastModifiedTime(targetDir, FileTime.fromMillis(dirTime.toMillis() + 5000));

        List<WorkspaceIndex.FileEntry> afterAdd = index.entries();
        assertEquals(dirs * filesPerDir + 1, afterAdd.size());
        assertNotNull(entry(afterAdd, "d42/new.txt"));
        assertEquals(listsAfterBuild + 1, index.dirListCount(), "只应重列 d42");
        assertEquals(1, index.fullScanCount());

        System.out.printf(
                "[WorkspaceIndexTest] %d files / %d dirs: initial full build=%d ms, repeat query=%d ms "
                        + "(extra dir listings=%d, extra file stats=%d), add-in-one-dir re-list=%d%n",
                dirs * filesPerDir, dirs + 1, fullBuildMs, repeatMs,
                index.dirListCount() - listsAfterBuild, index.fileStatCount() - fileStatsAfterBuild,
                index.dirListCount() - listsAfterBuild);
    }

    // =========================================================================
    // 7. 共享实例 / 配置开关
    // =========================================================================

    @Test
    void forRootSharesInstancePerRootAndCacheDir() {
        Path root = tempDir.resolve("repo");
        Path cacheA = tempDir.resolve("cacheA");
        Path cacheB = tempDir.resolve("cacheB");
        WorkspaceIndex a1 = WorkspaceIndex.forRoot(root, cacheA);
        WorkspaceIndex a2 = WorkspaceIndex.forRoot(root, cacheA);
        WorkspaceIndex b = WorkspaceIndex.forRoot(root, cacheB);
        assertSame(a1, a2, "同一 (root, cacheDir) 必须复用实例，避免重复建索引");
        assertNotSame(a1, b);
        assertEquals(root.toAbsolutePath().normalize(), a1.root());
        assertEquals(cacheA.toAbsolutePath().normalize(), a1.cacheDir());
    }

    @Test
    void skipDirSegmentHelperMatchesExpectedPaths() {
        assertFalse(WorkspaceIndex.isUnderSkippedDir("src/main/App.java"));
        assertFalse(WorkspaceIndex.isUnderSkippedDir("build.gradle.kts"));
        assertFalse(WorkspaceIndex.isUnderSkippedDir("distributed/notes.txt"));
        assertTrue(WorkspaceIndex.isUnderSkippedDir("node_modules/pkg/index.js"));
        assertTrue(WorkspaceIndex.isUnderSkippedDir("src/build/out.txt"));
        assertTrue(WorkspaceIndex.isUnderSkippedDir(".git/HEAD"));
    }
}
