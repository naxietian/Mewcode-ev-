package com.mewcode.session;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.filehistory.FileHistory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 会话分叉（桌面端功能 4）：前缀复制、来源侧车、标题、todos/changes/file-history 过滤，
 * 源会话不被修改，以及非法分叉点拒绝。
 */
class SessionForkTest {

    @TempDir
    Path workDir;

    private static final ObjectMapper JSON = new ObjectMapper();

    private String seedSource() throws Exception {
        String sid = "src";
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第一问");
        appendRecord(sid, new SessionManager.SessionMessage("assistant", null, "答一", 1001L,
                List.of(new SessionManager.ToolUseRecord("t1", "Read", Map.of("p", "a.txt"))),
                List.of()));
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第二问");
        appendRecord(sid, new SessionManager.SessionMessage("assistant", null, "答二", 1002L,
                List.of(new SessionManager.ToolUseRecord("t2", "Read", Map.of("p", "b.txt"))),
                List.of()));
        SessionManager.saveMessage(workDir.toString(), sid, "user", "第三问");
        return sid;
    }

    private void appendRecord(String sid, SessionManager.SessionMessage record) throws Exception {
        Path file = workDir.resolve(".mewcode/sessions/" + sid + ".jsonl");
        Files.createDirectories(file.getParent());
        Map<String, Object> line = new java.util.LinkedHashMap<>();
        line.put("role", record.role());
        line.put("content", record.content());
        line.put("ts", record.timestamp());
        if (!record.toolUses().isEmpty()) line.put("tool_uses", record.toolUses());
        if (!record.toolResults().isEmpty()) line.put("tool_results", record.toolResults());
        Files.writeString(file, JSON.writeValueAsString(line) + "\n",
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
    }

    @Test
    void forkCopiesPrefixMetaTodosChangesAndSnapshots() throws Exception {
        String src = seedSource();
        SessionManager.saveMeta(workDir.toString(), src, new SessionManager.SessionMeta("源会话", false, false));
        // todos 侧车
        Files.writeString(workDir.resolve(".mewcode/sessions/src.todos.json"), "{\"todos\":[{\"id\":\"1\"}]}");
        // changes：t1 在前缀内，t2 在分叉点之后
        SessionManager.saveFileChange(workDir.toString(), src, "/w/a.txt", "modify", "old", "new", "t1");
        SessionManager.saveFileChange(workDir.toString(), src, "/w/b.txt", "modify", "old2", "new2", "t2");
        // file-history：两条快照，recordCount 2 与 4
        FileHistory fh = new FileHistory(workDir.toString(), src);
        fh.makeSnapshot(0, 2, "第一问");
        fh.makeSnapshot(0, 4, "第二问");

        String forkId = SessionManager.forkSession(workDir.toString(), src, 2, null);

        List<SessionManager.SessionMessage> forked = SessionManager.loadSession(workDir.toString(), forkId);
        assertEquals(3, forked.size());
        assertEquals("第一问", forked.get(0).content());
        assertEquals("第二问", forked.get(2).content());
        // 源会话不变
        assertEquals(5, SessionManager.loadSession(workDir.toString(), src).size());

        // 标题与来源侧车
        assertEquals("源会话（分叉）", SessionManager.loadMeta(workDir.toString(), forkId).title());
        SessionManager.ForkInfo fork = SessionManager.loadForkInfo(workDir.toString(), forkId);
        assertNotNull(fork);
        assertEquals(src, fork.sourceSessionId());
        assertEquals("源会话", fork.sourceTitle());
        assertEquals(2, fork.forkRecord());
        assertTrue(fork.forkedAt() > 0);

        // todos 复制
        assertEquals("{\"todos\":[{\"id\":\"1\"}]}",
                Files.readString(workDir.resolve(".mewcode/sessions/" + forkId + ".todos.json")));
        // changes 只保留前缀内 t1
        List<SessionManager.FileChangeRecord> changes = SessionManager.loadFileChanges(workDir.toString(), forkId);
        assertEquals(1, changes.size());
        assertEquals("t1", changes.get(0).toolId());
        assertEquals("/w/a.txt", changes.get(0).path());
        // file-history 只保留 recordCount <= 2 的快照
        FileHistory forkedFh = new FileHistory(workDir.toString(), forkId);
        assertEquals(1, forkedFh.getSnapshots().size());
        assertEquals(2, forkedFh.getSnapshots().getFirst().recordCount());
        // 列表项带 fork
        var listed = SessionManager.listSessions(workDir.toString()).stream()
                .filter(s -> s.id().equals(forkId)).findFirst().orElseThrow();
        assertNotNull(listed.fork());
        assertEquals(2, listed.fork().forkRecord());
    }

    @Test
    void forkTitleOverrideAndDefaultSourceTitleFallback() throws Exception {
        String src = seedSource();
        String forkId = SessionManager.forkSession(workDir.toString(), src, 0, "自定义标题");
        assertEquals("自定义标题", SessionManager.loadMeta(workDir.toString(), forkId).title());
        // 无 meta 时源标题回退到首条 user 文本
        String forkId2 = SessionManager.forkSession(workDir.toString(), src, 2, "");
        SessionManager.ForkInfo f2 = SessionManager.loadForkInfo(workDir.toString(), forkId2);
        assertEquals("第一问", f2.sourceTitle());
        assertEquals("第一问（分叉）", SessionManager.loadMeta(workDir.toString(), forkId2).title());
    }

    @Test
    void forkRejectsInvalidForkPoints() throws Exception {
        String src = seedSource();
        // 越界
        assertThrows(IllegalArgumentException.class,
                () -> SessionManager.forkSession(workDir.toString(), src, 99, null));
        assertThrows(IllegalArgumentException.class,
                () -> SessionManager.forkSession(workDir.toString(), src, -1, null));
        // assistant 记录不是分叉点
        assertThrows(IllegalArgumentException.class,
                () -> SessionManager.forkSession(workDir.toString(), src, 1, null));
        // 未知会话
        assertThrows(IllegalArgumentException.class,
                () -> SessionManager.forkSession(workDir.toString(), "nope", 0, null));
    }

    @Test
    void deleteSessionRemovesForkSidecar() throws Exception {
        String src = seedSource();
        String forkId = SessionManager.forkSession(workDir.toString(), src, 0, null);
        assertTrue(Files.exists(workDir.resolve(".mewcode/sessions/" + forkId + ".fork.json")));
        assertTrue(SessionManager.deleteSession(workDir.toString(), forkId));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + forkId + ".jsonl")));
        assertFalse(Files.exists(workDir.resolve(".mewcode/sessions/" + forkId + ".fork.json")));
    }
}
