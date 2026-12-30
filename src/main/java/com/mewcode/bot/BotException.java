package com.mewcode.bot;

/**
 * 机器人网关错误：携带稳定的机器可读 code（由 RemoteServer 映射成 HTTP 状态码）。
 */
public class BotException extends RuntimeException {

    private final String code;

    public BotException(String code, String message) {
        super(message);
        this.code = code;
    }

    public String code() {
        return code;
    }

    public String getCode() {
        return code;
    }

    /** 与 RemoteServer 的错误映射保持一致的 HTTP 状态码。 */
    public int httpStatus() {
        return switch (code == null ? "" : code) {
            case "invalid_request", "empty_message", "decrypt_failed" -> 400;
            case "invalid_token", "invalid_signature" -> 401;
            case "sender_not_allowed", "channel_disabled", "bots_disabled" -> 403;
            case "channel_not_found" -> 404;
            case "send_failed" -> 502;
            default -> 400;
        };
    }
}
