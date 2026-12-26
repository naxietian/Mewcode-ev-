package com.mewcode.conversation;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link FileAttachment} 的模型可见文本块与 {@link Message#modelContent()} 契约。
 */
class FileAttachmentTest {

    private static FileAttachment file(String id, String name, String mediaType, long size) {
        return new FileAttachment(id, name, mediaType, size, "D:\\work\\.mewcode\\attachments\\" + id + ".bin");
    }

    // ── promptBlock 格式 ─────────────────────────────────────────────

    @Test
    void promptBlockMatchesDocumentedFormat() {
        FileAttachment pdf = new FileAttachment("a".repeat(64), "报告.pdf", "application/pdf",
                1_258_291L, "D:\\work\\.mewcode\\attachments\\aaaa.pdf");
        FileAttachment txt = new FileAttachment("b".repeat(64), "notes.txt", "text/plain",
                120L, "D:\\work\\.mewcode\\attachments\\bbbb.txt");

        String block = FileAttachment.promptBlock(List.of(pdf, txt));
        assertEquals("""
                [用户附加的文件（已保存在工作区，请按需使用文件读取工具查看，不要仅凭文件名猜测内容）]
                - 报告.pdf（application/pdf，1.2 MB）：D:\\work\\.mewcode\\attachments\\aaaa.pdf
                - notes.txt（text/plain，120 B）：D:\\work\\.mewcode\\attachments\\bbbb.txt""", block);
    }

    @Test
    void promptBlockIsEmptyForNoFiles() {
        assertEquals("", FileAttachment.promptBlock(null));
        assertEquals("", FileAttachment.promptBlock(List.of()));
    }

    @Test
    void formatSizeUsesBytesKilobytesAndMegabytes() {
        assertEquals("0 B", FileAttachment.formatSize(0));
        assertEquals("120 B", FileAttachment.formatSize(120));
        assertEquals("1023 B", FileAttachment.formatSize(1023));
        assertEquals("1 KB", FileAttachment.formatSize(1024));
        assertEquals("1.5 KB", FileAttachment.formatSize(1536));
        assertEquals("1 MB", FileAttachment.formatSize(1024 * 1024));
        assertEquals("1.2 MB", FileAttachment.formatSize(1_258_291L));
        assertEquals("20 MB", FileAttachment.formatSize(20L * 1024 * 1024));
    }

    @Test
    void promptBlockStripsNewlinesAndTruncatesLongNames() {
        String longName = "x".repeat(250);
        FileAttachment messy = file("c".repeat(64), "line1\nline2\r\n.txt", "text/plain", 1);
        FileAttachment tooLong = file("d".repeat(64), longName, "text/plain", 1);

        String block = FileAttachment.promptBlock(List.of(messy, tooLong));
        String[] lines = block.split("\n");
        assertEquals(3, lines.length, "newlines in names must not break the block layout");
        assertTrue(lines[1].startsWith("- line1line2.txt（"), lines[1]);
        // 200 字符截断：前缀 "- " + 200 个 x + "（..."
        assertTrue(lines[2].startsWith("- " + "x".repeat(200) + "（"), lines[2].length() + ": " + lines[2]);
        assertTrue(!lines[2].contains("x".repeat(201)));
    }

    @Test
    void promptBlockFallsBackToIdWhenNameIsBlank() {
        FileAttachment nameless = file("e".repeat(64), "  ", "application/octet-stream", 1);
        String block = FileAttachment.promptBlock(List.of(nameless));
        assertTrue(block.contains("- " + "e".repeat(64) + "（"), block);
    }

    @Test
    void constructorNormalizesNullFields() {
        FileAttachment f = new FileAttachment(null, null, "", -5, null);
        assertEquals("", f.id());
        assertEquals("", f.name());
        assertEquals("application/octet-stream", f.mediaType());
        assertEquals(0, f.size());
        assertEquals("", f.path());
    }

    // ── Message.modelContent ─────────────────────────────────────────

    @Test
    void modelContentWithoutFilesEqualsRawContent() {
        Message plain = new Message("user", "hello");
        assertEquals("hello", plain.modelContent());
        assertNull(plain.getFiles());

        Message nullContent = new Message("user", null);
        assertNull(nullContent.modelContent());
    }

    @Test
    void modelContentAppendsFileBlockAfterText() {
        Message msg = new Message("user", "看看这个文件");
        msg.setFiles(List.of(file("f".repeat(64), "a.pdf", "application/pdf", 2048)));
        String expectedBlock = FileAttachment.promptBlock(msg.getFiles());
        assertEquals("看看这个文件\n\n" + expectedBlock, msg.modelContent());
        // UI 使用的原始 content 不被污染
        assertEquals("看看这个文件", msg.getContent());
    }

    @Test
    void modelContentForFileOnlyMessageIsJustTheBlock() {
        Message msg = new Message("user", "");
        msg.setFiles(List.of(file("f".repeat(64), "a.pdf", "application/pdf", 2048)));
        assertEquals(FileAttachment.promptBlock(msg.getFiles()), msg.modelContent());

        Message nullContent = new Message("user", null);
        nullContent.setFiles(List.of(file("f".repeat(64), "a.pdf", "application/pdf", 2048)));
        assertEquals(FileAttachment.promptBlock(nullContent.getFiles()), nullContent.modelContent());
    }

    @Test
    void userFilesOnlyReturnsFilesForUserRole() {
        Message user = new Message("user", "x");
        user.setFiles(List.of(file("f".repeat(64), "a.pdf", "application/pdf", 1)));
        assertEquals(1, FileAttachment.userFiles(user).size());

        Message assistant = new Message("assistant", "x");
        assistant.setFiles(List.of(file("f".repeat(64), "a.pdf", "application/pdf", 1)));
        assertTrue(FileAttachment.userFiles(assistant).isEmpty());
        assertTrue(FileAttachment.userFiles(null).isEmpty());
    }

    // ── ConversationManager.addUserMessage 三参重载 ──────────────────

    @Test
    void addUserMessageCopiesImagesAndFilesDefensively() {
        ConversationManager conv = new ConversationManager();
        List<ImageBlock> images = new ArrayList<>(List.of(new ImageBlock("image/png", "iVBORw0KGgo=")));
        List<FileAttachment> files = new ArrayList<>(
                List.of(file("f".repeat(64), "a.pdf", "application/pdf", 1)));
        conv.addUserMessage("x", images, files);
        images.clear();
        files.clear();

        Message msg = conv.getMessages().get(0);
        assertEquals("x", msg.getContent());
        assertEquals(1, msg.getImages().size());
        assertEquals(1, msg.getFiles().size());
        assertEquals("a.pdf", msg.getFiles().get(0).name());
    }

    @Test
    void twoArgOverloadsLeaveFilesEmpty() {
        ConversationManager conv = new ConversationManager();
        conv.addUserMessage("plain");
        conv.addUserMessage("with image", List.of(new ImageBlock("image/png", "iVBORw0KGgo=")));
        assertNull(conv.getMessages().get(0).getFiles());
        assertNull(conv.getMessages().get(1).getFiles());
    }
}
