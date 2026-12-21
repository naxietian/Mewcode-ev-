import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Timeline, type TimelineProps } from './Timeline';
import type { Block } from '../stores/reduce';

function b(partial: Partial<Block> & Pick<Block, 'kind'>): Block {
  return { id: partial.id ?? 'x', ...partial } as Block;
}

function renderTimeline(blocks: Block[], props: Partial<TimelineProps> = {}) {
  return render(
    <MantineProvider>
      <Timeline blocks={blocks} {...props} />
    </MantineProvider>,
  );
}

describe('Timeline（时间线渲染）', () => {
  it('空时间线给出空态', () => {
    renderTimeline([]);
    expect(screen.getByText('还没有消息，发一句话开始')).toBeInTheDocument();
  });

  it('用户消息与助手 Markdown 都上屏', () => {
    renderTimeline([
      b({ id: 'u1', kind: 'user', text: '你好' }),
      b({ id: 'a1', kind: 'assistant', text: '**加粗** 与代码' }),
    ]);
    expect(screen.getByText('你好')).toBeInTheDocument();
    expect(screen.getByText('加粗')).toBeInTheDocument();
  });

  it('思考块默认折叠，点开可见内容', async () => {
    renderTimeline([b({ id: 't1', kind: 'thinking', text: '先想一下' })]);
    expect(screen.getByText('思考')).toBeInTheDocument();
    expect(screen.queryByText('先想一下')).not.toBeInTheDocument();
    screen.getByText('思考').click();
    expect(await screen.findByText('先想一下')).toBeInTheDocument();
  });

  it('工具块显示工具名与结果', () => {
    renderTimeline([
      b({ id: 'tool1', kind: 'tool', toolId: 't1', toolName: 'ReadFile', output: '文件内容' }),
    ]);
    expect(screen.getByText('ReadFile')).toBeInTheDocument();
    expect(screen.getByText('文件内容')).toBeInTheDocument();
  });

  it('错误/压缩/重试各成一块', () => {
    renderTimeline([
      b({ id: 'e1', kind: 'error', text: '超时了' }),
      b({ id: 'c1', kind: 'compact', text: '上下文已压缩' }),
      b({ id: 'r1', kind: 'retry', retry: { reason: '限流', waitMs: 2000 } }),
    ]);
    expect(screen.getByText('超时了')).toBeInTheDocument();
    expect(screen.getByText('上下文已压缩')).toBeInTheDocument();
    expect(screen.getByText(/限流/)).toBeInTheDocument();
  });

  it('压缩块带指标时显示保留条数与摘要字数（老块回退到原文）', () => {
    renderTimeline([
      b({ id: 'c1', kind: 'compact', text: 'Compacted: 9000 -> 3000', compact: { keepCount: 6, summaryChars: 2100 } }),
      b({ id: 'c2', kind: 'compact', text: '旧事件没有指标' }),
    ]);
    expect(screen.getByText('上下文已压缩 · 保留 6 条 · 摘要 2100 字')).toBeInTheDocument();
    expect(screen.getByText('旧事件没有指标')).toBeInTheDocument();
  });

  it('等首字期间在尾部显示「等待模型响应」占位，带已等待秒数', () => {
    render(
      <MantineProvider>
        <Timeline blocks={[b({ id: 'u1', kind: 'user', text: '跑一下测试' })]} waiting />
      </MantineProvider>,
    );
    expect(screen.getByTestId('waiting-hint')).toBeInTheDocument();
    expect(screen.getByTestId('waiting-hint')).toHaveTextContent('等待模型响应…');
    // 用户气泡还在：占位是追加在尾部，不是替换时间线
    expect(screen.getByText('跑一下测试')).toBeInTheDocument();
  });

  it('未在等首字时不渲染占位（首个产出事件后由上层撤掉 waiting）', () => {
    render(
      <MantineProvider>
        <Timeline blocks={[b({ id: 'u1', kind: 'user', text: '跑一下测试' })]} />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('waiting-hint')).not.toBeInTheDocument();
  });

  it('空时间线 + 等首字时也给占位，而不是「还没有消息」空态', () => {
    render(
      <MantineProvider>
        <Timeline blocks={[]} waiting />
      </MantineProvider>,
    );
    expect(screen.queryByText('还没有消息，发一句话开始')).not.toBeInTheDocument();
    expect(screen.getByTestId('waiting-hint')).toBeInTheDocument();
  });

  it('权限块把 patternPreview 传给审批卡并接线 onDecide', async () => {
    const permission = {
      id: 'perm_1',
      toolName: 'WriteFile',
      description: '写入 src/foo',
      patternPreview: 'src/foo*',
    };
    const onDecide = vi.fn(async () => undefined);
    renderTimeline(
      [
        b({
          id: 'p1',
          kind: 'permission',
          permission: permission as unknown as NonNullable<Block['permission']>,
        }),
      ],
      { onDecide },
    );
    expect(screen.getByTestId('approval-rule-preview')).toHaveTextContent(
      '始终允许后记住：WriteFile · src/foo*',
    );
    fireEvent.click(screen.getByRole('button', { name: '始终允许' }));
    expect(onDecide).toHaveBeenCalledWith('perm_1', 'allowAlways', undefined);
    await screen.findByText('已允许（始终）');
    expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'allowAlways');
  });

  it('提问块接线 onAnswer，提交成功后折叠为摘要', async () => {
    const onAnswer = vi.fn(async () => true);
    renderTimeline(
      [
        b({
          id: 'q1',
          kind: 'question',
          askId: 'ask_1',
          questions: [
            { question: '选哪个', header: '选择', options: ['A', 'B'] },
          ],
        }),
      ],
      { onAnswer },
    );
    expect(screen.getByTestId('question-header')).toHaveTextContent('选择');
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(onAnswer).toHaveBeenCalledWith('ask_1', [{ question: '选哪个', answer: 'A' }]);
    await screen.findByTestId('question-summary');
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A');
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
  });

  it('提问块在 decisions 已结算时显示历史已提交视图', () => {
    renderTimeline(
      [
        b({
          id: 'q2',
          kind: 'question',
          askId: 'ask_2',
          questions: [{ question: '选哪个', options: ['A', 'B'] }],
        }),
      ],
      { decisions: { ask_2: 'allow' } },
    );
    expect(screen.getByTestId('question-card')).toHaveAttribute('data-state', 'settled');
    expect(screen.getByText('回答已提交')).toBeInTheDocument();
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('历史回答未记录');
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
  });

  it('无 decisions 时用块内回放结算结论渲染审批结算态与拒绝反馈', () => {
    renderTimeline([
      b({
        id: 'p2',
        kind: 'permission',
        permission: {
          id: 'perm_2',
          toolName: 'Bash',
          description: '删除临时目录',
          decision: 'deny',
          feedback: '先别删，确认一下',
        },
      }),
    ]);
    const card = screen.getByTestId('approval-card');
    expect(card).toHaveAttribute('data-state', 'deny');
    expect(screen.getByText('已拒绝')).toBeInTheDocument();
    expect(screen.getByTestId('approval-feedback')).toHaveTextContent('反馈：先别删，确认一下');
    // 已结算：三个操作按钮全部禁用
    const buttons = screen.getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((btn) => btn.disabled)).toBe(true);
    expect(screen.queryByText('等待你的确认')).not.toBeInTheDocument();
  });

  it('无 decisions 时块内 allowAlways 结算也渲染结算态（不显示待确认）', () => {
    renderTimeline([
      b({
        id: 'p3',
        kind: 'permission',
        permission: {
          id: 'perm_3',
          toolName: 'WriteFile',
          description: '写入 a',
          decision: 'allowAlways',
        },
      }),
    ]);
    expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'allowAlways');
    expect(screen.getByText('已允许（始终）')).toBeInTheDocument();
    expect(screen.queryByText('等待你的确认')).not.toBeInTheDocument();
  });

  it('decisions 优先于块内 decision（旧会话/兜底）', () => {
    renderTimeline(
      [
        b({
          id: 'p4',
          kind: 'permission',
          permission: { id: 'perm_4', toolName: 'Bash', description: 'x', decision: 'allow' },
        }),
      ],
      { decisions: { perm_4: 'deny' } },
    );
    expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'deny');
  });

  it('无 decisions 时提问块用块内 answers 渲染历史答案（settled）', () => {
    renderTimeline([
      b({
        id: 'q3',
        kind: 'question',
        askId: 'ask_3',
        questions: [
          { question: '选哪个', header: '选择', options: ['A', 'B'] },
          { question: '还有补充吗' },
        ],
        answers: { 选哪个: 'B', 还有补充吗: '没有' },
      }),
    ]);
    expect(screen.getByTestId('question-card')).toHaveAttribute('data-state', 'settled');
    expect(screen.getByTestId('question-history-answers')).toBeInTheDocument();
    const answers = screen.getAllByTestId('question-summary-answer');
    expect(answers.map((x) => x.textContent)).toEqual(['B', '没有']);
    expect(screen.queryByText('历史回答未记录')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
  });

  it('decisions 与块内 answers 同时存在时仍展示回放答案', () => {
    renderTimeline(
      [
        b({
          id: 'q4',
          kind: 'question',
          askId: 'ask_4',
          questions: [{ question: '选哪个', options: ['A', 'B'] }],
          answers: { 选哪个: 'A' },
        }),
      ],
      { decisions: { ask_4: 'allow' } },
    );
    expect(screen.getByTestId('question-card')).toHaveAttribute('data-state', 'settled');
    expect(screen.getByTestId('question-history-answers')).toBeInTheDocument();
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A');
    expect(screen.queryByText('历史回答未记录')).not.toBeInTheDocument();
  });
});
