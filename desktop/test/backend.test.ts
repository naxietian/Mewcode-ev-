import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  backendUrl,
  buildSpawnPlan,
  createBackendLifecycle,
  createSerialGate,
  newToken,
  pickPort,
  stopBackend,
  waitHealthy,
} from '../src/backend';

/** 模拟 ChildProcess：有 pid / exitCode / signalCode，退出时 emit('exit')。 */
class FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  exit(code = 0, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

describe('backend（主进程纯逻辑）', () => {
  it('newToken 是 32 位十六进制且每次不同', () => {
    const a = newToken();
    const b = newToken();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it('pickPort 返回 1–65535 的端口', async () => {
    const port = await pickPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });

  it('buildSpawnPlan 注入 jar/端口/令牌，不覆盖原环境变量', () => {
    const plan = buildSpawnPlan({
      jarPath: 'D:\\app\\mewcode.jar',
      port: 4567,
      token: 'abc',
      baseEnv: { PATH: 'x' },
    });
    expect(plan.args).toEqual(['-jar', 'D:\\app\\mewcode.jar', '--remote=:4567']);
    expect(plan.env.MEWCODE_REMOTE_TOKEN).toBe('abc');
    expect(plan.env.PATH).toBe('x');
    expect(backendUrl(4567)).toBe('http://127.0.0.1:4567');
  });

  it('buildSpawnPlan 把 java.io.tmpdir 指到可写目录（终端原生库解压用）', () => {
    const plan = buildSpawnPlan({
      jarPath: 'D:\\app\\mewcode.jar',
      port: 4567,
      token: 'abc',
      userHome: 'D:\\home',
      tempDir: 'D:\\data\\tmp',
    });
    expect(plan.args).toEqual([
      '-Djava.io.tmpdir=D:\\data\\tmp',
      '-Duser.home=D:\\home',
      '-jar',
      'D:\\app\\mewcode.jar',
      '--remote=:4567',
    ]);
  });

  it('waitHealthy 等到 200 才返回', async () => {
    const seen: number[] = [];
    let n = 0;
    await waitHealthy('http://127.0.0.1:1', {
      timeoutMs: 2000,
      intervalMs: 1,
      sleep: async () => undefined,
      fetchImpl: async () => {
        seen.push(n++);
        return { ok: n >= 3, status: n >= 3 ? 200 : 502 };
      },
    });
    expect(seen).toHaveLength(3);
  });

  it('waitHealthy 在子进程提前退出时报错', async () => {
    await expect(
      waitHealthy('http://127.0.0.1:1', {
        timeoutMs: 10_000,
        intervalMs: 1,
        sleep: async () => undefined,
        isAlive: () => false,
      }),
    ).rejects.toThrow('提前退出');
  });

  it('waitHealthy 超时抛错并带最后状态', async () => {
    await expect(
      waitHealthy('http://127.0.0.1:1', {
        timeoutMs: 5,
        intervalMs: 1,
        sleep: async () => undefined,
        fetchImpl: async () => ({ ok: false, status: 500 }),
      }),
    ).rejects.toThrow('未就绪');
  });

  it('Windows 走 taskkill /T，不调 SIGTERM', async () => {
    const killTree = vi.fn();
    const kill = vi.fn();
    await stopBackend({ pid: 42 }, { platform: 'win32', killTree, kill });
    expect(killTree).toHaveBeenCalledWith(42);
    expect(kill).not.toHaveBeenCalled();
  });

  it('Linux 先 SIGTERM，进程不退再 SIGKILL', async () => {
    const signals: Array<string | number | undefined> = [];
    let alive = true;
    await stopBackend(
      { pid: 7 },
      {
        platform: 'linux',
        timeoutMs: 5,
        pollMs: 1,
        kill: (_p, s) => {
          signals.push(s);
          if (s === 'SIGTERM') setTimeout(() => (alive = false), 1);
        },
        isAlive: () => alive,
      },
    );
    expect(signals[0]).toBe('SIGTERM');
  });

  it('Windows 等子进程真正退出后才返回（taskkill 立即返回也不算完）', async () => {
    const child = new FakeChild(4242);
    const killTree = vi.fn(() => {
      // taskkill 已返回，但 java 进程稍后才真正退出。
      setTimeout(() => child.exit(1), 20);
    });
    const started = Date.now();
    const outcome = await stopBackend(child, { platform: 'win32', killTree, exitWaitMs: 500 });
    expect(killTree).toHaveBeenCalledWith(4242);
    expect(outcome.exited).toBe(true);
    expect(child.exitCode).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(10);
  });

  it('Windows 等退出超时返回 exited=false 且不抛错', async () => {
    const child = new FakeChild(9);
    const outcome = await stopBackend(child, {
      platform: 'win32',
      killTree: () => undefined,
      exitWaitMs: 25,
    });
    expect(outcome.exited).toBe(false);
    expect(outcome.waitedMs).toBeGreaterThanOrEqual(15);
  });

  it('子进程已退出时不再 taskkill，直接返回', async () => {
    const child = new FakeChild(11);
    child.exitCode = 0;
    const killTree = vi.fn();
    const outcome = await stopBackend(child, { platform: 'win32', killTree });
    expect(killTree).not.toHaveBeenCalled();
    expect(outcome.exited).toBe(true);
  });

  it('taskkill 抛错（进程可能已退出）仍等待 exit 且不 reject', async () => {
    const child = new FakeChild(13);
    const killTree = vi.fn(() => {
      setTimeout(() => child.exit(128), 5);
      throw new Error('taskkill failed');
    });
    const outcome = await stopBackend(child, { platform: 'win32', killTree, exitWaitMs: 300 });
    expect(outcome.exited).toBe(true);
    expect(child.exitCode).toBe(128);
  });

  it('非 Windows 等 exit 事件：正常退出后不再 SIGKILL', async () => {
    const child = new FakeChild(17);
    const signals: Array<string | number | undefined> = [];
    const kill = vi.fn((_pid: number, signal?: NodeJS.Signals | number) => {
      signals.push(signal);
      setTimeout(() => child.exit(0), 5);
    });
    const outcome = await stopBackend(child, {
      platform: 'linux',
      timeoutMs: 500,
      exitWaitMs: 200,
      kill,
    });
    expect(signals).toEqual(['SIGTERM']);
    expect(outcome.exited).toBe(true);
  });
});

describe('createSerialGate / createBackendLifecycle（启停串行化）', () => {
  it('串行门按提交顺序执行，前一个失败不阻断后续任务', async () => {
    const gate = createSerialGate();
    const order: string[] = [];
    const a = gate(async () => {
      order.push('a:start');
      await tick(10);
      order.push('a:end');
      return 'a';
    });
    const b = gate(async () => {
      order.push('b:start');
      await tick(1);
      order.push('b:end');
      return 'b';
    });
    await expect(a).resolves.toBe('a');
    await expect(b).resolves.toBe('b');
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);

    await expect(
      gate(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(gate(async () => 'ok')).resolves.toBe('ok');
  });

  it('并发 start 只 spawn 一次，且已运行时不重复启动', async () => {
    let runs = 0;
    let running = false;
    let release!: () => void;
    const gatePromise = new Promise<void>((r) => (release = r));
    const lifecycle = createBackendLifecycle({
      stop: async () => undefined,
      start: async () => {
        runs++;
        await gatePromise;
        running = true;
      },
      isRunning: () => running,
    });

    const p1 = lifecycle.start();
    const p2 = lifecycle.start();
    expect(p2).toBe(p1);
    release();
    await Promise.all([p1, p2]);
    expect(runs).toBe(1);

    await lifecycle.start();
    expect(runs).toBe(1);
  });

  it('并发 restart 严格按 stop→start 串行，不交错', async () => {
    const order: string[] = [];
    let running = false;
    const lifecycle = createBackendLifecycle({
      stop: async () => {
        order.push('stop:begin');
        await tick(5);
        running = false;
        order.push('stop:end');
      },
      start: async () => {
        order.push('start:begin');
        await tick(5);
        running = true;
        order.push('start:end');
      },
      isRunning: () => running,
    });

    await Promise.all([lifecycle.restart(), lifecycle.restart()]);
    expect(order).toEqual([
      'stop:begin',
      'stop:end',
      'start:begin',
      'start:end',
      'stop:begin',
      'stop:end',
      'start:begin',
      'start:end',
    ]);
  });

  it('restart 时 stop 失败仍继续 start，并回调 onError；restart 不 reject', async () => {
    const errors: string[] = [];
    let starts = 0;
    const lifecycle = createBackendLifecycle({
      stop: async () => {
        throw new Error('stop failed');
      },
      start: async () => {
        starts++;
      },
      isRunning: () => false,
      onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
    });
    await expect(lifecycle.restart()).resolves.toBeUndefined();
    expect(starts).toBe(1);
    expect(errors).toContain('stop failed');
  });

  it('restart 时 start 失败回调 onError 且不卡死下一次 restart', async () => {
    const errors: string[] = [];
    let attempts = 0;
    const lifecycle = createBackendLifecycle({
      stop: async () => undefined,
      start: async () => {
        attempts++;
        if (attempts === 1) throw new Error('start failed');
      },
      isRunning: () => false,
      onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
    });
    await expect(lifecycle.restart()).resolves.toBeUndefined();
    await expect(lifecycle.restart()).resolves.toBeUndefined();
    expect(attempts).toBe(2);
    expect(errors).toEqual(['start failed']);
  });

  it('退出中（isQuitting）不再 spawn，也不调用 stop', async () => {
    let stops = 0;
    let starts = 0;
    const lifecycle = createBackendLifecycle({
      stop: async () => {
        stops++;
      },
      start: async () => {
        starts++;
      },
      isRunning: () => false,
      isQuitting: () => true,
    });
    await lifecycle.start();
    await lifecycle.restart();
    expect(starts).toBe(0);
    expect(stops).toBe(0);
  });

  it('start 与 restart 共用队列：restart 进行中提交的 start 不会插队 spawn', async () => {
    const order: string[] = [];
    let running = false;
    let releaseStop!: () => void;
    const stopBlocked = new Promise<void>((r) => (releaseStop = r));
    const lifecycle = createBackendLifecycle({
      stop: async () => {
        order.push('stop:begin');
        await stopBlocked;
        running = false;
        order.push('stop:end');
      },
      start: async () => {
        order.push('start:begin');
        running = true;
        order.push('start:end');
      },
      isRunning: () => running,
    });

    const restarting = lifecycle.restart();
    // 等 restart 真正进入 stop。
    await tick(5);
    expect(order).toEqual(['stop:begin']);
    const starting = lifecycle.start();
    releaseStop();
    await Promise.all([restarting, starting]);
    // restart 的 start 先跑完并把 running 置真，随后排队的 start 看到已运行、不重复 spawn。
    expect(order).toEqual(['stop:begin', 'stop:end', 'start:begin', 'start:end']);
  });
});
