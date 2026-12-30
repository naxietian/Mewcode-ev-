package com.mewcode.plugin;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.mewcode.config.AppConfig;
import com.mewcode.config.HookConfig;
import com.mewcode.config.McpServerConfig;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 本地插件包管理：安装（本地目录 / zip）、启用/停用、卸载与组件发现。
 *
 * <p>插件包约定：包根目录含 {@code mewcode-plugin.json}（或 {@code .mewcode-plugin/plugin.json}），
 * 可选 {@code skills/}、{@code commands/}、{@code agents/} 子目录，以及 manifest 内联的
 * {@code hooks}/{@code mcp_servers}。启用状态保存在 {@code ~/.mewcode/plugins/registry.json}。
 *
 * <p>插件是本地可执行扩展（hooks 可执行任意命令、MCP 可启动任意进程），只应安装可信来源。
 */
public final class PluginManager {

    public static final String MANIFEST_FILE = "mewcode-plugin.json";
    public static final String ALT_MANIFEST = ".mewcode-plugin/plugin.json";
    public static final String REGISTRY_FILE = "registry.json";
    public static final List<String> COMPONENT_DIRS = List.of("skills", "commands", "agents");

    /** 单个插件包（解压后）允许的最大字节数。 */
    public static final long MAX_PLUGIN_BYTES = 64L * 1024 * 1024;
    /** zip 上传允许的最大字节数。 */
    public static final long MAX_ZIP_BYTES = 32L * 1024 * 1024;
    private static final int MAX_ENTRIES = 2000;
    private static final Pattern NAME_PATTERN = Pattern.compile("^[a-z0-9][a-z0-9._-]{0,63}$");

    /**
     * 受信任插件白名单（{@code security.plugin_trust}）。null = 信任全部本机插件（默认，
     * 保持旧行为）；非 null 时只有名单内插件可安装/启用/加载组件。
     */
    private static volatile List<String> trustedPlugins;

    /** 同步受信任插件名单；传 null 表示信任全部本机插件。 */
    public static void setTrustedPlugins(List<String> trusted) {
        trustedPlugins = trusted == null ? null : List.copyOf(trusted);
    }

    /** 当前插件是否受信任；名单项支持 `*` / `**` 通配（如 `**` 表示全部）。 */
    public static boolean isTrusted(String name) {
        List<String> list = trustedPlugins;
        if (list == null) return true;
        if (name == null) return false;
        for (String pattern : list) {
            if (pattern == null) continue;
            String p = pattern.trim();
            if (p.equals(name)) return true;
            if (p.contains("*")) {
                String regex = p.replace(".", "\\.")
                        .replace("**", "\u0000")
                        .replace("*", ".*")
                        .replace("\u0000", ".*");
                if (name.matches(regex)) return true;
            }
        }
        return false;
    }

    private static final ObjectMapper MANIFEST_MAPPER = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false)
            .setPropertyNamingStrategy(PropertyNamingStrategies.SNAKE_CASE);
    private static final ObjectMapper REGISTRY_MAPPER = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);

    private PluginManager() {}

    // ── 公开记录类型 ────────────────────────────────────────────────────

    /** 插件 manifest（字段使用 snake_case：mcp_servers、on_error 等）。 */
    public static final class Manifest {
        public String name;
        public String version;
        public String description;
        public String author;
        public List<HookConfig> hooks;
        public List<McpServerConfig> mcpServers;
    }

    public record PluginInfo(
            String name,
            String version,
            String description,
            boolean enabled,
            String source,
            String installedAt,
            List<String> skills,
            List<String> commands,
            List<String> agents,
            int hooks,
            List<String> mcpServers,
            String error) {}

    public static final class PluginException extends Exception {
        private final String code;

        public PluginException(String code, String message) {
            super(message);
            this.code = code;
        }

        public String code() {
            return code;
        }
    }

    private static final class Registry {
        public List<RegistryEntry> plugins = new ArrayList<>();
    }

    public static final class RegistryEntry {
        public String name;
        public boolean enabled;
        public String source;
        public String installedAt;
        public String version;

        public RegistryEntry() {}

        public RegistryEntry(String name, boolean enabled, String source, String installedAt, String version) {
            this.name = name;
            this.enabled = enabled;
            this.source = source;
            this.installedAt = installedAt;
            this.version = version;
        }
    }

    // ── 路径 ────────────────────────────────────────────────────────────

    public static Path pluginsDir() {
        return Path.of(System.getProperty("user.home"), ".mewcode", "plugins");
    }

    public static Path pluginDir(String name) {
        return pluginsDir().resolve(name);
    }

    public static Path registryFile() {
        return pluginsDir().resolve(REGISTRY_FILE);
    }

    // ── 查询 ────────────────────────────────────────────────────────────

    public static List<PluginInfo> list() {
        Registry reg = readRegistry();
        List<PluginInfo> out = new ArrayList<>();
        for (RegistryEntry entry : reg.plugins) {
            out.add(buildInfo(entry));
        }
        return out;
    }

    /**
     * 已启用插件暴露的组件目录（skills / commands / agents）。目录不存在或 manifest 损坏的
     * 插件会被跳过，整体不抛异常，保证配置/加载器在坏插件下仍可启动。
     */
    public static List<Path> enabledComponentDirs(String component) {
        if (!COMPONENT_DIRS.contains(component)) return List.of();
        List<Path> dirs = new ArrayList<>();
        for (RegistryEntry entry : readRegistry().plugins) {
            if (!entry.enabled || !validName(entry.name) || !isTrusted(entry.name)) continue;
            Path dir = pluginDir(entry.name).resolve(component);
            if (Files.isDirectory(dir)) dirs.add(dir);
        }
        return dirs;
    }

    /**
     * 把已启用插件的 hooks / mcp_servers 合并进配置（在用户配置合并完成后、校验前调用）。
     * 优先级：用户 config > 插件。hook id 冲突或缺失时自动生成唯一 id；
     * 插件 manifest 损坏时跳过该插件，不影响整体启动。
     */
    public static void applyToConfig(AppConfig cfg) {
        if (cfg == null) return;
        Set<String> usedHookIds = new LinkedHashSet<>();
        if (cfg.getHooks() != null) {
            for (HookConfig h : cfg.getHooks()) {
                if (h != null && h.getId() != null && !h.getId().isBlank()) usedHookIds.add(h.getId());
            }
        }
        Set<String> existingMcp = new LinkedHashSet<>();
        if (cfg.getMcpServers() != null) {
            for (McpServerConfig s : cfg.getMcpServers()) {
                if (s != null && s.getName() != null) existingMcp.add(s.getName());
            }
        }
        List<HookConfig> pluginHooks = new ArrayList<>();
        List<McpServerConfig> pluginMcp = new ArrayList<>();
        for (RegistryEntry entry : readRegistry().plugins) {
            if (!entry.enabled || !validName(entry.name) || !isTrusted(entry.name)) continue;
            Path dir = pluginDir(entry.name);
            try {
                Manifest manifest = readManifest(dir);
                if (manifest == null) continue;
                if (manifest.hooks != null) {
                    int idx = 0;
                    for (HookConfig hook : manifest.hooks) {
                        if (hook == null) continue;
                        String base = "plugin." + entry.name + "." + (idx++);
                        String id = hook.getId();
                        if (id == null || id.isBlank() || usedHookIds.contains(id)) {
                            id = base;
                            int suffix = 1;
                            while (usedHookIds.contains(id)) id = base + "." + (suffix++);
                            hook.setId(id);
                        }
                        usedHookIds.add(id);
                        pluginHooks.add(hook);
                    }
                }
                if (manifest.mcpServers != null) {
                    for (McpServerConfig server : manifest.mcpServers) {
                        if (server == null || server.getName() == null || server.getName().isBlank()) continue;
                        if (existingMcp.contains(server.getName())) continue;
                        existingMcp.add(server.getName());
                        pluginMcp.add(server);
                    }
                }
            } catch (RuntimeException | PluginException e) {
                // 坏插件跳过，不阻塞启动
            }
        }
        if (!pluginHooks.isEmpty()) {
            List<HookConfig> hooks = cfg.getHooks() != null ? new ArrayList<>(cfg.getHooks()) : new ArrayList<>();
            hooks.addAll(pluginHooks);
            cfg.setHooks(hooks);
        }
        if (!pluginMcp.isEmpty()) {
            List<McpServerConfig> servers = cfg.getMcpServers() != null
                    ? new ArrayList<>(cfg.getMcpServers()) : new ArrayList<>();
            servers.addAll(pluginMcp);
            cfg.setMcpServers(servers);
        }
    }

    // ── 安装 / 启停 / 卸载 ──────────────────────────────────────────────

    public static PluginInfo installFromDir(Path sourceDir, boolean replace) throws PluginException {
        if (sourceDir == null || !Files.isDirectory(sourceDir)) {
            throw new PluginException("invalid_plugin", "插件目录不存在：" + sourceDir);
        }
        Path root = sourceDir.toAbsolutePath().normalize();
        Manifest manifest = readManifest(root);
        if (manifest == null) {
            throw new PluginException("invalid_plugin",
                    "缺少 " + MANIFEST_FILE + " 或 " + ALT_MANIFEST);
        }
        validateManifest(manifest);
        if (!isTrusted(manifest.name)) {
            throw new PluginException("plugin_untrusted",
                    "插件 " + manifest.name + " 不在 security.plugin_trust 受信任名单中");
        }
        Path target = pluginDir(manifest.name);
        Registry reg = readRegistry();
        boolean exists = Files.exists(target) || findEntry(reg, manifest.name) != null;
        if (exists && !replace) {
            throw new PluginException("plugin_exists", "插件 " + manifest.name + " 已安装（使用 replace 覆盖）");
        }
        Path base = pluginsDir();
        Path staging = base.resolve(".staging-" + UUID.randomUUID());
        Path backup = base.resolve(".old-" + UUID.randomUUID());
        try {
            Files.createDirectories(base);
            copyTree(root, staging);
            // 从暂存目录重新读取一次 manifest，确保拷贝后仍可解析
            validateManifest(readManifest(staging));
            boolean hadTarget = Files.exists(target);
            if (hadTarget) {
                Files.move(target, backup, StandardCopyOption.REPLACE_EXISTING);
            }
            try {
                Files.move(staging, target, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException moveFailure) {
                if (hadTarget && Files.exists(backup)) {
                    try { Files.move(backup, target, StandardCopyOption.REPLACE_EXISTING); } catch (IOException ignored) {}
                }
                throw moveFailure;
            }
            if (hadTarget) deleteTree(backup);
            RegistryEntry entry = new RegistryEntry(
                    manifest.name,
                    true,
                    "local",
                    Instant.now().toString(),
                    manifest.version);
            reg.plugins.removeIf(p -> manifest.name.equals(p.name));
            reg.plugins.add(entry);
            writeRegistry(reg);
            return buildInfo(entry);
        } catch (PluginException e) {
            throw e;
        } catch (IOException e) {
            throw new PluginException("plugin_io_error", "安装插件失败：" + e.getMessage());
        } finally {
            deleteQuietly(staging);
            deleteQuietly(backup);
        }
    }

    public static PluginInfo installFromZip(byte[] zipBytes, boolean replace) throws PluginException {
        if (zipBytes == null || zipBytes.length == 0) {
            throw new PluginException("invalid_plugin", "插件 zip 为空");
        }
        if (zipBytes.length > MAX_ZIP_BYTES) {
            throw new PluginException("plugin_too_large", "插件 zip 超过 32 MiB 上限");
        }
        Path base = pluginsDir();
        Path tmp = base.resolve(".extract-" + UUID.randomUUID());
        try {
            Files.createDirectories(base);
            extractZip(zipBytes, tmp);
            Path root = locateRoot(tmp);
            return installFromDir(root, replace);
        } catch (PluginException e) {
            throw e;
        } catch (IOException e) {
            throw new PluginException("plugin_io_error", "解压插件失败：" + e.getMessage());
        } finally {
            deleteQuietly(tmp);
        }
    }

    public static PluginInfo setEnabled(String name, boolean enabled) throws PluginException {
        if (!validName(name)) throw new PluginException("invalid_request", "非法插件名");
        Registry reg = readRegistry();
        RegistryEntry entry = findEntry(reg, name);
        if (entry == null) {
            throw new PluginException("plugin_not_found", "插件未安装：" + name);
        }
        if (enabled && !isTrusted(name)) {
            throw new PluginException("plugin_untrusted",
                    "插件 " + name + " 不在 security.plugin_trust 受信任名单中，无法启用");
        }
        entry.enabled = enabled;
        writeRegistry(reg);
        return buildInfo(entry);
    }

    public static void uninstall(String name) throws PluginException {
        if (!validName(name)) throw new PluginException("invalid_request", "非法插件名");
        Registry reg = readRegistry();
        RegistryEntry entry = findEntry(reg, name);
        if (entry == null) {
            throw new PluginException("plugin_not_found", "插件未安装：" + name);
        }
        Path dir = pluginDir(name);
        try {
            deleteTree(dir);
            reg.plugins.removeIf(p -> name.equals(p.name));
            writeRegistry(reg);
        } catch (IOException e) {
            throw new PluginException("plugin_io_error", "卸载插件失败：" + e.getMessage());
        }
    }

    // ── 内部：manifest 与组件 ───────────────────────────────────────────

    static Manifest readManifest(Path root) throws PluginException {
        Path manifestPath = findManifest(root);
        if (manifestPath == null) return null;
        try {
            Manifest manifest = MANIFEST_MAPPER.readValue(manifestPath.toFile(), Manifest.class);
            if (manifest == null) {
                throw new PluginException("invalid_plugin", "插件 manifest 为空");
            }
            return manifest;
        } catch (PluginException e) {
            throw e;
        } catch (IOException e) {
            throw new PluginException("invalid_plugin", "插件 manifest 解析失败：" + e.getMessage());
        }
    }

    static Path findManifest(Path root) {
        if (root == null || !Files.isDirectory(root)) return null;
        Path primary = root.resolve(MANIFEST_FILE);
        if (Files.isRegularFile(primary)) return primary;
        Path alt = root.resolve(".mewcode-plugin").resolve("plugin.json");
        if (Files.isRegularFile(alt)) return alt;
        return null;
    }

    private static void validateManifest(Manifest manifest) throws PluginException {
        if (manifest == null) throw new PluginException("invalid_plugin", "插件 manifest 为空");
        if (manifest.name == null || !NAME_PATTERN.matcher(manifest.name).matches()) {
            throw new PluginException("invalid_plugin",
                    "manifest.name 必须为小写字母/数字/._-，长度 1-64：" + manifest.name);
        }
        if (manifest.version == null || manifest.version.isBlank()) {
            throw new PluginException("invalid_plugin", "manifest.version 不能为空");
        }
        if (manifest.description == null) manifest.description = "";
        if (manifest.hooks != null) {
            int i = 0;
            for (HookConfig hook : manifest.hooks) {
                if (hook == null) throw new PluginException("invalid_plugin", "hooks[" + i + "] 为空");
                if (hook.getEvent() == null || hook.getEvent().isBlank()) {
                    throw new PluginException("invalid_plugin", "hooks[" + i + "].event 不能为空");
                }
                if (hook.getType() == null || hook.getType().isBlank()) {
                    throw new PluginException("invalid_plugin", "hooks[" + i + "].type 不能为空");
                }
                i++;
            }
        }
        if (manifest.mcpServers != null) {
            int i = 0;
            for (McpServerConfig server : manifest.mcpServers) {
                if (server == null || server.getName() == null || server.getName().isBlank()) {
                    throw new PluginException("invalid_plugin", "mcp_servers[" + i + "].name 不能为空");
                }
                boolean hasCommand = server.getCommand() != null && !server.getCommand().isBlank();
                boolean hasUrl = server.getUrl() != null && !server.getUrl().isBlank();
                if (!hasCommand && !hasUrl) {
                    throw new PluginException("invalid_plugin",
                            "mcp_servers[" + i + "] 需要 command 或 url");
                }
                i++;
            }
        }
    }

    private static PluginInfo buildInfo(RegistryEntry entry) {
        Path dir = pluginDir(entry.name);
        if (!isTrusted(entry.name)) {
            return new PluginInfo(entry.name, entry.version, "", entry.enabled,
                    entry.source, entry.installedAt, List.of(), List.of(), List.of(), 0, List.of(),
                    "插件未被 security.plugin_trust 信任");
        }
        try {
            Manifest manifest = readManifest(dir);
            if (manifest == null) {
                return new PluginInfo(entry.name, entry.version, "", entry.enabled,
                        entry.source, entry.installedAt, List.of(), List.of(), List.of(), 0, List.of(),
                        "插件目录缺少 manifest");
            }
            validateManifest(manifest);
            List<String> skills = listSkills(dir.resolve("skills"));
            List<String> commands = listCommands(dir.resolve("commands"));
            List<String> agents = listAgents(dir.resolve("agents"));
            List<String> mcp = new ArrayList<>();
            if (manifest.mcpServers != null) {
                for (McpServerConfig s : manifest.mcpServers) {
                    if (s != null && s.getName() != null) mcp.add(s.getName());
                }
            }
            int hookCount = manifest.hooks != null ? manifest.hooks.size() : 0;
            return new PluginInfo(
                    manifest.name,
                    manifest.version,
                    manifest.description != null ? manifest.description : "",
                    entry.enabled,
                    entry.source,
                    entry.installedAt,
                    skills,
                    commands,
                    agents,
                    hookCount,
                    mcp,
                    null);
        } catch (PluginException | RuntimeException e) {
            return new PluginInfo(entry.name, entry.version, "", entry.enabled,
                    entry.source, entry.installedAt, List.of(), List.of(), List.of(), 0, List.of(),
                    e.getMessage());
        }
    }

    private static List<String> listSkills(Path skillsDir) {
        List<String> out = new ArrayList<>();
        if (!Files.isDirectory(skillsDir)) return out;
        try (Stream<Path> stream = Files.list(skillsDir)) {
            stream.filter(Files::isDirectory)
                    .filter(p -> Files.isRegularFile(p.resolve("SKILL.md")))
                    .map(p -> p.getFileName().toString())
                    .sorted(Comparator.naturalOrder())
                    .forEach(out::add);
        } catch (IOException ignored) {
        }
        return out;
    }

    private static List<String> listCommands(Path commandsDir) {
        List<String> out = new ArrayList<>();
        if (!Files.isDirectory(commandsDir)) return out;
        try (Stream<Path> stream = Files.walk(commandsDir)) {
            stream.filter(Files::isRegularFile)
                    .filter(p -> p.getFileName().toString().endsWith(".md"))
                    .map(p -> commandsDir.relativize(p).toString().replace('\\', '/'))
                    .map(s -> s.substring(0, s.length() - 3))
                    .map(s -> s.replace('/', ':'))
                    .sorted(Comparator.naturalOrder())
                    .forEach(out::add);
        } catch (IOException ignored) {
        }
        return out;
    }

    private static List<String> listAgents(Path agentsDir) {
        List<String> out = new ArrayList<>();
        if (!Files.isDirectory(agentsDir)) return out;
        try (Stream<Path> stream = Files.list(agentsDir)) {
            stream.filter(Files::isRegularFile)
                    .filter(p -> p.getFileName().toString().endsWith(".md"))
                    .map(p -> p.getFileName().toString())
                    .map(s -> s.substring(0, s.length() - 3))
                    .sorted(Comparator.naturalOrder())
                    .forEach(out::add);
        } catch (IOException ignored) {
        }
        return out;
    }

    // ── 内部：registry ─────────────────────────────────────────────────

    private static Registry readRegistry() {
        Path file = registryFile();
        if (!Files.isRegularFile(file)) return new Registry();
        try {
            Registry reg = REGISTRY_MAPPER.readValue(file.toFile(), Registry.class);
            if (reg == null) return new Registry();
            if (reg.plugins == null) reg.plugins = new ArrayList<>();
            return reg;
        } catch (IOException | RuntimeException e) {
            return new Registry();
        }
    }

    private static void writeRegistry(Registry reg) throws PluginException {
        try {
            Files.createDirectories(pluginsDir());
            Path tmp = registryFile().resolveSibling(REGISTRY_FILE + ".tmp-" + UUID.randomUUID());
            REGISTRY_MAPPER.writerWithDefaultPrettyPrinter().writeValue(tmp.toFile(), reg);
            try {
                Files.move(tmp, registryFile(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException atomicFailure) {
                Files.move(tmp, registryFile(), StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            throw new PluginException("plugin_io_error", "写入插件注册表失败：" + e.getMessage());
        }
    }

    private static RegistryEntry findEntry(Registry reg, String name) {
        for (RegistryEntry entry : reg.plugins) {
            if (name.equals(entry.name)) return entry;
        }
        return null;
    }

    // ── 内部：文件拷贝与 zip ────────────────────────────────────────────

    private static void copyTree(Path source, Path target) throws IOException, PluginException {
        long[] total = {0};
        int[] count = {0};
        try (Stream<Path> walk = Files.walk(source)) {
            for (Path p : (Iterable<Path>) walk::iterator) {
                if (p.equals(source)) continue;
                Path rel = source.relativize(p);
                if (rel.getNameCount() > 0 && rel.getName(0).toString().equals(".git")) continue;
                if (Files.isSymbolicLink(p)) {
                    throw new PluginException("invalid_plugin", "插件包不允许符号链接：" + rel);
                }
                Path dest = target.resolve(rel.toString());
                if (Files.isDirectory(p)) {
                    Files.createDirectories(dest);
                    continue;
                }
                if (!Files.isRegularFile(p)) continue;
                if (++count[0] > MAX_ENTRIES) {
                    throw new PluginException("invalid_plugin", "插件包文件数超过 " + MAX_ENTRIES + " 上限");
                }
                long size = Files.size(p);
                total[0] += size;
                if (total[0] > MAX_PLUGIN_BYTES) {
                    throw new PluginException("plugin_too_large", "插件包超过 64 MiB 上限");
                }
                Files.createDirectories(dest.getParent());
                Files.copy(p, dest, StandardCopyOption.REPLACE_EXISTING);
            }
        }
    }

    private static void extractZip(byte[] zipBytes, Path target) throws IOException, PluginException {
        Files.createDirectories(target);
        long total = 0;
        int count = 0;
        try (ZipInputStream zis = new ZipInputStream(new ByteArrayInputStream(zipBytes))) {
            ZipEntry entry;
            byte[] buf = new byte[16 * 1024];
            while ((entry = zis.getNextEntry()) != null) {
                if (++count > MAX_ENTRIES) {
                    throw new PluginException("invalid_plugin", "插件 zip 条目数超过 " + MAX_ENTRIES + " 上限");
                }
                String rawName = entry.getName();
                if (rawName == null || rawName.isEmpty()) continue;
                String name = rawName.replace('\\', '/');
                if (name.startsWith("/") || name.matches("^[A-Za-z]:.*") || name.contains("\0")) {
                    throw new PluginException("invalid_plugin", "插件 zip 含非法路径：" + rawName);
                }
                Path out = target.resolve(name).normalize();
                if (!out.startsWith(target)) {
                    throw new PluginException("invalid_plugin", "插件 zip 含路径穿越：" + rawName);
                }
                if (entry.isDirectory()) {
                    Files.createDirectories(out);
                    continue;
                }
                Files.createDirectories(out.getParent());
                try (OutputStream os = Files.newOutputStream(out)) {
                    int n;
                    while ((n = zis.read(buf)) > 0) {
                        total += n;
                        if (total > MAX_PLUGIN_BYTES) {
                            throw new PluginException("plugin_too_large", "插件解压后超过 64 MiB 上限");
                        }
                        os.write(buf, 0, n);
                    }
                }
            }
        }
    }

    private static Path locateRoot(Path extracted) throws PluginException, IOException {
        if (findManifest(extracted) != null) return extracted;
        List<Path> dirs = new ArrayList<>();
        try (Stream<Path> stream = Files.list(extracted)) {
            stream.filter(Files::isDirectory)
                    .filter(p -> !p.getFileName().toString().startsWith("__MACOSX"))
                    .forEach(dirs::add);
        }
        if (dirs.size() == 1 && findManifest(dirs.get(0)) != null) {
            return dirs.get(0);
        }
        throw new PluginException("invalid_plugin",
                "插件包根目录缺少 " + MANIFEST_FILE + "（或包内需有单一顶层目录）");
    }

    private static boolean validName(String name) {
        return name != null && NAME_PATTERN.matcher(name).matches();
    }

    private static void deleteTree(Path dir) throws IOException {
        if (dir == null || !Files.exists(dir)) return;
        try (Stream<Path> walk = Files.walk(dir)) {
            List<Path> paths = walk.sorted(Comparator.reverseOrder()).toList();
            for (Path p : paths) {
                Files.deleteIfExists(p);
            }
        }
    }

    private static void deleteQuietly(Path dir) {
        try {
            deleteTree(dir);
        } catch (IOException ignored) {
        }
    }
}
