package com.mewcode.backup;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.*;

class BackupServiceTest {

    @TempDir
    Path tmp;

    private Path work;
    private Path home;

    private void setupTree() throws IOException {
        work = tmp.resolve("ws");
        home = tmp.resolve("home");
        Files.createDirectories(home.resolve(".mewcode"));
        Files.writeString(home.resolve(".mewcode/config.yaml"), "providers: []\n");
        Files.createDirectories(work.resolve(".mewcode/sessions"));
        Files.writeString(work.resolve(".mewcode/sessions/s1.jsonl"), "{\"type\":\"message\"}\n");
        Files.createDirectories(work.resolve(".mewcode/skills/demo"));
        Files.writeString(work.resolve(".mewcode/skills/demo/SKILL.md"), "# skill\n");
        Files.createDirectories(work.resolve(".mewcode/commands"));
        Files.writeString(work.resolve(".mewcode/commands/c.md"), "cmd\n");
        Files.createDirectories(work.resolve(".mewcode/memory"));
        Files.writeString(work.resolve(".mewcode/memory/MEMORY.md"), "mem\n");
        Files.createDirectories(work.resolve(".mewcode/agents"));
        Files.writeString(work.resolve(".mewcode/agents/a.md"), "agent\n");
        // 不在白名单的目录不应被备份
        Files.createDirectories(work.resolve(".mewcode/other"));
        Files.writeString(work.resolve(".mewcode/other/x.txt"), "secret\n");
    }

    @Test
    void exportFullAndImportReplace() throws IOException {
        setupTree();
        Path zip = tmp.resolve("out/full.zip");
        var exp = BackupService.exportTo(zip, work, home, false);
        assertEquals(6, exp.fileCount());
        assertTrue(exp.filename().startsWith("mewcode-backup-"));
        try (ZipFile zf = new ZipFile(zip.toFile())) {
            assertNotNull(zf.getEntry(BackupService.MANIFEST_NAME));
            assertNotNull(zf.getEntry("config.yaml"));
            assertNotNull(zf.getEntry("workspace/sessions/s1.jsonl"));
            assertNotNull(zf.getEntry("workspace/skills/demo/SKILL.md"));
            assertNull(zf.getEntry("workspace/other/x.txt"));
        }

        Path work2 = tmp.resolve("ws2");
        Path home2 = tmp.resolve("home2");
        Files.createDirectories(work2.resolve(".mewcode/sessions"));
        Files.writeString(work2.resolve(".mewcode/sessions/old.jsonl"), "old\n");
        Files.createDirectories(home2.resolve(".mewcode"));
        Files.writeString(home2.resolve(".mewcode/config.yaml"), "old-config: true\n");

        var imp = BackupService.importFrom(zip, work2, home2, false, true);
        assertEquals(6, imp.imported());
        assertTrue(imp.settingsImported());
        assertTrue(imp.replaced());
        assertFalse(Files.exists(work2.resolve(".mewcode/sessions/old.jsonl")));
        assertEquals("{\"type\":\"message\"}\n",
                Files.readString(work2.resolve(".mewcode/sessions/s1.jsonl")));
        assertEquals("cmd\n", Files.readString(work2.resolve(".mewcode/commands/c.md")));
        assertEquals("providers: []\n", Files.readString(home2.resolve(".mewcode/config.yaml")));
    }

    @Test
    void settingsOnlyExportAndMergeKeepsExisting() throws IOException {
        setupTree();
        Path zip = tmp.resolve("settings.zip");
        var exp = BackupService.exportTo(zip, work, home, true);
        assertEquals(1, exp.fileCount());
        assertTrue(exp.filename().endsWith("-settings.zip"));
        try (ZipFile zf = new ZipFile(zip.toFile())) {
            assertNotNull(zf.getEntry("config.yaml"));
            assertNull(zf.getEntry("workspace/sessions/s1.jsonl"));
        }

        Path work2 = tmp.resolve("ws2");
        Path home2 = tmp.resolve("home2");
        Files.createDirectories(work2.resolve(".mewcode/sessions"));
        Files.writeString(work2.resolve(".mewcode/sessions/keep.jsonl"), "keep\n");
        Files.createDirectories(home2.resolve(".mewcode"));
        Files.writeString(home2.resolve(".mewcode/config.yaml"), "keep-config: true\n");
        var imp = BackupService.importFrom(zip, work2, home2, true, false);
        assertEquals(0, imp.imported());
        assertEquals(1, imp.skipped());
        assertFalse(imp.settingsImported());
        assertEquals("keep-config: true\n", Files.readString(home2.resolve(".mewcode/config.yaml")));
    }

    @Test
    void mergeAddsMissingFilesWithoutOverwriting() throws IOException {
        setupTree();
        Path zip = tmp.resolve("full.zip");
        BackupService.exportTo(zip, work, home, false);
        Path work2 = tmp.resolve("ws2");
        Path home2 = tmp.resolve("home2");
        Files.createDirectories(work2.resolve(".mewcode/sessions"));
        Files.writeString(work2.resolve(".mewcode/sessions/s1.jsonl"), "existing\n");
        var imp = BackupService.importFrom(zip, work2, home2, false, false);
        assertFalse(imp.settingsImported());
        assertEquals("existing\n", Files.readString(work2.resolve(".mewcode/sessions/s1.jsonl")));
        assertEquals("# skill\n", Files.readString(work2.resolve(".mewcode/skills/demo/SKILL.md")));
        assertEquals(2, imp.skipped()); // s1.jsonl 冲突 + config.yaml 不覆盖
        assertFalse(Files.exists(home2.resolve(".mewcode/config.yaml")));
    }

    @Test
    void rejectsZipSlipAndUnknownEntries() throws IOException {
        Path zip = tmp.resolve("evil.zip");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(zip))) {
            zos.putNextEntry(new ZipEntry("mewcode-backup.json"));
            zos.write("{\"format\":\"mewcode-backup\",\"version\":1}".getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("workspace/../evil.txt"));
            zos.write("evil".getBytes());
            zos.closeEntry();
        }
        assertThrows(IOException.class, () -> BackupService.importFrom(zip,
                tmp.resolve("ws"), tmp.resolve("home"), false, true));
        assertFalse(Files.exists(tmp.resolve("evil.txt")));

        Path zip2 = tmp.resolve("unknown.zip");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(zip2))) {
            zos.putNextEntry(new ZipEntry("mewcode-backup.json"));
            zos.write("{\"format\":\"mewcode-backup\",\"version\":1}".getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("workspace/other/x.txt"));
            zos.write("x".getBytes());
            zos.closeEntry();
        }
        assertThrows(IOException.class, () -> BackupService.importFrom(zip2,
                tmp.resolve("ws"), tmp.resolve("home"), false, true));
    }

    @Test
    void rejectsMissingManifestAndBadVersion() throws IOException {
        Path zip = tmp.resolve("nomanifest.zip");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(zip))) {
            zos.putNextEntry(new ZipEntry("config.yaml"));
            zos.write("x".getBytes());
            zos.closeEntry();
        }
        assertThrows(IOException.class, () -> BackupService.importFrom(zip,
                tmp.resolve("ws"), tmp.resolve("home"), false, true));

        Path zip2 = tmp.resolve("badversion.zip");
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(zip2))) {
            zos.putNextEntry(new ZipEntry("mewcode-backup.json"));
            zos.write("{\"format\":\"mewcode-backup\",\"version\":2}".getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
        }
        assertThrows(IOException.class, () -> BackupService.importFrom(zip2,
                tmp.resolve("ws"), tmp.resolve("home"), false, true));
    }

    @Test
    void settingsOnlyImportRejectsWorkspacePayload() throws IOException {
        setupTree();
        Path zip = tmp.resolve("full.zip");
        BackupService.exportTo(zip, work, home, false);
        assertThrows(IOException.class, () -> BackupService.importFrom(zip,
                tmp.resolve("ws2"), tmp.resolve("home2"), true, true));
    }
}
