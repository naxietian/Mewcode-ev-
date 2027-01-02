package com.mewcode.remote;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.ProviderConfig;
import com.mewcode.config.SecurityYamlConfig;
import com.mewcode.permission.PermissionMode;
import com.mewcode.security.CredentialStore;
import io.javalin.Javalin;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * 凭据加密 API 端到端测试：
 * <ul>
 *   <li>{@code GET/PUT/DELETE /credentials}：鉴权、roundtrip、非法 id、坏请求、幂等删除、响应绝不回显密钥；</li>
 *   <li>ProviderConfig / ConfigLoader：无明文 api_key 时从凭据存储解析、明文优先于钥匙串、每轮重新查询；</li>
 *   <li>{@code GET /config/current}：providers 项含 hasStoredKey 且绝不泄露 key；</li>
 *   <li>热重载：存 key 时 reload 成功，删除 key 后 reload 失败且保留旧配置；</li>
 *   <li>审计：credential.set / credential.delete 记录且 detail 不含 key。</li>
 * </ul>
 *
 * <p>用临时 {@code user.home} + {@code user.dir}（不污染真实用户目录），并用系统属性
 * {@code mewcode.credential.backend=file} 强制加密文件回退，避免依赖真实系统钥匙串。
 */
class CredentialApiTest {

    private static final ObjectMapper JSON = new ObjectMapper();
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    private static final String PROVIDER = "Acme";
    private static final String INITIAL_KEY = "sk-initial-SECRET-7f3a2b";
    private static final String NEW_KEY = "sk-new-SECRET-4d8e1f";
    private static final String ROTATED_KEY = "sk-rotated-SECRET-2c9a0b";
    private static final String AUDIT_KEY = "sk-audit-SECRET-6e1d5c";

    @TempDir
    Path tempDir;

    private String previousUserDir;
    private String previousUserHome;
    private String previousBackend;
    private Path homeDir;
    private Path workDir;
    private Path configFile;
    private RemoteServer server;
    private Javalin app;
    private String baseUrl;
    private String token;

    @BeforeEach
    void setUp() throws Exception {
        previousUserDir = System.getProperty("user.dir");
        previousUserHome = System.getProperty("user.home");
        previousBackend = System.getProperty(CredentialStore.PROP_BACKEND);
        homeDir = tempDir.resolve("home");
        workDir = tempDir.resolve("work");
        Files.createDirectories(homeDir);
        Files.createDirectories(workDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty("user.dir", workDir.toString());
        System.setProperty(CredentialStore.PROP_BACKEND, CredentialStore.BACKEND_FILE);

        // 先存一把钥匙串密钥：启动时配置里没有明文 api_key，验证 ProviderConfig 从凭据存储解析。
        new CredentialStore().put(PROVIDER, INITIAL_KEY);

        configFile = homeDir.resolve(".mewcode").resolve("config.yaml");
        Files.createDirectories(configFile.getParent());
        Files.writeString(configFile, yamlNoKey(PROVIDER));

        ProviderConfig p = new ProviderConfig();
        p.setName(PROVIDER);
        p.setProtocol("openai");
        p.setBaseUrl("http://127.0.0.1:9/v1");
        p.setModel("m1");
        p.setContextWindow(4096);
        p.setMaxOutputTokens(512);
        // 注意：不设置 apiKey —— 启动依赖已存到凭据存储的密钥。
        server = new RemoteServer(List.of(p), List.of(), List.of(), "127.0.0.1",
                false, false, configFile.toString(), PermissionMode.DEFAULT);
        server.applySecurityConfig(new SecurityYamlConfig());
        Method init = RemoteServer.class.getDeclaredMethod("initAgent");
        init.setAccessible(true);
        init.invoke(server);
        app = server.buildApp();
        app.start("127.0.0.1", 0);
        baseUrl = "http://127.0.0.1:" + app.port();
        token = server.accessToken();
    }

    @AfterEach
    void tearDown() {
        try {
            if (app != null) app.stop();
        } finally {
            System.setProperty("user.dir", previousUserDir);
            System.setProperty("user.home", previousUserHome);
            if (previousBackend != null) System.setProperty(CredentialStore.PROP_BACKEND, previousBackend);
            else System.clearProperty(CredentialStore.PROP_BACKEND);
        }
    }

    // ── 夹具 ────────────────────────────────────────────────────────────

    private static String yamlNoKey(String name) {
        return yaml(name, null, null);
    }

    private static String yaml(String name, String apiKey, String apiKeyEnv) {
        StringBuilder sb = new StringBuilder("providers:\n");
        sb.append("  - name: '").append(name).append("'\n");
        sb.append("    protocol: openai\n");
        sb.append("    base_url: 'http://127.0.0.1:9/v1'\n");
        if (apiKey != null) sb.append("    api_key: '").append(apiKey).append("'\n");
        if (apiKeyEnv != null) sb.append("    api_key_env: '").append(apiKeyEnv).append("'\n");
        sb.append("    model: 'm1'\n");
        sb.append("    context_window: 4096\n");
        sb.append("    max_output_tokens: 512\n");
        sb.append("permission_mode: default\n");
        return sb.toString();
    }

    private HttpResponse<String> call(String method, String path, String body, boolean auth) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(20));
        if (auth) b.header("Authorization", "Bearer " + token);
        if (body != null) {
            b.header("Content-Type", "application/json");
            b.method(method, HttpRequest.BodyPublishers.ofString(body));
        } else {
            b.method(method, HttpRequest.BodyPublishers.noBody());
        }
        return HTTP.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> get(String path) throws Exception {
        return call("GET", path, null, true);
    }

    private HttpResponse<String> put(String path, String body) throws Exception {
        return call("PUT", path, body, true);
    }

    private HttpResponse<String> delete(String path) throws Exception {
        return call("DELETE", path, null, true);
    }

    private Map<String, Object> json(HttpResponse<String> response) throws Exception {
        return JSON.readValue(response.body(), new TypeReference<>() {
        });
    }

    @SuppressWarnings("unchecked")
    private static List<String> stored(Map<String, Object> body) {
        return (List<String>) body.get("stored");
    }

    /** 缺 key 的断言依赖环境里没有 OPENAI_API_KEY（协议默认 env）；若存在则跳过该用例。 */
    private static void assumeNoAmbientOpenAiKey() {
        String env = System.getenv("OPENAI_API_KEY");
        Assumptions.assumeTrue(env == null || env.isBlank(),
                "环境设置了 OPENAI_API_KEY，跳过“无可用密钥”断言");
    }

    private static String putJson(String apiKey) {
        try {
            return JSON.writeValueAsString(Map.of("apiKey", apiKey));
        } catch (Exception e) {
            throw new AssertionError(e);
        }
    }

    // ── 401 鉴权 ────────────────────────────────────────────────────────

    @Test
    void credentialsEndpointsRequireBearerToken() throws Exception {
        HttpResponse<String> getResp = call("GET", "/credentials", null, false);
        assertEquals(401, getResp.statusCode(), getResp.body());
        HttpResponse<String> putResp = call("PUT", "/credentials/openai-main", putJson("sk-x"), false);
        assertEquals(401, putResp.statusCode(), putResp.body());
        HttpResponse<String> delResp = call("DELETE", "/credentials/openai-main", null, false);
        assertEquals(401, delResp.statusCode(), delResp.body());

        // 错误 token 同样 401
        HttpRequest bad = HttpRequest.newBuilder(URI.create(baseUrl + "/credentials"))
                .header("Authorization", "Bearer wrong-token")
                .GET().build();
        assertEquals(401, HTTP.send(bad, HttpResponse.BodyHandlers.ofString()).statusCode());

        // 未鉴权的 PUT 不得写入存储
        Map<String, Object> body = json(get("/credentials"));
        assertFalse(stored(body).contains("openai-main"));
        assertEquals(List.of(PROVIDER), stored(body));
    }

    // ── CRUD 与不回显密钥 ───────────────────────────────────────────────

    @Test
    void putGetDeleteRoundtripNeverLeaksSecret() throws Exception {
        // 启动时已存入 PROVIDER 的初始密钥；GET 只返回元数据，不回显密钥
        HttpResponse<String> initialGet = get("/credentials");
        assertEquals(200, initialGet.statusCode(), initialGet.body());
        Map<String, Object> initial = json(initialGet);
        assertEquals(true, initial.get("ok"));
        assertEquals("file", initial.get("backend"));
        assertEquals(false, initial.get("available"));
        assertEquals(List.of(PROVIDER), stored(initial));
        assertFalse(initialGet.body().contains(INITIAL_KEY), "GET /credentials 不得回显密钥");

        // PUT 新 provider
        HttpResponse<String> putResp = put("/credentials/openai-main", putJson(NEW_KEY));
        assertEquals(200, putResp.statusCode(), putResp.body());
        Map<String, Object> putBody = json(putResp);
        assertEquals(true, putBody.get("ok"));
        assertEquals("openai-main", putBody.get("provider"));
        assertEquals("file", putBody.get("backend"));
        assertEquals(false, putBody.get("available"));
        assertTrue(stored(putBody).containsAll(List.of(PROVIDER, "openai-main")));
        assertFalse(putResp.body().contains(NEW_KEY), "PUT 响应不得回显密钥");
        assertFalse(putResp.body().contains(INITIAL_KEY));

        // 落盘密文不含明文
        String disk = new String(Files.readAllBytes(homeDir.resolve(".mewcode").resolve("credentials.enc")),
                java.nio.charset.StandardCharsets.ISO_8859_1);
        assertFalse(disk.contains(NEW_KEY), "磁盘密文不得含明文密钥");

        // GET 看到新 provider，仍不回显
        HttpResponse<String> afterPut = get("/credentials");
        assertEquals(200, afterPut.statusCode(), afterPut.body());
        assertTrue(stored(json(afterPut)).contains("openai-main"));
        assertFalse(afterPut.body().contains(NEW_KEY));
        assertFalse(afterPut.body().contains(INITIAL_KEY));

        // DELETE 已存在 → deleted:true
        HttpResponse<String> del = delete("/credentials/openai-main");
        assertEquals(200, del.statusCode(), del.body());
        Map<String, Object> delBody = json(del);
        assertEquals(true, delBody.get("ok"));
        assertEquals("openai-main", delBody.get("provider"));
        assertEquals(true, delBody.get("deleted"));
        assertFalse(stored(delBody).contains("openai-main"));
        assertFalse(del.body().contains(NEW_KEY));

        // DELETE 幂等：再次删除 deleted:false，仍 200
        HttpResponse<String> delAgain = delete("/credentials/openai-main");
        assertEquals(200, delAgain.statusCode(), delAgain.body());
        assertEquals(false, json(delAgain).get("deleted"));

        // 删除初始 provider 后 stored 为空
        HttpResponse<String> delInitial = delete("/credentials/" + PROVIDER);
        assertEquals(200, delInitial.statusCode(), delInitial.body());
        assertEquals(true, json(delInitial).get("deleted"));
        assertEquals(List.of(), stored(json(get("/credentials"))));
    }

    @Test
    void invalidIdAndBadBodiesReturn400() throws Exception {
        // 非法 providerId（空格/斜杠/中文）→ 400 invalid_provider_id
        for (String badId : List.of("bad%20id", "slash%2Fid", "bad!id", "a".repeat(129))) {
            HttpResponse<String> putResp = put("/credentials/" + badId, putJson("sk-x"));
            assertEquals(400, putResp.statusCode(), badId + " → " + putResp.body());
            Map<String, Object> b = json(putResp);
            assertEquals(false, b.get("ok"));
            assertEquals("invalid_provider_id", b.get("error"));

            HttpResponse<String> delResp = delete("/credentials/" + badId);
            assertEquals(400, delResp.statusCode(), badId + " → " + delResp.body());
            assertEquals("invalid_provider_id", json(delResp).get("error"));
        }
        // 非法 id 未落盘
        assertEquals(List.of(PROVIDER), stored(json(get("/credentials"))));

        // 空 apiKey / 缺 apiKey → 400 empty_api_key
        for (String body : List.of("{\"apiKey\":\"\"}", "{\"apiKey\":\"   \"}", "{}", "{\"apiKey\":null}")) {
            HttpResponse<String> r = put("/credentials/openai-main", body);
            assertEquals(400, r.statusCode(), body + " → " + r.body());
            Map<String, Object> b = json(r);
            assertEquals(false, b.get("ok"));
            assertEquals("empty_api_key", b.get("error"));
        }
        // 坏 JSON / 非对象 JSON → 400 invalid_request
        for (String body : List.of("not-json", "[1,2]", "\"str\"", "")) {
            HttpResponse<String> r = put("/credentials/openai-main", body);
            assertEquals(400, r.statusCode(), body + " → " + r.body());
            Map<String, Object> b = json(r);
            assertEquals(false, b.get("ok"));
            assertEquals("invalid_request", b.get("error"));
        }
        assertFalse(stored(json(get("/credentials"))).contains("openai-main"));
    }

    // ── 配置解析：钥匙串 / 明文优先级 / config/current 脱敏 ───────────────

    @Test
    void configParsingUsesStoredKeyAndConfigCurrentHidesKey() throws Exception {
        // 1) 配置无明文 api_key，但钥匙串有 → 校验通过，resolvedApiKey 命中钥匙串
        var cfg = ConfigLoader.load(configFile.toString());
        assertEquals(INITIAL_KEY, cfg.getProviders().get(0).resolvedApiKey());
        assertTrue(cfg.getProviders().get(0).hasStoredKey());

        // 2) GET /config/current：providers 项含 hasStoredKey，且不含任何密钥/明文 apiKey 字段
        HttpResponse<String> currentResp = get("/config/current");
        assertEquals(200, currentResp.statusCode(), currentResp.body());
        assertFalse(currentResp.body().contains(INITIAL_KEY), "/config/current 不得泄露钥匙串密钥");
        Map<String, Object> current = json(currentResp);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> providers = (List<Map<String, Object>>) current.get("providers");
        assertNotNull(providers, "/config/current 应包含 providers 数组");
        assertEquals(1, providers.size());
        Map<String, Object> p = providers.get(0);
        assertEquals(PROVIDER, p.get("name"));
        assertEquals("openai", p.get("protocol"));
        assertEquals("m1", p.get("model"));
        assertEquals(true, p.get("hasStoredKey"));
        assertEquals(false, p.get("apiKeyStored"));
        assertFalse(p.containsKey("apiKey"), "providers 项不得含 apiKey 字段");
        assertFalse(p.containsKey("resolvedApiKey"), "providers 项不得含 resolvedApiKey 字段");
        assertFalse(p.containsKey("key"), "providers 项不得含 key 字段");

        // 3) 轮换钥匙串密钥：每次解析都实时查询，不固化启动时的值
        assertEquals(200, put("/credentials/" + PROVIDER, putJson(ROTATED_KEY)).statusCode());
        assertEquals(ROTATED_KEY, ConfigLoader.load(configFile.toString()).getProviders().get(0).resolvedApiKey());
        HttpResponse<String> rotatedCurrent = get("/config/current");
        assertFalse(rotatedCurrent.body().contains(ROTATED_KEY));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> rotatedProviders =
                (List<Map<String, Object>>) json(rotatedCurrent).get("providers");
        assertEquals(1, rotatedProviders.size());
        assertEquals(true, rotatedProviders.get(0).get("hasStoredKey"));

        // 4) 删除钥匙串密钥后：校验失败（仅当环境无协议默认 env），config/current 反映 hasStoredKey=false
        assertEquals(200, delete("/credentials/" + PROVIDER).statusCode());
        assumeNoAmbientOpenAiKey();
        ConfigLoader.ConfigException ex =
                assertThrows(ConfigLoader.ConfigException.class, () -> ConfigLoader.load(configFile.toString()));
        assertTrue(ex.getMessage().contains("missing API key"), "错误信息应提示缺失 API key: " + ex.getMessage());
        Map<String, Object> afterDelete = json(get("/config/current"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> providersAfter = (List<Map<String, Object>>) afterDelete.get("providers");
        assertEquals(false, providersAfter.get(0).get("hasStoredKey"));
    }

    @Test
    void plaintextApiKeyStillWinsAndIsNeverLeaked() throws Exception {
        String plainKey = "sk-plain-LEGACY-SECRET-8b2c";
        Files.writeString(configFile, yaml(PROVIDER, plainKey, null));

        // 配置明文 api_key 优先于钥匙串（钥匙串此时仍有 INITIAL_KEY）
        var cfg = ConfigLoader.load(configFile.toString());
        assertEquals(plainKey, cfg.getProviders().get(0).resolvedApiKey());
        assertTrue(cfg.getProviders().get(0).hasStoredKey(), "钥匙串中仍有密钥");

        // 热重载成功，但 /config/current 与 reload 响应都不泄露明文 key
        HttpResponse<String> reload = call("POST", "/config/reload", "{}", true);
        assertEquals(200, reload.statusCode(), reload.body());
        assertEquals(true, json(reload).get("reloaded"));
        assertFalse(reload.body().contains(plainKey), "reload 响应不得泄露明文密钥");
        assertFalse(reload.body().contains(INITIAL_KEY));

        HttpResponse<String> current = get("/config/current");
        assertEquals(200, current.statusCode(), current.body());
        assertFalse(current.body().contains(plainKey), "/config/current 不得泄露明文密钥");
        Map<String, Object> currentBody = json(current);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> providers = (List<Map<String, Object>>) currentBody.get("providers");
        Map<String, Object> p = providers.get(0);
        assertEquals(true, p.get("hasStoredKey"));
        assertFalse(p.containsKey("apiKey"));
        assertFalse(providers.toString().contains(plainKey));
    }

    // ── 热重载重新解析凭据 ──────────────────────────────────────────────

    @Test
    void hotReloadReResolvesCredentialStoreEachRound() throws Exception {
        // 初始启动已用钥匙串密钥成功（setUp）；确认 current 状态
        assertEquals(true, json(get("/config/current")).get("ok"));

        // 1) 删除钥匙串密钥后 reload → 400，旧配置继续生效（provider 仍为 Acme）
        assertEquals(200, delete("/credentials/" + PROVIDER).statusCode());
        assumeNoAmbientOpenAiKey();
        HttpResponse<String> failedReload = call("POST", "/config/reload", "{}", true);
        assertEquals(400, failedReload.statusCode(), failedReload.body());
        Map<String, Object> err = json(failedReload);
        assertEquals(false, err.get("ok"));
        assertTrue(String.valueOf(err.get("error")).contains("missing API key"),
                "reload 400 应提示缺失 API key: " + err.get("error"));
        Map<String, Object> current = json(get("/config/current"));
        assertEquals(PROVIDER, current.get("provider"), "失败的 reload 不得替换旧 provider");
        assertEquals(1, ((Number) current.get("providerCount")).intValue());
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> providers = (List<Map<String, Object>>) current.get("providers");
        assertEquals(false, providers.get(0).get("hasStoredKey"));

        // 2) 重新存入密钥后 reload → 200，重新解析出新值
        assertEquals(200, put("/credentials/" + PROVIDER, putJson(NEW_KEY)).statusCode());
        HttpResponse<String> okReload = call("POST", "/config/reload", "{}", true);
        assertEquals(200, okReload.statusCode(), okReload.body());
        assertEquals(true, json(okReload).get("reloaded"));
        assertFalse(okReload.body().contains(NEW_KEY));
        assertEquals(NEW_KEY, ConfigLoader.load(configFile.toString()).getProviders().get(0).resolvedApiKey());
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> providersAfter = (List<Map<String, Object>>) json(get("/config/current")).get("providers");
        assertEquals(true, providersAfter.get(0).get("hasStoredKey"));

        // 3) reload 重新读取配置文件：换成另一个无 key 的 provider → 400 且保留旧配置
        Files.writeString(configFile, yamlNoKey("Other"));
        HttpResponse<String> otherFailed = call("POST", "/config/reload", "{}", true);
        assertEquals(400, otherFailed.statusCode(), otherFailed.body());
        assertEquals(PROVIDER, json(get("/config/current")).get("provider"));
    }

    // ── 审计 ────────────────────────────────────────────────────────────

    @Test
    void auditRecordsCredentialEventsWithoutSecret() throws Exception {
        // 成功 set + 成功 delete + 失败 set（空 key）
        HttpResponse<String> putResp = put("/credentials/openai-main", putJson(AUDIT_KEY));
        assertEquals(200, putResp.statusCode(), putResp.body());
        HttpResponse<String> delResp = delete("/credentials/openai-main");
        assertEquals(200, delResp.statusCode(), delResp.body());
        HttpResponse<String> badPut = put("/credentials/openai-main", "{\"apiKey\":\"\"}");
        assertEquals(400, badPut.statusCode(), badPut.body());

        HttpResponse<String> auditResp = get("/audit?limit=500");
        assertEquals(200, auditResp.statusCode(), auditResp.body());
        String auditBody = auditResp.body();
        assertFalse(auditBody.contains(AUDIT_KEY), "审计响应不得包含密钥明文");

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> entries = (List<Map<String, Object>>) json(auditResp).get("entries");
        Map<String, Object> setEntry = entries.stream()
                .filter(e -> "credential.set".equals(e.get("event")))
                .filter(e -> "openai-main".equals(((Map<?, ?>) e.get("detail")).get("provider")))
                .filter(e -> "ok".equals(((Map<?, ?>) e.get("detail")).get("outcome")))
                .findFirst().orElse(null);
        assertNotNull(setEntry, "应记录 credential.set 审计事件: " + auditBody);
        Map<?, ?> setDetail = (Map<?, ?>) setEntry.get("detail");
        assertEquals("file", setDetail.get("backend"));
        assertFalse(setDetail.containsKey("apiKey"));
        assertFalse(setDetail.containsKey("key"));
        assertFalse(setDetail.containsKey("secret"));

        Map<String, Object> delEntry = entries.stream()
                .filter(e -> "credential.delete".equals(e.get("event")))
                .filter(e -> "openai-main".equals(((Map<?, ?>) e.get("detail")).get("provider")))
                .filter(e -> "ok".equals(((Map<?, ?>) e.get("detail")).get("outcome")))
                .findFirst().orElse(null);
        assertNotNull(delEntry, "应记录 credential.delete 审计事件: " + auditBody);
        Map<?, ?> delDetail = (Map<?, ?>) delEntry.get("detail");
        assertEquals(true, delDetail.get("deleted"));
        assertFalse(delDetail.containsKey("apiKey"));

        Map<String, Object> failedEntry = entries.stream()
                .filter(e -> "credential.set".equals(e.get("event")))
                .filter(e -> "failed".equals(((Map<?, ?>) e.get("detail")).get("outcome")))
                .findFirst().orElse(null);
        assertNotNull(failedEntry, "失败写入也应记审计: " + auditBody);
        assertEquals("empty_api_key", ((Map<?, ?>) failedEntry.get("detail")).get("error"));

        // 审计文件本身也不含密钥（AuditLog 写入前脱敏 + 我们 detail 不带 key）
        Path auditFile = homeDir.resolve(".mewcode").resolve("audit.log");
        String rawLog = Files.readString(auditFile);
        assertFalse(rawLog.contains(AUDIT_KEY), "audit.log 不得含密钥明文");
        assertTrue(rawLog.contains("credential.set"));
        assertTrue(rawLog.contains("credential.delete"));
    }
}
