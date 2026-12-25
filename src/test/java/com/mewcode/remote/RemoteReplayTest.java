package com.mewcode.remote;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.mewcode.filehistory.FileHistory;
import com.mewcode.remote.protocol.EventEnvelope;
import com.mewcode.remote.protocol.SseHub;
import com.mewcode.session.SessionManager;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * 回放帧契约测试：activate、重启恢复与 {@code /resume} 共用
 * {@link RemoteServer#replayFrames}。
 *
 * <p>锁住三件跨端约定（events.md §3.4.4 ↔ reduce.ts）：消息帧用 {@code text} 键（旧
 * {@code /resume} 实现写 {@code content}，前端只读 text，Web UI 因此显示空块）；每条回放
 * 帧带 0-based {@code record} 锚点；{@code checkpoint} 插在 recordCount 对应的消息之前，
 * {@code tool_use}/{@code tool_result} 跟在所属记录之后按序回放。
 *
 * <p>与 {@link UsageWiringTest} 一致，只测纯逻辑、不起 Javalin：帧生成是"消息 + 快照进、
 * 帧序列出"的纯函数，handler 只是把它接到 {@code publish} 上。
 */
class RemoteReplayTest {

    private final List<Map.Entry<String, Map<String, Object>>> frames = new ArrayList<>();

    private void replay(List<SessionManager.SessionMessage> messages,
                        List<FileHistory.Snapshot> snapshots) {
        replay(messages, snapshots, List.of());
    }

    private void replay(List<SessionManager.SessionMessage> messages,
                        List<FileHistory.Snapshot> snapshots,
                        List<SessionManager.FileChangeRecord> fileChanges) {
        RemoteServer.replayFrames(messages, snapshots, fileChanges,
                (type, data) -> frames.add(Map.entry(type, data)));
    }

    private static SessionManager.SessionMessage user(String text) {
        return new SessionManager.SessionMessage("user", text, 0);
    }

    private static SessionManager.SessionMessage assistant(String text) {
        return new SessionManager.SessionMessage("assistant", text, 0);
    }

    private static SessionManager.SessionMessage assistant(String text, List<String> thinking) {
        return new SessionManager.SessionMessage("assistant", text, 0, thinking);
    }

    private static FileHistory.Snapshot snapshot(long id, int recordCount) {
        Map<String, FileHistory.Backup> backups = new LinkedHashMap<>();
        backups.put("D:/proj/A.java", new FileHistory.Backup("a@v1", 1));
        return new FileHistory.Snapshot(id, 0, recordCount, "u" + id, backups, Instant.ofEpochMilli(1000 + id));
    }

    private List<String> types() {
        return frames.stream().map(Map.Entry::getKey).toList();
    }

    @Test
    void messageFramesUseTextKeyAndRecordAnchors() {
        replay(List.of(user("hi"), assistant("hello")), List.of());

        assertEquals(List.of("replay_user", "replay_assistant"), types());
        assertEquals("hi", frames.get(0).getValue().get("text"));
        assertEquals(0, frames.get(0).getValue().get("record"));
        assertEquals("hello", frames.get(1).getValue().get("text"));
        assertEquals(1, frames.get(1).getValue().get("record"));
        // 旧 /resume 写 {"content": ...}：前端 reduce 只读 text，会渲染成空块
        assertTrue(frames.stream().noneMatch(f -> f.getValue().containsKey("content")));
    }

    @Test
    void toolBlocksFollowTheirRecordInOrder() {
        var toolUse = new SessionManager.ToolUseRecord("t1", "Read", Map.of("path", "A.java"));
        var toolResult = new SessionManager.ToolResultRecord("t1", "ok", false);
        replay(List.of(user("hi"),
                        new SessionManager.SessionMessage("assistant", null, "读一下", 0,
                                List.of(toolUse), List.of(toolResult))),
                List.of());

        assertEquals(List.of("replay_user", "replay_assistant", "tool_use", "tool_result"), types());
        assertEquals(1, frames.get(2).getValue().get("record"));
        assertEquals("t1", frames.get(2).getValue().get("toolId"));
        assertEquals("Read", frames.get(2).getValue().get("toolName"));
        assertEquals(1, frames.get(3).getValue().get("record"));
        assertEquals("ok", frames.get(3).getValue().get("output"));
        assertEquals(false, frames.get(3).getValue().get("isError"));
    }

    @Test
    void checkpointIsEmittedBeforeTheMessageAtRecordCount() {
        replay(List.of(user("a"), assistant("b"), user("c")), List.of(snapshot(7, 1)));

        assertEquals(List.of("replay_user", "checkpoint", "replay_assistant", "replay_user"), types());
        Map<String, Object> checkpoint = frames.get(1).getValue();
        assertEquals(7L, checkpoint.get("id"));
        assertEquals(1, checkpoint.get("recordCount"));
        assertEquals("u7", checkpoint.get("userText"));
        assertEquals(1007L, checkpoint.get("ts"));
        assertEquals(List.of("D:/proj/A.java"), checkpoint.get("files"));
    }

    @Test
    void leftoverCheckpointsAreAppendedAfterTheLastRecord() {
        // 压缩后记录数可能小于 recordCount：对不上的检查点统一补在末尾，不能丢
        replay(List.of(user("a")), List.of(snapshot(3, 9)));

        assertEquals(List.of("replay_user", "checkpoint"), types());
        assertEquals(3L, frames.get(1).getValue().get("id"));
    }

    @Test
    void checkpointsAreSortedByRecordCount() {
        // FileHistory 落盘顺序不保证按记录排序；回放必须先排好再按位置插入
        replay(List.of(user("a"), assistant("b")), List.of(snapshot(2, 1), snapshot(1, 0)));

        assertEquals(List.of("checkpoint", "replay_user", "checkpoint", "replay_assistant"), types());
        assertEquals(1L, frames.get(0).getValue().get("id"));
        assertEquals(2L, frames.get(2).getValue().get("id"));
    }

    @Test
    void fileChangesReplayRightAfterTheirToolBlocks() {
        var toolUse = new SessionManager.ToolUseRecord("t1", "WriteFile", Map.of("file_path", "A.java"));
        var toolResult = new SessionManager.ToolResultRecord("t1", "ok", false);
        var later = new SessionManager.SessionMessage("assistant", null, "再改 B",
                0, List.of(new SessionManager.ToolUseRecord("t2", "EditFile", Map.of("file_path", "B.java"))),
                List.of(new SessionManager.ToolResultRecord("t2", "ok", false)));
        replay(List.of(user("hi"),
                        new SessionManager.SessionMessage("assistant", null, "改 A", 0,
                                List.of(toolUse), List.of(toolResult)),
                        later),
                List.of(),
                List.of(
                        // 故意乱序：回放时按 toolId 挂回所属工具块，而不是按侧车顺序硬塞
                        new SessionManager.FileChangeRecord("t2", "B.java", "modify", "b1", "b2"),
                        new SessionManager.FileChangeRecord("t1", "A.java", "create", "", "a1"),
                        new SessionManager.FileChangeRecord("", "C.java", "delete", "c1", "")));

        assertEquals(List.of("replay_user", "replay_assistant",
                        "tool_use", "tool_result", "file_change",
                        "replay_assistant", "tool_use", "tool_result", "file_change",
                        "file_change"),
                types());
        Map<String, Object> aChange = frames.get(4).getValue();
        assertEquals("t1", aChange.get("toolId"));
        assertEquals("A.java", aChange.get("path"));
        assertEquals("create", aChange.get("kind"));
        assertEquals("", aChange.get("before"));
        assertEquals("a1", aChange.get("after"));
        Map<String, Object> bChange = frames.get(8).getValue();
        assertEquals("t2", bChange.get("toolId"));
        assertEquals("B.java", bChange.get("path"));
        assertEquals("modify", bChange.get("kind"));
        // toolId 为空的变更对不上任何工具块，末尾兜底补发，不能丢
        Map<String, Object> orphan = frames.get(9).getValue();
        assertEquals("C.java", orphan.get("path"));
        assertEquals("delete", orphan.get("kind"));
        assertEquals("c1", orphan.get("before"));
        assertEquals("", orphan.get("after"));
    }

    @Test
    void fileChangesWithMissingToolBlockAreAppendedAtEnd() {
        replay(List.of(user("hi")), List.of(),
                List.of(new SessionManager.FileChangeRecord("gone", "Old.java", "modify", "x", "y")));

        assertEquals(List.of("replay_user", "file_change"), types());
        assertEquals("gone", frames.get(1).getValue().get("toolId"));
        assertEquals("Old.java", frames.get(1).getValue().get("path"));
    }

    @Test
    void oldSessionWithoutFileChangeSidecarReplaysUnchanged() {
        // 旧会话没有 .changes.jsonl：装饰数据为空，回放序列与从前完全一致
        replay(List.of(user("hi"), assistant("hello")), List.of());

        assertEquals(List.of("replay_user", "replay_assistant"), types());
        assertTrue(types().stream().noneMatch("file_change"::equals));
    }

    @Test
    void historyIsPublishedOnlyOncePerHub() {
        // 观察窗/切换留下的 hub 已持有同一批 replay_* 帧；切回时再灌一遍会让
        // GET /messages 与前端时间线各叠一份（reduce 对 replay_* 是无条件追加的）
        SseHub target = new SseHub(16, "s1");
        List<EventEnvelope> cached = List.of(
                new EventEnvelope("replay_user", 1, "s1", 0L, Map.of("text", "hi")));
        boolean[] replayedFromDisk = {false};

        assertTrue(RemoteServer.publishHistory(target, cached,
                () -> replayedFromDisk[0] = true, target::publish));
        assertEquals(1, target.buffered().size());

        assertEquals(false, RemoteServer.publishHistory(target, cached,
                () -> replayedFromDisk[0] = true, target::publish));
        assertEquals(1, target.buffered().size());
        assertEquals(false, replayedFromDisk[0]);

        // /clear（以及切走时的 clear）会让前端时间线清空：缓冲从 clear 起才有效，
        // 切回时必须重灌，否则回放到 clear 处就停成空时间线
        target.markHistoryStale();
        assertTrue(RemoteServer.publishHistory(target, cached,
                () -> replayedFromDisk[0] = true, target::publish));
        assertEquals(2, target.buffered().size());
    }

    @Test
    void permissionRecordReplaysAsPairedRequestAndSettledWithSameRecordAnchor() {
        // 主日志记录：0=user, 1=permission, 2=assistant；回放帧成对出现且 record 都锚定到 1
        var permission = new SessionManager.PermissionRecord(
                "perm_1", "Bash", "执行 ls 查看目录", "ls *", "deny", "太危险");
        replay(List.of(user("跑一下"), new SessionManager.SessionMessage(
                        "system", "permission", "", 1_700_000_000L,
                        List.of(), List.of(), permission, null),
                assistant("好的")),
                List.of());

        assertEquals(List.of("replay_user", "permission_request", "permission_settled", "replay_assistant"),
                types());

        Map<String, Object> request = frames.get(1).getValue();
        assertEquals("perm_1", request.get("id"));
        assertEquals("Bash", request.get("toolName"));
        assertEquals("执行 ls 查看目录", request.get("description"));
        assertEquals("ls *", request.get("patternPreview"));
        assertEquals(1, request.get("record"));

        Map<String, Object> settled = frames.get(2).getValue();
        assertEquals("perm_1", settled.get("id"));
        assertEquals("deny", settled.get("response"));
        assertEquals("太危险", settled.get("feedback"));
        assertEquals(1, settled.get("record"));

        assertEquals(0, frames.get(0).getValue().get("record"));
        assertEquals(2, frames.get(3).getValue().get("record"));
    }

    @Test
    void askUserRecordReplaysQuestionsAndAnswersWithSameRecordAnchor() {
        var ask = new SessionManager.AskUserRecord("ask_2",
                List.of(new SessionManager.QuestionRecord("选哪个环境？", "环境", List.of("dev", "prod"), false),
                        new SessionManager.QuestionRecord("要哪些附加项？", "附加", List.of("日志", "指标"), true)),
                Map.of("0", "dev", "1", "日志,指标"));
        replay(List.of(user("配置一下"), new SessionManager.SessionMessage(
                        "system", "ask_user", "", 1_700_000_000L,
                        List.of(), List.of(), null, ask),
                assistant("已配置")),
                List.of());

        assertEquals(List.of("replay_user", "ask_user", "ask_user_settled", "replay_assistant"), types());

        Map<String, Object> asked = frames.get(1).getValue();
        assertEquals("ask_2", asked.get("id"));
        assertEquals(1, asked.get("record"));
        List<?> questions = (List<?>) asked.get("questions");
        assertEquals(2, questions.size());
        @SuppressWarnings("unchecked")
        Map<String, Object> q0 = (Map<String, Object>) questions.get(0);
        assertEquals("选哪个环境？", q0.get("question"));
        assertEquals("环境", q0.get("header"));
        assertEquals(List.of("dev", "prod"), q0.get("options"));
        assertEquals(false, q0.get("multiSelect"));
        @SuppressWarnings("unchecked")
        Map<String, Object> q1 = (Map<String, Object>) questions.get(1);
        assertEquals("要哪些附加项？", q1.get("question"));
        assertEquals("附加", q1.get("header"));
        assertEquals(List.of("日志", "指标"), q1.get("options"));
        assertEquals(true, q1.get("multiSelect"));

        Map<String, Object> settled = frames.get(2).getValue();
        assertEquals("ask_2", settled.get("id"));
        assertEquals(Map.of("0", "dev", "1", "日志,指标"), settled.get("answers"));
        assertEquals(1, settled.get("record"));

        assertEquals(0, frames.get(0).getValue().get("record"));
        assertEquals(2, frames.get(3).getValue().get("record"));
    }

    @Test
    void freshHubFallsBackToDiskReplay() {
        SseHub target = new SseHub(16, "s1");
        boolean[] replayedFromDisk = {false};

        assertTrue(RemoteServer.publishHistory(target, List.of(),
                () -> replayedFromDisk[0] = true, target::publish));
        assertTrue(replayedFromDisk[0]);
        // 空历史也算"已就绪"：重复切换不应再触发磁盘回放
        assertEquals(false, RemoteServer.publishHistory(target, null,
                () -> replayedFromDisk[0] = true, target::publish));
    }

    // ── 思考块回放（仅展示，带 record 锚点）──────────────────────────────

    @Test
    void thinkingFramesPrecedeAssistantWithSameRecordAnchor() {
        replay(List.of(
                user("问题"),
                assistant("答案", List.of("先想", "再想")),
                user("继续"),
                assistant("好的")), List.of());

        assertEquals(List.of("replay_user", "thinking_text", "thinking_text",
                "replay_assistant", "replay_user", "replay_assistant"), types());
        Map<String, Object> first = frames.get(1).getValue();
        assertEquals("先想", first.get("text"));
        assertEquals(1, first.get("record"));
        Map<String, Object> second = frames.get(2).getValue();
        assertEquals("再想", second.get("text"));
        assertEquals(1, second.get("record"));
        Map<String, Object> answer = frames.get(3).getValue();
        assertEquals("答案", answer.get("text"));
        assertEquals(1, answer.get("record"));
        // 没有思考块的记录（record 0/2/3）不产生 thinking_text
        assertEquals(2, types().stream().filter("thinking_text"::equals).count());
    }

    @Test
    void thinkingOnlyAssistantReplaysWithoutEmptyAssistantFrame() {
        replay(List.of(
                user("问题"),
                assistant("", List.of("只思考不回答")),
                user("继续"),
                assistant("答案")), List.of());

        assertEquals(List.of("replay_user", "thinking_text", "replay_user", "replay_assistant"),
                types());
        assertEquals("只思考不回答", frames.get(1).getValue().get("text"));
        assertEquals(1, frames.get(1).getValue().get("record"));
        assertEquals(2, frames.get(2).getValue().get("record"));
        assertEquals(3, frames.get(3).getValue().get("record"));
        assertTrue(frames.stream().noneMatch(f -> "replay_assistant".equals(f.getKey())
                && "".equals(f.getValue().get("text"))), "不得回放空正文 assistant 帧");
    }

    @Test
    void thinkingAndToolCallsReplayInOrderWithoutEmptyAssistant() {
        var toolUse = new SessionManager.ToolUseRecord("t1", "Read", Map.of("path", "A.java"));
        var toolResult = new SessionManager.ToolResultRecord("t1", "ok", false);
        SessionManager.SessionMessage withTools = new SessionManager.SessionMessage(
                "assistant", null, null, 0L, List.of(toolUse), List.of(toolResult),
                null, null, List.of("工具前思考"));
        replay(List.of(user("读一下"), withTools, user("继续"), assistant("读完了")), List.of());

        assertEquals(List.of("replay_user", "thinking_text", "tool_use", "tool_result",
                "replay_user", "replay_assistant"), types());
        assertEquals(1, frames.get(1).getValue().get("record"));
        assertEquals(1, frames.get(2).getValue().get("record"));
        assertEquals("t1", frames.get(2).getValue().get("toolId"));
        assertEquals(1, frames.get(3).getValue().get("record"));
        Map<String, Object> answer = frames.get(5).getValue();
        assertEquals("读完了", answer.get("text"));
        assertEquals(3, answer.get("record"));
    }
}
