#!/usr/bin/env node
/**
 * E2E 应用启动器（dev Electron 或打包产物）+ mock LLM + 隔离工作区/用户数据。
 *
 * 适配自本机验收脚本 `.cache/verify/r75-start.mjs`：去掉硬编码路径与端口，支持参数化
 * app（dev / 打包 exe）、CDP 端口、mock 端口、profile 与输出目录，并带 `--stop` / `--status`。
 *
 * 启动后进程保持运行（detached），PID/端口/目录写入 `<out>/state.json`，供 `--stop` 或后续脚本清理。
 * 每次启动默认清理该 profile 的 workspace / userdata / 插件目录，保证 E2E 从干净状态开始
 * （localStorage 里的侧栏宽度、输入框高度、终端高度等会被重置）；`--keep-data` 可保留。
 *
 * 用法：
 *   node scripts/e2e/start-app.mjs [--app <exe|dir>] [--cdp-port 9276] [--mock-port 19014]
 *                                  [--profile e2e] [--out <dir>] [--timeout 90000]
 *                                  [--keep-data] [--skip-mock] [--help]
 *   node scripts/e2e/start-app.mjs --stop   [--profile e2e | --out <dir>]
 *   node scripts/e2e/start-app.mjs --status [--profile e2e | --out <dir>]
 *
 * 先决条件（dev 模式，默认）：
 *   1. `cd frontend && npm run build`      构建前端产物（会被打进 jar）
 *   2. `./gradlew shadowJar`               产出 build/libs/mewcode.jar（E2E 后端靠它起服务）
 *   3. `cd desktop && npm run build`       编译 desktop/dist/main.js（Electron 入口）
 *   打包模式（`--app`）：`cd desktop && npm run pack`，默认产物在 desktop/release/win-unpacked/mewcode.exe。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HELP = `mewcode E2E 应用启动器（dev Electron / 打包产物 + mock LLM）

用法:
  node scripts/e2e/start-app.mjs [选项]          启动并等待就绪，进程保持运行
  node scripts/e2e/start-app.mjs --stop          停止上次启动的 app + mock
  node scripts/e2e/start-app.mjs --status        查看运行状态

选项:
  --app <exe|dir>    打包产物可执行文件或所在目录；默认用 desktop 的 dev Electron
  --cdp-port <n>     Chrome DevTools Protocol 端口（默认 MEWCODE_E2E_CDP_PORT 或 9276）
  --mock-port <n>    mock LLM 端口（默认 MEWCODE_E2E_MOCK_PORT 或 19014）
  --profile <name>   隔离运行目录名，位于 build/e2e/<name>（默认 e2e）
  --out <dir>        日志与 state.json 的输出目录（默认 build/e2e/<profile>）
  --timeout <ms>     等待就绪超时（默认 90000）
  --keep-data        保留 workspace/userdata/插件目录（默认每次清理）
  --skip-mock        不启动内置 mock（假设 --mock-port 上已有服务）
  --stop             停止 state.json 记录的进程，清理状态文件
  --status           打印 state.json 与实时可连性（app 页面可达则退出 0）
  -h, --help         显示本帮助

产物:
  <out>/app.log     Electron 主进程 stdout/stderr
  <out>/mock.log    mock LLM 日志
  <out>/state.json  端口、PID、隔离目录（--stop 读它）
  build/e2e/<profile>/{workspace,home,userdata}  隔离的工作区/用户目录/Electron 数据目录

启动完成后通常接着跑:
  node scripts/e2e/drag-e2e.mjs --out build/e2e/drag
  node scripts/e2e/start-app.mjs --stop
`;

function parseArgs(argv) {
  const opts = {
    app: null,
    cdpPort: null,
    mockPort: null,
    profile: 'e2e',
    out: null,
    timeout: 90_000,
    keepData: false,
    skipMock: false,
    stop: false,
    status: false,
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
      case '--app':
        opts.app = next();
        break;
      case '--cdp-port':
        opts.cdpPort = Number(next());
        break;
      case '--mock-port':
        opts.mockPort = Number(next());
        break;
      case '--profile':
        opts.profile = next();
        break;
      case '--out':
        opts.out = next();
        break;
      case '--timeout':
        opts.timeout = Number(next());
        break;
      case '--keep-data':
        opts.keepData = true;
        break;
      case '--skip-mock':
        opts.skipMock = true;
        break;
      case '--stop':
        opts.stop = true;
        break;
      case '--status':
        opts.status = true;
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
  return { bold: wrap('1'), dim: wrap('2'), red: wrap('31'), green: wrap('32'), yellow: wrap('33'), cyan: wrap('36') };
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

async function fetchJson(url, timeoutMs = 1500) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function cdpPage(cdpUrl) {
  const targets = await fetchJson(`${cdpUrl}/json`);
  if (!Array.isArray(targets)) return null;
  return targets.find((t) => t && t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:')) || null;
}

function readState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

/** 杀单个 PID 的整棵进程树（Electron 会派生子进程，Windows 必须 /T）。 */
function killTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* 已退出 */
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 已退出 */
      }
    }
  }, 1200).unref();
}

async function stopFromState(statePath, paint) {
  const state = readState(statePath);
  if (!state) {
    console.log(paint.dim(`没有找到 ${path.relative(REPO, statePath)}，无需停止。`));
    return 0;
  }
  const pids = [state.pids?.app, state.pids?.mock].filter((p) => Number.isInteger(p) && p > 0);
  if (pids.length === 0) {
    console.log(paint.dim('state.json 中没有 PID（可能已停止）。'));
  } else {
    // 先停 app（它会优雅停掉自己的 java 后端），再停 mock。
    for (const pid of pids) {
      console.log(paint.dim(`停止进程树 pid=${pid}...`));
      killTree(pid);
      await sleep(500);
    }
  }
  await sleep(800);
  try {
    fs.rmSync(statePath, { force: true });
  } catch {
    /* ignore */
  }
  console.log(paint.green('✔ 已停止'), paint.dim(`（如有残留 java/electron 进程，请手动结束；profile 数据保留在 ${path.relative(REPO, state.dir || 'build/e2e')}）`));
  return 0;
}

async function statusFromState(statePath, paint) {
  const state = readState(statePath);
  if (!state) {
    console.log(paint.yellow('未运行：'), `没有 ${path.relative(REPO, statePath)}（先执行 node scripts/e2e/start-app.mjs）`);
    return 1;
  }
  const cdpUrl = `http://127.0.0.1:${state.ports.cdp}`;
  const mockUrl = `http://127.0.0.1:${state.ports.mock}`;
  const page = await cdpPage(cdpUrl);
  const mock = await fetchJson(`${mockUrl}/__health`);
  const alive = (pid) => {
    if (!Number.isInteger(pid)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  console.log(paint.bold('E2E 运行状态'));
  console.log(`  profile : ${state.profile}`);
  console.log(`  app     : ${state.appMode} (${state.appPath}) · pid=${state.pids?.app} · ${alive(state.pids?.app) ? '运行中' : '已退出'}`);
  console.log(`  mock    : ${mockUrl} · pid=${state.pids?.mock ?? '-'} · ${mock ? '可达' : '不可达'}`);
  console.log(`  cdp     : ${cdpUrl} · ${page ? `页面 ${page.url}` : '无可用页面'}`);
  console.log(`  state   : ${statePath}`);
  return page ? 0 : 1;
}

/** 解析 --app：文件 / 目录 / .app 均可；找不到时给出构建提示。 */
function resolvePackagedApp(appArg) {
  const resolved = path.resolve(REPO, appArg);
  const candidates = [];
  if (/\.app$/i.test(resolved)) {
    candidates.push(path.join(resolved, 'Contents', 'MacOS', 'mewcode'));
  } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    candidates.push(
      path.join(resolved, 'mewcode.exe'),
      path.join(resolved, 'mewcode'),
      path.join(resolved, 'Contents', 'MacOS', 'mewcode'),
    );
  } else {
    candidates.push(resolved);
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(
    `找不到打包产物: ${appArg}（尝试过 ${candidates.join(', ')}）。先执行 \`cd desktop && npm run pack\`，或去掉 --app 用 dev Electron 模式。`,
  );
}

function resolveDevApp() {
  const electronPath = createRequire(path.join(REPO, 'desktop', 'package.json'))('electron');
  if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
    throw new Error(`找不到 Electron 二进制: ${electronPath}。先执行 \`cd desktop && npm ci\`。`);
  }
  const mainEntry = path.join(REPO, 'desktop', 'dist', 'main.js');
  if (!fs.existsSync(mainEntry)) {
    throw new Error(
      `找不到 ${path.relative(REPO, mainEntry)}。先执行 \`cd desktop && npm run build\`（dev 模式入口是编译后的 dist/main.js）。`,
    );
  }
  const jar = path.join(REPO, 'build', 'libs', 'mewcode.jar');
  if (!fs.existsSync(jar)) {
    throw new Error(
      `找不到 ${path.relative(REPO, jar)}。先执行 \`cd frontend && npm run build && cd .. && ./gradlew shadowJar\`（后端由该 jar 启动）。`,
    );
  }
  return electronPath;
}

function tailFile(file, lines = 25) {
  try {
    const content = fs.readFileSync(file, 'utf8').trimEnd();
    if (!content) return '';
    return content.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function main() {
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
  const cdpPort = opts.cdpPort ?? Number(process.env.MEWCODE_E2E_CDP_PORT ?? 9276);
  const mockPort = opts.mockPort ?? Number(process.env.MEWCODE_E2E_MOCK_PORT ?? 19014);
  if (!isValidPort(cdpPort) || !isValidPort(mockPort)) {
    console.error(`非法端口: cdp=${cdpPort} mock=${mockPort}`);
    process.exit(2);
  }
  if (cdpPort === mockPort) {
    console.error('--cdp-port 与 --mock-port 不能相同');
    process.exit(2);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(opts.profile)) {
    console.error(`--profile 只能包含字母数字与 ._-: ${opts.profile}`);
    process.exit(2);
  }
  const outDir = opts.out ? path.resolve(REPO, opts.out) : path.join(REPO, 'build', 'e2e', opts.profile);
  const statePath = path.join(outDir, 'state.json');
  const cdpUrl = `http://127.0.0.1:${cdpPort}`;
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  if (opts.stop) {
    stopFromState(statePath, paint).then((code) => process.exit(code));
    return;
  }
  if (opts.status) {
    statusFromState(statePath, paint).then((code) => process.exit(code));
    return;
  }

  runStart({ opts, paint, outDir, statePath, cdpPort, mockPort, cdpUrl, mockUrl }).catch((error) => {
    console.error(paint.red(`启动失败: ${error.message}`));
    process.exit(1);
  });
}

async function runStart({ opts, paint, outDir, statePath, cdpPort, mockPort, cdpUrl, mockUrl }) {
  const profileDir = path.join(REPO, 'build', 'e2e', opts.profile);
  const wsDir = path.join(profileDir, 'workspace');
  const homeDir = path.join(profileDir, 'home');
  const udDir = path.join(profileDir, 'userdata');
  const outRel = (p) => path.relative(REPO, p);

  // ── 1. 端口占用检查（避免误连旧实例；用 --stop 或换端口） ──
  const existingPage = await cdpPage(cdpUrl);
  if (existingPage) {
    throw new Error(
      `CDP 端口 ${cdpPort} 已有页面在运行（${existingPage.url}）。先执行 node scripts/e2e/start-app.mjs --stop，或换 --cdp-port。`,
    );
  }
  if (!opts.skipMock && (await fetchJson(`${mockUrl}/__health`))) {
    throw new Error(
      `mock 端口 ${mockPort} 已有服务在运行。先执行 node scripts/e2e/start-app.mjs --stop，或换 --mock-port / 加 --skip-mock。`,
    );
  }

  // ── 2. 准备 app 启动方式与隔离目录 ──
  const packagedExe = opts.app ? resolvePackagedApp(opts.app) : null;
  const devElectron = packagedExe ? null : resolveDevApp();
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  if (!opts.keepData) {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(udDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(wsDir, '.mewcode'), { recursive: true });
  fs.mkdirSync(udDir, { recursive: true });
  fs.rmSync(path.join(homeDir, '.mewcode', 'plugins'), { recursive: true, force: true });

  // 工作区配置必须含 providers（desktop 的 MEWCODE_PROJECT 识别依赖它）；指向 mock LLM。
  fs.writeFileSync(
    path.join(wsDir, '.mewcode', 'config.yaml'),
    `# 由 scripts/e2e/start-app.mjs 生成（E2E 隔离工作区配置，勿提交）。
providers:
  - name: "E2E Mock"
    protocol: openai-compat
    base_url: ${mockUrl}/v1
    api_key: mock-key
    model: mock-model
    models:
      - mock-model
    available_models:
      - mock-model
    thinking: false
    context_window: 131072
`,
    'utf8',
  );

  const logPath = (name) => path.join(outDir, name);
  const openLog = (name) => fs.openSync(logPath(name), 'w');
  const appLog = logPath('app.log');
  const mockLog = logPath('mock.log');
  let mockPid = null;
  let appPid = null;
  let appFd = null;
  let mockFd = null;

  const cleanupOnFailure = () => {
    if (appPid) killTree(appPid);
    if (mockPid) killTree(mockPid);
    try {
      fs.rmSync(statePath, { force: true });
    } catch {
      /* ignore */
    }
  };

  try {
    // ── 3. 启动 mock LLM ──
    if (!opts.skipMock) {
      mockFd = openLog('mock.log');
      const mockScript = path.join(REPO, 'scripts', 'e2e', 'mock-llm.mjs');
      const mockChild = spawn(process.execPath, [mockScript, '--port', String(mockPort)], {
        cwd: REPO,
        env: { ...process.env, MEWCODE_E2E_MOCK_PORT: String(mockPort) },
        detached: true,
        stdio: ['ignore', mockFd, mockFd],
        windowsHide: true,
      });
      mockChild.unref();
      mockPid = mockChild.pid;
      fs.closeSync(mockFd);
      mockFd = null;
      const mockDeadline = Date.now() + 10_000;
      while (Date.now() < mockDeadline) {
        if (await fetchJson(`${mockUrl}/__health`)) break;
        await sleep(200);
      }
      if (!(await fetchJson(`${mockUrl}/__health`))) {
        throw new Error(`mock LLM 未能在 ${mockPort} 端口就绪（见 ${outRel(mockLog)}）`);
      }
    }

    // ── 4. 启动 Electron app（detached） ──
    const env = {
      ...process.env,
      MEWCODE_USER_DATA: udDir,
      MEWCODE_HOME: homeDir,
      MEWCODE_PROJECT: wsDir,
      MEWCODE_ALLOW_MULTI: '1',
      MEWCODE_UPDATE_AUTOCHECK: '0',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    const spawnArgs = packagedExe
      ? ['--no-sandbox', `--remote-debugging-port=${cdpPort}`]
      : ['.', '--no-sandbox', `--remote-debugging-port=${cdpPort}`];
    const spawnCmd = packagedExe || devElectron;
    const spawnCwd = packagedExe ? path.dirname(packagedExe) : path.join(REPO, 'desktop');
    appFd = openLog('app.log');
    const appChild = spawn(spawnCmd, spawnArgs, {
      cwd: spawnCwd,
      env,
      detached: true,
      stdio: ['ignore', appFd, appFd],
      windowsHide: false,
    });
    appChild.unref();
    appPid = appChild.pid;
    fs.closeSync(appFd);
    appFd = null;

    // ── 5. 等 CDP 页面（且 mock 可达） ──
    const deadline = Date.now() + opts.timeout;
    let page = null;
    while (Date.now() < deadline) {
      page = await cdpPage(cdpUrl);
      if (page && (opts.skipMock || (await fetchJson(`${mockUrl}/__health`)))) break;
      // app 提前退出就不再干等
      if (appPid) {
        try {
          process.kill(appPid, 0);
        } catch {
          throw new Error(`Electron 进程提前退出（见 ${outRel(appLog)} 末尾）`);
        }
      }
      await sleep(700);
    }
    if (!page) {
      throw new Error(`等待 CDP 页面超时（${opts.timeout}ms，${cdpUrl}/json；见 ${outRel(appLog)}）`);
    }
    // 页面可达后给 UI 一点稳定时间（与 r75-start 一致）
    await sleep(3000);

    const state = {
      profile: opts.profile,
      outDir,
      dir: profileDir,
      wsDir,
      homeDir,
      udDir,
      ports: { cdp: cdpPort, mock: mockPort },
      pids: { app: appPid, mock: mockPid },
      appMode: packagedExe ? 'packaged' : 'dev',
      appPath: packagedExe || 'desktop (electron .)',
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    console.log(paint.green('✔ E2E 应用已就绪'));
    console.log(`  app      : ${state.appMode} · ${state.appPath} · pid=${appPid}`);
    console.log(`  cdp      : ${cdpUrl} · 页面 ${page.url}`);
    console.log(`  mock     : ${mockUrl}${mockPid ? ` · pid=${mockPid}` : '（跳过启动）'}`);
    console.log(`  workspace: ${outRel(wsDir)} · userdata: ${outRel(udDir)}`);
    console.log(`  日志     : ${outRel(appLog)} · ${outRel(mockLog)}`);
    console.log(`  state    : ${outRel(statePath)}`);
    console.log(paint.dim(`  下一步: node scripts/e2e/drag-e2e.mjs --out build/e2e/drag  →  node scripts/e2e/start-app.mjs --stop`));
  } catch (error) {
    cleanupOnFailure();
    const appTail = tailFile(appLog, 25);
    const mockTail = tailFile(mockLog, 15);
    if (appTail) console.error(paint.dim(`--- ${outRel(appLog)}（末尾）---\n${appTail}`));
    if (mockTail) console.error(paint.dim(`--- ${outRel(mockLog)}（末尾）---\n${mockTail}`));
    throw error;
  }
}

main();
