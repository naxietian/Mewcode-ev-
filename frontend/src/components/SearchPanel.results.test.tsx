/**
 * SearchPanel 视觉重构后的结果区行为（不改动既有 SearchPanel.test.tsx）：
 * 浮层显隐、加载/空/错误态、会话标题 + 时间 + 短 id + 角色 + <mark> 高亮、清空/Esc。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { SearchPanel, formatSearchTime, type SearchFn } from './SearchPanel';
import type { SearchHit } from '../types/protocol';

const hitA: SearchHit = {
  sessionId: 's1-abcdefgh',
  title: '会话一',
  mtime: new Date(2026, 2, 10, 9, 5).getTime(),
  matches: [
    { role: 'user', snippet: '请把改动回滚掉', record: 3 },
    { role: 'assistant', snippet: '已回滚，改动保留', record: 4 },
  ],
};

const hitB: SearchHit = {
  sessionId: 's2-xyz',
  title: '昨天的会话',
  mtime: new Date(2026, 2, 9, 20, 0).getTime(),
  matches: [{ role: 'assistant', snippet: '昨天回滚过', record: 9 }],
};

const hitOldYear: SearchHit = {
  sessionId: 's3-old',
  title: '跨年会话',
  mtime: new Date(2025, 11, 31, 10, 0).getTime(),
  matches: [{ role: 'user', snippet: '跨年记录', record: 1 }],
};

const hitSameYear: SearchHit = {
  sessionId: 's4-same',
  title: '一月会话',
  mtime: new Date(2026, 0, 2, 8, 0).getTime(),
  matches: [{ role: 'user', snippet: '一月记录', record: 2 }],
};

function typeQuery(value: string) {
  fireEvent.change(screen.getByPlaceholderText('搜索历史消息'), { target: { value } });
}

async function advance(ms = 300) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderPanel(search: SearchFn) {
  const onOpen = vi.fn();
  render(<SearchPanel onOpen={onOpen} search={search} />);
  return { onOpen, search };
}

describe('SearchPanel 结果浮层（M6-A）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 10, 15, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('没有输入时不渲染结果区；输入后立即显示浮层与「搜索中…」，结果返回后落屏', async () => {
    let finish: (hits: SearchHit[]) => void = () => undefined;
    const search = vi.fn<SearchFn>(
      () =>
        new Promise<SearchHit[]>((resolve) => {
          finish = resolve;
        }),
    );
    renderPanel(search);

    // 初始无输入：不渲染结果浮层
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();
    expect(screen.queryByText('搜索中…')).not.toBeInTheDocument();

    // 纯空白也算没有输入
    typeQuery('   ');
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();

    typeQuery('回滚');
    // 防抖窗口内尚未发请求，但已经进入搜索中态
    expect(search).not.toHaveBeenCalled();
    expect(screen.getByTestId('search-results')).toBeInTheDocument();
    expect(screen.getByText('搜索中…')).toBeInTheDocument();

    await advance();
    expect(search).toHaveBeenCalledWith('回滚');
    expect(screen.getByText('搜索中…')).toBeInTheDocument();

    await act(async () => {
      finish([hitA]);
      await Promise.resolve();
    });
    expect(screen.getByText('会话一')).toBeInTheDocument();
    expect(screen.queryByText('搜索中…')).not.toBeInTheDocument();
  });

  it('展示会话标题、短 id、本地时间、角色标签与 <mark> 高亮；整行可点并回调对应 match', async () => {
    const hits = [hitA, hitB, hitOldYear, hitSameYear];
    const { onOpen, search } = renderPanel(vi.fn(async () => hits));

    typeQuery('回滚');
    await advance();
    expect(search).toHaveBeenCalledTimes(1);

    // 每个命中会话的标题与短 id
    expect(screen.getByText('会话一')).toBeInTheDocument();
    expect(screen.getByText('s1-abcde')).toBeInTheDocument();
    expect(screen.getByText('s2-xyz')).toBeInTheDocument();
    expect(screen.getByText('s3-old')).toBeInTheDocument();
    expect(screen.getByText('s4-same')).toBeInTheDocument();

    // 时间：今天 HH:mm / 昨天 HH:mm / 今年 M月D日 / 跨年 YYYY/M/D
    expect(screen.getByText('09:05')).toBeInTheDocument();
    expect(screen.getByText('昨天 20:00')).toBeInTheDocument();
    expect(screen.getByText('2025/12/31')).toBeInTheDocument();
    expect(screen.getByText('1月2日')).toBeInTheDocument();

    // 命中词是 <mark>（3 处：hitA 两条 + hitB 一条）
    const marks = screen.getAllByText('回滚');
    expect(marks).toHaveLength(3);
    for (const mark of marks) expect(mark.tagName).toBe('MARK');

    // 角色标签
    const firstHit = screen.getAllByTestId('search-hit')[0];
    expect(within(firstHit).getByText('你')).toBeInTheDocument();
    expect(within(firstHit).getByText('助手')).toBeInTheDocument();

    const matches = screen.getAllByTestId('search-match');
    expect(matches).toHaveLength(5);

    // 点击第二条命中里的 <mark>：冒泡到整行按钮 → onOpen(hitA, matches[1])
    fireEvent.click(marks[1]);
    expect(onOpen).toHaveBeenCalledWith(hitA, hitA.matches[1]);

    // 点击整行按钮本身同样生效
    fireEvent.click(matches[0]);
    expect(onOpen).toHaveBeenCalledWith(hitA, hitA.matches[0]);
  });

  it('已有结果时输入新词：旧结果保留并显示「搜索中…」，新结果返回后替换', async () => {
    const search = vi
      .fn<SearchFn>()
      .mockResolvedValueOnce([hitA])
      .mockImplementationOnce(() => new Promise<SearchHit[]>(() => undefined));
    renderPanel(search);

    typeQuery('回滚');
    await advance();
    expect(screen.getByText('会话一')).toBeInTheDocument();

    typeQuery('回滚2');
    // 新请求还在防抖/等待：旧结果仍可见，同时有加载提示
    expect(screen.getByText('会话一')).toBeInTheDocument();
    expect(screen.getByText('搜索中…')).toBeInTheDocument();

    await advance();
    expect(search).toHaveBeenCalledTimes(2);
    expect(screen.getByText('会话一')).toBeInTheDocument();
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
  });

  it('清空按钮清空输入；Esc 先收起浮层保留关键词，再按 Esc 清空并失焦', async () => {
    const { search } = renderPanel(vi.fn(async () => [hitA]));

    typeQuery('回滚');
    await advance();
    expect(screen.getByTestId('search-results')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    const input = screen.getByPlaceholderText('搜索历史消息') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();
    expect(screen.queryByText('会话一')).not.toBeInTheDocument();
    await advance(1000);
    expect(search).toHaveBeenCalledTimes(1);

    // 再次输入后按 Esc 清空
    typeQuery('回滚');
    await advance();
    expect(screen.getByTestId('search-results')).toBeInTheDocument();
    input.focus();
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Escape' });
    // 第一次 Esc：只收起浮层，保留关键词与焦点
    expect(input.value).toBe('回滚');
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
    // 第二次 Esc：结果已收起，清空关键词并失焦
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();
    expect(input).not.toHaveFocus();
    await advance(1000);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('点击面板外收起浮层但保留关键词；重新聚焦或继续输入会重新打开', async () => {
    renderPanel(vi.fn(async () => [hitA]));
    typeQuery('回滚');
    await advance();
    expect(screen.getByTestId('search-results')).toBeInTheDocument();

    // 面板内部点击（例如命中标题）不收起
    fireEvent.mouseDown(screen.getByText('会话一'));
    expect(screen.getByTestId('search-results')).toBeInTheDocument();

    // 点击面板外：浮层收起，关键词保留
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();
    const input = screen.getByPlaceholderText('搜索历史消息') as HTMLInputElement;
    expect(input.value).toBe('回滚');

    // 重新聚焦会重新打开已有结果
    act(() => {
      input.focus();
    });
    expect(screen.getByTestId('search-results')).toBeInTheDocument();
    expect(screen.getByText('会话一')).toBeInTheDocument();

    // 再次点外部收起后，继续输入也会重新打开（进入搜索中态）
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('search-results')).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '回滚2' } });
    expect(screen.getByTestId('search-results')).toBeInTheDocument();
    expect(screen.getByText('搜索中…')).toBeInTheDocument();
  });

  it('结果区使用 combobox/listbox/option 语义，活动项带 aria-selected', async () => {
    renderPanel(vi.fn(async () => [hitA, hitB]));
    typeQuery('回滚');
    await advance();
    const input = screen.getByPlaceholderText('搜索历史消息');
    expect(input).toHaveAttribute('role', 'combobox');
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('listbox', { name: '搜索命中消息' })).toBeInTheDocument();
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]).toHaveAttribute('aria-selected', 'false');
  });

  it('失败时保留「搜索失败：」前缀与旧结果，旧结果仍可点击', async () => {
    const search = vi
      .fn<SearchFn>()
      .mockResolvedValueOnce([hitA])
      .mockRejectedValueOnce(new Error('boom'));
    const { onOpen } = renderPanel(search);

    typeQuery('回滚');
    await advance();
    expect(screen.getByText('会话一')).toBeInTheDocument();

    typeQuery('回滚2');
    await advance();
    const error = screen.getByTestId('search-error');
    expect(error).toHaveTextContent('搜索失败：boom');
    expect(screen.getByText('会话一')).toBeInTheDocument();

    fireEvent.click(screen.getAllByTestId('search-match')[0]);
    expect(onOpen).toHaveBeenCalledWith(hitA, hitA.matches[0]);
  });
});

describe('formatSearchTime（命中时间展示）', () => {
  const now = new Date(2026, 2, 10, 15, 0, 0).getTime();

  it('今天显示 HH:mm，昨天显示「昨天 HH:mm」', () => {
    expect(formatSearchTime(new Date(2026, 2, 10, 9, 5).getTime(), now)).toBe('09:05');
    expect(formatSearchTime(new Date(2026, 2, 10, 0, 0, 0, 0).getTime(), now)).toBe('00:00');
    expect(formatSearchTime(new Date(2026, 2, 9, 20, 0).getTime(), now)).toBe('昨天 20:00');
    expect(formatSearchTime(new Date(2026, 2, 9, 0, 0, 0, 0).getTime(), now)).toBe('昨天 00:00');
  });

  it('更早：今年显示 M月D日，跨年显示 YYYY/M/D', () => {
    expect(formatSearchTime(new Date(2026, 0, 2, 8, 0).getTime(), now)).toBe('1月2日');
    expect(formatSearchTime(new Date(2026, 2, 8, 12, 0).getTime(), now)).toBe('3月8日');
    expect(formatSearchTime(new Date(2025, 11, 31, 10, 0).getTime(), now)).toBe('2025/12/31');
  });

  it('缺失 / 0 / 非法时间返回空串，不抛异常', () => {
    expect(formatSearchTime(0, now)).toBe('');
    expect(formatSearchTime(-1, now)).toBe('');
    expect(formatSearchTime(Number.NaN, now)).toBe('');
    expect(formatSearchTime(Number.POSITIVE_INFINITY, now)).toBe('');
    expect(() => formatSearchTime(hitA.mtime, Number.NaN)).not.toThrow();
  });
});
