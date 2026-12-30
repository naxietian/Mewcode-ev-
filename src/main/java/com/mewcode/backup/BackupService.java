package com.mewcode.backup;

import javax.crypto.Cipher;
import javax.crypto.CipherInputStream;
import javax.crypto.CipherOutputStream;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

/**
 * 备份导出 / 导入。
 *
 * <p>导出物是一个 zip：{@code mewcode-backup.json}（清单）+ 用户配置 {@code config.yaml} +
 * 工作区 {@code .mewcode/} 下的数据目录（sessions、attachments、skills、commands、agents、memory）。
 * “仅设置”模式只包含 config.yaml。导入支持 replace（覆盖，先清空数据目录再写入）与
 * merge（合并，缺什么补什么、不覆盖已有文件，且不改 config.yaml）。
 *
 * <p>导入时严格校验条目名，拒绝绝对路径、{@code ..}、反斜杠与不在白名单内的路径，防止
 * zip-slip；非白名单条目直接拒绝整包。当前会话文件被占用等 IO 错误会以消息形式返回失败。
 */
public final class BackupService {

    public static final String FORMAT = "mewcode-backup";
    public static final int VERSION = 1;
    public static final String MANIFEST_NAME = "mewcode-backup.json";
    public static final String CONFIG_ENTRY = "config.yaml";
    public static final String WORKSPACE_PREFIX = "workspace/";

    /** 工作区数据目录白名单（相对 workDir/.mewcode）。 */
    public static final List<String> DATA_DIRS = List.of(
            "sessions", "attachments", "skills", "commands", "agents", "memory");

    // ── 备份加密（v0.4.0）：PBKDF2-HMAC-SHA256 + AES-256-GCM ─────────────
    /** 加密容器 magic（8 字节 ASCII）：用于自动识别加密备份，避免误当普通 zip。 */
    public static final byte[] ENCRYPTED_MAGIC = "MEWENC01".getBytes(StandardCharsets.US_ASCII);
    public static final int SALT_LEN = 16;
    public static final int NONCE_LEN = 12;
    public static final int GCM_TAG_BITS = 128;
    public static final int PBKDF2_ITERATIONS = 210_000;
    public static final int PASSWORD_MIN_LENGTH = 8;
    public static final int PASSWORD_MAX_LENGTH = 128;
    public static final String ENCRYPTED_EXTENSION = ".mewbackup";

    public record ExportResult(Path file, String filename, int fileCount, boolean settingsOnly,
                               boolean encrypted) {
        /** 兼容 v0.3.x 的四参构造（普通 zip 导出）。 */
        public ExportResult(Path file, String filename, int fileCount, boolean settingsOnly) {
            this(file, filename, fileCount, settingsOnly, false);
        }
    }

    public record ImportResult(int imported, int skipped, boolean settingsImported, boolean replaced) {}

    /** 备份密码缺失/错误/密文损坏（HTTP 映射为 400 invalid_password）。 */
    public static class InvalidPasswordException extends IOException {
        public InvalidPasswordException(String message) {
            super(message);
        }
    }

    /** 校验密码长度（非空时 8..128 字符）；不合法抛 IllegalArgumentException。 */
    public static void validatePassword(String password) {
        if (password == null) {
            return;
        }
        if (password.length() < PASSWORD_MIN_LENGTH || password.length() > PASSWORD_MAX_LENGTH) {
            throw new IllegalArgumentException(
                    "备份密码长度必须为 " + PASSWORD_MIN_LENGTH + ".." + PASSWORD_MAX_LENGTH + " 个字符");
        }
    }

    private BackupService() {}

    public static String timestamp() {
        return DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")
                .withZone(ZoneOffset.UTC).format(Instant.now());
    }

    /**
     * 导出备份到 {@code out}。
     *
     * @param workDir      工作区根目录（其下 .mewcode 为项目数据）
     * @param homeDir      用户 home（其下 .mewcode/config.yaml 为用户配置）
     * @param settingsOnly 仅导出设置（config.yaml）
     */
    public static ExportResult exportTo(Path out, Path workDir, Path homeDir, boolean settingsOnly)
            throws IOException {
        return exportTo(out, workDir, homeDir, settingsOnly, null);
    }

    /**
     * 导出备份到 {@code out}；{@code password} 非空（8..128 字符）时生成 AES-256-GCM 加密容器
     * {@code .mewbackup}（明文为普通备份 zip）。
     *
     * @param password 可选加密密码；null/空串表示不加密（普通 zip）
     */
    public static ExportResult exportTo(Path out, Path workDir, Path homeDir, boolean settingsOnly,
                                        String password) throws IOException {
        return exportTo(out, workDir, homeDir, settingsOnly, password, true);
    }

    /**
     * 导出备份到 {@code out}；{@code includeConfig=false} 时完整备份不包含 {@code config.yaml}
     * （仅设置模式仍只导出配置）。
     */
    public static ExportResult exportTo(Path out, Path workDir, Path homeDir, boolean settingsOnly,
                                        String password, boolean includeConfig) throws IOException {
        validatePassword(password);
        String ts = timestamp();
        Path parent = out.toAbsolutePath().getParent();
        if (parent != null) Files.createDirectories(parent);
        Path tmpZip = out.resolveSibling(out.getFileName() + ".plain.tmp");
        int count;
        try {
            count = writePlainZip(tmpZip, workDir, homeDir, settingsOnly, includeConfig);
            if (password == null) {
                Files.move(tmpZip, out, StandardCopyOption.REPLACE_EXISTING);
            } else {
                Path tmpEnc = out.resolveSibling(out.getFileName() + ".enc.tmp");
                try {
                    encryptFile(tmpZip, tmpEnc, password);
                    Files.move(tmpEnc, out, StandardCopyOption.REPLACE_EXISTING);
                } catch (IOException e) {
                    Files.deleteIfExists(tmpEnc);
                    throw e;
                } finally {
                    Files.deleteIfExists(tmpZip);
                }
            }
        } catch (IOException e) {
            Files.deleteIfExists(tmpZip);
            throw e;
        }
        boolean encrypted = password != null;
        String base = "mewcode-backup-" + ts + (settingsOnly ? "-settings" : "");
        String filename = encrypted ? base + "-encrypted" + ENCRYPTED_EXTENSION : base + ".zip";
        return new ExportResult(out, filename, count, settingsOnly, encrypted);
    }

    /** 写出明文备份 zip，返回包含的文件数。 */
    private static int writePlainZip(Path out, Path workDir, Path homeDir, boolean settingsOnly,
                                     boolean includeConfig) throws IOException {
        Path wsData = workDir.resolve(".mewcode");
        Path configFile = homeDir.resolve(".mewcode").resolve("config.yaml");
        // 也兼容 config.yml
        if (!Files.isRegularFile(configFile)) {
            Path yml = homeDir.resolve(".mewcode").resolve("config.yml");
            if (Files.isRegularFile(yml)) configFile = yml;
        }

        List<Path> files = new ArrayList<>();
        boolean withConfig = settingsOnly || includeConfig;
        if (withConfig && Files.isRegularFile(configFile)) files.add(configFile);
        if (!settingsOnly && Files.isDirectory(wsData)) {
            for (String dir : DATA_DIRS) {
                Path d = wsData.resolve(dir);
                if (!Files.isDirectory(d)) continue;
                try (Stream<Path> walk = Files.walk(d)) {
                    walk.filter(Files::isRegularFile)
                            .filter(p -> !p.getFileName().toString().endsWith(".tmp"))
                            .sorted()
                            .forEach(files::add);
                }
            }
        }

        Map<String, Object> manifest = new LinkedHashMap<>();
        manifest.put("format", FORMAT);
        manifest.put("version", VERSION);
        manifest.put("exportedAt", Instant.now().toString());
        manifest.put("settingsOnly", settingsOnly);
        manifest.put("includeConfig", withConfig);
        manifest.put("fileCount", files.size());

        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(out))) {
            putBytes(zos, MANIFEST_NAME, toJson(manifest).getBytes(StandardCharsets.UTF_8));
            for (Path f : files) {
                String name;
                if (f.equals(configFile)) {
                    name = CONFIG_ENTRY;
                } else {
                    String rel = wsData.relativize(f).toString().replace('\\', '/');
                    name = WORKSPACE_PREFIX + rel;
                }
                zos.putNextEntry(new ZipEntry(name));
                Files.copy(f, zos);
                zos.closeEntry();
            }
        } catch (IOException e) {
            Files.deleteIfExists(out);
            throw e;
        }
        return files.size();
    }

    /**
     * 从 zip 导入。
     *
     * @param replace true=覆盖（先清空数据目录并覆盖 config.yaml）；false=合并（不覆盖已有文件、不改 config）
     */
    public static ImportResult importFrom(Path zip, Path workDir, Path homeDir,
                                           boolean settingsOnly, boolean replace) throws IOException {
        return importFrom(zip, workDir, homeDir, settingsOnly, replace, null);
    }

    /**
     * 从 zip 或加密容器导入；自动按 magic 识别加密容器，加密备份需要正确密码。
     *
     * @throws InvalidPasswordException 加密备份缺密码/密码错误/密文损坏
     */
    public static ImportResult importFrom(Path zip, Path workDir, Path homeDir,
                                           boolean settingsOnly, boolean replace, String password)
            throws IOException {
        validatePassword(password);
        if (isEncryptedFile(zip)) {
            if (password == null) {
                throw new InvalidPasswordException("备份已加密，请输入备份密码");
            }
            Path tmp = Files.createTempFile("mewcode-backup-dec-", ".zip");
            try {
                decryptFile(zip, tmp, password);
                return importFromZip(tmp, workDir, homeDir, settingsOnly, replace);
            } finally {
                Files.deleteIfExists(tmp);
            }
        }
        return importFromZip(zip, workDir, homeDir, settingsOnly, replace);
    }

    private static ImportResult importFromZip(Path zip, Path workDir, Path homeDir,
                                              boolean settingsOnly, boolean replace) throws IOException {
        Path wsData = workDir.resolve(".mewcode");
        Path configFile = homeDir.resolve(".mewcode").resolve("config.yaml");

        // 第一遍：校验整包，收集条目；任一条目非法则不改动磁盘。
        List<ZipEntry> entries = new ArrayList<>();
        boolean hasConfig = false;
        String manifestPresent = null;
        try (ZipFile zf = new ZipFile(zip.toFile())) {
            var en = zf.entries();
            while (en.hasMoreElements()) {
                ZipEntry e = en.nextElement();
                if (e.isDirectory()) continue;
                String name = e.getName();
                if (name.equals(MANIFEST_NAME)) {
                    manifestPresent = new String(zf.getInputStream(e).readAllBytes(), StandardCharsets.UTF_8);
                    continue;
                }
                if (!safeEntryName(name)) {
                    throw new IOException("备份包包含非法路径: " + name);
                }
                if (name.equals(CONFIG_ENTRY)) {
                    hasConfig = true;
                } else if (name.startsWith(WORKSPACE_PREFIX)) {
                    if (settingsOnly) {
                        throw new IOException("仅设置备份不应包含工作区数据: " + name);
                    }
                    String rel = name.substring(WORKSPACE_PREFIX.length());
                    if (!allowedDataPath(rel)) {
                        throw new IOException("备份包包含不支持的数据路径: " + name);
                    }
                } else {
                    throw new IOException("备份包包含未知文件: " + name);
                }
                entries.add(e);
            }
            if (manifestPresent == null) throw new IOException("备份包缺少清单 " + MANIFEST_NAME);
            validateManifest(manifestPresent);

            if (replace) {
                // 清理数据目录（只清白名单目录，不碰 workDir 其它文件）
                for (String dir : DATA_DIRS) {
                    deleteRecursively(wsData.resolve(dir));
                }
                if (hasConfig) {
                    if (Files.exists(configFile)) Files.delete(configFile);
                    if (Files.exists(homeDir.resolve(".mewcode").resolve("config.yml"))) {
                        Files.delete(homeDir.resolve(".mewcode").resolve("config.yml"));
                    }
                }
            }

            int imported = 0;
            int skipped = 0;
            boolean settingsImported = false;
            try (ZipFile zf2 = new ZipFile(zip.toFile())) {
                for (ZipEntry e : entries) {
                    Path target;
                    if (e.getName().equals(CONFIG_ENTRY)) {
                        if (!replace) { skipped++; continue; }
                        target = configFile;
                        settingsImported = true;
                    } else {
                        String rel = e.getName().substring(WORKSPACE_PREFIX.length());
                        target = wsData.resolve(rel).normalize();
                        if (!target.startsWith(wsData.normalize())) {
                            throw new IOException("备份包包含非法路径: " + e.getName());
                        }
                        if (!replace && Files.exists(target)) { skipped++; continue; }
                    }
                    Files.createDirectories(target.getParent());
                    Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
                    try (InputStream in = zf2.getInputStream(e); OutputStream os = Files.newOutputStream(tmp)) {
                        in.transferTo(os);
                    }
                    Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
                    imported++;
                }
            }
            return new ImportResult(imported, skipped, settingsImported, replace);
        }
    }

    static boolean safeEntryName(String name) {
        if (name == null || name.isEmpty()) return false;
        if (name.startsWith("/") || name.startsWith("\\")) return false;
        if (name.contains("\\") || name.contains("..")) return false;
        if (name.contains(":")) return false; // 盘符/ADS 防护
        return true;
    }

    static boolean allowedDataPath(String rel) {
        if (rel.isEmpty() || rel.contains("..") || rel.startsWith("/")) return false;
        String top = rel.contains("/") ? rel.substring(0, rel.indexOf('/')) : rel;
        return DATA_DIRS.contains(top);
    }

    static void validateManifest(String json) throws IOException {
        if (!json.contains("\"format\"") || !json.contains("\"" + FORMAT + "\"")) {
            throw new IOException("备份清单格式不正确（format 不是 " + FORMAT + "）");
        }
        if (!json.contains("\"version\"")) {
            throw new IOException("备份清单缺少 version");
        }
        // 提取 version 数字；只支持 1（未来版本需显式升级导入器）
        int idx = json.indexOf("\"version\"");
        int colon = json.indexOf(':', idx);
        int end = colon + 1;
        while (end < json.length() && (json.charAt(end) == ' ' || json.charAt(end) == '\t')) end++;
        int start = end;
        while (end < json.length() && Character.isDigit(json.charAt(end))) end++;
        if (start == end) throw new IOException("备份清单 version 非法");
        int version = Integer.parseInt(json.substring(start, end));
        if (version != VERSION) {
            throw new IOException("不支持的备份版本: " + version + "（当前支持 " + VERSION + "）");
        }
    }

    private static void deleteRecursively(Path dir) throws IOException {
        if (!Files.exists(dir)) return;
        try (Stream<Path> walk = Files.walk(dir)) {
            List<Path> paths = walk.sorted((a, b) -> b.getNameCount() - a.getNameCount()).toList();
            for (Path p : paths) Files.deleteIfExists(p);
        }
    }

    private static void putBytes(ZipOutputStream zos, String name, byte[] data) throws IOException {
        zos.putNextEntry(new ZipEntry(name));
        zos.write(data);
        zos.closeEntry();
    }

    /** 极简 JSON 序列化（清单字段都是字符串/布尔/数字，不引外部库）。 */
    static String toJson(Map<String, Object> map) {
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, Object> e : new TreeMap<>(map).entrySet()) {
            if (!first) sb.append(',');
            first = false;
            sb.append('"').append(escape(e.getKey())).append("\":");
            Object v = e.getValue();
            if (v instanceof Boolean || v instanceof Number) {
                sb.append(v);
            } else {
                sb.append('"').append(escape(String.valueOf(v))).append('"');
            }
        }
        return sb.append('}').toString();
    }

    // ── 加密容器读写（v0.4.0）───────────────────────────────────────────

    /** 文件是否以加密容器 magic 开头（不存在/太短/IO 失败按非加密处理，交给 zip 导入报错）。 */
    public static boolean isEncryptedFile(Path file) {
        try (InputStream in = Files.newInputStream(file)) {
            byte[] head = in.readNBytes(ENCRYPTED_MAGIC.length);
            if (head.length != ENCRYPTED_MAGIC.length) {
                return false;
            }
            for (int i = 0; i < ENCRYPTED_MAGIC.length; i++) {
                if (head[i] != ENCRYPTED_MAGIC[i]) {
                    return false;
                }
            }
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** 加密明文文件 → {@code out}：magic(8) | salt(16) | nonce(12) | AES-256-GCM 密文+tag。 */
    static void encryptFile(Path plain, Path out, String password) throws IOException {
        try {
            byte[] salt = new byte[SALT_LEN];
            byte[] nonce = new byte[NONCE_LEN];
            SecureRandom random = new SecureRandom();
            random.nextBytes(salt);
            random.nextBytes(nonce);
            byte[] key = deriveKey(password, salt);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"),
                    new GCMParameterSpec(GCM_TAG_BITS, nonce));
            try (OutputStream raw = Files.newOutputStream(out)) {
                raw.write(ENCRYPTED_MAGIC);
                raw.write(salt);
                raw.write(nonce);
                try (InputStream in = Files.newInputStream(plain);
                     CipherOutputStream cos = new CipherOutputStream(raw, cipher)) {
                    in.transferTo(cos);
                }
            }
        } catch (GeneralSecurityException e) {
            throw new IOException("备份加密失败: " + e.getMessage(), e);
        }
    }

    /** 解密加密容器 → 明文 zip 文件；密码错误/密文损坏抛 {@link InvalidPasswordException}。 */
    static void decryptFile(Path enc, Path out, String password) throws IOException {
        try {
            long size = Files.size(enc);
            if (size < ENCRYPTED_MAGIC.length + SALT_LEN + NONCE_LEN + 16) {
                throw new InvalidPasswordException("备份密码错误或文件已损坏");
            }
            try (InputStream in = Files.newInputStream(enc)) {
                byte[] magic = in.readNBytes(ENCRYPTED_MAGIC.length);
                byte[] salt = in.readNBytes(SALT_LEN);
                byte[] nonce = in.readNBytes(NONCE_LEN);
                if (magic.length != ENCRYPTED_MAGIC.length || salt.length != SALT_LEN
                        || nonce.length != NONCE_LEN) {
                    throw new InvalidPasswordException("备份密码错误或文件已损坏");
                }
                byte[] key = deriveKey(password, salt);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"),
                        new GCMParameterSpec(GCM_TAG_BITS, nonce));
                try (CipherInputStream cis = new CipherInputStream(in, cipher);
                     OutputStream os = Files.newOutputStream(out)) {
                    cis.transferTo(os);
                }
            }
        } catch (InvalidPasswordException e) {
            throw e;
        } catch (GeneralSecurityException e) {
            throw new InvalidPasswordException("备份密码错误或文件已损坏");
        } catch (IOException e) {
            // CipherInputStream 在 GCM 校验失败时可能抛 IOException 包装，也可能静默截断；
            // 调用方随后用 ZipFile 打开会因 ZIP 损坏失败，这里统一转成密码错误提示。
            throw new InvalidPasswordException("备份密码错误或文件已损坏");
        }
    }

    private static byte[] deriveKey(String password, byte[] salt) throws GeneralSecurityException {
        PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), salt, PBKDF2_ITERATIONS, 256);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
        } finally {
            spec.clearPassword();
        }
    }

    private static String escape(String s) {
        StringBuilder sb = new StringBuilder();
        for (char c : s.toCharArray()) {
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> sb.append(c);
            }
        }
        return sb.toString();
    }
}
