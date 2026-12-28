package com.mewcode.config;

/**
 * YAML {@code proxy:} 节点：应用级 HTTP 代理配置。
 *
 * <p>{@code enabled} 为 {@code null} 时：写了 host 视为启用，否则交给环境变量回退；
 * {@code enabled: false} 显式关闭（即使环境里设置了 HTTPS_PROXY）。
 * {@code no_proxy} 支持逗号分隔的主机/域名后缀，默认始终绕过 localhost/127.0.0.1/::1。
 */
public class ProxyYamlConfig {

    private Boolean enabled;
    private String host;
    private Integer port;
    private String noProxy;

    public Boolean getEnabled() { return enabled; }
    public void setEnabled(Boolean enabled) { this.enabled = enabled; }

    public String getHost() { return host; }
    public void setHost(String host) { this.host = host; }

    public Integer getPort() { return port; }
    public void setPort(Integer port) { this.port = port; }

    public String getNoProxy() { return noProxy; }
    public void setNoProxy(String noProxy) { this.noProxy = noProxy; }
}
