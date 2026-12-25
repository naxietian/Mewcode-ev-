/**
 * 后端进程的纯逻辑：端口选择、启动参数/环境、就绪等待、退出回收。
 * 真正 spawn 在 main.ts；这里只留可单测的部分。
 */
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { get as httpGet } from 'node:http';

export interface SpawnPlan {
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface HealthOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** 子进程还活着吗？提前退出时返回 false，waitHealthy 立刻报错而不是等满超时。 */
  isAlive?: () => boolean;
  fetchImpl?: (url: string) => Promise<{ ok: boolean; status: number }>;
  sleep?: (ms: number) => Promise<void>;
}

export interface StopOptions {
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  /** 注入点：Windows 用 taskkill /T；测试里替换成记录调用。 */
  killTree?: (pid: number) => void;
  kill?: (pid: number, signal?: NodeJS.Signals | number) => void;
  /** 等进程退出的轮询间隔。 */
  pollMs?: number;
  isAlive?: () => boolean;
  /** 强杀后等待进程真正退出的上限；Windows 上 taskkill 返回不代表进程已退出。默认 8s。 */
  exitWaitMs?: number;
  /** 注入点：等待进程退出；默认监听子进程的 exit 事件，有 isAlive 时退化为轮询。 */
  waitForExit?: (timeoutMs: number) => Promise<boolean>;
}

/** stopBackend 只需要这些；ChildProcess 与测试桩都满足。 */
export interface StoppableChild {
  pid?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  once?: (event: 'exit', listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: 'exit', listener: (...args: unknown[]) => void) => unknown;
}

export interface StopOutcome {
  /** 是否确认子进程已退出；没有可观察句柄（测试桩）时视为无需等待。 */
  exited: boolean;
  /** 等待进程退出耗掉的毫秒数。 */
  waitedMs: number;
}

const DEFAULT_EXIT_WAIT_MS = 8_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 健康检查走 node:http，而不是全局 fetch：
 * Electron 主进程的 fetch 在部分机器上会带上系统代理，127.0.0.1 被代理转发后恒失败。
 */
function httpHealth(url: string): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      res.resume();
      resolve({ ok: res.statusCode === 200, status: res.statusCode ?? 0 });
    });
    req.setTimeout(2000, () => req.destroy(new Error('health check timeout')));
    req.on('error', reject);
  });
}

/** 32 位十六进制，一次一换；同步生成，避免启动竞态。 */
export function newToken(): string {
  return randomBytes(16).toString('hex');
}

/** 取一个当前空闲的回环端口（listen 0 → 系统分配 → 立即关闭）；失败重试一次。 */
export async function pickPort(host = '127.0.0.1'): Promise<number> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await pickPortOnce(host);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('no free port');
}

function pickPortOnce(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no port assigned'))));
    });
  });
}

export function buildSpawnPlan(opts: {
  jarPath: string;
  port: number;
  token: string;
  baseEnv?: NodeJS.ProcessEnv;
  /** 后端 user.home：配置/会话/记忆都落在这个目录下，用来绕开被锁的用户目录。 */
  userHome?: string;
  /**
   * 后端的 java.io.tmpdir。
   * 现场机器上安全软件会拦 Electron/JVM 写用户目录（含 %TEMP%），
   * pty4j/JNA 启动终端时要把 jnidispatch.dll / winpty-agent.exe 解到临时目录，
   * 解压失败终端就直接不可用。这里固定到一个已通过写探测的目录。
   */
  tempDir?: string;
}): SpawnPlan {
  const env: NodeJS.ProcessEnv = { ...(opts.baseEnv ?? process.env), MEWCODE_REMOTE_TOKEN: opts.token };
  const args = ['-jar', opts.jarPath, `--remote=:${opts.port}`];
  if (opts.userHome) args.unshift(`-Duser.home=${opts.userHome}`);
  if (opts.tempDir) args.unshift(`-Djava.io.tmpdir=${opts.tempDir}`);
  return { args, env };
}

export function backendUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** 轮询 /healthz，直到 200；子进程退出或超时则抛错。 */
export async function waitHealthy(
  baseUrl: string,
  opts: HealthOptions = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const intervalMs = opts.intervalMs ?? 250;
  const fetchImpl = opts.fetchImpl ?? ((url: string) => httpHealth(url));
  const sleep = opts.sleep ?? defaultSleep;
  const isAlive = opts.isAlive ?? (() => true);
  const deadline = Date.now() + timeoutMs;
  let lastError = '';

  while (Date.now() < deadline) {
    if (!isAlive()) throw new Error(`后端进程提前退出：${lastError || '无输出'}`);
    try {
      const res = await fetchImpl(`${baseUrl}/healthz`);
      if (res.ok || res.status === 200) return;
      lastError = `HTTP ${res.status}`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
    await sleep(intervalMs);
  }
  throw new Error(`后端 ${timeoutMs}ms 内未就绪（最后一次：${lastError || '无响应'}）`);
}

function hasExited(child: StoppableChild): boolean {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

/**
 * 等子进程真正退出。
 * Windows 上 taskkill /T /F 只是把终止请求交出去就立刻返回，java 进程可能还活着；
 * 必须等 child 的 exit 事件（或超时）才能开始下一次启动，否则新旧进程会抢同一端口/配置。
 */
function waitChildExit(
  child: StoppableChild,
  opts: StopOptions,
  timeoutMs: number,
): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  if (opts.waitForExit) return opts.waitForExit(timeoutMs);
  if (typeof child.once === 'function') {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (exited: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        child.removeListener?.('exit', onExit);
        resolve(exited);
      };
      const onExit = (): void => finish(true);
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      child.once!('exit', onExit);
    });
  }
  if (opts.isAlive) {
    const isAlive = opts.isAlive;
    const pollMs = opts.pollMs ?? 100;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    return (async () => {
      while (Date.now() < deadline) {
        if (!isAlive()) return true;
        await defaultSleep(pollMs);
      }
      return !isAlive();
    })();
  }
  // 既没有 exit 事件也没有存活探测（例如测试桩）：无从等待，按已结束处理。
  return Promise.resolve(true);
}

/**
 * 先礼后兵：SIGTERM → 5s → SIGKILL；Windows 直接 taskkill /T /F。
 * 两种情况都会等到进程真正退出（或等待超时）才返回；不抛错，超时由 outcome.exited=false 表示。
 */
export async function stopBackend(
  child: StoppableChild,
  opts: StopOptions = {},
): Promise<StopOutcome> {
  const started = Date.now();
  const pid = child.pid;
  if (!pid) return { exited: true, waitedMs: 0 };
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const exitWaitMs = opts.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;
  const pollMs = opts.pollMs ?? 100;
  const killTree = opts.killTree ?? ((p: number) => {
    // 延迟 require，避免测试加载 child_process 副作用
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    execFileSync('taskkill', ['/PID', String(p), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5_000,
      windowsHide: true,
    });
  });
  const kill = opts.kill ?? ((p: number, sig?: NodeJS.Signals | number) => process.kill(p, sig));
  const isAlive = opts.isAlive ?? (() => true);

  if (hasExited(child) || !isAlive()) {
    return { exited: true, waitedMs: Date.now() - started };
  }

  if (platform === 'win32') {
    try {
      killTree(pid);
    } catch {
      /* 进程可能已退出 */
    }
    const exited = await waitChildExit(child, opts, exitWaitMs);
    return { exited, waitedMs: Date.now() - started };
  }

  try {
    kill(pid, 'SIGTERM');
  } catch {
    return { exited: true, waitedMs: Date.now() - started };
  }
  if (opts.waitForExit || typeof child.once === 'function') {
    // 真实子进程：等 exit 事件；不轮询 5s，避免把正常退出拖成固定等待。
    if (await waitChildExit(child, opts, timeoutMs)) {
      return { exited: true, waitedMs: Date.now() - started };
    }
  } else if (opts.isAlive) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isAlive()) return { exited: true, waitedMs: Date.now() - started };
      await defaultSleep(pollMs);
    }
    if (!isAlive()) return { exited: true, waitedMs: Date.now() - started };
  } else {
    // 既没有 exit 事件也没有存活探测（测试桩）：发出 SIGTERM 后无从等待，按已结束处理。
    return { exited: true, waitedMs: Date.now() - started };
  }
  try {
    kill(pid, 'SIGKILL');
  } catch {
    /* 已退出 */
  }
  const exited = await waitChildExit(child, opts, exitWaitMs);
  return { exited, waitedMs: Date.now() - started };
}

/** 串行门：任务按提交顺序执行；前一个失败不阻断后续任务。 */
export type SerialGate = <T>(task: () => Promise<T>) => Promise<T>;

export function createSerialGate(): SerialGate {
  let tail: Promise<void> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = tail.then(() => task());
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

export interface LifecycleOptions {
  /** 停掉当前后端并等它真正退出；可重复调用。 */
  stop: () => Promise<void>;
  /** 启动后端；失败应自行处理或抛出由 onError 记录。 */
  start: () => Promise<void>;
  /** 当前是否已有存活后端：是则 start() 直接复用，不重复 spawn。 */
  isRunning: () => boolean;
  /** 应用是否正在退出：是则不再 spawn。 */
  isQuitting?: () => boolean;
  /** restart 失败时的回调；restart 本身不 reject，与旧 restartBackend 语义一致。 */
  onError?: (error: unknown) => void;
}

export interface BackendLifecycle {
  /** 启动（去重 + 串行）：已有启动进行中则复用同一 Promise；已运行则直接返回。 */
  start(): Promise<void>;
  /** 重启（串行 + 每次都会 stop→start）；并发调用排队执行，不会交错。 */
  restart(): Promise<void>;
}

/**
 * 后端启停协调器。所有 stop/start 都排进同一个串行门：
 * - 菜单/对话框/切换项目同时触发 restart 时不会互相穿插，也不会两个 start 各起一个 JVM；
 * - start（首次启动、窗口唤起、重试）与 restart 共用队列，不会在 stop 过程中插队 spawn；
 * - restart 前一个任务失败不会卡死后续重启。
 */
export function createBackendLifecycle(opts: LifecycleOptions): BackendLifecycle {
  const enqueue = createSerialGate();
  let starting: Promise<void> | null = null;

  const start = (): Promise<void> => {
    if (starting) return starting;
    const run = enqueue(async () => {
      if (opts.isQuitting?.()) return;
      if (opts.isRunning()) return;
      await opts.start();
    });
    let tracked: Promise<void>;
    tracked = run.finally(() => {
      if (starting === tracked) starting = null;
    });
    starting = tracked;
    return tracked;
  };

  const restart = (): Promise<void> => {
    const run = enqueue(async () => {
      if (opts.isQuitting?.()) return;
      try {
        await opts.stop();
      } catch (e) {
        opts.onError?.(e);
      }
      if (opts.isQuitting?.()) return;
      await opts.start();
    });
    return run.catch((e: unknown) => {
      opts.onError?.(e);
    });
  };

  return { start, restart };
}
