package com.mewcode.conversation;

import java.util.List;
import java.util.Locale;
import java.util.Objects;

/**
 * A user-supplied non-image file carried alongside a user message.
 *
 * <p>Unlike {@link ImageBlock}, the raw bytes are not sent to the model: the file is
 * stored content-addressed under {@code <workDir>/.mewcode/attachments/} and the model
 * only receives a prompt block telling it the attachment exists and where it can be read
 * with the file-reading tools.
 *
 * @param id        attachment id (lowercase sha256 hex)
 * @param name      original file name shown to the model (newlines stripped, ≤ 200 chars)
 * @param mediaType real media type of the file ({@code application/octet-stream} when unknown)
 * @param size      decoded size in bytes
 * @param path      absolute path on disk of the stored file
 */
public record FileAttachment(String id, String name, String mediaType, long size, String path) {

    /** Maximum number of file attachments referenced by one user message. */
    public static final int MAX_FILES = 8;
    /** Maximum number of non-image attachments kept in the model-visible prompt block. */
    public static final int MAX_NAME_CHARS = 200;

    public static final String TYPE_OCTET_STREAM = "application/octet-stream";

    public FileAttachment {
        id = id == null ? "" : id;
        name = name == null ? "" : name;
        mediaType = mediaType == null || mediaType.isEmpty() ? TYPE_OCTET_STREAM : mediaType;
        size = Math.max(0L, size);
        path = path == null ? "" : path;
    }

    /** Files that should be sent to a model for this message (user messages only). */
    public static List<FileAttachment> userFiles(Message message) {
        if (message == null || !"user".equals(message.getRole())) return List.of();
        List<FileAttachment> files = message.getFiles();
        if (files == null || files.isEmpty()) return List.of();
        return files.stream().filter(Objects::nonNull).toList();
    }

    /**
     * Builds the model-visible text block listing the user's attached files, e.g.
     *
     * <pre>
     * [用户附加的文件（已保存在工作区，请按需使用文件读取工具查看，不要仅凭文件名猜测内容）]
     * - 报告.pdf（application/pdf，1.2 MB）：D:\...\.mewcode\attachments\&lt;id&gt;.pdf
     * - notes.txt（text/plain，120 B）：...
     * </pre>
     *
     * <p>Returns an empty string when there are no files.
     */
    public static String promptBlock(List<FileAttachment> files) {
        if (files == null || files.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        sb.append("[用户附加的文件（已保存在工作区，请按需使用文件读取工具查看，不要仅凭文件名猜测内容）]");
        for (FileAttachment file : files) {
            if (file == null) continue;
            String name = displayName(file);
            sb.append('\n')
                    .append("- ")
                    .append(name)
                    .append("（").append(file.mediaType()).append("，")
                    .append(formatSize(file.size())).append("）：")
                    .append(file.path());
        }
        return sb.toString();
    }

    /** Human-readable size: {@code 120 B}, {@code 1.5 KB}, {@code 1.2 MB}. */
    public static String formatSize(long bytes) {
        long safe = Math.max(0L, bytes);
        if (safe < 1024L) return safe + " B";
        if (safe < 1024L * 1024L) return trimZero(safe / 1024.0) + " KB";
        return trimZero(safe / (1024.0 * 1024.0)) + " MB";
    }

    private static String trimZero(double value) {
        String formatted = String.format(Locale.ROOT, "%.1f", value);
        return formatted.endsWith(".0") ? formatted.substring(0, formatted.length() - 2) : formatted;
    }

    private static String displayName(FileAttachment file) {
        String raw = file.name() == null ? "" : file.name();
        // 去掉换行，避免附件名把 prompt 块的行结构打乱；再截断到 200 字符
        String cleaned = raw.replace("\r", "").replace("\n", "").strip();
        if (cleaned.length() > MAX_NAME_CHARS) {
            cleaned = cleaned.substring(0, MAX_NAME_CHARS);
        }
        return cleaned.isEmpty() ? file.id() : cleaned;
    }
}
