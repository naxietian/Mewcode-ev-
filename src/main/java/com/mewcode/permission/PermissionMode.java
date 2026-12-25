package com.mewcode.permission;

import com.mewcode.tool.ToolCategory;

public enum PermissionMode {

    DEFAULT,
    ACCEPT_EDITS,
    PLAN,
    BYPASS;

    /**
     * 对外（HTTP / SSE / 桌面端）的稳定线格式：审批模式下拉框与前端状态机都用这组值。
     * 注意 {@link #PLAN} 不是用户可选的审批模式，仅用于服务端状态与 {@code mode} 事件。
     */
    public String wire() {
        return switch (this) {
            case DEFAULT -> "default";
            case ACCEPT_EDITS -> "acceptEdits";
            case PLAN -> "plan";
            case BYPASS -> "bypassPermissions";
        };
    }

    /** 从线格式解析；{@code null}、未知字符串返回 {@code null}（调用方决定如何报错）。 */
    public static PermissionMode fromWire(String wire) {
        if (wire == null) return null;
        return switch (wire) {
            case "default" -> DEFAULT;
            case "acceptEdits" -> ACCEPT_EDITS;
            case "plan" -> PLAN;
            case "bypassPermissions" -> BYPASS;
            default -> null;
        };
    }

    /**
     * 从配置文件 {@code permission_mode} 解析启动审批模式：缺省、未知值或临时的 {@code plan}
     * 一律回退 {@link #DEFAULT}，避免坏配置导致服务起不来或一启动就卡在计划态。
     */
    public static PermissionMode fromConfig(String raw) {
        if (raw == null || raw.isBlank()) return DEFAULT;
        PermissionMode parsed = fromWire(raw.trim());
        if (parsed == null || parsed == PLAN) return DEFAULT;
        return parsed;
    }

    public Decision decide(ToolCategory category) {
        return switch (this) {
            case DEFAULT -> switch (category) {
                case READ -> Decision.ALLOW;
                case WRITE, COMMAND -> Decision.ASK;
            };
            case ACCEPT_EDITS -> switch (category) {
                case READ, WRITE -> Decision.ALLOW;
                case COMMAND -> Decision.ASK;
            };
            case PLAN -> DEFAULT.decide(category);
            case BYPASS -> Decision.ALLOW;
        };
    }

    public enum Decision {
        ALLOW, DENY, ASK
    }
}

