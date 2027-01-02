/**
 * 主进程：单实例 → 读配置 → 起后端（空闲端口 + 注入令牌）→ 等 /healthz → 开会话窗口。
 * 退出时先关后端再退；静态页与数据面都来自本机 jar，壳不碰协议。
 */
import { app, BrowserWindow, clipboard, dialog, Menu, nativeTheme, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  backendUrl,
  buildSpawnPlan,
  createBackendLifecycle,
  newToken,
  pickPort,
  stopBackend,
  waitHealthy,
} from './backend';
import { BACKEND_UNREACHABLE_ERROR, reloadBackendConfig } from './reload';
import { startConfigWatcher, type ConfigWatcher } from './configWatcher';
import { switchActiveModel, switchReasoningEffort } from './activeModel';
import { waitUiReady } from './ui-ready';
import { DEFAULT_CONFIG, type DesktopConfig, mergeConfig, normalizeRecent } from './config';
import { createWindow } from './window';
import { createObserveWindow, observeUrl } from './observe';
import { buildMenu } from './menu';
import { createTray } from './tray';
import { registerIpc, type ReloadConfigResult, type UpdateState } from './ipc';
import { titleBarTheme } from './titlebar';
import {
  defaultWorkspace,
  hasProviderConfig,
  isPersistedPermissionMode,
  normalizeAttachments,
  normalizeProvider,
  normalizeSandbox,
  readProviders,
  validateProviders,
  writeAdvancedConfig,
  writeAgentSettings,
  writePermissionMode,
  writeProviders,
  writeSubagentsEnabled,
  userConfigPath,
  type AttachmentQuotaSettings,
  type ProviderEntry,
  type SandboxSettings,
} from './setup';
import { fetchModels as fetchModelList } from './models';
import { prepareProvidersForSave, putCredentialHttp } from './credentials';
import { showLogWindow } from './logWindow';
import {
  applyUpdateCacheBase,
  createUpdateService,
  resolveUpdateCacheBase,
  type UpdateService,
  type UpdaterLike,
} from './updater';

// AUMID 与 electron-builder 的 appId 一致，通知/快捷方式才能归到同一个应用名下。
app.setName('mewcode');
app.setAppUserModelId('com.mewcode.desktop');

interface Backend {
  child: ChildProcess | null;
  port: number;
  token: string;
  url: string;
}

const backend: Backend = { child: null, port: 0, token: '', url: '' };
/** config.yaml 外部变更监听器：外部编辑后防抖热重载后端；退出时停止。 */
let configWatcher: ConfigWatcher | null = null;
/** 自动更新服务；未初始化前 IPC 返回 disabled 状态。 */
let updateService: UpdateService | null = null;

function noUpdateState(): UpdateState {
  return {
    phase: 'disabled',
    currentVersion: app.getVersion(),
    canCheck: false,
    error: '更新服务尚未初始化',
  };
}
const trace = (m: string): void => {
  try {
    appendFileSync(join(process.env.TEMP ?? '.', 'mewcode-trace.log'), `${new Date().toISOString()} ${m}\n`);
  } catch {
    /* ignore */
  }
};
trace(`boot argv=${process.argv.slice(1).join(' ')}`);
let config: DesktopConfig = { ...DEFAULT_CONFIG };
let mainWindow: BrowserWindow | null = null;
/** 观察窗：只读、临时级联、不持久化几何；主窗退出时一并销毁。 */
const observeWindows = new Set<BrowserWindow>();
let tray: Electron.Tray | null = null;
const BUILD_STAMP = '2026-12-10 17:05 exeico+aumid';

let quitting = false;
/** 主窗口是否已建出来：首启设置窗关闭时 window-all-closed 不能把应用退掉。 */
let mainWindowReady = false;
/** 主动停后端（重启/切换项目/改 Key）时置 true，避免把"预期退出"当成崩溃弹窗。 */
let expectingExit = false;
/** 新后端 UI 静态资源就绪等待：超过这个时间仍加载（避免把窗口永远卡住）。 */
const UI_READY_TIMEOUT_MS = 8_000;
const UI_READY_INTERVAL_MS = 250;
let runtimeHome: RuntimeHome = { dir: '', redirected: false };
/** 当前后端实际使用的工作区（resolveProjectDir 的结果）；切换项目后立即更新，供设置页回显。 */
let currentWorkspace = '';

interface RuntimeHome {
  dir: string;
  redirected: boolean;
}

/**
 * 配置/会话的 home 目录。现场出现过连 `%USERPROFILE%\.mewcode` 和
 * `%LOCALAPPDATA%\mewcode-home` 都写不进去（安全软件/受控文件夹访问拦 Electron），
 * 所以按"用户目录 → 本地应用数据 → 程序目录旁 → TEMP"逐级探测，第一个可写的胜出，
 * 再用 `-Duser.home` 让 jar 把配置/记忆/会话都放过去。
 */
function resolveRuntimeHome(): RuntimeHome {
  const candidates = [
    // 显式覆盖（免安装目录的启动器会指到仓库 .cache/mewcode-home）：
    // electron-builder 每次重打包都会清空 win-unpacked，home 放在里面就得重走设置向导。
    ...(process.env.MEWCODE_HOME ? [process.env.MEWCODE_HOME] : []),
    app.getPath('home'),
    join(process.env.LOCALAPPDATA ?? app.getPath('temp'), 'mewcode-home'),
    join(dirname(process.execPath), 'data'),
    join(process.env.TEMP ?? app.getPath('temp'), 'mewcode-home'),
  ].filter(Boolean);
  for (const [i, dir] of candidates.entries()) {
    try {
      const store = join(dir, '.mewcode');
      mkdirSync(store, { recursive: true });
      const probe = join(store, `.write-probe-${process.pid}`);
      writeFileSync(probe, 'ok');
      unlinkSync(probe);
      return { dir, redirected: i > 0 };
    } catch {
      /* 试下一个 */
    }
  }
  // 全都不行就保持用户目录：后端会明确报"配置写不进去"，比静默改路径好排查。
  return { dir: app.getPath('home'), redirected: false };
}

// 用户目录用 LOCALAPPDATA：现场的 %APPDATA%\mewcode-desktop 上出现过
// "Lock file can not be created! Error code: 5"（Roaming 被 Defender/同步工具锁住时常见），
// 会把单实例锁和日志一起搞死。Local 只在本机，避开同步目录。
// 更糟的情况是本机 %LOCALAPPDATA%\mewcode-desktop 的 ACL 只给了 Administrators 写权限
// （普通用户只有读执行），Chromium 建不了单实例锁 → 窗口永远不出现。所以先做一次写探测，
// 不可写就退到 %TEMP% 下（TEMP 一定可写，否则连系统都跑不起来）。
function writable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.write-probe-${process.pid}`);
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function pickUserDataRoot(): string {
  // 现场机器的安全软件会拦 Electron 写整个用户目录（含 %TEMP%），所以 userData 也要有
  // "程序目录旁"兜底，否则日志、窗口尺寸、lastProject 全部静默丢在不可写路径里。
  const candidates = [
    join(process.env.LOCALAPPDATA ?? '', 'mewcode-desktop'),
    join(dirname(process.execPath), 'data', 'userdata'),
    join(process.env.TEMP ?? '.', 'mewcode-desktop-data'),
  ].filter((p) => p && !p.startsWith('mewcode-desktop/'));

  for (const dir of candidates) {
    if (writable(dir)) return dir;
  }
  return candidates[0]!;
}

try {
  const override = process.env.MEWCODE_USER_DATA;
  if (override) {
    mkdirSync(override, { recursive: true });
    app.setPath('userData', resolve(override));
  } else {
    app.setPath('userData', pickUserDataRoot());
  }
} catch (e) {
  // 覆盖目录不可写（例如 MEWCODE_USER_DATA 指到 ACL 坏掉的 %TEMP%）时，退回写探测选出的目录；
  // 否则会落回默认的 %APPDATA%<name>，Chromium 单实例锁报 error 5，窗口根本起不来。
  console.error('userData override failed:', e);
  try {
    app.setPath('userData', pickUserDataRoot());
  } catch {
    /* 保持默认 */
  }
}

// 虚拟机和远程桌面里 GPU 进程常拉不起来（error_code=18 → FATAL 直接退出）。
// 这个界面不需要 GPU，启动前统一关硬件加速，走软件渲染。
app.disableHardwareAcceleration();
// 本机 Chromium 沙箱起不来（GPU/沙箱 error_code=18，进程以 0x80000003 退出）——dev 脚本早已带
// --no-sandbox，打包版没有命令行入口，这里原生重启一次补上。页面只加载回环 UI、不加载外部内容；
// 需要恢复强沙箱的机器设 MEWCODE_SANDBOX=1。
if (process.env.MEWCODE_SANDBOX !== '1' && !process.argv.includes('--no-sandbox')) {
  app.relaunch({ args: process.argv.slice(1).concat('--no-sandbox') });
  app.exit(0);
}
// 本机代理软件常把 127.0.0.1 也走了代理，导致窗口加载本机 UI 失败；壳只访问回环，直连即可。
app.commandLine.appendSwitch('no-proxy-server');
// 虚拟机和远程桌面里 GPU 进程可能拉不起来（error_code=18 → FATAL）。默认关 GPU；
// 可用 MEWCODE_GPU_SWITCHES 覆盖（逗号分隔的 Chromium 开关，调试不同机器用）。
const gpuSwitches = (process.env.MEWCODE_GPU_SWITCHES ?? 'disable-gpu,disable-gpu-compositing').split(',').filter(Boolean);
for (const name of gpuSwitches) app.commandLine.appendSwitch(name);
logLine('main', `boot switches=${gpuSwitches.join('|')} runAsNode=${process.env.ELECTRON_RUN_AS_NODE ?? ''} argv=${process.argv.slice(1).join(' ')}`);

// 启动早期崩溃也要留痕：主进程异常先写日志、同步杀掉后端进程树再退出，
// 否则异常退出会留下 java.exe 占着会话库（见 00-progress「后端孤儿进程」）。
process.on('uncaughtException', (e) => {
  try {
    const dir = join(app.getPath('userData'), 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'crash.log'), `${new Date().toISOString()} ${e.stack ?? e.message}\n`);
  } catch {
    /* ignore */
  }
  const pid = backend.child?.pid;
  if (pid) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    } catch {
      /* ignore */
    }
  }
  app.exit(1);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  logLine('main', `unhandled rejection: ${msg}`);
});

const single = app.requestSingleInstanceLock();
logLine('main', `single=${single}`);
if (!single) {
  // 第二个实例：已有实例持有锁 → 由它聚焦窗口，自己退出（AC-E8）。
  // 例外：MEWCODE_ALLOW_MULTI=1 允许再开一个窗口（开发排查 / 自动化测试用；release67 起打包版也支持）。
  logLine('main', 'single-instance lock unavailable; another instance owns it');
  if (process.env.MEWCODE_ALLOW_MULTI !== '1') {
    app.exit(0);
  } else {
    logLine('main', 'MEWCODE_ALLOW_MULTI=1: continuing as a second window');
  }
}

app.on('second-instance', () => {
  showMainWindow();
});

function userData(...parts: string[]): string {
  return join(app.getPath('userData'), ...parts);
}

function logsDir(): string {
  // 日志优先放用户数据目录（已通过写探测），TEMP 在部分机器上指向沙箱目录、写不进去。
  const dir = join(app.getPath('userData'), 'logs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 取仍然存活的窗口；窗口已关（关闭即退出）时返回 null，调用方决定要不要重开。 */
function liveWindow(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null;
}

/** 托盘/第二实例的"显示窗口"：有就聚焦，没有就按现有后端状态重开（不重复 spawn）。 */
function showMainWindow(): void {
  const win = liveWindow();
  if (!win) {
    void startBackend().catch((e: unknown) => {
      logLine('main', `show window start failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/**
 * 打开只读观察窗：挂到指定会话（后端 `GET /events?session=`），不抢主窗焦点语义。
 * 返回窗口 URL 供前端日志/回退使用；后端未就绪时返回 null。
 */
function openObserveWindow(sessionId: string): { url: string } | null {
  if (!backend.url || !backend.token) return null;
  const win = liveWindow();
  const bounds = win ? win.getBounds() : { x: 80, y: 80, width: 1280, height: 800 };
  const url = observeUrl({ baseUrl: backend.url, token: backend.token, sessionId });
  const observe = createObserveWindow(
    { baseUrl: backend.url, token: backend.token, sessionId },
    bounds,
    {
      preloadPath: join(__dirname, 'preload.js'),
      onExternal: (target) => void shell.openExternal(target),
    },
  );
  observeWindows.add(observe);
  observe.on('closed', () => {
    observeWindows.delete(observe);
    logLine('main', `observe window closed session=${sessionId}`);
  });
  logLine('main', `observe window opened session=${sessionId}`);
  return { url };
}

/**
 * 复制日志目录路径到剪贴板：不调用 Explorer / shell.openPath。
 * 本机安全软件会拦截“打开目录/文件资源管理器”，表现为 Windows“无法访问指定设备、路径或文件”；
 * 应用内日志窗（showLogsInApp）与复制路径都不经过资源管理器，稳定可用。
 */
function copyLogsPath(): { path: string } {
  const dir = logsDir();
  logLine('main', `logs copy requested dir=${dir}`);
  try {
    clipboard.writeText(dir);
  } catch (e) {
    logLine('main', `clipboard write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { path: dir };
}

/** 应用内日志快照：不依赖 Explorer/记事本。 */
function showLogsInApp(): void {
  const dir = logsDir();
  const parts: string[] = [];
  for (const name of ['main.log', 'backend.log']) {
    try {
      const text = readFileSync(join(dir, name), 'utf8');
      parts.push(`===== ${name} =====\n${text.slice(-20000)}`);
    } catch {
      parts.push(`===== ${name} =====\n(无)`);
    }
  }
  showLogWindow(parts.join('\n\n'), 'mewcode 日志（main/backend 尾部 20KB）', mainWindow);
}

function logLine(scope: string, text: string): void {
  const line = `${new Date().toISOString()} ${text}\n`;
  try {
    appendFileSync(join(logsDir(), `${scope}.log`), line);
  } catch {
    /* 日志失败不影响主流程 */
  }
  // 双写临时目录：用户目录不可写时，这是唯一能证明"JS 到底跑到哪"的痕迹。
  try {
    appendFileSync(join(process.env.TEMP ?? '.', 'mewcode-desktop-boot.log'), line);
  } catch {
    /* ignore */
  }
}

function loadConfig(): DesktopConfig {
  try {
    return mergeConfig(JSON.parse(readFileSync(userData('config.json'), 'utf8')));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(next: DesktopConfig): void {
  config = next;
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(userData('config.json'), JSON.stringify(next, null, 2), 'utf8');
  } catch {
    /* 写配置失败不致命 */
  }
}

function jarPath(): string {
  const dev = join(app.getAppPath(), '..', 'build', 'libs', 'mewcode.jar');
  return app.isPackaged ? join(process.resourcesPath, 'mewcode.jar') : dev;
}

/** 打包后优先用 jlink 出来的精简 JRE；开发态用 PATH 里的 java。 */
function javaPath(): string {
  const bundled = join(process.resourcesPath, 'runtime', 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  return app.isPackaged && existsSync(bundled) ? bundled : (process.env.MEWCODE_JAVA || 'java');
}

function hasProjectConfig(dir: string): boolean {
  return hasProviderConfig(dir);
}

/**
 * 后端 cwd：打包版固定用工作区（用户主目录或上次项目），不再要求项目本身带 config.yaml；
 * 开发态仍用仓库根目录。用户配置在 ~/.mewcode/config.yaml，后端自己会读。
 */
async function resolveProjectDir(): Promise<string> {
  const home = runtimeHome.dir;
  const override = process.env.MEWCODE_PROJECT;
  if (override && hasProjectConfig(override)) {
    saveConfig({ ...config, lastProject: override });
    currentWorkspace = override;
    return override;
  }
  if (!app.isPackaged) {
    const repo = join(app.getAppPath(), '..');
    if (hasProjectConfig(repo)) {
      currentWorkspace = repo;
      return repo;
    }
  }
  // 配置在用户目录，cwd 用独立工作区；上次项目是真实项目时沿用，避免把文件写进主目录。
  const last = config.lastProject;
  const ws = last && last !== home ? last : (runtimeHome.redirected ? join(home, 'workspace') : defaultWorkspace(home));
  mkdirSync(ws, { recursive: true });
  currentWorkspace = ws;
  return ws;
}

/** 后端是否已有一个活着的进程（未退出）。 */
function backendAlive(): boolean {
  const child = backend.child;
  return !!child && child.exitCode === null && child.signalCode === null && !!backend.url;
}

/**
 * 重启前的停止：等旧子进程真正退出（Windows 上 taskkill 返回不代表进程已退出），再让启动继续。
 * 保留 backend.child 直到 stop 完成，这样并发触发的 shutdown 也能看到旧进程并等它退出。
 */
async function stopBackendForRestart(): Promise<void> {
  const child = backend.child;
  if (!child) {
    logLine('backend', '[backend] stop skipped: no child');
    return;
  }
  logLine('backend', `[backend] stopping pid=${child.pid ?? '-'}`);
  expectingExit = true;
  try {
    const outcome = await stopBackend(child);
    if (outcome.exited) {
      logLine('backend', `[backend] stopped pid=${child.pid ?? '-'} waited=${outcome.waitedMs}ms`);
    } else {
      logLine(
        'backend',
        `[backend] stop wait timed out pid=${child.pid ?? '-'} waited=${outcome.waitedMs}ms; continuing`,
      );
    }
  } finally {
    if (backend.child === child) backend.child = null;
    expectingExit = false;
  }
}

/**
 * 等新后端的页面与静态资源就绪，再把主窗切过去。
 * 重启场景下 GET / 与 /healthz 可能已 200 而 /assets/* 还在 404（静态资源预热竞态），
 * 直接 loadURL 会得到一份引用 404 资源的 index.html（黑屏）；这里先把 index 引用的
 * 同源 /assets/ 全部探到 200 再导航。超时只告警不阻塞，仍加载一次。
 */
async function presentBackend(): Promise<void> {
  const baseUrl = backend.url;
  const token = backend.token;
  const ui = await waitUiReady(baseUrl, {
    timeoutMs: UI_READY_TIMEOUT_MS,
    intervalMs: UI_READY_INTERVAL_MS,
  });
  if (ui.ready) {
    logLine(
      'backend',
      `[backend] UI ready base=${baseUrl} attempts=${ui.attempts} assets=${ui.assets.length} elapsed=${ui.elapsedMs}ms`,
    );
  } else {
    logLine(
      'backend',
      `[backend] UI not ready after ${ui.elapsedMs}ms (${ui.pending.join('; ') || 'unknown'}); loading anyway`,
    );
  }

  const url = `${baseUrl}/?token=${token}`;
  const existing = liveWindow();
  if (existing) {
    try {
      await existing.loadURL(url);
      mainWindowReady = true;
      logLine('main', `window navigated base=${baseUrl} uiReady=${ui.ready}`);
      return;
    } catch (e) {
      // 导航偶发失败（例如 ERR_ABORTED）不代表后端失败；稍等重试一次，仍失败也只告警，不弹"后端启动失败"。
      logLine(
        'main',
        `window navigate failed base=${baseUrl}: ${e instanceof Error ? e.message : String(e)}; retrying once`,
      );
      await new Promise((r) => setTimeout(r, 300));
      if (existing.isDestroyed()) return;
      try {
        await existing.loadURL(url);
        mainWindowReady = true;
        logLine('main', `window navigated base=${baseUrl} uiReady=${ui.ready} (retry)`);
      } catch (e2) {
        logLine('main', `window navigate retry failed: ${e2 instanceof Error ? e2.message : String(e2)}`);
      }
      return;
    }
  }
  const win = createWindow(url, config.window, {
    preloadPath: join(__dirname, 'preload.js'),
    onStateChange: (state) => saveConfig({ ...config, window: state }),
    onExternal: (target) => void shell.openExternal(target),
  });
  mainWindow = win;
  mainWindowReady = true;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    logLine('main', 'window closed');
  });
  logLine('main', `window created url=${url}`);
  win.once('show', () => logLine('main', 'window shown'));
  win.webContents.on('did-finish-load', () => logLine('main', 'page loaded'));
  win.webContents.on('did-fail-load', (_e, code, desc) => logLine('main', `page failed ${code} ${desc}`));
}

/**
 * 真正启动一个后端进程（只在 backendLifecycle 的串行门内被调用，不会并发）。
 * 成功返回时新后端的 UI 已就绪并已让窗口导航/新建。
 */
async function startBackendUnlocked(): Promise<void> {
  if (quitting) return;
  let stderrTail = '';
  let exitReported = false;
  try {
    const port = await pickPort();
    const token = newToken();
    // 后端临时目录固定在 userData 下（已通过写探测）：安全软件常拦对用户目录/%TEMP% 的写入，
    // pty4j/JNA 解压原生库失败时终端会直接不可用。
    const backendTemp = join(app.getPath('userData'), 'tmp');
    try {
      mkdirSync(backendTemp, { recursive: true });
    } catch {
      /* 建不出来就让 JVM 用自己的默认临时目录 */
    }
    const plan = buildSpawnPlan({ jarPath: jarPath(), port, token, userHome: runtimeHome.dir, tempDir: backendTemp });
    // 开发态默认用仓库根目录（里面有 .mewcode/config.yaml）；打包后优先上次项目，其次用户主目录。
    // 打包后主目录通常没有 .mewcode/config.yaml，后端会直接拒绝启动（Configuration error），
    // 所以这里做一次"有没有配置"的判定，没有就弹目录选择框（只在校验通过后记住）。
    const cwd = await resolveProjectDir();
    if (quitting) return;
    logLine('backend', `spawn port=${port} jar=${jarPath()} cwd=${cwd}`);

    const child = spawn(javaPath(), plan.args, {
      cwd,
      env: plan.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let spawnError: Error | null = null;
    child.once('error', (e) => {
      spawnError = e;
      logLine('backend', `spawn error: ${e.message}`);
    });
    backend.child = child;
    backend.port = port;
    backend.token = token;
    backend.url = backendUrl(port);
    child.stdout?.on('data', (b: Buffer) => logLine('backend', b.toString('utf8').trimEnd()));
    child.stderr?.on('data', (b: Buffer) => {
      const text = b.toString('utf8');
      stderrTail = (stderrTail + text).slice(-2000);
      logLine('backend', text.trimEnd());
    });

    await waitHealthy(backend.url, {
      // 后端已把 MCP 连接放到后台线程，端口约 1.5s 绑定；这里留 45s 兜底
      // （首次运行、杀软扫描、会话库迁移都可能额外耗时）。
      timeoutMs: 45_000,
      isAlive: () => child.exitCode === null && child.signalCode === null && !spawnError,
    });

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      logLine('backend', `exit pid=${child.pid ?? '-'} code=${code ?? '-'} signal=${signal ?? '-'}`);
      // 主动重启/切换项目/改 Key 时子进程也会退出，别误报"后端崩溃"；
      // 超时后旧进程晚到的 exit 也不能当成当前后端崩溃（backend.child 已指向新进程）。
      if (quitting || expectingExit || backend.child !== child || exitReported) return;
      exitReported = true;
      void offerRestart(code).catch((e: unknown) =>
        logLine('main', `offer restart failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    };
    child.on('exit', onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      // 极少见：挂监听前就已退出（exit 事件已经发过）；补一次通知，避免漏掉崩溃提示。
      queueMicrotask(() => onExit(child.exitCode, child.signalCode));
    }

    await presentBackend();
    logLine('backend', `[backend] ready port=${port} pid=${child.pid ?? '-'} url=${backend.url}`);
  } catch (e) {
    if (quitting) {
      logLine('backend', '[backend] startup aborted: quitting');
      return;
    }
    if (exitReported) {
      // 后端在等待 UI 就绪期间退出，offerRestart 对话框已经弹出，别再叠一个"启动失败"。
      logLine('backend', '[backend] startup aborted after backend exit; restart dialog already shown');
      return;
    }
    const raw = e instanceof Error ? e.message : String(e);
    const message = stderrTail ? `${raw}\n\n后端 stderr：\n${stderrTail}` : raw;
    logLine('main', `backend failed: ${message}`);
    const win = liveWindow();
    if (win) {
      await dialog.showMessageBox(win, {
        type: 'error',
        title: '后端启动失败',
        message,
        detail: `日志：${userData('logs', 'backend.log')}`,
        buttons: ['重试', '查看日志', '退出'],
        defaultId: 0,
        cancelId: 2,
      }).then((r) => {
        if (r.response === 0) void restartBackend();
        else if (r.response === 1) showLogsInApp();
        else app.quit();
      });
    } else {
      // 这里没有可弹窗的主窗口（首启设置刚结束、或用户已关窗）。不能只弹个错误框就留在后台：
      // 那样进程会占着单实例锁且没有退出路径，下次双击直接被"已经有一个实例"挡掉。
      // 先停掉启动失败的后端（避免 java 孤儿），再提示一次并退出。
      const failed = backend.child;
      expectingExit = true;
      try {
        const out = await stopBackend(failed ?? {});
        logLine(
          'backend',
          `[backend] failed start stop pid=${failed?.pid ?? '-'} exited=${out.exited} waited=${out.waitedMs}ms`,
        );
      } catch {
        /* 停不掉也继续退出，uncaught 路径还有 taskkill 兜底 */
      } finally {
        if (backend.child === failed) backend.child = null;
        expectingExit = false;
      }
      dialog.showErrorBox('后端启动失败', message);
      quitting = true;
      app.exit(1);
    }
  }
}

/**
 * 串行化所有启停：首次启动、窗口唤起、菜单/崩溃弹窗/切换项目/改 Key 的重启都排同一队列。
 * - start 去重：并发 start 只 spawn 一次；已有存活后端则直接复用；
 * - restart：先 stop（等旧进程真正退出）再 start；前一次失败不会卡死后续重启；
 * - 退出中（quitting）不再 spawn。
 */
const backendLifecycle = createBackendLifecycle({
  stop: stopBackendForRestart,
  start: startBackendUnlocked,
  isRunning: backendAlive,
  isQuitting: () => quitting,
  onError: (e) =>
    logLine('main', `[backend] restart failed: ${e instanceof Error ? e.message : String(e)}`),
});

/** 启动（去重 + 串行）；没有存活后端时才会 spawn。 */
function startBackend(): Promise<void> {
  return backendLifecycle.start();
}

async function offerRestart(code: number | null): Promise<void> {
  const win = liveWindow();
  if (!win || quitting) return;
  const r = await dialog
    .showMessageBox(win, {
      type: 'warning',
      title: '后端已停止',
      message: `后端进程退出（code=${code ?? '?'}）`,
      detail: '可以重启后端继续，日志在 ' + userData('logs', 'backend.log'),
      buttons: ['重启后端', '查看日志', '退出'],
      defaultId: 0,
      cancelId: 2,
    })
    .catch((e: unknown) => {
      // 窗口可能在弹窗期间被销毁；吞掉错误避免 unhandled rejection。
      logLine('main', `restart dialog failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
  if (!r) return;
  if (r.response === 0) {
    // 弹窗期间菜单/其他路径可能已经把后端重新拉起；此时不必再重启一次。
    if (backendAlive()) {
      logLine('backend', '[backend] restart from crash dialog skipped: backend already running');
    } else {
      void restartBackend();
    }
  } else if (r.response === 1) showLogsInApp();
  else app.quit();
}

/** 切换项目目录：更新最近项目并重启后端（cwd 变了，会话/工作区都要重来）。 */
export async function switchProject(dir: string): Promise<void> {
  saveConfig({
    ...config,
    lastProject: dir,
    recentProjects: normalizeRecent(config.recentProjects, dir),
  });
  currentWorkspace = dir;
  await restartBackend();
}

/** 导出会话：主进程弹保存框并直接写盘，绕开 Chromium 下载目录的权限限制。 */
export async function saveSessionFile(
  filename: string,
  content: string,
): Promise<{ saved: boolean; path?: string; error?: string }> {
  const parent = liveWindow();
  // 默认放"文档"，不放下载目录（部分机器 Downloads 的 ACL 会拒绝普通用户写入）
  const defaultPath = join(app.getPath('documents'), filename);
  const options = {
    title: '导出会话',
    defaultPath,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  };
  const r = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options);
  if (r.canceled || !r.filePath) {
    return { saved: false };
  }
  try {
    await fsp.writeFile(r.filePath, content, 'utf8');
    logLine('main', `export saved path=${r.filePath}`);
    return { saved: true, path: r.filePath };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logLine('main', `export failed path=${r.filePath} error=${msg}`);
    return { saved: false, error: msg };
  }
}

export async function restartBackend(): Promise<void> {
  logLine(
    'backend',
    `[backend] restart requested pid=${backend.child?.pid ?? '-'} alive=${backendAlive()} quitting=${quitting}`,
  );
  await backendLifecycle.restart();
  if (quitting) return;
  if (backendAlive()) {
    logLine(
      'backend',
      `[backend] restarted port=${backend.port} pid=${backend.child?.pid ?? '-'} url=${backend.url}`,
    );
  } else {
    logLine('backend', '[backend] restart finished without a live backend');
  }
}

/**
 * 把后端 /config/reload 返回的 mcpErrors 字符串数组归并为 `{服务名: 错误}`。
 * 后端格式通常为 `MCP server 'name': detail`；无法解析时用序号键兜底，避免丢失错误。
 */
function mcpErrorsRecord(lines: string[] | undefined): Record<string, string> | undefined {
  if (!lines || lines.length === 0) return undefined;
  const out: Record<string, string> = {};
  let fallback = 0;
  for (const line of lines) {
    const match = /^MCP server '([^']+)':\s*(.*)$/.exec(line);
    if (match) {
      out[match[1]] = match[2];
    } else {
      fallback += 1;
      out[`server-${fallback}`] = line;
    }
  }
  return out;
}

/**
 * 手动重新读取 config.yaml 并通知后端全量热重载（设置页“重新加载配置”/保存高级配置入口）。
 * 不写 config.json、不导航窗口；后端未运行时返回 BACKEND_UNREACHABLE_ERROR；
 * 409 忙碌/400 配置无效原样带明确 error；成功回显后端实际生效的配置字段。
 * `extra` 仅由保存高级配置的调用方传入：后端 /config/reload 不回显 sandbox 整段，
 * 这里用已写入的规范化值回填，保证渲染层保存后立即回显。
 */
async function reloadConfigNow(extra?: {
  sandbox?: SandboxSettings;
  attachments?: AttachmentQuotaSettings;
}): Promise<ReloadConfigResult> {
  if (!backendAlive() || !backend.url || !backend.token) {
    logLine('config', `manual reload skipped: backend not running url=${backend.url || '-'}`);
    return { ok: false, error: BACKEND_UNREACHABLE_ERROR };
  }
  try {
    const reloaded = await reloadBackendConfig(backend.url, backend.token);
    if (!reloaded.ok) {
      logLine('config', `manual reload failed: ${reloaded.error ?? 'unknown error'}`);
      return { ok: false, error: reloaded.error ?? '配置未能生效，请稍后重试' };
    }
    const permissionMode = isPersistedPermissionMode(reloaded.permissionMode)
      ? reloaded.permissionMode
      : undefined;
    const mcpErrors = mcpErrorsRecord(reloaded.mcpErrors);
    const sandbox = extra?.sandbox ?? reloaded.sandbox;
    const attachments = reloaded.attachments ?? extra?.attachments;
    const result: ReloadConfigResult = {
      ok: true,
      ...(reloaded.model ? { model: reloaded.model } : {}),
      ...(reloaded.provider ? { provider: reloaded.provider } : {}),
      ...(reloaded.protocol ? { protocol: reloaded.protocol } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(typeof reloaded.subagentsEnabled === 'boolean'
        ? { subagentsEnabled: reloaded.subagentsEnabled }
        : {}),
      ...(typeof reloaded.coordinatorMode === 'boolean'
        ? { coordinatorMode: reloaded.coordinatorMode }
        : {}),
      ...(typeof reloaded.forkEnabled === 'boolean' ? { forkEnabled: reloaded.forkEnabled } : {}),
      ...(typeof reloaded.maxSubagentDepth === 'number'
        ? { maxSubagentDepth: reloaded.maxSubagentDepth }
        : {}),
      ...(reloaded.configured ? { configured: reloaded.configured } : {}),
      ...(typeof reloaded.hooks === 'number' ? { hooks: reloaded.hooks } : {}),
      ...(reloaded.mcpServers ? { mcpServers: reloaded.mcpServers } : {}),
      ...(mcpErrors ? { mcpErrors } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(attachments ? { attachments } : {}),
    };
    if (reloaded.restartRequired) {
      // 兜底：后端明确要求重启（罕见）时才重启后端；config.json / 窗口状态不动。
      logLine(
        'config',
        `manual reload requires restart model=${reloaded.model ?? '-'} provider=${reloaded.provider ?? '-'}`,
      );
      void restartBackend();
      result.restartRequired = true;
    }
    logLine(
      'config',
      `manual reload ok model=${reloaded.model ?? '-'} provider=${reloaded.provider ?? '-'} permissionMode=${permissionMode ?? '-'} subagents=${reloaded.subagentsEnabled ?? '-'} coordinator=${reloaded.coordinatorMode ?? '-'} fork=${reloaded.forkEnabled ?? '-'} hooks=${reloaded.hooks ?? '-'} mcp=${reloaded.mcpServers?.length ?? '-'} mcpErrors=${mcpErrors ? Object.keys(mcpErrors).length : 0}`,
    );
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logLine('config', `manual reload failed: ${msg}`);
    return { ok: false, error: msg };
  }
}

async function shutdown(): Promise<void> {
  quitting = true;
  configWatcher?.stop();
  configWatcher = null;
  for (const win of observeWindows) {
    if (!win.isDestroyed()) win.destroy();
  }
  observeWindows.clear();
  const child = backend.child;
  try {
    const out = await stopBackend(child ?? {});
    if (child?.pid) {
      logLine(
        'backend',
        `[backend] shutdown stop pid=${child.pid} exited=${out.exited} waited=${out.waitedMs}ms`,
      );
    }
  } finally {
    backend.child = null;
    app.quit();
  }
}

/** 请求渲染层打开设置页的某个分组；主窗口就绪时返回 true。 */
function openInAppSettings(section: 'model' | 'logs' | 'about'): boolean {
  const win = liveWindow();
  if (!win || !mainWindowReady) return false;
  win.webContents.send('settings:open-section', section);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  logLine('main', `settings section requested=${section}`);
  return true;
}

/** 菜单“模型服务…”：在主窗口的设置弹窗里打开模型页（首启欢迎页也使用同一入口）。 */
function openModelSettings(): void {
  if (openInAppSettings('model')) return;
  // 渲染层可能还在加载：短延迟重试几次，仍失败则等窗口就绪后由设置按钮/菜单再次触发。
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    if (openInAppSettings('model') || attempts >= 5) clearInterval(timer);
  }, 400);
}

app.whenReady().then(async () => {
  logLine('main', 'ready');
  try {
    config = loadConfig();
    runtimeHome = resolveRuntimeHome();
    // 外观跟随配置；前端用 prefers-color-scheme（Mantine auto），由 nativeTheme 驱动。
    nativeTheme.themeSource = config.themeSource;
    logLine('main', `home dir=${runtimeHome.dir} redirected=${runtimeHome.redirected} theme=${config.themeSource}`);
    registerIpc({
      selectProject: async () => {
        const parent = liveWindow();
        const options = { title: '选择项目目录', properties: ['openDirectory', 'createDirectory'] as const };
        const r = parent
          ? await dialog.showOpenDialog(parent, { ...options, properties: [...options.properties] })
          : await dialog.showOpenDialog({ ...options, properties: [...options.properties] });
        if (!r.canceled && r.filePaths[0]) await switchProject(r.filePaths[0]);
      },
      switchProject,
      recentProjects: () => config.recentProjects,
      copyLogsPath: () => copyLogsPath(),
      viewLogs: () => showLogsInApp(),
      openSetup: () => openModelSettings(),
      getConfig: () => ({
        providers: readProviders(runtimeHome.dir),
        home: runtimeHome.dir,
        logsDir: logsDir(),
        configPath: userConfigPath(runtimeHome.dir),
        userData: app.getPath('userData'),
        workspace: currentWorkspace || config.lastProject || '',
        version: app.getVersion(),
        platform: process.platform,
        backendUrl: backend.url,
      }),
      saveConfig: async (providers: ProviderEntry[]) => {
        try {
          const normalized = providers.map((p) => normalizeProvider(p));
          const problem = validateProviders(normalized);
          if (problem) return { ok: false, error: problem };
          // 兜底：若仍带明文 apiKey（前端未先存入钥匙串），先 PUT 到后端凭据存储，成功后再剥离明文写盘；
          // PUT 失败/后端不可达则中止保存，避免明文落到 config.yaml。错误信息不含密钥。
          const prepared = await prepareProvidersForSave(normalized, (providerId, apiKey) =>
            putCredentialHttp(backend.url, backend.token, providerId, apiKey),
          );
          if (!prepared.ok) {
            logLine('config', `providers save aborted: ${prepared.error}`);
            return { ok: false, error: prepared.error };
          }
          for (const warning of prepared.warnings) logLine('credentials', warning);
          const persisted = prepared.providers;
          writeProviders(runtimeHome.dir, persisted);
          logLine('config', `providers saved count=${persisted.length} active=${persisted[0]?.name ?? '-'}`);
          // 优先让运行中的后端热重载：成功则既不重启也不刷新页面。
          // 后端未运行/连不上时 config.yaml 已写好，返回明确提示且不导航窗口。
          if (!backendAlive() || !backend.url || !backend.token) {
            logLine('config', `config not reloaded: backend not running url=${backend.url || '-'}`);
            return { ok: false, error: BACKEND_UNREACHABLE_ERROR };
          }
          const reloaded = await reloadBackendConfig(backend.url, backend.token);
          if (!reloaded.ok) {
            logLine('config', `config reload failed: ${reloaded.error ?? 'unknown'}`);
            return { ok: false, error: reloaded.error ?? '配置未能生效，请稍后重试' };
          }
          const model = reloaded.model ?? persisted[0]?.model;
          const provider = reloaded.provider ?? persisted[0]?.name;
          const protocol = reloaded.protocol ?? persisted[0]?.protocol;
          if (reloaded.restartRequired) {
            // 兜底：后端明确要求重启（罕见）时才走原来的重启/导航路径。
            logLine(
              'config',
              `config reload requires restart model=${model ?? '-'} provider=${provider ?? '-'}`,
            );
            void restartBackend();
            return {
              ok: true,
              restartRequired: true,
              ...(model ? { model } : {}),
              ...(provider ? { provider } : {}),
            };
          }
          logLine('config', `config reloaded model=${model ?? '-'} provider=${provider ?? '-'}`);
          return {
            ok: true,
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(protocol ? { protocol } : {}),
          };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logLine('config', `providers save failed: ${msg}`);
          return { ok: false, error: msg };
        }
      },
      reloadConfig: () => reloadConfigNow(),
      setActiveModel: (model: string) =>
        switchActiveModel(model, {
          home: runtimeHome.dir,
          isBackendReady: () => backendAlive() && !!backend.url && !!backend.token,
          backendUrl: () => backend.url,
          backendToken: () => backend.token,
          log: (message) => logLine('model', message),
        }),
      setReasoningEffort: (reasoningEffort: string) =>
        switchReasoningEffort(reasoningEffort, {
          home: runtimeHome.dir,
          isBackendReady: () => backendAlive() && !!backend.url && !!backend.token,
          backendUrl: () => backend.url,
          backendToken: () => backend.token,
          log: (message) => logLine('model', message),
        }),
      savePermissionMode: (mode) => {
        try {
          const saved = writePermissionMode(runtimeHome.dir, mode);
          logLine('config', `permission mode saved=${saved}`);
          return { ok: true, permissionMode: saved };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logLine('config', `permission mode save failed: ${msg}`);
          return { ok: false, error: msg };
        }
      },
      saveSubagentsEnabled: (enabled) => {
        try {
          const saved = writeSubagentsEnabled(runtimeHome.dir, enabled);
          logLine('config', `subagents enabled=${saved}`);
          return { ok: true, enabled: saved };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logLine('config', `subagents save failed: ${msg}`);
          return { ok: false, error: msg };
        }
      },
      saveAdvancedConfig: async (patch) => {
        // 先写盘（失败不触发 reload）；writeAdvancedConfig 已做校验、原子写与 self-write 抑制。
        let savedSandbox: SandboxSettings | undefined;
        let savedAttachments: AttachmentQuotaSettings | undefined;
        try {
          writeAdvancedConfig(runtimeHome.dir, patch);
          savedSandbox = patch.sandbox ? normalizeSandbox(patch.sandbox) : undefined;
          savedAttachments = patch.attachments ? normalizeAttachments(patch.attachments) : undefined;
          const sections = [
            patch.mcpServers !== undefined ? 'mcp_servers' : '',
            patch.hooks !== undefined ? 'hooks' : '',
            patch.sandbox !== undefined ? 'sandbox' : '',
            patch.permissionMode !== undefined ? 'permission_mode' : '',
            patch.attachments !== undefined ? 'attachments' : '',
          ].filter(Boolean);
          logLine('config', `advanced config saved sections=${sections.join(',') || '-'}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logLine('config', `advanced config save failed: ${msg}`);
          return { ok: false, error: msg };
        }
        // 配置已落盘：随后让运行中的后端全量热重载，映射生效字段与 MCP 错误；
        // 后端不可达/忙碌/校验失败时返回明确 error（此时 config.yaml 已保存）。
        const result = await reloadConfigNow({
          sandbox: savedSandbox,
          attachments: savedAttachments,
        });
        return result;
      },
      setAgentSettings: async (settings) => {
        try {
          const saved = writeAgentSettings(runtimeHome.dir, settings);
          logLine(
            'config',
            `agent settings saved subagents=${saved.subagentsEnabled} coordinator=${saved.coordinatorMode} fork=${saved.forkEnabled} depth=${saved.maxSubagentDepth}`,
          );
          return { ok: true };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logLine('config', `agent settings save failed: ${msg}`);
          return { ok: false, error: msg };
        }
      },
      fetchModels: (req) => fetchModelList(req),
      getUrl: () => backend.url,
      openObserve: openObserveWindow,
      saveFile: saveSessionFile,
      applyTitleBarTheme: (dark) => {
        if (process.platform !== 'win32') return;
        const win = liveWindow();
        if (win && typeof win.setTitleBarOverlay === 'function') {
          win.setTitleBarOverlay(titleBarTheme(dark));
        }
      },
      getUpdateState: () => updateService?.getState() ?? noUpdateState(),
      checkForUpdates: (manual) => updateService?.check(manual) ?? Promise.resolve(noUpdateState()),
      downloadUpdate: () => updateService?.download() ?? Promise.resolve(noUpdateState()),
      installUpdate: () => updateService?.install() ?? false,
    });
    // 监听 ~/.mewcode：外部编辑 config.yaml（手动改文件 / Hooks / MCP / 审批模式等）后
    // 防抖 350ms 调后端 /config/reload 免重启生效；自身写盘由 configSelfWrite 抑制；不碰 config.json。
    configWatcher = startConfigWatcher({
      home: runtimeHome.dir,
      getBackend: () =>
        backendAlive() && backend.url && backend.token
          ? { baseUrl: backend.url, token: backend.token }
          : null,
      log: (message) => logLine('config', message),
    });
    MenuSet();
    // 自动更新：打包版启动后延迟检查一次（不下载、不打断）；MEWCODE_UPDATE_FEED 可覆盖更新源。
    // 更新缓存默认放 userData/update-cache，避免受限机器写 %LOCALAPPDATA% 失败。
    applyUpdateCacheBase(
      autoUpdater as unknown as UpdaterLike,
      resolveUpdateCacheBase(app.getPath('userData')),
    );
    updateService = createUpdateService({
      updater: autoUpdater as unknown as UpdaterLike,
      currentVersion: app.getVersion(),
      packaged: app.isPackaged,
      feedUrl: process.env.MEWCODE_UPDATE_FEED?.trim() || undefined,
      autoCheck: process.env.MEWCODE_UPDATE_AUTOCHECK !== '0',
      checkDelayMs: Number(process.env.MEWCODE_UPDATE_CHECK_DELAY_MS ?? 6000) || 6000,
      log: (message) => logLine('update', message),
      onState: (state) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('updater:state', state);
        }
      },
    });
    updateService.start();
    // 首启不再弹独立设置窗：后端允许无 provider 启动，由欢迎页的“配置模型服务”进入
    // 应用内设置 → 模型服务（Reasonix 风格）。桌面端首次保存配置后会重启后端，配置生效。
    logLine('main', 'starting backend');
    await startBackend();

    if (!tray) {
      tray = createTray(
        {
          show: showMainWindow,
          reload: () => liveWindow()?.webContents.reload(),
          viewLogs: showLogsInApp,
          quit: () => void shutdown(),
        },
        (m) => logLine('main', m),
      );
    }
    // Windows 11 偶尔会把新建托盘图标吞掉；2 秒后若 bounds 仍为 0 就重建一次。
    setTimeout(() => {
      if (!tray) return;
      const b = tray.getBounds();
      logLine('main', `tray bounds x=${b.x} y=${b.y} w=${b.width} h=${b.height} aumid=com.mewcode.desktop`);
      if (b.width === 0) {
        tray.destroy();
        tray = createTray(
          {
            show: showMainWindow,
            reload: () => liveWindow()?.webContents.reload(),
            viewLogs: showLogsInApp,
            quit: () => void shutdown(),
          },
          (m) => logLine('main', `recreate: ${m}`),
        );
        const b2 = tray.getBounds();
        logLine('main', `tray recreated bounds w=${b2.width} h=${b2.height}`);
      }
    }, 2000);

    app.on('activate', () => {
      showMainWindow();
    });
  } catch (e) {
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    logLine('main', `startup failed: ${msg}`);
    dialog.showErrorBox('mewcode 启动失败', `${msg}\n\n日志：${userData('logs', 'main.log')}`);
    app.exit(1);
  }
});

function MenuSet(): void {
  const menu = buildMenu({
    onSelectProject: async () => {
      const parent = liveWindow();
      const options = { title: '选择项目目录', properties: ['openDirectory'] as const };
      const r = parent
        ? await dialog.showOpenDialog(parent, { ...options, properties: [...options.properties] })
        : await dialog.showOpenDialog({ ...options, properties: [...options.properties] });
      if (!r.canceled && r.filePaths[0]) await switchProject(r.filePaths[0]);
    },
    onSetupApiKey: () => openModelSettings(),
    onRestartBackend: () => void restartBackend(),
    onOpenLogs: () => {
      copyLogsPath();
    },
    onViewLogs: () => showLogsInApp(),
    onTestTray: () => {
      logLine('main', `tray test requested tray=${tray ? 'yes' : 'no'}`);
      tray?.displayBalloon({ title: 'mewcode', content: '托盘测试：看到这个气泡说明托盘已注册' });
    },
    onQuit: () => void shutdown(),
    version: app.getVersion(),
    onCheckUpdate: () => {
      void updateService?.check(true);
      openInAppSettings('about');
    },
    themeSource: config.themeSource,
    onSetTheme: (themeSource) => {
      config = { ...config, themeSource };
      saveConfig(config);
      nativeTheme.themeSource = themeSource;
      MenuSet();
      logLine('main', `theme=${themeSource}`);
    },
  });
  Menu.setApplicationMenu(menu);
}

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  void shutdown();
});

app.on('window-all-closed', () => {
  // 关闭主窗口即退出；但首启设置窗关闭时主窗口还没建，不能在这里退出（否则填完 Key 就"没有弹窗"了）。
  if (!quitting && mainWindowReady) void shutdown();
});
