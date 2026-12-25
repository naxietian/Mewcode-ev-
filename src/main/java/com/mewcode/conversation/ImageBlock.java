package com.mewcode.conversation;

/**
 * A single user-supplied image carried alongside a user message.
 *
 * <p>{@code data} is the raw base64 payload (no {@code data:} prefix) and
 * {@code mediaType} is one of the allowed image MIME types
 * ({@code image/png}, {@code image/jpeg}, {@code image/webp}, {@code image/gif}).
 */
public record ImageBlock(String mediaType, String data) {

    public ImageBlock {
        mediaType = mediaType == null ? "" : mediaType;
        data = data == null ? "" : data;
    }

    public static final int MAX_IMAGES = 4;
    public static final long MAX_BYTES = 5L * 1024 * 1024;

    public static final String TYPE_PNG = "image/png";
    public static final String TYPE_JPEG = "image/jpeg";
    public static final String TYPE_WEBP = "image/webp";
    public static final String TYPE_GIF = "image/gif";

    public static final java.util.Set<String> ALLOWED_MEDIA_TYPES = java.util.Set.of(
            TYPE_PNG, TYPE_JPEG, TYPE_WEBP, TYPE_GIF);

    public static boolean isAllowedMediaType(String mediaType) {
        return mediaType != null && ALLOWED_MEDIA_TYPES.contains(mediaType);
    }

    /** Builds the {@code data:<mediaType>;base64,<data>} URL used by OpenAI-style APIs. */
    public String toDataUrl() {
        return "data:" + mediaType + ";base64," + data;
    }

    /**
     * Images that should be sent to a model for this message. Only user messages
     * carry images; assistant/tool/system messages always yield an empty list.
     */
    public static java.util.List<ImageBlock> userImages(Message message) {
        if (message == null || !"user".equals(message.getRole())) return java.util.List.of();
        java.util.List<ImageBlock> images = message.getImages();
        if (images == null || images.isEmpty()) return java.util.List.of();
        return images.stream().filter(java.util.Objects::nonNull).toList();
    }
}
