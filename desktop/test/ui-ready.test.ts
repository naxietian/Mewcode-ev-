import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { extractAssetUrls, waitUiReady, type UiFetchResponse } from '../src/ui-ready';

const BASE = 'http://127.0.0.1:4567';

/** 假时钟：记录每次 sleep 的时长并推进 now，避免真实等待。 */
function fakeClock(): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
  advance: (ms: number) => void;
} {
  let clock = 0;
  const sleeps: number[] = [];
  return {
    now: () => clock,
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function htmlWithAssets(...assets: string[]): string {
  const tags = assets
    .map((a, i) =>
      a.endsWith('.css')
        ? `<link rel="stylesheet" crossorigin href="${a}">`
        : `<script type="module" crossorigin src="${a}"></script>`,
    )
    .join('\n');
  return `<!doctype html><html><head>${tags}</head><body><div id="root"></div></body></html>`;
}

describe('extractAssetUrls（从 index.html 提取同源 /assets/ 资源）', () => {
  it('提取 script src 与 link href，保序去重，保留 query 去掉 hash', () => {
    const html = `<!doctype html>
      <html><head>
        <link rel="icon" href="/favicon.ico">
        <link rel="stylesheet" crossorigin href="./assets/index-abc.css">
        <link rel="modulepreload" href="/assets/chunk-1.js">
        <script type="module" crossorigin src="/assets/index-def.js"></script>
        <script src="/assets/index-def.js"></script>
        <script src="/assets/other.js?v=2#ignored"></script>
      </head><body></body></html>`;
    expect(extractAssetUrls(html, BASE)).toEqual([
      '/assets/index-abc.css',
      '/assets/chunk-1.js',
      '/assets/index-def.js',
      '/assets/other.js?v=2',
    ]);
  });

  it('只认同源且 path 前缀为 /assets/ 的地址', () => {
    const html = `
      <script src="https://cdn.example.com/assets/x.js"></script>
      <script src="http://127.0.0.1:9999/assets/other-port.js"></script>
      <script src="data:text/javascript,1"></script>
      <link rel="stylesheet" href="/static/app.css">
      <link rel="stylesheet" href="//evil.example/assets/x.css">
      <script src="assets/relative.js"></script>
      <script src="/assets/ok.js"></script>
      <script src="http://127.0.0.1:4567/assets/absolute-same-origin.js"></script>`;
    expect(extractAssetUrls(html, BASE)).toEqual([
      '/assets/relative.js',
      '/assets/ok.js',
      '/assets/absolute-same-origin.js',
    ]);
  });

  it('支持单引号与无引号属性，忽略内联脚本/无 href 标签', () => {
    const html = `
      <script>console.log('inline')</script>
      <script src='/assets/single.js'></script>
      <link rel=stylesheet href=/assets/unquoted.css>
      <link rel="preload" as="font" href="/assets/font.woff2">
      <link rel="stylesheet">`;
    expect(extractAssetUrls(html, BASE)).toEqual([
      '/assets/single.js',
      '/assets/unquoted.css',
      '/assets/font.woff2',
    ]);
  });

  it('空 HTML、非法 baseUrl 返回空数组', () => {
    expect(extractAssetUrls('', BASE)).toEqual([]);
    expect(extractAssetUrls('<script src="/assets/a.js"></script>', 'not a url')).toEqual([]);
  });
});

describe('waitUiReady（导航前等待 index 与 /assets 全部 200）', () => {
  it('首页 200 但资源首次 404、重试后 200 才就绪', async () => {
    const clock = fakeClock();
    const html = htmlWithAssets('/assets/index-abc.css', '/assets/index-def.js');
    const assetHits: Record<string, number> = {};
    const fetchImpl = vi.fn(async (url: string): Promise<UiFetchResponse> => {
      if (url === `${BASE}/`) return { ok: true, status: 200, text: html };
      assetHits[url] = (assetHits[url] ?? 0) + 1;
      if (url.endsWith('.css')) return { ok: true, status: 200 };
      if (url === `${BASE}/assets/index-def.js` && assetHits[url] === 1) {
        return { ok: false, status: 404 };
      }
      return { ok: true, status: 200 };
    });

    const result = await waitUiReady(BASE, {
      timeoutMs: 2_000,
      intervalMs: 50,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(result.ready).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.assets).toEqual(['/assets/index-abc.css', '/assets/index-def.js']);
    expect(result.pending).toEqual([]);
    expect(result.elapsedMs).toBe(50);
    expect(clock.sleeps).toEqual([50]);
    expect(assetHits[`${BASE}/assets/index-def.js`]).toBe(2);
    // 第二轮里 css 也会被再次探测（全部资源每轮一起确认）。
    expect(assetHits[`${BASE}/assets/index-abc.css`]).toBe(2);
  });

  it('首页首次 404 也会重试，之后 200 且无资源即就绪', async () => {
    const clock = fakeClock();
    let indexHits = 0;
    const result = await waitUiReady(BASE, {
      timeoutMs: 1_000,
      intervalMs: 100,
      fetchImpl: async (url) => {
        if (url !== `${BASE}/`) throw new Error(`unexpected url ${url}`);
        indexHits++;
        return indexHits === 1
          ? { ok: false, status: 404 }
          : { ok: true, status: 200, text: '<!doctype html><html><body>ok</body></html>' };
      },
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(result.ready).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.assets).toEqual([]);
    expect(clock.sleeps).toEqual([100]);
  });

  it('资源一直 404：超时返回 ready=false 并带 pending，不抛错', async () => {
    const clock = fakeClock();
    const html = htmlWithAssets('/assets/index-abc.css', '/assets/missing.js');
    const result = await waitUiReady(BASE, {
      timeoutMs: 100,
      intervalMs: 40,
      fetchImpl: async (url) => {
        if (url === `${BASE}/`) return { ok: true, status: 200, text: html };
        if (url.endsWith('missing.js')) return { ok: false, status: 404 };
        return { ok: true, status: 200 };
      },
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(result.ready).toBe(false);
    expect(result.attempts).toBe(3);
    expect(result.pending).toEqual(['/assets/missing.js (HTTP 404)']);
    expect(result.assets).toEqual(['/assets/index-abc.css', '/assets/missing.js']);
    expect(result.elapsedMs).toBe(100);
    expect(clock.sleeps).toEqual([40, 40, 20]);
  });

  it('请求抛错（连接被拒）也按未就绪重试', async () => {
    const clock = fakeClock();
    let indexHits = 0;
    let assetHits = 0;
    const result = await waitUiReady(BASE, {
      timeoutMs: 500,
      intervalMs: 10,
      fetchImpl: async (url) => {
        if (url === `${BASE}/`) {
          indexHits++;
          if (indexHits === 1) throw new Error('ECONNREFUSED');
          return { ok: true, status: 200, text: htmlWithAssets('/assets/a.js') };
        }
        assetHits++;
        if (assetHits === 1) throw new Error('ECONNRESET');
        return { ok: true, status: 200 };
      },
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(result.ready).toBe(true);
    expect(result.attempts).toBe(3);
    expect(clock.sleeps).toEqual([10, 10]);
  });

  it('timeoutMs=0 仍会探测一次：成功即 ready，失败返回 attempts=1 不等待', async () => {
    const clock = fakeClock();
    const ok = await waitUiReady(`${BASE}/`, {
      timeoutMs: 0,
      fetchImpl: async () => ({ ok: true, status: 200, text: '<html></html>' }),
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(ok.ready).toBe(true);
    expect(ok.attempts).toBe(1);
    expect(clock.sleeps).toEqual([]);

    const bad = await waitUiReady(BASE, {
      timeoutMs: 0,
      fetchImpl: async () => ({ ok: false, status: 503 }),
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(bad.ready).toBe(false);
    expect(bad.attempts).toBe(1);
    expect(bad.pending).toEqual(['/ (HTTP 503)']);
  });

  it('baseUrl 末尾多余斜杠会被规范化，请求路径不出现双斜杠', async () => {
    const seen: string[] = [];
    const result = await waitUiReady(`${BASE}///`, {
      fetchImpl: async (url) => {
        seen.push(url);
        if (url === `${BASE}/`) return { ok: true, status: 200, text: htmlWithAssets('/assets/a.js') };
        return { ok: true, status: 200 };
      },
    });
    expect(result.ready).toBe(true);
    expect(seen).toEqual([`${BASE}/`, `${BASE}/assets/a.js`]);
  });

  it('默认 node:http 探测：真实服务首次资源 404、重试 200 后就绪', async () => {
    let assetHits = 0;
    const server = createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(htmlWithAssets('/assets/real.js'));
        return;
      }
      if (req.url === '/assets/real.js') {
        assetHits++;
        res.writeHead(assetHits === 1 ? 404 : 200, { 'content-type': 'text/javascript' });
        res.end('console.log(1)');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const result = await waitUiReady(`http://127.0.0.1:${port}`, {
        timeoutMs: 3_000,
        intervalMs: 20,
      });
      expect(result.ready).toBe(true);
      expect(result.attempts).toBe(2);
      expect(result.assets).toEqual(['/assets/real.js']);
      expect(assetHits).toBe(2);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });
});
