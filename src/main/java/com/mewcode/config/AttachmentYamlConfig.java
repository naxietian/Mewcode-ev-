package com.mewcode.config;

/**
 * 附件治理配置（YAML 顶层 {@code attachments:} 节点）：
 *
 * <pre>
 * attachments:
 *   max_workspace_bytes: 524288000   # 工作区附件库数据文件总量上限，默认 500 MiB
 *   max_session_bytes: 209715200     # 单个会话引用的附件总量上限，默认 200 MiB
 * </pre>
 *
 * <p>两个键都是可选的：缺省或整个 {@code attachments} 节点缺失时使用默认值。值必须为正数
 * （{@link ConfigLoader} 校验），否则启动/热重载时报配置错误。工作区配额按
 * {@code <workDir>/.mewcode/attachments/} 下所有数据文件（不含 {@code <id>.json} 元数据）
 * 的实际字节数计算；单会话配额按该会话日志引用的去重附件 id 的数据字节数计算，在
 * {@code POST /attachments} 与 {@code POST /messages} 两处校验，超限返回 413
 * {@code attachment_workspace_quota_exceeded} / {@code attachment_session_quota_exceeded}。
 *
 * <p>单文件上限（图片 5 MiB / 其他文件 20 MiB）与单条消息引用数上限（12）仍由
 * {@link com.mewcode.session.AttachmentStore} 的独立常量控制，不受这两个键影响。
 */
public class AttachmentYamlConfig {

    /** 默认工作区附件总量上限：500 MiB。 */
    public static final long DEFAULT_MAX_WORKSPACE_BYTES = 500L * 1024 * 1024;
    /** 默认单会话附件引用总量上限：200 MiB。 */
    public static final long DEFAULT_MAX_SESSION_BYTES = 200L * 1024 * 1024;

    private Long maxWorkspaceBytes;
    private Long maxSessionBytes;

    public Long getMaxWorkspaceBytes() {
        return maxWorkspaceBytes;
    }

    public void setMaxWorkspaceBytes(Long maxWorkspaceBytes) {
        this.maxWorkspaceBytes = maxWorkspaceBytes;
    }

    public Long getMaxSessionBytes() {
        return maxSessionBytes;
    }

    public void setMaxSessionBytes(Long maxSessionBytes) {
        this.maxSessionBytes = maxSessionBytes;
    }

    /** 生效的工作区附件总量上限（字节）；未配置时取 {@link #DEFAULT_MAX_WORKSPACE_BYTES}。 */
    public long resolvedMaxWorkspaceBytes() {
        return maxWorkspaceBytes == null ? DEFAULT_MAX_WORKSPACE_BYTES : maxWorkspaceBytes;
    }

    /** 生效的单会话附件上限（字节）；未配置时取 {@link #DEFAULT_MAX_SESSION_BYTES}。 */
    public long resolvedMaxSessionBytes() {
        return maxSessionBytes == null ? DEFAULT_MAX_SESSION_BYTES : maxSessionBytes;
    }
}
