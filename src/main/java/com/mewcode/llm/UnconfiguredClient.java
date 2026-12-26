package com.mewcode.llm;

import com.mewcode.conversation.ConversationManager;

import java.util.List;
import java.util.Map;
import java.util.concurrent.BlockingQueue;

/**
 * 尚未配置任何模型服务时的占位客户端。
 *
 * <p>桌面端首次启动允许先进入欢迎页（不再弹“填 API Key”的独立设置窗），此时
 * {@code RemoteServer} 仍需要一套完整的工具/会话/设置页来工作，所以用这个占位实现
 * 代替真实 LLM 客户端。真正的用户消息会在 {@code RemoteServer.handleUserMessage}
 * 入口处被拦截并广播明确提示，不会走到这里；这里再抛异常只是最后一道保险。
 */
public class UnconfiguredClient implements LlmClient {

    public static final String MESSAGE = "尚未配置模型服务，请在「设置 → 模型服务」中添加并保存一个供应商";

    @Override
    public BlockingQueue<StreamEvent> stream(ConversationManager conv, List<Map<String, Object>> tools) {
        throw new LlmException(MESSAGE);
    }

    @Override
    public void setSystemPrompt(String prompt) {
        /* 占位实现：没有可发送的对话 */
    }
}
