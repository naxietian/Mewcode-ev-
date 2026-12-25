package com.mewcode.session;

import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * Content-addressed attachment store for user-uploaded images.
 *
 * <p>Layout under {@code <workDir>/.mewcode/attachments/}:
 * <ul>
 *   <li>{@code <sha256>.<ext>} — raw decoded bytes; {@code ext} is png/jpg/webp/gif</li>
 *   <li>{@code <sha256>.json} — metadata sidecar {@code {id, media_type, size, name?}}</li>
 * </ul>
 *
 * <p>IDs are the lowercase sha256 hex of the decoded bytes, so identical uploads dedupe
 * naturally. Only the four existing image media types are accepted and decoded size is
 * capped at {@link ImageBlock#MAX_BYTES} (5 MiB), matching the inline image limit.
 *
 * <p>Session JSONL records persist only {@link SessionManager.AttachmentRef}s; the raw
 * bytes live here and are materialized back into {@link ImageBlock}s when rebuilding
 * conversation history / replaying frames. Missing files are skipped (never fatal).
 */
public final class AttachmentStore {

    public static final long MAX_BYTES = ImageBlock.MAX_BYTES;
    public static final String ERR_INVALID_IMAGE = "invalid_image";
    public static final String ERR_IMAGE_TOO_LARGE = "image_too_large";
    public static final String ERR_ATTACHMENT_NOT_FOUND = "attachment_not_found";
    public static final String ERR_INVALID_ATTACHMENT = "invalid_attachment";

    private static final Pattern SAFE_ID = Pattern.compile("[a-f0-9]{64}");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int MAX_NAME_CHARS = 255;

    private final Path dir;

    public AttachmentStore(String workDir) {
        this(Path.of(workDir));
    }

    public AttachmentStore(Path workDir) {
        this.dir = workDir.toAbsolutePath().normalize().resolve(".mewcode").resolve("attachments");
    }

    /** Stored attachment metadata (mirrors the sidecar JSON). */
    public record StoredAttachment(String id, String mediaType, long size, String name) {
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
     * Validates, decodes and persists base64 image bytes, returning the stored metadata.
     * Identical bytes return the existing record (dedupe); a missing name on the existing
     * sidecar is backfilled from {@code name} when provided.
     *
     * @throws AttachmentException {@code invalid_image} for bad media type / base64,
     *                             {@code image_too_large} above the 5 MiB decoded limit
     */
    public synchronized StoredAttachment store(String mediaType, String base64Data, String name)
            throws AttachmentException {
        if (!ImageBlock.isAllowedMediaType(mediaType)) {
            throw new AttachmentException(ERR_INVALID_IMAGE);
        }
        if (base64Data == null || base64Data.isEmpty()) {
            throw new AttachmentException(ERR_INVALID_IMAGE);
        }
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(base64Data);
        } catch (IllegalArgumentException e) {
            throw new AttachmentException(ERR_INVALID_IMAGE);
        }
        if (bytes.length == 0) {
            throw new AttachmentException(ERR_INVALID_IMAGE);
        }
        if (bytes.length > MAX_BYTES) {
            throw new AttachmentException(ERR_IMAGE_TOO_LARGE);
        }
        String id = sha256Hex(bytes);
        String ext = extensionFor(mediaType);
        String normalizedName = normalizeName(name);
        try {
            Files.createDirectories(dir);
            Path bytesFile = dir.resolve(id + "." + ext);
            Path metaFile = dir.resolve(id + ".json");
            if (!Files.exists(bytesFile)) {
                writeAtomically(bytesFile, bytes);
            }
            StoredAttachment existing = readMeta(metaFile, id, mediaType, bytes.length).orElse(null);
            if (existing != null && (existing.name() == null || existing.name().isEmpty())
                    && normalizedName != null) {
                // Sidecar existed without a name; keep the first non-blank name we see.
                existing = new StoredAttachment(existing.id(), existing.mediaType(), existing.size(), normalizedName);
                writeMeta(metaFile, existing);
                return existing;
            }
            if (existing != null) {
                return existing;
            }
            StoredAttachment created = new StoredAttachment(id, mediaType, bytes.length, normalizedName);
            writeMeta(metaFile, created);
            return created;
        } catch (IOException e) {
            throw new AttachmentException(ERR_INVALID_IMAGE);
        }
    }

    /** Returns metadata for a safe attachment id, or empty when unknown / malformed. */
    public synchronized Optional<StoredAttachment> find(String id) {
        if (!isSafeId(id)) return Optional.empty();
        try {
            for (String ext : new String[]{"png", "jpg", "webp", "gif"}) {
                Path bytesFile = dir.resolve(id + "." + ext);
                if (!Files.exists(bytesFile)) continue;
                Path metaFile = dir.resolve(id + ".json");
                long size = Files.size(bytesFile);
                StoredAttachment meta = readMeta(metaFile, id, mediaTypeForExtension(ext), size)
                        .orElse(new StoredAttachment(id, mediaTypeForExtension(ext), size, null));
                return Optional.of(meta);
            }
        } catch (IOException ignored) {
            // fall through: treat as missing
        }
        return Optional.empty();
    }

    /** Loads metadata + raw bytes; empty when id is malformed or the bytes file is missing. */
    public synchronized Optional<LoadedAttachment> load(String id) {
        Optional<StoredAttachment> meta = find(id);
        if (meta.isEmpty()) return Optional.empty();
        for (String ext : new String[]{"png", "jpg", "webp", "gif"}) {
            Path bytesFile = dir.resolve(id + "." + ext);
            if (!Files.exists(bytesFile)) continue;
            try {
                return Optional.of(new LoadedAttachment(meta.get(), Files.readAllBytes(bytesFile)));
            } catch (IOException ignored) {
                return Optional.empty();
            }
        }
        return Optional.empty();
    }

    /** Materializes an attachment as an {@link ImageBlock} (base64 payload), or empty if missing. */
    public Optional<ImageBlock> loadImage(String id) {
        return load(id).map(loaded ->
                new ImageBlock(loaded.meta().mediaType(),
                        Base64.getEncoder().encodeToString(loaded.bytes())));
    }

    /**
     * Materializes a list of persisted attachment refs into image blocks, preserving order
     * and skipping refs whose bytes are missing (logged in the returned skipped count via
     * {@link Materialized#missing()}).
     */
    public Materialized materialize(List<SessionManager.AttachmentRef> refs) {
        List<ImageBlock> images = new ArrayList<>();
        int missing = 0;
        if (refs != null) {
            for (SessionManager.AttachmentRef ref : refs) {
                if (ref == null || ref.id() == null || ref.id().isEmpty()) {
                    continue;
                }
                Optional<ImageBlock> img = loadImage(ref.id());
                if (img.isPresent()) {
                    images.add(img.get());
                } else {
                    missing++;
                }
            }
        }
        return new Materialized(List.copyOf(images), missing);
    }

    /** Result of {@link #materialize(List)}: images plus how many refs were missing on disk. */
    public record Materialized(List<ImageBlock> images, int missing) {}

    /** Whether {@code id} is a well-formed lowercase sha256 hex attachment id. */
    public static boolean isSafeId(String id) {
        return id != null && SAFE_ID.matcher(id).matches();
    }

    /**
     * Parses the request {@code attachments} value ({@code [{"id": "...", "name": "..."}]})
     * into persisted refs. Absent/null → empty list; malformed shape → {@code invalid_attachment}.
     * Media type/size are resolved from the store at send time where needed.
     */
    public static List<SessionManager.AttachmentRef> parseRequestRefs(Object raw)
            throws AttachmentException {
        if (raw == null) return List.of();
        if (!(raw instanceof List<?> list)) {
            throw new AttachmentException(ERR_INVALID_ATTACHMENT);
        }
        if (list.size() > ImageBlock.MAX_IMAGES) {
            throw new AttachmentException(ERR_INVALID_ATTACHMENT);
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

    private static String normalizeName(String name) {
        if (name == null) return null;
        String trimmed = name.strip();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() > MAX_NAME_CHARS ? trimmed.substring(0, MAX_NAME_CHARS) : trimmed;
    }

    private static String sha256Hex(byte[] bytes) throws AttachmentException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(md.digest(bytes));
        } catch (Exception e) {
            throw new AttachmentException(ERR_INVALID_IMAGE);
        }
    }

    private static String extensionFor(String mediaType) {
        return switch (mediaType) {
            case ImageBlock.TYPE_PNG -> "png";
            case ImageBlock.TYPE_JPEG -> "jpg";
            case ImageBlock.TYPE_WEBP -> "webp";
            case ImageBlock.TYPE_GIF -> "gif";
            default -> throw new IllegalArgumentException("unsupported media type: " + mediaType);
        };
    }

    private static String mediaTypeForExtension(String ext) {
        return switch (ext) {
            case "png" -> ImageBlock.TYPE_PNG;
            case "jpg" -> ImageBlock.TYPE_JPEG;
            case "webp" -> ImageBlock.TYPE_WEBP;
            case "gif" -> ImageBlock.TYPE_GIF;
            default -> "";
        };
    }

    private Optional<StoredAttachment> readMeta(Path metaFile, String fallbackId,
                                                String fallbackMediaType, long fallbackSize) {
        if (!Files.exists(metaFile)) return Optional.empty();
        try {
            @SuppressWarnings("unchecked")
            Map<String, Object> map = MAPPER.readValue(Files.readString(metaFile, StandardCharsets.UTF_8), Map.class);
            if (map == null) return Optional.empty();
            String id = map.get("id") instanceof String s && !s.isEmpty() ? s : fallbackId;
            String mediaType = map.get("media_type") instanceof String s && ImageBlock.isAllowedMediaType(s)
                    ? s : fallbackMediaType;
            long size = map.get("size") instanceof Number n ? n.longValue() : fallbackSize;
            String name = map.get("name") instanceof String s && !s.isEmpty() ? s : null;
            return Optional.of(new StoredAttachment(id, mediaType, size, name));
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
