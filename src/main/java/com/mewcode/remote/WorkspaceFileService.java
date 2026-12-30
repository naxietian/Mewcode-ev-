package com.mewcode.remote;

import com.mewcode.conversation.ImageBlock;
import com.mewcode.session.AttachmentStore;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 桌面端功能 7「通用文件内置预览/编辑」的纯逻辑实现：在工作区（{@code user.dir}）内
 * 安全读取文本/图片/二进制文件、原子写入文本文件，以及读取会话附件。
 *
 * <p>路由层只负责解析参数、把 {@link FileException} 映射为 JSON 错误，便于独立单测。
 * 文件 IO 与 {@link FileLister} 一样以 {@code System.getProperty("user.dir")} 为工作区根。
 *
 * <h2>路径安全</h2>
 * <ul>
 *   <li>相对路径相对工作区根解析；也接受指向工作区内的绝对路径。</li>
 *   <li>先做词法归一（{@code ., ..}）判断是否越出工作区；再用 {@code toRealPath()}
 *       解析符号链接，确保最终真实路径仍落在工作区内，防符号链接逃逸。</li>
 *   <li>目录、设备文件等非普通文件一律 400 {@code invalid_path}。</li>
 *   <li>越界（{@code ..} 逃逸、绝对路径在工作区外、符号链接指向工作区外）统一返回
 *       400 {@code outside_workspace}；其余路径非法（空、NUL、目录、无法解析）返回
 *       400 {@code invalid_path}。</li>
 * </ul>
 *
 * <h2>读契约（{@code GET /files/read}）</h2>
 * <pre>
 * 200 { path, name, size, kind: "text"|"image"|"binary", content?, dataUrl?,
 *       truncated: false, hash, mtime, attachmentId? }
 * </pre>
 * <ul>
 *   <li>图片按扩展名判定（png/jpg/jpeg/webp/gif），上限 8 MiB，返回
 *       {@code dataUrl = data:<mime>;base64,...}，不含 {@code content}。</li>
 *   <li>其余文件：严格 UTF-8 解码且不含 NUL 字节 → {@code text}；否则 {@code binary}
 *       （不返回内容，仍 200）。文本上限 2 MiB，超限 413
 *       {@code {error:"file_too_large", maxBytes}}；二进制同样受 2 MiB 读取上限约束。</li>
 *   <li>{@code hash} 为原始字节的 SHA-256 小写 hex；{@code mtime} 为 epoch 毫秒；
 *       {@code path} 为相对工作区的 POSIX 路径。</li>
 *   <li>附件形式（{@code ?attachment=<id>}）：额外返回 {@code attachmentId}，
 *       {@code path} 为 {@code .mewcode/attachments/<file>}，{@code name} 为原始文件名；
 *       图片按 media_type 判定，找不到/非法 id → 404 {@code attachment_not_found}。</li>
 * </ul>
 *
 * <h2>写契约（{@code POST /files/write}）</h2>
 * <ul>
 *   <li>仅允许写工作区内的文本文件（已有文本文件，或尚不存在的新文件；父目录自动创建）。
 *       附件目录 {@code .mewcode/attachments/} 只读，写入返回 400 {@code invalid_path}。</li>
 *   <li>已有文件为图片/二进制 → 400 {@code not_text}；{@code content} 含 NUL → 400
 *       {@code not_text}；UTF-8 字节数超过 2 MiB → 413 {@code file_too_large}。</li>
 *   <li>{@code baseHash} 非空且与当前文件 hash 不一致 → 409
 *       {@code {error:"hash_mismatch", hash}}（{@code hash} 为当前文件 hash；文件已不存在时为
 *       {@code null}），防止覆盖外部改动。</li>
 *   <li>原子写入（同目录临时文件 + move，保留已有 POSIX 权限），不触碰会话记录 /
 *       FileHistory。成功 200 {@code {ok:true, path, size, hash, mtime}}。</li>
 * </ul>
 */
public final class WorkspaceFileService {

    /** 文本文件读取/写入上限：2 MiB。 */
    public static final long MAX_TEXT_BYTES = 2L * 1024 * 1024;
    /** 图片文件读取上限：8 MiB。 */
    public static final long MAX_IMAGE_BYTES = 8L * 1024 * 1024;

    public static final String ERR_INVALID_PATH = "invalid_path";
    public static final String ERR_OUTSIDE_WORKSPACE = "outside_workspace";
    public static final String ERR_FILE_NOT_FOUND = "file_not_found";
    public static final String ERR_FILE_TOO_LARGE = "file_too_large";
    public static final String ERR_HASH_MISMATCH = "hash_mismatch";
    public static final String ERR_NOT_TEXT = "not_text";
    public static final String ERR_ATTACHMENT_NOT_FOUND = "attachment_not_found";
    public static final String ERR_WRITE_FAILED = "write_failed";
    /** 读取/写入工作区敏感文件（.env/私钥/.mewcode 等）被拒绝。 */
    public static final String ERR_SENSITIVE_FILE = "sensitive_file";

    private static final Set<String> IMAGE_EXTS = Set.of("png", "jpg", "jpeg", "webp", "gif");
    private static final String ATTACHMENTS_DIR = ".mewcode/attachments";
    private static final Set<String> SENSITIVE_DIRS = Set.of(
            ".mewcode", ".ssh", ".aws", ".gnupg", ".kube", ".docker");
    private static final Set<String> SENSITIVE_NAMES = Set.of(
            "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "authorized_keys",
            "credentials", "credentials.json", ".netrc", ".npmrc", ".pypirc", ".git-credentials");
    private static final Set<String> SENSITIVE_SUFFIXES = Set.of(
            ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx");

    /** 是否保护敏感文件；默认开启，可由 security.protect_sensitive_files 关闭。 */
    private static volatile boolean protectSensitiveFiles = true;

    public static void setProtectSensitiveFiles(boolean protect) {
        protectSensitiveFiles = protect;
    }

    public static boolean isProtectSensitiveFiles() {
        return protectSensitiveFiles;
    }

    /** 判定工作区相对路径是否属于敏感文件（.env*、私钥、凭证、.mewcode 元数据等）。 */
    static boolean isSensitive(Path relative) {
        if (relative == null) return false;
        for (Path part : relative) {
            String seg = part.toString().toLowerCase(java.util.Locale.ROOT);
            if (SENSITIVE_DIRS.contains(seg)) return true;
        }
        Path fn = relative.getFileName();
        if (fn == null) return false;
        String name = fn.toString().toLowerCase(java.util.Locale.ROOT);
        if (name.equals(".env") || name.startsWith(".env.")) return true;
        if (SENSITIVE_NAMES.contains(name)) return true;
        for (String suffix : SENSITIVE_SUFFIXES) {
            if (name.endsWith(suffix)) return true;
        }
        return false;
    }

    private static FileException sensitiveFile() {
        return new FileException(403, ERR_SENSITIVE_FILE, null);
    }

    /** 进程内写锁：串行化 baseHash 校验与原子替换，避免同进程并发写互相覆盖。 */
    private static final Object WRITE_LOCK = new Object();

    private final Path workDir;

    public WorkspaceFileService(Path workDir) {
        this.workDir = workDir;
    }

    /** 以当前 {@code user.dir} 为工作区根构造（路由层每次请求调用，兼容测试改写 user.dir）。 */
    public static WorkspaceFileService forCurrentWorkspace() {
        return new WorkspaceFileService(Path.of(System.getProperty("user.dir")));
    }

    /** 携带 HTTP 状态码与 wire error code 的失败；{@code extra} 为附加字段（maxBytes/hash）。 */
    public static final class FileException extends Exception {
        private final int status;
        private final String code;
        private final Map<String, Object> extra;

        public FileException(int status, String code, Map<String, Object> extra) {
            super(code);
            this.status = status;
            this.code = code;
            this.extra = extra == null ? Map.of() : extra;
        }

        public int status() {
            return status;
        }

        public String code() {
            return code;
        }

        public Map<String, Object> extra() {
            return extra;
        }

        /** 路由层直接序列化的错误体：{@code {error: code, ...extra}}。 */
        public Map<String, Object> toBody() {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("error", code);
            out.putAll(extra);
            return out;
        }
    }

    // ── 读：工作区文件 ──────────────────────────────────────────────────

    /**
     * 读取工作区内文件，返回 {@code GET /files/read?path=} 的 wire 对象。
     *
     * @param rawPath 相对工作区路径或工作区内绝对路径
     */
    public Map<String, Object> read(String rawPath) throws FileException {
        Path root = realRoot();
        Path target = lexicalTarget(rawPath, root);
        Path real = resolveExisting(target, root);

        if (Files.isDirectory(real)) throw invalidPath();
        if (!Files.isRegularFile(real)) throw invalidPath();

        String relative = relativePath(root, real);
        if (protectSensitiveFiles && isSensitive(root.relativize(real))) throw sensitiveFile();
        String name = real.getFileName() == null ? relative : real.getFileName().toString();
        String imageMime = imageMimeForName(name);
        long size;
        try {
            size = Files.size(real);
        } catch (IOException e) {
            throw notFound();
        }
        // 先按大小拦截，避免把超大文件整体读入内存（图片 8 MiB，其余 2 MiB）
        if (imageMime != null && size > MAX_IMAGE_BYTES) throw tooLarge(MAX_IMAGE_BYTES);
        if (imageMime == null && size > MAX_TEXT_BYTES) throw tooLarge(MAX_TEXT_BYTES);
        byte[] bytes;
        try {
            bytes = Files.readAllBytes(real);
        } catch (IOException e) {
            throw notFound();
        }
        long mtime = mtimeOf(real);
        return buildReadPayload(relative, name, bytes, imageMime, mtime);
    }

    /**
     * 读取会话附件（{@code GET /files/read?attachment=<id>}）。附件只读；找不到或 id
     * 非法返回 404 {@code attachment_not_found}。
     *
     * <p>{@code path} 固定为 {@code .mewcode/attachments/<file>}，{@code name} 为上传时的
     * 原始文件名（缺省回退到落盘文件名）；图片附件按 media_type 判定并返回 dataUrl。
     */
    public Map<String, Object> readAttachment(String id, AttachmentStore store) throws FileException {
        if (store == null || id == null || id.isBlank() || !AttachmentStore.isSafeId(id)) {
            throw attachmentNotFound();
        }
        AttachmentStore.LoadedAttachment loaded = store.load(id).orElse(null);
        if (loaded == null) throw attachmentNotFound();
        AttachmentStore.StoredAttachment meta = loaded.meta();
        byte[] bytes = loaded.bytes();
        String file = meta.file() == null ? id : meta.file();
        String name = meta.name() != null && !meta.name().isBlank() ? meta.name() : file;
        String relative = ATTACHMENTS_DIR + "/" + file;
        boolean image = ImageBlock.isAllowedMediaType(meta.mediaType());
        String imageMime = image ? meta.mediaType() : null;
        long mtime = mtimeOf(store.directory().resolve(file));

        Map<String, Object> out = buildReadPayload(relative, name, bytes, imageMime, mtime);
        out.put("attachmentId", meta.id());
        return out;
    }

    // ── 写：工作区文本文件 ──────────────────────────────────────────────

    /**
     * 原子写入工作区文本文件，返回 {@code POST /files/write} 的 {ok, path, size, hash, mtime}。
     *
     * @param rawPath  相对工作区路径或工作区内绝对路径
     * @param content  新文本内容（不能为 null；NUL 字符视为非文本）
     * @param baseHash 可选的期望当前文件 hash；非空且不匹配当前内容时 409 {@code hash_mismatch}
     */
    public Map<String, Object> write(String rawPath, String content, String baseHash) throws FileException {
        if (content == null) throw invalidRequest();
        if (content.indexOf('\0') >= 0) throw notText();
        byte[] newBytes = content.getBytes(StandardCharsets.UTF_8);
        if (newBytes.length > MAX_TEXT_BYTES) throw tooLarge(MAX_TEXT_BYTES);

        synchronized (WRITE_LOCK) {
            Path root = realRoot();
            Path target = lexicalTarget(rawPath, root);
            // 附件目录只读（会话附件不属于可编辑的工作区文本）
            Path relLexical = root.relativize(target);
            if (inAttachmentsDir(relLexical)) throw invalidPath();
            if (protectSensitiveFiles && isSensitive(relLexical)) throw sensitiveFile();

            boolean existed = Files.exists(target, LinkOption.NOFOLLOW_LINKS);
            Path effective = target;
            if (existed) {
                if (Files.isDirectory(target)) throw invalidPath();
                if (Files.isSymbolicLink(target) && !Files.exists(target)) throw invalidPath();
                try {
                    effective = target.toRealPath();
                } catch (IOException e) {
                    throw invalidPath();
                }
                if (!effective.startsWith(root)) throw outside();
                if (!Files.isRegularFile(effective)) throw invalidPath();
                if (imageMimeForName(effective.getFileName().toString()) != null) throw notText();
                long existingSize;
                try {
                    existingSize = Files.size(effective);
                } catch (IOException e) {
                    throw invalidPath();
                }
                if (existingSize > MAX_TEXT_BYTES) throw tooLarge(MAX_TEXT_BYTES);
                byte[] current;
                try {
                    current = Files.readAllBytes(effective);
                } catch (IOException e) {
                    throw invalidPath();
                }
                if (decodeUtf8Strict(current) == null) throw notText();
                if (baseHash != null) {
                    String currentHash = sha256Hex(current);
                    if (!baseHash.equals(currentHash)) {
                        Map<String, Object> extra = new LinkedHashMap<>();
                        extra.put("hash", currentHash);
                        throw new FileException(409, ERR_HASH_MISMATCH, extra);
                    }
                }
            } else {
                // 新建：校验最近已存在祖先的真实路径仍落在工作区内（防目录符号链接逃逸）
                ensureAncestorInside(root, target);
                if (baseHash != null) {
                    // 客户端以为文件存在，但已被外部删除：视为冲突（hash 为 null）
                    Map<String, Object> extra = new LinkedHashMap<>();
                    extra.put("hash", null);
                    throw new FileException(409, ERR_HASH_MISMATCH, extra);
                }
                if (imageMimeForName(target.getFileName() == null ? "" : target.getFileName().toString()) != null) {
                    throw notText();
                }
            }

            Set<PosixFilePermission> perms = null;
            if (existed) {
                try {
                    perms = Files.getPosixFilePermissions(effective);
                } catch (UnsupportedOperationException | IOException ignored) {
                    // 非 POSIX 文件系统（Windows）无需保留权限
                }
            }
            Path dir = effective.getParent();
            Path tmp = null;
            try {
                if (dir == null) throw invalidPath();
                Files.createDirectories(dir);
                // 若新建文件的父目录是符号链接逃逸，创建后再次确认真实路径仍在工作区内
                ensureAncestorInside(root, effective);
                tmp = Files.createTempFile(dir, ".mewcode-edit-", ".tmp");
                Files.write(tmp, newBytes, StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
                if (perms != null) {
                    try {
                        Files.setPosixFilePermissions(tmp, perms);
                    } catch (UnsupportedOperationException | IOException ignored) {
                        // 权限保留尽力而为
                    }
                }
                try {
                    Files.move(tmp, effective, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                } catch (AtomicMoveNotSupportedException e) {
                    Files.move(tmp, effective, StandardCopyOption.REPLACE_EXISTING);
                }
                tmp = null;
            } catch (FileException e) {
                throw e;
            } catch (IOException e) {
                throw new FileException(500, ERR_WRITE_FAILED, Map.of());
            } finally {
                if (tmp != null) {
                    try {
                        Files.deleteIfExists(tmp);
                    } catch (IOException ignored) {
                        // 清理临时文件失败不覆盖原始错误
                    }
                }
            }

            Map<String, Object> out = new LinkedHashMap<>();
            out.put("ok", true);
            out.put("path", relativePath(root, effective));
            out.put("size", newBytes.length);
            out.put("hash", sha256Hex(newBytes));
            out.put("mtime", mtimeOf(effective));
            return out;
        }
    }

    // ── 内部：读取载荷构造 ──────────────────────────────────────────────

    /**
     * 统一构造读响应：图片 → dataUrl（上限 8 MiB）；其余按严格 UTF-8 + 无 NUL 判定文本，
     * 否则 binary。非图片上限 2 MiB，超限 413 并带 {@code maxBytes}。
     */
    private static Map<String, Object> buildReadPayload(String relativePath, String name,
                                                        byte[] bytes, String imageMime,
                                                        long mtime) throws FileException {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("path", relativePath);
        out.put("name", name);
        out.put("size", bytes.length);
        out.put("truncated", false);
        out.put("hash", sha256Hex(bytes));
        out.put("mtime", mtime);
        if (imageMime != null) {
            if (bytes.length > MAX_IMAGE_BYTES) throw tooLarge(MAX_IMAGE_BYTES);
            out.put("kind", "image");
            out.put("dataUrl", "data:" + imageMime + ";base64,"
                    + Base64.getEncoder().encodeToString(bytes));
            return out;
        }
        if (bytes.length > MAX_TEXT_BYTES) throw tooLarge(MAX_TEXT_BYTES);
        String text = decodeUtf8Strict(bytes);
        if (text != null) {
            out.put("kind", "text");
            out.put("content", text);
        } else {
            out.put("kind", "binary");
        }
        return out;
    }

    // ── 内部：路径解析 ──────────────────────────────────────────────────

    /** 工作区根的真实绝对路径（解析符号链接）。 */
    private Path realRoot() {
        Path abs = workDir.toAbsolutePath().normalize();
        try {
            return abs.toRealPath();
        } catch (IOException e) {
            return abs;
        }
    }

    /**
     * 词法解析并校验目标路径：相对路径相对真实工作区根解析；绝对路径必须位于工作区内；
     * {@code ..} 逃逸、绝对越界统一 400 {@code outside_workspace}；空/NUL/根目录本身
     * 返回 400 {@code invalid_path}。
     */
    private Path lexicalTarget(String rawPath, Path root) throws FileException {
        if (rawPath == null || rawPath.isBlank() || rawPath.indexOf('\0') >= 0) throw invalidPath();
        Path input;
        try {
            input = Path.of(rawPath);
        } catch (InvalidPathException e) {
            throw invalidPath();
        }
        Path target;
        if (input.isAbsolute()) {
            Path norm = input.normalize();
            Path rawAbs = workDir.toAbsolutePath().normalize();
            Path rel;
            if (norm.startsWith(root)) {
                rel = root.relativize(norm);
            } else if (!rawAbs.equals(root) && norm.startsWith(rawAbs)) {
                rel = rawAbs.relativize(norm);
            } else {
                throw outside();
            }
            target = root.resolve(rel).normalize();
        } else {
            target = root.resolve(input).normalize();
            if (!target.startsWith(root)) throw outside();
        }
        if (target.equals(root)) throw invalidPath();
        return target;
    }

    /**
     * 解析已存在目标的真实路径并校验仍在工作区内（防符号链接逃逸）。
     * 不存在 / 悬空符号链接 → 404 {@code file_not_found}；越界 → 400 {@code outside_workspace}。
     */
    private static Path resolveExisting(Path target, Path root) throws FileException {
        if (!Files.exists(target)) throw notFound();
        Path real;
        try {
            real = target.toRealPath();
        } catch (IOException e) {
            throw notFound();
        }
        if (!real.startsWith(root)) throw outside();
        return real;
    }

    /**
     * 新建文件/目录前：找到最近的已存在祖先并解析真实路径，确保创建位置不会因父目录是
     * 符号链接而逃出工作区。越界 → 400 {@code outside_workspace}。
     */
    private static void ensureAncestorInside(Path root, Path target) throws FileException {
        Path cur = target;
        while (cur != null && !Files.exists(cur, LinkOption.NOFOLLOW_LINKS)) {
            cur = cur.getParent();
        }
        if (cur == null) throw outside();
        Path real;
        try {
            real = cur.toRealPath();
        } catch (IOException e) {
            // 悬空符号链接或不可解析：按路径非法处理
            throw invalidPath();
        }
        if (!real.startsWith(root)) throw outside();
    }

    private static boolean inAttachmentsDir(Path relative) {
        if (relative == null || relative.getNameCount() < 2) return false;
        return ".mewcode".equalsIgnoreCase(relative.getName(0).toString())
                && "attachments".equalsIgnoreCase(relative.getName(1).toString());
    }

    private static String relativePath(Path root, Path real) {
        try {
            Path rel = root.relativize(real);
            return rel.toString().replace('\\', '/');
        } catch (IllegalArgumentException e) {
            return real.getFileName() == null ? real.toString() : real.getFileName().toString();
        }
    }

    // ── 内部：类型/编码/哈希/错误 ────────────────────────────────────────

    /** 按扩展名返回图片 MIME；非图片返回 null。png/jpg/jpeg/webp/gif，大小写不敏感。 */
    static String imageMimeForName(String name) {
        if (name == null) return null;
        int dot = name.lastIndexOf('.');
        if (dot < 0 || dot == name.length() - 1) return null;
        String ext = name.substring(dot + 1).toLowerCase(Locale.ROOT);
        if (!IMAGE_EXTS.contains(ext)) return null;
        return switch (ext) {
            case "png" -> "image/png";
            case "jpg", "jpeg" -> "image/jpeg";
            case "webp" -> "image/webp";
            case "gif" -> "image/gif";
            default -> null;
        };
    }

    /**
     * 严格 UTF-8 解码：含 NUL 字节或非法 UTF-8 序列返回 null（视为二进制）；
     * 空字节数组返回空字符串。
     */
    static String decodeUtf8Strict(byte[] bytes) {
        if (bytes == null) return null;
        for (byte b : bytes) {
            if (b == 0) return null;
        }
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT);
        try {
            return decoder.decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException e) {
            return null;
        }
    }

    static String sha256Hex(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException e) {
            // SHA-256 是 JDK 强制实现的算法，不会走到这里
            throw new IllegalStateException(e);
        }
    }

    private static long mtimeOf(Path file) {
        try {
            return Files.getLastModifiedTime(file, LinkOption.NOFOLLOW_LINKS).toMillis();
        } catch (IOException e) {
            return 0L;
        }
    }

    private static FileException invalidPath() {
        return new FileException(400, ERR_INVALID_PATH, Map.of());
    }

    private static FileException outside() {
        return new FileException(400, ERR_OUTSIDE_WORKSPACE, Map.of());
    }

    private static FileException notFound() {
        return new FileException(404, ERR_FILE_NOT_FOUND, Map.of());
    }

    private static FileException attachmentNotFound() {
        return new FileException(404, ERR_ATTACHMENT_NOT_FOUND, Map.of());
    }

    private static FileException notText() {
        return new FileException(400, ERR_NOT_TEXT, Map.of());
    }

    private static FileException invalidRequest() {
        return new FileException(400, "invalid_request", Map.of());
    }

    private static FileException tooLarge(long maxBytes) {
        Map<String, Object> extra = new LinkedHashMap<>();
        extra.put("maxBytes", maxBytes);
        return new FileException(413, ERR_FILE_TOO_LARGE, extra);
    }
}
