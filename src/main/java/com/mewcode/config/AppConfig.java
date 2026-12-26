package com.mewcode.config;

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

    private boolean enableCoordinatorMode;

    // enableFork 控制省略 subagent_type 时是否走 fork。用包装类型是因为它默认开着，
    // 基本类型 boolean 分不清「配置里没写」和「配置里写了 false」，后者就永远关不掉。
    private Boolean enableFork;

    // 子智能体开关。同样用包装类型：默认开着，要能区分「没写」和「显式写了 false」。
    private Boolean enableSubagents;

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
}
