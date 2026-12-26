package com.mewcode.session;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Base64;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 附件治理（桌面端功能 9）在存储/会话层的测试：孤儿清理（dryRun、只删孤儿、保留共享引用、
 * 兼容历史引用形态）、会话删除回收（共享附件保留、独享附件删除）、归档不删文件、
 * rewind/truncate 不破坏引用、过期会话清理回收附件。
 */
class AttachmentGovernanceTest {

    @TempDir
    Path dir;

    private AttachmentStore store() {
        return new AttachmentStore(dir);
    }

    private static String b64(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    private Path attachmentsDir() {
        return dir.resolve(".mewcode").resolve("attachments");
    }

    private Path sessionFile(String sid) {
        return dir.resolve(".mewcode").resolve("sessions").resolve(sid + ".jsonl");
    }

    private static List<SessionManager.AttachmentRef> refs(AttachmentStore.StoredAttachment... items) {
        return java.util.Arrays.stream(items)
                .map(a -> new SessionManager.AttachmentRef(a.id(), a.mediaType(), a.size(), a.name()))
                .toList();
    }

    private void assertStored(AttachmentStore.StoredAttachment a, boolean expected, String why) {
        assertNotNull(a.file());
        assertEquals(expected, Files.exists(attachmentsDir().resolve(a.file())),
                why + " data file " + a.file());
        assertEquals(expected, Files.exists(attachmentsDir().resolve(a.id() + ".json")),
                why + " sidecar " + a.id() + ".json");
    }

    // ── 孤儿清理 ────────────────────────────────────────────────────────

    @Test
    void cleanupDryRunOnlyCountsThenDeletesOrphansKeepsReferencedAndShared() throws Exception {
        AttachmentStore store = store();
        var onlyS1 = store.store("text/plain", b64("only-s1"), "s1.txt");
        var shared = store.store("text/plain", b64("shared"), "shared.txt");
        var onlyS2 = store.store("text/plain", b64("only-s2"), "s2.txt");
        var orphanA = store.store("text/plain", b64("orphan-aaa"), "oa.txt");
        var orphanB = store.store("text/plain", b64("orphan-bbbbb"), "ob.txt");

        String s1 = SessionManager.newId();
        String s2 = SessionManager.newId();
        SessionManager.saveMessage(dir.toString(), s1, "user", "带附件", List.of(),
                refs(onlyS1, shared));
        SessionManager.saveMessage(dir.toString(), s2, "user", "另一个会话", List.of(),
                refs(shared, onlyS2));

        long orphanBytes = orphanA.size() + orphanB.size();
        List<AttachmentStore.StoredAttachment> all = List.of(onlyS1, shared, onlyS2, orphanA, orphanB);

        // dryRun：只统计不删除；逻辑等价于"将被清理的孤儿"
        AttachmentStore.CleanupResult planned = store.cleanup(true);
        assertEquals(2, planned.removed());
        assertEquals(orphanBytes, planned.removedBytes());
        assertEquals(3, planned.kept());
        for (var a : all) assertStored(a, true, "dryRun 后文件必须原样保留");

        // 真正清理：只删两个孤儿（数据文件 + 元数据），被引用与共享的保留
        AttachmentStore.CleanupResult actual = store.cleanup(false);
        assertEquals(2, actual.removed());
        assertEquals(orphanBytes, actual.removedBytes());
        assertEquals(3, actual.kept());
        assertStored(orphanA, false, "孤儿 A 应被删除");
        assertStored(orphanB, false, "孤儿 B 应被删除");
        assertStored(onlyS1, true, "仅 s1 引用也必须保留");
        assertStored(shared, true, "共享附件必须保留");
        assertStored(onlyS2, true, "仅 s2 引用也必须保留");

        // 再次清理是幂等的：没有孤儿可删
        AttachmentStore.CleanupResult again = store.cleanup(false);
        assertEquals(0, again.removed());
        assertEquals(0L, again.removedBytes());
        assertEquals(3, again.kept());
    }

    @Test
    void cleanupHonorsReferencesInHistoricalJsonlShapesIncludingFileNameForm() throws Exception {
        AttachmentStore store = store();
        var byId = store.store("application/pdf", b64("pdf-bytes"), "a.pdf");
        var byFileName = store.store("image/png", b64("png-bytes"), "b.png");
        var orphan = store.store("text/plain", b64("orphan"), "o.txt");

        // 历史/旧格式：attachments[].id、images 内对象 id、以及版本占位里的 "<sha>.<ext>" 文件名
        Path sessions = dir.resolve(".mewcode").resolve("sessions");
        Files.createDirectories(sessions);
        Files.writeString(sessions.resolve(SessionManager.newId() + ".jsonl"),
                "{\"role\":\"user\",\"content\":\"old\",\"attachments\":[{\"id\":\""
                        + byId.id() + "\",\"media_type\":\"application/pdf\"}]}\n", StandardCharsets.UTF_8);
        Files.writeString(sessions.resolve(SessionManager.newId() + ".jsonl"),
                "{\"role\":\"user\",\"content\":\"legacy\",\"images\":[{\"file\":\""
                        + byFileName.id() + ".png\"}]}\n", StandardCharsets.UTF_8);

        AttachmentStore.CleanupResult result = store.cleanup(false);

        assertEquals(1, result.removed(), "只有未出现的附件是孤儿");
        assertEquals(orphan.size(), result.removedBytes());
        assertEquals(2, result.kept());
        assertStored(orphan, false, "孤儿应删除");
        assertStored(byId, true, "id 形态引用应保留");
        assertStored(byFileName, true, "文件名形态引用应保留");
    }

    @Test
    void cleanupOnMissingAttachmentsDirectoryIsNoOpAndOrphanOnlyWorkspaceIsCleaned() throws Exception {
        // 目录不存在：0/0/0，不报错
        AttachmentStore.CleanupResult empty = store().cleanup(false);
        assertEquals(0, empty.removed());
        assertEquals(0L, empty.removedBytes());
        assertEquals(0, empty.kept());
        assertEquals(0, store().cleanup(true).removed());

        // 有附件但没有任何会话日志：全部视为孤儿
        AttachmentStore store = store();
        var a = store.store("text/plain", b64("nobody-refers"), "a.txt");
        AttachmentStore.CleanupResult result = store.cleanup(false);
        assertEquals(1, result.removed());
        assertEquals(a.size(), result.removedBytes());
        assertEquals(0, result.kept());
        assertStored(a, false, "无会话引用应删除");
    }

    // ── 会话删除回收 ────────────────────────────────────────────────────

    @Test
    void deleteSessionRecyclesExclusiveAttachmentsButKeepsSharedUntilLastOwnerDeleted() throws Exception {
        AttachmentStore store = store();
        var shared = store.store("text/plain", b64("shared-between-two"), "shared.txt");
        var exclusive1 = store.store("text/plain", b64("s1-only"), "s1.txt");
        var exclusive2 = store.store("text/plain", b64("s2-only"), "s2.txt");
        String s1 = SessionManager.newId();
        String s2 = SessionManager.newId();
        SessionManager.saveMessage(dir.toString(), s1, "user", "s1", List.of(), refs(shared, exclusive1));
        SessionManager.saveMessage(dir.toString(), s2, "user", "s2", List.of(), refs(shared, exclusive2));

        assertTrue(SessionManager.deleteSession(dir.toString(), s1));
        assertFalse(Files.exists(sessionFile(s1)), "会话主日志应删除");
        assertStored(exclusive1, false, "仅 s1 引用的附件应随删除回收");
        assertStored(shared, true, "仍被 s2 引用的共享附件不能删");
        assertStored(exclusive2, true, "s2 的独享附件不受影响");

        assertTrue(SessionManager.deleteSession(dir.toString(), s2));
        assertStored(shared, false, "最后一个引用者删除后共享附件才回收");
        assertStored(exclusive2, false, "s2 独享附件回收");
    }

    @Test
    void deleteUnknownSessionReturnsFalseAndTouchesNothing() throws Exception {
        AttachmentStore store = store();
        var a = store.store("text/plain", b64("keep-me"), "a.txt");
        String s1 = SessionManager.newId();
        SessionManager.saveMessage(dir.toString(), s1, "user", "x", List.of(), refs(a));

        assertFalse(SessionManager.deleteSession(dir.toString(), "no-such-session"));
        assertFalse(SessionManager.deleteSession(dir.toString(), ""));
        assertStored(a, true, "删除不存在的会话不能动附件");
    }

    @Test
    void archiveDoesNotDeleteAttachmentsAndCleanupStillKeepsThem() throws Exception {
        AttachmentStore store = store();
        var a = store.store("text/plain", b64("archived-session-file"), "a.txt");
        String s1 = SessionManager.newId();
        SessionManager.saveMessage(dir.toString(), s1, "user", "x", List.of(), refs(a));

        // 归档只是元数据标记，不删会话日志也不删附件
        SessionManager.saveMeta(dir.toString(), s1, new SessionManager.SessionMeta("归档会话", false, true));
        assertStored(a, true, "归档不删文件");
        assertTrue(Files.exists(sessionFile(s1)), "归档保留会话日志");

        AttachmentStore.CleanupResult cleanup = store.cleanup(false);
        assertEquals(0, cleanup.removed());
        assertEquals(1, cleanup.kept());
        assertStored(a, true, "归档会话仍引用附件，孤儿清理不能删");

        // 真正删除会话才回收
        assertTrue(SessionManager.deleteSession(dir.toString(), s1));
        assertStored(a, false, "删除归档会话后回收独享附件");
    }

    // ── rewind / truncate 不破坏引用 ─────────────────────────────────────

    @Test
    void truncateNeverDeletesAttachmentsAndUndoRestoresReferencesBeforeAnyCleanup() throws Exception {
        AttachmentStore store = store();
        var a = store.store("text/plain", b64("first-turn-file"), "a.txt");
        var b = store.store("text/plain", b64("second-turn-file"), "b.txt");
        String sid = SessionManager.newId();
        SessionManager.saveMessage(dir.toString(), sid, "user", "第一轮", List.of(), refs(a));
        SessionManager.saveMessage(dir.toString(), sid, "assistant", "回复一");
        SessionManager.saveMessage(dir.toString(), sid, "user", "第二轮", List.of(), refs(b));
        SessionManager.saveMessage(dir.toString(), sid, "assistant", "回复二");
        byte[] beforeRewind = SessionManager.readSessionBytes(dir.toString(), sid);

        // rewind 到第 2 条记录：只截断日志，不删任何附件
        assertEquals(2, SessionManager.truncateTo(dir.toString(), sid, 2));
        assertStored(a, true, "保留记录引用的附件仍在");
        assertStored(b, true, "被截断记录引用的附件不被 rewind 删除（留给显式清理）");

        // 模拟 rewind undo：恢复原日志，引用仍在；此时清理不能把 b 当孤儿
        Files.write(sessionFile(sid), beforeRewind);
        assertArrayEquals(beforeRewind, SessionManager.readSessionBytes(dir.toString(), sid));
        AttachmentStore.CleanupResult afterUndo = store.cleanup(false);
        assertEquals(0, afterUndo.removed(), "undo 恢复引用后两个附件都不是孤儿");
        assertEquals(2, afterUndo.kept());

        // 再次 rewind 后显式清理：只剩被截断日志引用不到的 b 被回收，a 保留
        assertEquals(2, SessionManager.truncateTo(dir.toString(), sid, 2));
        AttachmentStore.CleanupResult afterRewind = store.cleanup(false);
        assertEquals(1, afterRewind.removed());
        assertEquals(b.size(), afterRewind.removedBytes());
        assertEquals(1, afterRewind.kept());
        assertStored(a, true, "保留记录引用的 a 仍在");
        assertStored(b, false, "仅被截断记录引用的 b 成为孤儿并被显式清理");
    }

    // ── 过期会话自动清理 ─────────────────────────────────────────────────

    @Test
    void cleanExpiredSessionsRecyclesExclusiveAttachmentsAndKeepsSharedWithFreshSession() throws Exception {
        AttachmentStore store = store();
        var exclusive = store.store("text/plain", b64("expired-session-only"), "e.txt");
        var shared = store.store("text/plain", b64("also-in-fresh-session"), "s.txt");
        String oldSid = SessionManager.newId();
        String freshSid = SessionManager.newId();
        SessionManager.saveMessage(dir.toString(), oldSid, "user", "old", List.of(),
                refs(exclusive, shared));
        SessionManager.saveMessage(dir.toString(), freshSid, "user", "fresh", List.of(), refs(shared));

        // 把旧会话主日志的修改时间拨到 40 天前（阈值 30 天）
        FileTime old = FileTime.from(Instant.now().minus(40, ChronoUnit.DAYS));
        Files.setLastModifiedTime(sessionFile(oldSid), old);

        SessionManager.cleanExpiredSessions(dir.toString());

        assertFalse(Files.exists(sessionFile(oldSid)), "过期会话日志应被清理");
        assertTrue(Files.exists(sessionFile(freshSid)), "未过期会话保留");
        assertStored(exclusive, false, "过期会话独享附件回收");
        assertStored(shared, true, "仍被新会话引用的共享附件保留");
    }
}
