package com.mewcode.subagent;

import com.mewcode.agent.Agent;
import com.mewcode.agent.AgentEvent;
import com.mewcode.agent.AgentInteractionHandler;
import com.mewcode.agent.InteractionRelay;
import com.mewcode.config.ProviderConfig;
import com.mewcode.conversation.ConversationManager;
import com.mewcode.llm.LlmClient;
import com.mewcode.tool.Tool;
import com.mewcode.tool.ToolCategory;
import com.mewcode.tool.ToolRegistry;
import com.mewcode.tool.ToolResult;

import java.util.*;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * A tool that launches a sub-agent to handle a focused task. The sub-agent
 * runs in its own virtual thread with an isolated conversation and a filtered
 * tool registry (based on the chosen {@link SubAgentSpec}).
 *
 * <p>Implements {@link Tool} so it can be registered in a {@link ToolRegistry}
 * and invoked by the parent agent via the standard tool-call mechanism.
 */
public class AgentTool implements Tool {

    private volatile LlmClient client;
    private final ToolRegistry parentRegistry;
    private volatile String protocol;
    private volatile ProviderConfig providerConfig;

    /** Optional: resolves model aliases ("haiku", "sonnet", "opus") to LlmClient instances. */
    private Function<String, LlmClient> modelResolver;

    /** Optional: loaded agent definitions (builtins + user + project). */
    private Map<String, SubAgentSpec> agentSpecs;

    /** Optional: receives progress events while the sub-agent runs. */
    private Consumer<SubAgentProgress> progressListener;

    /** Optional: task manager for background agent execution. */
    private SubAgentTaskManager taskManager;

    /** Optional: parent conversation for fork support. */
    private ConversationManager parentConversation;

    /** Optional: worktree manager for isolation mode. */
    private com.mewcode.worktree.WorktreeManager worktreeManager;

    /** Optional: team manager for team_name registration. */
    private com.mewcode.teams.TeamManager teamManager;

    /** 标识当前 AgentTool 的生成上下文；fork 子 Agent 中会被设为 FORK_QUERY_SOURCE */
    private String querySource = "";

    /**
     * 关掉 fork 后，省略 subagent_type 不再 fork，而是回退到通用 agent。
     * 用「关闭」而不是「开启」语义，是为了让默认值就是默认行为（fork 可用），
     * 每个构造点不必都显式赋值。
     */
    private boolean forkDisabled = false;

    public void setForkDisabled(boolean forkDisabled) { this.forkDisabled = forkDisabled; }

    /**
     * 有效协调者模式。开启后 Agent 调用若省略 team_name 会默认补上团队名，
     * 走队友（teammate）路径而不是同步 general-purpose 子智能体，避免阻塞协调者。
     * 由各入口按「有效协调者」设置：{@code effectiveCoordinatorMode()}。
     */
    private volatile boolean coordinatorMode = false;

    public void setCoordinatorMode(boolean coordinatorMode) { this.coordinatorMode = coordinatorMode; }

    /**
     * 递归深度：当前 AgentTool 所属 Agent 的深度（根 Agent = 0，子智能体逐层 +1）。
     * 克隆给子智能体时递增；克隆后仍是独立实例，持有自己的深度。
     */
    private int agentDepth = 0;

    /** 允许的最大递归深度：0 禁止派生，1 允许一层子智能体（默认），2 允许两层，依此类推。 */
    private int maxSubagentDepth = 1;

    public void setMaxSubagentDepth(int maxSubagentDepth) {
        this.maxSubagentDepth = Math.max(0, Math.min(5, maxSubagentDepth));
    }

    public int getMaxSubagentDepth() { return maxSubagentDepth; }
    public int getAgentDepth() { return agentDepth; }

    /**
     * 为子智能体生成 AgentTool 克隆：深度 +1；若子智能体已达深度上限（不能继续派生），返回 null。
     * 调用方在过滤工具表时据此隐藏 Agent 工具。
     */
    public AgentTool cloneForChild(String childQuerySource) {
        if (agentDepth + 1 >= maxSubagentDepth) return null;
        AgentTool clone = cloneWithQuerySource(childQuerySource != null ? childQuerySource : querySource);
        clone.agentDepth = agentDepth + 1;
        return clone;
    }

    private static final String FORK_BOILERPLATE_TAG = "<fork_boilerplate>";

    private static final String FORK_BOILERPLATE = FORK_BOILERPLATE_TAG + """

            You are a forked worker process. You are NOT the main agent.
            Rules (non-negotiable):
            1. Do NOT fork again.
            2. Do NOT converse, ask questions, or request confirmation.
            3. Use tools directly: read files, search code, make changes.
            4. Stay strictly within your assigned task scope.
            5. Final report must be under 500 characters, starting with "Scope:".
            </fork_boilerplate>""";

    /** fork 子 Agent 的 querySource 标记值，用于运行时拦截嵌套 fork */
    private static final String FORK_QUERY_SOURCE = "agent:builtin:fork";

    /**
     * 父 Agent 的权限检查器。用来判断当前是否处于只读模式（界面「仅可查看」/
     * 计划模式），只读模式下派生的子 Agent 只能拿到 READ 类工具，避免绕过审批。
     */
    private com.mewcode.permission.PermissionChecker permissionChecker;

    public void setPermissionChecker(com.mewcode.permission.PermissionChecker permissionChecker) {
        this.permissionChecker = permissionChecker;
    }

    /**
     * 子 Agent 的审批 / 追问转发处理器（由父级界面注入）。为 null 时
     * {@link InteractionRelay} 按 fail-closed 处理：审批拒绝、追问空答案，
     * 绝不在无人审批时自动放行。
     */
    private volatile AgentInteractionHandler interactionHandler;
    private volatile InteractionRelay interactionRelay = new InteractionRelay(null);

    public void setInteractionHandler(AgentInteractionHandler interactionHandler) {
        this.interactionHandler = interactionHandler;
        this.interactionRelay = new InteractionRelay(interactionHandler);
    }

    public AgentInteractionHandler getInteractionHandler() {
        return interactionHandler;
    }

    /** fork 关闭时，省略 subagent_type 的回退目标 */
    private static final String GENERAL_PURPOSE_AGENT_TYPE = "general-purpose";

    /** 协调者模式下省略 team_name 且尚无任何团队时的默认团队名 */
    static final String DEFAULT_COORDINATOR_TEAM = "main";

    public AgentTool(LlmClient client, ToolRegistry parentRegistry, String protocol,
                     ProviderConfig providerConfig) {
        this.client = client;
        this.parentRegistry = parentRegistry;
        this.protocol = protocol;
        this.providerConfig = providerConfig;
    }

    /**
     * 热重载 provider：让后续创建的子 Agent / 团队直接使用新的 client、协议与配置。
     * 已启动的子 Agent 各自持有自己的引用，不受影响。
     */
    public void reconfigure(LlmClient client, String protocol, ProviderConfig providerConfig) {
        this.client = client;
        this.protocol = protocol;
        this.providerConfig = providerConfig;
    }

    public void setModelResolver(Function<String, LlmClient> modelResolver) {
        this.modelResolver = modelResolver;
    }

    public void setAgentSpecs(Map<String, SubAgentSpec> agentSpecs) {
        this.agentSpecs = agentSpecs;
    }

    public void setProgressListener(Consumer<SubAgentProgress> progressListener) {
        this.progressListener = progressListener;
    }

    public void setTaskManager(SubAgentTaskManager taskManager) {
        this.taskManager = taskManager;
    }

    public SubAgentTaskManager getTaskManager() {
        return taskManager;
    }

    public void setParentConversation(ConversationManager parentConversation) {
        this.parentConversation = parentConversation;
    }

    /** 测试/诊断用：当前 fork 上下文指向的父对话。 */
    ConversationManager getParentConversation() {
        return parentConversation;
    }

    public void setWorktreeManager(com.mewcode.worktree.WorktreeManager worktreeManager) {
        this.worktreeManager = worktreeManager;
    }

    public void setTeamManager(com.mewcode.teams.TeamManager teamManager) {
        this.teamManager = teamManager;
    }

    public String getQuerySource() { return querySource; }
    public void setQuerySource(String querySource) { this.querySource = querySource; }

    /**
     * 浅复制当前 AgentTool 并设置新的 querySource。
     * fork 用它来标记子 Agent 的 AgentTool，使嵌套 fork 在调用时被拦截。
     */
    public AgentTool cloneWithQuerySource(String qs) {
        AgentTool clone = new AgentTool(this.client, this.parentRegistry, this.protocol, this.providerConfig);
        clone.modelResolver = this.modelResolver;
        clone.agentSpecs = this.agentSpecs;
        clone.progressListener = this.progressListener;
        clone.taskManager = this.taskManager;
        clone.parentConversation = this.parentConversation;
        clone.worktreeManager = this.worktreeManager;
        clone.teamManager = this.teamManager;
        clone.forkDisabled = this.forkDisabled;
        clone.coordinatorMode = this.coordinatorMode;
        clone.querySource = qs;
        clone.agentDepth = this.agentDepth;
        clone.maxSubagentDepth = this.maxSubagentDepth;
        clone.permissionChecker = this.permissionChecker;
        // fork 子 Agent 的 AgentTool 必须继续把审批 / 追问转发到父级界面；
        // 每个 AgentTool 持有独立的 relay 以便各自统计未决请求。
        clone.interactionHandler = this.interactionHandler;
        clone.interactionRelay = new InteractionRelay(this.interactionHandler);
        return clone;
    }

    /** 父 Agent 是否处于只读模式（仅可查看 / 计划）；只读模式下子 Agent 只能用 READ 工具。 */
    private boolean parentReadOnly() {
        if (permissionChecker == null) return false;
        var mode = permissionChecker.getMode();
        return mode == com.mewcode.permission.PermissionMode.DEFAULT
                || mode == com.mewcode.permission.PermissionMode.PLAN;
    }

    // ---- Tool interface ----

    @Override
    public String name() {
        return "Agent";
    }

    @Override
    public String description() {
        var sb = new StringBuilder();
        sb.append("Launch a sub-agent to handle a complex task. Each agent runs independently ");
        sb.append("with its own context.\n\n");
        sb.append("Use this when a task benefits from focused, isolated work -- e.g., ");
        sb.append("researching a question, implementing a component, or reviewing code. ");
        sb.append("The sub-agent cannot see the current conversation.\n\n");
        sb.append("Available agent types:");

        if (agentSpecs != null && !agentSpecs.isEmpty()) {
            for (String name : AgentLoader.listNames(agentSpecs)) {
                SubAgentSpec spec = agentSpecs.get(name);
                sb.append("\n- ").append(name).append(": ").append(spec.description());
            }
        } else {
            sb.append("\n- general-purpose: Full tool access for multi-step tasks (default)");
            sb.append("\n- plan: Read-only tools for designing implementation plans");
            sb.append("\n- explore: Read-only search agent for locating code");
        }

        sb.append("\n\nWrite a detailed prompt explaining what the agent should do and why ");
        sb.append("-- it has no prior context.");
        return sb.toString();
    }

    @Override
    public ToolCategory category() {
        return ToolCategory.COMMAND;
    }

    @Override
    public Map<String, Object> schema() {
        List<String> agentTypes;
        if (agentSpecs != null && !agentSpecs.isEmpty()) {
            agentTypes = AgentLoader.listNames(agentSpecs);
        } else {
            agentTypes = List.of("general-purpose", "plan", "explore");
        }

        Map<String, Object> properties = new LinkedHashMap<>();
        properties.put("description", Map.of(
                "type", "string",
                "description", "A short (3-5 word) description of the task"
        ));
        properties.put("prompt", Map.of(
                "type", "string",
                "description", "The task for the agent to perform. Be detailed -- the agent has no context from this conversation."
        ));
        properties.put("subagent_type", Map.of(
                "type", "string",
                "enum", agentTypes,
                "description", "The type of agent to use. Defaults to general-purpose."
        ));
        properties.put("model", Map.of(
                "type", "string",
                "enum", List.of("sonnet", "opus", "haiku"),
                "description", "Override the model for this agent. Defaults to the parent's model."
        ));
        properties.put("run_in_background", Map.of(
                "type", "boolean",
                "description", "Set to true to run the agent in the background."
        ));
        properties.put("plan_mode_required", Map.of(
                "type", "boolean",
                "description",
                "Only meaningful together with team_name. When true, the teammate starts in plan mode: "
                        + "it can read and investigate but cannot modify anything until it submits a plan "
                        + "and you approve it via SendMessage with type='plan_approval_response'. Use it for "
                        + "risky or ambiguous tasks where a wrong direction would cost a lot of rework."));
        properties.put("isolation", Map.of(
                "type", "string",
                "enum", List.of("worktree"),
                "description", "Isolation mode. 'worktree' creates a temporary git worktree."
        ));
        properties.put("team_name", Map.of(
                "type", "string",
                "description", "REQUIRED when creating team members. Spawns the agent as a long-running "
                        + "teammate under this team (created via TeamCreate). Unlike regular sub-agents, team "
                        + "members run in their own terminal, persist after the lead returns, and communicate "
                        + "with each other via SendMessage. Without team_name the agent runs as a one-shot "
                        + "sub-agent that blocks and returns inline."
        ));

        Map<String, Object> inputSchema = new LinkedHashMap<>();
        inputSchema.put("type", "object");
        inputSchema.put("properties", properties);
        inputSchema.put("required", List.of("description", "prompt"));

        Map<String, Object> schema = new LinkedHashMap<>();
        schema.put("name", name());
        schema.put("description", description());
        schema.put("input_schema", inputSchema);
        return schema;
    }

    @Override
    public ToolResult execute(Map<String, Object> args) {
        String description = getStringArg(args, "description");
        String prompt = getStringArg(args, "prompt");
        if (description == null || description.isEmpty() || prompt == null || prompt.isEmpty()) {
            return ToolResult.error("Error: description and prompt are required");
        }
        if (agentDepth >= maxSubagentDepth) {
            return ToolResult.error("Error: subagent delegation depth limit reached (max_subagent_depth=%d)"
                    .formatted(maxSubagentDepth));
        }

        String subagentType = getStringArg(args, "subagent_type");
        String modelOverride = getStringArg(args, "model");
        String isolation = getStringArg(args, "isolation");
        boolean planModeRequired = args.get("plan_mode_required") instanceof Boolean pmr && pmr;
        String teamName = getStringArg(args, "team_name");

        // 协调者模式下省略 team_name 时默认补团队名：优先加入已有团队（最近创建），
        // 没有任何团队时用 DEFAULT_COORDINATOR_TEAM；避免退化为同步 general-purpose
        // 子智能体而阻塞协调者。显式传 team_name 时以显式值为准。
        if ((teamName == null || teamName.isEmpty()) && coordinatorMode && teamManager != null) {
            List<String> teams = teamManager.listTeams();
            teamName = (teams == null || teams.isEmpty())
                    ? DEFAULT_COORDINATOR_TEAM
                    : teams.get(teams.size() - 1);
        }

        // Team-member path: check BEFORE fork/subagent so team_name is never skipped.
        if (teamName != null && !teamName.isEmpty() && teamManager != null) {
            SubAgentSpec spec = (subagentType != null && !subagentType.isEmpty())
                    ? resolveSpec(subagentType) : resolveSpec("general-purpose");
            if (spec == null) spec = resolveSpec("general-purpose");
            return runAsTeammate(spec, teamName, description, prompt, modelOverride, isolation, planModeRequired);
        }

        // 省略 subagent_type 时的走向由配置决定：fork 开着就继承父对话，关着就当成
        // 没指定类型，回退到通用 agent。这里不报错，模型只是没填一个可选参数，
        // 为此中断一次调用不值得，回退到通用 agent 一样能把活干了。
        if ((subagentType == null || subagentType.isEmpty()) && forkDisabled) {
            subagentType = GENERAL_PURPOSE_AGENT_TYPE;
        }

        // Fork path: no subagent_type specified.
        if (subagentType == null || subagentType.isEmpty()) {
            return runFork(description, prompt, modelOverride);
        }

        // Resolve the spec
        SubAgentSpec spec = resolveSpec(subagentType);
        if (spec == null) {
            String available = (agentSpecs != null)
                    ? String.join(", ", AgentLoader.listNames(agentSpecs))
                    : "general-purpose, plan, explore";
            return ToolResult.error(
                    "Error: unknown agent type '%s'. Available: %s".formatted(subagentType, available));
        }

        boolean runInBackground = Boolean.TRUE.equals(args.get("run_in_background"));

        if (runInBackground) {
            return runAsync(spec, description, prompt, modelOverride);
        }
        return runSync(spec, description, prompt, modelOverride, isolation);
    }

    // ---- Internal ----

    private ToolResult runAsync(SubAgentSpec spec, String description, String prompt, String modelOverride) {
        if (taskManager == null) {
            return ToolResult.error("Background execution not available (no task manager configured)");
        }
        LlmClient subClient = selectClient(spec.model(), modelOverride);
        // 只读模式下后台 Agent 也先收窄到 READ 工具：后台任务没有审批 UI，不能让它带着完整工具池跑
        ToolRegistry sourceRegistry = parentReadOnly() ? ToolFilter.filterReadOnly(parentRegistry) : parentRegistry;
        String taskId = taskManager.spawnSubAgent(subClient, sourceRegistry, protocol, providerConfig, spec, prompt,
                permissionChecker, interactionRelay);
        return ToolResult.success(
                "Agent \"%s\" launched in background (task %s). You will be notified when it completes."
                        .formatted(description, taskId));
    }

    private ToolResult runFork(String description, String prompt, String modelOverride) {
        if (parentConversation == null) {
            return ToolResult.error("Error: fork requires parent conversation context");
        }
        if (taskManager == null) {
            return ToolResult.error("Error: fork requires task manager for background execution");
        }

        // 主检测：querySource 标记（压缩安全，对话历史被摘要后仍可检测）
        if (FORK_QUERY_SOURCE.equals(querySource)) {
            return ToolResult.error("Error: cannot fork from a forked agent. Use subagent_type to spawn a definition-based agent instead.");
        }

        // Check for nested fork
        for (var msg : parentConversation.getMessages()) {
            if (msg.getContent() != null && msg.getContent().contains(FORK_BOILERPLATE_TAG)) {
                return ToolResult.error("Error: cannot fork from a forked agent. Use subagent_type to spawn a definition-based agent instead.");
            }
        }

        // Build forked conversation: copy parent messages + append fork boilerplate + task
        ConversationManager forkedConv = buildForkedConversation(parentConversation, prompt);

        LlmClient subClient = selectClient(null, modelOverride);
        // fork 继承父 Agent 的完整工具池，确保子 Agent 拥有相同的工具能力；
        // AgentTool 实例的 querySource 被标记以拦截嵌套
        ToolRegistry forkedRegistry = ToolFilter.cloneForFork(parentRegistry);
        if (parentReadOnly()) forkedRegistry = ToolFilter.filterReadOnly(forkedRegistry);
        String taskId = taskManager.spawnForkAgent(
                subClient, forkedRegistry, protocol, providerConfig,
                FORK_BOILERPLATE + "\n\nYour task:\n" + prompt,
                permissionChecker, interactionRelay);

        return ToolResult.success(
                "Forked agent \"%s\" launched in background (task %s). Results will arrive via task-notification."
                        .formatted(description, taskId));
    }

    private static ConversationManager buildForkedConversation(ConversationManager parent, String task) {
        ConversationManager forked = new ConversationManager();
        for (var msg : parent.getMessages()) {
            if (msg.getToolUses() != null && !msg.getToolUses().isEmpty()
                    && (msg.getToolResults() == null || msg.getToolResults().isEmpty())) {
                // Assistant message with pending tool_use - patch with placeholder results
                forked.addAssistantFull(msg.getContent(), msg.getThinkingBlocks(), msg.getToolUses());
                var placeholders = msg.getToolUses().stream()
                        .map(tu -> new com.mewcode.conversation.ToolResultBlock(
                                tu.toolUseId(), "(tool execution interrupted by fork)", false))
                        .toList();
                forked.addToolResultsMessage(placeholders);
            } else if (msg.getToolUses() != null && !msg.getToolUses().isEmpty()) {
                forked.addAssistantFull(msg.getContent(), msg.getThinkingBlocks(), msg.getToolUses());
            } else if (msg.getToolResults() != null && !msg.getToolResults().isEmpty()) {
                forked.addToolResultsMessage(msg.getToolResults());
            } else if ("assistant".equals(msg.getRole())) {
                forked.addAssistantMessage(msg.getContent());
            } else {
                forked.addUserMessage(msg.getContent());
            }
        }
        forked.addUserMessage(FORK_BOILERPLATE + "\n\nYour task:\n" + task);
        return forked;
    }

    private ToolResult runSync(SubAgentSpec spec, String description, String prompt, String modelOverride, String isolation) {
        ToolRegistry subRegistry = ToolFilter.filterForAgent(parentRegistry, spec);
        if (parentReadOnly()) subRegistry = ToolFilter.filterReadOnly(subRegistry);
        LlmClient subClient = selectClient(spec.model(), modelOverride);

        Agent subAgent = new Agent(subClient, subRegistry, protocol, providerConfig);
        int maxTurns = spec.maxTurns() > 0 ? spec.maxTurns() : 200;
        subAgent.setMaxIterations(maxTurns);
        // 父级检查器下放给子 Agent：ACCEPT_EDITS 等模式下每条敏感操作都会以
        // PermissionRequestEvent 的形式回到父级界面审批，而不是没有检查器直接放行。
        // 父级为 null（纯无头且未配置检查器）时子 Agent 同样没有检查器。
        subAgent.setChecker(permissionChecker);

        // Worktree isolation via AgentWorktree API
        com.mewcode.worktree.AgentWorktree.Result wtResult = null;
        if ("worktree".equals(isolation) && worktreeManager != null) {
            byte[] rndBytes = new byte[4];
            new java.security.SecureRandom().nextBytes(rndBytes);
            String slug = "agent-a" + java.util.HexFormat.of().formatHex(rndBytes).substring(0, 7);
            try {
                wtResult = com.mewcode.worktree.AgentWorktree.create(
                        slug, worktreeManager.getProjectRoot(), worktreeManager.getSymlinkDirs());
                subAgent.setWorkDir(wtResult.worktreePath());
                // Inject worktree notice into prompt
                String notice = com.mewcode.worktree.AgentWorktree.buildNotice(
                        System.getProperty("user.dir"), wtResult.worktreePath());
                prompt = notice + "\n\n" + prompt;
            } catch (Exception e) {
                return ToolResult.error("Error creating agent worktree: " + e.getMessage());
            }
        }

        ConversationManager conv = new ConversationManager();
        if (spec.systemPromptOverride() != null && !spec.systemPromptOverride().isEmpty()) {
            conv.addSystemReminder(spec.systemPromptOverride());
        }
        conv.addUserMessage(prompt);

        long startNanos = System.nanoTime();
        var output = new StringBuilder();
        int toolCount = 0;

        BlockingQueue<AgentEvent> queue = subAgent.run(conv);

        // 1 秒轮询 + 空闲计时：等待用户审批 / 回答期间（relay.hasPending()）不超时，
        // 人做决定可能超过 60 秒；只有真正连续 60 秒无任何事件且无未决审批才判超时。
        final InteractionRelay relay = this.interactionRelay;
        final long idleTimeoutNanos = TimeUnit.SECONDS.toNanos(60);
        long idleSince = System.nanoTime();

        while (true) {
            AgentEvent event;
            try {
                event = queue.poll(1, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                subAgent.cancel();
                emitProgress(description, spec.name(), true, true, toolCount, elapsedSeconds(startNanos));
                return ToolResult.error("Agent interrupted");
            }

            if (event == null) {
                if (relay.hasPending()) {
                    // 审批 / 追问未决：重置空闲计时继续等，不把等待人工决策误判为卡死
                    idleSince = System.nanoTime();
                    continue;
                }
                if (System.nanoTime() - idleSince < idleTimeoutNanos) {
                    continue;
                }
                subAgent.cancel();
                emitProgress(description, spec.name(), true, true, toolCount, elapsedSeconds(startNanos));
                return ToolResult.error("Agent timed out waiting for events");
            }
            idleSince = System.nanoTime();

            switch (event) {
                case AgentEvent.PermissionRequestEvent pre -> relay.forward(pre);

                case AgentEvent.AskUserRequestEvent aur -> relay.forward(aur);

                case AgentEvent.StreamText st -> output.append(st.text());

                case AgentEvent.ToolResultEvent tre -> {
                    toolCount++;
                    emitProgress(description, spec.name(), tre.toolName(), tre.output(),
                            tre.isError(), false, toolCount, elapsedSeconds(startNanos));
                }

                case AgentEvent.ErrorEvent err -> {
                    // Agent 可能处于可重试错误（如限流）中，消费方已结束，取消以免留下孤儿线程
                    subAgent.cancel();
                    emitProgress(description, spec.name(), true, true, toolCount, elapsedSeconds(startNanos));
                    return ToolResult.error("Agent failed: " + err.message());
                }

                case AgentEvent.LoopComplete lc -> {
                    // Agent finished
                    // 正常收尾后 cancel 幂等：worker 已在退出，这里只确保底层流 / 工具收尾干净
                    subAgent.cancel();
                    double totalTime = elapsedSeconds(startNanos);
                    emitProgress(description, spec.name(), false, true, toolCount, totalTime);

                    String result = output.toString();
                    if (result.isEmpty()) {
                        result = "(agent produced no output)";
                    }

                    // Worktree cleanup via WorktreeChanges API (fail-closed)
                    String wtInfo = "";
                    if (wtResult != null) {
                        if (com.mewcode.worktree.WorktreeChanges.hasChanges(
                                wtResult.worktreePath(), wtResult.headCommit())) {
                            wtInfo = "\n\nWorktree kept at %s (branch %s) — has uncommitted changes or new commits."
                                    .formatted(wtResult.worktreePath(), wtResult.worktreeBranch());
                        } else {
                            com.mewcode.worktree.AgentWorktree.remove(
                                    wtResult.worktreePath(), wtResult.worktreeBranch(), wtResult.gitRoot());
                        }
                    }

                    long elapsedMs = Math.round(totalTime * 1000);
                    return ToolResult.success(
                            "Agent \"%s\" completed in %d.%03ds.\n\n%s%s".formatted(
                                    description, elapsedMs / 1000, elapsedMs % 1000, result, wtInfo));
                }

                default -> {
                    // ThinkingText, ThinkingComplete, ToolUseEvent, TurnComplete, UsageEvent, etc.
                    // -- consumed but not surfaced to the parent
                }
            }
        }
    }

    private SubAgentSpec resolveSpec(String name) {
        if (agentSpecs != null) {
            return agentSpecs.get(name);
        }
        return switch (name) {
            case "general-purpose" -> SubAgentSpec.GENERAL_PURPOSE;
            case "plan" -> SubAgentSpec.PLAN;
            case "explore" -> SubAgentSpec.EXPLORE;
            default -> null;
        };
    }

    private ToolResult runAsTeammate(SubAgentSpec spec, String teamName,
                                     String description, String prompt, String modelOverride,
                                     String isolation, boolean planModeRequired) {
        // 团队不存在就顺手建一个：coordinator 模式下 TeamCreate 不在白名单里，
        // 要求 Lead 先建团队再派人，它会卡在第一步。
        var team = teamManager.getTeam(teamName);
        if (team == null) {
            team = teamManager.createTeam(teamName, com.mewcode.teams.TeamManager.detectBackend(),
                    com.mewcode.teams.TeammateRunner.LEAD_NAME, description);
        }

        // Deduplicate member name
        String memberName = description.replaceAll("\\s+", "-").toLowerCase();
        if (memberName.length() > 30) memberName = memberName.substring(0, 30);
        int suffix = 2;
        String base = memberName;
        while (team.hasMember(memberName)) {
            memberName = base + "-" + suffix++;
        }

        ToolRegistry subRegistry = ToolFilter.filterForTeammate(parentRegistry, spec);
        // 只读模式下普通队友同样只保留 READ 工具；plan_mode_required 的队友带 PLAN
        // 检查器，需要保留写计划文件的能力，不在这里收窄。
        if (parentReadOnly() && !planModeRequired) {
            subRegistry = ToolFilter.filterReadOnly(subRegistry);
        }
        // Add coordination tools for teammates
        subRegistry.register(new com.mewcode.teams.TeamTools.SendMessageTool(teamManager, memberName));
        // 团队共享任务板工具：队友之间共享同一份任务列表（覆盖个人版同名工具）
        subRegistry.register(new com.mewcode.teams.TeamTaskTools.TaskCreateTool(teamManager, teamName, memberName));
        subRegistry.register(new com.mewcode.teams.TeamTaskTools.TaskGetTool(teamManager, teamName));
        subRegistry.register(new com.mewcode.teams.TeamTaskTools.TaskListTool(teamManager, teamName));
        subRegistry.register(new com.mewcode.teams.TeamTaskTools.TaskUpdateTool(teamManager, teamName));

        LlmClient subClient = selectClient(spec.model(), modelOverride);

        // Gather peer names for addendum
        var otherMembers = team.memberNames();

        // Build addendum
        String addendum = com.mewcode.teams.TeammateRunner.buildTeammateAddendum(
                teamName, memberName, otherMembers);

        // Optional worktree isolation
        String workdir = null;
        if ("worktree".equals(isolation) && worktreeManager != null) {
            try {
                byte[] rndBytes = new byte[4];
                new java.security.SecureRandom().nextBytes(rndBytes);
                String slug = "agent-a" + java.util.HexFormat.of().formatHex(rndBytes).substring(0, 7);
                var wtResult = com.mewcode.worktree.AgentWorktree.create(
                        slug, worktreeManager.getProjectRoot(), worktreeManager.getSymlinkDirs());
                workdir = wtResult.worktreePath();
                String notice = com.mewcode.worktree.AgentWorktree.buildNotice(
                        System.getProperty("user.dir"), wtResult.worktreePath());
                prompt = notice + "\n\n" + prompt;
            } catch (Exception e) {
                return ToolResult.error("Error creating teammate worktree: " + e.getMessage());
            }
        }

        // 补齐成员元信息，让 config.json 里带上 agent 类型、模型和 worktree 路径
        team.setMemberMeta(memberName, spec == null ? null : spec.name(), modelOverride, workdir);

        // Spawn teammate
        try {
            var spawnResult = com.mewcode.teams.SpawnDispatcher.spawnTeammate(
                    new com.mewcode.teams.SpawnDispatcher.SpawnConfig(
                            team, memberName, prompt, addendum,
                            subClient, subRegistry, protocol, providerConfig, workdir,
                            teammateChecker(planModeRequired), interactionRelay));

            return ToolResult.success(
                    "Teammate \"%s\" spawned in team \"%s\" (mode: %s). The teammate is now working on the assigned task."
                            .formatted(memberName, teamName, spawnResult.mode()));
        } catch (Exception e) {
            return ToolResult.error("Error spawning teammate: " + e.getMessage());
        }
    }

    /**
     * 标了 plan_mode_required 的队友以计划模式启动：只能读不能改，
     * 写出计划交 Lead 审批，通过后才切回正常权限。
     */
    private com.mewcode.permission.PermissionChecker teammateChecker(boolean planModeRequired) {
        if (planModeRequired) {
            var root = java.nio.file.Path.of(System.getProperty("user.dir"));
            return new com.mewcode.permission.PermissionChecker(
                    com.mewcode.permission.PermissionMode.PLAN, root);
        }
        // 普通队友沿用父级检查器：父级处于 ACCEPT_EDITS 等需要逐次审批的模式时，
        // 队友的敏感操作会以 PermissionRequestEvent 经 InteractionRelay 转发回父级界面，
        // 而不是像以前那样没有检查器、全部静默放行。父级为 DEFAULT/PLAN 时工具池已在
        // 上面收窄为 READ，不会借此绕过审批；父级为 BYPASS / PrintMode 时子 Agent 仍自动放行。
        return permissionChecker;
    }

    private LlmClient selectClient(String specModel, String overrideModel) {
        String model = (overrideModel != null && !overrideModel.isEmpty()) ? overrideModel : specModel;
        if (model == null || model.isEmpty() || "inherit".equals(model)) {
            return client;
        }
        if (modelResolver != null) {
            LlmClient resolved = modelResolver.apply(model);
            if (resolved != null) {
                return resolved;
            }
        }
        return client;
    }

    private void emitProgress(String description, String agentType,
                              boolean isError, boolean done, int toolCount, double totalTime) {
        emitProgress(description, agentType, null, null, isError, done, toolCount, totalTime);
    }

    private void emitProgress(String description, String agentType,
                              String toolName, String toolOutput,
                              boolean isError, boolean done, int toolCount, double totalTime) {
        if (progressListener != null) {
            progressListener.accept(new SubAgentProgress(
                    agentType, description, toolName, toolOutput,
                    isError, done, toolCount, totalTime));
        }
    }

    private static double elapsedSeconds(long startNanos) {
        return (System.nanoTime() - startNanos) / 1_000_000_000.0;
    }

    private static String getStringArg(Map<String, Object> args, String key) {
        Object v = args.get(key);
        return v instanceof String s ? s : null;
    }
}
