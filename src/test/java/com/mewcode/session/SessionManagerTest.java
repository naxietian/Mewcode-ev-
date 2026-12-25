package com.mewcode.session;

import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.Message;
import com.mewcode.conversation.ThinkingBlock;
import com.mewcode.conversation.ToolResultBlock;
import com.mewcode.conversation.ToolUseBlock;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

class SessionManagerTest {

    @TempDir
    Path dir;

    @Test
    void saveAndLoadRoundtripPreservesOrderRoleAndContent(@TempDir Path dir) {
        String workDir = dir.toString();
        String sessionId = "20260101-120000";

        SessionManager.saveMessage(workDir, sessionId, "user", "hello");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "hi there");
        SessionManager.saveMessage(workDir, sessionId, "user", "how are you?");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "doing well");

        var loaded = SessionManager.loadSession(workDir, sessionId);

        assertEquals(4, loaded.size());

        assertEquals("user", loaded.get(0).role());
        assertEquals("hello", loaded.get(0).content());

        assertEquals("assistant", loaded.get(1).role());
        assertEquals("hi there", loaded.get(1).content());

        assertEquals("user", loaded.get(2).role());
        assertEquals("how are you?", loaded.get(2).content());

        assertEquals("assistant", loaded.get(3).role());
        assertEquals("doing well", loaded.get(3).content());
    }

    @Test
    void rebuildConversationFromPersistedSessionPreservesRoles(@TempDir Path dir) {
        String workDir = dir.toString();
        String sessionId = "20260101-130000";

        SessionManager.saveMessage(workDir, sessionId, "user", "hello");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "hi there");
        SessionManager.saveMessage(workDir, sessionId, "user", "how are you?");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "doing well");

        var loaded = SessionManager.loadSession(workDir, sessionId);
        ConversationManager conversation = SessionManager.rebuildConversation(loaded);

        List<Message> messages = conversation.getMessages();
        assertEquals(4, messages.size());

        assertEquals("user", messages.get(0).getRole());
        assertEquals("hello", messages.get(0).getContent());

        assertEquals("assistant", messages.get(1).getRole());
        assertEquals("hi there", messages.get(1).getContent());

        assertEquals("user", messages.get(2).getRole());
        assertEquals("how are you?", messages.get(2).getContent());

        assertEquals("assistant", messages.get(3).getRole());
        assertEquals("doing well", messages.get(3).getContent());
    }

    @Test
    void loadSessionReturnsEmptyListForMissingSession(@TempDir Path dir) {
        var loaded = SessionManager.loadSession(dir.toString(), "does-not-exist");
        assertNotNull(loaded);
        assertTrue(loaded.isEmpty());
    }

    @Test
    void newIdIsNonEmpty() {
        String id = SessionManager.newId();
        assertNotNull(id);
        assertFalse(id.isBlank());
    }

    // ── compact_boundary round-trip ─────────────────────────────────────

    @Test
    void resumeRebuildsCompactedStateFromBoundary(@TempDir Path dir) {
        String workDir = dir.toString();
        String sessionId = "20260101-140000";

        // Pre-compaction prefix: these original messages stay in the file but
        // must NOT be replayed once a boundary exists.
        SessionManager.saveMessage(workDir, sessionId, "user", "original prefix question");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "original prefix answer");

        // Compaction writes a boundary inlining the summary + kept verbatim tail.
        var keep = List.of(
                new SessionManager.KeepMessage("user", "kept user turn"),
                new SessionManager.KeepMessage("assistant", "kept assistant turn"));
        SessionManager.saveCompactBoundary(workDir, sessionId, "THE SUMMARY", keep);

        // Continuation after the boundary (chained resume /续写).
        SessionManager.saveMessage(workDir, sessionId, "user", "post-boundary question");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "post-boundary answer");

        var loaded = SessionManager.loadSession(workDir, sessionId);

        // Boundary scan finds the boundary + the plain messages after it.
        var scan = SessionManager.findLastCompactBoundary(loaded);
        assertTrue(scan.found());
        assertEquals("THE SUMMARY", scan.boundary().summary());
        assertEquals(2, scan.boundary().keep().size());
        assertEquals(2, scan.after().size());
        assertEquals("post-boundary question", scan.after().get(0).content());

        // Compaction-aware rebuild = [summary as user] + keep + after.
        ConversationManager conv = SessionManager.rebuildConversation(loaded);
        List<Message> msgs = conv.getMessages();
        assertEquals(5, msgs.size());

        // Summary is the leading user message, wrapped in Chinese framing.
        assertEquals("user", msgs.get(0).getRole());
        assertTrue(msgs.get(0).getContent().contains("本次会话延续自之前的对话"));
        assertTrue(msgs.get(0).getContent().contains("THE SUMMARY"));
        assertTrue(msgs.get(0).getContent().contains("近期消息已原样保留"),
                "kept tail is non-empty so the framing should include 近期消息已原样保留");

        // Kept verbatim tail (original text preserved).
        assertEquals("user", msgs.get(1).getRole());
        assertEquals("kept user turn", msgs.get(1).getContent());
        assertEquals("assistant", msgs.get(2).getRole());
        assertEquals("kept assistant turn", msgs.get(2).getContent());

        // Messages appended after the boundary.
        assertEquals("user", msgs.get(3).getRole());
        assertEquals("post-boundary question", msgs.get(3).getContent());
        assertEquals("assistant", msgs.get(4).getRole());
        assertEquals("post-boundary answer", msgs.get(4).getContent());

        // The pre-compaction prefix is NOT replayed.
        boolean prefixReplayed = msgs.stream()
                .anyMatch(m -> m.getContent() != null
                        && (m.getContent().contains("original prefix question")
                            || m.getContent().contains("original prefix answer")));
        assertFalse(prefixReplayed, "pre-boundary original prefix must not be replayed");

        // Raw boundary blob is never replayed as a conversation message.
        boolean blobReplayed = msgs.stream()
                .anyMatch(m -> m.getContent() != null && m.getContent().contains("\"keep\""));
        assertFalse(blobReplayed, "raw boundary JSON blob must not appear in the conversation");
    }

    @Test
    void resumeReplaysEverythingWhenNoBoundary(@TempDir Path dir) {
        // Backward compatibility: an old session with no compact_boundary must
        // replay all messages verbatim, unchanged from the legacy behaviour.
        String workDir = dir.toString();
        String sessionId = "20260101-150000";

        SessionManager.saveMessage(workDir, sessionId, "user", "q1");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "a1");
        SessionManager.saveMessage(workDir, sessionId, "user", "q2");
        SessionManager.saveMessage(workDir, sessionId, "assistant", "a2");

        var loaded = SessionManager.loadSession(workDir, sessionId);
        assertFalse(SessionManager.findLastCompactBoundary(loaded).found());

        ConversationManager conv = SessionManager.rebuildConversation(loaded);
        List<Message> msgs = conv.getMessages();
        assertEquals(4, msgs.size());
        assertEquals("q1", msgs.get(0).getContent());
        assertEquals("a1", msgs.get(1).getContent());
        assertEquals("q2", msgs.get(2).getContent());
        assertEquals("a2", msgs.get(3).getContent());
    }

    @Test
    void onlyLastBoundaryWinsAcrossChainedCompactions(@TempDir Path dir) {
        // Two compactions in one session (chained): resume must rebuild from the
        // LAST boundary only, dropping the first summary + everything before it.
        String workDir = dir.toString();
        String sessionId = "20260101-160000";

        SessionManager.saveMessage(workDir, sessionId, "user", "very old q");
        SessionManager.saveCompactBoundary(workDir, sessionId, "FIRST SUMMARY",
                List.of(new SessionManager.KeepMessage("assistant", "first-kept")));
        SessionManager.saveMessage(workDir, sessionId, "user", "mid q");
        SessionManager.saveCompactBoundary(workDir, sessionId, "SECOND SUMMARY",
                List.of(new SessionManager.KeepMessage("user", "second-kept")));
        SessionManager.saveMessage(workDir, sessionId, "assistant", "newest a");

        var loaded = SessionManager.loadSession(workDir, sessionId);
        var scan = SessionManager.findLastCompactBoundary(loaded);
        assertTrue(scan.found());
        assertEquals("SECOND SUMMARY", scan.boundary().summary());
        assertEquals(1, scan.after().size());
        assertEquals("newest a", scan.after().get(0).content());

        ConversationManager conv = SessionManager.rebuildConversation(loaded);
        List<Message> msgs = conv.getMessages();
        // [SECOND SUMMARY with Chinese framing] + [second-kept] + [newest a]
        assertEquals(3, msgs.size());
        assertTrue(msgs.get(0).getContent().contains("本次会话延续自之前的对话"));
        assertTrue(msgs.get(0).getContent().contains("SECOND SUMMARY"));
        assertEquals("second-kept", msgs.get(1).getContent());
        assertEquals("newest a", msgs.get(2).getContent());

        boolean firstSummaryReplayed = msgs.stream()
                .anyMatch(m -> "FIRST SUMMARY".equals(m.getContent())
                        || "first-kept".equals(m.getContent())
                        || "very old q".equals(m.getContent())
                        || "mid q".equals(m.getContent()));
        assertFalse(firstSummaryReplayed, "only the last boundary's state must be rebuilt");
    }

    @Test
    void saveCompactBoundaryIsNoOpWhenSessionIdBlank(@TempDir Path dir) {
        // Defensive: sub-agents / one-shot callers pass blank ids and must not
        // create a session file.
        SessionManager.saveCompactBoundary(dir.toString(), "", "x", List.of());
        SessionManager.saveCompactBoundary(dir.toString(), null, "x", List.of());
        assertTrue(SessionManager.loadSession(dir.toString(), "").isEmpty());
    }

    @Test
    void 落盘字段名使用snake_case且省略空值() throws Exception {
        var assistant = new Message("assistant", "看看");
        assistant.setToolUses(List.of(new ToolUseBlock("toolu_1", "ReadFile", Map.of("file_path", "main.go"))));
        SessionManager.saveConversationMessage(dir.toString(), "s", assistant);

        var result = new Message("user", "");
        result.setToolResults(List.of(new ToolResultBlock("toolu_1", "package main", false)));
        SessionManager.saveConversationMessage(dir.toString(), "s", result);

        var lines = Files.readAllLines(dir.resolve(".mewcode/sessions/s.jsonl"));
        assertEquals(2, lines.size());
        // 工具调用：落盘字段一律 snake_case
        assertTrue(lines.get(0).contains("\"tool_use_id\":\"toolu_1\""), lines.get(0));
        assertTrue(lines.get(0).contains("\"tool_name\":\"ReadFile\""), lines.get(0));
        assertFalse(lines.get(0).contains("toolUseId"), "不应出现 camelCase");
        // 工具结果：is_error 为 false 时省略
        assertTrue(lines.get(1).contains("\"tool_results\""), lines.get(1));
        assertFalse(lines.get(1).contains("is_error"), "is_error=false 应省略: " + lines.get(1));
    }

    @Test
    void listSessionsUsesFirstUserMessageAndSortsNewestFirst() throws Exception {
        String workDir = dir.toString();
        String older = "20260101-100000-aaaa";
        String newer = "20260101-110000-bbbb";
        SessionManager.saveMessage(workDir, older, "user", "旧会话的问题");
        SessionManager.saveMessage(workDir, older, "assistant", "旧回答");
        SessionManager.saveMessage(workDir, newer, "user", "新会话的问题");
        SessionManager.saveMessage(workDir, newer, "assistant", "新回答");
        SessionManager.saveMessage(workDir, newer, "user", "追问");

        Path base = dir.resolve(".mewcode/sessions");
        Files.setLastModifiedTime(base.resolve(older + ".jsonl"), FileTime.from(Instant.parse("2026-01-01T02:00:00Z")));
        Files.setLastModifiedTime(base.resolve(newer + ".jsonl"), FileTime.from(Instant.parse("2026-01-01T03:00:00Z")));

        var sessions = SessionManager.listSessions(workDir);

        assertEquals(2, sessions.size());
        var first = sessions.get(0);
        assertEquals(newer, first.id());
        assertEquals("新会话的问题", first.firstMessage());
        assertEquals(3, first.messageCount());
        assertEquals(Instant.parse("2026-01-01T03:00:00Z"), first.modTime());
        assertEquals(older, sessions.get(1).id());
        assertEquals(2, sessions.get(1).messageCount());
    }

    @Test
    void listSessionsOmitsFilesWithoutAnyMessage() throws Exception {
        Path base = dir.resolve(".mewcode/sessions");
        Files.createDirectories(base);
        Files.writeString(base.resolve("20260101-000000-empty.jsonl"), "");
        Files.writeString(base.resolve("20260101-000001-blank.jsonl"), "\n\n");

        assertTrue(SessionManager.listSessions(dir.toString()).isEmpty());
    }

    // ── 会话元数据侧车（重命名/置顶/归档）────────────────────────────────

    @Test
    void metaRoundtripNormalizesTitlePinsAndArchive(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();

        SessionManager.saveMeta(workDir, "meta-1", new SessionManager.SessionMeta("  修复登录  ", true, false));
        var loaded = SessionManager.loadMeta(workDir, "meta-1");
        assertEquals("修复登录", loaded.title(), "title 应去首尾空白");
        assertTrue(loaded.pinned());
        assertFalse(loaded.archived());

        Path metaFile = dir.resolve(".mewcode/sessions/meta-1.meta.json");
        String raw = Files.readString(metaFile);
        assertTrue(raw.contains("\"title\":\"修复登录\""), raw);
        assertTrue(raw.contains("\"pinned\":true"), raw);
        assertTrue(raw.contains("\"archived\":false"), raw);

        // 归档 ⇒ 自动取消置顶；空 title 表示清除重命名
        SessionManager.saveMeta(workDir, "meta-1", new SessionManager.SessionMeta("   ", false, true));
        var archived = SessionManager.loadMeta(workDir, "meta-1");
        assertEquals("", archived.title(), "空/空白 title 应归一为空串（清除重命名）");
        assertTrue(archived.archived());
        assertFalse(archived.pinned());

        // 置顶 ⇒ 自动取消归档
        SessionManager.saveMeta(workDir, "meta-2", new SessionManager.SessionMeta("标题", true, false));
        var pinned = SessionManager.loadMeta(workDir, "meta-2");
        assertTrue(pinned.pinned());
        assertFalse(pinned.archived());

        // 同时为 true 时保持互斥：archived 优先（pinned 被清掉），不会出现两者同时为 true
        var both = new SessionManager.SessionMeta("冲突", true, true);
        assertFalse(both.pinned(), "archived=true 必须清掉 pinned");
        assertTrue(both.archived());
        SessionManager.saveMeta(workDir, "meta-3", both);
        var loadedBoth = SessionManager.loadMeta(workDir, "meta-3");
        assertTrue(loadedBoth.archived());
        assertFalse(loadedBoth.pinned());
        assertEquals("冲突", loadedBoth.title());
    }

    @Test
    void loadMetaToleratesMissingCorruptAndWrongTypedSidecar(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();
        var empty = SessionManager.loadMeta(workDir, "missing");
        assertEquals("", empty.title());
        assertFalse(empty.pinned());
        assertFalse(empty.archived());

        Path base = Files.createDirectories(dir.resolve(".mewcode/sessions"));
        Files.writeString(base.resolve("corrupt.meta.json"), "{not-json");
        assertEquals(SessionManager.SessionMeta.EMPTY, SessionManager.loadMeta(workDir, "corrupt"));

        Files.writeString(base.resolve("wrongtype.meta.json"), "{\"title\":123,\"pinned\":\"yes\",\"archived\":1}");
        assertEquals(SessionManager.SessionMeta.EMPTY, SessionManager.loadMeta(workDir, "wrongtype"));

        // 字段可缺省：缺的按默认值补，已有的照常生效；存档里的互斥状态在读取时也会被规范化
        Files.writeString(base.resolve("partial.meta.json"), "{\"title\":\"只重命名\",\"pinned\":true}");
        var partial = SessionManager.loadMeta(workDir, "partial");
        assertEquals("只重命名", partial.title());
        assertTrue(partial.pinned());
        assertFalse(partial.archived());

        Files.writeString(base.resolve("both.meta.json"), "{\"archived\":true,\"pinned\":true}");
        var both = SessionManager.loadMeta(workDir, "both");
        assertTrue(both.archived());
        assertFalse(both.pinned());
    }

    @Test
    void deleteSessionRemovesMetaSidecar(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();
        String sid = "20260101-120000-meta";
        SessionManager.saveMessage(workDir, sid, "user", "你好");
        SessionManager.saveMeta(workDir, sid, new SessionManager.SessionMeta("要删的会话", true, false));
        SessionManager.saveUsage(workDir, sid, 1, 10, 5);

        Path base = dir.resolve(".mewcode/sessions");
        assertTrue(SessionManager.existsOnDisk(workDir, sid));
        assertTrue(Files.exists(base.resolve(sid + ".meta.json")));

        assertTrue(SessionManager.deleteSession(workDir, sid));
        assertFalse(Files.exists(base.resolve(sid + ".jsonl")), "主日志应被删除");
        assertFalse(Files.exists(base.resolve(sid + ".meta.json")), "meta 侧车应随会话一起删除");
        assertFalse(SessionManager.existsOnDisk(workDir, sid));
        assertEquals(SessionManager.SessionMeta.EMPTY, SessionManager.loadMeta(workDir, sid));
        assertFalse(SessionManager.deleteSession(workDir, sid), "重复删除返回 false");

        // 只有 meta 没有主日志的会话（先重命名再对话）：同样算已知、删除后侧车消失
        SessionManager.saveMeta(workDir, "meta-only", new SessionManager.SessionMeta("仅元数据", false, true));
        assertTrue(SessionManager.existsOnDisk(workDir, "meta-only"));
        assertTrue(SessionManager.deleteSession(workDir, "meta-only"));
        assertFalse(Files.exists(base.resolve("meta-only.meta.json")));
        assertFalse(SessionManager.existsOnDisk(workDir, "meta-only"));
    }

    // ── 审批/追问记录（主 JSONL 互动记录）────────────────────────────────

    private static SessionManager.AskUserRecord sampleAskUser(String id) {
        return new SessionManager.AskUserRecord(id,
                List.of(new SessionManager.QuestionRecord("选哪个环境？", "环境",
                        List.of("dev", "prod"), false),
                        new SessionManager.QuestionRecord("附加项", "选项",
                        List.of("日志", "指标"), true)),
                Map.of("0", "dev", "1", "日志,指标"));
    }

    @Test
    void loadSessionKeepsPermissionAndAskUserRecords(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();
        String sid = "20260101-130000-interact";
        SessionManager.saveMessage(workDir, sid, "user", "跑一下 ls");
        SessionManager.savePermission(workDir, sid,
                new SessionManager.PermissionRecord("perm_1", "Bash", "执行 ls 查看目录", "ls *", "allow", ""));
        SessionManager.saveAskUser(workDir, sid, sampleAskUser("ask_2"));
        SessionManager.saveMessage(workDir, sid, "assistant", "完成");

        // 落盘格式：role=system + type + 空 content + ts(epoch 秒) + 互动字段
        var lines = Files.readAllLines(dir.resolve(".mewcode/sessions/" + sid + ".jsonl"));
        assertEquals(4, lines.size());
        String permLine = lines.get(1);
        assertTrue(permLine.contains("\"role\":\"system\""), permLine);
        assertTrue(permLine.contains("\"type\":\"permission\""), permLine);
        assertTrue(permLine.contains("\"content\":\"\""), permLine);
        assertTrue(permLine.contains("\"ts\":"), permLine);
        assertTrue(permLine.contains("\"permission\":{\"id\":\"perm_1\""), permLine);
        assertTrue(permLine.contains("\"toolName\":\"Bash\""), permLine);
        assertTrue(permLine.contains("\"description\":\"执行 ls 查看目录\""), permLine);
        assertTrue(permLine.contains("\"patternPreview\":\"ls *\""), permLine);
        assertTrue(permLine.contains("\"response\":\"allow\""), permLine);
        assertTrue(permLine.contains("\"feedback\":\"\""), permLine);
        assertFalse(permLine.contains("ask_user"), "permission 记录不应混入追问字段");

        String askLine = lines.get(2);
        assertTrue(askLine.contains("\"role\":\"system\""), askLine);
        assertTrue(askLine.contains("\"type\":\"ask_user\""), askLine);
        assertTrue(askLine.contains("\"content\":\"\""), askLine);
        assertTrue(askLine.contains("\"ts\":"), askLine);
        assertTrue(askLine.contains("\"ask_user\":{\"id\":\"ask_2\""), askLine);
        assertTrue(askLine.contains(
                "\"questions\":[{\"question\":\"选哪个环境？\",\"header\":\"环境\",\"options\":[\"dev\",\"prod\"],\"multiSelect\":false}"),
                askLine);
        // answers 是 Map，序列化键顺序不保证（Map.of 每次 JVM 启动顺序可能不同），按条目断言
        assertTrue(askLine.contains("\"answers\":{"), askLine);
        assertTrue(askLine.contains("\"0\":\"dev\""), askLine);
        assertTrue(askLine.contains("\"1\":\"日志,指标\""), askLine);
        assertFalse(askLine.contains("\"permission\""), "ask_user 记录不应混入审批字段");

        // 读取：content 为空但互动字段非空，必须保留而不是当空行丢弃
        var loaded = SessionManager.loadSession(workDir, sid);
        assertEquals(4, loaded.size());
        var perm = loaded.get(1);
        assertEquals("system", perm.role());
        assertEquals("permission", perm.type());
        assertEquals("", perm.content());
        assertTrue(perm.isInteraction());
        assertTrue(perm.isPermission());
        assertFalse(perm.isAskUser());
        assertEquals(new SessionManager.PermissionRecord("perm_1", "Bash", "执行 ls 查看目录", "ls *", "allow", ""),
                perm.permission());

        var ask = loaded.get(2);
        assertEquals("system", ask.role());
        assertEquals("ask_user", ask.type());
        assertEquals("", ask.content());
        assertTrue(ask.isInteraction());
        assertTrue(ask.isAskUser());
        assertFalse(ask.isPermission());
        assertNotNull(ask.askUser());
        assertEquals("ask_2", ask.askUser().id());
        assertEquals(2, ask.askUser().questions().size());
        assertEquals("选哪个环境？", ask.askUser().questions().get(0).question());
        assertEquals("环境", ask.askUser().questions().get(0).header());
        assertEquals(List.of("dev", "prod"), ask.askUser().questions().get(0).options());
        assertFalse(ask.askUser().questions().get(0).multiSelect());
        assertTrue(ask.askUser().questions().get(1).multiSelect());
        assertEquals(Map.of("0", "dev", "1", "日志,指标"), ask.askUser().answers());
        // 普通消息不受影响
        assertEquals("user", loaded.get(0).role());
        assertEquals("assistant", loaded.get(3).role());
    }

    @Test
    void rebuildConversationSkipsInteractionRecords(@TempDir Path dir) {
        String workDir = dir.toString();
        String sid = "20260101-140000-rebuild";
        SessionManager.saveMessage(workDir, sid, "user", "你好");
        SessionManager.savePermission(workDir, sid,
                new SessionManager.PermissionRecord("perm_1", "Bash", "执行 ls", "ls *", "deny", "别乱跑"));
        SessionManager.saveAskUser(workDir, sid, sampleAskUser("ask_2"));
        SessionManager.saveMessage(workDir, sid, "assistant", "好的");

        var loaded = SessionManager.loadSession(workDir, sid);
        assertEquals(4, loaded.size());

        // 互动记录只用于回放，不能变成 user/system 消息污染对话
        List<Message> messages = SessionManager.rebuildConversation(loaded).getMessages();
        assertEquals(2, messages.size());
        assertEquals("user", messages.get(0).getRole());
        assertEquals("你好", messages.get(0).getContent());
        assertEquals("assistant", messages.get(1).getRole());
        assertEquals("好的", messages.get(1).getContent());
        assertTrue(messages.stream().noneMatch(m -> "system".equals(m.getRole())));
    }

    @Test
    void listSessionsMergesMetaAndCountsConversationOnly(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();

        String renamed = "20260101-150000-renamed";
        SessionManager.saveMessage(workDir, renamed, "user", "第一个问题");
        SessionManager.saveMessage(workDir, renamed, "assistant", "回答");
        SessionManager.savePermission(workDir, renamed,
                new SessionManager.PermissionRecord("perm_1", "Bash", "执行 ls", "ls *", "allow", ""));
        SessionManager.saveAskUser(workDir, renamed, sampleAskUser("ask_2"));
        SessionManager.saveMeta(workDir, renamed, new SessionManager.SessionMeta("  重命名的标题  ", true, false));

        String plain = "20260101-150001-plain";
        SessionManager.saveMessage(workDir, plain, "user", "第二个问题");
        SessionManager.saveMessage(workDir, plain, "assistant", "回答二");

        String cleared = "20260101-150002-cleared";
        SessionManager.saveMessage(workDir, cleared, "user", "第三个问题");
        SessionManager.saveMeta(workDir, cleared, new SessionManager.SessionMeta("   ", false, true));

        // 只有 meta、没有对话记录的会话不进入列表（沿用既有口径）
        SessionManager.saveMeta(workDir, "20260101-150003-metaonly",
                new SessionManager.SessionMeta("只有元数据", true, false));

        var sessions = SessionManager.listSessions(workDir);
        var byId = new java.util.HashMap<String, SessionManager.SessionInfo>();
        for (var s : sessions) byId.put(s.id(), s);
        assertEquals(3, sessions.size());
        assertFalse(byId.containsKey("20260101-150003-metaonly"));

        var r = byId.get(renamed);
        assertEquals("第一个问题", r.firstMessage(), "firstMessage 仍取首条 user 消息");
        assertEquals(2, r.messageCount(), "审批/追问记录不计入消息数");
        assertEquals("重命名的标题", r.title(), "title 取 meta 覆盖值（去空白）");
        assertTrue(r.pinned());
        assertFalse(r.archived());

        var p = byId.get(plain);
        assertEquals("第二个问题", p.firstMessage());
        assertEquals("第二个问题", p.title(), "无 meta 时 title 回退到首条 user 消息");
        assertFalse(p.pinned());
        assertFalse(p.archived());

        var c = byId.get(cleared);
        assertEquals("第三个问题", c.title(), "空 title 清除重命名，回退首条 user 消息");
        assertTrue(c.archived());
        assertFalse(c.pinned());
    }

    // ── 思考块落盘（仅展示）────────────────────────────────────────────

    @Test
    void thinkingPersistsAsDisplayOnlyAndNeverEntersModelHistory(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();
        String sid = "20260101-160000-thinking";
        Message user = new Message("user", "解释一下");
        Message assistant = new Message("assistant", "答案");
        assistant.setThinkingBlocks(List.of(
                new ThinkingBlock("先想第一步", "sig-secret-1"),
                new ThinkingBlock("再想第二步", "sig-secret-2")));
        SessionManager.saveConversationMessage(workDir, sid, user);
        SessionManager.saveConversationMessage(workDir, sid, assistant);

        var loaded = SessionManager.loadSession(workDir, sid);
        assertEquals(2, loaded.size());
        assertEquals("解释一下", loaded.get(0).content());
        assertTrue(loaded.get(0).thinking().isEmpty(), "user 记录不落思考块");
        assertEquals("答案", loaded.get(1).content());
        assertEquals(List.of("先想第一步", "再想第二步"), loaded.get(1).thinking(),
                "思考块文本按顺序落盘并随会话加载");

        // 原始 JSONL：assistant 记录带 thinking 文本、不落 signature；user 记录不写该字段
        List<String> lines = Files.readAllLines(dir.resolve(".mewcode/sessions/" + sid + ".jsonl"));
        assertEquals(2, lines.size());
        assertFalse(lines.get(0).contains("\"thinking\""), "空思考不落盘: " + lines.get(0));
        assertTrue(lines.get(1).contains("\"thinking\":[\"先想第一步\",\"再想第二步\"]"),
                "思考块按列表落盘: " + lines.get(1));
        assertFalse(lines.get(1).contains("sig-secret"), "思考签名不落盘: " + lines.get(1));

        // 恢复模型历史：只回正文，不回填思考块（signature 跨会话已失效）
        List<Message> history = SessionManager.rebuildConversation(loaded).getMessages();
        assertEquals(2, history.size());
        assertEquals("答案", history.get(1).getContent());
        assertTrue(history.get(1).getThinkingBlocks() == null
                        || history.get(1).getThinkingBlocks().isEmpty(),
                "思考块不得进入模型历史");
        assertNull(SessionManager.toConversationMessage(loaded.get(1)).getThinkingBlocks(),
                "toConversationMessage 不得回填思考块");
    }

    @Test
    void thinkingOnlyAssistantRecordIsKeptForReplayButSkippedInModelHistory(@TempDir Path dir) {
        String workDir = dir.toString();
        String sid = "20260101-163000-thinking-only";
        Message onlyThinking = new Message("assistant", "");
        onlyThinking.setThinkingBlocks(List.of(new ThinkingBlock("只有思考", "sig-only")));
        SessionManager.saveConversationMessage(workDir, sid, new Message("user", "问题"));
        SessionManager.saveConversationMessage(workDir, sid, onlyThinking);
        SessionManager.saveConversationMessage(workDir, sid, new Message("user", "继续"));
        SessionManager.saveConversationMessage(workDir, sid, new Message("assistant", "答案"));

        var loaded = SessionManager.loadSession(workDir, sid);
        assertEquals(4, loaded.size(), "只带思考块的 assistant 记录不能因 content 为空被过滤");
        assertEquals("", loaded.get(1).content());
        assertEquals(List.of("只有思考"), loaded.get(1).thinking());

        List<Message> history = SessionManager.rebuildConversation(loaded).getMessages();
        assertEquals(List.of("问题", "继续", "答案"),
                history.stream().map(Message::getContent).toList(),
                "只带思考块的空 assistant 记录不得进入模型历史");
        assertTrue(history.stream().allMatch(m -> m.getThinkingBlocks() == null
                || m.getThinkingBlocks().isEmpty()));
    }

    @Test
    void thinkingFollowsCompactBoundaryKeepRecordsButStaysOutOfHistory(@TempDir Path dir) {
        String workDir = dir.toString();
        String sid = "20260101-161000-keep-thinking";
        SessionManager.saveMessage(workDir, sid, "user", "旧问题");
        SessionManager.saveMessage(workDir, sid, "assistant", "旧回答");

        var keep = List.of(
                new SessionManager.KeepMessage("assistant", "保留回答",
                        List.of(), List.of(), List.of("保留的思考")));
        SessionManager.saveCompactBoundary(workDir, sid, "SUMMARY", keep);
        SessionManager.saveMessage(workDir, sid, "user", "边界后问题");
        SessionManager.saveMessage(workDir, sid, "assistant", "边界后回答");

        var loaded = SessionManager.loadSession(workDir, sid);
        var scan = SessionManager.findLastCompactBoundary(loaded);
        assertTrue(scan.found());
        assertEquals(List.of("保留的思考"), scan.boundary().keep().get(0).thinking(),
                "压缩边界的 keep 记录要保留思考块");

        // 回放/恢复路径：keep 里的思考块只出现在记录中，不进入模型历史
        ConversationManager conv = SessionManager.rebuildConversation(loaded);
        List<Message> msgs = conv.getMessages();
        assertEquals(4, msgs.size(), "summary + keep + after(user, assistant)");
        assertEquals("保留回答", msgs.get(1).getContent());
        assertEquals("边界后问题", msgs.get(2).getContent());
        assertEquals("边界后回答", msgs.get(3).getContent());
        assertTrue(msgs.get(1).getThinkingBlocks() == null
                || msgs.get(1).getThinkingBlocks().isEmpty());
    }

    @Test
    void legacyRecordsWithoutThinkingFieldLoadUnchanged(@TempDir Path dir) throws Exception {
        String workDir = dir.toString();
        String sid = "20260101-164000-legacy";
        Path sessions = dir.resolve(".mewcode").resolve("sessions");
        Files.createDirectories(sessions);
        // 旧版本落盘的记录没有 thinking 字段
        Files.writeString(sessions.resolve(sid + ".jsonl"),
                "{\"role\":\"user\",\"content\":\"旧问题\",\"ts\":1700000000}\n"
                        + "{\"role\":\"assistant\",\"content\":\"旧回答\",\"ts\":1700000001}\n",
                StandardCharsets.UTF_8);

        var loaded = SessionManager.loadSession(workDir, sid);
        assertEquals(2, loaded.size());
        assertTrue(loaded.get(0).thinking().isEmpty());
        assertTrue(loaded.get(1).thinking().isEmpty());
        assertEquals("旧回答", loaded.get(1).content());
        List<Message> history = SessionManager.rebuildConversation(loaded).getMessages();
        assertEquals(List.of("旧问题", "旧回答"), history.stream().map(Message::getContent).toList());

        // 新写入的空思考也不会多出 thinking 字段
        SessionManager.saveMessage(workDir, sid, "user", "新问题");
        String raw = Files.readAllLines(sessions.resolve(sid + ".jsonl")).get(2);
        assertFalse(raw.contains("thinking"), raw);
    }
}
