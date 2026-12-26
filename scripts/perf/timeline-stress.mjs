#!/usr/bin/env node
/**
 * Timeline 虚拟滚动真实浏览器压力测试（Node 24 内置 WebSocket 手写 CDP，零新依赖）。
 *
 * 用法（仓库根目录）：
 *   node scripts/perf/timeline-stress.mjs
 *   node scripts/perf/timeline-stress.mjs --counts 1000,5000 --out .cache/verify/timeline-stress.json
 *   $env:CHROME_PATH="C:\...\chrome.exe"; node scripts/perf/timeline-stress.mjs
 *
 * 流程：启动 Vite dev server（frontend）→ 启动本机 Chrome/Edge headless →
 * 打开 `frontend/src/perf/timeline-stress.html?count=N`（真实 Timeline 组件、真实布局/ResizeObserver）→
 * 采样首屏（readyAt / FCP）、DOM 节点数、挂载行数 → 逐次点击「加载更早」展开全部历史 →
 * 再采样并做约 2.5s 的 rAF 滚动帧率采样（平均 fps、p95/max 帧间隔、每帧挂载行数上下界）。
 *
 * 注意：headless Chrome 默认按 60Hz 合成器节拍跑 rAF，fps 上限约 60。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FRONTEND = join(ROOT, 'frontend');

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return process.argv[idx + 1] ?? fallback;
}

const counts = String(arg('counts', '1000,5000'))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const port = Number(arg('port', '5199'));
const cdpPort = Number(arg('cdp-port', '9333'));
const outPath = resolve(ROOT, arg('out', '.cache/verify/timeline-stress.json'));
const scrollMs = Number(arg('scroll-ms', '2500'));

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.EDGE_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      '未找到 Chrome/Edge，请设置 CHROME_PATH（例如 $env:CHROME_PATH="C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"）',
    );
  }
  return found;
}

async function waitFor(label, fn, timeoutMs = 30000, intervalMs = 120) {
  const started = Date.now();
  let lastErr;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await delay(intervalMs);
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}${lastErr ? `；最后错误：${lastErr.message}` : ''}`);
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message ?? 'CDP error'} (${msg.error.code ?? '?'})`));
        else res(msg.result);
      }
    });
  }

  async open() {
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', (e) => rej(new Error(`CDP WebSocket 连接失败：${e?.message ?? 'error'}`)), {
        once: true,
      });
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, awaitPromise = true) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown';
      throw new Error(`页面脚本执行失败：${desc}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

const SNAPSHOT_EXPR = `(() => {
  const vp = document.querySelector('[data-testid="timeline-viewport"]');
  const rows = [...document.querySelectorAll('[data-row-index]')];
  const blocks = document.querySelectorAll('[data-testid="timeline-block"]');
  const loadBtn = document.querySelector('[data-testid="timeline-load-earlier"]');
  const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null;
  const virtual = document.querySelector('[data-testid="timeline-virtual"]');
  return {
    count: window.__perf?.count ?? null,
    readyAtMs: window.__perf?.readyAt != null ? Math.round(window.__perf.readyAt) : null,
    fcpMs: fcp != null ? Math.round(fcp) : null,
    domNodes: document.querySelectorAll('*').length,
    mountedRows: rows.length,
    mountedBlocks: blocks.length,
    outlineDots: document.querySelectorAll('[data-testid="turn-outline-dot"]').length,
    virtualHeightPx: virtual ? Math.round(virtual.getBoundingClientRect().height) : null,
    scrollHeight: vp ? vp.scrollHeight : null,
    clientHeight: vp ? vp.clientHeight : null,
    scrollTop: vp ? Math.round(vp.scrollTop) : null,
    loadEarlier: loadBtn ? loadBtn.textContent.trim() : null,
  };
})()`;

const EXPAND_ALL_EXPR = `(async () => {
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
  const started = performance.now();
  let clicks = 0;
  for (let guard = 0; guard < 2000; guard += 1) {
    const btn = document.querySelector('[data-testid="timeline-load-earlier"]');
    if (!btn) break;
    const before = btn.textContent;
    btn.click();
    clicks += 1;
    for (let f = 0; f < 40; f += 1) {
      await raf();
      const cur = document.querySelector('[data-testid="timeline-load-earlier"]');
      if (!cur || cur.textContent !== before) break;
    }
  }
  await raf();
  await raf();
  return { clicks, expandAllMs: Math.round(performance.now() - started) };
})()`;

function scrollFpsExpr(durationMs) {
  return `(async () => {
    const vp = document.querySelector('[data-testid="timeline-viewport"]');
    if (!vp) throw new Error('timeline-viewport not found');
    const raf = () => new Promise((r) => requestAnimationFrame((t) => r(t)));
    vp.scrollTop = 0;
    await raf();
    await raf();
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const duration = ${Number(durationMs)};
    const gaps = [];
    const rowSamples = [];
    const started = performance.now();
    let last = started;
    await new Promise((resolvePromise) => {
      const step = (now) => {
        const t = Math.min(1, (now - started) / duration);
        // 线性扫过全部内容；每次 rAF 同时读一次 DOM 挂载行数，模拟测试采样本身的开销
        vp.scrollTop = Math.round(t * max);
        rowSamples.push(document.querySelectorAll('[data-row-index]').length);
        gaps.push(now - last);
        last = now;
        if (t < 1) requestAnimationFrame(step);
        else resolvePromise();
      };
      requestAnimationFrame(step);
    });
    const elapsed = performance.now() - started;
    const sorted = [...gaps].sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    return {
      frames: gaps.length,
      durationMs: Math.round(elapsed),
      avgFps: Number(((gaps.length / elapsed) * 1000).toFixed(1)),
      p95FrameGapMs: Number(pct(0.95).toFixed(1)),
      maxFrameGapMs: Number(Math.max(...gaps).toFixed(1)),
      mountedRowsMin: Math.min(...rowSamples),
      mountedRowsMax: Math.max(...rowSamples),
      endScrollTop: Math.round(vp.scrollTop),
      maxScrollTop: Math.round(max),
    };
  })()`;
}

/**
 * 更接近真实滚轮/触控板节奏的局部滚动：在中段 ±900px 范围内往返 2 个周期，
 * 峰值约 4500px/s（约 45 行/秒），每帧只换入/换出 0~1 行，而不是整库扫过。
 */
function localScrollFpsExpr(durationMs) {
  return `(async () => {
    const vp = document.querySelector('[data-testid="timeline-viewport"]');
    if (!vp) throw new Error('timeline-viewport not found');
    const raf = () => new Promise((r) => requestAnimationFrame((t) => r(t)));
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const center = Math.round(max / 2);
    const amplitude = Math.min(900, Math.max(0, center - 400), Math.max(0, max - center - 400));
    vp.scrollTop = center;
    await raf();
    await raf();
    const duration = ${Number(durationMs)};
    const gaps = [];
    const rowSamples = [];
    const started = performance.now();
    let last = started;
    let frame = 0;
    await new Promise((resolvePromise) => {
      const step = (now) => {
        const t = Math.min(1, (now - started) / duration);
        vp.scrollTop = Math.round(center + amplitude * Math.sin(t * Math.PI * 2 * 2));
        rowSamples.push(document.querySelectorAll('[data-row-index]').length);
        if (frame > 0) gaps.push(now - last);
        last = now;
        frame += 1;
        if (t < 1) requestAnimationFrame(step);
        else resolvePromise();
      };
      requestAnimationFrame(step);
    });
    const elapsed = performance.now() - started;
    const sorted = [...gaps].sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    return {
      frames: gaps.length,
      durationMs: Math.round(elapsed),
      avgFps: Number(((gaps.length / elapsed) * 1000).toFixed(1)),
      p95FrameGapMs: Number(pct(0.95).toFixed(1)),
      maxFrameGapMs: Number(Math.max(...gaps).toFixed(1)),
      mountedRowsMin: Math.min(...rowSamples),
      mountedRowsMax: Math.max(...rowSamples),
      sweptPx: amplitude * 4,
    };
  })()`;
}

async function main() {
  const browserPath = findBrowser();
  let vite;
  let chrome;
  let viteLog = '';
  const userDir = mkdtempSync(join(tmpdir(), 'mewcode-timeline-perf-'));
  const results = [];

  const cleanup = () => {
    try {
      chrome?.kill();
    } catch {
      /* ignore */
    }
    try {
      vite?.kill();
    } catch {
      /* ignore */
    }
    try {
      rmSync(userDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  process.on('exit', cleanup);

  try {
    // 1. Vite dev server（真实模块解析 + 真实浏览器布局）
    const viteBin = join(FRONTEND, 'node_modules', 'vite', 'bin', 'vite.js');
    if (!existsSync(viteBin)) throw new Error(`未找到 Vite：${viteBin}（先在 frontend 安装依赖）`);
    vite = spawn(
      process.execPath,
      [viteBin, '--port', String(port), '--strictPort', '--host', '127.0.0.1', '--logLevel', 'warn'],
      { cwd: FRONTEND, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    vite.stdout?.on('data', (d) => {
      viteLog += String(d);
    });
    vite.stderr?.on('data', (d) => {
      viteLog += String(d);
    });
    const pageUrl = (count) => `http://127.0.0.1:${port}/src/perf/timeline-stress.html?count=${count}`;
    await waitFor(
      `Vite dev server 就绪 (${port})`,
      async () => {
        if (vite.exitCode != null) throw new Error(`vite 提前退出（code=${vite.exitCode}）：${viteLog.slice(-800)}`);
        const res = await fetch(pageUrl(10));
        return res.ok;
      },
      40000,
      250,
    );

    // 2. headless Chrome / Edge
    chrome = spawn(
      browserPath,
      [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDir}`,
        '--window-size=1280,900',
        '--force-device-scale-factor=1',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    await waitFor(
      'Chrome 调试端口就绪',
      async () => {
        if (chrome.exitCode != null) throw new Error(`Chrome 提前退出（code=${chrome.exitCode}）`);
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        return res.ok;
      },
      25000,
      200,
    );

    for (const count of counts) {
      const target = await (
        await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })
      ).json();
      const cdp = new Cdp(target.webSocketDebuggerUrl);
      try {
        await cdp.open();
        await cdp.send('Page.navigate', { url: pageUrl(count) });
        await waitFor(
          `页面首屏完成（count=${count}）`,
          async () => (await cdp.eval('Boolean(window.__perf && window.__perf.readyAt > 0)')) === true,
          30000,
          100,
        );
        // 等两帧稳定后再采样首屏
        await cdp.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');

        const firstScreen = await cdp.eval(SNAPSHOT_EXPR);
        const expand = await cdp.eval(EXPAND_ALL_EXPR);
        const expanded = await cdp.eval(SNAPSHOT_EXPR);
        const fps = await cdp.eval(scrollFpsExpr(scrollMs));
        const afterScroll = await cdp.eval(SNAPSHOT_EXPR);
        const localFps = await cdp.eval(localScrollFpsExpr(scrollMs));

        const row = {
          count,
          firstScreen,
          expand,
          expanded,
          scrollFps: fps,
          afterScroll,
          localScrollFps: localFps,
        };
        results.push(row);
        console.log(
          `\n[${count} 块] 首屏 readyAt=${firstScreen.readyAtMs}ms fcp=${firstScreen.fcpMs}ms ` +
            `domNodes=${firstScreen.domNodes} 行=${firstScreen.mountedRows} 块=${firstScreen.mountedBlocks} ` +
            `大纲点=${firstScreen.outlineDots}`,
        );
        console.log(
          `  展开全部：clicks=${expand.clicks} 用时=${expand.expandAllMs}ms → ` +
            `domNodes=${expanded.domNodes} 行=${expanded.mountedRows} 块=${expanded.mountedBlocks} ` +
            `virtualHeight=${expanded.virtualHeightPx}px scrollHeight=${expanded.scrollHeight}px`,
        );
        console.log(
          `  滚动 ${scrollMs}ms：frames=${fps.frames} avgFps=${fps.avgFps} p95Gap=${fps.p95FrameGapMs}ms ` +
            `maxGap=${fps.maxFrameGapMs}ms 每帧挂载行=${fps.mountedRowsMin}..${fps.mountedRowsMax} ` +
            `结束 scrollTop=${fps.endScrollTop}/${fps.maxScrollTop}`,
        );
        console.log(
          `  滚到底后：domNodes=${afterScroll.domNodes} 行=${afterScroll.mountedRows} 块=${afterScroll.mountedBlocks}`,
        );
        console.log(
          `  局部往返滚动 ${scrollMs}ms（±900px×2 周期）：frames=${localFps.frames} avgFps=${localFps.avgFps} ` +
            `p95Gap=${localFps.p95FrameGapMs}ms maxGap=${localFps.maxFrameGapMs}ms ` +
            `每帧挂载行=${localFps.mountedRowsMin}..${localFps.mountedRowsMax} 扫过=${localFps.sweptPx}px`,
        );
      } finally {
        cdp.close();
        try {
          await fetch(`http://127.0.0.1:${cdpPort}/json/close/${target.id}`);
        } catch {
          /* ignore */
        }
      }
    }

    const payload = {
      generatedAt: new Date().toISOString(),
      browser: browserPath,
      viewport: '1280x900',
      scrollMs,
      results,
    };
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`\n结果已写入：${outPath}`);
  } finally {
    cleanup();
    // 给子进程一点退出时间，避免句柄悬挂
    await delay(300);
  }
}

main().catch((err) => {
  console.error(`\n[timeline-stress] 失败：${err?.stack ?? err}`);
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 500);
});
