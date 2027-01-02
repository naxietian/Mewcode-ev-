package com.mewcode.security;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * {@link CredentialStore} 单元测试：file 回退的 roundtrip、密文不含明文、权限、
 * 损坏容错、user.home 动态解析、非法 id，以及 DPAPI / auto 后端的条件测试。
 *
 * <p>测试通过系统属性 {@code mewcode.credential.backend=file} 强制走加密文件回退，
 * 不依赖真实系统钥匙串；DPAPI 与 auto 探测用例在不可用时自动跳过或只断言可用后端。
 */
class CredentialStoreTest {

    private static final String SECRET = "sk-credtest-UNIQUE-9f3a2b7c-DO-NOT-LEAK";

    @TempDir
    Path tempDir;

    private String previousHome;
    private String previousBackend;
    private Path homeDir;

    @BeforeEach
    void setUp() throws Exception {
        previousHome = System.getProperty("user.home");
        previousBackend = System.getProperty(CredentialStore.PROP_BACKEND);
        homeDir = tempDir.resolve("home");
        Files.createDirectories(homeDir);
        System.setProperty("user.home", homeDir.toString());
        System.setProperty(CredentialStore.PROP_BACKEND, CredentialStore.BACKEND_FILE);
    }

    @AfterEach
    void tearDown() {
        if (previousHome != null) System.setProperty("user.home", previousHome);
        if (previousBackend != null) System.setProperty(CredentialStore.PROP_BACKEND, previousBackend);
        else System.clearProperty(CredentialStore.PROP_BACKEND);
    }

    // ── file 回退：roundtrip / 覆盖 / 删除 / list ───────────────────────

    @Test
    void fileBackendRoundtripOverwriteDeleteAndList() {
        CredentialStore store = new CredentialStore();
        assertEquals("file", store.backend());
        // 强制 file 回退不算“可用系统钥匙串”，前端据此决定是否把 api_key_stored 置 true
        assertFalse(store.available());
        assertNull(store.get("openai-main"));
        assertEquals(List.of(), store.list());

        store.put("openai-main", SECRET);
        assertEquals(SECRET, store.get("openai-main"));
        assertEquals(List.of("openai-main"), store.list());

        // 覆盖写
        store.put("openai-main", "sk-rotated-0001");
        assertEquals("sk-rotated-0001", store.get("openai-main"));
        assertEquals(List.of("openai-main"), store.list());

        // 新实例（模拟进程重启）仍可读；list 排序
        store.put("zeta", "sk-zeta");
        store.put("alpha", "sk-alpha");
        CredentialStore reopened = new CredentialStore();
        assertEquals("sk-rotated-0001", reopened.get("openai-main"));
        assertEquals("sk-alpha", reopened.get("alpha"));
        assertEquals("sk-zeta", reopened.get("zeta"));
        assertEquals(List.of("alpha", "openai-main", "zeta"), reopened.list());

        assertTrue(reopened.delete("openai-main"));
        assertNull(reopened.get("openai-main"));
        assertFalse(reopened.delete("openai-main"));
        assertFalse(reopened.delete("never-stored"));
        assertEquals(List.of("alpha", "zeta"), reopened.list());
    }

    @Test
    void putRejectsNullEmptyOrInvalidId() {
        CredentialStore store = new CredentialStore();
        assertThrows(IllegalArgumentException.class, () -> store.put("ok-id", null));
        assertThrows(IllegalArgumentException.class, () -> store.put("ok-id", ""));
        assertThrows(IllegalArgumentException.class, () -> store.put("has space", "sk-1"));
        assertThrows(IllegalArgumentException.class, () -> store.put("../evil", "sk-1"));
        assertThrows(IllegalArgumentException.class, () -> store.put("", "sk-1"));
        assertThrows(IllegalArgumentException.class, () -> store.delete("has space"));
        // 读非法 id 不抛异常，按未存处理
        assertNull(store.get("has space"));
        assertNull(store.get("../evil"));
        assertNull(store.get(null));
    }

    @Test
    void providerIdValidationRules() {
        assertTrue(CredentialStore.isValidProviderId("openai"));
        assertTrue(CredentialStore.isValidProviderId("Acme_1.2-3"));
        assertFalse(CredentialStore.isValidProviderId(null));
        assertFalse(CredentialStore.isValidProviderId(""));
        assertFalse(CredentialStore.isValidProviderId("has space"));
        assertFalse(CredentialStore.isValidProviderId("slash/id"));
        assertFalse(CredentialStore.isValidProviderId("中文名"));
        assertFalse(CredentialStore.isValidProviderId("a".repeat(200)));
    }

    // ── 密文与权限 ──────────────────────────────────────────────────────

    @Test
    void ciphertextDoesNotContainPlaintextAndKeyIs32Bytes() throws Exception {
        CredentialStore store = new CredentialStore();
        store.put("openai-main", SECRET);

        Path dir = homeDir.resolve(".mewcode");
        Path enc = dir.resolve("credentials.enc");
        Path key = dir.resolve("credentials.key");
        assertTrue(Files.isRegularFile(enc));
        assertTrue(Files.isRegularFile(key));

        byte[] encBytes = Files.readAllBytes(enc);
        String encText = new String(encBytes, StandardCharsets.ISO_8859_1);
        assertFalse(encText.contains(SECRET), "密文文件不得包含明文密钥");
        assertFalse(encText.contains("sk-credtest"), "密文文件不得包含明文密钥片段");
        byte[] keyBytes = Files.readAllBytes(key);
        assertEquals(32, keyBytes.length, "AES-256 密钥必须为 32 字节");
        // 同一密钥重复保存不应复用同一 IV（随机 IV → 密文不同）
        byte[] first = encBytes.clone();
        store.put("openai-main", SECRET);
        assertFalse(java.util.Arrays.equals(first, Files.readAllBytes(enc)), "每次加密应使用随机 IV");
    }

    @Test
    void posixPermissionsAreOwnerOnly() throws Exception {
        Assumptions.assumeTrue(isPosix(), "仅 POSIX 平台断言 0600/0700 权限位");
        CredentialStore store = new CredentialStore();
        store.put("openai-main", SECRET);

        Path dir = homeDir.resolve(".mewcode");
        Path enc = dir.resolve("credentials.enc");
        Path key = dir.resolve("credentials.key");
        for (Path file : List.of(enc, key)) {
            Set<PosixFilePermission> perms = Files.getPosixFilePermissions(file);
            assertFalse(perms.contains(PosixFilePermission.GROUP_READ), file + " 不应 group 可读");
            assertFalse(perms.contains(PosixFilePermission.GROUP_WRITE), file + " 不应 group 可写");
            assertFalse(perms.contains(PosixFilePermission.OTHERS_READ), file + " 不应 others 可读");
            assertFalse(perms.contains(PosixFilePermission.OTHERS_WRITE), file + " 不应 others 可写");
            assertTrue(perms.contains(PosixFilePermission.OWNER_READ), file + " 应 owner 可读");
            assertTrue(perms.contains(PosixFilePermission.OWNER_WRITE), file + " 应 owner 可写");
        }
        Set<PosixFilePermission> dirPerms = Files.getPosixFilePermissions(dir);
        assertFalse(dirPerms.contains(PosixFilePermission.GROUP_READ), "目录不应 group 可读");
        assertFalse(dirPerms.contains(PosixFilePermission.OTHERS_READ), "目录不应 others 可读");
    }

    @Test
    void pathIsResolvedAgainstCurrentUserHomeAtCallTime() throws Exception {
        CredentialStore store = new CredentialStore();
        store.put("openai-main", SECRET);

        Path otherHome = tempDir.resolve("other-home");
        Files.createDirectories(otherHome);
        System.setProperty("user.home", otherHome.toString());
        try {
            // 同一实例也按调用时的 user.home 解析，不固化启动时的路径
            assertNull(store.get("openai-main"));
            assertEquals(List.of(), store.list());
            assertFalse(store.delete("openai-main"));
            store.put("other-id", "sk-other-home");
            assertEquals("sk-other-home", store.get("other-id"));
        } finally {
            System.setProperty("user.home", homeDir.toString());
        }
        assertEquals(SECRET, store.get("openai-main"));
        assertNull(store.get("other-id"));
    }

    @Test
    void corruptOrUnreadableStoreFailsClosed() throws Exception {
        CredentialStore store = new CredentialStore();
        store.put("openai-main", SECRET);

        Path dir = homeDir.resolve(".mewcode");
        Path enc = dir.resolve("credentials.enc");
        Path key = dir.resolve("credentials.key");

        // 1) 密文被篡改 → AES-GCM 认证失败，抛出 StoreException（不返回坏数据）
        byte[] tampered = Files.readAllBytes(enc);
        tampered[tampered.length - 1] ^= 0x5A;
        Files.write(enc, tampered);
        assertThrows(CredentialStore.StoreException.class, () -> store.get("openai-main"));
        assertThrows(CredentialStore.StoreException.class, () -> store.put("another", "sk-2"));
        assertThrows(CredentialStore.StoreException.class, () -> store.list());

        // 2) key 丢失 → 无法解密，fail closed
        Files.delete(key);
        assertThrows(CredentialStore.StoreException.class, () -> store.get("openai-main"));

        // 3) key 长度非法（截断）→ fail closed
        Files.write(key, new byte[]{1, 2, 3});
        assertThrows(CredentialStore.StoreException.class, () -> store.get("openai-main"));

        // 4) 删除损坏密文后恢复可用（空存储）
        Files.delete(enc);
        Files.deleteIfExists(key);
        assertNull(new CredentialStore().get("openai-main"));
        new CredentialStore().put("fresh", "sk-fresh");
        assertEquals("sk-fresh", new CredentialStore().get("fresh"));
    }

    // ── 后端选择：dpapi 条件测试 / auto 探测 / 强制回退 ─────────────────

    @Test
    void dpapiBackendOnWindowsOtherwiseFallsBackToFile() {
        System.setProperty(CredentialStore.PROP_BACKEND, CredentialStore.BACKEND_DPAPI);
        CredentialStore store = new CredentialStore();
        if (isWindows()) {
            Assumptions.assumeTrue(store.available(),
                    "当前 Windows 环境无法调用 PowerShell ProtectedData，跳过 DPAPI 用例");
            assertEquals("dpapi", store.backend());
            assertTrue(store.available());
            store.put("dpapi-user", SECRET);
            assertEquals(SECRET, store.get("dpapi-user"));
            assertEquals(List.of("dpapi-user"), store.list());
            assertTrue(Files.isRegularFile(homeDir.resolve(".mewcode").resolve("credentials.dpapi")));
            assertTrue(store.delete("dpapi-user"));
            assertNull(store.get("dpapi-user"));
        } else {
            // 非 Windows 强制 dpapi：探测失败，自动回退加密文件（available=false）
            assertEquals("file", store.backend());
            assertFalse(store.available());
            store.put("fallback-user", SECRET);
            assertEquals(SECRET, store.get("fallback-user"));
            assertTrue(store.delete("fallback-user"));
        }
    }

    @Test
    void autoModeSelectsFirstAvailableBackendAndRoundtrips() {
        System.clearProperty(CredentialStore.PROP_BACKEND);
        CredentialStore store = new CredentialStore();
        String backend = store.backend();
        assertTrue(Set.of("dpapi", "keychain", "secret-service", "file").contains(backend),
                "未知 backend: " + backend);
        assertEquals(!"file".equals(backend), store.available(),
                "available 必须与是否命中系统钥匙串后端一致");

        store.put("auto-id", SECRET);
        assertEquals(SECRET, store.get("auto-id"));
        assertTrue(store.list().contains("auto-id"));
        assertTrue(store.delete("auto-id"));
        assertNull(store.get("auto-id"));
    }

    @Test
    void forcedUnknownOrKeychainBackendFallsBackToFileWhenUnavailable() {
        // 非 macOS / 无 secret-tool 时强制 keychain / secret-service 应回退 file
        System.setProperty(CredentialStore.PROP_BACKEND, CredentialStore.BACKEND_KEYCHAIN);
        CredentialStore keychain = new CredentialStore();
        if (!"keychain".equals(keychain.backend())) {
            assertEquals("file", keychain.backend());
            assertFalse(keychain.available());
            keychain.put("kc", "sk-kc");
            assertEquals("sk-kc", keychain.get("kc"));
        }
        System.setProperty(CredentialStore.PROP_BACKEND, CredentialStore.BACKEND_SECRET_SERVICE);
        CredentialStore secretService = new CredentialStore();
        if (!"secret-service".equals(secretService.backend())) {
            assertEquals("file", secretService.backend());
            assertFalse(secretService.available());
            secretService.put("ss", "sk-ss");
            assertEquals("sk-ss", secretService.get("ss"));
        }
        // 未知值按 auto 处理（不崩溃）
        System.setProperty(CredentialStore.PROP_BACKEND, "bogus-backend");
        CredentialStore bogus = new CredentialStore();
        assertNotNull(bogus.backend());
        assertTrue(Set.of("dpapi", "keychain", "secret-service", "file").contains(bogus.backend()));
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "").toLowerCase().contains("win");
    }

    private static boolean isPosix() {
        try {
            return java.nio.file.FileSystems.getDefault().supportedFileAttributeViews().contains("posix");
        } catch (RuntimeException e) {
            return false;
        }
    }
}
