package com.mewcode.conversation;

import java.util.List;

public class Message {

    private String role;
    private String content;

    private List<ThinkingBlock> thinkingBlocks;
    private List<ToolUseBlock> toolUses;

    private List<ToolResultBlock> toolResults;

    /** User-supplied images (null/empty for non-user messages). */
    private List<ImageBlock> images;

    /** User-supplied non-image file attachments (null/empty for non-user messages). */
    private List<FileAttachment> files;

    /**
     * 落盘时保留的附件引用（图片引用 + 文件引用，内容寻址 id，不含字节）。
     * 由恢复/发送路径回填，只用于再次持久化（压缩边界、重新落盘）时保持引用形态、
     * 不把图片字节内联进 JSONL；不参与模型输入。
     */
    private List<com.mewcode.session.SessionManager.AttachmentRef> attachments;

    public Message(String role, String content) {
        this.role = role;
        this.content = content;
    }

    public String getRole() { return role; }
    public void setRole(String role) { this.role = role; }

    public String getContent() { return content; }
    public void setContent(String content) { this.content = content; }

    public List<ThinkingBlock> getThinkingBlocks() { return thinkingBlocks; }

    public void setThinkingBlocks(List<ThinkingBlock> thinkingBlocks) { this.thinkingBlocks = thinkingBlocks; }

    public List<ToolUseBlock> getToolUses() { return toolUses; }

    public void setToolUses(List<ToolUseBlock> toolUses) { this.toolUses = toolUses; }

    public List<ToolResultBlock> getToolResults() { return toolResults; }
    public void setToolResults(List<ToolResultBlock> toolResults) { this.toolResults = toolResults; }

    public List<ImageBlock> getImages() { return images; }

    public void setImages(List<ImageBlock> images) { this.images = images; }

    public List<FileAttachment> getFiles() { return files; }

    public void setFiles(List<FileAttachment> files) { this.files = files; }

    public List<com.mewcode.session.SessionManager.AttachmentRef> getAttachments() { return attachments; }

    public void setAttachments(List<com.mewcode.session.SessionManager.AttachmentRef> attachments) {
        this.attachments = attachments;
    }

    /**
     * Text this message contributes to the model request: the raw {@code content} plus the
     * prompt block for any attached non-image files. With no files this is exactly
     * {@code content} ({@code null} stays {@code null}); with empty content it is just the
     * file block. UI display code should keep using {@link #getContent()}.
     */
    public String modelContent() {
        String block = FileAttachment.promptBlock(files);
        if (block.isEmpty()) return content;
        if (content == null || content.isEmpty()) return block;
        return content + "\n\n" + block;
    }
}
