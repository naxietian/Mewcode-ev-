package com.mewcode.remote;

import com.mewcode.conversation.ImageBlock;
import com.mewcode.session.SessionManager;

import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Wire validation / conversion for the {@code images} array accepted by
 * {@code POST /messages} and the legacy WebSocket {@code user_message} frame.
 *
 * <p>Contract (shared with the frontend):
 * <pre>
 * [ { "media_type": "image/png", "data": "&lt;base64 raw bytes&gt;" } ]
 * </pre>
 * Rules:
 * <ul>
 *   <li>{@code images} absent/null → no images; present but not an array → {@code image_invalid}</li>
 *   <li>at most {@value ImageBlock#MAX_IMAGES} images → else {@code too_many_images}</li>
 *   <li>media type must be png/jpeg/webp/gif → else {@code image_invalid}</li>
 *   <li>data must be non-empty, strict base64 (no {@code data:} prefix, no whitespace) → else {@code image_invalid}</li>
 *   <li>decoded bytes ≤ {@value ImageBlock#MAX_BYTES} (5 MiB) → else {@code image_too_large}</li>
 * </ul>
 */
public final class ImagePayloads {

    /** Validation failure carrying the wire error code (e.g. {@code image_too_large}). */
    public static final class InvalidImageException extends Exception {
        private final String code;

        public InvalidImageException(String code) {
            super(code);
            this.code = code;
        }

        public String code() {
            return code;
        }
    }

    public static final String ERR_CONTENT_REQUIRED = "content_required";
    public static final String ERR_TOO_MANY = "too_many_images";
    public static final String ERR_INVALID = "image_invalid";
    public static final String ERR_TOO_LARGE = "image_too_large";

    private ImagePayloads() {}

    /**
     * Validates and decodes the raw {@code images} JSON value into {@link ImageBlock}s.
     *
     * @param raw the parsed JSON value ({@code null} when the key is absent)
     * @throws InvalidImageException with the contract error code when invalid
     */
    public static List<ImageBlock> parse(Object raw) throws InvalidImageException {
        if (raw == null) return List.of();
        if (!(raw instanceof List<?> list)) {
            throw new InvalidImageException(ERR_INVALID);
        }
        if (list.size() > ImageBlock.MAX_IMAGES) {
            throw new InvalidImageException(ERR_TOO_MANY);
        }
        if (list.isEmpty()) return List.of();
        List<ImageBlock> out = new ArrayList<>(list.size());
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> m)) {
                throw new InvalidImageException(ERR_INVALID);
            }
            Object mediaTypeRaw = m.get("media_type");
            Object dataRaw = m.get("data");
            if (!(mediaTypeRaw instanceof String mediaType) || !ImageBlock.isAllowedMediaType(mediaType)) {
                throw new InvalidImageException(ERR_INVALID);
            }
            if (!(dataRaw instanceof String data) || data.isEmpty()) {
                throw new InvalidImageException(ERR_INVALID);
            }
            byte[] decoded;
            try {
                decoded = Base64.getDecoder().decode(data);
            } catch (IllegalArgumentException e) {
                throw new InvalidImageException(ERR_INVALID);
            }
            if (decoded.length > ImageBlock.MAX_BYTES) {
                throw new InvalidImageException(ERR_TOO_LARGE);
            }
            out.add(new ImageBlock(mediaType, data));
        }
        return List.copyOf(out);
    }

    /** Wire shape for live images: {@code [{"media_type":..., "data":...}]}. */
    public static List<Map<String, Object>> toWire(List<ImageBlock> images) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (images == null) return out;
        for (ImageBlock img : images) {
            if (img == null) continue;
            out.add(wireItem(img.mediaType(), img.data()));
        }
        return out;
    }

    /** Wire shape for persisted records: {@code [{"media_type":..., "data":...}]}. */
    public static List<Map<String, Object>> recordsToWire(List<SessionManager.ImageRecord> images) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (images == null) return out;
        for (SessionManager.ImageRecord img : images) {
            if (img == null || img.data().isEmpty()) continue;
            out.add(wireItem(img.mediaType(), img.data()));
        }
        return out;
    }

    private static Map<String, Object> wireItem(String mediaType, String data) {
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("media_type", mediaType);
        item.put("data", data);
        return item;
    }
}
