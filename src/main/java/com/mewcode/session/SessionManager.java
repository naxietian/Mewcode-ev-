package com.mewcode.session;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import com.mewcode.todo.TodoStore;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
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
     * <p>
     * {@code thinking} 保存 assistant 的思考文本，仅用于刷新/重启/切换会话后的时间线
     * 展示：不落 signature、不进模型历史，空时不写进 JSON，旧记录缺该字段按空列表读取。
     */
    /**
     * 用户消息引用的已上传附件（只存引用，不存 base64）。字节由
     * {@link AttachmentStore} 按 {@code id} 保管，恢复会话/回放时再物化成图片。
     */
    public record AttachmentRef(
            String id,
            @JsonProperty("media_type") @JsonInclude(JsonInclude.Include.NON_EMPTY) String mediaType,
            @JsonInclude(JsonInclude.Include.NON_DEFAULT) long size,
            @JsonInclude(JsonInclude.Include.NON_EMPTY) String name) {
        public AttachmentRef {
            id = id == null ? "" : id;
            mediaType = mediaType == null ? "" : mediaType;
            name = name == null ? "" : name;
        }

        public AttachmentRef(String id, String mediaType, long size) {
            this(id, mediaType, size, "");
        }
    }

    public record SessionMessage(String role, String type, String content, long timestamp,
                                 List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                                 PermissionRecord permission, AskUserRecord askUser,
                                 List<String> thinking,
                                 @JsonProperty("images") @JsonInclude(JsonInclude.Include.NON_EMPTY)
                                 List<ImageRecord> images,
                                 @JsonProperty("attachments") @JsonInclude(JsonInclude.Include.NON_EMPTY)
                                 List<AttachmentRef> attachments) {
        public SessionMessage {
            toolUses = toolUses == null ? List.of() : toolUses;
            toolResults = toolResults == null ? List.of() : toolResults;
            thinking = normalizeThinking(thinking);
            images = images == null ? List.of() : images;
            attachments = attachments == null ? List.of() : attachments;
        }

        /** 无附件旧构造器（保留以兼容既有调用方与回放测试）。 */
        public SessionMessage(String role, String type, String content, long timestamp,
                              List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                              PermissionRecord permission, AskUserRecord askUser,
                              List<String> thinking, List<ImageRecord> images) {
            this(role, type, content, timestamp, toolUses, toolResults, permission, askUser,
                    thinking, images, List.of());
        }

        /** 普通消息构造器（无工具块与互动记录）。 */
        public SessionMessage(String role, String type, String content, long timestamp,
                              List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults) {
            this(role, type, content, timestamp, toolUses, toolResults, null, null, List.of(), List.of(),
                    List.of());
        }

        /** 带互动记录的旧构造器（无思考块）；保留以兼容既有调用方与回放测试。 */
        public SessionMessage(String role, String type, String content, long timestamp,
                              List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                              PermissionRecord permission, AskUserRecord askUser) {
            this(role, type, content, timestamp, toolUses, toolResults, permission, askUser, List.of(),
                    List.of(), List.of());
        }

        /** 带展示用思考块的完整旧构造器（无图片）；保留以兼容既有调用方与回放测试。 */
        public SessionMessage(String role, String type, String content, long timestamp,
                              List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                              PermissionRecord permission, AskUserRecord askUser, List<String> thinking) {
            this(role, type, content, timestamp, toolUses, toolResults, permission, askUser, thinking,
                    List.of(), List.of());
        }

        /** 带展示用思考块的普通消息构造器（type 为 null）。 */
        public SessionMessage(String role, String content, long timestamp, List<String> thinking) {
            this(role, null, content, timestamp, List.of(), List.of(), null, null, thinking, List.of(),
                    List.of());
        }

        /** Convenience constructor for plain (non-boundary) messages. */
        public SessionMessage(String role, String content, long timestamp) {
            this(role, null, content, timestamp, List.of(), List.of(), null, null, List.of(), List.of(),
                    List.of());
        }

        /** Convenience constructor with type but no tool blocks. */
        public SessionMessage(String role, String type, String content, long timestamp) {
            this(role, type, content, timestamp, List.of(), List.of(), null, null, List.of(), List.of(),
                    List.of());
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

    /** 落盘形式的用户图片：{@code data} 为原始 base64（不带 data: 前缀）。 */
    public record ImageRecord(
            @JsonProperty("media_type") String mediaType,
            @JsonProperty("data") String data) {
        public ImageRecord {
            mediaType = mediaType == null ? "" : mediaType;
            data = data == null ? "" : data;
        }
    }

    /**
     * 压缩发生时原样保留下来的一条近期消息。与 SessionMessage 一样携带工具块，
     * 压缩后恢复会话时这段尾巴才不会缺掉工具调用链。用户图片也随消息原样保留。
     */
    public record KeepMessage(
            @JsonProperty("role") String role,
            @JsonProperty("content") String content,
            @JsonProperty("tool_uses") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<ToolUseRecord> toolUses,
            @JsonProperty("tool_results") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<ToolResultRecord> toolResults,
            @JsonProperty("thinking") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<String> thinking,
            @JsonProperty("images") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<ImageRecord> images,
            @JsonProperty("attachments") @JsonInclude(JsonInclude.Include.NON_EMPTY)
            List<AttachmentRef> attachments) {
        public KeepMessage {
            // 空列表落盘时被省略，反序列化回来是 null，这里统一归一避免回放时空指针
            toolUses = toolUses == null ? List.of() : toolUses;
            toolResults = toolResults == null ? List.of() : toolResults;
            thinking = normalizeThinking(thinking);
            images = images == null ? List.of() : images;
            attachments = attachments == null ? List.of() : attachments;
        }

        /** 无工具块的便利构造器。 */
        public KeepMessage(String role, String content) {
            this(role, content, List.of(), List.of(), List.of(), List.of(), List.of());
        }

        /** 带展示用思考块的便利构造器。 */
        public KeepMessage(String role, String content, List<String> thinking) {
            this(role, content, List.of(), List.of(), thinking, List.of(), List.of());
        }

        /** 兼容旧调用点：带工具块与思考块、无图片的 5 参构造器。 */
        public KeepMessage(String role, String content,
                           List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                           List<String> thinking) {
            this(role, content, toolUses, toolResults, thinking, List.of(), List.of());
        }

        /** 兼容旧调用点：无思考块的 4 参构造器。 */
        public KeepMessage(String role, String content,
                           List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults) {
            this(role, content, toolUses, toolResults, List.of(), List.of(), List.of());
        }

        /** 兼容旧调用点：带图片、无附件引用的 6 参构造器。 */
        public KeepMessage(String role, String content,
                           List<ToolUseRecord> toolUses, List<ToolResultRecord> toolResults,
                           List<String> thinking, List<ImageRecord> images) {
            this(role, content, toolUses, toolResults, thinking, images, List.of());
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
                              boolean pinned, boolean archived, String title,
                              ForkInfo fork) {
        /** 兼容旧调用方（9 参）：普通会话 fork 为 null。 */
        public SessionInfo(String id, String firstMessage, int messageCount,
                           long fileSize, String gitBranch, Instant modTime,
                           boolean pinned, boolean archived, String title) {
            this(id, firstMessage, messageCount, fileSize, gitBranch, modTime,
                    pinned, archived, title, null);
        }
    }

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

    /** 分叉来源侧车后缀（从哪个会话的哪条消息分叉而来），覆盖写、非 append-only。 */
    private static final String FORK_SUFFIX = ".fork.json";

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

    /** 分叉来源侧车路径；参数为空时返回 null。 */
    private static Path forkFile(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return null;
        return sessionsDir(workDir).resolve(sessionId + FORK_SUFFIX);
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
     * 分叉来源侧车 {@code <sid>.fork.json}：记录新会话复制自哪个源会话的哪条用户消息。
     *
     * <p>{@code forkRecord} 是被分叉的那条用户消息在新会话里的记录序号（前缀 1:1 复制，
     * 因此也是源会话里的序号）；{@code sourceTitle} 在分叉时固化，源会话之后被删除/改名
     * 也不影响时间线上的“分叉自 …”分隔线；{@code forkedAt} 为 epoch millis。
     */
    public record ForkInfo(String sourceSessionId, String sourceTitle, int forkRecord, long forkedAt) {
        public ForkInfo {
            sourceSessionId = sourceSessionId == null ? "" : sourceSessionId;
            sourceTitle = sourceTitle == null ? "" : sourceTitle;
        }
    }

    /** 读取分叉来源；文件缺失、损坏或字段类型不对时返回 null（普通会话）。 */
    @SuppressWarnings("unchecked")
    public static ForkInfo loadForkInfo(String workDir, String sessionId) {
        Path file = forkFile(workDir, sessionId);
        if (file == null || !Files.exists(file)) return null;
        try {
            Map<String, Object> map = MAPPER.readValue(Files.readString(file), Map.class);
            if (map == null) return null;
            String sourceId = map.get("sourceSessionId") instanceof String s ? s : "";
            if (sourceId.isEmpty()) return null;
            String sourceTitle = map.get("sourceTitle") instanceof String s ? s : "";
            int forkRecord = map.get("forkRecord") instanceof Number n ? n.intValue() : -1;
            long forkedAt = map.get("forkedAt") instanceof Number n ? n.longValue() : 0L;
            return new ForkInfo(sourceId, sourceTitle, forkRecord, forkedAt);
        } catch (IOException | RuntimeException ignored) {
            return null;
        }
    }

    /** 写入分叉来源侧车（整份覆盖）；写入失败静默（best-effort）。 */
    public static void saveForkInfo(String workDir, String sessionId, ForkInfo info) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank() || info == null) return;
        try {
            Path baseDir = sessionsDir(workDir);
            Files.createDirectories(baseDir);
            Map<String, Object> map = new LinkedHashMap<>();
            map.put("sourceSessionId", info.sourceSessionId());
            map.put("sourceTitle", info.sourceTitle());
            map.put("forkRecord", info.forkRecord());
            map.put("forkedAt", info.forkedAt());
            Files.writeString(baseDir.resolve(sessionId + FORK_SUFFIX),
                    MAPPER.writeValueAsString(map),
                    StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
        } catch (IOException ignored) {
            // 尽力而为：来源标记写失败不影响已复制出的会话
        }
    }

    /**
     * 把源会话的前 {@code keepThroughIndex + 1} 条记录原样复制成新会话（分叉）。
     *
     * <p>只复制对话前缀、todos、命中前缀 toolId 的文件变更、以及 file-history 中
     * {@code recordCount <= keepThroughIndex} 的快照与备份；源会话本身不被修改。
     * 附件不复制（按引用共享，删除源会话时回收逻辑会保留仍被新会话引用的附件）。
     *
     * @param requestedTitle 新会话标题；空/null 时取「源标题（分叉）」
     * @return 新会话 id
     * @throws IllegalArgumentException index 越界或目标不是用户消息
     * @throws IOException 读写失败
     */
    public static String forkSession(String workDir, String sourceId, int keepThroughIndex,
                                     String requestedTitle) throws IOException {
        if (workDir == null || workDir.isBlank() || sourceId == null || sourceId.isBlank()) {
            throw new IllegalArgumentException("workDir/sourceId required");
        }
        if (keepThroughIndex < 0) throw new IllegalArgumentException("invalid message index");
        Path srcFile = sessionFile(workDir, sourceId);
        if (srcFile == null || !Files.exists(srcFile)) throw new IllegalArgumentException("unknown session");
        List<String> lines;
        try (Stream<String> stream = Files.lines(srcFile)) {
            lines = stream.filter(line -> !line.isBlank()).toList();
        }
        if (keepThroughIndex >= lines.size()) throw new IllegalArgumentException("invalid message index");
        List<SessionMessage> records = loadSession(workDir, sourceId);
        if (records.size() != lines.size()) throw new IOException("session log has malformed lines");
        SessionMessage target = records.get(keepThroughIndex);
        if (!"user".equals(target.role()) || target.isInteraction() || target.isCompactBoundary()) {
            throw new IllegalArgumentException("not a user message");
        }

        // 源标题：meta 覆盖 > 首条文本 > fallbackTitle
        SessionMeta sourceMeta = loadMeta(workDir, sourceId);
        String sourceTitle = sourceMeta.title();
        if (sourceTitle.isEmpty()) {
            SessionMessage firstUser = records.stream().filter(m -> "user".equals(m.role())
                    && !m.isInteraction() && !m.isCompactBoundary()).findFirst().orElse(null);
            if (firstUser != null) {
                sourceTitle = firstUser.content().isBlank() ? fallbackTitle(firstUser) : firstUser.content().trim();
            }
        }
        if (sourceTitle.isEmpty()) sourceTitle = "新会话";
        String newTitle = requestedTitle == null ? "" : requestedTitle.trim();
        if (newTitle.isEmpty()) newTitle = sourceTitle + "（分叉）";

        String newId = newId();
        Path dstDir = sessionsDir(workDir);
        Files.createDirectories(dstDir);
        // 原样复制前缀，保留未知字段与格式
        Path dstFile = dstDir.resolve(newId + ".jsonl");
        Path tmp = dstDir.resolve(newId + ".jsonl.tmp");
        Files.write(tmp, lines.subList(0, keepThroughIndex + 1), StandardOpenOption.CREATE,
                StandardOpenOption.TRUNCATE_EXISTING);
        try {
            Files.move(tmp, dstFile, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException e) {
            Files.move(tmp, dstFile, StandardCopyOption.REPLACE_EXISTING);
        }

        saveMeta(workDir, newId, new SessionMeta(newTitle, false, false));
        saveForkInfo(workDir, newId, new ForkInfo(sourceId, sourceTitle, keepThroughIndex,
                System.currentTimeMillis()));

        // todos：整份复制（列表级状态，不按记录切分）
        Path srcTodos = sessionsDir(workDir).resolve(sourceId + ".todos.json");
        Path dstTodos = sessionsDir(workDir).resolve(newId + ".todos.json");
        if (Files.exists(srcTodos)) {
            try {
                Files.createDirectories(dstTodos.getParent());
                Files.copy(srcTodos, dstTodos, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException ignored) {
                // 尽力而为
            }
        }

        // changes 侧车：只保留前缀内 toolId 命中的变更
        Set<String> toolIds = new LinkedHashSet<>();
        for (int i = 0; i <= keepThroughIndex; i++) {
            SessionMessage m = records.get(i);
            for (ToolUseRecord t : m.toolUses()) if (t != null && t.toolUseId() != null) toolIds.add(t.toolUseId());
            for (ToolResultRecord t : m.toolResults()) if (t != null && t.toolUseId() != null) toolIds.add(t.toolUseId());
        }
        for (FileChangeRecord change : loadFileChanges(workDir, sourceId)) {
            if (toolIds.contains(change.toolId())) {
                saveFileChange(workDir, newId, change.path(), change.kind(),
                        change.before(), change.after(), change.toolId());
            }
        }

        // file-history：复制快照与备份，丢弃 recordCount > keepThroughIndex 的快照
        Path srcHist = Path.of(workDir, ".mewcode", "file-history", sourceId);
        Path dstHist = Path.of(workDir, ".mewcode", "file-history", newId);
        if (Files.isDirectory(srcHist)) {
            try {
                copyDirectory(srcHist, dstHist);
                new com.mewcode.filehistory.FileHistory(workDir, newId)
                        .discardSnapshotsWithRecordCountAfter(keepThroughIndex);
            } catch (IOException | RuntimeException ignored) {
                // 快照是旁路：复制失败不影响分叉出的对话可用
            }
        }
        return newId;
    }

    private static void copyDirectory(Path src, Path dst) throws IOException {
        try (Stream<Path> walk = Files.walk(src)) {
            for (Path p : walk.toList()) {
                Path target = dst.resolve(src.relativize(p).toString());
                if (Files.isDirectory(p)) {
                    Files.createDirectories(target);
                } else {
                    Files.createDirectories(target.getParent());
                    Files.copy(p, target, StandardCopyOption.REPLACE_EXISTING);
                }
            }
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
        saveMessage(workDir, sessionId, role, content, List.of());
    }

    /**
     * 保存一条消息及其图片。仅 user 角色的图片落盘；其余角色忽略 images。
     * 空图片列表时输出与旧格式完全一致（不写 images 键）。
     */
    public static void saveMessage(String workDir, String sessionId, String role, String content,
                                   List<ImageBlock> images) {
        saveMessage(workDir, sessionId, role, content, images, List.of());
    }

    /**
     * 保存一条消息，连同内联图片与附件引用一起落盘。仅 user 角色保留图片/附件；
     * 非 user 角色忽略。
     *
     * <p>带附件的消息只把附件引用写进 {@code attachments} 字段，不把附件字节内联进
     * {@code images}；只带内联图片的消息保持旧格式（只写 {@code images}）。
     */
    public static void saveMessage(String workDir, String sessionId, String role, String content,
                                   List<ImageBlock> images, List<AttachmentRef> attachments) {
        boolean user = "user".equals(role);
        saveRecord(workDir, sessionId, role, null, content, List.of(), List.of(), List.of(),
                user ? imageRecordsFromBlocks(images) : List.of(),
                user && attachments != null ? attachments : List.of());
    }

    /**
     * 保存一条对话消息，连同它携带的工具块一起落盘。
     * 思考块作为纯展示数据落盘（只存文本、不存 signature）：刷新/重启/切换会话后时间线
     * 仍能看到思考过程，但恢复模型历史时不会回填，避免 provider 的 thinking 校验错误。
     */
    public static void saveConversationMessage(String workDir, String sessionId,
                                               com.mewcode.conversation.Message msg) {
        saveRecord(workDir, sessionId, msg.getRole(), null, msg.getContent(),
                toolUseRecords(msg), toolResultRecords(msg), thinkingRecords(msg), imageRecords(msg),
                attachmentRecords(msg));
    }

    /** 提取 user 消息携带的图片用于落盘；非 user 消息不保留图片。 */
    private static List<ImageRecord> imageRecords(com.mewcode.conversation.Message msg) {
        if (!"user".equals(msg.getRole()) || msg.getImages() == null || msg.getImages().isEmpty()) {
            return List.of();
        }
        return imageRecordsFromBlocks(msg.getImages());
    }

    private static List<ImageRecord> imageRecordsFromBlocks(List<ImageBlock> images) {
        if (images == null || images.isEmpty()) return List.of();
        List<ImageRecord> out = new ArrayList<>();
        for (var img : images) {
            if (img != null) {
                out.add(new ImageRecord(img.mediaType(), img.data()));
            }
        }
        return out;
    }

    /**
     * 提取 user 消息携带的附件引用用于落盘；只存引用（id/media_type/size/name），
     * 不存字节。优先使用消息上保留的引用（含图片引用，再次落盘时不把字节内联）；
     * 没有引用时由文件附件元数据回推（文件引用）。非 user 消息或都没有时不写 attachments 字段。
     */
    private static List<AttachmentRef> attachmentRecords(com.mewcode.conversation.Message msg) {
        if (!"user".equals(msg.getRole())) {
            return List.of();
        }
        if (msg.getAttachments() != null && !msg.getAttachments().isEmpty()) {
            List<AttachmentRef> refs = new ArrayList<>();
            for (AttachmentRef ref : msg.getAttachments()) {
                if (ref != null && ref.id() != null && !ref.id().isEmpty()) {
                    refs.add(ref);
                }
            }
            return refs;
        }
        if (msg.getFiles() == null || msg.getFiles().isEmpty()) {
            return List.of();
        }
        List<AttachmentRef> out = new ArrayList<>();
        for (var file : msg.getFiles()) {
            if (file != null && file.id() != null && !file.id().isEmpty()) {
                out.add(new AttachmentRef(file.id(), file.mediaType(), file.size(), file.name()));
            }
        }
        return out;
    }

    /** 提取 assistant 的展示用思考文本；签名不落盘，非 assistant 消息不落。 */
    private static List<String> thinkingRecords(com.mewcode.conversation.Message msg) {
        if (!"assistant".equals(msg.getRole()) || msg.getThinkingBlocks() == null
                || msg.getThinkingBlocks().isEmpty()) {
            return List.of();
        }
        List<String> out = new ArrayList<>();
        for (var tb : msg.getThinkingBlocks()) {
            if (tb != null && tb.thinking() != null && !tb.thinking().isBlank()) {
                out.add(tb.thinking());
            }
        }
        return out;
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
            saveRecord(workDir, sessionId, "system", TYPE_COMPACT_BOUNDARY, blob, List.of(), List.of(),
                    List.of(), List.of());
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
        saveRecord(workDir, sessionId, role, type, content, toolUses, toolResults, List.of(), List.of());
    }

    private static void saveRecord(String workDir, String sessionId, String role, String type,
                                   String content, List<ToolUseRecord> toolUses,
                                   List<ToolResultRecord> toolResults, List<String> thinking) {
        saveRecord(workDir, sessionId, role, type, content, toolUses, toolResults, thinking, List.of());
    }

    private static void saveRecord(String workDir, String sessionId, String role, String type,
                                   String content, List<ToolUseRecord> toolUses,
                                   List<ToolResultRecord> toolResults, List<String> thinking,
                                   List<ImageRecord> images) {
        saveRecord(workDir, sessionId, role, type, content, toolUses, toolResults, thinking, images,
                List.of());
    }

    private static void saveRecord(String workDir, String sessionId, String role, String type,
                                   String content, List<ToolUseRecord> toolUses,
                                   List<ToolResultRecord> toolResults, List<String> thinking,
                                   List<ImageRecord> images, List<AttachmentRef> attachments) {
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
        // 思考块仅是展示数据，空时不写；旧记录没有该字段照常加载
        if (thinking != null && !thinking.isEmpty()) {
            line.put("thinking", thinking);
        }
        // 图片仅在非空时写入；旧记录没有该字段照常加载（按空列表处理）
        if (images != null && !images.isEmpty()) {
            line.put("images", images);
        }
        // 附件引用仅在非空时写入；只存 id/元数据，不内联 base64
        if (attachments != null && !attachments.isEmpty()) {
            line.put("attachments", attachments);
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
                    List<String> thinking = readThinking(map.get("thinking"));
                    PermissionRecord permission = readPermission(map.get("permission"));
                    AskUserRecord askUser = readAskUser(map.get("ask_user"));
                    List<ImageRecord> images = readImages(map.get("images"));
                    List<AttachmentRef> attachments = readAttachments(map.get("attachments"));
                    // 只带工具结果的消息本身没有文本内容，不能按 content 是否为空来过滤，
                    // 否则整条工具往返都会在恢复会话时被丢掉；审批/追问记录 content 为空但
                    // 字段非空，同样必须保留；只带思考块的 assistant 记录同理（仅展示用）；
                    // 只带图片/附件的用户消息 content 为空，同样必须保留。
                    boolean empty = (content == null || content.isEmpty())
                            && thinking.isEmpty()
                            && toolUses.isEmpty() && toolResults.isEmpty()
                            && permission == null && askUser == null
                            && images.isEmpty() && attachments.isEmpty();
                    if (!empty) {
                        messages.add(new SessionMessage(role, type,
                                content == null ? "" : content, ts, toolUses, toolResults,
                                permission, askUser, thinking, images, attachments));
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

    /**
     * 读取会话主日志的原始字节（回滚撤销用）；文件不存在返回 {@code null}，
     * 以便撤销时区分"空文件"与"本来没有文件"。读取失败抛 {@link IOException}。
     */
    public static byte[] readSessionBytes(String workDir, String sessionId) throws IOException {
        Path file = sessionFile(workDir, sessionId);
        if (file == null || !Files.exists(file)) return null;
        return Files.readAllBytes(file);
    }

    /**
     * 原子写入会话主日志原始字节（先写 {@code .tmp} 再替换）；{@code content == null}
     * 表示删除主日志文件（不存在则忽略）。失败抛 {@link IOException}。
     */
    public static void writeSessionBytes(String workDir, String sessionId, byte[] content) throws IOException {
        Path file = sessionFile(workDir, sessionId);
        if (file == null) throw new IOException("invalid session path");
        if (content == null) {
            Files.deleteIfExists(file);
            return;
        }
        Files.createDirectories(file.getParent());
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp-undo");
        try {
            Files.write(tmp, content, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            try {
                Files.move(tmp, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            try {
                Files.deleteIfExists(tmp);
            } catch (IOException ignored) {
                // best-effort cleanup
            }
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
     * 删除一个会话及其全部侧车（主日志、usage、changes、todos、meta），并回收仅被该会话
     * 引用的附件（桌面端功能 9「会话回收」）。
     *
     * <p>回收规则：
     * <ul>
     *   <li>删除前先读取本会话主日志引用的附件 id；删除后重新扫描其余会话日志；</li>
     *   <li>仅删除「本会话引用过 且 不再被任何其它会话引用」的附件（数据文件 +
     *       {@code <id>.json} sidecar），共享附件一律保留；</li>
     *   <li>若本会话主日志删除失败（被占用等），剩余会话引用扫描仍包含它，因此不会误删；</li>
     *   <li>主日志之外的 {@code .usage.jsonl}/{@code .changes.jsonl} 侧车不引用附件。</li>
     * </ul>
     * 归档仅写 {@code .meta.json} 标记、不删除日志，因此归档不会触发附件回收；只有真正
     * 删除会话（本方法，含过期清理）才回收。rewind/undo 只截断/恢复对话，不触碰附件文件。
     *
     * <p>参数为空时 no-op；返回是否真的删掉了至少一个会话文件。
     */
    public static boolean deleteSession(String workDir, String sessionId) {
        if (workDir == null || workDir.isBlank() || sessionId == null || sessionId.isBlank()) return false;
        // 删除前记下本会话引用的附件 id（主日志被删后无法再读）
        Set<String> ownedAttachments = referencedAttachmentIds(workDir, sessionId);
        Path baseDir = sessionsDir(workDir);
        boolean deleted = false;
        for (Path file : List.of(
                baseDir.resolve(sessionId + ".jsonl"),
                baseDir.resolve(sessionId + USAGE_SUFFIX),
                baseDir.resolve(sessionId + CHANGES_SUFFIX),
                baseDir.resolve(sessionId + ".todos.json"),
                baseDir.resolve(sessionId + META_SUFFIX),
                baseDir.resolve(sessionId + FORK_SUFFIX))) {
            try {
                deleted |= Files.deleteIfExists(file);
            } catch (IOException ignored) {
                // 尽力而为：单个文件删不掉不影响其余
            }
        }
        if (!ownedAttachments.isEmpty()) {
            Set<String> stillReferenced = collectReferencedAttachmentIds(workDir);
            Set<String> recyclable = new LinkedHashSet<>(ownedAttachments);
            recyclable.removeAll(stillReferenced);
            if (!recyclable.isEmpty()) {
                // 仅删除不再被任何会话引用的附件；共享附件（被其它会话引用）不在 recyclable 中
                new AttachmentStore(workDir).deleteAttachments(recyclable);
            }
        }
        return deleted;
    }

    // ---- Attachment reference scanning (desktop feature 9) ----

    /** 会话 JSONL 中出现的附件 id：64 位小写 sha256（可带 {@code .<ext>} 文件名后缀）。 */
    private static final Pattern ATTACHMENT_ID_IN_LOG = Pattern.compile("(?<![a-f0-9])([a-f0-9]{64})(?![a-f0-9])");

    /**
     * 扫描工作区全部会话主日志（{@code <workDir>/.mewcode/sessions/*.jsonl}，排除
     * {@code .usage.jsonl}/{@code .changes.jsonl} 侧车），收集所有被引用的附件 id
     * （孤儿清理与会话删除回收的引用集合）。
     *
     * <p>扫描方式：逐行对原始 JSON 文本匹配 64 位小写 sha256，因此同时兼容
     * {@code attachments[].id}、旧数据中可能出现的 {@code <id>.<ext>} 文件名引用或任意
     * 嵌套字段；内联 base64 图片里出现 64 位连续 hex 的概率可忽略，即使误命中只会导致
     * 「保守保留」而不会误删。任何日志读取失败都按「已收集的引用仍有效」处理，宁可少删。
     */
    public static Set<String> collectReferencedAttachmentIds(String workDir) {
        Set<String> ids = new LinkedHashSet<>();
        if (workDir == null || workDir.isBlank()) return ids;
        Path baseDir = sessionsDir(workDir);
        if (!Files.isDirectory(baseDir)) return ids;
        try (Stream<Path> stream = Files.list(baseDir)) {
            for (Path file : stream.toList()) {
                if (!Files.isRegularFile(file) || !isSessionLogFile(file)) continue;
                collectAttachmentIdsFromFile(file, ids);
            }
        } catch (IOException ignored) {
            // 尽力而为：已收集的引用仍然生效
        }
        return ids;
    }

    /**
     * 读取单个会话主日志引用的附件 id；会话不存在或参数为空时返回空集。
     */
    public static Set<String> referencedAttachmentIds(String workDir, String sessionId) {
        Set<String> ids = new LinkedHashSet<>();
        Path file = sessionFile(workDir, sessionId);
        if (file == null || !Files.isRegularFile(file)) return ids;
        collectAttachmentIdsFromFile(file, ids);
        return ids;
    }

    private static void collectAttachmentIdsFromFile(Path file, Set<String> out) {
        try (BufferedReader reader = Files.newBufferedReader(file, StandardCharsets.UTF_8)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isEmpty()) continue;
                Matcher matcher = ATTACHMENT_ID_IN_LOG.matcher(line);
                while (matcher.find()) {
                    out.add(matcher.group(1));
                }
            }
        } catch (IOException ignored) {
            // 尽力而为：忽略该文件剩余内容
        }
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
        return rebuildConversation(messages, defaultAttachmentStore());
    }

    /** 由调用方指定附件库（按工作目录解析附件字节）的恢复入口。 */
    public static ConversationManager rebuildConversation(List<SessionMessage> messages, String workDir) {
        return rebuildConversation(messages, attachmentStoreFor(workDir));
    }

    /** 由调用方指定附件库的恢复入口；附件字节缺失时跳过并记日志，不中断重建。 */
    public static ConversationManager rebuildConversation(List<SessionMessage> messages,
                                                           AttachmentStore attachmentStore) {
        AttachmentStore store = attachmentStore == null ? defaultAttachmentStore() : attachmentStore;
        BoundaryScan scan = findLastCompactBoundary(messages);
        if (!scan.found()) {
            return replay(messages, store);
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
            // 保留的尾巴要连同工具块、展示用思考块、图片与附件引用一起回放，否则压缩后恢复会话会缺掉调用链/思考块/图片/文件
            replay.add(new SessionMessage(k.role(), null, k.content(), 0L,
                    k.toolUses(), k.toolResults(), null, null, k.thinking(), k.images(),
                    k.attachments()));
        }
        replay.addAll(scan.after());
        return replay(replay, store);
    }

    private static ConversationManager replay(List<SessionMessage> messages) {
        return replay(messages, defaultAttachmentStore());
    }

    private static ConversationManager replay(List<SessionMessage> messages, AttachmentStore store) {
        ConversationManager conversation = new ConversationManager();
        for (SessionMessage msg : messages) {
            if (msg.isCompactBoundary()) continue; // never replay the raw boundary blob
            // 审批/追问是仅用于回放的互动记录，不是对话消息：跳过，避免变成 user 消息
            if (msg.isInteraction()) continue;
            com.mewcode.conversation.Message restored = toConversationMessage(msg, store);
            if (restored.getToolUses() != null && !restored.getToolUses().isEmpty()) {
                conversation.addAssistantMessageWithTools(restored.getContent(), restored.getToolUses());
            } else if (restored.getToolResults() != null && !restored.getToolResults().isEmpty()) {
                conversation.addToolResultsMessage(restored.getToolResults());
            } else if ("assistant".equals(msg.role())) {
                // 只有思考块、没有正文/工具块的 assistant 记录仅用于时间线展示，不能变成
                // 一条空 assistant 消息塞进模型历史（部分 provider 会拒绝空内容）。
                if (msg.content() != null && !msg.content().isEmpty()) {
                    conversation.addAssistantMessage(msg.content());
                }
            } else {
                AttachmentStore.Materialized materialized = materializeAttachments(msg, store);
                conversation.addUserMessage(msg.content(),
                        combineImages(msg.images(), materialized.images()),
                        materialized.files());
                if (msg.attachments() != null && !msg.attachments().isEmpty()) {
                    // 保留原始引用，后续再次落盘（压缩边界等）时仍以引用形式保存
                    conversation.getMessagesMutable()
                            .get(conversation.getMessagesMutable().size() - 1)
                            .setAttachments(new ArrayList<>(msg.attachments()));
                }
            }
        }
        return conversation;
    }

    /** 把落盘记录还原成内存中的对话消息，供恢复会话时重建历史。 */
    public static com.mewcode.conversation.Message toConversationMessage(SessionMessage msg) {
        return toConversationMessage(msg, defaultAttachmentStore());
    }

    /**
     * 把落盘记录还原成内存中的对话消息；附件引用按 {@code store} 物化，
     * 图片引用与内联图片合并（内联在前，附件在后），非图片引用还原成文件元数据。
     */
    public static com.mewcode.conversation.Message toConversationMessage(SessionMessage msg,
                                                                          AttachmentStore attachmentStore) {
        AttachmentStore store = attachmentStore == null ? defaultAttachmentStore() : attachmentStore;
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
        AttachmentStore.Materialized materialized = materializeAttachments(msg, store);
        List<ImageBlock> images = combineImages(msg.images(), materialized.images());
        if (!images.isEmpty()) {
            restored.setImages(images);
        }
        if (!materialized.files().isEmpty()) {
            restored.setFiles(materialized.files());
        }
        if (msg.attachments() != null && !msg.attachments().isEmpty()) {
            restored.setAttachments(new ArrayList<>(msg.attachments()));
        }
        // 思考块故意不回填：它只是时间线展示数据，signature 跨会话已失效，
        // 回传进模型历史会触发 provider 的 thinking 校验错误。
        return restored;
    }

    /**
     * 取一条落盘消息的全部图片：内联 {@code images} + 图片类附件引用物化后的字节。
     * 附件字节缺失时跳过并记日志；总数超过 {@link ImageBlock#MAX_IMAGES} 时截断。
     * 非图片文件引用不会进入这里（见 {@link #materializedFiles}）。
     */
    public static List<ImageBlock> materializedImages(SessionMessage msg, AttachmentStore attachmentStore) {
        if (msg == null) return List.of();
        AttachmentStore store = attachmentStore == null ? defaultAttachmentStore() : attachmentStore;
        return combineImages(msg.images(), materializeAttachments(msg, store).images());
    }

    /**
     * 取一条落盘消息的非图片文件附件：附件引用物化后的文件元数据（绝对路径、名称、类型、大小），
     * 按引用顺序、跳过缺失的字节；图片引用不会进入这里（见 {@link #materializedImages}）。
     */
    public static List<FileAttachment> materializedFiles(SessionMessage msg, AttachmentStore attachmentStore) {
        if (msg == null) return List.of();
        AttachmentStore store = attachmentStore == null ? defaultAttachmentStore() : attachmentStore;
        return materializeAttachments(msg, store).files();
    }

    /** 物化附件引用并记录缺失数量；refs 为空时不触碰磁盘。 */
    private static AttachmentStore.Materialized materializeAttachments(SessionMessage msg,
                                                                       AttachmentStore store) {
        if (msg == null || msg.attachments() == null || msg.attachments().isEmpty()) {
            return new AttachmentStore.Materialized(List.of(), List.of(), 0);
        }
        AttachmentStore.Materialized materialized = store.materialize(msg.attachments());
        if (materialized.missing() > 0) {
            System.err.println("[session] 附件字节缺失，已跳过 " + materialized.missing()
                    + " 个引用（session 记录仍保留引用）");
        }
        return materialized;
    }

    /** 内联图片在前、附件物化图片在后，总数不超过 {@link ImageBlock#MAX_IMAGES}。 */
    private static List<ImageBlock> combineImages(List<ImageRecord> inline, List<ImageBlock> fromRefs) {
        List<ImageBlock> out = new ArrayList<>(toImageBlocks(inline));
        if (fromRefs != null) {
            for (ImageBlock img : fromRefs) {
                if (out.size() >= ImageBlock.MAX_IMAGES) break;
                out.add(img);
            }
        }
        return List.copyOf(out);
    }

    private static AttachmentStore defaultAttachmentStore() {
        return attachmentStoreFor(System.getProperty("user.dir", "."));
    }

    private static AttachmentStore attachmentStoreFor(String workDir) {
        String dir = workDir == null || workDir.isBlank() ? System.getProperty("user.dir", ".") : workDir;
        return new AttachmentStore(dir);
    }

    /** 把内存中的对话消息转成压缩边界里保留的尾巴记录。 */
    public static KeepMessage toKeepMessage(com.mewcode.conversation.Message msg) {
        return new KeepMessage(msg.getRole(), msg.getContent(),
                toolUseRecords(msg), toolResultRecords(msg), thinkingRecords(msg),
                imageRecords(msg), attachmentRecords(msg));
    }

    /** 落盘图片记录 → 内存图片块；空/缺数据返回空列表。 */
    private static List<ImageBlock> toImageBlocks(List<ImageRecord> images) {
        if (images == null || images.isEmpty()) return List.of();
        List<ImageBlock> out = new ArrayList<>(images.size());
        for (ImageRecord r : images) {
            if (r != null && !r.data().isEmpty()) {
                out.add(new ImageBlock(r.mediaType(), r.data()));
            }
        }
        return List.copyOf(out);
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

    /** 读取展示用思考块；旧记录没有 thinking 字段或字段为空时返回空列表。 */
    private static List<String> readThinking(Object raw) {
        if (!(raw instanceof List<?> list)) return List.of();
        List<String> out = new ArrayList<>();
        for (Object item : list) {
            if (item instanceof String s && !s.isBlank()) out.add(s);
        }
        return List.copyOf(out);
    }

    /** 读取用户图片；旧记录没有 images 字段或字段为空时返回空列表。 */
    private static List<ImageRecord> readImages(Object raw) {
        if (!(raw instanceof List<?> list)) return List.of();
        List<ImageRecord> out = new ArrayList<>();
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> m)) continue;
            Object mediaType = m.get("media_type");
            Object data = m.get("data");
            if (mediaType instanceof String mt && data instanceof String d && !d.isEmpty()) {
                out.add(new ImageRecord(mt, d));
            }
        }
        return List.copyOf(out);
    }

    /** 读取用户附件引用；旧记录没有 attachments 字段或字段为空时返回空列表。 */
    private static List<AttachmentRef> readAttachments(Object raw) {
        if (!(raw instanceof List<?> list)) return List.of();
        List<AttachmentRef> out = new ArrayList<>();
        for (Object item : list) {
            if (!(item instanceof Map<?, ?> m)) continue;
            Object id = m.get("id");
            if (!(id instanceof String s) || s.isEmpty()) continue;
            Object mediaType = m.get("media_type");
            Object size = m.get("size");
            Object name = m.get("name");
            out.add(new AttachmentRef(
                    s,
                    mediaType instanceof String mt ? mt : "",
                    size instanceof Number n ? n.longValue() : 0L,
                    name instanceof String nm ? nm : ""));
        }
        return List.copyOf(out);
    }

    /** 归一展示用思考块文本：去 null、去空白项；旧记录没有该字段时得到空列表。 */
    private static List<String> normalizeThinking(List<String> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        List<String> out = new ArrayList<>(raw.size());
        for (String t : raw) {
            if (t != null && !t.isBlank()) out.add(t);
        }
        return List.copyOf(out);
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
                         SessionMessage firstUser = conversation.stream()
                                 .filter(m -> "user".equals(m.role()))
                                 .findFirst()
                                 .orElse(null);
                         String first = firstUser == null ? "" : firstUser.content();
                         // 只带附件的首条用户消息没有文本，标题按附件类型回退
                         // （「图片消息」/「文件消息」），避免会话列表出现空标题
                         // （firstMessage 仍保持原始内容）。
                         String titleFallback = first;
                         if (first.isBlank() && firstUser != null) {
                             titleFallback = fallbackTitle(firstUser);
                         }
                         SessionMeta meta = loadMeta(workDir, id);
                         String title = meta.title().isEmpty() ? titleFallback : meta.title();
                         sessions.add(new SessionInfo(id, first, conversation.size(),
                                 fileSize, branch, modTime, meta.pinned(), meta.archived(), title,
                                 loadForkInfo(workDir, id)));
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

    /**
     * 首条用户消息正文为空时的标题回退：带图片（内联图片或图片类附件引用）→
     * 「图片消息」；只带非图片文件附件 → 「文件消息」；两者都有时优先「图片消息」。
     */
    private static String fallbackTitle(SessionMessage firstUser) {
        boolean hasImage = !firstUser.images().isEmpty();
        boolean hasFile = false;
        for (AttachmentRef ref : firstUser.attachments()) {
            if (ref == null) continue;
            if (ref.mediaType().isEmpty() || ImageBlock.isAllowedMediaType(ref.mediaType())) {
                hasImage = true;
            } else {
                hasFile = true;
            }
        }
        if (hasImage) return "图片消息";
        if (hasFile) return "文件消息";
        return "";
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
