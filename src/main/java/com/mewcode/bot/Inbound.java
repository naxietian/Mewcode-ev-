package com.mewcode.bot;

/**
 * 解析后的入站机器人消息。url_verification 也是其中一种形态（challenge 非空）。
 */
public final class Inbound {

    private final String text;
    private final String user;
    private final String conversation;
    private final boolean urlVerification;
    private final String challenge;

    private Inbound(String text, String user, String conversation,
                    boolean urlVerification, String challenge) {
        this.text = text;
        this.user = user;
        this.conversation = conversation;
        this.urlVerification = urlVerification;
        this.challenge = challenge;
    }

    public static Inbound message(String text, String user, String conversation) {
        return new Inbound(text == null ? "" : text,
                user == null ? "" : user,
                conversation == null ? "" : conversation,
                false, null);
    }

    public static Inbound urlVerification(String challenge) {
        return new Inbound("", "", "", true, challenge);
    }

    public String text() {
        return text;
    }

    public String user() {
        return user;
    }

    public String conversation() {
        return conversation;
    }

    public boolean isUrlVerification() {
        return urlVerification;
    }

    public String challenge() {
        return challenge;
    }

    // 兼容 JavaBean 风格访问
    public String getText() {
        return text;
    }

    public String getUser() {
        return user;
    }

    public String getConversation() {
        return conversation;
    }

    public boolean getUrlVerification() {
        return urlVerification;
    }

    public String getChallenge() {
        return challenge;
    }
}
