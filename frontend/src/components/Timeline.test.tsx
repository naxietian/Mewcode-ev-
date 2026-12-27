import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Timeline, type TimelineProps } from './Timeline';
import type { Block } from '../stores/reduce';
import { TIMELINE_JUMP_EVENT } from '../lib/timelineJump';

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

  it('用户消息渲染图片：图文并存、纯图片无空文本气泡、布局随数量切换', () => {
    const images = [
      { media_type: 'image/png' as const, data: 'aGVsbG8=' },
      { media_type: 'image/jpeg' as const, data: 'd29ybGQ=' },
    ];
    renderTimeline([
      b({ id: 'u1', kind: 'user', text: '看图', images }),
      b({
        id: 'u2',
        kind: 'user',
        text: '',
        images: [{ media_type: 'image/png', data: 'c2luZ2xl' }],
      }),
    ]);
    expect(screen.getByText('看图')).toBeInTheDocument();
    // 纯图片消息不渲染空文本气泡
    expect(document.querySelectorAll('.mew-bubble-user')).toHaveLength(1);

    const groups = screen.getAllByTestId('timeline-user-images');
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveAttribute('data-layout', 'grid');
    expect(groups[0]).toHaveAttribute('data-count', '2');
    expect(groups[1]).toHaveAttribute('data-layout', 'single');
    expect(groups[1]).toHaveAttribute('data-count', '1');

    const buttons = screen.getAllByTestId('timeline-user-image');
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveAttribute('aria-label', '查看图片 1（共 2 张）');
    const imgs = screen.getAllByAltText('用户发送的图片 1');
    expect(imgs[0]).toHaveAttribute('src', 'data:image/png;base64,aGVsbG8=');
    expect(imgs[1]).toHaveAttribute('src', 'data:image/png;base64,c2luZ2xl');
    expect(screen.getAllByAltText('用户发送的图片 2')[0]).toHaveAttribute(
      'src',
      'data:image/jpeg;base64,d29ybGQ=',
    );
  });

  it('点击图片打开 lightbox：可切换/键盘 Esc/点击遮罩关闭', () => {
    const images = [
      { media_type: 'image/png' as const, data: 'aGVsbG8=' },
      { media_type: 'image/jpeg' as const, data: 'd29ybGQ=' },
    ];
    renderTimeline([b({ id: 'u1', kind: 'user', text: '看图', images })]);
    expect(screen.queryByTestId('image-lightbox')).toBeNull();

    fireEvent.click(screen.getAllByTestId('timeline-user-image')[0]!);
    const box = screen.getByTestId('image-lightbox');
    expect(box).toHaveAttribute('role', 'dialog');
    expect(box).toHaveAttribute('aria-label', '图片预览');
    expect(box.querySelector('.mew-image-lightbox-img')).toHaveAttribute(
      'src',
      'data:image/png;base64,aGVsbG8=',
    );
    expect(box.querySelector('.mew-image-lightbox-count')).toHaveTextContent('1 / 2');

    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    expect(box.querySelector('.mew-image-lightbox-img')).toHaveAttribute(
      'src',
      'data:image/jpeg;base64,d29ybGQ=',
    );
    expect(box.querySelector('.mew-image-lightbox-count')).toHaveTextContent('2 / 2');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('image-lightbox')).toBeNull();

    // 点击遮罩关闭；点内部图片不关闭
    fireEvent.click(screen.getAllByTestId('timeline-user-image')[1]!);
    fireEvent.click(screen.getByTestId('image-lightbox').querySelector('.mew-image-lightbox-img')!);
    expect(screen.getByTestId('image-lightbox')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('image-lightbox'));
    expect(screen.queryByTestId('image-lightbox')).toBeNull();

    // 关闭按钮
    fireEvent.click(screen.getAllByTestId('timeline-user-image')[0]!);
    fireEvent.click(screen.getByRole('button', { name: '关闭图片预览' }));
    expect(screen.queryByTestId('image-lightbox')).toBeNull();
  });

  it('思考块默认折叠，点开可见内容', async () => {
    renderTimeline([b({ id: 't1', kind: 'thinking', text: '先想一下' })]);
    expect(screen.getByText('思考')).toBeInTheDocument();
    expect(screen.queryByText('先想一下')).not.toBeInTheDocument();
    screen.getByText('思考').click();
    expect(await screen.findByText('先想一下')).toBeInTheDocument();
  });

  it('思考图标仅在流式中且为最后一块时激活', () => {
    renderTimeline(
      [
        b({ id: 'a1', kind: 'assistant', text: '先看结果' }),
        b({ id: 't1', kind: 'thinking', text: '再想一下' }),
      ],
      { streaming: true },
    );
    expect(screen.getByTestId('thinking-icon')).toHaveAttribute('data-active', 'true');
    expect(document.querySelector('.mew-thinking-icon .mew-thinking-core')).not.toBeNull();
  });

  it('思考块不是最后一块或已结束时图标不激活', () => {
    renderTimeline([
      b({ id: 't1', kind: 'thinking', text: '想过了' }),
      b({ id: 'a1', kind: 'assistant', text: '答案' }),
    ]);
    expect(screen.getByTestId('thinking-icon')).toHaveAttribute('data-active', 'false');
  });

  it('工具块显示工具名与结果', () => {
    const { container } = renderTimeline([
      b({ id: 'tool1', kind: 'tool', toolId: 't1', toolName: 'ReadFile', output: '文件内容' }),
    ]);
    expect(screen.getByText('ReadFile')).toBeInTheDocument();
    // 已完成的结果默认折叠，点开头部后才显示输出
    expect(screen.queryByText('文件内容')).not.toBeInTheDocument();
    fireEvent.click(container.querySelector('.mew-tool-head') as HTMLButtonElement);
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

// ---------------------------------------------------------------------------
// M6 UI 刷新：跟随滚动 / 回到底部 / 空态示例 / 消息元信息与复制
// ---------------------------------------------------------------------------

/** 给 jsdom 的 viewport 注入可变的滚动度量（jsdom 不做布局，scrollHeight 恒为 0）。 */
function mockViewportMetrics(
  viewport: HTMLElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  const metrics = { ...initial };
  let top = initial.scrollTop;
  Object.defineProperty(viewport, 'scrollHeight', {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(viewport, 'clientHeight', {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  Object.defineProperty(viewport, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  return {
    metrics,
    get top() {
      return top;
    },
    set top(value: number) {
      top = value;
    },
  };
}

function stubClipboard() {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function timelineUi(blocks: Block[], props: Partial<TimelineProps> = {}) {
  return (
    <MantineProvider>
      <Timeline blocks={blocks} {...props} />
    </MantineProvider>
  );
}

const streamingBlocks = (text: string): Block[] => [
  b({ id: 'u1', kind: 'user', text: '你好' }),
  b({ id: 'a1', kind: 'assistant', text }),
];

describe('Timeline 跟随滚动与回到底部', () => {
  it('停在底部时，尾部内容变化（块数不变）也会自动滚到底', () => {
    const { rerender } = renderTimeline(streamingBlocks('第一段'), { streaming: true });
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 600,
    });
    // 距离底部 0px：视为在底部，不显示按钮
    fireEvent.scroll(viewport);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 流式增量只改尾块文本，blocks.length 不变但数组引用变化
    rerender(timelineUi(streamingBlocks('第一段，继续输出'), { streaming: true }));
    expect(scroll.top).toBe(1000);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
  });

  it('距底部阈值内（≤48px）仍视为在底部并继续跟随', () => {
    const { rerender } = renderTimeline(streamingBlocks('第一段'), { streaming: true });
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 560, // 距底 40px，仍在阈值内
    });
    fireEvent.scroll(viewport);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    rerender(timelineUi(streamingBlocks('第一段，继续输出'), { streaming: true }));
    expect(scroll.top).toBe(1000);
  });

  it('用户上翻后不再自动跟随；显示「回到底部」，点击后回到底部并隐藏', () => {
    const { rerender } = renderTimeline(streamingBlocks('第一段'), { streaming: true });
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 600,
    });
    fireEvent.scroll(viewport);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 用户上翻
    scroll.top = 200;
    fireEvent.scroll(viewport);
    const button = screen.getByTestId('scroll-to-bottom');
    expect(button).toHaveAttribute('aria-label', '回到底部');
    expect(button).toHaveTextContent('回到底部');

    // 新内容到达：不抢滚动
    rerender(timelineUi(streamingBlocks('第一段，继续输出'), { streaming: true }));
    expect(scroll.top).toBe(200);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 点击回到底部：滚到底、状态归位、按钮隐藏
    fireEvent.click(button);
    expect(scroll.top).toBe(1000);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 回到底部后再次流式更新，恢复自动跟随
    rerender(timelineUi(streamingBlocks('第二段，再输出'), { streaming: true }));
    expect(scroll.top).toBe(1000);
  });

  it('新块追加时（长度变化）用户上翻同样不被拉回', () => {
    const { rerender } = renderTimeline(streamingBlocks('第一段'), { streaming: true });
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockViewportMetrics(viewport, {
      scrollHeight: 1000,
      clientHeight: 400,
      scrollTop: 100,
    });
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    const next = [...streamingBlocks('第一段'), b({ id: 'a2', kind: 'assistant', text: '后续' })];
    rerender(timelineUi(next, { streaming: true }));
    expect(scroll.top).toBe(100);
  });
});

describe('Timeline 空态示例与 @ 提示', () => {
  it('空态展示 3 个可点击示例 prompt，点击只回调 onPickPrompt（不自动发送）', () => {
    const onPickPrompt = vi.fn();
    renderTimeline([], { onPickPrompt });
    expect(screen.getByText('还没有消息，发一句话开始')).toBeInTheDocument();
    expect(screen.getByTestId('empty-examples')).toHaveTextContent('试着这样问');

    const examples = screen.getAllByTestId('empty-example');
    expect(examples.map((el) => el.textContent?.trim())).toEqual([
      '帮我梳理这个仓库的结构和入口',
      '检查当前工作区的改动并总结',
      '写一个单元测试并跑通',
    ]);

    fireEvent.click(examples[1]!);
    expect(onPickPrompt).toHaveBeenCalledTimes(1);
    expect(onPickPrompt).toHaveBeenCalledWith('检查当前工作区的改动并总结');
  });

  it('空态提示包含 @ 引用工作区文件与原有快捷键说明', () => {
    renderTimeline([]);
    const hints = document.querySelector('.mew-empty-hints') as HTMLElement;
    expect(hints).not.toBeNull();
    expect(hints).toHaveTextContent('引用工作区文件');
    expect(screen.getByText('@')).toBeInTheDocument();
    expect(hints).toHaveTextContent('查看可用命令');
    expect(hints).toHaveTextContent('发送');
    expect(hints).toHaveTextContent('开关终端面板');
  });

  it('未传 onPickPrompt 时点击示例不报错（只读/观察模式下安全）', () => {
    renderTimeline([]);
    expect(() => fireEvent.click(screen.getAllByTestId('empty-example')[0]!)).not.toThrow();
  });
});

describe('Timeline 消息元信息、复制与错误复制', () => {
  afterEach(() => {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  });

  it('用户/助手消息显示角色与本地 HH:mm 时间；缺失 ts 时不显示时间（不出现 00:00）', () => {
    const morning = new Date(2026, 11, 24, 9, 5).getTime();
    renderTimeline([
      b({ id: 'u1', kind: 'user', text: '早', ts: morning }),
      b({ id: 'a1', kind: 'assistant', text: '早上好', ts: morning + 60_000 }),
      b({ id: 'u2', kind: 'user', text: '这条没有时间戳' }),
    ]);
    expect(screen.getAllByTestId('message-time').map((el) => el.textContent)).toEqual([
      '09:05',
      '09:06',
    ]);
    expect(screen.getAllByText('你')).toHaveLength(2);
    expect(screen.getByText('mewcode')).toBeInTheDocument();
    expect(screen.queryByText('00:00')).not.toBeInTheDocument();
  });

  it('复制消息：用户复制原文、助手复制原始 Markdown，并显示「已复制」反馈', async () => {
    const writeText = stubClipboard();
    renderTimeline([
      b({ id: 'u1', kind: 'user', text: '用户原话' }),
      b({ id: 'a1', kind: 'assistant', text: '**加粗** 与 `代码`' }),
    ]);
    const buttons = screen.getAllByTestId('copy-message');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute('aria-label', '复制消息');

    await act(async () => {
      fireEvent.click(buttons[0]!);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenLastCalledWith('用户原话');
    expect(screen.getAllByTestId('copy-feedback')[0]).toHaveTextContent('已复制');

    await act(async () => {
      fireEvent.click(buttons[1]!);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenLastCalledWith('**加粗** 与 `代码`');
    expect(screen.getAllByTestId('copy-feedback')[1]).toHaveTextContent('已复制');
  });

  it('「已复制」反馈在约 1.6s 后自动消失（aria-live 播报位保留）', async () => {
    vi.useFakeTimers();
    try {
      stubClipboard();
      renderTimeline([b({ id: 'u1', kind: 'user', text: '一段话' })]);
      const feedback = screen.getByTestId('copy-feedback');
      expect(feedback).toHaveAttribute('aria-live', 'polite');
      await act(async () => {
        fireEvent.click(screen.getByTestId('copy-message'));
        await Promise.resolve();
      });
      expect(feedback).toHaveTextContent('已复制');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1700);
      });
      expect(feedback).not.toHaveTextContent('已复制');
    } finally {
      vi.useRealTimers();
    }
  });

  it('纯图片消息不显示复制按钮；带 ts 只显示角色与时间，无 ts 时不渲染空元信息行', () => {
    const ts = new Date(2026, 11, 24, 10, 0).getTime();
    const image = { media_type: 'image/png' as const, data: 'aGk=' };
    const first = renderTimeline([
      b({ id: 'u1', kind: 'user', text: '', images: [image], ts }),
    ]);
    expect(screen.queryAllByTestId('copy-message')).toHaveLength(0);
    expect(screen.getByText('你')).toBeInTheDocument();
    expect(screen.getByTestId('message-time')).toHaveTextContent('10:00');
    expect(document.querySelectorAll('.mew-bubble-user')).toHaveLength(0);
    first.unmount();

    renderTimeline([b({ id: 'u2', kind: 'user', text: '', images: [image] })]);
    expect(document.querySelector('.mew-msg-meta')).toBeNull();
    expect(screen.getAllByTestId('timeline-user-images')).toHaveLength(1);
  });

  it('用户消息渲染文件卡：纯文件无空文本气泡；多文件按顺序显示图标/名称/类型与大小', () => {
    const file = (
      id: string,
      name: string,
      media_type: string,
      size: number,
    ) => ({ id, name, media_type, size });
    renderTimeline([
      b({
        id: 'u1',
        kind: 'user',
        text: '看下这些文件',
        files: [file('f1', 'report.pdf', 'application/pdf', 1_234_567)],
      }),
      b({
        id: 'u2',
        kind: 'user',
        text: '',
        files: [
          file('f2', 'notes.txt', 'text/plain', 5),
          file('f3', 'data.json', 'application/json', 2048),
        ],
      }),
    ]);
    // 纯文件消息不渲染空文本气泡
    expect(document.querySelectorAll('.mew-bubble-user')).toHaveLength(1);
    expect(screen.getByText('看下这些文件')).toBeInTheDocument();

    const groups = screen.getAllByTestId('timeline-user-files');
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveAttribute('data-count', '1');
    expect(groups[1]).toHaveAttribute('data-count', '2');

    const chips = screen.getAllByTestId('timeline-user-file');
    expect(chips).toHaveLength(3);
    expect(chips[0]).toHaveAttribute('data-media-type', 'application/pdf');
    expect(screen.getAllByTestId('timeline-user-file-name').map((el) => el.textContent)).toEqual([
      'report.pdf',
      'notes.txt',
      'data.json',
    ]);
    expect(screen.getAllByTestId('timeline-user-file-meta').map((el) => el.textContent)).toEqual([
      'PDF · 1.2 MB',
      'TXT · 5 B',
      'JSON · 2.0 KB',
    ]);
    // 文件卡不提供图片预览/灯箱
    expect(screen.queryByTestId('image-lightbox')).toBeNull();
    expect(screen.queryByTestId('timeline-user-images')).toBeNull();
  });

  it('文件卡片整卡可点：触发 onOpenAttachment(附件 id)；未传回调时按钮禁用', () => {
    const onOpenAttachment = vi.fn();
    const files = [
      { id: 'att_1', name: 'notes.txt', media_type: 'text/plain', size: 5 },
      { id: 'att_2', name: 'report.pdf', media_type: 'application/pdf', size: 1_234_567 },
    ];
    const { unmount } = renderTimeline([b({ id: 'u1', kind: 'user', text: '', files })], {
      onOpenAttachment,
    });
    const buttons = screen.getAllByTestId('timeline-user-file-open');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAccessibleName('预览文件 notes.txt');
    expect(buttons[1]).toHaveAccessibleName('预览文件 report.pdf');
    // 旧 testid 仍在卡片外层；按钮不嵌套 button
    expect(screen.getAllByTestId('timeline-user-file')).toHaveLength(2);
    expect(buttons[0]!.closest('[data-testid="timeline-user-file"]')).not.toBeNull();
    expect(buttons[0]!.querySelector('button')).toBeNull();

    fireEvent.click(buttons[1]!);
    expect(onOpenAttachment).toHaveBeenCalledTimes(1);
    expect(onOpenAttachment).toHaveBeenCalledWith('att_2');
    unmount();

    // 未提供回调：按钮禁用，避免出现可点但无反应的入口
    renderTimeline([b({ id: 'u2', kind: 'user', text: '', files: [files[0]!] })]);
    expect(screen.getByTestId('timeline-user-file-open')).toBeDisabled();
  });

  it('回合大纲：纯文件消息摘要显示为 [文件]，图片消息仍为 [图片]', () => {
    renderTimeline([
      b({ id: 'u1', kind: 'user', text: '第一问', record: 0 }),
      b({
        id: 'u2',
        kind: 'user',
        text: '',
        files: [{ id: 'f1', name: 'report.pdf', media_type: 'application/pdf', size: 10 }],
        record: 1,
      }),
      b({
        id: 'u3',
        kind: 'user',
        text: '',
        images: [{ media_type: 'image/png', data: 'aGk=' }],
        record: 2,
      }),
    ]);
    expect(
      screen.getByRole('button', { name: '跳到第 2 回合：[文件]' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '跳到第 3 回合：[图片]' }),
    ).toBeInTheDocument();
  });

  it('错误块提供复制错误文本按钮；重试提示仅展示倒计时，不提供手动重试', async () => {
    const writeText = stubClipboard();
    renderTimeline([
      b({ id: 'e1', kind: 'error', text: '连接中断：ECONNRESET' }),
      b({ id: 'r1', kind: 'retry', retry: { reason: '限流', waitMs: 2000 } }),
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent('连接中断：ECONNRESET');
    const copy = screen.getByTestId('copy-error');
    expect(copy).toHaveAttribute('aria-label', '复制错误信息');

    await act(async () => {
      fireEvent.click(copy);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('连接中断：ECONNRESET');
    expect(screen.getByTestId('copy-error-feedback')).toHaveTextContent('已复制');

    // 重试提示只做倒计时展示（后端自动重试），没有手动重试按钮
    expect(screen.getByText('限流（2000ms 后）')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
  });
});

describe('Timeline 加载骨架屏', () => {
  it('loading 时显示骨架屏而不是旧 blocks、空态、等待提示或回到底部按钮', () => {
    renderTimeline(streamingBlocks('旧会话内容'), { loading: true, waiting: true });
    const skeleton = screen.getByTestId('timeline-skeleton');
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('正在加载会话…');
    expect(skeleton.querySelectorAll('.mew-skeleton-row')).toHaveLength(4);
    expect(skeleton.querySelectorAll('.mew-skeleton-avatar')).toHaveLength(4);
    expect(skeleton.querySelectorAll('.mew-skeleton-bar').length).toBeGreaterThanOrEqual(8);
    expect(skeleton.querySelector('.mew-skeleton-list')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByTestId('timeline-empty')).toBeNull();
    expect(screen.queryByTestId('timeline-viewport')).toBeNull();
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
    expect(screen.queryByTestId('waiting-hint')).toBeNull();
    expect(screen.queryByText('旧会话内容')).toBeNull();
    // 根节点复用时间线 shell 类，切加载态不改变布局容器
    expect(skeleton).toHaveClass('mew-timeline-shell');
  });

  it('空 blocks + loading 也显示骨架屏（不闪空态）；loading 结束后显示真实内容', () => {
    const { rerender } = render(timelineUi([], { loading: true, sessionId: 'sk-a' }));
    expect(screen.getByTestId('timeline-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('timeline-empty')).toBeNull();

    rerender(timelineUi(streamingBlocks('加载完成'), { loading: false, sessionId: 'sk-a' }));
    expect(screen.queryByTestId('timeline-skeleton')).toBeNull();
    expect(screen.getByText('加载完成')).toBeInTheDocument();
    expect(screen.queryByTestId('timeline-empty')).toBeNull();

    // 再次进入加载态（切会话）立即回到骨架屏，旧内容不露出
    rerender(timelineUi(streamingBlocks('旧内容'), { loading: true, sessionId: 'sk-b' }));
    expect(screen.getByTestId('timeline-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('加载完成')).toBeNull();
    expect(screen.queryByTestId('timeline-empty')).toBeNull();
  });
});

describe('Timeline 会话切换滚动位置记忆', () => {
  let protoTop = 0;
  let protoMetrics = { scrollHeight: 2000, clientHeight: 500 };
  const proto = HTMLElement.prototype;
  const original = {
    scrollHeight: Object.getOwnPropertyDescriptor(proto, 'scrollHeight'),
    clientHeight: Object.getOwnPropertyDescriptor(proto, 'clientHeight'),
    scrollTop: Object.getOwnPropertyDescriptor(proto, 'scrollTop'),
  };

  function setMetrics(scrollHeight: number, clientHeight: number, scrollTop = 0) {
    protoMetrics = { scrollHeight, clientHeight };
    protoTop = scrollTop;
  }

  beforeEach(() => {
    Object.defineProperty(proto, 'scrollHeight', {
      configurable: true,
      get: () => protoMetrics.scrollHeight,
    });
    Object.defineProperty(proto, 'clientHeight', {
      configurable: true,
      get: () => protoMetrics.clientHeight,
    });
    Object.defineProperty(proto, 'scrollTop', {
      configurable: true,
      get: () => protoTop,
      set: (value: number) => {
        protoTop = value;
      },
    });
  });

  afterEach(() => {
    for (const key of ['scrollHeight', 'clientHeight', 'scrollTop'] as const) {
      const descriptor = original[key];
      if (descriptor) Object.defineProperty(proto, key, descriptor);
      else delete (proto as unknown as Record<string, unknown>)[key];
    }
    protoTop = 0;
  });

  it('切到会话 B 落到底部；切回会话 A 恢复上次阅读位置并显示回到底部', () => {
    setMetrics(2000, 500, 0);
    const { rerender } = render(timelineUi(streamingBlocks('A 第一段'), { sessionId: 'mem-a' }));
    let viewport = screen.getByTestId('timeline-viewport');
    // 首次访问：落到底部，不显示按钮
    expect(viewport.scrollTop).toBe(2000);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 用户上翻到中间阅读
    protoTop = 600;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 切到 B：真实流程中视口先被骨架屏卸载，再挂载新会话
    rerender(timelineUi(streamingBlocks('B 第一段'), { sessionId: 'mem-b', loading: true }));
    expect(screen.getByTestId('timeline-skeleton')).toBeInTheDocument();
    protoTop = 0;
    rerender(timelineUi(streamingBlocks('B 第一段'), { sessionId: 'mem-b' }));
    viewport = screen.getByTestId('timeline-viewport');
    expect(viewport.scrollTop).toBe(2000);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 切回 A：恢复之前保存的 600，距底仍远 → 显示回到底部，且不自动跟随
    rerender(timelineUi(streamingBlocks('A 第一段'), { sessionId: 'mem-a', loading: true }));
    protoTop = 0;
    rerender(timelineUi(streamingBlocks('A 第一段'), { sessionId: 'mem-a' }));
    viewport = screen.getByTestId('timeline-viewport');
    expect(viewport.scrollTop).toBe(600);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 恢复后新内容到达不抢滚动
    rerender(timelineUi(streamingBlocks('A 第一段，继续'), { sessionId: 'mem-a', streaming: true }));
    expect(viewport.scrollTop).toBe(600);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
  });

  it('保存位置在底部阈值内时恢复后继续自动跟随；同一会话重载也恢复一次', () => {
    setMetrics(2000, 500, 0);
    const { rerender } = render(
      timelineUi(streamingBlocks('重载前'), { sessionId: 'mem-near', streaming: true }),
    );
    let viewport = screen.getByTestId('timeline-viewport');
    expect(viewport.scrollTop).toBe(2000);

    // 用户滚到距底 40px（阈值 ≤48px 内，仍视为在底部）
    protoTop = 1460;
    fireEvent.scroll(viewport);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 同一会话重新加载（例如 rewind 后重放）：loading true→false 恢复一次
    rerender(
      timelineUi(streamingBlocks('重载前'), { sessionId: 'mem-near', loading: true, streaming: false }),
    );
    expect(screen.getByTestId('timeline-skeleton')).toBeInTheDocument();
    protoTop = 0;
    rerender(timelineUi(streamingBlocks('重载前'), { sessionId: 'mem-near', streaming: false }));
    viewport = screen.getByTestId('timeline-viewport');
    expect(viewport.scrollTop).toBe(1460);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();

    // 仍在阈值内：后续新内容自动跟随到底
    rerender(
      timelineUi(streamingBlocks('重载后的新内容'), { sessionId: 'mem-near', streaming: true }),
    );
    expect(viewport.scrollTop).toBe(2000);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
  });

  it('历史变短时恢复位置按可滚范围夹紧；夹到底部则视为在底部', () => {
    setMetrics(2000, 500, 0);
    const { rerender } = render(timelineUi(streamingBlocks('长内容'), { sessionId: 'mem-clamp' }));
    let viewport = screen.getByTestId('timeline-viewport');
    protoTop = 1200;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 重载后内容变短（scrollHeight 900，可滚范围只有 400）
    setMetrics(900, 500, 1200);
    rerender(timelineUi(streamingBlocks('短内容'), { sessionId: 'mem-clamp', loading: true }));
    protoTop = 0;
    rerender(timelineUi(streamingBlocks('短内容'), { sessionId: 'mem-clamp' }));
    viewport = screen.getByTestId('timeline-viewport');
    expect(viewport.scrollTop).toBe(400);
    expect(screen.queryByTestId('scroll-to-bottom')).toBeNull();
  });

  it('离开会话时在视口卸载前兜底保存最后位置（即使最后一次滚动没触发 scroll 事件）', () => {
    setMetrics(2000, 500, 0);
    const { rerender } = render(timelineUi(streamingBlocks('A'), { sessionId: 'mem-unmount' }));
    // 模拟滚动后未触发事件：只有真实 scrollTop 变化
    protoTop = 350;

    rerender(timelineUi(streamingBlocks('B'), { sessionId: 'mem-unmount-b', loading: true }));
    expect(screen.getByTestId('timeline-skeleton')).toBeInTheDocument();
    rerender(timelineUi(streamingBlocks('B'), { sessionId: 'mem-unmount-b' }));

    rerender(timelineUi(streamingBlocks('A'), { sessionId: 'mem-unmount', loading: true }));
    rerender(timelineUi(streamingBlocks('A'), { sessionId: 'mem-unmount' }));
    expect(screen.getByTestId('timeline-viewport').scrollTop).toBe(350);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
  });
});

describe('Timeline 用户消息编辑与重新生成', () => {
  const userBlock = (over: Partial<Block> = {}) =>
    b({ id: 'u1', kind: 'user', text: '原来的问题', record: 3, ...over });

  it('有 record 且有回调时显示编辑/重新生成按钮；无回调时隐藏', () => {
    const onEditUser = vi.fn();
    const onRegenerate = vi.fn();
    const first = renderTimeline([userBlock()], { onEditUser, onRegenerate });
    const edit = screen.getByTestId('user-edit');
    const regen = screen.getByTestId('user-regenerate');
    expect(edit).toHaveAttribute('aria-label', '编辑消息');
    expect(regen).toHaveAttribute('aria-label', '重新生成回复');
    expect(edit).toBeEnabled();
    expect(regen).toBeEnabled();
    expect(screen.getByTestId('user-actions')).toBeInTheDocument();
    first.unmount();

    // 旧调用方不传回调：不额外渲染新按钮
    renderTimeline([userBlock()]);
    expect(screen.queryByTestId('user-edit')).toBeNull();
    expect(screen.queryByTestId('user-regenerate')).toBeNull();
    expect(screen.queryByTestId('user-actions')).toBeNull();
  });

  it('没有 record 的用户消息（slash 回显等）不显示操作按钮', () => {
    renderTimeline([b({ id: 'u1', kind: 'user', text: '回显' })], {
      onEditUser: vi.fn(),
      onRegenerate: vi.fn(),
    });
    expect(screen.queryByTestId('user-edit')).toBeNull();
    expect(screen.queryByTestId('user-regenerate')).toBeNull();
  });

  it('running（streaming / waiting）时隐藏按钮；readOnly 时禁用并说明原因', () => {
    const onEditUser = vi.fn();
    const onRegenerate = vi.fn();
    const streaming = renderTimeline([userBlock()], {
      onEditUser,
      onRegenerate,
      streaming: true,
    });
    expect(screen.queryByTestId('user-edit')).toBeNull();
    expect(screen.queryByTestId('user-regenerate')).toBeNull();
    streaming.unmount();

    const waiting = renderTimeline([userBlock()], { onEditUser, onRegenerate, waiting: true });
    expect(screen.queryByTestId('user-edit')).toBeNull();
    waiting.unmount();

    renderTimeline([userBlock()], { onEditUser, onRegenerate, readOnly: true });
    const edit = screen.getByTestId('user-edit');
    const regen = screen.getByTestId('user-regenerate');
    expect(edit).toBeDisabled();
    expect(regen).toBeDisabled();
    expect(edit).toHaveAttribute('title', '观察窗只读，不能编辑消息');
    expect(regen).toHaveAttribute('title', '观察窗只读，不能重新生成');
  });

  it('canEdit=false（非只读但 App 判定不可编辑）时禁用并提示当前状态', () => {
    renderTimeline([userBlock()], { onEditUser: vi.fn(), onRegenerate: vi.fn(), canEdit: false });
    const edit = screen.getByTestId('user-edit');
    const regen = screen.getByTestId('user-regenerate');
    expect(edit).toBeDisabled();
    expect(regen).toBeDisabled();
    expect(edit).toHaveAttribute('title', '当前状态不能编辑消息');
    expect(regen).toHaveAttribute('title', '当前状态不能重新生成');
  });

  it('点击重新生成直接回调 onRegenerate(record)，不进入编辑态', async () => {
    const onRegenerate = vi.fn();
    renderTimeline([userBlock()], { onEditUser: vi.fn(), onRegenerate });
    await act(async () => {
      fireEvent.click(screen.getByTestId('user-regenerate'));
      await Promise.resolve();
    });
    expect(onRegenerate).toHaveBeenCalledTimes(1);
    expect(onRegenerate).toHaveBeenCalledWith(3);
    expect(screen.queryByTestId('user-edit-input')).toBeNull();
  });

  it('点击编辑进入内联编辑：预填原文，保存调用 onEditUser(record, 新内容)，取消恢复原文', async () => {
    const onEditUser = vi.fn();
    renderTimeline([userBlock()], { onEditUser, onRegenerate: vi.fn() });
    fireEvent.click(screen.getByTestId('user-edit'));

    const input = screen.getByTestId('user-edit-input') as HTMLTextAreaElement;
    expect(input.value).toBe('原来的问题');
    expect(input).toHaveFocus();
    // 编辑态下操作按钮与复制按钮让位给保存/取消
    expect(screen.queryByTestId('user-edit')).toBeNull();
    expect(screen.queryByTestId('copy-message')).toBeNull();

    fireEvent.change(input, { target: { value: '改过的问题' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('user-edit-save'));
      await Promise.resolve();
    });
    expect(onEditUser).toHaveBeenCalledTimes(1);
    expect(onEditUser).toHaveBeenCalledWith(3, '改过的问题');
    // 保存后不自行退出：由 App 置 running / truncate 替换块来收尾
    expect(screen.getByTestId('user-edit-input')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('user-edit-cancel'));
    expect(screen.queryByTestId('user-edit-input')).toBeNull();
    expect(screen.getByText('原来的问题')).toBeInTheDocument();
    expect(onEditUser).toHaveBeenCalledTimes(1);
  });

  it('Enter 保存、Shift+Enter 不保存（留给换行）、Esc 取消', async () => {
    const onEditUser = vi.fn();
    renderTimeline([userBlock()], { onEditUser, onRegenerate: vi.fn() });
    fireEvent.click(screen.getByTestId('user-edit'));
    const input = screen.getByTestId('user-edit-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '第一行' } });

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onEditUser).not.toHaveBeenCalled();
    expect(screen.getByTestId('user-edit-input')).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
      await Promise.resolve();
    });
    expect(onEditUser).toHaveBeenCalledTimes(1);
    expect(onEditUser).toHaveBeenCalledWith(3, '第一行');

    // 重新进入编辑后按 Esc：退出且不保存
    fireEvent.click(screen.getByTestId('user-edit-cancel'));
    fireEvent.click(screen.getByTestId('user-edit'));
    const again = screen.getByTestId('user-edit-input');
    fireEvent.change(again, { target: { value: '不要保存' } });
    fireEvent.keyDown(again, { key: 'Escape' });
    expect(screen.queryByTestId('user-edit-input')).toBeNull();
    expect(screen.getByText('原来的问题')).toBeInTheDocument();
    expect(onEditUser).toHaveBeenCalledTimes(1);
  });

  it('文字消息清空后保存按钮禁用，Enter 不提交', () => {
    const onEditUser = vi.fn();
    renderTimeline([userBlock()], { onEditUser });
    fireEvent.click(screen.getByTestId('user-edit'));
    const input = screen.getByTestId('user-edit-input');
    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByTestId('user-edit-save')).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onEditUser).not.toHaveBeenCalled();
  });

  it('纯图片消息编辑：图片预览保留、提示随消息保留，无文字也可保存（提交空文本）', async () => {
    const onEditUser = vi.fn();
    const image = { media_type: 'image/png' as const, data: 'aGk=' };
    renderTimeline([b({ id: 'u1', kind: 'user', text: '', images: [image], record: 4 })], {
      onEditUser,
    });
    fireEvent.click(screen.getByTestId('user-edit'));
    expect(screen.getByTestId('user-edit-images-note')).toHaveTextContent('图片将随消息保留');
    expect(screen.getByTestId('timeline-user-images')).toBeInTheDocument();
    const save = screen.getByTestId('user-edit-save');
    expect(save).toBeEnabled();
    await act(async () => {
      fireEvent.click(save);
      await Promise.resolve();
    });
    expect(onEditUser).toHaveBeenCalledWith(4, '');
  });

  it('纯文件消息编辑：文件卡保留、提示「文件将随消息保留」，无文字也可保存（提交空文本）', async () => {
    const onEditUser = vi.fn();
    const file = { id: 'f1', name: 'report.pdf', media_type: 'application/pdf', size: 1234 };
    renderTimeline([b({ id: 'u1', kind: 'user', text: '', files: [file], record: 4 })], {
      onEditUser,
    });
    fireEvent.click(screen.getByTestId('user-edit'));
    expect(screen.getByTestId('user-edit-images-note')).toHaveTextContent('文件将随消息保留');
    expect(screen.getByTestId('timeline-user-files')).toBeInTheDocument();
    const save = screen.getByTestId('user-edit-save');
    expect(save).toBeEnabled();
    await act(async () => {
      fireEvent.click(save);
      await Promise.resolve();
    });
    expect(onEditUser).toHaveBeenCalledWith(4, '');
  });

  it('图片与文件并存时编辑提示为「图片与附件将随消息保留」，两者都保留', async () => {
    const onEditUser = vi.fn();
    renderTimeline(
      [
        b({
          id: 'u1',
          kind: 'user',
          text: '',
          images: [{ media_type: 'image/png', data: 'aGk=' }],
          files: [{ id: 'f1', name: 'report.pdf', media_type: 'application/pdf', size: 1234 }],
          record: 5,
        }),
      ],
      { onEditUser },
    );
    fireEvent.click(screen.getByTestId('user-edit'));
    expect(screen.getByTestId('user-edit-images-note')).toHaveTextContent(
      '图片与附件将随消息保留',
    );
    expect(screen.getByTestId('timeline-user-images')).toBeInTheDocument();
    expect(screen.getByTestId('timeline-user-files')).toBeInTheDocument();
    const save = screen.getByTestId('user-edit-save');
    expect(save).toBeEnabled();
    await act(async () => {
      fireEvent.click(save);
      await Promise.resolve();
    });
    expect(onEditUser).toHaveBeenCalledWith(5, '');
  });

  it('running 变为 true 或 record 变化时退出编辑态；记录变化后重进预填新文本', () => {
    const onEditUser = vi.fn();
    const ui = (blocks: Block[], streaming = false) => (
      <MantineProvider>
        <Timeline blocks={blocks} onEditUser={onEditUser} streaming={streaming} />
      </MantineProvider>
    );
    const { rerender } = render(ui([userBlock()]));
    fireEvent.click(screen.getByTestId('user-edit'));
    expect(screen.getByTestId('user-edit-input')).toBeInTheDocument();

    rerender(ui([userBlock()], true));
    expect(screen.queryByTestId('user-edit-input')).toBeNull();

    rerender(ui([userBlock()]));
    fireEvent.click(screen.getByTestId('user-edit'));
    fireEvent.change(screen.getByTestId('user-edit-input'), { target: { value: '草稿' } });
    rerender(ui([userBlock({ record: 5, text: '重放后的文本' })]));
    expect(screen.queryByTestId('user-edit-input')).toBeNull();

    fireEvent.click(screen.getByTestId('user-edit'));
    expect((screen.getByTestId('user-edit-input') as HTMLTextAreaElement).value).toBe(
      '重放后的文本',
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 3：历史分页 + 回合大纲
// ---------------------------------------------------------------------------

/** 按真实渲染块数动态计算 scrollHeight 的 jsdom 视口（加载更早时高度会增长）。 */
function mockScrollByBlocks(
  viewport: HTMLElement,
  opts: { clientHeight: number; perBlock: number; scrollTop?: number },
) {
  let top = opts.scrollTop ?? 0;
  Object.defineProperty(viewport, 'scrollHeight', {
    configurable: true,
    get: () => screen.getAllByTestId('timeline-block').length * opts.perBlock,
  });
  Object.defineProperty(viewport, 'clientHeight', {
    configurable: true,
    get: () => opts.clientHeight,
  });
  Object.defineProperty(viewport, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  return {
    get top() {
      return top;
    },
    set top(value: number) {
      top = value;
    },
  };
}

/** 生成 N 个交替的用户/助手块：偶数下标为带 record 的用户消息，共 N/2 个回合。 */
function longHistory(count: number): Block[] {
  return Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? b({ id: `u${i}`, kind: 'user', text: `消息 ${i}`, record: i / 2 })
      : b({ id: `a${i}`, kind: 'assistant', text: `回复 ${i}` }),
  );
}

function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function flushFrame(): Promise<void> {
  await act(async () => {
    await nextFrame();
  });
}

function blockByIndex(index: number): HTMLElement {
  const found = screen
    .getAllByTestId('timeline-block')
    .find((el) => el.getAttribute('data-block-index') === String(index));
  if (!found) throw new Error(`未找到 data-block-index=${index} 的块`);
  return found;
}

function setBlockOffset(index: number, offsetTop: number): void {
  const el = blockByIndex(index);
  Object.defineProperty(el, 'offsetTop', { configurable: true, get: () => offsetTop });
}

describe('Timeline 历史分页', () => {
  it('长列表初始只渲染尾部一页，显示「加载更早」按钮（在滚动容器内）', () => {
    renderTimeline(longHistory(76));
    const rendered = screen.getAllByTestId('timeline-block');
    expect(rendered).toHaveLength(30);
    expect(rendered[0]).toHaveAttribute('data-block-index', '46');
    expect(rendered[0]).toHaveAttribute('data-kind', 'user');
    expect(rendered[0]).toHaveAttribute('data-record', '23');
    expect(rendered[29]).toHaveAttribute('data-block-index', '75');
    // 更早的消息未挂载
    expect(document.querySelector('[data-block-index="0"]')).toBeNull();
    expect(screen.queryByText('消息 0')).not.toBeInTheDocument();

    const button = screen.getByTestId('timeline-load-earlier');
    expect(button).toHaveTextContent('加载更早的消息（还有 46 条）');
    const viewport = screen.getByTestId('timeline-viewport');
    expect(viewport.contains(button)).toBe(true);
  });

  it('点击加载更早：渲染更早一页，并按新高度差补偿 scrollTop 保持视觉锚点', () => {
    renderTimeline(longHistory(75));
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockScrollByBlocks(viewport, { clientHeight: 500, perBlock: 100 });
    // 用户上翻阅读（非底部），再点加载更早
    scroll.top = 200;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
    const oldHeight = viewport.scrollHeight;
    const oldTop = viewport.scrollTop;

    fireEvent.click(screen.getByTestId('timeline-load-earlier'));

    const rendered = screen.getAllByTestId('timeline-block');
    expect(rendered).toHaveLength(60);
    expect(rendered[0]).toHaveAttribute('data-block-index', '15');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 15 条）',
    );
    const newHeight = viewport.scrollHeight;
    expect(newHeight).toBe(6000);
    expect(newHeight - oldHeight).toBe(3000);
    // 锚点补偿：原内容在视口内保持原位（不是被跟随到底）
    expect(viewport.scrollTop).toBe(oldTop + (newHeight - oldHeight));
    expect(viewport.scrollTop).not.toBe(newHeight);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();
  });

  it('切回会话时恢复已加载的历史范围与阅读位置（不再退回尾部一页）', async () => {
    const many = longHistory(90);
    const { rerender } = renderTimeline(many, { sessionId: 'page-restore-a' });
    let viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockScrollByBlocks(viewport, { clientHeight: 500, perBlock: 100 });

    // 会话 A：展开到完整历史并停在中段 5000 处
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(90);
    scroll.top = 5000;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 切到 B（无保存位置）再切回 A
    rerender(timelineUi(longHistory(5), { sessionId: 'page-restore-b' }));
    viewport = screen.getByTestId('timeline-viewport');
    rerender(timelineUi(many, { sessionId: 'page-restore-a' }));
    viewport = screen.getByTestId('timeline-viewport');

    // 已加载范围与位置一并恢复：仍是完整 90 条、停在 5000，不退回尾部一页
    await waitFor(() => {
      expect(screen.getAllByTestId('timeline-block')).toHaveLength(90);
      expect(viewport.scrollTop).toBe(5000);
    });
    expect(screen.queryByTestId('timeline-load-earlier')).toBeNull();
  });

  it('切回时会话历史收缩导致保存位置超出已加载范围：逐页展开更早消息后恢复', async () => {
    const full = longHistory(100);
    const { rerender } = renderTimeline(full, { sessionId: 'page-expand-a' });
    let viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockScrollByBlocks(viewport, { clientHeight: 500, perBlock: 100 });

    // 会话 A：只展开一页（from=40，60 块），停在 4000 处
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(60);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '40');
    scroll.top = 4000;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 切走再切回；切回时该会话历史已收缩到 50 条：from=40 只剩 10 块（maxTop 500），
    // 保存位置 4000 不可达，应逐页展开 40→10→0 到全部 50 条后恢复位置。
    rerender(timelineUi(longHistory(5), { sessionId: 'page-expand-b' }));
    rerender(timelineUi(longHistory(50), { sessionId: 'page-expand-a' }));
    viewport = screen.getByTestId('timeline-viewport');

    await waitFor(() => {
      expect(screen.getAllByTestId('timeline-block')).toHaveLength(50);
      expect(viewport.scrollTop).toBe(4000);
    });
    expect(screen.queryByTestId('timeline-load-earlier')).toBeNull();
  });

  it('切到无保存状态的会话仍回到尾部一页；切回原会话恢复已加载的范围', () => {
    const history = longHistory(70);
    const { rerender } = renderTimeline(history, { sessionId: 'page-sess-a' });
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(60);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '10');

    rerender(timelineUi(longHistory(70), { sessionId: 'page-sess-b' }));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(30);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '40');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 40 条）',
    );

    rerender(timelineUi(longHistory(70), { sessionId: 'page-sess-a' }));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(60);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '10');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 10 条）',
    );
  });

  it('历史收缩时夹紧已加载页；之后再追加新块仍从夹紧处渲染，不跳回只剩最后一块', () => {
    const { rerender } = renderTimeline(longHistory(100), { sessionId: 'page-shrink' });
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '70');

    // 展开两页：50..99（60 块）→ 10..99（90 块）
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(90);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '10');

    // 回滚/截断到 5 块：from=10 超出末尾，夹到 4，只渲染最后一块
    rerender(timelineUi(longHistory(5), { sessionId: 'page-shrink' }));
    let blocks = screen.getAllByTestId('timeline-block');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toHaveAttribute('data-block-index', '4');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 4 条）',
    );

    // 再追加到 9 块：从夹紧后的 4 继续渲染 4..8，而不是按旧 from=10 夹成只剩 8
    rerender(timelineUi(longHistory(9), { sessionId: 'page-shrink' }));
    blocks = screen.getAllByTestId('timeline-block');
    expect(blocks).toHaveLength(5);
    expect(blocks[0]).toHaveAttribute('data-block-index', '4');
    expect(blocks[4]).toHaveAttribute('data-block-index', '8');
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 4 条）',
    );
  });

  it('展开完整历史并滚到顶部后切换会话，切回仍恢复完整历史、顶部位置与第 1 回合', async () => {
    const full = longHistory(48);
    const { rerender } = renderTimeline(full, { sessionId: 'scroll-full-a' });
    let viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockScrollByBlocks(viewport, { clientHeight: 500, perBlock: 100 });

    // 初始尾部一页（18..47）；展开到完整 48 条后滚到最顶部（回合 0 / block 0）
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(30);
    fireEvent.click(screen.getByTestId('timeline-load-earlier'));
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(48);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '0');
    scroll.top = 0;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    // 切到短会话再切回：同一个 scrollTop=0 在尾部一页意味着第 10 回合，必须按已加载范围回到 block 0
    rerender(timelineUi(longHistory(4), { sessionId: 'scroll-full-b' }));
    rerender(timelineUi(full, { sessionId: 'scroll-full-a' }));
    viewport = screen.getByTestId('timeline-viewport');

    await waitFor(() => {
      expect(screen.getAllByTestId('timeline-block')).toHaveLength(48);
      expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '0');
      expect(viewport.scrollTop).toBe(0);
    });
    const dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots).toHaveLength(24);
    expect(dots[0]).toHaveAttribute('data-active', 'true');
    expect(dots[1]).toHaveAttribute('data-active', 'false');
  });

  it('尾部一页中段阅读（from=18、top≈360）切走再切回：仍保持尾部一页并恢复位置', async () => {
    const history = longHistory(48);
    const { rerender } = renderTimeline(history, { sessionId: 'scroll-tail-a' });
    let viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockScrollByBlocks(viewport, { clientHeight: 500, perBlock: 100 });

    expect(screen.getAllByTestId('timeline-block')).toHaveLength(30);
    expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '18');
    scroll.top = 360;
    fireEvent.scroll(viewport);
    expect(screen.getByTestId('scroll-to-bottom')).toBeInTheDocument();

    rerender(timelineUi(longHistory(4), { sessionId: 'scroll-tail-b' }));
    rerender(timelineUi(history, { sessionId: 'scroll-tail-a' }));
    viewport = screen.getByTestId('timeline-viewport');

    await waitFor(() => {
      expect(screen.getAllByTestId('timeline-block')).toHaveLength(30);
      expect(screen.getAllByTestId('timeline-block')[0]).toHaveAttribute('data-block-index', '18');
      expect(screen.getAllByTestId('timeline-block')[29]).toHaveAttribute('data-block-index', '47');
      expect(viewport.scrollTop).toBe(360);
    });
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 18 条）',
    );
  });
});

describe('Timeline 回合大纲', () => {
  it('0/1 回合隐藏；>=2 回合显示圆点，纯图片回合回退 [图片]，无 record 用户块不计入', () => {
    const { rerender } = renderTimeline([
      b({ id: 'u1', kind: 'user', text: '问题一', record: 0 }),
      b({ id: 'a1', kind: 'assistant', text: '回答' }),
    ]);
    expect(screen.queryByTestId('turn-outline')).toBeNull();
    expect(screen.queryAllByTestId('turn-outline-dot')).toHaveLength(0);

    rerender(
      timelineUi([
        b({ id: 'u1', kind: 'user', text: '问题一', record: 0 }),
        b({ id: 'a1', kind: 'assistant', text: '回答' }),
        b({
          id: 'u2',
          kind: 'user',
          text: '',
          images: [{ media_type: 'image/png', data: 'aGk=' }],
          record: 1,
        }),
        b({ id: 'sys', kind: 'user', text: '系统注入', record: undefined }),
        b({ id: 'a2', kind: 'assistant', text: '回答二' }),
      ]),
    );

    const outline = screen.getByTestId('turn-outline');
    expect(outline).toHaveAttribute('aria-label', '回合大纲');
    const dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots).toHaveLength(2);
    expect(dots[0]).toHaveAttribute('data-turn-index', '0');
    expect(dots[0]).toHaveAttribute('aria-label', '跳到第 1 回合：问题一');
    expect(dots[0]).toHaveAttribute('title', '跳到第 1 回合：问题一');
    expect(dots[0]).toHaveAttribute('data-active', 'true');
    expect(dots[1]).toHaveAttribute('data-turn-index', '1');
    expect(dots[1]).toHaveAttribute('aria-label', '跳到第 2 回合：[图片]');
    expect(dots[1]).toHaveAttribute('data-active', 'false');
  });

  it('点击被分页折叠的更早回合：先展开更早页，再滚动到目标并标记 active', async () => {
    // 65 块：回合 0 在第 20 块（尾部页从 35 开始，初始不可见）；回合 1/2 在 40/60 块可见。
    const blocks: Block[] = [];
    for (let i = 0; i < 65; i += 1) {
      if (i === 20) blocks.push(b({ id: `u${i}`, kind: 'user', text: '早先的问题', record: 1 }));
      else if (i === 40) blocks.push(b({ id: `u${i}`, kind: 'user', text: '中间的问题', record: 2 }));
      else if (i === 60) blocks.push(b({ id: `u${i}`, kind: 'user', text: '最后的问题', record: 3 }));
      else blocks.push(b({ id: `a${i}`, kind: 'assistant', text: `回复 ${i}` }));
    }
    renderTimeline(blocks);
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockViewportMetrics(viewport, {
      scrollHeight: 7000,
      clientHeight: 500,
      scrollTop: 0,
    });
    setBlockOffset(40, 4000);
    setBlockOffset(60, 6000);

    let dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots).toHaveLength(3);
    // 先点可见的回合 1，确认 active 会跟随跳转切换
    fireEvent.click(dots[1]!);
    await flushFrame();
    dots = screen.getAllByTestId('turn-outline-dot');
    expect(viewport.scrollTop).toBe(4000 - 80);
    expect(scroll.top).toBe(4000 - 80);
    expect(dots[1]).toHaveAttribute('data-active', 'true');

    // 再点被折叠的回合 0：展开到 index 5 所在页（35 → 5），挂载后滚动到 2000 - 80
    fireEvent.click(dots[0]!);
    expect(screen.getAllByTestId('timeline-block')).toHaveLength(60);
    expect(screen.getByTestId('timeline-load-earlier')).toHaveTextContent(
      '加载更早的消息（还有 5 条）',
    );
    setBlockOffset(20, 2000);
    await flushFrame();
    dots = screen.getAllByTestId('turn-outline-dot');
    expect(viewport.scrollTop).toBe(2000 - 80);
    expect(scroll.top).toBe(2000 - 80);
    expect(dots[0]).toHaveAttribute('data-active', 'true');
    expect(dots[1]).toHaveAttribute('data-active', 'false');
    expect(dots[2]).toHaveAttribute('data-active', 'false');
  });

  it('滚动时（rAF 节流）按块偏移更新 active 回合', async () => {
    renderTimeline([
      b({ id: 'u0', kind: 'user', text: '第一回合', record: 0 }),
      b({ id: 'a0', kind: 'assistant', text: '回复' }),
      b({ id: 'u1', kind: 'user', text: '第二回合', record: 1 }),
      b({ id: 'a1', kind: 'assistant', text: '回复' }),
      b({ id: 'u2', kind: 'user', text: '第三回合', record: 2 }),
    ]);
    const viewport = screen.getByTestId('timeline-viewport');
    const scroll = mockViewportMetrics(viewport, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 0,
    });
    setBlockOffset(0, 0);
    setBlockOffset(2, 600);
    setBlockOffset(4, 1200);

    let dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[0]).toHaveAttribute('data-active', 'true');

    scroll.top = 580;
    fireEvent.scroll(viewport);
    await flushFrame();
    dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[1]).toHaveAttribute('data-active', 'true');
    expect(dots[0]).toHaveAttribute('data-active', 'false');

    scroll.top = 1100;
    fireEvent.scroll(viewport);
    await flushFrame();
    dots = screen.getAllByTestId('turn-outline-dot');
    expect(dots[2]).toHaveAttribute('data-active', 'true');
    expect(dots[1]).toHaveAttribute('data-active', 'false');
  });
});

describe('Timeline 会话分叉', () => {
  it('普通消息不显示分叉分隔线；未提供 onFork 时不渲染分叉入口', () => {
    renderTimeline([
      b({ id: 'u0', kind: 'user', text: '第一问', record: 0 }),
      b({ id: 'a0', kind: 'assistant', text: '第一答' }),
    ]);
    expect(screen.queryByTestId('fork-divider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('user-action-fork')).not.toBeInTheDocument();
  });

  it('fork 命中 record 时在用户块上方显示分隔线；未命中或 null 时不显示', () => {
    const blocks = [
      b({ id: 'u0', kind: 'user', text: '第一问', record: 0 }),
      b({ id: 'a0', kind: 'assistant', text: '第一答' }),
      b({ id: 'u1', kind: 'user', text: '第二问', record: 1 }),
      b({ id: 'a1', kind: 'assistant', text: '第二答' }),
    ];
    const { rerender } = renderTimeline(blocks, {
      fork: { sourceSessionId: 's0', sourceTitle: '旧会话', forkRecord: 1, forkedAt: 1 },
    });
    const dividers = screen.getAllByTestId('fork-divider');
    expect(dividers).toHaveLength(1);
    expect(dividers[0]).toHaveTextContent('分叉自「旧会话」· 从此处继续');
    // 分隔线位于命中用户块正上方（同一 .mew-fork-row 内、DOM 顺序在前）
    const firstBlock = screen
      .getAllByTestId('timeline-block')
      .find((el) => el.getAttribute('data-block-id') === 'u1')!;
    const wrapper = firstBlock.parentElement!;
    expect(wrapper).toHaveClass('mew-fork-row');
    expect(Array.from(wrapper.children)).toEqual([dividers[0], firstBlock]);
    expect(
      dividers[0]!.compareDocumentPosition(firstBlock) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // 未命中 record：不渲染分隔线
    rerender(
      <MantineProvider>
        <Timeline
          blocks={blocks}
          fork={{ sourceSessionId: 's0', sourceTitle: '旧会话', forkRecord: 99, forkedAt: 1 }}
        />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('fork-divider')).not.toBeInTheDocument();

    // fork 为 null：不渲染分隔线
    rerender(
      <MantineProvider>
        <Timeline blocks={blocks} fork={null} />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('fork-divider')).not.toBeInTheDocument();
  });

  it('sourceTitle 为空时兜底为「分叉自另一会话」', () => {
    renderTimeline([b({ id: 'u0', kind: 'user', text: '问题', record: 3 })], {
      fork: { sourceSessionId: 's0', sourceTitle: '   ', forkRecord: 3, forkedAt: 1 },
    });
    const divider = screen.getByTestId('fork-divider');
    expect(divider).toHaveTextContent('分叉自另一会话');
    expect(divider).toHaveAttribute('role', 'separator');
  });

  it('点击分叉入口调用 onFork(record)；canEdit=false / 只读 / 执行中隐藏', () => {
    const onFork = vi.fn();
    const blocks = [
      b({ id: 'u0', kind: 'user', text: '问题', record: 2 }),
      b({ id: 'a0', kind: 'assistant', text: '回答' }),
    ];
    const { rerender } = renderTimeline(blocks, { onFork });
    const button = screen.getByTestId('user-action-fork');
    expect(button).toHaveAttribute('title', '从此消息分叉出新会话');
    expect(button).toHaveTextContent('分叉');
    expect(button).toHaveClass('mew-msg-action');
    fireEvent.click(button);
    expect(onFork).toHaveBeenCalledTimes(1);
    expect(onFork).toHaveBeenCalledWith(2);

    // 父级显式禁用编辑：不渲染分叉入口
    rerender(
      <MantineProvider>
        <Timeline blocks={blocks} onFork={onFork} canEdit={false} />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('user-action-fork')).not.toBeInTheDocument();

    // 观察窗只读：不渲染分叉入口
    rerender(
      <MantineProvider>
        <Timeline blocks={blocks} onFork={onFork} readOnly />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('user-action-fork')).not.toBeInTheDocument();

    // 本轮执行中：不渲染分叉入口
    rerender(
      <MantineProvider>
        <Timeline blocks={blocks} onFork={onFork} streaming />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('user-action-fork')).not.toBeInTheDocument();
  });

  it('没有 record 的用户消息不显示分叉入口', () => {
    const onFork = vi.fn();
    renderTimeline([b({ id: 'u0', kind: 'user', text: '无 record' })], { onFork });
    expect(screen.queryByTestId('user-action-fork')).not.toBeInTheDocument();
  });

describe('Timeline 连续工具自动折叠行', () => {
  const tool = (id: string, extra: Record<string, unknown> = {}) =>
    b({
      id,
      kind: 'tool',
      toolId: `t-${id}`,
      toolName: 'Read',
      args: {},
      output: 'ok',
      isError: false,
      elapsed: 1,
      ...extra,
    } as Partial<Block> & Pick<Block, 'kind'>);

  it('4 个连续完成工具折叠成一行，点开显示全部工具卡、再点收起', () => {
    const blocks = [tool('a'), tool('b'), tool('c'), tool('d')];
    const { container } = renderTimeline(blocks);
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(0);
    const group = screen.getByTestId('tool-group');
    expect(group).toHaveAttribute('data-expanded', 'false');
    expect(group).toHaveAttribute('data-failed', 'false');
    const toggle = screen.getByTestId('tool-group-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveTextContent('已执行 4 个工具');
    expect(toggle).toHaveTextContent('Read');
    expect(toggle).toHaveTextContent('用时 4.0s');

    fireEvent.click(toggle);
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(4);
    expect(screen.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getByTestId('tool-group-toggle'));
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(0);
  });

  it('不足 4 个连续完成工具仍逐条显示', () => {
    const { container } = renderTimeline([tool('a'), tool('b'), tool('c')]);
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(3);
    expect(screen.queryByTestId('tool-group')).not.toBeInTheDocument();
  });

  it('组内失败标为部分失败；运行中的工具留在组外显示', () => {
    const blocks = [
      tool('a'),
      tool('b', { isError: true, output: 'Exit code 2' }),
      tool('c'),
      tool('d'),
      tool('e', { output: undefined }),
    ];
    const { container } = renderTimeline(blocks);
    expect(screen.getByTestId('tool-group')).toHaveAttribute('data-failed', 'true');
    expect(screen.getByTestId('tool-group-toggle')).toHaveTextContent('部分失败');
    // 运行中的 e 单独成卡；组内 4 个折叠。
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('tool-group-toggle'));
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(5);
  });
});


  it('外部跳转命中折叠组里的工具（右侧步骤/搜索）时自动展开并显示工具卡', async () => {
    const tool = (id: string) =>
      b({ id, kind: 'tool', toolId: 't-' + id, toolName: 'Read', args: {}, output: 'ok', isError: false, elapsed: 1 });
    const blocks = [
      b({ id: 'u0', kind: 'user', text: '检查项目', record: 0 }),
      tool('a'),
      tool('b'),
      tool('c'),
      tool('d'),
      b({ id: 'a0', kind: 'assistant', text: '完成' }),
    ];
    const { container } = renderTimeline(blocks);
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(0);
    fireEvent(window, new CustomEvent(TIMELINE_JUMP_EVENT, { detail: { blockId: 'c' } }));
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(container.querySelectorAll('[data-testid="tool-card"]')).toHaveLength(4);
    expect(screen.getByTestId('tool-group-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

});
