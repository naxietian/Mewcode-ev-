package com.mewcode.subagent;

import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 子智能体递归深度语义测试：
 * 根 Agent 深度 0；{@code max_subagent_depth} 为允许的最大嵌套层数（0 禁止派生，1 允许一层，默认 1）。
 * 到达上限后 Agent 工具从子智能体工具表里消失，且直接执行也会被守卫拒绝。
 */
class RecursionDepthTest {

    private static AgentTool root() {
        return new AgentTool(null, null, null, null);
    }

    private static SubAgentSpec worker() {
        return new SubAgentSpec("worker", "test worker", List.of(), List.of(), "", 10, "");
    }

    private static Map<String, Object> callArgs() {
        return Map.of("description", "d", "prompt", "p");
    }

    @Test
    void 默认一层_根可派生但子智能体工具表不含Agent() {
        AgentTool root = root();
        assertEquals(1, root.getMaxSubagentDepth());
        assertEquals(0, root.getAgentDepth());

        ToolRegistry filtered = ToolFilter.filterForAgent(registry(root), worker());
        assertNull(filtered.get("Agent"), "默认 max=1 时子智能体（深度 1）不应再拿到 Agent 工具");
        assertNull(root.cloneForChild("child"), "深度 1 已达默认上限，不能再为子智能体生成派生的 AgentTool");

        // 根自己仍然可以执行（守卫 agentDepth 0 < max 1）；这里给不存在的 spec 验证没有命中深度错误
        ToolResult result = root.execute(Map.of("description", "d", "prompt", "p", "subagent_type", "no-such-agent"));
        assertFalse(result.isError() && result.output().contains("depth limit"),
                "根深度 0 不应触发递归深度上限: " + result.output());
    }

    @Test
    void 零层禁止派生且执行守卫报错() {
        AgentTool root = root();
        root.setMaxSubagentDepth(0);
        assertNull(ToolFilter.filterForAgent(registry(root), worker()).get("Agent"));
        ToolResult result = root.execute(callArgs());
        assertTrue(result.isError());
        assertTrue(result.output().contains("subagent delegation depth limit reached (max_subagent_depth=0)"),
                result.output());
    }

    @Test
    void 两层_深度上限后隐藏Agent工具且守卫拒绝继续派生() {
        AgentTool root = root();
        root.setMaxSubagentDepth(2);

        ToolRegistry level1 = ToolFilter.filterForAgent(registry(root), worker());
        AgentTool child = (AgentTool) level1.get("Agent");
        assertNotNull(child, "max=2 时深度 1 子智能体应拿到 Agent 工具");
        assertEquals(1, child.getAgentDepth());
        assertEquals(2, child.getMaxSubagentDepth());
        // 深度 2 已到 max=2 上限，不能再为更深层生成可派生的 AgentTool
        assertNull(child.cloneForChild("grandchild"));

        ToolRegistry level2 = ToolFilter.filterForAgent(level1, worker());
        assertNull(level2.get("Agent"), "深度 2 到达 max=2 上限后应隐藏 Agent 工具");

        // 守卫：深度 1 若 max 收紧为 1，执行时被深度上限拒绝（不会继续进入模型调用）
        child.setMaxSubagentDepth(1);
        ToolResult limited = child.execute(callArgs());
        assertTrue(limited.isError());
        assertTrue(limited.output().contains("subagent delegation depth limit reached (max_subagent_depth=1)"),
                limited.output());
    }

    @Test
    void 三层_深度2可派生且深度3工具表无Agent() {
        AgentTool root = root();
        root.setMaxSubagentDepth(3);

        ToolRegistry level1 = ToolFilter.filterForAgent(registry(root), worker());
        AgentTool depth1 = (AgentTool) level1.get("Agent");
        assertNotNull(depth1);
        assertEquals(1, depth1.getAgentDepth());

        ToolRegistry level2 = ToolFilter.filterForAgent(level1, worker());
        AgentTool depth2 = (AgentTool) level2.get("Agent");
        assertNotNull(depth2, "max=3 时深度 2 子智能体仍应拿到 Agent 工具");
        assertEquals(2, depth2.getAgentDepth());

        ToolRegistry level3 = ToolFilter.filterForAgent(level2, worker());
        assertNull(level3.get("Agent"), "深度 3 到达 max=3 上限后应隐藏 Agent 工具");
        assertNull(depth2.cloneForChild("depth3"));
    }

    @Test
    void 异步子智能体在深度允许时保留Agent工具且仍受上限控制() {
        AgentTool root = root();
        root.setMaxSubagentDepth(1);
        assertNull(ToolFilter.filterForAgent(registry(root), worker(), true, false, false).get("Agent"),
                "max=1 的异步子智能体也不应拿到 Agent");

        root.setMaxSubagentDepth(2);
        ToolRegistry asyncChild = ToolFilter.filterForAgent(registry(root), worker(), true, false, false);
        AgentTool child = (AgentTool) asyncChild.get("Agent");
        assertNotNull(child, "max=2 且 async 时深度 1 子智能体应保留 Agent");
        assertEquals(1, child.getAgentDepth());
    }

    @Test
    void 深度配置夹紧到0到5且克隆保持深度() {
        AgentTool root = root();
        root.setMaxSubagentDepth(9);
        assertEquals(5, root.getMaxSubagentDepth());
        root.setMaxSubagentDepth(-3);
        assertEquals(0, root.getMaxSubagentDepth());

        root.setMaxSubagentDepth(3);
        AgentTool child = root.cloneForChild("agent:builtin:fork");
        assertNotNull(child);
        assertEquals(1, child.getAgentDepth());
        assertEquals(3, child.getMaxSubagentDepth());
        assertEquals("agent:builtin:fork", child.getQuerySource());
    }

    private static ToolRegistry registry(AgentTool tool) {
        ToolRegistry registry = new ToolRegistry();
        registry.register(tool);
        return registry;
    }
}
