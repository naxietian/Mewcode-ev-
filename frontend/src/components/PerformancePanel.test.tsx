import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PerformancePanel } from './PerformancePanel';
import { getCrashLog, getMetrics, getTraces } from '../lib/obs';

vi.mock('../lib/obs', () => ({
  getMetrics: vi.fn(),
  getTraces: vi.fn(),
  getCrashLog: vi.fn(),
}));

const mockedMetrics = vi.mocked(getMetrics);
const mockedTraces = vi.mocked(getTraces);
const mockedCrash = vi.mocked(getCrashLog);

function metricsFixture(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    generatedAt: 1_700_000_000_000,
    uptimeMs: 12_000,
    http: {
      total: 12,
      errors: 1,
      active: 0,
      totalMs: 48,
      avgMs: 4,
      maxMs: 20,
      byRoute: {
        'GET /sessions': { count: 5, errors: 0, totalMs: 10, avgMs: 2, maxMs: 4, byStatus: { '200': { count: 5, errors: 0, totalMs: 10, avgMs: 2, maxMs: 4 } } },
        'POST /messages': { count: 2, errors: 1, totalMs: 30, avgMs: 15, maxMs: 20, byStatus: {} },
      },
      byStatus: { '200': 11, '500': 1 },
    },
    tools: {
      total: 3,
      errors: 1,
      totalMs: 300,
      avgMs: 100,
      maxMs: 200,
      byName: {
        Read: { count: 2, errors: 0, totalMs: 100, avgMs: 50, maxMs: 80 },
        Bash: { count: 1, errors: 1, totalMs: 200, avgMs: 200, maxMs: 200 },
      },
    },
    llm: { calls: 4, errors: 0, totalMs: 1600, avgMs: 400, maxMs: 900, inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
    turns: { count: 2, errors: 0, totalMs: 2000, avgMs: 1000, maxMs: 1200 },
    sse: { active: 1, total: 3 },
    jvm: {
      heapUsedBytes: 128 * 1024 * 1024,
      heapCommittedBytes: 256 * 1024 * 1024,
      heapMaxBytes: 512 * 1024 * 1024,
      threadCount: 42,
      uptimeMs: 120_000,
      availableProcessors: 8,
    },
    spans: { count: 7, capacity: 1000, sampleRate: 1, enabled: true },
    ...overrides,
  };
}

const tracesFixture = {
  ok: true,
  limit: 50,
  total: 1,
  capacity: 1000,
  sampleRate: 1,
  enabled: true,
  spans: [
    {
      traceId: 't1',
      spanId: 's1',
      parentId: '',
      name: 'tool Read',
      startMs: 1_700_000_000_000,
      durationMs: 80,
      attributes: { 'tool.name': 'Read', 'tool.is_error': false, 'session.id': 'sess-1' },
    },
  ],
};

const crashFixture = {
  ok: true,
  exists: true,
  path: '.mewcode/crash.log',
  total: 1,
  count: 1,
  entries: [{ timestamp: '2027-01-02T12:00:00', text: 'crash OutOfMemoryError\n at Foo.bar(Foo.java:1)' }],
};

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('PerformancePanel', () => {
  it('加载并展示指标、路由、工具、trace 与崩溃日志', async () => {
    mockedMetrics.mockResolvedValue(metricsFixture() as never);
    mockedTraces.mockResolvedValue(tracesFixture as never);
    mockedCrash.mockResolvedValue(crashFixture as never);
    render(<PerformancePanel />);

    expect(await screen.findByTestId('perf-metric-http')).toHaveTextContent('12');
    await waitFor(() => expect(screen.getByTestId('perf-traces')).toHaveTextContent('tool Read'));
    expect(screen.getByTestId('perf-metric-llm')).toHaveTextContent('1200');
    expect(screen.getByTestId('perf-top-routes')).toHaveTextContent('GET /sessions');
    expect(screen.getByTestId('perf-top-tools')).toHaveTextContent('Bash');
    expect(screen.getByTestId('perf-crash-entry')).toHaveTextContent('OutOfMemoryError');
    expect(mockedMetrics).toHaveBeenCalledTimes(1);
    expect(mockedTraces).toHaveBeenCalledWith(50);
    expect(mockedCrash).toHaveBeenCalledWith(20);
  });

  it('可观测性关闭时显示提示，不渲染指标卡片', async () => {
    mockedMetrics.mockResolvedValue(metricsFixture({ enabled: false, http: undefined, tools: undefined, llm: undefined, turns: undefined, sse: undefined, jvm: undefined, spans: undefined }) as never);
    mockedTraces.mockResolvedValue({ ...tracesFixture, enabled: false, spans: [] } as never);
    mockedCrash.mockResolvedValue({ ...crashFixture, exists: false, entries: [], total: 0, count: 0 } as never);
    render(<PerformancePanel />);

    expect(await screen.findByTestId('perf-disabled')).toHaveTextContent('MEWCODE_OBSERVABILITY');
    expect(screen.queryByTestId('perf-metric-http')).not.toBeInTheDocument();
  });

  it('读取失败时展示错误信息', async () => {
    mockedMetrics.mockRejectedValue(new Error('HTTP 401'));
    mockedTraces.mockResolvedValue(tracesFixture as never);
    mockedCrash.mockResolvedValue(crashFixture as never);
    render(<PerformancePanel />);

    expect(await screen.findByTestId('perf-error')).toHaveTextContent('HTTP 401');
  });

  it('点击刷新会重新请求；空数据展示空态', async () => {
    mockedMetrics.mockResolvedValue(metricsFixture({ enabled: false }) as never);
    mockedTraces.mockResolvedValue({ ...tracesFixture, ok: true, enabled: false, spans: [], total: 0 } as never);
    mockedCrash.mockResolvedValue({ ok: true, exists: false, path: '.mewcode/crash.log', total: 0, count: 0, entries: [] } as never);
    render(<PerformancePanel />);
    await screen.findByTestId('perf-disabled');

    fireEvent.click(screen.getByTestId('perf-refresh'));
    await waitFor(() => expect(mockedMetrics).toHaveBeenCalledTimes(2));
  });

  it('开启自动刷新时按 5 秒轮询，关闭后停止', async () => {
    vi.useFakeTimers();
    mockedMetrics.mockResolvedValue(metricsFixture() as never);
    mockedTraces.mockResolvedValue({ ...tracesFixture, spans: [] } as never);
    mockedCrash.mockResolvedValue({ ok: true, exists: false, path: '.mewcode/crash.log', total: 0, count: 0, entries: [] } as never);
    render(<PerformancePanel />);
    // 不用 vi.waitFor：假定时器下轮询调度易受环境/覆盖率插桩影响；直接冲刷微任务与定时器。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockedMetrics).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mockedMetrics).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('perf-auto'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mockedMetrics).toHaveBeenCalledTimes(2);
  });
});
