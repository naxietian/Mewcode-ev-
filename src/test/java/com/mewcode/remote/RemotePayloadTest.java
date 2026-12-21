package com.mewcode.remote;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.mewcode.tui.dialog.AskUserDialog;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * M6-B 契约测试（events.md §3.1）：ask_user / permission_request / file_change 帧的负载字段。
 * 只测纯映射函数，不起 Javalin，锁住跨端字段名与空值兜底。
 */
class RemotePayloadTest {

    @Test
    void askUserQuestionsCarryHeaderAndMultiSelect() {
        var questions = List.of(
                new AskUserDialog.Question("要发布吗？", "发布确认",
                        List.of(new AskUserDialog.Option("是", "立即发布"),
                                new AskUserDialog.Option("否", "先等等")), true),
                new AskUserDialog.Question("继续？", null, null, false));

        var mapped = RemoteServer.askUserQuestions(questions);

        assertEquals(2, mapped.size());
        Map<String, Object> first = mapped.get(0);
        assertEquals("要发布吗？", first.get("question"));
        assertEquals("发布确认", first.get("header"));
        assertEquals(List.of("是", "否"), first.get("options"));
        assertEquals(true, first.get("multiSelect"));
        assertTrue(first.containsKey("header"));
        assertTrue(first.containsKey("multiSelect"));

        Map<String, Object> second = mapped.get(1);
        assertEquals("继续？", second.get("question"));
        assertEquals("", second.get("header"), "缺省 header 必须归一为空串");
        assertEquals(List.of(), second.get("options"));
        assertEquals(false, second.get("multiSelect"));

        assertEquals(List.of(), RemoteServer.askUserQuestions(null));
    }

    @Test
    void permissionRequestDataCarriesPatternPreview() {
        Map<String, Object> data = RemoteServer.permissionRequestData(
                "perm_1", "Bash", "跑 git push", "git push *");

        assertEquals("perm_1", data.get("id"));
        assertEquals("Bash", data.get("toolName"));
        assertEquals("跑 git push", data.get("description"));
        assertEquals("git push *", data.get("patternPreview"));
        assertTrue(data.containsKey("patternPreview"));

        Map<String, Object> empty = RemoteServer.permissionRequestData(
                "perm_2", "ReadFile", "读文件", null);
        assertEquals("", empty.get("patternPreview"), "无规则时 patternPreview 为空串");
    }

    @Test
    void fileChangeFrameCarriesToolIdAndContent() {
        Map<String, Object> data = RemoteServer.fileChangeFrame(
                "src/A.java", "modify", "old", "new", "t1");

        assertEquals(Map.of("path", "src/A.java", "kind", "modify",
                "before", "old", "after", "new", "toolId", "t1"), data);

        Map<String, Object> nulls = RemoteServer.fileChangeFrame(null, null, null, null, null);
        assertEquals("", nulls.get("path"));
        assertEquals("", nulls.get("toolId"));
        assertEquals("", nulls.get("before"));
        assertEquals("", nulls.get("after"));
    }
}
