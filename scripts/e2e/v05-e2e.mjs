#!/usr/bin/env node
/**
 * v0.5.0 E2E：凭据钥匙串、备份加密、插件信任、审计、可观测性面板与 Windows 沙箱状态。
 *
 * 通过 CDP 驱动真实 Electron/打包应用；后端 API 断言在页面上下文用 localStorage token 直连。
 *
 * 用法：
 *   node scripts/e2e/v05-e2e.mjs --app dev [--out build/e2e/v05]
 *   node scripts/e2e/start-app.mjs && node scripts/e2e/v05-e2e.mjs
 *
 * 断言：
 *   1) 发一条消息后 /metrics、/traces、/diagnostics/crash 有数据；设置→性能与观测面板渲染。
 *   2) /credentials PUT/GET/DELETE（不泄露 key；审计 credential.set/credential.delete）。
 *   3) 备份导出带密码 → .mewbackup（加密）；错误/缺失密码导入被拒；正确密码导入成功。
 *   4) 插件安装缺 trusted → 400 trust_required。
 *   5) 沙箱面板显示驱动说明；启用沙箱并保存后 /config/current 返回 job-object 实际能力。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const START_APP = path.join(REPO, 'scripts', 'e2e', 'start-app.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const opts = { cdp: null, mock: null, out: null, app: null, profile: 'e2e', keepApp: false, timeout: 90_000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--cdp': opts.cdp = next(); break;
      case '--mock': opts.mock = next(); break;
      case '--out': opts.out = next(); break;
      case '--app': opts.app = next(); break;
      case '--profile': opts.profile = next(); break;
      case '--keep-app': opts.keepApp = true; break;
      case '--timeout': opts.timeout = Number(next()); break;
      case '-h':
      case '--help':
        console.log('用法: node scripts/e2e/v05-e2e.mjs [--app dev|exe] [--out build/e2e/v05] [--cdp url] [--mock url] [--profile e2e] [--keep-app]');
        process.exit(0);
        break;
      default:
        throw new Error(`未知选项: ${arg}`);
    }
  }
  return opts;
}

function portFromUrl(url, fallback) {
  try {
    const parsed = new URL(url);
    return parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return fallback;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cdpUrl = (opts.cdp || process.env.MEWCODE_E2E_CDP || 'http://127.0.0.1:9276').replace(/\/$/, '');
  const outDir = opts.out
    ? path.resolve(REPO, opts.out)
    : path.join(REPO, 'build', 'e2e', 'v05');
  fs.mkdirSync(outDir, { recursive: true });

  let launched = false;
  if (opts.app) {
    const launchArgs = [
      START_APP,
      '--cdp-port', String(portFromUrl(cdpUrl, 9276)),
      '--mock-port', String(portFromUrl(opts.mock || 'http://127.0.0.1:19014', 19014)),
      '--profile', opts.profile,
      '--timeout', String(opts.timeout),
    ];
    if (opts.app !== 'dev') launchArgs.push('--app', opts.app);
    const started = spawnSync(process.execPath, launchArgs, { cwd: REPO, stdio: 'inherit' });
    if (started.status !== 0) {
      console.error('启动应用失败，未执行 v05 E2E。');
      process.exit(1);
    }
    launched = true;
  }

  let exitCode = 1;
  try {
    exitCode = await runV05Test({ opts, cdpUrl, outDir });
  } catch (error) {
    console.error(`[v05-e2e] 异常: ${error && error.message ? error.message : error}`);
    exitCode = 1;
  } finally {
    if (launched && !opts.keepApp) {
      spawnSync(process.execPath, [START_APP, '--stop', '--profile', opts.profile], { cwd: REPO, stdio: 'inherit' });
    }
  }
  process.exit(exitCode);
}

async function runV05Test({ opts, cdpUrl, outDir }) {
  const report = { cdp: cdpUrl, steps: {}, startedAt: new Date().toISOString() };
  let ws = null;
  let seq = 0;
  const pending = new Map();
  class AssertionFailure extends Error {}
  const assert = (cond, msg) => {
    if (!cond) throw new AssertionFailure(msg);
  };
  const step = (name, data) => {
    report.steps[name] = data;
    console.log(`[v05-e2e] ${name}:`, JSON.stringify(data));
  };
  const writeReport = () => {
    fs.writeFileSync(path.join(outDir, 'v05-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  };

  const targets = await (await fetch(`${cdpUrl}/json`, { signal: AbortSignal.timeout(5000) })).json();
  const page = targets.find((t) => t && t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:'))
    || targets.find((t) => t && t.type === 'page');
  if (!page) throw new Error(`CDP 上没有 page 目标（${cdpUrl}/json）`);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('CDP WebSocket 连接失败')); });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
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
    fs.writeFileSync(path.join(outDir, `v05-${name}.png`), Buffer.from(r.result.data, 'base64'));
  };
  const waitFor = async (fn, timeout = 25_000, label = '') => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { const v = await fn(); if (v) return v; } catch { /* retry */ }
      await sleep(200);
    }
    throw new Error(`timeout: ${label}`);
  };
  const rect = async (selector) => evalJs(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); if (!b) return null; const r = b.getBoundingClientRect(); return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  const click = async (selector) => {
    await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' }); return !!el; })()`);
    await sleep(150);
    const r = await rect(selector);
    if (!r) throw new Error(`no element ${selector}`);
    await sleep(100);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.cx, y: r.cy, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.cx, y: r.cy, button: 'left', clickCount: 1 });
    await sleep(180);
    return r;
  };
  const setInput = async (selector, value) => evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);

  // 页面上下文调用后端 API：自动携带 localStorage token；返回 status/headers/body 文本。
  const api = (method, apiPath, { body, headers = {} } = {}) => evalJs(`(async () => {
    const token = localStorage.getItem('mewcode.token') || '';
    const opts = { method: ${JSON.stringify(method)}, headers: { Authorization: 'Bearer ' + token, ...${JSON.stringify(headers)} } };
    const b = ${JSON.stringify(body === undefined ? null : body)};
    if (b !== null) {
      if (${JSON.stringify(headers['Content-Type'] || '')} === 'application/json') { opts.body = b; }
      else if (b && b.$base64) { opts.body = Uint8Array.from(atob(b.$base64), c => c.charCodeAt(0)); }
      else { opts.body = b; }
    }
    const res = await fetch(${JSON.stringify(apiPath)}, opts);
    const buf = new Uint8Array(await res.arrayBuffer());
    let text = '';
    try { text = new TextDecoder().decode(buf); } catch { /* binary */ }
    let b64 = '';
    if (buf.length <= 200000) { b64 = btoa(String.fromCharCode(...buf)); }
    return { status: res.status, contentType: res.headers.get('content-type') || '', contentDisposition: res.headers.get('content-disposition') || '', text, b64 };
  })()`);

  try {
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="composer-input"]')`), 30_000, 'app ready');
    await sleep(1000);
    step('origin', await evalJs('location.origin'));

    // 1. 发消息触发 turn/LLM span
    await setInput('[data-testid="composer-input"]', '你好，v05 E2E 检查');
    await sleep(250);
    await click('button[aria-label="发送"]');
    await waitFor(async () => {
      const text = await evalJs(`[...document.querySelectorAll('[data-testid="timeline-block"]')].map((b) => b.textContent || '').join(' ')`);
      return text.includes('已收到') ? true : null;
    }, 45_000, 'reply');
    step('chat', 'ok');

    // 2. 可观测性 API
    const metrics = await api('GET', '/metrics');
    assert(metrics.status === 200, `GET /metrics ${metrics.status}`);
    const metricsBody = JSON.parse(metrics.text);
    assert(metricsBody.enabled === true || metricsBody.enabled === false, 'metrics.enabled missing');
    step('metrics', {
      enabled: metricsBody.enabled,
      httpTotal: metricsBody.http?.total,
      toolTotal: metricsBody.tools?.total,
      llmCalls: metricsBody.llm?.calls,
      spanCount: metricsBody.spans?.count,
    });
    assert((metricsBody.http?.total ?? 0) >= 1, 'http metrics not recorded');
    assert(metricsBody.llm && typeof metricsBody.llm.calls === 'number', 'llm metrics object missing');
    assert(metricsBody.turns && typeof metricsBody.turns.count === 'number', 'turn metrics object missing');
    assert(metricsBody.tools && typeof metricsBody.tools.total === 'number', 'tool metrics object missing');
    // 流式回复先于 loop_complete 渲染，等 run 根 span 收尾后再断言 trace 内容。
    const tracesBody = await waitFor(async () => {
      const r = await api('GET', '/traces?limit=30');
      if (r.status !== 200) return null;
      const body = JSON.parse(r.text);
      if (!Array.isArray(body.spans) || body.spans.length < 1) return null;
      return body.spans.some((s) => s.name === 'agent.run' || String(s.name).startsWith('tool ')) ? body : null;
    }, 15_000, 'agent span');
    assert(tracesBody, 'expected agent/tool span');
    step('traces', { count: tracesBody.spans.length, sample: tracesBody.spans.slice(0, 3).map((s) => s.name) });
    const crash = await api('GET', '/diagnostics/crash?limit=5');
    assert(crash.status === 200, `GET /diagnostics/crash ${crash.status}`);
    assert(JSON.parse(crash.text).ok === true, 'crash api not ok');

    // 3. 凭据（系统钥匙串/加密回退）
    const creds0 = await api('GET', '/credentials');
    assert(creds0.status === 200, `GET /credentials ${creds0.status}`);
    const creds0Body = JSON.parse(creds0.text);
    assert(typeof creds0Body.backend === 'string' && creds0Body.backend.length > 0, 'credentials backend missing');
    step('credentials.before', { backend: creds0Body.backend, stored: creds0Body.stored });
    const secret = 'sk-v05-e2e-secret-9f3a';
    const put = await api('PUT', '/credentials/v05-e2e-provider', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: secret }),
    });
    assert(put.status === 200, `PUT /credentials ${put.status} ${put.text.slice(0, 120)}`);
    assert(!put.text.includes(secret), 'PUT response leaked key');
    const creds1 = JSON.parse((await api('GET', '/credentials')).text);
    assert(Array.isArray(creds1.stored) && creds1.stored.includes('v05-e2e-provider'), 'credential not stored');
    assert(!JSON.stringify(creds1).includes(secret), 'GET /credentials leaked key');
    const del = await api('DELETE', '/credentials/v05-e2e-provider');
    assert(del.status === 200, `DELETE /credentials ${del.status}`);
    const creds2 = JSON.parse((await api('GET', '/credentials')).text);
    assert(!creds2.stored.includes('v05-e2e-provider'), 'credential not deleted');
    step('credentials', { backend: creds0Body.backend, roundtrip: 'ok' });

    // 4. 审计：credential.set / credential.delete 有记录且不含 key
    const audit = await api('GET', '/audit?limit=50');
    assert(audit.status === 200, `GET /audit ${audit.status}`);
    const auditBody = JSON.parse(audit.text);
    const entries = Array.isArray(auditBody.entries) ? auditBody.entries : [];
    const actions = entries.map((e) => e.action || e.event || e.type || '');
    assert(actions.includes('credential.set') && actions.includes('credential.delete'), `audit missing credential events: ${actions.join(',')}`);
    assert(!audit.text.includes(secret), 'audit leaked credential key');
    step('audit', { entries: entries.length, credentialEvents: actions.filter((a) => a.startsWith('credential.')) });

    // 5. 备份加密：导出带密码 → .mewbackup；错误/缺失密码被拒；正确密码导入成功
    const backupPw = 'v05-e2e-pass-123';
    const exp = await api('GET', '/backup/export?settingsOnly=true&includeConfig=true', {
      headers: { 'X-Backup-Password': backupPw },
    });
    assert(exp.status === 200, `backup export ${exp.status} ${exp.text.slice(0, 120)}`);
    assert(exp.contentDisposition.includes('.mewbackup'), `expected .mewbackup, got ${exp.contentDisposition}`);
    assert(exp.b64 && exp.b64.length > 0, 'backup export empty');
    step('backup.export', { bytes: exp.b64.length, disposition: exp.contentDisposition.split('filename=')[1] || '' });
    const importEnc = (pw) => api('POST', '/backup/import?settingsOnly=true&mode=merge', {
      headers: { 'Content-Type': 'application/octet-stream', ...(pw ? { 'X-Backup-Password': pw } : {}) },
      body: { $base64: exp.b64 },
    });
    const noPw = await importEnc('');
    assert(noPw.status === 400, `import without password should be 400, got ${noPw.status}`);
    const badPw = await importEnc('wrong-password-1');
    assert(badPw.status === 400, `import with wrong password should be 400, got ${badPw.status}`);
    const good = await importEnc(backupPw);
    assert(good.status === 200, `import with password ${good.status} ${good.text.slice(0, 120)}`);
    step('backup.import', { noPassword: noPw.status, wrongPassword: badPw.status, good: good.status });

    // 6. 插件安装信任确认
    const untrusted = await api('POST', '/plugins/install', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path.join(REPO, 'scripts'), replace: true }),
    });
    assert(untrusted.status === 400 && untrusted.text.includes('trust_required'), `expected trust_required, got ${untrusted.status} ${untrusted.text.slice(0, 120)}`);
    step('plugin.trust', { status: untrusted.status });

    // 7. UI：性能面板
    await click('[data-testid="settings-open"]');
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="settings-nav-performance"]')`), 10_000, 'settings open');
    await click('[data-testid="settings-nav-performance"]');
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="perf-metric-http"]')`), 20_000, 'performance panel');
    const perf = await evalJs(`(() => ({
      http: document.querySelector('[data-testid="perf-metric-http"]')?.textContent || '',
      llm: document.querySelector('[data-testid="perf-metric-llm"]')?.textContent || '',
      spans: document.querySelectorAll('[data-testid="perf-span"]').length,
      crash: !!document.querySelector('[data-testid="perf-crash"]'),
    }))()`);
    assert(perf.http.includes('HTTP'), `perf http card missing: ${perf.http.slice(0, 60)}`);
    assert(perf.spans >= 1, 'perf span rows empty');
    assert(perf.crash, 'crash card missing');
    step('ui.performance', { spans: perf.spans, httpCard: perf.http.replace(/\s+/g, ' ').trim().slice(0, 80) });
    await shot('performance');

    // 8. UI：沙箱面板 + 启用保存后 /config/current 返回 job-object 能力
    await click('[data-testid="settings-nav-sandbox"]');
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="settings-sandbox-platform-note"]')`), 15_000, 'sandbox panel');
    const sandboxNote = await evalJs(`document.querySelector('[data-testid="settings-sandbox-platform-note"]').textContent`);
    step('ui.sandboxNote', sandboxNote);
    const isWindows = /win/i.test(await evalJs('navigator.platform')) && !/darwin/i.test(await evalJs('navigator.platform'));
    if (isWindows) assert(sandboxNote.includes('Job Object'), `Windows sandbox note should mention Job Object: ${sandboxNote}`);
    const enabledNow = await evalJs(`document.querySelector('[data-testid="settings-sandbox-enabled"]')?.getAttribute('aria-checked') === 'true'`);
    if (!enabledNow) {
      await click('[data-testid="settings-sandbox-enabled"]');
      await sleep(200);
      await click('[data-testid="settings-sandbox-save"]');
      await waitFor(async () => {
        const r = await api('GET', '/config/current');
        return r.status === 200 && JSON.parse(r.text).sandbox?.enabled === true ? true : null;
      }, 15_000, 'sandbox save complete');
      await sleep(600);
    }
    const cfg = JSON.parse((await api('GET', '/config/current')).text);
    step('sandbox.wire', cfg.sandbox);
    if (isWindows) {
      assert(cfg.sandbox?.enabled === true, 'sandbox not enabled after save');
      assert(cfg.sandbox?.driver === 'job-object', `sandbox driver ${cfg.sandbox?.driver}`);
      assert(cfg.sandbox?.autoAllowEnforced === false, 'Windows Job Object must not enforce autoAllow');
      assert(cfg.sandbox?.filesystemRestricted === false, 'Windows Job Object must not claim FS isolation');
    }
    await shot('sandbox');

    // 9. UI：备份面板（密码字段与提示）
    await click('[data-testid="settings-nav-backup"]');
    await waitFor(() => evalJs(`!!document.querySelector('[data-testid="settings-backup"]')`), 15_000, 'backup panel');
    assert(await evalJs(`!!document.querySelector('[data-testid="backup-export-password"]')`), 'backup export password input missing');
    assert(await evalJs(`!!document.querySelector('[data-testid="backup-import-password"]')`), 'backup import password input missing');
    step('ui.backup', 'ok');
    await shot('backup');

    report.ok = true;
    writeReport();
    console.log('[v05-e2e] ALL PASS');
    return 0;
  } catch (error) {
    report.ok = false;
    report.fail = error instanceof AssertionFailure ? error.message : String(error && error.message ? error.message : error);
    writeReport();
    console.error(`[v05-e2e] FAIL: ${report.fail}`);
    try { await shot('failure'); } catch { /* ignore */ }
    return 1;
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(`[v05-e2e] 异常: ${error && error.message ? error.message : error}`);
  process.exit(1);
});
