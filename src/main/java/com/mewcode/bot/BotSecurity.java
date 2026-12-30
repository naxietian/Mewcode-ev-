package com.mewcode.bot;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Locale;

/**
 * 机器人平台官方 webhook 验签/解密所需的密码学原语（包内可见，不对外暴露）。
 *
 * <p>覆盖：飞书/Lark 事件签名（SHA-256）与 AES-256-CBC 解密；企业微信
 * msg_signature（SHA-1 字典序）与 AES-256-CBC 解密；OneBot HMAC-SHA1 签名。</p>
 */
final class BotSecurity {

    private BotSecurity() {
    }

    /** 常量时间比较两个字符串（按 UTF-8 字节），任一为空/空白直接失败。 */
    static boolean constantTimeEquals(String expected, String provided) {
        if (expected == null || expected.isEmpty() || provided == null || provided.isEmpty()) {
            return false;
        }
        return MessageDigest.isEqual(
                expected.getBytes(StandardCharsets.UTF_8),
                provided.getBytes(StandardCharsets.UTF_8));
    }

    /**
     * 常量时间比较十六进制签名：十六进制大小写不敏感，provided 允许首尾空白。
     * expected 必须是已归一化的小写十六进制。
     */
    static boolean constantTimeHexEquals(String expectedHex, String providedHex) {
        if (expectedHex == null || expectedHex.isEmpty() || providedHex == null || providedHex.isBlank()) {
            return false;
        }
        String normalized = providedHex.trim().toLowerCase(Locale.ROOT);
        return MessageDigest.isEqual(
                expectedHex.getBytes(StandardCharsets.UTF_8),
                normalized.getBytes(StandardCharsets.UTF_8));
    }

    static String hex(byte[] bytes) {
        return HexFormat.of().formatHex(bytes);
    }

    static String sha256Hex(String input) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            return hex(digest.digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("SHA-256 不可用", e);
        }
    }

    static String sha1Hex(String input) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-1");
            return hex(digest.digest(input.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("SHA-1 不可用", e);
        }
    }

    static String hmacSha1Hex(String secret, String rawBody) {
        try {
            Mac mac = Mac.getInstance("HmacSHA1");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA1"));
            return hex(mac.doFinal(rawBody.getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("HmacSHA1 不可用", e);
        }
    }

    /**
     * 飞书/Lark 事件回调签名：
     * {@code hex(SHA-256(timestamp + nonce + encryptKey + rawBody))}。
     */
    static String feishuEventSignature(String timestamp, String nonce, String encryptKey, String rawBody) {
        return sha256Hex(timestamp + nonce + encryptKey + rawBody);
    }

    /**
     * 企业微信回调签名（加密模式）：
     * {@code hex(SHA-1(sort(token, timestamp, nonce, encrypt) 字典序拼接))}。
     */
    static String weComSignature(String token, String timestamp, String nonce, String encrypt) {
        return sha1OfSorted(token, timestamp, nonce, encrypt);
    }

    /**
     * 企业微信旧版明文回调签名：{@code hex(SHA-1(sort(token, timestamp, nonce) 字典序拼接))}。
     */
    static String weComPlainSignature(String token, String timestamp, String nonce) {
        return sha1OfSorted(token, timestamp, nonce);
    }

    private static String sha1OfSorted(String... parts) {
        String[] sorted = parts.clone();
        Arrays.sort(sorted);
        return sha1Hex(String.join("", sorted));
    }

    /**
     * 飞书/Lark 加密回调解密：key = SHA-256(encryptKey)（32 字节）；
     * 输入 Base64 解码后前 16 字节为 IV，其余为 AES-256-CBC/PKCS7 密文。
     */
    static String decryptFeishu(String encryptBase64, String encryptKey) {
        try {
            byte[] key = MessageDigest.getInstance("SHA-256")
                    .digest(encryptKey.getBytes(StandardCharsets.UTF_8));
            byte[] raw = Base64.getDecoder().decode(encryptBase64.trim());
            if (raw.length <= 16) {
                throw new IllegalArgumentException("密文长度不足（缺少 IV 或密文）");
            }
            byte[] iv = Arrays.copyOfRange(raw, 0, 16);
            byte[] ciphertext = Arrays.copyOfRange(raw, 16, raw.length);
            byte[] plain = pkcs7Unpad(aesCbcDecrypt(key, iv, ciphertext), 16);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (BotException e) {
            throw e;
        } catch (Exception e) {
            throw new BotException("decrypt_failed", "飞书回调解密失败: " + brief(e));
        }
    }

    /**
     * 企业微信回调解密：key = Base64.decode(encodingAesKey + "=")（32 字节），IV = key 前 16 字节；
     * 明文结构 = 16 字节随机数 + 4 字节大端消息长度 + 消息体 + receiveid。
     * 若配置了 corpId，则令 receiveid 必须与之相等。
     *
     * @return 解密后的消息明文（UTF-8）
     */
    static String decryptWeCom(String encodingAesKey, String corpId, String encryptBase64) {
        try {
            String keyText = encodingAesKey.trim();
            if (keyText.length() == 43) {
                keyText = keyText + "=";
            }
            byte[] key = Base64.getDecoder().decode(keyText);
            if (key.length != 32) {
                throw new IllegalArgumentException("encoding_aes_key 解码后不是 32 字节");
            }
            byte[] iv = Arrays.copyOfRange(key, 0, 16);
            byte[] ciphertext = Base64.getDecoder().decode(encryptBase64.trim());
            // 企业微信采用 32 字节分组的 PKCS#7 填充（填充值 1..32），不能直接用 JCE 的 PKCS5Padding
            // （后者只按 16 字节块去填充，填充值 >16 时会误判为 bad padding）。
            byte[] plain = pkcs7Unpad(aesCbcDecrypt(key, iv, ciphertext), 32);
            if (plain.length < 20) {
                throw new IllegalArgumentException("解密结果长度不足");
            }
            int msgLen = ((plain[16] & 0xff) << 24)
                    | ((plain[17] & 0xff) << 16)
                    | ((plain[18] & 0xff) << 8)
                    | (plain[19] & 0xff);
            if (msgLen < 0 || 20L + msgLen > plain.length) {
                throw new IllegalArgumentException("消息长度字段非法: " + msgLen);
            }
            String message = new String(plain, 20, msgLen, StandardCharsets.UTF_8);
            String receiveId = new String(plain, 20 + msgLen, plain.length - 20 - msgLen,
                    StandardCharsets.UTF_8);
            if (corpId != null && !corpId.isBlank() && !corpId.equals(receiveId)) {
                throw new BotException("decrypt_failed",
                        "企微回调 receiveid 不匹配: 期望 " + corpId + "，实际 " + receiveId);
            }
            return message;
        } catch (BotException e) {
            throw e;
        } catch (Exception e) {
            throw new BotException("decrypt_failed", "企微回调解密失败: " + brief(e));
        }
    }

    /** AES-CBC 解密（NoPadding，由调用方按各自平台的分组大小做 PKCS#7 去填充）。 */
    private static byte[] aesCbcDecrypt(byte[] key, byte[] iv, byte[] ciphertext) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/CBC/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
        return cipher.doFinal(ciphertext);
    }

    /**
     * 去除 PKCS#7 填充：blockSize=16 用于飞书/Lark；blockSize=32 用于企业微信（官方按 32 字节补位）。
     * 填充值必须在 1..blockSize 且末尾 pad 个字节都等于 pad，否则视为解密失败。
     */
    private static byte[] pkcs7Unpad(byte[] data, int blockSize) {
        if (data.length == 0 || data.length % 16 != 0) {
            throw new IllegalArgumentException("密文长度非法");
        }
        int pad = data[data.length - 1] & 0xff;
        if (pad < 1 || pad > blockSize || pad > data.length) {
            throw new IllegalArgumentException("PKCS#7 填充非法: padding=" + pad);
        }
        for (int i = data.length - pad; i < data.length; i++) {
            if ((data[i] & 0xff) != pad) {
                throw new IllegalArgumentException("PKCS#7 填充非法");
            }
        }
        return Arrays.copyOf(data, data.length - pad);
    }

    private static String brief(Exception e) {
        String msg = e.getMessage();
        return msg == null || msg.isBlank() ? e.getClass().getSimpleName() : msg;
    }
}
