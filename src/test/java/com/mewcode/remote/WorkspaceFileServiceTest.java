package com.mewcode.remote;

import com.mewcode.session.AttachmentStore;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link WorkspaceFileService} 纯逻辑单测：文本/图片/二进制读取、大小上限、越界与符号链接
 * 安全、原子写入与 hash 冲突、会话附件读取。路由级覆盖见 {@link WorkspaceFileApiTest}。
 */
class WorkspaceFileServiceTest {

    @TempDir
    Path tempDir;

    private Path workDir;
    private Path outsideDir;
    private WorkspaceFileService service;

    @BeforeEach
    void setUp() throws Exception {
        workDir = tempDir.resolve("work");
        outsideDir = tempDir.resolve("outside");
        Files.createDirectories(workDir);
        Files.createDirectories(outsideDir);
        service = new WorkspaceFileService(workDir);
    }

    // ── 夹具 ──────────────────────────────────────────────────────────

    private static String sha256Hex(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private static String b64(byte[] bytes) {
        return Base64.getEncoder().encodeToString(bytes);
    }

    private Path writeBytes(String relative, byte[] bytes) throws IOException {
        Path p = workDir.resolve(relative);
        Files.createDirectories(p.getParent());
        Files.write(p, bytes);
        return p;
    }

    private Path writeText(String relative, String text) throws IOException {
        return writeBytes(relative, text.getBytes(StandardCharsets.UTF_8));
    }

    private WorkspaceFileService.FileException expectError(int status, String code, Executable action) {
        WorkspaceFileService.FileException ex = assertThrows(WorkspaceFileService.FileException.class, action::run);
        assertEquals(status, ex.status(), "status for " + code);
        assertEquals(code, ex.code(), "error code");
        return ex;
    }

    @FunctionalInterface
    private interface Executable {
        void run() throws Exception;
    }

    private static void createSymlinkOrSkip(Path link, Path target) {
        try {
            Files.createSymbolicLink(link, target);
        } catch (UnsupportedOperationException | IOException | SecurityException e) {
            Assumptions.assumeTrue(false, "当前环境不允许创建符号链接: " + e.getMessage());
        }
    }

    // ── 读取：文本 ────────────────────────────────────────────────────

    @Test
    void readTextFileReturnsContentKindHashAndMtime() throws Exception {
        byte[] bytes = "你好，mewcode\n第二行\n".getBytes(StandardCharsets.UTF_8);
        writeBytes("src/notes/hello.txt", bytes);

        Map<String, Object> out = service.read("src/notes/hello.txt");

        assertEquals("src/notes/hello.txt", out.get("path"));
        assertEquals("hello.txt", out.get("name"));
        assertEquals(bytes.length, out.get("size"));
        assertEquals("text", out.get("kind"));
        assertEquals("你好，mewcode\n第二行\n", out.get("content"));
        assertEquals(false, out.get("truncated"));
        assertEquals(sha256Hex(bytes), out.get("hash"));
        assertEquals(Files.getLastModifiedTime(workDir.resolve("src/notes/hello.txt")).toMillis(), out.get("mtime"));
        assertFalse(out.containsKey("dataUrl"));
        assertFalse(out.containsKey("attachmentId"));
    }

    @Test
    void readTextViaAbsolutePathInsideWorkspaceReturnsRelativePath() throws Exception {
        writeText("abs.txt", "absolute");
        Map<String, Object> out = service.read(workDir.resolve("abs.txt").toAbsolutePath().toString());
        assertEquals("abs.txt", out.get("path"));
        assertEquals("text", out.get("kind"));
        assertEquals("absolute", out.get("content"));
    }

    @Test
    void readEmptyFileIsTextWithEmptyContent() throws Exception {
        writeBytes("empty.txt", new byte[0]);
        Map<String, Object> out = service.read("empty.txt");
        assertEquals("text", out.get("kind"));
        assertEquals("", out.get("content"));
        assertEquals(0, out.get("size"));
        assertEquals(sha256Hex(new byte[0]), out.get("hash"));
    }

    @Test
    void readTextAtExactLimitIsAllowed() throws Exception {
        byte[] bytes = new byte[(int) WorkspaceFileService.MAX_TEXT_BYTES];
        java.util.Arrays.fill(bytes, (byte) 'a');
        writeBytes("exact.txt", bytes);
        Map<String, Object> out = service.read("exact.txt");
        assertEquals("text", out.get("kind"));
        assertEquals(bytes.length, out.get("size"));
        assertEquals(bytes.length, ((String) out.get("content")).length());
    }

    // ── 读取：图片 ────────────────────────────────────────────────────

    @Test
    void readImageFileReturnsDataUrlWithoutContent() throws Exception {
        byte[] png = new byte[]{(byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D};
        writeBytes("assets/logo.png", png);

        Map<String, Object> out = service.read("assets/logo.png");

        assertEquals("image", out.get("kind"));
        assertEquals("assets/logo.png", out.get("path"));
        assertEquals("logo.png", out.get("name"));
        assertEquals(png.length, out.get("size"));
        assertEquals("data:image/png;base64," + b64(png), out.get("dataUrl"));
        assertFalse(out.containsKey("content"));
        assertEquals(sha256Hex(png), out.get("hash"));
    }

    @Test
    void readImageMimeCoversJpegWebpGifAndIsCaseInsensitive() throws Exception {
        byte[] bytes = new byte[]{(byte) 0xFF, (byte) 0xD8, (byte) 0xFF, 0x00};
        String[][] cases = {
                {"a.jpg", "image/jpeg"},
                {"b.jpeg", "image/jpeg"},
                {"c.JPG", "image/jpeg"},
                {"d.webp", "image/webp"},
                {"e.gif", "image/gif"},
        };
        for (String[] c : cases) {
            writeBytes(c[0], bytes);
            Map<String, Object> out = service.read(c[0]);
            assertEquals("image", out.get("kind"), c[0]);
            assertEquals("data:" + c[1] + ";base64," + b64(bytes), out.get("dataUrl"), c[0]);
        }
    }

    @Test
    void readImageOverLimitIs413WithMaxBytes() throws Exception {
        byte[] big = new byte[(int) WorkspaceFileService.MAX_IMAGE_BYTES + 1];
        big[0] = (byte) 0x89;
        big[1] = 'P';
        big[2] = 'N';
        big[3] = 'G';
        writeBytes("huge.png", big);

        WorkspaceFileService.FileException ex = expectError(413, "file_too_large",
                () -> service.read("huge.png"));
        assertEquals(WorkspaceFileService.MAX_IMAGE_BYTES, ex.extra().get("maxBytes"));
        assertEquals(8L * 1024 * 1024, ex.extra().get("maxBytes"));
    }

    // ── 读取：二进制 / 上限 ────────────────────────────────────────────

    @Test
    void readBinaryFileReturnsKindBinaryWithoutContent() throws Exception {
        byte[] bytes = new byte[]{0x00, 0x01, (byte) 0xFF, (byte) 0xFE, 0x7F};
        writeBytes("blob.bin", bytes);

        Map<String, Object> out = service.read("blob.bin");

        assertEquals("binary", out.get("kind"));
        assertEquals(bytes.length, out.get("size"));
        assertEquals(sha256Hex(bytes), out.get("hash"));
        assertFalse(out.containsKey("content"));
        assertFalse(out.containsKey("dataUrl"));
        assertEquals(false, out.get("truncated"));
    }

    @Test
    void readInvalidUtf8IsBinary() throws Exception {
        writeBytes("broken.txt", new byte[]{(byte) 0xC3, (byte) 0x28, (byte) 0xA0, (byte) 0xA1});
        Map<String, Object> out = service.read("broken.txt");
        assertEquals("binary", out.get("kind"));
        assertFalse(out.containsKey("content"));
    }

    @Test
    void readNulByteIsBinaryEvenIfValidUtf8() throws Exception {
        writeBytes("nul.txt", new byte[]{'a', 0x00, 'b'});
        Map<String, Object> out = service.read("nul.txt");
        assertEquals("binary", out.get("kind"));
        assertFalse(out.containsKey("content"));
    }

    @Test
    void readTextOverLimitIs413WithMaxBytes() throws Exception {
        byte[] big = new byte[(int) WorkspaceFileService.MAX_TEXT_BYTES + 1];
        java.util.Arrays.fill(big, (byte) 'a');
        writeBytes("big.txt", big);

        WorkspaceFileService.FileException ex = expectError(413, "file_too_large",
                () -> service.read("big.txt"));
        assertEquals(WorkspaceFileService.MAX_TEXT_BYTES, ex.extra().get("maxBytes"));
        assertEquals(2L * 1024 * 1024, ex.extra().get("maxBytes"));
    }

    @Test
    void readBinaryOverLimitIs413() throws Exception {
        byte[] big = new byte[(int) WorkspaceFileService.MAX_TEXT_BYTES + 1];
        java.util.Arrays.fill(big, (byte) 0x00);
        writeBytes("big.bin", big);
        expectError(413, "file_too_large", () -> service.read("big.bin"));
    }

    // ── 读取：路径安全 / 错误 ─────────────────────────────────────────

    @Test
    void readMissingFileIs404() throws Exception {
        expectError(404, "file_not_found", () -> service.read("nope.txt"));
        expectError(404, "file_not_found", () -> service.read("missing/dir/file.txt"));
    }

    @Test
    void readDirectoryIs400InvalidPath() throws Exception {
        Files.createDirectories(workDir.resolve("src"));
        expectError(400, "invalid_path", () -> service.read("src"));
        expectError(400, "invalid_path", () -> service.read("."));
        expectError(400, "invalid_path", () -> service.read("./"));
    }

    @Test
    void readBlankOrNulPathIs400InvalidPath() {
        expectError(400, "invalid_path", () -> service.read(null));
        expectError(400, "invalid_path", () -> service.read(""));
        expectError(400, "invalid_path", () -> service.read("   "));
        expectError(400, "invalid_path", () -> service.read("bad\u0000name.txt"));
    }

    @Test
    void readParentTraversalIs400OutsideWorkspace() throws Exception {
        Files.writeString(outsideDir.resolve("secret.txt"), "top secret");
        Files.writeString(tempDir.resolve("sibling.txt"), "sibling");

        expectError(400, "outside_workspace", () -> service.read("../outside/secret.txt"));
        expectError(400, "outside_workspace", () -> service.read("../sibling.txt"));
        expectError(400, "outside_workspace", () -> service.read("sub/../../outside/secret.txt"));
        // 绝对路径指向工作区外同样拒绝（即便文件存在）
        expectError(400, "outside_workspace",
                () -> service.read(outsideDir.resolve("secret.txt").toString()));
        expectError(400, "outside_workspace",
                () -> service.read(tempDir.resolve("sibling.txt").toString()));
    }

    @Test
    void readSymlinkEscapeIs400OutsideWorkspace() throws Exception {
        Path secret = outsideDir.resolve("secret.txt");
        Files.writeString(secret, "top secret");
        Path link = workDir.resolve("escape.txt");
        createSymlinkOrSkip(link, secret);

        expectError(400, "outside_workspace", () -> service.read("escape.txt"));
    }

    @Test
    void readSymlinkInsideWorkspaceIsAllowed() throws Exception {
        writeText("real.txt", "real content");
        Path link = workDir.resolve("link.txt");
        createSymlinkOrSkip(link, workDir.resolve("real.txt"));

        Map<String, Object> out = service.read("link.txt");
        assertEquals("text", out.get("kind"));
        assertEquals("real content", out.get("content"));
    }

    @Test
    void readBrokenSymlinkIs404() throws Exception {
        Path link = workDir.resolve("dangling.txt");
        try {
            Files.createSymbolicLink(link, workDir.resolve("does-not-exist.txt"));
        } catch (UnsupportedOperationException | IOException | SecurityException e) {
            Assumptions.assumeTrue(false, "当前环境不允许创建符号链接: " + e.getMessage());
        }
        expectError(404, "file_not_found", () -> service.read("dangling.txt"));
    }

    // ── 写入：成功路径 ────────────────────────────────────────────────

    @Test
    void writeCreatesNewFileAndParentDirectoriesAtomically() throws Exception {
        Map<String, Object> out = service.write("nested/new/file.txt", "hello world\n", null);

        Path target = workDir.resolve("nested/new/file.txt");
        assertEquals("hello world\n", Files.readString(target));
        assertEquals(true, out.get("ok"));
        assertEquals("nested/new/file.txt", out.get("path"));
        assertEquals(12, out.get("size"));
        assertEquals(sha256Hex("hello world\n".getBytes(StandardCharsets.UTF_8)), out.get("hash"));
        assertEquals(Files.getLastModifiedTime(target).toMillis(), out.get("mtime"));
        // 不残留临时文件
        try (Stream<Path> listing = Files.list(target.getParent())) {
            assertEquals(List.of("file.txt"), listing.map(p -> p.getFileName().toString()).toList());
        }
    }

    @Test
    void writeOverwritesExistingFile() throws Exception {
        writeText("a.txt", "old");
        Map<String, Object> out = service.write("a.txt", "new content", null);
        assertEquals("new content", Files.readString(workDir.resolve("a.txt")));
        assertEquals("a.txt", out.get("path"));
        assertEquals(11, out.get("size"));
        assertEquals(sha256Hex("new content".getBytes(StandardCharsets.UTF_8)), out.get("hash"));
    }

    @Test
    void writeWithMatchingBaseHashSucceeds() throws Exception {
        writeText("c.txt", "v1");
        Map<String, Object> first = service.read("c.txt");
        String baseHash = (String) first.get("hash");

        Map<String, Object> out = service.write("c.txt", "v2", baseHash);

        assertEquals("v2", Files.readString(workDir.resolve("c.txt")));
        assertEquals(true, out.get("ok"));
        assertEquals(sha256Hex("v2".getBytes(StandardCharsets.UTF_8)), out.get("hash"));
        assertFalse(out.get("hash").equals(baseHash));
    }

    @Test
    void writeEmptyContentIsAllowedAndPreservesTextKind() throws Exception {
        Map<String, Object> out = service.write("blank.txt", "", null);
        assertEquals(0, out.get("size"));
        assertEquals("", Files.readString(workDir.resolve("blank.txt")));
        assertEquals("text", service.read("blank.txt").get("kind"));
    }

    @Test
    void writeViaAbsolutePathInsideWorkspace() throws Exception {
        Path target = workDir.resolve("abs-write.txt");
        Map<String, Object> out = service.write(target.toAbsolutePath().toString(), "abs", null);
        assertEquals("abs-write.txt", out.get("path"));
        assertEquals("abs", Files.readString(target));
    }

    // ── 写入：hash 冲突 ───────────────────────────────────────────────

    @Test
    void writeWithStaleBaseHashIs409AndLeavesFileUntouched() throws Exception {
        writeText("conflict.txt", "current");
        String stale = sha256Hex("stale".getBytes(StandardCharsets.UTF_8));

        WorkspaceFileService.FileException ex = expectError(409, "hash_mismatch",
                () -> service.write("conflict.txt", "overwrite", stale));

        assertEquals(sha256Hex("current".getBytes(StandardCharsets.UTF_8)), ex.extra().get("hash"));
        assertEquals("current", Files.readString(workDir.resolve("conflict.txt")));
    }

    @Test
    void writeWithBaseHashButMissingFileIs409WithNullHash() throws Exception {
        WorkspaceFileService.FileException ex = expectError(409, "hash_mismatch",
                () -> service.write("gone.txt", "new", "deadbeef"));
        assertNull(ex.extra().get("hash"));
        assertFalse(Files.exists(workDir.resolve("gone.txt")));
    }

    // ── 写入：路径/类型/大小错误 ──────────────────────────────────────

    @Test
    void writeOutsideWorkspaceIs400AndCreatesNothing() throws Exception {
        String outside = outsideDir.resolve("evil.txt").toString();
        expectError(400, "outside_workspace", () -> service.write("../outside/evil.txt", "x", null));
        expectError(400, "outside_workspace", () -> service.write(outside, "x", null));
        expectError(400, "outside_workspace", () -> service.write("a/../../outside/evil.txt", "x", null));
        assertFalse(Files.exists(outsideDir.resolve("evil.txt")));
    }

    @Test
    void writeToDirectoryIs400InvalidPath() throws Exception {
        Files.createDirectories(workDir.resolve("dir"));
        expectError(400, "invalid_path", () -> service.write("dir", "x", null));
        expectError(400, "invalid_path", () -> service.write(null, "x", null));
        expectError(400, "invalid_path", () -> service.write("", "x", null));
        expectError(400, "invalid_path", () -> service.write("bad\u0000name.txt", "x", null));
    }

    @Test
    void writeExistingBinaryFileIs400NotText() throws Exception {
        byte[] original = new byte[]{0x00, 0x01, (byte) 0xFF};
        writeBytes("bin.dat", original);
        expectError(400, "not_text", () -> service.write("bin.dat", "text", null));
        assertEquals(List.of((byte) 0x00, (byte) 0x01, (byte) 0xFF), toList(Files.readAllBytes(workDir.resolve("bin.dat"))));
    }

    @Test
    void writeExistingImageFileIs400NotText() throws Exception {
        byte[] original = new byte[]{(byte) 0x89, 'P', 'N', 'G'};
        writeBytes("pic.png", original);
        expectError(400, "not_text", () -> service.write("pic.png", "text", null));
        expectError(400, "not_text", () -> service.write("new-image.png", "text", null));
        assertFalse(Files.exists(workDir.resolve("new-image.png")));
        assertEquals(List.of((byte) 0x89, (byte) 'P', (byte) 'N', (byte) 'G'),
                toList(Files.readAllBytes(workDir.resolve("pic.png"))));
    }

    @Test
    void writeContentWithNulIs400NotTextAndCreatesNothing() throws Exception {
        expectError(400, "not_text", () -> service.write("nul-write.txt", "a\u0000b", null));
        assertFalse(Files.exists(workDir.resolve("nul-write.txt")));
    }

    @Test
    void writeContentOverLimitIs413AndLeavesExistingFileUntouched() throws Exception {
        writeText("big-write.txt", "small");
        String tooBig = "a".repeat((int) WorkspaceFileService.MAX_TEXT_BYTES + 1);

        WorkspaceFileService.FileException ex = expectError(413, "file_too_large",
                () -> service.write("big-write.txt", tooBig, null));

        assertEquals(WorkspaceFileService.MAX_TEXT_BYTES, ex.extra().get("maxBytes"));
        assertEquals("small", Files.readString(workDir.resolve("big-write.txt")));
        // 新建同样拒绝，且不创建文件
        expectError(413, "file_too_large", () -> service.write("big-new.txt", tooBig, null));
        assertFalse(Files.exists(workDir.resolve("big-new.txt")));
    }

    @Test
    void writeExistingTextOverLimitIs413() throws Exception {
        byte[] big = new byte[(int) WorkspaceFileService.MAX_TEXT_BYTES + 1];
        java.util.Arrays.fill(big, (byte) 'a');
        writeBytes("huge-existing.txt", big);
        expectError(413, "file_too_large", () -> service.write("huge-existing.txt", "small", null));
    }

    @Test
    void writeSymlinkEscapeIs400AndDoesNotTouchOutside() throws Exception {
        Path secret = outsideDir.resolve("secret.txt");
        Files.writeString(secret, "keep");
        Path link = workDir.resolve("escape-write.txt");
        createSymlinkOrSkip(link, secret);

        expectError(400, "outside_workspace", () -> service.write("escape-write.txt", "hacked", null));
        assertEquals("keep", Files.readString(secret));
    }

    @Test
    void writeThroughSymlinkedDirectoryEscapeIs400() throws Exception {
        Path outsideSub = outsideDir.resolve("sub");
        Files.createDirectories(outsideSub);
        Path link = workDir.resolve("linked-dir");
        createSymlinkOrSkip(link, outsideSub);

        expectError(400, "outside_workspace", () -> service.write("linked-dir/new.txt", "x", null));
        assertFalse(Files.exists(outsideSub.resolve("new.txt")));
    }

    @Test
    void writeToAttachmentsDirectoryIs400InvalidPath() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        AttachmentStore.StoredAttachment stored = store.store("text/plain", b64("attached".getBytes(StandardCharsets.UTF_8)), "note.txt");
        String rel = ".mewcode/attachments/" + stored.file();
        expectError(400, "invalid_path", () -> service.write(rel, "edited", null));
        assertEquals("attached", Files.readString(workDir.resolve(rel)));
    }

    @Test
    void writeDoesNotModifySessionRecords() throws Exception {
        Path session = workDir.resolve(".mewcode/sessions/s1.jsonl");
        Files.createDirectories(session.getParent());
        Files.writeString(session, "{\"type\":\"user\"}\n");
        byte[] before = Files.readAllBytes(session);

        service.write("independent.txt", "edit", null);

        assertEquals(List.of((byte) '{', (byte) '"', (byte) 't', (byte) 'y', (byte) 'p', (byte) 'e',
                (byte) '"', (byte) ':', (byte) '"', (byte) 'u', (byte) 's', (byte) 'e', (byte) 'r',
                (byte) '"', (byte) '}', (byte) '\n'), toList(before));
        assertEquals("{\"type\":\"user\"}\n", Files.readString(session));
    }

    // ── 附件读取 ──────────────────────────────────────────────────────

    @Test
    void readAttachmentTextReturnsOriginalNameAndRelativePath() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        byte[] bytes = "attachment body\n".getBytes(StandardCharsets.UTF_8);
        AttachmentStore.StoredAttachment stored = store.store("text/plain", b64(bytes), "note.txt");

        Map<String, Object> out = service.readAttachment(stored.id(), store);

        assertEquals("text", out.get("kind"));
        assertEquals("attachment body\n", out.get("content"));
        assertEquals("note.txt", out.get("name"));
        assertEquals(".mewcode/attachments/" + stored.file(), out.get("path"));
        assertEquals(stored.id(), out.get("attachmentId"));
        assertEquals(bytes.length, out.get("size"));
        assertEquals(sha256Hex(bytes), out.get("hash"));
        assertNotNull(out.get("mtime"));
        assertEquals(false, out.get("truncated"));
    }

    @Test
    void readAttachmentImageReturnsDataUrl() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        byte[] png = new byte[]{(byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x42, 0x43};
        AttachmentStore.StoredAttachment stored = store.store("image/png", b64(png), "shot.png");

        Map<String, Object> out = service.readAttachment(stored.id(), store);

        assertEquals("image", out.get("kind"));
        assertEquals("shot.png", out.get("name"));
        assertEquals("data:image/png;base64," + b64(png), out.get("dataUrl"));
        assertFalse(out.containsKey("content"));
        assertEquals(stored.id(), out.get("attachmentId"));
        assertEquals(".mewcode/attachments/" + stored.file(), out.get("path"));
    }

    @Test
    void readAttachmentBinaryReturnsBinaryKind() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        byte[] bytes = new byte[]{0x00, 0x01, (byte) 0xFF, 0x02};
        AttachmentStore.StoredAttachment stored = store.store("application/octet-stream", b64(bytes), "blob.bin");

        Map<String, Object> out = service.readAttachment(stored.id(), store);

        assertEquals("binary", out.get("kind"));
        assertFalse(out.containsKey("content"));
        assertFalse(out.containsKey("dataUrl"));
        assertEquals("blob.bin", out.get("name"));
        assertEquals(stored.id(), out.get("attachmentId"));
    }

    @Test
    void readAttachmentFallsBackToStoredFileNameWhenNameMissing() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        byte[] bytes = "nameless content".getBytes(StandardCharsets.UTF_8);
        AttachmentStore.StoredAttachment stored = store.store("text/plain", b64(bytes), null);

        Map<String, Object> out = service.readAttachment(stored.id(), store);

        assertEquals("text", out.get("kind"));
        assertEquals(stored.file(), out.get("name"));
    }

    @Test
    void readAttachmentOverTextLimitIs413() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        byte[] big = new byte[(int) WorkspaceFileService.MAX_TEXT_BYTES + 1];
        java.util.Arrays.fill(big, (byte) 'a');
        AttachmentStore.StoredAttachment stored = store.store("text/plain", b64(big), "big.txt");

        WorkspaceFileService.FileException ex = expectError(413, "file_too_large",
                () -> service.readAttachment(stored.id(), store));
        assertEquals(WorkspaceFileService.MAX_TEXT_BYTES, ex.extra().get("maxBytes"));
    }

    @Test
    void readAttachmentUnknownOrMalformedIdIs404() throws Exception {
        AttachmentStore store = new AttachmentStore(workDir);
        expectError(404, "attachment_not_found", () -> service.readAttachment("a".repeat(64), store));
        expectError(404, "attachment_not_found", () -> service.readAttachment("not-an-id", store));
        expectError(404, "attachment_not_found", () -> service.readAttachment("../../etc/passwd", store));
        expectError(404, "attachment_not_found", () -> service.readAttachment("", store));
        expectError(404, "attachment_not_found", () -> service.readAttachment(null, store));
    }

    // ── 小工具 ────────────────────────────────────────────────────────

    private static List<Byte> toList(byte[] bytes) {
        Byte[] boxed = new Byte[bytes.length];
        for (int i = 0; i < bytes.length; i++) boxed[i] = bytes[i];
        return List.of(boxed);
    }
}
