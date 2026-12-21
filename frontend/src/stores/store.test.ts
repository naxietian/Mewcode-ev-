import { beforeEach, describe, expect, it } from 'vitest';
import { useSessionStore } from './session';
import { useStreamStore } from './stream';
import { useUiStore } from './ui';

beforeEach(() => {
  useSessionStore.setState({ token: '', sessions: [], currentId: null, healthy: false });
  useStreamStore.getState().reset();
  useUiStore.setState({
    usage: null,
    usageTotals: { input: 0, output: 0 },
    usageTurns: [],
    contextUsage: null,
  });
});

describe('session store', () => {
  it('设置 token / 会话列表时自动选第一个当前会话', () => {
    useSessionStore.getState().setToken('t');
    useSessionStore.getState().setSessions([
      { sessionId: 'a' },
      { sessionId: 'b' },
    ]);
    expect(useSessionStore.getState().token).toBe('t');
    expect(useSessionStore.getState().currentId).toBe('a');
  });

  it('已有当前会话时刷新列表不抢焦点', () => {
    useSessionStore.getState().setCurrent('b');
    useSessionStore.getState().setSessions([{ sessionId: 'a' }]);
    expect(useSessionStore.getState().currentId).toBe('b');
  });
});

describe('stream store', () => {
  it('apply 把事件归并进时间线，reset 清空', () => {
    useStreamStore.getState().apply({ type: 'stream_text', seq: 1, sessionId: 'a', ts: 0, data: { text: 'hi' } });
    expect(useStreamStore.getState().blocks).toHaveLength(1);
    useStreamStore.getState().reset();
    expect(useStreamStore.getState().blocks).toHaveLength(0);
  });

  it('等首字占位：beginTurn 置位，replay_user（用户气泡）不撤，首个思考撤掉', () => {
    const store = () => useStreamStore.getState();
    store().beginTurn();
    expect(store().awaitingFirstEvent).toBe(true);

    store().apply({ type: 'replay_user', seq: 1, sessionId: 'a', ts: 0, data: { text: '你好' } });
    expect(store().awaitingFirstEvent).toBe(true);

    store().apply({ type: 'thinking_text', seq: 2, sessionId: 'a', ts: 0, data: { text: '想' } });
    expect(store().awaitingFirstEvent).toBe(false);
  });

  it('等首字占位：工具事件、回合收尾、reset、endWait 都能撤掉', () => {
    const store = () => useStreamStore.getState();

    store().beginTurn();
    store().apply({ type: 'tool_use', seq: 1, sessionId: 'a', ts: 0, data: { toolId: 't1', toolName: 'Bash' } });
    expect(store().awaitingFirstEvent).toBe(false);

    store().beginTurn();
    store().apply({ type: 'loop_complete', seq: 2, sessionId: 'a', ts: 0, data: {} });
    expect(store().awaitingFirstEvent).toBe(false);

    store().beginTurn();
    store().reset();
    expect(store().awaitingFirstEvent).toBe(false);

    store().beginTurn();
    store().endWait();
    expect(store().awaitingFirstEvent).toBe(false);
  });
});

describe('ui store', () => {
  it('用量 / 累计 / 逐轮用量 / 上下文占用各自更新，可清空回默认', () => {
    const store = () => useUiStore.getState();
    store().setUsage({ input: 1, output: 2 });
    store().setUsageTotals({ input: 3, output: 4 });
    store().setUsageTurns([{ turn: 1, input: 3, output: 4 }]);
    store().setContextUsage({ used: 50, window: 100 });
    expect(store().usage).toEqual({ input: 1, output: 2 });
    expect(store().usageTotals).toEqual({ input: 3, output: 4 });
    expect(store().usageTurns).toEqual([{ turn: 1, input: 3, output: 4 }]);
    expect(store().contextUsage).toEqual({ used: 50, window: 100 });

    store().setUsage(null);
    store().setUsageTotals({ input: 0, output: 0 });
    store().setUsageTurns([]);
    store().setContextUsage(null);
    expect(store().usage).toBeNull();
    expect(store().usageTotals).toEqual({ input: 0, output: 0 });
    expect(store().usageTurns).toEqual([]);
    expect(store().contextUsage).toBeNull();
  });
});
