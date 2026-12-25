package com.mewcode.subagent;

import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 「仅可查看」/计划模式下派生子 Agent 时，工具池必须在派生前收窄到 READ，
 * 否则子 Agent 没有审批 UI，会绕过父级权限直接 Bash/写文件。
 */
class ToolFilterReadOnlyTest {

    private record StubTool(String toolName, ToolCategory category) implements Tool {
        @Override public String name() { return toolName; }
        @Override public String description() { return toolName; }
        @Override public ToolCategory category() { return category; }
        @Override public Map<String, Object> schema() { return Map.of("name", toolName); }
        @Override public ToolResult execute(Map<String, Object> args) {
            return ToolResult.success("");
        }
    }

    private static ToolRegistry registryOf() {
        ToolRegistry r = new ToolRegistry();
        // READ：保留
        for (String n : List.of("ReadFile", "Grep", "Glob", "TodoWrite", "LoadSkill", "ToolSearch")) {
            r.register(new StubTool(n, ToolCategory.READ));
        }
        // READ 但会阻塞/结束回合：去掉
        for (String n : List.of("AskUserQuestion", "ExitPlanMode")) {
            r.register(new StubTool(n, ToolCategory.READ));
        }
        // 会写工作区、执行命令、再派生子 Agent 或走 MCP：全部去掉
        for (String n : List.of(
                "WriteFile", "EditFile", "InstallSkill",
                "Bash", "Agent", "EnterWorktree", "ExitWorktree",
                "McpCall", "mcp__demo__echo")) {
            r.register(new StubTool(n, ToolCategory.COMMAND));
        }
        return r;
    }

    @Test
    void readOnlyFilterKeepsOnlyNonBlockingReadTools() {
        ToolRegistry filtered = ToolFilter.filterReadOnly(registryOf());

        for (String name : List.of("ReadFile", "Grep", "Glob", "TodoWrite", "LoadSkill", "ToolSearch")) {
            assertNotNull(filtered.get(name), "只读子 Agent 应保留 " + name);
        }
        for (String name : List.of(
                "AskUserQuestion", "ExitPlanMode",
                "WriteFile", "EditFile", "InstallSkill",
                "Bash", "Agent", "EnterWorktree", "ExitWorktree",
                "McpCall", "mcp__demo__echo")) {
            assertNull(filtered.get(name), "只读子 Agent 不应拿到 " + name);
        }
    }

    @Test
    void readOnlyFilterDoesNotMutateSourceRegistry() {
        ToolRegistry source = registryOf();
        ToolFilter.filterReadOnly(source);
        assertNotNull(source.get("Bash"), "过滤不应改动父级工具池");
        assertNotNull(source.get("WriteFile"), "过滤不应改动父级工具池");
    }
}
