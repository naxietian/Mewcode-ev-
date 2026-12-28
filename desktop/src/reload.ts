/**
 * 模型配置热重载：保存 config.yaml 后调用后端 `POST /config/reload`，让新配置在不重启、
 * 不刷新页面的情况下生效。走 node:http 而不是全局 fetch：Electron 主进程的 fetch
 * 在部分机器上会带上系统代理，127.0.0.1 被代理转发后恒失败（见 backend.ts 的 httpHealth）。
 */
import { request as httpRequest } from 'node:http';

/** 后端未运行/连不上时给渲染层的统一提示：此时 config.yaml 已经写盘，只是尚未生效。 */
export const BACKEND_UNREACHABLE_ERROR = '配置已保存，但后端当前未运行或无法连接；请重启后端后再试';

export interface ReloadBackendConfigResult {
  ok: boolean;
  error?: string;
  /** 仅当后端明确要求重启时出现；调用方应走 restartBackend() 兜底。 */
  restartRequired?: boolean;
  /** 后端实际生效的模型/服务/协议，用于回显给设置页。 */
  model?: string;
  provider?: string;
  protocol?: string;
  /** 后端实际生效的审批模式（全量热重载时可选返回）。 */
  permissionMode?: string;
  /** 后端实际生效的子智能体开关（全量热重载时可选返回）。 */
  subagentsEnabled?: boolean;
  /** 后端实际生效的协调者模式（有效值；全量热重载时可选返回）。 */
  coordinatorMode?: boolean;
  /** 后端实际生效的 fork 开关（有效值；全量热重载时可选返回）。 */
  forkEnabled?: boolean;
  /** 后端实际生效的子智能体递归深度上限（0..5；旧后端缺省 1）。 */
  maxSubagentDepth?: number;
  /** 配置中保存的原始三值 + 递归深度（未做有效值归一化）。 */
  configured?: { subagentsEnabled: boolean; coordinatorMode: boolean; forkEnabled: boolean; maxSubagentDepth: number };
  /** 已加载的 Hook 数量（/config/reload 返回数量 int）。 */
  hooks?: number;
  /** 已加载的 MCP 服务名称列表（/config/reload 返回名称数组 List<String>）。 */
  mcpServers?: string[];
  /** 部分 MCP 服务连接失败时的原始明细列表（List<String>，可能为空数组）。 */
  mcpErrors?: string[];
  /** 附件配额（字节）。 */
  attachments?: { maxWorkspaceBytes: number; maxSessionBytes: number };
  /** 沙箱有效配置（若后端随 /config/reload 返回；当前契约仅 /config/current 返回）。 */
  sandbox?: { enabled: boolean; autoAllow: boolean; networkEnabled: boolean };
  /** 仅当调用方传 `withStatus:true` 且收到 HTTP 响应时出现（watcher 用于识别 409 忙碌）。 */
  httpStatus?: number;
}

export interface ReloadBackendConfigOptions {
  /** 整个请求的超时（毫秒）；默认 5s。 */
  timeoutMs?: number;
  /** 在结果里附带 HTTP 状态码（仅 watcher 重试逻辑需要；默认不附带，保持既有返回形状）。 */
  withStatus?: boolean;
}

const DEFAULT_TIMEOUT_MS = 5_000;
/** 响应体上限：正常响应只有几十字节，防止异常后端把主进程内存撑大。 */
const MAX_BODY_BYTES = 1024 * 1024;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

/** 字符串列表：兼容 `["a","b"]` 与 `[{name:"a"},...]`（未来字段升级为对象时也能取到名称）。 */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) out.push(text);
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const name = (item as Record<string, unknown>).name;
      if (typeof name === 'string' && name.trim()) out.push(name.trim());
    }
  }
  return out;
}

/** MCP 错误列表：兼容后端 `List<String>`（如 `MCP server 'x': ...`）与 `{name: msg}` 对象。 */
function mcpErrorList(value: unknown): string[] | undefined {
  const list = stringList(value);
  if (list) return list;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const out: string[] = [];
    for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      out.push(`MCP server '${name}': ${raw}`);
    }
    return out;
  }
  return undefined;
}

/** 解析 sandbox 有效配置；三值均为布尔才返回。 */
function sandboxFrom(value: unknown): { enabled: boolean; autoAllow: boolean; networkEnabled: boolean } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (
    typeof r.enabled !== 'boolean' ||
    typeof r.autoAllow !== 'boolean' ||
    typeof r.networkEnabled !== 'boolean'
  ) {
    return undefined;
  }
  return { enabled: r.enabled, autoAllow: r.autoAllow, networkEnabled: r.networkEnabled };
}

/** 解析递归深度：仅接受 0..5 的整数，其它值回退 fallback。 */
function depthFrom(value: unknown, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 5) return fallback;
  return value;
}

/** 解析 configured 原始三值（旧后端无深度时按 1 层）；任一三开关缺失则不返回（保持向后兼容）。 */
function configuredFrom(
  value: unknown,
): { subagentsEnabled: boolean; coordinatorMode: boolean; forkEnabled: boolean; maxSubagentDepth: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (
    typeof r.subagentsEnabled !== 'boolean' ||
    typeof r.coordinatorMode !== 'boolean' ||
    typeof r.forkEnabled !== 'boolean'
  ) {
    return undefined;
  }
  return {
    subagentsEnabled: r.subagentsEnabled,
    coordinatorMode: r.coordinatorMode,
    forkEnabled: r.forkEnabled,
    maxSubagentDepth: depthFrom(r.maxSubagentDepth, 1),
  };
}

/** 解析附件配额（字节）；两个值都必须是正数才返回。 */
function attachmentsFrom(value: unknown): { maxWorkspaceBytes: number; maxSessionBytes: number } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const a = r.maxWorkspaceBytes;
  const b = r.maxSessionBytes;
  if (typeof a !== 'number' || !Number.isFinite(a) || a <= 0 || typeof b !== 'number' || !Number.isFinite(b) || b <= 0) {
    return undefined;
  }
  return { maxWorkspaceBytes: Math.floor(a), maxSessionBytes: Math.floor(b) };
}

/** 解析 JSON 对象；空体、非 JSON、数组/标量都返回 null（由调用方决定如何降级）。 */
function parseJsonObject(raw: string): Record<string, unknown> | null {
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function interpretResponse(
  status: number,
  rawBody: string,
  withStatus: boolean,
): ReloadBackendConfigResult {
  const body = parseJsonObject(rawBody);
  const attachStatus = (result: ReloadBackendConfigResult): ReloadBackendConfigResult => {
    if (withStatus) result.httpStatus = status;
    return result;
  };

  if (status === 200) {
    if (!body) {
      return attachStatus({
        ok: false,
        error: rawBody.trim()
          ? '后端返回了无法解析的响应，配置尚未确认生效；请重启后端后再试'
          : '后端返回了空响应，配置尚未确认生效；请重启后端后再试',
      });
    }
    if (body.ok === false) {
      return attachStatus({ ok: false, error: nonEmptyString(body.error) ?? '后端拒绝了本次配置重载' });
    }
    const result: ReloadBackendConfigResult = { ok: true };
    if (body.restartRequired === true) result.restartRequired = true;
    const model = nonEmptyString(body.model);
    const provider = nonEmptyString(body.provider);
    const protocol = nonEmptyString(body.protocol);
    const permissionMode = nonEmptyString(body.permissionMode);
    if (model) result.model = model;
    if (provider) result.provider = provider;
    if (protocol) result.protocol = protocol;
    if (permissionMode) result.permissionMode = permissionMode;
    if (typeof body.subagentsEnabled === 'boolean') result.subagentsEnabled = body.subagentsEnabled;
    if (typeof body.coordinatorMode === 'boolean') result.coordinatorMode = body.coordinatorMode;
    if (typeof body.forkEnabled === 'boolean') result.forkEnabled = body.forkEnabled;
    if (body.maxSubagentDepth !== undefined) result.maxSubagentDepth = depthFrom(body.maxSubagentDepth, 1);
    const configured = configuredFrom(body.configured);
    if (configured) result.configured = configured;
    if (typeof body.hooks === 'number' && Number.isFinite(body.hooks) && body.hooks >= 0) {
      result.hooks = Math.floor(body.hooks);
    }
    const mcpServers = stringList(body.mcpServers);
    if (mcpServers) result.mcpServers = mcpServers;
    const mcpErrors = mcpErrorList(body.mcpErrors);
    if (mcpErrors && mcpErrors.length > 0) result.mcpErrors = mcpErrors;
    const attachments = attachmentsFrom(body.attachments);
    if (attachments) result.attachments = attachments;
    const sandbox = sandboxFrom(body.sandbox);
    if (sandbox) result.sandbox = sandbox;
    return attachStatus(result);
  }

  const bodyError = body ? nonEmptyString(body.error) : undefined;
  if (status === 409) {
    return attachStatus({ ok: false, error: bodyError ?? '当前有任务正在执行，请等待结束后再保存' });
  }
  if (status === 400) {
    return attachStatus({ ok: false, error: bodyError ?? '配置无效，后端拒绝了本次保存' });
  }
  return attachStatus({ ok: false, error: bodyError ?? `后端配置重载失败（HTTP ${status}）` });
}

/**
 * 通知运行中的后端重新加载 config.yaml。
 *
 * 返回语义：
 * - 200 `{"ok":true,...}` → `{ok:true, model?, provider?, protocol?, permissionMode?, subagentsEnabled?}`（配置已生效，不要重启/刷新）；
 * - 200 `{"ok":true,"restartRequired":true,...}` → `{ok:true, restartRequired:true, ...}`；
 * - 409 忙碌 / 400 参数错误 / 其它 HTTP 错误 → `{ok:false, error}`（调用方不要重启）；
 * - 连接失败/超时/后端地址为空 → `{ok:false, error: BACKEND_UNREACHABLE_ERROR}`；
 * - 200 但响应体为空或非 JSON → `{ok:false, error}`（不抛错、不挂起）。
 * - 传 `withStatus:true` 时，任何收到 HTTP 响应的结果都附带 `httpStatus`（未收到响应则没有）。
 *
 * 本函数永不 reject。
 */
export function reloadBackendConfig(
  baseUrl: string,
  token: string,
  opts: ReloadBackendConfigOptions = {},
): Promise<ReloadBackendConfigResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let endpoint: URL;
  try {
    if (!baseUrl) throw new Error('empty backend url');
    endpoint = new URL('/config/reload', baseUrl);
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') throw new Error('unsupported protocol');
  } catch {
    return Promise.resolve({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
  }

  return new Promise<ReloadBackendConfigResult>((resolve) => {
    let settled = false;
    const finish = (result: ReloadBackendConfigResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let req: ReturnType<typeof httpRequest>;
    try {
      req = httpRequest(
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            // 明确空 body：避免 Node 走 chunked，部分 Java HTTP 实现处理空 chunked body 较挑剔。
            'Content-Length': '0',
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
              finish({ ok: false, error: '后端响应过大，已中止配置重载；请重启后端后再试' });
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (oversized) return;
            finish(
              interpretResponse(
                res.statusCode ?? 0,
                Buffer.concat(chunks).toString('utf8'),
                opts.withStatus === true,
              ),
            );
          });
          res.on('error', () => {
            finish({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
          });
        },
      );
    } catch {
      finish({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
      return;
    }

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`config reload timeout after ${timeoutMs}ms`));
    });
    req.on('error', () => {
      finish({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
    });
    req.end();
  });
}
