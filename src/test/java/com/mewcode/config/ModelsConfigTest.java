package com.mewcode.config;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 桌面端设置页会写出多 provider 配置，每个 provider 带 models 候选列表；
 * ConfigLoader 必须能严格加载这些字段（SnakeYAML 默认拒绝未知属性）。
 */
class ModelsConfigTest {

    @TempDir
    Path tempDir;

    @Test
    void loadsMultipleProvidersWithModelsList() throws Exception {
        Path file = tempDir.resolve("config.yaml");
        Files.writeString(file, """
                providers:
                  - name: 'DeepSeek'
                    protocol: openai-compat
                    base_url: 'https://api.deepseek.com/v1'
                    api_key: 'sk-1'
                    model: 'deepseek-chat'
                    models:
                      - 'deepseek-chat'
                      - 'deepseek-reasoner'
                    available_models:
                      - 'deepseek-chat'
                      - 'deepseek-reasoner'
                      - 'deepseek-chat-preview'
                    thinking: true
                    context_window: 128000
                  - name: 'Anthropic'
                    protocol: anthropic
                    base_url: 'https://api.anthropic.com'
                    api_key: 'sk-ant'
                    model: 'claude-sonnet-4'
                    models: [claude-sonnet-4]
                permission_mode: default
                """);

        AppConfig cfg = ConfigLoader.load(file.toString());
        assertEquals(2, cfg.getProviders().size());
        ProviderConfig first = cfg.getProviders().get(0);
        assertEquals("DeepSeek", first.getName());
        assertEquals("deepseek-chat", first.getModel());
        assertEquals(List.of("deepseek-chat", "deepseek-reasoner"), first.getModels());
        assertEquals(
                List.of("deepseek-chat", "deepseek-reasoner", "deepseek-chat-preview"),
                first.getAvailableModels());
        assertEquals(128000, first.getContextWindow());
        assertEquals("sk-1", first.getApiKey());

        ProviderConfig second = cfg.getProviders().get(1);
        assertEquals("anthropic", second.getProtocol());
        assertEquals(List.of("claude-sonnet-4"), second.getModels());
    }

    @Test
    void oldConfigWithoutModelsStillLoads() throws Exception {
        Path file = tempDir.resolve("old.yaml");
        Files.writeString(file, """
                providers:
                  - name: default
                    protocol: openai-compat
                    base_url: 'https://api.deepseek.com/v1'
                    api_key: 'sk-1'
                    model: 'deepseek-chat'
                """);
        AppConfig cfg = ConfigLoader.load(file.toString());
        assertEquals(1, cfg.getProviders().size());
        assertNotNull(cfg.getProviders().get(0).getModels());
        assertTrue(cfg.getProviders().get(0).getModels().isEmpty());
        assertNotNull(cfg.getProviders().get(0).getAvailableModels());
        assertTrue(cfg.getProviders().get(0).getAvailableModels().isEmpty());
    }
}
