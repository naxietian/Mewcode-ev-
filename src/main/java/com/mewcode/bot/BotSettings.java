package com.mewcode.bot;

import java.util.ArrayList;
import java.util.List;

/**
 * 机器人（IM 网关）总配置（对应 config.yaml 的 bots 段）。
 */
public class BotSettings {

    private boolean enabled;
    private String defaultProject;
    private List<BotChannel> channels = new ArrayList<>();

    /** 记录 enabled 是否被显式配置，仅用于跨层配置合并。 */
    private boolean enabledExplicit;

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

    public String getDefaultProject() {
        return defaultProject;
    }

    public void setDefaultProject(String defaultProject) {
        this.defaultProject = defaultProject;
    }

    public List<BotChannel> getChannels() {
        return channels;
    }

    public void setChannels(List<BotChannel> channels) {
        this.channels = channels;
    }
}
