package com.mewcode.config;

import java.util.ArrayList;
import java.util.List;

/**
 * 安全相关配置（{@code security:} 段）。
 *
 * <p>全部字段可选；缺省行为：仅监听 127.0.0.1、审计开启（写入 ~/.mewcode/audit/）、限流关闭、
 * 敏感文件保护开启、插件信任开启（未配置白名单时信任本机已安装插件）、备份可选密码加密。
 */
public class SecurityYamlConfig {

    /** 是否允许远程访问（true 时默认监听 0.0.0.0，并放开 CORS/Origin 限制）。 */
    private Boolean allowRemote;

    /** 显式绑定地址；仅允许 127.0.0.1/localhost/::1 或 allowRemote=true 时绑 0.0.0.0/::。 */
    private String bindHost;

    /** TLS 证书 PEM（含证书链）路径；与 tlsKey 成对配置后启用 HTTPS。 */
    private String tlsCert;

    /** TLS 私钥 PEM（PKCS#8）路径。 */
    private String tlsKey;

    /** 是否启用审计日志（JSONL 落盘到 ~/.mewcode/audit/ ）。 */
    private Boolean auditLog;

    /** API 限流：窗口内最大请求数；<=0 或未配置表示关闭。 */
    private Integer rateLimitRequests;

    /** 限流窗口秒数，默认 60。 */
    private Integer rateLimitWindowSeconds;

    /** 受信任的插件名列表；未配置时信任本机用户安装的全部插件。 */
    private List<String> pluginTrust;

    /** 备份加密策略：optional（默认，可由请求密码触发）/ required / off。 */
    private String backupEncryption;

    /** 是否保护工作区敏感文件（.env/私钥/.mewcode 等）；默认 true。 */
    private Boolean protectSensitiveFiles;

    /** 额外允许的 CORS/Origin 来源（allowRemote=true 时可选）。 */
    private List<String> corsOrigins;

    public Boolean getAllowRemote() { return allowRemote; }
    public void setAllowRemote(Boolean allowRemote) { this.allowRemote = allowRemote; }

    public String getBindHost() { return bindHost; }
    public void setBindHost(String bindHost) { this.bindHost = bindHost; }

    public String getTlsCert() { return tlsCert; }
    public void setTlsCert(String tlsCert) { this.tlsCert = tlsCert; }

    public String getTlsKey() { return tlsKey; }
    public void setTlsKey(String tlsKey) { this.tlsKey = tlsKey; }

    public Boolean getAuditLog() { return auditLog; }
    public void setAuditLog(Boolean auditLog) { this.auditLog = auditLog; }

    public Integer getRateLimitRequests() { return rateLimitRequests; }
    public void setRateLimitRequests(Integer rateLimitRequests) { this.rateLimitRequests = rateLimitRequests; }

    public Integer getRateLimitWindowSeconds() { return rateLimitWindowSeconds; }
    public void setRateLimitWindowSeconds(Integer rateLimitWindowSeconds) { this.rateLimitWindowSeconds = rateLimitWindowSeconds; }

    public List<String> getPluginTrust() { return pluginTrust; }
    public void setPluginTrust(List<String> pluginTrust) { this.pluginTrust = pluginTrust; }

    public String getBackupEncryption() { return backupEncryption; }
    public void setBackupEncryption(String backupEncryption) { this.backupEncryption = backupEncryption; }

    public Boolean getProtectSensitiveFiles() { return protectSensitiveFiles; }
    public void setProtectSensitiveFiles(Boolean protectSensitiveFiles) { this.protectSensitiveFiles = protectSensitiveFiles; }

    public List<String> getCorsOrigins() { return corsOrigins; }
    public void setCorsOrigins(List<String> corsOrigins) { this.corsOrigins = corsOrigins; }

    public boolean allowRemoteEnabled() { return Boolean.TRUE.equals(allowRemote); }
    /** 审计日志默认开启；显式配置 audit_log: false 才关闭。 */
    public boolean auditLogEnabled() { return auditLog == null || auditLog; }
    public int rateLimitRequestsValue() { return rateLimitRequests == null ? 0 : Math.max(0, rateLimitRequests); }
    public int rateLimitWindowSecondsValue() {
        return rateLimitWindowSeconds == null || rateLimitWindowSeconds <= 0 ? 60 : rateLimitWindowSeconds;
    }
    public boolean protectSensitiveFilesEnabled() {
        return protectSensitiveFiles == null || protectSensitiveFiles;
    }
    public String backupEncryptionPolicy() {
        return backupEncryption == null || backupEncryption.isBlank() ? "optional" : backupEncryption.trim().toLowerCase();
    }
    public List<String> pluginTrustList() {
        return pluginTrust == null ? new ArrayList<>() : new ArrayList<>(pluginTrust);
    }
    public List<String> corsOriginList() {
        return corsOrigins == null ? new ArrayList<>() : new ArrayList<>(corsOrigins);
    }
}
