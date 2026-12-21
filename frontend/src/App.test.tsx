import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import App, { decisionsFromHistory, findRecordElement } from './App';
import { Timeline } from './components/Timeline';
import type { Block } from './stores/reduce';
import { useSessionStore } from './stores/session';
import { useStreamStore } from './stores/stream';
import { useUiStore } from './stores/ui';
import { ApiError } from './lib/api';
import type { HistoryResponse, SettleResult } from './lib/api';
import type { Envelope, SessionInfo, UsageReport } from './types/protocol';

/** 复刻 Mantine 9.9 的 ScrollArea 结构：viewport > content > Stack > 块。 */
function viewportWithRecords(records: number[]): HTMLElement {
  const viewport = document.createElement('div');
  viewport.className = 'mantine-ScrollArea-viewport';
  const content = document.createElement('div');
  content.className = 'mantine-ScrollArea-content';
  const stack = document.createElement('div');
  stack.className = 'mantine-Stack-root';
  for (const record of records) {
    const el = document.createElement('div');
    el.setAttribute('data-record', String(record));
    stack.append(el);
  }
  content.append(stack);
  viewport.append(content);
  return viewport;
}

describe('findRecordElement（搜索跳转按 data-record 定位）', () => {
  it('在 content > Stack 结构里命中目标块，而不是按子节点序号取', () => {
    const viewport = viewportWithRecords([0, 2]);
    const target = viewport.querySelector('[data-record="2"]');
    expect(target).not.toBeNull();
    expect(findRecordElement(viewport, 2)).toBe(target);
    // 旧实现按序号取会拿到整个 Stack（index 0）或 undefined（index ≥1）
    expect(findRecordElement(viewport, 2)).not.toBe(viewport.firstElementChild);
  });

  it('记录不存在（更早或未渲染）返回 null', () => {
    expect(findRecordElement(viewportWithRecords([0, 2]), 5)).toBeNull();
  });

  it('viewport 缺失时返回 null', () => {
    expect(findRecordElement(null, 2)).toBeNull();
  });
});

describe('Timeline 块根节点上的 data-record', () => {
  function block(partial: Partial<Block> & Pick<Block, 'kind'>): Block {
    return { id: partial.id ?? 'x', ...partial } as Block;
  }

  it('有 record 的块带 data-record，无 record 的块不带', () => {
    const { container } = render(
      <MantineProvider env="test">
        <Timeline
          blocks={[
            block({ id: 'u1', kind: 'user', text: '你好', record: 0 }),
            block({ id: 'a1', kind: 'assistant', text: '在', record: 2 }),
            block({ id: 'c1', kind: 'system', text: '无记录块' }),
          ]}
        />
      </MantineProvider>,
    );
    expect(container.querySelectorAll('[data-record]').length).toBe(2);
    const second = container.querySelector('[data-record="2"]');
    expect(second).not.toBeNull();
    expect(second?.getAttribute('data-block-id')).toBe('a1');
  });
});

// ---------------------------------------------------------------------------
// M6-B 契约集成：历史映射 / 审批与追问 / 右面板 / 状态栏 / 观察窗 / Ctrl+K
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  api: null as any,
  connections: [] as any[],
  sendUpResult: true,
}));

vi.mock('./lib/connection', () => {
  class FakeConnection {
    opts: {
      onEvent?: (env: any) => void;
      onStatus?: (status: string) => void;
      onResync?: () => void;
    };
    started = false;
    startedWith: number | null = null;
    stopped = false;
    sent: any[] = [];
    constructor(opts: FakeConnection['opts']) {
      this.opts = opts;
      h.connections.push(this);
    }
    start(initial?: number) {
      this.started = true;
      this.startedWith = initial ?? null;
      this.opts.onStatus?.('open');
    }
    stop() {
      this.stopped = true;
    }
    reconnect() {}
    sendUp(payload: any) {
      this.sent.push(payload);
      return h.sendUpResult;
    }
  }
  return { Connection: FakeConnection };
});

vi.mock('./lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/api')>();
  return { ...actual, createApi: () => h.api };
});

const ORIGINAL_WIDTH = window.innerWidth;

function setWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 900 });
  window.dispatchEvent(new Event('resize'));
}

let seq = 0;

function ev(type: Envelope['type'], data: Record<string, unknown>): Envelope {
  seq += 1;
  return { type, seq, sessionId: 's-1', ts: 1_700_000_000_000 + seq, data };
}

let historyFixture: HistoryResponse;
let usageFixture: UsageReport;
let sessionsFixture: SessionInfo[];
let settleImpl: (id: string, decision: string, feedback?: string) => Promise<SettleResult>;

function latestConn(): any {
  return h.connections[h.connections.length - 1];
}

function cardFor(toolName: string): HTMLElement {
  const card = screen
    .getAllByTestId('approval-card')
    .find((el) => within(el).queryAllByText(toolName).length > 0);
  if (!card) throw new Error(`找不到 ${toolName} 的审批卡`);
  return card;
}

async function renderApp(): Promise<void> {
  render(<App />);
  await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-1'));
  await waitFor(() => expect(latestConn()?.started).toBe(true));
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem('mewcode.token', 'test-token');
  window.history.replaceState(null, '', '/');
  setWidth(1280);
  seq = 0;
  useSessionStore.setState({ token: '', sessions: [], currentId: null, healthy: false, todos: [] });
  useStreamStore.getState().reset();
  useUiStore.setState({
    phase: 'idle',
    commands: [],
    lastError: null,
    usage: null,
    usageTotals: { input: 0, output: 0 },
    usageTurns: [],
    contextUsage: null,
  });
  h.connections.length = 0;
  h.sendUpResult = true;
  historyFixture = { sessionId: 's-1', seq: 0, events: [] };
  usageFixture = { turns: [], totals: { input: 0, output: 0 } };
  sessionsFixture = [{ sessionId: 's-1', title: '契约会话', current: true }];
  settleImpl = async () => ({ ok: true });
  h.api = {
    listSessions: vi.fn(async () => sessionsFixture),
    healthz: vi.fn(async () => ({ ok: true })),
    listApprovals: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
    createSession: vi.fn(async () => ({ sessionId: 's-new', seq: 0 })),
    activateSession: vi.fn(async (sessionId: string) => ({ sessionId, seq: 0 })),
    sendMessage: vi.fn(async () => undefined),
    settleApproval: vi.fn((id: string, response: string, feedback?: string) => settleImpl(id, response, feedback)),
    history: vi.fn(async (sessionId: string) => ({ ...historyFixture, sessionId })),
    listCheckpoints: vi.fn(async () => []),
    previewCheckpoint: vi.fn(async () => ({ userText: '', recordCount: 0, files: [] })),
    rewindSession: vi.fn(async () => ({ changedFiles: [], truncatedRecords: 0 })),
    search: vi.fn(async () => []),
    usage: vi.fn(async () => usageFixture),
    patchSession: vi.fn(async (sessionId: string, patch: Partial<SessionInfo>) => {
      const existing = sessionsFixture.find((s) => s.sessionId === sessionId) ?? {
        sessionId,
        title: '新会话',
        messageCount: 0,
        updatedAt: 0,
        current: sessionId === useSessionStore.getState().currentId,
      };
      const merged: SessionInfo = { ...existing, ...patch };
      // 与后端一致：archived 与 pinned 互斥（显式修改的那个优先）。
      if (patch.archived === true) merged.pinned = false;
      if (patch.pinned === true) merged.archived = false;
      if (typeof patch.title === 'string' && patch.title.trim() === '') delete merged.title;
      sessionsFixture = sessionsFixture.some((s) => s.sessionId === sessionId)
        ? sessionsFixture.map((s) => (s.sessionId === sessionId ? { ...s, ...merged } : s))
        : [...sessionsFixture, merged];
      return merged;
    }),
    deleteSession: vi.fn(async (sessionId: string) => {
      if (sessionId === 's-1') {
        sessionsFixture = [
          { sessionId: 's-new', title: '新会话', messageCount: 0, updatedAt: 0, current: true },
        ];
        return { ok: true, deleted: true, currentSessionId: 's-new' };
      }
      sessionsFixture = sessionsFixture.filter((s) => s.sessionId !== sessionId);
      return { ok: true, deleted: true };
    }),
    listFiles: vi.fn(async () => []),
  };
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  setWidth(ORIGINAL_WIDTH);
});

describe('decisionsFromHistory（历史结算记录 → 前端决策）', () => {
  it('保留 allowAlways / deny，其余历史值按 allow；已结算追问 → settled', () => {
    expect(decisionsFromHistory(undefined, undefined)).toEqual({});
    expect(
      decisionsFromHistory(
        { a: 'allow', b: 'deny', c: 'allowAlways', d: 'mystery' },
        { q1: 'answered', q2: 'answered' },
      ),
    ).toEqual({ a: 'allow', b: 'deny', c: 'allowAlways', d: 'allow', q1: 'settled', q2: 'settled' });
  });
});

describe('App 历史回放：审批/追问结算态 + 右面板 + 状态栏', () => {
  it('历史回放重建步骤/文件/上下文/逐轮用量，并按 settle 记录置灰卡片', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 10,
      events: [
        ev('permission_request', { id: 'p-deny', toolName: 'Bash', description: '删除临时文件' }),
        ev('permission_request', { id: 'p-always', toolName: 'WriteTool', description: '写文件' }),
        ev('permission_request', { id: 'p-plain', toolName: 'EditTool', description: '改文件' }),
        ev('ask_user', { id: 'q-1', questions: [{ question: '选哪个？', header: '方案', options: ['甲', '乙'] }] }),
        ev('tool_use', { toolId: 't-1', toolName: 'WriteFile', args: { file_path: 'src/a.ts' } }),
        ev('tool_result', { toolId: 't-1', output: 'ok', elapsed: 500 }),
        ev('file_change', { toolId: 't-1', path: 'src/a.ts', kind: 'create', before: '', after: 'x\ny\n' }),
        ev('context_usage', { used: 50_000, window: 200_000 }),
        ev('usage', { inputTokens: 1000, outputTokens: 200 }),
      ],
      settledPermissions: { 'p-deny': 'deny', 'p-always': 'allowAlways', 'p-plain': 'unknown' },
      settledQuestions: { 'q-1': 'answered' },
    };
    usageFixture = {
      turns: [
        { turn: 1, input: 1000, output: 200 },
        { turn: 2, input: 2000, output: 400 },
      ],
      totals: { input: 3000, output: 600 },
    };
    await renderApp();

    await waitFor(() => expect(screen.getAllByTestId('approval-card')).toHaveLength(3));
    expect(cardFor('Bash')).toHaveAttribute('data-state', 'deny');
    expect(within(cardFor('Bash')).getByText('已拒绝')).toBeInTheDocument();
    expect(cardFor('WriteTool')).toHaveAttribute('data-state', 'allowAlways');
    expect(within(cardFor('WriteTool')).getByText('已允许（始终）')).toBeInTheDocument();
    expect(cardFor('EditTool')).toHaveAttribute('data-state', 'allow');
    expect(within(cardFor('EditTool')).getByText('已允许')).toBeInTheDocument();

    const question = screen.getByTestId('question-card');
    expect(question).toHaveAttribute('data-state', 'settled');
    expect(within(question).getByText('回答已提交')).toBeInTheDocument();
    expect(within(question).queryByRole('radio')).toBeNull();

    const panel = screen.getByTestId('right-panel');
    // 步骤：工具块从历史回放重建
    await waitFor(() => expect(within(panel).getAllByTestId('step-item')).toHaveLength(1));
    const step = within(panel).getByTestId('step-item');
    expect(step).toHaveAttribute('data-status', 'done');
    expect(step.textContent).toContain('WriteFile');
    expect(step.textContent).toContain('src/a.ts');
    expect(step.textContent).toContain('500ms');

    // 文件：create（before 为空）全部算新增；点击展开 DiffView
    fireEvent.click(within(panel).getByTestId('panel-tab-files'));
    await waitFor(() => expect(within(panel).getAllByTestId('file-item')).toHaveLength(1));
    const file = within(panel).getByTestId('file-item');
    expect(file).toHaveAttribute('data-kind', 'create');
    expect(within(file).getByText('src/a.ts')).toBeInTheDocument();
    expect(within(file).getByText('+2')).toBeInTheDocument();
    expect(within(file).getByText('-0')).toBeInTheDocument();
    fireEvent.click(within(file).getByRole('button'));
    await waitFor(() => expect(within(panel).getByTestId('file-diff')).toBeInTheDocument());

    // 上下文：占用百分比、本轮/累计用量、逐轮用量
    fireEvent.click(within(panel).getByTestId('panel-tab-context'));
    await waitFor(() => expect(within(panel).getAllByTestId('usage-turn')).toHaveLength(2));
    expect(within(panel).getByTestId('panel-context-percent')).toHaveTextContent('25%');
    expect(within(panel).getByTestId('turns-count')).toHaveTextContent('2');
    const turns = within(panel).getAllByTestId('usage-turn');
    expect(turns[0]!.textContent).toContain('#1');
    expect(turns[0]!.textContent).toContain('1.0k');
    expect(turns[0]!.textContent).toContain('200');
    expect(turns[1]!.textContent).toContain('#2');
    expect(turns[1]!.textContent).toContain('2.0k');
    expect(turns[1]!.textContent).toContain('400');

    // 状态栏默认紧凑，但保留 usage / usage-totals / context-bar / context-percent 锚点与语义
    const bar = screen.getByTestId('status-bar');
    expect(bar).toHaveAttribute('data-expanded', 'false');
    expect(within(bar).getByTestId('usage')).toHaveTextContent('本轮 ↑1000 ↓200');
    expect(within(bar).getByTestId('usage-totals')).toHaveTextContent('累计 ↑3.0k ↓600');
    expect(within(bar).getByTestId('context-percent')).toHaveTextContent('25%');
    const progress = within(bar).getByRole('progressbar', { name: '上下文占用' });
    expect(progress).toHaveAttribute('aria-valuenow', '25');
  });
});

describe('App 审批契约（ApprovalCard ↔ handleDecide ↔ settleApproval）', () => {
  it('允许一次 / 拒绝带反馈 / 409→settled / 非 409 回滚并重试 / 抛 409 也按已结算', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 5,
      events: [
        ev('permission_request', { id: 'p1', toolName: 'ToolP1', description: '允许一次成功' }),
        ev('permission_request', { id: 'p2', toolName: 'ToolP2', description: '拒绝带反馈' }),
        ev('permission_request', { id: 'p3', toolName: 'ToolP3', description: '409 已结算' }),
        ev('permission_request', { id: 'p4', toolName: 'ToolP4', description: '网络失败回滚' }),
        ev('permission_request', { id: 'p5', toolName: 'ToolP5', description: '409 抛异常也按已结算' }),
      ],
    };
    let releaseP1!: (result: SettleResult) => void;
    let p4Attempts = 0;
    settleImpl = async (id) => {
      if (id === 'p1') {
        return new Promise<SettleResult>((resolve) => {
          releaseP1 = resolve;
        });
      }
      if (id === 'p3') return { ok: false, reason: 'already_settled' };
      if (id === 'p4') {
        p4Attempts += 1;
        if (p4Attempts === 1) throw new Error('boom');
        return { ok: true };
      }
      if (id === 'p5') throw new ApiError(409, 'already_settled');
      return { ok: true };
    };
    await renderApp();
    await waitFor(() => expect(screen.getAllByTestId('approval-card')).toHaveLength(5));

    // 1) 允许一次：提交中保持 pending（乐观决策不提前结算），成功后 allow
    fireEvent.click(within(cardFor('ToolP1')).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(h.api.settleApproval).toHaveBeenCalledWith('p1', 'allow', undefined));
    expect(cardFor('ToolP1')).toHaveAttribute('data-state', 'pending');
    expect(within(cardFor('ToolP1')).getByTestId('approval-busy')).toBeInTheDocument();
    releaseP1({ ok: true });
    await waitFor(() => expect(cardFor('ToolP1')).toHaveAttribute('data-state', 'allow'));
    expect(within(cardFor('ToolP1')).getByText('已允许')).toBeInTheDocument();

    // 2) 拒绝带反馈：反馈透传给 settleApproval，成功后展示反馈
    fireEvent.click(within(cardFor('ToolP2')).getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(within(cardFor('ToolP2')).getByTestId('approval-reject')).toBeInTheDocument());
    fireEvent.change(within(cardFor('ToolP2')).getByRole('textbox'), { target: { value: '改用只读检查' } });
    fireEvent.click(within(cardFor('ToolP2')).getByRole('button', { name: '确认拒绝' }));
    await waitFor(() => expect(h.api.settleApproval).toHaveBeenCalledWith('p2', 'deny', '改用只读检查'));
    await waitFor(() => expect(cardFor('ToolP2')).toHaveAttribute('data-state', 'deny'));
    expect(within(cardFor('ToolP2')).getByText('已拒绝')).toBeInTheDocument();
    expect(within(cardFor('ToolP2')).getByTestId('approval-feedback')).toHaveTextContent('改用只读检查');

    // 3) 409 以 {ok:false, reason:'already_settled'} 返回 → 收敛为 settled，不报错
    fireEvent.click(within(cardFor('ToolP3')).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(cardFor('ToolP3')).toHaveAttribute('data-state', 'settled'));
    expect(within(cardFor('ToolP3')).getByText('已处理')).toBeInTheDocument();

    // 4) 非 409 失败：回滚乐观决策、卡片行内报错、lastError 记录；重试成功
    fireEvent.click(within(cardFor('ToolP4')).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(within(cardFor('ToolP4')).getByTestId('approval-error')).toHaveTextContent('提交失败：boom'));
    expect(cardFor('ToolP4')).toHaveAttribute('data-state', 'pending');
    expect(useUiStore.getState().lastError).toBe('审批提交失败：boom');
    fireEvent.click(within(cardFor('ToolP4')).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(cardFor('ToolP4')).toHaveAttribute('data-state', 'allow'));
    expect(p4Attempts).toBe(2);

    // 5) 抛 ApiError(409)：错误消息含 409/already_settled → 视作已处理
    fireEvent.click(within(cardFor('ToolP5')).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(cardFor('ToolP5')).toHaveAttribute('data-state', 'settled'));
    expect(within(cardFor('ToolP5')).getByText('已处理')).toBeInTheDocument();
  });
});

describe('App 追问契约（QuestionCard ↔ handleAnswer ↔ WS 帧）', () => {
  it('WS 发送失败返回 false：卡片保持展开并提示；恢复后提交成功折叠为摘要', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 1,
      events: [
        ev('ask_user', {
          id: 'q-1',
          questions: [{ question: '选哪个？', header: '方案', options: ['甲', '乙'] }],
        }),
      ],
    };
    await renderApp();
    const card = await screen.findByTestId('question-card');
    expect(card).toHaveAttribute('data-state', 'open');

    h.sendUpResult = false;
    fireEvent.click(within(card).getByRole('radio', { name: '甲' }));
    fireEvent.click(within(card).getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(within(card).getByTestId('question-error')).toHaveTextContent('答案未能发送，请检查连接后重试'),
    );
    expect(card).toHaveAttribute('data-state', 'open');
    expect(useUiStore.getState().lastError).toBe('连接已断开，答案还没发出——等顶部显示"已连接"后再点提交');
    expect(latestConn().sent).toHaveLength(1);

    h.sendUpResult = true;
    fireEvent.click(within(card).getByRole('button', { name: '提交' }));
    await waitFor(() => expect(card).toHaveAttribute('data-state', 'submitted'));
    expect(within(card).queryByTestId('question-error')).toBeNull();
    expect(within(card).getByTestId('question-summary')).toBeInTheDocument();
    expect(within(card).getByTestId('question-summary-answer')).toHaveTextContent('甲');
    const sent = latestConn().sent as Array<{ type: string; data: { id: string; answers: Record<string, string> } }>;
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual({ type: 'ask_user_response', data: { id: 'q-1', answers: { '选哪个？': '甲' } } });
    expect(sent[1]).toEqual(sent[0]);
  });
});

describe('App 实时事件与快捷键', () => {
  it('新工具/文件/待办事件实时反映到右面板；Ctrl+K 聚焦侧栏搜索框', async () => {
    await renderApp();
    const panel = screen.getByTestId('right-panel');
    expect(within(panel).queryAllByTestId('step-item')).toHaveLength(0);
    expect(within(panel).queryByTestId('panel-tab-todos')).toBeNull();

    const conn = latestConn();
    act(() => {
      conn.opts.onEvent?.(ev('tool_use', { toolId: 'live-1', toolName: 'Bash', args: { command: 'npm test' } }));
    });
    await waitFor(() => expect(within(panel).getAllByTestId('step-item')).toHaveLength(1));
    expect(within(panel).getByTestId('step-item')).toHaveAttribute('data-status', 'running');
    expect(within(panel).getByTestId('step-item').textContent).toContain('npm test');
    expect(within(panel).getByTestId('panel-badge-steps')).toHaveTextContent('1');

    act(() => {
      conn.opts.onEvent?.(ev('tool_result', { toolId: 'live-1', output: 'ok', elapsed: 1200 }));
      conn.opts.onEvent?.(
        ev('file_change', {
          toolId: 'live-1',
          path: 'src/live.ts',
          kind: 'modify',
          before: 'a\nb\n',
          after: 'a\nc\nd\n',
        }),
      );
      conn.opts.onEvent?.(
        ev('todo_update', { items: [{ id: 'todo-1', content: '补测试', status: 'in_progress' }] }),
      );
    });
    await waitFor(() => expect(within(panel).getByTestId('step-item')).toHaveAttribute('data-status', 'done'));
    expect(within(panel).getByTestId('step-item').textContent).toContain('1.2s');
    expect(within(panel).getByTestId('panel-badge-files')).toHaveTextContent('1');
    expect(within(panel).getByTestId('panel-tab-todos')).toBeInTheDocument();
    expect(within(panel).getByTestId('panel-badge-todos')).toHaveTextContent('1');

    fireEvent.click(within(panel).getByTestId('panel-tab-files'));
    await waitFor(() => expect(within(panel).getAllByTestId('file-item')).toHaveLength(1));
    const file = within(panel).getByTestId('file-item');
    expect(file).toHaveAttribute('data-kind', 'modify');
    expect(within(file).getByText('+2')).toBeInTheDocument();
    expect(within(file).getByText('-1')).toBeInTheDocument();

    fireEvent.click(within(panel).getByTestId('panel-tab-todos'));
    await waitFor(() => expect(within(panel).getByTestId('todo-panel')).toBeInTheDocument());
    expect(within(panel).getByTestId('todo-item')).toHaveTextContent('补测试');

    // Ctrl+K：即使当前焦点在输入框，也把焦点交给侧栏搜索框
    const composer = screen.getByTestId('composer-input');
    (composer as HTMLElement).focus();
    fireEvent.keyDown(composer, { key: 'k', ctrlKey: true });
    expect(screen.getByPlaceholderText('搜索历史消息')).toHaveFocus();
  });
});

describe('App 面板开关与观察窗', () => {
  it('观察窗只读：右面板与状态栏均可切换，状态持久化到 localStorage', async () => {
    window.history.replaceState(null, '', '/?observe=1&session=s-1');
    await renderApp();
    await waitFor(() => expect(screen.getByTestId('observe-footer')).toBeInTheDocument());
    expect(screen.queryByTestId('composer-input')).toBeNull();
    expect(screen.getByTestId('readonly-badge')).toBeInTheDocument();

    // 右面板：宽屏默认展开；关闭/再开都写 localStorage
    expect(screen.getByTestId('right-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    await waitFor(() => expect(screen.queryByTestId('right-panel')).toBeNull());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('0');
    fireEvent.click(screen.getByTestId('toggle-panel'));
    await waitFor(() => expect(screen.getByTestId('right-panel')).toBeInTheDocument());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('1');

    // 状态栏：默认紧凑；展开/收起并持久化
    expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'false');
    fireEvent.click(screen.getByTestId('statusbar-toggle'));
    await waitFor(() => expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'true'));
    expect(window.localStorage.getItem('mew.statusbar.expanded')).toBe('1');
    fireEvent.click(screen.getByTestId('statusbar-toggle'));
    await waitFor(() => expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'false'));
    expect(window.localStorage.getItem('mew.statusbar.expanded')).toBe('0');
  });

  it('窄屏（宽 900）默认收起右面板；头部开关可展开并持久化', async () => {
    setWidth(900);
    await renderApp();
    expect(screen.queryByTestId('right-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    await waitFor(() => expect(screen.getByTestId('right-panel')).toBeInTheDocument());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('1');
  });
});

describe('App 会话切换：用量/上下文/逐轮用量按新会话重建', () => {
  it('切到会话二后重新拉历史与用量，上下文占用与逐轮列表换成会话二的，旧步骤不残留', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '会话一' },
      { sessionId: 's-2', title: '会话二' },
    ];
    const historyFor: Record<string, HistoryResponse> = {
      's-1': {
        sessionId: 's-1',
        seq: 2,
        events: [
          ev('context_usage', { used: 10_000, window: 100_000 }),
          ev('usage', { inputTokens: 500, outputTokens: 100 }),
          ev('tool_use', { toolId: 't1', toolName: 'Bash', args: { command: 'ls' } }),
          ev('tool_result', { toolId: 't1', output: 'ok' }),
        ],
      },
      's-2': {
        sessionId: 's-2',
        seq: 3,
        events: [
          ev('context_usage', { used: 75_000, window: 100_000 }),
          ev('usage', { inputTokens: 900, outputTokens: 300 }),
        ],
      },
    };
    const usageFor: Record<string, UsageReport> = {
      's-1': { turns: [{ turn: 1, input: 500, output: 100 }], totals: { input: 500, output: 100 } },
      's-2': { turns: [{ turn: 1, input: 900, output: 300 }], totals: { input: 900, output: 300 } },
    };
    h.api.history.mockImplementation(async (id: string) => historyFor[id]!);
    h.api.usage.mockImplementation(async (id: string) => usageFor[id]!);

    await renderApp();
    const panel = screen.getByTestId('right-panel');
    fireEvent.click(within(panel).getByTestId('panel-tab-context'));
    await waitFor(() => expect(within(panel).getAllByTestId('usage-turn')).toHaveLength(1));
    expect(within(panel).getByTestId('panel-context-percent')).toHaveTextContent('10%');
    expect(within(panel).getByTestId('usage-turn').textContent).toContain('500');
    expect(within(screen.getByTestId('status-bar')).getByTestId('usage')).toHaveTextContent('本轮 ↑500 ↓100');

    const target = screen.getAllByTestId('session-item').find((el) => el.textContent?.includes('会话二'));
    expect(target).toBeTruthy();
    fireEvent.click(target!);

    await waitFor(() => expect(h.api.activateSession).toHaveBeenCalledWith('s-2'));
    await waitFor(() => expect(within(panel).getByTestId('panel-context-percent')).toHaveTextContent('75%'));
    await waitFor(() => expect(within(panel).getAllByTestId('usage-turn')).toHaveLength(1));
    expect(within(panel).getByTestId('usage-turn').textContent).toContain('900');
    expect(within(panel).getByTestId('usage-turn').textContent).toContain('300');
    expect(within(screen.getByTestId('status-bar')).getByTestId('usage')).toHaveTextContent('本轮 ↑900 ↓300');
    expect(within(screen.getByTestId('status-bar')).getByTestId('usage-totals')).toHaveTextContent(
      '累计 ↑900 ↓300',
    );

    fireEvent.click(within(panel).getByTestId('panel-tab-steps'));
    await waitFor(() => expect(within(panel).queryAllByTestId('step-item')).toHaveLength(0));
  });
});

describe('App 会话管理：侧栏重命名/置顶/归档/删除接通后端', () => {
  function rowOf(sessionId: string): HTMLElement {
    const row = document.querySelector<HTMLElement>(
      `[data-testid="session-row"][data-session-id="${sessionId}"]`,
    );
    if (!row) throw new Error(`找不到会话行 ${sessionId}`);
    return row;
  }

  async function chooseMenu(sessionId: string, item: string): Promise<HTMLElement> {
    fireEvent.click(within(rowOf(sessionId)).getByTestId('session-menu'));
    return screen.findByTestId(item);
  }

  it('重命名、置顶、归档后按服务端返回更新侧栏；归档组默认折叠可展开', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '契约会话', current: true },
      { sessionId: 's-2', title: '会话二', messageCount: 2, updatedAt: 1_700_000_000_100 },
    ];
    await renderApp();

    // 重命名：Enter 提交 → PATCH，行内标题更新
    fireEvent.click(await chooseMenu('s-2', 'session-menu-rename'));
    const input = await screen.findByTestId('session-rename-input');
    fireEvent.change(input, { target: { value: '改过的名字' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(h.api.patchSession).toHaveBeenCalledWith('s-2', { title: '改过的名字' }));
    await waitFor(() => expect(rowOf('s-2')).toHaveTextContent('改过的名字'));
    expect(screen.queryByTestId('session-rename-input')).toBeNull();

    // 置顶：PATCH pinned，出现「置顶」分组且 s-2 排到 s-1 前面
    fireEvent.click(await chooseMenu('s-2', 'session-menu-pin'));
    await waitFor(() => expect(h.api.patchSession).toHaveBeenCalledWith('s-2', { pinned: true }));
    await waitFor(() => expect(screen.getByText('置顶')).toBeInTheDocument());
    expect(screen.getAllByTestId('session-row')[0]).toHaveAttribute('data-session-id', 's-2');

    // 归档：PATCH archived（服务端同时清 pinned），进入默认折叠的「已归档」组
    fireEvent.click(await chooseMenu('s-2', 'session-menu-archive'));
    await waitFor(() => expect(h.api.patchSession).toHaveBeenCalledWith('s-2', { archived: true }));
    const archivedToggle = await screen.findByTestId('archived-toggle');
    expect(archivedToggle).toHaveTextContent('已归档');
    expect(archivedToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('改过的名字')).not.toBeInTheDocument();
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();

    fireEvent.click(archivedToggle);
    await waitFor(() => expect(archivedToggle).toHaveAttribute('aria-expanded', 'true'));
    expect(await screen.findByText('改过的名字')).toBeInTheDocument();
  });

  it('删除当前会话：确认后切换到服务端新建会话并重新加载历史', async () => {
    sessionsFixture = [{ sessionId: 's-1', title: '契约会话', current: true }];
    await renderApp();

    fireEvent.click(within(rowOf('s-1')).getByTestId('session-menu'));
    fireEvent.click(await screen.findByTestId('session-menu-delete'));
    const dialog = await screen.findByTestId('delete-dialog');
    expect(dialog).toHaveTextContent('此操作不可恢复');
    fireEvent.click(within(dialog).getByTestId('confirm-delete'));

    await waitFor(() => expect(h.api.deleteSession).toHaveBeenCalledWith('s-1'));
    await waitFor(() => expect(useSessionStore.getState().currentId).toBe('s-new'));
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-new'));
    await waitFor(() => expect(screen.queryByTestId('delete-dialog')).toBeNull());
    // 服务端删除时已经切到新会话，前端不应再发一次 activate
    expect(h.api.activateSession).not.toHaveBeenCalled();
    expect(rowOf('s-new')).toHaveTextContent('新会话');
  });

  it('删除非当前会话：只移除该行，当前会话不变', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '契约会话', current: true },
      { sessionId: 's-2', title: '会话二' },
    ];
    await renderApp();

    fireEvent.click(within(rowOf('s-2')).getByTestId('session-menu'));
    fireEvent.click(await screen.findByTestId('session-menu-delete'));
    fireEvent.click(within(await screen.findByTestId('delete-dialog')).getByTestId('confirm-delete'));

    await waitFor(() => expect(h.api.deleteSession).toHaveBeenCalledWith('s-2'));
    await waitFor(() => expect(screen.getAllByTestId('session-row')).toHaveLength(1));
    expect(screen.getAllByTestId('session-row')).toHaveLength(1);
    expect(useSessionStore.getState().currentId).toBe('s-1');
    expect(h.api.activateSession).not.toHaveBeenCalled();
  });
});

describe('App @ 文件补全：Composer 接通 /files', () => {
  it('输入 @ 查询调用 listFiles，点击候选项后插入完整路径', async () => {
    h.api.listFiles.mockResolvedValue(['src/App.tsx', 'src/main.tsx']);
    await renderApp();

    const composer = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    composer.focus();
    fireEvent.change(composer, { target: { value: '看看 @Ap' } });

    await waitFor(() => expect(h.api.listFiles).toHaveBeenCalledWith('Ap', 8));
    const menu = await screen.findByTestId('mention-menu');
    const item = within(menu)
      .getAllByTestId('mention-item')
      .find((el) => el.getAttribute('data-path') === 'src/App.tsx');
    expect(item).toBeTruthy();

    fireEvent.click(item!);
    await waitFor(() => expect(composer).toHaveValue('看看 @src/App.tsx '));
    expect(screen.queryByTestId('mention-menu')).toBeNull();
  });

  it('listFiles 失败时提示可关闭，不影响继续输入', async () => {
    h.api.listFiles.mockRejectedValue(new Error('boom'));
    await renderApp();

    const composer = screen.getByTestId('composer-input');
    composer.focus();
    fireEvent.change(composer, { target: { value: '@Ap' } });

    await waitFor(() => expect(screen.getByTestId('mention-status')).toHaveTextContent('文件搜索失败'));
    fireEvent.keyDown(composer, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('mention-menu')).toBeNull());
    expect(composer).toHaveValue('@Ap');
  });
});
