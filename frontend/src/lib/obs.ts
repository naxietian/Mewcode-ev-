/**
 * 可观测性只读端点（/metrics、/traces、/diagnostics/crash）的独立客户端。
 * 与 api.ts 的 standalone 函数一致：按 localStorage 的访问令牌调用后端，
 * 不绑定 createApi 实例，供设置里的“性能与诊断”面板直接使用。
 */

export interface ObsCounter {
  count: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
}

export interface ObsRouteStat extends ObsCounter {
  byStatus: Record<string, ObsCounter>;
}

export interface ObsHttpStats {
  total: number;
  errors: number;
  active: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  byRoute: Record<string, ObsRouteStat>;
  byStatus: Record<string, number>;
}

export interface ObsToolsStats {
  total: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  byName: Record<string, ObsCounter>;
}

export interface ObsLlmStats {
  calls: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ObsTurnStats {
  count: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
}

export interface ObsSseStats {
  active: number;
  total: number;
}

export interface ObsJvmStats {
  heapUsedBytes: number;
  heapCommittedBytes: number;
  heapMaxBytes: number;
  nonHeapUsedBytes?: number;
  threadCount: number;
  uptimeMs: number;
  availableProcessors: number;
}

export interface ObsSpansSummary {
  count: number;
  capacity: number;
  sampleRate: number;
  enabled: boolean;
}

export interface ObsMetrics {
  enabled: boolean;
  generatedAt?: number;
  uptimeMs?: number;
  http?: ObsHttpStats;
  tools?: ObsToolsStats;
  llm?: ObsLlmStats;
  turns?: ObsTurnStats;
  sse?: ObsSseStats;
  jvm?: ObsJvmStats;
  spans?: ObsSpansSummary;
}

export interface ObsSpan {
  traceId: string;
  spanId: string;
  parentId?: string;
  name: string;
  startMs: number;
  durationMs: number;
  attributes?: Record<string, unknown>;
}

export interface ObsTraces {
  ok: boolean;
  limit: number;
  total: number;
  capacity: number;
  sampleRate: number;
  enabled: boolean;
  spans: ObsSpan[];
}

export interface CrashEntry {
  timestamp: string;
  text: string;
}

export interface ObsCrashLog {
  ok: boolean;
  exists: boolean;
  path: string;
  total: number;
  count: number;
  entries: CrashEntry[];
}

function obsToken(): string {
  try {
    return window.localStorage.getItem('mewcode.token') ?? '';
  } catch {
    return '';
  }
}

async function obsGet<T>(path: string): Promise<T> {
  const token = obsToken();
  const res = await fetch(path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      detail = body?.message || body?.error || detail;
    } catch {
      /* 非 JSON 错误体 */
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

/** 读取后端指标快照。 */
export function getMetrics(): Promise<ObsMetrics> {
  return obsGet<ObsMetrics>('/metrics');
}

/** 读取最近 N 条 trace span（后端默认 100、上限 500）。 */
export function getTraces(limit = 50): Promise<ObsTraces> {
  return obsGet<ObsTraces>(`/traces?limit=${encodeURIComponent(String(limit))}`);
}

/** 读取 `.mewcode/crash.log` 最近 N 条后端崩溃记录。 */
export function getCrashLog(limit = 20): Promise<ObsCrashLog> {
  return obsGet<ObsCrashLog>(`/diagnostics/crash?limit=${encodeURIComponent(String(limit))}`);
}
