package com.mewcode.remote;

import com.mewcode.conversation.ImageBlock;
import com.mewcode.session.SessionManager;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 纯单元测试：{@code POST /messages} 的 {@code images} 校验边界（{@link ImagePayloads}）与
 * 请求/落盘线格式。
 */
class ImagePayloadsTest {

    private static final String PNG = "iVBORw0KGgo=";
    private static final String WEBP = "UklGRg==";

    private static Map<String, Object> img(String mediaType, String data) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("media_type", mediaType);
        m.put("data", data);
        return m;
    }

    private static String codeOf(Object raw) {
        ImagePayloads.InvalidImageException e = assertThrows(
                ImagePayloads.InvalidImageException.class, () -> ImagePayloads.parse(raw));
        return e.code();
    }

    // ── 接受 ─────────────────────────────────────────────────────────

    @Test
    void missingOrEmptyImagesYieldEmptyList() throws Exception {
        assertTrue(ImagePayloads.parse(null).isEmpty());
        assertTrue(ImagePayloads.parse(List.of()).isEmpty());
    }

    @Test
    void parsesAllAllowedMediaTypesInOrder() throws Exception {
        List<ImageBlock> parsed = ImagePayloads.parse(List.of(
                img("image/png", PNG),
                img("image/jpeg", PNG),
                img("image/webp", WEBP),
                img("image/gif", PNG)));
        assertEquals(4, parsed.size());
        assertEquals(ImageBlock.TYPE_PNG, parsed.get(0).mediaType());
        assertEquals(PNG, parsed.get(0).data());
        assertEquals(ImageBlock.TYPE_JPEG, parsed.get(1).mediaType());
        assertEquals(ImageBlock.TYPE_WEBP, parsed.get(2).mediaType());
        assertEquals(ImageBlock.TYPE_GIF, parsed.get(3).mediaType());
    }

    @Test
    void exactMaximumFourImagesIsAccepted() throws Exception {
        assertEquals(4, ImagePayloads.parse(List.of(
                img("image/png", PNG), img("image/png", PNG),
                img("image/png", PNG), img("image/png", PNG))).size());
    }

    @Test
    void decodedSizeExactlyFiveMebibytesIsAccepted() throws Exception {
        byte[] atLimit = new byte[(int) ImageBlock.MAX_BYTES];
        atLimit[0] = 1;
        atLimit[atLimit.length - 1] = 2;
        String b64 = Base64.getEncoder().encodeToString(atLimit);
        // 单独验证边界本身，避免依赖上游（HTTP 层）对超大缓冲区的影响
        List<ImageBlock> parsed = ImagePayloads.parse(List.of(img("image/png", b64)));
        assertEquals(1, parsed.size());
        assertEquals(atLimit.length, Base64.getDecoder().decode(parsed.get(0).data()).length);
    }

    // ── 拒绝 ─────────────────────────────────────────────────────────

    @Test
    void nonArrayImagesIsInvalid() {
        assertEquals(ImagePayloads.ERR_INVALID, codeOf("not-an-array"));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(Map.of("media_type", "image/png", "data", PNG)));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(42));
    }

    @Test
    void moreThanFourImagesIsTooMany() {
        assertEquals(ImagePayloads.ERR_TOO_MANY, codeOf(List.of(
                img("image/png", PNG), img("image/png", PNG),
                img("image/png", PNG), img("image/png", PNG),
                img("image/png", PNG))));
    }

    @Test
    void unsupportedMediaTypeOrMissingFieldsIsInvalid() {
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/bmp", PNG))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("IMAGE/PNG", PNG))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("application/pdf", PNG))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img(null, PNG))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/png", null))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of("not-a-map")));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(Map.of("media_type", "image/png"))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(Map.of("data", PNG))));

        // 第二张非法也要整体拒绝
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(
                img("image/png", PNG), img("image/bmp", PNG))));
    }

    @Test
    void emptyDataIsInvalid() {
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/png", ""))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/png", "   "))));
    }

    @Test
    void malformedBase64OrDataUrlPrefixIsInvalid() {
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/png", "not base64!!"))));
        // Java 的基础解码器接受省略 '=' 的合法长度 base64（如 "abc"），但单字符尾单元仍非法
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/png", "a"))));
        assertEquals(ImagePayloads.ERR_INVALID,
                codeOf(List.of(img("image/png", "data:image/png;base64," + PNG))));
        assertEquals(ImagePayloads.ERR_INVALID, codeOf(List.of(img("image/png", PNG + "\n"))));
    }

    @Test
    void decodedSizeOverFiveMebibytesIsTooLarge() {
        byte[] tooBig = new byte[(int) ImageBlock.MAX_BYTES + 1];
        String b64 = Base64.getEncoder().encodeToString(tooBig);
        assertEquals(ImagePayloads.ERR_TOO_LARGE, codeOf(List.of(img("image/png", b64))));
    }

    // ── 线格式 ───────────────────────────────────────────────────────

    @Test
    void wireFormatUsesSnakeCaseMediaTypeAndRawData() {
        List<Map<String, Object>> wire = ImagePayloads.toWire(List.of(
                new ImageBlock("image/png", PNG), new ImageBlock("image/webp", WEBP)));
        assertEquals(2, wire.size());
        assertEquals("image/png", wire.get(0).get("media_type"));
        assertEquals(PNG, wire.get(0).get("data"));
        assertEquals("image/webp", wire.get(1).get("media_type"));
        assertEquals(WEBP, wire.get(1).get("data"));
        assertTrue(ImagePayloads.toWire(null).isEmpty());

        List<Map<String, Object>> records = ImagePayloads.recordsToWire(List.of(
                new SessionManager.ImageRecord("image/gif", PNG)));
        assertEquals(1, records.size());
        assertEquals("image/gif", records.get(0).get("media_type"));
        assertEquals(PNG, records.get(0).get("data"));
        assertTrue(ImagePayloads.recordsToWire(null).isEmpty());

        // 与落盘 JSON 字段一致（{media_type,data}）
        assertEquals(Set.of("media_type", "data"), wire.get(0).keySet());
    }
}
