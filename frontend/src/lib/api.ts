import type {
  ApprovalsResponse,
  ChatImagePayload,
  Checkpoint,
  CheckpointPreview,
  Envelope,
  HealthzResponse,
  RewindResult,
  SearchHit,
  ForkSessionResult,
  SessionInfo,
  UsageReport,
  WorkspaceFileRead,
  WorkspaceFileWriteResult,
} from '../types/protocol';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type SettleResult = { ok: true } | { ok: false; reason: 'already_settled' | 'unknown' };

/** 会话元数据局部更新（PATCH /sessions/{id}）；省略的字段保持原值。 */
export interface SessionPatch {
  /** 新标题；空串（或全空白）清除重命名，回到首条消息派生的标题。 */
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface DeleteSessionResult {
  ok: true;
  deleted: true;
  /** 删除的是当前会话时，服务端新建的会话 id（旧会话已被替换）。 */
  currentSessionId?: string;
}

/** 审批/运行模式（Reasonix 风格）；`plan` 表示计划模式激活（/plan 进入）。 */
export type PermissionModeValue = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';

/** 推理等级：空串=默认（不发送 reasoning_effort），其余对应后端 low/medium/high。 */
export type ReasoningEffortValue = '' | 'low' | 'medium' | 'high';

/** 把任意输入归一化成合法推理等级；空/非法均返回 ''（默认）。 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffortValue {
  if (typeof value !== 'string') return '';
  const v = value.trim().toLowerCase();
  return v === 'low' || v === 'medium' || v === 'high' ? v : '';
}

/** 当前模型运行信息：`connected` / `model` 事件携带，Composer 模型选择器渲染用。 */
export interface ModelRuntimeInfo {
  model: string;
  provider: string;
  /** 当前服务已启用的模型列表（后端 models 字段）。 */
  models: string[];
  contextWindow?: number;
  /** 当前服务的推理等级；缺省/空串=跟随模型/供应商默认。 */
  reasoningEffort?: ReasoningEffortValue;
}

export interface SetModelResult {
  ok: true;
  model: string;
  provider: string;
  models: string[];
  reasoningEffort?: ReasoningEffortValue;
}

/** `POST /model/reasoning` 返回：ok+实际生效等级（''=默认）。 */
export interface SetReasoningEffortResult {
  ok: true;
  model?: string;
  provider?: string;
  models?: string[];
  reasoningEffort: ReasoningEffortValue;
}

export interface SetPermissionModeResult {
  ok: true;
  mode: PermissionModeValue;
  plan: boolean;
}

/** 子智能体/团队工具开关；桌面壳另外通过 bridge.setSubagentsEnabled 落盘。 */
export interface SetSubagentsResult {
  ok: true;
  enabled: boolean;
}

// ---------------------------------------------------------------------------
// 高级设置（智能体三开关 / MCP / Hooks / 沙箱 / 附件配额）
// 这些类型同时被 AdvancedSettings 面板与桌面桥（types/desktop.d.ts）复用；
// 字段与后端 GET /config/current、POST /agents 的 JSON 形状保持一致。
// ---------------------------------------------------------------------------

/** 单个 MCP 服务定义（stdio 用 command/args/env，HTTP 用 url/headers）。 */
export interface McpServerEntry {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

/** 单个 Hook 定义：event 为 session_start/session_end/pre_tool_use/post_tool_use（兼容任意事件名）。 */
export interface HookEntry {
  id?: string;
  event: string;
  condition?: string;
  type?: string;
  command?: string;
  message?: string;
  reject?: boolean;
  once?: boolean;
  async?: boolean;
  onError?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
}

/** 沙箱与自动审批开关；后四项为后端回报的实际生效能力（旧后端缺失）。 */
export interface SandboxSettings {
  enabled: boolean;
  autoAllow: boolean;
  networkEnabled: boolean;
  driver?: string | null;
  autoAllowEnforced?: boolean;
  filesystemRestricted?: boolean;
  networkRestricted?: boolean;
}

/** 附件配额（字节）；工作区 / 会话两级上限。 */
export interface AttachmentQuota {
  maxWorkspaceBytes: number;
  maxSessionBytes: number;
}

/** POST /agents 的局部更新请求；省略的字段保持原值。 */
export interface AgentSettingsPatch {
  subagentsEnabled?: boolean;
  coordinatorMode?: boolean;
  forkEnabled?: boolean;
  /** 子智能体递归深度上限 0..5（缺省 1；0 禁止派生）。 */
  maxSubagentDepth?: number;
}

/** 智能体三开关与递归深度的持久化（配置）值；深度在旧后端可能缺失，视为 1。 */
export interface AgentSettingsConfigured {
  subagentsEnabled: boolean;
  coordinatorMode: boolean;
  forkEnabled: boolean;
  maxSubagentDepth?: number;
}

/**
 * POST /agents 返回：顶层三值是「生效值」，configured 是写入配置文件后的原始值
 * （例如关闭子智能体时后端会把 coordinatorMode 存储值一并置 false）。
 */
export interface AgentSettingsResult {
  ok: boolean;
  subagentsEnabled: boolean;
  coordinatorMode: boolean;
  forkEnabled: boolean;
  maxSubagentDepth?: number;
  configured: AgentSettingsConfigured;
}

/**
 * GET /config/current 返回：当前运行配置。
 * 顶层 subagentsEnabled/coordinatorMode/forkEnabled 为生效值；configured 为配置原始值（可选）；
 * mcpServers/hooks/sandbox/attachments 在旧后端可能缺失，解析时回退到默认值。
 */
export interface CurrentConfig {
  provider?: string;
  model?: string;
  protocol?: string;
  models?: string[];
  contextWindow?: number;
  reasoningEffort?: string;
  permissionMode?: string;
  plan?: boolean;
  providerCount?: number;
  sessionId?: string;
  subagentsEnabled: boolean;
  coordinatorMode: boolean;
  forkEnabled: boolean;
  maxSubagentDepth?: number;
  configured?: AgentSettingsConfigured;
  mcpServers: McpServerEntry[];
  hooks: HookEntry[];
  sandbox: SandboxSettings;
  attachments: AttachmentQuota;
  /** 当前生效的 HTTP 代理（GET /config/current 的 proxy 字段）。 */
  proxy?: ProxyRuntime;
  /** 配置文件中 proxy 段的原始值（设置页回显用）。 */
  proxyConfigured?: ProxyConfigured;
  mcpErrors?: Record<string, string>;
}

/** 设置页保存的代理配置（YAML `proxy` 段）。 */
export interface ProxySettings {
  enabled?: boolean;
  host?: string;
  port?: number;
  noProxy?: string;
}

/** 当前生效的代理（resolve 后的结果）。 */
export interface ProxyRuntime {
  enabled: boolean;
  host: string;
  port: number;
  noProxy: string;
  source: string;
}

/** 配置文件中 proxy 的原始值；旧后端可能缺失整个字段。 */
export interface ProxyConfigured {
  configured: boolean;
  enabled: boolean | null;
  host: string;
  port: number | null;
  noProxy: string;
}

/** POST /backup/import 响应。 */
export interface BackupImportResult {
  ok: boolean;
  imported: number;
  skipped: number;
  settingsImported: boolean;
  replaced: boolean;
  settingsOnly: boolean;
  snapshot?: string;
}

/** 已安装插件（GET /plugins 的 plugins[] 元素）。 */
export interface PluginInfo {
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  skills: string[];
  commands: string[];
  agents: string[];
  /** 钩子数量（后端只给计数，不给详情）。 */
  hooks: number;
  mcpServers: string[];
  installedAt?: string;
  source?: string;
  /** 插件加载失败时的错误信息（仍会出现在列表里）。 */
  error?: string;
}

/**
 * 安装插件的可选参数：replace=true 覆盖同名插件；trusted=true 表示用户已确认
 * “插件可执行任意命令、启动任意进程（Hooks/MCP），仅安装可信来源”。后端要求显式
 * trusted=true，否则返回 400 trust_required。
 */
export interface PluginInstallOptions {
  replace?: boolean;
  trusted?: boolean;
}

/** POST /plugins/uninstall 响应；新旧后端分别可能返回 name 或 removed。 */
export interface PluginUninstallResult {
  ok: boolean;
  removed?: boolean;
  name?: string;
}

export type BotType = 'feishu' | 'lark' | 'wecom' | 'onebot' | 'generic';

/** 机器人渠道（GET /bots 的 channels[] 元素）；token/secret 不回传，只给是否已配置。 */
export interface BotChannel {
  name: string;
  type: BotType;
  enabled: boolean;
  project?: string;
  webhookConfigured: boolean;
  apiUrl?: string;
  tokenConfigured: boolean;
  secretConfigured: boolean;
  allowFrom: string[];
}

/** GET /bots 响应：总开关与渠道列表。 */
export interface BotsInfo {
  enabled: boolean;
  channels: BotChannel[];
}

/** POST /bots/test 响应。 */
export interface BotTestResult {
  ok: boolean;
  sent: boolean;
}

/** 历史回放：seq 是服务端当前最新序号，events 已按 seq 升序。 */
export interface HistoryResponse {
  sessionId: string;
  seq: number;
  events: Envelope[];
  /** 已结算审批：id → allow/deny，用于刷新后把旧卡置灰。 */
  settledPermissions?: Record<string, string>;
  /** 已结算追问：id → answered。 */
  settledQuestions?: Record<string, string>;
}

/** 附件上传结果（POST /attachments）。 */
export interface AttachmentUploadResult {
  id: string;
  media_type: string;
  size: number;
  name?: string;
}

/** 发送消息时引用的已上传附件（POST /messages 的 attachments[]）。 */
export interface AttachmentRefPayload {
  id: string;
  name?: string;
}

export interface ApiClient {
  healthz(): Promise<HealthzResponse>;
  listSessions(): Promise<SessionInfo[]>;
  createSession(): Promise<{ sessionId: string; seq: number }>;
  /** 重命名 / 置顶 / 归档；返回更新后的会话摘要。 */
  patchSession(sessionId: string, patch: SessionPatch): Promise<SessionInfo>;
  /** 删除会话；删当前会话时服务端会新建一个会话并返回 currentSessionId。 */
  deleteSession(sessionId: string): Promise<DeleteSessionResult>;
  /** @ 补全：按相对路径模糊搜索工作区文件（后端限制条数与扫描量）。 */
  listFiles(query: string, limit?: number): Promise<string[]>;
  activateSession(sessionId: string): Promise<{ sessionId: string; seq: number }>;
  /** 从某会话的指定用户消息处分叉出新会话；成功后服务端切到新会话。 */
  forkSession(sessionId: string, messageIndex: number, title?: string): Promise<ForkSessionResult>;
  listApprovals(): Promise<string[]>;
  sendMessage(
    content: string,
    images?: ChatImagePayload[],
    attachments?: AttachmentRefPayload[],
  ): Promise<void>;
  /** 运行中引导：消息不排队，当前步骤结束后注入并继续。 */
  sendGuide(content: string): Promise<void>;
  /** 上传图片附件（base64，不带 data: 前缀）；成功后发送消息引用其 id。 */
  uploadAttachment(payload: {
    media_type: string;
    data: string;
    name?: string;
  }): Promise<AttachmentUploadResult>;
  /** 编辑某条用户消息并重发：后端截断到该记录下标、恢复文件并重新执行。 */
  editMessage(sessionId: string, index: number, content: string): Promise<void>;
  /** 重新生成某条用户消息的回复（沿用原内容与图片）。 */
  regenerateMessage(sessionId: string, index: number): Promise<void>;
  /** 撤销上一次回滚（token 由 rewind 响应返回）。 */
  undoRewind(sessionId: string, token: string): Promise<void>;
  settleApproval(id: string, response: string, feedback?: string): Promise<SettleResult>;
  listMessages(): Promise<Envelope[]>;
  history(sessionId: string): Promise<HistoryResponse>;
  listCheckpoints(sessionId: string): Promise<Checkpoint[]>;
  previewCheckpoint(sessionId: string, id: number): Promise<CheckpointPreview>;
  rewindSession(sessionId: string, id: number, mode: string): Promise<RewindResult>;
  search(q: string, limit?: number): Promise<SearchHit[]>;
  usage(sessionId: string): Promise<UsageReport>;
  /** 切换当前模型；桌面壳走 bridge `setActiveModel`（避免重复持久化），浏览器走这里。 */
  setModel(model: string): Promise<SetModelResult>;
  /** 切换当前服务的推理等级（''=默认）；桌面壳走 bridge `setReasoningEffort` 持久化并热重载。 */
  setReasoningEffort(reasoningEffort: ReasoningEffortValue): Promise<SetReasoningEffortResult>;
  /** 切换审批/运行模式；选择普通模式会同时退出计划模式。 */
  setPermissionMode(mode: PermissionModeValue): Promise<SetPermissionModeResult>;
  /** 开关子智能体/团队工具（Agent、TeamCreate、TeamDelete、TaskStop、SendMessage）。 */
  setSubagents(enabled: boolean): Promise<SetSubagentsResult>;
  /** 读取当前完整运行配置（智能体三开关、MCP、Hooks、沙箱、附件配额）。 */
  getCurrentConfig(): Promise<CurrentConfig>;
  /** 更新智能体三开关（子智能体/协调者/Fork）；返回生效值与配置值。 */
  setAgentSettings(patch: AgentSettingsPatch): Promise<AgentSettingsResult>;
  /** 列出已安装插件（GET /plugins）。 */
  listPlugins(): Promise<PluginInfo[]>;
  /** 从本地目录或 zip 路径安装插件（POST /plugins/install，JSON {path, replace?, trusted?}）。 */
  installPluginFromPath(path: string, options?: PluginInstallOptions): Promise<PluginInfo>;
  /** 上传 zip 安装插件（POST /plugins/install?replace=&trusted=，application/zip 原始字节）。 */
  installPluginFromZip(file: Blob, options?: PluginInstallOptions): Promise<PluginInfo>;
  /** 启用/禁用插件（POST /plugins/toggle）。 */
  togglePlugin(name: string, enabled: boolean): Promise<PluginInfo>;
  /** 卸载插件（POST /plugins/uninstall）。 */
  uninstallPlugin(name: string): Promise<PluginUninstallResult>;
  /** 读取机器人总开关与渠道列表（GET /bots）。 */
  listBots(): Promise<BotsInfo>;
  /** 向指定机器人渠道发送测试消息（POST /bots/test）。 */
  testBot(name: string): Promise<BotTestResult>;
}

export function createApi(token: string, baseUrl = ''): ApiClient {
  const headers = (): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
  });

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(baseUrl + path, {
      ...init,
      headers: { ...headers(), ...(init.headers as Record<string, string> | undefined) },
    });
    if (!res.ok) {
      let body: unknown = undefined;
      try {
        body = await res.json();
      } catch {
        /* 非 JSON 错误体不抛解析错误 */
      }
      throw new ApiError(res.status, `HTTP ${res.status}`, body);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    healthz: () => request<HealthzResponse>('/healthz'),

    listSessions: () => request<SessionInfo[]>('/sessions'),

    createSession: () => request<{ sessionId: string; seq: number }>('/sessions', { method: 'POST' }),

    patchSession: (sessionId, patch) =>
      request<SessionInfo>(`/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }),

    deleteSession: (sessionId) =>
      request<DeleteSessionResult>(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }),

    listFiles: async (query, limit) => {
      const params = new URLSearchParams({ q: query });
      if (limit != null) params.set('limit', String(limit));
      const { files } = await request<{ files: string[] }>(`/files?${params.toString()}`);
      return Array.isArray(files) ? files.map(String) : [];
    },

    activateSession: (sessionId: string) =>
      request<{ sessionId: string; seq: number }>(`/sessions/${encodeURIComponent(sessionId)}/activate`, {
        method: 'POST',
      }),

    forkSession: (sessionId: string, messageIndex: number, title?: string) =>
      request<ForkSessionResult>(`/sessions/${encodeURIComponent(sessionId)}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(title ? { messageIndex, title } : { messageIndex }),
      }),

    listApprovals: async () => {
      const { pending } = await request<ApprovalsResponse>('/approvals');
      return pending;
    },

    sendMessage: async (
      content: string,
      images?: ChatImagePayload[],
      attachments?: AttachmentRefPayload[],
    ) => {
      // 走当前会话的 POST /messages；images/attachments 仅在非空时携带
      // （纯文本请求体保持 { content } 不变）。
      const payload: {
        content: string;
        images?: ChatImagePayload[];
        attachments?: AttachmentRefPayload[];
      } = { content };
      if (images && images.length > 0) payload.images = images;
      if (attachments && attachments.length > 0) payload.attachments = attachments;
      await request<unknown>('/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    },

    // 运行中引导（Guide）：不排队、不进待发送，当前步骤结束后由 Agent 注入并继续。
    sendGuide: async (content: string) => {
      await request<unknown>('/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, guide: true }),
      });
    },

    uploadAttachment: (payload) => {
      const body: { media_type: string; data: string; name?: string } = {
        media_type: payload.media_type,
        data: payload.data,
      };
      if (typeof payload.name === 'string' && payload.name.trim().length > 0) {
        body.name = payload.name;
      }
      return request<AttachmentUploadResult>('/attachments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    },

    editMessage: async (sessionId: string, index: number, content: string) => {
      await request<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(String(index))}/edit`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content }),
        },
      );
    },

    regenerateMessage: async (sessionId: string, index: number) => {
      await request<unknown>(
        `/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(String(index))}/regenerate`,
        { method: 'POST' },
      );
    },

    undoRewind: async (sessionId: string, token: string) => {
      await request<unknown>(`/sessions/${encodeURIComponent(sessionId)}/rewind/undo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
    },

    settleApproval: async (id: string, response: string, feedback?: string) => {
      try {
        await request<unknown>(`/approvals/${encodeURIComponent(id)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(feedback ? { response, feedback } : { response }),
        });
        return { ok: true } as const;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          return { ok: false, reason: 'already_settled' } as const;
        }
        throw e;
      }
    },

    listMessages: () => request<Envelope[]>('/messages'),

    history: (sessionId: string) =>
      request<HistoryResponse>(`/sessions/${encodeURIComponent(sessionId)}/messages`),

    listCheckpoints: async (sessionId: string) => {
      const { checkpoints } = await request<{ checkpoints: Checkpoint[] }>(
        `/sessions/${encodeURIComponent(sessionId)}/checkpoints`,
      );
      return checkpoints;
    },

    previewCheckpoint: (sessionId: string, id: number) =>
      request<CheckpointPreview>(
        `/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(String(id))}/preview`,
      ),

    rewindSession: (sessionId: string, id: number, mode: string) =>
      request<RewindResult>(`/sessions/${encodeURIComponent(sessionId)}/rewind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, mode }),
      }),

    search: async (q: string, limit?: number) => {
      const params = new URLSearchParams({ q });
      if (limit != null) params.set('limit', String(limit));
      const { results } = await request<{ results: SearchHit[] }>(`/search?${params.toString()}`);
      return results;
    },

    usage: (sessionId: string) =>
      request<UsageReport>(`/sessions/${encodeURIComponent(sessionId)}/usage`),

    setModel: (model: string) =>
      request<SetModelResult>('/model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      }),

    setReasoningEffort: (reasoningEffort: ReasoningEffortValue) =>
      request<SetReasoningEffortResult>('/model/reasoning', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reasoningEffort }),
      }),

    setPermissionMode: (mode: PermissionModeValue) =>
      request<SetPermissionModeResult>('/permission/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      }),

    setSubagents: (enabled: boolean) =>
      request<SetSubagentsResult>('/subagents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      }),

    getCurrentConfig: async () => parseCurrentConfig(await request<unknown>('/config/current')),

    setAgentSettings: async (patch: AgentSettingsPatch) =>
      parseAgentSettingsResult(
        await request<unknown>('/agents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }),
      ),

    listPlugins: () =>
      apiAction('读取插件列表失败', async () => parsePluginList(await request<unknown>('/plugins'))),

    installPluginFromPath: (path: string, options: PluginInstallOptions = {}) =>
      apiAction('安装插件失败', async () =>
        parsePluginResponse(
          await request<unknown>(
            `/plugins/install${pluginInstallQuery(options.replace, options.trusted)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(buildPluginPathPayload(path, options.replace, options.trusted)),
            },
          ),
        ),
      ),

    installPluginFromZip: (file: Blob, options: PluginInstallOptions = {}) =>
      apiAction('安装插件失败', async () =>
        parsePluginResponse(
          await request<unknown>(
            `/plugins/install${pluginInstallQuery(options.replace, options.trusted)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/zip' },
              body: file,
            },
          ),
        ),
      ),

    togglePlugin: (name: string, enabled: boolean) =>
      apiAction('切换插件状态失败', async () =>
        parsePluginResponse(
          await request<unknown>('/plugins/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, enabled }),
          }),
        ),
      ),

    uninstallPlugin: (name: string) =>
      apiAction('卸载插件失败', async () =>
        parsePluginUninstallResult(
          await request<unknown>('/plugins/uninstall', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
          }),
        ),
      ),

    listBots: () => apiAction('读取机器人配置失败', async () => parseBotsInfo(await request<unknown>('/bots'))),

    testBot: (name: string) =>
      apiAction('发送测试消息失败', async () =>
        parseBotTestResult(
          await request<unknown>('/bots/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
          }),
        ),
      ),
  };
}

// ---------------------------------------------------------------------------
// 通用文件预览/编辑（/files/read、/files/write）
// 这几个函数不绑定 createApi 实例：FileViewer 等独立组件直接按 localStorage 的
// 访问令牌调用（与 App 的 readToken 保持同一来源）。
// ---------------------------------------------------------------------------

function storedToken(): string {
  try {
    return window.localStorage.getItem('mewcode.token') ?? '';
  } catch {
    return '';
  }
}

async function standaloneRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = storedToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      /* 非 JSON 错误体不抛解析错误 */
    }
    throw new ApiError(res.status, `HTTP ${res.status}`, body);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** 读取工作区内文件（文本内容 / 图片 dataUrl / 二进制元数据）。 */
export async function readWorkspaceFile(path: string): Promise<WorkspaceFileRead> {
  const params = new URLSearchParams({ path });
  return standaloneRequest<WorkspaceFileRead>(`/files/read?${params.toString()}`);
}

/** 读取会话附件（文本或图片）；响应带原始文件名与 attachmentId。 */
export async function readAttachmentFile(id: string): Promise<WorkspaceFileRead> {
  const params = new URLSearchParams({ attachment: id });
  return standaloneRequest<WorkspaceFileRead>(`/files/read?${params.toString()}`);
}

/** 保存工作区文本文件；传 baseHash 时服务端做冲突检测（409 hash_mismatch）。 */
export async function writeWorkspaceFile(
  path: string,
  content: string,
  baseHash?: string,
): Promise<WorkspaceFileWriteResult> {
  const payload: { path: string; content: string; baseHash?: string } = { path, content };
  if (typeof baseHash === 'string' && baseHash.length > 0) payload.baseHash = baseHash;
  return standaloneRequest<WorkspaceFileWriteResult>('/files/write', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

// ---------------------------------------------------------------------------
// 高级设置：GET /config/current、POST /agents（独立函数版）
// 与 readWorkspaceFile 一样按 localStorage 的访问令牌直连后端；
// AdvancedSettings 面板与独立组件可直接调用，不依赖 createApi 实例。
// ---------------------------------------------------------------------------

const DEFAULT_SANDBOX_SETTINGS: SandboxSettings = {
  enabled: false,
  autoAllow: true,
  networkEnabled: false,
  driver: null,
  autoAllowEnforced: false,
  filesystemRestricted: false,
  networkRestricted: false,
};

const DEFAULT_ATTACHMENT_QUOTA: AttachmentQuota = {
  maxWorkspaceBytes: 500 * 1024 * 1024,
  maxSessionBytes: 200 * 1024 * 1024,
};

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  const text = asString(value);
  return text !== undefined && text.trim() !== '' ? text : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function positiveNumber(value: unknown, fallback: number): number {
  const parsed = asFiniteNumber(value);
  return parsed !== undefined && parsed > 0 ? parsed : fallback;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

/** 归一化字符串字典（headers/env/mcpErrors）；值为数字/布尔时转字符串，其余丢弃。 */
function asStringRecord(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') out[key] = item;
    else if (typeof item === 'number' || typeof item === 'boolean') out[key] = String(item);
  }
  return out;
}

/**
 * 从后端错误体提取可读文案：优先 error（错误码）与 message（中文说明）组合，
 * 只有其一时直接用；都没有返回 undefined。供独立请求函数拼清晰错误。
 */
function backendErrorDetail(body: unknown): string | undefined {
  const record = asRecord(body);
  if (!record) return undefined;
  const code = nonEmptyString(record.error);
  const message = nonEmptyString(record.message);
  if (code && message && code !== message) return `${message}（${code}）`;
  return message ?? code;
}

function parseMcpServers(value: unknown): McpServerEntry[] {
  if (!Array.isArray(value)) return [];
  const out: McpServerEntry[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const name = nonEmptyString(record.name);
    if (!name) continue;
    const entry: McpServerEntry = { name };
    const command = asString(record.command);
    if (command !== undefined && command.trim() !== '') entry.command = command;
    const args = asStringArray(record.args);
    if (args) entry.args = args;
    const url = asString(record.url);
    if (url !== undefined && url.trim() !== '') entry.url = url;
    const headers = asStringRecord(record.headers);
    if (headers) entry.headers = headers;
    const env = asStringRecord(record.env);
    if (env) entry.env = env;
    out.push(entry);
  }
  return out;
}

function parseHooks(value: unknown): HookEntry[] {
  if (!Array.isArray(value)) return [];
  const out: HookEntry[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const event = nonEmptyString(record.event);
    if (!event) continue;
    const hook: HookEntry = { event };
    const id = nonEmptyString(record.id);
    if (id) hook.id = id;
    const condition = asString(record.condition);
    if (condition !== undefined && condition !== '') hook.condition = condition;
    const type = nonEmptyString(record.type);
    if (type) hook.type = type;
    const command = asString(record.command);
    if (command !== undefined && command !== '') hook.command = command;
    const message = asString(record.message);
    if (message !== undefined && message !== '') hook.message = message;
    if (typeof record.reject === 'boolean') hook.reject = record.reject;
    if (typeof record.once === 'boolean') hook.once = record.once;
    if (typeof record.async === 'boolean') hook.async = record.async;
    const onError = nonEmptyString(record.onError);
    if (onError) hook.onError = onError;
    const url = asString(record.url);
    if (url !== undefined && url !== '') hook.url = url;
    const method = nonEmptyString(record.method);
    if (method) hook.method = method;
    const headers = asStringRecord(record.headers);
    if (headers) hook.headers = headers;
    const body = asString(record.body);
    if (body !== undefined && body !== '') hook.body = body;
    const timeout = asFiniteNumber(record.timeout);
    if (timeout !== undefined) hook.timeout = timeout;
    out.push(hook);
  }
  return out;
}

function parseSandbox(value: unknown): SandboxSettings {
  const record = asRecord(value);
  return {
    enabled: asBoolean(record?.enabled, DEFAULT_SANDBOX_SETTINGS.enabled),
    autoAllow: asBoolean(record?.autoAllow, DEFAULT_SANDBOX_SETTINGS.autoAllow),
    networkEnabled: asBoolean(record?.networkEnabled, DEFAULT_SANDBOX_SETTINGS.networkEnabled),
    driver: typeof record?.driver === 'string' ? record.driver : null,
    autoAllowEnforced: asBoolean(record?.autoAllowEnforced, false),
    filesystemRestricted: asBoolean(record?.filesystemRestricted, false),
    networkRestricted: asBoolean(record?.networkRestricted, false),
  };
}

function parseAttachments(value: unknown): AttachmentQuota {
  const record = asRecord(value);
  return {
    maxWorkspaceBytes: positiveNumber(record?.maxWorkspaceBytes, DEFAULT_ATTACHMENT_QUOTA.maxWorkspaceBytes),
    maxSessionBytes: positiveNumber(record?.maxSessionBytes, DEFAULT_ATTACHMENT_QUOTA.maxSessionBytes),
  };
}

/** 解析递归深度：仅接受 0..5 的整数，其它值回退（缺省 1）。 */
function parseDepth(value: unknown, fallback = 1): number {
  const raw = asFiniteNumber(value);
  if (raw === undefined || !Number.isInteger(raw)) return fallback;
  return Math.max(0, Math.min(5, raw));
}

function parseConfigured(
  value: unknown,
  effective: AgentSettingsConfigured,
): AgentSettingsConfigured | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  return {
    subagentsEnabled: asBoolean(record.subagentsEnabled, effective.subagentsEnabled),
    coordinatorMode: asBoolean(record.coordinatorMode, effective.coordinatorMode),
    forkEnabled: asBoolean(record.forkEnabled, effective.forkEnabled),
    maxSubagentDepth: parseDepth(record.maxSubagentDepth, effective.maxSubagentDepth ?? 1),
  };
}

const CURRENT_CONFIG_KEYS = [
  'provider',
  'model',
  'protocol',
  'models',
  'contextWindow',
  'reasoningEffort',
  'permissionMode',
  'plan',
  'providerCount',
  'sessionId',
  'subagentsEnabled',
  'coordinatorMode',
  'forkEnabled',
  'maxSubagentDepth',
  'configured',
  'effective',
  'mcpServers',
  'hooks',
  'sandbox',
  'attachments',
] as const;

/**
 * 解析 GET /config/current 响应。容忍旧后端缺失的新字段，但响应完全无法识别时抛清晰错误
 * （面板据此展示「加载失败 + 重试」而不是静默展示空配置）。
 */
function parseCurrentConfig(raw: unknown): CurrentConfig {
  let record = asRecord(raw);
  if (!record) throw new Error('获取当前配置失败：后端返回了无法解析的数据');
  // 兼容个别代理/中间层用 { config: {...} } 包装响应的形状。
  const wrapped = asRecord(record.config);
  if (wrapped && !CURRENT_CONFIG_KEYS.some((key) => key in record!)) record = wrapped;
  if (record.ok === false) {
    throw new Error(`获取当前配置失败：${backendErrorDetail(record) ?? '后端拒绝返回当前配置'}`);
  }
  if (!CURRENT_CONFIG_KEYS.some((key) => key in record)) {
    throw new Error('获取当前配置失败：配置响应缺少必要字段');
  }

  const nestedEffective = asRecord(record.effective);
  const configuredRecord = asRecord(record.configured) ?? asRecord(nestedEffective?.configured);
  const configuredEffective: AgentSettingsConfigured = {
    subagentsEnabled: asBoolean(configuredRecord?.subagentsEnabled, true),
    coordinatorMode: asBoolean(configuredRecord?.coordinatorMode, false),
    forkEnabled: asBoolean(configuredRecord?.forkEnabled, true),
    maxSubagentDepth: parseDepth(configuredRecord?.maxSubagentDepth, 1),
  };
  const effective: AgentSettingsConfigured = {
    subagentsEnabled: asBoolean(
      nestedEffective?.subagentsEnabled,
      asBoolean(record.subagentsEnabled, configuredEffective.subagentsEnabled),
    ),
    coordinatorMode: asBoolean(
      nestedEffective?.coordinatorMode,
      asBoolean(record.coordinatorMode, configuredEffective.coordinatorMode),
    ),
    forkEnabled: asBoolean(
      nestedEffective?.forkEnabled,
      asBoolean(record.forkEnabled, configuredEffective.forkEnabled),
    ),
    maxSubagentDepth: parseDepth(
      nestedEffective?.maxSubagentDepth ?? record.maxSubagentDepth,
      configuredEffective.maxSubagentDepth ?? 1,
    ),
  };

  const config: CurrentConfig = {
    subagentsEnabled: effective.subagentsEnabled,
    coordinatorMode: effective.coordinatorMode,
    forkEnabled: effective.forkEnabled,
    maxSubagentDepth: effective.maxSubagentDepth ?? 1,
    mcpServers: parseMcpServers(record.mcpServers),
    hooks: parseHooks(record.hooks),
    sandbox: parseSandbox(record.sandbox),
    attachments: parseAttachments(record.attachments),
  };
  const configured = parseConfigured(record.configured, effective);
  if (configured) config.configured = configured;

  const provider = asString(record.provider);
  if (provider !== undefined) config.provider = provider;
  const model = asString(record.model);
  if (model !== undefined) config.model = model;
  const protocol = asString(record.protocol);
  if (protocol !== undefined) config.protocol = protocol;
  const models = asStringArray(record.models);
  if (models) config.models = models;
  const contextWindow = asFiniteNumber(record.contextWindow);
  if (contextWindow !== undefined) config.contextWindow = contextWindow;
  const reasoningEffort = asString(record.reasoningEffort);
  if (reasoningEffort !== undefined) config.reasoningEffort = reasoningEffort;
  const permissionMode = asString(record.permissionMode);
  if (permissionMode !== undefined) config.permissionMode = permissionMode;
  if (typeof record.plan === 'boolean') config.plan = record.plan;
  const providerCount = asFiniteNumber(record.providerCount);
  if (providerCount !== undefined) config.providerCount = providerCount;
  const sessionId = asString(record.sessionId);
  if (sessionId !== undefined) config.sessionId = sessionId;
  const mcpErrors = asStringRecord(record.mcpErrors);
  if (mcpErrors && Object.keys(mcpErrors).length > 0) config.mcpErrors = mcpErrors;
  const proxy = asRecord(record.proxy);
  if (proxy) {
    config.proxy = {
      enabled: asBoolean(proxy.enabled, false),
      host: asString(proxy.host) ?? '',
      port: asFiniteNumber(proxy.port) ?? 0,
      noProxy: asString(proxy.noProxy) ?? '',
      source: asString(proxy.source) ?? 'none',
    };
  }
  const proxyConfigured = asRecord(record.proxyConfigured);
  if (proxyConfigured) {
    const rawEnabled = proxyConfigured.enabled;
    config.proxyConfigured = {
      configured: asBoolean(proxyConfigured.configured, false),
      enabled: typeof rawEnabled === 'boolean' ? rawEnabled : null,
      host: asString(proxyConfigured.host) ?? '',
      port: asFiniteNumber(proxyConfigured.port) ?? null,
      noProxy: asString(proxyConfigured.noProxy) ?? '',
    };
  }
  return config;
}

/** 解析 POST /agents 响应；顶层三值为生效值，configured 缺省回退到生效值。 */
function parseAgentSettingsResult(raw: unknown): AgentSettingsResult {
  const record = asRecord(raw);
  if (!record) throw new Error('智能体设置响应无法解析：后端返回了无法解析的数据');
  if (record.ok === false) {
    throw new Error(backendErrorDetail(record) ?? '智能体设置未生效');
  }
  const nestedEffective = asRecord(record.effective);
  const configuredRecord = asRecord(record.configured) ?? asRecord(nestedEffective?.configured);
  const effective: AgentSettingsConfigured = {
    subagentsEnabled: asBoolean(
      nestedEffective?.subagentsEnabled,
      asBoolean(record.subagentsEnabled, asBoolean(configuredRecord?.subagentsEnabled, true)),
    ),
    coordinatorMode: asBoolean(
      nestedEffective?.coordinatorMode,
      asBoolean(record.coordinatorMode, asBoolean(configuredRecord?.coordinatorMode, false)),
    ),
    forkEnabled: asBoolean(
      nestedEffective?.forkEnabled,
      asBoolean(record.forkEnabled, asBoolean(configuredRecord?.forkEnabled, true)),
    ),
    maxSubagentDepth: parseDepth(
      nestedEffective?.maxSubagentDepth ?? record.maxSubagentDepth,
      parseDepth(configuredRecord?.maxSubagentDepth, 1),
    ),
  };
  const depth = effective.maxSubagentDepth ?? 1;
  return {
    ok: true,
    subagentsEnabled: effective.subagentsEnabled,
    coordinatorMode: effective.coordinatorMode,
    forkEnabled: effective.forkEnabled,
    maxSubagentDepth: depth,
    configured: {
      subagentsEnabled: asBoolean(configuredRecord?.subagentsEnabled, effective.subagentsEnabled),
      coordinatorMode: asBoolean(configuredRecord?.coordinatorMode, effective.coordinatorMode),
      forkEnabled: asBoolean(configuredRecord?.forkEnabled, effective.forkEnabled),
      maxSubagentDepth: parseDepth(configuredRecord?.maxSubagentDepth, depth),
    },
  };
}

/** 读取当前完整运行配置；失败抛带后端错误细节的 ApiError 或可读 Error。 */
export async function getCurrentConfig(): Promise<CurrentConfig> {
  let raw: unknown;
  try {
    raw = await standaloneRequest<unknown>('/config/current');
  } catch (error) {
    if (error instanceof ApiError) {
      const detail = backendErrorDetail(error.body) ?? error.message;
      throw new ApiError(error.status, `获取当前配置失败：${detail}`, error.body);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`获取当前配置失败：${detail}`);
  }
  return parseCurrentConfig(raw);
}

/**
 * 更新智能体三开关（POST /agents）。非 2xx 抛带后端 error 的 ApiError；
 * 成功返回生效三值与配置原始三值（configured）。
 */
export async function setAgentSettings(patch: AgentSettingsPatch): Promise<AgentSettingsResult> {
  let raw: unknown;
  try {
    raw = await standaloneRequest<unknown>('/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  } catch (error) {
    if (error instanceof ApiError) {
      const detail = backendErrorDetail(error.body) ?? error.message;
      throw new ApiError(error.status, detail, error.body);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(detail);
  }
  return parseAgentSettingsResult(raw);
}

// ---------------------------------------------------------------------------
// 备份导出/导入（GET /backup/export、POST /backup/import）
// ---------------------------------------------------------------------------

function authHeaders(): Record<string, string> {
  const token = storedToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * 备份密码非空时附加 X-Backup-Password 请求头，空密码/未提供则不发送。
 * 密码长度是否合法（≥ 8 位）由后端校验（非法时返回 400 invalid_request）。
 * 注意：密码不做 trim，按用户输入原样发送。
 */
function backupPasswordHeaders(password: string | undefined): Record<string, string> {
  return password ? { 'X-Backup-Password': password } : {};
}

/**
 * 导出备份 zip；settingsOnly=true 仅包含设置（config.yaml）。
 * password 非空时携带 X-Backup-Password 请求头，后端改为返回加密容器
 * （mewcode-backup-<time>-encrypted.mewbackup，application/octet-stream）。
 */
export async function exportBackup(
  settingsOnly = false,
  password?: string,
): Promise<{ blob: Blob; filename: string }> {
  const url = `/backup/export?settingsOnly=${settingsOnly ? 'true' : 'false'}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { ...authHeaders(), ...backupPasswordHeaders(password) } });
  } catch (error) {
    throw new Error(`导出备份失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok) {
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      /* 非 JSON 错误体 */
    }
    const detail = backendErrorDetail(body) ?? `HTTP ${res.status}`;
    throw new ApiError(res.status, `导出备份失败：${detail}`, body);
  }
  const blob = await res.blob();
  let filename = settingsOnly ? 'mewcode-settings-backup.zip' : 'mewcode-backup.zip';
  const contentDisposition = res.headers.get('content-disposition') ?? '';
  const match = /filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i.exec(contentDisposition);
  if (match?.[1]) {
    try {
      filename = decodeURIComponent(match[1]);
    } catch {
      filename = match[1];
    }
  }
  return { blob, filename };
}

/**
 * 导入备份（普通 zip 或 .mewbackup 加密容器）；mode=replace 清空后替换，merge 只补缺失文件。
 * password 非空时携带 X-Backup-Password 请求头；导入加密备份必须提供正确密码。
 */
export async function importBackup(
  body: Blob,
  options: { mode?: 'replace' | 'merge'; settingsOnly?: boolean; password?: string } = {},
): Promise<BackupImportResult> {
  const params = new URLSearchParams();
  params.set('mode', options.mode === 'merge' ? 'merge' : 'replace');
  if (options.settingsOnly) params.set('settingsOnly', 'true');
  let res: Response;
  try {
    res = await fetch(`/backup/import?${params.toString()}`, {
      method: 'POST',
      headers: {
        ...authHeaders(),
        ...backupPasswordHeaders(options.password),
        'Content-Type': 'application/zip',
      },
      body,
    });
  } catch (error) {
    throw new Error(`导入备份失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let raw: unknown = undefined;
  try {
    raw = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    const detail = backendErrorDetail(raw) ?? `HTTP ${res.status}`;
    throw new ApiError(res.status, `导入备份失败：${detail}`, raw);
  }
  const record = asRecord(raw);
  if (!record || record.ok === false) {
    throw new Error(backendErrorDetail(raw) ?? '导入备份失败：后端返回了无法解析的结果');
  }
  return {
    ok: true,
    imported: asFiniteNumber(record.imported) ?? 0,
    skipped: asFiniteNumber(record.skipped) ?? 0,
    settingsImported: record.settingsImported === true,
    replaced: record.replaced === true,
    settingsOnly: record.settingsOnly === true,
    snapshot: asString(record.snapshot),
  };
}

// ---------------------------------------------------------------------------
// 插件（GET /plugins、POST /plugins/install|toggle|uninstall）
// 与备份/高级设置一致按 localStorage 的访问令牌直连后端；错误尽量提取
// 后端 {error, message} 的中文 message，以便设置页直接展示。
// ---------------------------------------------------------------------------

/** 将 ApiError/网络错误包装成带动作前缀的可读错误；ApiError 保留 status 与 body。 */
async function apiAction<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError) {
      const detail = backendErrorDetail(error.body) ?? error.message;
      throw new ApiError(error.status, `${action}：${detail}`, error.body);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${action}：${detail}`);
  }
}

function pluginInstallQuery(
  replace: boolean | undefined,
  trusted: boolean | undefined = undefined,
): string {
  const params = new URLSearchParams();
  if (replace === true) params.set('replace', '1');
  if (trusted === true) params.set('trusted', 'true');
  const query = params.toString();
  return query ? `?${query}` : '';
}

function buildPluginPathPayload(
  path: string,
  replace: boolean | undefined,
  trusted: boolean | undefined = undefined,
): { path: string; replace?: boolean; trusted?: boolean } {
  const payload: { path: string; replace?: boolean; trusted?: boolean } = { path };
  if (replace === true) payload.replace = true;
  if (trusted === true) payload.trusted = true;
  return payload;
}

function parsePluginInfo(value: unknown): PluginInfo | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const name = nonEmptyString(record.name);
  if (!name) return undefined;
  const info: PluginInfo = {
    name,
    version: asString(record.version) ?? '',
    description: asString(record.description) ?? '',
    enabled: asBoolean(record.enabled, false),
    skills: asStringArray(record.skills) ?? [],
    commands: asStringArray(record.commands) ?? [],
    agents: asStringArray(record.agents) ?? [],
    hooks: Math.max(0, Math.trunc(asFiniteNumber(record.hooks) ?? 0)),
    mcpServers: asStringArray(record.mcpServers) ?? [],
  };
  const installedAt = nonEmptyString(record.installedAt);
  if (installedAt) info.installedAt = installedAt;
  const source = nonEmptyString(record.source);
  if (source) info.source = source;
  const error = nonEmptyString(record.error);
  if (error) info.error = error;
  return info;
}

function parsePluginList(raw: unknown): PluginInfo[] {
  const record = asRecord(raw);
  if (!record) throw new Error('插件列表响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '读取插件列表失败');
  const plugins = Array.isArray(record.plugins) ? record.plugins : [];
  return plugins.map(parsePluginInfo).filter((item): item is PluginInfo => Boolean(item));
}

function parsePluginResponse(raw: unknown): PluginInfo {
  const record = asRecord(raw);
  if (!record) throw new Error('插件响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '插件操作未成功');
  const plugin = parsePluginInfo(record.plugin);
  if (!plugin) throw new Error('插件响应缺少插件信息');
  return plugin;
}

function parsePluginUninstallResult(raw: unknown): PluginUninstallResult {
  const record = asRecord(raw);
  if (!record) throw new Error('卸载插件响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '卸载插件未成功');
  const result: PluginUninstallResult = { ok: true };
  if (record.name !== undefined) {
    const name = asString(record.name);
    if (name !== undefined) result.name = name;
  }
  // 后端当前返回 {ok:true, name}，契约另写有 removed；两者都兼容。
  if (typeof record.removed === 'boolean') result.removed = record.removed;
  else if (record.name !== undefined) result.removed = true;
  return result;
}

/** 列出已安装插件；失败抛出带后端中文说明的 ApiError。 */
export async function listPlugins(): Promise<PluginInfo[]> {
  return apiAction('读取插件列表失败', async () =>
    parsePluginList(await standaloneRequest<unknown>('/plugins')),
  );
}

/**
 * 从本地目录或 zip 路径安装插件；replace=true 覆盖同名插件。
 * trusted=true 表示用户已确认插件可信（后端缺省返回 400 trust_required）。
 */
export async function installPluginFromPath(
  path: string,
  options: PluginInstallOptions = {},
): Promise<PluginInfo> {
  const replace = options.replace === true;
  const trusted = options.trusted === true;
  return apiAction('安装插件失败', async () =>
    parsePluginResponse(
      await standaloneRequest<unknown>(`/plugins/install${pluginInstallQuery(replace, trusted)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPluginPathPayload(path, replace, trusted)),
      }),
    ),
  );
}

/**
 * 上传 zip 原始字节安装插件；replace=true 覆盖同名插件。
 * trusted=true 通过 query 传递（zip 请求体不是 JSON）。
 */
export async function installPluginFromZip(
  file: Blob,
  options: PluginInstallOptions = {},
): Promise<PluginInfo> {
  const replace = options.replace === true;
  const trusted = options.trusted === true;
  return apiAction('安装插件失败', async () =>
    parsePluginResponse(
      await standaloneRequest<unknown>(`/plugins/install${pluginInstallQuery(replace, trusted)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip' },
        body: file,
      }),
    ),
  );
}

/** 启用/禁用插件，返回更新后的插件信息。 */
export async function togglePlugin(name: string, enabled: boolean): Promise<PluginInfo> {
  return apiAction('切换插件状态失败', async () =>
    parsePluginResponse(
      await standaloneRequest<unknown>('/plugins/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, enabled }),
      }),
    ),
  );
}

/** 卸载插件（直接删除 ~/.mewcode/plugins 下的安装目录）。 */
export async function uninstallPlugin(name: string): Promise<PluginUninstallResult> {
  return apiAction('卸载插件失败', async () =>
    parsePluginUninstallResult(
      await standaloneRequest<unknown>('/plugins/uninstall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// 机器人（GET /bots、POST /bots/test）
// 机器人配置来自 config.yaml 的 bots: 段，此处只读列表与发测试消息。
// ---------------------------------------------------------------------------

const BOT_TYPES: readonly BotType[] = ['feishu', 'lark', 'wecom', 'onebot', 'generic'];

function parseBotChannel(value: unknown): BotChannel | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const name = nonEmptyString(record.name);
  if (!name) return undefined;
  const rawType = nonEmptyString(record.type);
  const type: BotType =
    rawType !== undefined && (BOT_TYPES as readonly string[]).includes(rawType)
      ? (rawType as BotType)
      : 'generic';
  const channel: BotChannel = {
    name,
    type,
    enabled: asBoolean(record.enabled, false),
    webhookConfigured: asBoolean(record.webhookConfigured, false),
    tokenConfigured: asBoolean(record.tokenConfigured, false),
    secretConfigured: asBoolean(record.secretConfigured, false),
    allowFrom: asStringArray(record.allowFrom) ?? [],
  };
  const project = nonEmptyString(record.project);
  if (project) channel.project = project;
  const apiUrl = nonEmptyString(record.apiUrl);
  if (apiUrl) channel.apiUrl = apiUrl;
  return channel;
}

function parseBotsInfo(raw: unknown): BotsInfo {
  const record = asRecord(raw);
  if (!record) throw new Error('机器人配置响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '读取机器人配置失败');
  const channels = Array.isArray(record.channels) ? record.channels : [];
  return {
    enabled: asBoolean(record.enabled, false),
    channels: channels.map(parseBotChannel).filter((item): item is BotChannel => Boolean(item)),
  };
}

function parseBotTestResult(raw: unknown): BotTestResult {
  const record = asRecord(raw);
  if (!record) throw new Error('测试消息响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '测试消息发送失败');
  return { ok: true, sent: record.sent === true };
}

/** 读取机器人总开关与渠道列表；只暴露 token/secret 是否已配置，不返回明文。 */
export async function listBots(): Promise<BotsInfo> {
  return apiAction('读取机器人配置失败', async () =>
    parseBotsInfo(await standaloneRequest<unknown>('/bots')),
  );
}

/** 向指定机器人渠道发送测试消息；失败（未配置/未启用/上游报错）抛可读错误。 */
export async function testBot(name: string): Promise<BotTestResult> {
  return apiAction('发送测试消息失败', async () =>
    parseBotTestResult(
      await standaloneRequest<unknown>('/bots/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// 模型服务凭据（GET/PUT/DELETE /credentials）
// 后端把 API Key 存入系统钥匙串（DPAPI / Keychain / Secret Service），不可用时
// 回退到 AES-256-GCM 加密文件；接口只返回 providerId 列表与存储后端，绝不回传明文。
// providerId 即模型服务名称（name），合法字符集为 [A-Za-z0-9._-]+。
// ---------------------------------------------------------------------------

/** 凭据存储后端：file 表示系统钥匙串不可用时的后端加密文件回退。 */
export type CredentialBackend = 'dpapi' | 'keychain' | 'secret-service' | 'file';

/** GET /credentials：stored 为已保存密钥的 providerId 列表。 */
export interface CredentialsInfo {
  ok: true;
  backend: CredentialBackend;
  /** 系统钥匙串是否生效；false 时 backend 为 file（后端加密文件回退）。 */
  available: boolean;
  stored: string[];
}

/** PUT /credentials/{providerId}：返回最新的 stored 列表，便于前端立即同步。 */
export interface PutCredentialResult {
  ok: true;
  provider: string;
  backend: CredentialBackend;
  available: boolean;
  stored: string[];
}

/** DELETE /credentials/{providerId}：deleted=false 表示原本就没有该凭据。 */
export interface DeleteCredentialResult {
  ok: true;
  provider: string;
  deleted: boolean;
  backend: CredentialBackend;
  available: boolean;
  stored: string[];
}

/** providerId 合法字符集（与后端 CredentialStore 契约一致）：[A-Za-z0-9._-]+。 */
const CREDENTIAL_PROVIDER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** 模型服务名称（即 providerId）能否作为系统钥匙串标识；中文/空格等返回 false。 */
export function isValidCredentialProviderId(value: string): boolean {
  return CREDENTIAL_PROVIDER_ID_PATTERN.test(String(value ?? '').trim());
}

const CREDENTIAL_BACKENDS: readonly CredentialBackend[] = ['dpapi', 'keychain', 'secret-service', 'file'];

function parseCredentialBackend(value: unknown): CredentialBackend {
  return typeof value === 'string' && (CREDENTIAL_BACKENDS as readonly string[]).includes(value)
    ? (value as CredentialBackend)
    : 'file';
}

function parseStoredCredentialIds(value: unknown): string[] {
  return (asStringArray(value) ?? [])
    .map((item) => item.trim())
    .filter(isValidCredentialProviderId);
}

function parseCredentialsInfo(raw: unknown): CredentialsInfo {
  const record = asRecord(raw);
  if (!record) throw new Error('凭据列表响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '读取凭据列表失败');
  const backend = parseCredentialBackend(record.backend);
  return {
    ok: true,
    backend,
    available: asBoolean(record.available, backend !== 'file'),
    stored: parseStoredCredentialIds(record.stored),
  };
}

function parsePutCredentialResult(raw: unknown, providerId: string): PutCredentialResult {
  const record = asRecord(raw);
  if (!record) throw new Error('保存凭据响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '保存凭据失败');
  const backend = parseCredentialBackend(record.backend);
  return {
    ok: true,
    provider: nonEmptyString(record.provider) ?? providerId,
    backend,
    available: asBoolean(record.available, backend !== 'file'),
    stored: parseStoredCredentialIds(record.stored),
  };
}

function parseDeleteCredentialResult(raw: unknown, providerId: string): DeleteCredentialResult {
  const record = asRecord(raw);
  if (!record) throw new Error('移除凭据响应无法解析');
  if (record.ok === false) throw new Error(backendErrorDetail(record) ?? '移除凭据失败');
  const backend = parseCredentialBackend(record.backend);
  return {
    ok: true,
    provider: nonEmptyString(record.provider) ?? providerId,
    deleted: record.deleted === true,
    backend,
    available: asBoolean(record.available, backend !== 'file'),
    stored: parseStoredCredentialIds(record.stored),
  };
}

/**
 * 凭据接口专用错误包装：401 按状态码给出可读提示（全局鉴权钩子返回的 body 可能是纯文本），
 * 其余沿用 apiAction 的 message/code 提取逻辑。
 */
async function credentialAction<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) {
        throw new ApiError(401, `${action}：未授权（401），请检查访问令牌后重试`, error.body);
      }
      const detail = backendErrorDetail(error.body) ?? error.message;
      throw new ApiError(error.status, `${action}：${detail}`, error.body);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${action}：${detail}`);
  }
}

function assertCredentialProviderId(providerId: string): string {
  const id = providerId.trim();
  if (!isValidCredentialProviderId(id)) {
    throw new Error('服务名称仅支持字母、数字、点、下划线和连字符（. _ -），无法作为系统钥匙串标识');
  }
  return id;
}

/** 读取凭据存储状态：存储后端是否可用 + 已保存密钥的 providerId 列表（不含密钥）。 */
export async function listCredentials(): Promise<CredentialsInfo> {
  return credentialAction('读取凭据状态失败', async () =>
    parseCredentialsInfo(await standaloneRequest<unknown>('/credentials')),
  );
}

/** 把指定模型服务的 API Key 写入系统钥匙串（或后端加密文件回退）。 */
export async function putCredential(providerId: string, apiKey: string): Promise<PutCredentialResult> {
  return credentialAction('保存 API Key 到系统钥匙串失败', async () => {
    const id = assertCredentialProviderId(providerId);
    return parsePutCredentialResult(
      await standaloneRequest<unknown>(`/credentials/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      }),
      id,
    );
  });
}

/** 从系统钥匙串（或后端加密文件）移除指定模型服务已保存的 API Key。 */
export async function deleteCredential(providerId: string): Promise<DeleteCredentialResult> {
  return credentialAction('移除已保存密钥失败', async () => {
    const id = assertCredentialProviderId(providerId);
    return parseDeleteCredentialResult(
      await standaloneRequest<unknown>(`/credentials/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
      id,
    );
  });
}
