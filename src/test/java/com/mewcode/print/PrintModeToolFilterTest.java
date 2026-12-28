package com.mewcode.print;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link PrintMode#buildToolNameFilter(boolean, boolean)} 真值表测试（m34883 方案 A）：
 * 关闭子智能体时仅隐藏子智能体 / 团队工具（不做白名单）；子智能体开启且有效协调者开启时
 * 收窄到协调者白名单；其余放行全部工具。语义与 TUI 的
 * {@code MewCodeModel#buildToolNameFilter} 保持一致。
 */
class PrintModeToolFilterTest {

    private static final List<String> SUBAGENT_TOOLS = List.of(
            "Agent", "TeamCreate", "TeamDelete", "TaskStop", "SendMessage", "SyntheticOutput");
    private static final List<String> TODO_TOOLS = List.of(
            "TaskCreate", "TaskGet", "TaskList", "TaskUpdate");
    private static final List<String> OTHER_TOOLS = List.of(
            "ReadFile", "WriteFile", "EditFile", "Bash", "Glob", "Grep", "ToolSearch");

    @Test
    void 关闭子Agent时仅隐藏子智能体与团队工具() {
        var filter = PrintMode.buildToolNameFilter(false, false);
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(filter.test(tool), "关闭子 Agent 时不应暴露 " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertTrue(filter.test(tool), "todo 工具不应受子 Agent 开关影响: " + tool);
        }
        for (String tool : OTHER_TOOLS) {
            assertTrue(filter.test(tool), "其它内置工具不应受影响: " + tool);
        }
        // 即便传入协调者标记，子 Agent 关闭时也不能退化成白名单收窄
        var staleCoordinator = PrintMode.buildToolNameFilter(false, true);
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(staleCoordinator.test(tool), "关闭子 Agent 时不应暴露 " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertTrue(staleCoordinator.test(tool), "关闭子 Agent 时不应收窄 todo 工具: " + tool);
        }
        for (String tool : OTHER_TOOLS) {
            assertTrue(staleCoordinator.test(tool), "关闭子 Agent 时不应收窄其它工具: " + tool);
        }
    }

    @Test
    void 开启子Agent且非协调者时放行全部工具() {
        var filter = PrintMode.buildToolNameFilter(true, false);
        for (String tool : SUBAGENT_TOOLS) {
            assertTrue(filter.test(tool), "开启子 Agent 时应暴露 " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertTrue(filter.test(tool));
        }
        for (String tool : OTHER_TOOLS) {
            assertTrue(filter.test(tool));
        }
    }

    @Test
    void 开启子Agent且有效协调者开启时收窄为协调者白名单() {
        var filter = PrintMode.buildToolNameFilter(true, true);
        Set<String> whitelist = Set.of("Agent", "SendMessage", "TaskStop", "SyntheticOutput", "TeamDelete");
        for (String tool : SUBAGENT_TOOLS) {
            assertEquals(whitelist.contains(tool), filter.test(tool), "协调者白名单判定错误: " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertFalse(filter.test(tool), "协调者模式下 todo 工具应被收窄掉: " + tool);
        }
        for (String tool : OTHER_TOOLS) {
            assertFalse(filter.test(tool), "协调者模式下应隐藏: " + tool);
        }
    }
}
