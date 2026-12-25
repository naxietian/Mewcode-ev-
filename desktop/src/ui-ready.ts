/**
 * 新后端「页面真的能渲染」检查。
 *
 * 实测重启后 / 与 /healthz 已经 200，但 /assets/index-*.js|css 还会短暂 404
 * （classpath 静态资源预热竞态）。此时把已有窗口 loadURL 到新地址，浏览器拿到
 * 一份引用 404 资源的 index.html，就会白屏/黑屏；再点一次重启时资源已热，才恢复。
 *
 * 这里在导航前把 index.html 引用的同源 /assets/ 资源全部探到 200；超时也会返回
 * （ready=false），由调用方决定仍然加载并打 warning，绝不把窗口卡死。
 */
import { get as httpGet } from 'node:http';

export interface UiFetchResponse {
  ok?: boolean;
  status: number;
  text?: string;
}

export interface UiReadyOptions {
  /** 总等待上限，默认 8s。 */
  timeoutMs?: number;
  /** 两次探测之间的间隔，默认 250ms。 */
  intervalMs?: number;
  /** 单次 HTTP 请求超时，默认 2s。 */
  requestTimeoutMs?: number;
  /** 注入点：默认走 node:http（避开主进程 fetch 的系统代理问题）。 */
  fetchImpl?: (url: string) => Promise<UiFetchResponse>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface UiReadyResult {
  ready: boolean;
  /** 探测轮数（1 次 = index + 本轮全部 asset）。 */
  attempts: number;
  elapsedMs: number;
  /** 最近一次从 index.html 提取出的同源 /assets/ 路径（保序去重）。 */
  assets: string[];
  /** 最近一轮仍未就绪的项，例如 `/assets/index-abc.js (HTTP 404)`。 */
  pending: string[];
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOk(res: UiFetchResponse): boolean {
  return res.ok === true || res.status === 200;
}

/**
 * 从 index.html 提取 <script src> / <link href> 中指向同源 /assets/ 的路径。
 * 只认 path 前缀 /assets/：favicon、外链 CDN、data: 等一律忽略，避免把无关资源当作就绪条件。
 * 返回值形如 `/assets/index-abc.js`（含 query，不含 hash），保序去重。
 */
export function extractAssetUrls(html: string, baseUrl: string): string[] {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const tagRe = /<(script|link)\b[^>]*>/gi;
  const attrRe = /(?:^|\s)(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  const seen = new Set<string>();
  const out: string[] = [];

  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(html))) {
    const tagName = tagMatch[1].toLowerCase();
    const want = tagName === 'script' ? 'src' : 'href';
    const tagText = tagMatch[0];
    attrRe.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(tagText))) {
      if (attrMatch[1].toLowerCase() !== want) continue;
      const raw = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '').trim();
      if (!raw) break;
      let resolved: URL;
      try {
        resolved = new URL(raw, base);
      } catch {
        break;
      }
      if (resolved.origin !== base.origin) break;
      if (!resolved.pathname.startsWith('/assets/')) break;
      const path = `${resolved.pathname}${resolved.search}`;
      if (!seen.has(path)) {
        seen.add(path);
        out.push(path);
      }
      break;
    }
  }
  return out;
}

/** 走 node:http 读文本；不用全局 fetch，原因同 backend.ts 的 httpHealth。 */
function httpGetText(url: string, timeoutMs: number): Promise<UiFetchResponse> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk: Buffer | string) => {
        body += chunk.toString();
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        resolve({ ok: status === 200, status, text: body });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('ui request timeout')));
    req.on('error', reject);
  });
}

/**
 * 等到新后端 index.html 与其中引用的 /assets/ 资源全部 200。
 * 轮询直到成功或 timeoutMs 用完；超时返回 ready=false 而不抛错。
 */
export async function waitUiReady(
  baseUrl: string,
  opts: UiReadyOptions = {},
): Promise<UiReadyResult> {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const intervalMs = opts.intervalMs ?? 250;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 2_000;
  const fetchImpl =
    opts.fetchImpl ?? ((url: string) => httpGetText(url, requestTimeoutMs));
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? (() => Date.now());
  const base = baseUrl.replace(/\/+$/, '');
  const started = now();
  const deadline = started + Math.max(0, timeoutMs);
  let attempts = 0;
  let assets: string[] = [];
  let pending: string[] = [];

  const checkOnce = async (): Promise<{ ok: boolean; assets: string[]; pending: string[] }> => {
    let indexRes: UiFetchResponse;
    try {
      indexRes = await fetchImpl(`${base}/`);
    } catch (e) {
      return { ok: false, assets: [], pending: [`/ (${errorMessage(e)})`] };
    }
    if (!isOk(indexRes)) {
      return { ok: false, assets: [], pending: [`/ (HTTP ${indexRes.status})`] };
    }
    const found = extractAssetUrls(indexRes.text ?? '', base);
    if (found.length === 0) return { ok: true, assets: [], pending: [] };

    const checked = await Promise.all(
      found.map(async (asset) => {
        try {
          const res = await fetchImpl(`${base}${asset}`);
          return isOk(res) ? null : `${asset} (HTTP ${res.status})`;
        } catch (e) {
          return `${asset} (${errorMessage(e)})`;
        }
      }),
    );
    const bad = checked.filter((item): item is string => item !== null);
    return { ok: bad.length === 0, assets: found, pending: bad };
  };

  for (;;) {
    attempts++;
    const result = await checkOnce();
    assets = result.assets;
    pending = result.pending;
    if (result.ok) {
      return { ready: true, attempts, elapsedMs: Math.max(0, now() - started), assets, pending: [] };
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
    if (now() >= deadline) break;
  }

  return { ready: false, attempts, elapsedMs: Math.max(0, now() - started), assets, pending };
}
