import { describe, expect, it } from 'vitest';
import { emptyStream, isFirstOutputEvent, reduceEvent, reduceTodos, type Block } from './reduce';
import type { Envelope, EventType } from '../types/protocol';

function ev(type: EventType, data: Record<string, unknown>, seq = 1): Envelope {
  return { type, seq, sessionId: 's1', ts: 0, data };
}

const b = (blocks: Block[]) => emptyStream(blocks);

describe('reduceEvent（事件 → 时间线块）', () => {
  it('连续 stream_text 合并成一个 assistant 块', () => {
    let s = b([]);
    s = reduceEvent(s, ev('stream_text', { text: '你' }));
    s = reduceEvent(s, ev('stream_text', { text: '好' }));
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]).toMatchObject({ kind: 'assistant', text: '你好' });
  });

  it('thinking_text 与正文各成一块，互不串', () => {
    let s = b([]);
    s = reduceEvent(s, ev('thinking_text', { text: '想' }));
    s = reduceEvent(s, ev('stream_text', { text: '说' }));
    s = reduceEvent(s, ev('thinking_text', { text: '再想' }));
    expect(s.blocks.map((x) => x.kind)).toEqual(['thinking', 'assistant', 'thinking']);
    expect(s.blocks.map((x) => x.text)).toEqual(['想', '说', '再想']);
  });

  it('system 事件读 message 字段（后端载荷是 {message}）', () => {
    const s = reduceEvent(b([]), ev('system', { message: '已切换到计划模式' }));
    expect(s.blocks[0]).toMatchObject({ kind: 'system', text: '已切换到计划模式' });
  });

  it('system 事件兼容旧的 text 字段，两者都在时以 message 为准', () => {
    const s = reduceEvent(b([]), ev('system', { message: 'm', text: 't' }));
    expect(s.blocks[0]).toMatchObject({ kind: 'system', text: 'm' });
  });

  it('tool_use 与 tool_result 按 toolId 配对，保持调用顺序', () => {
    let s = b([]);
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'ReadFile', args: { path: 'a' } }));
    s = reduceEvent(s, ev('tool_use', { toolId: 't2', toolName: 'Bash', args: { cmd: 'ls' } }));
    s = reduceEvent(
      s,
      ev('tool_result', { toolId: 't1', toolName: 'ReadFile', output: 'hello', isError: false, elapsed: 12 }),
    );
    expect(s.blocks).toHaveLength(2);
    expect(s.blocks[0]).toMatchObject({ kind: 'tool', toolId: 't1', output: 'hello', elapsed: 12 });
    expect(s.blocks[1]).toMatchObject({ kind: 'tool', toolId: 't2' });
  });

  it('重复的 tool_use 不追加第二张卡（m09643 双 ExitPlanMode 卡）', () => {
    let s = b([]);
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'ExitPlanMode', args: {} }, 1));
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'ExitPlanMode', args: {} }, 2));
    expect(s.blocks).toHaveLength(1);
    s = reduceEvent(
      s,
      ev('tool_result', { toolId: 't1', toolName: 'ExitPlanMode', output: 'No plan file found.', isError: true }, 3),
    );
    expect(s.blocks[0]).toMatchObject({
      kind: 'tool',
      toolId: 't1',
      isError: true,
      output: 'No plan file found.',
    });
  });

  it('tool_output_chunk 追加到流式输出，tool_result 到达后落终态', () => {
    let s = b([]);
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'Bash', args: {} }));
    s = reduceEvent(s, ev('tool_output_chunk', { toolId: 't1', chunk: 'line1\n' }));
    s = reduceEvent(s, ev('tool_output_chunk', { toolId: 't1', chunk: 'line2\n' }));
    expect(s.blocks[0]).toMatchObject({ outputStream: 'line1\nline2\n' });
    expect(s.blocks[0].output).toBeUndefined();

    s = reduceEvent(s, ev('tool_result', { toolId: 't1', toolName: 'Bash', output: 'line1\nline2\n', isError: false }));
    expect(s.blocks[0]).toMatchObject({ output: 'line1\nline2\n' });
    expect(s.blocks[0].outputStream).toBeUndefined();
  });

  it('file_change 挂到对应工具块；找不到就独立成块', () => {
    let s = b([]);
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'EditFile', args: {} }));
    s = reduceEvent(
      s,
      ev('file_change', { path: 'a.java', kind: 'modify', before: 'x', after: 'y', toolId: 't1' }),
    );
    s = reduceEvent(
      s,
      ev('file_change', { path: 'b.java', kind: 'create', before: '', after: 'z', toolId: 't9' }),
    );
    expect(s.blocks.filter((x) => x.kind === 'tool')).toHaveLength(2);
    expect(s.blocks[0]?.fileChange).toMatchObject({ path: 'a.java' });
    expect(s.blocks[1]?.fileChange).toMatchObject({ path: 'b.java' });
  });

  it('permission_request 与 ask_user 各自成卡，带原始 payload', () => {
    let s = b([]);
    s = reduceEvent(s, ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: '跑 ls' }));
    s = reduceEvent(s, ev('ask_user', { id: 'ask_2', questions: [{ question: '选哪个' }] }));
    expect(s.blocks).toHaveLength(2);
    expect(s.blocks[0]).toMatchObject({ kind: 'permission', permission: { id: 'perm_1' } });
    expect(s.blocks[1]).toMatchObject({ kind: 'question', questions: [{ question: '选哪个' }] });
  });

  it('permission_request 透传 patternPreview（老事件缺失时不伪造字段）', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('permission_request', {
        id: 'perm_1',
        toolName: 'WriteFile',
        description: '写入 src/foo',
        patternPreview: 'src/foo*',
      }),
    );
    s = reduceEvent(s, ev('permission_request', { id: 'perm_2', toolName: 'Bash', description: '跑 ls' }));
    expect(s.blocks[0]?.permission).toEqual({
      id: 'perm_1',
      toolName: 'WriteFile',
      description: '写入 src/foo',
      patternPreview: 'src/foo*',
    });
    expect(s.blocks[1]?.permission).toEqual({ id: 'perm_2', toolName: 'Bash', description: '跑 ls' });
    expect('patternPreview' in (s.blocks[1]?.permission ?? {})).toBe(false);
  });

  it('clear 清空时间线', () => {
    let s = b([]);
    s = reduceEvent(s, ev('stream_text', { text: 'x' }));
    s = reduceEvent(s, ev('clear', {}));
    expect(s.blocks).toEqual([]);
  });

  it('切换会话的历史回放：用户/助手消息各成块', () => {
    let s = b([]);
    s = reduceEvent(s, ev('replay_user', { text: '你好' }));
    s = reduceEvent(s, ev('replay_assistant', { text: '在的' }));
    expect(s.blocks).toHaveLength(2);
    expect(s.blocks[0]).toMatchObject({ kind: 'user', text: '你好' });
    expect(s.blocks[1]).toMatchObject({ kind: 'assistant', text: '在的' });
  });

  it('回放的空 replay_user（工具结果记录）不产生空气泡', () => {
    let s = b([]);
    s = reduceEvent(s, ev('replay_user', { text: '你好', record: 0 }));
    s = reduceEvent(s, ev('replay_user', { text: '', record: 1 }));
    s = reduceEvent(s, ev('replay_assistant', { text: '在的', record: 2 }));
    expect(s.blocks.map((x) => x.kind)).toEqual(['user', 'assistant']);
    expect(s.blocks[0]?.text).toBe('你好');
  });

  it('replay_user 带图片：文字为空也生成用户块，并归一化保留合法图片', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('replay_user', {
        text: '',
        images: [{ media_type: 'image/png', data: 'aGVsbG8=' }],
        record: 1,
      }),
    );
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]).toMatchObject({
      kind: 'user',
      text: '',
      images: [{ media_type: 'image/png', data: 'aGVsbG8=' }],
    });
  });

  it('replay_user 图文并存：保留文字与图片，丢弃非法 MIME / 空数据 / data: 前缀', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('replay_user', {
        text: '看这两张',
        images: [
          { media_type: 'image/png', data: 'aGVsbG8=' },
          { media_type: 'image/bmp', data: 'YmFk' },
          { media_type: 'image/png', data: 'data:image/png;base64,eA==' },
          { media_type: 'image/jpeg', data: '' },
          { media_type: 'image/webp', data: 'd2VicA==' },
        ],
      }),
    );
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]).toMatchObject({ kind: 'user', text: '看这两张' });
    expect(s.blocks[0]?.images).toEqual([
      { media_type: 'image/png', data: 'aGVsbG8=' },
      { media_type: 'image/webp', data: 'd2VicA==' },
    ]);
  });

  it('replay_user 空文本且无有效图片时仍不产生空气泡', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('replay_user', {
        text: '',
        images: [{ media_type: 'image/bmp', data: 'YmFk' }],
        record: 1,
      }),
    );
    expect(s.blocks).toEqual([]);
  });

  it('replay_user 带文件：文字为空也生成用户块，并保留合法 files', () => {
    let s = b([]);
    const files = [
      { id: 'att_1', name: 'report.pdf', media_type: 'application/pdf', size: 1234 },
      { id: 'att_2', name: 'notes.txt', media_type: 'text/plain', size: 5 },
    ];
    s = reduceEvent(s, ev('replay_user', { text: '', files, record: 1 }));
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]).toMatchObject({ kind: 'user', text: '', files });
  });

  it('replay_user 文件归一：丢弃缺 id 的条目，补全 name/media_type/size 并保留图片', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('replay_user', {
        text: '文件与图',
        images: [{ media_type: 'image/png', data: 'aGVsbG8=' }],
        files: [
          { id: 'att_1', name: 'a.bin', media_type: 'BOGUS', size: 10 },
          { name: 'no-id' },
          { id: 'att_2' },
          { id: 'att_3', name: '', media_type: 'application/json', size: -1 },
        ],
        record: 2,
      }),
    );
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]).toMatchObject({
      kind: 'user',
      text: '文件与图',
      images: [{ media_type: 'image/png', data: 'aGVsbG8=' }],
      files: [
        { id: 'att_1', name: 'a.bin', media_type: 'application/octet-stream', size: 10 },
        { id: 'att_2', name: 'att_2', media_type: 'application/octet-stream', size: 0 },
        { id: 'att_3', name: 'att_3', media_type: 'application/json', size: 0 },
      ],
    });
  });

  it('replay_user 空文本且 files 全非法（或为空数组）时仍不产生空气泡', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('replay_user', {
        text: '',
        files: [{ name: 'bad' }, null, 'x'],
        record: 1,
      }),
    );
    s = reduceEvent(s, ev('replay_user', { text: '', files: [], record: 2 }));
    expect(s.blocks).toEqual([]);
  });

  it('回放的 tool_result 不带 toolName 时保留 tool_use 的工具名', () => {
    let s = b([]);
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'ReadFile', args: { path: 'a' } }));
    s = reduceEvent(s, ev('tool_result', { toolId: 't1', output: 'hello', isError: false }));
    expect(s.blocks[0]).toMatchObject({ kind: 'tool', toolId: 't1', toolName: 'ReadFile', output: 'hello' });
  });

  it('未知/控制类事件不产生块', () => {
    const s = reduceEvent(b([]), ev('pong', {}));
    expect(s.blocks).toEqual([]);
  });
});

describe('reduceEvent（审批/追问结算：回放与实时）', () => {
  it('permission_settled 写入 decision/feedback；重复帧覆盖结论并清掉旧反馈', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: '跑 ls', record: 7 }),
    );
    s = reduceEvent(
      s,
      ev('permission_settled', { id: 'perm_1', response: 'deny', feedback: '不要执行', record: 8 }),
    );
    expect(s.blocks[0]?.record).toBe(7);
    expect(s.blocks[0]?.permission).toMatchObject({ decision: 'deny', feedback: '不要执行' });

    // 重复结算（幂等覆盖）：allowAlways 无反馈 → 旧反馈必须清掉
    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'allowAlways' }));
    expect(s.blocks[0]?.permission?.decision).toBe('allowAlways');
    expect(s.blocks[0]?.permission?.feedback).toBeUndefined();
    expect('feedback' in (s.blocks[0]?.permission ?? {})).toBe(false);
  });

  it('permission_settled 只在块无 record 时补锚点，已有 record 不被覆盖', () => {
    let s = b([]);
    s = reduceEvent(s, ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: 'x' }));
    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'allow', record: 12 }));
    expect(s.blocks[0]?.record).toBe(12);
    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'allow', record: 99 }));
    expect(s.blocks[0]?.record).toBe(12);
  });

  it('permission_settled 应用到所有同 id 审批块（重连/重复 request）', () => {
    let s = b([]);
    s = reduceEvent(s, ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: 'x' }, 1));
    s = reduceEvent(s, ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: 'x' }, 2));
    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'allow' }, 3));
    expect(s.blocks).toHaveLength(2);
    expect(s.blocks.map((x) => x.permission?.decision)).toEqual(['allow', 'allow']);
  });

  it('permission_settled 忽略非法响应/缺 id/未知 id；空白或非字符串 feedback 视为无反馈', () => {
    let s = b([]);
    s = reduceEvent(s, ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: 'x' }));
    const pending = s;
    expect(reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'maybe' }))).toBe(pending);
    expect(reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'settled' }))).toBe(pending);
    expect(reduceEvent(s, ev('permission_settled', { id: 'nope', response: 'allow' }))).toBe(pending);
    expect(reduceEvent(s, ev('permission_settled', { response: 'allow' }))).toBe(pending);
    expect(s.blocks[0]?.permission?.decision).toBeUndefined();

    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'deny', feedback: '先别动' }));
    expect(s.blocks[0]?.permission).toMatchObject({ decision: 'deny', feedback: '先别动' });
    // 合法响应但 feedback 为空白/非字符串 → 清空旧反馈
    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'deny', feedback: '   ' }));
    expect(s.blocks[0]?.permission?.decision).toBe('deny');
    expect('feedback' in (s.blocks[0]?.permission ?? {})).toBe(false);
    s = reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'allow', feedback: 42 }));
    expect(s.blocks[0]?.permission?.decision).toBe('allow');
    expect('feedback' in (s.blocks[0]?.permission ?? {})).toBe(false);
    // 非法 response 不覆盖已有结论
    const settled = s;
    expect(reduceEvent(s, ev('permission_settled', { id: 'perm_1', response: 'weird' }))).toBe(settled);
    expect(s.blocks[0]?.permission?.decision).toBe('allow');
  });

  it('ask_user_settled 写入 answers 并补 record；重复帧覆盖为最新答案', () => {
    let s = b([]);
    s = reduceEvent(
      s,
      ev('ask_user', {
        id: 'ask_1',
        questions: [
          { question: '选哪个', header: '方案' },
          { question: '还有补充吗' },
        ],
        record: 4,
      }),
    );
    s = reduceEvent(
      s,
      ev('ask_user_settled', { id: 'ask_1', answers: { 选哪个: 'A', 还有补充吗: 'B, C' }, record: 5 }),
    );
    expect(s.blocks[0]?.record).toBe(4);
    expect(s.blocks[0]?.answers).toEqual({ 选哪个: 'A', 还有补充吗: 'B, C' });

    s = reduceEvent(s, ev('ask_user_settled', { id: 'ask_1', answers: { 选哪个: 'B' }, record: 9 }));
    expect(s.blocks[0]?.answers).toEqual({ 选哪个: 'B' });
    expect(s.blocks[0]?.record).toBe(4);
  });

  it('ask_user_settled 忽略非对象 answers/未知 id，非字符串值被丢弃', () => {
    let s = b([]);
    s = reduceEvent(s, ev('ask_user', { id: 'ask_1', questions: [{ question: '选哪个' }] }));
    const pending = s;
    expect(reduceEvent(s, ev('ask_user_settled', { id: 'ask_1', answers: 'A' }))).toBe(pending);
    expect(reduceEvent(s, ev('ask_user_settled', { id: 'ask_1', answers: ['A'] }))).toBe(pending);
    expect(reduceEvent(s, ev('ask_user_settled', { id: 'ask_1', answers: null }))).toBe(pending);
    expect(reduceEvent(s, ev('ask_user_settled', { id: 'nope', answers: { 选哪个: 'A' } }))).toBe(pending);

    s = reduceEvent(
      s,
      ev('ask_user_settled', { id: 'ask_1', answers: { 选哪个: 'A', 脏数据: 42, 空: null } }),
    );
    expect(s.blocks[0]?.answers).toEqual({ 选哪个: 'A' });
  });

  it('回放成对帧：request(record) → settled(record) 还原详情；实时 settled 无 record 也可结算', () => {
    let replay = b([]);
    replay = reduceEvent(
      replay,
      ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: '跑 ls', record: 3 }, 10),
    );
    replay = reduceEvent(
      replay,
      ev('permission_settled', { id: 'perm_1', response: 'allow', record: 4 }, 11),
    );
    replay = reduceEvent(
      replay,
      ev('ask_user', { id: 'ask_1', questions: [{ question: '选哪个' }], record: 5 }, 12),
    );
    replay = reduceEvent(
      replay,
      ev('ask_user_settled', { id: 'ask_1', answers: { 选哪个: 'A' }, record: 6 }, 13),
    );
    expect(replay.blocks).toHaveLength(2);
    expect(replay.blocks[0]).toMatchObject({
      kind: 'permission',
      record: 3,
      permission: { decision: 'allow' },
    });
    expect(replay.blocks[1]).toMatchObject({ kind: 'question', record: 5, answers: { 选哪个: 'A' } });

    // 实时结算：request/settled 都不带 record
    let live = b([]);
    live = reduceEvent(
      live,
      ev('permission_request', { id: 'perm_2', toolName: 'Bash', description: 'x' }, 20),
    );
    live = reduceEvent(
      live,
      ev('permission_settled', { id: 'perm_2', response: 'deny', feedback: '不行' }, 21),
    );
    expect(live.blocks[0]?.record).toBeUndefined();
    expect(live.blocks[0]?.permission).toMatchObject({ decision: 'deny', feedback: '不行' });
  });

  it('旧事件无 record：不伪造 record/decision/feedback/answers', () => {
    let s = b([]);
    s = reduceEvent(s, ev('permission_request', { id: 'perm_1', toolName: 'Bash', description: 'x' }));
    s = reduceEvent(s, ev('ask_user', { id: 'ask_1', questions: [{ question: '选哪个' }] }));
    expect(s.blocks[0]?.record).toBeUndefined();
    expect(s.blocks[1]?.record).toBeUndefined();
    expect(s.blocks[0]?.permission?.decision).toBeUndefined();
    expect(s.blocks[1]?.answers).toBeUndefined();
  });

  it('settled 事件不计入「模型已开始有产出」占位判定', () => {
    expect(isFirstOutputEvent('permission_settled')).toBe(false);
    expect(isFirstOutputEvent('ask_user_settled')).toBe(false);
  });
});

describe('reduceTodos（整表替换）', () => {
  const old = [{ id: 't1', content: '旧', status: 'pending' as const }];

  it('todo_update 整体替换，不做增量合并', () => {
    const next = reduceTodos(
      old,
      ev('todo_update', {
        items: [
          { id: 't2', content: '新一', status: 'in_progress' },
          { id: 't3', content: '新二', status: 'completed' },
        ],
      }),
    );
    expect(next).toHaveLength(2);
    expect(next[0]).toMatchObject({ id: 't2', status: 'in_progress' });
    expect(next.some((x) => x.id === 't1')).toBe(false);
  });

  it('空 items 等于清空', () => {
    expect(reduceTodos(old, ev('todo_update', { items: [] }))).toEqual([]);
  });

  it('状态非法的条目被丢弃，但保留其余', () => {
    const next = reduceTodos(
      old,
      ev('todo_update', {
        items: [
          { id: 'ok', content: '合法', status: 'pending' },
          { id: 'bad', content: '非法', status: 'done' },
        ],
      }),
    );
    expect(next.map((x) => x.id)).toEqual(['ok']);
  });

  it('非 todo_update 事件原样返回', () => {
    expect(reduceTodos(old, ev('stream_text', { text: 'x' }))).toBe(old);
  });
});

describe('reduceEvent（检查点 / 回退 / 用量）', () => {
  it('checkpoint 事件生成检查点块并保留 id', () => {
    const s = reduceEvent(
      emptyStream(),
      ev('checkpoint', { id: 3, recordCount: 7, userText: 'u', ts: 1, files: ['a.ts'] }),
    );
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]?.kind).toBe('checkpoint');
    expect(s.blocks[0]?.checkpoint).toEqual({
      id: 3,
      recordCount: 7,
      userText: 'u',
      ts: 1,
      files: ['a.ts'],
    });
  });

  it('rewind 丢弃该检查点之后的所有块，并在末尾留系统提示', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('checkpoint', { id: 0, recordCount: 2, userText: 'a', ts: 1, files: [] }));
    s = reduceEvent(s, ev('replay_user', { text: '第二轮', record: 2 }));
    s = reduceEvent(s, ev('replay_assistant', { text: '回答' }));
    s = reduceEvent(
      s,
      ev('rewind', { id: 0, mode: 'code_and_conversation', userText: 'a', recordCount: 2 }),
    );
    expect(s.blocks.filter((b) => b.kind === 'checkpoint')).toHaveLength(1);
    expect(s.blocks.some((b) => b.kind === 'user')).toBe(false);
    expect(s.blocks[s.blocks.length - 1]?.kind).toBe('system');
    expect(s.blocks[s.blocks.length - 1]?.text).toContain('已回退到此检查点');
  });

  it('rewind 找不到对应检查点时原样返回（容错）', () => {
    const s = reduceEvent(emptyStream(), ev('replay_user', { text: 'x' }));
    const after = reduceEvent(
      s,
      ev('rewind', { id: 99, mode: 'code_only', userText: '', recordCount: 0 }),
    );
    expect(after).toBe(s);
  });

  it('code_only 回滚不截断时间线（服务端对话未变），只补系统提示', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('checkpoint', { id: 0, recordCount: 2, userText: 'a', ts: 1, files: [] }));
    s = reduceEvent(s, ev('replay_user', { text: '第二轮', record: 2 }));
    s = reduceEvent(s, ev('replay_assistant', { text: '回答' }));
    s = reduceEvent(s, ev('rewind', { id: 0, mode: 'code_only', userText: 'a', recordCount: 2 }));
    // 对话块全保留：只有代码回滚，时间线不该像换了个会话
    expect(s.blocks.filter((b) => b.kind === 'checkpoint')).toHaveLength(1);
    expect(s.blocks.some((b) => b.kind === 'user' && b.text === '第二轮')).toBe(true);
    expect(s.blocks.some((b) => b.kind === 'assistant' && b.text === '回答')).toBe(true);
    expect(s.blocks[s.blocks.length - 1]?.kind).toBe('system');
    expect(s.blocks[s.blocks.length - 1]?.text).toContain('只恢复代码');
  });

  it('replay 帧保留 record 锚点，context_usage 不产生块', () => {
    let s = reduceEvent(emptyStream(), ev('replay_user', { text: 'x', record: 5 }));
    expect(s.blocks[0]?.record).toBe(5);
    s = reduceEvent(s, ev('replay_assistant', { text: 'y', record: 6 }));
    expect(s.blocks[1]?.record).toBe(6);
    s = reduceEvent(s, ev('replay_user', { text: 'z' }));
    expect(s.blocks[2]?.record).toBeUndefined();
    const before = s.blocks.length;
    s = reduceEvent(s, ev('context_usage', { used: 1, window: 2 }));
    expect(s.blocks).toHaveLength(before);
  });

  it('回放 thinking_text 带 record 锚点，合并在同条记录的思考块里并先于正文', () => {
    let s = reduceEvent(emptyStream(), ev('replay_user', { text: '问', record: 0 }));
    s = reduceEvent(s, ev('thinking_text', { text: '先想', record: 1 }));
    s = reduceEvent(s, ev('thinking_text', { text: '再想', record: 1 }));
    s = reduceEvent(s, ev('replay_assistant', { text: '答', record: 1 }));

    expect(s.blocks.map((x) => x.kind)).toEqual(['user', 'thinking', 'assistant']);
    expect(s.blocks[1]).toMatchObject({ kind: 'thinking', text: '先想再想', record: 1 });
    expect(s.blocks[2]).toMatchObject({ kind: 'assistant', text: '答', record: 1 });
  });

  it('回放只带思考块的消息不产生空气泡，且不同记录的思考不合并', () => {
    let s = reduceEvent(emptyStream(), ev('replay_user', { text: '问', record: 0 }));
    // record 1：只有思考块、没有正文 → 服务端不发 replay_assistant
    s = reduceEvent(s, ev('thinking_text', { text: '第一段思考', record: 1 }));
    // record 2：下一条消息同样只有思考块 → 不能与 record 1 粘成同一块
    s = reduceEvent(s, ev('thinking_text', { text: '第二段思考', record: 2 }));
    // record 3：思考 + 工具块、没有正文
    s = reduceEvent(s, ev('thinking_text', { text: '工具前思考', record: 3 }));
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'ReadFile', record: 3 }));

    expect(s.blocks.map((x) => x.kind)).toEqual(['user', 'thinking', 'thinking', 'thinking', 'tool']);
    expect(s.blocks.filter((x) => x.kind === 'thinking').map((x) => x.record)).toEqual([1, 2, 3]);
    expect(s.blocks.filter((x) => x.kind === 'assistant')).toHaveLength(0);
  });

  it('回放的空 replay_assistant 不产生空气泡', () => {
    let s = reduceEvent(emptyStream(), ev('replay_user', { text: '问', record: 0 }));
    s = reduceEvent(s, ev('replay_assistant', { text: '', record: 1 }));
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]?.kind).toBe('user');
  });

  it('compact 事件带指标时生成 block.compact，老事件缺字段时留空', () => {
    const withMetrics = reduceEvent(
      emptyStream(),
      ev('compact', { message: 'Compacted: 9000 -> 3000', summaryChars: 2100, keepCount: 6 }, 3),
    );
    expect(withMetrics.blocks[0]?.kind).toBe('compact');
    expect(withMetrics.blocks[0]?.compact).toEqual({ keepCount: 6, summaryChars: 2100 });

    const legacy = reduceEvent(emptyStream(), ev('compact', { message: '上下文已压缩' }, 4));
    expect(legacy.blocks[0]?.text).toBe('上下文已压缩');
    expect(legacy.blocks[0]?.compact).toBeUndefined();
  });
});

describe('reduceEvent（truncate：编辑/重新生成截断历史）', () => {
  it('丢弃 record >= index 的用户/助手/工具块，保留更早的块且 nextId 不倒退', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('replay_user', { text: '第一问', record: 0 }, 1));
    s = reduceEvent(s, ev('replay_assistant', { text: '第一答', record: 1 }, 2));
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'Bash', args: {}, record: 1 }, 3));
    s = reduceEvent(s, ev('replay_user', { text: '第二问', record: 2 }, 4));
    s = reduceEvent(s, ev('replay_assistant', { text: '第二答', record: 3 }, 5));

    s = reduceEvent(s, ev('truncate', { record: 2 }, 6));
    expect(s.blocks.map((x) => x.kind)).toEqual(['user', 'assistant', 'tool']);
    expect(s.blocks.map((x) => x.record)).toEqual([0, 1, 1]);
    expect(s.blocks.map((x) => x.text)).toEqual(['第一问', '第一答', undefined]);
    expect(s.nextId).toBe(6);

    // 截断后重放同 record 的新内容：旧块已丢，新块接在保留块之后
    s = reduceEvent(s, ev('replay_user', { text: '改写后的问题', record: 2 }, 7));
    expect(s.blocks[s.blocks.length - 1]).toMatchObject({
      kind: 'user',
      text: '改写后的问题',
      record: 2,
    });
  });

  it('检查点按 recordCount 截断：recordCount > index 丢弃，recordCount <= index 保留', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('checkpoint', { id: 0, recordCount: 1, userText: 'a', ts: 1, files: [] }, 1));
    s = reduceEvent(s, ev('replay_user', { text: '问一', record: 0 }, 2));
    s = reduceEvent(s, ev('checkpoint', { id: 1, recordCount: 2, userText: 'b', ts: 2, files: [] }, 3));
    s = reduceEvent(s, ev('replay_user', { text: '问二', record: 2 }, 4));
    s = reduceEvent(s, ev('replay_user', { text: '问三', record: 3 }, 5));
    s = reduceEvent(s, ev('checkpoint', { id: 2, recordCount: 3, userText: 'c', ts: 3, files: [] }, 6));

    s = reduceEvent(s, ev('truncate', { record: 2 }, 7));
    expect(s.blocks.map((x) => x.kind)).toEqual(['checkpoint', 'user', 'checkpoint']);
    expect(s.blocks.filter((x) => x.kind === 'checkpoint').map((x) => x.checkpoint?.id)).toEqual([
      0, 1,
    ]);
    // recordCount === index 的检查点（id=1, recordCount=2）保留
    expect(s.blocks[2]?.checkpoint?.recordCount).toBe(2);
    // record >= index 的用户消息（问二、问三）全部丢弃
    expect(s.blocks.some((x) => x.record === 2 || x.record === 3)).toBe(false);
  });

  it('无匹配块时原样返回，重复截断幂等（返回同一 state 引用）', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('replay_user', { text: '问', record: 0 }, 1));
    s = reduceEvent(s, ev('checkpoint', { id: 0, recordCount: 1, userText: 'a', ts: 1, files: [] }, 2));

    // 没有任何块 >= 5；检查点 recordCount=1 <= 5
    expect(reduceEvent(s, ev('truncate', { record: 5 }, 3))).toBe(s);
    // record=1：user record 0 保留、检查点 recordCount 1 保留
    expect(reduceEvent(s, ev('truncate', { record: 1 }, 4))).toBe(s);

    const once = reduceEvent(s, ev('truncate', { record: 0 }, 5));
    expect(once.blocks).toEqual([]);
    expect(reduceEvent(once, ev('truncate', { record: 0 }, 6))).toBe(once);
  });

  it('缺 record / 非法 record 不改动时间线；无 record 锚点的块不被截断', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('replay_user', { text: '旧回放无锚点' }, 1));
    s = reduceEvent(s, ev('system', { message: '提示' }, 2));
    s = reduceEvent(s, ev('replay_user', { text: '新问题', record: 0 }, 3));

    expect(reduceEvent(s, ev('truncate', {}, 4))).toBe(s);
    expect(reduceEvent(s, ev('truncate', { record: 'bad' }, 5))).toBe(s);

    const cut = reduceEvent(s, ev('truncate', { record: 0 }, 6));
    expect(cut.blocks.map((x) => x.kind)).toEqual(['user', 'system']);
    expect(cut.blocks[0]?.text).toBe('旧回放无锚点');
  });

  it('truncate 后 clear 仍清空时间线（clear 优先）', () => {
    let s = emptyStream();
    s = reduceEvent(s, ev('replay_user', { text: '问', record: 0 }, 1));
    s = reduceEvent(s, ev('truncate', { record: 1 }, 2));
    expect(s.blocks).toHaveLength(1);
    s = reduceEvent(s, ev('clear', {}, 3));
    expect(s.blocks).toEqual([]);
  });

  it('切掉截断点之后的实时无锚点块（流式助手/工具），避免旧轮次残留', () => {
    let s = emptyStream();
    // 历史回放：带 record 锚点
    s = reduceEvent(s, ev('replay_user', { text: '第一问', record: 0 }, 1));
    s = reduceEvent(s, ev('replay_assistant', { text: '第一答', record: 1 }, 2));
    // 新发送的实时轮次：replay_user 带 record，助手/工具来自实时流没有 record
    s = reduceEvent(s, ev('replay_user', { text: '第二问', record: 2 }, 3));
    s = reduceEvent(s, ev('stream_text', { text: '第二答（流式）' }, 4));
    s = reduceEvent(s, ev('tool_use', { toolId: 't1', toolName: 'Bash', args: {} }, 5));
    expect(s.blocks.map((x) => x.kind)).toEqual(['user', 'assistant', 'user', 'assistant', 'tool']);

    // 编辑「第二问」(record 2)：切到实时用户块为止，其后无锚点的助手/工具块一并丢弃
    s = reduceEvent(s, ev('truncate', { record: 2 }, 6));
    expect(s.blocks.map((x) => x.kind)).toEqual(['user', 'assistant']);
    expect(s.blocks.map((x) => x.text)).toEqual(['第一问', '第一答']);

    // 编辑实时第一问（record 0）：其后所有实时块都丢弃，时间线清空
    let live = emptyStream();
    live = reduceEvent(live, ev('replay_user', { text: '实时提问', record: 0 }, 1));
    live = reduceEvent(live, ev('stream_text', { text: '实时回答' }, 2));
    live = reduceEvent(live, ev('tool_use', { toolId: 't2', toolName: 'ReadFile', args: {} }, 3));
    expect(reduceEvent(live, ev('truncate', { record: 0 }, 4)).blocks).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 块级时间戳：来自事件信封 ts，供消息元信息显示 HH:mm；缺失/0 不写字段
// ---------------------------------------------------------------------------

describe('reduceEvent 块级时间戳（ts）', () => {
  function evTs(
    type: EventType,
    data: Record<string, unknown>,
    ts: number,
    seq = 1,
  ): Envelope {
    return { type, seq, sessionId: 's1', ts, data };
  }

  it('用户/助手/错误/系统等创建的块带上信封 ts', () => {
    let s = reduceEvent(emptyStream(), evTs('replay_user', { text: '问' }, 1_700_000_001_000, 1));
    s = reduceEvent(s, evTs('replay_assistant', { text: '答' }, 1_700_000_002_000, 2));
    s = reduceEvent(s, evTs('error', { message: '炸了' }, 1_700_000_003_000, 3));
    s = reduceEvent(s, evTs('system', { message: '提示' }, 1_700_000_004_000, 4));
    s = reduceEvent(s, evTs('retry', { reason: '限流', waitMs: 2000 }, 1_700_000_005_000, 5));
    s = reduceEvent(
      s,
      evTs('permission_request', { id: 'p1', toolName: 'Bash', description: 'x' }, 1_700_000_006_000, 6),
    );
    s = reduceEvent(
      s,
      evTs('ask_user', { id: 'q1', questions: [{ question: '选哪个' }] }, 1_700_000_007_000, 7),
    );

    expect(s.blocks.map((x) => x.kind)).toEqual([
      'user',
      'assistant',
      'error',
      'system',
      'retry',
      'permission',
      'question',
    ]);
    expect(s.blocks.map((x) => x.ts)).toEqual([
      1_700_000_001_000,
      1_700_000_002_000,
      1_700_000_003_000,
      1_700_000_004_000,
      1_700_000_005_000,
      1_700_000_006_000,
      1_700_000_007_000,
    ]);
  });

  it('流式合并/追加保持首块 ts：后续 delta 不覆盖已创建块的 ts', () => {
    let s = reduceEvent(emptyStream(), evTs('thinking_text', { text: '想' }, 1000, 1));
    s = reduceEvent(s, evTs('thinking_text', { text: '再想' }, 2000, 2));
    s = reduceEvent(s, evTs('stream_text', { text: '你' }, 3000, 3));
    s = reduceEvent(s, evTs('stream_text', { text: '好' }, 4000, 4));

    expect(s.blocks).toHaveLength(2);
    expect(s.blocks[0]).toMatchObject({ kind: 'thinking', text: '想再想', ts: 1000 });
    expect(s.blocks[1]).toMatchObject({ kind: 'assistant', text: '你好', ts: 3000 });
  });

  it('工具块保留 tool_use 的 ts：tool_result / tool_output_chunk / file_change 不覆盖', () => {
    let s = reduceEvent(
      emptyStream(),
      evTs('tool_use', { toolId: 't1', toolName: 'Bash', args: {} }, 1111, 1),
    );
    s = reduceEvent(s, evTs('tool_output_chunk', { toolId: 't1', chunk: 'a' }, 2222, 2));
    s = reduceEvent(s, evTs('tool_result', { toolId: 't1', output: 'a', elapsed: 3 }, 3333, 3));
    s = reduceEvent(
      s,
      evTs('file_change', { path: 'a.ts', kind: 'modify', before: '', after: 'x', toolId: 't1' }, 4444, 4),
    );
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]?.ts).toBe(1111);

    // 没有先到 tool_use（重连/回放缺帧）时，由 tool_result 创建块则用其 ts
    const onlyResult = reduceEvent(
      emptyStream(),
      evTs('tool_result', { toolId: 't2', toolName: 'ReadFile', output: 'x' }, 5555, 5),
    );
    expect(onlyResult.blocks[0]?.ts).toBe(5555);
  });

  it('ts 为 0、缺失或非法时不写 ts 字段（避免界面显示 00:00）', () => {
    const zero = reduceEvent(emptyStream(), evTs('stream_text', { text: 'a' }, 0));
    expect(zero.blocks[0]?.ts).toBeUndefined();
    expect('ts' in (zero.blocks[0] ?? {})).toBe(false);

    const missing = reduceEvent(emptyStream(), {
      type: 'replay_user',
      seq: 1,
      sessionId: 's1',
      data: { text: 'b' },
    } as unknown as Envelope);
    expect('ts' in (missing.blocks[0] ?? {})).toBe(false);

    const dirty = reduceEvent(emptyStream(), evTs('replay_assistant', { text: 'c' }, Number.NaN));
    expect('ts' in (dirty.blocks[0] ?? {})).toBe(false);
  });

  it('回放的纯图片用户消息与只读历史同样带 ts', () => {
    const s = reduceEvent(
      emptyStream(),
      evTs(
        'replay_user',
        { text: '', images: [{ media_type: 'image/png', data: 'aGk=' }], record: 2 },
        1_700_000_010_000,
        1,
      ),
    );
    expect(s.blocks).toHaveLength(1);
    expect(s.blocks[0]).toMatchObject({ kind: 'user', ts: 1_700_000_010_000, record: 2 });
  });
});
