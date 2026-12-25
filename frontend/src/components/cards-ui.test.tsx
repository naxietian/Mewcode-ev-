import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { ToolCard } from './ToolCard';
import { ApprovalCard } from './ApprovalCard';
import { QuestionCard } from './QuestionCard';
import { TodoPanel } from './TodoPanel';
import { Banner } from './Banner';
import { DiffView } from './DiffView';
import { useSessionStore } from '../stores/session';
import { setPref } from '../lib/prefs';
import type { Block } from '../stores/reduce';
import type { FileChangePayload } from '../types/protocol';

/** 消息内卡片（M6-A）补充测试：覆盖新增的折叠/展开、弱化态、语义色与降级行级 diff 行为。 */

const toolBlock = (patch: Partial<Block> = {}): Block => ({
  id: 'b1',
  kind: 'tool',
  toolId: 't1',
  toolName: 'Bash',
  ...patch,
});

const file: FileChangePayload = {
  path: 'src/A.java',
  kind: 'modify',
  before: 'class A {\n  int x = 1;\n}',
  after: 'class A {\n  int x = 2;\n}',
  toolId: 't1',
};

beforeEach(() => {
  useSessionStore.setState({ todos: [] });
  // 每个用例都从默认偏好（自动折叠开启）开始，并清掉上一个用例可能写入的 localStorage。
  window.localStorage.removeItem('mewcode.prefs');
  setPref('toolResultsCollapsed', true);
});

describe('ToolCard 折叠策略', () => {
  it('长输出默认折叠，点开后展示参数与行数', () => {
    const output = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = render(
      <MantineProvider>
        <ToolCard block={toolBlock({ args: { command: 'npm test' }, output, elapsed: 1200 })} />
      </MantineProvider>,
    );
    expect(screen.getByText('完成')).toBeInTheDocument();
    expect(screen.getByText('1.2s')).toBeInTheDocument();
    // 折叠：输出与参数都不在 DOM 中
    expect(screen.queryByText(/line 15/)).not.toBeInTheDocument();
    expect(screen.queryByText('参数')).not.toBeInTheDocument();

    const head = container.querySelector('.mew-tool-head') as HTMLButtonElement;
    expect(head).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/line 15/)).toBeInTheDocument();
    expect(screen.getByText('参数')).toBeInTheDocument();
    // 头部详情与参数表里各出现一次
    expect(screen.getAllByText('npm test')).toHaveLength(2);
    expect(screen.getByText('npm test', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('15 行')).toBeInTheDocument();
    expect(container.querySelector('.mew-tool')).toHaveAttribute('data-open', 'true');
  });

  it('短输出默认折叠，点开头部后才显示输出', () => {
    const { container } = render(
      <MantineProvider>
        <ToolCard block={toolBlock({ args: { command: 'echo hi' }, output: 'hi' })} />
      </MantineProvider>,
    );
    const head = container.querySelector('.mew-tool-head') as HTMLButtonElement;
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('hi')).not.toBeInTheDocument();
    fireEvent.click(head);
    expect(head).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('hi')).toBeInTheDocument();
  });

  it('失败结果默认折叠，头部带错误首行与危险状态，点开可见完整输出', () => {
    const { container } = render(
      <MantineProvider>
        <ToolCard block={toolBlock({ args: { command: 'false' }, output: 'boom', isError: true })} />
      </MantineProvider>,
    );
    const root = container.querySelector('.mew-tool');
    expect(root).toHaveAttribute('data-error', 'true');
    expect(root).toHaveAttribute('data-status', 'failed');
    expect(root).not.toHaveAttribute('data-open', 'true');
    expect(container.querySelector('.mew-tool-head')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('失败')).toBeInTheDocument();
    // 折叠态只在头部显示错误首行摘要，完整输出要点开才出现
    expect(screen.getByTestId('tool-error-summary')).toHaveTextContent('boom');
    expect(screen.getAllByText('boom')).toHaveLength(1);
    fireEvent.click(container.querySelector('.mew-tool-head') as HTMLButtonElement);
    expect(root).toHaveAttribute('data-open', 'true');
    expect(screen.getAllByText('boom')).toHaveLength(2);
  });

  it('关闭“工具结果自动折叠”偏好后，已完成结果初始即展开', () => {
    setPref('toolResultsCollapsed', false);
    const { container, unmount } = render(
      <MantineProvider>
        <ToolCard block={toolBlock({ args: { command: 'echo hi' }, output: 'hi' })} />
      </MantineProvider>,
    );
    const root = container.querySelector('.mew-tool');
    expect(root).toHaveAttribute('data-open', 'true');
    expect(container.querySelector('.mew-tool-head')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('hi')).toBeInTheDocument();
    unmount();
    // 不污染同一文件内后续用例：恢复默认偏好。
    setPref('toolResultsCollapsed', true);
  });
});

describe('ApprovalCard 结算与只读态', () => {
  it('已允许显示 accent 状态 chip 且按钮不可再点', () => {
    render(
      <MantineProvider>
        <ApprovalCard
          permission={{ id: 'p1', toolName: 'Bash', description: '执行命令' }}
          decision="allow"
          onDecide={() => undefined}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'allow');
    expect(screen.getByText('已允许')).toBeInTheDocument();
    expect(screen.getByText('执行命令')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled();
  });

  it('只读观察窗下待决卡不可操作', () => {
    render(
      <MantineProvider>
        <ApprovalCard
          permission={{ id: 'p2', toolName: 'Bash', description: '执行命令' }}
          readOnly
          onDecide={() => undefined}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'pending');
    expect(screen.getByText('观察窗只读')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(screen.queryByLabelText('告诉模型怎么改（可选）')).not.toBeInTheDocument();
  });
});

describe('QuestionCard 已提交态', () => {
  it('settled 时折叠为已提交摘要，不再渲染表单', () => {
    const { container } = render(
      <MantineProvider>
        <QuestionCard
          id="ask_1"
          settled
          questions={[{ question: '选哪个', options: ['A', 'B'] }]}
          onAnswer={() => undefined}
        />
      </MantineProvider>,
    );
    expect(container.querySelector('.mew-question')).toHaveAttribute('data-state', 'settled');
    expect(screen.getByText('回答已提交')).toBeInTheDocument();
    expect(screen.getByText('已提交', { selector: '.mew-chip' })).toBeInTheDocument();
    expect(screen.getByTestId('question-summary')).toHaveTextContent('选哪个');
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('历史回答未记录');
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('其他回答')).not.toBeInTheDocument();
  });

  it('历史 settled 带 answers 时逐题展示问题与答案，不再显示「历史回答未记录」', () => {
    const { container } = render(
      <MantineProvider>
        <QuestionCard
          id="ask_hist"
          settled
          questions={[
            { header: '方案', question: '选哪个', options: ['A', 'B'], multiSelect: true },
            { header: '补充', question: '还有别的约束吗？' },
          ]}
          answers={{ 选哪个: 'A, B', '还有别的约束吗？': '不要动配置' }}
          onAnswer={() => undefined}
        />
      </MantineProvider>,
    );
    const history = screen.getByTestId('question-history-answers');
    expect(history).toBeInTheDocument();
    expect(container.querySelector('.mew-question')).toHaveAttribute('data-state', 'settled');
    expect(history).toHaveTextContent('方案');
    expect(history).toHaveTextContent('选哪个');
    expect(history).toHaveTextContent('A, B');
    expect(history).toHaveTextContent('补充');
    expect(history).toHaveTextContent('还有别的约束吗？');
    expect(history).toHaveTextContent('不要动配置');
    expect(screen.queryByText('历史回答未记录')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
    const answers = screen.getAllByTestId('question-summary-answer');
    expect(answers.map((x) => x.textContent)).toEqual(['A, B', '不要动配置']);
    for (const item of history.querySelectorAll('.mew-q-summary-item')) {
      expect(item).toHaveAttribute('data-history', 'true');
    }
  });

  it('历史 answers 缺某题时显示「未作答」；无 answers 的旧记录仍回退原文案', () => {
    const partial = render(
      <MantineProvider>
        <QuestionCard
          id="ask_partial"
          settled
          questions={[{ question: '选哪个' }, { question: '还有吗' }]}
          answers={{ 选哪个: 'A' }}
          onAnswer={() => undefined}
        />
      </MantineProvider>,
    );
    expect(
      screen.getAllByTestId('question-summary-answer').map((x) => x.textContent),
    ).toEqual(['A', '未作答']);
    expect(screen.queryByText('历史回答未记录')).not.toBeInTheDocument();
    partial.unmount();

    render(
      <MantineProvider>
        <QuestionCard
          id="ask_old"
          settled
          questions={[{ question: '选哪个' }]}
          onAnswer={() => undefined}
        />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('question-history-answers')).not.toBeInTheDocument();
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('历史回答未记录');
  });

  it('未结算时忽略 answers（不因传入 answers 就折叠）', () => {
    render(
      <MantineProvider>
        <QuestionCard
          id="ask_live"
          questions={[{ question: '选哪个', options: ['A', 'B'] }]}
          answers={{ 选哪个: 'A' }}
          onAnswer={() => undefined}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('question-card')).toHaveAttribute('data-state', 'open');
    expect(screen.queryByTestId('question-history-answers')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '提交' })).toBeInTheDocument();
  });

  it('提交成功后折叠为摘要并展示作答', async () => {
    const onAnswer = vi.fn(async () => true);
    const { container } = render(
      <MantineProvider>
        <QuestionCard
          id="ask_2"
          questions={[{ question: '选哪个', options: ['A', 'B'] }]}
          onAnswer={onAnswer}
        />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(screen.getByTestId('question-summary')).toBeInTheDocument());
    expect(onAnswer).toHaveBeenCalledWith('ask_2', [{ question: '选哪个', answer: 'A' }]);
    expect(container.querySelector('.mew-question')).toHaveAttribute('data-state', 'submitted');
    expect(screen.getByText('已提交', { selector: '.mew-chip' })).toBeInTheDocument();
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A');
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
  });

  it('无选项的纯文本题可以直接输入并提交（回归：事件对象延迟读取导致崩溃）', async () => {
    const onAnswer = vi.fn(async () => true);
    render(
      <MantineProvider>
        <QuestionCard
          id="ask_text"
          questions={[{ header: '补充说明', question: '还有别的约束吗？' }]}
          onAnswer={onAnswer}
        />
      </MantineProvider>,
    );
    const input = screen.getByPlaceholderText('输入回答…');
    fireEvent.change(input, { target: { value: '文件位置不要改' } });
    expect(input).toHaveValue('文件位置不要改');
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalled());
    expect(onAnswer).toHaveBeenCalledWith('ask_text', [
      { question: '还有别的约束吗？', answer: '文件位置不要改' },
    ]);
  });

  it('只读观察窗下提问卡保持表单禁用并标记 readonly', () => {
    const { container } = render(
      <MantineProvider>
        <QuestionCard
          id="ask_3"
          readOnly
          questions={[{ question: '选哪个', options: ['A', 'B'] }]}
          onAnswer={() => undefined}
        />
      </MantineProvider>,
    );
    expect(container.querySelector('.mew-question')).toHaveAttribute('data-state', 'readonly');
    expect(screen.getByText('观察窗只读')).toBeInTheDocument();
    expect(screen.getByLabelText('A')).toBeDisabled();
    expect(screen.getByRole('button', { name: '提交' })).toBeDisabled();
  });
});

describe('TodoPanel 进度与按钮', () => {
  it('显示进度条宽度与「请求模型更新」按钮', () => {
    useSessionStore.setState({
      todos: [
        { id: 't1', content: '拆分协议', status: 'completed' },
        { id: 't2', content: '实现面板', status: 'in_progress' },
        { id: 't3', content: '补测试', status: 'pending' },
      ],
    });
    const { container } = render(
      <MantineProvider>
        <TodoPanel />
      </MantineProvider>,
    );
    expect(screen.getByText('请求模型更新')).toBeInTheDocument();
    expect(screen.getByTestId('todo-count')).toHaveTextContent('1/3');
    expect(screen.getByRole('img', { name: '已完成' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '进行中' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '待办' })).toBeInTheDocument();
    const fill = container.querySelector('.mew-todo-progress-fill') as HTMLElement;
    expect(fill.style.width).toBe('33%');
  });
});

describe('Banner 语义色调', () => {
  it('按文案自动选择 warning / success / danger', () => {
    const { container, rerender } = render(
      <MantineProvider>
        <Banner text="连接断开，正在重连…" />
      </MantineProvider>,
    );
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'warning');
    expect(screen.getByText('连接断开，正在重连…')).toBeInTheDocument();

    rerender(
      <MantineProvider>
        <Banner text="已导出：/tmp/session.md" />
      </MantineProvider>,
    );
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'success');

    rerender(
      <MantineProvider>
        <Banner text="被观察的会话不存在或已结束" />
      </MantineProvider>,
    );
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'danger');

    rerender(
      <MantineProvider>
        <Banner text={null} />
      </MantineProvider>,
    );
    expect(container.querySelector('.mew-banner')).toBeNull();
  });
});

describe('DiffView 降级行级 diff', () => {
  it('fallback 用 add / del / ctx 行区分增删改', () => {
    const { container } = render(
      <MantineProvider>
        <DiffView file={file} />
      </MantineProvider>,
    );
    expect(screen.getByText('src/A.java')).toBeInTheDocument();
    expect(screen.getByText('修改')).toBeInTheDocument();
    const fallback = screen.getByTestId('diff-fallback');
    expect(fallback.querySelectorAll('[data-type="ctx"]')).toHaveLength(2);
    const del = fallback.querySelector('[data-type="del"]') as HTMLElement;
    const add = fallback.querySelector('[data-type="add"]') as HTMLElement;
    expect(del.textContent).toContain('int x = 1;');
    expect(add.textContent).toContain('int x = 2;');
    // 不写死颜色：行样式来自 cards.css 的 token color-mix
    expect(container.querySelector('.mew-diff')).toHaveAttribute('data-kind', 'modify');
  });

  it('新增文件整段为 add 行', () => {
    render(
      <MantineProvider>
        <DiffView file={{ ...file, kind: 'create', before: '', after: 'a\nb' }} />
      </MantineProvider>,
    );
    expect(screen.getByText('新增')).toBeInTheDocument();
    const fallback = screen.getByTestId('diff-fallback');
    expect(fallback.querySelectorAll('[data-type="add"]')).toHaveLength(2);
    expect(fallback.querySelectorAll('[data-type="del"]')).toHaveLength(0);
  });
});
