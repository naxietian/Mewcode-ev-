package com.mewcode.bot;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.AppConfig;
import com.mewcode.config.ConfigLoader;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.junit.jupiter.api.io.TempDir;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 平台官方回调验签/解密测试：飞书/Lark 签名+AES、企业微信 msg_signature+AES（GET echostr 与 POST 消息）、
 * OneBot HMAC-SHA1、未配置官方密钥时的旧行为兼容，以及 ConfigLoader 对新字段的合并与校验。
 *
 * <p>测试侧用 JCA 独立构造真实平台格式的签名与密文（不复用生产实现），以验证端到端互通性。</p>
 */
class BotWebhookVerificationTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static final String FEISHU_ENCRYPT_KEY = "feishu-encrypt-key-123";
    private static final String FEISHU_VERIFICATION_TOKEN = "feishu-verify-token-456";

    private static final String WECOM_TOKEN = "wecom-token-123";
    private static final String WECOM_CORP_ID = "ww1234567890abcdef";
    /** 32 字节 0x00..0x1f 的 Base64（去掉末尾 '=' 后为 43 位企业微信 EncodingAESKey）。 */
    private static final String WECOM_AES_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

    private static final String ONEBOT_SECRET = "onebot-hmac-secret";
    private static final String ONEBOT_TOKEN = "onebot-bearer-token";

    @TempDir
    Path tempDir;

    // ────────────────────────────────────────────────────────────────────
    // 官方安全判定
    // ────────────────────────────────────────────────────────────────────

    @Test
    void usesOfficialSecurity按渠道判定() {
        BotManager manager = new BotManager(new BotSettings());

        BotChannel feishuNone = channel("f0", "feishu", null);
        assertFalse(manager.usesOfficialSecurity(feishuNone));

        BotChannel feishuTokenOnly = channel("f1", "feishu", null);
        feishuTokenOnly.setVerificationToken("vt");
        assertTrue(manager.usesOfficialSecurity(feishuTokenOnly));

        BotChannel larkKeyOnly = channel("l1", "lark", null);
        larkKeyOnly.setEncryptKey("ek");
        assertTrue(manager.usesOfficialSecurity(larkKeyOnly));

        BotChannel wecomPlain = channel("w0", "wecom", "t");
        assertFalse(manager.usesOfficialSecurity(wecomPlain));
        wecomPlain.setEncodingAesKey(WECOM_AES_KEY);
        assertTrue(manager.usesOfficialSecurity(wecomPlain));

        BotChannel onebotPlain = channel("o0", "onebot", "t");
        assertFalse(manager.usesOfficialSecurity(onebotPlain));
        onebotPlain.setSecret("s");
        assertTrue(manager.usesOfficialSecurity(onebotPlain));

        BotChannel generic = channel("g0", "generic", "t");
        assertFalse(manager.usesOfficialSecurity(generic));
        assertFalse(manager.usesOfficialSecurity(null));
    }

    // ────────────────────────────────────────────────────────────────────
    // 飞书 / Lark
    // ────────────────────────────────────────────────────────────────────

    @Test
    void 飞书加密的url_verification验签解密并返回challenge() throws Exception {
        BotManager manager = new BotManager(settingsWith(feishuChannel()));

        String plain = MAPPER.writeValueAsString(Map.of(
                "type", "url_verification",
                "challenge", "chal-enc-123",
                "token", FEISHU_VERIFICATION_TOKEN));
        String raw = "{\"encrypt\":\"" + feishuEncrypt(plain, FEISHU_ENCRYPT_KEY) + "\"}";
        Map<String, String> headers = feishuHeaders("1730000000", "nonce-enc", FEISHU_ENCRYPT_KEY, raw);

        Inbound in = manager.verifyAndParse(feishuChannel(), headers, raw, Map.of());
        assertTrue(in.isUrlVerification());
        assertEquals("chal-enc-123", in.challenge());
    }

    @Test
    void 飞书明文签名url_verification成功() throws Exception {
        BotManager manager = new BotManager(settingsWith(feishuChannel()));

        String raw = MAPPER.writeValueAsString(Map.of(
                "type", "url_verification",
                "challenge", "chal-plain-456",
                "token", FEISHU_VERIFICATION_TOKEN));
        Map<String, String> headers = feishuHeaders("1730000001", "nonce-plain", FEISHU_ENCRYPT_KEY, raw);

        Inbound in = manager.verifyAndParse(feishuChannel(), headers, raw, Map.of());
        assertTrue(in.isUrlVerification());
        assertEquals("chal-plain-456", in.challenge());
    }

    @Test
    void 飞书加密文本消息验签解密并解析() throws Exception {
        BotManager manager = new BotManager(settingsWith(feishuChannel()));

        String plain = feishuTextPayload(FEISHU_VERIFICATION_TOKEN, FEISHU_VERIFICATION_TOKEN, " 你好 MewCode ");
        String raw = "{\"encrypt\":\"" + feishuEncrypt(plain, FEISHU_ENCRYPT_KEY) + "\"}";
        Map<String, String> headers = feishuHeaders("1730000002", "nonce-msg", FEISHU_ENCRYPT_KEY, raw);

        Inbound in = manager.verifyAndParse(feishuChannel(), headers, raw, Map.of());
        assertFalse(in.isUrlVerification());
        assertEquals("你好 MewCode", in.text());
        assertEquals("ou_abc", in.user());
        assertEquals("oc_chat", in.conversation());
    }

    @Test
    void 飞书仅header携带token也支持() throws Exception {
        BotManager manager = new BotManager(settingsWith(feishuChannel()));

        // payload 顶层不含 token，只有 header.token（事件 v2 的常见形态）
        String plain = feishuTextPayload(null, FEISHU_VERIFICATION_TOKEN, "header token only");
        String raw = "{\"encrypt\":\"" + feishuEncrypt(plain, FEISHU_ENCRYPT_KEY) + "\"}";
        Map<String, String> headers = feishuHeaders("1730000003", "nonce-hdr", FEISHU_ENCRYPT_KEY, raw);
        Inbound in = manager.verifyAndParse(feishuChannel(), headers, raw, Map.of());
        assertEquals("header token only", in.text());

        // payload 与 header 都没有 token，但请求头 X-Lark-Request-Token 携带
        String plainNoToken = feishuTextPayload(null, null, "request token header");
        String raw2 = "{\"encrypt\":\"" + feishuEncrypt(plainNoToken, FEISHU_ENCRYPT_KEY) + "\"}";
        Map<String, String> headers2 = new LinkedHashMap<>(
                feishuHeaders("1730000004", "nonce-rt", FEISHU_ENCRYPT_KEY, raw2));
        headers2.put("X-Lark-Request-Token", FEISHU_VERIFICATION_TOKEN);
        Inbound in2 = manager.verifyAndParse(feishuChannel(), headers2, raw2, Map.of());
        assertEquals("request token header", in2.text());
    }

    @Test
    void 飞书验签与token失败场景() throws Exception {
        BotManager manager = new BotManager(settingsWith(feishuChannel()));
        String raw = MAPPER.writeValueAsString(Map.of(
                "type", "url_verification",
                "challenge", "chal",
                "token", FEISHU_VERIFICATION_TOKEN));
        Map<String, String> good = feishuHeaders("1730000005", "nonce-err", FEISHU_ENCRYPT_KEY, raw);

        // 1) 签名错误
        Map<String, String> badSig = new LinkedHashMap<>(good);
        badSig.put("x-lark-signature", flipHex(good.get("x-lark-signature")));
        BotException e1 = expectCode("invalid_signature",
                () -> manager.verifyAndParse(feishuChannel(), badSig, raw, Map.of()));
        assertEquals(401, e1.httpStatus());

        // 2) 缺少签名头（全部缺失 / 只缺 nonce）
        expectCode("invalid_signature",
                () -> manager.verifyAndParse(feishuChannel(), Map.of(), raw, Map.of()));
        expectCode("invalid_signature",
                () -> manager.verifyAndParse(feishuChannel(),
                        Map.of("x-lark-request-timestamp", "1730000005",
                                "x-lark-signature", good.get("x-lark-signature")),
                        raw, Map.of()));

        // 3) payload token 错误（签名正确）
        String rawWrongToken = MAPPER.writeValueAsString(Map.of(
                "type", "url_verification",
                "challenge", "chal",
                "token", "wrong-token"));
        Map<String, String> headersWrongToken = feishuHeaders("1730000006", "n", FEISHU_ENCRYPT_KEY, rawWrongToken);
        expectCode("invalid_signature",
                () -> manager.verifyAndParse(feishuChannel(), headersWrongToken, rawWrongToken, Map.of()));

        // 4) payload token 正确但 header token 不一致：任一候选不符即拒绝
        Map<String, String> headerTokenMismatch = new LinkedHashMap<>(good);
        headerTokenMismatch.put("X-Lark-Request-Token", "another-token");
        expectCode("invalid_signature",
                () -> manager.verifyAndParse(feishuChannel(), headerTokenMismatch, raw, Map.of()));

        // 5) 加密请求未配置 encrypt_key → decrypt_failed（400）
        BotChannel tokenOnly = channel("feishu-token-only", "feishu", null);
        tokenOnly.setVerificationToken(FEISHU_VERIFICATION_TOKEN);
        String plain = MAPPER.writeValueAsString(Map.of(
                "type", "url_verification",
                "challenge", "chal",
                "token", FEISHU_VERIFICATION_TOKEN));
        String encryptedRaw = "{\"encrypt\":\"" + feishuEncrypt(plain, FEISHU_ENCRYPT_KEY) + "\"}";
        BotException e2 = expectCode("decrypt_failed",
                () -> manager.verifyAndParse(tokenOnly, Map.of(), encryptedRaw, Map.of()));
        assertEquals(400, e2.httpStatus());

        // 6) 用错误的 encrypt_key 加密（签名仍用配置的 key 计算）→ decrypt_failed
        String wrongKeyRaw = "{\"encrypt\":\"" + feishuEncrypt(plain, "another-encrypt-key") + "\"}";
        Map<String, String> headersWrongKey = feishuHeaders("1730000007", "n", FEISHU_ENCRYPT_KEY, wrongKeyRaw);
        expectCode("decrypt_failed",
                () -> manager.verifyAndParse(feishuChannel(), headersWrongKey, wrongKeyRaw, Map.of()));
    }

    @Test
    void 飞书未配置官方密钥时走旧parseInbound() throws Exception {
        BotChannel legacy = channel("feishu-legacy", "feishu", "shared-token");
        BotManager manager = new BotManager(settingsWith(legacy));
        assertFalse(manager.usesOfficialSecurity(legacy));

        String event = feishuTextPayload(null, null, "旧行为");
        Inbound in = manager.verifyAndParse(legacy, Map.of(), event, Map.of());
        assertEquals("旧行为", in.text());

        Inbound verify = manager.verifyAndParse(legacy, Map.of(),
                "{\"type\":\"url_verification\",\"challenge\":\"legacy-chal\"}", Map.of());
        assertTrue(verify.isUrlVerification());
        assertEquals("legacy-chal", verify.challenge());
    }

    // ────────────────────────────────────────────────────────────────────
    // 企业微信
    // ────────────────────────────────────────────────────────────────────

    @Test
    void 企微GET回调echostr验签解密返回明文() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));

        String echoPlain = "echo-plain-12345";
        String encrypted = weComEncrypt(echoPlain, WECOM_CORP_ID);
        String ts = "1730000100";
        String nonce = "wecom-nonce-1";
        String signature = weComSignature(WECOM_TOKEN, ts, nonce, encrypted);
        Map<String, String> query = new LinkedHashMap<>();
        query.put("msg_signature", signature);
        query.put("timestamp", ts);
        query.put("nonce", nonce);
        query.put("echostr", encrypted);

        assertEquals(echoPlain, manager.verifyEcho(wecomChannel(), query));

        // query key 大小写不敏感（handler 可能保留原始大小写）
        Map<String, String> upperQuery = new LinkedHashMap<>();
        query.forEach((k, v) -> upperQuery.put(k, v));
        assertEquals(echoPlain, manager.verifyEcho(wecomChannel(), upperQuery));
    }

    @Test
    void 企微GET回调失败场景() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));
        String encrypted = weComEncrypt("echo", WECOM_CORP_ID);
        String ts = "1730000101";
        String nonce = "n";
        String sig = weComSignature(WECOM_TOKEN, ts, nonce, encrypted);

        // 签名错误
        Map<String, String> badSig = new LinkedHashMap<>();
        badSig.put("msg_signature", flipHex(sig));
        badSig.put("timestamp", ts);
        badSig.put("nonce", nonce);
        badSig.put("echostr", encrypted);
        expectCode("invalid_signature", () -> manager.verifyEcho(wecomChannel(), badSig));

        // 缺少签名参数
        expectCode("invalid_signature", () -> manager.verifyEcho(wecomChannel(),
                Map.of("timestamp", ts, "nonce", nonce, "echostr", encrypted)));
        expectCode("invalid_signature", () -> manager.verifyEcho(wecomChannel(),
                Map.of("msg_signature", sig, "nonce", nonce, "echostr", encrypted)));
        expectCode("invalid_signature", () -> manager.verifyEcho(wecomChannel(),
                Map.of("msg_signature", sig, "timestamp", ts, "echostr", encrypted)));

        // 缺少 echostr
        expectCode("invalid_request", () -> manager.verifyEcho(wecomChannel(),
                Map.of("msg_signature", sig, "timestamp", ts, "nonce", nonce)));

        // 非企微渠道
        expectCode("invalid_request", () -> manager.verifyEcho(feishuChannel(),
                Map.of("msg_signature", sig, "timestamp", ts, "nonce", nonce, "echostr", encrypted)));

        // 企微但未配置 encoding_aes_key
        BotChannel noAes = channel("wecom-no-aes", "wecom", WECOM_TOKEN);
        expectCode("invalid_request", () -> manager.verifyEcho(noAes,
                Map.of("msg_signature", sig, "timestamp", ts, "nonce", nonce, "echostr", encrypted)));

        // 企微加密模式但缺 token
        BotChannel noToken = channel("wecom-no-token", "wecom", null);
        noToken.setEncodingAesKey(WECOM_AES_KEY);
        noToken.setCorpId(WECOM_CORP_ID);
        expectCode("invalid_request", () -> manager.verifyEcho(noToken,
                Map.of("msg_signature", sig, "timestamp", ts, "nonce", nonce, "echostr", encrypted)));

        // receiveid 不匹配 → decrypt_failed（签名本身用该密文计算，仍正确）
        String otherCorpEncrypted = weComEncrypt("echo", "ww-other-corp");
        String otherSig = weComSignature(WECOM_TOKEN, ts, nonce, otherCorpEncrypted);
        Map<String, String> wrongCorp = new LinkedHashMap<>();
        wrongCorp.put("msg_signature", otherSig);
        wrongCorp.put("timestamp", ts);
        wrongCorp.put("nonce", nonce);
        wrongCorp.put("echostr", otherCorpEncrypted);
        BotException dec = expectCode("decrypt_failed", () -> manager.verifyEcho(wecomChannel(), wrongCorp));
        assertEquals(400, dec.httpStatus());
    }

    @Test
    void 企微POST加密文本消息验签解密并解析() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));

        String inner = "<xml>"
                + "<ToUserName><![CDATA[" + WECOM_CORP_ID + "]]></ToUserName>"
                + "<FromUserName><![CDATA[zhangsan]]></FromUserName>"
                + "<CreateTime>1730000200</CreateTime>"
                + "<MsgType><![CDATA[text]]></MsgType>"
                + "<Content><![CDATA[ 你好企微  ]]></Content>"
                + "<MsgId>987654321</MsgId>"
                + "<AgentID>1000002</AgentID>"
                + "</xml>";
        String encrypted = weComEncrypt(inner, WECOM_CORP_ID);
        String raw = weComOuterXml(encrypted);
        String ts = "1730000200";
        String nonce = "wecom-nonce-2";
        Map<String, String> query = weComQuery(encrypted, ts, nonce);

        Inbound in = manager.verifyAndParse(wecomChannel(), Map.of(), raw, query);
        assertFalse(in.isUrlVerification());
        assertEquals("你好企微", in.text());
        assertEquals("zhangsan", in.user());
        assertEquals(WECOM_CORP_ID, in.conversation(), "无 ChatId 时回退到 ToUserName");
    }

    @Test
    void 企微POST群聊优先取ChatId作为会话() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));
        String inner = "<xml>"
                + "<ToUserName><![CDATA[" + WECOM_CORP_ID + "]]></ToUserName>"
                + "<FromUserName><![CDATA[lisi]]></FromUserName>"
                + "<ChatId><![CDATA[chat-group-1]]></ChatId>"
                + "<MsgType><![CDATA[text]]></MsgType>"
                + "<Content><![CDATA[群消息]]></Content>"
                + "</xml>";
        String encrypted = weComEncrypt(inner, WECOM_CORP_ID);
        Inbound in = manager.verifyAndParse(wecomChannel(), Map.of(), weComOuterXml(encrypted),
                weComQuery(encrypted, "1730000201", "n2"));
        assertEquals("群消息", in.text());
        assertEquals("lisi", in.user());
        assertEquals("chat-group-1", in.conversation());
    }

    @Test
    void 企微POST非文本消息报empty_message() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));
        String inner = "<xml>"
                + "<ToUserName><![CDATA[" + WECOM_CORP_ID + "]]></ToUserName>"
                + "<FromUserName><![CDATA[zhangsan]]></FromUserName>"
                + "<MsgType><![CDATA[image]]></MsgType>"
                + "<PicUrl><![CDATA[http://127.0.0.1/pic.png]]></PicUrl>"
                + "</xml>";
        String encrypted = weComEncrypt(inner, WECOM_CORP_ID);
        BotException e = expectCode("empty_message",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), weComOuterXml(encrypted),
                        weComQuery(encrypted, "1730000202", "n3")));
        assertEquals(400, e.httpStatus());
        assertTrue(e.getMessage().contains("image"), e.getMessage());
    }

    @Test
    void 企微32字节分组PKCS7填充解码() throws Exception {
        // 构造总长 % 32 == 8 的明文，使 PKCS#7 填充长度 = 24（>16）。
        // 若误用 JCE 的 AES/CBC/PKCS5Padding（只按 16 字节块去填充）会失败。
        String inner = "<xml><Content>hi!!</Content></xml>";
        assertEquals(34, inner.getBytes(StandardCharsets.UTF_8).length);
        int pad = 32 - ((20 + inner.getBytes(StandardCharsets.UTF_8).length
                + WECOM_CORP_ID.getBytes(StandardCharsets.UTF_8).length) % 32);
        assertEquals(24, pad, "构造用例应覆盖 >16 的 32 字节 PKCS#7 填充");

        BotManager manager = new BotManager(settingsWith(wecomChannel()));
        String encrypted = weComEncrypt(inner, WECOM_CORP_ID);
        Inbound in = manager.verifyAndParse(wecomChannel(), Map.of(), weComOuterXml(encrypted),
                weComQuery(encrypted, "1730000203", "n4"));
        assertEquals("hi!!", in.text());
        assertEquals("", in.user());
        assertEquals("", in.conversation());
    }

    @Test
    void 企微POST验签解密失败场景() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));
        String inner = "<xml><FromUserName><![CDATA[u]]></FromUserName>"
                + "<MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hi]]></Content></xml>";
        String encrypted = weComEncrypt(inner, WECOM_CORP_ID);
        String raw = weComOuterXml(encrypted);
        String ts = "1730000204";
        String nonce = "n5";
        Map<String, String> goodQuery = weComQuery(encrypted, ts, nonce);

        // 1) msg_signature 错误
        Map<String, String> badSig = new LinkedHashMap<>(goodQuery);
        badSig.put("msg_signature", flipHex(goodQuery.get("msg_signature")));
        BotException e1 = expectCode("invalid_signature",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), raw, badSig));
        assertEquals(401, e1.httpStatus());

        // 2) 缺少签名参数
        expectCode("invalid_signature",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), raw,
                        Map.of("timestamp", ts, "nonce", nonce)));
        expectCode("invalid_signature",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), raw,
                        Map.of("msg_signature", goodQuery.get("msg_signature"), "nonce", nonce)));

        // 3) receiveid 不匹配（签名正确）→ decrypt_failed
        String otherEncrypted = weComEncrypt(inner, "ww-other-corp");
        BotException e2 = expectCode("decrypt_failed",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), weComOuterXml(otherEncrypted),
                        weComQuery(otherEncrypted, ts, nonce)));
        assertEquals(400, e2.httpStatus());

        // 4) 密文被篡改（签名按篡改后的密文重算，通过验签但解密失败）
        String tampered = tamperBase64(encrypted);
        expectCode("decrypt_failed",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), weComOuterXml(tampered),
                        weComQuery(tampered, ts, nonce)));

        // 5) 缺少 Encrypt 字段
        String noEncrypt = "<xml><ToUserName><![CDATA[" + WECOM_CORP_ID + "]]></ToUserName></xml>";
        expectCode("invalid_request", () -> manager.verifyAndParse(wecomChannel(), Map.of(),
                noEncrypt, Map.of("msg_signature", "x", "timestamp", ts, "nonce", nonce)));

        // 6) 非 XML 请求体（配置了 encoding_aes_key 时按加密 XML 处理）
        expectCode("invalid_request", () -> manager.verifyAndParse(wecomChannel(), Map.of(),
                "{\"text\":\"hi\"}", Map.of("msg_signature", "x", "timestamp", ts, "nonce", nonce)));

        // 7) 加密模式但渠道缺 token
        BotChannel noToken = channel("wecom-no-token", "wecom", null);
        noToken.setEncodingAesKey(WECOM_AES_KEY);
        noToken.setCorpId(WECOM_CORP_ID);
        expectCode("invalid_request",
                () -> manager.verifyAndParse(noToken, Map.of(), raw, goodQuery));

        // 8) 签名参数放 XML body（部分实现）也能工作
        String innerWithSig = "<xml>"
                + "<ToUserName><![CDATA[" + WECOM_CORP_ID + "]]></ToUserName>"
                + "<Encrypt><![CDATA[" + encrypted + "]]></Encrypt>"
                + "<MsgSignature><![CDATA[" + goodQuery.get("msg_signature") + "]]></MsgSignature>"
                + "<TimeStamp>" + ts + "</TimeStamp>"
                + "<Nonce><![CDATA[" + nonce + "]]></Nonce>"
                + "</xml>";
        Inbound viaBody = manager.verifyAndParse(wecomChannel(), Map.of(), innerWithSig, Map.of());
        assertEquals("hi", viaBody.text());
    }

    @Test
    void 企微XML解析禁用DTD与外部实体() throws Exception {
        BotManager manager = new BotManager(settingsWith(wecomChannel()));

        String xxe = "<?xml version=\"1.0\"?>"
                + "<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///c:/windows/win.ini\">]>"
                + "<xml><ToUserName>&xxe;</ToUserName>"
                + "<Encrypt><![CDATA[AAAA]]></Encrypt>"
                + "<MsgSignature>s</MsgSignature><TimeStamp>1</TimeStamp><Nonce>n</Nonce></xml>";
        String ts = "1730000205";
        BotException e = expectCode("invalid_request",
                () -> manager.verifyAndParse(wecomChannel(), Map.of(), xxe,
                        Map.of("msg_signature", "s", "timestamp", ts, "nonce", "n")));
        assertFalse(e.getMessage().contains("/c:/windows"), e.getMessage());

        // 旧行为路径（未配置 encoding_aes_key）同样拒绝 DOCTYPE
        BotChannel plain = channel("wecom-plain", "wecom", WECOM_TOKEN);
        expectCode("invalid_request",
                () -> manager.verifyAndParse(plain, Map.of(), xxe, Map.of()));
    }

    @Test
    void 企微未配置encodingAesKey时兼容旧行为() throws Exception {
        BotChannel legacy = channel("wecom-legacy", "wecom", WECOM_TOKEN);
        BotManager manager = new BotManager(settingsWith(legacy));
        assertFalse(manager.usesOfficialSecurity(legacy));

        // 旧 JSON 格式
        Inbound json = manager.verifyAndParse(legacy, Map.of(),
                "{\"text\":\"旧JSON\",\"user\":\"u1\",\"conversation\":\"c1\"}", Map.of());
        assertEquals("旧JSON", json.text());
        assertEquals("u1", json.user());
        assertEquals("c1", json.conversation());

        // 明文 XML，不带 signature：保持旧行为（由 handler 的共享 token 鉴权）
        String xml = "<xml>"
                + "<ToUserName><![CDATA[corp-plain]]></ToUserName>"
                + "<FromUserName><![CDATA[lisi]]></FromUserName>"
                + "<MsgType><![CDATA[text]]></MsgType>"
                + "<Content><![CDATA[明文消息]]></Content>"
                + "</xml>";
        Inbound legacyXml = manager.verifyAndParse(legacy, Map.of(), xml, Map.of());
        assertEquals("明文消息", legacyXml.text());
        assertEquals("lisi", legacyXml.user());
        assertEquals("corp-plain", legacyXml.conversation());

        // 明文 XML，带旧版 signature：校验 SHA1(sort(token, timestamp, nonce))
        String ts = "1730000300";
        String nonce = "plain-nonce";
        String sig = weComPlainSignature(WECOM_TOKEN, ts, nonce);
        Inbound signedXml = manager.verifyAndParse(legacy, Map.of(), xml,
                Map.of("signature", sig, "timestamp", ts, "nonce", nonce));
        assertEquals("明文消息", signedXml.text());

        // 旧版 signature 错误
        expectCode("invalid_signature", () -> manager.verifyAndParse(legacy, Map.of(), xml,
                Map.of("signature", flipHex(sig), "timestamp", ts, "nonce", nonce)));

        // 带旧版 signature 但缺 timestamp/nonce
        expectCode("invalid_signature", () -> manager.verifyAndParse(legacy, Map.of(), xml,
                Map.of("signature", sig)));

        // 未配置 encoding_aes_key 却收到加密 XML → invalid_request
        String encryptedXml = weComOuterXml(weComEncrypt(
                "<xml><Content><![CDATA[hi]]></Content></xml>", WECOM_CORP_ID));
        expectCode("invalid_request", () -> manager.verifyAndParse(legacy, Map.of(), encryptedXml, Map.of()));

        // 明文 XML 非 text 消息（旧路径同样限制）
        String imageXml = "<xml><MsgType><![CDATA[image]]></MsgType></xml>";
        expectCode("empty_message", () -> manager.verifyAndParse(legacy, Map.of(), imageXml, Map.of()));
    }

    // ────────────────────────────────────────────────────────────────────
    // OneBot
    // ────────────────────────────────────────────────────────────────────

    @Test
    void onebotHMAC签名校验通过() throws Exception {
        BotChannel onebot = channel("onebot-main", "onebot", ONEBOT_TOKEN);
        onebot.setSecret(ONEBOT_SECRET);
        BotManager manager = new BotManager(settingsWith(onebot));
        assertTrue(manager.usesOfficialSecurity(onebot));

        String body = oneBotBody("hello onebot");
        String signature = "sha1=" + hmacSha1Hex(ONEBOT_SECRET, body);

        Inbound in = manager.verifyAndParse(onebot, Map.of("x-signature", signature), body, Map.of());
        assertEquals("hello onebot", in.text());
        assertEquals("10001", in.user());
        assertEquals("group:123", in.conversation());

        // 请求头名称大小写与 sha1= 前缀/十六进制大小写不敏感
        Inbound upper = manager.verifyAndParse(onebot,
                Map.of("X-Signature", "SHA1=" + hmacSha1Hex(ONEBOT_SECRET, body).toUpperCase()),
                body, Map.of());
        assertEquals("hello onebot", upper.text());
    }

    @Test
    void onebot签名失败场景与无secret兼容() throws Exception {
        BotChannel onebot = channel("onebot-main", "onebot", ONEBOT_TOKEN);
        onebot.setSecret(ONEBOT_SECRET);
        BotManager manager = new BotManager(settingsWith(onebot));
        String body = oneBotBody("hi");

        // 缺少 X-Signature
        BotException e1 = expectCode("invalid_signature",
                () -> manager.verifyAndParse(onebot, Map.of(), body, Map.of()));
        assertEquals(401, e1.httpStatus());

        // 签名错误
        String good = hmacSha1Hex(ONEBOT_SECRET, body);
        expectCode("invalid_signature", () -> manager.verifyAndParse(onebot,
                Map.of("x-signature", "sha1=" + flipHex(good)), body, Map.of()));

        // 前缀非法
        expectCode("invalid_signature", () -> manager.verifyAndParse(onebot,
                Map.of("x-signature", "sha256=" + good), body, Map.of()));

        // 用错误 secret 计算签名
        expectCode("invalid_signature", () -> manager.verifyAndParse(onebot,
                Map.of("x-signature", "sha1=" + hmacSha1Hex("other-secret", body)), body, Map.of()));

        // 无 secret：不验签，直接委托 parseInbound（token 由 handler 校验）
        BotChannel legacy = channel("onebot-legacy", "onebot", ONEBOT_TOKEN);
        BotManager legacyManager = new BotManager(settingsWith(legacy));
        assertFalse(legacyManager.usesOfficialSecurity(legacy));
        Inbound in = legacyManager.verifyAndParse(legacy, Map.of(), body, Map.of());
        assertEquals("hi", in.text());
        assertEquals("group:123", in.conversation());
    }

    // ────────────────────────────────────────────────────────────────────
    // generic
    // ────────────────────────────────────────────────────────────────────

    @Test
    void generic直接委托parseInbound() {
        BotChannel generic = channel("generic-main", "generic", "tok");
        BotManager manager = new BotManager(settingsWith(generic));
        assertFalse(manager.usesOfficialSecurity(generic));

        Inbound in = manager.verifyAndParse(generic, Map.of("x-bot-token", "whatever"),
                "{\"text\":\"hi generic\",\"user\":\"u\",\"conversation\":\"c\"}", Map.of("token", "whatever"));
        assertEquals("hi generic", in.text());
        assertEquals("u", in.user());
        assertEquals("c", in.conversation());

        expectCode("empty_message", () -> manager.verifyAndParse(generic, Map.of(),
                "{\"text\":\"  \"}", Map.of()));
    }

    // ────────────────────────────────────────────────────────────────────
    // 状态脱敏
    // ────────────────────────────────────────────────────────────────────

    @Test
    void status包含官方安全配置布尔且不泄露密钥() throws Exception {
        BotChannel ch = wecomChannel();
        ch.setEnabled(true);
        ch.setWebhookUrl("http://127.0.0.1:1/secret-hook");
        BotManager manager = new BotManager(settingsWith(ch));

        Map<String, Object> status = manager.status();
        String json = MAPPER.writeValueAsString(status);
        assertFalse(json.contains(WECOM_TOKEN), "status 不应泄露 token: " + json);
        assertFalse(json.contains(WECOM_AES_KEY), "status 不应泄露 encoding_aes_key: " + json);
        assertFalse(json.contains(WECOM_CORP_ID), "status 不应泄露 corp_id: " + json);

        @SuppressWarnings("unchecked")
        Map<String, Object> c = ((List<Map<String, Object>>) status.get("channels")).get(0);
        assertEquals(false, c.get("verificationTokenConfigured"));
        assertEquals(false, c.get("encryptKeyConfigured"));
        assertEquals(true, c.get("encodingAesKeyConfigured"));
        assertEquals(true, c.get("corpIdConfigured"));
    }

    // ────────────────────────────────────────────────────────────────────
    // ConfigLoader：新字段解析、深合并、校验
    // ────────────────────────────────────────────────────────────────────

    private static String providerYaml() {
        return "providers:\n"
                + "  - name: 'p'\n"
                + "    protocol: openai-compat\n"
                + "    base_url: 'http://127.0.0.1:1/v1'\n"
                + "    api_key: 'k'\n"
                + "    model: 'm'\n";
    }

    private String configWithBots(String botsYaml) {
        return providerYaml() + "bots:\n" + botsYaml;
    }

    private ConfigLoader.ConfigException loadExpectingError(String botsYaml) throws Exception {
        Path file = tempDir.resolve("cfg-" + System.nanoTime() + ".yaml");
        Files.writeString(file, configWithBots(botsYaml));
        return assertThrows(ConfigLoader.ConfigException.class, () -> ConfigLoader.load(file.toString()));
    }

    @Test
    void ConfigLoader解析并深合并官方回调字段() throws Exception {
        String previousUserDir = System.getProperty("user.dir");
        String previousUserHome = System.getProperty("user.home");
        Path homeDir = tempDir.resolve("home");
        Path workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir.resolve(".mewcode"));
        Files.createDirectories(workDir.resolve(".mewcode"));
        try {
            System.setProperty("user.home", homeDir.toString());
            System.setProperty("user.dir", workDir.toString());
            Files.writeString(homeDir.resolve(".mewcode/config.yaml"), configWithBots(
                    "  enabled: true\n"
                            + "  channels:\n"
                            + "    - name: feishu-main\n"
                            + "      type: feishu\n"
                            + "      enabled: true\n"
                            + "      webhook_url: http://127.0.0.1:1/hook\n"
                            + "      token: base-token\n"
                            + "      verification_token: base-vt\n"
                            + "      encrypt_key: base-ek\n"
                            + "    - name: onebot-main\n"
                            + "      type: onebot\n"
                            + "      api_url: http://127.0.0.1:2/api\n"
                            + "      token: onebot-token\n"));
            Files.writeString(workDir.resolve(".mewcode/config.local.yaml"),
                    "bots:\n"
                            + "  channels:\n"
                            + "    - name: feishu-main\n"
                            + "      encrypt_key: override-ek\n"
                            + "    - name: wecom-main\n"
                            + "      type: wecom\n"
                            + "      enabled: true\n"
                            + "      webhook_url: http://127.0.0.1:3/wecom\n"
                            + "      token: " + WECOM_TOKEN + "\n"
                            + "      encoding_aes_key: " + WECOM_AES_KEY + "\n"
                            + "      corp_id: " + WECOM_CORP_ID + "\n");

            AppConfig cfg = ConfigLoader.load(null);
            List<BotChannel> channels = cfg.getBots().getChannels();
            assertEquals(3, channels.size());

            BotChannel feishu = channels.get(0);
            assertEquals("feishu", feishu.getType(), "override 未写 type 时保留 base");
            assertEquals("base-token", feishu.getToken());
            assertEquals("base-vt", feishu.getVerificationToken(), "override 未写 verification_token 时保留 base");
            assertEquals("override-ek", feishu.getEncryptKey(), "override 写了 encrypt_key 时覆盖 base");
            assertNull(feishu.getEncodingAesKey());
            assertNull(feishu.getCorpId());

            BotChannel onebot = channels.get(1);
            assertEquals("onebot-token", onebot.getToken());
            assertNull(onebot.getSecret());

            BotChannel wecom = channels.get(2);
            assertEquals("wecom", wecom.getType());
            assertEquals(WECOM_TOKEN, wecom.getToken());
            assertEquals(WECOM_AES_KEY, wecom.getEncodingAesKey());
            assertEquals(WECOM_CORP_ID, wecom.getCorpId());
            assertNull(wecom.getVerificationToken());
            assertNull(wecom.getEncryptKey());
        } finally {
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
        }
    }

    @Test
    void ConfigLoader单文件解析新字段() throws Exception {
        Path file = tempDir.resolve("new-fields.yaml");
        Files.writeString(file, configWithBots(
                "  channels:\n"
                        + "    - name: feishu-main\n"
                        + "      type: feishu\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n"
                        + "      verification_token: vt-1\n"
                        + "      encrypt_key: ek-1\n"
                        + "    - name: wecom-main\n"
                        + "      type: wecom\n"
                        + "      webhook_url: http://127.0.0.1:1/wecom\n"
                        + "      token: wt\n"
                        + "      encoding_aes_key: " + WECOM_AES_KEY + "\n"
                        + "      corp_id: " + WECOM_CORP_ID + "\n"));
        AppConfig cfg = ConfigLoader.load(file.toString());
        BotChannel feishu = cfg.getBots().getChannels().get(0);
        assertEquals("vt-1", feishu.getVerificationToken());
        assertEquals("ek-1", feishu.getEncryptKey());
        BotChannel wecom = cfg.getBots().getChannels().get(1);
        assertEquals(WECOM_AES_KEY, wecom.getEncodingAesKey());
        assertEquals(WECOM_CORP_ID, wecom.getCorpId());
    }

    @Test
    void ConfigLoader拒绝非法encoding_aes_key() throws Exception {
        List<String> badKeys = List.of(
                "A".repeat(42),                 // 太短
                "A".repeat(44),                 // 太长（未去掉 '='）
                "A".repeat(43) + "=",           // 44 位带 '='
                "!".repeat(43),                 // 非 Base64 字符
                "A".repeat(42) + "-");          // 含非法字符
        for (String bad : badKeys) {
            var e = loadExpectingError(
                    "  channels:\n"
                            + "    - name: c1\n"
                            + "      type: wecom\n"
                            + "      webhook_url: http://127.0.0.1:1/hook\n"
                            + "      token: t1\n"
                            + "      encoding_aes_key: '" + bad + "'\n");
            assertTrue(e.getMessage().contains("encoding_aes_key 非法"),
                    "应拒绝非法 encoding_aes_key（" + bad.length() + " 位）: " + e.getMessage());
        }
    }

    @Test
    void ConfigLoader空encoding_aes_key视为未配置且corp_id校验() throws Exception {
        // 显式空字符串视为未配置，不触发 43 位校验
        Path ok = tempDir.resolve("empty-aes.yaml");
        Files.writeString(ok, configWithBots(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: wecom\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n"
                        + "      token: t1\n"
                        + "      encoding_aes_key: ''\n"
                        + "      encrypt_key: ''\n"
                        + "      verification_token: ''\n"
                        + "      corp_id: ''\n"));
        AppConfig cfg = ConfigLoader.load(ok.toString());
        BotChannel ch = cfg.getBots().getChannels().get(0);
        assertTrue(ch.getEncodingAesKey() == null || ch.getEncodingAesKey().isEmpty());
        assertTrue(ch.getCorpId() == null || ch.getCorpId().isEmpty());

        // corp_id 含首尾空白视为非法
        var e = loadExpectingError(
                "  channels:\n"
                        + "    - name: c1\n"
                        + "      type: wecom\n"
                        + "      webhook_url: http://127.0.0.1:1/hook\n"
                        + "      token: t1\n"
                        + "      corp_id: ' ww123'\n");
        assertTrue(e.getMessage().contains("corp_id 非法"), e.getMessage());
    }

    // ────────────────────────────────────────────────────────────────────
    // 测试侧独立密码学构造（JCA，不复用生产 BotSecurity）
    // ────────────────────────────────────────────────────────────────────

    private static BotSettings settingsWith(BotChannel... channels) {
        BotSettings s = new BotSettings();
        s.setEnabled(true);
        s.setChannels(new ArrayList<>(List.of(channels)));
        return s;
    }

    private static BotChannel channel(String name, String type, String token) {
        BotChannel c = new BotChannel();
        c.setName(name);
        c.setType(type);
        c.setToken(token);
        c.setEnabled(true);
        return c;
    }

    private static BotChannel feishuChannel() {
        BotChannel ch = channel("feishu-main", "feishu", null);
        ch.setVerificationToken(FEISHU_VERIFICATION_TOKEN);
        ch.setEncryptKey(FEISHU_ENCRYPT_KEY);
        return ch;
    }

    private static BotChannel wecomChannel() {
        BotChannel ch = channel("wecom-main", "wecom", WECOM_TOKEN);
        ch.setEncodingAesKey(WECOM_AES_KEY);
        ch.setCorpId(WECOM_CORP_ID);
        return ch;
    }

    private static BotException expectCode(String code, Executable action) {
        BotException e = assertThrows(BotException.class, action);
        assertEquals(code, e.code(), "错误码不符: " + e.getMessage());
        return e;
    }

    private static String hex(byte[] bytes) {
        return HexFormat.of().formatHex(bytes);
    }

    private static String sha256Hex(String input) throws Exception {
        return hex(MessageDigest.getInstance("SHA-256").digest(input.getBytes(StandardCharsets.UTF_8)));
    }

    private static String sha1Hex(String input) throws Exception {
        return hex(MessageDigest.getInstance("SHA-1").digest(input.getBytes(StandardCharsets.UTF_8)));
    }

    private static String hmacSha1Hex(String secret, String body) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA1");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA1"));
        return hex(mac.doFinal(body.getBytes(StandardCharsets.UTF_8)));
    }

    private static String feishuEventSignature(String timestamp, String nonce, String encryptKey, String rawBody)
            throws Exception {
        return sha256Hex(timestamp + nonce + encryptKey + rawBody);
    }

    private static Map<String, String> feishuHeaders(String timestamp, String nonce, String encryptKey, String rawBody)
            throws Exception {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("x-lark-request-timestamp", timestamp);
        headers.put("x-lark-request-nonce", nonce);
        headers.put("x-lark-signature", feishuEventSignature(timestamp, nonce, encryptKey, rawBody));
        return headers;
    }

    /** 飞书/Lark 加密：key=SHA-256(encryptKey)，iv 随机/固定 16 字节，输出 Base64(iv || AES-CBC/PKCS7)。 */
    private static String feishuEncrypt(String plainJson, String encryptKey) throws Exception {
        byte[] key = MessageDigest.getInstance("SHA-256").digest(encryptKey.getBytes(StandardCharsets.UTF_8));
        byte[] iv = "0123456789abcdef".getBytes(StandardCharsets.UTF_8);
        Cipher cipher = Cipher.getInstance("AES/CBC/PKCS5Padding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
        byte[] encrypted = cipher.doFinal(plainJson.getBytes(StandardCharsets.UTF_8));
        byte[] out = new byte[16 + encrypted.length];
        System.arraycopy(iv, 0, out, 0, 16);
        System.arraycopy(encrypted, 0, out, 16, encrypted.length);
        return Base64.getEncoder().encodeToString(out);
    }

    private static String feishuTextPayload(String payloadToken, String headerToken, String text) throws Exception {
        Map<String, Object> root = new LinkedHashMap<>();
        if (payloadToken != null) root.put("token", payloadToken);
        root.put("schema", "2.0");
        Map<String, Object> header = new LinkedHashMap<>();
        header.put("event_type", "im.message.receive_v1");
        if (headerToken != null) header.put("token", headerToken);
        root.put("header", header);

        Map<String, Object> senderId = new LinkedHashMap<>();
        senderId.put("open_id", "ou_abc");
        senderId.put("user_id", "u_abc");
        Map<String, Object> sender = new LinkedHashMap<>();
        sender.put("sender_id", senderId);

        Map<String, Object> content = new LinkedHashMap<>();
        content.put("text", text);
        Map<String, Object> message = new LinkedHashMap<>();
        message.put("chat_id", "oc_chat");
        message.put("message_type", "text");
        message.put("content", MAPPER.writeValueAsString(content));

        Map<String, Object> event = new LinkedHashMap<>();
        event.put("sender", sender);
        event.put("message", message);
        root.put("event", event);
        return MAPPER.writeValueAsString(root);
    }

    /** 企业微信 msg_signature = SHA1(sort(token, timestamp, nonce, encrypt) 字典序拼接)。 */
    private static String weComSignature(String token, String timestamp, String nonce, String encrypt) throws Exception {
        String[] parts = {token, timestamp, nonce, encrypt};
        Arrays.sort(parts);
        return sha1Hex(String.join("", parts));
    }

    /** 企业微信旧版明文回调 signature = SHA1(sort(token, timestamp, nonce) 字典序拼接)。 */
    private static String weComPlainSignature(String token, String timestamp, String nonce) throws Exception {
        String[] parts = {token, timestamp, nonce};
        Arrays.sort(parts);
        return sha1Hex(String.join("", parts));
    }

    /**
     * 企业微信加密：key=Base64.decode(encodingAesKey+"=")，iv=key 前 16 字节；
     * 明文=16 字节随机 + 4 字节大端消息长度 + 消息 + receiveid，按 32 字节分组做 PKCS#7 填充。
     */
    private static String weComEncrypt(String message, String receiveId) throws Exception {
        byte[] key = Base64.getDecoder().decode(WECOM_AES_KEY + "=");
        byte[] random = "0123456789abcdef".getBytes(StandardCharsets.UTF_8);
        byte[] msg = message.getBytes(StandardCharsets.UTF_8);
        byte[] recv = receiveId.getBytes(StandardCharsets.UTF_8);
        byte[] plain = new byte[16 + 4 + msg.length + recv.length];
        System.arraycopy(random, 0, plain, 0, 16);
        plain[16] = (byte) (msg.length >>> 24);
        plain[17] = (byte) (msg.length >>> 16);
        plain[18] = (byte) (msg.length >>> 8);
        plain[19] = (byte) msg.length;
        System.arraycopy(msg, 0, plain, 20, msg.length);
        System.arraycopy(recv, 0, plain, 20 + msg.length, recv.length);

        int pad = 32 - (plain.length % 32);
        byte[] padded = Arrays.copyOf(plain, plain.length + pad);
        Arrays.fill(padded, plain.length, padded.length, (byte) pad);

        Cipher cipher = Cipher.getInstance("AES/CBC/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"),
                new IvParameterSpec(Arrays.copyOf(key, 16)));
        return Base64.getEncoder().encodeToString(cipher.doFinal(padded));
    }

    private static String weComOuterXml(String encryptedBase64) {
        return "<xml>"
                + "<ToUserName><![CDATA[corp]]></ToUserName>"
                + "<Encrypt><![CDATA[" + encryptedBase64 + "]]></Encrypt>"
                + "<AgentID><![CDATA[1000002]]></AgentID>"
                + "</xml>";
    }

    private static Map<String, String> weComQuery(String encrypted, String timestamp, String nonce) throws Exception {
        Map<String, String> query = new LinkedHashMap<>();
        query.put("msg_signature", weComSignature(WECOM_TOKEN, timestamp, nonce, encrypted));
        query.put("timestamp", timestamp);
        query.put("nonce", nonce);
        return query;
    }

    private static String oneBotBody(String text) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("post_type", "message");
        body.put("message_type", "group");
        body.put("user_id", 10001);
        body.put("group_id", 123);
        body.put("raw_message", text);
        body.put("message", text);
        return MAPPER.writeValueAsString(body);
    }

    /** 翻转十六进制签名的一个字符，保证与原值不同。 */
    private static String flipHex(String hexValue) {
        char first = hexValue.charAt(0);
        char replacement = first == '0' ? '1' : '0';
        return replacement + hexValue.substring(1);
    }

    /** 篡改 Base64 密文的末尾字符，保证与原值不同。 */
    private static String tamperBase64(String base64) {
        String trimmed = base64.trim();
        char last = trimmed.charAt(trimmed.length() - 1);
        char replacement = last == 'A' ? 'B' : 'A';
        return trimmed.substring(0, trimmed.length() - 1) + replacement;
    }
}
