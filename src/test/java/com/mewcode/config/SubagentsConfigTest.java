package com.mewcode.config;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * enable_subagents 默认开着（缺省 / null → true），配置里显式写 false 必须真的关掉，
 * 且多层配置中 override 层的显式 false/true 都要能覆盖优先级更低的层。
 */
class SubagentsConfigTest {

    @TempDir
    Path tempDir;

    private String previousUserDir;
    private String previousUserHome;
    private Path homeDir;
    private Path workDir;

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        previousUserHome = System.getProperty("user.home");
        homeDir = tempDir.resolve("home");
        workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir);
        Files.createDirectories(workDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty("user.dir", workDir.toString());
    }

    @AfterEach
    void tearDown() {
        System.setProperty("user.dir", previousUserDir);
        System.setProperty("user.home", previousUserHome);
    }

    private static String yaml(String extra) {
        return "providers:\n"
                + "  - name: 'Acme'\n"
                + "    protocol: openai\n"
                + "    base_url: 'http://127.0.0.1:9/v1'\n"
                + "    api_key: 'k'\n"
                + "    model: 'm'\n"
                + "permission_mode: default\n"
                + extra;
    }

    private Path homeConfig() {
        return homeDir.resolve(".mewcode").resolve("config.yaml");
    }

    private Path workConfig() {
        return workDir.resolve(".mewcode").resolve("config.yaml");
    }

    private static void write(Path file, String content) throws Exception {
        Files.createDirectories(file.getParent());
        Files.writeString(file, content);
    }

    @Test
    void 没写时默认开着() {
        var cfg = new AppConfig();
        assertNull(cfg.getEnableSubagents());
        assertTrue(cfg.isSubagentsEnabled());

        cfg.setEnableSubagents(false);
        assertFalse(cfg.isSubagentsEnabled());

        cfg.setEnableSubagents(true);
        assertTrue(cfg.isSubagentsEnabled());
    }

    @Test
    void 配置里写false就关掉() throws Exception {
        write(homeConfig(), yaml("enable_subagents: false\n"));

        var cfg = ConfigLoader.load(homeConfig().toString());

        assertEquals(Boolean.FALSE, cfg.getEnableSubagents());
        assertFalse(cfg.isSubagentsEnabled());
    }

    @Test
    void 配置里写true就开着() throws Exception {
        write(homeConfig(), yaml("enable_subagents: true\n"));

        var cfg = ConfigLoader.load(homeConfig().toString());

        assertEquals(Boolean.TRUE, cfg.getEnableSubagents());
        assertTrue(cfg.isSubagentsEnabled());
    }

    @Test
    void 配置里没写时默认开着() throws Exception {
        write(homeConfig(), yaml(""));

        var cfg = ConfigLoader.load(homeConfig().toString());

        assertNull(cfg.getEnableSubagents());
        assertTrue(cfg.isSubagentsEnabled());
    }

    @Test
    void 项目层显式false覆盖home层的true() throws Exception {
        write(homeConfig(), yaml("enable_subagents: true\n"));
        write(workConfig(), "enable_subagents: false\n");

        var cfg = ConfigLoader.load(null);

        assertEquals(Boolean.FALSE, cfg.getEnableSubagents());
        assertFalse(cfg.isSubagentsEnabled());
    }

    @Test
    void 项目层显式true覆盖home层的false() throws Exception {
        write(homeConfig(), yaml("enable_subagents: false\n"));
        write(workConfig(), "enable_subagents: true\n");

        var cfg = ConfigLoader.load(null);

        assertEquals(Boolean.TRUE, cfg.getEnableSubagents());
        assertTrue(cfg.isSubagentsEnabled());
    }
}
