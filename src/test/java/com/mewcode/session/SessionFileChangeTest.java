package com.mewcode.session;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** 文件变更侧车（{@code <sid>.changes.jsonl}）：往返、容错、枚举排除与删除清理。 */
class SessionFileChangeTest {

    @TempDir
    Path tempDir;

    private Path sessionsDir() {
        return tempDir.resolve(".mewcode").resolve("sessions");
    }

    @Test
    void fileChangeSidecarRoundTripsAndStaysOutOfSessionList() throws Exception {
        String wd = tempDir.toString();
        SessionManager.saveMessage(wd, "s1", "user", "改一下 A.java");
        SessionManager.saveFileChange(wd, "s1", "src/A.java", "modify", "old", "new", "t1");
        SessionManager.saveFileChange(wd, "s1", "src/B.java", "create", null, "hello", "t2");

        assertEquals(List.of(
                        new SessionManager.FileChangeRecord("t1", "src/A.java", "modify", "old", "new"),
                        new SessionManager.FileChangeRecord("t2", "src/B.java", "create", "", "hello")),
                SessionManager.loadFileChanges(wd, "s1"));

        // 侧车以 .jsonl 结尾，但绝不能出现在会话列表里
        var sessions = SessionManager.listSessions(wd);
        assertEquals(1, sessions.size());
        assertEquals("s1", sessions.getFirst().id());
        assertEquals(1, SessionManager.listSessions(wd).stream()
                .filter(s -> s.id().equals("s1")).count());

        // 搜索只扫会话主日志：只存在于侧车里的文本不能被搜到
        SessionManager.saveFileChange(wd, "s1", "src/C.java", "modify", "", "sidecar-only-needle", "t3");
        assertTrue(SessionSearch.search(wd, "sidecar-only-needle", 10).isEmpty(),
                "changes 侧车不能进全文搜索");
        assertEquals(1, SessionSearch.search(wd, "A.java", 10).size(),
                "会话主日志仍应可正常搜索");
    }

    @Test
    void corruptAndPartialLinesAreSkippedOnRead() throws Exception {
        String wd = tempDir.toString();
        SessionManager.saveFileChange(wd, "s1", "A.java", "create", "", "a", "t1");
        Path sidecar = sessionsDir().resolve("s1.changes.jsonl");
        // 追加：空行、截断的 JSON、缺少 kind 的残缺记录、合法记录
        Files.writeString(sidecar, Files.readString(sidecar)
                + "\n"
                + "{\"toolId\":\"t2\",\"path\":\"B.java\",\"kind\":\"mod"
                + "\n"
                + "{\"toolId\":\"t3\",\"path\":\"C.java\"}\n"
                + "{\"toolId\":\"t4\",\"path\":\"D.java\",\"kind\":\"delete\",\"before\":\"d\",\"after\":\"\"}\n");

        List<SessionManager.FileChangeRecord> changes = SessionManager.loadFileChanges(wd, "s1");

        // 坏行与残缺行跳过，前后的合法记录都要保留
        assertEquals(List.of(
                        new SessionManager.FileChangeRecord("t1", "A.java", "create", "", "a"),
                        new SessionManager.FileChangeRecord("t4", "D.java", "delete", "d", "")),
                changes);
    }

    @Test
    void deletingSessionRemovesMainLogAndAllSidecars() throws Exception {
        String wd = tempDir.toString();
        SessionManager.saveMessage(wd, "s2", "user", "hi");
        SessionManager.saveFileChange(wd, "s2", "A.java", "create", "", "x", "t1");
        SessionManager.saveUsage(wd, "s2", 1, 1, 1);

        assertTrue(SessionManager.deleteSession(wd, "s2"));

        assertFalse(Files.exists(sessionsDir().resolve("s2.jsonl")));
        assertFalse(Files.exists(sessionsDir().resolve("s2.changes.jsonl")));
        assertFalse(Files.exists(sessionsDir().resolve("s2.usage.jsonl")));
        assertTrue(SessionManager.listSessions(wd).isEmpty());
        assertTrue(SessionManager.loadFileChanges(wd, "s2").isEmpty());
        assertFalse(SessionManager.deleteSession(wd, "s2"), "已删除的会话再删返回 false");
    }

    @Test
    void oldSessionWithoutSidecarHasNoChanges() {
        String wd = tempDir.toString();
        SessionManager.saveMessage(wd, "old", "user", "hi");

        assertTrue(SessionManager.loadFileChanges(wd, "old").isEmpty());
        // 空参数是 no-op，不抛异常
        SessionManager.saveFileChange(null, "s", "A.java", "modify", "", "", "t1");
        assertTrue(SessionManager.loadFileChanges(wd, null).isEmpty());
        assertFalse(SessionManager.deleteSession(null, "s"));
    }
}
