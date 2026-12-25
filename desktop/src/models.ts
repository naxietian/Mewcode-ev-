/**
 * 模型列表拉取：桌面端主进程代发 GET {base}/models，避免渲染层 CORS，
 * 并兼容 OpenAI 兼容 / OpenAI / Anthropic 三种协议。
 */
export type ProviderProtocol = 'openai' | 'openai-compat' | 'anthropic';

export interface FetchModelsRequest {
  baseUrl: string;
  apiKey: string;
  protocol: ProviderProtocol;
}

export interface FetchModelsResult {
  ok: boolean;
  models?: string[];
  error?: string;
}

/**
 * 由用户填写的 Base URL 推导模型列表地址：
 * - OpenAI 兼容：https://host/v1 → https://host/v1/models；去掉误填的 /chat/completions；
 * - OpenAI：同上（base 一般带 /v1）；
 * - Anthropic：https://api.anthropic.com → .../v1/models；去掉误填的 /messages。
 */
export function modelsUrlFor(baseUrl: string, protocol: string): string {
  let b = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!b) return '';
  if (/\/chat\/completions$/i.test(b)) {
    b = b.replace(/\/chat\/completions$/i, '');
  } else if (/\/v1\/messages$/i.test(b)) {
    b = b.replace(/\/messages$/i, '');
  } else if (/\/messages$/i.test(b)) {
    b = b.replace(/\/messages$/i, '');
  } else if (/\/models$/i.test(b)) {
    return b;
  }
  b = b.replace(/\/+$/, '');
  if (protocol === 'anthropic') {
    return `${b.endsWith('/v1') ? b : `${b}/v1`}/models`;
  }
  return `${b}/models`;
}

/** 从各家返回体里提取模型 id：OpenAI `{data:[{id}]}`、Ollama `{models:[{name}]}` 等。 */
export function extractModelIds(payload: unknown): string[] {
  const root = payload as Record<string, unknown> | unknown[] | null;
  let raw: unknown[] = [];
  if (Array.isArray(root)) {
    raw = root;
  } else if (root && typeof root === 'object') {
    const r = root as Record<string, unknown>;
    if (Array.isArray(r.data)) raw = r.data;
    else if (Array.isArray(r.models)) raw = r.models;
    else if (r.data && typeof r.data === 'object' && Array.isArray((r.data as Record<string, unknown>).models)) {
      raw = (r.data as Record<string, unknown>).models as unknown[];
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let id = '';
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const candidate = o.id ?? o.name ?? o.model;
      if (typeof candidate === 'string') id = candidate;
    }
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export async function fetchModels(
  input: FetchModelsRequest,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<FetchModelsResult> {
  const baseUrl = String(input?.baseUrl ?? '').trim();
  const apiKey = String(input?.apiKey ?? '').trim();
  const protocol: ProviderProtocol =
    input?.protocol === 'openai' || input?.protocol === 'anthropic' ? input.protocol : 'openai-compat';
  if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: '请先填写合法的 API 地址（http/https）' };
  if (!apiKey) return { ok: false, error: '请先填写 API Key' };
  const url = modelsUrlFor(baseUrl, protocol);
  const headers: Record<string, string> =
    protocol === 'anthropic'
      ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', accept: 'application/json' }
      : { authorization: `Bearer ${apiKey}`, accept: 'application/json' };

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: FetchLikeResponse;
  try {
    res = (await fetchImpl(url, { method: 'GET', headers, signal: controller.signal })) as unknown as FetchLikeResponse;
  } catch (e) {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      error: aborted
        ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）：${url}`
        : `无法连接模型列表接口：${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    clearTimeout(timer);
  }
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* 体读取失败按空处理 */
  }
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON（网关错误页等） */
  }
  if (!res.ok) {
    const errObj = (json as Record<string, unknown> | null)?.error;
    const msgFromJson =
      typeof errObj === 'string'
        ? errObj
        : errObj && typeof errObj === 'object'
          ? String((errObj as Record<string, unknown>).message ?? '')
          : typeof (json as Record<string, unknown> | null)?.message === 'string'
            ? String((json as Record<string, unknown>).message)
            : '';
    const detail = (msgFromJson || text).trim().replace(/\s+/g, ' ').slice(0, 240);
    return { ok: false, error: `获取模型列表失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}` };
  }
  if (json === null) {
    return { ok: false, error: '接口返回的不是 JSON，无法解析模型列表' };
  }
  return { ok: true, models: extractModelIds(json) };
}
