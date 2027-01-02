package com.mewcode.security;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.StringReader;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.AclEntry;
import java.nio.file.attribute.AclEntryPermission;
import java.nio.file.attribute.AclEntryType;
import java.nio.file.attribute.AclFileAttributeView;
import java.nio.file.attribute.PosixFilePermissions;
import java.nio.file.attribute.UserPrincipal;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * 凭据存储：优先使用操作系统钥匙串 / DPAPI，不可用时回退到 AES-256-GCM 加密文件。
 *
 * <p>后端选择由 {@code MEWCODE_CREDENTIAL_BACKEND}（或测试/嵌入用的系统属性
 * {@code mewcode.credential.backend}）决定，取值 {@code auto|dpapi|keychain|secret-service|file}：
 * <ul>
 *   <li>{@code auto}（默认）：Windows 用 DPAPI（PowerShell {@code ProtectedData}，CurrentUser），
 *       macOS 用 {@code security} CLI（login keychain），Linux 用 {@code secret-tool}
 *       （Secret Service / gnome-keyring / KWallet 等）；探测失败回退加密文件。</li>
 *   <li>显式指定后端但当前平台不可用/探测失败时同样回退加密文件，{@link #available()} 返回 false。</li>
 *   <li>{@code file}：强制使用加密文件（测试用）。</li>
 * </ul>
 *
 * <p>文件回退：{@code ~/.mewcode/credentials.enc}（AES-256-GCM，随机 12 字节 IV）+
 * {@code ~/.mewcode/credentials.key}（32 字节随机密钥，权限 0600 / 仅当前用户 ACL）。
 * DPAPI 后端把条目集合整体用 DPAPI 保护后写入 {@code ~/.mewcode/credentials.dpapi}。
 * 路径均在每次调用时按 {@code System.getProperty("user.home")} 解析，测试可改 {@code user.home}。
 *
 * <p>本类不缓存任何解密后的明文；钥匙串后端每次调用都走系统命令，因此外部修改（例如删除 keychain
 * 条目）在下次查询/热重载时可见。后端是否为原生只探测并缓存一次（按模式 + 操作系统）。
 */
public final class CredentialStore {

    /** 后端选择环境变量：auto | dpapi | keychain | secret-service | file。 */
    public static final String ENV_BACKEND = "MEWCODE_CREDENTIAL_BACKEND";
    /** 系统属性覆盖（优先级高于环境变量，供测试与嵌入式场景使用）。 */
    public static final String PROP_BACKEND = "mewcode.credential.backend";

    public static final String BACKEND_AUTO = "auto";
    public static final String BACKEND_DPAPI = "dpapi";
    public static final String BACKEND_KEYCHAIN = "keychain";
    public static final String BACKEND_SECRET_SERVICE = "secret-service";
    public static final String BACKEND_FILE = "file";

    /** providerId 合法字符集：{@code [A-Za-z0-9._-]+}。 */
    private static final Pattern PROVIDER_ID = Pattern.compile("[A-Za-z0-9._-]+");
    /** providerId 长度上限：避免超长 id 进入系统钥匙串/索引文件。 */
    private static final int MAX_PROVIDER_ID_LENGTH = 128;

    private static final String STORE_DIR_NAME = ".mewcode";
    private static final String ENC_FILE = "credentials.enc";
    private static final String KEY_FILE = "credentials.key";
    private static final String DPAPI_FILE = "credentials.dpapi";
    private static final String INDEX_FILE = "credentials.index";

    private static final String KEYCHAIN_SERVICE = "com.mewcode.credentials";
    private static final String SECRET_SERVICE = "com.mewcode.credentials";
    private static final String SECRET_ACCOUNT_ATTR = "account";
    private static final String SECRET_SERVICE_ATTR = "service";
    private static final String PROBE_ACCOUNT = "__mewcode_availability_probe__";

    private static final int KEY_BYTES = 32;
    private static final int IV_BYTES = 12;
    private static final int GCM_TAG_BITS = 128;
    private static final byte[] MAGIC = "MCRED1\n".getBytes(StandardCharsets.US_ASCII);

    private static final SecureRandom RANDOM = new SecureRandom();
    /** 文件 / DPAPI / index 的读改写串行化，避免同进程并发写损坏。 */
    private static final Object IO_LOCK = new Object();
    /** 探测结果缓存：effectiveMode + "|" + os.name → 实际后端。 */
    private static final Map<String, Kind> KIND_CACHE = new ConcurrentHashMap<>();

    private static final boolean POSIX =
            java.nio.file.FileSystems.getDefault().supportedFileAttributeViews().contains("posix");

    private static final long PROC_TIMEOUT_SECONDS = 20;

    private static final String PS_PROBE_SCRIPT = String.join("\n",
            "$ErrorActionPreference = 'Stop'",
            "Add-Type -AssemblyName System.Security",
            "$b = [Text.Encoding]::UTF8.GetBytes('mewcode-probe')",
            "$p = [Security.Cryptography.ProtectedData]::Protect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
            "$u = [Security.Cryptography.ProtectedData]::Unprotect($p, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
            "if ([Text.Encoding]::UTF8.GetString($u) -ne 'mewcode-probe') { exit 3 }",
            "[Console]::Out.Write('OK')");

    private static final String PS_PROTECT_SCRIPT = String.join("\n",
            "$ErrorActionPreference = 'Stop'",
            "Add-Type -AssemblyName System.Security",
            "$in = [Console]::In.ReadToEnd().Trim()",
            "if ($in.Length -eq 0) { exit 4 }",
            "$bytes = [Convert]::FromBase64String($in)",
            "$protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
            "[Console]::Out.Write([Convert]::ToBase64String($protected))");

    private static final String PS_UNPROTECT_SCRIPT = String.join("\n",
            "$ErrorActionPreference = 'Stop'",
            "Add-Type -AssemblyName System.Security",
            "$in = [Console]::In.ReadToEnd().Trim()",
            "if ($in.Length -eq 0) { exit 4 }",
            "$bytes = [Convert]::FromBase64String($in)",
            "$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
            "[Console]::Out.Write([Convert]::ToBase64String($plain))");

    /** 实际生效的后端种类（显式指定但不可用时已回退为 FILE）。 */
    private enum Kind {
        DPAPI(BACKEND_DPAPI),
        KEYCHAIN(BACKEND_KEYCHAIN),
        SECRET_SERVICE(BACKEND_SECRET_SERVICE),
        FILE(BACKEND_FILE);

        final String wire;

        Kind(String wire) {
            this.wire = wire;
        }
    }

    /** 凭据存储/系统钥匙串操作失败（消息与 cause 不包含密钥明文）。 */
    public static class StoreException extends RuntimeException {
        public StoreException(String message) {
            super(message);
        }

        public StoreException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    /**
     * 校验 providerId：仅允许 {@code [A-Za-z0-9._-]+}。非法 id 不会用于系统命令/路径，
     * 也不会查询钥匙串（调用方应回退到配置文件明文或报错）。
     */
    public static boolean isValidProviderId(String providerId) {
        return providerId != null
                && providerId.length() <= MAX_PROVIDER_ID_LENGTH
                && PROVIDER_ID.matcher(providerId).matches();
    }

    /** 当前实际生效的后端名称：dpapi | keychain | secret-service | file。 */
    public String backend() {
        return activeKind().wire;
    }

    /**
     * 是否在使用系统钥匙串/DPAPI 等原生后端。回退到加密文件时为 {@code false}。
     * 注意：{@code file} 后端仍能安全存取（AES-256-GCM），只是不是系统级钥匙串。
     */
    public boolean available() {
        return activeKind() != Kind.FILE;
    }

    /**
     * 读取 provider 的 API Key；不存在（或 providerId 非法）返回 {@code null}。
     * 存储损坏/后端命令失败时抛 {@link StoreException}。
     */
    public String get(String providerId) {
        if (!isValidProviderId(providerId)) return null;
        Kind kind = activeKind();
        return switch (kind) {
            case FILE -> fileEntries().get(providerId);
            case DPAPI -> dpapiEntries().get(providerId);
            case KEYCHAIN -> keychainGet(providerId);
            case SECRET_SERVICE -> secretServiceGet(providerId);
        };
    }

    /**
     * 保存/覆盖 provider 的 API Key。providerId 非法或密钥为空抛 {@link IllegalArgumentException}；
     * 存储失败抛 {@link StoreException}。
     */
    public void put(String providerId, String secret) {
        if (!isValidProviderId(providerId)) {
            throw new IllegalArgumentException("invalid provider id");
        }
        if (secret == null || secret.isEmpty()) {
            throw new IllegalArgumentException("api key must not be empty");
        }
        Kind kind = activeKind();
        switch (kind) {
            case FILE -> {
                synchronized (IO_LOCK) {
                    Map<String, String> entries = fileEntries();
                    entries.put(providerId, secret);
                    writeFileEntries(entries);
                }
            }
            case DPAPI -> {
                synchronized (IO_LOCK) {
                    Map<String, String> entries = dpapiEntries();
                    entries.put(providerId, secret);
                    writeDpapiEntries(entries);
                }
            }
            case KEYCHAIN -> {
                keychainPut(providerId, secret);
                indexAdd(providerId);
            }
            case SECRET_SERVICE -> {
                secretServicePut(providerId, secret);
                indexAdd(providerId);
            }
        }
    }

    /**
     * 删除 provider 的 API Key，返回删除前是否存在。providerId 非法抛 {@link IllegalArgumentException}。
     */
    public boolean delete(String providerId) {
        if (!isValidProviderId(providerId)) {
            throw new IllegalArgumentException("invalid provider id");
        }
        Kind kind = activeKind();
        return switch (kind) {
            case FILE -> {
                synchronized (IO_LOCK) {
                    Map<String, String> entries = fileEntries();
                    if (entries.remove(providerId) == null) yield false;
                    writeFileEntries(entries);
                    yield true;
                }
            }
            case DPAPI -> {
                synchronized (IO_LOCK) {
                    Map<String, String> entries = dpapiEntries();
                    if (entries.remove(providerId) == null) yield false;
                    writeDpapiEntries(entries);
                    yield true;
                }
            }
            case KEYCHAIN -> {
                boolean existed = keychainDelete(providerId);
                indexRemove(providerId);
                yield existed;
            }
            case SECRET_SERVICE -> {
                boolean existed = secretServiceGet(providerId) != null;
                secretServiceDelete(providerId);
                indexRemove(providerId);
                yield existed;
            }
        };
    }

    /** 已存 providerId 列表（排序、仅合法 id）；绝不包含密钥。 */
    public List<String> list() {
        Kind kind = activeKind();
        List<String> ids = switch (kind) {
            case FILE -> new ArrayList<>(fileEntries().keySet());
            case DPAPI -> new ArrayList<>(dpapiEntries().keySet());
            case KEYCHAIN, SECRET_SERVICE -> nativeList(kind);
        };
        ids.removeIf(id -> !isValidProviderId(id));
        Collections.sort(ids);
        return List.copyOf(ids);
    }

    // ── 后端解析与探测 ──────────────────────────────────────────────────

    private static Kind activeKind() {
        String mode = configuredMode();
        if (BACKEND_FILE.equals(mode)) return Kind.FILE;
        String cacheKey = mode + "|" + System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        return KIND_CACHE.computeIfAbsent(cacheKey, k -> probeMode(mode));
    }

    /** 读取生效的模式（系统属性 > 环境变量 > auto），未知值按 auto 处理。 */
    static String configuredMode() {
        String raw = System.getProperty(PROP_BACKEND);
        if (raw == null || raw.isBlank()) raw = System.getenv(ENV_BACKEND);
        if (raw == null || raw.isBlank()) return BACKEND_AUTO;
        String v = raw.trim().toLowerCase(Locale.ROOT);
        return switch (v) {
            case BACKEND_DPAPI, BACKEND_KEYCHAIN, BACKEND_SECRET_SERVICE, BACKEND_FILE, BACKEND_AUTO -> v;
            default -> BACKEND_AUTO;
        };
    }

    private static Kind probeMode(String mode) {
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        boolean windows = os.contains("win");
        boolean mac = os.contains("mac") || os.contains("darwin");
        boolean linux = os.contains("linux") || os.contains("nux");
        return switch (mode) {
            case BACKEND_DPAPI -> windows && probeDpapi() ? Kind.DPAPI : Kind.FILE;
            case BACKEND_KEYCHAIN -> mac && probeKeychain() ? Kind.KEYCHAIN : Kind.FILE;
            case BACKEND_SECRET_SERVICE -> linux && probeSecretService() ? Kind.SECRET_SERVICE : Kind.FILE;
            default -> {
                if (windows && probeDpapi()) yield Kind.DPAPI;
                if (mac && probeKeychain()) yield Kind.KEYCHAIN;
                if (linux && probeSecretService()) yield Kind.SECRET_SERVICE;
                yield Kind.FILE;
            }
        };
    }

    private static boolean probeDpapi() {
        try {
            ProcResult r = runPowerShell(PS_PROBE_SCRIPT, null);
            return r.exitCode == 0 && "OK".equals(r.stdout.trim());
        } catch (RuntimeException e) {
            return false;
        }
    }

    private static boolean probeKeychain() {
        try {
            ProcResult r = runProcess(List.of("security", "default-keychain"), null);
            return r.exitCode == 0;
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean probeSecretService() {
        try {
            Map<String, String> probeAttrs = Map.of(
                    SECRET_SERVICE_ATTR, SECRET_SERVICE,
                    SECRET_ACCOUNT_ATTR, PROBE_ACCOUNT);
            ProcResult store = runProcess(secretToolStoreCommand("MewCode availability probe", probeAttrs),
                    "ok".getBytes(StandardCharsets.UTF_8));
            if (store.exitCode != 0) return false;
            try {
                runProcess(secretToolClearCommand(probeAttrs), null);
            } catch (Exception ignored) {
                // 清理失败不影响可用性判断
            }
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    // ── 路径与权限 ──────────────────────────────────────────────────────

    private static Path storeDir() {
        String home = System.getProperty("user.home");
        if (home == null || home.isBlank()) home = ".";
        return Paths.get(home, STORE_DIR_NAME);
    }

    private static Path encFile() {
        return storeDir().resolve(ENC_FILE);
    }

    private static Path keyFile() {
        return storeDir().resolve(KEY_FILE);
    }

    private static Path dpapiFile() {
        return storeDir().resolve(DPAPI_FILE);
    }

    private static Path indexFile() {
        return storeDir().resolve(INDEX_FILE);
    }

    private static void ensureDir() throws IOException {
        Path dir = storeDir();
        boolean created = !Files.isDirectory(dir);
        Files.createDirectories(dir);
        if (created) securePath(dir, true);
    }

    /**
     * 收紧文件权限（best effort）：POSIX 上文件 0600 / 目录 0700；Windows 上用 ACL 只保留当前用户。
     */
    private static void securePath(Path path, boolean directory) {
        try {
            if (POSIX) {
                Files.setPosixFilePermissions(path, PosixFilePermissions.fromString(
                        directory ? "rwx------" : "rw-------"));
                return;
            }
        } catch (Exception ignored) {
            // 继续尝试 ACL
        }
        try {
            AclFileAttributeView acl = Files.getFileAttributeView(path, AclFileAttributeView.class);
            if (acl == null) return;
            UserPrincipal owner = Files.getOwner(path);
            AclEntry entry = AclEntry.newBuilder()
                    .setType(AclEntryType.ALLOW)
                    .setPrincipal(owner)
                    .setPermissions(EnumSet.allOf(AclEntryPermission.class))
                    .build();
            acl.setAcl(List.of(entry));
        } catch (Exception ignored) {
            // 权限收紧失败不影响存取；POSIX 由测试断言，Windows 尽力而为
        }
    }

    private static void writeAtomically(Path target, byte[] data) throws IOException {
        ensureDir();
        Path dir = target.getParent();
        Path tmp = Files.createTempFile(dir, target.getFileName().toString(), ".tmp");
        try {
            Files.write(tmp, data, StandardOpenOption.TRUNCATE_EXISTING);
            securePath(tmp, false);
            try {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
            securePath(target, false);
        } finally {
            try {
                Files.deleteIfExists(tmp);
            } catch (IOException ignored) {
                // 临时文件清理失败不掩盖主错误
            }
        }
    }

    // ── 加密文件后端 ────────────────────────────────────────────────────

    private static Map<String, String> fileEntries() {
        Path enc = encFile();
        if (!Files.exists(enc)) return new TreeMap<>();
        try {
            byte[] blob = Files.readAllBytes(enc);
            byte[] key = loadKeyIfExists();
            if (key == null) {
                throw new StoreException("credential key file is missing but " + ENC_FILE + " exists");
            }
            return parseEntries(decrypt(key, blob));
        } catch (StoreException e) {
            throw e;
        } catch (IOException e) {
            throw new StoreException("failed to read credential store: " + e.getMessage(), e);
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            throw new StoreException("failed to decrypt credential store (key mismatch or corrupted file)", e);
        }
    }

    private static void writeFileEntries(Map<String, String> entries) {
        try {
            ensureDir();
            byte[] key = loadOrCreateKey();
            byte[] plain = serializeEntries(entries);
            byte[] blob = encrypt(key, plain);
            writeAtomically(encFile(), blob);
        } catch (StoreException e) {
            throw e;
        } catch (IOException | GeneralSecurityException e) {
            throw new StoreException("failed to write credential store: " + e.getMessage(), e);
        }
    }

    private static byte[] loadKeyIfExists() throws IOException {
        Path kp = keyFile();
        if (!Files.exists(kp)) return null;
        byte[] key = Files.readAllBytes(kp);
        if (key.length != KEY_BYTES) {
            throw new StoreException("credential key file is corrupted (expected " + KEY_BYTES + " bytes)");
        }
        return key;
    }

    private static byte[] loadOrCreateKey() throws IOException {
        byte[] existing = loadKeyIfExists();
        if (existing != null) return existing;
        ensureDir();
        Path kp = keyFile();
        Path tmp = Files.createTempFile(storeDir(), KEY_FILE, ".tmp");
        try {
            byte[] key = new byte[KEY_BYTES];
            RANDOM.nextBytes(key);
            Files.write(tmp, key, StandardOpenOption.TRUNCATE_EXISTING);
            securePath(tmp, false);
            try {
                // 不带 REPLACE_EXISTING：并发创建时只有一个成功，其余读取已有密钥
                Files.move(tmp, kp);
            } catch (FileAlreadyExistsException race) {
                byte[] winner = loadKeyIfExists();
                if (winner == null) throw new IOException("credential key vanished during creation");
                return winner;
            }
            securePath(kp, false);
            return key;
        } finally {
            try {
                Files.deleteIfExists(tmp);
            } catch (IOException ignored) {
                // ignore
            }
        }
    }

    private static byte[] encrypt(byte[] key, byte[] plaintext) throws GeneralSecurityException {
        byte[] iv = new byte[IV_BYTES];
        RANDOM.nextBytes(iv);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
        byte[] ciphertext = cipher.doFinal(plaintext);
        byte[] out = new byte[MAGIC.length + IV_BYTES + ciphertext.length];
        System.arraycopy(MAGIC, 0, out, 0, MAGIC.length);
        System.arraycopy(iv, 0, out, MAGIC.length, IV_BYTES);
        System.arraycopy(ciphertext, 0, out, MAGIC.length + IV_BYTES, ciphertext.length);
        return out;
    }

    private static byte[] decrypt(byte[] key, byte[] blob) throws GeneralSecurityException {
        if (blob.length < MAGIC.length + IV_BYTES + 16) {
            throw new GeneralSecurityException("credential store file is truncated");
        }
        for (int i = 0; i < MAGIC.length; i++) {
            if (blob[i] != MAGIC[i]) {
                throw new GeneralSecurityException("credential store file has bad magic");
            }
        }
        byte[] iv = new byte[IV_BYTES];
        System.arraycopy(blob, MAGIC.length, iv, 0, IV_BYTES);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
        return cipher.doFinal(blob, MAGIC.length + IV_BYTES, blob.length - MAGIC.length - IV_BYTES);
    }

    // ── DPAPI 后端（PowerShell ProtectedData, CurrentUser）───────────────

    private static Map<String, String> dpapiEntries() {
        Path file = dpapiFile();
        if (!Files.exists(file)) return new TreeMap<>();
        try {
            String b64 = new String(Files.readAllBytes(file), StandardCharsets.US_ASCII).trim();
            if (b64.isEmpty()) return new TreeMap<>();
            byte[] protectedBytes = Base64.getDecoder().decode(b64);
            return parseEntries(dpapiUnprotect(protectedBytes));
        } catch (StoreException e) {
            throw e;
        } catch (IOException | IllegalArgumentException e) {
            throw new StoreException("failed to read DPAPI credential store: " + e.getMessage(), e);
        }
    }

    private static void writeDpapiEntries(Map<String, String> entries) {
        try {
            ensureDir();
            byte[] plain = serializeEntries(entries);
            byte[] protectedBytes = dpapiProtect(plain);
            String b64 = Base64.getEncoder().encodeToString(protectedBytes);
            writeAtomically(dpapiFile(), b64.getBytes(StandardCharsets.US_ASCII));
        } catch (StoreException e) {
            throw e;
        } catch (IOException e) {
            throw new StoreException("failed to write DPAPI credential store: " + e.getMessage(), e);
        }
    }

    private static byte[] dpapiProtect(byte[] plain) {
        String input = Base64.getEncoder().encodeToString(plain);
        ProcResult r = runPowerShell(PS_PROTECT_SCRIPT, input.getBytes(StandardCharsets.US_ASCII));
        if (r.exitCode != 0) {
            throw new StoreException("DPAPI protect failed (exit " + r.exitCode + "): "
                    + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
        }
        try {
            return Base64.getDecoder().decode(r.stdout.trim());
        } catch (IllegalArgumentException e) {
            throw new StoreException("DPAPI protect returned invalid data", e);
        }
    }

    private static byte[] dpapiUnprotect(byte[] protectedBytes) {
        String input = Base64.getEncoder().encodeToString(protectedBytes);
        ProcResult r = runPowerShell(PS_UNPROTECT_SCRIPT, input.getBytes(StandardCharsets.US_ASCII));
        if (r.exitCode != 0) {
            throw new StoreException("DPAPI unprotect failed (exit " + r.exitCode + "): "
                    + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
        }
        try {
            return Base64.getDecoder().decode(r.stdout.trim());
        } catch (IllegalArgumentException e) {
            throw new StoreException("DPAPI unprotect returned invalid data", e);
        }
    }

    private static ProcResult runPowerShell(String script, byte[] stdin) {
        String encoded = Base64.getEncoder().encodeToString(script.getBytes(StandardCharsets.UTF_16LE));
        List<List<String>> candidates = new ArrayList<>();
        candidates.add(List.of("powershell.exe", "-NoProfile", "-NonInteractive",
                "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded));
        String root = System.getenv("SystemRoot");
        if (root != null && !root.isBlank()) {
            candidates.add(List.of(root + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
                    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded));
        }
        IOException lastIo = null;
        for (List<String> cmd : candidates) {
            try {
                ProcResult r = runProcess(cmd, stdin);
                if (r.exitCode == 0 || r.timedOut) return r;
                // 命令可执行但脚本失败：用首个可执行路径的结果作为最终结果
                return r;
            } catch (IOException e) {
                lastIo = e;
            }
        }
        throw new StoreException("PowerShell is not available for DPAPI", lastIo);
    }

    // ── macOS keychain 后端（security CLI）──────────────────────────────

    private static String keychainGet(String providerId) {
        try {
            ProcResult r = runProcess(List.of("security", "find-generic-password",
                    "-s", KEYCHAIN_SERVICE, "-a", providerId, "-w"), null);
            if (r.exitCode == 0) return stripTrailingNewlines(r.stdout);
            if (r.exitCode == 44) return null;
            throw new StoreException("keychain lookup failed (exit " + r.exitCode + "): "
                    + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
        } catch (IOException e) {
            throw new StoreException("failed to run macOS security CLI", e);
        }
    }

    private static void keychainPut(String providerId, String secret) {
        try {
            ProcResult r = runProcess(List.of("security", "add-generic-password",
                    "-U", "-s", KEYCHAIN_SERVICE, "-a", providerId, "-w", secret), null);
            if (r.exitCode != 0) {
                throw new StoreException("keychain save failed (exit " + r.exitCode + "): "
                        + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
            }
        } catch (IOException e) {
            throw new StoreException("failed to run macOS security CLI", e);
        }
    }

    private static boolean keychainDelete(String providerId) {
        try {
            ProcResult r = runProcess(List.of("security", "delete-generic-password",
                    "-s", KEYCHAIN_SERVICE, "-a", providerId), null);
            if (r.exitCode == 0) return true;
            if (r.exitCode == 44) return false;
            throw new StoreException("keychain delete failed (exit " + r.exitCode + "): "
                    + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
        } catch (IOException e) {
            throw new StoreException("failed to run macOS security CLI", e);
        }
    }

    // ── Linux Secret Service 后端（secret-tool）──────────────────────────

    private static List<String> secretToolStoreCommand(String label, Map<String, String> attributes) {
        List<String> cmd = new ArrayList<>();
        cmd.add("secret-tool");
        cmd.add("store");
        cmd.add("--label=" + label);
        attributes.forEach((k, v) -> {
            cmd.add(k);
            cmd.add(v);
        });
        return cmd;
    }

    private static List<String> secretToolClearCommand(Map<String, String> attributes) {
        List<String> cmd = new ArrayList<>();
        cmd.add("secret-tool");
        cmd.add("clear");
        attributes.forEach((k, v) -> {
            cmd.add(k);
            cmd.add(v);
        });
        return cmd;
    }

    private static Map<String, String> secretAttributes(String providerId) {
        Map<String, String> attrs = new LinkedHashMap<>();
        attrs.put(SECRET_SERVICE_ATTR, SECRET_SERVICE);
        attrs.put(SECRET_ACCOUNT_ATTR, providerId);
        return attrs;
    }

    private static String secretServiceGet(String providerId) {
        try {
            List<String> cmd = new ArrayList<>();
            cmd.add("secret-tool");
            cmd.add("lookup");
            secretAttributes(providerId).forEach((k, v) -> {
                cmd.add(k);
                cmd.add(v);
            });
            ProcResult r = runProcess(cmd, null);
            if (r.exitCode == 0) return stripTrailingNewlines(r.stdout);
            if (!r.stderr.isBlank()) {
                throw new StoreException("secret-service lookup failed (exit " + r.exitCode + "): "
                        + firstLine(r.stderr));
            }
            return null;
        } catch (IOException e) {
            throw new StoreException("failed to run secret-tool", e);
        }
    }

    private static void secretServicePut(String providerId, String secret) {
        try {
            Map<String, String> attrs = secretAttributes(providerId);
            List<String> cmd = new ArrayList<>();
            cmd.add("secret-tool");
            cmd.add("store");
            cmd.add("--label=MewCode credential " + providerId);
            attrs.forEach((k, v) -> {
                cmd.add(k);
                cmd.add(v);
            });
            ProcResult r = runProcess(cmd, secret.getBytes(StandardCharsets.UTF_8));
            if (r.exitCode != 0) {
                throw new StoreException("secret-service save failed (exit " + r.exitCode + "): "
                        + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
            }
        } catch (IOException e) {
            throw new StoreException("failed to run secret-tool", e);
        }
    }

    private static void secretServiceDelete(String providerId) {
        try {
            ProcResult r = runProcess(secretToolClearCommand(secretAttributes(providerId)), null);
            if (r.exitCode != 0) {
                throw new StoreException("secret-service delete failed (exit " + r.exitCode + "): "
                        + firstLine(r.stderr.isBlank() ? r.stdout : r.stderr));
            }
        } catch (IOException e) {
            throw new StoreException("failed to run secret-tool", e);
        }
    }

    /**
     * keychain / secret-service 没有廉价可靠的“列出全部条目”接口：用 {@code ~/.mewcode/credentials.index}
     * 记录通过本类写入的 providerId，列出的结果再逐个向后端确认存在（外部新增的条目不会出现在列表中，
     * 但按 id 的 get/delete 仍直接命中后端）。
     */
    private static List<String> nativeList(Kind kind) {
        List<String> indexed = readIndex();
        List<String> present = new ArrayList<>();
        for (String id : indexed) {
            String value = kind == Kind.KEYCHAIN ? keychainGet(id) : secretServiceGet(id);
            if (value != null) present.add(id);
        }
        if (present.size() != indexed.size()) {
            try {
                writeIndex(present);
            } catch (Exception ignored) {
                // 列表自愈失败不影响本次返回
            }
        }
        Collections.sort(present);
        return present;
    }

    private static List<String> readIndex() {
        Path file = indexFile();
        if (!Files.exists(file)) return List.of();
        try {
            List<String> ids = new ArrayList<>();
            for (String line : Files.readAllLines(file, StandardCharsets.UTF_8)) {
                String id = line.trim();
                if (isValidProviderId(id)) ids.add(id);
            }
            return ids;
        } catch (IOException e) {
            return List.of();
        }
    }

    private static void writeIndex(Collection<String> ids) throws IOException {
        ensureDir();
        Set<String> sorted = new TreeSet<>(ids);
        StringBuilder sb = new StringBuilder();
        for (String id : sorted) {
            if (isValidProviderId(id)) sb.append(id).append('\n');
        }
        writeAtomically(indexFile(), sb.toString().getBytes(StandardCharsets.UTF_8));
    }

    private static void indexAdd(String providerId) {
        synchronized (IO_LOCK) {
            try {
                Set<String> ids = new TreeSet<>(readIndex());
                if (ids.add(providerId)) writeIndex(ids);
            } catch (Exception e) {
                System.err.println("[credentials] failed to update credential index: " + e.getMessage());
            }
        }
    }

    private static void indexRemove(String providerId) {
        synchronized (IO_LOCK) {
            try {
                Set<String> ids = new TreeSet<>(readIndex());
                if (ids.remove(providerId)) writeIndex(ids);
            } catch (Exception e) {
                System.err.println("[credentials] failed to update credential index: " + e.getMessage());
            }
        }
    }

    // ── 条目序列化（Properties，值为 base64）─────────────────────────────

    private static byte[] serializeEntries(Map<String, String> entries) {
        Properties props = new Properties();
        for (Map.Entry<String, String> e : new TreeMap<>(entries).entrySet()) {
            if (!isValidProviderId(e.getKey()) || e.getValue() == null || e.getValue().isEmpty()) continue;
            props.setProperty(e.getKey(), Base64.getEncoder().encodeToString(
                    e.getValue().getBytes(StandardCharsets.UTF_8)));
        }
        StringWriter writer = new StringWriter();
        try {
            props.store(writer, null);
        } catch (IOException e) {
            throw new StoreException("failed to serialize credentials", e);
        }
        return writer.toString().getBytes(StandardCharsets.UTF_8);
    }

    private static Map<String, String> parseEntries(byte[] payload) {
        Properties props = new Properties();
        try {
            props.load(new StringReader(new String(payload, StandardCharsets.UTF_8)));
        } catch (IOException | IllegalArgumentException e) {
            throw new StoreException("credential payload is corrupted", e);
        }
        Map<String, String> entries = new TreeMap<>();
        for (String id : props.stringPropertyNames()) {
            if (!isValidProviderId(id)) continue;
            String b64 = props.getProperty(id);
            if (b64 == null || b64.isEmpty()) continue;
            try {
                entries.put(id, new String(Base64.getDecoder().decode(b64), StandardCharsets.UTF_8));
            } catch (IllegalArgumentException e) {
                throw new StoreException("credential payload has invalid entry", e);
            }
        }
        return entries;
    }

    // ── 子进程执行 ──────────────────────────────────────────────────────

    private record ProcResult(int exitCode, String stdout, String stderr, boolean timedOut) {}

    private static ProcResult runProcess(List<String> command, byte[] stdin) throws IOException {
        ProcessBuilder pb = new ProcessBuilder(command);
        Process proc;
        try {
            proc = pb.start();
        } catch (IOException e) {
            throw new IOException("cannot start " + command.get(0) + ": " + e.getMessage(), e);
        }
        ByteArrayOutputStream outBuf = new ByteArrayOutputStream();
        ByteArrayOutputStream errBuf = new ByteArrayOutputStream();
        Thread outReader = new Thread(() -> drain(proc.getInputStream(), outBuf), "credential-proc-out");
        Thread errReader = new Thread(() -> drain(proc.getErrorStream(), errBuf), "credential-proc-err");
        outReader.setDaemon(true);
        errReader.setDaemon(true);
        outReader.start();
        errReader.start();
        try (OutputStream os = proc.getOutputStream()) {
            if (stdin != null && stdin.length > 0) os.write(stdin);
        } catch (IOException ignored) {
            // 进程可能已提前退出；由退出码/输出决定结果
        }
        boolean finished;
        try {
            finished = proc.waitFor(PROC_TIMEOUT_SECONDS, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            proc.destroyForcibly();
            throw new IOException("interrupted while waiting for " + command.get(0), e);
        }
        if (!finished) {
            proc.destroyForcibly();
            joinQuietly(outReader);
            joinQuietly(errReader);
            return new ProcResult(-1, outBuf.toString(StandardCharsets.UTF_8),
                    errBuf.toString(StandardCharsets.UTF_8), true);
        }
        joinQuietly(outReader);
        joinQuietly(errReader);
        return new ProcResult(proc.exitValue(), outBuf.toString(StandardCharsets.UTF_8),
                errBuf.toString(StandardCharsets.UTF_8), false);
    }

    private static void drain(InputStream in, ByteArrayOutputStream sink) {
        byte[] buf = new byte[4096];
        try {
            int n;
            while ((n = in.read(buf)) != -1) {
                synchronized (sink) {
                    sink.write(buf, 0, n);
                }
            }
        } catch (IOException ignored) {
            // 进程被终止/流关闭
        }
    }

    private static void joinQuietly(Thread t) {
        try {
            t.join(2000);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static String stripTrailingNewlines(String s) {
        if (s == null) return "";
        int end = s.length();
        while (end > 0 && (s.charAt(end - 1) == '\n' || s.charAt(end - 1) == '\r')) end--;
        return s.substring(0, end);
    }

    private static String firstLine(String s) {
        if (s == null) return "";
        String t = s.trim();
        int nl = t.indexOf('\n');
        if (nl >= 0) t = t.substring(0, nl).trim();
        if (t.length() > 200) t = t.substring(0, 200) + "...";
        return t;
    }
}
