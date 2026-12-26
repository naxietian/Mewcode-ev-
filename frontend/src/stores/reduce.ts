/**
 * 事件流 → 时间线块。纯函数，方便测试；Zustand 只做壳。
 *
 * 归并规则（spec F5–F11）：
 * - 连续的 stream_text / thinking_text 各合并进"尾部同类块"
 * - tool_use / tool_result / tool_output_chunk / file_change 按 toolId 配对
 * - permission_request / ask_user 各成一张卡，答完由会话层移出 pending
 * - clear 清空；控制类事件（connected/turn_complete/usage…）不产生块
 */
import type {
  Checkpoint,
  Envelope,
  FileChangePayload,
  Question,
  TodoItem,
  UserFile,
  UserImage,
} from '../types/protocol';
import type { Decision } from '../lib/approval';
import { normalizeImagePayloads } from '../lib/images';
import { normalizeUserFiles } from '../lib/files';

export type BlockKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool'
  | 'permission'
  | 'question'
  | 'error'
  | 'compact'
  | 'retry'
  | 'checkpoint'
  | 'system';

export interface Block {
  id: string;
  kind: BlockKind;
  text?: string;
  toolId?: string;
  toolName?: string;
  args?: unknown;
  output?: string;
  outputStream?: string;
  isError?: boolean;
  elapsed?: number;
  permission?: {
    id: string;
    toolName: string;
    description: string;
    patternPreview?: string;
    /** 回放/实时结算结论（只存真实决定，不含旧占位态 settled；旧会话由 decisions 兜底）。 */
    decision?: Exclude<Decision, 'settled'>;
    /** 拒绝反馈（仅 deny 有意义；允许/始终允许时不写）。 */
    feedback?: string;
  };
  askId?: string;
  questions?: Question[];
  /** 追问结算答案（回放/实时 settled 帧写入；key 为问题文本）。 */
  answers?: Record<string, string>;
  retry?: { reason: string; waitMs: number };
  /** 压缩分隔条指标（compact 事件扩展字段；老事件缺字段时为 undefined）。 */
  compact?: { keepCount: number; summaryChars: number };
  fileChange?: FileChangePayload;
  checkpoint?: Checkpoint;
  /** 历史回放帧在会话 jsonl 中的记录下标（搜索跳转锚点）。 */
  record?: number;
  /** 用户消息附带的图片（replay_user 帧里的 images；为空时不写字段）。 */
  images?: UserImage[];
  /** 用户消息附带的通用文件（replay_user 帧里的 files；为空时不写字段）。 */
  files?: UserFile[];
  /**
   * 事件信封时间戳（epoch ms），供时间线展示 HH:mm。
   * 只在块首次创建时记录；合并/补丁（流式增量、工具结果、结算）保留原值。
   * 信封 ts 为 0 或缺省时不写字段（旧事件/单测夹具没有真实时间），避免显示 00:00。
   */
  ts?: number;
}

export interface StreamState {
  blocks: Block[];
  nextId: number;
}

export function emptyStream(blocks: Block[] = []): StreamState {
  return { blocks, nextId: blocks.length + 1 };
}

/**
 * 本轮「模型已经开始有产出」的事件：收到即说明不该再显示「等待模型响应」占位。
 * replay_*（用户气泡/历史回放）、connected、usage、context_usage 等控制类事件不算——
 * 发送后 replay_user 会先到，占位必须留到第一个思考/正文/工具事件才撤。
 */
const FIRST_OUTPUT_EVENTS = new Set([
  'thinking_text',
  'stream_text',
  'tool_use',
  'permission_request',
  'ask_user',
  'error',
  'compact',
  'retry',
  'system',
  'turn_complete',
  'loop_complete',
]);

/** @see FIRST_OUTPUT_EVENTS */
export function isFirstOutputEvent(type: string): boolean {
  return FIRST_OUTPUT_EVENTS.has(type);
}

const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed']);

const REWIND_MODE_LABELS: Record<string, string> = {
  code_and_conversation: '恢复代码和对话',
  conversation_only: '只恢复对话',
  code_only: '只恢复代码',
};

function modeLabel(mode: unknown): string {
  const key = String(mode ?? '');
  return REWIND_MODE_LABELS[key] ?? key;
}

/**
 * 待办事件 → 整表替换（spec B1：一次调用即整表替换，不做增量合并）。
 * 非 todo_update 事件原样返回；脏数据丢弃对应条目而不是整个面板报错。
 */
export function reduceTodos(current: TodoItem[], env: Envelope): TodoItem[] {
  if (env.type !== 'todo_update') return current;
  const raw = (env.data as { items?: unknown }).items;
  if (!Array.isArray(raw)) return [];
  const items: TodoItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const status = String(item.status ?? '');
    if (!TODO_STATUSES.has(status)) continue;
    items.push({
      id: String(item.id ?? ''),
      content: String(item.content ?? ''),
      status: status as TodoItem['status'],
      priority: typeof item.priority === 'number' ? item.priority : null,
    });
  }
  return items;
}

function push(state: StreamState, block: Omit<Block, 'id'>, ts?: number): StreamState {
  const id = `b${state.nextId}`;
  return {
    blocks: [...state.blocks, { ...block, ...(ts !== undefined ? { ts } : {}), id }],
    nextId: state.nextId + 1,
  };
}

/** 信封 ts → 块级时间戳：仅接受正的有限数，0/缺失/脏值一律视为无时间。 */
function eventTs(env: Envelope): number | undefined {
  return typeof env.ts === 'number' && Number.isFinite(env.ts) && env.ts > 0 ? env.ts : undefined;
}

function appendText(
  state: StreamState,
  kind: 'assistant' | 'thinking',
  text: string,
  ts?: number,
  record?: number,
): StreamState {
  const last = state.blocks[state.blocks.length - 1];
  // 回放时不同 record 的同类块不能合并（否则两条记录的思考会粘成一块、丢锚点）；
  // 实时流没有 record，仍按原来的"尾部同类块合并"处理。
  const lastRecord = last?.record;
  const sameRecord = record === undefined || lastRecord === undefined || lastRecord === record;
  if (last && last.kind === kind && sameRecord) {
    const blocks = state.blocks.slice();
    const nextRecord = last.record ?? record;
    blocks[blocks.length - 1] = {
      ...last,
      text: (last.text ?? '') + text,
      ...(nextRecord !== undefined ? { record: nextRecord } : {}),
    };
    return { ...state, blocks };
  }
  return push(state, { kind, text, record }, ts);
}

function updateTool(
  state: StreamState,
  toolId: string,
  patch: Partial<Block>,
  ts?: number,
): StreamState {
  // 同一个 toolId 可能因为历史重放/重连出现多块（旧实现只补第一块，其余永远"执行中"），
  // 这里把补丁应用到所有同 id 的块，保证不会留下转圈的第二张卡。
  let found = false;
  const blocks = state.blocks.map((b) => {
    if (b.kind === 'tool' && b.toolId === toolId) {
      found = true;
      return { ...b, ...patch };
    }
    return b;
  });
  if (!found) {
    return push(state, { kind: 'tool', toolId, ...patch }, ts);
  }
  return { ...state, blocks };
}

/**
 * 审批结算：把 permission_settled 应用到所有同 id 审批块（幂等覆盖）。
 * 响应非法、缺 id 或找不到块时原样返回；record 只在块还没有锚点时补上。
 */
function settlePermission(state: StreamState, d: Record<string, unknown>): StreamState {
  const id = typeof d.id === 'string' ? d.id : '';
  const response = d.response;
  if (id.length === 0) return state;
  if (response !== 'allow' && response !== 'allowAlways' && response !== 'deny') return state;
  const feedback =
    typeof d.feedback === 'string' && d.feedback.trim().length > 0 ? d.feedback : undefined;
  const record = typeof d.record === 'number' ? d.record : undefined;
  let found = false;
  const blocks = state.blocks.map((b) => {
    if (b.kind !== 'permission' || b.permission?.id !== id) return b;
    found = true;
    const permission: NonNullable<Block['permission']> = { ...b.permission, decision: response };
    if (feedback !== undefined) permission.feedback = feedback;
    else delete permission.feedback;
    const next: Block = { ...b, permission };
    if (next.record === undefined && record !== undefined) next.record = record;
    return next;
  });
  return found ? { ...state, blocks } : state;
}

/**
 * 追问结算：把 ask_user_settled 的 answers（字符串 map）写入所有同 askId 的问题块。
 * 非对象 answers、缺 id 或找不到块时原样返回；重复帧幂等覆盖，record 只补空位。
 */
function settleQuestion(state: StreamState, d: Record<string, unknown>): StreamState {
  const id = typeof d.id === 'string' ? d.id : '';
  const raw = d.answers;
  if (id.length === 0 || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return state;
  const answers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') answers[key] = value;
  }
  const record = typeof d.record === 'number' ? d.record : undefined;
  let found = false;
  const blocks = state.blocks.map((b) => {
    if (b.kind !== 'question' || b.askId !== id) return b;
    found = true;
    const next: Block = { ...b, answers };
    if (next.record === undefined && record !== undefined) next.record = record;
    return next;
  });
  return found ? { ...state, blocks } : state;
}

export function reduceEvent(state: StreamState, env: Envelope): StreamState {
  const d = (env.data ?? {}) as Record<string, unknown>;
  const ts = eventTs(env);

  switch (env.type) {
    case 'stream_text':
      return appendText(state, 'assistant', String(d.text ?? ''), ts);
    case 'thinking_text':
      return appendText(
        state,
        'thinking',
        String(d.text ?? ''),
        ts,
        typeof d.record === 'number' ? d.record : undefined,
      );
    case 'connected':
    case 'commands':
    case 'turn_complete':
    case 'loop_complete':
    case 'usage':
    case 'context_usage':
    case 'pong':
      return state;
    case 'tool_use':
      // 幂等：重复的 tool_use（重放/重连）只更新已有块，不追加第二张卡。
      // 回放帧带 record 时把记录下标挂在工具卡上（搜索锚点 / 截断依据；实时帧没有）。
      return updateTool(state, String(d.toolId ?? ''), {
        toolName: String(d.toolName ?? ''),
        args: d.args,
        ...(typeof d.record === 'number' ? { record: d.record } : {}),
      }, ts);
    case 'tool_result': {
      const patch: Partial<Block> = {
        output: String(d.output ?? ''),
        outputStream: undefined,
        isError: Boolean(d.isError),
        elapsed: typeof d.elapsed === 'number' ? d.elapsed : undefined,
      };
      // 回放的 tool_result 帧可能不带 toolName（已有 tool_use 时保留原值，别用 undefined 覆盖）
      if (d.toolName != null && String(d.toolName).length > 0) patch.toolName = String(d.toolName);
      if (typeof d.record === 'number') patch.record = d.record;
      return updateTool(state, String(d.toolId ?? ''), patch, ts);
    }
    case 'tool_output_chunk': {
      const toolId = String(d.toolId ?? '');
      const existing = state.blocks.find((x) => x.kind === 'tool' && x.toolId === toolId);
      return updateTool(state, toolId, {
        outputStream: (existing?.outputStream ?? '') + String(d.chunk ?? ''),
        ...(typeof d.record === 'number' ? { record: d.record } : {}),
      }, ts);
    }
    case 'file_change':
      return updateTool(state, String(d.toolId ?? ''), {
        fileChange: {
          path: String(d.path ?? ''),
          kind: String(d.kind ?? 'modify') as FileChangePayload['kind'],
          before: String(d.before ?? ''),
          after: String(d.after ?? ''),
          toolId: String(d.toolId ?? ''),
        },
        ...(typeof d.record === 'number' ? { record: d.record } : {}),
      }, ts);
    case 'permission_request':
      return push(state, {
        kind: 'permission',
        permission: {
          id: String(d.id ?? ''),
          toolName: String(d.toolName ?? ''),
          description: String(d.description ?? ''),
          // 后端新字段（老事件没有）：供审批卡「始终允许」展示规则预览。
          ...(typeof d.patternPreview === 'string' ? { patternPreview: d.patternPreview } : {}),
        },
        // 回放帧带 JSONL 记录下标，作为审批卡的搜索锚点（老事件没有）。
        ...(typeof d.record === 'number' ? { record: d.record } : {}),
      }, ts);
    case 'ask_user':
      return push(state, {
        kind: 'question',
        askId: String(d.id ?? ''),
        questions: Array.isArray(d.questions) ? (d.questions as Question[]) : [],
        ...(typeof d.record === 'number' ? { record: d.record } : {}),
      }, ts);
    case 'permission_settled':
      return settlePermission(state, d);
    case 'ask_user_settled':
      return settleQuestion(state, d);
    case 'error':
      return push(state, { kind: 'error', text: String(d.message ?? '未知错误') }, ts);
    case 'compact': {
      // 新后端在 event.data 里附带压缩指标；老事件/旧历史没有，Timeline 走原文兜底。
      const keepCount = typeof d.keepCount === 'number' ? d.keepCount : undefined;
      const summaryChars = typeof d.summaryChars === 'number' ? d.summaryChars : undefined;
      return push(state, {
        kind: 'compact',
        text: String(d.message ?? '上下文已压缩'),
        compact:
          keepCount !== undefined && summaryChars !== undefined
            ? { keepCount, summaryChars }
            : undefined,
      }, ts);
    }
    case 'retry':
      return push(state, {
        kind: 'retry',
        retry: { reason: String(d.reason ?? ''), waitMs: Number(d.waitMs ?? 0) },
      }, ts);
    case 'system': {
      // 后端 system 事件载荷是 {message}（events.md §6），历史版本用过 text，两者都兜住
      const text = String(d.message ?? d.text ?? '');
      return push(state, { kind: 'system', text }, ts);
    }
    case 'replay_user': {
      // 真实 JSONL 里工具结果记录是 role=user、content=""，回放会发空的 replay_user；
      // 空文本且无图片/文件不产生气泡，否则真实会话回放每有一个工具结果就多一个空气泡。
      // 纯图片/纯文件消息（text=""，images 或 files 非空）必须成块，否则刷新/重启后附件消失。
      const text = String(d.text ?? '');
      const images = normalizeImagePayloads(d.images);
      const files = normalizeUserFiles(d.files);
      if (text.length === 0 && images.length === 0 && files.length === 0) return state;
      return push(state, {
        kind: 'user',
        text,
        record: typeof d.record === 'number' ? d.record : undefined,
        images: images.length > 0 ? images : undefined,
        files: files.length > 0 ? files : undefined,
      }, ts);
    }
    case 'replay_assistant': {
      // 只带思考块/工具块、没有正文的 assistant 记录回放时不产生空气泡
      const text = String(d.text ?? '');
      if (text.length === 0) return state;
      return push(state, {
        kind: 'assistant',
        text,
        record: typeof d.record === 'number' ? d.record : undefined,
      }, ts);
    }
    case 'checkpoint':
      return push(state, {
        kind: 'checkpoint',
        checkpoint: {
          id: Number(d.id),
          recordCount: Number(d.recordCount),
          userText: String(d.userText ?? ''),
          ts: Number(d.ts),
          files: Array.isArray(d.files) ? d.files.map(String) : [],
        },
      }, ts);
    case 'rewind': {
      // 找到同 id 的最后一块检查点，截断到它（含），再补一条系统提示。
      // 找不到 → 原样返回：服务端重放时前端可能先收到 rewind，容错。
      // code_only 只回滚文件、服务端对话不动（truncatedRecords 恒为 0）→ 时间线不能
      // 截断，否则用户会以为对话被删了；只补提示。
      const targetId = Number(d.id);
      let cut = -1;
      for (let i = state.blocks.length - 1; i >= 0; i--) {
        const block = state.blocks[i];
        if (block.kind === 'checkpoint' && block.checkpoint?.id === targetId) {
          cut = i;
          break;
        }
      }
      if (cut < 0) return state;
      if (d.mode === 'code_only') {
        return push(
          state,
          { kind: 'system', text: `已回退到此检查点（${modeLabel(d.mode)}）` },
          ts,
        );
      }
      const truncated: StreamState = { blocks: state.blocks.slice(0, cut + 1), nextId: state.nextId };
      return push(
        truncated,
        { kind: 'system', text: `已回退到此检查点（${modeLabel(d.mode)}）` },
        ts,
      );
    }
    case 'clear':
      return emptyStream();
    case 'truncate': {
      // 编辑/重新生成后后端截断历史：从第一个 record >= index 的块（或 recordCount > index
      // 的检查点）开始，连同其后的所有块一起切掉。
      // 不能只按 record 过滤：实时轮次流式产生的助手/工具块没有 record 锚点（服务端 replay_user
      // 才带 record），它们位于被编辑的用户消息之后，必须一并丢弃，否则新回合的流式正文会
      // 接在旧助手块后面（appendText 合并同 kind 尾块），旧工具卡也会残留。
      // 时间线按 record 单调递增；找不到可截断的块（或重复帧）时原样返回，保持幂等。
      const raw = d.record;
      const index = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(index)) return state;
      const cut = state.blocks.findIndex((block) => {
        if (typeof block.record === 'number' && block.record >= index) return true;
        if (block.kind === 'checkpoint') {
          const count = block.checkpoint?.recordCount;
          if (typeof count === 'number' && count > index) return true;
        }
        return false;
      });
      if (cut < 0) return state;
      return { blocks: state.blocks.slice(0, cut), nextId: state.nextId };
    }
    default:
      return state;
  }
}
