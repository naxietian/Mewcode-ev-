package com.mewcode.session;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 通用文件附件在 {@link AttachmentStore} 层的契约：内容寻址、扩展名选择、sidecar
 * {@code file} 字段、旧 sidecar 兼容、去重、大小/类型错误码、引用解析与物化分流。
 */
class AttachmentStoreFileTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String PNG_B64 = "iVBORw0KGgo=";

    @TempDir
    Path dir;

    private AttachmentStore store() {
        return new AttachmentStore(dir);
    }

    private static String b64(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    private static String sha256(byte[] bytes) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private Path attachmentsDir() {
        return dir.resolve(".mewcode").resolve("attachments");
    }

    // ── 存储 / 查找 / sidecar ────────────────────────────────────────

    @Test
    void storesGenericFileWithNameExtensionAndSidecarFileField() throws Exception {
        AttachmentStore store = store();
        String data = b64("fake pdf bytes");
        AttachmentStore.StoredAttachment stored = store.store("application/pdf", data, "报告.PDF");

        assertEquals(sha256("fake pdf bytes".getBytes(StandardCharsets.UTF_8)), stored.id());
        assertEquals("application/pdf", stored.mediaType());
        assertEquals("fake pdf bytes".length(), stored.size());
        assertEquals("报告.PDF", stored.name());
        String expectedFile = stored.id() + ".pdf";
        assertEquals(expectedFile, stored.file());
        assertTrue(Files.exists(attachmentsDir().resolve(expectedFile)));
        assertTrue(Files.exists(attachmentsDir().resolve(stored.id() + ".json")));
        assertTrue(store.find(stored.id()).isPresent());
        assertEquals(stored, store.find(stored.id()).orElseThrow());

        // sidecar 保存真实 media_type 与 file 字段；toWire 不得泄露 file
        Map<String, Object> sidecar = JSON.readValue(
                Files.readString(attachmentsDir().resolve(stored.id() + ".json")),
                new TypeReference<>() {});
        assertEquals("application/pdf", sidecar.get("media_type"));
        assertEquals(expectedFile, sidecar.get("file"));
        assertEquals("报告.PDF", sidecar.get("name"));

        Map<String, Object> wire = stored.toWire();
        assertEquals(Map.of("id", stored.id(), "media_type", "application/pdf",
                "size", (long) "fake pdf bytes".length(), "name", "报告.PDF"), wire);
        assertFalse(wire.containsKey("file"), "wire shape stays {id, media_type, size, name?}");

        // load 返回原始字节
        AttachmentStore.LoadedAttachment loaded = store.load(stored.id()).orElseThrow();
        assertEquals("fake pdf bytes", new String(loaded.bytes(), StandardCharsets.UTF_8));
        assertEquals(expectedFile, loaded.meta().file());
    }

    @Test
    void extensionComesFromNameThenMimeThenBin() throws Exception {
        AttachmentStore store = store();
        assertEquals("txt", ext(store.store("application/octet-stream", b64("aaaa"), "notes.TXT")));
        assertEquals("md", ext(store.store("text/markdown", b64("bbbb"), "readme")));
        assertEquals("pdf", ext(store.store("application/pdf", b64("cccc"), null)));
        assertEquals("txt", ext(store.store("text/plain", b64("dddd"), null)));
        assertEquals("docx", ext(store.store(
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                b64("eeee"), null)));
        assertEquals("zip", ext(store.store("application/zip", b64("ffff"), null)));
        assertEquals("bin", ext(store.store("application/octet-stream", b64("gggg"), null)));
        // 后缀里含非法字符/过长时不采用，回退 MIME 映射
        assertEquals("txt", ext(store.store("text/plain", b64("hhhh"), "no-good.ext!!!!")));
        assertEquals("bin", ext(store.store("weird/type", b64("iiii"), "file.with-too-long-extension")));
    }

    private static String ext(AttachmentStore.StoredAttachment stored) {
        return stored.file().substring(stored.id().length() + 1);
    }

    @Test
    void jsonDataFileCannotCollideWithSidecar() throws Exception {
        AttachmentStore store = store();
        AttachmentStore.StoredAttachment stored = store.store("application/json", b64("{\"a\":1}"), "data.json");
        assertEquals("application/json", stored.mediaType());
        assertEquals(stored.id() + ".bin", stored.file(), "json data must fall back to bin");
        assertTrue(Files.exists(attachmentsDir().resolve(stored.id() + ".json")));
        assertTrue(store.load(stored.id()).isPresent());
    }

    @Test
    void invalidOrMissingMediaTypeNormalizesToOctetStream() throws Exception {
        AttachmentStore store = store();
        AttachmentStore.StoredAttachment missing = store.store(null, b64("no type"), "blob.bin");
        assertEquals(FileAttachment.TYPE_OCTET_STREAM, missing.mediaType());
        assertEquals("blob.bin", missing.name());
        assertEquals("bin", ext(missing));

        AttachmentStore.StoredAttachment malformed = store.store("not a media type", b64("bad type"), null);
        assertEquals(FileAttachment.TYPE_OCTET_STREAM, malformed.mediaType());

        AttachmentStore.StoredAttachment emptyType = store.store("", b64("empty type"), null);
        assertEquals(FileAttachment.TYPE_OCTET_STREAM, emptyType.mediaType());
    }

    @Test
    void dedupeKeepsFirstSidecarAndFileName() throws Exception {
        AttachmentStore store = store();
        String data = b64("same bytes");
        AttachmentStore.StoredAttachment first = store.store("text/plain", data, "first.txt");
        AttachmentStore.StoredAttachment second = store.store("application/pdf", data, "second.pdf");

        assertEquals(first.id(), second.id());
        assertEquals("text/plain", second.mediaType(), "first sidecar media type wins");
        assertEquals(first.id() + ".txt", second.file(), "first file name wins");
        assertEquals("first.txt", second.name(), "first name wins");
        assertFalse(Files.exists(attachmentsDir().resolve(first.id() + ".pdf")));
        assertEquals("text/plain", store.find(first.id()).orElseThrow().mediaType());
    }

    @Test
    void dedupeBackfillsMissingNameOnExistingSidecar() throws Exception {
        AttachmentStore store = store();
        String data = b64("nameless");
        AttachmentStore.StoredAttachment first = store.store("text/plain", data, null);
        assertEquals(null, first.name());
        AttachmentStore.StoredAttachment second = store.store("text/plain", data, "later.txt");
        assertEquals(first.id(), second.id());
        assertEquals("later.txt", second.name());
        assertEquals("later.txt", store.find(first.id()).orElseThrow().name());
    }

    // ── 错误码 ───────────────────────────────────────────────────────

    @Test
    void invalidBase64AndEmptyBytesAreInvalidAttachment() throws Exception {
        AttachmentStore store = store();
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("text/plain", "!!!not-base64!!!", "a.txt")).code());
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("application/pdf", "", "a.pdf")).code());
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("application/pdf", null, "a.pdf")).code());
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("text/plain", "====", "a.txt")).code());
    }

    @Test
    void imageRulesAreUnchanged() throws Exception {
        AttachmentStore store = store();
        assertEquals("invalid_image",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("image/png", "!!!", "x.png")).code());
        assertEquals("invalid_image",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("image/png", "", "x.png")).code());
        byte[] tooBig = new byte[(int) ImageBlock.MAX_BYTES + 1];
        tooBig[0] = 1;
        assertEquals("image_too_large",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> store.store("image/png", Base64.getEncoder().encodeToString(tooBig), "x.png")).code());

        AttachmentStore.StoredAttachment png = store.store("image/png", PNG_B64, "x.png");
        assertEquals(png.id() + ".png", png.file());
    }

    @Test
    void fileOverTwentyMebibytesIsAttachmentTooLarge() throws Exception {
        AttachmentStore store = store();
        byte[] tooBig = new byte[20 * 1024 * 1024 + 1];
        tooBig[0] = 1;
        String data = Base64.getEncoder().encodeToString(tooBig);
        AttachmentStore.AttachmentException e = assertThrows(AttachmentStore.AttachmentException.class,
                () -> store.store("application/octet-stream", data, "big.bin"));
        assertEquals("attachment_too_large", e.code());

        // 边界内允许（5 MiB + 1：图片会拒绝，通用文件接受）
        byte[] medium = new byte[5 * 1024 * 1024 + 1];
        medium[0] = 1;
        AttachmentStore.StoredAttachment ok = store.store(
                "application/octet-stream", Base64.getEncoder().encodeToString(medium), "mid.bin");
        assertEquals(5 * 1024 * 1024 + 1L, ok.size());
        assertEquals("mid.bin", ok.name());
    }

    // ── 旧 sidecar / 不安全 file 字段兼容 ─────────────────────────────

    @Test
    void oldSidecarWithoutFileFieldFallsBackToDirectoryScan() throws Exception {
        byte[] bytes = "legacy content".getBytes(StandardCharsets.UTF_8);
        String id = sha256(bytes);
        Files.createDirectories(attachmentsDir());
        Files.write(attachmentsDir().resolve(id + ".txt"), bytes);
        Files.writeString(attachmentsDir().resolve(id + ".json"),
                "{\"id\":\"" + id + "\",\"media_type\":\"text/plain\",\"size\":" + bytes.length
                        + ",\"name\":\"legacy.txt\"}");

        AttachmentStore store = store();
        AttachmentStore.StoredAttachment found = store.find(id).orElseThrow();
        assertEquals(id + ".txt", found.file());
        assertEquals("text/plain", found.mediaType());
        assertEquals("legacy.txt", found.name());
        assertEquals(bytes.length, found.size());
        assertTrue(store.load(id).isPresent());
    }

    @Test
    void oldImageRecordWithoutSidecarStillLoadsByFixedExtensionFallback() throws Exception {
        byte[] bytes = Base64.getDecoder().decode(PNG_B64);
        String id = sha256(bytes);
        Files.createDirectories(attachmentsDir());
        Files.write(attachmentsDir().resolve(id + ".png"), bytes);

        AttachmentStore store = store();
        AttachmentStore.StoredAttachment found = store.find(id).orElseThrow();
        assertEquals(id + ".png", found.file());
        assertEquals("image/png", found.mediaType());
        assertTrue(store.loadImage(id).isPresent());
    }

    @Test
    void unsafeSidecarFileFieldIsIgnoredAndSafeScanWins() throws Exception {
        byte[] bytes = "safe bytes".getBytes(StandardCharsets.UTF_8);
        String id = sha256(bytes);
        Files.createDirectories(attachmentsDir());
        Files.write(attachmentsDir().resolve(id + ".txt"), bytes);
        // 恶意/损坏的 sidecar 指向目录外文件：必须被拒绝并回退到目录内 <id>.*
        Files.writeString(attachmentsDir().resolve(id + ".json"),
                "{\"id\":\"" + id + "\",\"media_type\":\"text/plain\",\"size\":" + bytes.length
                        + ",\"file\":\"../evil.txt\"}");
        Files.writeString(dir.resolve("evil.txt"), "evil");

        AttachmentStore store = store();
        AttachmentStore.StoredAttachment found = store.find(id).orElseThrow();
        assertEquals(id + ".txt", found.file());
        assertEquals("safe bytes", new String(store.load(id).orElseThrow().bytes(), StandardCharsets.UTF_8));

        assertFalse(AttachmentStore.isSafeAttachmentFileName(id, "../" + id + ".txt"));
        assertFalse(AttachmentStore.isSafeAttachmentFileName(id, id + ".json"));
        assertFalse(AttachmentStore.isSafeAttachmentFileName(id, "other.txt"));
        assertTrue(AttachmentStore.isSafeAttachmentFileName(id, id + ".txt"));
    }

    @Test
    void findAndLoadRejectUnsafeIdsAndTraversal() throws Exception {
        AttachmentStore store = store();
        assertTrue(store.find("../../etc/passwd").isEmpty());
        assertTrue(store.find("A".repeat(64)).isEmpty());
        assertTrue(store.load("..\\..\\secret").isEmpty());
        assertFalse(AttachmentStore.isSafeId("../x"));
    }

    // ── 引用解析 ─────────────────────────────────────────────────────

    @Test
    void parseRequestRefsAllowsUpToTwelveAndRejectsMalformedShapes() throws Exception {
        List<Map<String, Object>> twelve = new ArrayList<>();
        for (int i = 0; i < 12; i++) {
            twelve.add(Map.of("id", String.format("%064x", i + 1), "name", "f" + i + ".txt"));
        }
        List<SessionManager.AttachmentRef> refs = AttachmentStore.parseRequestRefs(twelve);
        assertEquals(12, refs.size());
        assertEquals("f0.txt", refs.get(0).name());
        assertEquals("", refs.get(0).mediaType());

        List<Map<String, Object>> thirteen = new ArrayList<>(twelve);
        thirteen.add(Map.of("id", String.format("%064x", 13)));
        AttachmentStore.AttachmentException tooMany = assertThrows(AttachmentStore.AttachmentException.class,
                () -> AttachmentStore.parseRequestRefs(thirteen));
        assertEquals("too_many_attachments", tooMany.code());

        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> AttachmentStore.parseRequestRefs("not-a-list")).code());
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> AttachmentStore.parseRequestRefs(List.of(Map.of("name", "x.txt")))).code());
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> AttachmentStore.parseRequestRefs(List.of("nope"))).code());
        assertEquals("invalid_attachment",
                assertThrows(AttachmentStore.AttachmentException.class,
                        () -> AttachmentStore.parseRequestRefs(List.of(Map.of("id", "abc", "name", 5)))).code());
        // null / 缺失 → 空列表
        assertTrue(AttachmentStore.parseRequestRefs(null).isEmpty());
    }

    // ── 物化分流 ─────────────────────────────────────────────────────

    @Test
    void materializeSplitsImagesAndFilesAndSkipsMissingRefs() throws Exception {
        AttachmentStore store = store();
        AttachmentStore.StoredAttachment png = store.store("image/png", PNG_B64, "pic.png");
        AttachmentStore.StoredAttachment alpha = store.store("text/plain", b64("alpha"), "a.txt");
        AttachmentStore.StoredAttachment beta = store.store("application/pdf", b64("beta"), "b.pdf");
        String missingId = "0".repeat(64);

        List<SessionManager.AttachmentRef> refs = List.of(
                new SessionManager.AttachmentRef(alpha.id(), "text/plain", alpha.size(), "原名.txt"),
                new SessionManager.AttachmentRef(png.id(), "image/png", png.size(), "pic.png"),
                new SessionManager.AttachmentRef(missingId, "text/plain", 1, "gone.txt"),
                new SessionManager.AttachmentRef(beta.id(), null, 0, ""));

        AttachmentStore.Materialized m = store.materialize(refs);
        assertEquals(1, m.missing());
        assertEquals(1, m.images().size());
        assertEquals(new ImageBlock("image/png", PNG_B64), m.images().get(0));

        assertEquals(2, m.files().size());
        FileAttachment a = m.files().get(0);
        assertEquals(alpha.id(), a.id());
        assertEquals("原名.txt", a.name(), "ref name overrides sidecar name");
        assertEquals("text/plain", a.mediaType());
        assertEquals(5, a.size());
        Path expectedAlpha = attachmentsDir().resolve(alpha.file()).toAbsolutePath().normalize();
        assertEquals(expectedAlpha.toString(), a.path());
        assertTrue(Path.of(a.path()).isAbsolute());

        FileAttachment b = m.files().get(1);
        assertEquals(beta.id(), b.id());
        assertEquals("b.pdf", b.name(), "missing ref name falls back to sidecar name");
        assertEquals("application/pdf", b.mediaType());
        assertTrue(b.path().endsWith(beta.id() + ".pdf"));
    }
}
