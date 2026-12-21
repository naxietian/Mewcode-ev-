import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import { ApprovalCard } from './ApprovalCard';
import { QuestionCard, type Answer } from './QuestionCard';
import { decide, isDecided, type ApprovalHub, type Decision } from '../lib/approval';

const wrap = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

/** 审批回调桩：默认成功（resolve），测试可覆盖为 pending / reject。 */
const decideMock = () =>
  vi.fn(async (_id: string, _decision: Decision, _feedback?: string): Promise<void> => {});

/** 提问回调桩：默认成功（resolve true）。 */
const answerAsync = () =>
  vi.fn(async (_id: string, _answers: Answer[]): Promise<boolean> => true);

describe('审批规则（lib/approval）', () => {
  it('同一 id 重复提交只保留第一次的结果（含 allowAlways 幂等）', () => {
    let hub: ApprovalHub = { decided: {} };
    hub = decide(hub, 'perm_1', 'allow');
    hub = decide(hub, 'perm_1', 'deny');
    hub = decide(hub, 'perm_1', 'allowAlways');
    expect(hub.decided.perm_1).toBe('allow');
    expect(isDecided(hub, 'perm_1')).toBe(true);
    expect(isDecided(hub, 'perm_2')).toBe(false);

    let hub2: ApprovalHub = { decided: {} };
    hub2 = decide(hub2, 'perm_3', 'allowAlways');
    hub2 = decide(hub2, 'perm_3', 'deny');
    expect(hub2.decided.perm_3).toBe('allowAlways');
  });
});

describe('ApprovalCard（权限请求）', () => {
  it('待决时展示三种操作与「始终允许」记住的规则预览', () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'WriteFile', description: '写入 src/foo', patternPreview: 'src/foo*' }}
        onDecide={onDecide}
      />,
    );
    // 工具名既出现在头部 chip，也出现在规则预览里
    expect(screen.getAllByText('WriteFile').length).toBeGreaterThanOrEqual(1);
    expect(within(screen.getByTestId('approval-rule-preview')).getByText('WriteFile')).toBeInTheDocument();
    expect(screen.getByText('写入 src/foo')).toBeInTheDocument();
    expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'pending');
    expect(screen.getByRole('button', { name: '允许一次' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '始终允许' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
    const preview = screen.getByTestId('approval-rule-preview');
    expect(preview).toHaveTextContent('始终允许后记住：WriteFile · src/foo*');
    expect(screen.getByRole('button', { name: '始终允许' })).toHaveAccessibleDescription(
      '始终允许后记住：WriteFile · src/foo*',
    );
  });

  it('缺少 patternPreview 时「始终允许」展示通用提示', () => {
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1b', toolName: 'Bash', description: '执行命令' }}
        onDecide={decideMock()}
      />,
    );
    expect(screen.getByTestId('approval-rule-preview')).toHaveTextContent(
      '始终允许后记住：Bash · 后续同类调用自动允许',
    );
  });

  it('patternPreview 为空串时同样展示通用提示', () => {
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1c', toolName: 'Bash', description: '执行命令', patternPreview: '   ' }}
        onDecide={decideMock()}
      />,
    );
    expect(screen.getByTestId('approval-rule-preview')).toHaveTextContent(
      '始终允许后记住：Bash · 后续同类调用自动允许',
    );
  });

  it('允许一次一键提交：busy 时禁用按钮并显示提交中，成功后显示已允许', async () => {
    let finish!: () => void;
    const onDecide = decideMock();
    onDecide.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'Bash', description: '执行命令' }}
        onDecide={onDecide}
      />,
    );
    const card = screen.getByTestId('approval-card');
    const allow = screen.getByRole('button', { name: '允许一次' });
    fireEvent.click(allow);

    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith('perm_1', 'allow', undefined);
    expect(card).toHaveAttribute('aria-busy', 'true');
    expect(allow).toBeDisabled();
    expect(screen.getByRole('button', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled();
    expect(screen.getByTestId('approval-busy')).toHaveTextContent('提交中…');

    await act(async () => {
      finish();
    });

    expect(card).toHaveAttribute('data-state', 'allow');
    expect(card).not.toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('已允许', { selector: '.mew-chip' })).toBeInTheDocument();
    expect(screen.queryByTestId('approval-busy')).not.toBeInTheDocument();
    expect(screen.queryByTestId('approval-rule-preview')).not.toBeInTheDocument();
    expect(allow).toBeDisabled();
  });

  it('始终允许提交 allowAlways 并显示「已允许（始终）」', async () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_w', toolName: 'WriteFile', description: '改文件', patternPreview: 'src/foo*' }}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '始终允许' }));
    expect(onDecide).toHaveBeenCalledWith('perm_w', 'allowAlways', undefined);
    await waitFor(() => expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'allowAlways'));
    expect(screen.getByText('已允许（始终）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '始终允许' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled();
  });

  it('拒绝先展开反馈区；取消隐藏且不提交', () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'Bash', description: '执行命令' }}
        onDecide={onDecide}
      />,
    );
    const reject = screen.getByRole('button', { name: '拒绝' });
    expect(reject).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(reject);
    expect(reject).toHaveAttribute('aria-expanded', 'true');
    const textarea = screen.getByLabelText('告诉模型怎么改（可选）');
    expect(textarea).toHaveAttribute('placeholder', '例如：不要改这个文件，改用只读检查');
    expect(screen.getByRole('button', { name: '确认拒绝' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
    expect(onDecide).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByLabelText('告诉模型怎么改（可选）')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认拒绝' })).not.toBeInTheDocument();
    expect(reject).toHaveAttribute('aria-expanded', 'false');
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('确认拒绝带上反馈提交，成功后卡片保留反馈引用', async () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'Bash', description: '执行命令' }}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    const textarea = screen.getByLabelText('告诉模型怎么改（可选）');
    fireEvent.change(textarea, { target: { value: '不要改这个文件，改用只读检查' } });
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }));

    expect(onDecide).toHaveBeenCalledWith('perm_1', 'deny', '不要改这个文件，改用只读检查');
    await waitFor(() => expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'deny'));
    expect(screen.getByText('已拒绝')).toBeInTheDocument();
    expect(screen.getByTestId('approval-feedback')).toHaveTextContent('反馈：不要改这个文件，改用只读检查');
    expect(screen.queryByLabelText('告诉模型怎么改（可选）')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeDisabled();
  });

  it('空白反馈也允许拒绝（发送 undefined），且不渲染反馈引用', async () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'Bash', description: '执行命令' }}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    fireEvent.change(screen.getByLabelText('告诉模型怎么改（可选）'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }));
    expect(onDecide).toHaveBeenCalledWith('perm_1', 'deny', undefined);
    await waitFor(() => expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'deny'));
    expect(screen.getByText('已拒绝')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-feedback')).not.toBeInTheDocument();
  });

  it('提交失败显示内联错误与重试；重试成功后结算', async () => {
    const onDecide = decideMock();
    onDecide.mockRejectedValueOnce(new Error('网络错误'));
    onDecide.mockResolvedValueOnce(undefined);
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'Bash', description: '执行命令' }}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '允许一次' }));
    const error = await screen.findByTestId('approval-error');
    expect(error).toHaveAttribute('role', 'alert');
    expect(error).toHaveTextContent('网络错误');
    const card = screen.getByTestId('approval-card');
    expect(card).toHaveAttribute('data-state', 'pending');
    expect(card).not.toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: '允许一次' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(card).toHaveAttribute('data-state', 'allow'));
    expect(onDecide).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('approval-error')).not.toBeInTheDocument();
    expect(screen.getByText('已允许', { selector: '.mew-chip' })).toBeInTheDocument();
  });

  it('拒绝提交失败后保留反馈与确认区，重试使用当前反馈', async () => {
    const onDecide = decideMock();
    onDecide.mockRejectedValueOnce(new Error('超时'));
    onDecide.mockResolvedValueOnce(undefined);
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_1', toolName: 'Bash', description: '执行命令' }}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    const textarea = screen.getByLabelText('告诉模型怎么改（可选）');
    fireEvent.change(textarea, { target: { value: '改成只读' } });
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }));

    const error = await screen.findByTestId('approval-error');
    expect(error).toHaveTextContent('超时');
    expect(screen.getByLabelText('告诉模型怎么改（可选）')).toHaveValue('改成只读');
    expect(screen.getByRole('button', { name: '确认拒绝' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', 'deny'));
    expect(onDecide).toHaveBeenLastCalledWith('perm_1', 'deny', '改成只读');
    expect(screen.getByTestId('approval-feedback')).toHaveTextContent('反馈：改成只读');
  });

  it.each([
    ['allow', '已允许'],
    ['allowAlways', '已允许（始终）'],
    ['deny', '已拒绝'],
    ['settled', '已处理'],
  ] as const)('已结算 decision=%s 显示 %s，按钮全部禁用', (decision, label) => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_s', toolName: 'Bash', description: 'x' }}
        decision={decision}
        onDecide={onDecide}
      />,
    );
    const card = screen.getByTestId('approval-card');
    expect(card).toHaveAttribute('data-state', decision);
    expect(screen.getByText(label, { selector: '.mew-chip' })).toBeInTheDocument();
    for (const name of ['允许一次', '始终允许', '拒绝']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.queryByTestId('approval-rule-preview')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('告诉模型怎么改（可选）')).not.toBeInTheDocument();
    expect(screen.queryByTestId('approval-feedback')).not.toBeInTheDocument();
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('历史拒绝记录带 feedback 时展示「反馈：<feedback>」，按钮保持禁用', () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_h', toolName: 'Bash', description: '执行命令' }}
        decision="deny"
        feedback="先别删，确认一下"
        onDecide={onDecide}
      />,
    );
    const card = screen.getByTestId('approval-card');
    expect(card).toHaveAttribute('data-state', 'deny');
    expect(card).not.toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('已拒绝')).toBeInTheDocument();
    const fb = screen.getByTestId('approval-feedback');
    expect(fb).toHaveTextContent('反馈：先别删，确认一下');
    expect(fb).toHaveAttribute('data-history', 'true');
    for (const name of ['允许一次', '始终允许', '拒绝']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.queryByText('等待你的确认')).not.toBeInTheDocument();
    expect(onDecide).not.toHaveBeenCalled();
  });

  it('历史拒绝没有 feedback（或仅空白）时不渲染反馈区', () => {
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_h2', toolName: 'Bash', description: '执行命令' }}
        decision="deny"
        feedback="   "
        onDecide={decideMock()}
      />,
    );
    expect(screen.getByText('已拒绝')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-feedback')).not.toBeInTheDocument();
  });

  it('仅拒绝态展示 feedback：允许/始终允许/已处理态即使传入也不显示', () => {
    for (const decision of ['allow', 'allowAlways', 'settled'] as const) {
      const view = wrap(
        <ApprovalCard
          permission={{ id: `perm_nf_${decision}`, toolName: 'Bash', description: '执行命令' }}
          decision={decision}
          feedback="不该出现"
          onDecide={decideMock()}
        />,
      );
      expect(screen.getByTestId('approval-card')).toHaveAttribute('data-state', decision);
      expect(screen.queryByTestId('approval-feedback')).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it('观察窗只读：按钮全部禁用，不展开拒绝反馈，不回调', () => {
    const onDecide = decideMock();
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_r', toolName: 'Bash', description: '执行命令', patternPreview: 'ls *' }}
        readOnly
        onDecide={onDecide}
      />,
    );
    const card = screen.getByTestId('approval-card');
    expect(card).toHaveAttribute('data-state', 'pending');
    expect(screen.getByText('观察窗只读')).toBeInTheDocument();
    expect(screen.getByTestId('approval-rule-preview')).toHaveTextContent('始终允许后记住：Bash · ls *');
    for (const name of ['允许一次', '始终允许', '拒绝']) {
      const button = screen.getByRole('button', { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(onDecide).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('告诉模型怎么改（可选）')).not.toBeInTheDocument();
  });

  it('只读且已结算时保留观察窗只读标记', () => {
    wrap(
      <ApprovalCard
        permission={{ id: 'perm_rs', toolName: 'Bash', description: '执行命令' }}
        decision="allow"
        readOnly
        onDecide={decideMock()}
      />,
    );
    expect(screen.getByText('已允许', { selector: '.mew-chip' })).toBeInTheDocument();
    expect(screen.getByText('观察窗只读', { selector: '.mew-chip' })).toBeInTheDocument();
  });
});

describe('QuestionCard（提问）', () => {
  it('显示问题 header（缺省回退为「问题 N」）并保留题干', () => {
    wrap(
      <QuestionCard
        id="ask_h"
        questions={[
          { header: '认证方式', question: '选哪个', options: ['A'] },
          { question: '补充说明' },
        ]}
        onAnswer={answerAsync()}
      />,
    );
    const headers = screen.getAllByTestId('question-header');
    expect(headers.map((h) => h.textContent)).toEqual(['认证方式', '问题 2']);
    expect(screen.getByText('选哪个')).toBeInTheDocument();
    expect(screen.getByText('补充说明')).toBeInTheDocument();
  });

  it('单选选项可选中并随提交带回，成功后折叠为摘要', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_1"
        questions={[{ header: '口味', question: '选哪个', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getByRole('radiogroup', { name: '选哪个' })).toBeInTheDocument();
    expect(screen.getByLabelText('A')).toHaveAttribute('type', 'radio');
    fireEvent.click(screen.getByLabelText('A'));
    expect(screen.getByLabelText('A')).toBeChecked();
    expect(screen.getByLabelText('B')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_1', [{ question: '选哪个', answer: 'A' }]),
    );
    const card = screen.getByTestId('question-card');
    expect(card).toHaveAttribute('data-state', 'submitted');
    expect(screen.getByText('回答已提交')).toBeInTheDocument();
    expect(screen.getByText('已提交', { selector: '.mew-chip' })).toBeInTheDocument();
    expect(screen.getByTestId('question-summary')).toHaveTextContent('选哪个');
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A');
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('其他回答')).not.toBeInTheDocument();
  });

  it('无选项时使用文本输入，提交后摘要展示文本答案', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_2"
        questions={[{ header: '称呼', question: '名字？' }]}
        onAnswer={onAnswer}
      />,
    );
    const input = screen.getByPlaceholderText('输入回答…');
    fireEvent.change(input, { target: { value: '小明' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_2', [{ question: '名字？', answer: '小明' }]),
    );
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('小明');
  });

  it('文本题留空也可提交，摘要显示未作答占位', async () => {
    const onAnswer = answerAsync();
    wrap(<QuestionCard id="ask_2b" questions={[{ question: '备注' }]} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_2b', [{ question: '备注', answer: '' }]),
    );
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('未作答');
  });

  it('多选渲染 checkbox，按选项顺序用 ", " 连接并随提交带回', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_m"
        questions={[{ header: '范围', question: '选哪些', options: ['A', 'B', 'C'], multiSelect: true }]}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getByRole('group', { name: '选哪些' })).toBeInTheDocument();
    const a = screen.getByLabelText('A');
    expect(a).toHaveAttribute('type', 'checkbox');
    fireEvent.click(a);
    fireEvent.click(screen.getByLabelText('C'));
    fireEvent.click(screen.getByLabelText('B'));
    expect(a).toBeChecked();
    expect(screen.getByLabelText('B')).toBeChecked();
    expect(screen.getByLabelText('C')).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_m', [{ question: '选哪些', answer: 'A, B, C' }]),
    );
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A, B, C');
  });

  it('单选「其他」与选项互斥：空文本编码为 Other', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_o1"
        questions={[{ question: '方式', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    expect(screen.getByLabelText('A')).toBeChecked();
    fireEvent.click(screen.getByLabelText('其他'));
    expect(screen.getByLabelText('其他')).toBeChecked();
    expect(screen.getByLabelText('A')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_o1', [{ question: '方式', answer: 'Other' }]),
    );
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('Other');
  });

  it('单选中输入「其他」即选中并清空选项；再选选项会清空其他文本', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_o2"
        questions={[{ question: '方式', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    const otherInput = screen.getByLabelText('其他回答');
    const otherChoice = screen.getByLabelText('其他');
    fireEvent.change(otherInput, { target: { value: '自定义答案' } });
    expect(otherChoice).toBeChecked();
    expect(screen.getByLabelText('A')).not.toBeChecked();
    expect(screen.getByLabelText('B')).not.toBeChecked();

    // 选回普通选项：清空「其他」选择与文本
    fireEvent.click(screen.getByLabelText('B'));
    expect(screen.getByLabelText('B')).toBeChecked();
    expect(otherChoice).not.toBeChecked();
    expect(otherInput).toHaveValue('');

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_o2', [{ question: '方式', answer: 'B' }]),
    );
  });

  it('单选中输入自定义文本后提交，答案为该文本', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_o3"
        questions={[{ question: '方式', options: ['A'] }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.change(screen.getByLabelText('其他回答'), { target: { value: '用脚本处理' } });
    expect(screen.getByLabelText('其他')).toBeChecked();
    expect(screen.getByLabelText('A')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_o3', [{ question: '方式', answer: '用脚本处理' }]),
    );
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('用脚本处理');
  });

  it('多选「其他」独占：输入文本清空已选，答案取该文本', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_mo1"
        questions={[{ question: '范围', options: ['A', 'B'], multiSelect: true }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByLabelText('B'));
    expect(screen.getByLabelText('A')).toBeChecked();
    expect(screen.getByLabelText('B')).toBeChecked();
    fireEvent.change(screen.getByLabelText('其他回答'), { target: { value: '线上环境' } });
    expect(screen.getByLabelText('其他')).toBeChecked();
    expect(screen.getByLabelText('A')).not.toBeChecked();
    expect(screen.getByLabelText('B')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_mo1', [{ question: '范围', answer: '线上环境' }]),
    );
  });

  it('多选勾选空「其他」：清空已选并编码为 Other', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_mo2"
        questions={[{ question: '范围', options: ['A', 'B'], multiSelect: true }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByLabelText('其他'));
    expect(screen.getByLabelText('其他')).toBeChecked();
    expect(screen.getByLabelText('A')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_mo2', [{ question: '范围', answer: 'Other' }]),
    );
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('Other');
  });

  it('多选中勾选普通选项会清空「其他」选择', async () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_mo3"
        questions={[{ question: '范围', options: ['A', 'B'], multiSelect: true }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('其他'));
    expect(screen.getByLabelText('其他')).toBeChecked();
    fireEvent.click(screen.getByLabelText('A'));
    expect(screen.getByLabelText('A')).toBeChecked();
    expect(screen.getByLabelText('其他')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('ask_mo3', [{ question: '范围', answer: 'A' }]),
    );
  });

  it('异步提交时禁用整卡并显示提交中，成功后折叠', async () => {
    let finish!: (ok: boolean) => void;
    const onAnswer = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    wrap(
      <QuestionCard
        id="ask_b"
        questions={[{ question: '选哪个', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    const card = screen.getByTestId('question-card');
    expect(card).toHaveAttribute('aria-busy', 'true');
    expect(card).toHaveAttribute('data-state', 'open');
    expect(screen.getByRole('button', { name: '提交' })).toBeDisabled();
    expect(screen.getByLabelText('A')).toBeDisabled();
    expect(screen.getByLabelText('B')).toBeDisabled();
    expect(screen.getByLabelText('其他回答')).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('提交中…');

    await act(async () => {
      finish(true);
    });
    expect(card).toHaveAttribute('data-state', 'submitted');
    expect(card).not.toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A');
  });

  it('onAnswer 返回 false 时保持展开并显示错误，重试成功后折叠', async () => {
    const onAnswer = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    wrap(
      <QuestionCard
        id="ask_f"
        questions={[{ question: '选哪个', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    const error = await screen.findByTestId('question-error');
    expect(error).toHaveAttribute('role', 'alert');
    expect(error).toHaveTextContent('未能发送');
    const card = screen.getByTestId('question-card');
    expect(card).toHaveAttribute('data-state', 'open');
    expect(screen.getByRole('button', { name: '提交' })).toBeEnabled();
    expect(screen.getByLabelText('A')).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(card).toHaveAttribute('data-state', 'submitted'));
    expect(screen.queryByTestId('question-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('A');
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it('onAnswer reject 时保持展开并显示错误', async () => {
    const onAnswer = vi
      .fn()
      .mockRejectedValueOnce(new Error('连接断开'))
      .mockResolvedValueOnce(true);
    wrap(
      <QuestionCard
        id="ask_f2"
        questions={[{ question: '选哪个', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    fireEvent.click(screen.getByLabelText('A'));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    const error = await screen.findByTestId('question-error');
    expect(error).toHaveTextContent('连接断开');
    expect(screen.getByTestId('question-card')).toHaveAttribute('data-state', 'open');
    expect(screen.getByRole('button', { name: '提交' })).toBeEnabled();
    expect(screen.getByLabelText('A')).toBeInTheDocument();
  });

  it('settled 历史态折叠为「回答已提交」摘要，不渲染表单', () => {
    wrap(
      <QuestionCard
        id="ask_s"
        settled
        questions={[{ header: '选择', question: '选哪个', options: ['A', 'B'] }]}
        onAnswer={answerAsync()}
      />,
    );
    const card = screen.getByTestId('question-card');
    expect(card).toHaveAttribute('data-state', 'settled');
    expect(screen.getByText('回答已提交')).toBeInTheDocument();
    expect(screen.getByText('已提交', { selector: '.mew-chip' })).toBeInTheDocument();
    expect(screen.getByTestId('question-summary')).toHaveTextContent('选哪个');
    expect(screen.getByTestId('question-summary-answer')).toHaveTextContent('历史回答未记录');
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('A')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('其他回答')).not.toBeInTheDocument();
  });

  it('readOnly 保持表单可见但禁用，不回调', () => {
    const onAnswer = answerAsync();
    wrap(
      <QuestionCard
        id="ask_r"
        readOnly
        questions={[{ question: '选哪个', options: ['A', 'B'] }]}
        onAnswer={onAnswer}
      />,
    );
    const card = screen.getByTestId('question-card');
    expect(card).toHaveAttribute('data-state', 'readonly');
    expect(screen.getByText('观察窗只读')).toBeInTheDocument();
    expect(screen.getByLabelText('A')).toBeDisabled();
    expect(screen.getByLabelText('其他回答')).toBeDisabled();
    const submit = screen.getByRole('button', { name: '提交' });
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(screen.getByText('只读', { selector: '.mew-question-note' })).toBeInTheDocument();
  });
});
