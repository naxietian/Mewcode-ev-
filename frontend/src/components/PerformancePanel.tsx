import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, HardDrive, RefreshCw, TriangleAlert } from 'lucide-react';
import {
  getCrashLog,
  getMetrics,
  getTraces,
  type ObsCrashLog,
  type ObsMetrics,
  type ObsSpan,
  type ObsTraces,
} from '../lib/obs';
import '../styles/performance.css';

const SPAN_LIMIT = 50;
const CRASH_LIMIT = 20;

function fmtMs(ms: number | undefined): string {
  const v = typeof ms === 'number' && Number.isFinite(ms) ? ms : 0;
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`;
  return `${v.toFixed(1)} ms`;
}

function fmtBytes(bytes: number | undefined): string {
  const v = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0;
  if (v >= 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MiB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${v} B`;
}

function fmtTime(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtUptime(ms: number | undefined): string {
  const s = Math.floor((ms ?? 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function pct(part: number | undefined, total: number | undefined): string {
  if (!total || total <= 0) return '0%';
  return `${Math.round(((part ?? 0) / total) * 100)}%`;
}

function spanDetail(span: ObsSpan): string {
  const attrs = span.attributes ?? {};
  const parts: string[] = [];
  for (const key of [
    'http.method',
    'http.route',
    'http.status_code',
    'tool.name',
    'tool.is_error',
    'session.id',
    'turns',
    'cancelled',
    'tool.elapsed_ms',
  ]) {
    const value = attrs[key];
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${key}=${String(value)}`);
  }
  if (parts.length === 0) {
    const keys = Object.keys(attrs).slice(0, 3);
    for (const key of keys) parts.push(`${key}=${String(attrs[key])}`);
  }
  return parts.join(' · ');
}

export function PerformancePanel() {
  const [metrics, setMetrics] = useState<ObsMetrics | null>(null);
  const [traces, setTraces] = useState<ObsTraces | null>(null);
  const [crash, setCrash] = useState<ObsCrashLog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const [m, t, c] = await Promise.all([
        getMetrics(),
        getTraces(SPAN_LIMIT),
        getCrashLog(CRASH_LIMIT),
      ]);
      if (!alive.current) return;
      setMetrics(m);
      setTraces(t);
      setCrash(c);
      setError(null);
      setLastUpdated(Date.now());
    } catch (e) {
      if (!alive.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.current = false;
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  const disabled = metrics?.enabled === false;
  const http = metrics?.http;
  const tools = metrics?.tools;
  const llm = metrics?.llm;
  const turns = metrics?.turns;
  const sse = metrics?.sse;
  const jvm = metrics?.jvm;
  const spans = metrics?.spans;

  const topRoutes = Object.entries(http?.byRoute ?? {})
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5);
  const topTools = Object.entries(tools?.byName ?? {})
    .sort((a, b) => b[1].totalMs - a[1].totalMs)
    .slice(0, 5);

  return (
    <section className="mew-settings-panel mew-perf-panel" data-testid="settings-panel-performance">
      <div className="mew-perf-head">
        <div>
          <h2 className="mew-perf-title">
            <Activity size={18} /> 性能与诊断
          </h2>
          <p className="mew-perf-sub">
            本机后端的请求 / 工具 / LLM / 回合耗时、最近 trace 与崩溃日志；只读，不离开本机。
            {lastUpdated ? ` 最近刷新 ${fmtTime(lastUpdated)}` : ''}
          </p>
        </div>
        <div className="mew-perf-actions">
          <label className="mew-perf-auto">
            <input
              type="checkbox"
              data-testid="perf-auto"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            每 5 秒刷新
          </label>
          <button
            type="button"
            className="mew-perf-refresh"
            data-testid="perf-refresh"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={14} className={loading ? 'is-spinning' : undefined} /> 刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="mew-perf-error" role="alert" data-testid="perf-error">
          <TriangleAlert size={15} /> 读取性能数据失败：{error}
        </div>
      )}

      {disabled && (
        <div className="mew-perf-note" data-testid="perf-disabled">
          后端可观测性已关闭（<code>MEWCODE_OBSERVABILITY=0</code>）；设置
          <code>MEWCODE_OBSERVABILITY=1</code> 后重启后端即可收集指标与 trace。需要外部上报时设置
          <code>MEWCODE_OTLP_ENDPOINT</code>。
        </div>
      )}

      {!disabled && (
        <>
          <div className="mew-perf-grid">
            <article className="mew-perf-card" data-testid="perf-metric-http">
              <h3>HTTP 请求</h3>
              <div className="mew-perf-big">{http?.total ?? 0}</div>
              <dl>
                <div>
                  <dt>平均</dt>
                  <dd>{fmtMs(http?.avgMs)}</dd>
                </div>
                <div>
                  <dt>最大</dt>
                  <dd>{fmtMs(http?.maxMs)}</dd>
                </div>
                <div>
                  <dt>错误</dt>
                  <dd>
                    {http?.errors ?? 0}（{pct(http?.errors, http?.total)}）
                  </dd>
                </div>
                <div>
                  <dt>在途</dt>
                  <dd>{http?.active ?? 0}</dd>
                </div>
                <div>
                  <dt>SSE 连接</dt>
                  <dd>
                    {sse?.active ?? 0} 活动 / 累计 {sse?.total ?? 0}
                  </dd>
                </div>
              </dl>
            </article>

            <article className="mew-perf-card" data-testid="perf-metric-tools">
              <h3>工具调用</h3>
              <div className="mew-perf-big">{tools?.total ?? 0}</div>
              <dl>
                <div>
                  <dt>平均</dt>
                  <dd>{fmtMs(tools?.avgMs)}</dd>
                </div>
                <div>
                  <dt>最大</dt>
                  <dd>{fmtMs(tools?.maxMs)}</dd>
                </div>
                <div>
                  <dt>错误</dt>
                  <dd>
                    {tools?.errors ?? 0}（{pct(tools?.errors, tools?.total)}）
                  </dd>
                </div>
              </dl>
            </article>

            <article className="mew-perf-card" data-testid="perf-metric-llm">
              <h3>LLM 调用</h3>
              <div className="mew-perf-big">{llm?.calls ?? 0}</div>
              <dl>
                <div>
                  <dt>平均</dt>
                  <dd>{fmtMs(llm?.avgMs)}</dd>
                </div>
                <div>
                  <dt>最大</dt>
                  <dd>{fmtMs(llm?.maxMs)}</dd>
                </div>
                <div>
                  <dt>错误</dt>
                  <dd>
                    {llm?.errors ?? 0}（{pct(llm?.errors, llm?.calls)}）
                  </dd>
                </div>
                <div>
                  <dt>Tokens</dt>
                  <dd>
                    {llm?.totalTokens ?? 0}（入 {llm?.inputTokens ?? 0} / 出 {llm?.outputTokens ?? 0}）
                  </dd>
                </div>
              </dl>
            </article>

            <article className="mew-perf-card" data-testid="perf-metric-turns">
              <h3>回合</h3>
              <div className="mew-perf-big">{turns?.count ?? 0}</div>
              <dl>
                <div>
                  <dt>平均</dt>
                  <dd>{fmtMs(turns?.avgMs)}</dd>
                </div>
                <div>
                  <dt>最大</dt>
                  <dd>{fmtMs(turns?.maxMs)}</dd>
                </div>
                <div>
                  <dt>错误</dt>
                  <dd>
                    {turns?.errors ?? 0}（{pct(turns?.errors, turns?.count)}）
                  </dd>
                </div>
              </dl>
            </article>

            <article className="mew-perf-card" data-testid="perf-metric-jvm">
              <h3>JVM</h3>
              <dl>
                <div>
                  <dt>堆内存</dt>
                  <dd>
                    {fmtBytes(jvm?.heapUsedBytes)} / {fmtBytes(jvm?.heapMaxBytes)}
                  </dd>
                </div>
                <div>
                  <dt>已提交</dt>
                  <dd>{fmtBytes(jvm?.heapCommittedBytes)}</dd>
                </div>
                <div>
                  <dt>线程</dt>
                  <dd>{jvm?.threadCount ?? 0}</dd>
                </div>
                <div>
                  <dt>运行时长</dt>
                  <dd>{fmtUptime(jvm?.uptimeMs)}</dd>
                </div>
              </dl>
            </article>

            <article className="mew-perf-card" data-testid="perf-metric-spans">
              <h3>Trace</h3>
              <div className="mew-perf-big">{spans?.count ?? 0}</div>
              <dl>
                <div>
                  <dt>容量</dt>
                  <dd>{spans?.capacity ?? 0}</dd>
                </div>
                <div>
                  <dt>采样率</dt>
                  <dd>{spans?.sampleRate ?? 0}</dd>
                </div>
                <div>
                  <dt>状态</dt>
                  <dd>{spans?.enabled ? '已启用' : '已关闭'}</dd>
                </div>
              </dl>
            </article>
          </div>

          {(topRoutes.length > 0 || topTools.length > 0) && (
            <div className="mew-perf-tops">
              {topRoutes.length > 0 && (
                <div className="mew-perf-table-card" data-testid="perf-top-routes">
                  <h3>最频繁路由</h3>
                  <table>
                    <thead>
                      <tr>
                        <th>路由</th>
                        <th>次数</th>
                        <th>平均</th>
                        <th>最大</th>
                        <th>错误</th>
                      </tr>
                    </thead>
                    <tbody>
                      {topRoutes.map(([route, stat]) => (
                        <tr key={route}>
                          <td className="mono">{route}</td>
                          <td>{stat.count}</td>
                          <td>{fmtMs(stat.avgMs)}</td>
                          <td>{fmtMs(stat.maxMs)}</td>
                          <td>{stat.errors}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {topTools.length > 0 && (
                <div className="mew-perf-table-card" data-testid="perf-top-tools">
                  <h3>最耗时工具</h3>
                  <table>
                    <thead>
                      <tr>
                        <th>工具</th>
                        <th>次数</th>
                        <th>平均</th>
                        <th>最大</th>
                        <th>错误</th>
                      </tr>
                    </thead>
                    <tbody>
                      {topTools.map(([name, stat]) => (
                        <tr key={name}>
                          <td className="mono">{name}</td>
                          <td>{stat.count}</td>
                          <td>{fmtMs(stat.avgMs)}</td>
                          <td>{fmtMs(stat.maxMs)}</td>
                          <td>{stat.errors}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div className="mew-perf-table-card" data-testid="perf-traces">
            <h3>
              <Activity size={14} /> 最近 Trace（{traces?.spans.length ?? 0}/{traces?.total ?? 0}）
            </h3>
            {!traces || traces.spans.length === 0 ? (
              <p className="mew-perf-empty" data-testid="perf-empty-traces">
                还没有 trace 记录。发起一次对话或工具调用后刷新即可看到。
              </p>
            ) : (
              <div className="mew-perf-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>Span</th>
                      <th>耗时</th>
                      <th>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {traces.spans.map((span) => (
                      <tr key={`${span.traceId}-${span.spanId}`} data-testid="perf-span">
                        <td className="mono">{fmtTime(span.startMs)}</td>
                        <td className="mono">{span.name}</td>
                        <td>{fmtMs(span.durationMs)}</td>
                        <td className="mew-perf-attrs">{spanDetail(span)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="mew-perf-table-card" data-testid="perf-crash">
            <h3>
              <HardDrive size={14} /> 后端崩溃日志
              <span className="mew-perf-path">{crash?.path ?? '.mewcode/crash.log'}</span>
            </h3>
            {!crash || !crash.exists || crash.entries.length === 0 ? (
              <p className="mew-perf-empty" data-testid="perf-empty-crash">
                暂无崩溃记录。后端异常退出时可在这里查看最近日志，并配合桌面端自动重启恢复。
              </p>
            ) : (
              <div className="mew-perf-crashes">
                {crash.entries.map((entry, index) => (
                  <details
                    key={`${entry.timestamp}-${index}`}
                    className="mew-perf-crash-entry"
                    data-testid="perf-crash-entry"
                    open={index === crash.entries.length - 1}
                  >
                    <summary>
                      <span className="mono">{entry.timestamp}</span>
                      <span className="mew-perf-crash-preview">
                        {entry.text.split('\n')[0].slice(0, 120)}
                      </span>
                    </summary>
                    <pre>{entry.text}</pre>
                  </details>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
