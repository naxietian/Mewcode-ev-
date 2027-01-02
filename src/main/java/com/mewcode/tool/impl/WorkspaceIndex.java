package com.mewcode.tool.impl;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.locks.ReentrantLock;

/**
 * 工作区文件索引：缓存每个文件的相对路径、大小、mtime，以及每个目录的 mtime。
 *
 * <p>Glob/Grep 不再每次都全盘 {@code walkFileTree}：
 * <ul>
 *   <li>首次查询做全量扫描，并把索引持久化到
 *       {@code ~/.mewcode/cache/index-<sha256(workDir)>.json}；</li>
 *   <li>后续查询只 stat 已知目录：目录 mtime 没变就跳过整棵子树，变了才列目录并对账
 *       新增/删除（增量）；</li>
 *   <li>文件内容变更（不改目录 mtime）通过显式的 {@link #invalidate(Path)} /
 *       {@link #invalidatePath(Path)} 立即生效，或由 TTL 到期后的全量元数据校验兜底；</li>
 *   <li>目录 mtime 检测默认每次查询都执行（TTL=0，只 stat 已知目录、不读文件，开销很小），
 *       这样同一秒内或目录 mtime 恰好未变的写入也能被后续查询发现；可用 {@code mewcode.index.ttlMs}
 *       配置防抖窗口。显式失效（Write/Edit/删除后通知）不受 TTL 限制。</li>
 * </ul>
 *
 * <p>线程安全：内部状态由一把 {@link ReentrantLock} 保护，查询读取的是不可变快照。
 * 同一工作区根（同一缓存目录）在进程内共享一个实例，由 {@link #forRoot(Path, Path)} 管理。
 */
public final class WorkspaceIndex {

    /**
     * 索引跳过的目录名。Glob/Grep 与索引共用这一份集合，保证索引查询和 walk 回退语义一致。
     */
    public static final Set<String> SKIP_DIRS = Set.of(
            ".git", ".venv", "node_modules", "__pycache__", ".tox", ".mypy_cache",
            ".idea", ".gradle", "dist", "build"
    );

    /** 默认目录 mtime 防抖窗口：0 表示每次查询都做增量目录 stat 校验，保证新写入立即可见。 */
    public static final long DEFAULT_TTL_MS = 0L;
    /** 默认全量元数据校验周期：兜底检测不改变目录 mtime 的外部原地修改。 */
    public static final long DEFAULT_FULL_REVALIDATE_MS = 60_000L;
    /** 默认缓存落盘节流窗口。 */
    public static final long DEFAULT_PERSIST_THROTTLE_MS = 1_000L;

    /**
     * 目录 mtime 的“不稳定窗口”：目录时间戳落在最近 1 秒内时视为可能处于同一时钟粒度内，
     * 即使与缓存 mtime 相等也重新列目录。Linux 粗粒度时间戳（约 1~4ms tick，tmpfs 更粗）
     * 下，同一 tick 内“重建索引后立即新建文件/目录”可能得到与缓存相同的毫秒 mtime，
     * 仅比较 mtime 会漏掉变更（Git 的 racy-clean 思路）。超过窗口后按 mtime 精确跳过。
     */
    static final long RACY_MTIME_WINDOW_MS = 1_000L;

    private static final int CACHE_VERSION = 1;
    private static final long MIN_NANOS = Long.MIN_VALUE / 4;

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** root|normalizedCacheDir -> 索引实例。 */
    private static final ConcurrentHashMap<String, WorkspaceIndex> INSTANCES = new ConcurrentHashMap<>();

    /**
     * 所有构造过的索引实例（弱引用）。直接 new 出来的实例不在 {@link #INSTANCES} 里，
     * 但 Write/Edit 的失效通知也必须能到达它，否则“显式 invalidate 立即生效”的保证不成立。
     */
    private static final ConcurrentLinkedQueue<WeakReference<WorkspaceIndex>> ALL_INSTANCES =
            new ConcurrentLinkedQueue<>();

    /**
     * 失效通知到达时还没有任何索引实例覆盖该路径，先记下来，等对应根的索引首次构建时补上。
     * 典型场景：Agent 先 Write/Edit，进程里第一次 Glob/Grep 才懒建索引。
     */
    private static final Set<Path> PENDING_INVALIDATIONS = ConcurrentHashMap.newKeySet();
    private static final int PENDING_CAP = 4096;

    public record FileEntry(String path, long size, long mtimeMs) {
        public FileEntry {
            if (path == null) throw new IllegalArgumentException("path");
        }
    }

    private static final class DirInfo {
        long mtimeMs;
        Set<String> childFiles = new HashSet<>();
        Set<String> childDirs = new HashSet<>();

        DirInfo(long mtimeMs) {
            this.mtimeMs = mtimeMs;
        }
    }

    /** 持久化 DTO：字段故意保持简单，Jackson 默认即可读写。 */
    public static final class CacheDto {
        public int version;
        public String root;
        public List<EntryDto> files;
        public List<DirDto> dirs;

        public CacheDto() {
        }
    }

    public static final class EntryDto {
        public String path;
        public long size;
        public long mtimeMs;

        public EntryDto() {
        }

        public EntryDto(String path, long size, long mtimeMs) {
            this.path = path;
            this.size = size;
            this.mtimeMs = mtimeMs;
        }
    }

    public static final class DirDto {
        public String path;
        public long mtimeMs;

        public DirDto() {
        }

        public DirDto(String path, long mtimeMs) {
            this.path = path;
            this.mtimeMs = mtimeMs;
        }
    }

    private final Path root;
    private final Path cacheDir;
    private final long ttlNanos;
    private final long fullRevalidateNanos;
    private final long persistThrottleNanos;
    private final ReentrantLock lock = new ReentrantLock();

    // ---- 以下状态受 lock 保护 ----
    private final Map<String, FileEntry> files = new HashMap<>();
    private final Map<String, DirInfo> dirs = new HashMap<>();
    private final Set<String> dirtyFiles = new HashSet<>();
    private final Set<String> dirtyDirs = new HashSet<>();
    private boolean loaded;
    private boolean loadedFromDisk;
    private long lastScanNanos = MIN_NANOS;
    private long lastFullRevalidateNanos = MIN_NANOS;
    private long lastPersistNanos = MIN_NANOS;

    // ---- 统计/证据 ----
    private long fullScanCount;
    private long incrementalScanCount;
    private long dirStatCount;
    private long dirListCount;
    private long fileStatCount;
    private long snapshotBuildCount;
    private long persistCount;
    private long diskLoadCount;

    /** 不可变快照；路径按字典序排好，读侧无锁。 */
    private volatile List<FileEntry> snapshot = List.of();

    // =========================================================================
    // 构造 / 实例管理
    // =========================================================================

    public WorkspaceIndex(Path root, Path cacheDir) {
        this(root, cacheDir,
                longProperty("mewcode.index.ttlMs", DEFAULT_TTL_MS),
                longProperty("mewcode.index.fullRevalidateMs", DEFAULT_FULL_REVALIDATE_MS),
                longProperty("mewcode.index.persistThrottleMs", DEFAULT_PERSIST_THROTTLE_MS));
    }

    public WorkspaceIndex(Path root, Path cacheDir, long ttlMs, long fullRevalidateMs, long persistThrottleMs) {
        this.root = normalizeRoot(root);
        this.cacheDir = normalizeCacheDir(cacheDir);
        this.ttlNanos = Math.max(0L, ttlMs) * 1_000_000L;
        this.fullRevalidateNanos = Math.max(0L, fullRevalidateMs) * 1_000_000L;
        this.persistThrottleNanos = Math.max(0L, persistThrottleMs) * 1_000_000L;
        registerInstance(this);
    }

    private static void registerInstance(WorkspaceIndex index) {
        ALL_INSTANCES.add(new WeakReference<>(index));
        if (ALL_INSTANCES.size() > 256) {
            ALL_INSTANCES.removeIf(ref -> ref.get() == null);
        }
    }

    /**
     * 取（或创建）某个工作区根的共享索引。缓存目录默认 {@code ~/.mewcode/cache}。
     */
    public static WorkspaceIndex forRoot(Path root) {
        return forRoot(root, null);
    }

    /**
     * 取（或创建）某个工作区根的共享索引，可指定缓存目录（测试隔离用）。
     * 同一 (root, cacheDir) 在进程内只存在一个实例，因此重复查询不会重复建索引。
     */
    public static WorkspaceIndex forRoot(Path root, Path cacheDir) {
        Path normRoot = normalizeRoot(root);
        Path normCache = normalizeCacheDir(cacheDir);
        String key = normRoot + "|" + normCache;
        return INSTANCES.computeIfAbsent(key, k -> new WorkspaceIndex(normRoot, normCache));
    }

    /**
     * 通知所有覆盖该路径的索引实例：这个文件刚被写入/修改/删除。
     *
     * <p>由 Write/Edit 工具在落盘成功后调用。显式失效不受 TTL 限制，同一个毫秒内
     * 写入也能被下一次 Glob/Grep 立即发现。
     */
    public static void invalidatePath(Path path) {
        if (path == null) return;
        Path abs;
        try {
            abs = path.toAbsolutePath().normalize();
        } catch (RuntimeException e) {
            return;
        }
        boolean matched = false;
        for (WorkspaceIndex idx : INSTANCES.values()) {
            try {
                if (idx.invalidate(abs)) matched = true;
            } catch (RuntimeException ignored) {
                // 单个索引失效失败不应影响工具调用
            }
        }
        for (var it = ALL_INSTANCES.iterator(); it.hasNext(); ) {
            WeakReference<WorkspaceIndex> ref = it.next();
            WorkspaceIndex idx = ref.get();
            if (idx == null) {
                it.remove();
                continue;
            }
            try {
                if (idx.invalidate(abs)) matched = true;
            } catch (RuntimeException ignored) {
                // 同上
            }
        }
        if (!matched) {
            if (PENDING_INVALIDATIONS.size() >= PENDING_CAP) {
                PENDING_INVALIDATIONS.clear();
            }
            PENDING_INVALIDATIONS.add(abs);
        }
    }

    /** 清空全部共享索引实例与 pending 失效（测试用）。 */
    public static void resetInstances() {
        INSTANCES.clear();
        ALL_INSTANCES.clear();
        PENDING_INVALIDATIONS.clear();
    }

    /**
     * 索引总开关。默认开启；{@code -Dmewcode.index.enabled=false}（或 0/off/no）时
     * Glob/Grep 全部回退 walkFileTree。
     */
    public static boolean isEnabled() {
        String v = System.getProperty("mewcode.index.enabled");
        if (v == null || v.isBlank()) return true;
        String s = v.trim().toLowerCase(java.util.Locale.ROOT);
        return !(s.equals("false") || s.equals("0") || s.equals("off") || s.equals("no") || s.equals("disabled"));
    }

    /**
     * 该 basePath 能否走工作区索引：开启索引、位于 workspaceRoot 之内，
     * 且相对路径不包含任何 SKIP_DIRS 段（含 basePath 自身）。否则调用方回退 walk，
     * 以保持“从被跳过目录内部显式搜索”的旧行为。
     */
    public static boolean canIndex(Path workspaceRoot, Path baseAbs) {
        if (!isEnabled() || workspaceRoot == null || baseAbs == null) return false;
        Path wr = normalizeRoot(workspaceRoot);
        Path ba = baseAbs.toAbsolutePath().normalize();
        if (!ba.startsWith(wr)) return false;
        String rel = toSlash(wr.relativize(ba));
        if (rel.isEmpty()) {
            // 工作区根本身的目录名命中了 SKIP_DIRS（例如把仓库放在 .../build 下）时索引为空，
            // 必须回退 walk，否则工具会把整个工作区误报成“没有匹配”。
            Path rootName = wr.getFileName();
            return rootName == null || !SKIP_DIRS.contains(rootName.toString());
        }
        for (String seg : rel.split("/")) {
            if (SKIP_DIRS.contains(seg)) return false;
        }
        return true;
    }

    // =========================================================================
    // 查询 / 刷新
    // =========================================================================

    public Path root() {
        return root;
    }

    public Path cacheDir() {
        return cacheDir;
    }

    public Path cacheFile() {
        return cacheFileFor(root, cacheDir);
    }

    public List<FileEntry> entries() {
        refresh();
        return snapshot;
    }

    /** 按需刷新（TTL + 增量 + 显式失效）。 */
    public void refresh() {
        lock.lock();
        try {
            doRefreshLocked(false);
        } finally {
            lock.unlock();
        }
    }

    /** 强制做一次全量元数据校验（测试与 TTL 兜底用）。 */
    public void refreshFull() {
        lock.lock();
        try {
            doRefreshLocked(true);
        } finally {
            lock.unlock();
        }
    }

    /**
     * 显式标脏一个路径。返回该路径是否落在本索引根之下。
     */
    public boolean invalidate(Path path) {
        if (path == null) return false;
        Path abs;
        try {
            abs = path.toAbsolutePath().normalize();
        } catch (RuntimeException e) {
            return false;
        }
        if (!abs.startsWith(root)) return false;
        String rel = toSlash(root.relativize(abs));
        if (rel.isEmpty()) return true;
        lock.lock();
        try {
            if (!isUnderSkippedDir(rel)) {
                dirtyFiles.add(rel);
            }
        } finally {
            lock.unlock();
        }
        return true;
    }

    /** 强制下一次刷新校验全部目录（不是全量文件 stat，只强制列目录）。 */
    public void invalidateAll() {
        lock.lock();
        try {
            dirtyDirs.add("");
        } finally {
            lock.unlock();
        }
    }

    /** 立刻把当前内存索引导出到缓存文件（测试或收尾用）。 */
    public void persistNow() {
        lock.lock();
        try {
            if (!loaded) {
                doRefreshLocked(false);
            }
            persistLocked();
        } finally {
            lock.unlock();
        }
    }

    /** 删除磁盘缓存文件（不影响内存快照）。 */
    public void deleteCache() {
        lock.lock();
        try {
            Files.deleteIfExists(cacheFileFor(root, cacheDir));
        } catch (IOException ignored) {
            // best-effort
        } finally {
            lock.unlock();
        }
    }

    // ---- 观测（测试/性能证据） ----

    public boolean isLoadedFromDisk() {
        return loadedFromDisk;
    }

    public long fullScanCount() {
        return fullScanCount;
    }

    public long incrementalScanCount() {
        return incrementalScanCount;
    }

    public long dirStatCount() {
        return dirStatCount;
    }

    public long dirListCount() {
        return dirListCount;
    }

    public long fileStatCount() {
        return fileStatCount;
    }

    public long snapshotBuildCount() {
        return snapshotBuildCount;
    }

    public long persistCount() {
        return persistCount;
    }

    public long diskLoadCount() {
        return diskLoadCount;
    }

    // =========================================================================
    // 刷新核心
    // =========================================================================

    private void doRefreshLocked(boolean forceFull) {
        if (!loaded) {
            loaded = true;
            consumePendingInvalidationsLocked();
            if (loadFromDiskLocked()) {
                loadedFromDisk = true;
                diskLoadCount++;
            } else {
                fullScanLocked();
                return;
            }
        }
        long now = System.nanoTime();
        boolean fullDue = forceFull || (now - lastFullRevalidateNanos >= fullRevalidateNanos);
        if (fullDue) {
            applyDirtyFilesLocked();
            fullScanLocked();
            return;
        }
        boolean dirtyChanged = applyDirtyFilesLocked();
        boolean ttlExpired = (now - lastScanNanos >= ttlNanos);
        boolean changed = dirtyChanged;
        if (ttlExpired || !dirtyDirs.isEmpty()) {
            boolean scanChanged = scanDirsLocked(false);
            incrementalScanCount++;
            changed |= scanChanged;
        }
        if (changed) {
            rebuildSnapshotLocked();
            persistIfNeededLocked(false);
        }
    }

    private void fullScanLocked() {
        files.clear();
        dirs.clear();
        dirtyFiles.clear();
        dirtyDirs.clear();
        scanDirsLocked(true);
        fullScanCount++;
        lastFullRevalidateNanos = System.nanoTime();
        rebuildSnapshotLocked();
        persistIfNeededLocked(true);
    }

    /**
     * 增量/全量目录扫描。目录按 BFS 处理：
     * <ul>
     *   <li>目录 mtime 与缓存一致（且非强制/非脏）→ 不列目录，只把已知子目录加入队列；</li>
     *   <li>目录 mtime 变化 / 新目录 / 脏目录 → 列直接子项，更新文件元数据并删除消失的文件与子树。</li>
     * </ul>
     *
     * @return 文件/目录条目是否有变化
     */
    private boolean scanDirsLocked(boolean force) {
        boolean changed = false;
        if (isRootSkipped()) {
            if (!files.isEmpty() || !dirs.isEmpty()) {
                files.clear();
                dirs.clear();
                changed = true;
            }
            dirtyDirs.clear();
            lastScanNanos = System.nanoTime();
            return changed;
        }

        Deque<String> queue = new ArrayDeque<>();
        Set<String> queued = new HashSet<>();
        queue.add("");
        queued.add("");

        while (!queue.isEmpty()) {
            String relDir = queue.poll();
            Path absDir = relDir.isEmpty() ? root : root.resolve(relDir);
            BasicFileAttributes attrs;
            try {
                attrs = Files.readAttributes(absDir, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                dirStatCount++;
            } catch (IOException | RuntimeException e) {
                changed |= clearOrRemoveLocked(relDir);
                continue;
            }
            if (!attrs.isDirectory()) {
                changed |= clearOrRemoveLocked(relDir);
                continue;
            }
            long dirMtime = attrs.lastModifiedTime().toMillis();
            DirInfo oldInfo = dirs.get(relDir);
            boolean racyMtime = System.currentTimeMillis() - dirMtime < RACY_MTIME_WINDOW_MS;
            boolean mustScan = force || oldInfo == null || oldInfo.mtimeMs != dirMtime
                    || dirtyDirs.contains(relDir) || racyMtime;
            if (!mustScan) {
                for (String childDir : oldInfo.childDirs) {
                    if (queued.add(childDir)) queue.add(childDir);
                }
                continue;
            }

            Set<String> seenFiles = new HashSet<>();
            Set<String> seenDirs = new HashSet<>();
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(absDir)) {
                dirListCount++;
                for (Path child : stream) {
                    String name;
                    try {
                        name = child.getFileName().toString();
                    } catch (RuntimeException e) {
                        continue;
                    }
                    BasicFileAttributes childAttrs;
                    try {
                        childAttrs = Files.readAttributes(child, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                        fileStatCount++;
                    } catch (IOException | RuntimeException e) {
                        continue;
                    }
                    String childRel = relDir.isEmpty() ? name : relDir + "/" + name;
                    if (childAttrs.isDirectory()) {
                        if (SKIP_DIRS.contains(name)) continue;
                        seenDirs.add(childRel);
                    } else {
                        seenFiles.add(childRel);
                        FileEntry old = files.get(childRel);
                        FileEntry updated = new FileEntry(childRel, childAttrs.size(),
                                childAttrs.lastModifiedTime().toMillis());
                        if (!updated.equals(old)) {
                            files.put(childRel, updated);
                            changed = true;
                        }
                    }
                }
            } catch (IOException | RuntimeException e) {
                // 列不了目录就当作空目录，与 walk 的 visitFileFailed 继续语义一致
            }

            DirInfo newInfo = new DirInfo(dirMtime);
            newInfo.childFiles = seenFiles;
            newInfo.childDirs = seenDirs;
            if (oldInfo == null) {
                dirs.put(relDir, newInfo);
                changed = true;
            } else {
                for (String oldFile : oldInfo.childFiles) {
                    if (!seenFiles.contains(oldFile) && files.remove(oldFile) != null) {
                        changed = true;
                    }
                }
                for (String oldDir : oldInfo.childDirs) {
                    if (!seenDirs.contains(oldDir)) {
                        changed |= removeSubtreeLocked(oldDir);
                    }
                }
                dirs.put(relDir, newInfo);
                if (oldInfo.mtimeMs != dirMtime) {
                    changed = true;
                }
            }
            for (String childDir : seenDirs) {
                if (queued.add(childDir)) queue.add(childDir);
            }
        }
        dirtyDirs.clear();
        lastScanNanos = System.nanoTime();
        return changed;
    }

    /** 路径已不存在/不可读：根目录清空，子目录删除整棵子树。 */
    private boolean clearOrRemoveLocked(String relDir) {
        if (relDir.isEmpty()) {
            boolean had = !files.isEmpty() || !dirs.isEmpty();
            files.clear();
            dirs.clear();
            return had;
        }
        return removeSubtreeLocked(relDir);
    }

    private boolean removeSubtreeLocked(String relDir) {
        boolean changed = false;
        Deque<String> stack = new ArrayDeque<>();
        stack.push(relDir);
        while (!stack.isEmpty()) {
            String cur = stack.pop();
            DirInfo info = dirs.remove(cur);
            if (info == null) {
                // 缓存里只有文件、没有目录信息时也清理前缀匹配的孤儿
                String prefix = cur + "/";
                boolean removedAny = files.keySet().removeIf(p -> p.startsWith(prefix));
                changed |= removedAny;
                continue;
            }
            changed = true;
            for (String f : info.childFiles) {
                if (files.remove(f) != null) changed = true;
            }
            for (String d : info.childDirs) {
                stack.push(d);
            }
        }
        return changed;
    }

    /**
     * 处理显式失效：逐个 stat 脏文件，立刻更新/移除条目；不列目录，不受 TTL 限制。
     */
    private boolean applyDirtyFilesLocked() {
        if (dirtyFiles.isEmpty()) return false;
        boolean changed = false;
        for (String rel : new ArrayList<>(dirtyFiles)) {
            if (isUnderSkippedDir(rel)) continue;
            Path abs = root.resolve(rel);
            BasicFileAttributes attrs = null;
            try {
                attrs = Files.readAttributes(abs, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                fileStatCount++;
            } catch (IOException | RuntimeException e) {
                // 已删除或不可读
            }
            String parentRel = parentOf(rel);
            DirInfo parentInfo = dirs.get(parentRel);
            if (attrs != null && attrs.isDirectory()) {
                dirtyDirs.add(rel);
                continue;
            }
            if (attrs != null) {
                FileEntry updated = new FileEntry(rel, attrs.size(), attrs.lastModifiedTime().toMillis());
                FileEntry old = files.put(rel, updated);
                if (!updated.equals(old)) changed = true;
                if (parentInfo != null) {
                    parentInfo.childFiles.add(rel);
                } else {
                    // 文件所在目录还没进索引（新建目录）：下一轮从根重扫把它带进来
                    dirtyDirs.add("");
                }
            } else {
                if (files.remove(rel) != null) changed = true;
                if (parentInfo != null) {
                    parentInfo.childFiles.remove(rel);
                    // 粗粒度文件系统上删文件可能不改目录 mtime，强制重扫父目录确认
                    dirtyDirs.add(parentRel);
                } else {
                    dirtyDirs.add("");
                }
            }
        }
        dirtyFiles.clear();
        return changed;
    }

    private void rebuildSnapshotLocked() {
        List<FileEntry> list = new ArrayList<>(files.values());
        list.sort(Comparator.comparing(FileEntry::path));
        snapshot = List.copyOf(list);
        snapshotBuildCount++;
    }

    // =========================================================================
    // 持久化
    // =========================================================================

    private boolean loadFromDiskLocked() {
        Path cf = cacheFileFor(root, cacheDir);
        if (!Files.isRegularFile(cf)) return false;
        try {
            CacheDto dto = MAPPER.readValue(cf.toFile(), CacheDto.class);
            if (dto == null || dto.version != CACHE_VERSION
                    || dto.root == null || !root.toString().equals(dto.root)) {
                return false;
            }
            files.clear();
            dirs.clear();
            if (dto.files != null) {
                for (EntryDto e : dto.files) {
                    if (e == null || e.path == null || e.path.isEmpty()) continue;
                    String p = e.path.replace('\\', '/');
                    if (p.startsWith("/") || p.contains("..")) continue;
                    files.put(p, new FileEntry(p, e.size, e.mtimeMs));
                }
            }
            if (dto.dirs != null) {
                for (DirDto d : dto.dirs) {
                    if (d == null || d.path == null) continue;
                    String p = d.path.replace('\\', '/');
                    if (p.startsWith("/") || p.contains("..")) continue;
                    dirs.put(p, new DirInfo(d.mtimeMs));
                }
            }
            // 重建父子关系；丢弃孤儿文件/孤儿目录，避免损坏缓存导致脏数据。
            for (DirInfo info : dirs.values()) {
                info.childDirs.clear();
                info.childFiles.clear();
            }
            for (String key : dirs.keySet()) {
                if (key.isEmpty()) continue;
                DirInfo pi = dirs.get(parentOf(key));
                if (pi != null) {
                    pi.childDirs.add(key);
                }
            }
            // 只保留能从根到达的目录（丢弃父目录缺失的孤儿目录）
            Set<String> reachable = new HashSet<>();
            if (dirs.containsKey("")) {
                reachable.add("");
                Deque<String> rq = new ArrayDeque<>();
                rq.add("");
                while (!rq.isEmpty()) {
                    String cur = rq.poll();
                    DirInfo info = dirs.get(cur);
                    if (info == null) continue;
                    for (String child : info.childDirs) {
                        if (reachable.add(child)) rq.add(child);
                    }
                }
            }
            dirs.keySet().retainAll(reachable);
            List<String> orphanFiles = new ArrayList<>();
            for (FileEntry fe : files.values()) {
                DirInfo pi = dirs.get(parentOf(fe.path));
                if (pi != null) {
                    pi.childFiles.add(fe.path);
                } else {
                    orphanFiles.add(fe.path);
                }
            }
            for (String orphan : orphanFiles) files.remove(orphan);

            rebuildSnapshotLocked();
            // 让下一次刷新立即做目录 mtime 增量校验，捕捉缓存落盘后的新增/删除
            lastScanNanos = MIN_NANOS;
            lastFullRevalidateNanos = System.nanoTime();
            return true;
        } catch (Exception e) {
            // 缓存损坏/版本不兼容：忽略，走全量构建
            files.clear();
            dirs.clear();
            return false;
        }
    }

    private void persistIfNeededLocked(boolean force) {
        long now = System.nanoTime();
        if (!force && persistThrottleNanos > 0 && lastPersistNanos != MIN_NANOS
                && (now - lastPersistNanos) < persistThrottleNanos) {
            return;
        }
        persistLocked();
    }

    private void persistLocked() {
        Path cf = cacheFileFor(root, cacheDir);
        Path tmp = null;
        try {
            Files.createDirectories(cf.getParent());
            CacheDto dto = new CacheDto();
            dto.version = CACHE_VERSION;
            dto.root = root.toString();
            List<EntryDto> fileList = new ArrayList<>(files.size());
            for (FileEntry e : files.values()) {
                fileList.add(new EntryDto(e.path(), e.size(), e.mtimeMs()));
            }
            fileList.sort(Comparator.comparing(e -> e.path));
            dto.files = fileList;
            List<DirDto> dirList = new ArrayList<>(dirs.size());
            for (Map.Entry<String, DirInfo> e : dirs.entrySet()) {
                dirList.add(new DirDto(e.getKey(), e.getValue().mtimeMs));
            }
            dirList.sort(Comparator.comparing(e -> e.path));
            dto.dirs = dirList;

            tmp = Files.createTempFile(cf.getParent(), "index-", ".tmp");
            MAPPER.writeValue(tmp.toFile(), dto);
            try {
                Files.move(tmp, cf, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (java.nio.file.AtomicMoveNotSupportedException e) {
                Files.move(tmp, cf, StandardCopyOption.REPLACE_EXISTING);
            }
            tmp = null;
            lastPersistNanos = System.nanoTime();
            persistCount++;
        } catch (Exception e) {
            // 缓存是 best-effort：写不进去不能影响 Glob/Grep
        } finally {
            if (tmp != null) {
                try {
                    Files.deleteIfExists(tmp);
                } catch (IOException ignored) {
                    // ignore
                }
            }
        }
    }

    private void consumePendingInvalidationsLocked() {
        if (PENDING_INVALIDATIONS.isEmpty()) return;
        for (Path p : new ArrayList<>(PENDING_INVALIDATIONS)) {
            if (p.startsWith(root)) {
                String rel = toSlash(root.relativize(p));
                if (!rel.isEmpty() && !isUnderSkippedDir(rel)) {
                    dirtyFiles.add(rel);
                }
                PENDING_INVALIDATIONS.remove(p);
            }
        }
    }

    // =========================================================================
    // 路径 / 哈希辅助
    // =========================================================================

    /** 缓存文件名：index-<sha256(规范化绝对 workDir)>.json。 */
    public static Path cacheFileFor(Path root, Path cacheDir) {
        Path normRoot = normalizeRoot(root);
        Path dir = normalizeCacheDir(cacheDir);
        return dir.resolve("index-" + cacheKey(normRoot) + ".json");
    }

    /** sha256 hex（小写），输入是规范化绝对根路径字符串（原生分隔符）。 */
    public static String cacheKey(Path root) {
        return sha256Hex(normalizeRoot(root).toString());
    }

    public static String sha256Hex(String value) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    static Path normalizeRoot(Path root) {
        return root.toAbsolutePath().normalize();
    }

    static Path normalizeCacheDir(Path cacheDir) {
        if (cacheDir != null) return cacheDir.toAbsolutePath().normalize();
        return Path.of(System.getProperty("user.home"), ".mewcode", "cache").toAbsolutePath().normalize();
    }

    private boolean isRootSkipped() {
        Path name = root.getFileName();
        return name != null && SKIP_DIRS.contains(name.toString());
    }

    /** rel 路径（/ 分隔）是否位于某个被跳过的目录段之下（不含文件名本身）。 */
    static boolean isUnderSkippedDir(String rel) {
        int start = 0;
        int idx;
        while ((idx = rel.indexOf('/', start)) >= 0) {
            String seg = rel.substring(start, idx);
            if (SKIP_DIRS.contains(seg)) return true;
            start = idx + 1;
        }
        return false;
    }

    static String parentOf(String rel) {
        int idx = rel.lastIndexOf('/');
        return idx < 0 ? "" : rel.substring(0, idx);
    }

    static String toSlash(Path path) {
        return path.toString().replace('\\', '/');
    }

    private static long longProperty(String key, long def) {
        String v = System.getProperty(key);
        if (v == null || v.isBlank()) return def;
        try {
            long parsed = Long.parseLong(v.trim());
            return Math.max(0L, parsed);
        } catch (NumberFormatException e) {
            return def;
        }
    }
}
