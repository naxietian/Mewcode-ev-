package com.mewcode.session;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.todo.TodoStore;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.file.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.stream.Stream;

public class SessionManager {

    /**
     * TYPE_COMPACT_BOUNDARY marks a session record as a compaction boundary
     * rather than a plain conversation message. A boundary record's content
     * holds a JSON blob (see {@link CompactBoundary}) carrying the summary text
     * plus the recent tail (keep) preserved verbatim at compaction time. Plain
     * messages leave {@code type} null/empty, so old sessions and normal turns
     * are unaffected (append-only, backward-compatible).
     */
    public static final String TYPE_COMPACT_BOUNDARY = "compact_boundary";

    /**
     * A session record. {@code type} distinguishes record kinds: empty/null (the
     * default) means a plain conversation message; {@link #TYPE_COMPACT_BOUNDARY}
     * means {@code content} is a {@link CompactBoundary} JSON blob written by
     * {@link #saveCompactBoundary}.
     * <p>
     * {@code toolUses} / {@code toolResults} 保存这条消息携带的工具块，存的是与
     * 协议无关的内部表示而不是某一家厂商的线格式，因此恢复会话时即使换了 provider
     * 也能还原。两者为空时不写进 JSON，不含这些字段的旧会话文件依然能正常读出。
     */
    public record SessionMessage(String role, String type, String content, long timestamp,
                                 List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                                 PermissionRecord permission, AskUserRecord askUser) {
        public SessionMessage {
            toolUses = toolUses == null ? List.of() : toolUses;
            toolResults = toolResults == null ? List.of() : toolResults;
        }

        /** 普通消息构造器（无工具块与互动记录）。 */
        public SessionMessage(String role, String type, String content, long timestamp,
                              List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults) {
            this(role, type, content, timestamp, toolUses, toolResults, null, null);
        }

        /** Convenience constructor for plain (non-boundary) messages. */
        public SessionMessage(String role, String content, long timestamp) {
            this(role, null, content, timestamp, List.of(), List.of(), null, null);
        }

        /** Convenience constructor with type but no tool blocks. */
        public SessionMessage(String role, String type, String content, long timestamp) {
            this(role, type, content, timestamp, List.of(), List.of(), null, null);
        }

        public boolean isCompactBoundary() {
            return TYPE_COMPACT_BOUNDARY.equals(type);
        }

        /** 审批/追问等互动记录（role=system 的合成记录，不属于对话消息）。 */
        public boolean isInteraction() {
            return permission != null || askUser != null;
        }

        public boolean isPermission() {
            return permission != null;
        }

        public boolean isAskUser() {
            return askUser != null;
        }
    }

    /**
     * 一次审批结算记录，落在主日志的 {@code permission} 字段里。
     * {@code response} 为 allow / allowAlways / deny；{@code feedback} 仅拒绝时可能非空。
     */
    public record PermissionRecord(String id, String toolName, String description,
                                   String patternPreview, String response, String feedback) {
        public PermissionRecord {
            id = id == null ? "" : id;
            toolName = toolName == null ? "" : toolName;
            description = description == null ? "" : description;
            patternPreview = patternPreview == null ? "" : patternPreview;
            response = response == null ? "" : response;
            feedback = feedback == null ? "" : feedback;
        }
    }

    /** 追问里的单个问题（落盘与广播 questions 同构）。 */
    public record QuestionRecord(String question, String header, List<String> options,
                                 boolean multiSelect) {
        public QuestionRecord {
            question = question == null ? "" : question;
            header = header == null ? "" : header;
            options = options == null ? List.of() : List.copyOf(options);
        }
    }

    /** 一次追问结算记录，落在主日志的 {@code ask_user} 字段里。 */
    public record AskUserRecord(String id, List<QuestionRecord> questions,
                                Map<String, String> answers) {
        public AskUserRecord {
            id = id == null ? "" : id;
            questions = questions == null ? List.of() : List.copyOf(questions);
            Map<String, String> normalized = new LinkedHashMap<>();
            if (answers != null) {
                for (Map.Entry<String, String> e : answers.entrySet()) {
                    if (e.getKey() == null) continue;
                    normalized.put(e.getKey(), e.getValue() == null ? "" : e.getValue());
                }
            }
            answers = Collections.unmodifiableMap(normalized);
        }
    }

    /**
     * 会话元数据侧车 {@code <sid>.meta.json}：标题覆盖、置顶、归档。
     * 规范化：title 去首尾空白（空=不覆盖）；archived=true ⇒ pinned=false；
     * pinned=true ⇒ archived=false（同时为 true 时 archived 优先）。
     */
    public record SessionMeta(String title, boolean pinned, boolean archived) {
        public static final SessionMeta EMPTY = new SessionMeta("", false, false);

        public SessionMeta {
            title = title == null ? "" : title.trim();
            if (archived) pinned = false;
            if (pinned) archived = false;
        }
    }

    /**
     * 落盘形式的工具调用。JSON 字段用 snake_case，arguments 为空时省略。
     */
    public record ToolUseRecord(
            @JsonProperty("tool_use_id") String toolUseId,
            @JsonProperty("tool_name") String toolName,
            @JsonProperty("arguments") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            Map<String, Object> arguments) {}

    /** 落盘形式的工具结果，与 ToolUseRecord 通过 tool_use_id 配对。is_error 为 false 时省略。 */
    public record ToolResultRecord(
            @JsonProperty("tool_use_id") String toolUseId,
            @JsonProperty("content") String content,
            @JsonProperty("is_error") @JsonInclude(JsonInclude.Include.NON_DEFAULT)
            boolean isError) {}

    /**
     * 压缩发生时原样保留下来的一条近期消息。与 SessionMessage 一样携带工具块，
     * 压缩后恢复会话时这段尾巴才不会缺掉工具调用链。
     */
    public record KeepMessage(
            @JsonProperty("role") String role,
            @JsonProperty("content") String content,
            @JsonProperty("tool_uses") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<ToolUseRecord> toolUses,
            @JsonProperty("tool_results") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<ToolResultRecord> toolResults) {
        public KeepMessage {
            // 空列表落盘时被省略，反序列化回来是 null，这里统一归一避免回放时空指针
            toolUses = toolUses == null ? List.of() : toolUses;
            toolResults = toolResults == null ? List.of() : toolResults;
        }

        /** 无工具块的便利构造器。 */
        public KeepMessage(String role, String content) {
            this(role, content, List.of(), List.of());
        }
    }

    /**
     * Structured payload stored (as JSON) in the content of a boundary record.
     * {@code summary} is the LLM-produced summary of the older prefix; {@code keep}
     * is the recent tail kept verbatim. On resume the compacted state is rebuilt
     * as: [user message = summary] + keep + any plain messages appended after the
     * boundary.
     */
    public record CompactBoundary(String summary, List<KeepMessage> keep) {}

    /** Result of {@link #findLastCompactBoundary}: the boundary and the plain messages after it. */
    public record BoundaryScan(CompactBoundary boundary, List<SessionMessage> after, boolean found) {}

    /**
     * 会话列表项。{@code firstMessage} 仍是首条 user 消息；{@code title} 是展示标题
     * （有 meta.title 覆盖时取覆盖值，否则等于 firstMessage）；{@code pinned}/{@code archived}
     * 来自 meta 侧车，始终为布尔。
     */
    public record SessionInfo(String id, String firstMessage, int messageCount,
                              long fileSize, String gitBranch, Instant modTime,
                              boolean pinned, boolean archived, String title) {}

    /**
     * 一次用量采样，按轮次落盘到 `<sid>.usage.jsonl` 侧车里。
     * {@code input}/{@code output} 为当轮 token 数，{@code ts} 为 epoch 秒。
     */
    public record UsageRecord(int turn, int input, int output, long ts) {}

    /**
     * 一次结构化文件变更，落盘到 `<sid>.changes.jsonl` 侧车（刷新/重启后回放 file_change）。
     * {@code before}/{@code after} 为变更前后的完整内容，{@code kind} 为 create/modify/delete。
     */
    public record FileChangeRecord(String toolId, String path, String kind,
                                   String before, String after) {}

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** 用量侧车后缀。会话列表、记录计数等只认主 jsonl，必须排除它。 */
    private static final String USAGE_SUFFIX = ".usage.jsonl";

    /** 文件变更侧车后缀。同样以 .jsonl 结尾，会话列表/清理/搜索必须排除它。 */
    private static final String CHANGES_SUFFIX = ".changes.jsonl";

    /** 会话元数据侧车后缀（重命名/置顶/归档），覆盖写、非 append-only。 */
    private static final String META_SUFFIX = ".meta.json";

    /** 是否为会话主日志：以 .jsonl 结尾且不是任何侧车。 */
    private static boolean isSessionLogFile(Path path) {
        String name = path.getFileName().toString();
        return name.endsWith(".jsonl")
                && !name.endsWith(USAGE_SUFFIX)
                && !name.endsWith(CHANGES_SUFFIX);
    }

    private static Path sessionsDir(String workDir) {
        return Path.of(workDir, ".mewcode", "sessions");
    }

    /** 会话主文件路径；workDir/sessionId 为空时返回 null（调用方按 no-op 处理）。 */
    private static Path sessionFile(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return null;
        return sessionsDir(workDir).resolve(sessionId + ".jsonl");
    }

    /** 用量侧车路径；参数为空时返回 null。 */
    private static Path usageFile(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return null;
        return sessionsDir(workDir).resolve(sessionId + USAGE_SUFFIX);
    }

    /** 文件变更侧车路径；参数为空时返回 null。 */
    private static Path changesFile(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return null;
        return sessionsDir(workDir).resolve(sessionId + CHANGES_SUFFIX);
    }

    /** 元数据侧车路径；参数为空时返回 null。 */
    private static Path metaFile(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return null;
        return sessionsDir(workDir).resolve(sessionId + META_SUFFIX);
    }

    // ---- Metadata (rename / pin / archive) ----

    /**
     * 读取会话元数据；文件缺失、损坏或字段类型不对时按默认值兜底（宁可丢元数据也不能毒化会话）。
     */
    @SuppressWarnings("unchecked")
    public static SessionMeta loadMeta(String workDir, String sessionId) {
        Path file = metaFile(workDir, sessionId);
        if (file == null || !Files.exists(file)) return SessionMeta.EMPTY;
        try {
            Map<String, Object> map = MAPPER.readValue(Files.readString(file), Map.class);
            if (map == null) return SessionMeta.EMPTY;
            String title = map.get("title") instanceof String s ? s : "";
            boolean pinned = map.get("pinned") instanceof Boolean b && b;
            boolean archived = map.get("archived") instanceof Boolean b && b;
            return new SessionMeta(title, pinned, archived);
        } catch (IOException | RuntimeException ignored) {
            return SessionMeta.EMPTY;
        }
    }

    /**
     * 写入会话元数据（整份覆盖）。字段顺序固定为 title/pinned/archived。
     * 写入失败静默（best-effort），不打断对话。
     */
    public static void saveMeta(String workDir, String sessionId, SessionMeta meta) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return;
        SessionMeta normalized = meta == null ? SessionMeta.EMPTY : meta;
        try {
            Path baseDir = sessionsDir(workDir);
            Files.createDirectories(baseDir);
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("title", normalized.title());
            map.put("pinned", normalized.pinned());
            map.put("archived", normalized.archived());
            Files.writeString(baseDir.resolve(sessionId + META_SUFFIX),
                    MAPPER.writeValueAsString(map),
                    StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
        } catch (IOException ignored) {
            // 尽力而为：元数据写失败不该打断操作
        }
    }

    /**
     * 会话是否已知：主日志或元数据侧车任一存在（PATCH/DELETE 的 404 判定口径；
     * 只有 meta、还没落盘对话的会话也算已知，便于先重命名/置顶再开始对话）。
     */
    public static boolean existsOnDisk(String workDir, String sessionId) {
        Path log = sessionFile(workDir, sessionId);
        Path meta = metaFile(workDir, sessionId);
        return (log != null && Files.exists(log)) || (meta != null && Files.exists(meta));
    }

    // ---- ID generation ----

    /**
     * 生成带随机后缀的 session ID，格式为 yyyyMMdd-HHmmss-xxxx。
     * 随机后缀使用 SecureRandom 生成 2 字节十六进制，防止同秒并发冲突。
     */
    public static String newId() {
        String timestamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"));
        byte[] randomBytes = new byte[2];
        try {
            java.security.SecureRandom.getInstanceStrong().nextBytes(randomBytes);
        } catch (java.security.NoSuchAlgorithmException e) {
            // SecureRandom 极少失败；兜底用纳秒低 16 位
            int fallback = (int) (System.nanoTime() & 0xFFFF);
            return "%s-%04x".formatted(timestamp, fallback);
        }
        return "%s-%s".formatted(timestamp,
                java.util.HexFormat.of().formatHex(randomBytes));
    }

    // ---- Persistence ----

    public static void saveMessage(String workDir, String sessionId, String role, String content) {
        saveRecord(workDir, sessionId, role, null, content, List.of(), List.of());
    }

    /**
     * 保存一条对话消息，连同它携带的工具块一起落盘。
     * 思考块不落盘：它的 signature 只在同一轮工具循环内需要回传，跨会话恢复用不上。
     */
    public static void saveConversationMessage(String workDir, String sessionId,
                                               com.mewcode.conversation.Message msg) {
        saveRecord(workDir, sessionId, msg.getRole(), null, msg.getContent(),
                toolUseRecords(msg), toolResultRecords(msg));
    }

    private static List<ToolUseRecord> toolUseRecords(com.mewcode.conversation.Message msg) {
        if (msg.getToolUses() == null || msg.getToolUses().isEmpty()) return List.of();
        List<ToolUseRecord> out = new ArrayList<>();
        for (var tu : msg.getToolUses()) {
            out.add(new ToolUseRecord(tu.toolUseId(), tu.toolName(), tu.arguments()));
        }
        return out;
    }

    private static List<ToolResultRecord> toolResultRecords(com.mewcode.conversation.Message msg) {
        if (msg.getToolResults() == null || msg.getToolResults().isEmpty()) return List.of();
        List<ToolResultRecord> out = new ArrayList<>();
        for (var tr : msg.getToolResults()) {
            out.add(new ToolResultRecord(tr.toolUseId(), tr.content(), tr.isError()));
        }
        return out;
    }

    /**
     * Append a compaction boundary record so a later resume can rebuild the
     * compacted state (summary + kept tail) instead of replaying the full
     * pre-compaction transcript. Append-only: the original prefix messages stay
     * in the file but won't be replayed past this boundary (see
     * {@link #findLastCompactBoundary}). The summary + keep are inlined into the
     * record's content as a {@link CompactBoundary} JSON blob. No-op when
     * workDir/sessionId is null/blank (tests, one-shot callers).
     */
    public static void saveCompactBoundary(String workDir, String sessionId,
                                           String summary, List<KeepMessage> keep) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) {
            return;
        }
        try {
            String blob = MAPPER.writeValueAsString(
                    new CompactBoundary(summary, keep == null ? List.of() : keep));
            saveRecord(workDir, sessionId, "system", TYPE_COMPACT_BOUNDARY, blob, List.of(), List.of());
        } catch (JsonProcessingException ignored) {
            // best-effort: a failed boundary just means the next resume replays
            // verbatim, which is still correct (backward-compatible).
        }
    }

    /**
     * 保存会话待办快照（整表覆盖）。文件：`sessionsDir/<sessionId>.todos.json`。
     *
     * <p>和会话 jsonl 分开存的原因：待办是"最新状态"而不是事件流，读的时候只需要最后一份；
     * 覆盖写也不会污染 append-only 的对话日志。写入失败静默（best-effort），不打断对话。
     */
    public static void saveTodos(String workDir, String sessionId, List<TodoStore.Item> items) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return;
        try {
            Path baseDir = sessionsDir(workDir);
            Files.createDirectories(baseDir);
            String json = MAPPER.writeValueAsString(items == null ? List.of() : items);
            Files.writeString(baseDir.resolve(sessionId + ".todos.json"), json,
                    StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
        } catch (IOException ignored) {
            // 尽力而为：待办落盘失败不该打断正在进行的对话
        }
    }

    /** 读取会话待办快照；没有文件 / 文件损坏返回空列表（坏数据不能毒化会话）。 */
    public static List<TodoStore.Item> loadTodos(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return List.of();
        Path file = sessionsDir(workDir).resolve(sessionId + ".todos.json");
        if (!Files.exists(file)) return List.of();
        try {
            List<TodoStore.Item> items = MAPPER.readValue(Files.readString(file),
                    new TypeReference<List<TodoStore.Item>>() {});
            return items == null ? List.of() : List.copyOf(items);
        } catch (IOException ignored) {
            return List.of();
        }
    }

    private static void saveRecord(String workDir, String sessionId, String role, String type,
                                   String content, List<ToolUseRecord> toolUses,
                                   List<ToolResultRecord> toolResults) {
        Map<String, Object> line = new LinkedHashMap<>();
        line.put("role", role);
        // 普通消息省略 type 键，读取方遇到缺字段的记录照常解析
        if (type != null && !type.isEmpty()) {
            line.put("type", type);
        }
        line.put("content", content);
        line.put("ts", Instant.now().getEpochSecond());
        // 工具块仅在非空时写入，旧读取方和旧会话文件不受影响
        if (toolUses != null && !toolUses.isEmpty()) {
            line.put("tool_uses", toolUses);
        }
        if (toolResults != null && !toolResults.isEmpty()) {
            line.put("tool_results", toolResults);
        }
        appendJsonLine(workDir, sessionId, line);
    }

    private static void appendJsonLine(String workDir, String sessionId, Map<String, Object> line) {
        try {
            Path baseDir = sessionsDir(workDir);
            Files.createDirectories(baseDir);
            Path file = baseDir.resolve(sessionId + ".jsonl");
            String json = MAPPER.writeValueAsString(line) + "\n";
            Files.writeString(file, json, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException ignored) {
            // 尽力而为：会话日志写失败不该打断正在进行的对话
        }
    }

    /**
     * 追加一条审批结算记录（append-only，回放时锚定 record 下标）：
     * {@code {"role":"system","type":"permission","content":"","ts":...,"permission":{...}}}。
     * content 为空但 permission 非空，读取时按互动记录保留（见 {@link #loadSession}）。
     */
    public static void savePermission(String workDir, String sessionId, PermissionRecord record) {
        if (record == null) return;
        Map<String, Object> line = new LinkedHashMap<>();
        line.put("role", "system");
        line.put("type", "permission");
        line.put("content", "");
        line.put("ts", Instant.now().getEpochSecond());
        Map<String, Object> permission = new LinkedHashMap<>();
        permission.put("id", record.id());
        permission.put("toolName", record.toolName());
        permission.put("description", record.description());
        permission.put("patternPreview", record.patternPreview());
        permission.put("response", record.response());
        permission.put("feedback", record.feedback());
        line.put("permission", permission);
        appendJsonLine(workDir, sessionId, line);
    }

    /**
     * 追加一条追问结算记录（append-only）：
     * {@code {"role":"system","type":"ask_user","content":"","ts":...,"ask_user":{"id","questions","answers"}}}。
     */
    public static void saveAskUser(String workDir, String sessionId, AskUserRecord record) {
        if (record == null) return;
        Map<String, Object> line = new LinkedHashMap<>();
        line.put("role", "system");
        line.put("type", "ask_user");
        line.put("content", "");
        line.put("ts", Instant.now().getEpochSecond());
        Map<String, Object> askUser = new LinkedHashMap<>();
        askUser.put("id", record.id());
        List<Map<String, Object>> questions = new ArrayList<>();
        for (QuestionRecord q : record.questions()) {
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("question", q.question());
            item.put("header", q.header());
            item.put("options", new ArrayList<>(q.options()));
            item.put("multiSelect", q.multiSelect());
            questions.add(item);
        }
        askUser.put("questions", questions);
        askUser.put("answers", new LinkedHashMap<>(record.answers()));
        line.put("ask_user", askUser);
        appendJsonLine(workDir, sessionId, line);
    }

    /** 读取落盘的 permission 互动记录；缺失或形状不对返回 null。 */
    @SuppressWarnings("unchecked")
    static PermissionRecord readPermission(Object raw) {
        if (!(raw instanceof Map<?, ?> m)) return null;
        return new PermissionRecord(
                str(m.get("id")), str(m.get("toolName")), str(m.get("description")),
                str(m.get("patternPreview")), str(m.get("response")), str(m.get("feedback")));
    }

    /** 读取落盘的 ask_user 互动记录；缺失或形状不对返回 null。 */
    static AskUserRecord readAskUser(Object raw) {
        if (!(raw instanceof Map<?, ?> m)) return null;
        List<QuestionRecord> questions = new ArrayList<>();
        if (m.get("questions") instanceof List<?> list) {
            for (Object item : list) {
                if (!(item instanceof Map<?, ?> qm)) continue;
                List<String> options = new ArrayList<>();
                if (qm.get("options") instanceof List<?> opts) {
                    for (Object o : opts) {
                        if (o != null) options.add(String.valueOf(o));
                    }
                }
                questions.add(new QuestionRecord(
                        str(qm.get("question")), str(qm.get("header")), options,
                        Boolean.TRUE.equals(qm.get("multiSelect"))));
            }
        }
        Map<String, String> answers = new LinkedHashMap<>();
        if (m.get("answers") instanceof Map<?, ?> am) {
            for (Map.Entry<?, ?> e : am.entrySet()) {
                if (e.getKey() == null) continue;
                answers.put(String.valueOf(e.getKey()), e.getValue() == null ? "" : String.valueOf(e.getValue()));
            }
        }
        return new AskUserRecord(str(m.get("id")), questions, answers);
    }

    private static String str(Object o) {
        return o == null ? "" : String.valueOf(o);
    }

    public static List<SessionMessage> loadSession(String workDir, String sessionId) {
        Path file = sessionsDir(workDir).resolve(sessionId + ".jsonl");
        if (!Files.exists(file)) {
            return List.of();
        }
        List<SessionMessage> messages = new ArrayList<>();
        try (BufferedReader reader = Files.newBufferedReader(file)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                try {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> map = MAPPER.readValue(line, Map.class);
                    String role = (String) map.get("role");
                    String type = (String) map.get("type");
                    String content = (String) map.get("content");
                    long ts = map.get("ts") instanceof Number n ? n.longValue() : 0L;
                    List<ToolUseRecord> toolUses = readToolUses(map.get("tool_uses"));
                    List<ToolResultRecord> toolResults = readToolResults(map.get("tool_results"));
                    PermissionRecord permission = readPermission(map.get("permission"));
                    AskUserRecord askUser = readAskUser(map.get("ask_user"));
                    // 只带工具结果的消息本身没有文本内容，不能按 content 是否为空来过滤，
                    // 否则整条工具往返都会在恢复会话时被丢掉；审批/追问记录 content 为空但
                    // 字段非空，同样必须保留。
                    boolean empty = (content == null || content.isEmpty())
                            && toolUses.isEmpty() && toolResults.isEmpty()
                            && permission == null && askUser == null;
                    if (!empty) {
                        messages.add(new SessionMessage(role, type,
                                content == null ? "" : content, ts, toolUses, toolResults,
                                permission, askUser));
                    }
                } catch (IOException ignored) {
                    // skip malformed lines
                }
            }
        } catch (IOException ignored) {
            // return whatever we collected so far
        }
        return messages;
    }

    // ---- Truncation ----

    /**
     * 返回会话文件的记录条数（非空行数）。文件不存在、参数为空或读失败都返回 0。
     * 与 {@link #loadSession} 采用同一套"跳过空行"口径，保证计数和恢复出的条数一致。
     */
    public static int recordCount(String workDir, String sessionId) {
        Path file = sessionFile(workDir, sessionId);
        if (file == null || !Files.exists(file)) return 0;
        try (Stream<String> lines = Files.lines(file)) {
            return (int) lines.filter(line -> !line.isBlank()).count();
        } catch (IOException ignored) {
            return 0;
        }
    }

    /**
     * 保留会话文件的前 {@code keepRecords} 条记录，返回实际保留条数。
     * 先写 `<sid>.jsonl.tmp` 再原子替换，避免中途失败把会话截成半截。
     * {@code keepRecords < 0} 抛 {@link IllegalArgumentException}；大于等于当前条数时
     * 原样重写（no-op）；目标文件不存在时按 0 条处理并写出空文件。
     * 参数为空时 no-op 返回 0。
     */
    public static int truncateTo(String workDir, String sessionId, int keepRecords) {
        if (keepRecords < 0) {
            throw new IllegalArgumentException("keepRecords must be >= 0, was " + keepRecords);
        }
        Path file = sessionFile(workDir, sessionId);
        if (file == null) return 0;
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        try {
            List<String> kept;
            if (Files.exists(file)) {
                try (Stream<String> lines = Files.lines(file)) {
                    kept = lines.filter(line -> !line.isBlank()).limit(keepRecords).toList();
                }
            } else {
                kept = List.of();
            }
            Files.createDirectories(file.getParent());
            Files.write(tmp, kept, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            try {
                Files.move(tmp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                // 少数文件系统不支持原子移动（或不允许覆盖已存在目标），退化为同目录普通替换
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
            return kept.size();
        } catch (IOException e) {
            // 截断失败时原文件保持不变；清掉可能残留的临时文件，别让它污染目录
            try {
                Files.deleteIfExists(tmp);
            } catch (IOException ignored) {
                // 清理失败也不影响原会话
            }
            return recordCount(workDir, sessionId);
        }
    }

    // ---- Usage sidecar ----

    /**
     * 追加一条用量采样到 `<sid>.usage.jsonl`（与会话主日志分开，覆盖/截断主日志不影响它）。
     * 写入失败静默（best-effort）；参数为空时 no-op。{@code ts} 为当前 epoch 秒。
     */
    public static void saveUsage(String workDir, String sessionId, int turn, int input, int output) {
        Path file = usageFile(workDir, sessionId);
        if (file == null) return;
        try {
            Files.createDirectories(file.getParent());
            String json = MAPPER.writeValueAsString(
                    new UsageRecord(turn, input, output, Instant.now().getEpochSecond())) + "\n";
            Files.writeString(file, json, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException ignored) {
            // 尽力而为：用量统计失败不该打断正在进行的对话
        }
    }

    /**
     * 读取用量侧车。文件不存在或参数为空返回空列表；坏行跳过，不让脏数据毒化统计。
     */
    public static List<UsageRecord> loadUsage(String workDir, String sessionId) {
        Path file = usageFile(workDir, sessionId);
        if (file == null || !Files.exists(file)) return List.of();
        List<UsageRecord> usage = new ArrayList<>();
        try (BufferedReader reader = Files.newBufferedReader(file)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                try {
                    UsageRecord record = MAPPER.readValue(line, UsageRecord.class);
                    if (record != null) usage.add(record);
                } catch (IOException ignored) {
                    // skip malformed lines
                }
            }
        } catch (IOException ignored) {
            // return whatever we collected so far
        }
        return usage;
    }

    // ---- File-change sidecar ----

    /**
     * 追加一条结构化文件变更到 `<sid>.changes.jsonl` 侧车（与会话主日志分开，回放时按
     * toolId 挂回工具块）。null 字段归一为空串；写入失败静默（best-effort）；参数为空时 no-op。
     */
    public static void saveFileChange(String workDir, String sessionId,
                                      String path, String kind,
                                      String before, String after, String toolId) {
        Path file = changesFile(workDir, sessionId);
        if (file == null) return;
        try {
            Files.createDirectories(file.getParent());
            String json = MAPPER.writeValueAsString(new FileChangeRecord(
                    toolId == null ? "" : toolId,
                    path == null ? "" : path,
                    kind == null ? "" : kind,
                    before == null ? "" : before,
                    after == null ? "" : after)) + "\n";
            Files.writeString(file, json, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException ignored) {
            // 尽力而为：变更记录失败不该打断正在进行的对话
        }
    }

    /**
     * 读取文件变更侧车。文件不存在或参数为空返回空列表；空行、坏行（含截断的 JSON）
     * 以及缺少 path/kind 的残缺记录一律跳过，不让脏数据毒化回放。
     */
    public static List<FileChangeRecord> loadFileChanges(String workDir, String sessionId) {
        Path file = changesFile(workDir, sessionId);
        if (file == null || !Files.exists(file)) return List.of();
        List<FileChangeRecord> changes = new ArrayList<>();
        try (BufferedReader reader = Files.newBufferedReader(file)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                try {
                    FileChangeRecord record = MAPPER.readValue(line, FileChangeRecord.class);
                    if (record == null || record.path() == null || record.kind() == null) continue;
                    changes.add(new FileChangeRecord(
                            record.toolId() == null ? "" : record.toolId(),
                            record.path(),
                            record.kind(),
                            record.before() == null ? "" : record.before(),
                            record.after() == null ? "" : record.after()));
                } catch (IOException ignored) {
                    // skip malformed/partial lines
                }
            }
        } catch (IOException ignored) {
            // return whatever we collected so far
        }
        return changes;
    }

    // ---- Deletion ----

    /**
     * 删除一个会话及其全部侧车（主日志、usage、changes、todos、meta）。
     * 参数为空时 no-op；返回是否真的删掉了至少一个文件。
     */
    public static boolean deleteSession(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return false;
        Path baseDir = sessionsDir(workDir);
        boolean deleted = false;
        for (Path file : List.of(
                baseDir.resolve(sessionId + ".jsonl"),
                baseDir.resolve(sessionId + USAGE_SUFFIX),
                baseDir.resolve(sessionId + CHANGES_SUFFIX),
                baseDir.resolve(sessionId + ".todos.json"),
                baseDir.resolve(sessionId + META_SUFFIX))) {
            try {
                deleted |= Files.deleteIfExists(file);
            } catch (IOException ignored) {
                // 尽力而为：单个文件删不掉不影响其余
            }
        }
        return deleted;
    }

    // ---- Compaction-boundary scanning ----

    /**
     * Scan the loaded records for the LAST compaction boundary. Returns the
     * parsed boundary plus the plain (non-boundary) messages appended after it.
     * When no boundary exists (or its blob is corrupt) {@code found} is false and
     * the caller should replay all records verbatim — backward-compatible with
     * old sessions that have no boundary records.
     */
    public static BoundaryScan findLastCompactBoundary(List<SessionMessage> messages) {
        int last = -1;
        for (int i = 0; i < messages.size(); i++) {
            if (messages.get(i).isCompactBoundary()) {
                last = i;
            }
        }
        if (last < 0) {
            return new BoundaryScan(null, List.of(), false);
        }
        CompactBoundary boundary;
        try {
            boundary = MAPPER.readValue(messages.get(last).content(), CompactBoundary.class);
        } catch (IOException e) {
            // Corrupt boundary blob — fall back to full replay rather than losing
            // the conversation.
            return new BoundaryScan(null, List.of(), false);
        }
        List<SessionMessage> after = new ArrayList<>();
        for (int i = last + 1; i < messages.size(); i++) {
            SessionMessage m = messages.get(i);
            if (m.isCompactBoundary()) continue; // defensive; we targeted the final one
            after.add(m);
        }
        return new BoundaryScan(boundary, after, true);
    }

    // ---- Conversation rebuild ----

    /**
     * Compaction-aware rebuild. If the session contains a {@code compact_boundary},
     * the live conversation is the compacted state — [summary as user message] +
     * kept tail + any plain messages appended after the boundary — and the
     * original pre-compaction prefix is NOT replayed (it stays in the file for
     * audit). Without a boundary (old sessions) everything is replayed verbatim.
     */
    public static ConversationManager rebuildConversation(List<SessionMessage> messages) {
        BoundaryScan scan = findLastCompactBoundary(messages);
        if (!scan.found()) {
            return replay(messages);
        }
        List<SessionMessage> replay = new ArrayList<>();
        // Summary becomes the leading user message with the same Chinese framing
        // as autoCompact, so the model sees a consistent context header on resume.
        String resumeSummary = "本次会话延续自之前的对话，因上下文空间不足进行了压缩。以下是早期对话的摘要：\n\n"
                + scan.boundary().summary();
        if (!scan.boundary().keep().isEmpty()) {
            resumeSummary += "\n\n近期消息已原样保留。";
        }
        replay.add(new SessionMessage("user", resumeSummary, 0L));
        for (KeepMessage k : scan.boundary().keep()) {
            // 保留的尾巴要连同工具块一起回放，否则压缩后恢复会话会缺掉调用链
            replay.add(new SessionMessage(k.role(), null, k.content(), 0L,
                    k.toolUses(), k.toolResults()));
        }
        replay.addAll(scan.after());
        return replay(replay);
    }

    private static ConversationManager replay(List<SessionMessage> messages) {
        ConversationManager conversation = new ConversationManager();
        for (SessionMessage msg : messages) {
            if (msg.isCompactBoundary()) continue; // never replay the raw boundary blob
            // 审批/追问是仅用于回放的互动记录，不是对话消息：跳过，避免变成 user 消息
            if (msg.isInteraction()) continue;
            com.mewcode.conversation.Message restored = toConversationMessage(msg);
            if (restored.getToolUses() != null && !restored.getToolUses().isEmpty()) {
                conversation.addAssistantMessageWithTools(restored.getContent(), restored.getToolUses());
            } else if (restored.getToolResults() != null && !restored.getToolResults().isEmpty()) {
                conversation.addToolResultsMessage(restored.getToolResults());
            } else if ("assistant".equals(msg.role())) {
                conversation.addAssistantMessage(msg.content());
            } else {
                conversation.addUserMessage(msg.content());
            }
        }
        return conversation;
    }

    /** 把落盘记录还原成内存中的对话消息，供恢复会话时重建历史。 */
    public static com.mewcode.conversation.Message toConversationMessage(SessionMessage msg) {
        List<com.mewcode.conversation.ToolUseBlock> uses = new ArrayList<>();
        for (ToolUseRecord tu : msg.toolUses()) {
            uses.add(new com.mewcode.conversation.ToolUseBlock(
                    tu.toolUseId(), tu.toolName(), tu.arguments()));
        }
        List<com.mewcode.conversation.ToolResultBlock> results = new ArrayList<>();
        for (ToolResultRecord tr : msg.toolResults()) {
            results.add(new com.mewcode.conversation.ToolResultBlock(
                    tr.toolUseId(), tr.content(), tr.isError()));
        }
        var restored = new com.mewcode.conversation.Message(msg.role(), msg.content());
        restored.setToolUses(uses);
        restored.setToolResults(results);
        return restored;
    }

    /** 把内存中的对话消息转成压缩边界里保留的尾巴记录。 */
    public static KeepMessage toKeepMessage(com.mewcode.conversation.Message msg) {
        return new KeepMessage(msg.getRole(), msg.getContent(),
                toolUseRecords(msg), toolResultRecords(msg));
    }


    @SuppressWarnings("unchecked")
    private static List<ToolUseRecord> readToolUses(Object raw) {
        if (!(raw instanceof List<?> list)) return List.of();
        List<ToolUseRecord> out = new ArrayList<>();
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> m)) continue;
            out.add(new ToolUseRecord(
                    (String) m.get("tool_use_id"),
                    (String) m.get("tool_name"),
                    (Map<String, Object>) m.get("arguments")));
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private static List<ToolResultRecord> readToolResults(Object raw) {
        if (!(raw instanceof List<?> list)) return List.of();
        List<ToolResultRecord> out = new ArrayList<>();
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> m)) continue;
            out.add(new ToolResultRecord(
                    (String) m.get("tool_use_id"),
                    (String) m.get("content"),
                    Boolean.TRUE.equals(m.get("is_error"))));
        }
        return out;
    }

    // ---- Session expiry cleanup ----

    /** 过期阈值：30 天 */
    private static final long EXPIRY_DAYS = 30;

    /**
     * 自动清理超过 30 天的过期 session 文件。
     * 根据文件的最后修改时间判断是否过期。
     * 失败时静默忽略——清理是尽力而为，不应影响正常流程。
     */
    public static void cleanExpiredSessions(String workDir) {
        Path baseDir = sessionsDir(workDir);
        if (!Files.isDirectory(baseDir)) {
            return;
        }
        long cutoffMs = System.currentTimeMillis() - EXPIRY_DAYS * 24 * 60 * 60 * 1000L;
        try (Stream<Path> paths = Files.list(baseDir)) {
            // 只扫会话主日志；删会话时由 deleteSession 一并清掉 usage/changes/todos 侧车
            paths.filter(SessionManager::isSessionLogFile)
                 .filter(Files::isRegularFile)
                 .forEach(p -> {
                     try {
                         long mtime = Files.getLastModifiedTime(p).toMillis();
                         if (mtime < cutoffMs) {
                             String name = p.getFileName().toString();
                             String id = name.substring(0, name.length() - ".jsonl".length());
                             deleteSession(workDir, id);
                         }
                     } catch (IOException ignored) {
                         // 单个文件清理失败不影响其它
                     }
                 });
        } catch (IOException ignored) {
            // 目录不可读时静默忽略
        }
    }

    // ---- Listing ----

    public static List<SessionInfo> listSessions(String workDir) {
        Path baseDir = sessionsDir(workDir);
        if (!Files.isDirectory(baseDir)) {
            return List.of();
        }
        String branch = currentGitBranch(workDir);
        List<SessionInfo> sessions = new ArrayList<>();
        try (Stream<Path> paths = Files.list(baseDir)) {
            // usage/changes 侧车也以 .jsonl 结尾，必须排除，否则会被当成独立会话
            paths.filter(SessionManager::isSessionLogFile)
                 .filter(Files::isRegularFile)
                 .forEach(p -> {
                     String fileName = p.getFileName().toString();
                     String id = fileName.substring(0, fileName.length() - ".jsonl".length());
                     try {
                         long fileSize = Files.size(p);
                         Instant modTime = Files.getLastModifiedTime(p).toInstant();
                         List<SessionMessage> msgs = loadSession(workDir, id);
                         // 审批/追问是回放用的合成记录，不算对话消息：不计入 messageCount，
                         // 也不参与首条 user 消息的选取（因此不会顶替 firstMessage）。
                         List<SessionMessage> conversation = msgs.stream()
                                 .filter(m -> !m.isInteraction())
                                 .toList();
                         if (conversation.isEmpty()) return;
                         String first = conversation.stream()
                                 .filter(m -> "user".equals(m.role()))
                                 .map(SessionMessage::content)
                                 .findFirst()
                                 .orElse("");
                         SessionMeta meta = loadMeta(workDir, id);
                         String title = meta.title().isEmpty() ? first : meta.title();
                         sessions.add(new SessionInfo(id, first, conversation.size(),
                                 fileSize, branch, modTime, meta.pinned(), meta.archived(), title));
                     } catch (IOException ignored) {
                         // skip this file
                     }
                 });
        } catch (IOException ignored) {
            // return empty
        }
        sessions.sort(Comparator.comparing(SessionInfo::modTime).reversed());
        return sessions;
    }

    // ---- Git branch ----

    public static String currentGitBranch(String workDir) {
        try {
            Process proc = new ProcessBuilder("git", "-C", workDir, "rev-parse", "--abbrev-ref", "HEAD")
                    .redirectErrorStream(true)
                    .start();
            String output = new String(proc.getInputStream().readAllBytes()).trim();
            int code = proc.waitFor();
            return code == 0 ? output : "";
        } catch (IOException | InterruptedException e) {
            return "";
        }
    }

    // ---- Formatting helpers ----

    public static String formatRelativeTime(Instant t) {
        Duration d = Duration.between(t, Instant.now());
        long seconds = d.getSeconds();
        if (seconds < 60) {
            return "just now";
        }
        long minutes = seconds / 60;
        if (minutes < 60) {
            return minutes == 1 ? "1 minute ago" : minutes + " minutes ago";
        }
        long hours = minutes / 60;
        if (hours < 24) {
            return hours == 1 ? "1 hour ago" : hours + " hours ago";
        }
        long days = hours / 24;
        if (days < 7) {
            return days == 1 ? "1 day ago" : days + " days ago";
        }
        long weeks = days / 7;
        return weeks == 1 ? "1 week ago" : weeks + " weeks ago";
    }

    public static String formatFileSize(long bytes) {
        if (bytes < 1024) {
            return bytes + "B";
        }
        if (bytes < 1024 * 1024) {
            double kb = bytes / 1024.0;
            return kb == (long) kb
                    ? String.format("%.0fKB", kb)
                    : String.format("%.1fKB", kb);
        }
        double mb = bytes / 1024.0 / 1024.0;
        return String.format("%.1fMB", mb);
    }

    // ---- Search ----

    public static boolean matchesSearch(SessionInfo s, String query) {
        if (query == null || query.isBlank()) {
            return true;
        }
        String q = query.toLowerCase();
        return s.firstMessage().toLowerCase().contains(q)
                || s.title().toLowerCase().contains(q)
                || s.id().toLowerCase().contains(q);
    }
}
