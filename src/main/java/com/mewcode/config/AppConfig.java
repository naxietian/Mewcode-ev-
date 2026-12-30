package com.mewcode.config;

import java.util.ArrayList;
import java.util.List;

public class AppConfig {

    private List<ProviderConfig> providers;
    private String permissionMode;

    private List<McpServerConfig> mcpServers;
    private List<HookConfig> hooks;

    // 沙箱配置（嵌套对象，对应 YAML 中的 sandbox: 节点）
    private SandboxYamlConfig sandbox;

    // 附件治理配置（嵌套对象，对应 YAML 中的 attachments: 节点，见 AttachmentYamlConfig）
    private AttachmentYamlConfig attachments;

    // 应用级 HTTP 代理（嵌套对象，对应 YAML 中的 proxy: 节点，见 ProxyYamlConfig）
    private ProxyYamlConfig proxy;

    // 机器人（IM 网关）配置（嵌套对象，对应 YAML 中的 bots: 节点，见 BotSettings）
    private com.mewcode.bot.BotSettings bots;

    // 安全配置（嵌套对象，对应 YAML 中的 security: 节点，见 SecurityYamlConfig）
    private SecurityYamlConfig security;

    private boolean enableCoordinatorMode;

    // enableFork 控制省略 subagent_type 时是否走 fork。用包装类型是因为它默认开着，
    // 基本类型 boolean 分不清「配置里没写」和「配置里写了 false」，后者就永远关不掉。
    private Boolean enableFork;

    // 子智能体开关。同样用包装类型：默认开着，要能区分「没写」和「显式写了 false」。
    private Boolean enableSubagents;

    // 子智能体递归深度：根 Agent 深度 0，max=1 只允许一层子智能体（默认，保持旧行为），
    // max=2 允许子智能体再派生一层；0 表示禁止派生。缺省按 1 处理。
    private Integer maxSubagentDepth;

    public List<ProviderConfig> getProviders() { return providers; }

    public void setProviders(List<ProviderConfig> providers) { this.providers = providers; }

    public String getPermissionMode() { return permissionMode; }

    public void setPermissionMode(String permissionMode) { this.permissionMode = permissionMode; }

    public List<McpServerConfig> getMcpServers() { return mcpServers; }
    public void setMcpServers(List<McpServerConfig> mcpServers) { this.mcpServers = mcpServers; }

    public List<HookConfig> getHooks() { return hooks; }
    public void setHooks(List<HookConfig> hooks) { this.hooks = hooks; }

    public SandboxYamlConfig getSandbox() { return sandbox; }
    public void setSandbox(SandboxYamlConfig sandbox) { this.sandbox = sandbox; }

    public AttachmentYamlConfig getAttachments() { return attachments; }
    public void setAttachments(AttachmentYamlConfig attachments) { this.attachments = attachments; }

    public ProxyYamlConfig getProxy() { return proxy; }
    public void setProxy(ProxyYamlConfig proxy) { this.proxy = proxy; }

    public com.mewcode.bot.BotSettings getBots() { return bots; }
    public void setBots(com.mewcode.bot.BotSettings bots) { this.bots = bots; }

    public SecurityYamlConfig getSecurity() { return security; }
    public void setSecurity(SecurityYamlConfig security) { this.security = security; }

    /** 安全配置（缺省返回默认值对象，不落盘）。 */
    public SecurityYamlConfig resolvedSecurity() {
        return security == null ? new SecurityYamlConfig() : security;
    }

    /** 工作区附件总量上限（字节）；未配置时取默认 500 MiB。 */
    public long resolvedAttachmentsMaxWorkspaceBytes() {
        return attachments == null ? AttachmentYamlConfig.DEFAULT_MAX_WORKSPACE_BYTES
                : attachments.resolvedMaxWorkspaceBytes();
    }

    /** 单会话附件引用总量上限（字节）；未配置时取默认 200 MiB。 */
    public long resolvedAttachmentsMaxSessionBytes() {
        return attachments == null ? AttachmentYamlConfig.DEFAULT_MAX_SESSION_BYTES
                : attachments.resolvedMaxSessionBytes();
    }

    public boolean isSandboxEnabled() { return sandbox != null && sandbox.isEnabled(); }
    public boolean isSandboxAutoAllow() { return sandbox == null || sandbox.isAutoAllow(); }
    public boolean isSandboxNetworkEnabled() { return sandbox != null && sandbox.isNetworkEnabled(); }

    public boolean isEnableCoordinatorMode() { return enableCoordinatorMode; }
    public void setEnableCoordinatorMode(boolean enableCoordinatorMode) { this.enableCoordinatorMode = enableCoordinatorMode; }

    public Boolean getEnableFork() { return enableFork; }
    public void setEnableFork(Boolean enableFork) { this.enableFork = enableFork; }

    /** fork 是否可用。配置里没写就是开着。 */
    public boolean isForkEnabled() { return enableFork == null || enableFork; }

    public Boolean getEnableSubagents() { return enableSubagents; }
    public void setEnableSubagents(Boolean enableSubagents) { this.enableSubagents = enableSubagents; }

    /** 子智能体是否可用。配置里没写就是开着。 */
    public boolean isSubagentsEnabled() { return enableSubagents == null || enableSubagents; }

    public Integer getMaxSubagentDepth() { return maxSubagentDepth; }
    public void setMaxSubagentDepth(Integer maxSubagentDepth) { this.maxSubagentDepth = maxSubagentDepth; }

    /** 解析后的递归深度上限：缺省 1，范围 0..5（与 ConfigLoader 校验一致）。 */
    public int resolvedMaxSubagentDepth() {
        if (maxSubagentDepth == null) return 1;
        return Math.max(0, Math.min(5, maxSubagentDepth));
    }

    /**
     * 有效协调者模式：协调者与子智能体同时开启才生效。
     * 关闭子智能体后协调者模式自动失效（原始配置值仍保留在 {@link #isEnableCoordinatorMode()}）。
     */
    public boolean effectiveCoordinatorMode() {
        return enableCoordinatorMode && isSubagentsEnabled();
    }

    /**
     * 有效 fork 开关：fork 未被显式关闭、子智能体开启，且未进入有效协调者模式。
     * 协调者模式下由队员机制接管派发，fork 不再生效（原始配置值仍保留在 {@link #isForkEnabled()}）。
     */
    public boolean effectiveForkEnabled() {
        return isForkEnabled() && isSubagentsEnabled() && !effectiveCoordinatorMode();
    }

    /** 当前配置中无效开关组合的中文警告；没有无效组合时返回空列表。 */
    public List<String> switchWarnings() {
        return switchWarnings(enableCoordinatorMode, isForkEnabled(), isSubagentsEnabled());
    }

    /** 按原始三值计算无效组合警告（供配置加载后的启动路径与热重载使用）。 */
    public static List<String> switchWarnings(boolean coordinatorMode, boolean forkEnabled,
                                              boolean subagentsEnabled) {
        List<String> warnings = new ArrayList<>();
        if (coordinatorMode && !subagentsEnabled) {
            warnings.add("配置警告：enable_coordinator_mode 已开启，但 enable_subagents 已关闭，协调者模式不生效");
        } else if (coordinatorMode && forkEnabled) {
            warnings.add("配置警告：enable_coordinator_mode 与 enable_fork 同时开启，"
                    + "协调者优先，fork 不生效（如需 fork 请关闭协调者模式）");
        }
        if (!subagentsEnabled && forkEnabled) {
            warnings.add("配置警告：enable_fork 已开启，但 enable_subagents 已关闭，fork 不生效");
        }
        return warnings;
    }
}
