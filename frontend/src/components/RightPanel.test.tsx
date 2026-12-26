import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import {
  PanelCloseContext,
  RIGHT_PANEL_OPEN_KEY,
  RIGHT_PANEL_TAB_KEY,
  RightPanel,
  deriveFiles,
  deriveSteps,
  describeStepTarget,
  diffLineCounts,
  persistPanelOpen,
  readPanelOpen,
  splitLines,
  type RightPanelProps,
} from './RightPanel';
import { useSessionStore } from '../stores/session';
import type { Block } from '../stores/reduce';
import type { TodoItem } from '../types/protocol';

beforeEach(() => {
  window.localStorage.clear();
  useSessionStore.setState({
    token: '',
    sessions: [],
    currentId: null,
    healthy: false,
    todos: [],
  });
});

function block(partial: Partial<Block> & Pick<Block, 'kind'>): Block {
  return { id: partial.id ?? 'x', ...partial } as Block;
}

function toolBlock(partial: Partial<Block> & Pick<Block, 'id'>): Block {
  return block({ kind: 'tool', toolId: `tool_${partial.id}`, toolName: 'ReadFile', ...partial });
}

function renderPanel(overrides: Partial<RightPanelProps> = {}) {
  const props: RightPanelProps = {
    blocks: [],
    todos: [],
    sessionId: '20260101-abcdef',
    contextUsage: null,
    usage: null,
    usageTotals: { input: 0, output: 0 },
    usageTurns: [],
    ...overrides,
  };
  return render(<RightPanel {...props} />);
}

const TODOS: TodoItem[] = [
  { id: 't1', content: '拆分右侧面板', status: 'in_progress', priority: 1 },
  { id: 't2', content: '补齐状态栏测试', status: 'pending', priority: 2 },
];

describe('deriveSteps（工具调用 → 步骤）', () => {
  it('只抽取 tool 块，保持时间线顺序，编号连续', () => {
    const blocks: Block[] = [
      block({ id: 'u1', kind: 'user', text: '帮我改文件' }),
      toolBlock({ id: 't1', toolName: 'WriteFile', args: { file_path: 'src/foo.ts' }, output: 'ok' }),
      block({ id: 'p1', kind: 'permission', permission: { id: 'perm_1', toolName: 'WriteFile', description: '' } }),
      toolBlock({ id: 't2', toolName: 'Bash', args: { cmd: 'npm test' } }),
    ];
    const steps = deriveSteps(blocks);
    expect(steps).toHaveLength(2);
    expect(steps.map((s) => s.index)).toEqual([1, 2]);
    expect(steps.map((s) => s.blockId)).toEqual(['t1', 't2']);
    expect(steps.map((s) => s.toolName)).toEqual(['WriteFile', 'Bash']);
    expect(steps.map((s) => s.target)).toEqual(['src/foo.ts', 'npm test']);
  });

  it('状态判定：无 output → running；isError → error；有 output → done（含空串）', () => {
    const steps = deriveSteps([
      toolBlock({ id: 'run', toolName: 'Bash', args: { cmd: 'sleep 1' } }),
      toolBlock({ id: 'run2', toolName: 'Bash', args: { cmd: 'sleep 2' }, outputStream: '半截输出' }),
      toolBlock({ id: 'err', toolName: 'Bash', args: { cmd: 'false' }, output: 'boom', isError: true }),
      toolBlock({ id: 'ok', toolName: 'Bash', args: { cmd: 'true' }, output: '', elapsed: 420 }),
      toolBlock({ id: 'ok2', toolName: 'Bash', args: { cmd: 'ls' }, output: 'a', isError: false, elapsed: 1200 }),
    ]);
    expect(steps.map((s) => s.status)).toEqual(['running', 'running', 'error', 'done', 'done']);
    expect(steps.map((s) => s.elapsed)).toEqual([null, null, null, 420, 1200]);
  });

  it('fileChange.path 优先于参数，replay 出来的历史工具也能定位到文件', () => {
    const steps = deriveSteps([
      toolBlock({
        id: 't1',
        toolName: 'WriteFile',
        args: { file_path: 'old/path.ts' },
        output: 'ok',
        fileChange: { path: 'src/new.ts', kind: 'modify', before: '', after: '', toolId: 'tool_t1' },
      }),
    ]);
    expect(steps[0].target).toBe('src/new.ts');
  });

  it('空输入返回空数组', () => {
    expect(deriveSteps([])).toEqual([]);
    expect(deriveSteps([block({ id: 'u', kind: 'user', text: 'hi' })])).toEqual([]);
  });
});

describe('describeStepTarget（从参数提炼短目标）', () => {
  it('按工具类别取路径 / 命令 / 搜索模式', () => {
    expect(describeStepTarget('ReadFile', { file_path: 'src/a.ts' })).toBe('src/a.ts');
    expect(describeStepTarget('Bash', { command: 'git status' })).toBe('git status');
    expect(describeStepTarget('Bash', { script: 'ls -la' })).toBe('ls -la');
    expect(describeStepTarget('Glob', { pattern: '**/*.ts', path: 'src' })).toBe('**/*.ts @ src');
    expect(describeStepTarget('Grep', { query: 'settleApproval', cwd: 'frontend' })).toBe('settleApproval @ frontend');
    expect(describeStepTarget('Task', { description: '审查右面板' })).toBe('审查右面板');
  });

  it('ApplyPatch 类工具从补丁文本里取第一个文件路径', () => {
    expect(describeStepTarget('ApplyPatch', { patch: '*** Begin Patch\n*** Update File: src/App.tsx\n@@\n' })).toBe(
      'src/App.tsx',
    );
    expect(describeStepTarget('ApplyPatch', { patch: 'diff --git a/src/a.ts b/src/a.ts\n' })).toBe('src/a.ts');
  });

  it('缺失参数或未知工具时给出可读兜底', () => {
    expect(describeStepTarget('Bash', {})).toBe('命令');
    expect(describeStepTarget('Task', {})).toBe('任务');
    expect(describeStepTarget('CustomTool', {})).toBe('—');
    expect(describeStepTarget('CustomTool', { url: 'https://example.com' })).toBe('https://example.com');
  });
});

describe('diffLineCounts / splitLines（增删行数）', () => {
  it('末尾换行不算额外一行，空文本视为 0 行', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\r\nb')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines(undefined)).toEqual([]);
  });

  it('create（before 为空）全是新增，delete（after 为空）全是删除', () => {
    expect(diffLineCounts('', 'l1\nl2\nl3\n')).toEqual({ additions: 3, deletions: 0 });
    expect(diffLineCounts('l1\nl2', '')).toEqual({ additions: 0, deletions: 2 });
  });

  it('modify 用 LCS 统计真正的增删，而不是整段替换', () => {
    expect(diffLineCounts('a\nb\nc\n', 'a\nc\nd\n')).toEqual({ additions: 1, deletions: 1 });
    expect(diffLineCounts('same\n', 'same\n')).toEqual({ additions: 0, deletions: 0 });
    expect(diffLineCounts('a\nb\n', 'x\ny\nz\n')).toEqual({ additions: 3, deletions: 2 });
  });
});

describe('deriveFiles（tool 块上的 fileChange → 文件列表）', () => {
  const change = (path: string, kind: 'create' | 'modify' | 'delete', before: string, after: string) => ({
    path,
    kind,
    before,
    after,
    toolId: '',
  });

  it('只取挂了 fileChange 的 tool 块，并按时间线顺序计算增删', () => {
    const files = deriveFiles([
      block({ id: 'u', kind: 'user', text: 'hi' }),
      toolBlock({
        id: 't1',
        fileChange: { ...change('src/a.ts', 'create', '', 'x\ny\n'), toolId: 'tool_t1' },
      }),
      toolBlock({ id: 't2', toolName: 'Bash', args: { cmd: 'ls' }, output: 'ok' }),
      toolBlock({
        id: 't3',
        fileChange: { ...change('src/b.ts', 'modify', 'a\nb\n', 'a\nc\n'), toolId: 'tool_t3' },
      }),
      block({ id: 'p', kind: 'permission', fileChange: change('ignored.ts', 'create', '', 'x') }),
    ]);
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(files.map((f) => f.kind)).toEqual(['create', 'modify']);
    expect(files.map((f) => f.additions)).toEqual([2, 1]);
    expect(files.map((f) => f.deletions)).toEqual([0, 1]);
    expect(files.map((f) => f.blockId)).toEqual(['t1', 't3']);
  });

  it('没有 fileChange 时返回空列表', () => {
    expect(deriveFiles([toolBlock({ id: 't1', output: 'ok' })])).toEqual([]);
  });
});

describe('RightPanel 渲染（步骤 / 文件 / 上下文 / 待办）', () => {
  it('默认打开「步骤」：空态、页签选中态与头部元信息', () => {
    renderPanel();
    expect(screen.getByTestId('right-panel')).toBeInTheDocument();
    expect(screen.getByText('工作面板')).toBeInTheDocument();
    expect(screen.getByText('0 步骤 · 0 文件')).toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-tab-files')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有执行步骤');
    // 无待办时不出现待办页签
    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    // 会话短 id 在页脚展示
    expect(screen.getByText('20260101')).toBeInTheDocument();
  });

  it('步骤实时态：运行中 / 完成 / 失败，含耗时与步骤徽标', () => {
    const blocks: Block[] = [
      toolBlock({ id: 't1', toolName: 'WriteFile', args: { file_path: 'src/foo.ts' }, output: 'ok', elapsed: 420 }),
      toolBlock({ id: 't2', toolName: 'Bash', args: { cmd: 'npm test' } }),
      toolBlock({ id: 't3', toolName: 'Bash', args: { cmd: 'npm run build' }, output: 'err', isError: true, elapsed: 1200 }),
      block({ id: 'u1', kind: 'user', text: '不是步骤' }),
    ];
    renderPanel({ blocks });
    const items = screen.getAllByTestId('step-item');
    expect(items).toHaveLength(3);
    expect(items.map((el) => el.getAttribute('data-status'))).toEqual(['done', 'running', 'error']);
    expect(screen.getByTestId('panel-badge-steps')).toHaveTextContent('3');
    expect(screen.getByText('3 步骤 · 0 文件')).toBeInTheDocument();

    // 目标 + 状态 + 耗时都进了可访问名称
    expect(screen.getByRole('button', { name: '步骤 1：WriteFile src/foo.ts · 完成 · 420ms' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '步骤 2：Bash npm test · 运行中' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '步骤 3：Bash npm run build · 失败 · 1.2s' })).toBeInTheDocument();
    expect(screen.getByText('420ms')).toBeInTheDocument();
    expect(screen.getByText('1.2s')).toBeInTheDocument();
  });

  it('点击步骤会尝试滚动到时间线里对应的 data-block-id 块', () => {
    const target = document.createElement('div');
    target.setAttribute('data-block-id', 't1');
    const scrollIntoView = vi.fn();
    target.scrollIntoView = scrollIntoView;
    document.body.append(target);
    try {
      renderPanel({
        blocks: [toolBlock({ id: 't1', toolName: 'ReadFile', args: { file_path: 'src/a.ts' }, output: 'ok' })],
      });
      fireEvent.click(screen.getByRole('button', { name: /步骤 1：ReadFile src\/a\.ts/ }));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    } finally {
      target.remove();
    }
  });

  it('步骤 / 文件数随 blocks 更新（history replay 或实时事件到达都重新推导）', () => {
    const { rerender } = render(
      <RightPanel
        blocks={[toolBlock({ id: 't1', toolName: 'Bash', args: { cmd: 'ls' }, output: 'ok' })]}
        todos={[]}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
      />,
    );
    expect(screen.getByText('1 步骤 · 0 文件')).toBeInTheDocument();
    expect(screen.queryByTestId('panel-badge-files')).not.toBeInTheDocument();

    rerender(
      <RightPanel
        blocks={[
          toolBlock({ id: 't1', toolName: 'Bash', args: { cmd: 'ls' }, output: 'ok' }),
          toolBlock({
            id: 't2',
            toolName: 'WriteFile',
            args: { file_path: 'src/new.ts' },
            output: 'ok',
            fileChange: { path: 'src/new.ts', kind: 'create', before: '', after: 'x\n', toolId: 'tool_t2' },
          }),
        ]}
        todos={[]}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
      />,
    );
    expect(screen.getByText('2 步骤 · 1 文件')).toBeInTheDocument();
    expect(screen.getByTestId('panel-badge-files')).toHaveTextContent('1');
    expect(screen.getAllByTestId('step-item')).toHaveLength(2);
  });

  it('「文件」页签：展示路径、类型徽标、增删行数；点击展开 / 收起 diff', () => {
    const blocks: Block[] = [
      toolBlock({
        id: 't1',
        toolName: 'WriteFile',
        args: { file_path: 'src/a.ts' },
        output: 'ok',
        fileChange: { path: 'src/a.ts', kind: 'create', before: '', after: 'l1\nl2\n', toolId: 'tool_t1' },
      }),
      toolBlock({
        id: 't2',
        toolName: 'EditFile',
        args: { file_path: 'src/b.ts' },
        output: 'ok',
        fileChange: { path: 'src/b.ts', kind: 'modify', before: 'a\nb\n', after: 'a\nc\n', toolId: 'tool_t2' },
      }),
      toolBlock({
        id: 't3',
        toolName: 'DeleteFile',
        args: { file_path: 'old.txt' },
        output: 'ok',
        fileChange: { path: 'old.txt', kind: 'delete', before: 'x\ny', after: '', toolId: 'tool_t3' },
      }),
    ];
    renderPanel({ blocks });
    fireEvent.click(screen.getByTestId('panel-tab-files'));
    const list = screen.getByTestId('files-list');
    expect(list).toBeInTheDocument();
    const items = screen.getAllByTestId('file-item');
    expect(items).toHaveLength(3);
    expect(items.map((el) => el.getAttribute('data-kind'))).toEqual(['create', 'modify', 'delete']);
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
    expect(screen.getByText('src/b.ts')).toBeInTheDocument();
    expect(screen.getByText('old.txt')).toBeInTheDocument();
    expect(screen.getByText('新增')).toBeInTheDocument();
    expect(screen.getByText('修改')).toBeInTheDocument();
    expect(screen.getByText('删除')).toBeInTheDocument();
    // 新增：+2 -0；修改：+1 -1；删除：+0 -2
    expect(screen.getByText('+2')).toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
    expect(screen.getByText('+0')).toBeInTheDocument();
    expect(screen.getByText('-0')).toBeInTheDocument();
    expect(screen.getByText('-1')).toBeInTheDocument();
    expect(screen.getByText('-2')).toBeInTheDocument();

    const firstRow = screen.getByRole('button', {
      name: 'src/a.ts · 新增 · 新增 2 行 删除 0 行',
    });
    expect(firstRow).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('file-diff')).not.toBeInTheDocument();

    fireEvent.click(firstRow);
    expect(firstRow).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('file-diff')).toBeInTheDocument();
    expect(screen.getByTestId('diff-view')).toBeInTheDocument();
    expect(screen.getAllByTestId('file-diff')).toHaveLength(1);

    // 展开另一项时前一项自动收起，只保留一份 diff
    const secondRow = screen.getByRole('button', {
      name: 'src/b.ts · 修改 · 新增 1 行 删除 1 行',
    });
    fireEvent.click(secondRow);
    expect(screen.getAllByTestId('file-diff')).toHaveLength(1);
    expect(secondRow).toHaveAttribute('aria-expanded', 'true');
    expect(firstRow).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(secondRow);
    expect(screen.queryByTestId('file-diff')).not.toBeInTheDocument();
  });

  it('文件行「打开」按钮触发 onOpenFile 且不展开 diff；主行仍独立负责展开', () => {
    const onOpenFile = vi.fn();
    renderPanel({
      onOpenFile,
      blocks: [
        toolBlock({
          id: 't1',
          toolName: 'WriteFile',
          args: { file_path: 'src/a.ts' },
          output: 'ok',
          fileChange: { path: 'src/a.ts', kind: 'create', before: '', after: 'a\nb\n', toolId: 'tool_t1' },
        }),
      ],
    });
    fireEvent.click(screen.getByTestId('panel-tab-files'));
    const file = screen.getByTestId('file-item');
    const open = screen.getByTestId('file-open');
    expect(open).toHaveAttribute('aria-label', '打开文件');
    expect(open).toHaveAttribute('title', '打开 src/a.ts');
    // 打开按钮是主展开按钮的兄弟节点，不是嵌套 button
    expect(open.closest('button')).toBe(open);
    expect(within(file).getByRole('button', { name: '打开文件' })).toBe(open);

    fireEvent.click(open);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts');
    // 打开预览不改变折叠态
    expect(screen.queryByTestId('file-diff')).not.toBeInTheDocument();

    // 主行点击仍只展开 diff，不触发打开
    fireEvent.click(screen.getByRole('button', { name: 'src/a.ts · 新增 · 新增 2 行 删除 0 行' }));
    expect(screen.getByTestId('file-diff')).toBeInTheDocument();
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it('「文件」空态：还没有文件变更', () => {
    renderPanel({ blocks: [toolBlock({ id: 't1', toolName: 'Bash', args: { cmd: 'ls' }, output: 'ok' })] });
    fireEvent.click(screen.getByTestId('panel-tab-files'));
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有文件变更');
    expect(screen.queryByTestId('files-list')).not.toBeInTheDocument();
  });

  it('「上下文」页签：占用百分比 / 压力条 / 本轮与累计 / 逐轮用量', () => {
    renderPanel({
      contextUsage: { used: 50_000, window: 200_000 },
      usage: { input: 1_200, output: 300 },
      usageTotals: { input: 12_345, output: 678 },
      usageTurns: [
        { turn: 1, input: 1_000, output: 200 },
        { turn: 2, input: 2_000, output: 400 },
      ],
    });
    fireEvent.click(screen.getByTestId('panel-tab-context'));

    expect(screen.getByTestId('panel-context-percent')).toHaveTextContent('25%');
    const meter = screen.getByTestId('panel-context-bar');
    expect(meter).toHaveAttribute('data-level', 'ok');
    expect(meter).toHaveAttribute('role', 'progressbar');
    expect(meter).toHaveAttribute('aria-valuenow', '25');
    expect(meter).toHaveAttribute('aria-valuemin', '0');
    expect(meter).toHaveAttribute('aria-valuemax', '100');
    // 已用 / 窗口 / 剩余 三个数都展示，并沿用 fmt 缩写
    const nums = screen.getByTestId('context-tab').querySelector('.mew-panel-context-nums');
    expect(nums).not.toBeNull();
    expect(nums).toHaveTextContent('50.0k 已用');
    expect(nums).toHaveTextContent('200.0k 窗口');
    expect(nums).toHaveTextContent('150.0k 剩余');

    expect(screen.getByTestId('panel-usage-round')).toHaveTextContent('本轮');
    expect(screen.getByTestId('panel-usage-round')).toHaveTextContent('1.2k');
    expect(screen.getByTestId('panel-usage-round')).toHaveTextContent('300');
    expect(screen.getByTestId('panel-usage-totals')).toHaveTextContent('累计');
    expect(screen.getByTestId('panel-usage-totals')).toHaveTextContent('12.3k');
    expect(screen.getByTestId('panel-usage-totals')).toHaveTextContent('678');

    expect(screen.getByTestId('turns-count')).toHaveTextContent('2');
    const rows = screen.getAllByTestId('usage-turn');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('#1');
    expect(rows[0]).toHaveTextContent('1.0k');
    expect(rows[0]).toHaveTextContent('200');
    expect(rows[1]).toHaveTextContent('#2');
    expect(rows[1]).toHaveTextContent('2.0k');
    expect(rows[1]).toHaveTextContent('400');
  });

  it('「上下文」压力色与提示：80%–95% 警示黄、≥95% 危急红', () => {
    const { rerender } = render(
      <RightPanel
        blocks={[]}
        todos={[]}
        sessionId="s-1"
        contextUsage={{ used: 85_000, window: 100_000 }}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
      />,
    );
    fireEvent.click(screen.getByTestId('panel-tab-context'));
    expect(screen.getByTestId('panel-context-percent')).toHaveTextContent('85%');
    expect(screen.getByTestId('panel-context-bar')).toHaveAttribute('data-level', 'warning');
    expect(screen.getByText('上下文已超过 80%，留意剩余空间。')).toBeInTheDocument();

    rerender(
      <RightPanel
        blocks={[]}
        todos={[]}
        sessionId="s-1"
        contextUsage={{ used: 96_000, window: 100_000 }}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
      />,
    );
    expect(screen.getByTestId('panel-context-percent')).toHaveTextContent('96%');
    expect(screen.getByTestId('panel-context-bar')).toHaveAttribute('data-level', 'error');
    expect(screen.getByText('上下文即将耗尽，建议压缩上下文或开启新会话。')).toBeInTheDocument();
  });

  it('「上下文」空态与部分数据：无任何用量时的空态、仅逐轮数据时的降级展示', () => {
    const { rerender } = renderPanel();
    fireEvent.click(screen.getByTestId('panel-tab-context'));
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有用量数据');
    expect(screen.queryByTestId('context-tab')).not.toBeInTheDocument();

    // 只有逐轮用量时也展示明细，但没有上下文/累计数字
    rerender(
      <RightPanel
        blocks={[]}
        todos={[]}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[{ turn: 1, input: 100, output: 20 }]}
      />,
    );
    expect(screen.getByTestId('context-tab')).toBeInTheDocument();
    expect(screen.getByText('还没有上下文用量')).toBeInTheDocument();
    expect(screen.getByTestId('panel-usage-round')).toHaveTextContent('—');
    expect(screen.getByTestId('panel-usage-totals')).toHaveTextContent('—');
    expect(screen.getAllByTestId('usage-turn')).toHaveLength(1);

    // 逐轮清空后回到空态
    rerender(
      <RightPanel
        blocks={[]}
        todos={[]}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
      />,
    );
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有用量数据');
  });

  it('有选中的上下文压力但无逐轮数据时，逐轮区域给空提示', () => {
    renderPanel({ contextUsage: { used: 1_000, window: 10_000 } });
    fireEvent.click(screen.getByTestId('panel-tab-context'));
    expect(screen.getByTestId('turns-count')).toHaveTextContent('0');
    expect(screen.getByText('还没有逐轮用量')).toBeInTheDocument();
    expect(screen.queryByTestId('usage-turns')).not.toBeInTheDocument();
  });

  it('页签切换：点「文件」/「上下文」更新选中态并写入 localStorage，重挂载后恢复', () => {
    const { unmount } = renderPanel();
    fireEvent.click(screen.getByTestId('panel-tab-files'));
    expect(screen.getByTestId('panel-tab-files')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'false');
    expect(window.localStorage.getItem(RIGHT_PANEL_TAB_KEY)).toBe('files');
    unmount();

    renderPanel();
    expect(screen.getByTestId('panel-tab-files')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有文件变更');

    fireEvent.click(screen.getByTestId('panel-tab-context'));
    expect(window.localStorage.getItem(RIGHT_PANEL_TAB_KEY)).toBe('context');
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有用量数据');
  });

  it('待办非空时才出现「待办」页签，点开复用 TodoPanel 渲染待办列表', () => {
    useSessionStore.setState({ todos: TODOS });
    const { rerender } = renderPanel({ todos: TODOS });
    const tab = screen.getByTestId('panel-tab-todos');
    expect(tab).toHaveTextContent('待办');
    expect(screen.getByTestId('panel-badge-todos')).toHaveTextContent('2');

    fireEvent.click(tab);
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('todo-panel')).toBeInTheDocument();
    expect(screen.getAllByTestId('todo-item')).toHaveLength(2);
    expect(screen.getByText('拆分右侧面板')).toBeInTheDocument();
    expect(screen.getByText('补齐状态栏测试')).toBeInTheDocument();

    // 待办清空后页签消失，视图安全回落到「步骤」而不是卡在空白页签
    rerender(
      <RightPanel
        blocks={[]}
        todos={[]}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
      />,
    );
    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-empty')).toHaveTextContent('还没有执行步骤');
  });

  it('已持久化到待办页签但待办被清空时，回落到步骤页签', () => {
    window.localStorage.setItem(RIGHT_PANEL_TAB_KEY, 'todos');
    useSessionStore.setState({ todos: [] });
    renderPanel({ todos: [] });
    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
  });

  it('待办全部完成时隐藏「待办」页签并回退到步骤页，onTabChange 仅通知一次', () => {
    window.localStorage.setItem(RIGHT_PANEL_TAB_KEY, 'todos');
    const onTabChange = vi.fn();
    const doneTodos: TodoItem[] = [
      { id: 't1', content: '拆分右侧面板', status: 'completed', priority: 1 },
      { id: 't2', content: '补齐状态栏测试', status: 'completed', priority: 2 },
    ];
    useSessionStore.setState({ todos: doneTodos });
    const { rerender } = renderPanel({ todos: doneTodos, onTabChange });

    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('todo-panel')).not.toBeInTheDocument();
    expect(onTabChange).toHaveBeenCalledTimes(1);
    expect(onTabChange).toHaveBeenCalledWith('steps');
    expect(window.localStorage.getItem(RIGHT_PANEL_TAB_KEY)).toBe('steps');

    // 后续重渲染（列表项变化）不再重复通知
    const extraDone: TodoItem[] = [
      ...doneTodos,
      { id: 't3', content: '回归验证', status: 'completed', priority: 3 },
    ];
    useSessionStore.setState({ todos: extraDone });
    rerender(
      <RightPanel
        blocks={[]}
        todos={extraDone}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
        onTabChange={onTabChange}
      />,
    );
    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(onTabChange).toHaveBeenCalledTimes(1);
  });

  it('部分未完成仍显示待办页签；全部完成后隐藏，再出现未完成项时恢复但不自动跳回', () => {
    const onTabChange = vi.fn();
    useSessionStore.setState({ todos: TODOS });
    const { rerender } = renderPanel({ todos: TODOS, onTabChange });
    expect(screen.getByTestId('panel-tab-todos')).toBeInTheDocument();
    expect(onTabChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('panel-tab-todos'));
    expect(screen.getByTestId('panel-tab-todos')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('todo-panel')).toBeInTheDocument();
    expect(onTabChange).not.toHaveBeenCalled();

    // 全部完成：页签隐藏并回退步骤页
    const done: TodoItem[] = TODOS.map((todo) => ({ ...todo, status: 'completed' }));
    useSessionStore.setState({ todos: done });
    rerender(
      <RightPanel
        blocks={[]}
        todos={done}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
        onTabChange={onTabChange}
      />,
    );
    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(onTabChange).toHaveBeenCalledTimes(1);
    expect(onTabChange).toHaveBeenCalledWith('steps');

    // 新未完成项出现：页签重新出现，但用户停留在步骤页，不自动跳回
    const reopened: TodoItem[] = [
      ...done,
      { id: 't3', content: '追加新任务', status: 'pending', priority: 3 },
    ];
    useSessionStore.setState({ todos: reopened });
    rerender(
      <RightPanel
        blocks={[]}
        todos={reopened}
        sessionId="s-1"
        contextUsage={null}
        usage={null}
        usageTotals={{ input: 0, output: 0 }}
        usageTurns={[]}
        onTabChange={onTabChange}
      />,
    );
    expect(screen.getByTestId('panel-tab-todos')).toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('todo-panel')).not.toBeInTheDocument();
    expect(onTabChange).toHaveBeenCalledTimes(1);
  });

  it('待办为空时不显示待办页签，且从步骤页不触发 onTabChange', () => {
    const onTabChange = vi.fn();
    renderPanel({ todos: [], onTabChange });
    expect(screen.queryByTestId('panel-tab-todos')).not.toBeInTheDocument();
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(onTabChange).not.toHaveBeenCalled();
  });

  it('左右方向键在页签间循环切换并移动焦点（roving tabindex）', () => {
    useSessionStore.setState({ todos: TODOS });
    renderPanel({ todos: TODOS });
    const steps = screen.getByTestId('panel-tab-steps');
    steps.focus();
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(screen.getByTestId('panel-tab-files')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-tab-files')).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' });
    expect(screen.getByTestId('panel-tab-steps')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('panel-tab-steps')).toHaveFocus();

    // 从第一个向左循环到最后一个（待办）
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' });
    expect(screen.getByTestId('panel-tab-todos')).toHaveAttribute('aria-selected', 'true');
  });

  it('关闭按钮：优先调用 onClose 属性；没有时使用 Shell 注入的 PanelCloseContext；都没有时不渲染', () => {
    const onClose = vi.fn();
    const first = renderPanel({ onClose });
    fireEvent.click(screen.getByTestId('panel-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    first.unmount();

    const fromContext = vi.fn();
    render(
      <PanelCloseContext.Provider value={fromContext}>
        <RightPanel
          blocks={[]}
          todos={[]}
          sessionId="s-1"
          contextUsage={null}
          usage={null}
          usageTotals={{ input: 0, output: 0 }}
          usageTurns={[]}
        />
      </PanelCloseContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('panel-close'));
    expect(fromContext).toHaveBeenCalledTimes(1);
  });

  it('未连接 Shell 且未传 onClose 时不渲染关闭按钮', () => {
    renderPanel();
    expect(screen.queryByTestId('panel-close')).not.toBeInTheDocument();
    expect(screen.getByTestId('right-panel')).toBeInTheDocument();
  });

  it('会话为空时页脚显示「无」，不留空 code', () => {
    renderPanel({ sessionId: null });
    expect(screen.getByText('无')).toBeInTheDocument();
  });
});

describe('readPanelOpen / persistPanelOpen（新装默认折叠 + 偏好记忆）', () => {
  const ORIGINAL_WIDTH = window.innerWidth;

  function setWidth(width: number): void {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  }

  afterEach(() => {
    setWidth(ORIGINAL_WIDTH);
    vi.restoreAllMocks();
  });

  it('新装（无 localStorage 记录）默认折叠：宽屏（>=1200）也不自动展开', () => {
    setWidth(1440);
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBeNull();
    expect(readPanelOpen()).toBe(false);
    setWidth(1280);
    expect(readPanelOpen()).toBe(false);
    setWidth(1024);
    expect(readPanelOpen()).toBe(false);
    setWidth(900);
    expect(readPanelOpen()).toBe(false);
  });

  it("已存偏好优先：'1'/'true' 展开，'0'/'false' 折叠（与视口宽度无关）", () => {
    // 宽屏 + 显式折叠：保持折叠
    setWidth(1440);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, '0');
    expect(readPanelOpen()).toBe(false);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, 'false');
    expect(readPanelOpen()).toBe(false);

    // 窄屏 + 显式展开：保持展开
    setWidth(900);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, '1');
    expect(readPanelOpen()).toBe(true);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, 'true');
    expect(readPanelOpen()).toBe(true);
  });

  it("persistPanelOpen 写入 '1'/'0'，readPanelOpen 能原样读回（手动切换后记忆）", () => {
    setWidth(1440);
    persistPanelOpen(true);
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBe('1');
    expect(readPanelOpen()).toBe(true);
    persistPanelOpen(false);
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBe('0');
    expect(readPanelOpen()).toBe(false);
  });

  it('localStorage 不可读（隐私模式）时新装默认折叠，不抛错', () => {
    setWidth(1440);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(readPanelOpen()).toBe(false);
  });

  it('无法写入 localStorage 时 persistPanelOpen 不抛错（仅本次会话生效）', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => persistPanelOpen(true)).not.toThrow();
  });
});
