package com.mewcode.session;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 图片落盘/读取/重建/压缩边界保留/会话标题回退（{@link SessionManager} 层）。
 */
class SessionManagerImageTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String PNG = "iVBORw0KGgo=";
    private static final String WEBP = "UklGRg==";
    private static final ImageBlock IMG1 = new ImageBlock("image/png", PNG);
    private static final ImageBlock IMG2 = new ImageBlock("image/webp", WEBP);

    @TempDir
    Path dir;

    private String workDir() {
        return dir.toString();
    }

    private Path jsonlPath(String sid) {
        return dir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> readRecords(String sid) throws Exception {
        List<Map<String, Object>> out = new ArrayList<>();
        for (String line : Files.readAllLines(jsonlPath(sid))) {
            if (!line.isBlank()) out.add(JSON.readValue(line, new TypeReference<>() {}));
        }
        return out;
    }

    // ── 落盘格式 ─────────────────────────────────────────────────────

    @Test
    void saveAndLoadUserImagesRoundtrip() throws Exception {
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "", List.of(IMG1, IMG2));

        // JSONL 线格式：images 为 {media_type, data} 数组
        List<Map<String, Object>> records = readRecords(sid);
        assertEquals(1, records.size());
        assertEquals("user", records.get(0).get("role"));
        assertEquals("", records.get(0).get("content"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> images = (List<Map<String, Object>>) records.get(0).get("images");
        assertNotNull(images, "user record must carry images");
        assertEquals(2, images.size());
        assertEquals("image/png", images.get(0).get("media_type"));
        assertEquals(PNG, images.get(0).get("data"));
        assertEquals("image/webp", images.get(1).get("media_type"));
        assertEquals(WEBP, images.get(1).get("data"));

        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(1, loaded.size());
        assertEquals("", loaded.get(0).content());
        assertEquals(2, loaded.get(0).images().size());
        assertEquals(new SessionManager.ImageRecord("image/png", PNG), loaded.get(0).images().get(0));
    }

    @Test
    void textOnlyAndAssistantRecordsOmitImagesKey() throws Exception {
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "hello");
        // 旧 4 参 saveMessage 委托仍不写 images
        SessionManager.saveMessage(workDir(), sid, "assistant", "hi", List.of(IMG1));

        String raw = Files.readString(jsonlPath(sid));
        assertFalse(raw.contains("\"images\""), "empty/non-user images must be omitted: " + raw);
        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(2, loaded.size());
        assertTrue(loaded.get(0).images().isEmpty());
        assertTrue(loaded.get(1).images().isEmpty());
    }

    @Test
    void oldJsonlWithoutImagesLoadsAsEmptyList() throws Exception {
        String sid = SessionManager.newId();
        Path file = jsonlPath(sid);
        Files.createDirectories(file.getParent());
        Files.writeString(file, """
                {"role":"user","content":"old question","ts":1}
                {"role":"assistant","content":"old answer","ts":2}
                """);

        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(2, loaded.size());
        assertTrue(loaded.get(0).images().isEmpty(), "missing images field must load as empty");
        assertTrue(loaded.get(1).images().isEmpty());
        // 旧格式（无 images 字段）也能反序列化到 KeepMessage 的兼容构造路径
        com.fasterxml.jackson.databind.ObjectMapper m = new com.fasterxml.jackson.databind.ObjectMapper();
        SessionManager.KeepMessage keep = m.readValue(
                "{\"role\":\"user\",\"content\":\"x\"}", SessionManager.KeepMessage.class);
        assertTrue(keep.images().isEmpty());
    }

    @Test
    void saveConversationMessagePersistsOnlyUserImages() throws Exception {
        String sid = SessionManager.newId();
        Message user = new Message("user", "看图");
        user.setImages(List.of(IMG1));
        SessionManager.saveConversationMessage(workDir(), sid, user);
        Message assistant = new Message("assistant", "看到了");
        assistant.setImages(List.of(IMG2)); // 非 user，即使设置也不落盘
        SessionManager.saveConversationMessage(workDir(), sid, assistant);

        List<Map<String, Object>> records = readRecords(sid);
        assertNotNull(records.get(0).get("images"));
        assertFalse(records.get(1).containsKey("images"));
        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        assertEquals(1, loaded.get(0).images().size());
        assertTrue(loaded.get(1).images().isEmpty());
    }

    // ── 重建历史 ─────────────────────────────────────────────────────

    @Test
    void rebuildConversationRestoresImagesAcrossMultipleTurns() {
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "第一张图", List.of(IMG1));
        SessionManager.saveMessage(workDir(), sid, "assistant", "好的");
        SessionManager.saveMessage(workDir(), sid, "user", "", List.of(IMG1, IMG2));
        SessionManager.saveMessage(workDir(), sid, "assistant", "两张都看到了");

        ConversationManager conv = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir(), sid));
        List<Message> msgs = conv.getMessages();
        assertEquals(4, msgs.size());
        assertEquals("user", msgs.get(0).getRole());
        assertEquals("第一张图", msgs.get(0).getContent());
        assertEquals(List.of(IMG1), msgs.get(0).getImages());
        assertEquals("assistant", msgs.get(1).getRole());
        assertTrue(msgs.get(1).getImages() == null || msgs.get(1).getImages().isEmpty());
        assertEquals("user", msgs.get(2).getRole());
        assertEquals("", msgs.get(2).getContent());
        assertEquals(List.of(IMG1, IMG2), msgs.get(2).getImages());
        assertEquals("assistant", msgs.get(3).getRole());
    }

    @Test
    void rebuildOldSessionWithoutImagesStillWorks() {
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "hi");
        SessionManager.saveMessage(workDir(), sid, "assistant", "hello");
        ConversationManager conv = SessionManager.rebuildConversation(
                SessionManager.loadSession(workDir(), sid));
        assertEquals(2, conv.size());
        assertTrue(conv.getMessages().get(0).getImages() == null
                || conv.getMessages().get(0).getImages().isEmpty());
    }

    // ── 压缩边界保留 ─────────────────────────────────────────────────

    @Test
    void toKeepMessageCarriesImages() {
        Message user = new Message("user", "图");
        user.setImages(List.of(IMG1, IMG2));
        SessionManager.KeepMessage keep = SessionManager.toKeepMessage(user);
        assertEquals(2, keep.images().size());
        assertEquals("image/png", keep.images().get(0).mediaType());
        assertEquals(PNG, keep.images().get(0).data());

        Message assistant = new Message("assistant", "回答");
        assistant.setImages(List.of(IMG1));
        assertTrue(SessionManager.toKeepMessage(assistant).images().isEmpty(),
                "only user images are kept");
    }

    @Test
    void compactBoundaryPreservesImagesOnResume() throws Exception {
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "old question");
        SessionManager.saveMessage(workDir(), sid, "assistant", "old answer");

        // 压缩边界：摘要 + 保留的尾巴中，一条仅图片 user、一条图文 user
        List<SessionManager.KeepMessage> keep = List.of(
                new SessionManager.KeepMessage("user", "", List.of(), List.of(), List.of(),
                        List.of(new SessionManager.ImageRecord("image/png", PNG))),
                new SessionManager.KeepMessage("assistant", "看到了", List.of(), List.of(), List.of(),
                        List.of()),
                new SessionManager.KeepMessage("user", "第二张", List.of(), List.of(), List.of(),
                        List.of(new SessionManager.ImageRecord("image/webp", WEBP))));
        SessionManager.saveCompactBoundary(workDir(), sid, "早期对话摘要", keep);

        List<SessionManager.SessionMessage> loaded = SessionManager.loadSession(workDir(), sid);
        SessionManager.BoundaryScan scan = SessionManager.findLastCompactBoundary(loaded);
        assertTrue(scan.found());
        assertEquals(3, scan.boundary().keep().size());
        assertEquals(1, scan.boundary().keep().get(0).images().size());
        assertEquals("image/png", scan.boundary().keep().get(0).images().get(0).mediaType());

        ConversationManager conv = SessionManager.rebuildConversation(loaded);
        List<Message> msgs = conv.getMessages();
        assertEquals(4, msgs.size());
        assertTrue(msgs.get(0).getContent().contains("早期对话摘要"));
        assertEquals("user", msgs.get(1).getRole());
        assertEquals("", msgs.get(1).getContent());
        assertEquals(List.of(IMG1), msgs.get(1).getImages());
        assertEquals("assistant", msgs.get(2).getRole());
        assertEquals("第二张", msgs.get(3).getContent());
        assertEquals(List.of(IMG2), msgs.get(3).getImages());
    }

    // ── 会话标题回退 ─────────────────────────────────────────────────

    @Test
    void imageOnlyFirstMessageFallsBackToImageTitle() {
        String sid = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid, "user", "", List.of(IMG1));
        SessionManager.saveMessage(workDir(), sid, "assistant", "ok");

        List<SessionManager.SessionInfo> sessions = SessionManager.listSessions(workDir());
        SessionManager.SessionInfo info = sessions.stream()
                .filter(s -> s.id().equals(sid)).findFirst().orElseThrow();
        assertEquals("图片消息", info.title());
        assertEquals("", info.firstMessage());
        assertEquals(2, info.messageCount());
    }

    @Test
    void textFirstMessageKeepsNormalTitleAndExplicitMetaWins() {
        String sid1 = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid1, "user", "看看这个", List.of(IMG1));
        SessionManager.SessionInfo info1 = SessionManager.listSessions(workDir()).stream()
                .filter(s -> s.id().equals(sid1)).findFirst().orElseThrow();
        assertEquals("看看这个", info1.title());

        String sid2 = SessionManager.newId();
        SessionManager.saveMessage(workDir(), sid2, "user", "", List.of(IMG1));
        SessionManager.saveMeta(workDir(), sid2, new SessionManager.SessionMeta("我的标题", false, false));
        SessionManager.SessionInfo info2 = SessionManager.listSessions(workDir()).stream()
                .filter(s -> s.id().equals(sid2)).findFirst().orElseThrow();
        assertEquals("我的标题", info2.title());
    }

    // ── 防御性拷贝 ───────────────────────────────────────────────────

    @Test
    void addUserMessageCopiesImageListDefensively() {
        ConversationManager conv = new ConversationManager();
        List<ImageBlock> input = new ArrayList<>(List.of(IMG1));
        conv.addUserMessage("x", input);
        input.add(IMG2);
        assertEquals(1, conv.getMessages().get(0).getImages().size());
        conv.addUserMessage("y");
        assertTrue(conv.getMessages().get(1).getImages() == null
                || conv.getMessages().get(1).getImages().isEmpty());
    }
}
