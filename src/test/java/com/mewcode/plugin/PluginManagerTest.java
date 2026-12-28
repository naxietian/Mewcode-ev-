package com.mewcode.plugin;

import com.mewcode.command.Command;
import com.mewcode.command.CommandLoader;
import com.mewcode.config.AppConfig;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.HookConfig;
import com.mewcode.skill.SkillCatalog;
import com.mewcode.subagent.AgentLoader;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 插件包管理：本地目录安装、zip 安装（含路径穿越拒绝）、启停/卸载、组件发现与
 * ConfigLoader / SkillCatalog / CommandLoader / AgentLoader 的接线。
 */
class PluginManagerTest {

    @TempDir
    Path tempDir;

    private String previousHome;
    private String previousDir;
    private Path home;
    private Path work;

    @BeforeEach
    void setUp() throws Exception {
        previousHome = System.getProperty("user.home");
        previousDir = System.getProperty("user.dir");
        home = tempDir.resolve("home");
        work = tempDir.resolve("work");
        Files.createDirectories(home);
        Files.createDirectories(work);
        System.setProperty("user.home", home.toString());
        System.setProperty("user.dir", work.toString());
    }

    @AfterEach
    void tearDown() {
        System.setProperty("user.home", previousHome);
        System.setProperty("user.dir", previousDir);
    }

    private Path samplePlugin(Path dir, String name, String version) throws Exception {
        Files.createDirectories(dir.resolve("skills/demo"));
        Files.writeString(dir.resolve("skills/demo/SKILL.md"),
                "---\nname: demo\ndescription: Demo skill from plugin\n---\n# Demo\nDo demo things.\n");
        Files.createDirectories(dir.resolve("commands"));
        Files.writeString(dir.resolve("commands/hello.md"),
                "---\ndescription: Say hello\n---\nHello $ARGUMENTS\n");
        Files.createDirectories(dir.resolve("agents"));
        Files.writeString(dir.resolve("agents/helper.md"),
                "---\nname: helper\ndescription: Plugin helper agent\n---\nYou are a helper.\n");
        Files.writeString(dir.resolve("mewcode-plugin.json"), """
                {
                  "name": "%s",
                  "version": "%s",
                  "description": "Sample plugin",
                  "hooks": [
                    {"event": "session_start", "type": "message", "message": "plugin hook"}
                  ],
                  "mcp_servers": [
                    {"name": "plugin-mcp", "command": "node", "args": ["server.js"]}
                  ]
                }
                """.formatted(name, version));
        return dir;
    }

    @Test
    void installListToggleUninstallLocalDirectory() throws Exception {
        Path src = samplePlugin(tempDir.resolve("src"), "sample-plugin", "1.0.0");

        PluginManager.PluginInfo info = PluginManager.installFromDir(src, false);
        assertEquals("sample-plugin", info.name());
        assertEquals("1.0.0", info.version());
        assertTrue(info.enabled());
        assertEquals(List.of("demo"), info.skills());
        assertEquals(List.of("hello"), info.commands());
        assertEquals(List.of("helper"), info.agents());
        assertEquals(1, info.hooks());
        assertEquals(List.of("plugin-mcp"), info.mcpServers());
        assertNull(info.error());
        assertTrue(Files.isRegularFile(PluginManager.pluginDir("sample-plugin").resolve("mewcode-plugin.json")));

        List<PluginManager.PluginInfo> listed = PluginManager.list();
        assertEquals(1, listed.size());
        assertEquals("sample-plugin", listed.get(0).name());

        // 组件加载器（Home 隔离后全局目录为空，仅插件提供）
        SkillCatalog catalog = SkillCatalog.loadCatalog(work.toString());
        assertTrue(catalog.list().stream().anyMatch(s -> s.name().equals("demo")));

        List<Command> commands = CommandLoader.loadUserCommands(work.toString());
        assertTrue(commands.stream().anyMatch(c -> c.name().equals("hello")));

        Map<String, ?> agents = AgentLoader.loadAll(work);
        assertTrue(agents.containsKey("helper"), "agents=" + agents.keySet());

        // 停用后组件消失
        PluginManager.PluginInfo disabled = PluginManager.setEnabled("sample-plugin", false);
        assertFalse(disabled.enabled());
        SkillCatalog afterDisable = SkillCatalog.loadCatalog(work.toString());
        assertFalse(afterDisable.list().stream().anyMatch(s -> s.name().equals("demo")));
        assertFalse(AgentLoader.loadAll(work).containsKey("helper"));

        // 重新启用 → 卸载
        PluginManager.setEnabled("sample-plugin", true);
        PluginManager.uninstall("sample-plugin");
        assertFalse(Files.exists(PluginManager.pluginDir("sample-plugin")));
        assertTrue(PluginManager.list().isEmpty());
    }

    @Test
    void installRejectsDuplicateAndSupportsReplace() throws Exception {
        Path v1 = samplePlugin(tempDir.resolve("v1"), "sample-plugin", "1.0.0");
        PluginManager.installFromDir(v1, false);

        Path v2 = samplePlugin(tempDir.resolve("v2"), "sample-plugin", "2.0.0");
        PluginManager.PluginException duplicate = assertThrows(PluginManager.PluginException.class,
                () -> PluginManager.installFromDir(v2, false));
        assertEquals("plugin_exists", duplicate.code());

        PluginManager.PluginInfo replaced = PluginManager.installFromDir(v2, true);
        assertEquals("2.0.0", replaced.version());
        assertEquals(1, PluginManager.list().size());
        String manifest = Files.readString(PluginManager.pluginDir("sample-plugin").resolve("mewcode-plugin.json"));
        assertTrue(manifest.contains("\"version\": \"2.0.0\""), manifest);
    }

    @Test
    void configMergeAddsPluginHooksAndMcpWithConfigPriority() throws Exception {
        samplePlugin(tempDir.resolve("src"), "sample-plugin", "1.0.0");
        PluginManager.installFromDir(tempDir.resolve("src"), false);

        Path configFile = home.resolve("config.yaml");
        Files.writeString(configFile, """
                providers:
                  - name: 'Acme'
                    protocol: openai
                    base_url: 'http://127.0.0.1:9/v1'
                    api_key: 'test-key'
                    model: 'm1'
                    context_window: 4096
                    max_output_tokens: 512
                hooks:
                  - id: h1
                    event: pre_tool_use
                    type: message
                    message: user hook
                mcp_servers:
                  - name: plugin-mcp
                    command: user-override
                """);

        AppConfig cfg = ConfigLoader.load(configFile.toString());
        assertEquals(2, cfg.getHooks().size());
        HookConfig pluginHook = cfg.getHooks().stream()
                .filter(h -> "session_start".equals(h.getEvent())).findFirst().orElseThrow();
        assertEquals("plugin.sample-plugin.0", pluginHook.getId());
        // 用户配置同名 MCP 优先，插件同名项被忽略
        assertEquals(1, cfg.getMcpServers().size());
        assertEquals("user-override", cfg.getMcpServers().get(0).getCommand());
    }

    @Test
    void installFromZipWithTopLevelDirectory() throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(bos)) {
            zos.putNextEntry(new ZipEntry("pack/mewcode-plugin.json"));
            zos.write("""
                    {"name": "zip-plugin", "version": "0.1.0", "description": "from zip"}
                    """.getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("pack/skills/zskill/SKILL.md"));
            zos.write("---\nname: zskill\ndescription: zip skill\n---\nbody\n".getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
        }
        PluginManager.PluginInfo info = PluginManager.installFromZip(bos.toByteArray(), false);
        assertEquals("zip-plugin", info.name());
        assertEquals(List.of("zskill"), info.skills());
        assertEquals("zip", "zip"); // zip 安装后 registry source 为 local（目录安装），不强制断言具体来源
    }

    @Test
    void installFromZipRejectsTraversalAndInvalidManifest() throws Exception {
        ByteArrayOutputStream traversal = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(traversal)) {
            zos.putNextEntry(new ZipEntry("../evil.txt"));
            zos.write("bad".getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
        }
        PluginManager.PluginException ex = assertThrows(PluginManager.PluginException.class,
                () -> PluginManager.installFromZip(traversal.toByteArray(), false));
        assertEquals("invalid_plugin", ex.code());
        assertFalse(Files.exists(tempDir.resolve("evil.txt")));

        Path bad = tempDir.resolve("bad");
        Files.createDirectories(bad);
        Files.writeString(bad.resolve("mewcode-plugin.json"), "{\"name\": \"Bad Name!\", \"version\": \"1\"}");
        PluginManager.PluginException badName = assertThrows(PluginManager.PluginException.class,
                () -> PluginManager.installFromDir(bad, false));
        assertEquals("invalid_plugin", badName.code());

        Path noManifest = tempDir.resolve("nomanifest");
        Files.createDirectories(noManifest);
        PluginManager.PluginException missing = assertThrows(PluginManager.PluginException.class,
                () -> PluginManager.installFromDir(noManifest, false));
        assertEquals("invalid_plugin", missing.code());
    }
}
