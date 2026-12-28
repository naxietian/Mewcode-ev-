package com.mewcode.bot;

import java.util.ArrayList;
import java.util.List;

/**
 * 单个机器人渠道配置（对应 config.yaml 的 bots.channels[]）。
 */
public class BotChannel {

    private String name;
    private String type;
    private boolean enabled;
    private String webhookUrl;
    private String secret;
    private String apiUrl;
    private String token;
    private String project;
    private List<String> allowFrom = new ArrayList<>();

    /**
     * 记录 enabled 是否被显式配置（YAML 里写了 enabled 或代码里调用过 setter）。
     * 仅用于配置层级深合并：override 未写 enabled 时保留 base 的值。
     */
    private boolean enabledExplicit;

    /** 记录 allow_from 是否被显式配置；合并时 override 未写则保留 base。 */
    private boolean allowFromExplicit;

    public String getName() {
        return name;
    }

    public void setName(String name) {
        this.name = name;
    }

    public String getType() {
        return type;
    }

    public void setType(String type) {
        this.type = type;
    }

    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
        this.enabledExplicit = true;
    }

    /** 非 JavaBean 属性（无 get 前缀），SnakeYAML 不会把它当成配置键。 */
    public boolean hasExplicitEnabled() {
        return enabledExplicit;
    }

    public String getWebhookUrl() {
        return webhookUrl;
    }

    public void setWebhookUrl(String webhookUrl) {
        this.webhookUrl = webhookUrl;
    }

    public String getSecret() {
        return secret;
    }

    public void setSecret(String secret) {
        this.secret = secret;
    }

    public String getApiUrl() {
        return apiUrl;
    }

    public void setApiUrl(String apiUrl) {
        this.apiUrl = apiUrl;
    }

    public String getToken() {
        return token;
    }

    public void setToken(String token) {
        this.token = token;
    }

    public String getProject() {
        return project;
    }

    public void setProject(String project) {
        this.project = project;
    }

    public List<String> getAllowFrom() {
        return allowFrom;
    }

    public void setAllowFrom(List<String> allowFrom) {
        this.allowFrom = allowFrom;
        this.allowFromExplicit = true;
    }

    /** 非 JavaBean 属性（无 get 前缀），SnakeYAML 不会把它当成配置键。 */
    public boolean hasExplicitAllowFrom() {
        return allowFromExplicit;
    }
}
