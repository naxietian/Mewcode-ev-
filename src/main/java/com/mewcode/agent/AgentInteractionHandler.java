package com.mewcode.agent;

/**
 * 子 Agent 与父级界面之间的交互回调：审批（PermissionRequestEvent）与追问
 * （AskUserRequestEvent）。
 *
 * <p>子 Agent（同步、后台、fork、进程内队友）自身没有 UI 通道，遇到需要用户
 * 决策的请求时通过 {@link InteractionRelay} 转发到这里，由宿主决定如何展示
 * 并完成 future。实现方必须在有限时间内完成 future（或由 {@link InteractionRelay}
 * 在无处理器 / 处理器抛异常时按拒绝兜底），否则子 Agent 会一直等待。
 */
public interface AgentInteractionHandler {

    /** 收到一次审批请求；实现方负责展示并完成 {@code event.future()}。 */
    void onPermissionRequest(AgentEvent.PermissionRequestEvent event);

    /** 收到一次用户追问请求；实现方负责展示并完成 {@code event.future()}。 */
    void onAskUserRequest(AgentEvent.AskUserRequestEvent event);
}
