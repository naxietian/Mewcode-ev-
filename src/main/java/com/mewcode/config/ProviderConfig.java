package com.mewcode.config;

import com.mewcode.security.CredentialStore;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

public class ProviderConfig {

    private static final Map<String, String> ENV_KEY_MAP = Map.of(
            "anthropic", "ANTHROPIC_API_KEY",
            "openai", "OPENAI_API_KEY",
            "openai-compat", "OPENAI_API_KEY"
    );

    private String name;
    private String protocol;
    private String baseUrl;
    private String model;
    private String apiKey;
    /** 可选：API Key 所在环境变量名（桌面端“推荐预设”常用）。apiKey 为空时按它解析。 */
    private String apiKeyEnv;
    /**
     * 桌面端保存时写入的“密钥已存入凭据存储”标记（YAML: {@code api_key_stored}）。
     * 仅用于配置 roundtrip 与后端不可达时的展示兜底；校验与解析以运行时
     * {@link CredentialStore} 实际查询为准，标记本身不能充当密钥。
     */
    private boolean apiKeyStored;
    private boolean thinking;

    /**
     * 可选：推理等级（low / medium / high）。空字符串或缺失表示跟随模型/供应商默认。
     * 具体如何发送由各协议客户端决定：openai-compat 发送 {@code reasoning_effort}，
     * openai(Responses) 发送 {@code reasoning.effort}，anthropic 发送 {@code output_config.effort}。
     */
    private String reasoningEffort;

    private int contextWindow;
    private int maxOutputTokens;

    /**
     * 桌面端模型服务页保存的候选模型列表（仅用于设置界面展示与再次编辑；
     * 实际请求仍使用 {@link #model}）。旧配置缺省时为空列表。
     */
    private List<String> models = new ArrayList<>();

    /**
     * 桌面端模型列表里“全部候选模型”（含未勾选的）。勾选启用的子集存于
     * {@link #models}；候选列表只用于设置界面再次展示，不参与实际请求。
     * 旧配置缺省时为空列表。
     */
    private List<String> availableModels = new ArrayList<>();

    /**
     * Layer-2 cache: context window auto-fetched from the provider's
     * {@code /v1/models/{model}} endpoint. Backfilled once when the LLM client
     * is constructed (see {@code AnthropicClient}); {@code null} means "not yet
     * fetched / fetch failed". Kept here so {@link #resolvedContextWindow()},
     * which has no client of its own, can read the result.
     */
    private volatile Integer fetchedContextWindow;

    public String getName() { return name; }
    public void setName(String name) { this.name = name; }

    public String getProtocol() { return protocol; }

    public void setProtocol(String protocol) { this.protocol = protocol; }

    public String getBaseUrl() { return baseUrl; }
    public void setBaseUrl(String baseUrl) { this.baseUrl = baseUrl; }

    public String getModel() { return model; }
    public void setModel(String model) { this.model = model; }

    public String getApiKey() { return apiKey; }
    public void setApiKey(String apiKey) { this.apiKey = apiKey; }

    public String getApiKeyEnv() { return apiKeyEnv; }
    public void setApiKeyEnv(String apiKeyEnv) { this.apiKeyEnv = apiKeyEnv; }

    /** YAML 中的 {@code api_key_stored} 标记（不等于密钥真实存在；见 {@link #hasStoredKey()}）。 */
    public boolean isApiKeyStored() { return apiKeyStored; }
    public void setApiKeyStored(boolean apiKeyStored) { this.apiKeyStored = apiKeyStored; }

    /**
     * 运行时查询当前 provider 是否在凭据存储（系统钥匙串 / DPAPI / 加密文件）中存有密钥。
     * 只返回布尔值，绝不返回或记录密钥；provider name 非法或存储不可用时返回 false。
     */
    public boolean hasStoredKey() {
        return storedKey() != null;
    }

    /** 按 provider name 从凭据存储读取密钥；未存/非法 id/存储异常返回 null。 */
    private String storedKey() {
        if (!CredentialStore.isValidProviderId(name)) return null;
        try {
            String value = new CredentialStore().get(name);
            return value == null || value.isBlank() ? null : value;
        } catch (RuntimeException e) {
            // 凭据存储损坏/不可用时按“未存”处理，解析继续回退到 apiKeyEnv / 协议默认 env
            return null;
        }
    }

    public boolean isThinking() { return thinking; }
    public void setThinking(boolean thinking) { this.thinking = thinking; }

    public String getReasoningEffort() { return reasoningEffort; }
    public void setReasoningEffort(String reasoningEffort) { this.reasoningEffort = reasoningEffort; }

    /**
     * 归一化后的推理等级：low / medium / high 之一；空、空白或无法识别的值返回空串（默认）。
     * 配置加载阶段会用 {@link #isValidReasoningEffort(String)} 拒绝非法值，这里只做兜底。
     */
    public String resolvedReasoningEffort() {
        String normalized = normalizeReasoningEffort(reasoningEffort);
        return normalized == null ? "" : normalized;
    }

    /** 可选等级集合（默认不在此列，由空串表示）。 */
    public static final List<String> REASONING_EFFORTS = List.of("low", "medium", "high");

    /** 值是否合法：空/空白表示默认；否则必须是 low/medium/high（大小写不敏感）。 */
    public static boolean isValidReasoningEffort(String value) {
        if (value == null || value.isBlank()) return true;
        return REASONING_EFFORTS.contains(value.trim().toLowerCase(java.util.Locale.ROOT));
    }

    /** 归一化：空或非法返回空串；否则返回小写 low/medium/high。 */
    public static String normalizeReasoningEffort(String value) {
        if (value == null) return "";
        String v = value.trim().toLowerCase(java.util.Locale.ROOT);
        return REASONING_EFFORTS.contains(v) ? v : "";
    }

    public int getContextWindow() { return contextWindow; }

    public void setContextWindow(int contextWindow) { this.contextWindow = contextWindow; }

    public int getMaxOutputTokens() { return maxOutputTokens; }
    public void setMaxOutputTokens(int maxOutputTokens) { this.maxOutputTokens = maxOutputTokens; }

    public List<String> getModels() { return models == null ? List.of() : models; }

    public void setModels(List<String> models) { this.models = models == null ? new ArrayList<>() : models; }

    public List<String> getAvailableModels() { return availableModels == null ? List.of() : availableModels; }

    public void setAvailableModels(List<String> availableModels) {
        this.availableModels = availableModels == null ? new ArrayList<>() : availableModels;
    }

    /**
     * Records the context window auto-fetched from the provider (layer 2).
     * Pass a value &gt; 0 to cache it; anything else is ignored so a failed
     * fetch never poisons the cache. Called once at client-construction time.
     */
    public void setFetchedContextWindow(int window) {
        if (window > 0) this.fetchedContextWindow = window;
    }

    /**
     * 清掉自动探测的上下文窗口缓存（切换模型时调用）：缓存来自旧模型的 {@code /v1/models}
     * 探测结果，继续沿用会让新模型的 {@link #resolvedContextWindow()} 返回旧窗口。
     */
    public void clearFetchedContextWindow() {
        this.fetchedContextWindow = null;
    }

    /**
     * Resolve the effective context window with four layers of fallback,
     * highest priority first:
     *
     * <ol>
     *   <li>Hand-written {@code context_window} from config (&gt; 0) — always wins.</li>
     *   <li>Value auto-fetched from the provider's models endpoint and cached
     *       via {@link #setFetchedContextWindow(int)} (Anthropic protocol only;
     *       the fetch itself is best-effort and silently degrades on failure).</li>
     *   <li>Built-in model-name → window table (substring match, {@link #windowForModel}).</li>
     *   <li>Conservative default (200k for Claude, 128k otherwise).</li>
     * </ol>
     */
    public int resolvedContextWindow() {
        // Layer 1: explicit config override.
        if (contextWindow > 0) return contextWindow;
        // Layer 2: auto-fetched from the provider (cached at client creation).
        Integer fetched = fetchedContextWindow;
        if (fetched != null && fetched > 0) return fetched;
        // Layers 3 + 4: built-in table, then conservative default.
        return windowForModel(model);
    }

    /**
     * Built-in "model name → context window" lookup (layers 3 and 4).
     * Matches by substring, from most specific to most generic. The values are
     * sensible starting points only — they may drift as vendors update models,
     * so when a value is wrong set {@code context_window} in config to override.
     *
     * @param model the model id (may be {@code null})
     * @return a context window size in tokens; never 0
     */
    public static int windowForModel(String model) {
        String m = model == null ? "" : model.toLowerCase();
        // Most specific first.
        if (m.contains("1m") || m.contains("-1m")) return 1_000_000; // explicit 1M-context variants
        if (m.contains("gpt-4.1")) return 1_000_000;
        if (m.contains("gpt-4o")) return 128_000;
        if (m.contains("gpt-4-turbo")) return 128_000;
        if (m.contains("o1") || m.contains("o3") || m.contains("o4")) return 200_000; // OpenAI reasoning models
        if (m.contains("gpt-3.5")) return 16_385;
        if (m.contains("claude")) return 200_000;
        return 128_000; // conservative default
    }

    public int resolvedMaxOutputTokens() {
        if (maxOutputTokens > 0) return maxOutputTokens;
        return thinking ? 64_000 : 8192;
    }

    /**
     * 解析生效的 API Key，优先级：config 明文 {@code api_key}（旧兼容）&gt; 系统凭据存储
     * （按 provider name 索引）&gt; {@code api_key_env} &gt; 协议默认环境变量。
     * 每次调用都实时查询凭据存储，配置热重载因此能看到钥匙串的新增/删除。
     */
    public String resolvedApiKey() {
        if (apiKey != null && !apiKey.isBlank()) return apiKey;
        // 钥匙串 / DPAPI / 加密文件：已存则优先于环境变量（用户显式保存的密钥优先）
        String stored = storedKey();
        if (stored != null) return stored;
        // 显式配置的环境变量名优先于协议默认环境变量（桌面端“推荐预设”只存变量名）。
        if (apiKeyEnv != null && !apiKeyEnv.isBlank()) {
            String named = System.getenv(apiKeyEnv.trim());
            if (named != null && !named.isBlank()) return named.trim();
        }
        String envVar = ENV_KEY_MAP.get(protocol);
        if (envVar == null) return "";
        String val = System.getenv(envVar);
        return val != null ? val : "";
    }
}
