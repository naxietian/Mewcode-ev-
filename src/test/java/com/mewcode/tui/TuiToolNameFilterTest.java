package com.mewcode.tui;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link MewCodeModel#buildToolNameFilter(boolean, boolean)} 的真值表测试（m34883 方案 A）：
 * 关闭子 Agent 时仅隐藏子智能体 / 团队工具（不做白名单）；子 Agent 开启且有效协调者开启时
 * 收窄到协调者白名单；其余放行全部工具。
 */
class TuiToolNameFilterTest {

    private static final List<String> SUBAGENT_TOOLS = List.of(
            "Agent", "TeamCreate", "TeamDelete", "TaskStop", "SendMessage", "SyntheticOutput");
    private static final List<String> TODO_TOOLS = List.of(
            "TaskCreate", "TaskGet", "TaskList", "TaskUpdate");
    private static final List<String> OTHER_TOOLS = List.of(
            "Read", "Write", "Edit", "Bash", "Glob", "Grep", "ToolSearch");

    @Test
    void 关闭子Agent时隐藏子Agent与Team工具并保留其它工具() {
        var filter = MewCodeModel.buildToolNameFilter(false, false);
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(filter.test(tool), "关闭子 Agent 时不应暴露 " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertTrue(filter.test(tool), "todo 工具不应受子 Agent 开关影响: " + tool);
        }
        for (String tool : OTHER_TOOLS) {
            assertTrue(filter.test(tool), "其它内置工具不应受影响: " + tool);
        }
    }

    @Test
    void 开启子Agent且非coordinator时放行全部工具() {
        var filter = MewCodeModel.buildToolNameFilter(true, false);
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
    void coordinator收窄与子Agent开关叠加() {
        // coordinator + 子 Agent 开启：只剩 coordinator 白名单
        var coordinator = MewCodeModel.buildToolNameFilter(true, true);
        for (String tool : SUBAGENT_TOOLS) {
            assertEquals(Set.of("Agent", "SendMessage", "TaskStop", "SyntheticOutput", "TeamDelete")
                            .contains(tool), coordinator.test(tool),
                    "coordinator 白名单判定错误: " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertFalse(coordinator.test(tool), "coordinator 模式下 todo 工具应被收窄掉: " + tool);
        }
        for (String tool : OTHER_TOOLS) {
            assertFalse(coordinator.test(tool), "coordinator 模式下应隐藏: " + tool);
        }

        // coordinator 要求 + 子 Agent 关闭：协调者失效，不做白名单收窄，仅隐藏子智能体 / 团队工具
        var coordinatorDisabled = MewCodeModel.buildToolNameFilter(false, true);
        for (String tool : SUBAGENT_TOOLS) {
            assertFalse(coordinatorDisabled.test(tool), "关闭子 Agent 后子智能体 / 团队工具应隐藏: " + tool);
        }
        for (String tool : TODO_TOOLS) {
            assertTrue(coordinatorDisabled.test(tool), "关闭子 Agent 后不应收窄 todo 工具: " + tool);
        }
        for (String tool : OTHER_TOOLS) {
            assertTrue(coordinatorDisabled.test(tool), "关闭子 Agent 后其它内置工具应保留: " + tool);
        }
    }
}
