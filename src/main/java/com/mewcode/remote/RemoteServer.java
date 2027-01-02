package com.mewcode.remote;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.agent.AgentInteractionHandler;
import com.mewcode.agent.SubagentToolPolicy;
import com.mewcode.bot.BotChannel;
import com.mewcode.bot.BotException;
import com.mewcode.bot.BotManager;
import com.mewcode.bot.Inbound;
import com.mewcode.command.Command;
import com.mewcode.command.CommandContext;
import com.mewcode.command.CommandLoader;
import com.mewcode.command.CommandRegistry;
import com.mewcode.compact.ContextCompactor;
import com.mewcode.config.AppConfig;
import com.mewcode.config.ConfigLoader;
import com.mewcode.config.HookConfig;
import com.mewcode.config.McpServerConfig;
import com.mewcode.config.ProviderConfig;
import com.mewcode.config.SecurityYamlConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.conversation.FileAttachment;
import com.mewcode.conversation.ImageBlock;
import com.mewcode.conversation.Message;
import com.mewcode.filehistory.FileHistory;
import com.mewcode.hook.HookEngine;
import com.mewcode.llm.LlmClient;
import com.mewcode.llm.StreamEvent;
import com.mewcode.mcp.McpManager;
import com.mewcode.memory.MemoryConsolidator;
import com.mewcode.memory.MemoryManager;
import com.mewcode.memory.MemoryRecall;
import com.mewcode.obs.Metrics;
import com.mewcode.obs.ObsConfig;
import com.mewcode.obs.OtlpExporter;
import com.mewcode.obs.Tracer;
import com.mewcode.permission.PermissionChecker;
import com.mewcode.permission.PermissionMode;
import com.mewcode.permission.PermissionReply;
import com.mewcode.permission.PermissionResponse;
import com.mewcode.plan.PlanFile;
import com.mewcode.plugin.PluginManager;
import com.mewcode.prompt.PromptBuilder;
import com.mewcode.security.AuditLog;
import com.mewcode.security.CredentialStore;
import com.mewcode.security.RateLimiter;
import com.mewcode.security.TlsSupport;
import com.mewcode.session.AttachmentStore;
import com.mewcode.session.SessionManager;
import com.mewcode.session.SessionSearch;
import com.mewcode.skill.SkillCatalog;
import com.mewcode.skill.SkillForkHost;
import com.mewcode.subagent.AgentTool;
import com.mewcode.subagent.AgentLoader;
import com.mewcode.subagent.SubAgentTaskManager;
import com.mewcode.subagent.SubAgentSpec;
import com.mewcode.task.TaskList;
import com.mewcode.task.TaskTools;
import com.mewcode.teams.TeamManager;
import com.mewcode.terminal.TerminalFrames;
import com.mewcode.terminal.TerminalRegistry;
import com.mewcode.terminal.TerminalSession;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.impl.AskUserTool;
import com.mewcode.tool.impl.InstallSkillTool;
import com.mewcode.tool.impl.LoadSkillTool;
import com.mewcode.tool.impl.ToolSearchTool;
import com.mewcode.tui.dialog.AskUserDialog;
import com.mewcode.worktree.WorktreeManager;

import io.javalin.Javalin;
import io.javalin.http.Context;
import io.javalin.http.HttpResponseException;
import io.javalin.websocket.WsContext;

import com.mewcode.remote.protocol.ApprovalRegistry;
import com.mewcode.remote.protocol.EventCodec;
import com.mewcode.remote.protocol.EventEnvelope;
import com.mewcode.remote.protocol.JavalinSseSink;
import com.mewcode.remote.protocol.OriginPolicy;
import com.mewcode.remote.protocol.ServletSseSink;
import com.mewcode.remote.protocol.ServerToken;
import com.mewcode.remote.protocol.SessionHubs;
import com.mewcode.remote.protocol.SseHub;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BiConsumer;
import java.util.regex.Pattern;

/**
 * Remote Control 服务器，桥接 Agent 事件和 WebSocket 客户端。
 * Remote Control 服务：桥接 Agent 事件到 WebSocket，广播状态、传递用户消息。
 */
public class RemoteServer {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    static {
        // 通用文件附件通过 base64 JSON 上传：单个 20 MiB 文件编码后约 28 MB 字符串，
        // 超过 Jackson 默认 20,000,000 字符的字符串上限。请求体本身已由
        // MAX_REQUEST_BYTES（32 MiB）限流，这里将字符串上限放宽到 40 MB。
        MAPPER.getFactory().setStreamReadConstraints(
                com.fasterxml.jackson.core.StreamReadConstraints.builder()
                        .maxStringLength(40 * 1024 * 1024)
                        .build());
    }

    // ── 控制台日志 ────────────────────────────────────────────────────
    // 项目依赖 slf4j-nop，Javalin/Jetty 的日志全被丢掉；这里自己打关键事件。
    private static final java.time.format.DateTimeFormatter LOG_TIME =
            java.time.format.DateTimeFormatter.ofPattern("HH:mm:ss");

    private static void log(String fmt, Object... args) {
        System.out.printf("[%s] %s%n",
                java.time.LocalTime.now().format(LOG_TIME),
                args.length == 0 ? fmt : String.format(fmt, args));
    }

    // ── 配置 ──────────────────────────────────────────────────────────
    /** 活动 provider 列表。启动后可由 POST /config/reload 整体替换（不可变快照，volatile 保证可见性）。 */
    private volatile List<ProviderConfig> providers;
    /** 当前生效的 MCP / Hook 配置快照；POST /config/reload 会整体替换（volatile 保证可见性）。 */
    private volatile List<McpServerConfig> mcpConfigs;
    private volatile List<HookConfig> hookConfigs;
    private final String addr;
    /** 启动时解析出的配置文件路径（CLI 参数或 MEWCODE_CONFIG）；null 则复刻 ConfigLoader 默认搜索。 */
    private final String configPath;

    // ── 安全配置（v0.4.0：远程访问/TLS/审计/限流/敏感文件/插件信任/备份加密）────────
    private volatile SecurityYamlConfig securityConfig = new SecurityYamlConfig();
    /** 审计日志；null 表示关闭（security.audit_log: false）。 */
    private volatile AuditLog auditLog;
    /** 凭据存储（系统钥匙串 / DPAPI / 加密文件回退）；只暴露 get/put/delete/list 元数据。 */
    private final CredentialStore credentialStore = new CredentialStore();
    /** 非机器人 API 的限流器；0 表示关闭。 */
    private volatile RateLimiter apiRateLimiter = new RateLimiter(0);
    /** 机器人 webhook 入站限流：默认 60 次/分钟，可用 MEWCODE_BOT_RATE_LIMIT 覆盖。 */
    private final RateLimiter botRateLimiter = RateLimiter.forBotsFromEnvironment();
    private volatile boolean allowRemote;
    private volatile List<String> corsOrigins = List.of();
    private volatile String backupEncryptionPolicy = "optional";
    /** 正在提供服务的绑定地址/端口/TLS（用于审计与启动日志）。 */
    private volatile String activeBindHost = "127.0.0.1";
    private volatile int activePort;
    private volatile boolean tlsActive;
    /** 启动时生效的绑定参数（热重载不改变；CLI 覆盖也保留在启动快照里）。 */
    private volatile String startupBindHost;
    private volatile String startupTlsCert;
    private volatile String startupTlsKey;

    // ── 下行事件（SSE）与审批归属 ──────────────────────────────────────
    /** 每会话一个事件总线：活动会话唯一接收 publish，观察窗挂到指定会话。 */
    private final SessionHubs hubs = new SessionHubs(32, 4096);
    private SseHub hub = hubs.forSession("pending");
    private final ApprovalRegistry approvals = new ApprovalRegistry();
    /**
     * 待结算的审批/追问详情：收到请求事件时记下，结算时把记录追加进主会话日志。
     * 随请求一起快照 workDir/sessionId，结算线程（REST/WS）不依赖当前活动会话。
     */
    private final Map<String, PendingPermission> pendingPermissions = new ConcurrentHashMap<>();
    private final Map<String, PendingAsk> pendingQuestions = new ConcurrentHashMap<>();
    /**
     * 串行化结算：保证同一 id 只落盘一次，并让审批/追问记录排在 Agent 的后续记录之前
     * （先写 JSONL 再 complete future，Agent 线程被唤醒后追加的 tool_result 不会插队）。
     */
    private final Object settlementLock = new Object();
    /**
     * 切走的会话保留一份事件缓冲：切回来时原样重放，工具卡/追问卡/审批卡都还在。
     * 只在进程内有效；重启后回退到磁盘消息回放。
     */
    private final Map<String, List<EventEnvelope>> sessionBuffers = new ConcurrentHashMap<>();
    /**
     * 回滚撤销快照：进程内每个会话只保留最近一次回滚的撤销记录（再次回滚/新消息/切换会话即失效），
     * 重启后丢失。记录回滚前的原始会话字节、FileHistory 状态、受影响文件内容与目标会话 id。
     */
    private record RewindUndo(String token, String sessionId, byte[] sessionBytes,
                              FileHistory.State fileHistoryState, FileHistory history,
                              Map<String, byte[]> files) {}

    private final Map<String, RewindUndo> rewindUndos = new ConcurrentHashMap<>();
    private final ServerToken serverToken = ServerToken.fromEnvironment();
    /** 每会话一个终端进程；只有应用退出或显式关闭才回收（spec C3/C6）。 */
    private final TerminalRegistry terminals = TerminalRegistry.withPty4j();

    // ── Agent 核心组件 ────────────────────────────────────────────────
    private Agent agent;
    private ConversationManager conversation;
    private ToolRegistry registry;
    private volatile LlmClient client;
    private String sessionId;
    private FileHistory fileHistory;
    /** {@code fileHistory} 当前绑定的会话 id；sessionId 切换后两者必须同步（回滚靠它校验）。 */
    private String fileHistorySessionId;
    private PermissionChecker permChecker;
    /** 进入计划模式前的权限模式，ExitPlanMode 成功后恢复；远程模式此前从不落这个账，/plan 会永久困住会话。 */
    private PermissionMode prePlanMode = PermissionMode.DEFAULT;
    /** 启动时从配置 {@code permission_mode} 恢复的审批模式（仅 DEFAULT/ACCEPT_EDITS/BYPASS）。 */
    private final PermissionMode initialPermissionMode;

    // ── 流式状态 ──────────────────────────────────────────────────────
    private volatile boolean streaming;
    /**
     * 正在消费 Agent 事件的回合线程（handleUserMessage 等）。取消时<b>不</b>中断它：
     * 它要一直消费到 Agent 真正结束（LoopComplete），streaming 才释放。
     */
    private volatile Thread streamThread;
    private BlockingQueue<AgentEvent> agentQueue;
    /** 当前正在跑的 Agent 实例：WS cancel 必须取消它，而不是只中断消费事件的线程。 */
    private volatile Agent activeAgent;
    /**
     * 测试钩子 {@link #setAgentForTest} 注入过 Agent 时为 true：这类集成测试不配 provider，
     * 不应触发“未配置模型服务”的入口拦截（生产环境 agent 只由 initAgent 创建，不会置此标志）。
     */
    private volatile boolean agentInjectedForTest;
    /** 取消请求到达的时间戳（0 表示本轮未请求取消）；用于卡死兜底计时。 */
    private volatile long cancelRequestedAt;
    /**
     * 取消后等待 Agent 自行收尾的宽限。正常情况下取消会在工具级中断后 ~2s 内结束
     * （见 {@link StreamingExecutor#CANCEL_GRACE_MILLIS}）；超过本宽限仍无 LoopComplete
     * 说明有工具完全不响应中断，仅此时强制收尾，避免 stuck tool 永久占用 busy。
     */
    private static final long CANCEL_GRACE_LIMIT_MS = 10_000L;
    /** 消费事件的轮询切片：用短切片才能及时发现取消后的宽限超时，同时不拖延正常事件。 */
    private static final long CONSUME_POLL_MS = 500L;
    /**
     * 热重载与回合/压缩的互斥锁：回合启动、压缩、provider 替换都在此锁内完成，
     * 保证不会在回合执行中途换掉 client / protocol，也不会在压缩读取 provider 时换配置。
     */
    private final Object providerReloadLock = new Object();
    /**
     * 事件总线连续静默多久才判定这一轮卡死。
     * <p>要盖住"等首字"（大上下文几十秒）和"自动压缩先跑摘要调用"这两种正常静默；
     * 真正的死锁没有事件，10 分钟足够暴露，也不会把正常长回合误杀。
     */
    private static final long STREAM_SILENCE_LIMIT_MS = 10 * 60_000L;

    /**
     * HTTP 请求体上限。Javalin/Jetty 默认只有 1MB，而 {@code POST /messages} 允许携带
     * 最多 {@link ImageBlock#MAX_IMAGES} 张、每张解码后 ≤ {@link ImageBlock#MAX_BYTES} 的
     * base64 图片（编码后约 4×7MB≈28MB），所以把上限抬到 32MiB。
     * 单张超限或张数超限仍由 {@code ImagePayloads} 返回 400 {@code image_too_large} /
     * {@code too_many_images}；只有整个请求体超过 32MiB 才会被容器直接以 413 拒绝。
     */
    private static final long MAX_REQUEST_BYTES = 128L * 1024 * 1024;

    // ── 用量落账（Session Memory Task 6）──────────────────────────────
    // UsageEvent 的 input/output 是**本 run 累计值**（Agent.totalInput/totalOutput），
    // 落盘要折算成每轮增量，所以每次 agent.run 前把基线清零（见 resetUsageRun）。
    /** 本 run 已见到的累计输入 token；每次 agent.run 前清零。 */
    private int usageRunInput;
    /** 本 run 已见到的累计输出 token；每次 agent.run 前清零。 */
    private int usageRunOutput;
    /** 会话级用量采样序号：跨 run 单调递增，切换/恢复会话时从磁盘续号（见 resetSession）。 */
    private int usageTurn;

    // ── 可观测性（指标 / 链路 / OTLP 导出；见 com.mewcode.obs）─────────
    /** 观测配置，启动时由环境变量解析一次；MEWCODE_OBSERVABILITY=0 时全部记录为空操作。 */
    private final ObsConfig obsConfig = ObsConfig.fromEnv();
    /** 本地性能面板与 OTLP 指标来源；线程安全。 */
    private final Metrics obsMetrics = new Metrics(obsConfig.enabled());
    /** 近 N 条已完成 span 的环形缓冲（HTTP / agent.run / tool）。 */
    private final Tracer obsTracer = new Tracer(obsConfig.spanCapacity(), obsConfig.sampleRate(),
            obsConfig.enabled());
    /** OTLP 批量导出器；仅 run() 真实启动且配置了端点时创建。 */
    private volatile OtlpExporter otlpExporter;
    /** 当前 agent run 的根 span；在回合线程内创建与收尾（endStreaming 兜底收尾）。 */
    private volatile Tracer.Span obsRunSpan;
    /** toolId → 工具子 span；ToolResultEvent 到达时收尾。 */
    private final Map<String, Tracer.Span> obsToolSpans = new ConcurrentHashMap<>();
    /** 本轮 LLM 耗时起点（run 开始 / 上一条 UsageEvent / 上一个 TurnComplete）。 */
    private long obsLlmStartNs;
    /** 本轮 turn 耗时起点（run 开始 / 上一个 TurnComplete）。 */
    private long obsTurnStartNs;
    /** 本 run 已消费的累计 token 基线（UsageEvent 是 run 累计值）。 */
    private int obsLastUsageInput;
    private int obsLastUsageOutput;
    /** 观测端点自身与健康检查不计入 HTTP 指标/链路，避免面板接口污染统计。 */
    private static final Set<String> OBS_IGNORED_PATHS = Set.of(
            "/healthz", "/metrics", "/traces", "/diagnostics/crash", "/audit");
    /** Javalin Context 属性键：请求开始纳秒、当前 HTTP span、SSE 标记。 */
    private static final String ATTR_OBS_START_NS = "mewcode.obs.startNs";
    private static final String ATTR_OBS_SPAN = "mewcode.obs.span";
    private static final String ATTR_OBS_SSE = "mewcode.obs.sse";

    // ── 权限和 ask_user 的待决响应：全部归 ApprovalRegistry ───────────

    // ── 命令和功能模块 ────────────────────────────────────────────────
    /**
     * 默认先建一份内建注册表：生产路径由 {@code initAgent()} 覆盖；测试只走 {@link #buildApp()}
     * 启动 HTTP 时，{@code POST /sessions} 触发的 {@code resetSession} 也能正常广播 commands。
     */
    private CommandRegistry cmdRegistry = new CommandRegistry();
    private SkillCatalog skillCatalog;
    private MemoryManager memoryManager;
    private McpManager mcpManager;
    private TaskList taskList;
    private SubAgentTaskManager subAgentTaskManager;
    private TeamManager teamManager;
    private AskUserTool askUserTool;
    private final com.mewcode.todo.TodoStore todoStore = new com.mewcode.todo.TodoStore();
    private HookEngine hookEngine;
    private MemoryConsolidator memoryConsolidator;
    /** 已通知过模型的 Skill 名：skillDelta 只补新增项（镜像 TUI announcedSkills）。 */
    private final Set<String> announcedSkills = ConcurrentHashMap.newKeySet();
    /** 最近用过的工具名（供记忆召回选择器跳过其用法说明，镜像 TUI recentToolNames）。 */
    private static final int MAX_RECENT_TOOLS = 10;
    private final List<String> recentToolNames = new ArrayList<>();
    /** 当前注入 AgentTool 的 Agent 定义（内建 + 用户/项目自定义）；热重载时重读。 */
    private volatile Map<String, SubAgentSpec> agentSpecs = Map.of();

    private String instructionsContent = "";
    private String memoryContent = "";
    private volatile String mcpInstructions = "";
    /**
     * MCP 指令提醒的原文：提醒是内存消息、不写 JSONL，任何重建对话的路径（回滚 / resume / 切换会话）
     * 之后都要用它补注入一次；{@link #rearmMcpInstructionsIfMissing()} 负责按需排队。
     */
    private volatile String mcpInstructionSeed = "";
    /** 团队协调模式（启动值来自 enable_coordinator_mode；配置热重载可改，Agent 过滤器动态读取）。 */
    private volatile boolean enableCoordinatorMode;
    /** fork 子智能体禁用标志（启动值来自 enable_fork 取反；配置热重载同步 AgentTool）。 */
    private volatile boolean forkDisabled;
    /** 子智能体（Agent / Team）工具开关；默认开启，可通过 POST /subagents 热切换。 */
    private volatile boolean subagentsEnabled = true;
    /** 子智能体递归深度上限；启动值来自 max_subagent_depth（缺省 1，0 禁止派生，5 最大）。 */
    private volatile int maxSubagentDepth = 1;

    /** 设置递归深度上限（由 MewCode 启动路径与 POST /agents、配置热重载更新）。 */
    public void setMaxSubagentDepth(int maxSubagentDepth) {
        this.maxSubagentDepth = Math.max(0, Math.min(5, maxSubagentDepth));
    }

    public int getMaxSubagentDepth() { return maxSubagentDepth; }
    /** 当前生效的 hook 数量（HookEngine 不暴露数量；供 GET /config/current 与重载响应诊断）。 */
    private volatile int hooksCount;
    /** 最近一次 MCP 连接成功的服务器名（供 GET /config/current 与重载响应诊断）。 */
    private volatile List<String> mcpServerNames = List.of();
    /** 最近一次 MCP 连接失败信息（仅记录，不阻断重载；供诊断）。 */
    private volatile List<String> mcpErrors = List.of();
    /**
     * 工作区附件库数据文件总量上限（字节，桌面端功能 9）：启动值来自配置
     * {@code attachments.max_workspace_bytes}（缺省 500 MiB），配置热重载可更新。
     * 每次附件操作按当前值构造 {@link AttachmentStore}。
     */
    private volatile long attachmentMaxWorkspaceBytes = AttachmentStore.DEFAULT_MAX_WORKSPACE_BYTES;
    /**
     * 单会话引用附件总量上限（字节）：启动值来自配置 {@code attachments.max_session_bytes}
     * （缺省 200 MiB），配置热重载可更新。
     */
    private volatile long attachmentMaxSessionBytes = AttachmentStore.DEFAULT_MAX_SESSION_BYTES;

    /**
     * 沙箱配置（启动值来自配置 {@code sandbox} 节点；配置热重载可更新）。
     * {@code null} 表示未配置沙箱：沙箱关闭、按常规权限审批，行为与旧版本一致。
     */
    private volatile com.mewcode.config.SandboxYamlConfig sandboxConfig;

    /** 平台沙箱实例（{@code SandboxFactory.create()}；Windows 等不支持的平台为 null）。 */
    private volatile com.mewcode.sandbox.Sandbox sandboxInstance;

    /** 配置文件中的 proxy 原始节点（供设置页回显；生效值由 NetworkProxy 解析）。 */
    private volatile com.mewcode.config.ProxyYamlConfig proxyConfig;

    /** 启动时把配置里的 proxy 原始节点交给服务器，便于 GET /config/current 回显编辑。 */
    public void setProxyConfig(com.mewcode.config.ProxyYamlConfig proxyConfig) {
        this.proxyConfig = proxyConfig;
    }

    /** 机器人（IM 网关）运行时；null 表示未配置。热重载时整体替换。 */
    private volatile BotManager botManager;

    /** 启动/测试时注入机器人运行时（配置加载在 MewCode 与测试里完成）。 */
    public void setBotManager(BotManager botManager) {
        this.botManager = botManager;
    }

    // ── 机器人回合状态（单活动会话：同一时刻只允许一个 BotTurn） ──────────
    private static final String BOT_BUSY_REPLY = "当前有任务正在执行，请稍后再试";
    private static final String BOT_EMPTY_REPLY = "（本轮没有文本回复）";
    private static final String BOT_PERMISSION_NOTICE = "机器人模式暂不支持交互审批，请在桌面端操作";
    private static final String BOT_ASK_NOTICE = "机器人模式暂不支持交互追问，已自动跳过，请在桌面端操作";
    private final Object botTurnLock = new Object();
    private volatile BotTurn activeBotTurn;

    /** 一次机器人驱动的回合：收集流式文本 / 错误 / 自动审批提示，结束时回发到来源渠道。 */
    private static final class BotTurn {
        final BotManager manager;
        final BotChannel channel;
        final Inbound incoming;
        final StringBuilder reply = new StringBuilder();
        boolean permissionDenied;
        boolean askSkipped;
        boolean finalized;

        BotTurn(BotManager manager, BotChannel channel, Inbound incoming) {
            this.manager = manager;
            this.channel = channel;
            this.incoming = incoming;
        }
    }

    public RemoteServer(List<ProviderConfig> providers, List<McpServerConfig> mcpConfigs,
                        List<HookConfig> hookConfigs, String addr, boolean enableCoordinatorMode,
                        boolean forkDisabled) {
        this(providers, mcpConfigs, hookConfigs, addr, enableCoordinatorMode, forkDisabled, null);
    }

    /**
     * @param configPath 启动时读取的配置文件路径；热重载 {@code POST /config/reload} 会重新读取同一路径。
     *                   传 null 时与 {@link ConfigLoader#load(String)} 的默认候选一致（~/.mewcode 与 cwd）。
     */
    public RemoteServer(List<ProviderConfig> providers, List<McpServerConfig> mcpConfigs,
                        List<HookConfig> hookConfigs, String addr, boolean enableCoordinatorMode,
                        boolean forkDisabled, String configPath) {
        this(providers, mcpConfigs, hookConfigs, addr, enableCoordinatorMode, forkDisabled,
                configPath, PermissionMode.DEFAULT);
    }

    /**
     * @param configPath             启动时读取的配置文件路径（热重载复用同一路径）。
     * @param initialPermissionMode  启动审批模式；{@code null} 时按 {@link PermissionMode#DEFAULT}。
     */
    public RemoteServer(List<ProviderConfig> providers, List<McpServerConfig> mcpConfigs,
                        List<HookConfig> hookConfigs, String addr, boolean enableCoordinatorMode,
                        boolean forkDisabled, String configPath, PermissionMode initialPermissionMode) {
        this(providers, mcpConfigs, hookConfigs, addr, enableCoordinatorMode, forkDisabled,
                configPath, initialPermissionMode, true);
    }

    /**
     * @param subagentsEnabled 子智能体开关的初始值（来自配置 {@code enable_subagents}，缺省 true）。
     */
    public RemoteServer(List<ProviderConfig> providers, List<McpServerConfig> mcpConfigs,
                        List<HookConfig> hookConfigs, String addr, boolean enableCoordinatorMode,
                        boolean forkDisabled, String configPath, PermissionMode initialPermissionMode,
                        boolean subagentsEnabled) {
        this(providers, mcpConfigs, hookConfigs, addr, enableCoordinatorMode, forkDisabled,
                configPath, initialPermissionMode, subagentsEnabled,
                AttachmentStore.DEFAULT_MAX_WORKSPACE_BYTES,
                AttachmentStore.DEFAULT_MAX_SESSION_BYTES);
    }

    /**
     * 完整构造入口（桌面端功能 9 增加附件配额参数）。
     *
     * @param attachmentMaxWorkspaceBytes 工作区附件库数据文件总量上限（字节，来自配置
     *                                    {@code attachments.max_workspace_bytes}，缺省 500 MiB；
     *                                    非正数回退默认值）
     * @param attachmentMaxSessionBytes   单会话引用附件总量上限（字节，来自配置
     *                                    {@code attachments.max_session_bytes}，缺省 200 MiB；
     *                                    非正数回退默认值）
     */
    public RemoteServer(List<ProviderConfig> providers, List<McpServerConfig> mcpConfigs,
                        List<HookConfig> hookConfigs, String addr, boolean enableCoordinatorMode,
                        boolean forkDisabled, String configPath, PermissionMode initialPermissionMode,
                        boolean subagentsEnabled, long attachmentMaxWorkspaceBytes,
                        long attachmentMaxSessionBytes) {
        this(providers, mcpConfigs, hookConfigs, addr, enableCoordinatorMode, forkDisabled,
                configPath, initialPermissionMode, subagentsEnabled,
                attachmentMaxWorkspaceBytes, attachmentMaxSessionBytes, null);
    }

    /**
     * 完整构造入口（增加沙箱配置）。
     *
     * <p>开关参数 {@code enableCoordinatorMode} / {@code forkDisabled} / {@code subagentsEnabled}
     * 保存配置原始值；对外与运行时一律按有效值
     * （协调者 = 协调者 && 子智能体；fork = fork && 子智能体 && !有效协调者）归一化。
     *
     * @param sandboxConfig 配置 {@code sandbox} 节点；{@code null} 表示未配置（沙箱关闭、常规权限）
     */
    public RemoteServer(List<ProviderConfig> providers, List<McpServerConfig> mcpConfigs,
                        List<HookConfig> hookConfigs, String addr, boolean enableCoordinatorMode,
                        boolean forkDisabled, String configPath, PermissionMode initialPermissionMode,
                        boolean subagentsEnabled, long attachmentMaxWorkspaceBytes,
                        long attachmentMaxSessionBytes,
                        com.mewcode.config.SandboxYamlConfig sandboxConfig) {
        this.providers = providers == null ? List.of() : List.copyOf(providers);
        this.mcpConfigs = mcpConfigs == null ? List.of() : List.copyOf(mcpConfigs);
        this.hookConfigs = hookConfigs == null ? List.of() : List.copyOf(hookConfigs);
        this.addr = addr;
        this.enableCoordinatorMode = enableCoordinatorMode;
        this.forkDisabled = forkDisabled;
        this.configPath = configPath;
        this.initialPermissionMode = initialPermissionMode == null
                ? PermissionMode.DEFAULT : initialPermissionMode;
        this.subagentsEnabled = subagentsEnabled;
        this.attachmentMaxWorkspaceBytes = attachmentMaxWorkspaceBytes > 0
                ? attachmentMaxWorkspaceBytes : AttachmentStore.DEFAULT_MAX_WORKSPACE_BYTES;
        this.attachmentMaxSessionBytes = attachmentMaxSessionBytes > 0
                ? attachmentMaxSessionBytes : AttachmentStore.DEFAULT_MAX_SESSION_BYTES;
        this.sandboxConfig = sandboxConfig;
    }

    // ── 安全配置应用与审计辅助 ────────────────────────────────────────

    /**
     * 应用安全配置：TLS 校验、审计开关、非机器人 API 限流、敏感文件保护、插件信任、备份加密策略。
     * 启动时由 MewCode 调用，配置热重载时再次调用（TLS 绑定参数需重启生效）。
     */
    public void applySecurityConfig(SecurityYamlConfig sec) {
        SecurityYamlConfig s = sec == null ? new SecurityYamlConfig() : sec;
        if (!isBlank(s.getTlsCert()) || !isBlank(s.getTlsKey())) {
            TlsSupport.validate(s.getTlsCert(), s.getTlsKey());
        }
        this.securityConfig = s;
        this.allowRemote = s.allowRemoteEnabled();
        this.startupBindHost = s.getBindHost();
        this.startupTlsCert = s.getTlsCert();
        this.startupTlsKey = s.getTlsKey();
        this.corsOrigins = s.corsOriginList();
        this.backupEncryptionPolicy = s.backupEncryptionPolicy();
        this.auditLog = s.auditLogEnabled() ? new AuditLog() : null;
        long windowMs = s.rateLimitWindowSecondsValue() * 1000L;
        this.apiRateLimiter = new RateLimiter(s.rateLimitRequestsValue(), windowMs, System::currentTimeMillis);
        WorkspaceFileService.setProtectSensitiveFiles(s.protectSensitiveFilesEnabled());
        PluginManager.setTrustedPlugins(s.getPluginTrust());
    }

    /** 当前安全配置（只读视图）。 */
    public SecurityYamlConfig securityConfig() {
        return securityConfig;
    }

    /**
     * 热重载时应用可变安全项（审计/限流/敏感文件/插件信任/备份策略/CORS/白名单）；
     * 监听地址、allow_remote 绑定与 TLS 证书需重启生效，这里保持当前值不变。
     */
    private void applyReloadedSecurity(SecurityYamlConfig next) {
        SecurityYamlConfig s = next == null ? new SecurityYamlConfig() : next;
        boolean fileAllowRemote = s.allowRemoteEnabled();
        // 绑定地址、allow_remote 与 TLS 证书/私钥只随启动生效；热重载保留启动快照
        //（包括 --allow-remote / --tls-cert / --tls-key 的 CLI 覆盖），避免设置页显示漂移。
        s.setAllowRemote(allowRemote);
        s.setBindHost(startupBindHost);
        s.setTlsCert(startupTlsCert);
        s.setTlsKey(startupTlsKey);
        this.securityConfig = s;
        this.corsOrigins = s.corsOriginList();
        this.backupEncryptionPolicy = s.backupEncryptionPolicy();
        this.auditLog = s.auditLogEnabled() ? new AuditLog() : null;
        long windowMs = s.rateLimitWindowSecondsValue() * 1000L;
        this.apiRateLimiter = new RateLimiter(s.rateLimitRequestsValue(), windowMs, System::currentTimeMillis);
        WorkspaceFileService.setProtectSensitiveFiles(s.protectSensitiveFilesEnabled());
        PluginManager.setTrustedPlugins(s.getPluginTrust());
        if (fileAllowRemote != allowRemote) {
            log("security.allow_remote 变更需重启生效（当前=%s，配置=%s）", allowRemote, fileAllowRemote);
        }
    }

    /** 安全状态（脱敏，不含 TLS 私钥路径）。用于 /config/current、/config/reload 与设置页展示。 */
    private Map<String, Object> securityWire() {
        SecurityYamlConfig s = securityConfig;
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("allowRemote", allowRemote);
        m.put("bindHost", activeBindHost);
        m.put("tlsEnabled", tlsActive);
        m.put("tlsConfigured", !isBlank(s.getTlsCert()) && !isBlank(s.getTlsKey()));
        m.put("auditLog", s.auditLogEnabled());
        m.put("rateLimitRequests", s.rateLimitRequestsValue());
        m.put("rateLimitWindowSeconds", s.rateLimitWindowSecondsValue());
        m.put("pluginTrust", s.getPluginTrust() == null ? List.of("**") : s.pluginTrustList());
        m.put("backupEncryption", backupEncryptionPolicy);
        m.put("protectSensitiveFiles", s.protectSensitiveFilesEnabled());
        m.put("corsOrigins", s.corsOriginList());
        return m;
    }

    private void audit(String event, String actor, String ip, Map<String, ?> detail) {
        AuditLog a = auditLog;
        if (a == null) return;
        a.record(event, actor, ip, detail == null ? Map.of() : detail);
    }

    private void auditCtx(String event, Context ctx, Map<String, ?> detail) {
        AuditLog a = auditLog;
        if (a == null) return;
        a.record(event, authorized(ctx) ? "bearer" : "none", clientIp(ctx), detail == null ? Map.of() : detail);
    }

    private void auditReloadFail(Context ctx, String code) {
        audit("config.reload", "bearer", clientIp(ctx),
                Map.of("outcome", "failed", "error", code));
    }

    /** 敏感文件保护触发：审计记录路径与原因，不记录文件内容。 */
    private void auditSecurityViolation(Context ctx, String path, String error) {
        audit("security.violation", authorized(ctx) ? "bearer" : "none", clientIp(ctx),
                Map.of("outcome", "failed", "error", error, "path", path == null ? "" : path));
    }

    private static String clientIp(Context ctx) {
        try {
            return ctx.req().getRemoteAddr();
        } catch (RuntimeException e) {
            return "";
        }
    }

    private static boolean isBlank(String s) {
        return s == null || s.isBlank();
    }

    /**
     * 解析实际绑定地址：CLI/地址里的 host 优先于 security.bind_host，缺省回环；
     * 非回环地址必须 allow_remote / --allow-remote，否则拒绝启动并记录 remote.bind_denied。
     */
    private String resolveBindHost(String requestedAddr) {
        String host = null;
        String addrHost = parseHost(requestedAddr);
        if (addrHost != null && !addrHost.isBlank()) {
            host = addrHost;
        } else if (securityConfig.getBindHost() != null && !securityConfig.getBindHost().isBlank()) {
            host = securityConfig.getBindHost().trim();
        }
        if (host == null || host.isBlank()) {
            return allowRemote ? "0.0.0.0" : "127.0.0.1";
        }
        boolean loopback = "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host)
                || "::1".equals(host) || "[::1]".equals(host);
        if (loopback) return host;
        if (!allowRemote) {
            audit("remote.bind_denied", "none", null,
                    Map.of("outcome", "failed", "error", "allow_remote_required", "bind", host));
            throw new IllegalArgumentException(
                    "拒绝绑定非回环地址 " + host + "：请开启 allow_remote（security.allow_remote: true 或 --allow-remote）");
        }
        return host;
    }

    private static String parseHost(String addr) {
        if (addr == null) return null;
        String a = addr.trim();
        if (a.startsWith("[")) {
            int end = a.indexOf(']');
            if (end > 0) return a.substring(1, end);
        }
        int idx = a.lastIndexOf(':');
        if (idx <= 0) return null;
        return a.substring(0, idx);
    }

    /**
     * Origin 校验：默认只放行回环来源（防 DNS rebinding/浏览器扩展）；allow_remote 开启后
     * 额外放行与请求 Host 同源的页面、bind host 本身、以及 cors_origins 白名单。
     */
    private boolean originAllowed(String origin, String hostHeader) {
        if (OriginPolicy.isAllowed(origin)) return true;
        if (!allowRemote) return false;
        if (origin == null || origin.isBlank()) return true;
        for (String allowed : corsOrigins) {
            if (allowed != null && allowed.equalsIgnoreCase(origin)) return true;
        }
        try {
            String oh = java.net.URI.create(origin).getHost();
            if (oh == null) return false;
            String hh = hostHeader == null ? "" : hostHeader.trim();
            if (hh.startsWith("[")) {
                int e = hh.indexOf(']');
                if (e > 0) hh = hh.substring(0, e);
            } else {
                int c = hh.lastIndexOf(':');
                if (c > 0) hh = hh.substring(0, c);
            }
            if (!hh.isEmpty() && oh.equalsIgnoreCase(hh)) return true;
            return oh.equalsIgnoreCase(activeBindHost) || oh.equalsIgnoreCase(securityConfig.getBindHost());
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    /**
     * GET /audit：查询审计日志。query 参数 limit（1..500，默认 100）、before（毫秒时间戳，只返回更早记录）。
     * 响应 {ok:true, entries:[...], total:N}。
     */
    private void handleAudit(Context ctx) {
        AuditLog a = auditLog;
        if (a == null) {
            ctx.json(Map.of("ok", true, "entries", List.of(), "total", 0));
            return;
        }
        int limit = 100;
        String rawLimit = ctx.queryParam("limit");
        if (rawLimit != null && !rawLimit.isBlank()) {
            try {
                limit = Integer.parseInt(rawLimit.trim());
            } catch (NumberFormatException ignored) {
                limit = 100;
            }
        }
        Long before = null;
        String rawBefore = ctx.queryParam("before");
        if (rawBefore != null && !rawBefore.isBlank()) {
            try {
                before = Long.parseLong(rawBefore.trim());
            } catch (NumberFormatException e) {
                jsonError(ctx, 400, "invalid_request", "before 必须是毫秒时间戳");
                return;
            }
        }
        List<Map<String, Object>> entries = a.tail(limit, before);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("entries", entries);
        body.put("total", a.count());
        ctx.json(body);
    }

    // ────────────────────────────────────────────────────────────────────
    // 可观测性（/metrics、/traces、/diagnostics/crash 与请求/事件埋点）
    // ────────────────────────────────────────────────────────────────────

    private static boolean isObsSseRequest(Context ctx) {
        return "GET".equalsIgnoreCase(ctx.method().name()) && "/events".equals(ctx.path());
    }

    private static boolean isObsIgnoredPath(String path) {
        return path != null && OBS_IGNORED_PATHS.contains(path);
    }

    /** Javalin before 钩子：为普通请求计时/建 span，为 SSE 只维护在途连接计数。 */
    private void observeRequestStart(Context ctx) {
        if (!obsConfig.enabled()) {
            return;
        }
        try {
            String path = ctx.path();
            if (isObsIgnoredPath(path)) {
                return;
            }
            if (isObsSseRequest(ctx)) {
                // SSE 连接可能存活数小时：只统计在途连接数，不产生长耗时 span / HTTP 耗时分母
                obsMetrics.sseOpened();
                ctx.attribute(ATTR_OBS_SSE, Boolean.TRUE);
                return;
            }
            obsMetrics.httpStarted();
            ctx.attribute(ATTR_OBS_START_NS, System.nanoTime());
            Tracer.Span span = obsTracer.newTrace(ctx.method().name() + " " + path);
            ctx.attribute(ATTR_OBS_SPAN, span);
        } catch (Throwable t) {
            // 观测绝不能影响主流程
            log("可观测性 before 记录失败: %s", t.getMessage());
        }
    }

    /** Javalin after 钩子：404/401/403/429/500 等最终状态都会被统计（异常已由 ERROR 阶段映射）。 */
    private void observeRequestEnd(Context ctx) {
        if (!obsConfig.enabled()) {
            return;
        }
        try {
            String path = ctx.path() == null ? "/" : ctx.path();
            if (isObsIgnoredPath(path)) {
                return;
            }
            if (isObsSseRequest(ctx)) {
                if (Boolean.TRUE.equals(ctx.attribute(ATTR_OBS_SSE))) {
                    obsMetrics.sseClosed();
                }
                return;
            }
            Object startNsObj = ctx.attribute(ATTR_OBS_START_NS);
            double durationMs = 0.0;
            if (startNsObj instanceof Long startNs) {
                durationMs = Math.max(0.0, (System.nanoTime() - startNs) / 1_000_000.0);
            }
            int status = 500;
            try {
                status = ctx.status().getCode();
            } catch (Throwable ignored) {
                // 状态不可读时按 500 记，避免丢请求
            }
            String method = ctx.method().name();
            // 全局 after 钩子本身的路由模板是 "*"，此时 matchedPath() 已被覆盖为 "*"；
            // endpointHandlerPath() 保留真正命中的端点模板，未命中端点（如 401/404）为空则回退到实际 path。
            String matched = null;
            try {
                matched = ctx.endpointHandlerPath();
            } catch (RuntimeException ignored) {
                // 极端情况下不可读：回退到实际 path
            }
            // 鉴权失败等异常路径没有命中业务端点，endpointHandlerPath() 可能停留在 before/error 的 "*"。
            String route = (matched == null || matched.isBlank() || "*".equals(matched)) ? path : matched;
            if (route.isBlank()) {
                route = "/";
            }
            obsMetrics.recordHttp(method, route, status, durationMs);
            Object spanObj = ctx.attribute(ATTR_OBS_SPAN);
            if (spanObj instanceof Tracer.Span span) {
                span.name(method + " " + route);
                span.attribute("http.method", method);
                span.attribute("http.route", route);
                span.attribute("http.status_code", status);
                span.attribute("http.duration_ms", Math.round(durationMs * 1000.0) / 1000.0);
                obsTracer.endSpan(span);
            }
        } catch (Throwable t) {
            log("可观测性 after 记录失败: %s", t.getMessage());
        }
    }

    /** GET /metrics：完整指标快照 + span 缓冲摘要（明细走 /traces）。 */
    private void handleMetrics(Context ctx) {
        try {
            Map<String, Object> body = obsMetrics.snapshot();
            Map<String, Object> spans = new LinkedHashMap<>();
            spans.put("count", obsTracer.size());
            spans.put("capacity", obsTracer.capacity());
            spans.put("sampleRate", obsTracer.sampleRate());
            spans.put("enabled", obsTracer.isEnabled());
            body.put("spans", spans);
            ctx.json(body);
        } catch (RuntimeException e) {
            log("读取指标失败: %s", e.getMessage());
            jsonError(ctx, 500, "metrics_failed", "无法生成指标快照");
        }
    }

    /** GET /traces?limit=N：最近 spans（时间倒序，默认 100，上限 500）。 */
    private void handleTraces(Context ctx) {
        try {
            int limit = parseObsLimit(ctx.queryParam("limit"), 100, 1, 500);
            List<Map<String, Object>> spans = obsTracer.recentSpans(limit);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("ok", true);
            body.put("limit", limit);
            body.put("total", obsTracer.size());
            body.put("capacity", obsTracer.capacity());
            body.put("sampleRate", obsTracer.sampleRate());
            body.put("enabled", obsTracer.isEnabled());
            body.put("spans", spans);
            ctx.json(body);
        } catch (RuntimeException e) {
            log("读取 traces 失败: %s", e.getMessage());
            jsonError(ctx, 500, "traces_failed", "无法读取链路数据");
        }
    }

    /** GET /diagnostics/crash?limit=N：cwd/.mewcode/crash.log 的最近记录（无文件返回空）。 */
    private void handleDiagnosticsCrash(Context ctx) {
        int limit = parseObsLimit(ctx.queryParam("limit"), 20, 1, 100);
        Path logPath = resolveCrashLogPath();
        boolean exists = Files.isRegularFile(logPath);
        List<Map<String, Object>> all = exists ? readCrashEntries(logPath) : List.of();
        int total = all.size();
        int from = Math.max(0, total - limit);
        List<Map<String, Object>> tail = new ArrayList<>(all.subList(from, total));
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("exists", exists);
        body.put("path", ".mewcode/crash.log");
        body.put("total", total);
        body.put("count", tail.size());
        body.put("entries", tail);
        ctx.json(body);
    }

    /**
     * 定位 crash.log：优先 user.dir/.mewcode/crash.log（与 SessionManager 等工作目录用法一致，
     * 测试里 user.dir 被重定向到临时目录也能读到），不存在时回退到进程 cwd 的相对路径。
     */
    private static Path resolveCrashLogPath() {
        String userDir = System.getProperty("user.dir");
        if (userDir != null && !userDir.isBlank()) {
            Path candidate = Path.of(userDir, ".mewcode", "crash.log");
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
        }
        return Path.of(".mewcode", "crash.log");
    }

    private static int parseObsLimit(String raw, int fallback, int min, int max) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        try {
            int v = Integer.parseInt(raw.trim());
            return Math.max(min, Math.min(max, v));
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    /**
     * 解析 crash.log：每条记录以 "[yyyy-MM-dd'T'HH:mm:ss] " 开头，后续无时间戳的行（堆栈）归入上一条。
     * 坏行/坏文件容错，只返回能解析的记录。
     */
    private static List<Map<String, Object>> readCrashEntries(Path logPath) {
        List<Map<String, Object>> entries = new ArrayList<>();
        try {
            List<String> lines = Files.readAllLines(logPath, StandardCharsets.UTF_8);
            String timestamp = null;
            StringBuilder text = new StringBuilder();
            for (String line : lines) {
                String ts = crashLineTimestamp(line);
                if (ts != null) {
                    if (timestamp != null) {
                        entries.add(crashEntry(timestamp, text.toString()));
                    }
                    timestamp = ts;
                    text.setLength(0);
                    String rest = line.substring(ts.length() + 3);
                    text.append(rest);
                } else if (timestamp != null) {
                    if (text.length() > 0) {
                        text.append('\n');
                    }
                    text.append(line);
                }
            }
            if (timestamp != null) {
                entries.add(crashEntry(timestamp, text.toString()));
            }
        } catch (Exception ignored) {
            // 文件不可读/编码异常：返回空列表，不把诊断错误抛给客户端
        }
        return entries;
    }

    private static Map<String, Object> crashEntry(String timestamp, String text) {
        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("timestamp", timestamp);
        entry.put("text", text);
        return entry;
    }

    /** 识别 CrashLog 记录行 "[yyyy-MM-dd'T'HH:mm:ss] ..." 的时间戳；非记录行返回 null。 */
    private static String crashLineTimestamp(String line) {
        if (line == null || line.length() < 22 || line.charAt(0) != '[' || line.charAt(20) != ']') {
            return null;
        }
        String ts = line.substring(1, 20);
        if (ts.charAt(4) != '-' || ts.charAt(7) != '-' || ts.charAt(10) != 'T'
                || ts.charAt(13) != ':' || ts.charAt(16) != ':') {
            return null;
        }
        for (int i = 0; i < ts.length(); i++) {
            char c = ts.charAt(i);
            if (i == 4 || i == 7 || i == 10 || i == 13 || i == 16) {
                continue;
            }
            if (c < '0' || c > '9') {
                return null;
            }
        }
        return ts;
    }

    /** 启动 OTLP 批量导出（仅在配置了 MEWCODE_OTLP_ENDPOINT 且观测开启时）。 */
    private void startObservability() {
        if (!obsConfig.enabled() || obsConfig.otlpEndpoint() == null) {
            return;
        }
        try {
            OtlpExporter exporter = new OtlpExporter(obsConfig.otlpEndpoint(),
                    obsConfig.serviceName(), obsMetrics, obsTracer);
            exporter.start();
            otlpExporter = exporter;
            if (exporter.isActive()) {
                log("OTLP 导出已启用 endpoint=%s service=%s interval=10s",
                        obsConfig.otlpEndpoint(), obsConfig.serviceName());
            }
        } catch (RuntimeException e) {
            log("OTLP 导出启动失败: %s", e.getMessage());
        }
    }

    /**
     * 收尾当前 run 的根 span 并清理未匹配到 ToolResult 的悬挂工具 span；可重复调用。
     */
    private void finishRunSpan(int totalTurns, double elapsedSeconds, boolean cancelled) {
        Tracer.Span span = obsRunSpan;
        if (span == null || span.isEnded()) {
            return;
        }
        span.attribute("turns", totalTurns);
        span.attribute("elapsed_ms", Math.round(Math.max(0.0, elapsedSeconds) * 1000.0));
        span.attribute("cancelled", cancelled);
        span.attribute("session.id", sessionId == null ? "" : sessionId);
        obsTracer.endSpan(span);
        if (!obsToolSpans.isEmpty()) {
            for (Tracer.Span toolSpan : obsToolSpans.values()) {
                if (toolSpan != null && !toolSpan.isEnded()) {
                    toolSpan.attribute("tool.abandoned", true);
                    obsTracer.endSpan(toolSpan);
                }
            }
            obsToolSpans.clear();
        }
        if (obsRunSpan == span) {
            obsRunSpan = null;
        }
    }

    /** 消费到 ToolResultEvent 时：收尾对应工具 span 并记录工具指标（elapsed 为秒）。 */
    private void recordToolObservation(String toolName, String toolId, boolean isError,
            double elapsedSeconds) {
        double elapsedMs = Math.max(0.0, elapsedSeconds * 1000.0);
        Tracer.Span toolSpan = toolId == null ? null : obsToolSpans.remove(toolId);
        if (toolSpan != null) {
            toolSpan.attribute("tool.name", toolName == null ? "unknown" : toolName);
            toolSpan.attribute("tool.is_error", isError);
            toolSpan.attribute("tool.elapsed_ms", Math.round(elapsedMs * 1000.0) / 1000.0);
            toolSpan.attribute("session.id", sessionId == null ? "" : sessionId);
            obsTracer.endSpan(toolSpan);
        }
        obsMetrics.recordTool(toolName, elapsedMs, isError);
    }

    /**
     * 消费到 UsageEvent 时记录 LLM 调用耗时与 token 增量。UsageEvent 的 token 是本 run 累计值，
     * 这里与上次累计值做差；LLM 耗时起点为 run 开始 / 上一条 UsageEvent / 上一个 TurnComplete。
     */
    private void recordLlmObservation(int cumulativeInput, int cumulativeOutput) {
        int input = Math.max(0, cumulativeInput);
        int output = Math.max(0, cumulativeOutput);
        int deltaIn = Math.max(0, input - obsLastUsageInput);
        int deltaOut = Math.max(0, output - obsLastUsageOutput);
        obsLastUsageInput = input;
        obsLastUsageOutput = output;
        long nowNs = System.nanoTime();
        double llmMs = Math.max(0.0, (nowNs - obsLlmStartNs) / 1_000_000.0);
        obsLlmStartNs = nowNs;
        obsMetrics.recordLlmCall(llmMs, deltaIn, deltaOut);
    }

    /** 消费到 TurnComplete 时记录本轮耗时；下一轮 LLM 计时从本轮结束起算（工具执行不计入 LLM）。 */
    private void recordTurnObservation() {
        long nowNs = System.nanoTime();
        double turnMs = Math.max(0.0, (nowNs - obsTurnStartNs) / 1_000_000.0);
        obsTurnStartNs = nowNs;
        obsLlmStartNs = nowNs;
        obsMetrics.recordTurn(turnMs);
    }

    /** 消费到 ErrorEvent 时：计一次 LLM 错误与 turn 错误（不伪造成功调用次数）。 */
    private void recordAgentErrorObservation() {
        obsMetrics.recordLlmError();
        obsMetrics.recordTurnError();
    }

    // ────────────────────────────────────────────────────────────────────
    // 凭据存储（/credentials）：仅返回元数据，绝不回显密钥
    // ────────────────────────────────────────────────────────────────────

    /** GET /credentials：{ok, backend, available, stored:[providerId...]}；绝不包含密钥。 */
    private void handleCredentialsList(Context ctx) {
        try {
            ctx.json(credentialsWire());
        } catch (RuntimeException e) {
            credentialError(ctx, 500, "credential_store_error", "无法读取凭据存储");
        }
    }

    /** PUT /credentials/{id}：body {"apiKey":"..."} 保存/覆盖密钥；审计 detail 不含密钥。 */
    private void handleCredentialPut(Context ctx) {
        String ip = clientIp(ctx);
        String providerId = ctx.pathParam("id");
        if (!CredentialStore.isValidProviderId(providerId)) {
            audit("credential.set", "bearer", ip, Map.of(
                    "outcome", "failed", "error", "invalid_provider_id"));
            credentialError(ctx, 400, "invalid_provider_id", "providerId 仅允许 [A-Za-z0-9._-]+");
            return;
        }
        Map<?, ?> payload = readJsonObject(ctx);
        if (payload == null) {
            audit("credential.set", "bearer", ip, Map.of(
                    "outcome", "failed", "error", "invalid_request", "provider", providerId));
            credentialError(ctx, 400, "invalid_request", "请求体必须是 JSON 对象，例如 {\"apiKey\":\"...\"}");
            return;
        }
        Object rawKey = payload.get("apiKey");
        String apiKey = rawKey == null ? null : String.valueOf(rawKey);
        if (apiKey == null || apiKey.isBlank()) {
            audit("credential.set", "bearer", ip, Map.of(
                    "outcome", "failed", "error", "empty_api_key", "provider", providerId));
            credentialError(ctx, 400, "empty_api_key", "apiKey 不能为空");
            return;
        }
        try {
            credentialStore.put(providerId, apiKey);
            String backend = credentialStore.backend();
            audit("credential.set", "bearer", ip, Map.of(
                    "outcome", "ok", "provider", providerId, "backend", backend));
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("ok", true);
            body.put("provider", providerId);
            body.put("backend", backend);
            body.put("available", credentialStore.available());
            body.put("stored", credentialStore.list());
            ctx.json(body);
        } catch (RuntimeException e) {
            audit("credential.set", "bearer", ip, Map.of(
                    "outcome", "failed", "error", "store_error", "provider", providerId));
            credentialError(ctx, 500, "credential_store_error", "无法写入凭据存储");
        }
    }

    /** DELETE /credentials/{id}：幂等；deleted=false 表示原本未存。审计不含密钥。 */
    private void handleCredentialDelete(Context ctx) {
        String ip = clientIp(ctx);
        String providerId = ctx.pathParam("id");
        if (!CredentialStore.isValidProviderId(providerId)) {
            audit("credential.delete", "bearer", ip, Map.of(
                    "outcome", "failed", "error", "invalid_provider_id"));
            credentialError(ctx, 400, "invalid_provider_id", "providerId 仅允许 [A-Za-z0-9._-]+");
            return;
        }
        try {
            boolean deleted = credentialStore.delete(providerId);
            String backend = credentialStore.backend();
            audit("credential.delete", "bearer", ip, Map.of(
                    "outcome", "ok", "provider", providerId, "deleted", deleted, "backend", backend));
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("ok", true);
            body.put("provider", providerId);
            body.put("deleted", deleted);
            body.put("backend", backend);
            body.put("available", credentialStore.available());
            body.put("stored", credentialStore.list());
            ctx.json(body);
        } catch (RuntimeException e) {
            audit("credential.delete", "bearer", ip, Map.of(
                    "outcome", "failed", "error", "store_error", "provider", providerId));
            credentialError(ctx, 500, "credential_store_error", "无法写入凭据存储");
        }
    }

    /** GET /credentials 的响应体：只有元数据与已存 providerId 列表，绝不含密钥。 */
    private Map<String, Object> credentialsWire() {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("backend", credentialStore.backend());
        body.put("available", credentialStore.available());
        body.put("stored", credentialStore.list());
        return body;
    }

    /** /credentials 业务错误响应：{ok:false, error, message}（401 仍由全局 before 钩子返回纯文本）。 */
    private static void credentialError(Context ctx, int status, String error, String message) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", false);
        body.put("error", error);
        if (message != null && !message.isBlank()) body.put("message", message);
        ctx.status(status).json(body);
    }

    /**
     * GET /config/current 的 providers 脱敏列表：只给元数据、apiKeyEnv 与 hasStoredKey，
     * 绝不输出 api_key（含明文或解析后的密钥）。
     */
    private List<Map<String, Object>> providersWire(List<ProviderConfig> current) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (current == null) return out;
        for (ProviderConfig p : current) {
            if (p == null) continue;
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("name", p.getName());
            item.put("protocol", p.getProtocol());
            item.put("baseUrl", p.getBaseUrl());
            item.put("model", p.getModel());
            item.put("models", providerModels(p));
            item.put("availableModels", p.getAvailableModels());
            item.put("apiKeyEnv", p.getApiKeyEnv());
            item.put("apiKeyStored", p.isApiKeyStored());
            item.put("hasStoredKey", p.hasStoredKey());
            item.put("thinking", p.isThinking());
            item.put("reasoningEffort", p.resolvedReasoningEffort());
            item.put("contextWindow", p.resolvedContextWindow());
            item.put("maxOutputTokens", p.resolvedMaxOutputTokens());
            out.add(item);
        }
        return out;
    }

    /**
     * 启动 HTTP + WebSocket 服务器。
     * 初始化 Agent 后监听指定地址，阻塞直到服务器关闭。
     */
    public void run() throws Exception {
        // 初始化 Agent（复刻 TUI 的 initializeProvider 流程）
        initAgent();
        // MCP 服务器后台连接：npx 冷启动常要几十秒，不能挡住端口绑定（桌面端要求 5 秒内出窗口）。
        // 连上后工具增量注册，事件走 SSE 缓冲区重放，不丢。
        Thread.startVirtualThread(() -> {
            try {
                initMcpServers();
            } catch (Throwable e) {
                System.err.println("MCP init failed: " + e);
            }
        });

        // 解析监听地址（格式 ":18888" 或 "0.0.0.0:18888"）；非回环绑定需 allow_remote
        int port = parsePort(addr);
        String host = resolveBindHost(addr);
        boolean tls = !isBlank(securityConfig.getTlsCert()) && !isBlank(securityConfig.getTlsKey());

        // 下行只走 SSE；WebSocket 只保留上行指令（见 docs/02-protocol/transport.md §3）
        hub = hubs.forSession(sessionId);

        // 启动不自动新建会话：工作目录里有历史就打开最近一个；一个都没有才用 initAgent 建的
        // 空会话（它在第一条消息落盘前不会出现在列表里）。新建只能由 POST /sessions 触发。
        String startDir = System.getProperty("user.dir");
        var existingSessions = SessionManager.listSessions(startDir);
        if (!existingSessions.isEmpty()) {
            String latestId = existingSessions.get(0).id();
            var history = SessionManager.loadSession(startDir, latestId);
            if (!history.isEmpty()) {
                switchToSession(latestId, history);
            }
        }
        if (hub.latestSeq() == 0) {
            publish("commands", buildCommandList());
        }


        // 启动 HTTP + WebSocket（路由构建抽到 buildApp，测试可直接起临时端口复用真实路由）
        Javalin app = buildApp();
        if (tls) {
            // TLS 连接器已在 buildApp 中通过 cfg.jetty.addConnector 注册（含 host/port）
            app.start();
        } else {
            app.start(host, port);
        }
        int boundPort = app.port();
        activeBindHost = host;
        activePort = boundPort;
        tlsActive = tls;
        audit("remote.start", "local", null, Map.of(
                "outcome", "ok", "host", host, "port", boundPort, "tls", tls, "allowRemote", allowRemote));
        // 可观测性：OTLP 导出只在真实启动（run）时开启；测试直接 buildApp 不拉起后台线程
        startObservability();
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            OtlpExporter exporter = otlpExporter;
            if (exporter != null) exporter.stop();
        }, "otlp-exporter-stop"));
        // 退出时回收所有 PTY，不留孤儿 shell（C3）。taskkill /F 走不到这里由 pty4j 句柄兜底。
        Runtime.getRuntime().addShutdownHook(new Thread(terminals::closeAll, "terminal-reaper"));

        // 带令牌的完整地址：复制到浏览器即可，避免把令牌粘进路径导致 401 重连
        String scheme = tls ? "https" : "http";
        String urlHost = ("0.0.0.0".equals(host) || "::".equals(host)) ? "127.0.0.1" : host;
        if (urlHost.contains(":") && !urlHost.startsWith("[")) urlHost = "[" + urlHost + "]";
        if (allowRemote) {
            System.out.printf("%n  [安全提示] 已允许远程访问，监听 %s:%d；请使用强令牌并建议启用 TLS。%n", host, boundPort);
        }
        System.out.printf("%n  Remote UI: %s://%s:%d/?token=%s%n", scheme, urlHost, boundPort, serverToken.value());
        System.out.printf("  Access token (Authorization: Bearer ...): %s%n", serverToken.value());
        if (tls) System.out.printf("  TLS: enabled (cert=%s)%n", securityConfig.getTlsCert());
        System.out.printf("  Audit: %s%n%n", auditLog == null ? "off" : auditLog.file());

        // 阻塞主线程，让服务器持续运行
        Thread.currentThread().join();
    }

    // ── 内置前端静态资源（显式路由，替代 Javalin classpath staticFiles）────────

    /** 资源名只允许单段安全文件名（assets 目录平铺，不含路径分隔符）。 */
    private static final Pattern ASSET_NAME = Pattern.compile("[A-Za-z0-9_][A-Za-z0-9._-]*");

    /** 内置前端资源扩展名 → Content-Type；白名单外的一律 404，不暴露 classpath 任意文件。 */
    private static final Map<String, String> ASSET_CONTENT_TYPES = Map.ofEntries(
            Map.entry("css", "text/css; charset=utf-8"),
            Map.entry("js", "text/javascript; charset=utf-8"),
            Map.entry("mjs", "text/javascript; charset=utf-8"),
            Map.entry("woff2", "font/woff2"),
            Map.entry("woff", "font/woff"),
            Map.entry("ttf", "font/ttf"),
            Map.entry("otf", "font/otf"),
            Map.entry("svg", "image/svg+xml"),
            Map.entry("png", "image/png"),
            Map.entry("jpg", "image/jpeg"),
            Map.entry("jpeg", "image/jpeg"),
            Map.entry("webp", "image/webp"),
            Map.entry("gif", "image/gif"),
            Map.entry("ico", "image/x-icon"),
            Map.entry("json", "application/json; charset=utf-8"),
            Map.entry("map", "application/json; charset=utf-8"),
            Map.entry("txt", "text/plain; charset=utf-8"),
            Map.entry("webmanifest", "application/manifest+json"));

    /** 吐出 index.html：带 ?token= 的入口不能 302；index 不缓存，避免指向旧哈希资源。 */
    private void serveIndex(Context ctx, boolean hasBundledWeb) {
        ctx.header("Cache-Control", "no-store");
        if (hasBundledWeb) {
            try (var in = getClass().getResourceAsStream("/web/index.html")) {
                if (in == null) {
                    ctx.status(404).result("not_found");
                    return;
                }
                ctx.contentType("text/html; charset=utf-8");
                ctx.result(in.readAllBytes());
            } catch (java.io.IOException e) {
                throw new HttpResponseException(500, "failed_to_read_index");
            }
            return;
        }
        ctx.contentType("text/html; charset=utf-8");
        ctx.result(WebContent.INDEX_HTML);
    }

    /**
     * 显式读取 classpath:/web/assets/<name>（Vite 产物的 assets 目录是平铺的）。
     * 资源是带哈希的不可变文件，可长期缓存；文件名非法 / 扩展名不在白名单 / 不存在一律 404，
     * 路径穿越（../、斜杠、反斜杠、编码字符）在文件名校验阶段就被拒绝。
     */
    private void serveAsset(Context ctx) {
        String name = ctx.pathParam("name");
        if (name == null || name.contains("..") || !ASSET_NAME.matcher(name).matches()) {
            ctx.status(404).result("not_found");
            return;
        }
        int dot = name.lastIndexOf('.');
        String ext = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
        String contentType = ASSET_CONTENT_TYPES.get(ext);
        if (contentType == null) {
            ctx.status(404).result("not_found");
            return;
        }
        try (var in = getClass().getResourceAsStream("/web/assets/" + name)) {
            if (in == null) {
                ctx.status(404).result("not_found");
                return;
            }
            byte[] bytes = in.readAllBytes();
            ctx.header("Cache-Control", "public, max-age=31536000, immutable");
            ctx.contentType(contentType);
            ctx.result(bytes);
        } catch (java.io.IOException e) {
            throw new HttpResponseException(500, "failed_to_read_asset");
        }
    }

    /**
     * 构建并注册全部 HTTP + WebSocket 路由（不监听端口）。
     * run() 正常启动与集成测试共用，避免测试复制路由或依赖真实 Agent 初始化。
     */
    Javalin buildApp() {
        // 打包后的前端在 classpath:/web（见 build.gradle.kts 的 shadowJar）：
        // 有就按显式路由直接读 classpath，没有则退回内置说明页，开发模式用 Vite 代理。
        // 不使用 Javalin staticFiles：它在 Windows 上懒加载/预热，重启后 /assets/* 曾出现
        // 约 2 秒 404 窗口（首页 200 但首屏 JS/CSS 404 → 黑屏），显式路由保证立即可用。
        boolean hasBundledWeb = getClass().getResource("/web/index.html") != null;
        final String tlsCert = securityConfig.getTlsCert();
        final String tlsKey = securityConfig.getTlsKey();
        final boolean tls = !isBlank(tlsCert) && !isBlank(tlsKey);
        final String bindHost = resolveBindHost(addr);
        final int bindPort = parsePort(addr);

        Javalin app = Javalin.create(cfg -> {
            // 图片消息请求体较大（见 MAX_REQUEST_BYTES），放宽容器默认 1MB 的限制
            cfg.http.maxRequestSize = MAX_REQUEST_BYTES;
            // 访问日志：Javalin 自带的 http 请求日志（响应完成时回调，含耗时）
            cfg.requestLogger.http((ctx, ms) ->
                    log("%s %s -> %s (%sms)", ctx.method(), ctx.path(), ctx.status(), ms == null ? "?" : String.format("%.0f", ms)));
            if (tls) {
                // 自定义 TLS 连接器：Javalin 检测到已有连接器时不再创建默认 HTTP 连接器
                cfg.jetty.addConnector((server, httpConfig) ->
                        TlsSupport.createConnector(server, httpConfig, tlsCert, tlsKey, bindHost, bindPort));
            }
        })
                // 可观测性：最先注册的 before，后续 before 抛出 401/403/429 时也能统计/追踪到
                .before(this::observeRequestStart)
                // 除静态页与健康检查外，一律要 Bearer 令牌（transport.md §7）
                .before(ctx -> {
                    String path = ctx.path();
                    String origin = ctx.header("Origin");
                    // 默认只接受本机页面；allow_remote 时放行同源/白名单来源
                    if (!originAllowed(origin, ctx.header("Host"))) {
                        auditCtx("auth.failed", ctx, Map.of(
                                "outcome", "failed", "error", "forbidden_origin", "path", path));
                        throw new HttpResponseException(403, "forbidden origin");
                    }
                    // allow_remote 时的 CORS（同源页面无需预检；白名单来源可直接跨域）
                    if (allowRemote && origin != null && !origin.isBlank()) {
                        ctx.header("Access-Control-Allow-Origin", origin);
                        ctx.header("Vary", "Origin");
                        ctx.header("Access-Control-Allow-Headers",
                                "Authorization, Content-Type, Last-Event-ID, X-Bot-Token, X-Backup-Password, X-Signature");
                        ctx.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
                        if ("OPTIONS".equalsIgnoreCase(ctx.req().getMethod())) {
                            ctx.status(204);
                            ctx.skipRemainingHandlers();
                            return;
                        }
                    }
                    // 安全响应头
                    ctx.header("X-Content-Type-Options", "nosniff");
                    ctx.header("X-Frame-Options", "DENY");
                    ctx.header("Referrer-Policy", "no-referrer");
                    ctx.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
                    String connectSrc = allowRemote
                            ? "'self' http: https: ws: wss:"
                            : "'self' http://127.0.0.1:* ws://127.0.0.1:*";
                    ctx.header("Content-Security-Policy",
                            "default-src 'self'; img-src 'self' data:; "
                                    + "style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
                                    + "connect-src " + connectSrc);
                    // 静态资源路径穿越防御：容器可能先归一化 ../ 或解码编码字符，让请求落到
                    // 其它路由（如 /index.html）；对 /assets/ 开头的原始 URI 直接回 404。
                    String rawUri = ctx.req().getRequestURI();
                    if (rawUri != null && rawUri.startsWith("/assets/")) {
                        String lower = rawUri.toLowerCase(Locale.ROOT);
                        if (lower.contains("..") || lower.contains("%2e") || lower.contains("%2f")
                                || lower.contains("%5c") || lower.contains("\\")) {
                            throw new HttpResponseException(404, "not_found");
                        }
                    }
                    if (path.equals("/") || path.equals("/index.html") || path.equals("/healthz")
                            || path.startsWith("/assets/")
                            // 机器人入站 webhook：渠道侧无法携带桌面端 Bearer 令牌，
                            // 改由每个渠道自己的 X-Bot-Token / ?token= 在 handler 内校验。
                            || path.startsWith("/bots/events/")) {
                        return;
                    }
                    if (!authorized(ctx)) {
                        String authHeader = ctx.header("Authorization");
                        String error = authHeader == null || authHeader.isBlank()
                                ? "missing_token" : "invalid_token";
                        auditCtx("auth.failed", ctx, Map.of(
                                "outcome", "failed", "error", error, "path", path));
                        throw new HttpResponseException(401, "unauthorized");
                    }
                    // 全站 API 限流（默认关闭；仅当 security.rate_limit_requests > 0）
                    RateLimiter.Decision decision = apiRateLimiter.allow(clientIp(ctx));
                    if (!decision.allowed()) {
                        auditCtx("rate_limit", ctx, Map.of(
                                "outcome", "failed", "error", "rate_limited", "path", path,
                                "retryAfter", decision.retryAfterSeconds()));
                        ctx.header("Retry-After", String.valueOf(decision.retryAfterSeconds()));
                        ctx.status(429).json(Map.of(
                                "error", "rate_limited", "retryAfter", decision.retryAfterSeconds()));
                        ctx.skipRemainingHandlers();
                    }
                })
                // 可观测性：after 在鉴权失败/异常映射之后仍会执行，记录最终状态码与耗时
                .after(this::observeRequestEnd)
                .get("/", ctx -> serveIndex(ctx, hasBundledWeb))
                .get("/index.html", ctx -> serveIndex(ctx, hasBundledWeb))
                .get("/assets/{name}", this::serveAsset)
                .get("/healthz", ctx -> ctx.json(Map.of("ok", true)))
                // 配置热重载（桌面端保存模型配置后调用）：不重启进程、不重载页面，仅替换 providers。
                // 鉴权沿用 before 钩子（非公开路径），未带令牌返回 401。
                .post("/config/reload", this::handleConfigReload)
                .get("/config/current", this::handleConfigCurrent)
                // 审计日志查询（v0.4.0 安全加固）：limit 1..500 默认 100；before 毫秒时间戳
                .get("/audit", this::handleAudit)
                // 可观测性（本地性能面板 / 崩溃诊断）：鉴权沿用 before 钩子；端点自身不计入 HTTP 指标
                .get("/metrics", this::handleMetrics)
                .get("/traces", this::handleTraces)
                .get("/diagnostics/crash", this::handleDiagnosticsCrash)
                // 凭据存储（v0.4.0 安全加固）：仅返回 backend/available/stored 元数据，绝不返回密钥；
                // 写入/删除记审计 credential.set / credential.delete（detail 不含密钥）。非公开路径，401 由 before 钩子处理。
                .get("/credentials", this::handleCredentialsList)
                .put("/credentials/{id}", this::handleCredentialPut)
                .delete("/credentials/{id}", this::handleCredentialDelete)
                // 机器人（IM 网关）：状态查询 / 连通性测试 / 入站 webhook
                .get("/bots", this::handleBotsStatus)
                .post("/bots/test", this::handleBotsTest)
                .post("/bots/events/{name}", this::handleBotEvent)
                .get("/bots/events/{name}", this::handleBotEvent)
                // 审批模式切换（default / acceptEdits / bypassPermissions；plan 由 /plan 命令进入）
                .post("/permission/mode", this::handlePermissionMode)
                // 运行时模型热切换（不重载页面、保留当前会话）
                .post("/model", this::handleModelSwitch)
                .post("/model/reasoning", this::handleReasoningEffortSwitch)
                // 子智能体开关（运行时热切换，同时持久化由前端写入配置）
                .post("/subagents", this::handleSubagents)
                // 智能体三开关部分更新（subagentsEnabled / coordinatorMode / forkEnabled）
                .post("/agents", this::handleAgents)
                // 备份导出/导入（设置 + 工作区数据；见 BackupService）
                .get("/backup/export", this::handleBackupExport)
                .post("/backup/import", this::handleBackupImport)
                // 插件包（本地目录 / zip 安装、启停、卸载；见 PluginManager）
                .get("/plugins", this::handlePluginsList)
                .post("/plugins/install", this::handlePluginInstall)
                .post("/plugins/toggle", this::handlePluginToggle)
                .post("/plugins/uninstall", this::handlePluginUninstall)
                .get("/events", ctx -> {
                    // 观察窗挂到指定会话总线：?session=<id>；不传就是当前活动会话。
                    String requested = ctx.queryParam("session");
                    SseHub target = hub;
                    if (requested != null && !requested.isBlank() && !requested.equals(sessionId)) {
                        if (!SessionManager.listSessions(System.getProperty("user.dir")).stream()
                                .anyMatch(s -> s.id().equals(requested))) {
                            ctx.status(404).result("unknown_session");
                            return;
                        }
                        target = hubs.forSession(requested);
                    }
                    // 路由线程守住连接：Javalin 在路由返回时会结束请求，异步上下文也活不下来；
                    // 本机只有 1–2 个客户端，占一个工作线程换"连接不关"是划算的。
                    var resp = ctx.res();
                    resp.setStatus(200);
                    resp.setCharacterEncoding("UTF-8");
                    resp.setContentType("text/event-stream");
                    resp.setHeader("Cache-Control", "no-cache");
                    resp.setHeader("X-Accel-Buffering", "no");
                    resp.flushBuffer();

                    var sink = new ServletSseSink(null, resp.getOutputStream());
                    target.attach(sink, ctx.header("Last-Event-ID"));
                    target.publish("connected",
                            connectedData(target.sessionId(), System.getProperty("user.dir")));
                    log("SSE 连接建立 session=%s lastEventId=%s", target.sessionId(), ctx.header("Last-Event-ID"));

                    // 15 秒一次心跳；写失败即视为客户端断开
                    try {
                        while (!sink.terminated()) {
                            Thread.sleep(15_000);
                            sink.keepAlive();
                        }
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    log("SSE 连接断开 session=%s", sessionId);
                })
                .get("/sessions", ctx -> ctx.json(sessionList()))
                // 跨会话全文搜索（Session Memory Task 5）：q 空/空白直接空结果，limit 缺省或非法用 50
                .get("/search", ctx -> {
                    String q = ctx.queryParam("q");
                    if (q == null || q.isBlank()) {
                        ctx.json(Map.of("results", List.of()));
                        return;
                    }
                    int limit = 50;
                    String rawLimit = ctx.queryParam("limit");
                    if (rawLimit != null && !rawLimit.isBlank()) {
                        try {
                            limit = Integer.parseInt(rawLimit.trim());
                        } catch (NumberFormatException ignored) {
                            limit = 50;
                        }
                    }
                    try {
                        ctx.json(Map.of("results",
                                SessionSearch.search(System.getProperty("user.dir"), q, limit)));
                    } catch (RuntimeException e) {
                        log("搜索失败: %s", e.getMessage());
                        ctx.status(500).json(Map.of("error", "search_failed"));
                    }
                })
                // 文件搜索（@ 引用/路径补全）：返回相对 workDir 的 POSIX 路径；
                // 过滤目录、扫描上限、排序与 limit 钳制都收在 FileLister 里，便于独立单测。
                .get("/files", ctx -> {
                    String q = ctx.queryParam("q");
                    int limit = FileLister.normalizeLimit(ctx.queryParam("limit"));
                    try {
                        List<String> files = FileLister.list(
                                Path.of(System.getProperty("user.dir")), q == null ? "" : q, limit);
                        ctx.json(Map.of("files", files));
                    } catch (RuntimeException e) {
                        log("文件列表失败: %s", e.getMessage());
                        ctx.status(500).json(Map.of("error", "files_failed"));
                    }
                })
                // 通用文件内置预览/编辑（桌面端功能 7）：
                // GET /files/read?path=<相对/工作区内绝对路径> 或 ?attachment=<id>（附件只读）；
                // POST /files/write 原子写入工作区文本文件（baseHash 冲突检测）。
                // 路径安全、类型判定、大小上限与错误码都收在 WorkspaceFileService 里，便于独立单测。
                .get("/files/read", ctx -> handleWorkspaceFileRead(ctx))
                .post("/files/write", ctx -> handleWorkspaceFileWrite(ctx))
                // 新建会话：清空对话，换新的 sessionId 与事件总线（尚未落盘，发第一条消息后才有文件）
                .post("/sessions", ctx -> {
                    if (streaming) {
                        ctx.status(409).json(Map.of("error", "busy"));
                        return;
                    }
                    resetSession(SessionManager.newId(), null);
                    log("新建会话 %s", sessionId);
                    ctx.json(Map.of("sessionId", sessionId, "seq", hub.latestSeq()));
                })
                // 会话元数据（重命名/置顶/归档）：body 字段任意子集，未知字段忽略；类型不对返回 400
                .patch("/sessions/{id}", ctx -> {
                    String targetId = ctx.pathParam("id");
                    String workDir = System.getProperty("user.dir");
                    if (!isKnownSession(workDir, targetId)) {
                        ctx.status(404).json(Map.of("error", "unknown_session"));
                        return;
                    }
                    Map<?, ?> body;
                    try {
                        // 直接读 body 字符串再解析：ctx.bodyAsClass 对数组/标量/非法 JSON 抛的是
                        // Jackson 的受检异常（sneaky-throw），RuntimeException 捕不到，会漏成 500。
                        body = MAPPER.readValue(ctx.body(), Map.class);
                    } catch (Exception e) {
                        // 空 body、非对象 body（数组/标量）、非法 JSON 一律按请求格式错误处理
                        ctx.status(400).json(Map.of("error", "invalid_request"));
                        return;
                    }
                    if (body == null) {
                        ctx.status(400).json(Map.of("error", "invalid_request"));
                        return;
                    }
                    boolean hasTitle = body.containsKey("title");
                    boolean hasPinned = body.containsKey("pinned");
                    boolean hasArchived = body.containsKey("archived");
                    if ((hasTitle && !(body.get("title") instanceof String))
                            || (hasPinned && !(body.get("pinned") instanceof Boolean))
                            || (hasArchived && !(body.get("archived") instanceof Boolean))) {
                        ctx.status(400).json(Map.of("error", "invalid_request"));
                        return;
                    }
                    SessionManager.SessionMeta current = SessionManager.loadMeta(workDir, targetId);
                    String title = current.title();
                    boolean pinned = current.pinned();
                    boolean archived = current.archived();
                    if (hasTitle) title = (String) body.get("title");
                    if (hasPinned) pinned = (Boolean) body.get("pinned");
                    if (hasArchived) archived = (Boolean) body.get("archived");
                    // 单字段请求覆盖互斥状态：置顶→取消归档，归档→取消置顶。
                    // 两个字段都在 body 里显式给出时按请求值交给 SessionMeta 规范化（archived 优先）。
                    if (hasPinned && pinned && !hasArchived) archived = false;
                    if (hasArchived && archived && !hasPinned) pinned = false;
                    // SessionMeta 构造器负责规范化（title trim/空=清除；archived 与 pinned 互斥）
                    SessionManager.SessionMeta merged = new SessionManager.SessionMeta(title, pinned, archived);
                    SessionManager.saveMeta(workDir, targetId, merged);
                    log("会话元数据 %s title=%s pinned=%s archived=%s", targetId,
                            merged.title(), merged.pinned(), merged.archived());
                    ctx.json(patchedSessionInfo(workDir, targetId));
                })
                // 删除会话：当前空闲会话删掉后新建空会话并广播 connected；非当前会话只删盘与进程内状态
                .delete("/sessions/{id}", ctx -> {
                    String targetId = ctx.pathParam("id");
                    String workDir = System.getProperty("user.dir");
                    if (!isKnownSession(workDir, targetId)) {
                        ctx.status(404).json(Map.of("error", "unknown_session"));
                        return;
                    }
                    if (targetId.equals(sessionId)) {
                        if (streaming) {
                            ctx.status(409).json(Map.of("error", "busy"));
                            return;
                        }
                        SessionManager.deleteSession(workDir, targetId);
                        sessionBuffers.remove(targetId);
                        rewindUndos.remove(targetId);
                        // 优先落到另一个未归档的最近会话：否则"新建会话后删掉当前会话"会得到
                        // 一个空会话，用户看着像删除没生效（旧会话仍在列表里却回不去）。
                        var fallback = findFallbackSession(workDir, targetId);
                        if (fallback != null) {
                            // switchToSession 在目标总线广播 commands/connected/todo_update 并回放历史
                            switchToSession(fallback.id(), fallback.messages());
                            // 被删会话的缓冲/总线清掉：switchToSession 会先把旧缓冲留档到 sessionId（=targetId）
                            sessionBuffers.remove(targetId);
                            hubs.remove(targetId);
                            log("删除当前会话 %s -> 切换到 %s", targetId, sessionId);
                        } else {
                            // resetSession 会在新总线上广播 commands/connected/todo_update
                            resetSession(SessionManager.newId(), null);
                            // resetSession 已把旧总线标记为历史完整并换下；这里把它从 map 里摘掉
                            hubs.remove(targetId);
                            log("删除当前会话 %s -> 新会话 %s", targetId, sessionId);
                        }
                        ctx.json(Map.of("ok", true, "deleted", true,
                                "currentSessionId", sessionId));
                        return;
                    }
                    SessionManager.deleteSession(workDir, targetId);
                    sessionBuffers.remove(targetId);
                    rewindUndos.remove(targetId);
                    hubs.remove(targetId);
                    log("删除会话 %s", targetId);
                    ctx.json(Map.of("ok", true, "deleted", true));
                })
                // 切换/恢复历史会话：从磁盘重建对话，并把历史消息灌进新总线供前端回放
                .post("/sessions/{id}/activate", ctx -> {
                    if (streaming) {
                        ctx.status(409).json(Map.of("error", "busy"));
                        return;
                    }
                    String target = ctx.pathParam("id");
                    if (!target.equals(sessionId)) {
                        var messages = SessionManager.loadSession(System.getProperty("user.dir"), target);
                        if (messages.isEmpty()) {
                            // 空会话还没落盘（新建后没发消息就切走/重启）：当成新建同 id 的空会话，
                            // 而不是 404 让前端卡在"重连中"
                            var previous = sessionId;
                            switchToSession(target, List.of());
                            log("切换会话 %s -> %s（空会话，新建）", previous, sessionId);
                        } else {
                            String previous = sessionId;
                            switchToSession(target, messages);
                            log("切换会话 %s -> %s（回放 %d 条）", previous, sessionId, messages.size());
                        }
                    }
                    ctx.json(Map.of("sessionId", sessionId, "seq", hub.latestSeq()));
                })
                // 分叉会话：把源会话前 N+1 条记录复制成新会话并切过去（源会话不改）
                .post("/sessions/{id}/fork", ctx -> {
                    String sourceId = ctx.pathParam("id");
                    String workDir = System.getProperty("user.dir");
                    if (streaming) {
                        ctx.status(409).json(Map.of("error", "busy"));
                        return;
                    }
                    if (!isKnownSession(workDir, sourceId)) {
                        ctx.status(404).json(Map.of("error", "unknown_session"));
                        return;
                    }
                    Map<?, ?> body;
                    try {
                        body = MAPPER.readValue(ctx.body(), Map.class);
                    } catch (Exception e) {
                        ctx.status(400).json(Map.of("error", "invalid_request"));
                        return;
                    }
                    if (body == null || !(body.get("messageIndex") instanceof Number n)) {
                        ctx.status(400).json(Map.of("error", "invalid_message"));
                        return;
                    }
                    int messageIndex = n.intValue();
                    if (messageIndex < 0 || n.doubleValue() != (double) messageIndex) {
                        ctx.status(400).json(Map.of("error", "invalid_message"));
                        return;
                    }
                    Object titleRaw = body.get("title");
                    if (titleRaw != null && !(titleRaw instanceof String)) {
                        ctx.status(400).json(Map.of("error", "invalid_request"));
                        return;
                    }
                    try {
                        String newId = SessionManager.forkSession(workDir, sourceId, messageIndex,
                                titleRaw == null ? null : (String) titleRaw);
                        var messages = SessionManager.loadSession(workDir, newId);
                        SessionManager.SessionMeta meta = SessionManager.loadMeta(workDir, newId);
                        SessionManager.ForkInfo fork = SessionManager.loadForkInfo(workDir, newId);
                        switchToSession(newId, messages);
                        log("分叉会话 %s[%d] -> %s（%d 条）", sourceId, messageIndex, newId, messages.size());
                        Map<String, Object> resp = new LinkedHashMap<>();
                        resp.put("sessionId", newId);
                        resp.put("title", meta.title().isEmpty() ? sourceId : meta.title());
                        resp.put("sourceSessionId", sourceId);
                        resp.put("forkRecord", messageIndex);
                        resp.put("forkedAt", fork == null ? 0L : fork.forkedAt());
                        ctx.json(resp);
                    } catch (IllegalArgumentException e) {
                        ctx.status(400).json(Map.of("error", "invalid_message"));
                    } catch (Exception e) {
                        log("分叉会话失败: %s", e.getMessage());
                        ctx.status(500).json(Map.of("error", "fork_failed"));
                    }
                })
                // 刷新/重开页面时恢复可见历史：返回本进程环形缓冲内的全部帧（含 seq）
                .get("/sessions/{id}/messages", ctx -> {
                    String targetId = ctx.pathParam("id");
                    boolean known = sessionId.equals(targetId)
                            || SessionManager.listSessions(System.getProperty("user.dir")).stream()
                                    .anyMatch(s -> s.id().equals(targetId));
                    if (!known) {
                        ctx.status(404).json(Map.of("error", "unknown_session"));
                        return;
                    }
                    SseHub targetHub = hubs.forSession(targetId);
                    List<Map<String, Object>> frames = targetHub.buffered().stream()
                            .map(EventCodec::frame)
                            .toList();
                    ctx.json(Map.of(
                            "sessionId", targetId,
                            "seq", targetHub.latestSeq(),
                            "events", frames,
                            // 刷新后旧审批卡/追问卡要显示"已处理"，否则按钮会重新出现
                            "settledPermissions", approvals.settledPermissionVerdicts(),
                            "settledQuestions", approvals.settledQuestionIds()));
                })
                // 时间线检查点（Session Memory Task 4）：列表 / 预览 / 回滚
                .get("/sessions/{id}/checkpoints", ctx -> {
                    String targetId = ctx.pathParam("id");
                    String workDir = System.getProperty("user.dir");
                    var fh = new FileHistory(workDir, targetId);
                    var items = new ArrayList<Map<String, Object>>();
                    for (var snap : fh.getSnapshots()) {
                        items.add(Map.of(
                                "id", snap.id(),
                                "recordCount", snap.recordCount(),
                                "userText", snap.userText() != null ? snap.userText() : "",
                                "ts", snap.timestamp() != null ? snap.timestamp().toEpochMilli() : 0L,
                                "files", List.copyOf(snap.backups().keySet())));
                    }
                    ctx.json(Map.of("checkpoints", items));
                })
                .get("/sessions/{id}/checkpoints/{cid}/preview", ctx -> {
                    String targetId = ctx.pathParam("id");
                    long checkpointId;
                    try {
                        checkpointId = Long.parseLong(ctx.pathParam("cid"));
                    } catch (NumberFormatException e) {
                        ctx.status(400).json(Map.of("error", "invalid_checkpoint_id"));
                        return;
                    }
                    String workDir = System.getProperty("user.dir");
                    var service = new RewindService(workDir, targetId,
                            targetId.equals(sessionId) ? conversation : new ConversationManager(),
                            new FileHistory(workDir, targetId));
                    var preview = service.preview(checkpointId);
                    if (preview.isEmpty()) {
                        // 快照已被丢弃/会话重建过：前端按「检查点过期」处理（410）
                        ctx.status(410).json(Map.of("error", "snapshot_expired"));
                        return;
                    }
                    var files = preview.get().files().stream()
                            .map(f -> Map.of("path", f.path(), "status", f.status()))
                            .toList();
                    ctx.json(Map.of(
                            "userText", preview.get().userText(),
                            "recordCount", preview.get().recordCount(),
                            "files", files));
                })
                .post("/sessions/{id}/rewind", ctx -> {
                    if (streaming) {
                        ctx.status(409).json(Map.of("error", "busy"));
                        return;
                    }
                    String targetId = ctx.pathParam("id");
                    if (!targetId.equals(sessionId)) {
                        ctx.status(409).json(Map.of("error", "wrong_session"));
                        return;
                    }
                    Map<?, ?> body = ctx.bodyAsClass(Map.class);
                    long checkpointId;
                    try {
                        Object rawId = body.get("id");
                        checkpointId = rawId instanceof Number n ? n.longValue()
                                : Long.parseLong(String.valueOf(rawId));
                    } catch (RuntimeException e) {
                        ctx.status(400).json(Map.of("error", "invalid_checkpoint_id"));
                        return;
                    }
                    RewindService.RewindMode mode;
                    try {
                        mode = RewindService.RewindMode.fromWire(
                                body.get("mode") instanceof String s ? s : "");
                    } catch (IllegalArgumentException e) {
                        ctx.status(400).json(Map.of("error", "invalid_mode"));
                        return;
                    }
                    String workDir = System.getProperty("user.dir");
                    // 回滚必须作用在活动会话的 FileHistory 实例上：discardAfter 会同步内存列表，
                    // 否则之后 Agent 的 makeSnapshot 会把已丢弃的「未来」快照又写回磁盘。
                    // 但只认「绑定到当前会话」的实例：sessionId 曾漂移过，宁可另建也不能跨会话回滚。
                    FileHistory activeHistory = fileHistory != null && targetId.equals(fileHistorySessionId)
                            ? fileHistory : new FileHistory(workDir, targetId);
                    var service = new RewindService(workDir, targetId, conversation, activeHistory);
                    var snapshot = service.checkpoints().stream()
                            .filter(s -> s.id() == checkpointId)
                            .findFirst()
                            .orElse(null);
                    if (snapshot == null) {
                        ctx.status(410).json(Map.of("error", "snapshot_expired"));
                        return;
                    }
                    String userText = snapshot.userText() != null ? snapshot.userText() : "";
                    // 回滚前捕获撤销状态（JSONL 原始字节、文件历史、受影响文件内容）；失败则拒绝回滚。
                    String undoToken = UUID.randomUUID().toString();
                    RewindUndo undo;
                    try {
                        undo = captureRewindUndo(undoToken, targetId, workDir, activeHistory, snapshot);
                    } catch (IOException | RuntimeException e) {
                        log("捕获回滚撤销状态失败 session=%s: %s", targetId, e.getMessage());
                        ctx.status(500).json(Map.of("error", "undo_capture_failed"));
                        return;
                    }
                    RewindService.RewindResult result;
                    try {
                        result = service.rewind(checkpointId, mode);
                    } catch (NoSuchElementException e) {
                        ctx.status(410).json(Map.of("error", "snapshot_expired"));
                        return;
                    }
                    conversation = result.conversation();
                    // 每个会话只保留最近一次回滚的撤销记录；另一次回滚会替换旧 token。
                    rewindUndos.put(targetId, undo);
                    publish("rewind", Map.of(
                            "id", checkpointId,
                            "mode", result.mode().wire(),
                            "userText", userText,
                            // 检查点所属记录数（CODE_ONLY 时 truncatedRecords 恒为 0，不能当中继字段）
                            "recordCount", snapshot.recordCount()));
                    emitContextUsage();
                    // 对话已按 JSONL 重建，MCP 指令提醒不在 JSONL 里 → 下一轮重新注入；
                    // CODE_ONLY 不动对话，提醒仍在历史里，重复 arm 会让下一轮追加第二份
                    rearmMcpInstructionsIfMissing();
                    log("回滚检查点 %s session=%s mode=%s 文件=%d 删除记录=%d",
                            checkpointId, targetId, result.mode().wire(),
                            result.changedFiles().size(), result.truncatedRecords());
                    ctx.json(Map.of(
                            "changedFiles", result.changedFiles(),
                            "truncatedRecords", result.truncatedRecords(),
                            "mode", result.mode().wire(),
                            "undoToken", undoToken));
                })
                .post("/sessions/{id}/rewind/undo", ctx -> handleRewindUndo(ctx))
                // 用量（Session Memory Task 6）：turns 逐轮采样，totals 该会话累计；
                // 文件缺失/未知会话返回 200 + 空 turns + 0 totals，前端可安全降级。
                .get("/sessions/{id}/usage", ctx -> ctx.json(
                        usageReport(System.getProperty("user.dir"), ctx.pathParam("id"))))
                // 消息编辑 / 重新生成（Phase 2 A）：截断时间线后用新内容或原内容重跑该用户回合。
                .post("/sessions/{id}/messages/{index}/edit", ctx -> handleMessageEdit(ctx, false))
                .post("/sessions/{id}/messages/{index}/regenerate", ctx -> handleMessageEdit(ctx, true))
                // 附件（Phase 2 C）：内容寻址存储，消息 JSONL 只落引用、不落 base64。
                // 治理（桌面端功能 9）：孤儿清理 POST /attachments/cleanup（?dryRun=true 只统计）；
                // 配额错误由上传/发消息返回 413；会话删除回收见 SessionManager.deleteSession。
                .post("/attachments", ctx -> handleAttachmentUpload(ctx))
                .post("/attachments/cleanup", ctx -> handleAttachmentCleanup(ctx))
                .get("/attachments/{id}", ctx -> handleAttachmentGet(ctx))
                .get("/approvals", ctx -> ctx.json(Map.of("pending", approvals.pendingIds())))
                // 上行指令走 REST（SSE 是单向的，WebSocket 只留兼容的实时指令通道）
                .post("/messages", ctx -> {
                    Map<?, ?> body;
                    try {
                        // 与 PATCH /sessions 相同：直接读字符串再解析，避免 Jackson 受检异常漏成 500。
                        body = MAPPER.readValue(ctx.body(), Map.class);
                    } catch (Exception e) {
                        ctx.status(400).json(Map.of("error", "invalid_message"));
                        return;
                    }
                    if (body == null) {
                        ctx.status(400).json(Map.of("error", "invalid_message"));
                        return;
                    }
                    Object content = body.get("content");
                    if (content != null && !(content instanceof String)) {
                        ctx.status(400).json(Map.of("error", ImagePayloads.ERR_CONTENT_REQUIRED));
                        return;
                    }
                    String text = content instanceof String s ? s : "";
                    // 运行中引导（功能 3）：只有纯文本；在 409 busy 之前处理，让用户能在当前步骤
                    // 结束后插话，而不是排进待发送队列等整轮结束。带图片/附件一律拒绝。
                    if (Boolean.TRUE.equals(body.get("guide"))) {
                        Object rawImages = body.get("images");
                        Object rawAttachments = body.get("attachments");
                        boolean hasMedia = (rawImages instanceof List<?> il && !il.isEmpty())
                                || rawImages != null && !(rawImages instanceof List<?>)
                                || (rawAttachments instanceof List<?> al && !al.isEmpty())
                                || rawAttachments != null && !(rawAttachments instanceof List<?>);
                        String guideText = text.strip();
                        if (hasMedia || guideText.isEmpty()) {
                            ctx.status(400).json(Map.of("error", "invalid_guide"));
                            return;
                        }
                        Agent running = activeAgent;
                        if (streaming && running != null && running.isRunning()
                                && running.queueGuide(guideText)) {
                            log("引导消息 session=%s 长度=%d", sessionId, guideText.length());
                            ctx.status(202).json(Map.of("accepted", true, "guide", true));
                            return;
                        }
                        ctx.status(409).json(Map.of("error", "not_running"));
                        return;
                    }
                    if (streaming) {
                        ctx.status(409).json(Map.of("error", "busy"));
                        return;
                    }
                    List<ImageBlock> images;
                    try {
                        images = ImagePayloads.parse(body.get("images"));
                    } catch (ImagePayloads.InvalidImageException e) {
                        ctx.status(400).json(Map.of("error", e.code()));
                        return;
                    }
                    List<SessionManager.AttachmentRef> attachments;
                    try {
                        attachments = resolveAttachmentRefs(body.get("attachments"));
                    } catch (AttachmentStore.AttachmentException e) {
                        ctx.status(AttachmentStore.ERR_ATTACHMENT_NOT_FOUND.equals(e.code()) ? 404 : 400)
                                .json(Map.of("error", e.code()));
                        return;
                    }
                    // 图片（内联 + 图片类附件）≤ 4；文件类附件 ≤ 8；引用总数 ≤ 12（parseRequestRefs 已拦）。
                    String limitError = attachmentLimitError(images, attachments);
                    if (limitError != null) {
                        ctx.status(400).json(Map.of("error", limitError));
                        return;
                    }
                    // 允许纯图片/附件消息（content 为空/缺省），但文本、图片与附件不能同时为空。
                    if (text.isBlank() && images.isEmpty() && attachments.isEmpty()) {
                        ctx.status(400).json(Map.of("error", ImagePayloads.ERR_CONTENT_REQUIRED));
                        return;
                    }
                    // 单会话附件配额（桌面端功能 9）：当前会话已引用 + 本次新增（按 id 去重）超限 → 413，
                    // 在 202 之前拒绝，不广播、不写会话日志；已上传的附件可经孤儿清理回收。
                    String sessionQuotaError = sessionAttachmentQuotaError(attachments);
                    if (sessionQuotaError != null) {
                        ctx.status(413).json(Map.of("error", sessionQuotaError));
                        return;
                    }
                    Thread.startVirtualThread(() -> handleUserMessage(text, images, attachments));
                    ctx.status(202).json(Map.of("accepted", true));
                })
                .post("/approvals/{id}", ctx -> {
                    String id = ctx.pathParam("id");
                    Map<?, ?> body = ctx.bodyAsClass(Map.class);
                    String response = body.get("response") instanceof String s ? s : "";
                    String feedback = body.get("feedback") instanceof String f ? f : "";
                    boolean settled = settlePermission(id, response, feedback);
                    log("审批答复 %s -> %s（%s）", id, response, settled ? "已生效" : "已结算过");
                    if (!settled) {
                        // 契约：重复/迟到的判定返回 409，不重新弹审批
                        ctx.status(409).json(Map.of("error", "already_settled"));
                        return;
                    }
                    ctx.json(Map.of("ok", true));
                })
                .ws("/ws", ws -> {
                    // 浏览器 WebSocket 不能带 Authorization 头：令牌走 query（仅回环监听）。
                    // WS 升级不会走上面的 before 链（Javalin 只跑 WEBSOCKET_BEFORE_UPGRADE），
                    // 所以 Origin 必须在这里自己查一遍（transport.md §3 的 WS 行）。
                    ws.onConnect(ctx -> {
                        if (!originAllowed(ctx.header("Origin"), ctx.header("Host"))) {
                            ctx.closeSession(1008, "forbidden origin");
                            return;
                        }
                        if (!serverToken.matches(ctx.queryParam("token"))) {
                            ctx.closeSession(1008, "unauthorized");
                        }
                    });
                    ws.onMessage(ctx -> handleWsMessage(ctx, ctx.message()));
                })
                // 终端（spec C2）：独立 WS，与事件流分开——大流量/高频输入不占 /ws 的主干
                .ws("/terminal", ws -> {
                    Map<WsContext, String> attached = new ConcurrentHashMap<>();
                    ws.onConnect(ctx -> {
                        if (!originAllowed(ctx.header("Origin"), ctx.header("Host"))) {
                            ctx.closeSession(1008, "forbidden origin");
                            return;
                        }
                        if (!serverToken.matches(ctx.queryParam("token"))) {
                            ctx.closeSession(1008, "unauthorized");
                        }
                    });
                    ws.onMessage(ctx -> {
                        var frame = TerminalFrames.parse(ctx.message());
                        switch (frame.type()) {
                            case OPEN -> {
                                int cols = frame.cols() == null ? 120 : frame.cols();
                                int rows = frame.rows() == null ? 30 : frame.rows();
                                try {
                                    TerminalRegistry.Opened opened = terminals.openOrCreate(
                                            frame.sessionId(), System.getProperty("user.dir"), cols, rows);
                                    TerminalSession session = opened.session();
                                    attached.put(ctx, frame.sessionId());
                                    // 用户 2026-12-14 定：面板重开呈现"新终端"，不回放历史输出（AC-M4-C4）。
                                    // PTY 进程本身保留，只是不再把旧缓冲塞回 xterm。
                                    session.start(bytes -> sendQuiet(ctx, TerminalFrames.output(bytes)),
                                            () -> sendQuiet(ctx, TerminalFrames.exit(-1)));
                                    sendQuiet(ctx, TerminalFrames.ready(frame.sessionId(),
                                            TerminalRegistry.defaultShell(), cols, rows, new byte[0]));
                                    log("终端打开 session=%s cols=%s rows=%s reused=%s",
                                            frame.sessionId(), cols, rows, opened.reused());
                                    if (opened.reused()) {
                                        // 重开一个仍存活的会话：进程和 ConPTY 屏幕都还在，PowerShell 不会
                                        // 因为"换了观察者"再打印提示符，而 ready 帧按 AC-M4-C4 不带缓冲，
                                        // 不触发重绘就是黑屏、直到用户按键才回显（2026-12-16 修）。
                                        // 服务端只重绘当前屏幕/提示符，历史缓冲仍不回放；失败也不影响会话。
                                        try {
                                            session.requestRepaint(cols, rows);
                                        } catch (Exception error) {
                                            log("终端重绘失败 session=%s: %s", frame.sessionId(), error);
                                        }
                                    }
                                } catch (Throwable error) {
                                    // C6：启动失败只影响终端面板，事件流/聊天照常。
                                    // 必须 catch Throwable：PTY 原生库初始化失败抛的是
                                    // NoClassDefFoundError("Could not initialize class …")，
                                    // 原先只接 RuntimeException，错误直接冒到 WS 层变成
                                    // InternalServerError 关闭，前端只能显示"连接断开"。
                                    log("终端打开失败 session=%s: %s", frame.sessionId(), error);
                                    sendQuiet(ctx, TerminalFrames.unavailable(describeTerminalError(error)));
                                }
                            }
                            case INPUT -> withAttached(ctx, attached, session -> {
                                try {
                                    session.write(frame.data());
                                } catch (Exception error) {
                                    sendQuiet(ctx, TerminalFrames.unavailable(error.getMessage()));
                                }
                            });
                            case RESIZE -> withAttached(ctx, attached, session -> {
                                if (frame.cols() != null && frame.rows() != null) {
                                    session.resize(frame.cols(), frame.rows());
                                }
                            });
                            case CLOSE -> {
                                String sessionId = attached.remove(ctx);
                                if (sessionId != null) {
                                    terminals.get(sessionId).ifPresent(s -> s.setDataListener(null));
                                }
                            }
                        }
                    });
                    ws.onClose(ctx -> {
                        // 关面板/断线只解除跟随，进程继续跑（C3）
                        String sessionId = attached.remove(ctx);
                        if (sessionId != null) {
                            terminals.get(sessionId).ifPresent(s -> s.setDataListener(null));
                        }
                    });
                });
        return app;
    }

    // ────────────────────────────────────────────────────────────────────
    // Agent 初始化（镜像 MewCodeModel.initializeProvider）
    // ────────────────────────────────────────────────────────────────────

    private void initAgent() {
        String workDir = System.getProperty("user.dir");
        // 配置中存在无效开关组合时打印中文警告；运行时按有效值归一化执行
        for (String warning : AppConfig.switchWarnings(enableCoordinatorMode, !forkDisabled, subagentsEnabled)) {
            log("%s", warning);
        }
        // 无 provider（首次启动、还没配置模型服务）也必须能起来：用占位 provider/客户端
        // 建好工具、会话与设置页；真实回合在 handleUserMessage 入口拦截并提示。
        boolean unconfigured = activeProvider() == null;
        ProviderConfig providerCfg = unconfigured ? placeholderProvider() : providers.get(0);

        // 记忆管理：长期记忆清单（# Auto Memory）随首条 system-reminder 注入对话（与 TUI 一致），
        // 记忆整理器按时间/会话节流在正常回合结束后后台运行。
        memoryManager = new MemoryManager(workDir);
        memoryConsolidator = new MemoryConsolidator(workDir);
        instructionsContent = MemoryManager.loadInstructions(workDir);
        memoryContent = buildMemorySection();

        // 构建系统提示词
        var env = PromptBuilder.detectEnvironment(providerCfg.getModel());
        var options = new PromptBuilder.BuildOptions();
        String systemPrompt = PromptBuilder.buildSystemPrompt(env, options);

        // 创建 LLM 客户端（未配置时用占位客户端，避免发起真实请求）
        client = unconfigured
                ? new com.mewcode.llm.UnconfiguredClient()
                : LlmClient.create(providerCfg, systemPrompt);
        String protocol = providerCfg.getProtocol();

        // 工具注册
        registry = ToolRegistry.createDefault();
        registry.register(new ToolSearchTool(registry, protocol));
        // mcp_call 必须在连 MCP 之前就注册好：连上之后再往 tools[] 里加，
        // 就是一次中途改动工具数组，缓存前缀照样断
        registry.register(new com.mewcode.tool.impl.McpCallTool(registry));

        var exitPlanTool = new com.mewcode.tool.impl.ExitPlanModeTool();
        exitPlanTool.setIsPlanMode(() -> permChecker != null && permChecker.getMode() == PermissionMode.PLAN);
        exitPlanTool.setPlanExists(() -> PlanFile.planExists());
        exitPlanTool.setOnExit(() -> {
            if (permChecker != null) {
                permChecker.setMode(prePlanMode);
                permChecker.setPlanFilePath(null);
            }
            broadcast(Map.of("type", "mode", "data", Map.of("mode", "default")));
            broadcast(permissionModeEvent(currentPermissionMode()));
            broadcast(Map.of("type", "system", "data",
                    Map.of("message", "已退出计划模式，可以开始执行；如需重新规划，输入 /plan。")));
        });
        registry.register(exitPlanTool);

        // AskUser 工具：Remote 模式通过事件队列桥接到 WebSocket
        askUserTool = new AskUserTool();
        registry.register(askUserTool);

        // 待办工具：变更即推 todo_update（事件循环里再落盘，见 consumeAgentEvents）
        registry.register(new com.mewcode.tool.impl.TodoWriteTool(todoStore, items -> {
            if (agentQueue != null) agentQueue.offer(new AgentEvent.TodoUpdateEvent(items));
        }));

        // 子 Agent 工具
        var agentToolRef = new AgentTool(client, registry, protocol, providerCfg);
        agentToolRef.setForkDisabled(!effectiveForkEnabled());
        agentToolRef.setCoordinatorMode(effectiveCoordinatorMode());
        agentToolRef.setMaxSubagentDepth(maxSubagentDepth);
        subAgentTaskManager = new SubAgentTaskManager();
        agentToolRef.setTaskManager(subAgentTaskManager);
        // 自定义 Agent 定义：内建 general-purpose/plan/explore + ~/.mewcode/agents + <workDir>/.mewcode/agents。
        // 每次 initAgent / 配置热重载按磁盘重读，AgentTool 子 Agent 运行直接使用 spec 的 instructions/model/maxTurns。
        Map<String, SubAgentSpec> startSpecs = loadAgentSpecs();
        this.agentSpecs = startSpecs;
        agentToolRef.setAgentSpecs(startSpecs);
        agentToolRef.setModelResolver(this::resolveSubagentModel);
        registry.register(agentToolRef);

        // Worktree 工具
        var worktreeManager = new WorktreeManager(workDir, List.of(), 720);
        agentToolRef.setWorktreeManager(worktreeManager);
        sessionId = SessionManager.newId();
        registry.register(new com.mewcode.tool.impl.EnterWorktreeTool(worktreeManager, sessionId));
        registry.register(new com.mewcode.tool.impl.ExitWorktreeTool(worktreeManager));

        // 任务工具
        taskList = new TaskList("default", workDir);
        registry.register(new TaskTools.TaskCreateTool(taskList));
        registry.register(new TaskTools.TaskGetTool(taskList));
        registry.register(new TaskTools.TaskListTool(taskList));
        registry.register(new TaskTools.TaskUpdateTool(taskList));

        // 团队工具
        teamManager = new TeamManager();
        agentToolRef.setTeamManager(teamManager);
        registry.register(new com.mewcode.teams.TeamTools.TeamCreateTool(teamManager));
        registry.register(new com.mewcode.teams.TeamTools.TeamDeleteTool(teamManager));
        registry.register(new com.mewcode.teams.TaskStopTool(teamManager));
        registry.register(new com.mewcode.tool.SyntheticOutputTool());
        registry.register(new com.mewcode.teams.TeamTools.SendMessageTool(teamManager, "lead"));

        // 权限检查器：启动审批模式由配置 permission_mode 恢复（桌面端切换时写回配置）
        PermissionMode startMode = initialPermissionMode != null ? initialPermissionMode : PermissionMode.DEFAULT;
        permChecker = new PermissionChecker(startMode, Path.of(workDir));
        prePlanMode = startMode;
        // 让子 Agent 工具知道父级权限模式：只读模式下派生 Agent 只拿 READ 工具，避免绕过审批
        agentToolRef.setPermissionChecker(permChecker);
        // 子 Agent（同步 / 后台 / fork / 队友）的审批与追问走父级同一套通道：
        // 与 consumeAgentEvents 一样登记 ApprovalRegistry 并广播 permission_request / ask_user，
        // 前端协议不变，用户在同一个界面回答。每次 initAgent（含配置热重载）都会重新绑定。
        agentToolRef.setInteractionHandler(new AgentInteractionHandler() {
            @Override
            public void onPermissionRequest(AgentEvent.PermissionRequestEvent e) {
                beginPermission(e.toolName(), e.description(), e.patternPreview(), e.future());
            }

            @Override
            public void onAskUserRequest(AgentEvent.AskUserRequestEvent e) {
                beginAskUser(e.questions(), e.future());
            }
        });

        // 沙箱接线：仅当配置 sandbox.enabled 且当前平台沙箱可用时启用；
        // 未配置/关闭时 BashTool 不包裹、PermissionChecker 不自动放行（默认行为不变）。
        applySandbox();

        // 会话和文件历史
        fileHistory = new FileHistory(workDir, sessionId);
        fileHistorySessionId = sessionId;
        var fileStateCache = new com.mewcode.tool.FileStateCache();
        for (var tool : registry.listTools()) {
            if (tool instanceof com.mewcode.tool.impl.EditFileTool ef) {
                ef.setFileHistory(fileHistory);
                ef.setFileStateCache(fileStateCache);
            }
            if (tool instanceof com.mewcode.tool.impl.WriteFileTool wf) {
                wf.setFileHistory(fileHistory);
                wf.setFileStateCache(fileStateCache);
            }
            if (tool instanceof com.mewcode.tool.impl.ReadFileTool rf) {
                rf.setFileStateCache(fileStateCache);
            }
        }

        // 构建 Agent
        conversation = new ConversationManager();
        agent = new Agent(client, registry, protocol, providerCfg);
        agent.setFileHistory(fileHistory);
        agent.setInstructions(instructionsContent);
        agent.setMemoryContent(memoryContent);
        agent.setChecker(permChecker);
        agent.setWorkDir(workDir);
        agent.setSessionId(sessionId);

        // 通知函数：排空团队邮箱和任务通知
        agent.setNotificationFn(() -> {
            var notes = new ArrayList<String>();
            notes.addAll(com.mewcode.teams.TeammateRunner.drainLeadMailbox(teamManager));
            if (subAgentTaskManager != null) {
                for (var n : subAgentTaskManager.drainNotifications()) {
                    notes.add("<task-notification>Task %s: %s (%s)</task-notification>"
                            .formatted(n.taskId(), n.name(), n.status()));
                }
            }
            return notes;
        });

        // 工具名过滤器（有效值语义）：子智能体关闭时只隐藏 Agent/Team 工具、其余全放行；
        // 有效协调者开启时使用协调者白名单；否则全工具可用。lambda 动态读取 volatile 字段，
        // 配置热重载与 POST /agents、POST /subagents 切换后立即生效。
        agent.setToolNameFilter(name -> {
            if (!subagentsEnabled && SubagentToolPolicy.isSubagentTool(name)) return false;
            if (!effectiveCoordinatorMode()) return true;
            return com.mewcode.teams.Coordinator.isCoordinatorTool(name);
        });
        agent.setCoordinatorActiveFn(() ->
                com.mewcode.teams.Coordinator.isActive(effectiveCoordinatorMode()));

        // 子 Agent 关联
        if (registry.get("Agent") instanceof AgentTool at) {
            at.setProgressListener(progress -> {}); // remote 模式不需要 TUI 进度回调
        }

        // Hook 引擎
        List<HookConfig> startHooks = hookConfigs == null ? List.of() : hookConfigs;
        hookEngine = buildHookEngine(startHooks);
        hookEngine.setAuditListener((event, detail) -> audit(event, "bearer", null, detail));
        hooksCount = startHooks.size();
        agent.setHookEngine(hookEngine);

        // Skill 加载：内建 + ~/.mewcode/skills + <workDir>/.mewcode/skills（每次启动按磁盘重读）
        skillCatalog = SkillCatalog.loadCatalog(workDir);
        announcedSkills.clear();
        // 与 TUI 一致：清单跟着项目走，随首条 system-reminder 注入对话，不进系统提示词；
        // 会话中途新增的 Skill 由 skillDelta 在下一轮以 system-reminder 补发。
        agent.setSkillSection(skillDelta());
        agent.setSkillDeltaFn(this::skillDelta);

        // Skill 工具：LoadSkill（内联激活正文 / fork 模式起隔离子 Agent）与 InstallSkill（安装后热注册命令）
        var loadSkillTool = new LoadSkillTool();
        loadSkillTool.setCatalog(skillCatalog);
        loadSkillTool.setForkHost(new RemoteSkillForkHost());
        registry.register(loadSkillTool);
        var installSkillTool = new InstallSkillTool();
        installSkillTool.setCatalog(skillCatalog);
        installSkillTool.setOnInstalled(name -> {
            // 安装后立即注册斜杠命令并广播 commands；正文执行时按需重读，系统提示词不动
            registerSkillCommand(cmdRegistry, name);
            publish("commands", buildCommandList());
        });
        registry.register(installSkillTool);

        // 命令注册：内建（CommandRegistry 构造）+ 用户/项目自定义命令（CommandLoader）+
        // 每个 Skill 的斜杠命令（/skill-name）。每次 initAgent 整体重建，避免重复注册或旧命令残留。
        cmdRegistry = createCommandRegistry(workDir);

        // 生命周期 hook：启动完成即触发 SESSION_START（镜像 TUI initializeProvider）
        fireHook(HookEngine.EventName.SESSION_START, null, null);
    }

    // ────────────────────────────────────────────────────────────────────
    // P1 接线：Skill / 自定义命令 / 自定义 Agent / 自动记忆 / 生命周期 hook
    // ────────────────────────────────────────────────────────────────────

    /**
     * 构建命令注册表：内建命令（{@link CommandRegistry} 构造）+ 用户/项目自定义命令
     *（{@link CommandLoader#registerUserCommands}，~/.mewcode/commands 与 &lt;workDir&gt;/.mewcode/commands）
     * + 每个 Skill 的斜杠命令（/skill-name，展开为 Skill 正文）。
     *
     * <p>用户命令与内建/Skill 命令同名时按 CommandLoader 语义跳过（内建优先）。
     * 每次启动 / /config/reload / /skills reload / Skill 目录变化时整体重建，旧命令不会残留也不会重复注册。
     */
    private CommandRegistry createCommandRegistry(String workDir) {
        CommandRegistry fresh = new CommandRegistry();
        CommandLoader.registerUserCommands(fresh, workDir);
        if (skillCatalog != null) {
            for (var meta : skillCatalog.list()) {
                registerSkillCommand(fresh, meta.name());
            }
        }
        return fresh;
    }

    /**
     * 为单个 Skill 注册斜杠命令（已存在则跳过；执行时按需重读 Skill 正文，安装/更新后立即生效）。
     */
    private void registerSkillCommand(CommandRegistry target, String name) {
        if (target == null || name == null || name.isBlank()) return;
        if (target.find(name).isPresent()) return;
        var skill = skillCatalog != null ? skillCatalog.get(name) : Optional.<SkillCatalog.Skill>empty();
        if (skill.isEmpty()) return;
        var meta = skill.get().meta();
        String description = meta.description() == null ? "" : meta.description();
        if (description.length() > 200) description = description.substring(0, 200) + "…";
        Command cmd = new Command(name, description + " [skill]",
                new String[]{}, Command.CommandType.PROMPT, false);
        String captured = name;
        target.register(cmd, ctx -> {
            var s = skillCatalog.get(captured);
            if (s.isEmpty()) return "[skill error] not found: " + captured;
            return s.get().promptBody();
        });
    }

    /** 每轮用户消息前检查 Skill 目录变化：变了就热重载目录、重建命令表并广播 commands（镜像 TUI）。 */
    private void refreshSkillsIfNeeded() {
        if (skillCatalog == null || client == null) return;
        if (!skillCatalog.needsReload()) return;
        String workDir = System.getProperty("user.dir");
        skillCatalog.reload(workDir);
        cmdRegistry = createCommandRegistry(workDir);
        publish("commands", buildCommandList());
    }

    /**
     * /skills reload：重读 Skill 目录（含 ~/.mewcode/skills 与 &lt;workDir&gt;/.mewcode/skills），
     * 重建命令表（内建 + 自定义命令 + 全部 Skill 斜杠命令）并广播 commands；返回当前 Skill 数。
     */
    private int reloadSkills() {
        if (skillCatalog == null) return 0;
        String workDir = System.getProperty("user.dir");
        skillCatalog.reload(workDir);
        cmdRegistry = createCommandRegistry(workDir);
        publish("commands", buildCommandList());
        return skillCatalog.list().size();
    }

    /**
     * 返回还没通知过模型的 Skill 清单并记入 announcedSkills（镜像 TUI skillDelta）。
     * 会话开始时首条 system-reminder 已带全量清单，这里只补后来新增的。
     */
    private String skillDelta() {
        if (skillCatalog == null) return "";
        var lines = new ArrayList<String>();
        for (var meta : skillCatalog.list()) {
            if (!announcedSkills.add(meta.name())) continue;
            String desc = meta.description();
            if (desc != null && desc.length() > 200) desc = desc.substring(0, 200) + "…";
            lines.add("- /" + meta.name() + ": " + desc);
        }
        return String.join("\n", lines);
    }

    /** 加载 Agent 定义（内建 + ~/.mewcode/agents + &lt;workDir&gt;/.mewcode/agents）；失败回退 AgentTool 内建分支。 */
    private Map<String, SubAgentSpec> loadAgentSpecs() {
        try {
            return AgentLoader.loadAll(Path.of(System.getProperty("user.dir")));
        } catch (RuntimeException e) {
            log("自定义 Agent 定义加载失败，回退内建 Agent：%s", errorMessage(e));
            return null;
        }
    }

    /**
     * 自定义 Agent 的模型解析（交给 {@link AgentTool#setModelResolver}）：按当前 active provider
     * 克隆一份设置并只替换 model 新建 LlmClient；解析失败或未配置 provider 时返回 null，
     * 由 AgentTool 回退到父 client（与 "inherit" 一致）。
     */
    private LlmClient resolveSubagentModel(String model) {
        if (model == null || model.isBlank()) return null;
        String trimmed = model.trim();
        if (trimmed.equalsIgnoreCase("inherit")) return null;
        ProviderConfig base = activeProvider();
        if (base == null) return null;
        try {
            ProviderConfig copy = new ProviderConfig();
            copy.setName(base.getName());
            copy.setProtocol(base.getProtocol());
            copy.setBaseUrl(base.getBaseUrl());
            copy.setModel(trimmed);
            copy.setApiKey(base.getApiKey());
            copy.setApiKeyEnv(base.getApiKeyEnv());
            copy.setThinking(base.isThinking());
            copy.setReasoningEffort(base.getReasoningEffort());
            copy.setContextWindow(base.getContextWindow());
            copy.setMaxOutputTokens(base.getMaxOutputTokens());
            copy.setModels(base.getModels());
            copy.setAvailableModels(base.getAvailableModels());
            var env = PromptBuilder.detectEnvironment(trimmed);
            String systemPrompt = PromptBuilder.buildSystemPrompt(env, new PromptBuilder.BuildOptions());
            return LlmClient.create(copy, systemPrompt);
        } catch (RuntimeException e) {
            log("子 Agent 模型解析失败 model=%s：%s（回退父客户端）", trimmed, errorMessage(e));
            return null;
        }
    }

    /**
     * 记忆清单 section（镜像 TUI buildMemorySection）：把长期记忆索引拼成 # Auto Memory 段，
     * 经 Agent.memoryContent 随首条 system-reminder 注入对话。无记忆时返回空串。
     */
    private String buildMemorySection() {
        MemoryManager manager = this.memoryManager;
        if (manager == null) return "";
        var memories = manager.getMemories();
        if (memories.isEmpty()) return "";
        var sb = new StringBuilder("# Auto Memory\n\n");
        for (String mem : memories) {
            sb.append(mem).append("\n\n");
        }
        return sb.toString();
    }

    /** 记录最近用过的工具（供记忆召回选择器跳过其用法说明；镜像 TUI recordRecentTool）。 */
    private void recordRecentTool(String name) {
        if (name == null || name.isBlank()) return;
        synchronized (recentToolNames) {
            recentToolNames.remove(name);
            recentToolNames.add(name);
            if (recentToolNames.size() > MAX_RECENT_TOOLS) {
                recentToolNames.remove(0);
            }
        }
    }

    private List<String> recentToolsSnapshot() {
        synchronized (recentToolNames) {
            return List.copyOf(recentToolNames);
        }
    }

    /**
     * 记忆召回预取（镜像 TUI prefetchRelevantMemories）：在虚拟线程里用 side-query LlmClient
     * 让选择器挑出相关记忆，8 秒超时；结果交给 Agent，在首轮工具执行后以 system-reminder 注入。
     * 选择器失败/超时/无 provider 都退化为空结果，绝不阻塞回合。
     */
    private CompletableFuture<MemoryRecall.RecallResult> prefetchRelevantMemories(String query) {
        MemoryManager manager = this.memoryManager;
        ProviderConfig provider = activeProvider();
        Agent agentRef = this.agent;
        if (manager == null || provider == null || agentRef == null) {
            return CompletableFuture.completedFuture(MemoryRecall.RecallResult.EMPTY);
        }
        var userDir = manager.userMemDir();
        var projectDir = manager.projectMemDir();
        List<String> recentTools = recentToolsSnapshot();
        return CompletableFuture.supplyAsync(() -> {
            try {
                MemoryRecall.SelectorFn selector = (systemPrompt, userMessage) -> {
                    LlmClient sideClient = LlmClient.create(provider, systemPrompt);
                    ConversationManager miniConv = new ConversationManager();
                    miniConv.addUserMessage(userMessage);
                    BlockingQueue<StreamEvent> events = sideClient.stream(miniConv, null);
                    var sb = new StringBuilder();
                    while (true) {
                        var event = events.take();
                        if (event instanceof StreamEvent.TextDelta td) {
                            sb.append(td.text());
                        } else if (event instanceof StreamEvent.StreamEnd
                                || event instanceof StreamEvent.Error) {
                            break;
                        }
                    }
                    return sb.toString();
                };
                // 已注入过对话的记忆直接排除（agent 的 surfaced 集合并发安全）
                Set<String> surfaced = agentRef.surfacedMemPathsSnapshot();
                var results = MemoryRecall.findRelevantMemories(
                        query, userDir, projectDir, recentTools, surfaced, selector);
                return MemoryRecall.RecallResult.of(results);
            } catch (RuntimeException e) {
                log("记忆召回预取失败：%s", errorMessage(e));
                return MemoryRecall.RecallResult.EMPTY;
            }
        }, runnable -> {
            // 虚拟线程 + 8 秒超时：超时中断后 Agent 侧拿到空/不完整结果，不会卡住回合
            Thread t = Thread.ofVirtual().name("memory-recall-prefetch").start(runnable);
            Thread.ofVirtual().start(() -> {
                try {
                    if (!t.join(Duration.ofSeconds(8))) {
                        t.interrupt();
                    }
                } catch (InterruptedException ignored) {
                }
            });
        });
    }

    /**
     * 触发记忆提取（镜像 TUI triggerMemoryExtraction）：只在正常完成的回合后调用；
     * shouldExtract 通过后丢给虚拟线程执行，不阻塞回合收尾。快照 client/conversation 避免热重载竞态。
     */
    private void triggerMemoryExtraction() {
        MemoryManager manager = this.memoryManager;
        LlmClient currentClient = this.client;
        ConversationManager conv = this.conversation;
        if (manager == null || currentClient == null || conv == null) return;
        if (!manager.shouldExtract()) return;
        Thread.startVirtualThread(() -> {
            try {
                manager.extract(currentClient, conv);
            } catch (RuntimeException e) {
                log("记忆提取失败：%s", errorMessage(e));
            }
        });
    }

    /**
     * 触发记忆整理（镜像 TUI triggerMemoryConsolidation）：内部自带时间/会话节流并在后台线程执行，
     * 失败只记日志，不影响回合。协议取当前 active provider 快照。
     */
    private void triggerMemoryConsolidation() {
        MemoryConsolidator consolidator = this.memoryConsolidator;
        LlmClient currentClient = this.client;
        ConversationManager conv = this.conversation;
        if (consolidator == null || currentClient == null || conv == null) return;
        ProviderConfig provider = activeProvider();
        String protocol = provider != null ? provider.getProtocol() : "anthropic";
        try {
            consolidator.maybeRun(currentClient, conv, protocol);
        } catch (RuntimeException e) {
            log("记忆整理触发失败：%s", errorMessage(e));
        }
    }

    /**
     * 生命周期 hook 触发入口（镜像 TUI fireHook）：命令 hook 同步执行、async hook 自带后台线程；
     * 任何异常或非成功输出只记日志，绝不阻断会话流程。
     */
    private void fireHook(HookEngine.EventName event, String toolName, Map<String, Object> args) {
        HookEngine engine = this.hookEngine;
        if (engine == null) return;
        try {
            engine.runHooks(new HookEngine.HookContext(event, toolName, args, null, null, null));
            for (var note : engine.drainNotifications()) {
                if (!note.success()) {
                    log("hook[%s] 未成功：%s", event.value(), note.output());
                }
            }
        } catch (RuntimeException e) {
            log("hook[%s] 执行失败：%s", event.value(), errorMessage(e));
        }
    }

    /**
     * Skill fork 宿主（镜像 TUI SkillForkHostImpl）：LoadSkill 遇到 mode=fork 时起一个隔离子 Agent，
     * 按 forkContext 策略带入父对话种子，只把子 Agent 最终输出返回主对话。
     *
     * <p>线程安全：client / provider / registry 在每次调用时取快照（volatile / 不可变列表），
     * 子 Agent 共享父级 ToolRegistry（含 MCP 工具动态替换）；共享状态与主对话的并发修改通过
     * 调用线程（工具执行线程即 Agent 主循环线程）串行化，不主动从后台线程触碰主对话。
     */
    private final class RemoteSkillForkHost implements SkillForkHost {

        @Override
        public void activateSkill(String name, String body) {
            ConversationManager conv = conversation;
            if (conv != null) {
                conv.addSystemReminder("<skill-name>" + name + "</skill-name>\n" + body);
            }
        }

        @Override
        public List<Message> snapshotParentMessages() {
            ConversationManager conv = conversation;
            if (conv == null) return List.of();
            return List.copyOf(conv.getMessages());
        }

        @Override
        public String runSubAgent(String body, List<Message> seed, String model) {
            LlmClient forkClient = client;
            ProviderConfig forkProvider = activeProvider();
            ToolRegistry forkRegistry = registry;
            if (forkClient == null || forkProvider == null || forkRegistry == null) {
                throw new IllegalStateException("no llm client (provider not selected)");
            }
            // 自定义 Agent 若声明了非 inherit 模型，走与 AgentTool 相同的 model 解析；失败回退父客户端
            LlmClient resolved = resolveSubagentModel(model);
            LlmClient effectiveClient = resolved != null ? resolved : forkClient;

            var subConv = new ConversationManager();
            if (seed != null) {
                for (var msg : seed) {
                    if ("user".equals(msg.getRole())) {
                        subConv.addUserMessage(msg.getContent());
                    } else if ("assistant".equals(msg.getRole())) {
                        subConv.addAssistantMessage(msg.getContent());
                    }
                }
            }
            subConv.addUserMessage(body);

            var subAgent = new Agent(effectiveClient, forkRegistry, forkProvider.getProtocol(), forkProvider);
            subAgent.setWorkDir(System.getProperty("user.dir"));
            if (permChecker != null) subAgent.setChecker(permChecker);
            var output = new StringBuilder();
            BlockingQueue<AgentEvent> queue = subAgent.run(subConv);
            while (true) {
                AgentEvent event;
                try {
                    event = queue.poll(60, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("skill sub-agent interrupted");
                }
                if (event == null) {
                    throw new IllegalStateException("skill sub-agent timed out waiting for events");
                }
                switch (event) {
                    case AgentEvent.StreamText st -> output.append(st.text());
                    case AgentEvent.ErrorEvent err ->
                            throw new IllegalStateException("skill sub-agent failed: " + err.message());
                    case AgentEvent.LoopComplete lc -> {
                        return output.toString();
                    }
                    default -> {
                    }
                }
            }
        }
    }

    // ────────────────────────────────────────────────────────────────────
    // 智能体三开关（有效值语义）与沙箱接线
    // ────────────────────────────────────────────────────────────────────

    /**
     * 有效协调者模式：协调者与子智能体同时开启才生效。
     * 字段 {@code enableCoordinatorMode} 保留配置原始值。
     */
    private boolean effectiveCoordinatorMode() {
        return enableCoordinatorMode && subagentsEnabled;
    }

    /**
     * 有效 fork 开关：fork 未被关闭、子智能体开启，且未进入有效协调者模式。
     * 字段 {@code forkDisabled} 保留配置原始值（{@code !enable_fork}）。
     */
    private boolean effectiveForkEnabled() {
        return !forkDisabled && subagentsEnabled && !effectiveCoordinatorMode();
    }

    /** 配置中保存的原始三值（未归一化），用于 configured 回显。 */
    private Map<String, Object> configuredAgentSettings() {
        Map<String, Object> configured = new LinkedHashMap<>();
        configured.put("subagentsEnabled", subagentsEnabled);
        configured.put("coordinatorMode", enableCoordinatorMode);
        configured.put("forkEnabled", !forkDisabled);
        configured.put("maxSubagentDepth", maxSubagentDepth);
        return configured;
    }

    /** 有效三值 + configured：agent_settings 事件 data 与 POST /agents 响应共用。 */
    private Map<String, Object> agentSettingsWire() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("subagentsEnabled", subagentsEnabled);
        out.put("coordinatorMode", effectiveCoordinatorMode());
        out.put("forkEnabled", effectiveForkEnabled());
        out.put("maxSubagentDepth", maxSubagentDepth);
        out.put("configured", configuredAgentSettings());
        return out;
    }

    /** 把有效三值同步到 AgentTool（fork 开关与协调者默认 team_name 需显式同步）。 */
    private void syncAgentTool() {
        if (registry == null) return;
        if (registry.get("Agent") instanceof AgentTool agentTool) {
            agentTool.setForkDisabled(!effectiveForkEnabled());
            agentTool.setCoordinatorMode(effectiveCoordinatorMode());
            agentTool.setMaxSubagentDepth(maxSubagentDepth);
        }
    }

    /** 广播 agent_settings 事件（有效三值 + 原始 configured）。 */
    private void broadcastAgentSettings() {
        broadcast(Map.of("type", "agent_settings", "data", agentSettingsWire()));
    }

    /** subagents 事件 data：保留 enabled 兼容字段，同时带有效三值与 configured。 */
    private Map<String, Object> subagentsEventData(boolean enabled) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("enabled", enabled);
        data.put("subagentsEnabled", subagentsEnabled);
        data.put("coordinatorMode", effectiveCoordinatorMode());
        data.put("forkEnabled", effectiveForkEnabled());
        data.put("maxSubagentDepth", maxSubagentDepth);
        data.put("configured", configuredAgentSettings());
        return data;
    }

    /**
     * 把当前 sandbox 配置接到 BashTool 与 PermissionChecker（启动与热重载共用）。
     *
     * <p>仅当 {@code sandbox.enabled} 且当前平台沙箱可用时启用：BashTool 通过沙箱执行命令。
     * 仅当沙箱真正提供文件系统隔离（{@link com.mewcode.sandbox.Sandbox#restrictsFilesystem()}）时，
     * {@code sandbox.autoAllow} 才把命令自动放行交给 PermissionChecker；Windows Job Object 只做
     * 资源/生命周期隔离，不限制文件系统，因此仍走正常审批，避免“无文件系统隔离却自动放行”。
     * 未配置/关闭或平台不支持（无实现或不可用）时清空沙箱并关闭自动放行，保持默认行为不变。
     */
    private void applySandbox() {
        com.mewcode.config.SandboxYamlConfig cfg = sandboxConfig;
        boolean wanted = cfg != null && cfg.isEnabled();
        if (wanted) {
            com.mewcode.sandbox.Sandbox sandbox = sandboxInstance;
            if (sandbox == null) {
                sandbox = com.mewcode.sandbox.SandboxFactory.create();
                sandboxInstance = sandbox;
            }
            if (sandbox == null || !sandbox.isAvailable()) {
                wanted = false;
            }
        }
        if (!wanted) {
            if (registry != null) {
                for (var t : registry.listTools()) {
                    if (t instanceof com.mewcode.tool.impl.BashTool bt) {
                        bt.setSandbox(null);
                        bt.setSandboxConfig(null);
                    }
                }
            }
            if (permChecker != null) permChecker.setSandboxEnabled(false);
            return;
        }
        String workDir = System.getProperty("user.dir");
        var config = new com.mewcode.sandbox.SandboxConfig(
                List.of(workDir, "/tmp"),
                permChecker != null ? permChecker.getDenyWrite() : List.of(),
                cfg.isNetworkEnabled());
        if (registry != null) {
            for (var t : registry.listTools()) {
                if (t instanceof com.mewcode.tool.impl.BashTool bt) {
                    bt.setSandbox(sandboxInstance);
                    bt.setSandboxConfig(config);
                }
            }
        }
        if (permChecker != null) {
            boolean fsIsolated = sandboxInstance != null && sandboxInstance.restrictsFilesystem();
            permChecker.setSandboxEnabled(cfg.isAutoAllow() && fsIsolated);
        }
    }

    /** 当前沙箱是否实际生效（配置开启且平台沙箱可用）。 */
    private boolean sandboxEffectiveEnabled() {
        com.mewcode.config.SandboxYamlConfig cfg = sandboxConfig;
        if (cfg == null || !cfg.isEnabled()) return false;
        com.mewcode.sandbox.Sandbox sandbox = sandboxInstance;
        return sandbox != null && sandbox.isAvailable();
    }

    /**
     * GET /config/current 的 sandbox 有效值：
     * {enabled, autoAllow, autoAllowEnforced, networkEnabled, driver, filesystemRestricted, networkRestricted}。
     *
     * <p>{@code autoAllow/networkEnabled} 回显配置；{@code enabled/autoAllowEnforced/filesystemRestricted/networkRestricted}
     * 反映实际生效能力。Windows Job Object（driver=job-object）不限制文件系统与网络，后两者恒为 false。
     */
    private Map<String, Object> sandboxWire() {
        com.mewcode.config.SandboxYamlConfig cfg = sandboxConfig;
        Map<String, Object> out = new LinkedHashMap<>();
        boolean enabled = sandboxEffectiveEnabled();
        com.mewcode.sandbox.Sandbox sandbox = sandboxInstance;
        boolean fsRestricted = enabled && sandbox != null && sandbox.restrictsFilesystem();
        boolean netRestricted = enabled && sandbox != null && sandbox.restrictsNetwork();
        out.put("enabled", enabled);
        out.put("autoAllow", cfg == null || cfg.isAutoAllow());
        out.put("autoAllowEnforced", enabled && cfg != null && cfg.isAutoAllow() && fsRestricted);
        out.put("networkEnabled", cfg != null && cfg.isNetworkEnabled());
        out.put("driver", sandbox != null ? sandbox.driverName() : null);
        out.put("filesystemRestricted", fsRestricted);
        out.put("networkRestricted", netRestricted);
        return out;
    }

    /** hooks 全量对象数组（字段对应 HookConfig，空字符串/空集合省略）。 */
    private static List<Map<String, Object>> hookConfigsWire(List<HookConfig> hooks) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (hooks == null) return out;
        for (HookConfig h : hooks) {
            if (h == null) continue;
            Map<String, Object> m = new LinkedHashMap<>();
            putIfPresent(m, "id", h.getId());
            putIfPresent(m, "event", h.getEvent());
            putIfPresent(m, "condition", h.getCondition());
            putIfPresent(m, "type", h.getType());
            putIfPresent(m, "command", h.getCommand());
            putIfPresent(m, "message", h.getMessage());
            m.put("reject", h.isReject());
            m.put("once", h.isOnce());
            m.put("async", h.isAsync());
            putIfPresent(m, "onError", h.getOnError());
            putIfPresent(m, "url", h.getUrl());
            putIfPresent(m, "method", h.getMethod());
            if (h.getHeaders() != null && !h.getHeaders().isEmpty()) m.put("headers", h.getHeaders());
            putIfPresent(m, "body", h.getBody());
            m.put("timeout", h.getTimeout());
            out.add(m);
        }
        return out;
    }

    /** mcpServers 全量对象数组：{name, command?, args?, url?, headers?, env?}，空值省略。 */
    private static List<Map<String, Object>> mcpConfigsWire(List<McpServerConfig> configs) {
        List<Map<String, Object>> out = new ArrayList<>();
        if (configs == null) return out;
        for (McpServerConfig c : configs) {
            if (c == null) continue;
            Map<String, Object> m = new LinkedHashMap<>();
            putIfPresent(m, "name", c.getName());
            putIfPresent(m, "command", c.getCommand());
            if (c.getArgs() != null && !c.getArgs().isEmpty()) m.put("args", c.getArgs());
            putIfPresent(m, "url", c.getUrl());
            if (c.getHeaders() != null && !c.getHeaders().isEmpty()) m.put("headers", c.getHeaders());
            if (c.getEnv() != null && !c.getEnv().isEmpty()) m.put("env", c.getEnv());
            out.add(m);
        }
        return out;
    }

    private static void putIfPresent(Map<String, Object> m, String key, String value) {
        if (value != null && !value.isBlank()) m.put(key, value);
    }

    // ────────────────────────────────────────────────────────────────────
    // 配置热重载（providers / hooks / MCP / permission / subagents / coordinator / fork / sandbox）
    // ────────────────────────────────────────────────────────────────────

    /** 当前活动 provider（providers[0]）；未配置时为 null。 */
    private ProviderConfig activeProvider() {
        List<ProviderConfig> current = providers;
        return current == null || current.isEmpty() ? null : current.get(0);
    }

    /** 未配置模型服务时给 initAgent 用的占位 provider（不会用于真实请求）。 */
    private static ProviderConfig placeholderProvider() {
        ProviderConfig placeholder = new ProviderConfig();
        placeholder.setName("未配置");
        placeholder.setProtocol("openai-compat");
        placeholder.setBaseUrl("");
        placeholder.setModel("");
        placeholder.setApiKey("");
        return placeholder;
    }

    /**
     * POST /config/reload：重新读取启动时使用的配置文件，校验通过后把可热重载的配置一次性应用：
     * providers / 系统提示词 / client / protocol、permission_mode、hooks、mcp_servers、
     * enable_subagents、enable_coordinator_mode、enable_fork。不重启 JVM，也不重置会话 /
     * 终端 / 文件历史 / 待办 / 子智能体任务等运行时状态。
     *
     * <ul>
     *   <li>回合流式中（streaming==true）→ 409，不改任何状态；</li>
     *   <li>读取 / 校验 / 创建客户端 / 构建 hooks / 连接 MCP 失败 → 400，旧配置与旧 MCP 继续可用；</li>
     *   <li>成功 → 200 {ok:true, provider, model, protocol, subagentsEnabled, permissionMode,
     *       plan, coordinatorMode, forkEnabled, hooks, mcpServers, mcpErrors, attachments, reloaded}。</li>
     * </ul>
     *
     * <p>原子性：整个流程持有 {@link #providerReloadLock}（同时阻塞 tryBeginStreaming 与
     * /permission/mode、/model 等热切换），先在构建阶段把新 client、新 HookEngine、新 MCP 连接
     * 全部准备好，再在提交阶段只做内存替换；构建失败时旧配置与旧 MCP 连接保持可用。
     * 单个 MCP 服务器连接失败按启动时同样策略记录到 {@code mcpErrors} 并继续（部分成功可用），
     * 不使整个重载失败。
     *
     * <p>sandbox 配置随其它配置一起热重载：提交阶段更新 {@code sandboxConfig} 后重新把
     * BashTool / PermissionChecker 接线（{@code applySandbox()}）；未配置/关闭时清空沙箱并关闭自动放行。
     * 开关三值（subagents/coordinator/fork）在提交时按有效值归一化，并同步 AgentTool 的
     * forkDisabled / 协调者默认 team_name。
     *
     * <p>附件配额（{@code attachments.max_workspace_bytes} / {@code attachments.max_session_bytes}）
     * 在提交阶段随其它配置一起更新，后续上传/发消息按新值校验；响应中的 {@code attachments}
     * 给出生效值（缺省 500 MiB / 200 MiB）。
     */
    private void handleConfigReload(Context ctx) {
        synchronized (providerReloadLock) {
            if (streaming) {
                auditReloadFail(ctx, "streaming");
                configError(ctx, 409, CONFIG_RELOAD_BUSY);
                return;
            }
            var loaded = loadReloadedConfig();
            if (loaded.config() == null) {
                auditReloadFail(ctx, "invalid_config");
                configError(ctx, 400, loaded.error());
                return;
            }
            // 在锁内重新检查一次：锁外的 streaming 可能已开始（本锁保证回合启动与重载互斥）。
            // 持锁期间 tryBeginStreaming 会等待，新回合一定看到本次重载提交后的完整状态。
            if (streaming) {
                auditReloadFail(ctx, "streaming");
                configError(ctx, 409, CONFIG_RELOAD_BUSY);
                return;
            }
            AppConfig cfg = loaded.config();
            // 代理解析先于新客户端创建（LLM/MCP 客户端在 build 阶段捕获默认 ProxySelector）；
            // 若构建失败在返回前恢复旧设置，保证热重载原子性。
            com.mewcode.config.NetworkProxy.Settings previousProxy =
                    com.mewcode.config.NetworkProxy.current();
            com.mewcode.config.NetworkProxy.configure(cfg);

            List<ProviderConfig> snapshot = List.copyOf(cfg.getProviders());
            ProviderConfig newProvider = snapshot.get(0);
            String newProtocol = newProvider.getProtocol();
            boolean previousSubagents = this.subagentsEnabled;
            boolean newSubagents = cfg.isSubagentsEnabled();
            boolean previousCoordinatorRaw = this.enableCoordinatorMode;
            boolean newCoordinator = cfg.isEnableCoordinatorMode();
            boolean previousForkRaw = !this.forkDisabled;
            boolean newForkRaw = cfg.isForkEnabled();
            int previousMaxDepth = this.maxSubagentDepth;
            int newMaxDepth = cfg.resolvedMaxSubagentDepth();
            boolean previousEffectiveCoordinator = effectiveCoordinatorMode();
            boolean previousEffectiveFork = effectiveForkEnabled();
            // 有效值归一化（与 AppConfig 一致的语义）
            boolean newEffectiveCoordinator = newCoordinator && newSubagents;
            boolean newEffectiveFork = newForkRaw && newSubagents && !newEffectiveCoordinator;
            boolean newForkDisabled = !newForkRaw;
            com.mewcode.config.SandboxYamlConfig newSandbox = cfg.getSandbox();
            // 附件配额（桌面端功能 9）：缺省键取默认值；热重载成功后立即对后续上传/发消息生效
            long newAttachmentMaxWorkspace = cfg.resolvedAttachmentsMaxWorkspaceBytes();
            long newAttachmentMaxSession = cfg.resolvedAttachmentsMaxSessionBytes();
            List<HookConfig> newHookConfigs = cfg.getHooks() == null ? List.of() : List.copyOf(cfg.getHooks());
            List<McpServerConfig> newMcpConfigs = cfg.getMcpServers() == null
                    ? List.of() : List.copyOf(cfg.getMcpServers());
            // 配置缺失/空白 → 保持当前模式不动；否则按启动同样规则解析（未知值/plan 回退 DEFAULT）。
            String rawPermissionMode = cfg.getPermissionMode();
            PermissionMode requestedPermissionMode =
                    rawPermissionMode == null || rawPermissionMode.isBlank()
                            ? null : PermissionMode.fromConfig(rawPermissionMode);

            // ── 构建阶段：只创建新对象，不改任何生效状态；任何一步失败都保持旧配置可用 ──
            // 1) system prompt + 新客户端（失败则保持旧配置，不产生任何副作用）
            LlmClient newClient;
            try {
                var env = PromptBuilder.detectEnvironment(newProvider.getModel());
                var options = new PromptBuilder.BuildOptions();
                String systemPrompt = PromptBuilder.buildSystemPrompt(env, options);
                newClient = LlmClient.create(newProvider, systemPrompt);
            } catch (RuntimeException e) {
                log("配置热重载失败：%s", errorMessage(e));
                com.mewcode.config.NetworkProxy.restore(previousProxy);
                auditReloadFail(ctx, "provider_build_failed");
                configError(ctx, 400, errorMessage(e));
                return;
            }
            // 客户端构造（如 anthropic 探测上下文窗口）可能回填 provider 的 fetchedContextWindow，
            // 因此重新取一次 active provider 再交给 Agent。
            newProvider = snapshot.get(0);

            // 2) 新 HookEngine（不触碰当前 hookEngine / agent 的 hook 引用）
            HookEngine newHookEngine;
            try {
                newHookEngine = buildHookEngine(newHookConfigs);
                newHookEngine.setAuditListener((event, detail) -> audit(event, "bearer", null, detail));
            } catch (RuntimeException e) {
                log("配置热重载失败（hooks）：%s", errorMessage(e));
                com.mewcode.config.NetworkProxy.restore(previousProxy);
                auditReloadFail(ctx, "hooks_build_failed");
                configError(ctx, 400, errorMessage(e));
                return;
            }

            // 3) 新 MCP 连接：旧 mcpManager 保持工作直到提交完成；未初始化 Agent（无 registry）时
            //    没有工具挂载点，不发起连接，避免无谓拉起 MCP 子进程。
            McpBuild newMcp;
            if (registry != null) {
                try {
                    newMcp = buildMcp(newMcpConfigs);
                } catch (RuntimeException e) {
                    log("配置热重载失败（MCP）：%s", errorMessage(e));
                    com.mewcode.config.NetworkProxy.restore(previousProxy);
                    auditReloadFail(ctx, "mcp_build_failed");
                    configError(ctx, 400, errorMessage(e));
                    return;
                }
            } else {
                newMcp = new McpBuild(null, List.of(), List.of(), List.of(), "");
            }

            // ── 提交阶段：所有新对象已就绪，此处只做内存替换/广播，不再做可能失败的 I/O ──
            this.mcpConfigs = newMcpConfigs;
            this.hookConfigs = newHookConfigs;
            this.providers = snapshot;
            this.client = newClient;
            this.subagentsEnabled = newSubagents;
            this.enableCoordinatorMode = newCoordinator;
            this.forkDisabled = newForkDisabled;
            this.maxSubagentDepth = newMaxDepth;
            this.sandboxConfig = newSandbox;
            this.proxyConfig = cfg.getProxy();
            this.attachmentMaxWorkspaceBytes = newAttachmentMaxWorkspace;
            this.attachmentMaxSessionBytes = newAttachmentMaxSession;
            applyReloadedSecurity(cfg.getSecurity());
            // 机器人：配置里出现 bots 段时按新配置重建（未配置 bots 段则保留原实例）
            if (cfg.getBots() != null) {
                this.botManager = new BotManager(cfg.getBots());
            }

            this.hookEngine = newHookEngine;
            this.hooksCount = newHookConfigs.size();
            if (agent != null) {
                agent.reconfigure(newClient, newProtocol, newProvider);
                agent.setHookEngine(newHookEngine);
                // 工具名过滤器 / 协调模式函数是 lambda，启动时直接读本实例的 volatile 字段
                // （subagentsEnabled / enableCoordinatorMode），因此这里无需重设 filter；
                // 协调模式与子智能体开关即时生效。
            }
            if (registry != null) {
                if (registry.get(ToolSearchTool.TOOL_SEARCH_TOOL_NAME) instanceof ToolSearchTool toolSearch) {
                    toolSearch.setProtocol(newProtocol);
                }
                if (registry.get("Agent") instanceof AgentTool agentTool) {
                    agentTool.reconfigure(newClient, newProtocol, newProvider);
                    // fork 开关与协调者默认 team_name 不是动态读取，必须按有效值同步到工具实例
                    agentTool.setForkDisabled(!newEffectiveFork);
                    agentTool.setCoordinatorMode(newEffectiveCoordinator);
                    agentTool.setMaxSubagentDepth(newMaxDepth);
                    // 自定义 Agent 定义（内建 + ~/.mewcode/agents + <workDir>/.mewcode/agents）按磁盘重读，
                    // 新增/修改/删除后无需重启；非 inherit model 仍经 modelResolver 解析
                    Map<String, SubAgentSpec> freshSpecs = loadAgentSpecs();
                    this.agentSpecs = freshSpecs;
                    agentTool.setAgentSpecs(freshSpecs);
                    agentTool.setModelResolver(this::resolveSubagentModel);
                }
            }

            // 3.5) 自定义命令 / Skill 斜杠命令 / 记忆清单刷新：完整重建命令表（内建 + 用户/项目 commands +
            //      当前 Skill 目录），旧命令不残留、不会重复注册；Skill 目录变化后新 Skill 由 skillDelta 补发。
            String workDir = System.getProperty("user.dir");
            if (skillCatalog != null) {
                skillCatalog.reload(workDir);
            }
            this.cmdRegistry = createCommandRegistry(workDir);
            this.memoryContent = buildMemorySection();
            if (agent != null) {
                agent.setMemoryContent(this.memoryContent);
            }

            // 4) MCP 工具整体替换：按前缀移除旧工具并注册新工具（不动内建工具），再按新 provider 重算加载策略。
            //    replaceByPrefix 一次性移除全部 mcp__ 工具并注册本次已连接好的新工具；即使新配置没有 MCP，
            //    也会清掉旧 MCP 工具（含上一轮遗留/测试注入的 mcp__ 工具）。
            McpManager oldMcpManager = this.mcpManager;
            if (registry != null) {
                registry.replaceByPrefix(McpManager.MCP_TOOL_PREFIX, newMcp.tools());
                var active = snapshot.get(0);
                com.mewcode.mcp.McpLoadingStrategy.decideAndApply(
                        registry, active.getBaseUrl(), active.resolvedContextWindow());
            }
            this.mcpManager = newMcp.manager();
            this.mcpServerNames = newMcp.serverNames();
            this.mcpErrors = newMcp.errors();
            this.mcpInstructions = newMcp.instructions();
            this.mcpInstructionSeed = newMcp.instructions();
            for (var e : newMcp.errors()) System.err.println("MCP error: " + e);
            if (oldMcpManager != null && oldMcpManager != newMcp.manager()) {
                try {
                    // 旧 manager 在新连接已就绪并提交后关闭，旧工具已从 registry 移除
                    oldMcpManager.shutdown();
                } catch (RuntimeException e) {
                    log("旧 MCP 连接关闭失败：%s", errorMessage(e));
                }
            }

            // 5) permission_mode：PLAN 中只更新退出后恢复的模式，保持 PLAN；非 PLAN 立即切换。
            boolean permissionChanged = false;
            PermissionMode appliedPermissionMode = null;
            if (requestedPermissionMode != null && permChecker != null) {
                if (permChecker.getMode() == PermissionMode.PLAN) {
                    if (prePlanMode != requestedPermissionMode) {
                        prePlanMode = requestedPermissionMode;
                        permissionChanged = true;
                        appliedPermissionMode = requestedPermissionMode;
                    }
                } else {
                    if (permChecker.getMode() != requestedPermissionMode) {
                        permChecker.setMode(requestedPermissionMode);
                        permissionChanged = true;
                        appliedPermissionMode = requestedPermissionMode;
                    }
                    prePlanMode = requestedPermissionMode;
                }
            }

            // 6) 沙箱配置热重载：按新 sandbox 节点重新接线 BashTool / PermissionChecker
            applySandbox();

            // 配置中存在无效开关组合时打印中文警告（仍按有效值运行）
            for (String warning : AppConfig.switchWarnings(newCoordinator, newForkRaw, newSubagents)) {
                log("%s", warning);
            }
            log("配置热重载生效 provider=%s model=%s protocol=%s permission=%s subagents=%s coordinator[有效]=%s fork[有效]=%s hooks=%d mcp=%d",
                    newProvider.getName(), newProvider.getModel(), newProtocol,
                    currentPermissionMode().wire(), newSubagents, newEffectiveCoordinator,
                    newEffectiveFork, newHookConfigs.size(), newMcp.serverNames().size());
            // 通知前端当前模型/上下文窗口已变（桌面端保存设置触发重载时无需重连或刷新）
            broadcast(Map.of("type", "model", "data", modelEventData(newProvider)));
            if (previousSubagents != newSubagents) {
                broadcast(Map.of("type", "subagents", "data", subagentsEventData(newSubagents)));
            }
            if (permissionChanged) {
                // 与 /permission/mode 保持一致：非 PLAN 只发 permission_mode；PLAN 中不退出计划，
                // 只把下拉框显示的非计划审批模式刷新为配置值（不广播 mode 事件）。
                broadcast(permissionModeEvent(appliedPermissionMode));
            }
            if (previousSubagents != newSubagents || previousCoordinatorRaw != newCoordinator
                    || previousForkRaw != newForkRaw
                    || previousMaxDepth != newMaxDepth
                    || previousEffectiveCoordinator != newEffectiveCoordinator
                    || previousEffectiveFork != newEffectiveFork) {
                broadcastAgentSettings();
            }
            if (previousEffectiveCoordinator != newEffectiveCoordinator) {
                log("协调模式（有效值）已切换 -> %s", newEffectiveCoordinator);
            }
            // 命令面板同步：自定义命令 / Skill 斜杠命令在 /config/reload 后立即生效
            publish("commands", buildCommandList());

            Map<String, Object> body = new LinkedHashMap<>();
            body.put("ok", true);
            body.put("provider", newProvider.getName());
            body.put("model", newProvider.getModel());
            body.put("protocol", newProtocol);
            body.put("subagentsEnabled", newSubagents);
            body.put("permissionMode", currentPermissionMode().wire());
            body.put("plan", isPlanMode());
            body.put("coordinatorMode", newEffectiveCoordinator);
            body.put("forkEnabled", newEffectiveFork);
            body.put("maxSubagentDepth", newMaxDepth);
            body.put("hooks", newHookConfigs.size());
            body.put("mcpServers", newMcp.serverNames());
            body.put("mcpErrors", newMcp.errors());
            body.put("attachments", attachmentQuotaWire());
            body.put("proxy", com.mewcode.config.NetworkProxy.describe());
            body.put("security", securityWire());
            body.put("configured", configuredAgentSettings());
            body.put("reloaded", true);
            audit("config.reload", "bearer", clientIp(ctx), Map.of(
                    "outcome", "ok", "provider", newProvider.getName(),
                    "model", newProvider.getModel(), "protocol", newProtocol));
            ctx.json(body);
        }
    }

    private static final String CONFIG_RELOAD_BUSY = "当前有任务正在执行，请等待结束后再保存";

    /** 配置文件中 proxy 原始值（缺省字段为 null/空串）；设置页据此回显并保存。 */
    private Map<String, Object> proxyConfiguredWire() {
        var p = proxyConfig;
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("configured", p != null);
        out.put("enabled", p == null ? null : p.getEnabled());
        out.put("host", p == null || p.getHost() == null ? "" : p.getHost());
        out.put("port", p == null ? null : p.getPort());
        out.put("noProxy", p == null || p.getNoProxy() == null ? "" : p.getNoProxy());
        return out;
    }

    /** 当前生效的附件配额（字节），供 GET /config/current 与 POST /config/reload 诊断。 */
    private Map<String, Object> attachmentQuotaWire() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("maxWorkspaceBytes", attachmentMaxWorkspaceBytes);
        out.put("maxSessionBytes", attachmentMaxSessionBytes);
        return out;
    }

    /** 热重载错误响应：固定 {"ok":false,"error":"..."} 形状，字段顺序稳定。 */
    private static void configError(Context ctx, int status, String message) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", false);
        body.put("error", message != null && !message.isBlank()
                ? message : "Failed to reload configuration");
        ctx.status(status).json(body);
    }

    /** 热重载读取结果：config 非空表示成功，否则 error 为失败原因。 */
    private record ReloadConfigResult(AppConfig config, String error) {}

    /**
     * 读取并校验配置文件；失败返回 config==null 的结果。
     * 读取路径与启动一致：显式 configPath 或 ConfigLoader 默认候选（home / cwd，含合并规则）。
     */
    private ReloadConfigResult loadReloadedConfig() {
        try {
            AppConfig cfg = ConfigLoader.load(configPath);
            if (cfg == null || cfg.getProviders() == null || cfg.getProviders().isEmpty()) {
                return new ReloadConfigResult(null, "No providers configured");
            }
            return new ReloadConfigResult(cfg, null);
        } catch (ConfigLoader.ConfigException | RuntimeException e) {
            String error = errorMessage(e);
            log("配置热重载读取失败：%s", error);
            return new ReloadConfigResult(null, error);
        }
    }

    private static String errorMessage(Throwable e) {
        String msg = e.getMessage();
        return msg == null || msg.isBlank() ? e.getClass().getSimpleName() : msg;
    }

    /** GET /config/current：诊断/测试用，返回当前活动 provider/model/protocol/窗口与 provider 数。 */
    private void handleConfigCurrent(Context ctx) {
        List<ProviderConfig> current = providers;
        ProviderConfig active = current == null || current.isEmpty() ? null : current.get(0);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.put("provider", active != null ? active.getName() : null);
        body.put("model", active != null ? active.getModel() : null);
        body.put("protocol", active != null ? active.getProtocol() : null);
        body.put("models", active != null ? providerModels(active) : List.of());
        body.put("contextWindow", active != null ? active.resolvedContextWindow() : 0);
        body.put("reasoningEffort", active != null ? active.resolvedReasoningEffort() : "");
        body.put("permissionMode", currentPermissionMode().wire());
        body.put("plan", isPlanMode());
        body.put("providerCount", current == null ? 0 : current.size());
        body.put("sessionId", sessionId);
        // 开关三值与 sandbox 均按有效值输出；configured 保留配置原始三值供设置页回显
        body.put("subagentsEnabled", subagentsEnabled);
        body.put("coordinatorMode", effectiveCoordinatorMode());
        body.put("forkEnabled", effectiveForkEnabled());
        body.put("maxSubagentDepth", maxSubagentDepth);
        // hooks / mcpServers 输出全量对象数组（不再只是数量/名称），供设置页回显编辑
        body.put("hooks", hookConfigsWire(hookConfigs));
        body.put("mcpServers", mcpConfigsWire(mcpConfigs));
        body.put("mcpErrors", mcpErrors);
        body.put("attachments", attachmentQuotaWire());
        body.put("proxy", com.mewcode.config.NetworkProxy.describe());
        body.put("proxyConfigured", proxyConfiguredWire());
        body.put("security", securityWire());
        body.put("configured", configuredAgentSettings());
        body.put("sandbox", sandboxWire());
        body.put("bots", botsStatusWire());
        // 脱敏 provider 列表：只给元数据与 hasStoredKey 布尔值，绝不包含 api_key（设置页凭据管理用）。
        body.put("providers", providersWire(current));
        ctx.json(body);
    }

    // ────────────────────────────────────────────────────────────────────
    // 机器人（IM 网关）HTTP 接入与回合桥接
    // ────────────────────────────────────────────────────────────────────

    /** bots 状态（脱敏）：无 manager 时返回 enabled=false / channels=[]。 */
    private Map<String, Object> botsStatusWire() {
        BotManager manager = botManager;
        if (manager == null) {
            Map<String, Object> status = new LinkedHashMap<>();
            status.put("enabled", false);
            status.put("channels", List.of());
            return status;
        }
        return manager.status();
    }

    /** GET /bots：返回脱敏后的机器人状态。 */
    private void handleBotsStatus(Context ctx) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", true);
        body.putAll(botsStatusWire());
        ctx.json(body);
    }

    /** POST /bots/test body {name}：向指定渠道发送连通性测试消息。 */
    private void handleBotsTest(Context ctx) {
        Map<?, ?> req = readJsonObject(ctx);
        if (req == null) {
            jsonError(ctx, 400, "invalid_request", "请求体必须是 JSON 对象");
            return;
        }
        Object rawName = req.get("name");
        String name = rawName instanceof String s ? s.trim() : "";
        if (name.isEmpty()) {
            jsonError(ctx, 400, "invalid_request", "缺少 name");
            return;
        }
        BotManager manager = botManager;
        if (manager == null) {
            jsonError(ctx, 403, "bots_disabled", "机器人功能未启用");
            return;
        }
        try {
            manager.test(name);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("ok", true);
            body.put("sent", true);
            ctx.json(body);
        } catch (BotException e) {
            jsonError(ctx, botErrorStatus(e.code()), e.code(), e.getMessage());
        }
    }

    /** 渠道回调 GET：仅企业微信 echostr 回调 URL 验证。 */
    private void handleBotEcho(Context ctx, BotManager manager, BotChannel channel, String name) {
        String ip = clientIp(ctx);
        if (!"wecom".equalsIgnoreCase(channel.getType())) {
            jsonError(ctx, 405, "method_not_allowed", "仅企业微信渠道支持 GET 回调验证");
            return;
        }
        try {
            String plain = manager.verifyEcho(channel, queryMap(ctx));
            audit("bot.inbound", "bot:" + name, ip, Map.of(
                    "outcome", "ok", "channel", name, "type", "wecom", "result", "echostr_verified"));
            ctx.contentType("text/plain").result(plain);
        } catch (BotException e) {
            audit("bot.reject", "bot:" + name, ip, Map.of(
                    "outcome", "failed", "channel", name, "type", "wecom", "reason", e.code()));
            jsonError(ctx, botErrorStatus(e.code()), e.code(), e.getMessage());
        }
    }

    private static Map<String, String> queryMap(Context ctx) {
        Map<String, String> q = new LinkedHashMap<>();
        try {
            var params = ctx.queryParamMap();
            if (params != null) {
                for (var e : params.entrySet()) {
                    if (e.getKey() != null && e.getValue() != null && !e.getValue().isEmpty()) {
                        q.put(e.getKey(), e.getValue().get(0));
                    }
                }
            }
        } catch (RuntimeException ignored) {
            // 无 query 时忽略
        }
        return q;
    }

    private static Map<String, String> headersMap(Context ctx) {
        Map<String, String> h = new LinkedHashMap<>();
        try {
            var names = ctx.req().getHeaderNames();
            while (names != null && names.hasMoreElements()) {
                String key = names.nextElement();
                String value = ctx.req().getHeader(key);
                if (key != null && value != null) h.put(key, value);
            }
        } catch (RuntimeException ignored) {
            // headers 不可用时按空处理
        }
        return h;
    }

    /**
     * POST /bots/events/{name}：渠道 webhook 入站；token/官方验签、校验渠道与 allow_from 后异步执行 Agent 回合。
     * 入站限流（每渠道+IP，默认 60 次/分钟）与所有拒绝/入站均记审计。
     */
    private void handleBotEvent(Context ctx) {
        String name = ctx.pathParam("name");
        String ip = clientIp(ctx);
        BotManager manager = botManager;
        if (manager == null) {
            audit("bot.reject", "none", ip, Map.of(
                    "outcome", "failed", "channel", name, "type", "unknown", "reason", "bots_disabled"));
            jsonError(ctx, 403, "bots_disabled", "机器人功能未启用");
            return;
        }
        BotChannel channel = manager.findChannel(name);
        if (channel == null) {
            audit("bot.reject", "none", ip, Map.of(
                    "outcome", "failed", "channel", name, "type", "unknown", "reason", "channel_not_found"));
            jsonError(ctx, 404, "channel_not_found", "机器人渠道不存在: " + name);
            return;
        }
        // 1) 入站限流（在任何解析/验签之前，防爆破与刷量）
        RateLimiter.Decision rl = botRateLimiter.allow(name + ":" + ip);
        if (!rl.allowed()) {
            audit("rate_limit", "bot:" + name, ip, Map.of(
                    "outcome", "failed", "error", "rate_limited",
                    "channel", name, "type", channel.getType()));
            ctx.header("Retry-After", String.valueOf(rl.retryAfterSeconds()));
            ctx.status(429).json(Map.of("error", "rate_limited", "retryAfter", rl.retryAfterSeconds()));
            return;
        }
        if ("GET".equalsIgnoreCase(ctx.req().getMethod())) {
            handleBotEcho(ctx, manager, channel, name);
            return;
        }
        if (!manager.isEnabled()) {
            audit("bot.reject", "bot:" + name, ip, Map.of(
                    "outcome", "failed", "channel", name, "type", channel.getType(), "reason", "bots_disabled"));
            jsonError(ctx, 403, "bots_disabled", "机器人功能未启用");
            return;
        }
        if (!channel.isEnabled()) {
            audit("bot.reject", "bot:" + name, ip, Map.of(
                    "outcome", "failed", "channel", name, "type", channel.getType(), "reason", "channel_disabled"));
            jsonError(ctx, 403, "channel_disabled", "机器人渠道未启用");
            return;
        }
        // 2) 共享 token 校验：旧模式与 OneBot 始终校验；飞书/企微官方安全模式由验证/解密流程负责
        boolean official = manager.usesOfficialSecurity(channel);
        boolean sharedTokenRequired = !official || "onebot".equalsIgnoreCase(channel.getType());
        if (sharedTokenRequired) {
            String expected = channel.getToken();
            String provided = botTokenFrom(ctx);
            if (!constantTimeEquals(expected, provided)) {
                audit("bot.reject", "none", ip, Map.of(
                        "outcome", "failed", "channel", name, "type", channel.getType(), "reason", "invalid_token"));
                jsonError(ctx, 401, "invalid_token", "机器人入站 token 无效");
                return;
            }
        }
        Inbound inbound;
        try {
            // 官方回调验签/解密（飞书签名+AES、企微 msg_signature+AES、OneBot X-Signature），再解析统一格式
            inbound = manager.verifyAndParse(channel, headersMap(ctx), ctx.body(), queryMap(ctx));
        } catch (BotException e) {
            audit("bot.reject", "bot:" + name, ip, Map.of(
                    "outcome", "failed", "channel", name, "type", channel.getType(), "reason", e.code()));
            jsonError(ctx, botErrorStatus(e.code()), e.code(), e.getMessage());
            return;
        }
        if (inbound.isUrlVerification()) {
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("challenge", inbound.challenge());
            audit("bot.inbound", "bot:" + name, ip, Map.of(
                    "outcome", "ok", "channel", name, "type", channel.getType(), "result", "url_verification"));
            ctx.json(body);
            return;
        }
        audit("bot.inbound", "bot:" + name, ip, Map.of(
                "outcome", "ok", "channel", name, "type", channel.getType(), "result", "accepted",
                "user", nullToEmpty(inbound.user()), "conversation", nullToEmpty(inbound.conversation())));
        ctx.status(202).json(Map.of("ok", true, "accepted", true));
        startBotTurn(manager, channel, inbound);
    }

    private static String nullToEmpty(String s) {
        return s == null ? "" : s;
    }

    private static String botTokenFrom(Context ctx) {
        String header = ctx.header("X-Bot-Token");
        if (header != null && !header.isBlank()) return header.trim();
        String param = ctx.queryParam("token");
        return param == null ? null : param.trim();
    }

    private static boolean constantTimeEquals(String expected, String provided) {
        if (expected == null || expected.isBlank() || provided == null || provided.isBlank()) {
            return false;
        }
        return MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8),
                provided.getBytes(StandardCharsets.UTF_8));
    }

    private static int botErrorStatus(String code) {
        if (code == null) return 400;
        return switch (code) {
            case "invalid_request", "empty_message", "decrypt_failed" -> 400;
            case "invalid_token", "invalid_signature" -> 401;
            case "sender_not_allowed", "channel_disabled", "bots_disabled" -> 403;
            case "channel_not_found" -> 404;
            case "send_failed" -> 502;
            default -> 400;
        };
    }

    // ── 机器人回合：单活动会话，异步执行 handleUserMessage 并回发最终文本 ──

    private void startBotTurn(BotManager manager, BotChannel channel, Inbound inbound) {
        synchronized (botTurnLock) {
            if (streaming || activeBotTurn != null) {
                // 已有回合作业：不排队，直接异步告知稍后再试
                sendBotReplyAsync(manager, channel, inbound, BOT_BUSY_REPLY);
                return;
            }
            BotTurn turn = new BotTurn(manager, channel, inbound);
            activeBotTurn = turn;
            Thread.startVirtualThread(() -> runBotTurn(turn));
        }
    }

    private void runBotTurn(BotTurn turn) {
        try {
            if (streaming) {
                synchronized (turn) {
                    turn.reply.setLength(0);
                    turn.reply.append(BOT_BUSY_REPLY);
                }
                return;
            }
            handleUserMessage(turn.incoming.text(), List.of(), List.of());
        } catch (Throwable t) {
            log("[bot] 回合执行异常 channel=%s: %s", turn.channel.getName(), errorMessage(t));
            synchronized (turn) {
                if (!turn.finalized) {
                    if (turn.reply.length() > 0) turn.reply.append("\n\n");
                    turn.reply.append("⚠️ 执行失败: ").append(errorMessage(t));
                }
            }
        } finally {
            boolean stillActive;
            synchronized (botTurnLock) {
                stillActive = activeBotTurn == turn;
                if (stillActive) activeBotTurn = null;
            }
            if (stillActive) {
                // handleUserMessage 可能在没有触发 loop_complete 广播的情况下返回
                // （斜杠命令、未配置 provider、与桌面端抢 streaming 失败等）：兜底回发。
                String fallback = null;
                synchronized (turn) {
                    if (turn.reply.length() == 0 && streaming && !turn.permissionDenied && !turn.askSkipped) {
                        fallback = BOT_BUSY_REPLY;
                    }
                }
                dispatchBotReply(turn, fallback);
            }
        }
    }

    /**
     * broadcast 钩子：仅在存在活动 BotTurn 且当前确实处于 streaming 回合时生效，
     * 避免把回放/重连/桌面端回合的事件误算进机器人回复。
     */
    private void notifyBotTurn(Map<String, Object> msg) {
        BotTurn turn = activeBotTurn;
        if (turn == null || !streaming) return;
        String type = msg.get("type") == null ? "" : String.valueOf(msg.get("type"));
        Object rawData = msg.getOrDefault("data", Map.of());
        Map<?, ?> data = rawData instanceof Map<?, ?> m ? m : Map.of();
        switch (type) {
            case "stream_text" -> {
                Object text = data.get("text");
                if (text != null) {
                    String chunk = String.valueOf(text);
                    synchronized (turn) {
                        if (!turn.finalized) turn.reply.append(chunk);
                    }
                }
            }
            case "error" -> {
                Object message = data.get("message");
                String text = message == null || String.valueOf(message).isBlank()
                        ? "未知错误" : String.valueOf(message);
                synchronized (turn) {
                    if (!turn.finalized) {
                        if (turn.reply.length() > 0) turn.reply.append("\n\n");
                        turn.reply.append("⚠️ ").append(text);
                    }
                }
            }
            case "permission_request" -> {
                Object id = data.get("id");
                if (id != null && settlePermission(String.valueOf(id), "deny", BOT_PERMISSION_NOTICE)) {
                    synchronized (turn) {
                        turn.permissionDenied = true;
                    }
                    log("[bot] 自动拒绝权限请求 id=%s", id);
                }
            }
            case "ask_user" -> {
                Object id = data.get("id");
                if (id != null && settleQuestion(String.valueOf(id), Map.of())) {
                    synchronized (turn) {
                        turn.askSkipped = true;
                    }
                    log("[bot] 自动跳过追问 id=%s", id);
                }
            }
            case "loop_complete" -> {
                // 回合结束：先摘除活动标记，确保不会把后续事件回放给下一个回合
                synchronized (botTurnLock) {
                    if (activeBotTurn == turn) activeBotTurn = null;
                }
                dispatchBotReply(turn, null);
            }
            default -> {
                // replay_user / stream_end / turn_complete 等：不参与文本累加
            }
        }
    }

    private void dispatchBotReply(BotTurn turn, String fallback) {
        String reply;
        synchronized (turn) {
            if (turn.finalized) return;
            turn.finalized = true;
            reply = turn.reply.toString().trim();
            if (reply.isEmpty()) {
                reply = fallback != null ? fallback : BOT_EMPTY_REPLY;
            }
            if (turn.permissionDenied) {
                reply = reply + "\n\n" + BOT_PERMISSION_NOTICE;
            }
            if (turn.askSkipped) {
                reply = reply + "\n\n" + BOT_ASK_NOTICE;
            }
        }
        BotManager manager = turn.manager;
        if (manager == null) return;
        sendBotReplyAsync(manager, turn.channel, turn.incoming, reply);
    }

    private void sendBotReplyAsync(BotManager manager, BotChannel channel, Inbound incoming, String text) {
        Thread.startVirtualThread(() -> {
            try {
                manager.sendOutbound(channel, incoming, text);
            } catch (Exception e) {
                log("[bot] 回复发送失败 channel=%s: %s", channel.getName(), e.getMessage());
            }
        });
    }

    /**
     * POST /subagents：运行时切换子智能体（Agent / Team）开关。
     *
     * <p>兼容旧接口：成功返回固定 {"ok":true,"enabled":<applied>}（不加字段）。
     * 关闭子智能体时按有效值语义联动关闭协调者存储（{@code enableCoordinatorMode=false}），
     * fork 存储值保留；广播 {@code subagents} 与 {@code agent_settings}（data 均带有效三值）。
     * 请求体不是 JSON 对象或 enabled 不是布尔值时返回 400 invalid_request。
     */
    private void handleSubagents(Context ctx) {
        Map<?, ?> body = readJsonObject(ctx);
        Object raw = body == null ? null : body.get("enabled");
        if (!(raw instanceof Boolean enabled)) {
            jsonError(ctx, 400, "invalid_request", "enabled 必须是布尔值");
            return;
        }
        this.subagentsEnabled = enabled;
        if (!enabled) {
            // 关闭子智能体：协调者存储值同步置 false（fork 存储值保留）
            this.enableCoordinatorMode = false;
        }
        syncAgentTool();
        broadcast(Map.of("type", "subagents", "data", subagentsEventData(enabled)));
        broadcastAgentSettings();
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("ok", true);
        response.put("enabled", enabled);
        ctx.json(response);
    }

    /**
     * POST /agents：智能体三开关（subagentsEnabled / coordinatorMode / forkEnabled）与递归深度
     * （maxSubagentDepth）部分更新。
     *
     * <p>请求体必须为 JSON 对象且至少包含一个开关字段；开关字段值必须为布尔值，否则 400 invalid_request。
     * {@code maxSubagentDepth} 可选，必须为 0..5 的整数（0 禁止派生，缺省 1）。语义（m34883 方案 A）：
     * <ul>
     *   <li>关闭 subagents 时同时把协调者存储置 false；fork 存储值保留（有效 fork 随之为 false）。</li>
     *   <li>请求 coordinatorMode=true 但（更新后的）subagents 为关 → 400 {@code subagents_disabled}。</li>
     *   <li>请求/结果 forkEnabled=true 但有效协调者开启 → 400 {@code coordinator_active}
     *       （需显式 forkEnabled=false 后才能在协调者模式下提交）。</li>
     * </ul>
     * 成功更新 {@code subagentsEnabled} / {@code enableCoordinatorMode} / {@code enableFork} 存储值，
     * 同步 AgentTool（forkDisabled 与协调者默认 team_name），广播 {@code agent_settings} 事件
     * （data = 有效三值 + configured 原始三值；若 subagents 原始值变化额外广播 {@code subagents}），
     * 返回 200 {"ok":true, 有效三值, configured}。
     */
    private void handleAgents(Context ctx) {
        Map<?, ?> body = readJsonObject(ctx);
        if (body == null) {
            jsonError(ctx, 400, "invalid_request", "请求体必须是 JSON 对象");
            return;
        }
        boolean hasSub = body.containsKey("subagentsEnabled");
        boolean hasCoord = body.containsKey("coordinatorMode");
        boolean hasFork = body.containsKey("forkEnabled");
        boolean hasDepth = body.containsKey("maxSubagentDepth");
        if (!hasSub && !hasCoord && !hasFork && !hasDepth) {
            jsonError(ctx, 400, "invalid_request",
                    "至少需要 subagentsEnabled、coordinatorMode、forkEnabled、maxSubagentDepth 中的一个字段");
            return;
        }
        Object rawSub = body.get("subagentsEnabled");
        Object rawCoord = body.get("coordinatorMode");
        Object rawFork = body.get("forkEnabled");
        Object rawDepth = body.get("maxSubagentDepth");
        if ((hasSub && !(rawSub instanceof Boolean))
                || (hasCoord && !(rawCoord instanceof Boolean))
                || (hasFork && !(rawFork instanceof Boolean))) {
            jsonError(ctx, 400, "invalid_request",
                    "subagentsEnabled、coordinatorMode、forkEnabled 必须是布尔值");
            return;
        }
        int newMaxDepth = this.maxSubagentDepth;
        if (hasDepth) {
            boolean integral = rawDepth instanceof Integer || rawDepth instanceof Long;
            if (!integral) {
                jsonError(ctx, 400, "invalid_request", "maxSubagentDepth 必须是 0 到 5 的整数");
                return;
            }
            long depthValue = ((Number) rawDepth).longValue();
            if (depthValue < 0 || depthValue > 5) {
                jsonError(ctx, 400, "invalid_request", "maxSubagentDepth 必须是 0 到 5 的整数");
                return;
            }
            newMaxDepth = (int) depthValue;
        }

        // 计算更新后的存储值：未提供的字段保持当前值；子智能体关闭时协调者存储强制置 false
        boolean newSubagents = hasSub ? (Boolean) rawSub : this.subagentsEnabled;
        boolean newCoordinator;
        if (!newSubagents) {
            newCoordinator = false;
        } else {
            newCoordinator = hasCoord ? (Boolean) rawCoord : this.enableCoordinatorMode;
        }
        boolean newFork = hasFork ? (Boolean) rawFork : !this.forkDisabled;
        boolean newEffectiveCoordinator = newCoordinator && newSubagents;

        // 校验：协调者请求但子智能体关闭（显式 coordinatorMode:true 与关闭 subagents 冲突）
        if (hasCoord && (Boolean) rawCoord && !newSubagents) {
            jsonError(ctx, 400, "subagents_disabled",
                    "开启协调者模式前需先开启子智能体（enable_subagents）");
            return;
        }
        // 校验：结果中有效协调者开启且 fork 存储开启
        if (newEffectiveCoordinator && newFork) {
            jsonError(ctx, 400, "coordinator_active",
                    "协调者模式开启时 fork 不生效；如需开启协调者请同时将 forkEnabled 置为 false");
            return;
        }

        boolean previousSubagents = this.subagentsEnabled;
        int previousMaxDepth = this.maxSubagentDepth;
        this.subagentsEnabled = newSubagents;
        this.enableCoordinatorMode = newCoordinator;
        this.forkDisabled = !newFork;
        this.maxSubagentDepth = newMaxDepth;
        syncAgentTool();
        if (previousSubagents != newSubagents || hasDepth) {
            broadcast(Map.of("type", "subagents", "data", subagentsEventData(newSubagents)));
        }
        broadcastAgentSettings();
        log("智能体开关更新 subagents=%s coordinator[有效]=%s fork[有效]=%s maxDepth=%d configured(coordinator=%s, fork=%s)",
                newSubagents, effectiveCoordinatorMode(), effectiveForkEnabled(), maxSubagentDepth,
                newCoordinator, newFork);

        Map<String, Object> response = new LinkedHashMap<>();
        response.put("ok", true);
        response.put("subagentsEnabled", newSubagents);
        response.put("coordinatorMode", effectiveCoordinatorMode());
        response.put("forkEnabled", effectiveForkEnabled());
        response.put("maxSubagentDepth", maxSubagentDepth);
        response.put("configured", configuredAgentSettings());
        ctx.json(response);
    }

    private static final long MAX_BACKUP_BYTES = 128L * 1024 * 1024;

    private static boolean queryFlag(Context ctx, String name) {
        String v = ctx.queryParam(name);
        return v != null && (v.equalsIgnoreCase("true") || v.equals("1"));
    }

    /** GET /backup/export?settingsOnly=true|false&includeConfig=true|false：导出 zip（设置 + 工作区数据）。 */
    private void handleBackupExport(Context ctx) {
        boolean settingsOnly = queryFlag(ctx, "settingsOnly");
        String includeConfigParam = ctx.queryParam("includeConfig");
        boolean includeConfig = includeConfigParam == null
                || !(includeConfigParam.equalsIgnoreCase("false") || includeConfigParam.equals("0"));
        String ip = clientIp(ctx);
        String rawPassword = backupPassword(ctx);
        String password = rawPassword == null || rawPassword.isEmpty() ? null : rawPassword;
        String policy = backupEncryptionPolicy;
        if ("required".equals(policy) && password == null) {
            audit("backup.export", "local", ip, Map.of(
                    "outcome", "failed", "error", "password_required"));
            jsonError(ctx, 400, "password_required", "已要求加密备份，请设置备份密码（8..128 字符）");
            return;
        }
        if ("off".equals(policy) && password != null) {
            audit("backup.export", "local", ip, Map.of(
                    "outcome", "failed", "error", "encryption_disabled"));
            jsonError(ctx, 400, "encryption_disabled", "备份加密已被策略关闭，请清除备份密码");
            return;
        }
        if (password != null) {
            try {
                com.mewcode.backup.BackupService.validatePassword(password);
            } catch (IllegalArgumentException e) {
                audit("backup.export", "local", ip, Map.of(
                        "outcome", "failed", "error", "invalid_request"));
                jsonError(ctx, 400, "invalid_request", e.getMessage());
                return;
            }
        }
        Path tmp = null;
        try {
            tmp = Files.createTempFile("mewcode-backup-", ".zip");
            var result = com.mewcode.backup.BackupService.exportTo(tmp,
                    Path.of(System.getProperty("user.dir")),
                    Path.of(System.getProperty("user.home")), settingsOnly, password, includeConfig);
            if (Files.size(tmp) > MAX_BACKUP_BYTES) {
                audit("backup.export", "local", ip, Map.of(
                        "outcome", "failed", "error", "backup_too_large"));
                ctx.status(413).json(Map.of("ok", false, "error", "backup_too_large",
                        "message", "备份超过 128 MiB 上限"));
                Files.deleteIfExists(tmp);
                return;
            }
            audit("backup.export", "local", ip, Map.of(
                    "outcome", "ok", "fileCount", result.fileCount(),
                    "settingsOnly", settingsOnly, "includeConfig", includeConfig,
                    "encrypted", result.encrypted()));
            InputStream in = Files.newInputStream(tmp);
            Path toDelete = tmp;
            ctx.status(200);
            ctx.header("Content-Disposition", "attachment; filename=\"" + result.filename() + "\"");
            ctx.contentType(result.encrypted() ? "application/octet-stream" : "application/zip");
            // 流式返回；发送完成后关闭流时删除临时文件
            ctx.result(new FilterInputStream(in) {
                @Override
                public void close() throws IOException {
                    try {
                        super.close();
                    } finally {
                        Files.deleteIfExists(toDelete);
                    }
                }
            });
            tmp = null;
        } catch (IOException | RuntimeException e) {
            log("备份导出失败：%s", errorMessage(e));
            audit("backup.export", "local", ip, Map.of(
                    "outcome", "failed", "error", "backup_failed"));
            if (ctx.res().isCommitted()) return;
            jsonError(ctx, 500, "backup_failed", "备份导出失败：" + errorMessage(e));
        } finally {
            if (tmp != null) {
                try { Files.deleteIfExists(tmp); } catch (IOException ignored) {}
            }
        }
    }

    /** 备份密码：优先 X-Backup-Password 请求头，其次 ?password= 查询参数（避免进入访问日志）。 */
    private static String backupPassword(Context ctx) {
        String header = ctx.header("X-Backup-Password");
        if (header != null && !header.isEmpty()) return header;
        String q = ctx.queryParam("password");
        return q == null || q.isEmpty() ? null : q;
    }

    /**
     * POST /backup/import?mode=replace|merge&settingsOnly=true|false：请求体为 zip 二进制。
     * replace 覆盖当前配置与工作区数据；merge 仅补充缺失文件且不改 config.yaml。
     */
    private void handleBackupImport(Context ctx) {
        String mode = ctx.queryParam("mode");
        boolean replace;
        if (mode == null || mode.isBlank() || mode.equalsIgnoreCase("replace")) {
            replace = true;
        } else if (mode.equalsIgnoreCase("merge")) {
            replace = false;
        } else {
            jsonError(ctx, 400, "invalid_request", "mode 必须是 replace 或 merge");
            return;
        }
        boolean settingsOnly = queryFlag(ctx, "settingsOnly");
        String ip = clientIp(ctx);
        String rawPassword = backupPassword(ctx);
        String password = rawPassword == null || rawPassword.isEmpty() ? null : rawPassword;
        if (password != null) {
            try {
                com.mewcode.backup.BackupService.validatePassword(password);
            } catch (IllegalArgumentException e) {
                audit("backup.import", "local", ip, Map.of(
                        "outcome", "failed", "error", "invalid_request"));
                jsonError(ctx, 400, "invalid_request", e.getMessage());
                return;
            }
        }
        Path tmp = null;
        boolean encryptedInput = false;
        try {
            tmp = Files.createTempFile("mewcode-import-", ".zip");
            long total = 0;
            try (InputStream in = ctx.req().getInputStream();
                 OutputStream out = Files.newOutputStream(tmp)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_BACKUP_BYTES) {
                        audit("backup.import", "local", ip, Map.of(
                                "outcome", "failed", "error", "backup_too_large"));
                        ctx.status(413).json(Map.of("ok", false, "error", "backup_too_large",
                                "message", "备份超过 128 MiB 上限"));
                        return;
                    }
                    out.write(buf, 0, n);
                }
            }
            if (total == 0) {
                audit("backup.import", "local", ip, Map.of(
                        "outcome", "failed", "error", "empty_body"));
                jsonError(ctx, 400, "invalid_request", "请求体为空，需上传备份 zip");
                return;
            }
            encryptedInput = com.mewcode.backup.BackupService.isEncryptedFile(tmp);
            if (encryptedInput && password == null) {
                audit("backup.import", "local", ip, Map.of(
                        "outcome", "failed", "error", "invalid_password", "encrypted", true));
                jsonError(ctx, 400, "invalid_password", "备份已加密，请输入备份密码");
                return;
            }
            String importPolicy = backupEncryptionPolicy;
            if ("required".equals(importPolicy) && (password == null || !encryptedInput)) {
                audit("backup.import", "local", ip, Map.of(
                        "outcome", "failed", "error", "invalid_password", "encrypted", encryptedInput));
                jsonError(ctx, 400, "invalid_password", "备份加密策略要求导入加密备份并提供备份密码");
                return;
            }
            // 导入前自动把当前数据快照到 ~/.mewcode/backups/，快照失败则中止导入。
            // 若本次带密码（或策略要求加密），快照同样加密，避免把明文密钥留在磁盘。
            Path workDir = Path.of(System.getProperty("user.dir"));
            Path homeDir = Path.of(System.getProperty("user.home"));
            Path snapshotDir = homeDir.resolve(".mewcode").resolve("backups");
            Path snapshotPath = null;
            try {
                Files.createDirectories(snapshotDir);
                String stamp = java.time.LocalDateTime.now()
                        .format(java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss"));
                boolean encryptSnapshot = password != null;
                String ext = encryptSnapshot ? com.mewcode.backup.BackupService.ENCRYPTED_EXTENSION : ".zip";
                snapshotPath = snapshotDir.resolve("pre-import-" + stamp + ext);
                com.mewcode.backup.BackupService.exportTo(snapshotPath, workDir, homeDir,
                        false, encryptSnapshot ? password : null);
            } catch (IOException | RuntimeException e) {
                log("备份导入前快照失败：%s", errorMessage(e));
                if (snapshotPath != null) {
                    try { Files.deleteIfExists(snapshotPath); } catch (IOException ignored) {}
                }
                audit("backup.import", "local", ip, Map.of(
                        "outcome", "failed", "error", "snapshot_failed"));
                jsonError(ctx, 500, "backup_failed", "导入前备份当前数据失败，已中止导入：" + errorMessage(e));
                return;
            }
            com.mewcode.backup.BackupService.ImportResult result;
            try {
                result = com.mewcode.backup.BackupService.importFrom(tmp,
                        workDir, homeDir, settingsOnly, replace, password);
            } catch (com.mewcode.backup.BackupService.InvalidPasswordException e) {
                audit("backup.import", "local", ip, Map.of(
                        "outcome", "failed", "error", "invalid_password",
                        "encrypted", encryptedInput, "mode", replace ? "replace" : "merge"));
                jsonError(ctx, 400, "invalid_password", e.getMessage());
                return;
            }
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("imported", result.imported());
            resp.put("skipped", result.skipped());
            resp.put("settingsImported", result.settingsImported());
            resp.put("replaced", result.replaced());
            resp.put("settingsOnly", settingsOnly);
            resp.put("encrypted", encryptedInput);
            resp.put("snapshot", snapshotPath.toString());
            audit("backup.import", "local", ip, Map.of(
                    "outcome", "ok", "mode", replace ? "replace" : "merge",
                    "settingsOnly", settingsOnly, "encrypted", encryptedInput,
                    "imported", result.imported(), "skipped", result.skipped(),
                    "settingsImported", result.settingsImported()));
            log("备份导入完成 mode=%s imported=%d skipped=%d settings=%s",
                    replace ? "replace" : "merge", result.imported(), result.skipped(),
                    result.settingsImported());
            ctx.json(resp);
        } catch (IOException | RuntimeException e) {
            log("备份导入失败：%s", errorMessage(e));
            audit("backup.import", "local", ip, Map.of(
                    "outcome", "failed", "error", "backup_failed",
                    "encrypted", encryptedInput));
            jsonError(ctx, 400, "backup_failed", "备份导入失败：" + errorMessage(e));
        } finally {
            if (tmp != null) {
                try { Files.deleteIfExists(tmp); } catch (IOException ignored) {}
            }
        }
    }

    // ────────────────────────────────────────────────────────────────────
    // 插件包（本地安装 / 启停 / 卸载）
    // ────────────────────────────────────────────────────────────────────

    /** GET /plugins：列出已安装插件及其组件（含 enabled / 错误信息）。 */
    private void handlePluginsList(Context ctx) {
        try {
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("plugins", PluginManager.list());
            ctx.json(resp);
        } catch (RuntimeException e) {
            jsonError(ctx, 500, "plugin_failed", "读取插件列表失败：" + errorMessage(e));
        }
    }

    /**
     * POST /plugins/install?replace=true|false：
     *  - application/zip：请求体为插件 zip；
     *  - application/json：{"path": "本地插件目录或 zip 路径", "replace": true|false}。
     * 安装后默认启用；组件在下次配置热重载 / 重启后生效（由前端调用 /config/reload）。
     */
    private void handlePluginInstall(Context ctx) {
        boolean replace = queryFlag(ctx, "replace");
        boolean trustedQuery = queryFlag(ctx, "trusted");
        String ip = clientIp(ctx);
        String contentType = ctx.req().getContentType();
        boolean zipUpload = contentType != null
                && contentType.toLowerCase(Locale.ROOT).startsWith("application/zip");
        try {
            PluginManager.PluginInfo info;
            if (zipUpload) {
                if (!trustedQuery) {
                    audit("plugin.install", "local", ip, Map.of(
                            "outcome", "failed", "error", "trust_required"));
                    jsonError(ctx, 400, "trust_required",
                            "安装插件需要显式确认 trusted=true（仅安装可信来源）");
                    return;
                }
                byte[] data = readPluginBody(ctx.req().getInputStream());
                if (data == null) {
                    ctx.status(413).json(Map.of("ok", false, "error", "plugin_too_large",
                            "message", "插件 zip 超过 32 MiB 上限"));
                    return;
                }
                info = PluginManager.installFromZip(data, replace);
            } else {
                String body = ctx.body();
                Map<?, ?> payload = body == null || body.isBlank()
                        ? Map.of() : MAPPER.readValue(body, Map.class);
                boolean trusted = Boolean.TRUE.equals(payload.get("trusted")) || trustedQuery;
                if (!trusted) {
                    audit("plugin.install", "local", ip, Map.of(
                            "outcome", "failed", "error", "trust_required"));
                    jsonError(ctx, 400, "trust_required",
                            "安装插件需要显式确认 trusted=true（仅安装可信来源）");
                    return;
                }
                Object pathObj = payload.get("path");
                String pathText = pathObj == null ? "" : String.valueOf(pathObj).trim();
                if (pathText.isEmpty()) {
                    jsonError(ctx, 400, "invalid_request",
                            "需要 path（本地插件目录或 zip 路径）或 application/zip 请求体");
                    return;
                }
                Path p = Path.of(pathText);
                if (Files.isRegularFile(p) && pathText.toLowerCase(Locale.ROOT).endsWith(".zip")) {
                    info = PluginManager.installFromZip(Files.readAllBytes(p), replace);
                } else {
                    info = PluginManager.installFromDir(p, replace);
                }
            }
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("plugin", info);
            log("插件已安装：%s（%s）", info.name(), info.enabled() ? "enabled" : "disabled");
            audit("plugin.install", "local", ip, Map.of(
                    "outcome", "ok", "name", info.name(), "enabled", info.enabled(), "replace", replace));
            ctx.json(resp);
        } catch (PluginManager.PluginException e) {
            audit("plugin.install", "local", ip, Map.of(
                    "outcome", "failed", "error", e.code()));
            jsonError(ctx, pluginErrorStatus(e.code()), e.code(), e.getMessage());
        } catch (IOException | RuntimeException e) {
            audit("plugin.install", "local", ip, Map.of(
                    "outcome", "failed", "error", "plugin_failed"));
            jsonError(ctx, 400, "plugin_failed", "插件安装失败：" + errorMessage(e));
        }
    }

    /** POST /plugins/toggle：{"name":"...", "enabled":true|false} 启用/停用插件（下次重载后生效）。 */
    private void handlePluginToggle(Context ctx) {
        String ip = clientIp(ctx);
        try {
            String body = ctx.body();
            Map<?, ?> payload = body == null || body.isBlank()
                    ? Map.of() : MAPPER.readValue(body, Map.class);
            Object nameObj = payload.get("name");
            String name = nameObj == null ? "" : String.valueOf(nameObj).trim();
            Object enabledObj = payload.get("enabled");
            if (name.isEmpty() || !(enabledObj instanceof Boolean enabled)) {
                jsonError(ctx, 400, "invalid_request", "需要 name 与布尔 enabled");
                return;
            }
            PluginManager.PluginInfo info = PluginManager.setEnabled(name, enabled);
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("plugin", info);
            log("插件状态已更新：%s -> %s", info.name(), enabled ? "enabled" : "disabled");
            audit("plugin.toggle", "local", ip, Map.of(
                    "outcome", "ok", "name", info.name(), "enabled", enabled));
            ctx.json(resp);
        } catch (PluginManager.PluginException e) {
            audit("plugin.toggle", "local", ip, Map.of(
                    "outcome", "failed", "error", e.code()));
            jsonError(ctx, pluginErrorStatus(e.code()), e.code(), e.getMessage());
        } catch (IOException | RuntimeException e) {
            audit("plugin.toggle", "local", ip, Map.of(
                    "outcome", "failed", "error", "plugin_failed"));
            jsonError(ctx, 400, "plugin_failed", "更新插件状态失败：" + errorMessage(e));
        }
    }

    /** POST /plugins/uninstall：{"name":"..."} 卸载插件并删除其目录。 */
    private void handlePluginUninstall(Context ctx) {
        String ip = clientIp(ctx);
        try {
            String body = ctx.body();
            Map<?, ?> payload = body == null || body.isBlank()
                    ? Map.of() : MAPPER.readValue(body, Map.class);
            Object nameObj = payload.get("name");
            String name = nameObj == null ? "" : String.valueOf(nameObj).trim();
            if (name.isEmpty()) {
                jsonError(ctx, 400, "invalid_request", "需要 name");
                return;
            }
            PluginManager.uninstall(name);
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("name", name);
            log("插件已卸载：%s", name);
            audit("plugin.uninstall", "local", ip, Map.of(
                    "outcome", "ok", "name", name));
            ctx.json(resp);
        } catch (PluginManager.PluginException e) {
            audit("plugin.uninstall", "local", ip, Map.of(
                    "outcome", "failed", "error", e.code()));
            jsonError(ctx, pluginErrorStatus(e.code()), e.code(), e.getMessage());
        } catch (IOException | RuntimeException e) {
            audit("plugin.uninstall", "local", ip, Map.of(
                    "outcome", "failed", "error", "plugin_failed"));
            jsonError(ctx, 400, "plugin_failed", "卸载插件失败：" + errorMessage(e));
        }
    }

    private static int pluginErrorStatus(String code) {
        if (code == null) return 400;
        return switch (code) {
            case "plugin_too_large" -> 413;
            case "plugin_exists" -> 409;
            case "plugin_not_found" -> 404;
            case "plugin_io_error" -> 500;
            case "plugin_untrusted" -> 403;
            default -> 400;
        };
    }

    /** 读取插件 zip 请求体；超过上限返回 null（调用方回 413）。 */
    private static byte[] readPluginBody(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[64 * 1024];
        long total = 0;
        int n;
        while ((n = in.read(buf)) != -1) {
            total += n;
            if (total > PluginManager.MAX_ZIP_BYTES) return null;
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    // ────────────────────────────────────────────────────────────────────
    // 审批模式 / 模型热切换
    // ────────────────────────────────────────────────────────────────────

    /**
     * 非计划模式的实际审批模式：PLAN 只是 /plan 的临时态，对下拉框/connected/config 暴露
     * 进入计划前的 prePlanMode，避免把 {@code "plan"} 当成审批模式选项。
     */
    private PermissionMode currentPermissionMode() {
        if (permChecker == null) return PermissionMode.DEFAULT;
        PermissionMode mode = permChecker.getMode();
        return mode == PermissionMode.PLAN
                ? (prePlanMode != null ? prePlanMode : PermissionMode.DEFAULT)
                : mode;
    }

    private boolean isPlanMode() {
        return permChecker != null && permChecker.getMode() == PermissionMode.PLAN;
    }

    /** connected 事件的完整 data：会话/目录 + 当前模型、候选模型、上下文窗口、审批模式与计划态。 */
    private Map<String, Object> connectedData(String session, String cwd) {
        ProviderConfig active = activeProvider();
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("session", session);
        data.put("cwd", cwd);
        data.put("model", active != null ? active.getModel() : null);
        data.put("provider", active != null ? active.getName() : null);
        data.put("models", active != null ? providerModels(active) : List.of());
        data.put("contextWindow", active != null ? active.resolvedContextWindow() : 0);
        data.put("reasoningEffort", active != null ? active.resolvedReasoningEffort() : "");
        data.put("permissionMode", currentPermissionMode().wire());
        data.put("plan", isPlanMode());
        // 智能体开关按有效值输出（打开页面即拿到正确的可用状态）
        data.put("subagentsEnabled", subagentsEnabled);
        data.put("coordinatorMode", effectiveCoordinatorMode());
        data.put("forkEnabled", effectiveForkEnabled());
        data.put("maxSubagentDepth", maxSubagentDepth);
        return data;
    }

    /** 活动 provider 的候选模型列表；未配置 models 时退化为仅当前模型。 */
    private static List<String> providerModels(ProviderConfig provider) {
        List<String> models = provider.getModels();
        if (models != null && !models.isEmpty()) return List.copyOf(models);
        String model = provider.getModel();
        return model == null || model.isBlank() ? List.of() : List.of(model);
    }

    /** model 事件 data：{model, provider, models, contextWindow, protocol, 有效三值}（字段顺序稳定）。 */
    private Map<String, Object> modelEventData(ProviderConfig provider) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("model", provider.getModel());
        data.put("provider", provider.getName());
        data.put("models", providerModels(provider));
        data.put("contextWindow", provider.resolvedContextWindow());
        data.put("protocol", provider.getProtocol());
        data.put("reasoningEffort", provider.resolvedReasoningEffort());
        data.put("subagentsEnabled", subagentsEnabled);
        data.put("coordinatorMode", effectiveCoordinatorMode());
        data.put("forkEnabled", effectiveForkEnabled());
        data.put("maxSubagentDepth", maxSubagentDepth);
        return data;
    }

    /** permission_mode 事件：data 只带审批模式 wire 值。 */
    private static Map<String, Object> permissionModeEvent(PermissionMode mode) {
        return Map.of("type", "permission_mode", "data", Map.of("mode", mode.wire()));
    }

    /** HTTP 错误响应：固定 {"error":"...","message":"..."} 形状（message 为空时省略）。 */
    private static void jsonError(Context ctx, int status, String error, String message) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("error", error);
        if (message != null && !message.isBlank()) body.put("message", message);
        ctx.status(status).json(body);
    }

    /** 解析 JSON 对象请求体；空 body / 数组 / 标量 / 非法 JSON 一律返回 null。 */
    private static Map<?, ?> readJsonObject(Context ctx) {
        try {
            return MAPPER.readValue(ctx.body(), Map.class);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * POST /permission/mode：切换审批模式（default / acceptEdits / bypassPermissions）。
     *
     * <p>当前处于 PLAN 时本接口是「退出计划并采用目标审批模式」：先广播 {@code mode=default}
     * 让前端熄灭计划态，再广播 {@code permission_mode=target}。计划中若正在执行回合则 409。
     * 非计划状态允许流式中切换（运行时权限检查每次读 checker 当前 mode）。
     * {@code plan} 不是可选审批模式，传 plan 或未知值返回 400 {@code invalid_mode}。
     */
    private void handlePermissionMode(Context ctx) {
        if (permChecker == null) {
            jsonError(ctx, 409, "not_initialized", "Agent 尚未初始化");
            return;
        }
        Map<?, ?> body = readJsonObject(ctx);
        if (body == null) {
            jsonError(ctx, 400, "invalid_request", "请求体必须是 JSON 对象");
            return;
        }
        Object raw = body.get("mode");
        if (!(raw instanceof String modeStr)) {
            jsonError(ctx, 400, "invalid_mode", "mode 必须是 default、acceptEdits 或 bypassPermissions 之一");
            return;
        }
        PermissionMode target = PermissionMode.fromWire(modeStr);
        if (target == null || target == PermissionMode.PLAN) {
            jsonError(ctx, 400, "invalid_mode",
                    "不支持的审批模式：" + modeStr + "（只允许 default、acceptEdits、bypassPermissions）");
            return;
        }
        boolean leftPlan = false;
        synchronized (providerReloadLock) {
            if (permChecker.getMode() == PermissionMode.PLAN) {
                if (streaming) {
                    jsonError(ctx, 409, "busy", "当前有任务在执行，请等待结束后再切换模式");
                    return;
                }
                // 退出计划：目标审批模式即后续恢复值；清计划文件路径，先发 mode=default 熄灭 planActive
                prePlanMode = target;
                permChecker.setMode(target);
                permChecker.setPlanFilePath(null);
                broadcast(Map.of("type", "mode", "data", Map.of("mode", "default")));
                broadcast(permissionModeEvent(target));
                leftPlan = true;
            } else {
                // 非计划模式允许流式中切换审批模式（不影响正在执行的单个工具调用）
                permChecker.setMode(target);
                broadcast(permissionModeEvent(target));
            }
        }
        Map<String, Object> resp = new LinkedHashMap<>();
        resp.put("ok", true);
        resp.put("mode", target.wire());
        resp.put("plan", false);
        ctx.json(resp);
        log("审批模式切换会话 %s -> %s%s", sessionId, target.wire(), leftPlan ? "（退出计划）" : "");
    }

    /**
     * POST /model：运行时热切换当前 provider 的模型，不重启、不重载页面、不清会话。
     *
     * <p>与配置热重载同一套提交路径：先 {@code provider.setModel} 并重建 LlmClient / 系统提示词，
     * 构造失败回滚 model 与旧 client；成功后只换 client/agent/AgentTool 引用，会话、文件历史、
     * 用量、待办、MCP 工具全部保留。流式中 409；未知模型 400 {@code unknown_model}。
     * 持久化由桌面端负责（写 config.yaml 后调用 /config/reload），后端不写配置文件。
     */
    private void handleModelSwitch(Context ctx) {
        Map<?, ?> body = readJsonObject(ctx);
        if (body == null) {
            jsonError(ctx, 400, "invalid_request", "请求体必须是 JSON 对象");
            return;
        }
        Object raw = body.get("model");
        if (!(raw instanceof String rawModel) || rawModel.isBlank()) {
            jsonError(ctx, 400, "invalid_request", "model 必须是非空字符串");
            return;
        }
        String model = rawModel.strip();
        synchronized (providerReloadLock) {
            if (streaming) {
                jsonError(ctx, 409, "busy", "当前有任务在执行，请等待结束后再切换模型");
                return;
            }
            ProviderConfig provider = activeProvider();
            if (provider == null) {
                jsonError(ctx, 400, "no_provider", "未配置可用的模型服务");
                return;
            }
            List<String> configured = provider.getModels();
            if (configured != null && !configured.isEmpty() && !configured.contains(model)) {
                jsonError(ctx, 400, "unknown_model",
                        "未知模型：" + model + "（可选：" + String.join(", ", configured) + "）");
                return;
            }
            String previousModel = provider.getModel();
            // 与 handleConfigReload 一致：先 setModel 再建客户端（Anthropic 客户端会按新模型
            // 探测上下文窗口并回填 provider）；构造失败回滚 model，旧 client 继续生效。
            provider.setModel(model);
            provider.clearFetchedContextWindow();
            LlmClient newClient;
            String protocol = provider.getProtocol();
            try {
                var env = PromptBuilder.detectEnvironment(provider.getModel());
                var options = new PromptBuilder.BuildOptions();
                String systemPrompt = PromptBuilder.buildSystemPrompt(env, options);
                newClient = LlmClient.create(provider, systemPrompt);
            } catch (RuntimeException e) {
                provider.setModel(previousModel);
                provider.clearFetchedContextWindow();
                log("模型切换失败：%s", errorMessage(e));
                jsonError(ctx, 400, "invalid_model", "切换模型失败：" + errorMessage(e));
                return;
            }
            // 提交：协议未变，ToolSearchTool 无需重设；AgentTool 也持有 client 引用，需要一起换
            this.client = newClient;
            if (agent != null) {
                agent.reconfigure(newClient, protocol, provider);
            }
            if (registry != null) {
                if (registry.get("Agent") instanceof AgentTool agentTool) {
                    agentTool.reconfigure(newClient, protocol, provider);
                }
            }
            log("模型热切换 provider=%s model=%s protocol=%s",
                    provider.getName(), provider.getModel(), protocol);
            broadcast(Map.of("type", "model", "data", modelEventData(provider)));
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("model", provider.getModel());
            resp.put("provider", provider.getName());
            resp.put("models", providerModels(provider));
            resp.put("reasoningEffort", provider.resolvedReasoningEffort());
            ctx.json(resp);
        }
    }

    /**
     * POST /model/reasoning：运行时切换推理等级（low / medium / high；空字符串表示恢复
     * 模型/供应商默认）。与 {@code POST /model} 共用同一套提交路径：先改 provider 的
     * reasoningEffort 并重建 LlmClient（使新等级写入后续请求），失败则回滚；成功后
     * 只替换 client/agent/AgentTool 引用并广播 model 事件，会话与队列全部保留。
     *
     * <p>流式中 409；未配置 provider 400 {@code no_provider}；非法等级 400
     * {@code invalid_request}。持久化由桌面端负责（写 config.yaml 再 /config/reload）。
     */
    private void handleReasoningEffortSwitch(Context ctx) {
        Map<?, ?> body = readJsonObject(ctx);
        if (body == null) {
            jsonError(ctx, 400, "invalid_request", "请求体必须是 JSON 对象");
            return;
        }
        Object raw = body.get("reasoningEffort");
        if (!(raw instanceof String rawEffort)) {
            jsonError(ctx, 400, "invalid_request",
                    "reasoningEffort 必须是字符串（low、medium、high 或空字符串）");
            return;
        }
        if (!ProviderConfig.isValidReasoningEffort(rawEffort)) {
            jsonError(ctx, 400, "invalid_request",
                    "不支持的推理等级：" + rawEffort + "（只允许 low、medium、high 或留空表示默认）");
            return;
        }
        String target = ProviderConfig.normalizeReasoningEffort(rawEffort);
        synchronized (providerReloadLock) {
            if (streaming) {
                jsonError(ctx, 409, "busy", "当前有任务在执行，请等待结束后再切换推理等级");
                return;
            }
            ProviderConfig provider = activeProvider();
            if (provider == null) {
                jsonError(ctx, 400, "no_provider", "未配置可用的模型服务");
                return;
            }
            String previous = provider.getReasoningEffort();
            String previousModel = provider.getModel();
            provider.setReasoningEffort(target);
            provider.clearFetchedContextWindow();
            LlmClient newClient;
            String protocol = provider.getProtocol();
            try {
                var env = PromptBuilder.detectEnvironment(provider.getModel());
                var options = new PromptBuilder.BuildOptions();
                String systemPrompt = PromptBuilder.buildSystemPrompt(env, options);
                newClient = LlmClient.create(provider, systemPrompt);
            } catch (RuntimeException e) {
                provider.setReasoningEffort(previous);
                provider.setModel(previousModel);
                provider.clearFetchedContextWindow();
                log("推理等级切换失败：%s", errorMessage(e));
                jsonError(ctx, 400, "invalid_model", "切换推理等级失败：" + errorMessage(e));
                return;
            }
            this.client = newClient;
            if (agent != null) {
                agent.reconfigure(newClient, protocol, provider);
            }
            if (registry != null) {
                if (registry.get("Agent") instanceof AgentTool agentTool) {
                    agentTool.reconfigure(newClient, protocol, provider);
                }
            }
            log("推理等级切换 provider=%s model=%s reasoningEffort=%s",
                    provider.getName(), provider.getModel(),
                    target.isEmpty() ? "default" : target);
            broadcast(Map.of("type", "model", "data", modelEventData(provider)));
            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("ok", true);
            resp.put("model", provider.getModel());
            resp.put("provider", provider.getName());
            resp.put("models", providerModels(provider));
            resp.put("reasoningEffort", provider.resolvedReasoningEffort());
            ctx.json(resp);
        }
    }

    /** 删除当前会话后的落点：最近更新的未归档会话（按 listSessions 的 modTime 倒序）；没有则 null。 */
    private static FallbackSession findFallbackSession(String workDir, String excludeId) {
        for (var s : SessionManager.listSessions(workDir)) {
            if (s.id().equals(excludeId) || s.archived()) continue;
            var messages = SessionManager.loadSession(workDir, s.id());
            if (!messages.isEmpty()) return new FallbackSession(s.id(), messages);
        }
        return null;
    }

    private record FallbackSession(String id, List<SessionManager.SessionMessage> messages) {}

    // ────────────────────────────────────────────────────────────────────
    // MCP 服务器连接
    // ────────────────────────────────────────────────────────────────────

    /** MCP 重载/启动的构建结果：只有 connectAll 成功返回后才可用于提交，避免半提交的 registry 状态。 */
    private record McpBuild(McpManager manager, List<com.mewcode.tool.Tool> tools,
                            List<String> serverNames, List<String> errors, String instructions) {}

    /**
     * 按配置建立一套全新的 MCP 连接并收集工具（不触碰 registry / 当前 mcpManager）。
     *
     * <p>单个服务器连接失败由 {@link McpManager#connectAll()} 记录进 errors 并继续（部分成功可用）；
     * 若 connectAll 本身意外抛出，则关闭已建立的连接后把异常抛给调用方（调用方返回 400）。
     * 空配置返回空结果（manager==null），调用方据此清空旧 MCP 工具与指令。
     */
    private McpBuild buildMcp(List<McpServerConfig> configs) {
        if (configs == null || configs.isEmpty()) {
            return new McpBuild(null, List.of(), List.of(), List.of(), "");
        }
        McpManager manager = new McpManager(configs);
        try {
            var result = manager.connectAll();
            var serverNames = result.servers().stream().map(McpManager.ServerInfo::name).toList();
            String instructions = buildMcpInstructions(result.servers(), result.tools());
            return new McpBuild(manager, result.tools(), serverNames, result.errors(), instructions);
        } catch (RuntimeException e) {
            manager.shutdown();
            throw e;
        }
    }

    /** 构建 MCP 指令文本（首次用户消息时注入到对话）；没有成功连接的服务器时返回空串。 */
    private static String buildMcpInstructions(List<McpManager.ServerInfo> servers,
                                               List<com.mewcode.tool.Tool> tools) {
        if (servers.isEmpty()) return "";
        var mcpParts = new ArrayList<String>();
        for (var s : servers) {
            var sb = new StringBuilder();
            sb.append("## ").append(s.name()).append("\n");
            if (s.instructions() != null && !s.instructions().isBlank()) {
                sb.append(s.instructions()).append("\n");
            }
            var toolNames = tools.stream()
                    .filter(t -> t.name().startsWith(McpManager.mcpToolNamePrefix(s.name())))
                    .map(com.mewcode.tool.Tool::name)
                    .toList();
            if (!toolNames.isEmpty()) {
                sb.append("\nAvailable tools: ").append(String.join(", ", toolNames));
            }
            mcpParts.add(sb.toString());
        }
        return "# MCP Server Instructions\n\n"
                + "The following MCP servers are connected. Use their tools when the user asks.\n\n"
                + String.join("\n\n", mcpParts);
    }

    private void initMcpServers() {
        List<McpServerConfig> configs = this.mcpConfigs;
        if (configs == null || configs.isEmpty() || registry == null) return;

        try {
            McpBuild build = buildMcp(configs);
            if (build.manager() == null) return;
            synchronized (providerReloadLock) {
                // 启动连接期间配置已被热重载替换：丢弃这次连接结果，避免覆盖新配置/新工具。
                if (this.mcpConfigs != configs) {
                    build.manager().shutdown();
                    return;
                }
                for (var t : build.tools()) registry.register(t);
                for (var e : build.errors()) System.err.println("MCP error: " + e);
                mcpManager = build.manager();
                mcpServerNames = build.serverNames();
                mcpErrors = build.errors();
                if (!build.instructions().isEmpty()) {
                    // 构建 MCP 指令（首次用户消息时注入到对话）
                    mcpInstructions = build.instructions();
                    mcpInstructionSeed = mcpInstructions;
                }
                // 工具都在位了才算得准 schema 总量跟上下文窗口的比例（未配置模型时按无 provider 处理）
                var providerCfg = activeProvider() != null ? activeProvider() : placeholderProvider();
                com.mewcode.mcp.McpLoadingStrategy.decideAndApply(
                        registry, providerCfg.getBaseUrl(), providerCfg.resolvedContextWindow());
            }
        } catch (Exception e) {
            System.err.println("MCP init failed: " + e.getMessage());
        }
    }

    // ────────────────────────────────────────────────────────────────────
    // WebSocket 消息处理
    // ────────────────────────────────────────────────────────────────────

    @SuppressWarnings("unchecked")
    private void handleWsMessage(WsContext ctx, String raw) {
        try {
            var msg = MAPPER.readValue(raw, Map.class);
            String type = (String) msg.get("type");
            Object data = msg.get("data");

            switch (type) {
                case "user_message" -> {
                    if (data instanceof Map<?, ?> d) {
                        String content = d.get("content") instanceof String s ? s : "";
                        List<ImageBlock> images;
                        try {
                            images = ImagePayloads.parse(d.get("images"));
                        } catch (ImagePayloads.InvalidImageException e) {
                            broadcast(Map.of("type", "error", "data", Map.of("message", e.code())));
                            return;
                        }
                        // 用虚拟线程处理用户消息，避免阻塞 WS 读循环（兼容只带 content 的旧客户端）
                        Thread.startVirtualThread(() -> handleUserMessage(content, images));
                    }
                }
                case "permission_response" -> {
                    if (data instanceof Map<?, ?> d) {
                        String id = (String) d.get("id");
                        String response = (String) d.get("response");
                        String feedback = d.get("feedback") instanceof String s ? s : "";
                        handlePermissionResponse(id, response, feedback);
                    }
                }
                case "ask_user_response" -> {
                    if (data instanceof Map<?, ?> d) {
                        String id = (String) d.get("id");
                        // 答案值统一按字符串归一（多选也可能传数组/数字），落盘形状固定为 {index: text}
                        Map<String, String> answers = normalizeAnswers(
                                d.get("answers") instanceof Map<?, ?> m ? m : null);
                        handleAskUserResponse(id, answers);
                    }
                }
                case "cancel" -> cancelCurrentRun();
                case "ping" -> {
                    // 应用层保活：回复 pong
                    broadcast(Map.of("type", "pong"));
                }
            }
        } catch (Exception e) {
            System.err.println("WebSocket message parse error: " + e.getMessage());
        }
    }

    // ────────────────────────────────────────────────────────────────────
    // 用户消息处理
    // ────────────────────────────────────────────────────────────────────

    /**
     * 尝试占用流式回合标记；与配置热重载互斥。
     * 若已有回合在跑返回 false；若重载正在持锁，则等待重载结束后再置位，
     * 保证新回合一定使用重载后的 client / protocol。
     */
    private boolean tryBeginStreaming() {
        synchronized (providerReloadLock) {
            if (streaming) return false;
            streaming = true;
            streamThread = Thread.currentThread();
            cancelRequestedAt = 0;
            return true;
        }
    }

    /** 回合结束：清空流式标记与事件队列（与配置热重载互斥）。 */
    private void endStreaming() {
        synchronized (providerReloadLock) {
            streaming = false;
            streamThread = null;
            agentQueue = null;
            activeAgent = null;
            cancelRequestedAt = 0;
        }
        // 兜底：异常/超时等未走 LoopComplete 的收尾路径，也要把 run span 结束掉
        finishRunSpan(0, 0.0, true);
    }

    /**
     * 启动 Agent 并登记活动实例，让 WS/HTTP 取消能落到真正运行 agentLoop 的线程上。
     * 调用方必须已经通过 {@link #tryBeginStreaming()} 占住回合标记。
     */
    private void startAgentRun() {
        Agent current = agent;
        activeAgent = current;
        // 可观测性：每次 run 新建根 span，并重置 LLM/turn 计时与工具 span 映射
        obsToolSpans.clear();
        Tracer.Span runSpan = obsTracer.newTrace("agent.run");
        runSpan.attribute("session.id", sessionId == null ? "" : sessionId);
        obsRunSpan = runSpan;
        long nowNs = System.nanoTime();
        obsLlmStartNs = nowNs;
        obsTurnStartNs = nowNs;
        obsLastUsageInput = 0;
        obsLastUsageOutput = 0;
        agentQueue = current.run(conversation);
        if (askUserTool != null) askUserTool.setEventQueue(agentQueue);
        // 取消请求可能抢在 run 启动之前到达（此时 activeAgent 还是 null / run 刚重置标志）：
        // 启动后补发一次，保证取消不会因竞态丢失。
        if (cancelRequestedAt != 0) {
            current.cancel();
        }
    }

    /**
     * 取消当前回合：真正取消 Agent（置取消标志 + 中断其工作线程），而不是中断消费事件的
     * 回合线程。消费线程会继续消费直到 Agent 真正结束（LoopComplete），因此
     * {@link #endStreaming()} / streaming=false 只在旧 run 完全收尾后发生：
     * 取消期间发来的第二条消息仍会被判 busy（REST 409），不会出现两个 Agent loop 并行。
     */
    private void cancelCurrentRun() {
        if (!streaming) return;
        if (cancelRequestedAt == 0) {
            cancelRequestedAt = System.currentTimeMillis();
        }
        Agent running = activeAgent;
        if (running != null) {
            log("取消当前回合 session=%s", sessionId);
            running.cancel();
        } else {
            // 极短窗口：已占 streaming 但 Agent 尚未启动，startAgentRun 启动后会补一次 cancel
            log("取消请求到达时 Agent 尚未启动，将在启动后立即取消 session=%s", sessionId);
        }
    }

    private void handleUserMessage(String content) {
        handleUserMessage(content, List.of());
    }

    /**
     * Builds a {@code replay_user} payload: {@code {text, images?, files?}}. The
     * {@code images}/{@code files} keys are omitted when empty so existing frames keep
     * their exact shape.
     */
    private static Map<String, Object> replayUserData(String text, List<Map<String, Object>> images,
                                                      List<Map<String, Object>> files) {
        Map<String, Object> frame = new LinkedHashMap<>();
        frame.put("text", text);
        if (images != null && !images.isEmpty()) {
            frame.put("images", images);
        }
        if (files != null && !files.isEmpty()) {
            frame.put("files", files);
        }
        return frame;
    }

    /**
     * 用户帧：文本 + materialize 后的图片（可空）+ 文件附件元数据（可空）+ 记录下标
     * {@code record}（编辑/回滚锚点）。只有文本时形状严格保持 {@code {text, record}}。
     */
    private static Map<String, Object> userReplayFrame(String text, List<ImageBlock> images,
                                                       List<FileAttachment> files, int record) {
        if ((images == null || images.isEmpty()) && (files == null || files.isEmpty())) {
            return Map.of("text", text, "record", record);
        }
        Map<String, Object> frame = replayUserData(text, ImagePayloads.toWire(images), filesWire(files));
        frame.put("record", record);
        return frame;
    }

    /** 回放帧里的文件附件元数据形状：{@code [{id, name, media_type, size}]}（不含路径）。 */
    private static List<Map<String, Object>> filesWire(List<FileAttachment> files) {
        if (files == null || files.isEmpty()) return List.of();
        List<Map<String, Object>> out = new ArrayList<>(files.size());
        for (FileAttachment file : files) {
            if (file == null || file.id() == null || file.id().isEmpty()) continue;
            Map<String, Object> wire = new LinkedHashMap<>();
            wire.put("id", file.id());
            wire.put("name", file.name() == null ? "" : file.name());
            wire.put("media_type", file.mediaType() == null ? "" : file.mediaType());
            wire.put("size", file.size());
            out.add(wire);
        }
        return List.copyOf(out);
    }

    /**
     * 把附件引用物化成图片与文件元数据（缺失跳过并记日志）；无引用时返回空结果。
     * 图片引用只进 images，非图片引用只进 files（按引用顺序）。
     */
    private static AttachmentStore.Materialized materializeAttachments(
            List<SessionManager.AttachmentRef> attachments, String workDir) {
        if (attachments == null || attachments.isEmpty()) {
            return new AttachmentStore.Materialized(List.of(), List.of(), 0);
        }
        String dir = workDir != null ? workDir : System.getProperty("user.dir");
        AttachmentStore.Materialized materialized = new AttachmentStore(dir).materialize(attachments);
        if (materialized.missing() > 0) {
            log("附件字节缺失，已跳过 %d 个 session=%s", materialized.missing(), dir);
        }
        return materialized;
    }

    /** 内联图片在前、附件物化图片在后，总数不超过 {@link ImageBlock#MAX_IMAGES}。 */
    private static List<ImageBlock> combineTurnImages(List<ImageBlock> inlineImages,
                                                      List<ImageBlock> attachmentImages) {
        List<ImageBlock> out = new ArrayList<>(inlineImages == null ? List.of() : inlineImages);
        if (attachmentImages != null) {
            for (ImageBlock img : attachmentImages) {
                if (out.size() >= ImageBlock.MAX_IMAGES) break;
                out.add(img);
            }
        }
        return List.copyOf(out);
    }

    /** 图片类附件（media_type 属于图片白名单）；其余（含未知/空）都按普通文件处理。 */
    private static boolean isImageAttachment(String mediaType) {
        return ImageBlock.isAllowedMediaType(mediaType);
    }

    /**
     * 一条用户消息的附件上限校验（POST /messages 与 edit/regenerate 共用）：
     * 内联图片 + 图片类附件 ≤ {@link ImageBlock#MAX_IMAGES}（{@code too_many_images}）；
     * 文件类附件 ≤ {@link FileAttachment#MAX_FILES}（{@code too_many_attachments}）；
     * 总引用 ≤ {@link AttachmentStore#MAX_TOTAL_REFS}（{@code too_many_attachments}）。
     * 通过时返回 {@code null}。
     */
    private static String attachmentLimitError(List<ImageBlock> inlineImages,
                                               List<SessionManager.AttachmentRef> attachments) {
        List<SessionManager.AttachmentRef> refs = attachments == null ? List.of() : attachments;
        int inlineCount = inlineImages == null ? 0 : inlineImages.size();
        int imageRefs = 0;
        int fileRefs = 0;
        for (SessionManager.AttachmentRef ref : refs) {
            if (ref == null) continue;
            if (isImageAttachment(ref.mediaType())) imageRefs++;
            else fileRefs++;
        }
        if (inlineCount + imageRefs > ImageBlock.MAX_IMAGES) {
            return ImagePayloads.ERR_TOO_MANY;
        }
        if (fileRefs > FileAttachment.MAX_FILES) {
            return AttachmentStore.ERR_TOO_MANY_ATTACHMENTS;
        }
        if (refs.size() > AttachmentStore.MAX_TOTAL_REFS) {
            return AttachmentStore.ERR_TOO_MANY_ATTACHMENTS;
        }
        return null;
    }

    private void handleUserMessage(String content, List<ImageBlock> images) {
        handleUserMessage(content, images, List.of());
    }

    private void handleUserMessage(String content, List<ImageBlock> images,
                                   List<SessionManager.AttachmentRef> attachments) {
        if (streaming) return;

        content = content != null ? content.strip() : "";
        List<ImageBlock> safeImages = images == null ? List.of() : List.copyOf(images);
        List<SessionManager.AttachmentRef> safeAttachments =
                attachments == null ? List.of() : List.copyOf(attachments);
        if (content.isEmpty() && safeImages.isEmpty() && safeAttachments.isEmpty()) return;

        // Skill 目录（~/.mewcode/skills、<workDir>/.mewcode/skills）有变化时先热重载并刷新命令表
        refreshSkillsIfNeeded();

        // 斜杠命令处理：只有纯文本消息才会被当成命令；带图片/附件时即使以 "/" 开头也按普通消息发送。
        if (safeImages.isEmpty() && safeAttachments.isEmpty() && content.startsWith("/")) {
            // 命令也回显成用户气泡：否则命令报错（Unknown command）后，用户看不到自己刚发的那句话，
            // 界面只剩一条红字，像是消息被吞了。
            publish("replay_user", Map.of("text", content));
            handleSlashCommand(content);
            return;
        }

        // 未配置任何模型服务（首次启动欢迎页）：不占用 streaming、不落盘，直接给出明确提示。
        // 必须同时补一帧 loop_complete：前端发送时已进入执行态，只发 error 会让界面一直卡在
        // “任务正在执行…/停止”且发送按钮禁用（用户还没配模型时第一次点发送就会遇到）。
        if (activeProvider() == null && !agentInjectedForTest) {
            publish("error", Map.of("message", com.mewcode.llm.UnconfiguredClient.MESSAGE));
            publish("loop_complete", Map.of("totalTurns", 0, "elapsed", 0.0));
            return;
        }

        if (!tryBeginStreaming()) return;
        long startedAt = System.currentTimeMillis();
        String workDir = System.getProperty("user.dir");
        // 新用户消息会使该会话之前的回滚撤销失效（协议：任何新消息后 undo token 过期）。
        invalidateRewindUndo(sessionId);
        // record 必须在本条消息落盘前取，等于即将写入记录的 0 基下标；前端据此让新气泡可编辑/重生成。
        int record = SessionManager.recordCount(workDir, sessionId);
        log("用户消息 session=%s 长度=%d 图片=%d 附件=%d", sessionId, content.length(),
                safeImages.size(), safeAttachments.size());
        // 附件引用物化：图片引用并入图片（内联在前），文件引用还原成文件元数据（含绝对路径）。
        AttachmentStore.Materialized materialized = materializeAttachments(safeAttachments, workDir);
        List<ImageBlock> turnImages = combineTurnImages(safeImages, materialized.images());
        List<FileAttachment> turnFiles = materialized.files();
        // 让用户消息也进事件流：刷新页面时才能从缓冲里恢复用户气泡（含图片/附件）
        publish("replay_user", userReplayFrame(content, turnImages, turnFiles, record));
        SessionManager.saveMessage(workDir, sessionId, "user", content, safeImages, safeAttachments);
        // 空对话首条消息：把长期记忆索引注入对话（镜像 TUI sendUserMessage；仅新会话一次，
        // 之后每轮由 memoryRecall 预取按需召回）。放在 addUserMessage 前，保证它在用户消息之前。
        if (conversation.getMessages().isEmpty() && memoryManager != null) {
            memoryManager.injectMemories(conversation);
        }
        conversation.addUserMessage(content, turnImages, turnFiles);
        if (!safeAttachments.isEmpty()) {
            // 保留附件引用，后续再次落盘（压缩边界等）时仍以引用形式保存、不内联图片字节
            var history = conversation.getMessagesMutable();
            history.get(history.size() - 1).setAttachments(new ArrayList<>(safeAttachments));
        }

        // 首次消息时注入 MCP 指令
        if (!mcpInstructions.isEmpty()) {
            conversation.addSystemReminder(mcpInstructions);
            mcpInstructions = "";
        }

        // 记忆召回预取（异步 side-query，8s 超时；首轮工具执行后由 Agent 注入 system-reminder）
        // + TURN_START hook（镜像 TUI sendUserMessage）
        agent.setMemoryRecallFuture(prefetchRelevantMemories(content));
        fireHook(HookEngine.EventName.TURN_START, null, null);

        // 启动 Agent 并消费事件
        resetUsageRun();
        startAgentRun();

        try {
            consumeAgentEvents();
        } finally {
            endStreaming();
            log("回合结束 session=%s 用时=%.1fs", sessionId,
                    (System.currentTimeMillis() - startedAt) / 1000.0);
        }
        // 回合结束下发一次上下文占用（Task 4），前端据此画进度条
        emitContextUsage();
    }

    /**
     * 编辑 / 重新生成一条用户消息（Phase 2 A）。先完成全部守卫与校验，再原子占位 streaming；
     * 随后同步截断会话与文件历史、重建内存对话并发布 {@code truncate}，最后在虚拟线程里
     * 复用正常回合流程（replay_user → 落盘 → conversation → Agent → endStreaming）。
     */
    private void handleMessageEdit(Context ctx, boolean regenerate) {
        String targetId = ctx.pathParam("id");
        if (!targetId.equals(sessionId)) {
            ctx.status(409).json(Map.of("error", "wrong_session"));
            return;
        }
        if (streaming) {
            ctx.status(409).json(Map.of("error", "busy"));
            return;
        }
        int index;
        try {
            index = Integer.parseInt(ctx.pathParam("index"));
        } catch (NumberFormatException e) {
            ctx.status(400).json(Map.of("error", "invalid_message"));
            return;
        }
        if (index < 0) {
            ctx.status(400).json(Map.of("error", "invalid_message"));
            return;
        }
        Map<?, ?> body = Map.of();
        if (!regenerate) {
            String rawBody = ctx.body();
            if (rawBody != null && !rawBody.isBlank()) {
                Map<?, ?> parsed;
                try {
                    parsed = MAPPER.readValue(rawBody, Map.class);
                } catch (Exception e) {
                    ctx.status(400).json(Map.of("error", "invalid_message"));
                    return;
                }
                if (parsed != null) body = parsed;
            }
        }
        String workDir = System.getProperty("user.dir");
        List<SessionManager.SessionMessage> records = SessionManager.loadSession(workDir, targetId);
        if (index >= records.size()) {
            ctx.status(404).json(Map.of("error", "not_found"));
            return;
        }
        SessionManager.SessionMessage target = records.get(index);
        if (!"user".equals(target.role()) || target.isInteraction() || target.isCompactBoundary()) {
            ctx.status(400).json(Map.of("error", "invalid_message"));
            return;
        }

        String content;
        List<ImageBlock> inlineImages;
        List<SessionManager.AttachmentRef> attachments;
        if (regenerate) {
            content = target.content() == null ? "" : target.content();
            inlineImages = target.images().stream()
                    .map(r -> new ImageBlock(r.mediaType(), r.data()))
                    .toList();
            attachments = List.copyOf(target.attachments());
        } else {
            Object contentRaw = body.get("content");
            if (contentRaw != null && !(contentRaw instanceof String)) {
                ctx.status(400).json(Map.of("error", "invalid_message"));
                return;
            }
            content = contentRaw instanceof String s
                    ? s.strip()
                    : (target.content() == null ? "" : target.content());
            if (body.containsKey("images")) {
                try {
                    inlineImages = ImagePayloads.parse(body.get("images"));
                } catch (ImagePayloads.InvalidImageException e) {
                    ctx.status(400).json(Map.of("error", e.code()));
                    return;
                }
                // 显式提供 images（含空数组）表示整体替换图片：旧的图片类附件引用一并清空，
                // 但文件类附件（编辑请求无法重新提交文件引用）保留，避免编辑正文时丢掉文件。
                attachments = target.attachments().stream()
                        .filter(ref -> ref != null && !isImageAttachment(ref.mediaType()))
                        .toList();
            } else {
                inlineImages = target.images().stream()
                        .map(r -> new ImageBlock(r.mediaType(), r.data()))
                        .toList();
                attachments = List.copyOf(target.attachments());
            }
        }
        // 编辑与重新生成共用同一套上限：图片（内联 + 图片类附件）≤4、文件类附件 ≤8、引用总数 ≤12。
        String limitError = attachmentLimitError(inlineImages, attachments);
        if (limitError != null) {
            ctx.status(400).json(Map.of("error", limitError));
            return;
        }
        if (content.isEmpty() && inlineImages.isEmpty() && attachments.isEmpty()) {
            ctx.status(400).json(Map.of("error", "empty_message"));
            return;
        }

        if (!tryBeginStreaming()) {
            ctx.status(409).json(Map.of("error", "busy"));
            return;
        }
        // 从这里起 streaming=true：并发请求立即拿到 409 busy。
        invalidateRewindUndo(sessionId);
        final String turnContent = content;
        final List<ImageBlock> turnInline = List.copyOf(inlineImages);
        final List<SessionManager.AttachmentRef> turnAttachments = List.copyOf(attachments);
        try {
            // 1) 截断会话日志：保留 [0, index) 条记录。
            int kept = SessionManager.truncateTo(workDir, sessionId, index);
            if (kept != index) {
                throw new IOException("truncate kept " + kept + " records, expected " + index);
            }
            // 2) 文件历史回滚到「不晚于本次编辑点」的最近检查点；没有则只丢弃未来快照，
            //    不还原文件（编辑第一轮消息时，第一轮已做的文件修改无法回滚——已知限制）。
            // 从磁盘快照文件重建实例再回滚：进程内 fileHistory 可能落后于磁盘（例如快照由
            // 其它路径/工具写入，或构造早于快照产生），用旧实例会找不到检查点、还把空列表写回盘。
            // 回滚/丢弃后重新绑定，保证 Agent 与编辑/写入工具继续用同一份最新状态。
            FileHistory activeHistory = new FileHistory(workDir, sessionId);
            FileHistory.Snapshot restoreTarget = null;
            for (FileHistory.Snapshot s : activeHistory.getSnapshots()) {
                if (s.recordCount() <= index && (restoreTarget == null || s.id() > restoreTarget.id())) {
                    restoreTarget = s;
                }
            }
            if (restoreTarget != null) {
                activeHistory.rewind(restoreTarget.id());
                activeHistory.discardAfter(restoreTarget.id());
            } else {
                activeHistory.discardSnapshotsWithRecordCountAfter(index);
            }
            rebindFileHistory(sessionId);
            // 3) 按截断后的记录重建内存对话（与回滚/恢复同一路径）；清空用量锚点与 LTM 标记。
            List<SessionManager.SessionMessage> remaining = SessionManager.loadSession(workDir, sessionId);
            ConversationManager rebuilt = SessionManager.rebuildConversation(remaining, workDir);
            conversation.getMessagesMutable().clear();
            conversation.getMessagesMutable().addAll(rebuilt.getMessages());
            conversation.clearUsageAnchor();
            conversation.resetLtmInjected();
            rearmMcpInstructionsIfMissing();
            // 4) 先通知前端截断时间线（record >= index 的块与 recordCount > index 的检查点被裁掉），
            //    再在虚拟线程里回放新的用户消息与后续 Agent 事件。
            publish("truncate", Map.of("record", index));
        } catch (IOException | RuntimeException e) {
            log("编辑/重生成截断失败 session=%s index=%d: %s", sessionId, index, e.getMessage());
            endStreaming();
            ctx.status(500).json(Map.of("error", "edit_failed"));
            return;
        }
        try {
            Thread.startVirtualThread(() -> runPreparedUserTurn(
                    turnContent, turnInline, turnAttachments, index));
        } catch (RuntimeException e) {
            log("启动编辑/重生成回合失败 session=%s index=%d: %s", sessionId, index, e.getMessage());
            publish("error", Map.of("message", "Failed to start turn: " + e.getMessage()));
            endStreaming();
            ctx.status(500).json(Map.of("error", "edit_failed"));
            return;
        }
        ctx.status(202).json(Map.of("ok", true));
    }

    /**
     * 编辑/重生成被接受后的用户回合：streaming 已由调用方占位，这里不再 tryBeginStreaming；
     * 按正常回合流程回放用户气泡（record=index）、落盘用户记录、重建模型输入并驱动 Agent。
     */
    private void runPreparedUserTurn(String content, List<ImageBlock> inlineImages,
                                     List<SessionManager.AttachmentRef> attachments, int index) {
        String workDir = System.getProperty("user.dir");
        long startedAt = System.currentTimeMillis();
        try {
            log("编辑/重生成消息 session=%s index=%d 长度=%d 图片=%d 附件=%d", sessionId, index,
                    content.length(), inlineImages.size(), attachments.size());
            AttachmentStore.Materialized materialized = materializeAttachments(attachments, workDir);
            List<ImageBlock> turnImages = combineTurnImages(inlineImages, materialized.images());
            List<FileAttachment> turnFiles = materialized.files();
            refreshSkillsIfNeeded();
            publish("replay_user", userReplayFrame(content, turnImages, turnFiles, index));
            SessionManager.saveMessage(workDir, sessionId, "user", content, inlineImages, attachments);
            // 编辑/重生成不重复注入 MEMORY.md 索引（它只在新建/清空会话的首条新消息注入一次）：
            // 编辑/重生成是重放已持久化记录，再插入一对未落盘的 memory 提醒/确认消息会让重建后的
            // 对话在用户消息前多出两条记录，破坏记忆重放与测试断言。长期记忆摘要仍由 Agent 的
            // LTM system-reminder 在空对话首轮补发，按需召回照常预取。
            conversation.addUserMessage(content, turnImages, turnFiles);
            if (!attachments.isEmpty()) {
                var history = conversation.getMessagesMutable();
                history.get(history.size() - 1).setAttachments(new ArrayList<>(attachments));
            }
            if (!mcpInstructions.isEmpty()) {
                conversation.addSystemReminder(mcpInstructions);
                mcpInstructions = "";
            }
            // 每轮用户消息（含编辑/重生成）都重新预取记忆并触发 TURN_START
            agent.setMemoryRecallFuture(prefetchRelevantMemories(content));
            fireHook(HookEngine.EventName.TURN_START, null, null);
            resetUsageRun();
            startAgentRun();
            consumeAgentEvents();
        } catch (RuntimeException e) {
            log("编辑/重生成回合异常 session=%s index=%d: %s", sessionId, index, e.getMessage());
            publish("error", Map.of("message", "Turn failed: " + e.getMessage()));
        } finally {
            endStreaming();
            log("回合结束 session=%s 用时=%.1fs", sessionId,
                    (System.currentTimeMillis() - startedAt) / 1000.0);
        }
        emitContextUsage();
    }

    // ────────────────────────────────────────────────────────────────────
    // 附件（Phase 2 C）
    // ────────────────────────────────────────────────────────────────────

    /**
     * 按当前生效的附件配额构造附件库访问器（每次请求新建；写/删通过进程级 IO 锁串行化）。
     */
    private AttachmentStore attachmentStore() {
        return new AttachmentStore(System.getProperty("user.dir"),
                attachmentMaxWorkspaceBytes, attachmentMaxSessionBytes);
    }

    /**
     * POST /attachments：接受图片与任意文件（base64），内容寻址落盘，返回
     * `{id, media_type, size, name?}`。图片保持原契约（白名单类型、≤5 MiB、
     * `invalid_image`/`image_too_large`）；其余文件缺失/非法 media_type 归为
     * `application/octet-stream`，≤20 MiB，错误 `invalid_attachment`/`attachment_too_large`。
     *
     * <p>配额（桌面端功能 9）：写盘前同时校验工作区配额（{@code attachments.max_workspace_bytes}，
     * 默认 500 MiB）与当前活动会话的单会话配额（{@code attachments.max_session_bytes}，默认
     * 200 MiB；已引用附件字节 + 本次新增去重字节）。超限返回 413
     * {@code attachment_workspace_quota_exceeded} / {@code attachment_session_quota_exceeded}，
     * 不落盘、不残留数据文件、sidecar 或临时文件；其余校验错误仍为 400 {@code {error}}。
     * 去重命中既有附件时工作区/会话增量均按 0 计。
     */
    private void handleAttachmentUpload(Context ctx) {
        Map<?, ?> body;
        try {
            Map<?, ?> parsed = MAPPER.readValue(ctx.body(), Map.class);
            if (parsed == null) {
                ctx.status(400).json(Map.of("error", AttachmentStore.ERR_INVALID_ATTACHMENT));
                return;
            }
            body = parsed;
        } catch (Exception e) {
            ctx.status(400).json(Map.of("error", AttachmentStore.ERR_INVALID_ATTACHMENT));
            return;
        }
        Object mediaTypeRaw = body.get("media_type");
        Object dataRaw = body.get("data");
        Object nameRaw = body.get("name");
        // media_type 缺失/非字符串/格式不合法都不直接报错：图片白名单之外统一按普通文件
        // 处理（store 内部会把非法类型规范成 application/octet-stream）。
        String mediaType = mediaTypeRaw instanceof String s ? s : null;
        boolean image = ImageBlock.isAllowedMediaType(mediaType);
        String invalidError = image ? AttachmentStore.ERR_INVALID_IMAGE
                : AttachmentStore.ERR_INVALID_ATTACHMENT;
        if ((dataRaw != null && !(dataRaw instanceof String))
                || (nameRaw != null && !(nameRaw instanceof String))) {
            ctx.status(400).json(Map.of("error", invalidError));
            return;
        }
        String data = dataRaw instanceof String s ? s : null;
        String name = nameRaw instanceof String s ? s : null;
        try {
            String workDir = System.getProperty("user.dir");
            AttachmentStore store = attachmentStore();
            // 当前活动会话已引用的附件（用于单会话配额）；上传时按活动会话累计，发送消息时再复核
            Set<String> sessionRefs = SessionManager.referencedAttachmentIds(workDir, sessionId);
            long sessionUsed = store.usedBytes(sessionRefs);
            AttachmentStore.StoredAttachment stored =
                    store.store(mediaType, data, name, sessionUsed, sessionRefs);
            log("上传附件 %s media=%s size=%d file=%s", stored.id(), stored.mediaType(),
                    stored.size(), stored.file());
            ctx.status(200).json(stored.toWire());
        } catch (AttachmentStore.AttachmentException e) {
            boolean quota = AttachmentStore.ERR_WORKSPACE_QUOTA_EXCEEDED.equals(e.code())
                    || AttachmentStore.ERR_SESSION_QUOTA_EXCEEDED.equals(e.code());
            ctx.status(quota ? 413 : 400).json(Map.of("error", e.code()));
        }
    }

    /** GET /attachments/{id}：返回元数据 + base64 原文；未知/非法 id 返回 404。 */
    private void handleAttachmentGet(Context ctx) {
        String id = ctx.pathParam("id");
        Optional<AttachmentStore.LoadedAttachment> loaded = attachmentStore().load(id);
        if (loaded.isEmpty()) {
            ctx.status(404).json(Map.of("error", AttachmentStore.ERR_ATTACHMENT_NOT_FOUND));
            return;
        }
        AttachmentStore.StoredAttachment meta = loaded.get().meta();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", meta.id());
        out.put("media_type", meta.mediaType());
        out.put("data", Base64.getEncoder().encodeToString(loaded.get().bytes()));
        out.put("size", meta.size());
        if (meta.name() != null && !meta.name().isEmpty()) {
            out.put("name", meta.name());
        }
        ctx.json(out);
    }

    /**
     * GET /files/read：读取工作区文件或会话附件（桌面端功能 7）。
     *
     * <p>优先按 {@code ?path=} 读取工作区内文件；否则按 {@code ?attachment=<id>} 读取会话附件
     * （附件只读）。两者都缺省返回 400 {@code invalid_path}。成功 200 返回
     * {@code {path, name, size, kind, content?, dataUrl?, truncated, hash, mtime, attachmentId?}}，
     * 其中 {@code kind} 为 {@code text | image | binary}。错误统一 {@code {error, ...}}：
     * 400 {@code invalid_path} / {@code outside_workspace}、404 {@code file_not_found} /
     * {@code attachment_not_found}、413 {@code file_too_large}（附 {@code maxBytes}）。
     */
    private void handleWorkspaceFileRead(Context ctx) {
        String path = ctx.queryParam("path");
        String attachment = ctx.queryParam("attachment");
        if (path == null && attachment == null) {
            ctx.status(400).json(Map.of("error", WorkspaceFileService.ERR_INVALID_PATH));
            return;
        }
        try {
            WorkspaceFileService service = WorkspaceFileService.forCurrentWorkspace();
            Map<String, Object> out;
            if (path != null) {
                out = service.read(path);
            } else {
                out = service.readAttachment(attachment, attachmentStore());
            }
            ctx.json(out);
        } catch (WorkspaceFileService.FileException e) {
            if (WorkspaceFileService.ERR_SENSITIVE_FILE.equals(e.code())) {
                auditSecurityViolation(ctx, path != null ? path : attachment, "sensitive_file");
            }
            ctx.status(e.status()).json(e.toBody());
        }
    }

    /**
     * POST /files/write：原子写入工作区文本文件（桌面端功能 7）。
     *
     * <p>请求体 {@code {path, content, baseHash?}}；{@code content} 必须为字符串，{@code path}
     * 必须位于工作区内且为文本文件（或尚不存在的新文件）。{@code baseHash} 与当前文件 hash
     * 不一致时 409 {@code {error:"hash_mismatch", hash}}。成功 200
     * {@code {ok:true, path, size, hash, mtime}}。错误：JSON 非法/{@code content} 非字符串 →
     * 400 {@code invalid_request}；缺 path/非法/越界/目录/附件路径 → 400 {@code invalid_path}
     * 或 {@code outside_workspace}；原文件非文本 → 400 {@code not_text}；超大 →
     * 413 {@code file_too_large}。独立编辑，不触碰会话记录与 FileHistory。
     */
    private void handleWorkspaceFileWrite(Context ctx) {
        Map<?, ?> body;
        try {
            body = MAPPER.readValue(ctx.body(), Map.class);
        } catch (Exception e) {
            body = null;
        }
        if (body == null) {
            ctx.status(400).json(Map.of("error", "invalid_request"));
            return;
        }
        Object pathRaw = body.get("path");
        if (!(pathRaw instanceof String path) || path.isBlank()) {
            ctx.status(400).json(Map.of("error", WorkspaceFileService.ERR_INVALID_PATH));
            return;
        }
        Object contentRaw = body.get("content");
        if (!(contentRaw instanceof String content)) {
            ctx.status(400).json(Map.of("error", "invalid_request"));
            return;
        }
        Object baseHashRaw = body.get("baseHash");
        if (baseHashRaw != null && !(baseHashRaw instanceof String)) {
            ctx.status(400).json(Map.of("error", "invalid_request"));
            return;
        }
        String baseHash = baseHashRaw instanceof String s ? s : null;
        try {
            Map<String, Object> out = WorkspaceFileService.forCurrentWorkspace()
                    .write(path, content, baseHash);
            ctx.json(out);
        } catch (WorkspaceFileService.FileException e) {
            if (WorkspaceFileService.ERR_SENSITIVE_FILE.equals(e.code())) {
                auditSecurityViolation(ctx, path, "sensitive_file");
            }
            ctx.status(e.status()).json(e.toBody());
        }
    }

    /**
     * POST /attachments/cleanup：孤儿附件清理（桌面端功能 9）。
     *
     * <p>扫描 {@code <workDir>/.mewcode/sessions/*.jsonl} 引用的附件 id，删除
     * {@code .mewcode/attachments/} 中未被任何会话引用的数据文件与 {@code <id>.json}
     * 元数据；被任何会话引用（含多会话共享）的附件一律保留，临时文件与杂项文件不动。
     * 查询参数 {@code ?dryRun=true}（兼容 {@code dry_run=true}）只统计不删除。
     *
     * <p>响应 200：{@code {removed, removedBytes, kept, dryRun}} —— {@code removed} 为删除
     * （dryRun 下为将删除）的附件数（按附件 id 计数），{@code removedBytes} 为对应数据文件
     * 字节数（不含 .json 元数据），{@code kept} 为仍被引用而保留的附件数；目录不存在时全为 0。
     * 错误沿用 {@code {error: "..."}} 形状；鉴权由全局 before 过滤器覆盖（无 token 401）。
     */
    private void handleAttachmentCleanup(Context ctx) {
        boolean dryRun = "true".equalsIgnoreCase(ctx.queryParam("dryRun"))
                || "true".equalsIgnoreCase(ctx.queryParam("dry_run"));
        try {
            AttachmentStore.CleanupResult result = attachmentStore().cleanup(dryRun);
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("removed", result.removed());
            out.put("removedBytes", result.removedBytes());
            out.put("kept", result.kept());
            out.put("dryRun", dryRun);
            if (result.removed() > 0 || !dryRun) {
                log("附件孤儿清理%s：removed=%d removedBytes=%d kept=%d",
                        dryRun ? "（dryRun）" : "", result.removed(), result.removedBytes(),
                        result.kept());
            }
            ctx.json(out);
        } catch (RuntimeException e) {
            log("附件孤儿清理失败：%s", errorMessage(e));
            ctx.status(500).json(Map.of("error", "attachment_cleanup_failed"));
        }
    }

    /**
     * 单会话附件配额校验（POST /messages，桌面端功能 9）：当前会话日志已引用附件的去重字节
     * 加上本次新增引用（按 id 去重）的字节超过 {@code attachments.max_session_bytes}
     * （默认 200 MiB）时返回 {@code attachment_session_quota_exceeded}，否则 {@code null}。
     * 只拦截会新增占用的引用（增量 &gt; 0）：若本次引用的附件都已被当前会话引用（增量 0），
     * 即使会话用量因配额下调而暂时高于上限，也允许重发/编辑这类幂等操作。
     * edit/regenerate 不新增附件引用（只沿用或减少），不在此校验。
     */
    private String sessionAttachmentQuotaError(List<SessionManager.AttachmentRef> attachments) {
        if (attachments == null || attachments.isEmpty()) return null;
        String workDir = System.getProperty("user.dir");
        AttachmentStore store = attachmentStore();
        Set<String> existing = SessionManager.referencedAttachmentIds(workDir, sessionId);
        long used = store.usedBytes(existing);
        long increment = 0L;
        Set<String> added = new LinkedHashSet<>();
        for (SessionManager.AttachmentRef ref : attachments) {
            if (ref == null || ref.id() == null || existing.contains(ref.id())) continue;
            if (added.add(ref.id())) {
                long size = store.usedBytes(List.of(ref.id()));
                increment += size > 0 ? size : Math.max(0L, ref.size());
            }
        }
        return increment > 0 && used + increment > attachmentMaxSessionBytes
                ? AttachmentStore.ERR_SESSION_QUOTA_EXCEEDED : null;
    }

    /**
     * 解析 POST /messages 的 attachments 请求项并对照附件库校验/补全元数据。
     * 缺失附件抛 {@code attachment_not_found}；形状非法抛 {@code invalid_attachment}。
     */
    private static List<SessionManager.AttachmentRef> resolveAttachmentRefs(Object raw)
            throws AttachmentStore.AttachmentException {
        List<SessionManager.AttachmentRef> requested = AttachmentStore.parseRequestRefs(raw);
        if (requested.isEmpty()) return List.of();
        AttachmentStore store = new AttachmentStore(System.getProperty("user.dir"));
        List<SessionManager.AttachmentRef> resolved = new ArrayList<>(requested.size());
        for (SessionManager.AttachmentRef ref : requested) {
            AttachmentStore.StoredAttachment meta = store.find(ref.id())
                    .orElseThrow(() -> new AttachmentStore.AttachmentException(
                            AttachmentStore.ERR_ATTACHMENT_NOT_FOUND));
            String name = ref.name() != null && !ref.name().isEmpty() ? ref.name() : meta.name();
            resolved.add(new SessionManager.AttachmentRef(meta.id(), meta.mediaType(), meta.size(), name));
        }
        return List.copyOf(resolved);
    }

    // ────────────────────────────────────────────────────────────────────
    // 回滚撤销（Phase 2 B）
    // ────────────────────────────────────────────────────────────────────

    /** 回滚前捕获撤销所需状态：会话原始字节、文件历史、目标检查点涉及文件与全部 tracked 文件内容。 */
    private RewindUndo captureRewindUndo(String token, String sessionId, String workDir,
                                         FileHistory history, FileHistory.Snapshot targetSnapshot)
            throws IOException {
        byte[] sessionBytes = SessionManager.readSessionBytes(workDir, sessionId);
        FileHistory.State historyState = history.captureState();
        Set<String> paths = new LinkedHashSet<>(history.allKnownPaths());
        if (targetSnapshot != null && targetSnapshot.backups() != null) {
            paths.addAll(targetSnapshot.backups().keySet());
        }
        Map<String, byte[]> files = new LinkedHashMap<>();
        for (String path : paths) {
            files.put(path, readFileBytesOrNull(path));
        }
        return new RewindUndo(token, sessionId, sessionBytes, historyState, history, files);
    }

    private static byte[] readFileBytesOrNull(String path) {
        if (path == null || path.isEmpty()) return null;
        try {
            Path p = Path.of(path);
            return Files.exists(p) ? Files.readAllBytes(p) : null;
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    private static void restoreFileBytes(String path, byte[] bytes) {
        if (path == null || path.isEmpty()) return;
        try {
            Path p = Path.of(path);
            if (bytes == null) {
                Files.deleteIfExists(p);
            } else {
                if (p.getParent() != null) Files.createDirectories(p.getParent());
                Files.write(p, bytes);
            }
        } catch (IOException | RuntimeException e) {
            log("恢复回滚文件失败 %s: %s", path, e.getMessage());
        }
    }

    /** 让某会话当前的回滚撤销 token 失效（新消息/切换会话/删除会话/再次回滚时调用）。 */
    private void invalidateRewindUndo(String targetId) {
        if (targetId != null) rewindUndos.remove(targetId);
    }

    /** POST /sessions/{id}/rewind/undo：按 token 恢复回滚前的会话、文件、文件历史与内存对话。 */
    private void handleRewindUndo(Context ctx) {
        if (streaming) {
            ctx.status(409).json(Map.of("error", "busy"));
            return;
        }
        String targetId = ctx.pathParam("id");
        if (!targetId.equals(sessionId)) {
            ctx.status(409).json(Map.of("error", "wrong_session"));
            return;
        }
        String token = "";
        try {
            String rawBody = ctx.body();
            Map<?, ?> body = rawBody == null || rawBody.isBlank()
                    ? null : MAPPER.readValue(rawBody, Map.class);
            if (body != null && body.get("token") instanceof String s) token = s;
        } catch (Exception e) {
            token = "";
        }
        RewindUndo undo = rewindUndos.get(targetId);
        if (undo == null || token.isEmpty() || !undo.token().equals(token)) {
            ctx.status(410).json(Map.of("error", "undo_expired"));
            return;
        }
        String workDir = System.getProperty("user.dir");
        // 1) 恢复会话 JSONL 原始字节
        try {
            SessionManager.writeSessionBytes(workDir, targetId, undo.sessionBytes());
        } catch (IOException e) {
            log("恢复回滚会话字节失败 session=%s: %s", targetId, e.getMessage());
            ctx.status(500).json(Map.of("error", "undo_failed"));
            return;
        }
        // 2) 恢复受影响的文件：回滚前存在的写回原字节，回滚前不存在的删除
        for (Map.Entry<String, byte[]> entry : undo.files().entrySet()) {
            restoreFileBytes(entry.getKey(), entry.getValue());
        }
        // 3) 恢复 FileHistory 状态（快照列表、trackedFiles、nextId、snapshots.jsonl 原始字节）
        FileHistory activeHistory = fileHistory != null && targetId.equals(fileHistorySessionId)
                ? fileHistory : undo.history();
        if (activeHistory != null) {
            activeHistory.restoreState(undo.fileHistoryState());
        }
        // 4) 按恢复后的记录重建内存对话（与回滚/恢复同一路径：原地替换 + 清锚点 + 重置 LTM 标记）
        List<SessionManager.SessionMessage> restored = SessionManager.loadSession(workDir, targetId);
        ConversationManager rebuilt = SessionManager.rebuildConversation(restored, workDir);
        conversation.getMessagesMutable().clear();
        conversation.getMessagesMutable().addAll(rebuilt.getMessages());
        conversation.clearUsageAnchor();
        conversation.resetLtmInjected();
        rearmMcpInstructionsIfMissing();
        // 5) 一次性撤销 token：用掉即清空
        rewindUndos.remove(targetId);
        log("撤销回滚 session=%s 恢复记录=%d 文件=%d", targetId, restored.size(), undo.files().size());
        // 6) 清屏 → 回放恢复后的历史帧 → 上下文用量
        publish("clear", Map.of());
        replayMessages(restored);
        emitContextUsage();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("restored", true);
        ctx.json(out);
    }

    // ────────────────────────────────────────────────────────────────────
    // 斜杠命令处理
    // ────────────────────────────────────────────────────────────────────

    private void handleSlashCommand(String input) {
        try {
            // 解析命令名和参数
            String trimmed = input.substring(1).strip();
            String name, args;
            int spaceIdx = trimmed.indexOf(' ');
            if (spaceIdx < 0) {
                name = trimmed;
                args = "";
            } else {
                name = trimmed.substring(0, spaceIdx);
                args = trimmed.substring(spaceIdx + 1).strip();
            }

            if (name.isEmpty()) return;

            var cmd = cmdRegistry.find(name);
            if (cmd.isEmpty()) {
                // 容错：`/plan更新一下清单` 这种命令名后不跟空格、直接接中文的情况，
                // 按最长前缀匹配到命令，把剩下的当参数（只接受非 ASCII 字母接续，避免误判 /planx）。
                String prefix = cmdRegistry.listAll().stream()
                        .flatMap(c -> java.util.stream.Stream.concat(
                                java.util.stream.Stream.of(c.name()),
                                java.util.Arrays.stream(c.aliases())))
                        .filter(n -> trimmed.length() > n.length() && trimmed.startsWith(n))
                        .filter(n -> {
                            char next = trimmed.charAt(n.length());
                            return !((next >= 'a' && next <= 'z') || (next >= 'A' && next <= 'Z'));
                        })
                        .max(java.util.Comparator.comparingInt(String::length))
                        .orElse(null);
                if (prefix != null) {
                    name = prefix;
                    args = trimmed.substring(prefix.length()).strip();
                    cmd = cmdRegistry.find(name);
                }
            }
            if (cmd.isEmpty()) {
                broadcast(Map.of("type", "error", "data",
                        Map.of("message", "Unknown command: /" + name + " -- type /help to see available commands")));
                broadcast(Map.of("type", "command_done"));
                return;
            }

            Command c = cmd.get();
            var ctx = buildCommandContext(args);

            switch (c.type()) {
                case LOCAL -> {
                    String result = cmdRegistry.execute(name, ctx);
                    if (result != null && !result.isEmpty()) {
                        broadcast(Map.of("type", "system", "data", Map.of("message", result)));
                    }
                    broadcast(Map.of("type", "command_done"));
                }
                case LOCAL_UI -> {
                    switch (name) {
                        case "clear" -> {
                            // 与 TUI 一致（MewCodeModel 的 /clear）：开一个真正的新会话，而不是
                            // 只清内存对话。沿用旧 sessionId 继续写同一个 JSONL 会把 pre-clear
                            // 记录留在记录空间里——clear 之后创建的检查点按含旧记录的物理行数
                            // 定位，回滚到它时 truncateTo(N) 是 no-op、rebuildConversation 又把
                            // 清空的对话复活。旧会话文件原样保留，仍可 /resume 回来。
                            String workDir = System.getProperty("user.dir");
                            SseHub previousHub = hub;
                            resetSession(SessionManager.newId(), null);
                            // 仍挂在旧总线上的客户端：先清屏，再把新会话 id 告诉它。前端收到
                            // connected 后切 currentId → 拉新会话历史并重连到新总线。
                            previousHub.publish("clear", Map.of());
                            // clear 会清空前端时间线：旧总线的缓冲从这一刻起不再能整段重放，
                            // 之后切回该会话时必须重灌历史，否则回放到 clear 处会清成空时间线。
                            previousHub.markHistoryStale();
                            previousHub.publish("connected",
                                    connectedData(sessionId, workDir));
                        }
                        case "compact" -> {
                            handleCompact();
                            return; // compact 自己管 command_done
                        }
                        case "plan" -> handlePlan(args);
                        case "resume" -> {
                            handleResume(args);
                            return; // resume 自己管 command_done
                        }
                        // 回滚入口在时间线的检查点上，斜杠命令只做引导（Task 4）
                        case "rewind" -> broadcast(Map.of("type", "system", "data",
                                Map.of("message", "回滚请在时间线的检查点上操作")));
                    }
                    broadcast(Map.of("type", "command_done"));
                }
                case PROMPT -> {
                    String prompt = cmdRegistry.execute(name, ctx);
                    if (prompt == null || prompt.isBlank()) return;

                    String displayText = "/" + name;
                    if (!args.isEmpty()) displayText += " " + args;

                    // PROMPT 命令生成 prompt 注入给 Agent
                    if (!tryBeginStreaming()) return;
                    String workDir = System.getProperty("user.dir");
                    SessionManager.saveMessage(workDir, sessionId, "user", displayText);
                    if (conversation.getMessages().isEmpty() && memoryManager != null) {
                        memoryManager.injectMemories(conversation);
                    }
                    conversation.addUserMessage(prompt);

                    if (!mcpInstructions.isEmpty()) {
                        conversation.addSystemReminder(mcpInstructions);
                        mcpInstructions = "";
                    }
                    // 自定义命令 / Skill 斜杠命令同样算一轮用户消息：预取记忆并触发 TURN_START
                    agent.setMemoryRecallFuture(prefetchRelevantMemories(prompt));
                    fireHook(HookEngine.EventName.TURN_START, null, null);

                    resetUsageRun();
                    startAgentRun();

                    try {
                        consumeAgentEvents();
                    } finally {
                        endStreaming();
                    }
                    emitContextUsage();
                }
            }
        } catch (Exception e) {
            broadcast(Map.of("type", "error", "data",
                    Map.of("message", "Command error: " + e.getMessage())));
        }
    }

    private CommandContext buildCommandContext(String args) {
        String workDir = System.getProperty("user.dir");
        ProviderConfig active = activeProvider();
        String model = active != null ? active.getModel() : "";
        return new CommandContext(
                args,
                workDir,
                model,
                () -> permChecker != null ? permChecker.getMode().name().toLowerCase() : "default",
                () -> registry != null ? registry.listTools().size() : 0,
                () -> new int[]{0, 0},
                () -> memoryManager != null ? memoryManager.getMemories() : List.of(),
                () -> { if (memoryManager != null) memoryManager.clear(); },
                () -> sessionId != null ? "Session: " + sessionId : "No active session",
                () -> skillCatalog != null
                        ? skillCatalog.list().stream().map(s -> s.name()).toList()
                        : List.of(),
                this::reloadSkills,
                () -> mcpManager != null ? "MCP connected" : "",
                () -> "不可用",
                null
        );
    }

    // ────────────────────────────────────────────────────────────────────
    // 特殊命令处理
    // ────────────────────────────────────────────────────────────────────

    /** /compact 命令：强制压缩对话上下文。整个压缩期间持有 providerReloadLock，避免与热重载交叉。 */
    private void handleCompact() {
        synchronized (providerReloadLock) {
            LlmClient compactClient = client;
            ProviderConfig active = activeProvider();
            if (compactClient == null || conversation == null || active == null) {
                broadcast(Map.of("type", "error", "data",
                        Map.of("message", "Compact requires an active provider.")));
                broadcast(Map.of("type", "command_done"));
                return;
            }
            broadcast(Map.of("type", "system", "data", Map.of("message", "Compacting conversation...")));
            try {
                String workDir = System.getProperty("user.dir");
                int contextWindow = active.resolvedContextWindow();
                var schemas = registry.getAllSchemas(active.getProtocol());
                var result = ContextCompactor.forceCompactDetailed(
                        conversation, compactClient, contextWindow, workDir, sessionId,
                        agent.getRecoveryState(), schemas);
                if (result.compacted()) {
                    broadcast(Map.of("type", "compact", "data", EventCodec.compactData(
                            result.message(), result.summaryChars(), result.keepCount(),
                            result.beforeTokens(), result.afterTokens())));
                } else {
                    broadcast(Map.of("type", "system", "data",
                            Map.of("message", "Compaction skipped: conversation already within budget.")));
                }
            } catch (Exception e) {
                broadcast(Map.of("type", "error", "data",
                        Map.of("message", "Compact failed: " + e.getMessage())));
            }
            broadcast(Map.of("type", "command_done"));
        }
    }

    /** /plan 命令：进入计划模式 */
    private void handlePlan(String args) {
        if (permChecker == null) {
            broadcast(Map.of("type", "error", "data",
                    Map.of("message", "Agent not initialized.")));
            return;
        }
        String workDir = System.getProperty("user.dir");
        if (permChecker.getMode() != PermissionMode.PLAN) {
            prePlanMode = permChecker.getMode();
        }
        permChecker.setMode(PermissionMode.PLAN);
        String planPath = PlanFile.getOrCreatePlanPath(workDir);
        permChecker.setPlanFilePath(planPath);
        broadcast(Map.of("type", "mode", "data", Map.of("mode", "plan")));
        // permission_mode 始终暴露非计划审批模式（进入计划前的 prePlanMode），计划态由 mode/plan 表达
        broadcast(permissionModeEvent(currentPermissionMode()));
        broadcast(Map.of("type", "system", "data",
                Map.of("message", "Entered Plan mode. Plan file: " + planPath
                        + "\nExplore the codebase and design your approach.")));

        // 带参数直接发给 Agent
        if (args != null && !args.isEmpty()) {
            if (!tryBeginStreaming()) return;
            SessionManager.saveMessage(workDir, sessionId, "user", "/plan " + args);
            if (conversation.getMessages().isEmpty() && memoryManager != null) {
                memoryManager.injectMemories(conversation);
            }
            conversation.addUserMessage(args);
            agent.setMemoryRecallFuture(prefetchRelevantMemories(args));
            fireHook(HookEngine.EventName.TURN_START, null, null);

            resetUsageRun();
            startAgentRun();

            try {
                consumeAgentEvents();
            } finally {
                endStreaming();
            }
            emitContextUsage();
        }
    }

    /** /resume 命令：恢复历史会话 */
    private void handleResume(String args) {
        String workDir = System.getProperty("user.dir");
        var sessions = SessionManager.listSessions(workDir);

        if (args == null || args.isEmpty()) {
            // 列出可选会话
            if (sessions.isEmpty()) {
                broadcast(Map.of("type", "system", "data", Map.of("message", "No previous sessions found.")));
                broadcast(Map.of("type", "command_done"));
                return;
            }
            var sb = new StringBuilder("Available sessions (%d):\n\n".formatted(sessions.size()));
            int limit = Math.min(sessions.size(), 20);
            for (int i = 0; i < limit; i++) {
                var sess = sessions.get(i);
                String first = sess.firstMessage();
                if (first.length() > 60) first = first.substring(0, 60) + "...";
                sb.append("  %d. [%s] %s (%d msgs)\n".formatted(i + 1, sess.id(), first, sess.messageCount()));
            }
            if (sessions.size() > 20) {
                sb.append("  ... and %d more\n".formatted(sessions.size() - 20));
            }
            sb.append("\nUsage: /resume <number> or /resume <session-id>");
            broadcast(Map.of("type", "system", "data", Map.of("message", sb.toString())));
            broadcast(Map.of("type", "command_done"));
            return;
        }

        // 恢复指定会话
        String targetId = args.strip();
        try {
            int idx = Integer.parseInt(targetId);
            if (idx >= 1 && idx <= sessions.size()) {
                targetId = sessions.get(idx - 1).id();
            }
        } catch (NumberFormatException ignored) {}

        var messages = SessionManager.loadSession(workDir, targetId);
        if (messages.isEmpty()) {
            broadcast(Map.of("type", "error", "data",
                    Map.of("message", "Session '%s' not found or empty.".formatted(targetId))));
            broadcast(Map.of("type", "command_done"));
            return;
        }

        // 回放必须与 activate / 重启恢复完全同一条路径：switchToSession 先给当前会话的事件
        // 流留档，再换 sessionId/对话/文件历史/事件总线，最后把目标会话历史以 replay_*
        // （text 键 + 0-based record 锚点）、tool_use/tool_result 与 checkpoint 帧灌进新总线。
        // 旧实现自己 broadcast 一版 {"content": ...} 且不换 hub：前端 reduce 只读 text，
        // Web UI 的 /resume 因此显示空块；GET /messages 与之后的实时 SSE 也还指向上一个会话。
        SseHub previousHub = hub;
        if (!targetId.equals(sessionId)) {
            switchToSession(targetId, messages);
        }
        if (previousHub != hub) {
            // 仍挂在旧总线上的客户端：先清屏，再告知当前会话已变成 targetId。前端收到
            // connected 后 setCurrent → 重新 activate（已是当前会话，no-op）+ 拉
            // /messages 重放 + 连新总线，不需要自己理解重放帧。
            previousHub.publish("clear", Map.of());
            // 同 /clear：缓冲从 clear 起才有效，切回旧会话时得重灌历史。
            previousHub.markHistoryStale();
            previousHub.publish("connected",
                    connectedData(sessionId, workDir));
        }

        var scan = SessionManager.findLastCompactBoundary(messages);
        String restored;
        if (scan.found()) {
            restored = "Session %s restored from compacted state (summary + %d kept + %d newer)."
                    .formatted(targetId, scan.boundary().keep().size(), scan.after().size());
        } else {
            restored = "Session %s restored (%d messages).".formatted(targetId, messages.size());
        }
        // 提示帧与 command_done 进新总线：前端重拉历史时会一并收到
        publish("system", Map.of("message", restored));
        publish("command_done", Map.of());
    }

    // ────────────────────────────────────────────────────────────────────
    // 用量落账（Session Memory Task 6）
    // ────────────────────────────────────────────────────────────────────

    /**
     * 每个 {@code agent.run} 之前重置累计基线。{@link AgentEvent.UsageEvent} 的
     * input/output 是**本 run 累计值**，不重置的话下一 run 的首个事件会把上一 run 的总量
     * 再算一遍增量。会话级序号 {@link #usageTurn} 不在这里清零（它跨 run 单调递增）。
     */
    void resetUsageRun() {
        usageRunInput = 0;
        usageRunOutput = 0;
        obsLastUsageInput = 0;
        obsLastUsageOutput = 0;
    }

    /**
     * 累计值 → 当轮增量。累计值回退（例如重试或意外换了基线）时钳到 0：
     * 宁可少记一次用量，也不能把负数/倒扣写进 sidecar。
     */
    static int usageDelta(int cumulative, int previous) {
        return Math.max(0, cumulative - previous);
    }

    /**
     * 把一条 {@link AgentEvent.UsageEvent}（累计值）折算成当轮增量并落盘。
     *
     * <p>包级可见：{@code UsageWiringTest} 不启动 Javalin 也能量到这条链路。
     * 累计值回退时增量记 0，但采样行照写（序号仍 +1），保持事件条数与行数一致。
     */
    void recordUsage(String workDir, String sessionId, int cumulativeInput, int cumulativeOutput) {
        int in = usageDelta(cumulativeInput, usageRunInput);
        int out = usageDelta(cumulativeOutput, usageRunOutput);
        usageRunInput = cumulativeInput;
        usageRunOutput = cumulativeOutput;
        usageTurn++;
        SessionManager.saveUsage(workDir, sessionId, usageTurn, in, out);
    }

    /**
     * {@code GET /sessions/{id}/usage} 的响应体：逐轮采样 + 会话累计。
     * 文件缺失/未知会话由 {@link SessionManager#loadUsage} 返回空列表兜底（200 + 零值）。
     */
    static Map<String, Object> usageReport(String workDir, String sessionId) {
        var rows = SessionManager.loadUsage(workDir, sessionId);
        var turns = new ArrayList<Map<String, Object>>(rows.size());
        int totalIn = 0;
        int totalOut = 0;
        for (var row : rows) {
            turns.add(Map.of("turn", row.turn(), "input", row.input(), "output", row.output()));
            totalIn += row.input();
            totalOut += row.output();
        }
        return Map.of(
                "turns", turns,
                "totals", Map.of("input", totalIn, "output", totalOut));
    }

    // ────────────────────────────────────────────────────────────────────
    // Agent 事件消费
    // ────────────────────────────────────────────────────────────────────

    /** 从 Agent 事件队列中消费所有事件，推送到 WebSocket 客户端 */
    private void consumeAgentEvents() {
        var streamBuf = new StringBuilder();
        long startTime = System.currentTimeMillis();
        // 事件队列空不代表卡死：大上下文的首字可能要等几十秒，自动压缩还要先跑一次
        // 摘要调用（同样走 LLM）。以前 30 秒一次空轮询就判 "Stream timeout"，
        // 压测里明明在正常生成也会被判死。现在改成累计静默超时才报。
        long silenceMs = 0;

        while (true) {
            AgentEvent event;
            try {
                // 短切片轮询：正常事件一到就立刻返回；空轮询才能及时发现取消后的宽限超时。
                // 取消不再中断本线程（消费线程），它会一直消费到 Agent 发来 LoopComplete。
                event = agentQueue.poll(CONSUME_POLL_MS, TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }

            if (event == null) {
                // 取消后 Agent 迟迟不结束（工具完全不响应中断）：宽限到期强制收尾，避免永久 busy
                if (cancelRequestedAt != 0) {
                    long waited = System.currentTimeMillis() - cancelRequestedAt;
                    if (waited >= CANCEL_GRACE_LIMIT_MS) {
                        log("取消后 Agent 超过 %dms 仍未结束，强制收尾 session=%s（可能有工具不响应中断）",
                                CANCEL_GRACE_LIMIT_MS, sessionId);
                        Agent running = activeAgent;
                        if (running != null) running.cancel();
                        finishRunSpan(0, (System.currentTimeMillis() - startTime) / 1000.0, true);
                        broadcast(Map.of("type", "loop_complete", "data", Map.of(
                                "totalTurns", 0,
                                "elapsed", (System.currentTimeMillis() - startTime) / 1000.0)));
                        return;
                    }
                    continue;
                }
                // 审批/追问等待期间队列本来就是空的：继续等，别把挂着审批的回合误报成超时
                if (!approvals.pendingIds().isEmpty()) {
                    continue;
                }
                silenceMs += CONSUME_POLL_MS;
                if (silenceMs < STREAM_SILENCE_LIMIT_MS) {
                    continue;
                }
                broadcast(Map.of("type", "error", "data", Map.of("message", "Stream timeout")));
                break;
            }
            silenceMs = 0;

            switch (event) {
                case AgentEvent.StreamText e -> {
                    streamBuf.append(e.text());
                    broadcast(Map.of("type", "stream_text", "data", Map.of("text", e.text())));
                }
                case AgentEvent.ThinkingText e -> {
                    broadcast(Map.of("type", "thinking_text", "data", Map.of("text", e.text())));
                }
                case AgentEvent.ThinkingComplete e -> {
                    // 前端自行处理 thinking 完成状态
                }
                case AgentEvent.ToolUseEvent e -> {
                    // 可观测性：为本次工具调用建子 span（挂在当前 run 根 span 下）
                    Tracer.Span toolSpan = obsTracer.newSpan(obsRunSpan, "tool " + e.toolName());
                    toolSpan.attribute("tool.name", e.toolName());
                    toolSpan.attribute("tool.id", e.toolId() == null ? "" : e.toolId());
                    toolSpan.attribute("session.id", sessionId == null ? "" : sessionId);
                    if (e.toolId() != null) {
                        obsToolSpans.put(e.toolId(), toolSpan);
                    }
                    log("工具调用 %s id=%s", e.toolName(), e.toolId());
                    audit("tool.begin", "bearer", null, Map.of(
                            "outcome", "ok", "tool", e.toolName(), "toolId", e.toolId()));
                    broadcast(Map.of("type", "tool_use", "data", Map.of(
                            "toolId", e.toolId(),
                            "toolName", e.toolName(),
                            "args", e.args() != null ? e.args() : Map.of()
                    )));
                }
                case AgentEvent.ToolResultEvent e -> {
                    // 可观测性：收尾工具 span 并记录工具指标（e.elapsed() 为秒）
                    recordToolObservation(e.toolName(), e.toolId(), e.isError(), e.elapsed());
                    // 工具结果前先结束当前流式文本
                    if (!streamBuf.isEmpty()) {
                        broadcast(Map.of("type", "stream_end", "data",
                                Map.of("text", streamBuf.toString())));
                        streamBuf.setLength(0);
                    }
                    recordRecentTool(e.toolName());
                    log("工具%s %s 用时=%.2fs", e.isError() ? "失败" : "完成", e.toolName(), e.elapsed());
                    Map<String, Object> toolEnd = new LinkedHashMap<>();
                    toolEnd.put("outcome", e.isError() ? "failed" : "ok");
                    if (e.isError()) toolEnd.put("error", "tool_error");
                    toolEnd.put("tool", e.toolName());
                    toolEnd.put("toolId", e.toolId());
                    toolEnd.put("isError", e.isError());
                    audit("tool.end", "bearer", null, toolEnd);
                    broadcast(Map.of("type", "tool_result", "data", Map.of(
                            "toolId", e.toolId(),
                            "toolName", e.toolName(),
                            "output", e.output() != null ? e.output() : "",
                            "isError", e.isError(),
                            "elapsed", e.elapsed()
                    )));
                }
                case AgentEvent.PermissionRequestEvent e -> {
                    // opt-in 才广播：id 生命周期归 ApprovalRegistry（events.md §6）
                    beginPermission(e.toolName(), e.description(), e.patternPreview(), e.future());
                }
                case AgentEvent.AskUserRequestEvent e -> {
                    beginAskUser(e.questions(), e.future());
                }
                case AgentEvent.ToolOutputChunkEvent e -> {
                    broadcast(Map.of("type", "tool_output_chunk", "data", Map.of(
                            "toolId", e.toolId(),
                            "chunk", e.chunk() != null ? e.chunk() : "",
                            "stream", e.stream() != null ? e.stream() : "stdout"
                    )));
                }
                case AgentEvent.FileChangeEvent e -> {
                    // 先落盘 sidecar 再广播：刷新/重启后由回放重新发出 file_change
                    SessionManager.saveFileChange(System.getProperty("user.dir"), sessionId,
                            e.path(), e.kind(), e.before(), e.after(), e.toolId());
                    broadcast(Map.of("type", "file_change", "data",
                            fileChangeFrame(e.path(), e.kind(), e.before(), e.after(), e.toolId())));
                }
                case AgentEvent.TodoUpdateEvent e -> {
                    SessionManager.saveTodos(System.getProperty("user.dir"), sessionId,
                            e.items() != null ? e.items() : List.of());
                    broadcast(Map.of("type", "todo_update", "data", Map.of(
                            "items", e.items() != null ? e.items() : List.of()
                    )));
                }
                case AgentEvent.TurnComplete e -> {
                    if (!streamBuf.isEmpty()) {
                        broadcast(Map.of("type", "stream_end", "data",
                                Map.of("text", streamBuf.toString())));
                        streamBuf.setLength(0);
                    }
                    broadcast(Map.of("type", "turn_complete", "data", Map.of("turn", e.turn())));
                    // 可观测性：记录 turn 耗时，并把下一轮 LLM 计时起点对齐到本轮结束
                    recordTurnObservation();
                }
                case AgentEvent.GuideInjected e -> {
                    // 引导消息已注入对话并落盘：先收掉当前流式文本，再像普通用户消息一样广播
                    // replay_user 让引导气泡出现在时间线；record 用于刷新/编辑锚点（无会话时省略）。
                    if (!streamBuf.isEmpty()) {
                        broadcast(Map.of("type", "stream_end", "data",
                                Map.of("text", streamBuf.toString())));
                        streamBuf.setLength(0);
                    }
                    broadcast(Map.of("type", "replay_user", "data", e.record() >= 0
                            ? Map.of("text", e.text(), "record", e.record())
                            : Map.of("text", e.text())));
                }
                case AgentEvent.LoopComplete e -> {
                    // 最后一段流式文本持久化到 session
                    if (!streamBuf.isEmpty()) {
                        String workDir = System.getProperty("user.dir");
                        // 助手消息由主循环在进入对话历史时落盘
                        broadcast(Map.of("type", "stream_end", "data",
                                Map.of("text", streamBuf.toString())));
                        streamBuf.setLength(0);
                    }
                    double elapsed = (System.currentTimeMillis() - startTime) / 1000.0;
                    log("LoopComplete turns=%d 用时=%.1fs", e.totalTurns(), elapsed);
                    broadcast(Map.of("type", "loop_complete", "data", Map.of(
                            "totalTurns", e.totalTurns(),
                            "elapsed", elapsed
                    )));
                    // 生命周期 hook：TURN_END 在每次 Agent 循环结束时触发（含取消/报错，便于外部清理）
                    fireHook(HookEngine.EventName.TURN_END, null, null);
                    // 自动记忆：只在非取消的正常结束触发（Agent 正常完成才有 totalTurns>0；
                    // 取消/报错/超时路径以 LoopComplete(0) 收尾），后台虚拟线程执行，不阻塞收尾。
                    boolean normalCompletion = e.totalTurns() > 0 && cancelRequestedAt == 0;
                    if (normalCompletion) {
                        triggerMemoryExtraction();
                        triggerMemoryConsolidation();
                    }
                    // 可观测性：run 根 span 收尾（turns/elapsed/cancelled）
                    finishRunSpan(e.totalTurns(), elapsed, cancelRequestedAt != 0);
                    return; // Agent 循环结束
                }
                case AgentEvent.UsageEvent e -> {
                    broadcast(Map.of("type", "usage", "data", Map.of(
                            "inputTokens", e.inputTokens(),
                            "outputTokens", e.outputTokens()
                    )));
                    // 可观测性：LLM 调用耗时 + token 增量（累计值差分）
                    recordLlmObservation(e.inputTokens(), e.outputTokens());
                    // 广播的是 run 累计值（前端显示「本轮」）；落盘要折算成每轮增量
                    recordUsage(System.getProperty("user.dir"), sessionId,
                            e.inputTokens(), e.outputTokens());
                }
                case AgentEvent.ErrorEvent e -> {
                    log("Agent 错误：%s", e.message());
                    recordAgentErrorObservation();
                    broadcast(Map.of("type", "error", "data", Map.of("message", e.message())));
                }
                case AgentEvent.CompactEvent e -> {
                    broadcast(Map.of("type", "compact", "data", EventCodec.compactData(
                            e.message(), e.summaryChars(), e.keepCount(),
                            e.beforeTokens(), e.afterTokens())));
                }
                case AgentEvent.RetryEvent e -> {
                    broadcast(Map.of("type", "retry", "data", Map.of(
                            "reason", e.reason(),
                            "waitMs", e.waitMs()
                    )));
                }
                case AgentEvent.CheckpointEvent e -> {
                    broadcast(Map.of("type", "checkpoint", "data", Map.of(
                            "id", e.id(),
                            "recordCount", e.recordCount(),
                            "userText", e.userText() != null ? e.userText() : "",
                            "ts", e.ts(),
                            "files", e.files() != null ? e.files() : List.of()
                    )));
                }
            }
        }
        // 静默超时/线程中断等退出路径：兜底收尾 run span（LoopComplete/强制取消已在上面收尾）
        finishRunSpan(0, (System.currentTimeMillis() - startTime) / 1000.0, true);
    }

    // ────────────────────────────────────────────────────────────────────
    // 权限和 AskUser 响应处理
    // ────────────────────────────────────────────────────────────────────

    /** 待结算的审批请求详情（随请求快照 workDir/sessionId，结算线程不依赖当前活动会话）。 */
    private record PendingPermission(String toolName, String description, String patternPreview,
                                     String workDir, String sessionId) {}

    /** 待结算的追问请求详情（questions 与广播 ask_user 的 questions 同构）。 */
    private record PendingAsk(List<SessionManager.QuestionRecord> questions,
                              String workDir, String sessionId) {}

    /**
     * 登记一次审批请求并广播 {@code permission_request}（Agent 事件循环与测试共用）。
     * 先记下待结算详情（含当时的 workDir/sessionId），结算时才能把请求内容写进主日志。
     */
    String beginPermission(String toolName, String description, String patternPreview,
                           CompletableFuture<PermissionReply> future) {
        String id = approvals.registerPermission(toolName, description, future);
        pendingPermissions.put(id, new PendingPermission(
                toolName, description, patternPreview,
                System.getProperty("user.dir"), sessionId));
        log("审批请求 %s 工具=%s 说明=%s", id, toolName, description);
        broadcast(Map.of("type", "permission_request", "data",
                permissionRequestData(id, toolName, description, patternPreview)));
        return id;
    }

    /** 登记一次追问请求并广播 {@code ask_user}（questions 与落盘/回放同构）。 */
    String beginAskUser(List<AskUserDialog.Question> questions,
                        CompletableFuture<Map<String, String>> future) {
        String id = approvals.registerQuestion(questions, future);
        pendingQuestions.put(id, new PendingAsk(
                questionRecords(questions),
                System.getProperty("user.dir"), sessionId));
        log("追问请求 %s 问题数=%d", id, questions == null ? 0 : questions.size());
        // 将 Question 转换为前端可解析的 JSON 结构
        broadcast(Map.of("type", "ask_user", "data", Map.of(
                "id", id,
                "questions", askUserQuestions(questions)
        )));
        return id;
    }

    /**
     * 结算一次审批（REST 与 WS 共用）：仅首次生效——把结算记录追加进主日志并广播
     * {@code permission_settled}；重复/未知 id 返回 false，不写盘也不广播。
     *
     * <p>先写 JSONL 再 {@code complete} 等待中的 future：Agent 线程被唤醒后立刻会追加
     * tool_result/assistant 记录，反过来的话审批记录会排到它们后面，回放顺序就乱了。
     * 写盘是 best-effort（失败静默），不能因为落盘失败卡住 Agent。
     */
    boolean settlePermission(String id, String response, String feedback) {
        PermissionReply reply = toReply(response, feedback);
        String wire = wireResponse(reply.response());
        String wireFeedback = reply.feedback() == null ? "" : reply.feedback();
        synchronized (settlementLock) {
            PendingPermission pending = pendingPermissions.get(id);
            if (pending != null) {
                SessionManager.savePermission(pending.workDir(), pending.sessionId(),
                        new SessionManager.PermissionRecord(id, pending.toolName(),
                                pending.description(), pending.patternPreview(), wire, wireFeedback));
            }
            if (!approvals.settlePermission(id, reply)) {
                if (pending != null) pendingPermissions.remove(id, pending);
                return false;
            }
            if (pending != null) {
                pendingPermissions.remove(id, pending);
            } else {
                // registry 认得但本地没留详情（正常流程不会出现）：仍按当前会话落盘兜底
                SessionManager.savePermission(System.getProperty("user.dir"), sessionId,
                        new SessionManager.PermissionRecord(id, "", "", "", wire, wireFeedback));
            }
            publish("permission_settled", permissionSettledData(id, wire, wireFeedback));
            return true;
        }
    }

    /**
     * 结算一次追问（WS ask_user_response）：仅首次生效——写 {@code ask_user} 记录并广播
     * {@code ask_user_settled}；重复/未知 id 返回 false，不写盘也不广播。
     * 与审批同理先落盘再唤醒 Agent，保证记录锚点顺序。
     */
    boolean settleQuestion(String id, Map<?, ?> answers) {
        Map<String, String> normalized = normalizeAnswers(answers);
        synchronized (settlementLock) {
            PendingAsk pending = pendingQuestions.get(id);
            if (pending != null) {
                SessionManager.saveAskUser(pending.workDir(), pending.sessionId(),
                        new SessionManager.AskUserRecord(id, pending.questions(), normalized));
            }
            if (!approvals.settleQuestion(id, new LinkedHashMap<>(normalized))) {
                if (pending != null) pendingQuestions.remove(id, pending);
                return false;
            }
            if (pending != null) {
                pendingQuestions.remove(id, pending);
            } else {
                SessionManager.saveAskUser(System.getProperty("user.dir"), sessionId,
                        new SessionManager.AskUserRecord(id, List.of(), normalized));
            }
            Map<String, Object> data = new LinkedHashMap<>();
            data.put("id", id);
            data.put("answers", new LinkedHashMap<>(normalized));
            publish("ask_user_settled", data);
            return true;
        }
    }

    /** permission_settled 帧 data：实时与回放共用字段（feedback 仅拒绝时可能非空）。 */
    static Map<String, Object> permissionSettledData(String id, String response, String feedback) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("id", id == null ? "" : id);
        data.put("response", response == null ? "" : response);
        data.put("feedback", feedback == null ? "" : feedback);
        return data;
    }

    /** 处理前端权限按钮的回复（WS 通道） */
    private void handlePermissionResponse(String id, String response, String feedback) {
        // 反馈只在拒绝时有意义，允许时忽略；未知/重复 id 静默忽略（但首次会落盘并广播 settled）
        boolean settled = settlePermission(id, response, feedback);
        log("审批答复(WS) %s -> %s（%s）", id, response, settled ? "已生效" : "已结算过");
    }

    /** 把线上响应字符串映射成 {@link PermissionReply}。 */
    private static PermissionReply toReply(String response, String feedback) {
        PermissionResponse resp = switch (response == null ? "" : response) {
            case "allow" -> PermissionResponse.ALLOW;
            case "allowAlways" -> PermissionResponse.ALLOW_ALWAYS;
            default -> PermissionResponse.DENY;
        };
        return new PermissionReply(resp, resp == PermissionResponse.DENY ? feedback : "");
    }

    /** {@link PermissionResponse} 反解回线上响应字符串（allow / allowAlways / deny）。 */
    static String wireResponse(PermissionResponse response) {
        if (response == null) return "deny";
        return switch (response) {
            case ALLOW -> "allow";
            case ALLOW_ALWAYS -> "allowAlways";
            case DENY -> "deny";
        };
    }

    /** 把前端传来的 answers 归一成 {String: String}（非字符串值按字符串处理，null→空串）。 */
    static Map<String, String> normalizeAnswers(Map<?, ?> raw) {
        Map<String, String> out = new LinkedHashMap<>();
        if (raw == null) return out;
        for (Map.Entry<?, ?> e : raw.entrySet()) {
            if (e.getKey() == null) continue;
            out.put(String.valueOf(e.getKey()), e.getValue() == null ? "" : String.valueOf(e.getValue()));
        }
        return out;
    }

    /** {@code Authorization: Bearer <token>} 校验。 */
    private boolean authorized(Context ctx) {
        String header = ctx.header("Authorization");
        if (header == null || !header.startsWith("Bearer ")) {
            return false;
        }
        return serverToken.matches(header.substring("Bearer ".length()).trim());
    }

    /** 本进程的访问令牌（HTTP 集成测试走真实 Bearer 鉴权时读取）。 */
    String accessToken() {
        return serverToken.value();
    }

    /** 处理前端 AskUser 对话框的回复（WS 通道） */
    private void handleAskUserResponse(String id, Map<String, String> answers) {
        boolean settled = settleQuestion(id, answers);
        log("追问答复(WS) %s（%s）", id, settled ? "已生效" : "已结算过");
    }

    // ────────────────────────────────────────────────────────────────────
    // 命令列表
    // ────────────────────────────────────────────────────────────────────

    /** 构建命令列表供前端斜杠菜单使用 */
    private List<Map<String, String>> buildCommandList() {
        var list = new ArrayList<Map<String, String>>();
        for (var cmd : cmdRegistry.listVisible()) {
            list.add(Map.of(
                    "name", cmd.name(),
                    "description", cmd.description()
            ));
        }
        return list;
    }

    // ────────────────────────────────────────────────────────────────────
    // 会话管理（浏览器多会话）
    // ────────────────────────────────────────────────────────────────────

    /** 会话列表：磁盘上的历史会话 + 当前会话（新会话尚未落盘时也要出现），并合并 meta 标题/置顶/归档。 */
    private List<Map<String, Object>> sessionList() {
        String workDir = System.getProperty("user.dir");
        var list = new ArrayList<Map<String, Object>>();
        for (var s : SessionManager.listSessions(workDir)) {
            list.add(sessionSummary(s.id(),
                    s.title() == null || s.title().isEmpty() ? "新会话" : s.title(),
                    s.messageCount(),
                    s.modTime() == null ? 0L : s.modTime().toEpochMilli(),
                    s.pinned(), s.archived(), s.id().equals(sessionId), s.fork()));
        }
        if (list.stream().noneMatch(m -> Boolean.TRUE.equals(m.get("current")))) {
            // 当前会话尚未落盘：meta 仍可读（PATCH 后可立即反映重命名/置顶/归档）
            var meta = SessionManager.loadMeta(workDir, sessionId);
            String title = meta.title().isEmpty() ? "新会话" : meta.title();
            list.add(0, sessionSummary(sessionId, title, 0, 0L,
                    meta.pinned(), meta.archived(), true,
                    SessionManager.loadForkInfo(workDir, sessionId)));
        }
        return list;
    }

    /** 会话列表项与 PATCH 响应共用：字段同构，pinned/archived 始终输出布尔值；分叉会话附 fork。 */
    private static Map<String, Object> sessionSummary(String id, String title, int messageCount,
                                                      long updatedAt, boolean pinned, boolean archived,
                                                      boolean current) {
        return sessionSummary(id, title, messageCount, updatedAt, pinned, archived, current, null);
    }

    private static Map<String, Object> sessionSummary(String id, String title, int messageCount,
                                                      long updatedAt, boolean pinned, boolean archived,
                                                      boolean current,
                                                      SessionManager.ForkInfo fork) {
        Map<String, Object> item = new LinkedHashMap<>();
        item.put("sessionId", id);
        item.put("title", title);
        item.put("messageCount", messageCount);
        item.put("updatedAt", updatedAt);
        item.put("pinned", pinned);
        item.put("archived", archived);
        item.put("current", current);
        if (fork != null) {
            Map<String, Object> f = new LinkedHashMap<>();
            f.put("sourceSessionId", fork.sourceSessionId());
            f.put("sourceTitle", fork.sourceTitle());
            f.put("forkRecord", fork.forkRecord());
            f.put("forkedAt", fork.forkedAt());
            item.put("fork", f);
        }
        return item;
    }

    /** 已知会话：当前会话，或磁盘上存在主日志/元数据侧车（PATCH/DELETE 的 404 判定口径）。 */
    private boolean isKnownSession(String workDir, String id) {
        if (id == null || id.isBlank()) return false;
        return id.equals(sessionId) || SessionManager.existsOnDisk(workDir, id);
    }

    /** PATCH /sessions/{id} 的响应：与 /sessions 列表项同构（含 current）。 */
    private Map<String, Object> patchedSessionInfo(String workDir, String targetId) {
        for (var s : SessionManager.listSessions(workDir)) {
            if (s.id().equals(targetId)) {
                return sessionSummary(s.id(),
                        s.title() == null || s.title().isEmpty() ? "新会话" : s.title(),
                        s.messageCount(),
                        s.modTime() == null ? 0L : s.modTime().toEpochMilli(),
                        s.pinned(), s.archived(), s.id().equals(sessionId), s.fork());
            }
        }
        // 不在列表里（当前未落盘会话，或只有 meta 没有对话记录）：按 meta 兜底
        var meta = SessionManager.loadMeta(workDir, targetId);
        String title = meta.title().isEmpty() ? "新会话" : meta.title();
        return sessionSummary(targetId, title, 0, 0L,
                meta.pinned(), meta.archived(), targetId.equals(sessionId),
                SessionManager.loadForkInfo(workDir, targetId));
    }

    /** 切到某个会话：重建对话、换 sessionId/文件历史/事件总线，再把历史灌进新总线。 */
    private void switchToSession(String targetId, List<SessionManager.SessionMessage> messages) {
        // 切会话即让原会话与目标会话可能残留的回滚撤销 token 失效（token 仅在当前上下文有效）
        invalidateRewindUndo(sessionId);
        invalidateRewindUndo(targetId);
        // 先把当前会话的完整事件流留档：切回来时工具卡/追问卡/审批卡才不丢
        List<EventEnvelope> previous = hub.buffered();
        if (!previous.isEmpty()) {
            sessionBuffers.put(sessionId, previous);
            trimSessionBuffers();
        }

        resetSession(targetId, SessionManager.rebuildConversation(messages));
        // 切到目标会话自己的总线：观察窗/重连的 Last-Event-ID 只在这条总线内解释
        hub = hubs.forSession(targetId);
        publishHistory(hub, sessionBuffers.get(targetId), () -> replayMessages(messages), this::publish);
        // 回放本身只发 replay_*/tool_*/checkpoint/file_change；补一帧 context_usage，
        // 刷新/重启/切会话后右面板「上下文」页签才有占用数据（前端历史回放也会读它）。
        emitContextUsage();
    }

    /**
     * 把目标会话的历史灌进它的总线：仅当该总线还没持有完整历史时才写。
     *
     * <p>服务端启动/首次激活时目标总线是空的，历史必须灌；而观察窗或此前切换留下的 hub
     * 可能已经持有同一批 {@code replay_*} 帧（{@link SessionHubs} 只按容量淘汰、不清空），
     * 再灌一遍就会让 {@code GET /messages} 与前端时间线重复。此时直接跳过——保留下来的
     * 帧本身就是正确的历史，客户端重连后本来就会重拉 {@code /messages}。
     *
     * <p>抽成静态方法（纯逻辑、不起 Javalin）是为了用单测锁住"只发一次"的约定。
     *
     * @return 是否真的写入：已持有完整历史返回 {@code false}
     */
    static boolean publishHistory(SseHub target, List<EventEnvelope> cached,
                                  Runnable replayFromDisk,
                                  BiConsumer<String, Object> sink) {
        if (target.hasCompleteHistory()) {
            return false;
        }
        if (cached != null && !cached.isEmpty()) {
            for (EventEnvelope frame : cached) {
                sink.accept(frame.type(), frame.data());
            }
        } else {
            replayFromDisk.run();
        }
        target.markHistoryComplete();
        return true;
    }

    /** AskUser 问题 → 落盘/回放共用的 QuestionRecord（options 取 label，null 兜底空串）。 */
    static List<SessionManager.QuestionRecord> questionRecords(List<AskUserDialog.Question> questions) {
        if (questions == null) return List.of();
        List<SessionManager.QuestionRecord> records = new ArrayList<>(questions.size());
        for (AskUserDialog.Question q : questions) {
            if (q == null) continue;
            List<String> options = q.options() == null ? List.of()
                    : q.options().stream()
                            .map(o -> o != null && o.label() != null ? o.label() : "")
                            .toList();
            records.add(new SessionManager.QuestionRecord(
                    q.text() != null ? q.text() : "",
                    q.header() != null ? q.header() : "",
                    options, q.multiSelect()));
        }
        return records;
    }

    /** QuestionRecord → 广播/回放的 questions JSON（与主日志 ask_user.questions 同构）。 */
    static List<Map<String, Object>> questionFrames(List<SessionManager.QuestionRecord> questions) {
        if (questions == null) return List.of();
        List<Map<String, Object>> mapped = new ArrayList<>(questions.size());
        for (SessionManager.QuestionRecord q : questions) {
            if (q == null) continue;
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("question", q.question());
            item.put("header", q.header());
            item.put("options", new ArrayList<>(q.options()));
            item.put("multiSelect", q.multiSelect());
            mapped.add(item);
        }
        return mapped;
    }

    /**
     * ask_user 帧的 questions 映射（契约：question 必有，header 空串兜底，options 为 label
     * 数组，multiSelect 为布尔）。纯映射，抽成静态方法便于单测锁住字段集合。
     */
    static List<Map<String, Object>> askUserQuestions(List<AskUserDialog.Question> questions) {
        return questionFrames(questionRecords(questions));
    }

    /**
     * permission_request 帧 data（契约：id/toolName/description/patternPreview）。
     * {@code patternPreview} 为空串表示「始终允许」不会记住任何规则。
     */
    static Map<String, Object> permissionRequestData(String id, String toolName,
                                                     String description, String patternPreview) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("id", id == null ? "" : id);
        data.put("toolName", toolName == null ? "" : toolName);
        data.put("description", description == null ? "" : description);
        data.put("patternPreview", patternPreview == null ? "" : patternPreview);
        return data;
    }

    /** file_change 帧 data：实时事件与回放共用，字段不能分叉（null 兜底为空串）。 */
    static Map<String, Object> fileChangeFrame(String path, String kind,
                                               String before, String after, String toolId) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("path", path == null ? "" : path);
        data.put("kind", kind == null ? "" : kind);
        data.put("before", before == null ? "" : before);
        data.put("after", after == null ? "" : after);
        data.put("toolId", toolId == null ? "" : toolId);
        return data;
    }

    /** 进程内没留档（如重启后）时，从磁盘消息重建：文本 + 工具调用链 + 文件变更。 */
    private void replayMessages(List<SessionManager.SessionMessage> messages) {
        String workDir = System.getProperty("user.dir");
        replayFrames(messages,
                new FileHistory(workDir, sessionId).getSnapshots(),
                SessionManager.loadFileChanges(workDir, sessionId),
                this::publish,
                workDir);
    }

    /**
     * 回放帧生成（纯逻辑、无 IO）：按记录顺序产出 {@code replay_*} / {@code tool_use} /
     * {@code tool_result} / {@code checkpoint} / {@code file_change} 帧。activate、重启恢复
     * 与 {@code /resume} 共用这一条路径，抽成静态方法是为了用单测锁住跨端契约。
     *
     * <p>回放锚点（Task 4/T11）：每条消息带 record 序号，检查点按 recordCount 插在对应
     * 消息之前，前端时间线才能把检查点挂到正确的那一轮上。record 从 0 开始，是
     * {@link SessionManager#loadSession} 的记录下标（跳过空行/坏行/空记录），不是 JSONL
     * 物理行号；搜索命中的 record 同口径。
     *
     * <p>思考块（{@code thinking}，纯展示数据）：assistant 记录的每段思考先于正文/工具块
     * 产出 {@code thinking_text}，同样带 {@code record}，前端据此把思考块挂回这条记录；
     * 旧记录没有思考块时行为不变。没有正文的 assistant 记录（只带思考块或工具块）不再
     * 产出空正文的 {@code replay_assistant}，避免前端多出空气泡。
     *
     * <p>文件变更（{@code fileChanges}，来自 {@code <sid>.changes.jsonl} 侧车）在会话主日志
     * 里没有记录位，按 {@code toolId} 锚定：某条消息的 {@code tool_use}/{@code tool_result}
     * 回放完之后，紧跟其后补发 toolId 命中的 {@code file_change}；对不上任何工具块的
     * 变更在末尾兜底补发，旧会话没有侧车时为空列表、回放结果不变。
     */
    static void replayFrames(List<SessionManager.SessionMessage> messages,
                             List<FileHistory.Snapshot> snapshots,
                             List<SessionManager.FileChangeRecord> fileChanges,
                             BiConsumer<String, Map<String, Object>> sink) {
        replayFrames(messages, snapshots, fileChanges, sink, null);
    }

    /**
     * 带附件库解析目录的回放重载：用户帧把内联图片与附件引用物化成 base64 一起带上
     * （附件字节缺失时跳过，不中断回放）；{@code workDir == null} 时按当前工作目录解析。
     */
    static void replayFrames(List<SessionManager.SessionMessage> messages,
                             List<FileHistory.Snapshot> snapshots,
                             List<SessionManager.FileChangeRecord> fileChanges,
                             BiConsumer<String, Map<String, Object>> sink,
                             String workDir) {
        var checkpoints = new ArrayList<>(snapshots);
        checkpoints.sort(Comparator.comparingInt(FileHistory.Snapshot::recordCount));
        int checkpointCursor = 0;
        List<SessionManager.FileChangeRecord> pendingChanges = new ArrayList<>(
                fileChanges == null ? List.of() : fileChanges);
        for (int index = 0; index < messages.size(); index++) {
            while (checkpointCursor < checkpoints.size()
                    && checkpoints.get(checkpointCursor).recordCount() == index) {
                sink.accept("checkpoint", checkpointFrame(checkpoints.get(checkpointCursor)));
                checkpointCursor++;
            }
            var m = messages.get(index);
            // 互动记录（审批/追问）成对回放：先 request/ask_user，再 settled；record 用同一条
            // 日志记录的下标，前端按 record 把两条帧挂到同一个待办项上。
            SessionManager.PermissionRecord perm = m.permission();
            if (perm != null) {
                Map<String, Object> request = permissionRequestData(perm.id(), perm.toolName(),
                        perm.description(), perm.patternPreview());
                request.put("record", index);
                sink.accept("permission_request", request);
                Map<String, Object> settled = permissionSettledData(perm.id(), perm.response(),
                        perm.feedback());
                settled.put("record", index);
                sink.accept("permission_settled", settled);
                continue;
            }
            SessionManager.AskUserRecord ask = m.askUser();
            if (ask != null) {
                Map<String, Object> asked = new LinkedHashMap<>();
                asked.put("id", ask.id());
                asked.put("questions", questionFrames(ask.questions()));
                asked.put("record", index);
                sink.accept("ask_user", asked);
                Map<String, Object> settled = new LinkedHashMap<>();
                settled.put("id", ask.id());
                settled.put("answers", new LinkedHashMap<>(ask.answers()));
                settled.put("record", index);
                sink.accept("ask_user_settled", settled);
                continue;
            }
            String text = m.content() == null ? "" : m.content();
            // 思考块（仅展示数据）先于正文/工具块回放；record 与同一记录的其他帧同口径
            if ("assistant".equals(m.role())) {
                for (String thought : m.thinking()) {
                    sink.accept("thinking_text", Map.of("text", thought, "record", index));
                }
            }
            switch (m.role()) {
                case "user" -> {
                    // 带图片/文件附件的用户帧附带 materialize 后的 images/files
                    // （空时完全省略对应键，保持旧帧形状不变；纯文本帧仍是 {text, record}）
                    AttachmentStore.Materialized materialized = replayAttachments(m, workDir);
                    List<ImageBlock> frameImages = replayImages(m, materialized);
                    List<FileAttachment> frameFiles = materialized.files();
                    if (!frameImages.isEmpty() || !frameFiles.isEmpty()) {
                        Map<String, Object> frame = replayUserData(text,
                                ImagePayloads.toWire(frameImages), filesWire(frameFiles));
                        frame.put("record", index);
                        sink.accept("replay_user", frame);
                    } else {
                        sink.accept("replay_user", Map.of("text", text, "record", index));
                    }
                }
                case "assistant" -> {
                    // 只带思考块/工具块、没有正文的 assistant 记录不补发空正文帧，否则前端
                    // 会多出一个空气泡；record 仍由思考块/工具块携带
                    if (!text.isEmpty()) {
                        sink.accept("replay_assistant", Map.of("text", text, "record", index));
                    }
                }
                default -> { /* 工具/系统消息在下面按块回放 */ }
            }
            var toolIds = new LinkedHashSet<String>();
            for (var tu : m.toolUses()) {
                toolIds.add(tu.toolUseId() == null ? "" : tu.toolUseId());
                sink.accept("tool_use", Map.of(
                        "toolId", tu.toolUseId() == null ? "" : tu.toolUseId(),
                        "toolName", tu.toolName() == null ? "" : tu.toolName(),
                        "args", tu.arguments() == null ? Map.of() : tu.arguments(),
                        "record", index));
            }
            for (var tr : m.toolResults()) {
                toolIds.add(tr.toolUseId() == null ? "" : tr.toolUseId());
                Map<String, Object> data = new LinkedHashMap<>();
                data.put("toolId", tr.toolUseId() == null ? "" : tr.toolUseId());
                data.put("output", tr.content() == null ? "" : tr.content());
                data.put("isError", tr.isError());
                data.put("record", index);
                sink.accept("tool_result", data);
            }
            // 文件变更紧随其工具块之后回放；toolId 为空或对不上的留在队列里末尾补发
            toolIds.remove("");
            if (!toolIds.isEmpty() && !pendingChanges.isEmpty()) {
                var it = pendingChanges.iterator();
                while (it.hasNext()) {
                    var change = it.next();
                    if (change != null && toolIds.contains(change.toolId())) {
                        sink.accept("file_change", fileChangeFrame(change.path(), change.kind(),
                                change.before(), change.after(), change.toolId()));
                        it.remove();
                    }
                }
            }
        }
        // 压缩后记录数与回放条数可能对不上，剩下的检查点统一补发
        while (checkpointCursor < checkpoints.size()) {
            sink.accept("checkpoint", checkpointFrame(checkpoints.get(checkpointCursor)));
            checkpointCursor++;
        }
        // 找不到所属工具块的变更（如工具块已被清理）也不能丢，末尾兜底补发
        for (var change : pendingChanges) {
            if (change == null) continue;
            sink.accept("file_change", fileChangeFrame(change.path(), change.kind(),
                    change.before(), change.after(), change.toolId()));
        }
    }

    /**
     * 回放时物化一条记录的附件引用（缺失跳过并记日志）；无引用时跳过磁盘访问。
     * {@code workDir == null} 时按当前工作目录解析。
     */
    private static AttachmentStore.Materialized replayAttachments(SessionManager.SessionMessage message,
                                                                  String workDir) {
        if (message == null || message.attachments() == null || message.attachments().isEmpty()) {
            return new AttachmentStore.Materialized(List.of(), List.of(), 0);
        }
        String dir = workDir != null ? workDir : System.getProperty("user.dir");
        AttachmentStore.Materialized materialized = new AttachmentStore(dir).materialize(message.attachments());
        if (materialized.missing() > 0) {
            log("附件字节缺失，已跳过 %d 个 session=%s", materialized.missing(), dir);
        }
        return materialized;
    }

    /**
     * 回放用户帧时的图片：内联图片在前，附件引用物化出的图片在后（缺失已由
     * {@link #replayAttachments} 报告并跳过），总数不超过 {@link ImageBlock#MAX_IMAGES}。
     */
    private static List<ImageBlock> replayImages(SessionManager.SessionMessage message,
                                                 AttachmentStore.Materialized materialized) {
        if (message == null) return List.of();
        List<ImageBlock> out = new ArrayList<>();
        if (message.images() != null) {
            for (var r : message.images()) {
                if (r != null && r.data() != null && !r.data().isEmpty()) {
                    out.add(new ImageBlock(r.mediaType(), r.data()));
                }
            }
        }
        if (materialized != null) {
            for (ImageBlock img : materialized.images()) {
                if (out.size() >= ImageBlock.MAX_IMAGES) break;
                out.add(img);
            }
        }
        return List.copyOf(out);
    }

    /** 回放一条检查点帧：字段与实时 checkpoint 事件保持一致。 */
    private void publishCheckpoint(FileHistory.Snapshot snapshot) {
        publish("checkpoint", checkpointFrame(snapshot));
    }

    /** 检查点帧 payload；实时 checkpoint 事件与回放共用，字段不能分叉。 */
    static Map<String, Object> checkpointFrame(FileHistory.Snapshot snapshot) {
        return Map.of(
                "id", snapshot.id(),
                "recordCount", snapshot.recordCount(),
                "userText", snapshot.userText() != null ? snapshot.userText() : "",
                "ts", snapshot.timestamp() != null ? snapshot.timestamp().toEpochMilli() : 0L,
                "files", List.copyOf(snapshot.backups().keySet()));
    }

    private void trimSessionBuffers() {
        if (sessionBuffers.size() <= 32) {
            return;
        }
        var it = sessionBuffers.keySet().iterator();
        if (it.hasNext()) {
            it.next();
            it.remove();
        }
    }

    /** 重置会话相关状态；{@code conv} 为 null 表示新会话（空对话）。 */
    private void resetSession(String id, ConversationManager conv) {
        // 新会话/重置会话后，该 id 之前可能残留的回滚撤销 token 一律作废
        invalidateRewindUndo(id);
        // 被换下的旧总线的缓冲已是一段完整历史（可能之后还会被 publish 一条 clear 标脏），
        // 之后切回该会话就不该再重灌同一批帧。
        if (hub != null && !id.equals(hub.sessionId())) {
            hub.markHistoryComplete();
        }
        sessionId = id;
        conversation = conv != null ? conv : new ConversationManager();
        if (agent != null) agent.setSessionId(id);
        String workDir = System.getProperty("user.dir");
        todoStore.replace(SessionManager.loadTodos(workDir, id));
        resetUsageRun();
        reseedUsageTurn(workDir, id);
        rebindFileHistory(id);
        // 切换/新建会话后对话是新的（或由 JSONL 重建），MCP 指令提醒需要在新会话里再注入一次
        rearmMcpInstructionsIfMissing();
        hub = hubs.forSession(id);
        publish("commands", buildCommandList());
        publish("connected", connectedData(id, workDir));
        publish("todo_update", Map.of("items", todoStore.items()));
    }

    /**
     * 按会话 sidecar 已有最大 turn 续号（无 sidecar → 0，下一次落盘即 turn 1）。
     *
     * <p>用量序号是会话级的：{@link #resetSession}（启动恢复/切换/新建）与
     * {@code /resume}（只换 {@code sessionId}、不走 resetSession 的路径）必须共用这里；
     * 少一处续号就会沿用上一个会话的计数器，与目标会话历史行重号，{@code /usage} 出现重复 turn。
     *
     * <p>{@code workDir} 显式传入（而不是取 {@code user.dir}）让测试能把实例指向临时目录，
     * 不用改 JVM 全局属性。
     */
    void reseedUsageTurn(String workDir, String id) {
        usageTurn = SessionManager.loadUsage(workDir, id).stream()
                .mapToInt(SessionManager.UsageRecord::turn).max().orElse(0);
    }

    /**
     * 把文件历史重新绑定到会话：{@code sessionId} 一旦切换，{@link FileHistory} 与 Agent、
     * 编辑/写入工具必须一起换，否则回滚会截断和恢复错误会话的文件（两个实例的 snapshot id 都从 0 开始）。
     */
    private void rebindFileHistory(String id) {
        String workDir = System.getProperty("user.dir");
        fileHistory = new FileHistory(workDir, id);
        fileHistorySessionId = id;
        if (agent != null) agent.setFileHistory(fileHistory);
        if (registry != null) {
            for (var tool : registry.listTools()) {
                if (tool instanceof com.mewcode.tool.impl.EditFileTool ef) ef.setFileHistory(fileHistory);
                if (tool instanceof com.mewcode.tool.impl.WriteFileTool wf) wf.setFileHistory(fileHistory);
            }
        }
    }

    /**
     * 对话被重建（回滚 / resume / 切换会话）后按需重新排队 MCP 指令提醒：它只是内存消息、
     * 不写 JSONL，重建后自然丢失；但如果历史里还留着（例如 CODE_ONLY 回滚），再排队会让下一轮
     * 追加重复的一份。所以以「历史里没有该提醒」为准，重复注入比提示缺失更难排查。
     */
    private void rearmMcpInstructionsIfMissing() {
        String seed = mcpInstructionSeed;
        if (seed.isEmpty()) return;
        if (conversation.hasReminderContaining("# MCP Server Instructions")) return;
        mcpInstructions = seed;
    }

    // ────────────────────────────────────────────────────────────────────
    // WebSocket 广播
    // ────────────────────────────────────────────────────────────────────

    /**
     * 兼容旧调用点的下行出口：统一走 SSE 总线。
     *
     * <p>{@code msg} 形如 {@code {type, data}}；{@code data} 缺省为空对象。
     * 新代码请直接调用 {@link #publish(String, Object)}。
     */
    private void broadcast(Map<String, Object> msg) {
        Object data = msg.getOrDefault("data", Map.of());
        if (hub != null) {
            hub.publish((String) msg.get("type"), data);
        }
        // 机器人回合桥接：先让事件进入 SSE 总线，再由 BotTurn 处理自动审批/累加文本。
        notifyBotTurn(msg);
    }

    /** 下发一个事件：桥层分配 seq、入补发缓冲、广播给所有 SSE 订阅者。 */
    private void publish(String type, Object data) {
        if (hub != null) hub.publish(type, data);
    }

    /**
     * 下发当前上下文占用量（Task 4）：{@code used} 是按消息估算的当前 token 数，
     * {@code window} 是模型解析出的上下文窗口。统计失败不能影响正常回合。
     */
    private void emitContextUsage() {
        try {
            int used = ContextCompactor.currentTokens(conversation.getMessages(), null);
            ProviderConfig active = activeProvider();
            int window = active != null ? active.resolvedContextWindow() : 0;
            publish("context_usage", Map.of("used", used, "window", window));
        } catch (RuntimeException e) {
            log("context_usage 计算失败：%s", e.getMessage());
        }
    }

    // ────────────────────────────────────────────────────────────────────
    // 工具方法
    // ────────────────────────────────────────────────────────────────────

    /** 测试用：模拟正在进行的流式回合（生产路径由 tryBeginStreaming / endStreaming 维护该标记）。 */
    void setStreamingForTest(boolean value) {
        synchronized (providerReloadLock) {
            streaming = value;
        }
    }

    /** 测试用：读取当前回合是否占用中（与 tryBeginStreaming / endStreaming 同锁）。 */
    boolean isStreamingForTest() {
        synchronized (providerReloadLock) {
            return streaming;
        }
    }

    /**
     * 测试用：注入带假 LLM 的 Agent / 当前会话 / 会话 id，让取消链路（WS cancel → Agent.cancel →
     * 事件消费 → endStreaming）可以脱离真实 provider 与 initAgent 做集成验证。
     */
    void setAgentForTest(Agent testAgent, ConversationManager testConversation, String testSessionId) {
        this.agentInjectedForTest = true;
        this.agent = testAgent;
        this.conversation = testConversation;
        this.sessionId = testSessionId;
    }

    /** 从地址字符串解析端口号（支持 ":18888" 和 "0.0.0.0:18888" 格式） */
    private static int parsePort(String addr) {
        if (addr == null || addr.isEmpty()) return 18888;
        int colonIdx = addr.lastIndexOf(':');
        if (colonIdx >= 0) {
            try {
                return Integer.parseInt(addr.substring(colonIdx + 1));
            } catch (NumberFormatException e) {
                return 18888;
            }
        }
        try {
            return Integer.parseInt(addr);
        } catch (NumberFormatException e) {
            return 18888;
        }
    }

    // ── Hook 事件名 / 动作类型解析（复刻 MewCodeModel） ──────────────

    /**
     * 用配置构建一套全新的 HookEngine（不触碰当前生效的 hookEngine）。
     *
     * <p>启动（{@link #initAgent()}）与配置热重载共用同一套转换逻辑：parseEventName /
     * parseActionType、HookConfig → HookEngine.Hook，并保留 command/message/url/method/headers/
     * body/timeout/reject/once/async/onError 等全部字段。空列表返回一个不含任何 hook 的引擎
     * （loadHooks 会清空内部状态），重载时用于清空旧 hooks。
     */
    private static HookEngine buildHookEngine(List<HookConfig> configs) {
        HookEngine engine = new HookEngine();
        if (configs != null && !configs.isEmpty()) {
            List<HookEngine.Hook> hooks = configs.stream().map(hc -> {
                HookEngine.EventName event = parseEventName(hc.getEvent());
                HookEngine.ActionType actionType = parseActionType(hc.getType());
                Duration timeout = hc.getTimeout() > 0
                        ? Duration.ofSeconds(hc.getTimeout()) : Duration.ZERO;
                var action = new HookEngine.Action(actionType, hc.getCommand(), hc.getMessage(),
                        hc.getUrl(), hc.getMethod(), hc.getHeaders(), hc.getBody(), timeout);
                return new HookEngine.Hook(hc.getId(), event, hc.getCondition(), action,
                        hc.isReject(), hc.isOnce(), hc.isAsync(), hc.getOnError());
            }).toList();
            engine.loadHooks(hooks);
        }
        return engine;
    }

    private static HookEngine.EventName parseEventName(String s) {
        if (s == null) return HookEngine.EventName.SESSION_START;
        return switch (s.toLowerCase()) {
            case "session_start" -> HookEngine.EventName.SESSION_START;
            case "session_end" -> HookEngine.EventName.SESSION_END;
            case "turn_start" -> HookEngine.EventName.TURN_START;
            case "turn_end" -> HookEngine.EventName.TURN_END;
            case "pre_send" -> HookEngine.EventName.PRE_SEND;
            case "post_receive" -> HookEngine.EventName.POST_RECEIVE;
            case "pre_tool_use" -> HookEngine.EventName.PRE_TOOL_USE;
            case "post_tool_use" -> HookEngine.EventName.POST_TOOL_USE;
            case "shutdown" -> HookEngine.EventName.SHUTDOWN;
            default -> HookEngine.EventName.SESSION_START;
        };
    }

    private static HookEngine.ActionType parseActionType(String s) {
        if (s == null) return HookEngine.ActionType.COMMAND;
        return switch (s.toLowerCase()) {
            case "command" -> HookEngine.ActionType.COMMAND;
            case "prompt" -> HookEngine.ActionType.PROMPT;
            case "http" -> HookEngine.ActionType.HTTP;
            case "agent" -> HookEngine.ActionType.AGENT;
            default -> HookEngine.ActionType.COMMAND;
        };
    }

    // ────────────────────────────────────────────────────────────────────
    // 终端 WS 辅助（spec C2）
    // ────────────────────────────────────────────────────────────────────

    /**
     * 终端读线程 / WS 回调里发帧：连接已断时静默丢弃，不能把泵线程带崩。
     *
     * <p>Jetty 的 RemoteEndpoint 不允许并发 send：ready 由 WS 线程发、output 由泵线程发，
     * 不加锁会触发"并发写"导致连接被关（实测就是 close 1011）。同一 WsContext 串行化即可。
     */
    private static void sendQuiet(WsContext ctx, String text) {
        synchronized (ctx) {
            try {
                ctx.send(text);
            } catch (Exception ignored) {
                // 客户端已断开
            }
        }
    }

    /**
     * 终端启动失败时给前端的可读原因：原生库静态初始化失败只有类名，必须补上类型，
     * 否则 UI 上只剩一句"连接断开"，看不出到底是 PTY 起来了没。
     */
    private static String describeTerminalError(Throwable error) {
        Throwable root = error;
        while (root.getCause() != null && root.getCause() != root) {
            root = root.getCause();
        }
        String message = root.getMessage();
        if (message == null || message.isBlank()) {
            message = error.getClass().getSimpleName();
        }
        if (root.getClass() == error.getClass()) {
            return message;
        }
        return message + " (" + error.getClass().getSimpleName() + " → "
                + root.getClass().getSimpleName() + ")";
    }

    /** 对"当前连接已打开终端"的行帧执行动作；没开就回一条可读错误。 */
    private void withAttached(WsContext ctx, Map<WsContext, String> attached,
                              java.util.function.Consumer<TerminalSession> action) {
        String sessionId = attached.get(ctx);
        if (sessionId == null) {
            sendQuiet(ctx, TerminalFrames.unavailable("尚未打开终端，先发 terminal_open"));
            return;
        }
        terminals.get(sessionId).ifPresentOrElse(action,
                () -> sendQuiet(ctx, TerminalFrames.unavailable("会话终端已回收")));
    }
}
