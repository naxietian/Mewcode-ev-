package com.mewcode.agent;

import java.util.Set;

/**
 * 子智能体（Agent / Team）相关工具的开关策略。
 *
 * <p>关闭后这些工具从模型 tool list 里隐藏，执行层也会拒绝调用；
 * 待办工具（TaskCreate / TaskGet / TaskList / TaskUpdate）不受影响。
 */
public final class SubagentToolPolicy {

    private static final Set<String> SUBAGENT_TOOLS = Set.of(
            "Agent",
            "TeamCreate",
            "TeamDelete",
            "TaskStop",
            "SendMessage",
            "SyntheticOutput"
    );

    private SubagentToolPolicy() {}

    public static boolean isSubagentTool(String name) {
        return name != null && SUBAGENT_TOOLS.contains(name);
    }
}
