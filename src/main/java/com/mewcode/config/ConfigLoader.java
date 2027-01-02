package com.mewcode.config;

import com.mewcode.bot.BotChannel;
import com.mewcode.bot.BotSettings;
import com.mewcode.plugin.PluginManager;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.Constructor;
import org.yaml.snakeyaml.introspector.Property;
import org.yaml.snakeyaml.introspector.PropertyUtils;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFileAttributeView;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

public class ConfigLoader {

    private static final Set<String> VALID_PROTOCOLS = Set.of("anthropic", "openai", "openai-compat");
    private static final Set<String> VALID_BOT_TYPES = Set.of("feishu", "lark", "wecom", "onebot", "generic");
    private static final Pattern BOT_CHANNEL_NAME = Pattern.compile("[a-z0-9][a-z0-9_-]{0,31}");
    /** 企业微信 EncodingAESKey：43 位 Base64 字符（解码后 32 字节，运行时补 "=" 再解）。 */
    private static final Pattern BOT_ENCODING_AES_KEY = Pattern.compile("[A-Za-z0-9+/]{43}");

    public static AppConfig load(String path) throws ConfigException {
        if (path != null && !path.isEmpty()) {
            var cfg = loadSingleFile(Path.of(path));
            applyPluginTrust(cfg);
            PluginManager.applyToConfig(cfg);
            validate(cfg);
            tightenPermissions(Path.of(path));
            return cfg;
        }

        var cwd = Path.of(System.getProperty("user.dir"));
        var home = Path.of(System.getProperty("user.home"));
        var candidates = List.of(
                home.resolve(".mewcode").resolve("config.yaml"),
                cwd.resolve(".mewcode").resolve("config.yaml"),
                cwd.resolve(".mewcode").resolve("config.local.yaml")
        );

        AppConfig merged = null;
        for (var p : candidates) {
            if (!Files.exists(p)) continue;
            var layer = loadSingleFile(p);
            if (merged == null) {
                merged = layer;
            } else {
                mergeConfig(merged, layer);
            }
        }

        if (merged == null) {
            throw new ConfigException(
                    "No config file found. Expected .mewcode/config.yaml in project or ~/.mewcode/config.yaml");
        }

        applyPluginTrust(merged);
        PluginManager.applyToConfig(merged);
        validate(merged);
        for (var p : candidates) {
            if (Files.exists(p)) tightenPermissions(p);
        }
        return merged;
    }

    /**
     * 尽量把配置文件权限收紧为 0600（仅 POSIX 文件系统；Windows/无权限/异常时静默跳过）。
     * 配置可能包含 API Key、机器人密钥等敏感信息，加载成功后主动收口。
     */
    private static void tightenPermissions(Path configPath) {
        try {
            if (configPath == null || !Files.isRegularFile(configPath)) return;
            if (!Files.getFileStore(configPath).supportsFileAttributeView(PosixFileAttributeView.class)) return;
            Files.setPosixFilePermissions(configPath, PosixFilePermissions.fromString("rw-------"));
        } catch (Exception ignored) {
            // 权限收紧失败不影响配置加载
        }
    }

    /**
     * 远程（桌面端）启动用：允许“尚未配置模型服务”时先起来（欢迎页/设置页可用），
     * 仅当配置文件不存在或 providers 为空时返回空的 AppConfig；配置内容有错仍抛出，
     * 避免把坏配置静默吞掉。TUI / -p 模式仍走 {@link #load(String)} 严格校验。
     */
    public static AppConfig loadForRemote(String path) throws ConfigException {
        try {
            return load(path);
        } catch (ConfigException e) {
            String msg = e.getMessage();
            if (msg != null
                    && (msg.startsWith("No providers configured")
                    || msg.startsWith("No config file found"))) {
                AppConfig empty = new AppConfig();
                empty.setProviders(List.of());
                return empty;
            }
            throw e;
        }
    }

    /** 把 security.plugin_trust 同步给插件管理器（null 表示信任全部本机插件）。 */
    private static void applyPluginTrust(AppConfig cfg) {
        if (cfg == null || cfg.getSecurity() == null) {
            PluginManager.setTrustedPlugins(null);
        } else {
            PluginManager.setTrustedPlugins(cfg.getSecurity().getPluginTrust());
        }
    }

    private static AppConfig loadSingleFile(Path configPath) throws ConfigException {
        if (!Files.exists(configPath)) {
            throw new ConfigException("Config file not found: " + configPath);
        }
        String content;
        try {
            content = Files.readString(configPath);
        } catch (IOException e) {
            throw new ConfigException("Failed to read config " + configPath + ": " + e.getMessage());
        }
        var loaderOptions = new LoaderOptions();
        var constructor = new Constructor(AppConfig.class, loaderOptions);
        constructor.setPropertyUtils(new SnakeCasePropertyUtils());
        var yaml = new Yaml(constructor);
        AppConfig cfg;
        try {
            cfg = yaml.load(content);
        } catch (Exception e) {
            throw new ConfigException("Failed to parse config " + configPath + ": " + e.getMessage());
        }
        if (cfg == null) cfg = new AppConfig();
        return cfg;
    }

    private static void mergeConfig(AppConfig base, AppConfig override) {
        if (override.getProviders() != null && !override.getProviders().isEmpty()) {
            base.setProviders(override.getProviders());
        }
        if (override.getPermissionMode() != null && !override.getPermissionMode().isBlank()) {
            base.setPermissionMode(override.getPermissionMode());
        }
        if (override.getMcpServers() != null && !override.getMcpServers().isEmpty()) {
            var servers = base.getMcpServers() != null
                    ? new ArrayList<>(base.getMcpServers()) : new ArrayList<McpServerConfig>();
            var byName = new java.util.LinkedHashMap<String, Integer>();
            for (int i = 0; i < servers.size(); i++) {
                byName.put(servers.get(i).getName(), i);
            }
            for (var s : override.getMcpServers()) {
                var idx = byName.get(s.getName());
                if (idx != null) {
                    servers.set(idx, s);
                } else {
                    servers.add(s);
                    byName.put(s.getName(), servers.size() - 1);
                }
            }
            base.setMcpServers(servers);
        }
        if (override.getHooks() != null) {
            var hooks = base.getHooks() != null
                    ? new ArrayList<>(base.getHooks()) : new ArrayList<HookConfig>();
            hooks.addAll(override.getHooks());
            base.setHooks(hooks);
        }
        // 沙箱配置：override 层级可以覆盖
        if (override.getSandbox() != null) {
            if (base.getSandbox() == null) {
                base.setSandbox(override.getSandbox());
            } else {
                if (override.getSandbox().isEnabled()) base.getSandbox().setEnabled(true);
                if (override.getSandbox().isNetworkEnabled()) base.getSandbox().setNetworkEnabled(true);
            }
        }
        // 附件治理配置：override 层级逐键覆盖（缺省键保留 base 的值）
        if (override.getAttachments() != null) {
            if (base.getAttachments() == null) {
                base.setAttachments(override.getAttachments());
            } else {
                if (override.getAttachments().getMaxWorkspaceBytes() != null) {
                    base.getAttachments().setMaxWorkspaceBytes(
                            override.getAttachments().getMaxWorkspaceBytes());
                }
                if (override.getAttachments().getMaxSessionBytes() != null) {
                    base.getAttachments().setMaxSessionBytes(
                            override.getAttachments().getMaxSessionBytes());
                }
            }
        }
        // 代理配置：override 层级逐键覆盖（缺省键保留 base 的值）
        if (override.getProxy() != null) {
            if (base.getProxy() == null) {
                base.setProxy(override.getProxy());
            } else {
                if (override.getProxy().getEnabled() != null) {
                    base.getProxy().setEnabled(override.getProxy().getEnabled());
                }
                if (!isBlank(override.getProxy().getHost())) {
                    base.getProxy().setHost(override.getProxy().getHost());
                }
                if (override.getProxy().getPort() != null) {
                    base.getProxy().setPort(override.getProxy().getPort());
                }
                if (override.getProxy().getNoProxy() != null) {
                    base.getProxy().setNoProxy(override.getProxy().getNoProxy());
                }
            }
        }
        if (override.isEnableCoordinatorMode()) {
            base.setEnableCoordinatorMode(true);
        }
        // enableFork 默认开着，所以这里不能用「为真才覆盖」那套写法，
        // 否则配置里写 false 会被当成没写，永远关不掉。
        if (override.getEnableFork() != null) {
            base.setEnableFork(override.getEnableFork());
        }
        // enableSubagents 默认开着，同样必须显式 false 才能覆盖。
        if (override.getEnableSubagents() != null) {
            base.setEnableSubagents(override.getEnableSubagents());
        }
        if (override.getMaxSubagentDepth() != null) {
            base.setMaxSubagentDepth(override.getMaxSubagentDepth());
        }
        mergeBots(base, override);
        mergeSecurity(base, override);
    }

    /** security 逐键深合并：override 中非 null 的字段覆盖 base。 */
    private static void mergeSecurity(AppConfig base, AppConfig override) {
        var over = override.getSecurity();
        if (over == null) return;
        if (base.getSecurity() == null) {
            base.setSecurity(over);
            return;
        }
        var t = base.getSecurity();
        if (over.getAllowRemote() != null) t.setAllowRemote(over.getAllowRemote());
        if (!isBlank(over.getBindHost())) t.setBindHost(over.getBindHost());
        if (!isBlank(over.getTlsCert())) t.setTlsCert(over.getTlsCert());
        if (!isBlank(over.getTlsKey())) t.setTlsKey(over.getTlsKey());
        if (over.getAuditLog() != null) t.setAuditLog(over.getAuditLog());
        if (over.getRateLimitRequests() != null) t.setRateLimitRequests(over.getRateLimitRequests());
        if (over.getRateLimitWindowSeconds() != null) {
            t.setRateLimitWindowSeconds(over.getRateLimitWindowSeconds());
        }
        if (over.getPluginTrust() != null) t.setPluginTrust(new ArrayList<>(over.getPluginTrust()));
        if (!isBlank(over.getBackupEncryption())) t.setBackupEncryption(over.getBackupEncryption());
        if (over.getProtectSensitiveFiles() != null) {
            t.setProtectSensitiveFiles(over.getProtectSensitiveFiles());
        }
        if (over.getCorsOrigins() != null) t.setCorsOrigins(new ArrayList<>(over.getCorsOrigins()));
    }

    /**
     * bots 深合并：enabled（仅显式配置时）/default_project 按层覆盖；
     * channels 按 name 合并（同名渠道逐字段覆盖，新渠道追加）。
     */
    private static void mergeBots(AppConfig base, AppConfig override) {
        var over = override.getBots();
        if (over == null) return;
        if (base.getBots() == null) {
            base.setBots(over);
            return;
        }
        var target = base.getBots();
        if (over.hasExplicitEnabled()) {
            target.setEnabled(over.isEnabled());
        }
        if (!isBlank(over.getDefaultProject())) {
            target.setDefaultProject(over.getDefaultProject());
        }
        if (over.getChannels() == null || over.getChannels().isEmpty()) return;
        var merged = new ArrayList<BotChannel>();
        var byName = new LinkedHashMap<String, BotChannel>();
        if (target.getChannels() != null) {
            for (var ch : target.getChannels()) {
                if (ch == null) continue;
                merged.add(ch);
                if (ch.getName() != null) byName.put(ch.getName(), ch);
            }
        }
        for (var overCh : over.getChannels()) {
            if (overCh == null) continue;
            var existing = overCh.getName() == null ? null : byName.get(overCh.getName());
            if (existing == null) {
                merged.add(overCh);
                if (overCh.getName() != null) byName.put(overCh.getName(), overCh);
            } else {
                mergeBotChannel(existing, overCh);
            }
        }
        target.setChannels(merged);
    }

    private static void mergeBotChannel(BotChannel base, BotChannel over) {
        if (!isBlank(over.getType())) base.setType(over.getType());
        if (over.hasExplicitEnabled()) base.setEnabled(over.isEnabled());
        if (over.getWebhookUrl() != null) base.setWebhookUrl(over.getWebhookUrl());
        if (over.getSecret() != null) base.setSecret(over.getSecret());
        if (over.getApiUrl() != null) base.setApiUrl(over.getApiUrl());
        if (over.getToken() != null) base.setToken(over.getToken());
        if (over.getVerificationToken() != null) base.setVerificationToken(over.getVerificationToken());
        if (over.getEncryptKey() != null) base.setEncryptKey(over.getEncryptKey());
        if (over.getEncodingAesKey() != null) base.setEncodingAesKey(over.getEncodingAesKey());
        if (over.getCorpId() != null) base.setCorpId(over.getCorpId());
        if (over.getProject() != null) base.setProject(over.getProject());
        if (over.hasExplicitAllowFrom() && over.getAllowFrom() != null) {
            base.setAllowFrom(over.getAllowFrom());
        }
    }

    private static void validate(AppConfig cfg) throws ConfigException {
        // 附件配额：可选配置，出现时必须是正整数（0/负数报错，而不是静默当成无限制）
        var attachments = cfg.getAttachments();
        if (attachments != null) {
            if (attachments.getMaxWorkspaceBytes() != null
                    && attachments.getMaxWorkspaceBytes() <= 0) {
                throw new ConfigException(
                        "attachments.max_workspace_bytes must be positive, got "
                                + attachments.getMaxWorkspaceBytes());
            }
            if (attachments.getMaxSessionBytes() != null
                    && attachments.getMaxSessionBytes() <= 0) {
                throw new ConfigException(
                        "attachments.max_session_bytes must be positive, got "
                                + attachments.getMaxSessionBytes());
            }
        }
        validateSecurity(cfg);
        validateBots(cfg);
        var providers = cfg.getProviders();
        // 代理配置：启用时必须填 host 与合法 port；非法端口即使未启用也报错，避免静默忽略。
        var proxy = cfg.getProxy();
        if (proxy != null) {
            boolean proxyEnabled = Boolean.TRUE.equals(proxy.getEnabled())
                    || (proxy.getEnabled() == null && !isBlank(proxy.getHost()));
            if (proxyEnabled) {
                if (isBlank(proxy.getHost())) {
                    throw new ConfigException("proxy.host is required when proxy is enabled");
                }
                if (proxy.getPort() == null || proxy.getPort() < 1 || proxy.getPort() > 65535) {
                    throw new ConfigException(
                            "proxy.port must be between 1 and 65535, got " + proxy.getPort());
                }
            } else if (proxy.getPort() != null
                    && (proxy.getPort() < 1 || proxy.getPort() > 65535)) {
                throw new ConfigException(
                        "proxy.port must be between 1 and 65535, got " + proxy.getPort());
            }
        }
        if (providers == null || providers.isEmpty()) {
            throw new ConfigException("No providers configured");
        }
        if (cfg.getMaxSubagentDepth() != null
                && (cfg.getMaxSubagentDepth() < 0 || cfg.getMaxSubagentDepth() > 5)) {
            throw new ConfigException(
                    "max_subagent_depth must be between 0 and 5, got " + cfg.getMaxSubagentDepth());
        }
        for (int i = 0; i < providers.size(); i++) {
            var p = providers.get(i);
            if (p == null) {
                throw new ConfigException("Provider #%d: is null".formatted(i + 1));
            }
            var missing = new ArrayList<String>();

            if (isBlank(p.getName())) missing.add("name");
            if (isBlank(p.getProtocol())) missing.add("protocol");
            if (isBlank(p.getBaseUrl())) missing.add("base_url");
            if (isBlank(p.getModel())) missing.add("model");

            if (!missing.isEmpty()) {
                throw new ConfigException(
                        "Provider #%d: missing fields: %s".formatted(i + 1, String.join(", ", missing))
                );
            }

            if (!VALID_PROTOCOLS.contains(p.getProtocol())) {
                throw new ConfigException(
                        "Provider #%d: invalid protocol '%s', must be one of: anthropic, openai, openai-compat"
                                .formatted(i + 1, p.getProtocol())
                );
            }

            if (!ProviderConfig.isValidReasoningEffort(p.getReasoningEffort())) {
                throw new ConfigException(
                        "Provider #%d: invalid reasoning_effort '%s', must be one of: low, medium, high"
                                .formatted(i + 1, p.getReasoningEffort())
                );
            }

            // API Key 校验：明文 api_key / 系统凭据存储（按 provider name）/ api_key_env /
            // 协议默认 env 至少有一个能解析出非空密钥；否则拒绝保存/热重载（旧配置带明文 key 不受影响）。
            if (isBlank(p.resolvedApiKey())) {
                throw new ConfigException(
                        "Provider #%d (%s): missing API key; set api_key, save it to the credential store, or configure api_key_env"
                                .formatted(i + 1, p.getName())
                );
            }
        }
    }

    private static void validateSecurity(AppConfig cfg) throws ConfigException {
        var sec = cfg.getSecurity();
        if (sec == null) return;
        String bindHost = sec.getBindHost() == null ? "" : sec.getBindHost().trim();
        if (!bindHost.isEmpty()) {
            boolean loopback = "127.0.0.1".equals(bindHost) || "localhost".equalsIgnoreCase(bindHost)
                    || "::1".equals(bindHost);
            if (!loopback && !sec.allowRemoteEnabled()) {
                throw new ConfigException("security.bind_host '" + bindHost
                        + "' requires security.allow_remote: true");
            }
        }
        boolean hasCert = !isBlank(sec.getTlsCert());
        boolean hasKey = !isBlank(sec.getTlsKey());
        if (hasCert != hasKey) {
            throw new ConfigException("security.tls_cert and security.tls_key must be configured together");
        }
        if (sec.getRateLimitRequests() != null && sec.getRateLimitRequests() < 0) {
            throw new ConfigException("security.rate_limit_requests must be >= 0, got "
                    + sec.getRateLimitRequests());
        }
        if (sec.getRateLimitWindowSeconds() != null && sec.getRateLimitWindowSeconds() <= 0) {
            throw new ConfigException("security.rate_limit_window_seconds must be > 0, got "
                    + sec.getRateLimitWindowSeconds());
        }
        String backupEnc = sec.backupEncryptionPolicy();
        if (!"optional".equals(backupEnc) && !"required".equals(backupEnc) && !"off".equals(backupEnc)) {
            throw new ConfigException("security.backup_encryption must be optional|required|off, got '"
                    + sec.getBackupEncryption() + "'");
        }
        if (sec.getPluginTrust() != null) {
            var seen = new java.util.LinkedHashSet<String>();
            for (String name : sec.getPluginTrust()) {
                if (name == null || name.isBlank()) {
                    throw new ConfigException("security.plugin_trust 不能包含空插件名");
                }
                if (!seen.add(name.trim())) {
                    throw new ConfigException("security.plugin_trust 中插件名重复: " + name);
                }
            }
        }
    }

    private static void validateBots(AppConfig cfg) throws ConfigException {
        var bots = cfg.getBots();
        if (bots == null) return;
        var channels = bots.getChannels();
        if (channels == null) return;
        var seen = new LinkedHashSet<String>();
        for (int i = 0; i < channels.size(); i++) {
            var ch = channels.get(i);
            String where = "bots.channels[" + i + "]";
            if (ch == null) {
                throw new ConfigException(where + " 不能为空");
            }
            String name = ch.getName() == null ? "" : ch.getName().trim();
            if (name.isEmpty()) {
                throw new ConfigException(where + ".name 不能为空");
            }
            if (!BOT_CHANNEL_NAME.matcher(name).matches()) {
                throw new ConfigException(where + ".name 非法：'" + name
                        + "' 必须匹配 [a-z0-9][a-z0-9_-]{0,31}");
            }
            if (!seen.add(name)) {
                throw new ConfigException("bots.channels 中渠道名重复: " + name);
            }
            String rawType = ch.getType() == null ? "" : ch.getType().trim();
            String type = rawType.toLowerCase(Locale.ROOT);
            if (!VALID_BOT_TYPES.contains(type)) {
                throw new ConfigException(where + "（" + name + "）type 非法：'" + rawType
                        + "'，必须为 feishu|lark|wecom|onebot|generic 之一");
            }
            if ("onebot".equals(type)) {
                if (isBlank(ch.getApiUrl())) {
                    throw new ConfigException(where + "（" + name
                            + "）缺少 api_url：onebot 渠道需要 http(s) 的 api_url");
                }
                if (!isHttpUrl(ch.getApiUrl())) {
                    throw new ConfigException(where + "（" + name + "）api_url 非法：必须是 http(s) 地址");
                }
            } else {
                if (isBlank(ch.getWebhookUrl())) {
                    throw new ConfigException(where + "（" + name
                            + "）缺少 webhook_url：该类型渠道需要 http(s) 的 webhook_url");
                }
                if (!isHttpUrl(ch.getWebhookUrl())) {
                    throw new ConfigException(where + "（" + name + "）webhook_url 非法：必须是 http(s) 地址");
                }
            }
            if (ch.isEnabled() && isBlank(ch.getToken())) {
                throw new ConfigException(where + "（" + name
                        + "）已启用但缺少 token：入站鉴权要求 token 非空（fail-closed）");
            }
            // 平台官方回调安全字段（均可选；不强制启用时必须配置，文档建议）。
            // encrypt_key / verification_token：任意非空字符串即可（空白视为未配置），无需额外格式校验。
            // corp_id：字符串；配置后运行时用于校验企微解密结果的 receiveid。
            String corpId = ch.getCorpId();
            if (corpId != null && !corpId.isBlank() && !corpId.equals(corpId.trim())) {
                throw new ConfigException(where + "（" + name
                        + "）corp_id 非法：必须是不含首尾空白的字符串");
            }
            String aesKey = ch.getEncodingAesKey();
            if (aesKey != null && !aesKey.isBlank()) {
                if (!BOT_ENCODING_AES_KEY.matcher(aesKey).matches()) {
                    throw new ConfigException(where + "（" + name
                            + "）encoding_aes_key 非法：企业微信 EncodingAESKey 必须为 43 位 Base64 字符");
                }
                try {
                    byte[] decoded = Base64.getDecoder().decode(aesKey + "=");
                    if (decoded.length != 32) {
                        throw new IllegalArgumentException("decoded length=" + decoded.length);
                    }
                } catch (IllegalArgumentException e) {
                    throw new ConfigException(where + "（" + name
                            + "）encoding_aes_key 非法：Base64 解码后应为 32 字节");
                }
            }
        }
    }

    private static boolean isHttpUrl(String s) {
        if (isBlank(s)) return false;
        try {
            URI uri = URI.create(s.trim());
            String scheme = uri.getScheme();
            if (scheme == null) return false;
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return false;
            return uri.getHost() != null && !uri.getHost().isBlank();
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isBlank(String s) {
        return s == null || s.isBlank();
    }

    private static class SnakeCasePropertyUtils extends PropertyUtils {

        @Override
        public Property getProperty(Class<?> type, String name) {
            String camel = snakeToCamel(name);
            return super.getProperty(type, camel);
        }

        private static String snakeToCamel(String snake) {
            if (!snake.contains("_")) return snake;
            var sb = new StringBuilder();
            boolean upper = false;
            for (char c : snake.toCharArray()) {
                if (c == '_') {
                    upper = true;
                } else {
                    sb.append(upper ? Character.toUpperCase(c) : c);
                    upper = false;
                }
            }
            return sb.toString();
        }
    }

    public static class ConfigException extends Exception {
        public ConfigException(String message) {
            super(message);
        }
    }
}
