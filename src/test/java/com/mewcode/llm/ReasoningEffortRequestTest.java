package com.mewcode.llm;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.ProviderConfig;
import com.openai.models.Reasoning;
import com.openai.models.ReasoningEffort;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 推理等级（reasoning_effort）的协议映射与配置校验：
 *
 * <ul>
 *   <li>openai-compat：显式等级写入请求体 {@code reasoning_effort}；默认（空）完全省略；</li>
 *   <li>openai(Responses)：显式等级映射到 {@code reasoning.effort}，默认沿用 thinking→HIGH；</li>
 *   <li>anthropic：显式等级映射到 {@code output_config.effort}，默认不发送；</li>
 *   <li>ConfigLoader：{@code reasoning_effort} 解析、归一化，非法值在加载时报错。</li>
 * </ul>
 */
class ReasoningEffortRequestTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static ProviderConfig cfg(String protocol, String effort) {
        ProviderConfig p = new ProviderConfig();
        p.setName("Acme");
        p.setProtocol(protocol);
        p.setBaseUrl("http://127.0.0.1:1/v1");
        p.setModel("deepseek-flash");
        p.setApiKey("test-key");
        p.setReasoningEffort(effort);
        return p;
    }

    private static String compatRequestBody(ProviderConfig cfg) throws Exception {
        OpenAiCompatClient client = new OpenAiCompatClient(cfg, "system");
        Method m = OpenAiCompatClient.class.getDeclaredMethod("buildRequestBody", List.class, List.class);
        m.setAccessible(true);
        return (String) m.invoke(client, List.of(), null);
    }

    @Test
    void compatSendsReasoningEffortOnlyWhenExplicitlySelected() throws Exception {
        for (String level : List.of("low", "medium", "high")) {
            JsonNode body = MAPPER.readTree(compatRequestBody(cfg("openai-compat", level)));
            assertEquals(level, body.get("reasoning_effort").asText(), "level=" + level);
            assertEquals("deepseek-flash", body.get("model").asText());
            assertTrue(body.get("stream").asBoolean());
        }

        JsonNode defaultBody = MAPPER.readTree(compatRequestBody(cfg("openai-compat", "")));
        assertFalse(defaultBody.has("reasoning_effort"), "默认不应发送 reasoning_effort: " + defaultBody);

        JsonNode nullBody = MAPPER.readTree(compatRequestBody(cfg("openai-compat", null)));
        assertFalse(nullBody.has("reasoning_effort"));
    }

    @Test
    void compatNormalizesCaseAndWhitespace() throws Exception {
        JsonNode body = MAPPER.readTree(compatRequestBody(cfg("openai-compat", "  HIGH ")));
        assertEquals("high", body.get("reasoning_effort").asText());
    }

    @Test
    void responsesReasoningPrefersExplicitEffortThenThinking() {
        Reasoning explicit = OpenAiClient.reasoningFor("medium", false);
        assertEquals(ReasoningEffort.MEDIUM, explicit.effort().orElseThrow());

        Reasoning explicitWithThinking = OpenAiClient.reasoningFor("low", true);
        assertEquals(ReasoningEffort.LOW, explicitWithThinking.effort().orElseThrow());

        Reasoning thinkingDefault = OpenAiClient.reasoningFor("", true);
        assertEquals(ReasoningEffort.HIGH, thinkingDefault.effort().orElseThrow());

        assertNull(OpenAiClient.reasoningFor("", false));
        assertNull(OpenAiClient.reasoningFor(null, false));
    }

    @Test
    void anthropicOutputConfigMapsEffortAndSkipsDefault() {
        assertEquals("low", AnthropicClient.outputConfigFor("low").effort().orElseThrow().asString());
        assertEquals("medium", AnthropicClient.outputConfigFor("medium").effort().orElseThrow().asString());
        assertEquals("high", AnthropicClient.outputConfigFor("high").effort().orElseThrow().asString());
        assertNull(AnthropicClient.outputConfigFor(""));
        assertNull(AnthropicClient.outputConfigFor(null));
    }

    @Test
    void configLoaderParsesValidReasoningEffort(@TempDir Path dir) throws Exception {
        Path config = dir.resolve("config.yaml");
        Files.writeString(config, """
                providers:
                  - name: 'DeepSeek'
                    protocol: openai-compat
                    base_url: 'https://api.deepseek.com/v1'
                    api_key: 'sk-test'
                    model: 'deepseek-flash'
                    reasoning_effort: medium
                """);
        var loaded = ConfigLoader.load(config.toString());
        assertEquals("medium", loaded.getProviders().get(0).getReasoningEffort());
        assertEquals("medium", loaded.getProviders().get(0).resolvedReasoningEffort());

        Files.writeString(config, """
                providers:
                  - name: 'DeepSeek'
                    protocol: openai-compat
                    base_url: 'https://api.deepseek.com/v1'
                    api_key: 'sk-test'
                    model: 'deepseek-flash'
                """);
        var noEffort = ConfigLoader.load(config.toString());
        assertEquals("", noEffort.getProviders().get(0).resolvedReasoningEffort());
    }

    @Test
    void configLoaderRejectsUnknownReasoningEffort(@TempDir Path dir) throws Exception {
        Path config = dir.resolve("config.yaml");
        Files.writeString(config, """
                providers:
                  - name: 'DeepSeek'
                    protocol: openai-compat
                    base_url: 'https://api.deepseek.com/v1'
                    api_key: 'sk-test'
                    model: 'deepseek-flash'
                    reasoning_effort: max
                """);
        var error = assertThrows(ConfigLoader.ConfigException.class,
                () -> ConfigLoader.load(config.toString()));
        assertTrue(error.getMessage().contains("reasoning_effort"), error.getMessage());
    }
}
