/**
 * 协议类型（与 docs/02-protocol/events.md 一一对应；前端只读，不改字段名）。
 * 帧外壳固定五个字段，data 里各类型自带的字段见下方 payload 定义。
 */
export type EventType =
  | 'connected'
  | 'commands'
  | 'session'
  | 'stream_text'
  | 'thinking_text'
  | 'stream_end'
  | 'tool_use'
  | 'tool_result'
  | 'tool_output_chunk'
  | 'file_change'
  | 'turn_complete'
  | 'loop_complete'
  | 'usage'
  | 'error'
  | 'compact'
  | 'retry'
  | 'permission_request'
  | 'permission_settled'
  | 'ask_user'
  | 'ask_user_settled'
  | 'system'
  | 'command_done'
  | 'clear'
  | 'replay_user'
  | 'replay_assistant'
  | 'checkpoint'
  | 'rewind'
  | 'truncate'
  | 'context_usage'
  | 'command_error'
  | 'resync_required'
  | 'todo_update'
  | 'mode'
  | 'pong';

/** 待办条目（events.md v1.1 `todo_update.items[]`）。 */
export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: number | null;
}

export interface Envelope<T = Record<string, unknown>> {
  type: EventType;
  seq: number;
  sessionId: string;
  ts: number;
  data: T;
}

/** 图片输入支持的 MIME 类型（与后端 ImageMediaType 白名单一致）。 */
export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/**
 * 图片载荷（wire contract）：`data` 为原始 base64，不带 `data:` 前缀。
 * POST /sessions/{id}/messages 的 images[] 与 replay_user 帧里的 images[] 同构。
 */
export interface ChatImagePayload {
  media_type: ImageMediaType;
  data: string;
}

/** 用户消息里的图片附件（时间线 user block 的 images；与 wire 载荷同构）。 */
export type UserImage = ChatImagePayload;

/**
 * 通用文件附件载荷（wire contract）：`data` 为原始 base64，不带 `data:` 前缀。
 * POST /sessions/{id}/messages 上传附件时与图片共用 `attachments` 引用，本载荷用于上传前暂存。
 */
export interface ChatFilePayload {
  media_type: string;
  name: string;
  data: string;
}

/** 用户消息里的通用文件附件（回放 replay_user.files / 时间线 user block 的 files）。 */
export interface UserFile {
  id: string;
  name: string;
  media_type: string;
  size: number;
}

/** 回放/实时 replay_user 事件载荷（live 帧可能省略 record；images/files 为空时省略）。 */
export interface ReplayUserPayload {
  text: string;
  images?: ChatImagePayload[];
  files?: UserFile[];
  record?: number;
}

export interface ConnectedPayload {
  session: string;
  cwd: string;
  /** 当前模型运行态（新后端携带；旧后端缺省时保持旧值）。 */
  model?: string;
  provider?: string;
  models?: string[];
  contextWindow?: number;
  /** 审批模式（新后端携带）；`plan` 表示计划模式激活。 */
  permissionMode?: string;
  plan?: boolean;
  /** 子智能体/团队工具是否可用（新后端携带；缺省视为开启）。 */
  subagentsEnabled?: boolean;
}

export interface CommandItem {
  name: string;
  description?: string;
}

export interface CommandsPayload {
  commands: CommandItem[];
}

export interface ToolUsePayload {
  toolId: string;
  toolName: string;
  args: unknown;
}

export interface ToolResultPayload {
  toolId: string;
  toolName: string;
  output: string;
  isError: boolean;
  elapsed: number;
}

export interface ToolOutputChunkPayload {
  toolId: string;
  chunk: string;
  stream: string;
}

export type FileChangeKind = 'create' | 'modify' | 'delete';

export interface FileChangePayload {
  path: string;
  kind: FileChangeKind;
  before: string;
  after: string;
  toolId: string;
}

export interface PermissionRequestPayload {
  id: string;
  toolName: string;
  description: string;
  /**
   * 「始终允许」将会写入本地规则的精确模式（events.md v1.5）；空串/缺失 = 不记住规则。
   * 旧回放事件可能没有该字段，因此可选。
   */
  patternPreview?: string;
}

export interface Question {
  question: string;
  header?: string;
  /** 与后端 AskUserRequestEvent.Question.options（字符串列表）一致 */
  options?: string[];
  multiSelect?: boolean;
}

export interface AskUserPayload {
  id: string;
  questions: Question[];
}

/** 审批结算（实时广播与历史回放共用；回放帧额外带 record 锚点）。 */
export interface PermissionSettledPayload {
  id: string;
  response: 'allow' | 'allowAlways' | 'deny';
  feedback?: string;
  record?: number;
}

/** 追问结算（历史回放带原始 answers，解决"历史回答未记录"）。 */
export interface AskUserSettledPayload {
  id: string;
  answers: Record<string, string>;
  record?: number;
}

export interface UsagePayload {
  inputTokens: number;
  outputTokens: number;
}

/** 时间线检查点事件（events.md v1.4）。 */
export interface CheckpointPayload {
  id: number;
  recordCount: number;
  userText: string;
  ts: number;
  files: string[];
}

/** 回滚完成事件（events.md v1.4）。 */
export interface RewindPayload {
  id: number;
  mode: string;
  userText: string;
  recordCount: number;
}

/** 上下文用量事件（events.md v1.4）。 */
export interface ContextUsagePayload {
  used: number;
  window: number;
}

/** 检查点（GET /sessions/{id}/checkpoints 列表项，与 CheckpointPayload 同构）。 */
export interface Checkpoint {
  id: number;
  recordCount: number;
  userText: string;
  ts: number;
  files: string[];
}

export interface FilePreview {
  path: string;
  status: 'modified' | 'deleted' | 'created';
}

export interface CheckpointPreview {
  userText: string;
  recordCount: number;
  files: FilePreview[];
}

export interface RewindResult {
  changedFiles: string[];
  truncatedRecords: number;
  mode: string;
  /** 回滚撤销令牌（新后端返回；旧后端缺省时前端不展示撤销横幅）。 */
  undoToken?: string;
}

/** 历史截断事件载荷：截断到记录下标 `record`（保留 < record 的记录）。 */
export interface TruncatePayload {
  record: number;
}

export interface SearchMatch {
  role: string;
  snippet: string;
  record: number;
}

export interface SearchHit {
  sessionId: string;
  title: string;
  mtime: number;
  matches: SearchMatch[];
}

export interface UsageReport {
  turns: { turn: number; input: number; output: number }[];
  totals: { input: number; output: number };
}

export interface ErrorPayload {
  message: string;
}

export interface CompactPayload {
  message: string;
  /** 压缩摘要字数（旧事件可能缺失）。 */
  summaryChars?: number;
  /** 原样保留的消息条数（旧事件可能缺失）。 */
  keepCount?: number;
  /** 压缩前后的 token 估算（旧事件可能缺失）。 */
  beforeTokens?: number;
  afterTokens?: number;
}

export interface RetryPayload {
  reason: string;
  waitMs: number;
}

/** 分叉会话来源：从 sourceSessionId 的 forkRecord 号消息分叉而来。 */
export interface SessionForkInfo {
  sourceSessionId: string;
  sourceTitle: string;
  forkRecord: number;
  forkedAt: number;
}

export interface SessionInfo {
  sessionId: string;
  title?: string;
  messageCount?: number;
  updatedAt?: number;
  current?: boolean;
  /** 置顶（排序靠前）；老服务端/旧记录缺省为 false。 */
  pinned?: boolean;
  /** 已归档（默认折叠在侧栏底部）；老服务端/旧记录缺省为 false。 */
  archived?: boolean;
  /** 分叉会话的来源信息；普通会话缺省。 */
  fork?: SessionForkInfo;
}

/** POST /sessions/{id}/fork 的响应。 */
export interface ForkSessionResult {
  sessionId: string;
  title: string;
  sourceSessionId: string;
  forkRecord: number;
  forkedAt: number;
}

export interface HealthzResponse {
  ok: boolean;
}

export interface ApprovalsResponse {
  pending: string[];
}

/** GET /files/read?path=… 或 GET /files/read?attachment=… 的响应。 */
export interface WorkspaceFileRead {
  /** 相对工作区路径（附件为 .mewcode/attachments/<id>.<ext>）。 */
  path: string;
  /** 展示文件名（附件为原始文件名，文件为 basename）。 */
  name: string;
  size: number;
  kind: 'text' | 'image' | 'binary';
  /** 仅文本：UTF-8 内容。 */
  content?: string;
  /** 仅图片：data:<mime>;base64,…。 */
  dataUrl?: string;
  truncated?: boolean;
  /** 内容 SHA-256（写回时作为 baseHash 做冲突检测）。 */
  hash?: string;
  mtime?: number;
  /** 附件读取时返回的附件 id。 */
  attachmentId?: string;
}

/** POST /files/write 的响应。 */
export interface WorkspaceFileWriteResult {
  ok: true;
  path: string;
  size: number;
  hash: string;
  mtime: number;
}
