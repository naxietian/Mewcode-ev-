package com.mewcode.config;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.SocketAddress;
import java.net.URI;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 应用级 HTTP 代理：解析 {@code proxy:} 配置与环境变量，安装到 JVM 默认
 * {@link ProxySelector} 并同步系统属性。LLM 客户端（JDK HttpClient / OkHttp SDK）、
 * Hook / Skill 下载与 MCP HTTP 都走 JVM 默认选路，因此无需逐个客户端改造即可生效。
 *
 * <p>解析顺序：配置文件显式 {@code enabled: false} → 关闭；配置文件启用（enabled 为 true，
 * 或 enabled 未写但填了 host）→ 使用配置；否则回退环境变量
 * {@code MEWCODE_PROXY} / {@code HTTPS_PROXY} / {@code HTTP_PROXY} / {@code ALL_PROXY}
 * （大小写均可）。{@code NO_PROXY} / {@code MEWCODE_NO_PROXY} 与配置 {@code no_proxy}
 * 共同组成绕过列表；localhost、127.0.0.1、::1 始终绕过。
 */
public final class NetworkProxy {

    /** 生效代理设置；{@code source} 为 {@code config} / {@code env} / {@code none}。 */
    public record Settings(boolean enabled, String host, int port, List<String> noProxy, String source) {
        public Settings {
            host = host == null ? "" : host;
            noProxy = noProxy == null ? List.of() : List.copyOf(noProxy);
            source = source == null ? "none" : source;
        }

        public static Settings disabled(String source) {
            return new Settings(false, "", 0, List.of(), source);
        }
    }

    private static final List<String> ALWAYS_BYPASS = List.of("localhost", "127.0.0.1", "::1", "[::1]");

    private static volatile Settings current = Settings.disabled("none");

    private static final ProxySelector SELECTOR = new ProxySelector() {
        @Override
        public List<Proxy> select(URI uri) {
            Settings s = current;
            String host = uri == null ? null : uri.getHost();
            if (!s.enabled() || host == null || host.isBlank() || bypasses(s, host)) {
                return List.of(Proxy.NO_PROXY);
            }
            return List.of(new Proxy(Proxy.Type.HTTP, new InetSocketAddress(s.host(), s.port())));
        }

        @Override
        public void connectFailed(URI uri, SocketAddress sa, IOException ioe) {
            // 由具体客户端处理失败与重试。
        }
    };

    private NetworkProxy() {}

    /** 把应用代理选择器安装为 JVM 默认（服务启动最早时机调用一次即可）。 */
    public static void install() {
        if (ProxySelector.getDefault() != SELECTOR) {
            ProxySelector.setDefault(SELECTOR);
        }
    }

    /** 按配置与环境变量解析并应用代理（启动加载配置后、热重载后调用）；返回生效设置。 */
    public static synchronized Settings configure(AppConfig config) {
        Settings resolved = resolve(config == null ? null : config.getProxy(), System.getenv());
        apply(resolved);
        return resolved;
    }

    /** 回滚到先前保存的代理设置（热重载构建阶段失败时调用）。 */
    public static synchronized void restore(Settings previous) {
        apply(previous == null ? Settings.disabled("none") : previous);
    }

    /** 当前生效的代理设置。 */
    public static Settings current() {
        return current;
    }

    /** 给客户端显式传入的代理选择器（与 JVM 默认一致；便于需要显式配置的客户端使用）。 */
    public static ProxySelector selector() {
        return SELECTOR;
    }

    /** 生成 {@code GET /config/current} / 前端使用的代理状态对象。 */
    public static Map<String, Object> describe() {
        Settings s = current;
        java.util.LinkedHashMap<String, Object> out = new java.util.LinkedHashMap<>();
        out.put("enabled", s.enabled());
        out.put("host", s.host());
        out.put("port", s.port());
        out.put("noProxy", String.join(",", s.noProxy()));
        out.put("source", s.source());
        return out;
    }

    /** 纯解析（可测试）：先看配置文件，再回退环境变量。 */
    static Settings resolve(ProxyYamlConfig cfg, Map<String, String> env) {
        Map<String, String> e = env == null ? Map.of() : env;
        String envNoProxy = firstNonBlank(e, "MEWCODE_NO_PROXY", "NO_PROXY", "no_proxy");
        if (cfg != null) {
            boolean explicitOn = Boolean.TRUE.equals(cfg.getEnabled());
            boolean explicitOff = Boolean.FALSE.equals(cfg.getEnabled());
            boolean hostGiven = cfg.getHost() != null && !cfg.getHost().isBlank();
            if (explicitOff) {
                return Settings.disabled("config");
            }
            if (explicitOn || (cfg.getEnabled() == null && hostGiven)) {
                if (!hostGiven || cfg.getPort() == null) {
                    // 校验阶段本应拦住；直接调用时按未配置处理，避免带着坏代理启动。
                    return Settings.disabled("config");
                }
                String noProxy = cfg.getNoProxy() != null ? cfg.getNoProxy() : envNoProxy;
                return new Settings(true, cfg.getHost().trim(), cfg.getPort(),
                        parseNoProxy(noProxy), "config");
            }
        }

        String raw = firstNonBlank(e, "MEWCODE_PROXY", "HTTPS_PROXY", "https_proxy",
                "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy");
        if (raw == null) {
            return Settings.disabled("none");
        }
        HostPort hp = parseProxyUrl(raw);
        if (hp == null) {
            return Settings.disabled("env");
        }
        return new Settings(true, hp.host(), hp.port(), parseNoProxy(envNoProxy), "env");
    }

    private static void apply(Settings s) {
        current = s;
        install();
        if (s.enabled()) {
            System.setProperty("http.proxyHost", s.host());
            System.setProperty("http.proxyPort", String.valueOf(s.port()));
            System.setProperty("https.proxyHost", s.host());
            System.setProperty("https.proxyPort", String.valueOf(s.port()));
            System.setProperty("http.nonProxyHosts", nonProxyHostsProperty(s.noProxy()));
            System.setProperty("https.nonProxyHosts", nonProxyHostsProperty(s.noProxy()));
        } else {
            System.clearProperty("http.proxyHost");
            System.clearProperty("http.proxyPort");
            System.clearProperty("https.proxyHost");
            System.clearProperty("https.proxyPort");
            System.clearProperty("http.nonProxyHosts");
            System.clearProperty("https.nonProxyHosts");
        }
    }

    /** 供测试恢复默认状态。 */
    static synchronized void resetForTest() {
        apply(Settings.disabled("none"));
    }

    private static String nonProxyHostsProperty(List<String> noProxy) {
        List<String> parts = new ArrayList<>();
        for (String p : noProxy) {
            if ("*".equals(p)) return "*";
            if (p.startsWith("*.")) {
                parts.add(p);
                continue;
            }
            String base = p.startsWith(".") ? p.substring(1) : p;
            parts.add(base);
            // 不带点的域名同时写 *.domain 以覆盖子域（Java 的非代理属性不做后缀匹配）
            if (!base.contains(":") && !base.contains("*")) {
                parts.add("*." + base);
            }
        }
        // Java 的 http.nonProxyHosts 用 | 分隔，支持前导/尾随 *；::1 在属性里不加方括号。
        return String.join("|", parts);
    }

    private static List<String> parseNoProxy(String raw) {
        java.util.LinkedHashSet<String> out = new java.util.LinkedHashSet<>(ALWAYS_BYPASS);
        if (raw != null) {
            for (String piece : raw.split("[,;\\s]+")) {
                String p = piece.trim();
                if (p.isEmpty()) continue;
                out.add(p);
            }
        }
        return List.copyOf(out);
    }

    private static boolean bypasses(Settings s, String host) {
        String h = host.toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) {
            h = h.substring(1, h.length() - 1);
        }
        for (String patternRaw : s.noProxy()) {
            String p = patternRaw.trim().toLowerCase(Locale.ROOT);
            if (p.isEmpty()) continue;
            if ("*".equals(p)) return true;
            // 去掉可能带的端口与协议
            if (p.contains("://")) {
                int i = p.indexOf("://");
                p = p.substring(i + 3);
            }
            int slash = p.indexOf('/');
            if (slash >= 0) p = p.substring(0, slash);
            if (p.startsWith("[")) {
                int end = p.indexOf(']');
                if (end > 0) p = p.substring(1, end);
            } else {
                int colon = p.lastIndexOf(':');
                if (colon > 0 && p.indexOf(':') == colon) p = p.substring(0, colon);
            }
            if (p.startsWith("*.")) {
                String suffix = p.substring(1); // ".example.com"
                if (h.endsWith(suffix) || h.equals(p.substring(2))) return true;
            } else if (p.startsWith(".")) {
                if (h.endsWith(p) || h.equals(p.substring(1))) return true;
            } else if (h.equals(p) || h.endsWith("." + p)) {
                // NO_PROXY 里不带点的域名按惯例同时匹配子域（example.com 覆盖 api.example.com）
                return true;
            }
        }
        return false;
    }

    private record HostPort(String host, int port) {}

    /** 解析 {@code http://host:port} / {@code host:port}；不支持或缺少端口返回 null。 */
    private static HostPort parseProxyUrl(String raw) {
        String s = raw.trim();
        if (s.isEmpty()) return null;
        int scheme = s.indexOf("://");
        if (scheme >= 0) {
            String proto = s.substring(0, scheme).toLowerCase(Locale.ROOT);
            if (!proto.equals("http") && !proto.equals("https")) {
                return null; // 仅支持 HTTP 代理（HTTPS 目标经 CONNECT 隧道）
            }
            s = s.substring(scheme + 3);
        }
        int slash = s.indexOf('/');
        if (slash >= 0) s = s.substring(0, slash);
        int at = s.lastIndexOf('@');
        if (at >= 0) s = s.substring(at + 1); // 暂不支持代理认证，忽略凭据
        String host;
        int port;
        if (s.startsWith("[")) {
            int end = s.indexOf(']');
            if (end < 0) return null;
            host = s.substring(1, end);
            String rest = s.substring(end + 1);
            if (!rest.startsWith(":")) return null;
            try {
                port = Integer.parseInt(rest.substring(1));
            } catch (NumberFormatException ex) {
                return null;
            }
        } else {
            int colon = s.lastIndexOf(':');
            if (colon <= 0) return null;
            host = s.substring(0, colon);
            try {
                port = Integer.parseInt(s.substring(colon + 1));
            } catch (NumberFormatException ex) {
                return null;
            }
        }
        if (host.isBlank() || port < 1 || port > 65535) return null;
        return new HostPort(host, port);
    }

    private static String firstNonBlank(Map<String, String> env, String... keys) {
        for (String k : keys) {
            String v = env.get(k);
            if (v != null && !v.isBlank()) return v.trim();
        }
        return null;
    }
}
