package com.mewcode.llm;

import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import com.openai.models.responses.EasyInputMessage;
import com.openai.models.responses.ResponseInputContent;
import com.openai.models.responses.ResponseInputImage;
import com.openai.models.responses.ResponseInputItem;
import com.openai.models.responses.ResponseInputText;
import com.anthropic.models.messages.Base64ImageSource;
import com.anthropic.models.messages.MessageParam;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Method;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 通用文件附件在三个 LLM 客户端上的模型输入构造：user 消息文本使用
 * {@link Message#modelContent()}（原文 + 文件块），保证纯文件消息（无文本无图片）
 * 也能以字符串或文本分块正常发出，且不影响纯文本 / 图片消息的既有形状。
 */
class FileContentRequestTest {

    private static final String PNG_B64 = "iVBORw0KGgo=";
    private static final ImageBlock PNG = new ImageBlock("image/png", PNG_B64);

    private static final FileAttachment REPORT = new FileAttachment(
            "a".repeat(64), "report.pdf", "application/pdf", 1_258_291L,
            "C:\\work\\.mewcode\\attachments\\" + "a".repeat(64) + ".pdf");
    private static final FileAttachment NOTES = new FileAttachment(
            "b".repeat(64), "notes.txt", "text/plain", 120L,
            "C:\\work\\.mewcode\\attachments\\" + "b".repeat(64) + ".txt");

    // ── fixtures ────────────────────────────────────────────────────

    private static ProviderConfig cfg(String protocol, String baseUrl, String model) {
        var cfg = new ProviderConfig();
        cfg.setProtocol(protocol);
        cfg.setBaseUrl(baseUrl);
        cfg.setModel(model);
        cfg.setApiKey("sk-test-not-a-real-key");
        return cfg;
    }

    private static OpenAiCompatClient compatClient() {
        return new OpenAiCompatClient(cfg("openai-compat", "http://127.0.0.1:1", "gpt-4o-mini"), "system");
    }

    private static OpenAiClient openAiClient() {
        return new OpenAiClient(cfg("openai", "http://127.0.0.1:1", "gpt-4o-mini"), "system");
    }

    private static AnthropicClient anthropicClient() {
        return new AnthropicClient(cfg("anthropic", "http://127.0.0.1:1", "claude-sonnet-4-6"), "system");
    }

    private static List<Message> fileOnlyConversation() {
        var conv = new ConversationManager();
        conv.addUserMessage("", List.of(), List.of(REPORT));
        return conv.getMessages();
    }

    private static List<Message> textAndFileConversation() {
        var conv = new ConversationManager();
        conv.addUserMessage("please read this", List.of(), List.of(REPORT, NOTES));
        return conv.getMessages();
    }

    private static List<Message> textImageAndFileConversation() {
        var conv = new ConversationManager();
        conv.addUserMessage("look and read", List.of(PNG), List.of(REPORT));
        return conv.getMessages();
    }

    private static List<Message> textOnlyConversation() {
        var conv = new ConversationManager();
        conv.addUserMessage("hello");
        conv.addAssistantMessage("hi there");
        return conv.getMessages();
    }

    @SuppressWarnings("unchecked")
    private static ArrayNode buildChatMessages(OpenAiCompatClient client, List<Message> messages) throws Exception {
        Method m = OpenAiCompatClient.class.getDeclaredMethod("buildChatMessages", List.class);
        m.setAccessible(true);
        return (ArrayNode) m.invoke(client, messages);
    }

    @SuppressWarnings("unchecked")
    private static List<ResponseInputItem> buildInput(OpenAiClient client, List<Message> messages) throws Exception {
        Method m = OpenAiClient.class.getDeclaredMethod("buildInput", List.class);
        m.setAccessible(true);
        return (List<ResponseInputItem>) m.invoke(client, messages);
    }

    @SuppressWarnings("unchecked")
    private static List<MessageParam> buildAnthropicMessages(AnthropicClient client, List<Message> messages)
            throws Exception {
        Method m = AnthropicClient.class.getDeclaredMethod("buildMessages", List.class);
        m.setAccessible(true);
        return (List<MessageParam>) m.invoke(client, messages);
    }

    private static void markAnthropicCacheTail(AnthropicClient client, List<MessageParam> messages) throws Exception {
        Method m = AnthropicClient.class.getDeclaredMethod("markLastUserTailForCache", List.class);
        m.setAccessible(true);
        m.invoke(client, messages);
    }

    private static JsonNode userMessage(ArrayNode chatMessages) {
        for (JsonNode node : chatMessages) {
            if ("user".equals(node.path("role").asText())) return node;
        }
        fail("no user message in chat messages: " + chatMessages);
        return null;
    }

    // ── OpenAI-compatible (/chat/completions) ───────────────────────

    @Test
    void openAiCompatPureFileMessageSendsStringContentWithFileBlock() throws Exception {
        JsonNode user = userMessage(buildChatMessages(compatClient(), fileOnlyConversation()));
        JsonNode content = user.path("content");
        assertTrue(content.isTextual(), "file-only message must use string content: " + user);
        assertEquals(FileAttachment.promptBlock(List.of(REPORT)), content.asText());
        assertTrue(content.asText().startsWith("[用户附加的文件"), content.asText());
        assertTrue(content.asText().contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()),
                content.asText());
    }

    @Test
    void openAiCompatTextAndFilesCombinesOriginalTextAndFileBlock() throws Exception {
        JsonNode user = userMessage(buildChatMessages(compatClient(), textAndFileConversation()));
        JsonNode content = user.path("content");
        assertTrue(content.isTextual(), "text+file without images keeps string content: " + user);
        String text = content.asText();
        assertTrue(text.startsWith("please read this\n\n[用户附加的文件"), text);
        assertTrue(text.contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()), text);
        assertTrue(text.contains("- notes.txt（text/plain，120 B）：" + NOTES.path()), text);
        // 两个文件的条目顺序与引用顺序一致
        assertTrue(text.indexOf("report.pdf") < text.indexOf("notes.txt"), text);
    }

    @Test
    void openAiCompatTextImageAndFileKeepsArrayWithCombinedTextPart() throws Exception {
        JsonNode user = userMessage(buildChatMessages(compatClient(), textImageAndFileConversation()));
        JsonNode content = user.path("content");
        assertTrue(content.isArray(), "image message content must be an array: " + user);
        assertEquals(2, content.size());
        assertEquals("text", content.get(0).path("type").asText());
        String text = content.get(0).path("text").asText();
        assertTrue(text.startsWith("look and read\n\n[用户附加的文件"), text);
        assertTrue(text.contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()), text);
        assertEquals("image_url", content.get(1).path("type").asText());
        assertEquals("data:image/png;base64," + PNG_B64, content.get(1).path("image_url").path("url").asText());
    }

    @Test
    void openAiCompatMessagesWithoutFilesAreUnchanged() throws Exception {
        ArrayNode chat = buildChatMessages(compatClient(), textOnlyConversation());
        assertEquals(3, chat.size());
        assertEquals("hello", chat.get(1).path("content").asText());
        assertEquals("hi there", chat.get(2).path("content").asText());
        assertFalse(chat.toString().contains("[用户附加的文件"), chat.toString());
        // 多模态无文件时仍是 text + image 两个块（不凭空多出文件块）
        var conv = new ConversationManager();
        conv.addUserMessage("what is in this picture?", List.of(PNG));
        JsonNode user = userMessage(buildChatMessages(compatClient(), conv.getMessages()));
        assertEquals(2, user.path("content").size());
        assertEquals("what is in this picture?", user.path("content").get(0).path("text").asText());
    }

    // ── OpenAI Responses API ───────────────────────────────────────

    @Test
    void openAiResponsesPureFileMessageSendsInputTextWithFileBlock() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), fileOnlyConversation());
        assertEquals(1, items.size());
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        assertEquals("user", user.role().asString());
        // 纯文件消息无文本无图片：content 为仅含文件块 input_text 的分块数组
        assertTrue(user.content().isResponseInputMessageContentList(), "file-only message must use input_text blocks: " + user);
        var content = user.content().asResponseInputMessageContentList();
        assertEquals(1, content.size());
        ResponseInputText text = content.get(0).asInputText();
        assertEquals(FileAttachment.promptBlock(List.of(REPORT)), text.text());
        assertTrue(text.text().startsWith("[用户附加的文件"), text.text());
    }

    @Test
    void openAiResponsesTextAndFilesCombineIntoTextInput() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), textAndFileConversation());
        assertEquals(1, items.size());
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        var content = user.content().asResponseInputMessageContentList();
        assertEquals(1, content.size());
        String text = content.get(0).asInputText().text();
        assertTrue(text.startsWith("please read this\n\n[用户附加的文件"), text);
        assertTrue(text.contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()), text);
        assertTrue(text.contains("- notes.txt（text/plain，120 B）：" + NOTES.path()), text);
    }

    @Test
    void openAiResponsesTextImageAndFileUsesInputTextAndInputImage() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), textImageAndFileConversation());
        assertEquals(1, items.size());
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        var content = user.content().asResponseInputMessageContentList();
        assertEquals(2, content.size());
        ResponseInputText text = content.get(0).asInputText();
        assertTrue(text.text().startsWith("look and read\n\n[用户附加的文件"), text.text());
        assertTrue(text.text().contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()), text.text());
        ResponseInputImage img = content.get(1).asInputImage();
        assertEquals("data:image/png;base64," + PNG_B64, img.imageUrl().orElseThrow());
        assertEquals(ResponseInputImage.Detail.AUTO, img.detail());
    }

    @Test
    void openAiResponsesTextOnlyMessagesStayTextInput() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), textOnlyConversation());
        assertEquals(2, items.size());
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        assertTrue(user.content().isTextInput());
        assertEquals("hello", user.content().asTextInput());
        assertEquals("hi there", items.get(1).asEasyInputMessage().content().asTextInput());
        assertFalse(items.toString().contains("[用户附加的文件"));
    }

    // ── Anthropic Messages API ─────────────────────────────────────

    @Test
    void anthropicPureFileMessageSendsTextBlockWithFileBlock() throws Exception {
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), fileOnlyConversation());
        assertEquals(1, params.size());
        MessageParam user = params.get(0);
        assertEquals("user", user.role().asString());
        var blocks = user.content().blockParams().orElseThrow();
        assertEquals(1, blocks.size());
        assertEquals(FileAttachment.promptBlock(List.of(REPORT)), blocks.get(0).asText().text());
        assertTrue(blocks.get(0).asText().text().startsWith("[用户附加的文件"), blocks.get(0).asText().text());
    }

    @Test
    void anthropicTextAndFilesCombineIntoTextBlock() throws Exception {
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), textAndFileConversation());
        assertEquals(1, params.size());
        var blocks = params.get(0).content().blockParams().orElseThrow();
        assertEquals(1, blocks.size());
        String text = blocks.get(0).asText().text();
        assertTrue(text.startsWith("please read this\n\n[用户附加的文件"), text);
        assertTrue(text.contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()), text);
        assertTrue(text.contains("- notes.txt（text/plain，120 B）：" + NOTES.path()), text);
    }

    @Test
    void anthropicTextImageAndFileHasTextThenImageAndCacheMarkerMarksImage() throws Exception {
        AnthropicClient client = anthropicClient();
        List<MessageParam> params = buildAnthropicMessages(client, textImageAndFileConversation());
        assertEquals(1, params.size());
        var blocks = params.get(0).content().blockParams().orElseThrow();
        assertEquals(2, blocks.size());
        String text = blocks.get(0).asText().text();
        assertTrue(text.startsWith("look and read\n\n[用户附加的文件"), text);
        assertTrue(text.contains("- report.pdf（application/pdf，1.2 MB）：" + REPORT.path()), text);
        Base64ImageSource src = blocks.get(1).asImage().source().base64().orElseThrow();
        assertEquals(PNG_B64, src.data());
        assertEquals(Base64ImageSource.MediaType.IMAGE_PNG, src.mediaType());

        markAnthropicCacheTail(client, params);
        var marked = params.get(0).content().blockParams().orElseThrow();
        assertTrue(marked.get(1).asImage().cacheControl().isPresent(),
                "cache marker should land on trailing image block");
        assertTrue(marked.get(0).asText().cacheControl().isEmpty());
    }

    @Test
    void anthropicPureTextAndPureImageMessagesAreUnchangedWithoutFiles() throws Exception {
        List<MessageParam> textParams = buildAnthropicMessages(anthropicClient(), textOnlyConversation());
        assertTrue(textParams.get(0).content().isString());
        assertEquals("hello", textParams.get(0).content().asString());

        var conv = new ConversationManager();
        conv.addUserMessage("", List.of(PNG));
        List<MessageParam> imageParams = buildAnthropicMessages(anthropicClient(), conv.getMessages());
        var blocks = imageParams.get(0).content().blockParams().orElseThrow();
        assertEquals(1, blocks.size());
        assertEquals(PNG_B64, blocks.get(0).asImage().source().base64().orElseThrow().data());
    }
}
