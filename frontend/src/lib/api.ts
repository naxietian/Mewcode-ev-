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
