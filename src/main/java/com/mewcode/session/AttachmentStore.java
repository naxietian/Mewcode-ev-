package com.mewcode.session;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.AttachmentYamlConfig;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * Content-addressed attachment store for user-uploaded images and general files.
 *
 * <p>Layout under {@code <workDir>/.mewcode/attachments/}:
 * <ul>
 *   <li>{@code <sha256>.<ext>} — raw decoded bytes; for the four image types {@code ext}
 *       is png/jpg/webp/gif, for any other file it is the lowercased original-name suffix
 *       (1–10 alphanumerics), a common-MIME mapping, or {@code bin}</li>
 *   <li>{@code <sha256>.json} — metadata sidecar
 *       {@code {id, media_type, size, name?, file}}</li>
 * </ul>
 *
 * <p>IDs are the lowercase sha256 hex of the decoded bytes, so identical uploads dedupe
 * naturally (first stored sidecar / file name wins). Images keep their original limits
 * (allowed media types only, decoded size ≤ {@link ImageBlock#MAX_BYTES} = 5 MiB); any
 * other file is stored with its real media type (unknown/malformed media types become
 * {@code application/octet-stream}) and decoded size ≤ {@link #MAX_FILE_BYTES} = 20 MiB.
 *
 * <p>Session JSONL records persist only {@link SessionManager.AttachmentRef}s; the raw
 * bytes live here and are materialized back into {@link ImageBlock}s (images) or
 * {@link FileAttachment}s (other files) when rebuilding conversation history / replaying
 * frames. Missing files are skipped (never fatal).
 *
 * <p><b>治理（桌面端功能 9）：配额 / 孤儿清理 / 会话回收。</b>
 * <ul>
 *   <li><b>配额</b>：工作区附件库数据文件总量上限（默认 500 MiB，配置键
 *       {@code attachments.max_workspace_bytes}）与单会话引用附件总量上限（默认 200 MiB，
 *       配置键 {@code attachments.max_session_bytes}，见
 *       {@link AttachmentYamlConfig}）。{@link #store(String, String, String, long, Set)}
 *       在写盘前校验，超限抛出 {@link #ERR_WORKSPACE_QUOTA_EXCEEDED} /
 *       {@link #ERR_SESSION_QUOTA_EXCEEDED}，不落盘、不残留临时文件；既有单文件上限
 *       （图片 5 MiB、其他文件 20 MiB）与单条消息引用数上限 {@link #MAX_TOTAL_REFS}
 *       保持不变。</li>
 *   <li><b>孤儿清理</b>：{@link #cleanup(boolean)} 扫描 {@code <workDir>/.mewcode/sessions/}
 *       全部会话日志引用的附件 id（见
 *       {@link SessionManager#collectReferencedAttachmentIds(String)}），删除附件目录中
 *       未被任何会话引用的数据文件与 {@code .json} 元数据；{@code dryRun=true} 只统计
 *       不删除。被任何会话引用（含多会话共享）的附件一律保留。</li>
 *   <li><b>会话回收</b>：删除会话时由 {@link SessionManager#deleteSession(String, String)}
 *       对比本会话与其它会话的引用集合，仅删除 {@code 本会话引用 - 其它会话仍引用} 的
 *       附件；共享附件保留。归档/rewind/undo 不删除附件文件。</li>
 * </ul>
 * 附件目录中的临时文件（{@code *.tmp-*}）、{@code .json} 元数据不计入工作区配额；清理与
 * 删除操作只针对合法的 {@code <64hex>.<ext>} 数据文件及其 {@code <64hex>.json} sidecar。
 */
public final class AttachmentStore {

    public static final long MAX_BYTES = ImageBlock.MAX_BYTES;
    public static final long MAX_FILE_BYTES = 20L * 1024 * 1024;
    /** 一条用户消息最多引用的附件数（图片 + 文件引用合计；内联图片不计入）。 */
    public static final int MAX_TOTAL_REFS = 12;

    public static final String TYPE_OCTET_STREAM = FileAttachment.TYPE_OCTET_STREAM;
    public static final String ERR_INVALID_IMAGE = "invalid_image";
    public static final String ERR_IMAGE_TOO_LARGE = "image_too_large";
    public static final String ERR_ATTACHMENT_TOO_LARGE = "attachment_too_large";
    public static final String ERR_ATTACHMENT_NOT_FOUND = "attachment_not_found";
    public static final String ERR_INVALID_ATTACHMENT = "invalid_attachment";
    public static final String ERR_TOO_MANY_ATTACHMENTS = "too_many_attachments";
    /** 工作区附件库数据文件总量超过 {@code attachments.max_workspace_bytes}（默认 500 MiB）。 */
    public static final String ERR_WORKSPACE_QUOTA_EXCEEDED = "attachment_workspace_quota_exceeded";
    /** 单会话引用附件总量超过 {@code attachments.max_session_bytes}（默认 200 MiB）。 */
    public static final String ERR_SESSION_QUOTA_EXCEEDED = "attachment_session_quota_exceeded";
    /** 默认工作区附件总量上限：500 MiB（由 {@link AttachmentYamlConfig} 统一定义）。 */
    public static final long DEFAULT_MAX_WORKSPACE_BYTES =
            AttachmentYamlConfig.DEFAULT_MAX_WORKSPACE_BYTES;
    /** 默认单会话附件引用总量上限：200 MiB（由 {@link AttachmentYamlConfig} 统一定义）。 */
    public static final long DEFAULT_MAX_SESSION_BYTES =
            AttachmentYamlConfig.DEFAULT_MAX_SESSION_BYTES;

    private static final Pattern SAFE_ID = Pattern.compile("[a-f0-9]{64}");
    /** {@code type/subtype}（简化版 RFC 6838 token，不接受参数与空白）。 */
    private static final Pattern MEDIA_TYPE = Pattern.compile(
            "[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+");
    /** 合法附件数据文件名：{@code <sha256>.<ext>}（扩展名 1–10 位字母数字；json 保留给 sidecar）。 */
    private static final Pattern DATA_FILE_NAME = Pattern.compile("([a-f0-9]{64})\\.[A-Za-z0-9]{1,10}");
    /** 原始文件名末尾的 {@code .<ext>}（要求点号前至少有一个字符，避免把 .bashrc 当扩展名）。 */
    private static final Pattern NAME_SUFFIX = Pattern.compile(".+\\.([A-Za-z0-9]{1,10})$");
    private static final Pattern SAFE_EXT = Pattern.compile("[A-Za-z0-9]{1,10}");
    /** 数据文件扩展名的保留名：{@code <id>.json} 是元数据 sidecar。 */
    private static final String RESERVED_EXT = "json";
    private static final String[] IMAGE_EXTS = {"png", "jpg", "webp", "gif"};
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int MAX_NAME_CHARS = 255;
    /**
     * 跨实例串行化附件目录的写入/删除（{@code AttachmentStore} 每次请求都会新建实例，
     * 仅靠实例锁无法避免两个并发上传同时通过配额检查后双双写盘，或清理与上传互相踩踏）。
     */
    private static final Object IO_LOCK = new Object();

    private final Path workDir;
    private final Path dir;
    private final long maxWorkspaceBytes;
    private final long maxSessionBytes;

    public AttachmentStore(String workDir) {
        this(Path.of(workDir));
    }

    /**
     * 带配额上限的构造入口（{@code RemoteServer} 使用配置值构造）：
     * {@code maxWorkspaceBytes} 对应 {@code attachments.max_workspace_bytes}，
     * {@code maxSessionBytes} 对应 {@code attachments.max_session_bytes}。
     */
    public AttachmentStore(String workDir, long maxWorkspaceBytes, long maxSessionBytes) {
        this(Path.of(workDir), maxWorkspaceBytes, maxSessionBytes);
    }

    public AttachmentStore(Path workDir) {
        this(workDir, DEFAULT_MAX_WORKSPACE_BYTES, DEFAULT_MAX_SESSION_BYTES);
    }

    /**
     * @param workDir           工作区根目录；附件目录固定为 {@code <workDir>/.mewcode/attachments}
     * @param maxWorkspaceBytes 工作区附件库数据文件总量上限（字节）；非正数时回退默认 500 MiB
     * @param maxSessionBytes   单会话引用附件总量上限（字节）；非正数时回退默认 200 MiB
     */
    public AttachmentStore(Path workDir, long maxWorkspaceBytes, long maxSessionBytes) {
        Path root = workDir.toAbsolutePath().normalize();
        this.workDir = root;
        this.dir = root.resolve(".mewcode").resolve("attachments");
        this.maxWorkspaceBytes = maxWorkspaceBytes > 0 ? maxWorkspaceBytes : DEFAULT_MAX_WORKSPACE_BYTES;
        this.maxSessionBytes = maxSessionBytes > 0 ? maxSessionBytes : DEFAULT_MAX_SESSION_BYTES;
    }

    /**
     * Stored attachment metadata (mirrors the sidecar JSON). {@code file} is the on-disk
     * file name under the attachment directory ({@code <id>.<ext>}); it is an internal
     * detail and is never exposed on the wire (see {@link #toWire()}).
     */
    public record StoredAttachment(String id, String mediaType, long size, String name, String file) {
        public StoredAttachment {
            id = id == null ? "" : id;
            mediaType = mediaType == null ? "" : mediaType;
            name = name == null || name.isEmpty() ? null : name;
            file = file == null || file.isEmpty() ? null : file;
        }

        /** Backward-compatible constructor without an explicit file name. */
        public StoredAttachment(String id, String mediaType, long size, String name) {
            this(id, mediaType, size, name, null);
        }

        /** Wire shape: {@code {id, media_type, size, name?}} — never includes {@code file}. */
        public Map<String, Object> toWire() {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("id", id);
            out.put("media_type", mediaType);
            out.put("size", size);
            if (name != null && !name.isEmpty()) {
                out.put("name", name);
            }
            return out;
        }
    }

    /** Metadata plus raw bytes. */
    public record LoadedAttachment(StoredAttachment meta, byte[] bytes) {}

    /** Validation / lookup failure carrying the wire error code. */
    public static final class AttachmentException extends Exception {
        private final String code;

        public AttachmentException(String code) {
            super(code);
            this.code = code;
        }

        public String code() {
            return code;
        }
    }

    /**
     * Validates, decodes and persists base64 attachment bytes, returning the stored metadata.
     * Identical bytes return the existing record (dedupe); a missing name on the existing
     * sidecar is backfilled from {@code name} when provided.
     *
     * <p>Image media types ({@link ImageBlock#isAllowedMediaType}) keep the original
     * contract: {@code invalid_image} for bad base64 / empty bytes and
     * {@code image_too_large} above 5 MiB. Any other file normalizes a missing or malformed
     * media type to {@code application/octet-stream} and reports {@code invalid_attachment}
     * / {@code attachment_too_large} (above 20 MiB).
     *
     * <p>此重载不校验单会话配额（工作区配额始终校验）；需要按会话累计时使用
     * {@link #store(String, String, String, long, Set)}。
     */
    public synchronized StoredAttachment store(String mediaType, String base64Data, String name)
            throws AttachmentException {
        return store(mediaType, base64Data, name, 0L, null);
    }

    /**
     * 校验、解码并持久化 base64 附件，并在写盘前执行配额检查（桌面端功能 9）。
     *
     * <p>除单文件上限（图片 5 MiB / 其他文件 20 MiB）与引用数上限外：
     * <ul>
     *   <li><b>工作区配额</b>：{@code workspaceUsageBytes() + 本次新增数据字节} 超过
     *       {@code attachments.max_workspace_bytes}（默认 500 MiB）时抛出
     *       {@link #ERR_WORKSPACE_QUOTA_EXCEEDED}，不写任何文件；</li>
     *   <li><b>会话配额</b>：{@code sessionIds != null} 时，{@code sessionUsedBytes + 本次该会话
     *       新增的去重字节} 超过 {@code attachments.max_session_bytes}（默认 200 MiB）时抛出
     *       {@link #ERR_SESSION_QUOTA_EXCEEDED}，不写任何文件。</li>
     * </ul>
     * 内容寻址去重命中既有数据文件时增量按 0 计（只可能补写缺失的元数据）；同一会话已引用
     * 的 id 不重复计入会话配额。只有当本次上传确实新增占用（增量 &gt; 0）且合计超过上限时
     * 才拒绝；因此配额被配置下调后，对既有内容的幂等重传仍然成功（不新增字节），而任何
     * 新增内容仍会被拒绝。配额判定与写盘/删除均在进程级 {@link #IO_LOCK} 下串行执行，
     * 超限时不会留下数据文件、sidecar 或 {@code .tmp-*} 半成品。
     *
     * @param sessionUsedBytes 目标会话当前已引用附件的去重数据字节数（{@link #usedBytes} 的结果；
     *                         不校验会话配额时可传 0）
     * @param sessionIds       目标会话当前已引用的附件 id 集合；{@code null} 表示跳过会话配额
     */
    public synchronized StoredAttachment store(String mediaType, String base64Data, String name,
                                               long sessionUsedBytes, Set<String> sessionIds)
            throws AttachmentException {
        boolean image = ImageBlock.isAllowedMediaType(mediaType);
        String errorInvalid = image ? ERR_INVALID_IMAGE : ERR_INVALID_ATTACHMENT;
        String errorTooLarge = image ? ERR_IMAGE_TOO_LARGE : ERR_ATTACHMENT_TOO_LARGE;
        long maxBytes = image ? MAX_BYTES : MAX_FILE_BYTES;

        if (base64Data == null || base64Data.isEmpty()) {
            throw new AttachmentException(errorInvalid);
        }
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(base64Data);
        } catch (IllegalArgumentException e) {
            throw new AttachmentException(errorInvalid);
        }
        if (bytes.length == 0) {
            throw new AttachmentException(errorInvalid);
        }
        if (bytes.length > maxBytes) {
            throw new AttachmentException(errorTooLarge);
        }

        String normalizedMediaType = image ? mediaType : normalizeFileMediaType(mediaType);
        String normalizedName = normalizeName(name);
        String id = sha256Hex(bytes);
        String ext = image
                ? extensionForImage(normalizedMediaType)
                : extensionForFile(normalizedMediaType, normalizedName);
        String file = id + "." + ext;
        synchronized (IO_LOCK) {
            try {
                Files.createDirectories(dir);
                Path metaFile = dir.resolve(id + ".json");
                StoredAttachment existing = readMeta(metaFile, id, normalizedMediaType, bytes.length)
                        .orElse(null);
                String storedFileName = existing != null && existing.file() != null
                        ? existing.file() : findExistingFileName(id);
                boolean bytesAlreadyStored = storedFileName != null
                        && Files.isRegularFile(dir.resolve(storedFileName));
                // 配额：写盘前判定，超限时不落盘、不残留临时文件。
                // 只拦截「会新增占用」的上传：内容去重命中既有数据文件（增量 0）时，即使当前
                // 用量因配额被下调而暂时高于上限，也允许这次幂等重传（不新增任何字节），
                // 避免配置收紧后既有的重发/重复上传流程被卡死。
                long workspaceIncrement = bytesAlreadyStored ? 0L : bytes.length;
                if (workspaceIncrement > 0
                        && workspaceUsageBytes() + workspaceIncrement > maxWorkspaceBytes) {
                    throw new AttachmentException(ERR_WORKSPACE_QUOTA_EXCEEDED);
                }
                if (sessionIds != null) {
                    long sessionIncrement;
                    if (sessionIds.contains(id)) {
                        sessionIncrement = 0L;
                    } else if (bytesAlreadyStored) {
                        sessionIncrement = sizeOfFile(storedFileName, bytes.length);
                    } else {
                        sessionIncrement = bytes.length;
                    }
                    if (sessionIncrement > 0
                            && sessionUsedBytes + sessionIncrement > maxSessionBytes) {
                        throw new AttachmentException(ERR_SESSION_QUOTA_EXCEEDED);
                    }
                }
                if (existing != null) {
                    // 先到先得：保留已有 sidecar 的 media_type / file / name，只回填缺失的 name
                    ensureBytes(id, existing, file, bytes);
                    if ((existing.name() == null || existing.name().isEmpty())
                            && normalizedName != null) {
                        existing = new StoredAttachment(existing.id(), existing.mediaType(),
                                existing.size(), normalizedName, existing.file());
                        writeMeta(metaFile, existing);
                    }
                    return existing;
                }
                writeBytesIfAbsent(file, bytes);
                StoredAttachment created = new StoredAttachment(
                        id, normalizedMediaType, bytes.length, normalizedName, file);
                writeMeta(metaFile, created);
                return created;
            } catch (IOException e) {
                throw new AttachmentException(errorInvalid);
            }
        }
    }

    /** Returns metadata for a safe attachment id, or empty when unknown / malformed. */
    public synchronized Optional<StoredAttachment> find(String id) {
        if (!isSafeId(id)) return Optional.empty();
        try {
            Path metaFile = dir.resolve(id + ".json");
            StoredAttachment meta = readMeta(metaFile, id, "", 0L).orElse(null);
            String fileName = null;
            // 1) sidecar 的 file（已校验文件名为 <id>.<ext> 且无路径分隔）
            if (meta != null && meta.file() != null && Files.isRegularFile(dir.resolve(meta.file()))) {
                fileName = meta.file();
            }
            // 2) 回退扫描目录 <id>.*（排除 .json），再回退旧固定扩展名列表
            if (fileName == null) {
                fileName = findExistingFileName(id);
            }
            if (fileName == null) return Optional.empty();
            Path bytesFile = dir.resolve(fileName);
            if (!Files.isRegularFile(bytesFile)) return Optional.empty();
            long actualSize = Files.size(bytesFile);
            String fallbackMedia = fallbackMediaType(fileName);
            if (meta == null) {
                return Optional.of(new StoredAttachment(id, fallbackMedia, actualSize, null, fileName));
            }
            String mediaType = meta.mediaType().isEmpty() ? fallbackMedia : meta.mediaType();
            long size = meta.size() > 0 ? meta.size() : actualSize;
            return Optional.of(new StoredAttachment(meta.id(), mediaType, size, meta.name(), fileName));
        } catch (IOException ignored) {
            // fall through: treat as missing
        }
        return Optional.empty();
    }

    /** Loads metadata + raw bytes; empty when id is malformed or the bytes file is missing. */
    public synchronized Optional<LoadedAttachment> load(String id) {
        Optional<StoredAttachment> metaOpt = find(id);
        if (metaOpt.isEmpty()) return Optional.empty();
        StoredAttachment meta = metaOpt.get();
        if (meta.file() == null) return Optional.empty();
        Path bytesFile = dir.resolve(meta.file());
        try {
            if (!Files.isRegularFile(bytesFile)) return Optional.empty();
            return Optional.of(new LoadedAttachment(meta, Files.readAllBytes(bytesFile)));
        } catch (IOException ignored) {
            return Optional.empty();
        }
    }

    /** Materializes an image attachment as an {@link ImageBlock} (base64 payload), or empty if missing / not an image. */
    public Optional<ImageBlock> loadImage(String id) {
        return load(id)
                .filter(loaded -> ImageBlock.isAllowedMediaType(loaded.meta().mediaType()))
                .map(loaded -> new ImageBlock(loaded.meta().mediaType(),
                        Base64.getEncoder().encodeToString(loaded.bytes())));
    }

    /**
     * Materializes persisted attachment refs into image blocks and file attachments,
     * preserving order and skipping refs whose bytes are missing (reported via
     * {@link Materialized#missing()}). Image refs go only to {@code images}; every other
     * ref goes to {@code files}.
     */
    public Materialized materialize(List<SessionManager.AttachmentRef> refs) {
        List<ImageBlock> images = new ArrayList<>();
        List<FileAttachment> files = new ArrayList<>();
        int missing = 0;
        if (refs != null) {
            for (SessionManager.AttachmentRef ref : refs) {
                if (ref == null || ref.id() == null || ref.id().isEmpty()) continue;
                Optional<LoadedAttachment> loaded = load(ref.id());
                if (loaded.isEmpty()) {
                    missing++;
                    continue;
                }
                StoredAttachment meta = loaded.get().meta();
                byte[] bytes = loaded.get().bytes();
                if (ImageBlock.isAllowedMediaType(meta.mediaType())) {
                    images.add(new ImageBlock(meta.mediaType(),
                            Base64.getEncoder().encodeToString(bytes)));
                } else {
                    String name = ref.name() != null && !ref.name().isEmpty()
                            ? ref.name()
                            : (meta.name() != null && !meta.name().isEmpty()
                                    ? meta.name()
                                    : (meta.file() != null ? meta.file() : meta.id()));
                    String fileName = meta.file() != null ? meta.file() : meta.id();
                    Path abs = dir.resolve(fileName).toAbsolutePath().normalize();
                    long size = meta.size() > 0 ? meta.size() : bytes.length;
                    files.add(new FileAttachment(meta.id(), name, meta.mediaType(), size,
                            abs.toString()));
                }
            }
        }
        return new Materialized(List.copyOf(images), List.copyOf(files), missing);
    }

    /**
     * Result of {@link #materialize(List)}: image blocks, file attachments, and how many
     * refs were missing on disk.
     */
    public record Materialized(List<ImageBlock> images, List<FileAttachment> files, int missing) {}

    /** Whether {@code id} is a well-formed lowercase sha256 hex attachment id. */
    public static boolean isSafeId(String id) {
        return id != null && SAFE_ID.matcher(id).matches();
    }

    /** Whether {@code name} is a safe data-file name for {@code id}: {@code <id>.<ext>}, no separators. */
    public static boolean isSafeAttachmentFileName(String id, String name) {
        if (id == null || name == null) return false;
        if (name.contains("/") || name.contains("\\") || name.contains("..")) return false;
        if (!name.startsWith(id + ".")) return false;
        String ext = name.substring(id.length() + 1);
        if (ext.isEmpty() || !SAFE_EXT.matcher(ext).matches()) return false;
        return !RESERVED_EXT.equals(ext.toLowerCase(Locale.ROOT));
    }

    /**
     * Parses the request {@code attachments} value ({@code [{"id": "...", "name": "..."}]})
     * into persisted refs. Absent/null → empty list; malformed shape →
     * {@code invalid_attachment}; more than {@link #MAX_TOTAL_REFS} refs →
     * {@code too_many_attachments}. Media type/size are resolved from the store at send
     * time where needed.
     */
    public static List<SessionManager.AttachmentRef> parseRequestRefs(Object raw)
            throws AttachmentException {
        if (raw == null) return List.of();
        if (!(raw instanceof List<?> list)) {
            throw new AttachmentException(ERR_INVALID_ATTACHMENT);
        }
        if (list.size() > MAX_TOTAL_REFS) {
            throw new AttachmentException(ERR_TOO_MANY_ATTACHMENTS);
        }
        List<SessionManager.AttachmentRef> refs = new ArrayList<>();
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> m)) {
                throw new AttachmentException(ERR_INVALID_ATTACHMENT);
            }
            Object idRaw = m.get("id");
            if (!(idRaw instanceof String id) || id.isEmpty()) {
                throw new AttachmentException(ERR_INVALID_ATTACHMENT);
            }
            Object nameRaw = m.get("name");
            if (nameRaw != null && !(nameRaw instanceof String)) {
                throw new AttachmentException(ERR_INVALID_ATTACHMENT);
            }
            refs.add(new SessionManager.AttachmentRef(id, null, 0L, (String) nameRaw));
        }
        return refs;
    }

    /** Parses base64 data leniently for GET /attachments/{id} callers (strict decoder). */
    public static boolean isBase64(String data) {
        if (data == null || data.isEmpty()) return false;
        try {
            Base64.getDecoder().decode(data);
            return true;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    // ── internal helpers ──────────────────────────────────────────────

    private static String normalizeName(String name) {
        if (name == null) return null;
        String trimmed = name.strip();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() > MAX_NAME_CHARS ? trimmed.substring(0, MAX_NAME_CHARS) : trimmed;
    }

    /** Missing / malformed / non-{@code type/subtype} media types normalize to octet-stream. */
    private static String normalizeFileMediaType(String mediaType) {
        if (mediaType == null) return TYPE_OCTET_STREAM;
        String trimmed = mediaType.strip();
        if (trimmed.isEmpty() || !MEDIA_TYPE.matcher(trimmed).matches()) {
            return TYPE_OCTET_STREAM;
        }
        return trimmed;
    }

    private static String sha256Hex(byte[] bytes) throws AttachmentException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(md.digest(bytes));
        } catch (Exception e) {
            throw new AttachmentException(ERR_INVALID_ATTACHMENT);
        }
    }

    private static String extensionForImage(String mediaType) {
        return switch (mediaType) {
            case ImageBlock.TYPE_PNG -> "png";
            case ImageBlock.TYPE_JPEG -> "jpg";
            case ImageBlock.TYPE_WEBP -> "webp";
            case ImageBlock.TYPE_GIF -> "gif";
            default -> throw new IllegalArgumentException("unsupported image media type: " + mediaType);
        };
    }

    /**
     * Chooses the data-file extension for a non-image attachment: original-name suffix
     * first, then a common-MIME mapping, then {@code bin}. {@code json} cannot be used as
     * a data extension because {@code <id>.json} is the metadata sidecar, so JSON data
     * files fall back to {@code bin}.
     */
    private static String extensionForFile(String mediaType, String name) {
        String ext = null;
        if (name != null) {
            Matcher m = NAME_SUFFIX.matcher(name);
            if (m.find()) {
                ext = m.group(1).toLowerCase(Locale.ROOT);
            }
        }
        if (ext == null && mediaType != null) {
            ext = mimeExtension(mediaType);
        }
        if (ext == null || ext.isEmpty()) ext = "bin";
        if (RESERVED_EXT.equals(ext)) ext = "bin";
        return ext;
    }

    private static String mimeExtension(String mediaType) {
        return switch (mediaType.toLowerCase(Locale.ROOT)) {
            case "text/plain" -> "txt";
            case "text/markdown", "text/x-markdown" -> "md";
            case "application/json", "text/json" -> "json";
            case "text/csv", "application/csv" -> "csv";
            case "application/pdf" -> "pdf";
            case "application/msword" -> "doc";
            case "application/vnd.openxmlformats-officedocument.wordprocessingml.document" -> "docx";
            case "application/vnd.ms-excel" -> "xls";
            case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" -> "xlsx";
            case "application/vnd.ms-powerpoint" -> "ppt";
            case "application/vnd.openxmlformats-officedocument.presentationml.presentation" -> "pptx";
            case "application/zip", "application/x-zip-compressed" -> "zip";
            case "application/gzip", "application/x-gzip" -> "gz";
            case "application/x-tar" -> "tar";
            case "application/x-7z-compressed" -> "7z";
            case "application/x-rar-compressed", "application/vnd.rar" -> "rar";
            case "text/html" -> "html";
            case "text/css" -> "css";
            case "text/javascript", "application/javascript" -> "js";
            case "application/xml", "text/xml" -> "xml";
            case "application/yaml", "text/yaml", "application/x-yaml" -> "yaml";
            case "image/svg+xml" -> "svg";
            case "audio/mpeg" -> "mp3";
            case "audio/wav" -> "wav";
            case "video/mp4" -> "mp4";
            case "video/webm" -> "webm";
            case "application/rtf" -> "rtf";
            case "application/vnd.oasis.opendocument.text" -> "odt";
            case "application/vnd.oasis.opendocument.spreadsheet" -> "ods";
            case "application/vnd.oasis.opendocument.presentation" -> "odp";
            default -> null;
        };
    }

    /** Best-effort media type for a bytes file when there is no usable sidecar. */
    private static String fallbackMediaType(String fileName) {
        String ext = "";
        int dot = fileName.lastIndexOf('.');
        if (dot >= 0) ext = fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
        return switch (ext) {
            case "png" -> ImageBlock.TYPE_PNG;
            case "jpg", "jpeg" -> ImageBlock.TYPE_JPEG;
            case "webp" -> ImageBlock.TYPE_WEBP;
            case "gif" -> ImageBlock.TYPE_GIF;
            case "txt" -> "text/plain";
            case "md" -> "text/markdown";
            case "csv" -> "text/csv";
            case "pdf" -> "application/pdf";
            case "zip" -> "application/zip";
            default -> TYPE_OCTET_STREAM;
        };
    }

    /**
     * Finds an existing bytes file for {@code id} without trusting the sidecar: scans
     * {@code <id>.*} (excluding the {@code .json} sidecar) and then falls back to the
     * legacy fixed image extension list.
     */
    private String findExistingFileName(String id) {
        String scanned = null;
        if (Files.isDirectory(dir)) {
            try (Stream<Path> paths = Files.list(dir)) {
                for (Path p : paths.toList()) {
                    if (!Files.isRegularFile(p)) continue;
                    String name = p.getFileName().toString();
                    if (!isSafeAttachmentFileName(id, name)) continue;
                    if (scanned == null || name.compareTo(scanned) < 0) scanned = name;
                }
            } catch (IOException ignored) {
                // fall through to fixed extensions
            }
        }
        if (scanned != null) return scanned;
        for (String ext : IMAGE_EXTS) {
            String name = id + "." + ext;
            if (Files.isRegularFile(dir.resolve(name))) return name;
        }
        return null;
    }

    private void writeBytesIfAbsent(String fileName, byte[] bytes) throws IOException {
        Path target = dir.resolve(fileName);
        if (!Files.exists(target)) {
            writeAtomically(target, bytes);
        }
    }

    private void ensureBytes(String id, StoredAttachment existing, String fallbackFile, byte[] bytes)
            throws IOException {
        String fileName = existing.file();
        if (fileName == null) {
            fileName = findExistingFileName(id);
        }
        writeBytesIfAbsent(fileName != null ? fileName : fallbackFile, bytes);
    }

    private Optional<StoredAttachment> readMeta(Path metaFile, String fallbackId,
                                                String fallbackMediaType, long fallbackSize) {
        if (!Files.exists(metaFile)) return Optional.empty();
        try {
            @SuppressWarnings("unchecked")
            Map<String, Object> map = MAPPER.readValue(
                    Files.readString(metaFile, StandardCharsets.UTF_8), Map.class);
            if (map == null) return Optional.empty();
            String id = map.get("id") instanceof String s && !s.isEmpty() ? s : fallbackId;
            String mediaType = map.get("media_type") instanceof String s && !s.isBlank()
                    ? s : fallbackMediaType;
            long size = map.get("size") instanceof Number n ? n.longValue() : fallbackSize;
            String name = map.get("name") instanceof String s && !s.isEmpty() ? s : null;
            String file = map.get("file") instanceof String s && isSafeAttachmentFileName(id, s)
                    ? s : null;
            return Optional.of(new StoredAttachment(id, mediaType, size, name, file));
        } catch (IOException e) {
            return Optional.empty();
        }
    }

    private void writeMeta(Path metaFile, StoredAttachment meta) throws IOException {
        Map<String, Object> sidecar = new LinkedHashMap<>();
        sidecar.put("id", meta.id());
        sidecar.put("media_type", meta.mediaType());
        sidecar.put("size", meta.size());
        if (meta.name() != null && !meta.name().isEmpty()) {
            sidecar.put("name", meta.name());
        }
        if (meta.file() != null && !meta.file().isEmpty()) {
            sidecar.put("file", meta.file());
        }
        writeAtomically(metaFile, MAPPER.writeValueAsBytes(sidecar));
    }

    private void writeAtomically(Path target, byte[] data) throws IOException {
        Path tmp = target.resolveSibling(target.getFileName() + ".tmp-" + System.nanoTime());
        try {
            Files.write(tmp, data, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            try {
                Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            try {
                Files.deleteIfExists(tmp);
            } catch (IOException ignored) {
                // best-effort cleanup
            }
        }
    }

    /** Absolute attachment directory (useful for tests/diagnostics). */
    public Path directory() {
        return dir;
    }

    // ── 治理（桌面端功能 9）：配额 / 孤儿清理 / 会话回收 ──────────────────────────

    /** 生效的工作区附件总量上限（字节），来自 {@code attachments.max_workspace_bytes}（默认 500 MiB）。 */
    public long maxWorkspaceBytes() {
        return maxWorkspaceBytes;
    }

    /** 生效的单会话附件引用总量上限（字节），来自 {@code attachments.max_session_bytes}（默认 200 MiB）。 */
    public long maxSessionBytes() {
        return maxSessionBytes;
    }

    /**
     * 工作区附件库当前占用的数据字节数：只统计 {@code <id>.<ext>} 数据文件，不含
     * {@code <id>.json} 元数据、{@code *.tmp-*} 临时文件与无法识别的杂项文件。
     * 工作区配额（{@code attachments.max_workspace_bytes}）即以此值为基准。
     */
    public synchronized long workspaceUsageBytes() {
        if (!Files.isDirectory(dir)) return 0L;
        long total = 0L;
        try (Stream<Path> paths = Files.list(dir)) {
            for (Path p : paths.toList()) {
                if (!Files.isRegularFile(p)) continue;
                if (dataFileId(p.getFileName().toString()) == null) continue;
                try {
                    total += Files.size(p);
                } catch (IOException ignored) {
                    // 文件可能正被并发删除：忽略
                }
            }
        } catch (IOException ignored) {
            // 目录读取失败按已统计部分返回
        }
        return total;
    }

    /**
     * 给定附件 id 集合在库中占用的去重数据字节数（用于单会话配额）；不存在的 id 忽略。
     */
    public synchronized long usedBytes(Collection<String> ids) {
        if (ids == null || ids.isEmpty()) return 0L;
        long total = 0L;
        for (String id : new LinkedHashSet<>(ids)) {
            if (!isSafeId(id)) continue;
            String existing = findExistingFileName(id);
            if (existing != null) {
                total += sizeOfFile(existing, 0L);
            }
        }
        return total;
    }

    /**
     * 孤儿清理结果。
     *
     * @param removed      删除（或 {@code dryRun} 下将删除）的附件数：按附件 id 计数，同一附件的
     *                     数据文件与 {@code .json} sidecar 合计算一个
     * @param removedBytes 这些附件的数据文件字节数（不含 sidecar）
     * @param kept         仍被会话引用而保留的附件数（按附件 id 计数）
     */
    public record CleanupResult(int removed, long removedBytes, int kept) {}

    /**
     * 扫描工作区所有会话日志，删除附件目录中未被任何会话引用的附件（数据文件 +
     * {@code <id>.json} 元数据）——即孤儿清理（桌面端功能 9）。
     *
     * <p>引用集合来自 {@link SessionManager#collectReferencedAttachmentIds(String)}，覆盖
     * {@code <workDir>/.mewcode/sessions/} 下全部 {@code *.jsonl} 会话日志，包括已归档/未
     * 激活的会话；只要任一历史记录仍提到该附件 id（或
     * {@code <id>.<ext>} 文件名），附件即保留。{@code dryRun=true} 时只统计不删除。
     *
     * <p>被清理的条目：目录中合法的 {@code <64hex>.<ext>} 数据文件与 {@code <64hex>.json}
     * sidecar；临时文件（{@code *.tmp-*}）与其它文件不动。清理与写盘/删除通过进程级
     * {@link #IO_LOCK} 串行化，避免与并发上传互相踩踏。
     *
     * @param dryRun {@code true} 只统计（不删除）；{@code false} 实际删除
     * @return {@link CleanupResult}（{@code removed} / {@code removedBytes} / {@code kept}）
     */
    public CleanupResult cleanup(boolean dryRun) {
        synchronized (IO_LOCK) {
            Set<String> referenced = SessionManager.collectReferencedAttachmentIds(workDir.toString());
            return cleanup(referenced, dryRun);
        }
    }

    /**
     * 按调用方提供的引用 id 集合清理孤儿附件（{@link #cleanup(boolean)} 的可注入版本，
     * 便于测试与调用方复用已扫描的引用集合）。
     *
     * @param referencedIds 仍被引用的附件 id 集合；{@code null} 视为空集（即全部为孤儿）
     * @param dryRun        {@code true} 只统计不删除
     */
    public synchronized CleanupResult cleanup(Set<String> referencedIds, boolean dryRun) {
        Set<String> referenced = referencedIds == null ? Set.of() : referencedIds;
        if (!Files.isDirectory(dir)) return new CleanupResult(0, 0L, 0);
        Map<String, List<Path>> filesById = new LinkedHashMap<>();
        synchronized (IO_LOCK) {
            try (Stream<Path> paths = Files.list(dir)) {
                for (Path p : paths.toList()) {
                    if (!Files.isRegularFile(p)) continue;
                    String id = attachmentFileId(p.getFileName().toString());
                    if (id == null) continue;
                    filesById.computeIfAbsent(id, k -> new ArrayList<>()).add(p);
                }
            } catch (IOException ignored) {
                return new CleanupResult(0, 0L, 0);
            }
            int removed = 0;
            long removedBytes = 0L;
            int kept = 0;
            for (Map.Entry<String, List<Path>> entry : filesById.entrySet()) {
                if (referenced.contains(entry.getKey())) {
                    kept++;
                    continue;
                }
                long bytes = 0L;
                boolean anyRemoved = false;
                for (Path p : entry.getValue()) {
                    try {
                        // removedBytes 只统计数据文件（不含 .json sidecar），与 kept 的语义保持一致
                        boolean dataFile = dataFileId(p.getFileName().toString()) != null;
                        long size = dataFile ? Files.size(p) : 0L;
                        if (dryRun) {
                            bytes += size;
                            anyRemoved = true;
                        } else if (Files.deleteIfExists(p)) {
                            bytes += size;
                            anyRemoved = true;
                        }
                    } catch (IOException ignored) {
                        // 单个文件删除失败不影响其余；只有确实删除/将删除才计入 removed
                    }
                }
                if (anyRemoved) {
                    removed++;
                    removedBytes += bytes;
                }
            }
            return new CleanupResult(removed, removedBytes, kept);
        }
    }

    /**
     * 删除指定 id 的附件（数据文件 + {@code <id>.json} 元数据），返回实际删除了至少一个
     * 文件的附件数。调用方必须保证这些 id 已不再被任何会话引用（会话删除回收见
     * {@link SessionManager#deleteSession(String, String)}；全量孤儿清理见
     * {@link #cleanup(boolean)}）。
     */
    public synchronized int deleteAttachments(Collection<String> ids) {
        if (ids == null || ids.isEmpty() || !Files.isDirectory(dir)) return 0;
        int removed = 0;
        synchronized (IO_LOCK) {
            for (String id : new LinkedHashSet<>(ids)) {
                if (!isSafeId(id)) continue;
                List<Path> targets = new ArrayList<>();
                try (Stream<Path> paths = Files.list(dir)) {
                    for (Path p : paths.toList()) {
                        if (!Files.isRegularFile(p)) continue;
                        if (id.equals(attachmentFileId(p.getFileName().toString()))) {
                            targets.add(p);
                        }
                    }
                } catch (IOException ignored) {
                    continue;
                }
                boolean any = false;
                for (Path p : targets) {
                    try {
                        if (Files.deleteIfExists(p)) any = true;
                    } catch (IOException ignored) {
                        // best-effort
                    }
                }
                if (any) removed++;
            }
        }
        return removed;
    }

    /**
     * 附件文件（数据文件或 sidecar）对应的附件 id；非附件文件返回 {@code null}。
     * <ul>
     *   <li>{@code <64hex>.json} → sidecar 的 id</li>
     *   <li>{@code <64hex>.<ext>}（{@code ext} 非 json、1–10 位字母数字）→ 数据文件的 id</li>
     * </ul>
     */
    private static String attachmentFileId(String fileName) {
        if (fileName.endsWith(".json")) {
            String prefix = fileName.substring(0, fileName.length() - ".json".length());
            return isSafeId(prefix) ? prefix : null;
        }
        return dataFileId(fileName);
    }

    /** 仅数据文件（排除 {@code .json} sidecar 与临时文件）返回其 id，否则 {@code null}。 */
    private static String dataFileId(String fileName) {
        Matcher m = DATA_FILE_NAME.matcher(fileName);
        if (!m.matches()) return null;
        String ext = fileName.substring(fileName.lastIndexOf('.') + 1);
        if (RESERVED_EXT.equals(ext.toLowerCase(Locale.ROOT))) return null;
        return m.group(1);
    }

    private long sizeOfFile(String fileName, long fallback) {
        if (fileName == null) return fallback;
        try {
            Path p = dir.resolve(fileName);
            if (Files.isRegularFile(p)) return Files.size(p);
        } catch (IOException ignored) {
            // fall through
        }
        return fallback;
    }
}
