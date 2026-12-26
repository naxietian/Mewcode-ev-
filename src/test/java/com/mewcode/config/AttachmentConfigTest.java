package com.mewcode.config;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 附件治理配额配置（{@code attachments.max_workspace_bytes} / {@code attachments.max_session_bytes}，
 * 桌面端功能 9）：缺省 500 MiB / 200 MiB；home/project 多层配置逐键覆盖；非正数必须报配置错误。
 */
class AttachmentConfigTest {

    private static final long DEFAULT_WORKSPACE = 500L * 1024 * 1024;
    private static final long DEFAULT_SESSION = 200L * 1024 * 1024;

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
    void 没写附件配置时默认500米与200米() throws Exception {
        var app = new AppConfig();
        assertNull(app.getAttachments());
        assertEquals(DEFAULT_WORKSPACE, app.resolvedAttachmentsMaxWorkspaceBytes());
        assertEquals(DEFAULT_SESSION, app.resolvedAttachmentsMaxSessionBytes());

        write(homeConfig(), yaml(""));
        var cfg = ConfigLoader.load(homeConfig().toString());
        assertNull(cfg.getAttachments());
        assertEquals(DEFAULT_WORKSPACE, cfg.resolvedAttachmentsMaxWorkspaceBytes());
        assertEquals(DEFAULT_SESSION, cfg.resolvedAttachmentsMaxSessionBytes());
    }

    @Test
    void 配置里写两个配额时生效() throws Exception {
        write(homeConfig(), yaml("attachments:\n  max_workspace_bytes: 12345\n  max_session_bytes: 6789\n"));

        var cfg = ConfigLoader.load(homeConfig().toString());

        assertEquals(12345L, cfg.resolvedAttachmentsMaxWorkspaceBytes());
        assertEquals(6789L, cfg.resolvedAttachmentsMaxSessionBytes());
    }

    @Test
    void 只写一个键时另一个保持缺省() throws Exception {
        write(homeConfig(), yaml("attachments:\n  max_session_bytes: 4096\n"));

        var cfg = ConfigLoader.load(homeConfig().toString());

        assertEquals(DEFAULT_WORKSPACE, cfg.resolvedAttachmentsMaxWorkspaceBytes());
        assertEquals(4096L, cfg.resolvedAttachmentsMaxSessionBytes());
    }

    @Test
    void 项目层逐键覆盖home层() throws Exception {
        write(homeConfig(), yaml("attachments:\n  max_workspace_bytes: 12345\n  max_session_bytes: 6789\n"));
        write(workConfig(), "attachments:\n  max_session_bytes: 222\n");

        var cfg = ConfigLoader.load(null);

        assertEquals(12345L, cfg.resolvedAttachmentsMaxWorkspaceBytes(), "未覆盖的键沿用 home 层");
        assertEquals(222L, cfg.resolvedAttachmentsMaxSessionBytes());
    }

    @Test
    void 非正数配额报配置错误() throws Exception {
        write(homeConfig(), yaml("attachments:\n  max_workspace_bytes: 0\n"));

        ConfigLoader.ConfigException zero = assertThrows(ConfigLoader.ConfigException.class,
                () -> ConfigLoader.load(homeConfig().toString()));
        assertTrue(zero.getMessage().contains("attachments.max_workspace_bytes"), zero.getMessage());

        write(homeConfig(), yaml("attachments:\n  max_session_bytes: -1\n"));
        ConfigLoader.ConfigException negative = assertThrows(ConfigLoader.ConfigException.class,
                () -> ConfigLoader.load(homeConfig().toString()));
        assertTrue(negative.getMessage().contains("attachments.max_session_bytes"), negative.getMessage());
    }
}
