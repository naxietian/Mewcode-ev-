package com.mewcode.config;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 有效值语义（m34883 方案 A）单元测试：
 * 有效协调者 = enable_coordinator_mode &amp;&amp; enable_subagents；
 * 有效 fork = enable_fork &amp;&amp; enable_subagents &amp;&amp; !有效协调者。
 * 原始 getter 与 ConfigLoader 保留配置原值，供 configured 回显与设置页编辑。
 */
class EffectiveAgentSettingsTest {

    @TempDir
    Path tempDir;

    private static AppConfig config(boolean coordinator, Boolean fork, Boolean subagents) {
        AppConfig c = new AppConfig();
        c.setEnableCoordinatorMode(coordinator);
        c.setEnableFork(fork);
        c.setEnableSubagents(subagents);
        return c;
    }

    @Test
    void 缺省配置下子智能体与fork默认开启协调者默认关闭() {
        AppConfig c = new AppConfig();
        assertTrue(c.isSubagentsEnabled());
        assertTrue(c.isForkEnabled());
        assertFalse(c.isEnableCoordinatorMode());
        assertFalse(c.effectiveCoordinatorMode());
        assertTrue(c.effectiveForkEnabled());
        assertTrue(c.switchWarnings().isEmpty());
    }

    @Test
    void 协调者与子智能体都开启时有效协调者生效且有效fork关闭() {
        AppConfig c = config(true, true, true);
        // 原始值保留
        assertTrue(c.isEnableCoordinatorMode());
        assertTrue(c.isForkEnabled());
        assertTrue(c.isSubagentsEnabled());
        // 有效值：协调者优先，fork 不生效
        assertTrue(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
        List<String> warnings = c.switchWarnings();
        assertEquals(1, warnings.size(), warnings.toString());
        assertTrue(warnings.get(0).contains("enable_coordinator_mode"), warnings.toString());
        assertTrue(warnings.get(0).contains("enable_fork"), warnings.toString());
    }

    @Test
    void 协调者与fork同时开启但fork显式关闭时不告警() {
        AppConfig c = config(true, false, true);
        assertTrue(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
        assertTrue(c.switchWarnings().isEmpty());
    }

    @Test
    void 关闭子智能体后协调者与fork的有效值都失效但原始值保留() {
        AppConfig c = config(true, true, false);
        assertTrue(c.isEnableCoordinatorMode(), "原始协调者值应保留");
        assertTrue(c.isForkEnabled(), "原始 fork 值应保留");
        assertFalse(c.isSubagentsEnabled());
        assertFalse(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
        List<String> warnings = c.switchWarnings();
        assertEquals(2, warnings.size(), warnings.toString());
        assertTrue(warnings.stream().anyMatch(w -> w.contains("enable_subagents") && w.contains("enable_coordinator_mode")),
                warnings.toString());
        assertTrue(warnings.stream().anyMatch(w -> w.contains("enable_subagents") && w.contains("enable_fork")),
                warnings.toString());
    }

    @Test
    void 关闭子智能体且fork关闭时仅协调者组合告警() {
        AppConfig c = config(true, false, false);
        assertFalse(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
        List<String> warnings = c.switchWarnings();
        assertEquals(1, warnings.size(), warnings.toString());
        assertTrue(warnings.get(0).contains("enable_coordinator_mode"), warnings.toString());
    }

    @Test
    void 关闭子智能体且仅开启fork时只告警fork不生效() {
        AppConfig c = config(false, true, false);
        assertFalse(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
        List<String> warnings = c.switchWarnings();
        assertEquals(1, warnings.size(), warnings.toString());
        assertTrue(warnings.get(0).contains("enable_fork"), warnings.toString());
    }

    @Test
    void 配置加载保留原始三值并计算有效值() throws Exception {
        String yaml = """
                providers:
                  - name: 'Acme'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'k'
                    model: 'm1'
                enable_coordinator_mode: true
                enable_fork: true
                enable_subagents: false
                """;
        Path file = tempDir.resolve("config.yaml");
        Files.writeString(file, yaml);
        AppConfig c = ConfigLoader.load(file.toString());

        // ConfigLoader 保留原始值
        assertTrue(c.isEnableCoordinatorMode());
        assertTrue(c.isForkEnabled());
        assertFalse(c.isSubagentsEnabled());
        // 有效值按统一语义归一化
        assertFalse(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
        assertFalse(c.switchWarnings().isEmpty());
    }

    @Test
    void 配置加载协调者与fork同时开启时原始值都保留且有效fork关闭() throws Exception {
        String yaml = """
                providers:
                  - name: 'Acme'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'k'
                    model: 'm1'
                enable_coordinator_mode: true
                enable_fork: true
                """;
        Path file = tempDir.resolve("config.yaml");
        Files.writeString(file, yaml);
        AppConfig c = ConfigLoader.load(file.toString());

        assertTrue(c.isEnableCoordinatorMode());
        assertTrue(c.isForkEnabled(), "enable_fork 缺省 true，原始值应保留");
        assertTrue(c.isSubagentsEnabled());
        assertTrue(c.effectiveCoordinatorMode());
        assertFalse(c.effectiveForkEnabled());
    }

    @Test
    void 递归深度缺省1且越界值在有效值处夹紧() {
        AppConfig c = new AppConfig();
        assertEquals(1, c.resolvedMaxSubagentDepth(), "缺省递归深度应为 1（允许一层子智能体）");

        c.setMaxSubagentDepth(0);
        assertEquals(0, c.resolvedMaxSubagentDepth());
        c.setMaxSubagentDepth(5);
        assertEquals(5, c.resolvedMaxSubagentDepth());
        c.setMaxSubagentDepth(9);
        assertEquals(5, c.resolvedMaxSubagentDepth(), "有效值应夹紧到 5");
        c.setMaxSubagentDepth(-2);
        assertEquals(0, c.resolvedMaxSubagentDepth(), "有效值应夹紧到 0");
    }

    @Test
    void 配置加载读取max_subagent_depth并校验范围() throws Exception {
        String valid = """
                providers:
                  - name: 'Acme'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'k'
                    model: 'm1'
                max_subagent_depth: 3
                """;
        Path file = tempDir.resolve("config.yaml");
        Files.writeString(file, valid);
        AppConfig c = ConfigLoader.load(file.toString());
        assertEquals(3, c.getMaxSubagentDepth());
        assertEquals(3, c.resolvedMaxSubagentDepth());

        // 0 合法（禁止派生）
        Files.writeString(file, valid.replace("max_subagent_depth: 3", "max_subagent_depth: 0"));
        assertEquals(0, ConfigLoader.load(file.toString()).resolvedMaxSubagentDepth());

        // 越界（6）与负数应被 ConfigLoader 拒绝
        for (String bad : List.of("max_subagent_depth: 6", "max_subagent_depth: -1")) {
            Files.writeString(file, valid.replace("max_subagent_depth: 3", bad));
            boolean rejected = false;
            try {
                ConfigLoader.load(file.toString());
            } catch (Exception e) {
                rejected = true;
                assertTrue(e.getMessage().contains("max_subagent_depth"), e.getMessage());
            }
            assertTrue(rejected, "非法配置应被拒绝: " + bad);
        }
    }
}
