package com.mewcode.subagent;

import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;

import java.util.HashSet;
import java.util.Set;

/**
 * Filters a {@link ToolRegistry} to produce a restricted registry suitable
 * for a sub-agent. The filtering layers (applied in order) are:
 * <ul>
 *   <li>Layer 1: MCP tools (prefixed with "mcp__") always pass through.</li>
 *   <li>Layer 2: {@code ALWAYS_DISALLOWED} — globally blocked tools
 *       (TaskOutput, ExitPlanMode, EnterPlanMode, Agent, AskUserQuestion,
 *       TaskStop, Workflow).</li>
 *   <li>Layer 3: If the agent is a custom agent, also block
 *       {@code CUSTOM_AGENT_DISALLOWED}.</li>
 *   <li>Layer 4: In async mode, only permit {@code ASYNC_ALLOWED} tools.
 *       However, if the agent is an in-process teammate, also allow "Agent"
 *       and the {@code IN_PROCESS_TEAMMATE_ALLOWED} tools.</li>
 *   <li>Layer 5: Per-spec {@code disallowedTools} exclusion.</li>
 *   <li>Layer 6: Per-spec {@code tools} whitelist intersection
 *       (skipped if null/empty or contains only "*").</li>
 * </ul>
 */
public final class ToolFilter {

    /** Tools that are never available to any sub-agent. */
    private static final Set<String> ALWAYS_DISALLOWED = Set.of(
            "TaskOutput", "ExitPlanMode", "EnterPlanMode",
            "Agent", "AskUserQuestion", "TaskStop", "Workflow"
    );

    /** 自定义 Agent 额外挡掉的工具，目前与全局禁用集相同，独立维护以便将来收得更紧。 */
    private static final Set<String> CUSTOM_AGENT_DISALLOWED = Set.of(
            "TaskOutput", "ExitPlanMode", "EnterPlanMode",
            "Agent", "AskUserQuestion", "TaskStop", "Workflow"
    );

    /** Tools permitted for async (background) sub-agents. */
    private static final Set<String> ASYNC_ALLOWED = Set.of(
            "ReadFile", "WebSearch", "TodoWrite", "Grep", "WebFetch", "Glob",
            "Bash", "EditFile", "WriteFile", "NotebookEdit", "Skill", "LoadSkill",
            "SyntheticOutput", "ToolSearch", "EnterWorktree", "ExitWorktree",
            // ToolSearch 只负责把 schema 读出来，真正调用要靠 mcp_call，
            // 两个得一起放开，否则后台 Agent 读到 schema 也调不动
            "mcp_call"
    );

    /** Extra tools allowed when the agent is an in-process teammate. */
    private static final Set<String> IN_PROCESS_TEAMMATE_ALLOWED = Set.of(
            "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "SendMessage",
            "CronCreate", "CronDelete", "CronList"
    );

    /**
     * 队友在协作工具之外额外被挡掉的工具。组建和解散团队由 Lead 负责，队友只管
     * 干活和相互协调，不参与团队成员管理。
     */
    public static final Set<String> TEAMMATE_DISALLOWED = Set.of("TeamCreate", "TeamDelete");

    private ToolFilter() {}

    /**
     * 队友专用过滤：在常规子 Agent 规则之上，再挡掉团队成员管理工具。
     */
    public static ToolRegistry filterForTeammate(ToolRegistry source, SubAgentSpec spec) {
        ToolRegistry filtered = new ToolRegistry();
        for (Tool tool : filterForAgent(source, spec).listTools()) {
            if (TEAMMATE_DISALLOWED.contains(tool.name())) continue;
            filtered.register(tool);
        }
        return filtered;
    }

    /**
     * Convenience overload that delegates to the full method with
     * {@code isAsync=false}, {@code isCustom=false}, {@code isInProcessTeammate=false}.
     */
    public static ToolRegistry filterForAgent(ToolRegistry source, SubAgentSpec spec) {
        return filterForAgent(source, spec, false, false, false);
    }

    /**
     * 按子 Agent 的 spec 过滤出一份新的 {@link ToolRegistry}，只留它有权使用的工具。
     *
     * @param source              the parent registry to filter from
     * @param spec                the sub-agent specification whose disallowed/allowed tools to honour
     * @param isAsync             if {@code true}, restrict to the async allow-list
     * @param isCustom            if {@code true}, also block {@code CUSTOM_AGENT_DISALLOWED} tools
     * @param isInProcessTeammate if {@code true} (and async), additionally allow "Agent"
     *                            and {@code IN_PROCESS_TEAMMATE_ALLOWED} tools
     * @return a new filtered registry
     */
    public static ToolRegistry filterForAgent(ToolRegistry source, SubAgentSpec spec,
                                              boolean isAsync, boolean isCustom,
                                              boolean isInProcessTeammate) {
        Set<String> disallowed = new HashSet<>(spec.disallowedTools());

        boolean hasWhitelist = spec.tools() != null && !spec.tools().isEmpty()
                && !(spec.tools().size() == 1 && "*".equals(spec.tools().get(0)));
        Set<String> allowed = hasWhitelist ? new HashSet<>(spec.tools()) : Set.of();

        ToolRegistry filtered = new ToolRegistry();
        for (Tool tool : source.listTools()) {
            String name = tool.name();
            boolean isAgentTool = tool instanceof AgentTool;

            // 递归深度：子智能体只能拿到「深度 +1 且尚未到上限」的 Agent 工具克隆；
            // 到达上限后 Agent 工具从子智能体工具表中彻底消失（模型看不到，也就不会调用）。
            if (isAgentTool) {
                AgentTool child = ((AgentTool) tool).cloneForChild(null);
                if (child == null) continue;
                tool = child;
                name = "Agent";
            }

            // Layer 1: MCP tools always pass through
            if (isMcpTool(name)) {
                filtered.register(tool);
                continue;
            }

            // Layer 2: Globally blocked tools（Agent 例外：由上面的深度判定控制）
            if (!isAgentTool && ALWAYS_DISALLOWED.contains(name)) {
                continue;
            }

            // Layer 3: Custom-agent specific blocks
            if (isCustom && !isAgentTool && CUSTOM_AGENT_DISALLOWED.contains(name)) {
                continue;
            }

            // Layer 4: In async mode, only permit the allow-listed tools；
            // Agent 工具在递归深度允许时同样放行，使后台子智能体也能按配置派生。
            if (isAsync) {
                boolean asyncAllowed = ASYNC_ALLOWED.contains(name) || isAgentTool;
                if (!asyncAllowed) {
                    // In-process teammates get extra tools even in async mode
                    if (isInProcessTeammate
                            && ("Agent".equals(name) || IN_PROCESS_TEAMMATE_ALLOWED.contains(name))) {
                        // fall through — permitted
                    } else {
                        continue;
                    }
                }
            }

            // Layer 5: Per-spec disallowed tools
            if (disallowed.contains(name)) {
                continue;
            }

            // Layer 6: Per-spec whitelist intersection
            if (hasWhitelist && !allowed.contains(name)) {
                continue;
            }

            filtered.register(tool);
        }
        return filtered;
    }

    /**
     * Fork 专用：复制父注册表的全部工具，不做任何过滤。
     * 遇到 AgentTool 时浅复制并标记 querySource，
     * 确保 fork 子 Agent 不能再次 fork（运行时拦截），
     * 同时保持工具定义与父 Agent 字节一致以命中 prompt cache。
     */
    public static ToolRegistry cloneForFork(ToolRegistry source) {
        ToolRegistry forked = new ToolRegistry();
        for (Tool tool : source.listTools()) {
            if (tool instanceof AgentTool at) {
                // fork 子智能体深度 +1 并打上 fork 标记；到达深度上限时不再提供 Agent 工具
                AgentTool child = at.cloneForChild("agent:builtin:fork");
                if (child != null) forked.register(child);
            } else {
                forked.register(tool);
            }
        }
        return forked;
    }

    /**
     * 只读模式收口：只保留 READ 类工具（读文件、检索、待办等），去掉所有会改
     * 工作区、执行命令或再派生子 Agent 的工具。
     *
     * <p>用于「仅可查看」/计划模式下创建的子 Agent、后台 Agent、fork 与队友：
     * 这些子 Agent 没有连接审批 UI，若沿用父 Agent 的完整工具池，它们会绕过
     * 审批直接调用 Bash/WriteFile。这里在派生前就按父级模式收窄工具集，而不是
     * 依赖子 Agent 自己发权限请求（无人应答会挂起）。
     */
    public static ToolRegistry filterReadOnly(ToolRegistry source) {
        ToolRegistry filtered = new ToolRegistry();
        for (Tool tool : source.listTools()) {
            String name = tool.name();
            if (tool.category() != ToolCategory.READ) continue;
            if ("AskUserQuestion".equals(name) || "ExitPlanMode".equals(name)) continue;
            filtered.register(tool);
        }
        return filtered;
    }

    private static boolean isMcpTool(String name) {
        return name.startsWith("mcp__");
    }
}
