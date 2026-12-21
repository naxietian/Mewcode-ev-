import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Composer } from './Composer';

const wrap = (ui: React.ReactElement) => render(<MantineProvider>{ui}</MantineProvider>);

/** 模拟文件搜索结果：故意给超过 8 条，验证浮层最多展示 8 条。 */
const FILES = [
  'frontend/src/App.tsx',
  'frontend/src/components/Composer.tsx',
  'frontend/src/components/Composer.test.tsx',
  'frontend/src/styles/global.css',
  'frontend/src/styles/mention.css',
  'frontend/src/lib/api.ts',
  'frontend/package.json',
  'README.md',
  'docs/guide.md',
  'extra/ignored.ts',
];

function getInput(): HTMLTextAreaElement {
  return screen.getByTestId('composer-input') as HTMLTextAreaElement;
}

/** 模拟用户输入并把光标放到指定位置（默认文本末尾）；select 事件让组件同步光标。 */
function typeText(value: string, caret = value.length): HTMLTextAreaElement {
  const input = getInput();
  act(() => {
    input.focus();
  });
  fireEvent.change(input, { target: { value } });
  input.setSelectionRange(caret, caret);
  fireEvent.select(input);
  return input;
}

async function advance(ms = 150) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** 当前 aria-selected="true" 的条目文本（即完整路径）。 */
function selectedPath(): string | null {
  const selected = screen
    .getAllByRole('option')
    .find((option) => option.getAttribute('aria-selected') === 'true');
  return selected?.textContent ?? null;
}

describe('Composer（输入区）', () => {
  it('Enter 发送并清空，Shift+Enter 不发送', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} />);
    const input = screen.getByPlaceholderText('给 mewcode 说点什么…') as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '你好' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('你好');
    expect(input.value).toBe('');
  });

  it('空文本时发送按钮禁用', () => {
    wrap(<Composer onSend={() => undefined} />);
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  });

  it('发送被拒（忙/失败）时草稿回到输入框，不吞消息', async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    wrap(<Composer onSend={onSend} />);
    const input = screen.getByPlaceholderText('给 mewcode 说点什么…') as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '别丢了我' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('别丢了我');
    await screen.findByDisplayValue('别丢了我');
  });

  it('未连接时仍可输入，但发送被禁用', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} disabled />);
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '你好' } });
    expect(input).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('流式时显示停止按钮并回调', () => {
    const onStop = vi.fn();
    wrap(<Composer onSend={() => undefined} streaming onStop={onStop} />);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('输入命令前缀时显示命令提示并按前缀过滤', () => {
    wrap(
      <Composer
        onSend={() => undefined}
        commands={[
          { name: '/help', description: '帮助' },
          { name: '/clear', description: '清屏' },
        ]}
      />,
    );
    const input = screen.getByPlaceholderText('给 mewcode 说点什么…');
    fireEvent.change(input, { target: { value: '/he' } });
    expect(screen.getByText('/help')).toBeInTheDocument();
    expect(screen.queryByText('/clear')).not.toBeInTheDocument();
  });
});

describe('Composer @ 文件补全', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('未传 searchFiles 时不启用 @ 补全，旧行为不变', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} />);
    const input = typeText('@App');

    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(screen.queryByRole('listbox', { name: '文件补全' })).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('@App');
  });

  it('disabled 时即使传入 searchFiles 也不触发 @ 补全', async () => {
    const searchFiles = vi.fn(async (_query: string) => ['src/a.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} disabled />);
    typeText('@a');

    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(searchFiles).not.toHaveBeenCalled();
  });

  it('空 query：输入 @ 立即打开浮层，防抖后查询空串，最多展示 8 条且文本含完整路径', async () => {
    const searchFiles = vi.fn(async (_query: string) => FILES);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('看看 @');

    const menu = screen.getByTestId('mention-menu');
    expect(menu).toHaveAttribute('role', 'listbox');
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
    expect(searchFiles).not.toHaveBeenCalled();

    await advance(149);
    expect(searchFiles).not.toHaveBeenCalled();
    await advance(1);
    expect(searchFiles).toHaveBeenCalledWith('');

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(8);
    expect(screen.getByText('frontend/src/App.tsx')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    expect(screen.queryByText('docs/guide.md')).not.toBeInTheDocument();
    expect(screen.queryByText('extra/ignored.ts')).not.toBeInTheDocument();
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByText('搜索中…')).not.toBeInTheDocument();
  });

  it('有 query：防抖后按 query 查询；连续输入只请求最后一次', async () => {
    const searchFiles = vi.fn(async (q: string) =>
      q === 'com' ? ['frontend/src/components/Composer.tsx'] : ['should-not-show.ts'],
    );
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('修一下 @co');
    await advance(100);
    expect(searchFiles).not.toHaveBeenCalled();

    typeText('修一下 @com');
    await advance(149);
    expect(searchFiles).not.toHaveBeenCalled();
    await advance(1);
    expect(searchFiles).toHaveBeenCalledTimes(1);
    expect(searchFiles).toHaveBeenCalledWith('com');
    expect(screen.getByText('frontend/src/components/Composer.tsx')).toBeInTheDocument();
    expect(screen.queryByText('should-not-show.ts')).not.toBeInTheDocument();
  });

  it('邮箱等非边界 @ 不触发；空白之后的 @ 触发', async () => {
    const searchFiles = vi.fn(async (_query: string) => ['src/a.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);

    typeText('mail me@example.com');
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(searchFiles).not.toHaveBeenCalled();

    typeText('mail me@example.com @app');
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('app');
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
  });

  it('ArrowDown/ArrowUp 循环选择，Enter 采用：替换 @query、保留光标后文本、光标定位、保持聚焦与撑高，且不发送', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts', 'src/b.ts', 'src/c.ts']);
    wrap(<Composer onSend={onSend} searchFiles={searchFiles} />);
    // 光标位于 'co' 之后（文本中间），'谢谢' 在光标之后，验证保留光标后文本
    const input = typeText('看看 @co谢谢', 6);
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('co');
    expect(screen.getAllByRole('option')).toHaveLength(3);

    expect(selectedPath()).toBe('src/a.ts');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('src/b.ts');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('src/c.ts');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('src/a.ts'); // 末尾回到开头
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(selectedPath()).toBe('src/c.ts'); // 开头回到末尾
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(selectedPath()).toBe('src/b.ts');

    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 96 });
    const enter = createEvent.keyDown(input, { key: 'Enter' });
    fireEvent(input, enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe('看看 @src/b.ts 谢谢');
    expect(input.selectionStart).toBe(13);
    expect(input.selectionEnd).toBe(13);
    expect(input).toHaveFocus();
    expect(input.style.height).toBe('96px');
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();

    // 浮层关闭后 Enter 恢复发送
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('看看 @src/b.ts 谢谢');
  });

  it('Tab 采用当前选中项并阻止焦点移出', async () => {
    const searchFiles = vi.fn(async () => ['a.ts', 'b.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    const input = typeText('@a');
    await advance(150);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedPath()).toBe('b.ts');

    const tab = createEvent.keyDown(input, { key: 'Tab' });
    fireEvent(input, tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(input.value).toBe('@b.ts ');
    expect(input.selectionStart).toBe(6);
    expect(input).toHaveFocus();
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
  });

  it('Esc 关闭浮层、保留文本且不关闭其他（不冒泡）；关闭后 Enter 正常发送', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts']);
    const onParentKeyDown = vi.fn();
    render(
      <MantineProvider>
        <div onKeyDown={onParentKeyDown}>
          <Composer onSend={onSend} searchFiles={searchFiles} />
        </div>
      </MantineProvider>,
    );
    const input = typeText('hi @a');
    await advance(150);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(input.value).toBe('hi @a');
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('hi @a');
  });

  it('鼠标点击条目采用；mousedown 阻止默认以避免输入框失焦', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts', 'src/b.ts']);
    wrap(<Composer onSend={onSend} searchFiles={searchFiles} />);
    const input = typeText('@x');
    await advance(150);

    const option = screen.getByText('src/b.ts').closest('[role="option"]') as HTMLElement;
    const down = createEvent.mouseDown(option);
    fireEvent(option, down);
    expect(down.defaultPrevented).toBe(true);

    fireEvent.click(option);
    expect(input.value).toBe('@src/b.ts ');
    expect(input.selectionStart).toBe(10);
    expect(input).toHaveFocus();
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('显示加载态与空结果态，空结果时没有可选项', async () => {
    let finish: (files: string[]) => void = () => undefined;
    const searchFiles = vi.fn(
      (_query: string) =>
        new Promise<string[]>((resolve) => {
          finish = resolve;
        }),
    );
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('@zzz');

    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);

    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('zzz');
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);

    await act(async () => {
      finish([]);
      await Promise.resolve();
    });
    expect(screen.queryByText('搜索中…')).not.toBeInTheDocument();
    expect(screen.getByText('没有匹配的文件')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('searchFiles 失败时显示失败状态且不产生选项', async () => {
    const searchFiles = vi.fn(async (_query: string): Promise<string[]> => {
      throw new Error('boom');
    });
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('@x');
    await advance(150);

    expect(screen.getByText('文件搜索失败，可按 Esc 关闭')).toBeInTheDocument();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('过期响应不覆盖新查询结果', async () => {
    const requests: Array<{ query: string; resolve: (files: string[]) => void }> = [];
    const searchFiles = vi.fn(
      (query: string) =>
        new Promise<string[]>((resolve) => {
          requests.push({ query, resolve });
        }),
    );
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    typeText('@a');
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('a');
    expect(requests).toHaveLength(1);

    typeText('@ab');
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('ab');
    expect(requests).toHaveLength(2);

    // 新查询先生效
    await act(async () => {
      requests[1]!.resolve(['new/ab.ts']);
      await Promise.resolve();
    });
    expect(screen.getByText('new/ab.ts')).toBeInTheDocument();

    // 旧查询迟到：不得覆盖新结果
    await act(async () => {
      requests[0]!.resolve(['old/a.ts']);
      await Promise.resolve();
    });
    expect(screen.getByText('new/ab.ts')).toBeInTheDocument();
    expect(screen.queryByText('old/a.ts')).not.toBeInTheDocument();
  });

  it('点击外部或失焦关闭浮层；再次输入会重新打开', async () => {
    const searchFiles = vi.fn(async () => ['src/a.ts']);
    wrap(<Composer onSend={() => undefined} searchFiles={searchFiles} />);
    const input = typeText('@a');
    await advance(150);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();

    typeText('@ab');
    await advance(150);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();

    fireEvent.blur(input);
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
  });

  it('IME composition 期间不触发、不拦截按键；组合结束后恢复补全', async () => {
    const onSend = vi.fn();
    const searchFiles = vi.fn(async () => ['src/a.ts']);
    wrap(<Composer onSend={onSend} searchFiles={searchFiles} />);
    const input = getInput();
    act(() => {
      input.focus();
    });

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '@a' } });
    input.setSelectionRange(2, 2);
    fireEvent.select(input);
    expect(screen.queryByTestId('mention-menu')).not.toBeInTheDocument();
    await advance(200);
    expect(searchFiles).not.toHaveBeenCalled();

    // 组合期间 Enter：不采用、不发送
    const enter = createEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent(input, enter);
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe('@a');

    // 组合结束：重新识别并触发补全
    fireEvent.compositionEnd(input);
    expect(screen.getByTestId('mention-menu')).toBeInTheDocument();
    await advance(150);
    expect(searchFiles).toHaveBeenCalledWith('a');
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
  });

  it('IME 组合期间按 Enter 不发送（保留原有行为）', () => {
    const onSend = vi.fn();
    wrap(<Composer onSend={onSend} />);
    const input = typeText('你好');

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('你好');
  });
});
