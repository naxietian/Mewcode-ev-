import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { SearchPanel, type SearchFn } from './SearchPanel';
import type { SearchHit } from '../types/protocol';

const hit: SearchHit = {
  sessionId: 's1-abcdefgh',
  title: '会话一',
  mtime: 1730000000000,
  matches: [{ role: 'user', snippet: '请把改动回滚掉', record: 3 }],
};

const hit2: SearchHit = {
  sessionId: 's2-second',
  title: '会话二',
  mtime: 1730000001000,
  matches: [{ role: 'assistant', snippet: '第二条回滚记录', record: 7 }],
};

function renderPanel(search: SearchFn = vi.fn(async () => [hit])) {
  const onOpen = vi.fn();
  render(
    <MantineProvider env="test">
      <SearchPanel onOpen={onOpen} search={search} />
    </MantineProvider>,
  );
  return { onOpen, search };
}

function typeQuery(value: string) {
  fireEvent.change(screen.getByPlaceholderText('搜索历史消息'), { target: { value } });
}

/** 推进防抖计时器并让请求的 Promise 结算。 */
async function advance(ms = 300) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('SearchPanel（跨会话搜索）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('输入防抖后展示结果，点击回调命中', async () => {
    const { onOpen, search } = renderPanel();
    typeQuery('回滚');
    // 防抖窗口内不发请求
    expect(search).not.toHaveBeenCalled();
    await advance();
    expect(search).toHaveBeenCalledWith('回滚');
    // 会话标题、会话 id 前 8 位、关键词高亮
    expect(screen.getByText('会话一')).toBeInTheDocument();
    expect(screen.getByText('s1-abcde')).toBeInTheDocument();
    expect(screen.getByText('回滚').tagName).toBe('MARK');
    fireEvent.click(screen.getByText('回滚'));
    expect(onOpen).toHaveBeenCalledWith(hit, hit.matches[0]);
  });

  it('空关键词不请求，无结果给空态', async () => {
    const { search } = renderPanel(vi.fn(async () => []));
    await advance(1000);
    expect(search).not.toHaveBeenCalled();
    expect(screen.queryByText('没有匹配的消息')).not.toBeInTheDocument();

    // 只有空白也算空关键词
    typeQuery('   ');
    await advance(1000);
    expect(search).not.toHaveBeenCalled();

    typeQuery('不存在的词');
    await advance();
    expect(search).toHaveBeenCalledTimes(1);
    expect(screen.getByText('没有匹配的消息')).toBeInTheDocument();
  });

  it('乱序返回时只采用最新一次请求的结果', async () => {
    let finishOld: (hits: SearchHit[]) => void = () => undefined;
    const oldRequest = new Promise<SearchHit[]>((resolve) => {
      finishOld = resolve;
    });
    const newHit: SearchHit = {
      sessionId: 's2-newone',
      title: '新会话',
      mtime: 2,
      matches: [{ role: 'assistant', snippet: '新的命中', record: 1 }],
    };
    const search = vi
      .fn<SearchFn>()
      .mockImplementationOnce(() => oldRequest)
      .mockResolvedValueOnce([newHit]);
    renderPanel(search);

    typeQuery('旧');
    await advance();
    typeQuery('新');
    await advance();
    expect(screen.getByText('新会话')).toBeInTheDocument();

    // 旧请求晚到：不能覆盖新结果
    await act(async () => {
      finishOld([hit]);
      await Promise.resolve();
    });
    expect(screen.getByText('新会话')).toBeInTheDocument();
    expect(screen.queryByText('会话一')).not.toBeInTheDocument();
  });

  it('请求失败显示错误文案，但不清空已有结果', async () => {
    const search = vi
      .fn<SearchFn>()
      .mockResolvedValueOnce([hit])
      .mockRejectedValueOnce(new Error('boom'));
    renderPanel(search);

    typeQuery('回滚');
    await advance();
    expect(screen.getByText('会话一')).toBeInTheDocument();

    typeQuery('回滚2');
    await advance();
    expect(screen.getByTestId('search-error')).toHaveTextContent('boom');
    // 旧结果保留，仍可点击跳转
    expect(screen.getByText('会话一')).toBeInTheDocument();
  });

  it('键盘上下跨会话移动并循环；Enter 打开当前命中，悬停/回车也能选中', async () => {
    const scrollIntoView = vi.fn();
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: typeof scrollIntoView };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = scrollIntoView;
    try {
      const { onOpen } = renderPanel(vi.fn(async () => [hit, hit2]));
      typeQuery('回滚');
      await advance();
      const input = screen.getByPlaceholderText('搜索历史消息');
      const matches = screen.getAllByTestId('search-match');
      expect(matches).toHaveLength(2);
      // 尚未移动时没有活动项
      expect(matches[0]).not.toHaveAttribute('data-active');
      expect(matches[0]).toHaveAttribute('aria-selected', 'false');

      // 没有活动项时回车默认打开第一条
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onOpen).toHaveBeenLastCalledWith(hit, hit.matches[0]);
      onOpen.mockClear();

      // ArrowDown 选中第一条，再按循环到第二条
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(matches[0]).toHaveAttribute('data-active', 'true');
      expect(matches[0]).toHaveAttribute('aria-selected', 'true');
      expect(matches[1]).toHaveAttribute('aria-selected', 'false');
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(input).toHaveAttribute('aria-activedescendant', matches[0].id);

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(matches[1]).toHaveAttribute('data-active', 'true');
      expect(matches[0]).not.toHaveAttribute('data-active');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onOpen).toHaveBeenLastCalledWith(hit2, hit2.matches[0]);

      // 末尾继续 ArrowDown 回到第一条；第一条 ArrowUp 回到末尾
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(matches[0]).toHaveAttribute('data-active', 'true');
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(matches[1]).toHaveAttribute('data-active', 'true');

      // 悬停设置活动项，回车打开它
      fireEvent.mouseEnter(matches[0]);
      expect(matches[0]).toHaveAttribute('data-active', 'true');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onOpen).toHaveBeenLastCalledWith(hit, hit.matches[0]);
    } finally {
      if (original) proto.scrollIntoView = original;
      else delete proto.scrollIntoView;
    }
  });
});
