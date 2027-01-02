/**
 * 系统钥匙串（后端凭据存储）集成：保存 API Key 前先调用后端 PUT /credentials/{providerId}，
 * 成功后再写配置且不落明文；失败/不可达则中止保存，避免明文泄露。
 *
 * 走 node:http 而不是全局 fetch：Electron 主进程的 fetch 受系统代理影响（同 reload.ts）。
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ProviderEntry } from './setup';

/** providerId 必须与后端契约一致：仅 [A-Za-z0-9._-]+。 */
export const CREDENTIAL_PROVIDER_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export function isValidCredentialProviderId(value: string): boolean {
  return CREDENTIAL_PROVIDER_ID_PATTERN.test(String(value ?? '').trim());
}

export interface PutCredentialSuccess {
  ok: true;
  provider: string;
  stored: string[];
}

export interface PutCredentialFailure {
  ok: false;
  error: string;
}

export type PutCredentialResult = PutCredentialSuccess | PutCredentialFailure;

export type PutCredentialFn = (
  providerId: string,
  apiKey: string,
) => Promise<PutCredentialResult>;

export interface PutCredentialHttpOptions {
  timeoutMs?: number;
  /** 测试注入；默认按目标协议用 node:http / node:https。 */
  request?: typeof httpRequest;
}

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 64 * 1024;

function backendErrorMessage(status: number, rawBody: string): string {
  if (status === 401) return '未授权（401），请检查访问令牌后重试';
  let detail = '';
  try {
    const parsed = JSON.parse(rawBody) as { message?: unknown; error?: unknown };
    if (typeof parsed?.message === 'string' && parsed.message.trim()) detail = parsed.message.trim();
    else if (typeof parsed?.error === 'string' && parsed.error.trim()) detail = parsed.error.trim();
  } catch {
    // 非 JSON 响应（如反向代理/纯文本错误）：仅按状态码提示，不回显响应体，避免意外泄露。
  }
  return detail ? `HTTP ${status}：${detail}` : `HTTP ${status}`;
}

/**
 * 调后端 PUT /credentials/{providerId} 保存 API Key。
 * 永不 reject：网络失败、超时、非 200、响应非 JSON 都映射为 {ok:false,error}（错误信息不含 apiKey）。
 */
export function putCredentialHttp(
  baseUrl: string,
  token: string,
  providerId: string,
  apiKey: string,
  opts: PutCredentialHttpOptions = {},
): Promise<PutCredentialResult> {
  const id = String(providerId ?? '').trim();
  if (!isValidCredentialProviderId(id)) {
    return Promise.resolve({
      ok: false,
      error: '服务名称仅支持字母、数字、点、下划线和连字符（. _ -），无法作为系统钥匙串标识',
    });
  }
  const timeoutsMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let endpoint: URL;
  try {
    if (!baseUrl) throw new Error('empty backend url');
    endpoint = new URL(`/credentials/${encodeURIComponent(id)}`, baseUrl);
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
  } catch {
    return Promise.resolve({ ok: false, error: '后端地址无效，无法保存 API Key 到系统钥匙串' });
  }
  const request = opts.request ?? (endpoint.protocol === 'https:' ? httpsRequest : httpRequest);
  const payload = JSON.stringify({ apiKey });

  return new Promise<PutCredentialResult>((resolve) => {
    let settled = false;
    const finish = (result: PutCredentialResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let req: ReturnType<typeof httpRequest>;
    try {
      req = request(
        endpoint,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          let oversized = false;
          res.on('data', (chunk: Buffer) => {
            if (oversized) return;
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              oversized = true;
              res.destroy();
              finish({ ok: false, error: '后端响应过大，已中止保存 API Key' });
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (oversized) return;
            const status = res.statusCode ?? 0;
            const body = Buffer.concat(chunks).toString('utf8');
            if (status !== 200) {
              finish({ ok: false, error: backendErrorMessage(status, body) });
              return;
            }
            try {
              const parsed = JSON.parse(body) as {
                ok?: unknown;
                provider?: unknown;
                stored?: unknown;
              };
              if (parsed?.ok !== true) {
                finish({ ok: false, error: backendErrorMessage(status, body) });
                return;
              }
              const stored = Array.isArray(parsed.stored)
                ? parsed.stored.filter((item): item is string => typeof item === 'string')
                : [];
              const provider =
                typeof parsed.provider === 'string' && parsed.provider.trim()
                  ? parsed.provider.trim()
                  : id;
              finish({ ok: true, provider, stored });
            } catch {
              finish({ ok: false, error: '后端返回了无法解析的凭据响应，已中止保存 API Key' });
            }
          });
          res.on('error', () => finish({ ok: false, error: '后端响应异常，未能保存 API Key' }));
        },
      );
    } catch {
      finish({ ok: false, error: '无法连接后端，未能保存 API Key' });
      return;
    }

    req.setTimeout(timeoutsMs, () => {
      req.destroy(new Error(`credentials put timeout after ${timeoutsMs}ms`));
    });
    req.on('error', () => finish({ ok: false, error: '无法连接后端（后端未运行或不可达）' }));
    req.end(payload);
  });
}

export interface PreparedProviders {
  ok: true;
  providers: ProviderEntry[];
  /** 非法名称回退明文保存等提示（不含密钥）；仅用于日志/诊断。 */
  warnings: string[];
}

export interface PrepareProvidersFailure {
  ok: false;
  error: string;
}

/**
 * 保存配置前处理 providers：
 * - 合法服务名且带明文 apiKey → 先 PUT 到钥匙串，成功后剥离 apiKey 并置 apiKeyStored:true；
 * - PUT 失败/后端不可达 → 返回 {ok:false,error}，调用方不得写盘（避免明文泄露）；
 * - 服务名非法（无法作 providerId）→ 保留明文 apiKey（旧行为）并记录 warning；
 * - 无明文 apiKey（已由前端存入钥匙串/使用 apiKeyEnv）→ 原样保留（含 apiKeyStored 标记）。
 * 永不抛错；错误信息与 warning 均不包含 apiKey。
 */
export async function prepareProvidersForSave(
  providers: ProviderEntry[],
  put: PutCredentialFn,
): Promise<PreparedProviders | PrepareProvidersFailure> {
  const result: ProviderEntry[] = [];
  const warnings: string[] = [];
  for (const provider of providers) {
    const name = String(provider.name ?? '').trim();
    const apiKey = String(provider.apiKey ?? '').trim();
    if (!apiKey) {
      result.push({ ...provider });
      continue;
    }
    if (!isValidCredentialProviderId(name)) {
      warnings.push(
        `服务「${name}」名称含不支持字符，无法作为系统钥匙串标识；API Key 已按旧方式明文写入本机配置文件`,
      );
      result.push({ ...provider });
      continue;
    }
    let stored: PutCredentialResult;
    try {
      stored = await put(name, apiKey);
    } catch {
      stored = { ok: false, error: '保存 API Key 时发生异常' };
    }
    if (!stored.ok) {
      return {
        ok: false,
        error: `服务「${name}」的 API Key 未能保存到系统钥匙串：${stored.error}。为避免明文写入配置文件，本次保存已中止；请确认后端正在运行后重试。`,
      };
    }
    if (!stored.stored.includes(name)) {
      return {
        ok: false,
        error: `服务「${name}」的 API Key 未出现在系统钥匙串中（后端未确认写入）。为避免明文写入配置文件，本次保存已中止；请重试。`,
      };
    }
    result.push({ ...provider, apiKey: '', apiKeyStored: true });
  }
  return { ok: true, providers: result, warnings };
}
