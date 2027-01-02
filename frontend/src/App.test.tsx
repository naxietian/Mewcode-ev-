import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import App, { decisionsFromHistory, findRecordElement, parseCommands } from './App';
import { Timeline } from './components/Timeline';
import type { Block } from './stores/reduce';
import { useSessionStore } from './stores/session';
import { useStreamStore } from './stores/stream';
import { useUiStore } from './stores/ui';
import { ApiError } from './lib/api';
import type { HistoryResponse, SettleResult } from './lib/api';
import type { Envelope, SessionInfo, UsageReport } from './types/protocol';
import type { DesktopBridge, UpdateState } from './types/desktop';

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

// 凭据（系统钥匙串）独立函数：默认空钥匙串、PUT/DELETE 成功；本文件的保存用例
// 把服务改名为含空格的中文名（非法钥匙串标识），因此走明文回退、不调 PUT。
const credentialMocks = vi.hoisted(() => ({
  listCredentials: vi.fn(async () => ({
    ok: true as const,
    backend: 'dpapi' as const,
    available: true,
    stored: [] as string[],
  })),
  putCredential: vi.fn(async (providerId: string, _apiKey: string) => ({
    ok: true as const,
    provider: providerId,
    backend: 'dpapi' as const,
    available: true,
    stored: [providerId],
  })),
  deleteCredential: vi.fn(async (providerId: string) => ({
    ok: true as const,
    provider: providerId,
    deleted: true,
    backend: 'dpapi' as const,
    available: true,
    stored: [] as string[],
  })),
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
  return {
    ...actual,
    createApi: () => h.api,
    // 文件预览/编辑不走 createApi 实例：独立函数直接转给测试夹具 h.api（便于断言与注入）。
    readWorkspaceFile: (path: string) => h.api.readWorkspaceFile(path),
    readAttachmentFile: (id: string) => h.api.readAttachmentFile(id),
    writeWorkspaceFile: (path: string, content: string, baseHash?: string) =>
      h.api.writeWorkspaceFile(path, content, baseHash),
    // 高级设置面板（由 SettingsDialog 渲染）走独立函数读取当前配置：同样转给 h.api 夹具。
    getCurrentConfig: () => h.api.getCurrentConfig(),
    // 凭据（系统钥匙串）独立函数：不发起真实 fetch。
    listCredentials: () => credentialMocks.listCredentials(),
    putCredential: (providerId: string, apiKey: string) =>
      credentialMocks.putCredential(providerId, apiKey),
    deleteCredential: (providerId: string) => credentialMocks.deleteCredential(providerId),
  };
});

// 高级设置面板由并行任务实现：App 集成测试只验证 SettingsDialog → 面板的 props 透传与
// App 状态更新，用探针替换面板本体，避免与面板内具体控件耦合。
vi.mock('./components/AdvancedSettings', async () => {
  const { createElement } = await import('react');
  return {
    AdvancedSettingsPanel: (props: {
      section: string;
      subagentsEnabled: boolean;
      coordinatorMode: boolean;
      forkEnabled: boolean;
      maxSubagentDepth?: number;
      platform?: string;
      bridge?: unknown;
      onSetAgentSettings?: (patch: {
        subagentsEnabled?: boolean;
        coordinatorMode?: boolean;
        forkEnabled?: boolean;
        maxSubagentDepth?: number;
      }) => void | Promise<void>;
    }) =>
      createElement(
        'div',
        {
          'data-testid': 'advanced-probe',
          'data-section': props.section,
          'data-subagents': String(props.subagentsEnabled),
          'data-coordinator': String(props.coordinatorMode),
          'data-fork': String(props.forkEnabled),
          'data-depth': String(props.maxSubagentDepth ?? ''),
          'data-platform': String(props.platform ?? ''),
          'data-has-bridge': String(Boolean(props.bridge)),
          'data-has-callback': String(typeof props.onSetAgentSettings === 'function'),
        },
        createElement(
          'button',
          {
            'data-testid': 'probe-subagents-off',
            onClick: () => void props.onSetAgentSettings?.({ subagentsEnabled: false }),
          },
          '关子智能体',
        ),
        createElement(
          'button',
          {
            'data-testid': 'probe-coordinator-on',
            onClick: () => void props.onSetAgentSettings?.({ coordinatorMode: true }),
          },
          '开协调者',
        ),
        createElement(
          'button',
          {
            'data-testid': 'probe-depth-4',
            onClick: () => void props.onSetAgentSettings?.({ maxSubagentDepth: 4 }),
          },
          '深度 4',
        ),
      ),
  };
});

/** 导出结果可注入：用于验证失败路径写入 lastError 并显示错误横幅。 */
const exportMock = vi.hoisted(() => ({
  downloadMarkdown: null as null | ((
    filename: string,
    text: string,
  ) => Promise<{ saved: boolean; path?: string; error?: string }>),
}));

vi.mock('./export/download', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./export/download')>();
  return {
    ...actual,
    downloadMarkdown: (filename: string, text: string) =>
      exportMock.downloadMarkdown
        ? exportMock.downloadMarkdown(filename, text)
        : actual.downloadMarkdown(filename, text),
  };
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

/** 命令面板里按命令 id 找项（每项都带 data-command-id）。 */
function paletteItemOf(commandId: string): HTMLElement {
  const item = screen
    .getAllByTestId('command-palette-item')
    .find((el) => el.getAttribute('data-command-id') === commandId);
  if (!item) throw new Error(`找不到命令项：${commandId}`);
  return item;
}

/** 新装右面板默认折叠；需要读取右面板内容的既有用例先显式写入展开偏好。 */
function openRightPanel(): void {
  window.localStorage.setItem('mew.rightPanel', '1');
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
  credentialMocks.listCredentials.mockClear();
  credentialMocks.putCredential.mockClear();
  credentialMocks.deleteCredential.mockClear();
  historyFixture = { sessionId: 's-1', seq: 0, events: [] };
  usageFixture = { turns: [], totals: { input: 0, output: 0 } };
  sessionsFixture = [{ sessionId: 's-1', title: '契约会话', current: true }];
  settleImpl = async () => ({ ok: true });
  let attachSeq = 0;
  h.api = {
    listSessions: vi.fn(async () => sessionsFixture),
    healthz: vi.fn(async () => ({ ok: true })),
    listApprovals: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
    createSession: vi.fn(async () => ({ sessionId: 's-new', seq: 0 })),
    activateSession: vi.fn(async (sessionId: string) => ({ sessionId, seq: 0 })),
    sendMessage: vi.fn(async () => undefined),
    sendGuide: vi.fn(async () => undefined),
    settleApproval: vi.fn((id: string, response: string, feedback?: string) => settleImpl(id, response, feedback)),
    history: vi.fn(async (sessionId: string) => ({ ...historyFixture, sessionId })),
    listCheckpoints: vi.fn(async () => []),
    previewCheckpoint: vi.fn(async () => ({ userText: '', recordCount: 0, files: [] })),
    rewindSession: vi.fn(async () => ({ changedFiles: [], truncatedRecords: 0 })),
    uploadAttachment: vi.fn(async (payload: { media_type: string; data: string; name?: string }) => {
      attachSeq += 1;
      return { id: `att_${attachSeq}`, media_type: payload.media_type, size: payload.data.length };
    }),
    editMessage: vi.fn(async () => undefined),
    regenerateMessage: vi.fn(async () => undefined),
    forkSession: vi.fn(async (sessionId: string, messageIndex: number, title?: string) => ({
      sessionId: 's-fork',
      title: title ?? '契约会话（分叉）',
      sourceSessionId: sessionId,
      forkRecord: messageIndex,
      forkedAt: 1_700_000_000_000,
    })),
    undoRewind: vi.fn(async () => undefined),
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
    setModel: vi.fn(async (model: string) => ({
      ok: true,
      model,
      provider: 'Reasonix',
      models: ['m-1', 'm-2'],
    })),
    setReasoningEffort: vi.fn(async (reasoningEffort: string) => ({
      ok: true,
      reasoningEffort,
    })),
    setPermissionMode: vi.fn(async (mode: string) => ({ ok: true, mode, plan: false })),
    setSubagents: vi.fn(async (enabled: boolean) => ({ ok: true, enabled })),
    // 智能体三开关：缺省行为与后端一致（关闭子智能体时协调者自动置 false）。
    setAgentSettings: vi.fn(
      async (patch: {
        subagentsEnabled?: boolean;
        coordinatorMode?: boolean;
        forkEnabled?: boolean;
      }) => {
        const subagentsEnabled = patch.subagentsEnabled ?? true;
        const coordinatorMode = patch.subagentsEnabled === false ? false : patch.coordinatorMode ?? false;
        const forkEnabled = patch.forkEnabled ?? true;
        return {
          ok: true,
          subagentsEnabled,
          coordinatorMode,
          forkEnabled,
          configured: { subagentsEnabled, coordinatorMode, forkEnabled },
        };
      },
    ),
    getCurrentConfig: vi.fn(async () => ({
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
      mcpServers: [],
      hooks: [],
      sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
      attachments: { maxWorkspaceBytes: 500 * 1024 * 1024, maxSessionBytes: 200 * 1024 * 1024 },
    })),
    readWorkspaceFile: vi.fn(async (path: string) => ({
      path,
      name: path.split('/').pop() ?? path,
      size: 11,
      kind: 'text' as const,
      content: 'hello world',
      hash: 'hash-initial',
      mtime: 1_700_000_000_000,
    })),
    readAttachmentFile: vi.fn(async (id: string) => ({
      path: `.mewcode/attachments/${id}.txt`,
      name: 'notes.txt',
      size: 5,
      kind: 'text' as const,
      content: 'hello',
      hash: 'hash-att',
      mtime: 1_700_000_000_000,
      attachmentId: id,
    })),
    writeWorkspaceFile: vi.fn(async (path: string, content: string) => ({
      ok: true as const,
      path,
      size: content.length,
      hash: 'hash-saved',
      mtime: 1_700_000_000_001,
    })),
  };
  exportMock.downloadMarkdown = vi.fn(async () => ({ saved: false, error: '磁盘已满' }));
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
    openRightPanel();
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
    fireEvent.click(within(file).getByRole('button', { name: 'src/a.ts · 新增 · 新增 2 行 删除 0 行' }));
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
  it('新工具/文件/待办事件实时反映到右面板；Ctrl+K 打开全局命令面板', async () => {
    openRightPanel();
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

    // Ctrl+K：即使当前焦点在输入框，也打开全局命令面板并聚焦面板输入框
    const composer = screen.getByTestId('composer-input');
    (composer as HTMLElement).focus();
    fireEvent.keyDown(composer, { key: 'k', ctrlKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    expect(screen.getByTestId('command-palette-input')).toHaveFocus();
    expect(composer).not.toHaveFocus();

    // Esc 关闭面板
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });
});

describe('App 全局命令面板', () => {
  it('选中「新建会话」：关闭面板并创建、切换到新会话', async () => {
    await renderApp();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();

    fireEvent.click(paletteItemOf('new-session'));
    await waitFor(() => expect(h.api.createSession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useSessionStore.getState().currentId).toBe('s-new'));
    await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull());
  });

  it('过滤并回车执行「搜索会话」：关闭面板并聚焦侧栏搜索框', async () => {
    await renderApp();
    const composer = screen.getByTestId('composer-input');
    (composer as HTMLElement).focus();
    fireEvent.keyDown(composer, { key: 'k', ctrlKey: true });
    const input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: '搜索会话' } });
    const items = screen.getAllByTestId('command-palette-item');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute('data-command-id', 'search-sessions');
    expect(items[0]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByTestId('command-palette')).toBeNull();
    await waitFor(() => expect(screen.getByPlaceholderText('搜索历史消息')).toHaveFocus());
  });

  it('设置分区命令定位设置页；设置与命令面板互斥，Esc 关闭设置', async () => {
    await renderApp();
    // Ctrl+K 打开，过滤到「模型服务」设置项后回车
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: '模型服务' } });
    const items = screen.getAllByTestId('command-palette-item');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute('data-command-id', 'settings-model');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument();
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // 设置打开时 Ctrl+K：打开命令面板并收起设置（两者不叠加）
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());

    // 选中「打开设置：外观」→ 打开设置并定位到外观页
    fireEvent.click(paletteItemOf('settings-appearance'));
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('settings-panel-appearance')).toBeInTheDocument();
    expect(screen.queryByTestId('command-palette')).toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());
  });

  it('过滤会话标题并回车切换到目标会话', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '契约会话', current: true },
      { sessionId: 's-2', title: '重构命令面板' },
    ];
    await renderApp();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const input = screen.getByTestId('command-palette-input');
    fireEvent.change(input, { target: { value: '重构' } });
    const items = screen.getAllByTestId('command-palette-item');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute('data-command-id', 'session-s-2');

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(useSessionStore.getState().currentId).toBe('s-2'));
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-2'));
    await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull());
  });

  it('主题与右侧面板命令复用既有入口，执行后关闭面板', async () => {
    const setWindowTheme = vi.fn(async () => {});
    window.mewcodeDesktop = { setWindowTheme };
    try {
      await renderApp();
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      expect(paletteItemOf('toggle-theme')).toHaveTextContent('切换到深色模式');
      fireEvent.click(paletteItemOf('toggle-theme'));
      await waitFor(() => expect(setWindowTheme).toHaveBeenLastCalledWith(true));
      expect(screen.queryByTestId('command-palette')).toBeNull();

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      expect(paletteItemOf('toggle-theme')).toHaveTextContent('切换到浅色模式');
      fireEvent.click(paletteItemOf('toggle-right-panel'));
      await waitFor(() => expect(screen.getByTestId('right-panel')).toBeInTheDocument());
      expect(window.localStorage.getItem('mew.rightPanel')).toBe('1');
      expect(screen.queryByTestId('command-palette')).toBeNull();
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('只读观察窗：隐藏编辑类命令并给出只读提示，仍可切换右侧面板与打开设置', async () => {
    window.history.replaceState(null, '', '/?observe=1&session=s-1');
    await renderApp();
    await waitFor(() => expect(screen.getByTestId('observe-footer')).toBeInTheDocument());

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    expect(screen.getByTestId('command-palette-readonly')).toBeInTheDocument();
    const ids = screen
      .getAllByTestId('command-palette-item')
      .map((el) => el.getAttribute('data-command-id'));
    for (const hidden of ['new-session', 'search-sessions', 'stop-task', 'select-workspace', 'session-s-1']) {
      expect(ids).not.toContain(hidden);
    }
    expect(ids).toContain('toggle-theme');
    expect(ids).toContain('toggle-right-panel');
    expect(ids).toContain('settings-shortcuts');
    expect(h.api.createSession).not.toHaveBeenCalled();

    // 切换右侧面板仍可用（复用头部开关）
    fireEvent.click(paletteItemOf('toggle-right-panel'));
    await waitFor(() => expect(screen.getByTestId('right-panel')).toBeInTheDocument());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('1');
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // 设置仍可在只读观察窗打开
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(paletteItemOf('settings-shortcuts'));
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('settings-panel-shortcuts')).toBeInTheDocument();
    expect(screen.queryByTestId('command-palette')).toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());
  });
});

describe('App 面板开关与观察窗', () => {
  it('观察窗只读：右面板与状态栏均可切换，状态持久化到 localStorage', async () => {
    window.history.replaceState(null, '', '/?observe=1&session=s-1');
    await renderApp();
    await waitFor(() => expect(screen.getByTestId('observe-footer')).toBeInTheDocument());
    expect(screen.queryByTestId('composer-input')).toBeNull();
    expect(screen.getByTestId('readonly-badge')).toBeInTheDocument();

    // 右面板：新装默认折叠；展开/收起都写 localStorage
    expect(screen.queryByTestId('right-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    await waitFor(() => expect(screen.getByTestId('right-panel')).toBeInTheDocument());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('1');
    fireEvent.click(screen.getByTestId('toggle-panel'));
    await waitFor(() => expect(screen.queryByTestId('right-panel')).toBeNull());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('0');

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

  it('宽屏（宽 1280）新装默认折叠右面板；头部开关可展开并持久化', async () => {
    await renderApp();
    expect(screen.queryByTestId('right-panel')).toBeNull();
    expect(window.localStorage.getItem('mew.rightPanel')).toBeNull();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    await waitFor(() => expect(screen.getByTestId('right-panel')).toBeInTheDocument());
    expect(window.localStorage.getItem('mew.rightPanel')).toBe('1');
  });
});

describe('App 桌面壳窗口主题', () => {
  it('明暗切换时同步顶栏窗口按钮配色', async () => {
    const setWindowTheme = vi.fn(async () => {});
    window.mewcodeDesktop = { setWindowTheme };
    await renderApp();
    await waitFor(() => expect(setWindowTheme).toHaveBeenCalledWith(false));

    fireEvent.click(screen.getByTestId('theme-toggle'));
    await waitFor(() => expect(setWindowTheme).toHaveBeenLastCalledWith(true));
    delete window.mewcodeDesktop;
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

    openRightPanel();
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

  it('重命名、置顶、归档后按服务端返回更新侧栏；归档对话移入回收站视图', async () => {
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

    // 归档：PATCH archived（服务端同时清 pinned），普通列表不再显示，改在侧栏“回收站”里
    fireEvent.click(await chooseMenu('s-2', 'session-menu-archive'));
    await waitFor(() => expect(h.api.patchSession).toHaveBeenCalledWith('s-2', { archived: true }));
    await waitFor(() =>
      expect(screen.getByTestId('recycle-open')).toHaveAttribute(
        'aria-label',
        '回收站（1 个已归档会话）',
      ),
    );
    expect(screen.queryByText('改过的名字')).not.toBeInTheDocument();
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();
    expect(screen.queryByTestId('archived-toggle')).toBeNull();

    fireEvent.click(screen.getByTestId('recycle-open'));
    expect(await screen.findByTestId('recycle-view')).toBeInTheDocument();
    expect(await screen.findByText('改过的名字')).toBeInTheDocument();
    expect(screen.getByTestId('recycle-list')).toHaveTextContent('归档的对话');
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();

    // 返回会话列表：归档项不在普通列表中
    fireEvent.click(screen.getByTestId('recycle-back'));
    await waitFor(() => expect(screen.queryByTestId('recycle-view')).toBeNull());
    expect(screen.queryByText('改过的名字')).not.toBeInTheDocument();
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

describe('App 执行中提示与待发送队列', () => {
  async function sendText(text: string): Promise<void> {
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: text } });
    fireEvent.keyDown(composer, { key: 'Enter' });
  }

  it('执行中发送进入待发送队列，turn_complete 不放行，loop_complete 后按顺序发送', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledWith('第一条'));
    await waitFor(() => expect(screen.getByTestId('queue-box')).toHaveTextContent('任务正在执行'));

    await sendText('第二条');
    await sendText('第三条');
    // 执行中不直接调用后端，只入队
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(2));
    expect(screen.getByTestId('queue-box')).toHaveTextContent('待发送 2 条');
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条');

    // 单次工具回合结束 ≠ 任务结束：队列不能提前放行
    const conn = latestConn();
    act(() => {
      conn.opts.onEvent?.(ev('turn_complete', {}));
    });
    await waitFor(() => expect(screen.getByTestId('queue-box')).toHaveTextContent('任务正在执行'));
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    // 整轮结束：放行队首，剩余的继续等下一轮
    act(() => {
      conn.opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第二条');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第三条');

    act(() => {
      conn.opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(3));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第三条');
    await waitFor(() => expect(screen.queryAllByTestId('queue-item')).toHaveLength(0));

    act(() => {
      conn.opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('queue-box')).toBeNull());
  });

  it('待发送消息可取消；取消后本轮结束不会发送它', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    await sendText('要撤销的');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));

    fireEvent.click(screen.getByTestId('queue-remove'));
    await waitFor(() => expect(screen.queryAllByTestId('queue-item')).toHaveLength(0));

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('queue-box')).toBeNull());
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('停止请求发出后仍保持执行中，等后端 loop_complete 才收尾并放行队列', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    await sendText('第二条');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    // 只发 cancel，不提前清本地执行态；停止按钮变“停止中…”
    expect(latestConn().sent).toContainEqual({ type: 'cancel' });
    await waitFor(() => expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止中'));
    expect(screen.getByTestId('queue-box')).toHaveTextContent('正在停止…');
    expect(screen.getByTestId('queue-box')).toHaveTextContent('待发送 1 条');
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    // 停止期间新输入继续入队，不会撞上旧运行
    await sendText('第三条');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(2));
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    // 后端真正结束：空闲并自动放行队首
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第二条');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第三条');
    // 下一条已开始执行：停止按钮回到“停止”，不再是“停止中…”
    expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止');
    expect(screen.getByTestId('composer-stop')).not.toHaveTextContent('停止中');
  });

  it('引导模式：运行中纯文本直接发 sendGuide，不占待发送队列；loop_complete 后关闭引导', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));

    const toggle = await screen.findByTestId('guide-mode-toggle');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('queue-box')).toHaveTextContent('引导模式：消息不排队');

    await sendText('引导：改成回答 OK');
    await waitFor(() => expect(h.api.sendGuide).toHaveBeenCalledWith('引导：改成回答 OK'));
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByTestId('queue-item')).toHaveLength(0);
    expect(screen.getByTestId('composer-input')).toHaveValue('');
    expect(screen.getByTestId('banner-stack')).toHaveTextContent('引导已发送，将在当前步骤结束后生效');

    // 本轮真正结束：引导开关复位；下一次发送按普通消息走 sendMessage
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('queue-box')).toBeNull());
    await sendText('普通消息');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenLastCalledWith('普通消息'));
    expect(h.api.sendGuide).toHaveBeenCalledTimes(1);
  });

  it('引导模式：带图片的发送退回普通排队，不调 sendGuide', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByTestId('guide-mode-toggle'));

    const file = new File(['png-bytes'], 'guide.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('image-file-input'), { target: { files: [file] } });
    await screen.findByTestId('composer-image');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.getByTestId('banner-stack')).toHaveTextContent('引导仅支持纯文本，已按普通消息排队');
    expect(h.api.sendGuide).not.toHaveBeenCalled();
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(h.api.uploadAttachment).toHaveBeenCalled());
  });

  it('引导模式：服务端 409（本轮刚结束）时转为待发送排队并在 loop_complete 后发出', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByTestId('guide-mode-toggle'));
    h.api.sendGuide.mockRejectedValueOnce(new ApiError(409, 'not_running'));

    await sendText('迟到的引导');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.getByTestId('banner-stack')).toHaveTextContent('本轮刚刚结束，已改为待发送排队');
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('迟到的引导');
  });
});

describe('App 图片消息：发送、回放与待发送队列', () => {
  async function attachImage(name = 'shot.png', body = 'hello-png'): Promise<void> {
    const file = new File([body], name, { type: 'image/png' });
    fireEvent.change(screen.getByTestId('image-file-input'), { target: { files: [file] } });
    await screen.findByTestId('composer-image');
  }

  it('纯图片消息：先上传附件，POST content 为空串并带 attachments；live replay_user 渲染用户图片', async () => {
    await renderApp();
    await attachImage();
    expect(screen.getByTestId('composer-image-count')).toHaveTextContent('1/4');

    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    // 新契约：先逐张 POST /attachments 上传，再在 POST /messages 里引用附件 id（不携带 images）。
    await waitFor(() =>
      expect(h.api.sendMessage).toHaveBeenCalledWith('', undefined, [{ id: 'att_1' }]),
    );
    expect(h.api.uploadAttachment).toHaveBeenCalledWith({
      media_type: 'image/png',
      data: 'aGVsbG8tcG5n',
    });
    expect((h.api.sendMessage.mock.calls[0] as unknown[])[1]).toBeUndefined();
    // 发送被接受后输入区附件清空；时间线尚未收到回放帧
    await waitFor(() => expect(screen.queryByTestId('composer-image')).toBeNull());
    expect(screen.queryByTestId('timeline-user-image')).toBeNull();

    // 后端以 replay_user 回放用户消息（live 帧可省略 record）
    act(() => {
      latestConn().opts.onEvent?.(
        ev('replay_user', {
          text: '',
          images: [{ media_type: 'image/png', data: 'aGVsbG8tcG5n' }],
        }),
      );
    });
    await waitFor(() => expect(screen.getAllByTestId('timeline-user-image')).toHaveLength(1));
    expect(screen.getByTestId('timeline-user-images')).toHaveAttribute('data-layout', 'single');
    expect(screen.getByAltText('用户发送的图片 1')).toHaveAttribute(
      'src',
      'data:image/png;base64,aGVsbG8tcG5n',
    );
  });

  it('刷新/重启后历史回放里的图片消息仍正常显示', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 1,
      events: [
        ev('replay_user', {
          text: '之前的图',
          images: [{ media_type: 'image/jpeg', data: 'd29ybGQ=' }],
          record: 1,
        }),
      ],
    };
    await renderApp();
    await waitFor(() => expect(screen.getAllByTestId('timeline-user-image')).toHaveLength(1));
    expect(screen.getByText('之前的图')).toBeInTheDocument();
    expect(screen.getByAltText('用户发送的图片 1')).toHaveAttribute(
      'src',
      'data:image/jpeg;base64,d29ybGQ=',
    );
  });

  it('执行中发送带图消息进队列：显示缩略图与图片计数，loop_complete 后带图发送', async () => {
    await renderApp();
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: '第一条' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledWith('第一条'));

    await attachImage('queued.png');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.queryByTestId('composer-image')).toBeNull();
    expect(screen.getByTestId('queue-images')).toBeInTheDocument();
    expect(screen.getByTestId('queue-item').querySelector('img')).toHaveAttribute(
      'src',
      'data:image/png;base64,aGVsbG8tcG5n',
    );
    expect(screen.getByTestId('queue-image-count')).toHaveTextContent('图片 1');
    expect(screen.getByTestId('queue-item')).toHaveTextContent('图片消息');
    // 执行中不直接调用后端
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('', undefined, [{ id: 'att_1' }]);
    await waitFor(() => expect(screen.queryAllByTestId('queue-item')).toHaveLength(0));
  });

  it('纯图片首条消息：后端刷新返回标题「图片消息」后会话列表展示该标题', async () => {
    await renderApp();
    await attachImage();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));

    // 后端持久化首条纯图片消息后，会话标题回退为「图片消息」；前端在轮次结束时刷新列表展示。
    sessionsFixture = [{ sessionId: 's-1', title: '图片消息', current: true }];
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        '[data-testid="session-row"][data-session-id="s-1"]',
      );
      expect(row).not.toBeNull();
      expect(row).toHaveTextContent('图片消息');
    });
  });

  it('待发送队列里的图片消息可取消，本轮结束不会发送', async () => {
    await renderApp();
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: '第一条' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));

    await attachImage();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('queue-remove'));
    await waitFor(() => expect(screen.queryAllByTestId('queue-item')).toHaveLength(0));

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('queue-box')).toBeNull());
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('队列图片消息可编辑文本：允许空文本保存并保留图片，发送时带修改后的文本', async () => {
    await renderApp();
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: '第一条' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));

    await attachImage('queued.png');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.getByTestId('queue-item')).toHaveTextContent('图片消息');

    // 纯图片项：留空文本仍可保存；缩略图/图片计数在编辑态保持可见
    fireEvent.click(screen.getByTestId('queue-edit'));
    const input = screen.getByTestId('queue-edit-input') as HTMLInputElement;
    expect(input).toHaveValue('');
    expect(screen.getByTestId('queue-edit-save')).toBeEnabled();
    expect(screen.getByTestId('queue-images')).toBeInTheDocument();
    expect(screen.getByTestId('queue-image-count')).toHaveTextContent('图片 1');
    fireEvent.click(screen.getByTestId('queue-edit-save'));
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.getByTestId('queue-images')).toBeInTheDocument();
    expect(screen.getByTestId('queue-item')).toHaveTextContent('图片消息');

    // 再编辑填上文本：保存后发送带图 + 新文本
    fireEvent.click(screen.getByTestId('queue-edit'));
    fireEvent.change(screen.getByTestId('queue-edit-input'), { target: { value: '补充说明' } });
    fireEvent.click(screen.getByTestId('queue-edit-save'));
    expect(screen.getByTestId('queue-item')).toHaveTextContent('补充说明');
    expect(screen.getByTestId('queue-images')).toBeInTheDocument();

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('补充说明', undefined, [{ id: 'att_1' }]);
  });

  it('附件上传失败时回退为内联 images，消息不丢', async () => {
    await renderApp();
    h.api.uploadAttachment.mockRejectedValueOnce(
      new ApiError(404, 'not found', { error: 'not_found' }),
    );
    await attachImage();
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(h.api.sendMessage).toHaveBeenCalledWith('', [
        { media_type: 'image/png', data: 'aGVsbG8tcG5n' },
      ]),
    );
    await waitFor(() => expect(screen.queryByTestId('composer-image')).toBeNull());
  });

  it('多图部分上传失败时整体回退为内联 images（不混用附件引用）', async () => {
    await renderApp();
    const fileA = new File(['a'], 'a.png', { type: 'image/png' });
    const fileB = new File(['b'], 'b.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('image-file-input'), {
      target: { files: [fileA, fileB] },
    });
    await waitFor(() =>
      expect(screen.getByTestId('composer-image-count')).toHaveTextContent('2/4'),
    );
    h.api.uploadAttachment
      .mockResolvedValueOnce({ id: 'att_1', media_type: 'image/png', size: 1 })
      .mockRejectedValueOnce(new ApiError(500, 'boom'));
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(h.api.sendMessage).toHaveBeenCalledWith('', [
        { media_type: 'image/png', data: 'YQ==' },
        { media_type: 'image/png', data: 'Yg==' },
      ]),
    );
  });
});

describe('App 通用文件消息：发送、回放与待发送队列', () => {
  async function attachFile(
    name = 'report.pdf',
    type = 'application/pdf',
    body = 'pdf-bytes',
  ): Promise<void> {
    const file = new File([body], name, { type });
    fireEvent.change(screen.getByTestId('image-file-input'), { target: { files: [file] } });
    await screen.findByTestId('composer-file');
  }

  it('纯文件消息：先 POST /attachments（带 name），POST content 为空串并带 attachments；live replay_user 渲染文件卡', async () => {
    await renderApp();
    await attachFile('notes.txt', 'text/plain', 'hello');
    expect(screen.getByTestId('composer-file-meta')).toHaveTextContent('TXT · 5 B');

    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(h.api.sendMessage).toHaveBeenCalledWith('', undefined, [
        { id: 'att_1', name: 'notes.txt' },
      ]),
    );
    expect(h.api.uploadAttachment).toHaveBeenCalledWith({
      media_type: 'text/plain',
      data: 'aGVsbG8=',
      name: 'notes.txt',
    });
    expect((h.api.sendMessage.mock.calls[0] as unknown[])[1]).toBeUndefined();
    await waitFor(() => expect(screen.queryByTestId('composer-files')).toBeNull());

    // 后端以 replay_user 回放纯文件用户消息（live 帧可省略 record）
    act(() => {
      latestConn().opts.onEvent?.(
        ev('replay_user', {
          text: '',
          files: [{ id: 'att_1', name: 'notes.txt', media_type: 'text/plain', size: 5 }],
        }),
      );
    });
    await waitFor(() => expect(screen.getAllByTestId('timeline-user-file')).toHaveLength(1));
    expect(screen.getByTestId('timeline-user-file-name')).toHaveTextContent('notes.txt');
    expect(screen.getByTestId('timeline-user-file-meta')).toHaveTextContent('TXT · 5 B');
    expect(document.querySelectorAll('.mew-bubble-user')).toHaveLength(0);
    expect(screen.queryByTestId('timeline-user-images')).toBeNull();
  });

  it('刷新/重启后历史回放里的文件消息仍正常显示', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 1,
      events: [
        ev('replay_user', {
          text: '看下这个文件',
          files: [
            { id: 'att_9', name: 'spec.pdf', media_type: 'application/pdf', size: 1_234_567 },
          ],
          record: 1,
        }),
      ],
    };
    await renderApp();
    await waitFor(() => expect(screen.getAllByTestId('timeline-user-file')).toHaveLength(1));
    expect(screen.getByTestId('timeline-user-files')).toHaveAttribute('data-count', '1');
    expect(screen.getByTestId('timeline-user-file-name')).toHaveTextContent('spec.pdf');
    expect(screen.getByTestId('timeline-user-file-meta')).toHaveTextContent('PDF · 1.2 MB');
    expect(screen.getByText('看下这个文件')).toBeInTheDocument();
  });

  it('图片+文件混合：先上传图片再上传文件，统一用 attachments 引用发送', async () => {
    await renderApp();
    const image = new File(['hello-png'], 'shot.png', { type: 'image/png' });
    const file = new File(['pdf-bytes'], 'report.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByTestId('image-file-input'), {
      target: { files: [image, file] },
    });
    await screen.findByTestId('composer-image');
    await screen.findByTestId('composer-file');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '一起看' } });

    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() =>
      expect(h.api.sendMessage).toHaveBeenCalledWith('一起看', undefined, [
        { id: 'att_1' },
        { id: 'att_2', name: 'report.pdf' },
      ]),
    );
    expect(h.api.uploadAttachment).toHaveBeenNthCalledWith(1, {
      media_type: 'image/png',
      data: 'aGVsbG8tcG5n',
    });
    expect(h.api.uploadAttachment).toHaveBeenNthCalledWith(2, {
      media_type: 'application/pdf',
      data: 'cGRmLWJ5dGVz',
      name: 'report.pdf',
    });
    const [content, imagesArg, refsArg] = h.api.sendMessage.mock.calls[0] as unknown[];
    expect(content).toBe('一起看');
    expect(imagesArg).toBeUndefined();
    expect(refsArg).toEqual([{ id: 'att_1' }, { id: 'att_2', name: 'report.pdf' }]);
    await waitFor(() => expect(screen.queryByTestId('composer-files')).toBeNull());
    expect(screen.queryByTestId('composer-image')).toBeNull();
  });

  it('文件上传失败：不发送、草稿与文件卡恢复，错误可见', async () => {
    await renderApp();
    h.api.uploadAttachment.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await attachFile('notes.txt', 'text/plain', 'hello');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '文件说明' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(screen.getByText('发送失败：附件上传失败')).toBeInTheDocument());
    expect(h.api.sendMessage).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveValue('文件说明'));
    expect(screen.getByTestId('composer-file-name')).toHaveTextContent('notes.txt');
  });

  it('有文件时图片上传失败不回落内联 images：整体失败并恢复图片与文件', async () => {
    await renderApp();
    h.api.uploadAttachment.mockRejectedValueOnce(new ApiError(500, 'boom'));
    const image = new File(['hello-png'], 'shot.png', { type: 'image/png' });
    const file = new File(['pdf-bytes'], 'report.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByTestId('image-file-input'), {
      target: { files: [image, file] },
    });
    await screen.findByTestId('composer-image');
    await screen.findByTestId('composer-file');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '一起看' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(screen.getByText('发送失败：图片上传失败')).toBeInTheDocument());
    expect(h.api.sendMessage).not.toHaveBeenCalled();
    expect(h.api.uploadAttachment).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('composer-input')).toHaveValue('一起看'));
    expect(screen.getByTestId('composer-image')).toBeInTheDocument();
    expect(screen.getByTestId('composer-file')).toBeInTheDocument();
  });

  it('执行中发送带文件消息进队列：显示文件计数与「文件消息」，纯文件项可空文本保存，loop_complete 后上传并发送', async () => {
    await renderApp();
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: '第一条' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledWith('第一条'));

    await attachFile('notes.txt', 'text/plain', 'hello');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.queryByTestId('composer-files')).toBeNull();
    expect(screen.getByTestId('queue-file-count')).toHaveTextContent('文件 1');
    expect(screen.getByTestId('queue-item')).toHaveTextContent('文件消息');
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    // 纯文件待发送项：留空文本仍可保存，文件计数保持可见
    fireEvent.click(screen.getByTestId('queue-edit'));
    expect(screen.getByTestId('queue-edit-save')).toBeEnabled();
    expect(screen.getByTestId('queue-file-count')).toHaveTextContent('文件 1');
    fireEvent.click(screen.getByTestId('queue-edit-save'));
    expect(screen.getByTestId('queue-file-count')).toHaveTextContent('文件 1');
    expect(screen.getByTestId('queue-item')).toHaveTextContent('文件消息');

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('', undefined, [
      { id: 'att_1', name: 'notes.txt' },
    ]);
    await waitFor(() => expect(screen.queryAllByTestId('queue-item')).toHaveLength(0));
  });
});

describe('App 待发送队列行内编辑', () => {
  async function sendText(text: string): Promise<void> {
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: text } });
    fireEvent.keyDown(composer, { key: 'Enter' });
  }

  async function queueTwo(): Promise<void> {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledWith('第一条'));
    await sendText('第二条');
    await sendText('第三条');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(2));
  }

  it('点编辑进入行内编辑：按钮保存与 Enter 保存均就地更新，发送时使用修改后的文本', async () => {
    await queueTwo();

    fireEvent.click(screen.getAllByTestId('queue-edit')[0]!);
    const input = screen.getByTestId('queue-edit-input') as HTMLInputElement;
    expect(input).toHaveValue('第二条');
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: '第二条（已改）' } });
    fireEvent.click(screen.getByTestId('queue-edit-save'));
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条（已改）');
    expect(screen.getAllByTestId('queue-item')[1]).toHaveTextContent('第三条');
    // 保存只改队列，不会触发 Composer 发送
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('composer-input')).toHaveValue('');

    // 第二项用 Enter 保存
    fireEvent.click(screen.getAllByTestId('queue-edit')[1]!);
    const input2 = screen.getByTestId('queue-edit-input') as HTMLInputElement;
    fireEvent.change(input2, { target: { value: '第三条（回车改）' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.getAllByTestId('queue-item')[1]).toHaveTextContent('第三条（回车改）');
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    // loop_complete 自动发送队首：发送的是保存后的文本
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第二条（已改）');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第三条（回车改）');

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(3));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第三条（回车改）');
  });

  it('取消与 Esc 恢复原文；空文本且无图片时禁用保存', async () => {
    await queueTwo();
    fireEvent.click(screen.getAllByTestId('queue-edit')[0]!);
    let input = screen.getByTestId('queue-edit-input');
    fireEvent.change(input, { target: { value: '不要保存' } });
    fireEvent.click(screen.getByTestId('queue-edit-cancel'));
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条');
    expect(screen.getAllByTestId('queue-item')[0]).not.toHaveTextContent('不要保存');

    fireEvent.click(screen.getAllByTestId('queue-edit')[0]!);
    input = screen.getByTestId('queue-edit-input');
    fireEvent.change(input, { target: { value: 'Esc 丢弃' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条');

    // 清空文本：无图片时保存按钮禁用，Enter 也不会保存
    fireEvent.click(screen.getAllByTestId('queue-edit')[0]!);
    input = screen.getByTestId('queue-edit-input');
    fireEvent.change(input, { target: { value: '   ' } });
    const save = screen.getByTestId('queue-edit-save') as HTMLButtonElement;
    expect(save).toBeDisabled();
    fireEvent.click(save);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('queue-edit-input')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条');
  });

  it('编辑草稿未保存时本轮结束自动发送：发送已保存文本并退出编辑态', async () => {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    await sendText('待发送原文');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));

    fireEvent.click(screen.getByTestId('queue-edit'));
    const input = screen.getByTestId('queue-edit-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '未保存的草稿' } });
    expect(input).toHaveValue('未保存的草稿');

    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('待发送原文');
    await waitFor(() => expect(screen.queryByTestId('queue-edit-input')).toBeNull());
    expect(screen.queryAllByTestId('queue-item')).toHaveLength(0);
  });

  it('删除正在编辑的待发送项会退出编辑态', async () => {
    await queueTwo();
    fireEvent.click(screen.getAllByTestId('queue-edit')[0]!);
    expect(screen.getByTestId('queue-edit-input')).toBeInTheDocument();
    expect(screen.getAllByTestId('queue-remove')).toHaveLength(2);

    fireEvent.click(screen.getAllByTestId('queue-remove')[0]!);
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第三条');
    expect(screen.getByTestId('queue-edit')).toBeInTheDocument();

    // 编辑态已清空：再编辑剩余项仍从原文开始，不会带出上一项草稿
    fireEvent.click(screen.getByTestId('queue-edit'));
    expect(screen.getByTestId('queue-edit-input')).toHaveValue('第三条');
  });

  it('切换会话清空队列时同步退出编辑态', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '会话一', current: true },
      { sessionId: 's-2', title: '会话二' },
    ];
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    await sendText('待发送');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('queue-edit'));
    expect(screen.getByTestId('queue-edit-input')).toBeInTheDocument();

    const target = screen
      .getAllByTestId('session-item')
      .find((el) => el.textContent?.includes('会话二'));
    fireEvent.click(target!);
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-2'));
    await waitFor(() => expect(screen.queryByTestId('queue-box')).toBeNull());
    expect(screen.queryByTestId('queue-edit-input')).toBeNull();
    expect(screen.queryAllByTestId('queue-item')).toHaveLength(0);
  });
});

describe('App 会话切换骨架屏', () => {
  function deferredHistory() {
    let resolve!: (value: HistoryResponse) => void;
    const promise = new Promise<HistoryResponse>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it('首屏加载中显示骨架屏（不闪空态），历史就绪后显示真实 blocks', async () => {
    const deferred = deferredHistory();
    h.api.history = vi.fn(() => deferred.promise);
    render(<App />);
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-1'));

    const skeleton = screen.getByTestId('timeline-skeleton');
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    expect(skeleton).toHaveTextContent('正在加载会话…');
    expect(screen.queryByTestId('timeline-empty')).toBeNull();
    expect(screen.queryByTestId('timeline-viewport')).toBeNull();
    expect(screen.queryByTestId('waiting-hint')).toBeNull();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    await act(async () => {
      deferred.resolve({
        sessionId: 's-1',
        seq: 1,
        events: [ev('replay_user', { text: '首屏历史消息', record: 1 })],
      });
    });
    await waitFor(() => expect(screen.getByText('首屏历史消息')).toBeInTheDocument());
    expect(screen.queryByTestId('timeline-skeleton')).toBeNull();
    expect(screen.getByTestId('timeline-viewport')).toBeInTheDocument();
    expect(screen.queryByTestId('timeline-empty')).toBeNull();
  });

  it('切换会话期间显示骨架屏并隐藏旧会话内容，新历史就绪后展示新内容', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '会话一', current: true },
      { sessionId: 's-2', title: '会话二' },
    ];
    historyFixture = {
      sessionId: 's-1',
      seq: 1,
      events: [ev('replay_user', { text: '会话一的消息', record: 1 })],
    };
    const deferred = deferredHistory();
    h.api.history = vi.fn((id: string) =>
      id === 's-2' ? deferred.promise : Promise.resolve({ ...historyFixture, sessionId: id }),
    );
    await renderApp();
    await waitFor(() => expect(screen.getByText('会话一的消息')).toBeInTheDocument());

    const target = screen
      .getAllByTestId('session-item')
      .find((el) => el.textContent?.includes('会话二'));
    fireEvent.click(target!);
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-2'));
    await waitFor(() =>
      expect(screen.getByTestId('timeline-skeleton')).toHaveAttribute('aria-busy', 'true'),
    );
    expect(screen.queryByText('会话一的消息')).toBeNull();
    expect(screen.queryByTestId('timeline-empty')).toBeNull();
    expect(screen.queryByTestId('timeline-viewport')).toBeNull();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 加载期间到达的实时事件也不应让旧内容/半成品短暂露出
    await act(async () => {
      latestConn().opts.onEvent?.(ev('stream_text', { text: '半截新回复' }));
    });
    expect(screen.getByTestId('timeline-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('半截新回复')).toBeNull();
    expect(screen.queryByText('会话一的消息')).toBeNull();

    await act(async () => {
      deferred.resolve({
        sessionId: 's-2',
        seq: 2,
        events: [ev('replay_user', { text: '会话二的消息', record: 1 })],
      });
    });
    await waitFor(() => expect(screen.getByText('会话二的消息')).toBeInTheDocument());
    expect(screen.queryByTestId('timeline-skeleton')).toBeNull();
    expect(screen.queryByText('会话一的消息')).toBeNull();
  });

  it('历史加载失败时退出骨架屏并显示错误横幅，不长期卡在加载态', async () => {
    h.api.history = vi.fn(async () => {
      throw new Error('历史读取失败');
    });
    render(<App />);
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-1'));
    await waitFor(() => expect(screen.queryByTestId('timeline-skeleton')).toBeNull());
    expect(await screen.findByText('历史读取失败')).toBeInTheDocument();
    expect(screen.getByTestId('timeline-empty')).toBeInTheDocument();
  });

  it('切换会话遇 409：退回服务端当前会话并收起骨架屏，不卡在加载态', async () => {
    sessionsFixture = [
      { sessionId: 's-1', title: '会话一', current: true },
      { sessionId: 's-2', title: '会话二' },
    ];
    historyFixture = {
      sessionId: 's-1',
      seq: 1,
      events: [ev('replay_user', { text: '会话一的消息', record: 1 })],
    };
    const activate = vi.fn(async (id: string) => {
      if (id === 's-2') throw new ApiError(409, '上一轮还在执行');
      return { sessionId: id, seq: 0 };
    });
    h.api.activateSession = activate;
    await renderApp();
    await waitFor(() => expect(screen.getByText('会话一的消息')).toBeInTheDocument());

    const target = screen
      .getAllByTestId('session-item')
      .find((el) => el.textContent?.includes('会话二'));
    fireEvent.click(target!);
    await waitFor(() => expect(activate).toHaveBeenCalledWith('s-2'));
    // 409 → 回退到服务端当前会话 s-1，重新加载历史并最终退出骨架屏
    await waitFor(() => expect(screen.getByText('会话一的消息')).toBeInTheDocument());
    expect(screen.queryByTestId('timeline-skeleton')).toBeNull();
    expect(h.api.history).toHaveBeenCalledWith('s-1');
  });
});

describe('App `/` 指令候选恢复', () => {
  it('parseCommands 兼容数组 / {commands} 两种形状并补前导 /', () => {
    expect(parseCommands([{ name: 'help', description: '帮助' }, { name: '/clear', description: '' }])).toEqual([
      { name: '/help', description: '帮助' },
      { name: '/clear', description: '' },
    ]);
    expect(parseCommands({ commands: [{ name: 'plan', description: '计划' }] })).toEqual([
      { name: '/plan', description: '计划' },
    ]);
    expect(parseCommands(null)).toEqual([]);
    expect(parseCommands({ commands: 'bad' })).toEqual([]);
    expect(parseCommands([{ name: '  ', description: 'x' }])).toEqual([]);
  });

  it('历史回放里的 commands 帧能恢复候选；实时数组帧也能刷新候选', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 2,
      events: [
        {
          type: 'commands',
          seq: 1,
          sessionId: 's-1',
          ts: 1_700_000_000_000,
          data: [
            { name: 'help', description: 'Show available commands' },
            { name: 'clear', description: 'Clear conversation' },
          ],
        } as unknown as Envelope,
      ],
    };
    await renderApp();

    const composer = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    composer.focus();
    fireEvent.change(composer, { target: { value: '/' } });
    const menu = await screen.findByTestId('cmd-menu');
    expect(within(menu).getByText('/help')).toBeInTheDocument();
    expect(within(menu).getByText('/clear')).toBeInTheDocument();
    expect(menu.querySelector('[data-active="true"]')).toHaveTextContent('/help');

    fireEvent.keyDown(composer, { key: 'ArrowDown' });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(composer.value).toBe('/clear '));

    // 实时 SSE：服务端 data 是命令数组（无 commands 包裹）
    act(() => {
      latestConn().opts.onEvent({
        type: 'commands',
        seq: 3,
        sessionId: 's-1',
        ts: 1_700_000_000_003,
        data: [{ name: 'review', description: 'Review changes' }],
      });
    });
    fireEvent.change(composer, { target: { value: '/rev' } });
    await waitFor(() => expect(within(screen.getByTestId('cmd-menu')).getByText('/review')).toBeInTheDocument());
  });
});

describe('App 设置入口与快捷键弹窗', () => {
  it('Ctrl+, 与侧栏齿轮都能打开设置；默认通用页；模型服务在浏览器版只读；Esc 关闭', async () => {
    await renderApp();
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    // 默认停在「通用」页（照 Reasonix 的设置分组）
    expect(screen.getByTestId('settings-panel-general')).toBeInTheDocument();
    expect(screen.getByTestId('settings-pref-tool-collapse')).toHaveAttribute('aria-checked', 'true');

    // 浏览器版模型服务只读，不出现旧入口
    fireEvent.click(screen.getByTestId('settings-nav-model'));
    expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument();
    expect(screen.getByTestId('settings-model-fallback')).toHaveTextContent(
      '模型服务在桌面端设置中配置（浏览器版只读当前后端配置）',
    );
    expect(screen.queryByTestId('settings-open-model')).toBeNull();
    expect(screen.queryByText(/打开模型配置/)).toBeNull();

    fireEvent.click(screen.getByTestId('settings-nav-shortcuts'));
    expect(screen.getByTestId('settings-panel-shortcuts')).toBeInTheDocument();
    expect(screen.getAllByText('打开命令面板（新建会话、搜索、设置、切换会话）').length).toBeGreaterThan(0);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());

    fireEvent.click(screen.getByTestId('settings-open'));
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('settings-panel-general')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-done'));
    await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());
  });

  it('桌面壳内：自动更新横幅依次展示发现新版本、下载进度、已下载与失败，并可下载/安装/关闭', async () => {
    let listener: ((state: UpdateState) => void) | null = null;
    const unsubscribe = vi.fn();
    const initial: UpdateState = {
      phase: 'available',
      currentVersion: '0.1.2',
      version: '0.2.0',
      releaseNotes: '修复若干问题',
      canCheck: true,
    };
    const downloadUpdate = vi.fn(async () => ({ ...initial, phase: 'downloading' as const, percent: 5 }));
    const installUpdate = vi.fn(async () => true);
    const bridge: DesktopBridge = {
      getUpdateState: vi.fn(async () => initial),
      onUpdateState: vi.fn((cb: (state: UpdateState) => void) => {
        listener = cb;
        return unsubscribe;
      }),
      downloadUpdate,
      installUpdate,
    };
    window.mewcodeDesktop = bridge;
    try {
      const { unmount } = render(<App />);
      await waitFor(() =>
        expect(screen.getByTestId('update-banner')).toHaveTextContent('发现新版本 v0.2.0'),
      );
      fireEvent.click(screen.getByTestId('update-banner-download'));
      await waitFor(() => expect(downloadUpdate).toHaveBeenCalledTimes(1));

      act(() => listener?.({ ...initial, phase: 'downloading', percent: 42 }));
      await waitFor(() =>
        expect(screen.getByTestId('update-banner')).toHaveTextContent('正在下载更新 v0.2.0… 42%'),
      );
      expect(screen.getByTestId('update-banner-progress')).toBeInTheDocument();

      act(() => listener?.({ ...initial, phase: 'downloaded', percent: 100 }));
      await waitFor(() =>
        expect(screen.getByTestId('update-banner')).toHaveTextContent('更新 v0.2.0 已下载'),
      );
      fireEvent.click(screen.getByTestId('update-banner-install'));
      await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));

      act(() => listener?.({ ...initial, phase: 'error', error: '网络断开' }));
      await waitFor(() =>
        expect(screen.getByTestId('update-banner')).toHaveTextContent('更新失败：网络断开'),
      );
      fireEvent.click(screen.getByTestId('update-banner-dismiss'));
      await waitFor(() => expect(screen.queryByTestId('update-banner')).toBeNull());
      unmount();
    } finally {
      delete window.mewcodeDesktop;
    }
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('桌面壳内：设置加载/保存模型服务；日志查看与复制路径走新 IPC；菜单事件定位分组', async () => {
    let sectionListener: ((section: string) => void) | null = null;
    const unsubscribe = vi.fn();
    const getConfig = vi.fn(async () => ({
      providers: [
        {
          name: 'Reasonix',
          protocol: 'openai-compat' as const,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          model: 'm-1',
          models: ['m-1'],
        },
      ],
      home: 'C:\\Users\\tester\\.mewcode',
      logsDir: 'C:\\Users\\tester\\.mewcode\\logs',
      configPath: 'C:\\Users\\tester\\.mewcode\\config.yaml',
      userData: 'C:\\Users\\tester\\AppData\\Roaming\\mewcode-desktop',
      workspace: 'D:\\work\\demo',
      version: '0.1.1',
      platform: 'win32',
      backendUrl: 'http://127.0.0.1:4567',
    }));
    const saveConfig = vi.fn(async () => ({ ok: true }));
    const fetchModels = vi.fn(async () => ({ ok: true, models: ['m-1', 'm-2'] }));
    const viewLogs = vi.fn(async () => undefined);
    const copyLogsPath = vi.fn(async () => ({ path: 'C:\\Users\\tester\\.mewcode\\logs' }));
    const openSetup = vi.fn(async () => undefined);
    const onOpenSettingsSection = vi.fn((cb: (section: string) => void) => {
      sectionListener = cb;
      return unsubscribe;
    });
    const bridge: DesktopBridge = {
      getConfig,
      saveConfig,
      fetchModels,
      viewLogs,
      copyLogsPath,
      openSetup,
      onOpenSettingsSection,
    };
    window.mewcodeDesktop = bridge;
    try {
      const { unmount } = render(<App />);
      await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-1'));
      await waitFor(() => expect(latestConn()?.started).toBe(true));
      expect(onOpenSettingsSection).toHaveBeenCalledTimes(1);
      expect(sectionListener).not.toBeNull();

      // 主进程菜单/托盘事件：日志分组直接打开
      act(() => sectionListener?.('logs'));
      await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
      expect(screen.getByTestId('settings-panel-logs')).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByTestId('settings-logs-path')).toHaveTextContent(
          'C:\\Users\\tester\\.mewcode\\logs',
        ),
      );
      fireEvent.click(screen.getByTestId('settings-view-logs'));
      await waitFor(() => expect(viewLogs).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTestId('settings-copy-logs-path'));
      await waitFor(() =>
        expect(screen.getByTestId('settings-copy-status')).toHaveTextContent(
          '已复制：C:\\Users\\tester\\.mewcode\\logs',
        ),
      );

      // 已知分组直接定位，未知分组回落到通用
      act(() => sectionListener?.('shortcuts'));
      await waitFor(() => expect(screen.getByTestId('settings-panel-shortcuts')).toBeInTheDocument());
      act(() => sectionListener?.('unknown-section'));
      await waitFor(() => expect(screen.getByTestId('settings-panel-general')).toBeInTheDocument());

      // 菜单打开模型服务：加载 Reasonix 风编辑器；保存后热加载生效，弹窗保持打开
      act(() => sectionListener?.('model'));
      await waitFor(() => expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId('settings-model-editor')).toBeInTheDocument());
      expect(screen.getByTestId('settings-field-name')).toHaveValue('Reasonix');
      fireEvent.change(screen.getByTestId('settings-field-name'), {
        target: { value: 'Reasonix 新名' },
      });
      fireEvent.click(screen.getByTestId('settings-save'));
      await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1));
      // 改名后含空格/中文，无法作为钥匙串标识：按旧行为明文保存 apiKey（不调 PUT），UI 给出警告。
      expect(saveConfig).toHaveBeenCalledWith([
        {
          name: 'Reasonix 新名',
          protocol: 'openai-compat',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test',
          model: 'm-1',
          models: ['m-1'],
          availableModels: ['m-1'],
        },
      ]);
      expect(credentialMocks.putCredential).not.toHaveBeenCalled();
      expect(credentialMocks.listCredentials).toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
      );
      expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('settings-done'));
      await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());

      // 侧栏齿轮重新打开：默认回到通用
      fireEvent.click(screen.getByTestId('settings-open'));
      await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
      expect(screen.getByTestId('settings-panel-general')).toBeInTheDocument();

      unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      delete window.mewcodeDesktop;
    }
  });
});

describe('App Composer 底栏：模型选择与审批模式', () => {
  /** `model` / `permission_mode` 尚未进 protocol.ts 的 EventType 联合，测试里用宽松类型构造帧。 */
  const rawEvent = (type: string, data: Record<string, unknown>): Envelope =>
    ev(type as Envelope['type'], data);

  it('connected 帧初始化模型/审批模式；model、permission_mode 与 mode 事件实时更新，选模式退出计划', async () => {
    await renderApp();
    const conn = latestConn();
    act(() => {
      conn.opts.onEvent?.(
        rawEvent('connected', {
          session: 's-1',
          cwd: 'D:\\work\\demo',
          model: 'deepseek-v4',
          provider: 'DeepSeek',
          models: ['deepseek-v4', 'kimi-k2'],
          contextWindow: 200_000,
          permissionMode: 'acceptEdits',
          plan: false,
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('deepseek-v4'));
    expect(screen.getByTestId('composer-permission')).toHaveTextContent('工作区内修改');
    expect(screen.getByTestId('composer-permission')).toHaveAttribute('data-mode', 'acceptEdits');

    // model 事件：模型与列表一起刷新
    act(() => {
      conn.opts.onEvent?.(
        rawEvent('model', {
          model: 'kimi-k2',
          provider: 'Moonshot',
          models: ['kimi-k2', 'deepseek-v4'],
          contextWindow: 128_000,
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('kimi-k2'));

    // permission_mode 事件：审批模式更新
    act(() => {
      conn.opts.onEvent?.(rawEvent('permission_mode', { mode: 'bypassPermissions' }));
    });
    await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('完全权限'));

    // /plan 进入计划模式（沿用旧 mode 事件），底栏显示“计划模式”
    act(() => {
      conn.opts.onEvent?.(ev('mode', { mode: 'plan' }));
    });
    await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('计划模式'));
    expect(screen.getByTestId('composer-permission')).toHaveAttribute('data-mode', 'plan');

    // 计划中在底栏选普通模式 → 调 POST /permission/mode，退出计划并切到该模式
    h.api.setPermissionMode.mockResolvedValueOnce({ ok: true, mode: 'default', plan: false });
    fireEvent.click(screen.getByTestId('composer-permission'));
    fireEvent.click(await screen.findByTestId('permission-option-default'));
    await waitFor(() => expect(h.api.setPermissionMode).toHaveBeenCalledWith('default'));
    await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('仅可查看'));

    // 双保险：计划中收到普通 permission_mode 事件也退出计划模式
    act(() => {
      conn.opts.onEvent?.(ev('mode', { mode: 'plan' }));
    });
    await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('计划模式'));
    act(() => {
      conn.opts.onEvent?.(rawEvent('permission_mode', { mode: 'acceptEdits' }));
    });
    await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('工作区内修改'));
    expect(screen.getByTestId('composer-permission')).toHaveAttribute('data-mode', 'acceptEdits');
  });

  it('默认底栏显示“仅可查看”“选择模型”；权限菜单带当前勾选；空模型列表提示并可去配置模型', async () => {
    await renderApp();
    expect(screen.getByTestId('composer-permission')).toHaveTextContent('仅可查看');
    expect(screen.getByTestId('composer-model')).toHaveTextContent('选择模型');

    fireEvent.click(screen.getByTestId('composer-permission'));
    const menu = await screen.findByTestId('permission-menu');
    expect(within(menu).getAllByRole('menuitemradio')).toHaveLength(3);
    expect(within(menu).getByTestId('permission-option-default')).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByTestId('permission-option-acceptEdits')).toHaveTextContent('推荐');
    expect(within(menu).getByTestId('permission-option-bypassPermissions')).toHaveTextContent('完全权限');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('permission-menu')).toBeNull());

    fireEvent.click(screen.getByTestId('composer-model'));
    expect(await screen.findByTestId('model-empty')).toHaveTextContent('还没有可用模型');
    fireEvent.click(screen.getByTestId('model-configure'));
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument();
  });

  it('浏览器模式：选择模型调 api.setModel 并更新底栏；配置模型打开设置的模型分组', async () => {
    await renderApp();
    act(() => {
      latestConn().opts.onEvent?.(
        rawEvent('connected', {
          session: 's-1',
          cwd: 'D:\\work\\demo',
          model: 'deepseek-v4',
          provider: 'DeepSeek',
          models: ['deepseek-v4', 'kimi-k2'],
          contextWindow: 200_000,
          permissionMode: 'default',
          plan: false,
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('deepseek-v4'));

    fireEvent.click(screen.getByTestId('composer-model'));
    const search = await screen.findByTestId('model-search');
    // 列表只展示当前服务的模型，不含其他供应商
    expect(screen.getAllByTestId('model-option').map((el) => el.getAttribute('data-model'))).toEqual([
      'deepseek-v4',
      'kimi-k2',
    ]);
    fireEvent.change(search, { target: { value: 'kimi' } });
    const options = screen.getAllByTestId('model-option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('kimi-k2');
    fireEvent.click(options[0]);
    await waitFor(() => expect(h.api.setModel).toHaveBeenCalledWith('kimi-k2'));
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('kimi-k2'));
    expect(screen.queryByTestId('model-menu')).toBeNull();

    fireEvent.click(screen.getByTestId('composer-model'));
    fireEvent.click(await screen.findByTestId('model-configure'));
    await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument();
  });

  it('桌面壳：选择模型走 bridge.setActiveModel（不重复调 api.setModel）；失败文案上横幅', async () => {
    const setActiveModel = vi.fn(
      async (model: string): Promise<{ ok: boolean; model?: string; error?: string }> => ({
        ok: true,
        model,
      }),
    );
    window.mewcodeDesktop = { setActiveModel };
    try {
      await renderApp();
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('connected', {
            session: 's-1',
            cwd: 'D:\\work\\demo',
            model: 'deepseek-v4',
            provider: 'DeepSeek',
            models: ['deepseek-v4', 'kimi-k2'],
            contextWindow: 200_000,
            permissionMode: 'default',
            plan: false,
          }),
        );
      });
      await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('deepseek-v4'));

      fireEvent.click(screen.getByTestId('composer-model'));
      const option = (await screen.findAllByTestId('model-option')).find(
        (el) => el.getAttribute('data-model') === 'kimi-k2',
      );
      expect(option).toBeTruthy();
      fireEvent.click(option!);
      await waitFor(() => expect(setActiveModel).toHaveBeenCalledWith('kimi-k2'));
      expect(h.api.setModel).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('kimi-k2'));

      // bridge 返回失败：展示后端 error，底栏保持原模型
      setActiveModel.mockResolvedValueOnce({ ok: false, error: '模型服务忙，稍后再试' });
      fireEvent.click(screen.getByTestId('composer-model'));
      const deepseek = (await screen.findAllByTestId('model-option')).find(
        (el) => el.getAttribute('data-model') === 'deepseek-v4',
      );
      fireEvent.click(deepseek!);
      await waitFor(() => expect(screen.getByText('切换模型失败：模型服务忙，稍后再试')).toBeInTheDocument());
      expect(screen.getByTestId('composer-model')).toHaveTextContent('kimi-k2');
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('浏览器模式：推理等级由 connected/model 初始化与更新；菜单切换调 api.setReasoningEffort 并刷新徽标', async () => {
    await renderApp();
    act(() => {
      latestConn().opts.onEvent?.(
        rawEvent('connected', {
          session: 's-1',
          cwd: 'D:\\work\\demo',
          model: 'deepseek-v4',
          provider: 'DeepSeek',
          models: ['deepseek-v4', 'kimi-k2'],
          contextWindow: 200_000,
          permissionMode: 'default',
          plan: false,
          reasoningEffort: 'high',
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('deepseek-v4'));
    expect(screen.getByTestId('model-effort-badge')).toHaveTextContent('推理 High');

    fireEvent.click(screen.getByTestId('composer-model'));
    const medium = (await screen.findAllByTestId('reasoning-effort-option')).find(
      (el) => el.dataset.effort === 'medium',
    );
    expect(medium).toBeTruthy();
    fireEvent.click(medium!);
    await waitFor(() => expect(h.api.setReasoningEffort).toHaveBeenCalledWith('medium'));
    await waitFor(() => expect(screen.getByTestId('model-effort-badge')).toHaveTextContent('推理 Medium'));
    expect(screen.queryByTestId('model-menu')).toBeNull();

    // 后端广播 model 事件（带 reasoningEffort）时同步
    act(() => {
      latestConn().opts.onEvent?.(
        rawEvent('model', {
          model: 'deepseek-v4',
          provider: 'DeepSeek',
          models: ['deepseek-v4'],
          reasoningEffort: 'low',
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('model-effort-badge')).toHaveTextContent('推理 Low'));
  });

  it('桌面壳：推理等级切换走 bridge.setReasoningEffort（不调 api）；失败上横幅且保留原值', async () => {
    const setReasoningEffort = vi.fn(
      async (effort: string): Promise<{ ok: boolean; reasoningEffort?: string; error?: string }> => ({
        ok: true,
        reasoningEffort: effort,
      }),
    );
    window.mewcodeDesktop = { setReasoningEffort };
    try {
      await renderApp();
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('connected', {
            session: 's-1',
            cwd: 'D:\\work\\demo',
            model: 'deepseek-v4',
            provider: 'DeepSeek',
            models: ['deepseek-v4', 'kimi-k2'],
            contextWindow: 200_000,
            permissionMode: 'default',
            plan: false,
          }),
        );
      });
      await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('deepseek-v4'));
      expect(screen.queryByTestId('model-effort-badge')).toBeNull();

      fireEvent.click(screen.getByTestId('composer-model'));
      const high = (await screen.findAllByTestId('reasoning-effort-option')).find(
        (el) => el.dataset.effort === 'high',
      );
      fireEvent.click(high!);
      await waitFor(() => expect(setReasoningEffort).toHaveBeenCalledWith('high'));
      expect(h.api.setReasoningEffort).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByTestId('model-effort-badge')).toHaveTextContent('推理 High'));

      setReasoningEffort.mockResolvedValueOnce({
        ok: false,
        error: '当前有任务在执行，请等待结束后再切换推理等级',
      });
      fireEvent.click(screen.getByTestId('composer-model'));
      const low = (await screen.findAllByTestId('reasoning-effort-option')).find(
        (el) => el.dataset.effort === 'low',
      );
      fireEvent.click(low!);
      await waitFor(() =>
        expect(
          screen.getByText('切换推理等级失败：当前有任务在执行，请等待结束后再切换推理等级'),
        ).toBeInTheDocument(),
      );
      expect(screen.getByTestId('model-effort-badge')).toHaveTextContent('推理 High');
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('选择审批模式调 api.setPermissionMode；失败时保留原模式并显示错误横幅', async () => {
    await renderApp();
    h.api.setPermissionMode.mockResolvedValueOnce({ ok: true, mode: 'acceptEdits', plan: false });
    fireEvent.click(screen.getByTestId('composer-permission'));
    fireEvent.click(await screen.findByTestId('permission-option-acceptEdits'));
    await waitFor(() => expect(h.api.setPermissionMode).toHaveBeenCalledWith('acceptEdits'));
    await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('工作区内修改'));

    h.api.setPermissionMode.mockRejectedValueOnce(
      new ApiError(409, 'busy', { error: 'busy', message: '正在执行，稍后再切换' }),
    );
    fireEvent.click(screen.getByTestId('composer-permission'));
    fireEvent.click(await screen.findByTestId('permission-option-bypassPermissions'));
    await waitFor(() =>
      expect(screen.getByText('切换审批模式失败：正在执行，稍后再切换')).toBeInTheDocument(),
    );
    // 保持原模式
    expect(screen.getByTestId('composer-permission')).toHaveTextContent('工作区内修改');
    expect(screen.getByTestId('composer-permission')).toHaveAttribute('data-mode', 'acceptEdits');
  });

  it('桌面壳：审批模式切换成功后调用 bridge.setPermissionMode 持久化；写盘失败只提示并保留已生效模式；API 失败不写盘', async () => {
    const setPermissionMode = vi.fn(
      async (
        mode: 'default' | 'acceptEdits' | 'bypassPermissions',
      ): Promise<{
        ok: boolean;
        permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions';
        error?: string;
      }> => ({ ok: true, permissionMode: mode }),
    );
    window.mewcodeDesktop = { setPermissionMode };
    try {
      await renderApp();
      // 默认“仅可查看”；切到“工作区内修改” → 后端成功 → 写盘一次
      h.api.setPermissionMode.mockResolvedValueOnce({ ok: true, mode: 'acceptEdits', plan: false });
      fireEvent.click(screen.getByTestId('composer-permission'));
      fireEvent.click(await screen.findByTestId('permission-option-acceptEdits'));
      await waitFor(() => expect(setPermissionMode).toHaveBeenCalledWith('acceptEdits'));
      expect(h.api.setPermissionMode).toHaveBeenCalledWith('acceptEdits');
      await waitFor(() => expect(screen.getByTestId('composer-permission')).toHaveTextContent('工作区内修改'));
      await waitFor(() => expect(setPermissionMode).toHaveBeenCalledTimes(1));

      // 后端切换成功但写盘失败：模式仍生效 + 横幅提示保存失败
      setPermissionMode.mockResolvedValueOnce({ ok: false, error: '磁盘只读' });
      h.api.setPermissionMode.mockResolvedValueOnce({ ok: true, mode: 'bypassPermissions', plan: false });
      fireEvent.click(screen.getByTestId('composer-permission'));
      fireEvent.click(await screen.findByTestId('permission-option-bypassPermissions'));
      await waitFor(() =>
        expect(screen.getByText('审批模式已切换，但保存到配置失败：磁盘只读')).toBeInTheDocument(),
      );
      expect(screen.getByTestId('composer-permission')).toHaveTextContent('完全权限');
      expect(setPermissionMode).toHaveBeenCalledWith('bypassPermissions');

      // 后端切换失败：不调用 bridge 写盘，模式保持“完全权限”
      const callsBefore = setPermissionMode.mock.calls.length;
      h.api.setPermissionMode.mockRejectedValueOnce(
        new ApiError(409, 'busy', { error: 'busy', message: '正在执行，稍后再切换' }),
      );
      fireEvent.click(screen.getByTestId('composer-permission'));
      fireEvent.click(await screen.findByTestId('permission-option-default'));
      await waitFor(() =>
        expect(screen.getByText('切换审批模式失败：正在执行，稍后再切换')).toBeInTheDocument(),
      );
      expect(setPermissionMode).toHaveBeenCalledTimes(callsBefore);
      expect(screen.getByTestId('composer-permission')).toHaveTextContent('完全权限');
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('子智能体开关：connected 恢复关闭态；切换走 api.setAgentSettings 并由桌面壳持久化；写盘/API 失败提示', async () => {
    const setAgentSettings = vi.fn(
      async (_settings: {
        subagentsEnabled: boolean;
        coordinatorMode: boolean;
        forkEnabled: boolean;
      }): Promise<{ ok: boolean; error?: string }> => ({ ok: true }),
    );
    window.mewcodeDesktop = { setAgentSettings };
    try {
      await renderApp();
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('connected', {
            session: 's-1',
            cwd: 'D:\\work\\demo',
            model: 'deepseek-v4',
            provider: 'DeepSeek',
            models: ['deepseek-v4'],
            permissionMode: 'default',
            plan: false,
            subagentsEnabled: false,
            coordinatorMode: false,
            forkEnabled: true,
          }),
        );
      });
      // 关闭态：底栏出现“子智能体已关闭”提示，模型菜单里的开关为关
      await waitFor(() => expect(screen.getByTestId('subagents-off-chip')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('composer-model'));
      const sw = await screen.findByTestId('model-subagents-switch');
      expect(sw).toHaveAttribute('aria-checked', 'false');
      // 切到开启：后端成功 → 按返回的生效值回填 → 桌面壳按 configured 写盘一次，提示消失
      h.api.setAgentSettings.mockResolvedValueOnce({
        ok: true,
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: true,
        configured: { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true },
      });
      fireEvent.click(sw);
      await waitFor(() =>
        expect(h.api.setAgentSettings).toHaveBeenCalledWith({ subagentsEnabled: true, coordinatorMode: false }),
      );
      await waitFor(() =>
        expect(setAgentSettings).toHaveBeenCalledWith({
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
        }),
      );
      await waitFor(() => expect(screen.queryByTestId('subagents-off-chip')).toBeNull());
      expect(screen.getByTestId('model-subagents-switch')).toHaveAttribute('aria-checked', 'true');

      // 后端切换成功但写盘失败：生效态保持（关闭）+ 横幅
      setAgentSettings.mockResolvedValueOnce({ ok: false, error: '磁盘只读' });
      h.api.setAgentSettings.mockResolvedValueOnce({
        ok: true,
        subagentsEnabled: false,
        coordinatorMode: false,
        forkEnabled: true,
        configured: { subagentsEnabled: false, coordinatorMode: false, forkEnabled: true },
      });
      fireEvent.click(screen.getByTestId('model-subagents-switch'));
      await waitFor(() =>
        expect(screen.getByText('智能体设置已生效，但保存失败：磁盘只读')).toBeInTheDocument(),
      );
      await waitFor(() => expect(screen.getByTestId('subagents-off-chip')).toBeInTheDocument());

      // 后端切换失败：不写盘，保持关闭
      const callsBefore = setAgentSettings.mock.calls.length;
      h.api.setAgentSettings.mockRejectedValueOnce(
        new ApiError(500, 'boom', { error: 'boom', message: '服务异常' }),
      );
      fireEvent.click(screen.getByTestId('model-subagents-switch'));
      await waitFor(() =>
        expect(screen.getByText('切换智能体设置失败：服务异常')).toBeInTheDocument(),
      );
      expect(setAgentSettings).toHaveBeenCalledTimes(callsBefore);
      expect(screen.getByTestId('subagents-off-chip')).toBeInTheDocument();
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('智能体三开关：关闭子智能体自动置协调者 false；设置面板透传三值；agent_settings 事件与旧 subagents 事件兼容', async () => {
    const setAgentSettings = vi.fn(
      async (_settings: {
        subagentsEnabled: boolean;
        coordinatorMode: boolean;
        forkEnabled: boolean;
      }): Promise<{ ok: boolean; error?: string }> => ({ ok: true }),
    );
    window.mewcodeDesktop = { setAgentSettings };
    try {
      await renderApp();
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('connected', {
            session: 's-1',
            cwd: 'D:\\work\\demo',
            subagentsEnabled: true,
            coordinatorMode: true,
            forkEnabled: false,
          }),
        );
      });
      // 打开设置 → 高级 → 智能体开关：三值按 connected 生效值透传给面板，桥与回调均可用
      fireEvent.keyDown(window, { key: ',', ctrlKey: true });
      await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('settings-nav-agents'));
      const probe = await screen.findByTestId('advanced-probe');
      expect(probe).toHaveAttribute('data-section', 'agents');
      expect(probe).toHaveAttribute('data-subagents', 'true');
      expect(probe).toHaveAttribute('data-coordinator', 'true');
      expect(probe).toHaveAttribute('data-fork', 'false');
      expect(probe).toHaveAttribute('data-has-bridge', 'true');
      expect(probe).toHaveAttribute('data-has-callback', 'true');
      expect(probe).toHaveAttribute('data-platform', String(navigator.platform ?? ''));

      // 关闭子智能体：后端返回生效值（协调者被自动置 false）→ 面板三值随之更新，并按 configured 写盘
      h.api.setAgentSettings.mockResolvedValueOnce({
        ok: true,
        subagentsEnabled: false,
        coordinatorMode: false,
        forkEnabled: false,
        configured: { subagentsEnabled: false, coordinatorMode: false, forkEnabled: false },
      });
      fireEvent.click(screen.getByTestId('probe-subagents-off'));
      await waitFor(() =>
        expect(h.api.setAgentSettings).toHaveBeenCalledWith({ subagentsEnabled: false }),
      );
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-subagents', 'false');
        expect(p).toHaveAttribute('data-coordinator', 'false');
        expect(p).toHaveAttribute('data-fork', 'false');
      });
      expect(setAgentSettings).toHaveBeenCalledWith({
        subagentsEnabled: false,
        coordinatorMode: false,
        forkEnabled: false,
      });

      // 关设置后收到 agent_settings 事件（其他窗口/桌面壳触发）：三值更新，重开后生效
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId('settings-dialog')).toBeNull());
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('agent_settings', {
            subagentsEnabled: true,
            coordinatorMode: true,
            forkEnabled: true,
            configured: { subagentsEnabled: true, coordinatorMode: true, forkEnabled: false },
          }),
        );
      });
      fireEvent.keyDown(window, { key: ',', ctrlKey: true });
      await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('settings-nav-agents'));
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-subagents', 'true');
        expect(p).toHaveAttribute('data-coordinator', 'true');
        expect(p).toHaveAttribute('data-fork', 'true');
      });

      // 旧 subagents 事件仍兼容：关闭时同步把协调者置 false，其余开关保持
      act(() => {
        latestConn().opts.onEvent?.(rawEvent('subagents', { enabled: false }));
      });
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-subagents', 'false');
        expect(p).toHaveAttribute('data-coordinator', 'false');
        expect(p).toHaveAttribute('data-fork', 'true');
      });

      // 旧后端 connected 帧不带 coordinatorMode/forkEnabled：重新开启后再以 subagentsEnabled:false 复位，
      // 仍应保证「子智能体关闭 → 协调者 false」，forkEnabled 保持当前值。
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('agent_settings', {
            subagentsEnabled: true,
            coordinatorMode: true,
            forkEnabled: true,
          }),
        );
      });
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-subagents', 'true');
        expect(p).toHaveAttribute('data-coordinator', 'true');
      });
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('connected', {
            session: 's-1',
            cwd: 'D:\\work\\demo',
            subagentsEnabled: false,
          }),
        );
      });
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-subagents', 'false');
        expect(p).toHaveAttribute('data-coordinator', 'false');
        expect(p).toHaveAttribute('data-fork', 'true');
      });
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('递归深度：connected 恢复、设置面板透传、修改走 api.setAgentSettings 并由桌面壳持久化、agent_settings 事件更新', async () => {
    const setAgentSettings = vi.fn(
      async (_settings: {
        subagentsEnabled: boolean;
        coordinatorMode: boolean;
        forkEnabled: boolean;
        maxSubagentDepth?: number;
      }): Promise<{ ok: boolean; error?: string }> => ({ ok: true }),
    );
    window.mewcodeDesktop = { setAgentSettings };
    try {
      await renderApp();
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('connected', {
            session: 's-1',
            cwd: 'D:\\work\\demo',
            subagentsEnabled: true,
            coordinatorMode: false,
            forkEnabled: true,
            maxSubagentDepth: 2,
          }),
        );
      });
      fireEvent.keyDown(window, { key: ',', ctrlKey: true });
      await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('settings-nav-agents'));
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-depth', '2');
      });

      // 改为 4 层：后端返回新的生效值与 configured → 面板更新 → 桌面壳收到含深度的 configured
      h.api.setAgentSettings.mockResolvedValueOnce({
        ok: true,
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: true,
        maxSubagentDepth: 4,
        configured: {
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
          maxSubagentDepth: 4,
        },
      });
      fireEvent.click(screen.getByTestId('probe-depth-4'));
      await waitFor(() =>
        expect(h.api.setAgentSettings).toHaveBeenCalledWith({ maxSubagentDepth: 4 }),
      );
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-depth', '4');
      });
      await waitFor(() =>
        expect(setAgentSettings).toHaveBeenCalledWith({
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
          maxSubagentDepth: 4,
        }),
      );

      // agent_settings 事件（其他窗口/桌面壳触发）：深度更新并夹紧到 0..5
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('agent_settings', {
            subagentsEnabled: true,
            coordinatorMode: false,
            forkEnabled: true,
            maxSubagentDepth: 0,
            configured: {
              subagentsEnabled: true,
              coordinatorMode: false,
              forkEnabled: true,
              maxSubagentDepth: 0,
            },
          }),
        );
      });
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-depth', '0');
      });

      // 旧后端 / 旧事件缺少 maxSubagentDepth：保持现有值不跳变
      act(() => {
        latestConn().opts.onEvent?.(
          rawEvent('agent_settings', {
            subagentsEnabled: true,
            coordinatorMode: false,
            forkEnabled: true,
          }),
        );
      });
      await waitFor(() => {
        const p = screen.getByTestId('advanced-probe');
        expect(p).toHaveAttribute('data-depth', '0');
      });
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('subagents 事件实时切换；历史回放以最后状态为准', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 2,
      events: [
        ev('connected', { session: 's-1', cwd: 'D:\\work', subagentsEnabled: false }),
        ev('subagents' as never, { enabled: true }),
      ],
    };
    await renderApp();
    await waitFor(() => expect(screen.queryByTestId('subagents-off-chip')).toBeNull());
    act(() => {
      latestConn().opts.onEvent?.(rawEvent('subagents', { enabled: false }));
    });
    await waitFor(() => expect(screen.getByTestId('subagents-off-chip')).toBeInTheDocument());
    act(() => {
      latestConn().opts.onEvent?.(rawEvent('subagents', { enabled: true }));
    });
    await waitFor(() => expect(screen.queryByTestId('subagents-off-chip')).toBeNull());
  });

  it('桌面端顶栏工作区可点击切换；浏览器版保持只读展示', async () => {
    const selectProject = vi.fn(async () => undefined);
    window.mewcodeDesktop = { selectProject };
    try {
      await renderApp();
      act(() => {
        latestConn().opts.onEvent?.(rawEvent('connected', { session: 's-1', cwd: 'D:\\work\\demo' }));
      });
      await waitFor(() => expect(screen.getByTestId('workspace-switch')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('workspace-switch'));
      expect(selectProject).toHaveBeenCalledTimes(1);

      // 设置 → 存储页的按钮也走同一回调
      fireEvent.click(screen.getByTestId('settings-open'));
      await waitFor(() => expect(screen.getByTestId('settings-dialog')).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('settings-nav-storage'));
      const btn = await screen.findByTestId('settings-select-workspace');
      expect(btn).toBeEnabled();
      fireEvent.click(btn);
      expect(selectProject).toHaveBeenCalledTimes(2);
    } finally {
      delete window.mewcodeDesktop;
    }
  });

  it('浏览器版顶栏工作区只读，不渲染切换按钮', async () => {
    await renderApp();
    act(() => {
      latestConn().opts.onEvent?.(rawEvent('connected', { session: 's-1', cwd: 'D:\\work\\demo' }));
    });
    await waitFor(() => expect(screen.getByTestId('workspace-path')).toBeInTheDocument());
    expect(screen.queryByTestId('workspace-switch')).toBeNull();
  });

  it('窗口标题跟随当前会话标题，无标题/无会话时回退为 mewcode', async () => {
    sessionsFixture = [{ sessionId: 's-1', title: '契约会话', current: true }];
    await renderApp();
    await waitFor(() => expect(document.title).toBe('契约会话 · mewcode'));

    cleanup();
    sessionsFixture = [{ sessionId: 's-1', current: true }];
    useSessionStore.setState({ token: '', sessions: [], currentId: null, healthy: false, todos: [] });
    useStreamStore.getState().reset();
    await renderApp();
    await waitFor(() => expect(document.title).toBe('mewcode'));
  });
});

// ---------------------------------------------------------------------------
// P0-1 错误横幅：lastError 可见、可关闭、5s 自动收起；与既有 banner 并存
// ---------------------------------------------------------------------------

describe('App 错误横幅（lastError）', () => {
  it('导出失败写入 lastError → 顶部错误横幅可见、仅渲染一次、可手动关闭', async () => {
    await renderApp();
    fireEvent.click(screen.getByTestId('export-session'));

    const text = await screen.findByText('导出失败：磁盘已满');
    expect(screen.getAllByText('导出失败：磁盘已满')).toHaveLength(1);
    expect(useUiStore.getState().lastError).toBe('导出失败：磁盘已满');

    const banner = text.closest('.mew-banner') as HTMLElement;
    expect(banner).not.toBeNull();
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveAttribute('aria-live', 'polite');
    expect(banner).toHaveAttribute('data-tone', 'danger');

    fireEvent.click(within(banner).getByTestId('banner-close'));
    await waitFor(() => expect(screen.queryByText('导出失败：磁盘已满')).toBeNull());
    expect(useUiStore.getState().lastError).toBeNull();
  });

  it('错误横幅 5 秒后自动收起；新错误出现会重置计时，旧错误不残留', async () => {
    await renderApp();
    vi.useFakeTimers();
    try {
      act(() => {
        useUiStore.getState().setLastError('第一条错误');
      });
      expect(screen.getByText('第一条错误')).toBeInTheDocument();

      // 3s：仍可见
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(screen.getByText('第一条错误')).toBeInTheDocument();

      // 新错误替换旧错误，并重新开始 5s 计时
      act(() => {
        useUiStore.getState().setLastError('第二条错误');
      });
      expect(screen.queryByText('第一条错误')).toBeNull();
      expect(screen.getByText('第二条错误')).toBeInTheDocument();

      // 距第一条已 6s，但距第二条仅 3s → 仍在
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(screen.getByText('第二条错误')).toBeInTheDocument();

      // 距第二条满 5s → 自动收起并清空 store
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(screen.queryByText('第二条错误')).toBeNull();
      expect(useUiStore.getState().lastError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('既有 banner 与错误横幅并存时各出现一次，关闭其一不影响另一个', async () => {
    await renderApp();
    act(() => {
      latestConn().opts.onResync?.();
    });
    expect(await screen.findByText('事件出现缺口，正在重新同步…')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('export-session'));
    expect(await screen.findByText('导出失败：磁盘已满')).toBeInTheDocument();

    expect(screen.getAllByText('导出失败：磁盘已满')).toHaveLength(1);
    expect(screen.getAllByText('事件出现缺口，正在重新同步…')).toHaveLength(1);
    const stack = screen.getByTestId('banner-stack');
    expect(stack.querySelectorAll('.mew-banner')).toHaveLength(2);

    // 关闭既有 banner：按所属横幅收敛关闭按钮，避免误关错误横幅
    const infoBanner = screen.getByText('事件出现缺口，正在重新同步…').closest('.mew-banner') as HTMLElement;
    fireEvent.click(within(infoBanner).getByTestId('banner-close'));
    await waitFor(() => expect(screen.queryByText('事件出现缺口，正在重新同步…')).toBeNull());
    expect(screen.getByText('导出失败：磁盘已满')).toBeInTheDocument();

    // 再关闭错误横幅：store 同步清空
    const errBanner = screen.getByText('导出失败：磁盘已满').closest('.mew-banner') as HTMLElement;
    fireEvent.click(within(errBanner).getByTestId('banner-close'));
    await waitFor(() => expect(screen.queryByText('导出失败：磁盘已满')).toBeNull());
    expect(useUiStore.getState().lastError).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P1-1 空态示例 prompt：点击填入输入框（不自动发送）与 @ 引用提示
// ---------------------------------------------------------------------------

describe('App 空态示例 prompt 与 @ 提示', () => {
  it('点击示例卡片把文本填入输入框但不自动发送；再次点击可替换；@ 提示可见', async () => {
    await renderApp();
    const empty = screen.getByTestId('timeline-empty');
    expect(empty).toHaveTextContent('@ 引用工作区文件');

    const examples = screen.getAllByTestId('empty-example');
    expect(examples).toHaveLength(3);
    const prompts = examples.map((el) => el.textContent ?? '');
    expect(prompts[0]).toContain('帮我梳理这个仓库的结构和入口');

    fireEvent.click(examples[0]);
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    await waitFor(() => expect(input).toHaveValue('帮我梳理这个仓库的结构和入口'));
    expect(input).toHaveFocus();
    expect(h.api.sendMessage).not.toHaveBeenCalled();
    expect(latestConn().sent).toHaveLength(0);

    // 再点第二个示例：草稿被新示例替换，同样不发送
    fireEvent.click(examples[1]);
    await waitFor(() => expect(input).toHaveValue('检查当前工作区的改动并总结'));
    await waitFor(() => expect(input).toHaveFocus());
    expect(h.api.sendMessage).not.toHaveBeenCalled();
  });

  it('点击示例后按 Enter 才真正发送该 prompt', async () => {
    await renderApp();
    fireEvent.click(screen.getAllByTestId('empty-example')[2]);
    const input = await screen.findByDisplayValue('写一个单元测试并跑通');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(1));
    const [content] = h.api.sendMessage.mock.calls[0] as [string];
    expect(content).toContain('写一个单元测试并跑通');
  });
});

// ---------------------------------------------------------------------------
// P2 用户消息编辑 / 重新生成 / 回滚撤销
// ---------------------------------------------------------------------------

describe('App 用户消息编辑与重新生成', () => {
  function userHistory(): void {
    historyFixture = {
      sessionId: 's-1',
      seq: 3,
      events: [
        ev('replay_user', { text: '第一问', record: 0 }),
        ev('replay_assistant', { text: '第一答', record: 1 }),
        ev('replay_user', { text: '原来的问题', record: 2 }),
      ],
    };
  }

  function bubbleOf(text: string): HTMLElement {
    const bubble = screen.getByText(text).closest('.mew-msg-user');
    if (!bubble) throw new Error(`找不到用户气泡：${text}`);
    return bubble as HTMLElement;
  }

  it('编辑用户消息：保存后按 record 调用 editMessage，受理后进入执行态并退出编辑', async () => {
    userHistory();
    await renderApp();
    const bubble = bubbleOf('原来的问题');
    fireEvent.click(within(bubble).getByTestId('user-edit'));
    const input = screen.getByTestId('user-edit-input') as HTMLTextAreaElement;
    expect(input).toHaveValue('原来的问题');
    fireEvent.change(input, { target: { value: '改过的问题' } });
    fireEvent.click(screen.getByTestId('user-edit-save'));
    await waitFor(() => expect(h.api.editMessage).toHaveBeenCalledWith('s-1', 2, '改过的问题'));
    expect(h.api.regenerateMessage).not.toHaveBeenCalled();
    // 受理后进入本轮执行态：编辑区收起，底部出现停止按钮
    await waitFor(() => expect(screen.queryByTestId('user-edit-input')).toBeNull());
    expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止');
    // 执行中不再显示编辑/重新生成按钮
    expect(screen.queryAllByTestId('user-edit')).toHaveLength(0);
    expect(screen.queryAllByTestId('user-regenerate')).toHaveLength(0);
  });

  it('重新生成：点击后按 record 调用 regenerateMessage，受理后进入执行态', async () => {
    userHistory();
    await renderApp();
    fireEvent.click(within(bubbleOf('原来的问题')).getByTestId('user-regenerate'));
    await waitFor(() => expect(h.api.regenerateMessage).toHaveBeenCalledWith('s-1', 2));
    expect(h.api.editMessage).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止'));
  });

  it('请求在途时再次点击按忙处理：只发一次请求并提示稍后', async () => {
    userHistory();
    await renderApp();
    let resolveRegenerate!: () => void;
    h.api.regenerateMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRegenerate = resolve;
        }),
    );
    fireEvent.click(within(bubbleOf('原来的问题')).getByTestId('user-regenerate'));
    await waitFor(() => expect(h.api.regenerateMessage).toHaveBeenCalledTimes(1));
    // 先进入执行态：POST 还在途时按钮已隐藏、底部显示停止
    await waitFor(() => expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止'));
    expect(screen.queryAllByTestId('user-regenerate')).toHaveLength(0);
    // 秒回任务：loop_complete 抢在 POST 返回前到达 → 界面先回到空闲、操作按钮重新出现
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('composer-stop')).toBeNull());
    // 此时首次请求仍未返回（sendingRef 仍为忙）：再点应被 App 拦住，不发第二个请求
    fireEvent.click(within(bubbleOf('原来的问题')).getByTestId('user-regenerate'));
    expect(await screen.findByText('上一轮还在执行，等它结束再操作')).toBeInTheDocument();
    expect(h.api.regenerateMessage).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRegenerate();
    });
    // 请求终于落定后仍保持空闲
    await waitFor(() => expect(screen.queryByTestId('composer-stop')).toBeNull());
    expect(screen.queryAllByTestId('user-regenerate')).toHaveLength(2);
  });

  it('编辑请求在 loop_complete 之后才返回：不把已结束的轮次重新标成执行中', async () => {
    userHistory();
    await renderApp();
    let resolveEdit!: () => void;
    h.api.editMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveEdit = resolve;
        }),
    );
    const bubble = bubbleOf('原来的问题');
    fireEvent.click(within(bubble).getByTestId('user-edit'));
    fireEvent.change(screen.getByTestId('user-edit-input'), { target: { value: '改过的问题' } });
    fireEvent.click(screen.getByTestId('user-edit-save'));
    await waitFor(() => expect(h.api.editMessage).toHaveBeenCalledWith('s-1', 2, '改过的问题'));
    // 不等 POST 返回就先进入执行态：编辑区收起、底部出现停止
    await waitFor(() => expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止'));
    expect(screen.queryByTestId('user-edit-input')).toBeNull();
    // 秒回任务：POST 返回前 loop_complete 已到（loopActive 已切回 false）
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('composer-stop')).toBeNull());
    // 之后 POST 才 resolve：不能重新置执行态/等首字，编辑与重新生成按钮应恢复可用
    await act(async () => {
      resolveEdit();
    });
    await waitFor(() => expect(screen.queryAllByTestId('user-edit')).toHaveLength(2));
    expect(screen.queryByTestId('composer-stop')).toBeNull();
    expect(screen.getByTestId('composer-input')).toBeInTheDocument();
    expect(screen.getByTestId('composer-input')).not.toBeDisabled();
  });

  it('重新生成请求在 loop_complete 之后才返回：不把已结束的轮次重新标成执行中', async () => {
    userHistory();
    await renderApp();
    let resolveRegenerate!: () => void;
    h.api.regenerateMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRegenerate = resolve;
        }),
    );
    fireEvent.click(within(bubbleOf('原来的问题')).getByTestId('user-regenerate'));
    await waitFor(() => expect(h.api.regenerateMessage).toHaveBeenCalledWith('s-1', 2));
    await waitFor(() => expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止'));
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('composer-stop')).toBeNull());
    await act(async () => {
      resolveRegenerate();
    });
    await waitFor(() => expect(screen.queryAllByTestId('user-regenerate')).toHaveLength(2));
    expect(screen.queryByTestId('composer-stop')).toBeNull();
  });

  it('失败文案：409 统一提示忙；404 取后端 error 友好化并回滚到空闲态', async () => {
    userHistory();
    await renderApp();
    const bubble = bubbleOf('原来的问题');
    h.api.regenerateMessage.mockRejectedValueOnce(
      new ApiError(409, 'busy', { error: 'busy', message: '正在执行，稍后再试' }),
    );
    fireEvent.click(within(bubble).getByTestId('user-regenerate'));
    await waitFor(() =>
      expect(screen.getByTestId('banner-stack')).toHaveTextContent('上一轮还在执行，等它结束再操作'),
    );
    expect(screen.queryByTestId('composer-stop')).toBeNull();

    h.api.editMessage.mockRejectedValueOnce(
      new ApiError(404, 'not found', { error: 'unknown_record', message: 'record not found' }),
    );
    fireEvent.click(within(bubble).getByTestId('user-edit'));
    fireEvent.change(screen.getByTestId('user-edit-input'), { target: { value: '改过的问题' } });
    fireEvent.click(screen.getByTestId('user-edit-save'));
    await waitFor(() =>
      expect(screen.getByTestId('banner-stack')).toHaveTextContent(
        '编辑失败：消息不存在或已被删除，请刷新会话后重试',
      ),
    );
    // 回滚到空闲态：不残留停止按钮与编辑区，用户气泡恢复可操作（重新点击编辑可再次修改）
    expect(screen.queryByTestId('user-edit-input')).toBeNull();
    expect(screen.queryByTestId('composer-stop')).toBeNull();
    expect(within(bubble).getByTestId('user-edit')).toBeEnabled();
    expect(within(bubble).getByTestId('user-regenerate')).toBeEnabled();
  });
});

describe('App 会话分叉', () => {
  function userHistory(): void {
    historyFixture = {
      sessionId: 's-1',
      seq: 4,
      events: [
        ev('replay_user', { text: '第一问', record: 0 }),
        ev('replay_assistant', { text: '第一答', record: 1 }),
        ev('replay_user', { text: '分叉点问题', record: 2 }),
        ev('replay_assistant', { text: '分叉点回答', record: 3 }),
      ],
    };
  }

  function bubbleOf(text: string): HTMLElement {
    const bubble = screen.getByText(text).closest('.mew-msg-user');
    if (!bubble) throw new Error(`找不到用户气泡：${text}`);
    return bubble as HTMLElement;
  }

  it('点击用户消息「分叉」：调用 forkSession(record)、切到新会话、刷新列表并显示分隔线与徽标', async () => {
    userHistory();
    h.api.forkSession = vi.fn(
      async (sessionId: string, messageIndex: number) => {
        sessionsFixture = [
          {
            sessionId: 's-fork',
            title: '契约会话（分叉）',
            current: true,
            fork: {
              sourceSessionId: sessionId,
              sourceTitle: '契约会话',
              forkRecord: messageIndex,
              forkedAt: 1_700_000_000_000,
            },
          },
          { sessionId: 's-1', title: '契约会话', current: false },
        ];
        return {
          sessionId: 's-fork',
          title: '契约会话（分叉）',
          sourceSessionId: sessionId,
          forkRecord: messageIndex,
          forkedAt: 1_700_000_000_000,
        };
      },
    );
    await renderApp();
    fireEvent.click(within(bubbleOf('分叉点问题')).getByTestId('user-action-fork'));
    await waitFor(() => expect(h.api.forkSession).toHaveBeenCalledWith('s-1', 2));
    await waitFor(() =>
      expect(screen.getByTestId('banner-stack')).toHaveTextContent(
        '已从该消息分叉出新会话：契约会话（分叉）',
      ),
    );
    // 当前会话切到分叉会话：以新 id 拉历史；后端已切换，无需再 activate 一次
    await waitFor(() => expect(h.api.history).toHaveBeenCalledWith('s-fork'));
    expect(h.api.activateSession).not.toHaveBeenCalled();
    // 分叉分隔线在上方、侧栏出现“分叉”徽标
    await waitFor(() => expect(screen.getByTestId('fork-divider')).toBeInTheDocument());
    expect(screen.getByTestId('fork-divider')).toHaveTextContent('分叉自「契约会话」');
    expect(screen.getByTestId('session-fork-badge')).toBeInTheDocument();
  });

  it('分叉被拒（409 忙）：提示稍后重试且不切换会话', async () => {
    userHistory();
    h.api.forkSession = vi.fn(async () => {
      throw new ApiError(409, 'busy', { error: 'busy', message: '正在执行，稍后再试' });
    });
    await renderApp();
    fireEvent.click(within(bubbleOf('分叉点问题')).getByTestId('user-action-fork'));
    await waitFor(() =>
      expect(screen.getByTestId('banner-stack')).toHaveTextContent('上一轮还在执行，等它结束再操作'),
    );
    expect(h.api.history).not.toHaveBeenCalledWith('s-fork');
    expect(screen.getByText('分叉点问题')).toBeInTheDocument();
  });

  it('分叉失败（404 原会话不存在）：给出友好提示', async () => {
    userHistory();
    h.api.forkSession = vi.fn(async () => {
      throw new ApiError(404, 'not found', { error: 'unknown_session' });
    });
    await renderApp();
    fireEvent.click(within(bubbleOf('分叉点问题')).getByTestId('user-action-fork'));
    await waitFor(() =>
      expect(screen.getByTestId('banner-stack')).toHaveTextContent('分叉失败：原会话已不存在，请刷新后重试'),
    );
    expect(h.api.history).not.toHaveBeenCalledWith('s-fork');
  });
});

describe('App 回滚撤销横幅', () => {
  const cp = {
    id: 1,
    recordCount: 2,
    userText: '把首页配色改深一点',
    ts: 1_700_000_000_000,
    files: ['frontend/src/theme.ts'],
  };

  function rewindHistory(): void {
    historyFixture = {
      sessionId: 's-1',
      seq: 5,
      events: [
        ev('replay_user', { text: '旧问题', record: 0 }),
        ev('replay_assistant', { text: '旧回答', record: 1 }),
        ev('checkpoint', { ...cp }),
      ],
    };
    h.api.listCheckpoints.mockResolvedValue([cp]);
    h.api.previewCheckpoint.mockResolvedValue({
      userText: cp.userText,
      recordCount: cp.recordCount,
      files: [],
    });
    h.api.rewindSession.mockResolvedValue({
      changedFiles: [],
      truncatedRecords: 2,
      undoToken: 'undo-token-1',
    });
  }

  async function doRewind(): Promise<void> {
    await renderApp();
    fireEvent.click(await screen.findByRole('button', { name: /回滚到此/ }));
    fireEvent.click(await screen.findByText('只恢复对话'));
    // Mantine Popover 在 App 测试环境（非 env="test"）里带过渡样式，按 testid 定位确认区再点文本。
    const confirm = await screen.findByTestId('checkpoint-confirm');
    fireEvent.click(within(confirm).getByText('确认'));
    await waitFor(() =>
      expect(h.api.rewindSession).toHaveBeenCalledWith('s-1', 1, 'conversation_only'),
    );
  }

  it('回滚响应带 undoToken 时展示撤销横幅；点击撤销调用 undoRewind 并重载历史', async () => {
    rewindHistory();
    await doRewind();
    const banner = await screen.findByTestId('rewind-undo-banner');
    expect(banner).toHaveTextContent('已回滚到检查点「把首页配色改深一点」');
    const before = h.api.history.mock.calls.length;
    fireEvent.click(screen.getByTestId('rewind-undo-button'));
    await waitFor(() => expect(h.api.undoRewind).toHaveBeenCalledWith('s-1', 'undo-token-1'));
    await waitFor(() => expect(screen.queryByTestId('rewind-undo-banner')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('banner-stack')).toHaveTextContent('已撤销回滚'));
    await waitFor(() => expect(h.api.history.mock.calls.length).toBeGreaterThan(before));
  });

  it('撤销返回 410 时清掉横幅并提示已过期', async () => {
    rewindHistory();
    await doRewind();
    await screen.findByTestId('rewind-undo-banner');
    h.api.undoRewind.mockRejectedValueOnce(
      new ApiError(410, 'undo expired', { error: 'undo_expired' }),
    );
    fireEvent.click(screen.getByTestId('rewind-undo-button'));
    await waitFor(() => expect(screen.queryByTestId('rewind-undo-banner')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('banner-stack')).toHaveTextContent(
        '撤销已过期（回滚后已有新消息或会话已切换）',
      ),
    );
  });

  it('撤销横幅可关闭，关闭不调用撤销接口', async () => {
    rewindHistory();
    await doRewind();
    await screen.findByTestId('rewind-undo-banner');
    fireEvent.click(screen.getByTestId('rewind-undo-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('rewind-undo-banner')).toBeNull());
    expect(h.api.undoRewind).not.toHaveBeenCalled();
  });

  it('回滚响应没有 undoToken 时不显示撤销横幅', async () => {
    rewindHistory();
    h.api.rewindSession.mockResolvedValue({ changedFiles: [], truncatedRecords: 2 });
    await doRewind();
    await waitFor(() => expect(h.api.rewindSession).toHaveBeenCalled());
    expect(screen.queryByTestId('rewind-undo-banner')).toBeNull();
  });

  it('编辑被受理后清掉撤销横幅并进入执行态', async () => {
    rewindHistory();
    await doRewind();
    await screen.findByTestId('rewind-undo-banner');
    const bubble = screen.getByText('旧问题').closest('.mew-msg-user') as HTMLElement;
    fireEvent.click(within(bubble).getByTestId('user-edit'));
    fireEvent.change(screen.getByTestId('user-edit-input'), { target: { value: '旧问题（改）' } });
    fireEvent.click(screen.getByTestId('user-edit-save'));
    await waitFor(() => expect(h.api.editMessage).toHaveBeenCalledWith('s-1', 0, '旧问题（改）'));
    await waitFor(() => expect(screen.queryByTestId('rewind-undo-banner')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('composer-stop')).toHaveTextContent('停止'));
  });

  it('SSE clear 清空时间线与检查点，随后的 replay/checkpoint 帧重新填充', async () => {
    rewindHistory();
    await renderApp();
    expect(await screen.findByTestId('checkpoint-marker')).toBeInTheDocument();
    act(() => {
      latestConn().opts.onEvent?.(ev('clear', {}));
    });
    await waitFor(() => expect(screen.queryByTestId('checkpoint-marker')).toBeNull());
    expect(screen.queryByText('旧问题')).toBeNull();
    act(() => {
      latestConn().opts.onEvent?.(ev('replay_user', { text: '恢复的问题', record: 0 }));
      latestConn().opts.onEvent?.(ev('checkpoint', { ...cp, id: 9, userText: '恢复的检查点' }));
    });
    expect(await screen.findByTestId('checkpoint-marker')).toBeInTheDocument();
    expect(screen.getByText('恢复的问题')).toBeInTheDocument();
  });
});

describe('App 待发送队列拖拽排序', () => {
  async function sendText(text: string): Promise<void> {
    const composer = screen.getByTestId('composer-input');
    fireEvent.change(composer, { target: { value: text } });
    fireEvent.keyDown(composer, { key: 'Enter' });
  }

  async function queueThree(): Promise<void> {
    await renderApp();
    await sendText('第一条');
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledWith('第一条'));
    await sendText('第二条');
    await sendText('第三条');
    await sendText('第四条');
    await waitFor(() => expect(screen.getAllByTestId('queue-item')).toHaveLength(3));
  }

  it('把队首拖到队尾后按新顺序发送，且不触发额外发送', async () => {
    await queueThree();
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条');
    expect(screen.getAllByTestId('queue-item')[2]).toHaveTextContent('第四条');

    const handles = screen.getAllByTestId('queue-drag-handle');
    const items = screen.getAllByTestId('queue-item');
    fireEvent.dragStart(handles[0]!);
    fireEvent.dragOver(items[2]!);
    fireEvent.drop(items[2]!);

    await waitFor(() => {
      const after = screen.getAllByTestId('queue-item');
      expect(after[0]).toHaveTextContent('第三条');
      expect(after[1]).toHaveTextContent('第四条');
      expect(after[2]).toHaveTextContent('第二条');
    });
    expect(screen.getAllByTestId('queue-item')[2]).not.toHaveClass('mew-queue-item-dragging');
    expect(screen.getAllByTestId('queue-item')[2]).not.toHaveClass('mew-queue-item-drag-over');
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);

    // loop_complete 后按新顺序逐条放行（队首是第三条）
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(2));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第三条');
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(3));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第四条');
    act(() => {
      latestConn().opts.onEvent?.(ev('loop_complete', {}));
    });
    await waitFor(() => expect(h.api.sendMessage).toHaveBeenCalledTimes(4));
    expect(h.api.sendMessage).toHaveBeenLastCalledWith('第二条');
  });

  it('键盘 ↑/↓ 可移动队列项，边界处不循环', async () => {
    await queueThree();
    const handles = screen.getAllByTestId('queue-drag-handle');
    fireEvent.keyDown(handles[2]!, { key: 'ArrowUp' });
    await waitFor(() => {
      const after = screen.getAllByTestId('queue-item');
      expect(after[0]).toHaveTextContent('第二条');
      expect(after[1]).toHaveTextContent('第四条');
      expect(after[2]).toHaveTextContent('第三条');
    });
    // 队首再按 ↑ 不动；队尾再按 ↓ 不动
    fireEvent.keyDown(screen.getAllByTestId('queue-drag-handle')[0]!, { key: 'ArrowUp' });
    fireEvent.keyDown(screen.getAllByTestId('queue-drag-handle')[2]!, { key: 'ArrowDown' });
    expect(screen.getAllByTestId('queue-item')[0]).toHaveTextContent('第二条');
    expect(screen.getAllByTestId('queue-item')[2]).toHaveTextContent('第三条');
    expect(h.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('拖拽结束或拖到自身不改变顺序；编辑保存后顺序保留', async () => {
    await queueThree();
    const handles = screen.getAllByTestId('queue-drag-handle');
    const items = screen.getAllByTestId('queue-item');
    fireEvent.dragStart(handles[1]!);
    fireEvent.dragOver(items[1]!);
    fireEvent.drop(items[1]!);
    expect(screen.getAllByTestId('queue-item')[1]).toHaveTextContent('第三条');
    // 编辑队尾再保存，顺序保持不变
    fireEvent.click(screen.getAllByTestId('queue-edit')[2]!);
    const input = screen.getByTestId('queue-edit-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '第四条（改）' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const after = screen.getAllByTestId('queue-item');
    expect(after[0]).toHaveTextContent('第二条');
    expect(after[1]).toHaveTextContent('第三条');
    expect(after[2]).toHaveTextContent('第四条（改）');
  });
});

describe('App 通用文件预览/编辑（FileViewer 入口）', () => {
  it('右面板文件行「打开」→ 预览工作区文本 → 关闭弹层', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 3,
      events: [
        ev('tool_use', { toolId: 't-1', toolName: 'WriteFile', args: { file_path: 'src/a.ts' } }),
        ev('tool_result', { toolId: 't-1', output: 'ok', elapsed: 120 }),
        ev('file_change', {
          toolId: 't-1',
          path: 'src/a.ts',
          kind: 'modify',
          before: 'old\n',
          after: 'new\n',
        }),
      ],
    };
    openRightPanel();
    await renderApp();

    const panel = screen.getByTestId('right-panel');
    fireEvent.click(within(panel).getByTestId('panel-tab-files'));
    await waitFor(() => expect(within(panel).getAllByTestId('file-item')).toHaveLength(1));
    const file = within(panel).getByTestId('file-item');
    fireEvent.click(within(file).getByTestId('file-open'));

    await waitFor(() => expect(screen.getByTestId('file-viewer')).toBeInTheDocument());
    expect(h.api.readWorkspaceFile).toHaveBeenCalledWith('src/a.ts');
    await waitFor(() =>
      expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('hello world'),
    );
    expect(screen.getByTestId('file-viewer-title')).toHaveTextContent('a.ts');
    expect(screen.getByTestId('file-viewer-path')).toHaveTextContent('src/a.ts');

    fireEvent.click(screen.getByTestId('file-viewer-close'));
    await waitFor(() => expect(screen.queryByTestId('file-viewer')).toBeNull());
  });

  it('用户消息文件卡片 → 读取附件并预览（附件只读）', async () => {
    historyFixture = {
      sessionId: 's-1',
      seq: 1,
      events: [
        ev('replay_user', {
          text: '',
          files: [{ id: 'att_9', name: 'notes.txt', media_type: 'text/plain', size: 5 }],
          record: 1,
        }),
      ],
    };
    await renderApp();
    await waitFor(() => expect(screen.getAllByTestId('timeline-user-file')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('timeline-user-file-open'));

    await waitFor(() => expect(screen.getByTestId('file-viewer')).toBeInTheDocument());
    expect(h.api.readAttachmentFile).toHaveBeenCalledWith('att_9');
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('hello'));
    expect(screen.getByTestId('file-viewer-title')).toHaveTextContent('notes.txt');
    expect(screen.queryByTestId('file-viewer-edit')).toBeNull();
    expect(screen.getByTestId('file-viewer').textContent).toContain('附件只读');

    fireEvent.click(screen.getByTestId('file-viewer-close'));
    await waitFor(() => expect(screen.queryByTestId('file-viewer')).toBeNull());
  });
});
