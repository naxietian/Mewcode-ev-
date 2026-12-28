package com.mewcode.config;

import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.Constructor;
import org.yaml.snakeyaml.introspector.Property;
import org.yaml.snakeyaml.introspector.PropertyUtils;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;

public class ConfigLoader {

    private static final Set<String> VALID_PROTOCOLS = Set.of("anthropic", "openai", "openai-compat");

    public static AppConfig load(String path) throws ConfigException {
        if (path != null && !path.isEmpty()) {
            var cfg = loadSingleFile(Path.of(path));
            validate(cfg);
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

        validate(merged);
        return merged;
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
