package com.mewcode.session;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 通用文件附件在 {@link SessionManager} 层的持久化/回放/重建/压缩边界行为：
 * JSONL 只存引用、图片与文件分流物化、旧格式兼容、标题回退。
 */
class SessionManagerFileAttachmentTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String PNG_B64 = "iVBORw0KGgo=";
    private static final String WEBP_B64 = "UklGRg==";
    private static final ImageBlock INLINE_PNG = new ImageBlock("image/png", PNG_B64);

    @TempDir
    Path dir;

    private String workDir() {
        return dir.toString();
    }

    private Path jsonlPath(String sid) {
        return dir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    private static String b64(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> readRecords(String sid) throws Exception {
        List<Map<String, Object>> out = new ArrayList<>();
        for (String line : Files.readAllLines(jsonlPath(sid))) {
            if (!line.isBlank()) out.add(JSON.readValue(line, new TypeReference<>() {}));
        }
        return out;
    }

    private AttachmentStore store() {
        return new AttachmentStore(dir);
    }

    /** 上传一张图片附件 + 一个文本文件 + 一个 PDF，返回 store 与元数据。 */
    private AttachmentStore.StoredAttachment[] seed(AttachmentStore store) throws Exception {
        AttachmentStore.StoredAttachment png = store.store("image/png", WEBP_B64, "pic.webp");
        AttachmentStore.StoredAttachment txt = store.store("text/plain", b64("hello file"), "笔记.txt");
        AttachmentStore.StoredAttachment pdf = store.store("application/pdf", b64("pdf bytes"), "报告.pdf");
        return new AttachmentStore.StoredAttachment[]{png, txt, pdf};
    }

    // ── 落盘格式：只写引用 ───────────────────────────────────────────

    @Test
    void saveMixedMessageWritesOnlyRefsNeverInlineAttachmentBytes() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        AttachmentStore.StoredAttachment png = seeded[0];
        AttachmentStore.StoredAttachment txt = seeded[1];

        String sid = SessionManager.newId();
        List<SessionManager.AttachmentRef> refs = List.of(
                new SessionManager.AttachmentRef(png.id(), "image/png", png.size(), "pic.webp"),
                new SessionManager.AttachmentRef(txt.id(), "text/plain", txt.size(), "笔记.txt"));
        SessionManager.saveMessage(workDir(), sid, "user", "看附件", List.of(INLINE_PNG), refs);

        String raw = Files.readString(jsonlPath(sid));
        assertFalse(raw.contains(b64("hello file")), "file bytes must not be inlined: " + raw);
        assertFalse(raw.contains(WEBP_B64), "attachment image bytes must not be inlined: " + raw);
        assertTrue(raw.contains("\"attachments\""), raw);
        assertTrue(raw.contains("笔记.txt"));

        List<Map<String, Object>> records = readRecords(sid);
        assertEquals(1, records.size());
        // images 只含内联图片（1 张）；图片类附件仅以引用形式出现在 attachments
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> images = (List<Map<String, Object>>) records.get(0).get("images");
        assertNotNull(images);
        assertEquals(1, images.size());
        assertEquals(PNG_B64, images.get(0).get("data"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> attachments = (List<Map<String, Object>>) records.get(0).get("attachments");
        assertNotNull(attachments);
        assertEquals(2, attachments.size());
        assertEquals(png.id(), attachments.get(0).get("id"));
        assertEquals("image/png", attachments.get(0).get("media_type"));
        assertEquals("笔记.txt", attachments.get(1).get("name"));
        assertEquals("text/plain", attachments.get(1).get("media_type"));
        assertEquals((long) txt.size(), ((Number) attachments.get(1).get("size")).longValue());

        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(1, loaded.size());
        assertEquals("看附件", loaded.get(0).content());
        assertEquals(1, loaded.get(0).images().size());
        assertEquals(2, loaded.get(0).attachments().size());
        assertEquals("image/png", loaded.get(0).attachments().get(0).mediaType());
        assertEquals("笔记.txt", loaded.get(0).attachments().get(1).name());
    }

    @Test
    void fileOnlyMessageOmitsImagesKeyAndFallsBackToFileTitle() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String sid = SessionManager.newId();
        List<SessionManager.AttachmentRef> refs = List.of(
                new SessionManager.AttachmentRef(seeded[1].id(), "text/plain", seeded[1].size(), "笔记.txt"),
                new SessionManager.AttachmentRef(seeded[2].id(), "application/pdf", seeded[2].size(), "报告.pdf"));
        SessionManager.saveMessage(workDir(), sid, "user", "", List.of(), refs);
        SessionManager.saveMessage(workDir(), sid, "assistant", "收到");

        String raw = Files.readString(jsonlPath(sid));
        assertFalse(raw.contains("\"images\""), "file-only message must not write images: " + raw);
        assertTrue(raw.contains("\"attachments\""));

        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertTrue(loaded.get(0).images().isEmpty());
        assertEquals(2, loaded.get(0).attachments().size());

        SessionManager.SessionInfo info = SessionManager.listSessions(workDir()).stream()
                .filter(s -> s.id().equals(sid)).findFirst().orElseThrow();
        assertEquals("文件消息", info.title());
        assertEquals("", info.firstMessage());
    }

    @Test
    void textMessageWithFileKeepsNormalTitle() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "帮我读一下", List.of(),
                List.of(new SessionManager.AttachmentRef(seeded[2].id(), "application/pdf",
                        seeded[2].size(), "报告.pdf")));
        SessionManager.SessionInfo info = SessionManager.listSessions(workDir()).stream()
                .filter(s -> s.id().equals(sid)).findFirst().orElseThrow();
        assertEquals("帮我读一下", info.title());
    }

    // ── 重建：图片与文件分流 ─────────────────────────────────────────

    @Test
    void rebuildConversationRestoresImagesAndFilesSeparately() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String sid = SessionManager.newId();
        List<SessionManager.AttachmentRef> refs = List.of(
                new SessionManager.AttachmentRef(seeded[1].id(), "text/plain", seeded[1].size(), "笔记.txt"),
                new SessionManager.AttachmentRef(seeded[0].id(), "image/png", seeded[0].size(), "pic.webp"),
                new SessionManager.AttachmentRef(seeded[2].id(), "application/pdf", seeded[2].size(), "报告.pdf"));
        SessionManager.saveMessage(workDir(), sid, "user", "看图也看文件", List.of(INLINE_PNG), refs);
        SessionManager.saveMessage(workDir(), sid, "assistant", "好的");

        ConversationManager conv = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir(), sid), workDir());
        List<Message> msgs = conv.getMessages();
        assertEquals(2, msgs.size());

        Message user = msgs.get(0);
        assertEquals("看图也看文件", user.getContent());
        // 内联图片在前，图片类附件物化在后
        assertEquals(List.of(INLINE_PNG, new ImageBlock("image/png", WEBP_B64)), user.getImages());
        // 文件引用按顺序物化为 FileAttachment，不含图片
        assertEquals(2, user.getFiles().size());
        FileAttachment txt = user.getFiles().get(0);
        assertEquals(seeded[1].id(), txt.id());
        assertEquals("笔记.txt", txt.name());
        assertEquals("text/plain", txt.mediaType());
        assertEquals("hello file".length(), txt.size());
        Path expectedTxt = dir.resolve(".mewcode").resolve("attachments")
                .resolve(seeded[1].id() + ".txt").toAbsolutePath().normalize();
        assertEquals(expectedTxt.toString(), txt.path());
        assertEquals("报告.pdf", user.getFiles().get(1).name());
        assertEquals("application/pdf", user.getFiles().get(1).mediaType());
        // 引用形态在内存消息上保留，供再次落盘不内联
        assertEquals(3, user.getAttachments().size());

        // 模型输入包含文件块；UI 内容仍保持原文
        assertTrue(user.modelContent().startsWith("看图也看文件\n\n[用户附加的文件"));
        assertTrue(user.modelContent().contains(txt.path()));
        assertEquals("看图也看文件", user.getContent());
        // assistant 无附件
        assertTrue(msgs.get(1).getFiles() == null || msgs.get(1).getFiles().isEmpty());
    }

    @Test
    void toConversationMessageBackfillsImagesAndFiles() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String sid = SessionManager.newId();
        List<SessionManager.AttachmentRef> refs = List.of(
                new SessionManager.AttachmentRef(seeded[0].id(), "image/png", seeded[0].size(), "pic.webp"),
                new SessionManager.AttachmentRef(seeded[1].id(), "text/plain", seeded[1].size(), "笔记.txt"));
        SessionManager.saveMessage(workDir(), sid, "user", "x", List.of(INLINE_PNG), refs);
        SessionManager.SessionMessage record = SessionManager.loadSession(workDir(), sid).get(0);

        Message msg = SessionManager.toConversationMessage(record, store);
        assertEquals(2, msg.getImages().size());
        assertEquals(WEBP_B64, msg.getImages().get(1).data());
        assertEquals(1, msg.getFiles().size());
        assertEquals("笔记.txt", msg.getFiles().get(0).name());
        assertEquals(2, msg.getAttachments().size());
    }

    @Test
    void materializedImagesAndFilesSplitByMediaTypeAndSkipMissing() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String missingId = "0".repeat(64);
        SessionManager.SessionMessage msg = new SessionManager.SessionMessage(
                "user", null, "x", 1L, List.of(), List.of(), null, null, List.of(), List.of(),
                List.of(
                        new SessionManager.AttachmentRef(seeded[0].id(), "image/png", seeded[0].size(), "pic.webp"),
                        new SessionManager.AttachmentRef(seeded[1].id(), "text/plain", seeded[1].size(), "笔记.txt"),
                        new SessionManager.AttachmentRef(missingId, "text/plain", 1, "gone.txt"),
                        new SessionManager.AttachmentRef(seeded[2].id(), "application/pdf", seeded[2].size(), "报告.pdf")));

        assertEquals(List.of(new ImageBlock("image/png", WEBP_B64)),
                SessionManager.materializedImages(msg, store));
        List<FileAttachment> files = SessionManager.materializedFiles(msg, store);
        assertEquals(2, files.size());
        assertEquals("笔记.txt", files.get(0).name());
        assertEquals("报告.pdf", files.get(1).name());

        // 纯文本旧记录：无附件引用时不触碰磁盘
        SessionManager.SessionMessage plain = new SessionManager.SessionMessage(
                "user", null, "hi", 1L, List.of(), List.of());
        assertTrue(SessionManager.materializedImages(plain, store).isEmpty());
        assertTrue(SessionManager.materializedFiles(plain, store).isEmpty());
    }

    @Test
    void missingAttachmentBytesAreSkippedWithoutBreakingRebuild() throws Exception {
        String missingId = "f".repeat(64);
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "带缺失附件", List.of(INLINE_PNG),
                List.of(new SessionManager.AttachmentRef(missingId, "application/pdf", 10, "gone.pdf")));
        ConversationManager conv = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir(), sid), workDir());
        Message user = conv.getMessages().get(0);
        assertEquals(List.of(INLINE_PNG), user.getImages());
        assertTrue(user.getFiles() == null || user.getFiles().isEmpty());
        assertEquals("带缺失附件", user.modelContent(), "no file block when nothing materialized");
        // 引用形态仍在，再次落盘不丢引用
        assertEquals(1, user.getAttachments().size());
    }

    // ── saveConversationMessage / 压缩边界 ───────────────────────────

    @Test
    void saveConversationMessagePersistsAttachmentRefsAndFilesMaterializeOnRebuild() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String sid = SessionManager.newId();
        Message user = new Message("user", "发文件");
        user.setImages(List.of(INLINE_PNG));
        user.setFiles(List.of(new FileAttachment(seeded[1].id(), "笔记.txt", "text/plain",
                seeded[1].size(), dir.resolve("x").toString())));
        user.setAttachments(List.of(
                new SessionManager.AttachmentRef(seeded[0].id(), "image/png", seeded[0].size(), "pic.webp"),
                new SessionManager.AttachmentRef(seeded[1].id(), "text/plain", seeded[1].size(), "笔记.txt")));
        SessionManager.saveConversationMessage(workDir(), sid, user);

        String raw = Files.readString(jsonlPath(sid));
        assertFalse(raw.contains(b64("hello file")), "file bytes must not be inlined");
        assertFalse(raw.contains(WEBP_B64), "attachment image bytes must not be inlined");
        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(1, loaded.get(0).images().size(), "only the inline image is in images");
        assertEquals(2, loaded.get(0).attachments().size());

        ConversationManager conv = SessionManager.rebuildConversation(loaded, workDir());
        Message restored = conv.getMessages().get(0);
        assertEquals(2, restored.getImages().size());
        assertEquals(1, restored.getFiles().size());
        assertEquals("笔记.txt", restored.getFiles().get(0).name());
        assertEquals(2, restored.getAttachments().size());
    }

    @Test
    void compactBoundaryPreservesFileAttachmentRefsOnResume() throws Exception {
        AttachmentStore store = store();
        var seeded = seed(store);
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "旧问题");
        SessionManager.saveMessage(workDir(), sid, "assistant", "旧回答");

        Message fileMsg = new Message("user", "看这个 PDF");
        fileMsg.setAttachments(List.of(
                new SessionManager.AttachmentRef(seeded[2].id(), "application/pdf", seeded[2].size(), "报告.pdf"),
                new SessionManager.AttachmentRef(seeded[0].id(), "image/png", seeded[0].size(), "pic.webp")));
        List<SessionManager.KeepMessage> keep = List.of(
                new SessionManager.KeepMessage("assistant", "看到了", List.of(), List.of(), List.of(),
                        List.of(), List.of()),
                SessionManager.toKeepMessage(fileMsg));
        SessionManager.saveCompactBoundary(workDir(), sid, "摘要", keep);

        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        SessionManager.BoundaryScan scan = SessionManager.findLastCompactBoundary(loaded);
        assertTrue(scan.found());
        assertEquals(2, scan.boundary().keep().get(1).attachments().size());

        ConversationManager conv = SessionManager.rebuildConversation(loaded, workDir());
        List<Message> msgs = conv.getMessages();
        assertEquals(3, msgs.size());
        Message restored = msgs.get(2);
        assertEquals("看这个 PDF", restored.getContent());
        assertEquals(1, restored.getFiles().size());
        assertEquals("报告.pdf", restored.getFiles().get(0).name());
        assertEquals(1, restored.getImages().size());
        assertEquals(WEBP_B64, restored.getImages().get(0).data());
        assertTrue(restored.modelContent().contains("报告.pdf"));
        assertEquals(2, restored.getAttachments().size());
    }

    @Test
    void toKeepMessageCarriesFileAndImageAttachmentRefs() {
        Message user = new Message("user", "x");
        user.setFiles(List.of(new FileAttachment("a".repeat(64), "a.pdf", "application/pdf", 10, "/tmp/a.pdf")));
        SessionManager.KeepMessage keep = SessionManager.toKeepMessage(user);
        assertEquals(1, keep.attachments().size());
        assertEquals("a.pdf", keep.attachments().get(0).name());
        assertEquals("application/pdf", keep.attachments().get(0).mediaType());
        assertTrue(keep.images().isEmpty());

        Message plain = new Message("user", "plain");
        assertTrue(SessionManager.toKeepMessage(plain).attachments().isEmpty());
    }

    @Test
    void oldJsonlWithoutAttachmentsLoadsAsEmptyList() throws Exception {
        String sid = SessionManager.newId();
        Path file = jsonlPath(sid);
        Files.createDirectories(file.getParent());
        Files.writeString(file, """
                {"role":"user","content":"old question","ts":1}
                {"role":"assistant","content":"old answer","ts":2}
                """);
        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(2, loaded.size());
        assertTrue(loaded.get(0).attachments().isEmpty());
        assertTrue(loaded.get(1).attachments().isEmpty());
        ConversationManager conv = SessionManager.rebuildConversation(loaded, workDir());
        assertNull(conv.getMessages().get(0).getFiles());
    }
}
