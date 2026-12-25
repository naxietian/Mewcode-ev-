package com.mewcode.remote;

import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 内置前端静态资源回归测试：重启后必须"立即可用"。
 *
 * <p>用户现场：应用内重启后新后端 {@code GET /} 已经 200，但首页引用的
 * {@code /assets/index-*.css}、{@code /assets/index-*.js} 仍有约 2 秒 404
 * （Javalin classpath staticFiles 在 Windows 上懒加载/预热），首屏黑屏。
 * 这里启动真实 Javalin（临时端口）后不做任何等待，立即按首页 HTML 引用的资源逐个请求，
 * 断言 200 + Content-Type；同时覆盖各扩展名类型、缓存头、缺失/非法资源 404 与路径穿越。
 */
class StaticAssetsTest {

    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();
    private static final Pattern ASSET_REF = Pattern.compile("/assets/[A-Za-z0-9._-]+");

    @TempDir
    Path workDir;

    private String previousUserDir;
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        System.setProperty("user.dir", workDir.toString());
        server = new RemoteServer(List.of(), List.of(), List.of(), "127.0.0.1", false, false);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
    }

    @AfterEach
    void tearDown() {
        try {
            if (app != null) app.stop();
        } finally {
            System.setProperty("user.dir", previousUserDir);
        }
    }

    private HttpResponse<byte[]> get(String path) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(15))
                .GET()
                .build();
        return HTTP.send(req, HttpResponse.BodyHandlers.ofByteArray());
    }

    private static String body(HttpResponse<byte[]> resp) {
        return new String(resp.body(), StandardCharsets.UTF_8);
    }

    /** 归一 Content-Type：小写、去空格（Jetty 可能写成 text/css;charset=utf-8）。 */
    private static String normalizedContentType(HttpResponse<byte[]> resp) {
        return resp.headers().firstValue("Content-Type").orElse("")
                .toLowerCase(Locale.ROOT).replace(" ", "");
    }

    private static void assertContentType(HttpResponse<byte[]> resp, String expectedBase, boolean utf8) {
        String ct = normalizedContentType(resp);
        assertTrue(ct.startsWith(expectedBase), "Content-Type 应为 " + expectedBase + "，实际 " + ct);
        if (utf8) {
            assertTrue(ct.contains("charset=utf-8"), "文本资源应带 UTF-8 charset: " + ct);
        }
    }

    @Test
    void indexAndAllReferencedAssetsAreAvailableImmediatelyAfterStart() throws Exception {
        // 不做任何等待/重试：启动后立刻请求，锁住"重启后 2 秒 404 窗口"不再出现
        HttpResponse<byte[]> index = get("/");
        assertEquals(200, index.statusCode(), "GET / 必须立即 200");
        assertContentType(index, "text/html", true);
        assertTrue(index.headers().firstValue("Cache-Control").orElse("").contains("no-store"),
                "index.html 不应被强缓存");
        String html = body(index);
        assertTrue(html.contains("id=\"root\""), "GET / 应返回内置前端 index.html");
        assertTrue(html.contains("index-test.js"), "测试资源 index.html 未生效: " + html);

        List<String> refs = new ArrayList<>();
        Matcher m = ASSET_REF.matcher(html);
        while (m.find()) refs.add(m.group());
        assertTrue(refs.contains("/assets/index-test.js"), "index 应引用带哈希的 JS: " + refs);
        assertTrue(refs.contains("/assets/index-test.css"), "index 应引用带哈希的 CSS: " + refs);

        for (String ref : refs) {
            HttpResponse<byte[]> asset = get(ref);
            assertEquals(200, asset.statusCode(), "首页引用的资源必须立即 200: " + ref);
            assertTrue(asset.body().length > 0, "资源内容不能为空: " + ref);
            String cache = asset.headers().firstValue("Cache-Control").orElse("");
            assertTrue(cache.contains("immutable") && cache.contains("max-age=31536000"),
                    "哈希资源应长期不可变缓存: " + ref + " -> " + cache);
            if (ref.endsWith(".js")) assertContentType(asset, "text/javascript", true);
            else if (ref.endsWith(".css")) assertContentType(asset, "text/css", true);
            else if (ref.endsWith(".woff2")) assertContentType(asset, "font/woff2", false);
        }
    }

    @Test
    void assetContentTypesFollowExtension() throws Exception {
        Map<String, String> expectations = new LinkedHashMap<>();
        expectations.put("/assets/index-test.css", "text/css");
        expectations.put("/assets/index-test.js", "text/javascript");
        expectations.put("/assets/index-test.js.map", "application/json");
        expectations.put("/assets/data-test.json", "application/json");
        expectations.put("/assets/font-test.woff2", "font/woff2");
        expectations.put("/assets/font-test.woff", "font/woff");
        expectations.put("/assets/font-test.ttf", "font/ttf");
        expectations.put("/assets/image-test.svg", "image/svg+xml");
        expectations.put("/assets/icon-test.png", "image/png");
        expectations.put("/assets/icon-test.ico", "image/x-icon");

        for (var e : expectations.entrySet()) {
            HttpResponse<byte[]> resp = get(e.getKey());
            assertEquals(200, resp.statusCode(), "资源应存在: " + e.getKey());
            boolean text = e.getKey().endsWith(".css") || e.getKey().endsWith(".js")
                    || e.getKey().endsWith(".json") || e.getKey().endsWith(".map");
            assertContentType(resp, e.getValue(), text);
        }
    }

    @Test
    void unknownOrTraversalAssetsReturn404WhileIndexStillWorks() throws Exception {
        // 未知资源、子目录、白名单外扩展名、无扩展名
        assertEquals(404, get("/assets/does-not-exist.js").statusCode());
        assertEquals(404, get("/assets/sub/dir.js").statusCode());
        assertEquals(404, get("/assets/evil.exe").statusCode());
        assertEquals(404, get("/assets/noext").statusCode());
        // 路径穿越（编码/明文）必须被拒绝，不能穿到 index.html 或其它 classpath 文件；
        // Jetty 对编码斜杠/反斜杠会在进入路由前直接 400，允许 400 或 404（绝不能 200）。
        for (String traversal : new String[]{
                "/assets/..%2F..%2Findex.html",
                "/assets/%2e%2e%2findex.html",
                "/assets/..%5Cindex.html",
                "/assets/../index.html",
        }) {
            HttpResponse<byte[]> resp = get(traversal);
            int status = resp.statusCode();
            assertTrue(status == 400 || status == 404,
                    "路径穿越必须被拒绝（400/404），实际 " + status + ": " + traversal);
            assertTrue(!body(resp).contains("id=\"root\""),
                    "路径穿越不能拿到首页内容: " + traversal);
        }
        // 正常入口仍可用；认证 before 规则在路由前执行，未知的非静态路径未带 token 时仍被拦截
        assertEquals(200, get("/").statusCode());
        assertEquals(200, get("/index.html").statusCode());
        assertEquals(401, get("/no-such-route").statusCode());
    }
}
