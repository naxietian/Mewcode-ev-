#!/usr/bin/env node
/**
 * 拖拽 E2E（真实鼠标事件，经 Chrome DevTools Protocol 驱动 Electron 窗口）。
 *
 * 适配自本机验收脚本 `.cache/verify/r76-drag-e2e.mjs`：去掉硬编码 CDP/mock/输出路径，
 * 保留全部拖拽断言（侧栏、输入框、终端），并支持 `--app` 自动启动/停止应用。
 *
 * 覆盖（真实指针事件，不是合成 DOM 事件）：
 *   1. 侧栏右缘拖拽：跟手、拖拽期间不写 prefs、松手不跳变并持久化；Home 键夹到 200；双击复位 272。
 *   2. 发一条消息（工作区为空时），确认 mock LLM 的回复落到时间线。
 *   3. 输入框上缘拖拽：跟手、拖拽期间不写 prefs、松手持久化；双击复位 104。
 *   4. 终端面板：展开高度 ≥280；拖拽 1:1 跟手；拖到上限 = floor(innerHeight*0.7) 且不被 flex 压扁；
 *      松手持久化；松手后不塌；双击复位 300。
 *
 * 用法：
 *   # 先启动 app（start-app.mjs），再跑本脚本
 *   node scripts/e2e/start-app.mjs
 *   node scripts/e2e/drag-e2e.mjs [--cdp http://127.0.0.1:9276] [--mock http://127.0.0.1:19014]
 *                                 [--out build/e2e/drag] [--prompt "..."] [--help]
 *
 *   # 或一条命令：由本脚本调用 start-app.mjs 启动（默认 dev；--app 可指打包产物），跑完自动停止
 *   node scripts/e2e/drag-e2e.mjs --app desktop/release/win-unpacked/mewcode.exe --out build/e2e/drag
 *   node scripts/e2e/drag-e2e.mjs --app dev            # 等价于不传 --app，走 dev Electron
 *
 * 选项：
 *   --cdp <url>       CDP 地址（默认 MEWCODE_E2E_CDP 或 http://127.0.0.1:9276）
 *   --mock <url>      mock LLM 地址（默认 MEWCODE_E2E_MOCK 或 http://127.0.0.1:19014；用于记录请求数）
 *   --out <dir>       截图与报告输出目录（默认 MEWCODE_E2E_OUT 或 build/e2e/drag）
 *   --prompt <text>   工作区为空时发送的消息（默认「你好，请回复一句话」）
 *   --app <exe|dir|dev> 测试前自动用 start-app.mjs 启动；`dev` 表示 dev Electron；跑完自动停止
 *   --profile <name>  配合 --app：隔离 profile（默认 e2e）
 *   --keep-app        配合 --app：跑完不停止 app（排查用）
 *   --timeout <ms>    配合 --app：等待就绪超时（默认 90000）
 *   -h, --help        显示本帮助
 *
 * 退出码：0 全部断言通过；1 断言/连接失败（报告与截图仍会写出）；2 参数错误。
 * 环境要求：Node 22+（内置 WebSocket/undici fetch）；Windows 上由 start-app 启动 Electron。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const START_APP = path.join(REPO, 'scripts', 'e2e', 'start-app.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HELP = `mewcode 拖拽 E2E（侧栏 / 输入框 / 终端；真实鼠标事件经 CDP）

用法:
  node scripts/e2e/drag-e2e.mjs [选项]          针对已启动的 app 运行（建议先跑 start-app.mjs）
  node scripts/e2e/drag-e2e.mjs --app <exe|dev>  自动启动 app（start-app.mjs），跑完自动停止

选项:
  --cdp <url>        CDP 地址（默认 MEWCODE_E2E_CDP 或 http://127.0.0.1:9276）
  --mock <url>       mock LLM 地址（默认 MEWCODE_E2E_MOCK 或 http://127.0.0.1:19014）
  --out <dir>        截图与报告输出目录（默认 MEWCODE_E2E_OUT 或 build/e2e/drag）
  --prompt <text>    工作区为空时发送的消息
  --app <path|dev>   测试前自动启动（打包 exe/目录，或 dev 用 dev Electron）
  --profile <name>   配合 --app：隔离 profile（默认 e2e）
  --keep-app         配合 --app：跑完不停止 app
  --timeout <ms>     配合 --app：等待就绪超时（默认 90000）
  -h, --help         显示本帮助

断言（全部保留自 r76 验收脚本）:
  侧栏：拖拽 +100 跟手、拖拽中不写 pref、松手不跳并持久化；Home → 200；双击 → 272
  输入框：拖拽 -80 跟手、拖拽中不写 pref、松手持久化；双击 → 104
  终端：初始 ≥280；拖拽 1:1 跟手；上限 floor(innerHeight*0.7) 且不被 flex 压扁；松手持久化；双击 → 300

输出:
  <out>/drag-*.png          各关键步骤截图
  <out>/drag-report.json    步骤数据、失败原因、mock 请求数
`;

function parseArgs(argv) {
  const opts = {
    cdp: null,
    mock: null,
    out: null,
    prompt: '你好，请回复一句话',
    app: null,
    profile: 'e2e',
    keepApp: false,
    timeout: 90_000,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--cdp':
        opts.cdp = next();
        break;
      case '--mock':
        opts.mock = next();
        break;
      case '--out':
        opts.out = next();
        break;
      case '--prompt':
        opts.prompt = next();
        break;
      case '--app':
        opts.app = next();
        break;
      case '--profile':
        opts.profile = next();
        break;
      case '--keep-app':
        opts.keepApp = true;
        break;
      case '--timeout':
        opts.timeout = Number(next());
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知选项: ${arg}`);
    }
  }
  return opts;
}

function makePainter() {
  const enabled = !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return { bold: wrap('1'), dim: wrap('2'), red: wrap('31'), green: wrap('32'), yellow: wrap('33') };
}

/** 从 URL 里取端口（用于把 --cdp/--mock 转给 start-app）；取不到则用已知默认值。 */
function portFromUrl(url, fallback) {
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return fallback;
  }
}

async function main() {
  const paint = makePainter();
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误: ${error.message}\n`);
    console.error(HELP);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (typeof WebSocket === 'undefined') {
    console.error(`需要 Node 22+（内置 WebSocket）；当前 ${process.version}`);
    process.exit(2);
  }

  const cdpUrl = (opts.cdp || process.env.MEWCODE_E2E_CDP || 'http://127.0.0.1:9276').replace(/\/$/, '');
  const mockUrl = (opts.mock || process.env.MEWCODE_E2E_MOCK || 'http://127.0.0.1:19014').replace(/\/$/, '');
  const outDir = opts.out
    ? path.resolve(REPO, opts.out)
    : process.env.MEWCODE_E2E_OUT
      ? path.resolve(REPO, process.env.MEWCODE_E2E_OUT)
      : path.join(REPO, 'build', 'e2e', 'drag');
  fs.mkdirSync(outDir, { recursive: true });

  // 可选：自动启动 app + mock，跑完停止（除非 --keep-app）。
  let launched = false;
  if (opts.app) {
    const cdpPort = portFromUrl(cdpUrl, 9276);
    const mockPort = portFromUrl(mockUrl, 19014);
    const launchArgs = [
      START_APP,
      '--cdp-port',
      String(cdpPort),
      '--mock-port',
      String(mockPort),
      '--profile',
      opts.profile,
      '--timeout',
      String(opts.timeout),
    ];
    if (opts.app !== 'dev') launchArgs.push('--app', opts.app);
    const started = spawnSync(process.execPath, launchArgs, { cwd: REPO, stdio: 'inherit' });
    if (started.status !== 0) {
      console.error(paint.red('启动应用失败，未执行拖拽测试。'));
      process.exit(1);
    }
    launched = true;
  }

  let exitCode = 1;
  try {
    exitCode = await runDragTest({ opts, paint, cdpUrl, mockUrl, outDir });
  } catch (error) {
    console.error(paint.red(`[drag-e2e] 异常: ${error && error.message ? error.message : error}`));
    exitCode = 1;
  } finally {
    if (launched && !opts.keepApp) {
      spawnSync(process.execPath, [START_APP, '--stop', '--profile', opts.profile], { cwd: REPO, stdio: 'inherit' });
    } else if (launched && opts.keepApp) {
      console.log(paint.dim(`--keep-app：app 保持运行；停止用 node scripts/e2e/start-app.mjs --stop --profile ${opts.profile}`));
    }
  }
  process.exit(exitCode);
}

async function runDragTest({ opts, paint, cdpUrl, mockUrl, outDir }) {
  const report = { cdp: cdpUrl, mock: mockUrl, outDir: path.relative(REPO, outDir), steps: {}, startedAt: new Date().toISOString() };
  let ws = null;
  let seq = 0;
  const pending = new Map();

  const finishFail = (message) => {
    report.fail = message;
    try {
      fs.writeFileSync(path.join(outDir, 'drag-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch {
      /* ignore */
    }
    console.log(paint.red(`[drag-e2e] FAIL: ${message}`));
    try {
      if (ws) ws.close();
    } catch {
      /* ignore */
    }
    return 1;
  };
  const step = (name, data) => {
    report.steps[name] = data;
    console.log(`[drag-e2e] ${name}:`, JSON.stringify(data));
  };
  const assert = (cond, msg) => {
    if (!cond) throw new AssertionFailure(msg);
  };
  class AssertionFailure extends Error {}

  // ── 连接 CDP ──
  let targets;
  try {
    targets = await (await fetch(`${cdpUrl}/json`, { signal: AbortSignal.timeout(5000) })).json();
  } catch (error) {
    throw new Error(
      `无法连接 CDP ${cdpUrl}/json（${error.message}）。先执行 node scripts/e2e/start-app.mjs，或加 --app 让本脚本自动启动。`,
    );
  }
  const page =
    targets.find((t) => t && t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:')) ||
    targets.find((t) => t && t.type === 'page');
  if (!page) throw new Error(`CDP 上没有 page 目标（${cdpUrl}/json）；应用可能还没加载完 UI。`);

  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP WebSocket 连接失败'));
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, `drag-${name}.png`), Buffer.from(r.result.data, 'base64'));
  };
  const waitFor = async (fn, timeout = 25_000, label = '') => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        const v = await fn();
        if (v) return v;
      } catch {
        /* 重试直到超时 */
      }
      await sleep(200);
    }
    throw new Error(`timeout: ${label}`);
  };
  const mouse = (type, x, y, extra = {}) =>
    send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  const rect = async (selector) =>
    evalJs(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  const realClick = async (selector) => {
    const r = await rect(selector);
    if (!r) throw new Error(`no element ${selector}`);
    await sleep(150);
    await mouse('mousePressed', r.cx, r.cy);
    await mouse('mouseReleased', r.cx, r.cy);
  };
  const setInput = async (selector, value) =>
    evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  const blocks = () => evalJs(`[...document.querySelectorAll('[data-testid="timeline-block"]')].map((b) => (b.textContent || '').trim())`);
  const prefs = () => evalJs(`JSON.parse(localStorage.getItem('mewcode.prefs') || '{}')`);

  try {
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="composer-input"]')`), 30_000, 'app ready');
    await sleep(1200);
    step('origin', await evalJs(`location.origin`));
    step('viewport', await evalJs(`({ w: innerWidth, h: innerHeight })`));

    // ── 1. 侧栏拖拽（右边缘）────────────────────────────────────────────
    const aside0 = await rect('.mew-sidebar');
    const side0 = await rect('[data-testid="sidebar-resizer"]');
    assert(aside0 && side0, 'sidebar/resizer missing');
    step('sidebar.before', { width: aside0.w, resizer: side0 });
    await mouse('mousePressed', side0.cx, side0.cy);
    await mouse('mouseMoved', side0.cx + 100, side0.cy, { buttons: 1 });
    await sleep(120);
    const asideDrag = await rect('.mew-sidebar');
    const prefsDuringSide = await prefs();
    assert(asideDrag.w >= aside0.w + 95 && asideDrag.w <= aside0.w + 105, `sidebar did not follow drag live: ${asideDrag.w}`);
    assert(prefsDuringSide.sidebarWidth === undefined, 'sidebar pref wrote during drag');
    await shot('sidebar-dragging');
    await mouse('mouseReleased', side0.cx + 100, side0.cy, { buttons: 0 });
    await sleep(350);
    const asideAfter = await rect('.mew-sidebar');
    const prefsAfterSide = await prefs();
    assert(Math.abs(asideAfter.w - asideDrag.w) <= 2, 'sidebar width jumped after release');
    assert(Math.abs(prefsAfterSide.sidebarWidth - Math.round(asideDrag.w)) <= 2, `sidebar pref not persisted: ${JSON.stringify(prefsAfterSide)}`);
    step('sidebar.after', { width: asideAfter.w, pref: prefsAfterSide.sidebarWidth });

    // 键盘 + 双击复位
    await realClick('[data-testid="sidebar-resizer"]');
    await evalJs(`(() => { const el = document.querySelector('[data-testid="sidebar-resizer"]'); el.focus(); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })); return true; })()`);
    await sleep(200);
    assert(Math.round((await rect('.mew-sidebar')).w) === 200, 'sidebar Home key did not clamp to 200');
    await evalJs(`(() => { const el = document.querySelector('[data-testid="sidebar-resizer"]'); el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await sleep(250);
    assert(Math.round((await rect('.mew-sidebar')).w) === 272, 'sidebar double-click did not reset to 272');
    step('sidebar.keyboardReset', { width: (await rect('.mew-sidebar')).w });

    // ── 2. 发一条消息（确保有会话，可开启终端与输入框）─────────────────
    if ((await blocks()).length === 0) {
      await setInput('[data-testid="composer-input"]', opts.prompt);
      await sleep(250);
      await realClick('button[aria-label="发送"]');
      await waitFor(async () => ((await blocks()).length > 0 ? true : null), 45_000, 'reply');
      await sleep(800);
    }
    step('blocks', (await blocks()).length);
    try {
      const mockState = await (await fetch(`${mockUrl}/__state`, { signal: AbortSignal.timeout(1500) })).json();
      step('mock.requests', Array.isArray(mockState.requests) ? mockState.requests.length : null);
    } catch {
      step('mock.requests', null);
    }

    // ── 3. 输入框上下拖拽（上边缘手柄）──────────────────────────────────
    const input0 = await rect('[data-testid="composer-input"]');
    const handleC = await rect('[data-testid="composer-resize"]');
    assert(input0 && handleC, 'composer or resize handle missing');
    step('composer.before', { height: input0.h, handle: handleC });
    const startPrefs = await prefs();
    await mouse('mousePressed', handleC.cx, handleC.cy);
    await mouse('mouseMoved', handleC.cx, handleC.cy - 80, { buttons: 1 });
    await sleep(120);
    const inputDrag = await rect('[data-testid="composer-input"]');
    const prefsDuringComposer = await prefs();
    assert(inputDrag.h >= input0.h + 75 && inputDrag.h <= input0.h + 85, `composer did not grow live: ${input0.h} -> ${inputDrag.h}`);
    assert(prefsDuringComposer.composerHeight === startPrefs.composerHeight, 'composer pref wrote during drag');
    await shot('composer-dragging');
    await mouse('mouseReleased', handleC.cx, handleC.cy - 80, { buttons: 0 });
    await sleep(350);
    const prefsAfterComposer = await prefs();
    const inputAfter = await rect('[data-testid="composer-input"]');
    assert(Math.abs(inputAfter.h - inputDrag.h) <= 2, `composer height jumped after release: ${inputAfter.h} vs ${inputDrag.h}`);
    assert(Math.abs(prefsAfterComposer.composerHeight - Math.round(inputDrag.h)) <= 2, `composer pref not persisted: ${JSON.stringify(prefsAfterComposer)}`);
    step('composer.after', { height: inputAfter.h, pref: prefsAfterComposer.composerHeight });

    // 双击复位 104
    await evalJs(`(() => { const el = document.querySelector('[data-testid="composer-resize"]'); el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await sleep(300);
    const inputReset = await rect('[data-testid="composer-input"]');
    assert(Math.round(inputReset.h) === 104, `composer double-click reset failed: ${inputReset.h}`);
    step('composer.reset', { height: inputReset.h });

    // ── 4. 终端：展开、拖拽跟手、最大高度不被压扁、松手持久化 ───────────
    await realClick('[data-testid="toggle-terminal"]');
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="terminal-panel"]')`), 15_000, 'terminal open');
    await sleep(1400);
    const term0 = await rect('[data-testid="terminal-panel"]');
    const termHandle = await rect('[data-testid="terminal-resize"]');
    const termData0 = await evalJs(`document.querySelector('[data-testid="terminal-panel"]').getAttribute('data-height')`);
    assert(term0 && termHandle, 'terminal panel/handle missing');
    step('terminal.before', { height: term0.h, dataHeight: termData0, handle: termHandle });
    assert(Math.round(term0.h) >= 280, `terminal rendered too short at open: ${term0.h}`);

    const maxTerminal = Math.floor((await evalJs('innerHeight')) * 0.7);
    await mouse('mousePressed', termHandle.cx, termHandle.cy);
    await mouse('mouseMoved', termHandle.cx, termHandle.cy - 160, { buttons: 1 });
    await sleep(150);
    const termDrag = await rect('[data-testid="terminal-panel"]');
    const termDataDrag = await evalJs(`document.querySelector('[data-testid="terminal-panel"]').getAttribute('data-height')`);
    assert(Math.abs(termDrag.h - (term0.h + 160)) <= 4, `terminal drag not 1:1 follow: ${term0.h} -> ${termDrag.h}`);
    assert(Math.abs(Number(termDataDrag) - (Number(termData0) + 160)) <= 2, `terminal data-height mismatch: ${termDataDrag}`);
    await shot('terminal-dragging');
    // 向上拖到极限：应能到 70vh 且真实渲染高度没有被 flex 压扁。
    await mouse('mouseMoved', termHandle.cx, 4, { buttons: 1 });
    await sleep(180);
    const termMax = await rect('[data-testid="terminal-panel"]');
    const termDataMax = await evalJs(`document.querySelector('[data-testid="terminal-panel"]').getAttribute('data-height')`);
    assert(termDataMax === String(maxTerminal), `terminal max data-height wrong: ${termDataMax} vs ${maxTerminal}`);
    assert(termMax.h >= maxTerminal - 6, `terminal was squeezed by flex layout: ${termMax.h} vs ${maxTerminal}`);
    await shot('terminal-max');
    await mouse('mouseReleased', termHandle.cx, 4, { buttons: 0 });
    await sleep(700);
    const localAfterTerm = await evalJs(`localStorage.getItem('mewcode.terminalHeight')`);
    assert(localAfterTerm === String(maxTerminal), `terminal height not persisted: ${localAfterTerm} vs ${maxTerminal}`);
    step('terminal.max', { height: termMax.h, dataHeight: termDataMax, persisted: localAfterTerm });

    // 松手后终端应保持高度（fit 不改变布局高度）。
    const termSettled = await rect('[data-testid="terminal-panel"]');
    assert(termSettled.h >= maxTerminal - 6, `terminal shrank after release/fit: ${termSettled.h}`);
    // 双击手柄复位 300。
    await evalJs(`(() => { const el = document.querySelector('[data-testid="terminal-resize"]'); el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await sleep(600);
    const termReset = await rect('[data-testid="terminal-panel"]');
    assert(Math.round(termReset.h) === 300, `terminal double-click reset failed: ${termReset.h}`);
    step('terminal.reset', { height: termReset.h });
    await shot('final');

    report.ok = true;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(outDir, 'drag-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(paint.green('[drag-e2e] ALL PASS'), paint.dim(`报告: ${path.relative(REPO, path.join(outDir, 'drag-report.json'))}`));
    ws.close();
    return 0;
  } catch (error) {
    if (error instanceof AssertionFailure) return finishFail(error.message);
    return finishFail(`异常: ${error && error.stack ? error.stack.split(/\r?\n/).slice(0, 4).join(' | ') : String(error)}`);
  }
}

main().catch((error) => {
  console.error(`[drag-e2e] 致命错误: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
