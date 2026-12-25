package com.mewcode.llm;

import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import com.openai.models.responses.EasyInputMessage;
import com.openai.models.responses.ResponseInputContent;
import com.openai.models.responses.ResponseInputImage;
import com.openai.models.responses.ResponseInputItem;
import com.openai.models.responses.ResponseInputText;
import com.anthropic.models.messages.Base64ImageSource;
import com.anthropic.models.messages.ContentBlockParam;
import com.anthropic.models.messages.ImageBlockParam;
import com.anthropic.models.messages.MessageParam;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 图片输入在三个 LLM 客户端上的请求构造验证：
 * <ul>
 *   <li>{@code openai-compat}：Chat Completions 的 {@code content} 数组（text + image_url data URL）</li>
 *   <li>{@code openai}：Responses API 的 {@code input_text} + {@code input_image} 内容分块</li>
 *   <li>{@code anthropic}：{@code text} + {@code image}（{@code Base64ImageSource}）内容分块，并验证同角色合并与缓存标记</li>
 * </ul>
 * 不发真实网络请求：直接调用各客户端的包内私有请求构造方法（反射），只断言构造出的请求对象。
 */
class ImageContentRequestTest {

    private static final String PNG_B64 = "iVBORw0KGgo=";
    private static final String WEBP_B64 = "UklGRg==";

    private static final ImageBlock PNG = new ImageBlock("image/png", PNG_B64);
    private static final ImageBlock WEBP = new ImageBlock("image/webp", WEBP_B64);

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

    private static List<Message> textImageConversation() {
        var conv = new ConversationManager();
        conv.addUserMessage("what is in this picture?", List.of(PNG, WEBP));
        conv.addAssistantMessage("a cat");
        return conv.getMessages();
    }

    private static List<Message> imageOnlyConversation() {
        var conv = new ConversationManager();
        conv.addUserMessage("", List.of(PNG));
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
    void openAiCompatSendsTextAndImagePartsAsContentArray() throws Exception {
        JsonNode user = userMessage(buildChatMessages(compatClient(), textImageConversation()));
        JsonNode content = user.path("content");
        assertTrue(content.isArray(), "image message content must be an array: " + user);
        assertEquals(3, content.size());
        assertEquals("text", content.get(0).path("type").asText());
        assertEquals("what is in this picture?", content.get(0).path("text").asText());
        assertEquals("image_url", content.get(1).path("type").asText());
        assertEquals("data:image/png;base64," + PNG_B64, content.get(1).path("image_url").path("url").asText());
        assertEquals("image_url", content.get(2).path("type").asText());
        assertEquals("data:image/webp;base64," + WEBP_B64, content.get(2).path("image_url").path("url").asText());
    }

    @Test
    void openAiCompatImageOnlyMessageHasNoTextPart() throws Exception {
        JsonNode user = userMessage(buildChatMessages(compatClient(), imageOnlyConversation()));
        JsonNode content = user.path("content");
        assertTrue(content.isArray());
        assertEquals(1, content.size());
        assertEquals("image_url", content.get(0).path("type").asText());
        assertEquals("data:image/png;base64," + PNG_B64, content.get(0).path("image_url").path("url").asText());
    }

    @Test
    void openAiCompatTextOnlyMessagesStayPlainStrings() throws Exception {
        ArrayNode chat = buildChatMessages(compatClient(), textOnlyConversation());
        // 第 0 条是 system prompt；之后依次是 user / assistant
        assertEquals(3, chat.size());
        assertEquals("system", chat.get(0).path("role").asText());
        assertTrue(chat.get(1).path("content").isTextual(), "text-only user content must stay a string");
        assertEquals("hello", chat.get(1).path("content").asText());
        assertTrue(chat.get(2).path("content").isTextual(), "assistant content must stay a string");
        assertEquals("hi there", chat.get(2).path("content").asText());
    }

    // ── OpenAI Responses API ───────────────────────────────────────

    @Test
    void openAiResponsesSendsInputTextAndInputImageParts() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), textImageConversation());
        assertEquals(2, items.size(), "one user item + one assistant item");
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        assertEquals("user", user.role().asString());
        var content = user.content().asResponseInputMessageContentList();
        assertEquals(3, content.size());
        ResponseInputText text = content.get(0).asInputText();
        assertEquals("what is in this picture?", text.text());
        ResponseInputImage img1 = content.get(1).asInputImage();
        assertEquals("data:image/png;base64," + PNG_B64, img1.imageUrl().orElseThrow());
        assertEquals(ResponseInputImage.Detail.AUTO, img1.detail());
        ResponseInputImage img2 = content.get(2).asInputImage();
        assertEquals("data:image/webp;base64," + WEBP_B64, img2.imageUrl().orElseThrow());
    }

    @Test
    void openAiResponsesImageOnlyMessageHasSingleInputImage() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), imageOnlyConversation());
        assertEquals(1, items.size());
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        var content = user.content().asResponseInputMessageContentList();
        assertEquals(1, content.size());
        ResponseInputImage img = content.get(0).asInputImage();
        assertEquals("data:image/png;base64," + PNG_B64, img.imageUrl().orElseThrow());
        assertEquals(ResponseInputImage.Detail.AUTO, img.detail());
    }

    @Test
    void openAiResponsesTextOnlyMessagesStayTextInput() throws Exception {
        List<ResponseInputItem> items = buildInput(openAiClient(), textOnlyConversation());
        assertEquals(2, items.size());
        EasyInputMessage user = items.get(0).asEasyInputMessage();
        assertTrue(user.content().isTextInput(), "text-only user content must stay input_text");
        assertEquals("hello", user.content().asTextInput());
        EasyInputMessage assistant = items.get(1).asEasyInputMessage();
        assertEquals("assistant", assistant.role().asString());
        assertTrue(assistant.content().isTextInput());
        assertEquals("hi there", assistant.content().asTextInput());
    }

    // ── Anthropic Messages API ─────────────────────────────────────

    @Test
    void anthropicSendsTextAndBase64ImageBlocks() throws Exception {
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), textImageConversation());
        assertEquals(2, params.size());
        MessageParam user = params.get(0);
        assertEquals("user", user.role().asString());
        var blocks = user.content().blockParams().orElseThrow();
        assertEquals(3, blocks.size());
        assertEquals("what is in this picture?", blocks.get(0).asText().text());

        ContentBlockParam image1 = blocks.get(1);
        ImageBlockParam imageBlock1 = image1.image().orElseThrow();
        Base64ImageSource src1 = imageBlock1.source().base64().orElseThrow();
        assertEquals(PNG_B64, src1.data());
        assertEquals(Base64ImageSource.MediaType.IMAGE_PNG, src1.mediaType());

        Base64ImageSource src2 = blocks.get(2).asImage().source().base64().orElseThrow();
        assertEquals(WEBP_B64, src2.data());
        assertEquals(Base64ImageSource.MediaType.IMAGE_WEBP, src2.mediaType());
    }

    @Test
    void anthropicImageOnlyMessageHasSingleImageBlock() throws Exception {
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), imageOnlyConversation());
        assertEquals(1, params.size());
        var blocks = params.get(0).content().blockParams().orElseThrow();
        assertEquals(1, blocks.size());
        Base64ImageSource src = blocks.get(0).asImage().source().base64().orElseThrow();
        assertEquals(PNG_B64, src.data());
        assertEquals(Base64ImageSource.MediaType.IMAGE_PNG, src.mediaType());
    }

    @Test
    void anthropicTextOnlyMessagesStayPlainStrings() throws Exception {
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), textOnlyConversation());
        assertEquals(2, params.size());
        assertTrue(params.get(0).content().isString());
        assertEquals("hello", params.get(0).content().asString());
        assertTrue(params.get(1).content().isString());
        assertEquals("hi there", params.get(1).content().asString());
    }

    @Test
    void anthropicMergesConsecutiveUserMessagesIntoBlocksKeepingImages() throws Exception {
        var conv = new ConversationManager();
        conv.addUserMessage("first");
        conv.addUserMessage("second", List.of(PNG));
        conv.addAssistantMessage("answer");
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), conv.getMessages());
        assertEquals(2, params.size(), "two consecutive user messages must merge into one");
        var blocks = params.get(0).content().blockParams().orElseThrow();
        assertEquals(3, blocks.size());
        assertEquals("first", blocks.get(0).asText().text());
        assertEquals("second", blocks.get(1).asText().text());
        Base64ImageSource src = blocks.get(2).asImage().source().base64().orElseThrow();
        assertEquals(PNG_B64, src.data());
    }

    @Test
    void anthropicMergesConsecutiveUserTextMessagesAsString() throws Exception {
        var conv = new ConversationManager();
        conv.addUserMessage("a");
        conv.addUserMessage("b");
        List<MessageParam> params = buildAnthropicMessages(anthropicClient(), conv.getMessages());
        assertEquals(1, params.size());
        assertTrue(params.get(0).content().isString());
        assertEquals("a\n\nb", params.get(0).content().asString());
    }

    @Test
    void anthropicCacheMarkerAppliesToTrailingImageBlock() throws Exception {
        AnthropicClient client = anthropicClient();
        List<MessageParam> params = buildAnthropicMessages(client, textImageConversation());
        markAnthropicCacheTail(client, params);
        MessageParam user = params.get(0);
        var blocks = user.content().blockParams().orElseThrow();
        // 尾部是第二张图片：缓存标记应落在 image 块上而不是丢失/报错
        assertTrue(blocks.getLast().image().orElseThrow().cacheControl().isPresent(),
                "trailing image block should carry cache_control");
        Base64ImageSource src = blocks.getLast().asImage().source().base64().orElseThrow();
        assertEquals(WEBP_B64, src.data());
        assertEquals(Base64ImageSource.MediaType.IMAGE_WEBP, src.mediaType());
        assertTrue(user.content().blockParams().isPresent());
        // 只有尾块带 cache_control，前面的文本块保持干净
        assertTrue(blocks.get(0).asText().cacheControl().isEmpty());
        // 重建后的列表仍是同一个 user 消息（未被拆成两条）
        assertEquals(1, params.stream().filter(p -> p.role().asString().equals("user")).count());
    }

    @Test
    void anthropicCacheMarkerOnTextAndImageTailMarksTheImage() throws Exception {
        AnthropicClient client = anthropicClient();
        List<Message> messages = new ArrayList<>();
        var conv = new ConversationManager();
        conv.addUserMessage("look", List.of(PNG));
        messages.addAll(conv.getMessages());
        List<MessageParam> params = buildAnthropicMessages(client, messages);
        markAnthropicCacheTail(client, params);
        var blocks = params.get(0).content().blockParams().orElseThrow();
        assertTrue(blocks.get(0).asText().cacheControl().isEmpty());
        assertTrue(blocks.get(1).asImage().cacheControl().isPresent());
    }

    @Test
    void anthropicImageOnlyTailGetsCacheMarkerOnTheImage() throws Exception {
        AnthropicClient client = anthropicClient();
        List<MessageParam> params = buildAnthropicMessages(client, imageOnlyConversation());
        markAnthropicCacheTail(client, params);
        var blocks = params.get(0).content().blockParams().orElseThrow();
        assertEquals(1, blocks.size());
        assertTrue(blocks.get(0).asImage().cacheControl().isPresent());
        assertEquals(PNG_B64, blocks.get(0).asImage().source().base64().orElseThrow().data());
    }
}
