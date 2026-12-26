package com.mewcode.session;

import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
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

    private static final Pattern SAFE_ID = Pattern.compile("[a-f0-9]{64}");
    /** {@code type/subtype}（简化版 RFC 6838 token，不接受参数与空白）。 */
    private static final Pattern MEDIA_TYPE = Pattern.compile(
            "[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+");
    /** 原始文件名末尾的 {@code .<ext>}（要求点号前至少有一个字符，避免把 .bashrc 当扩展名）。 */
    private static final Pattern NAME_SUFFIX = Pattern.compile(".+\\.([A-Za-z0-9]{1,10})$");
    private static final Pattern SAFE_EXT = Pattern.compile("[A-Za-z0-9]{1,10}");
    /** 数据文件扩展名的保留名：{@code <id>.json} 是元数据 sidecar。 */
    private static final String RESERVED_EXT = "json";
    private static final String[] IMAGE_EXTS = {"png", "jpg", "webp", "gif"};
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int MAX_NAME_CHARS = 255;

    private final Path dir;

    public AttachmentStore(String workDir) {
        this(Path.of(workDir));
    }

    public AttachmentStore(Path workDir) {
        this.dir = workDir.toAbsolutePath().normalize().resolve(".mewcode").resolve("attachments");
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
     */
    public synchronized StoredAttachment store(String mediaType, String base64Data, String name)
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
        try {
            Files.createDirectories(dir);
            Path metaFile = dir.resolve(id + ".json");
            StoredAttachment existing = readMeta(metaFile, id, normalizedMediaType, bytes.length)
                    .orElse(null);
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
}
