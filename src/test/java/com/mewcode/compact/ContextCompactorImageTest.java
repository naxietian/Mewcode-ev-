package com.mewcode.compact;

import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.session.SessionManager;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 图片与上下文压缩的交互：保留尾巴里的图片不丢、压缩边界落盘/恢复保图、
 * 摘要提示词对不能直接送图的图片用文本占位符表示。
 */
class ContextCompactorImageTest {

    private static final String PNG = "iVBORw0KGgo=";
    private static final String WEBP = "UklGRg==";
    private static final ImageBlock IMG1 = new ImageBlock("image/png", PNG);
    private static final ImageBlock IMG2 = new ImageBlock("image/webp", WEBP);

    @TempDir
    Path dir;

    /** 固定摘要的桩客户端，同时捕获摘要请求的提示词。 */
    private static final class CapturingSummaryClient implements LlmClient {
        final AtomicReference<String> prompt = new AtomicReference<>("");

        @Override
        public BlockingQueue<StreamEvent> stream(ConversationManager conv,
                                                 List<Map<String, Object>> tools) {
            List<Message> messages = conv.getMessages();
            prompt.set(messages.isEmpty() ? "" : String.valueOf(messages.get(0).getContent()));
            BlockingQueue<StreamEvent> q = new LinkedBlockingQueue<>();
            q.add(new StreamEvent.TextDelta("<summary>早期对话摘要</summary>"));
            q.add(new StreamEvent.StreamEnd("end_turn", 0, 0));
            return q;
        }

        @Override
        public void setSystemPrompt(String prompt) {}
    }

    /** 从消息列表里找第一条仅图片的 user 消息。 */
    private static Message imageOnlyUser(List<Message> messages) {
        return messages.stream()
                .filter(m -> "user".equals(m.getRole()))
                .filter(m -> m.getContent() == null || m.getContent().isEmpty())
                .filter(m -> m.getImages() != null && !m.getImages().isEmpty())
                .findFirst()
                .orElse(null);
    }

    @Test
    void compactionKeepsImagesOnTailAndBoundaryRoundTrip() {
        String sessionId = "compact-images";
        ConversationManager conv = new ConversationManager();
        // 老前缀：12 轮纯文本，将被摘要掉
        for (int i = 0; i < 12; i++) {
            conv.addUserMessage("old user " + i + " " + "x".repeat(200));
            conv.addAssistantMessage("old reply " + i + " " + "y".repeat(200));
        }
        // 近期尾巴（最后 5 条保留）：其中一条是仅图片的 user 消息
        conv.addUserMessage("带着图的问题", List.of(IMG1));
        conv.addAssistantMessage("ok-1");
        conv.addUserMessage("", List.of(IMG1, IMG2));
        conv.addAssistantMessage("ok-2");
        conv.addUserMessage("最后一条");
        conv.addAssistantMessage("done");

        assertEquals(30, conv.size());

        String result = ContextCompactor.forceCompact(conv, new CapturingSummaryClient(),
                100_000, dir.toString(), sessionId, null, null);
        assertFalse(result.isEmpty(), "compaction should have run");

        List<Message> after = conv.getMessages();
        // 摘要 user 消息在前；保留尾巴中图片原样保留
        assertTrue(after.get(0).getContent().contains("本次会话延续自之前的对话"));
        Message keptImageOnly = imageOnlyUser(after);
        assertNotNull(keptImageOnly, "image-only user message must survive compaction");
        assertEquals(List.of(IMG1, IMG2), keptImageOnly.getImages(),
                "kept image bytes must be preserved verbatim");
        // 保留尾巴中另一条带图+文本的消息（在 keep 窗口里吗？"带着图的问题" 在 keep 窗口之前，
        // 属于被摘要的前缀，因此这里只校验 keep 窗口内的两条：仅图片 user 与文本 user）
        assertTrue(after.stream().anyMatch(m -> "最后一条".equals(m.getContent())));

        // 压缩边界落盘里也带着图片
        List<SessionManager.SessionMessage> persisted = SessionManager.loadSession(dir.toString(), sessionId);
        SessionManager.BoundaryScan scan = SessionManager.findLastCompactBoundary(persisted);
        assertTrue(scan.found(), "compact_boundary record must be written");
        SessionManager.KeepMessage keptRecord = scan.boundary().keep().stream()
                .filter(k -> "user".equals(k.role()) && k.images().size() == 2)
                .findFirst()
                .orElse(null);
        assertNotNull(keptRecord, "boundary keep must carry images");
        assertEquals("", keptRecord.content());
        assertEquals("image/png", keptRecord.images().get(0).mediaType());
        assertEquals(WEBP, keptRecord.images().get(1).data());

        // 恢复会话（压缩后重启）：图片重新回到模型历史
        ConversationManager resumed = SessionManager.rebuildConversation(persisted);
        Message resumedImageOnly = imageOnlyUser(resumed.getMessages());
        assertNotNull(resumedImageOnly, "resume after compaction must restore image-only user message");
        assertEquals(List.of(IMG1, IMG2), resumedImageOnly.getImages());
    }

    @Test
    void summaryPromptRepresentsImagesAsTextPlaceholders() {
        ConversationManager conv = new ConversationManager();
        // 前缀里的图片消息（旧消息，会被摘要掉）
        conv.addUserMessage("", List.of(IMG1));                 // 仅图片 → [1 张图片]
        conv.addAssistantMessage("看到了第一张");
        conv.addUserMessage("带图的问题", List.of(IMG1, IMG2)); // 图文 → 文本 + [2 张图片]
        conv.addAssistantMessage("好的");
        for (int i = 0; i < 12; i++) {
            conv.addUserMessage("old user " + i + " " + "x".repeat(200));
            conv.addAssistantMessage("old reply " + i + " " + "y".repeat(200));
        }

        CapturingSummaryClient client = new CapturingSummaryClient();
        ContextCompactor.forceCompact(conv, client, 100_000, null, null, null, null);

        String prompt = client.prompt.get();
        assertFalse(prompt.isEmpty(), "summary client must have received a prompt");
        assertTrue(prompt.contains("[user]: [1 张图片]"),
                "image-only message must be represented as a text placeholder: " + prompt);
        assertTrue(prompt.contains("带图的问题 [2 张图片]"),
                "text+images message must keep text plus image-count placeholder");
        assertFalse(prompt.contains(PNG), "raw base64 must not be sent to the summary prompt");
        assertFalse(prompt.contains(WEBP), "raw base64 must not be sent to the summary prompt");
    }

    @Test
    void imageOnlyMessagesDoNotBreakKeepIndexOrTokenEstimate() {
        ConversationManager conv = new ConversationManager();
        for (int i = 0; i < 12; i++) {
            conv.addUserMessage("old " + i + " " + "x".repeat(200), List.of(IMG1));
            conv.addAssistantMessage("reply " + i + " " + "y".repeat(200));
        }
        conv.addUserMessage("", List.of(IMG1, IMG2));
        conv.addAssistantMessage("saw it");

        int keepStart = ContextCompactor.computeKeepStartIndex(conv.getMessages());
        assertTrue(keepStart > 0 && keepStart < conv.size(), "keep index should be valid");
        Message boundary = conv.getMessages().get(keepStart);
        assertNotNull(boundary, "boundary message must be non-null");
        int tokens = ContextCompactor.estimateTokens(conv.getMessages());
        assertTrue(tokens > 0);
    }
}
