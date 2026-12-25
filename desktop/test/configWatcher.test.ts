import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isConfigSelfWriteRecent, resetConfigSelfWrite } from '../src/configSelfWrite';
import {
  startConfigWatcher,
  type ConfigWatcher,
  type ConfigWatcherOptions,
  type WatchedConfigBackend,
} from '../src/configWatcher';
import type { ReloadBackendConfigResult } from '../src/reload';
import { userConfigPath, writeProviders } from '../src/setup';

const BACKEND: WatchedConfigBackend = { baseUrl: 'http://127.0.0.1:9999', token: 'tok' };

function okResult(model = 'm1'): ReloadBackendConfigResult {
  return { ok: true, model, provider: 'p1', protocol: 'openai' };
}

function busyResult(): ReloadBackendConfigResult {
  return { ok: false, error: '当前有任务正在执行，请等待结束后再保存', httpStatus: 409 };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await sleep(15);
  }
}

const homes: string[] = [];
const watchers: ConfigWatcher[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mewcode-watcher-'));
  homes.push(home);
  return home;
}

function watch(home: string, options: Partial<ConfigWatcherOptions> = {}): ConfigWatcher {
  const watcher = startConfigWatcher({
    home,
    getBackend: () => BACKEND,
    debounceMs: 60,
    retryDelayMs: 40,
    ...options,
  });
  watchers.push(watcher);
  return watcher;
}

function configFile(home: string): string {
  return userConfigPath(home);
}

beforeEach(() => {
  resetConfigSelfWrite();
});

afterEach(() => {
  for (const watcher of watchers.splice(0)) {
    try {
      watcher.stop();
    } catch {
      /* ignore */
    }
  }
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
  resetConfigSelfWrite();
});

describe('configWatcher（config.yaml 外部修改热重载）', () => {
  it('外部修改 config.yaml 后防抖触发一次 reload，并写成功日志/回调', async () => {
    const home = makeHome();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => okResult());
    const onReloaded = vi.fn();
    const logs: string[] = [];
    watch(home, {
      debounceMs: 80,
      reload,
      onReloaded,
      log: (message) => logs.push(message),
    });

    writeFileSync(configFile(home), 'model: m1\n', 'utf8');

    await waitFor(() => reload.mock.calls.length === 1);
    await sleep(260);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith(BACKEND.baseUrl, BACKEND.token);
    expect(onReloaded).toHaveBeenCalledTimes(1);
    expect(onReloaded).toHaveBeenCalledWith(okResult());
    expect(logs.some((line) => line.includes('config file reloaded model=m1 provider=p1'))).toBe(
      true,
    );
  });

  it('短时间内多次写入只触发一次 reload（防抖合并）', async () => {
    const home = makeHome();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => okResult());
    watch(home, { debounceMs: 150, reload });

    for (let i = 0; i < 4; i += 1) {
      writeFileSync(configFile(home), `model: m${i}\n`, 'utf8');
    }

    await waitFor(() => reload.mock.calls.length >= 1);
    await sleep(450);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('忽略无关文件；编辑器原子保存（临时文件 + rename）只触发一次 reload', async () => {
    const home = makeHome();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => okResult());
    watch(home, { debounceMs: 100, reload });

    const file = configFile(home);
    writeFileSync(join(dirname(file), 'other.yaml'), 'x: 1\n', 'utf8');
    await sleep(260);
    expect(reload).not.toHaveBeenCalled();

    const tmp = `${file}.tmp-edit`;
    writeFileSync(tmp, 'model: atomic\n', 'utf8');
    await sleep(260);
    // 临时文件事件不触发；rename 之后才触发
    expect(reload).not.toHaveBeenCalled();

    renameSync(tmp, file);
    await waitFor(() => reload.mock.calls.length === 1);
    await sleep(260);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('后端忙碌（409）时按间隔重试，恢复成功后只回调一次并清零重试计数', async () => {
    const home = makeHome();
    let calls = 0;
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => {
      calls += 1;
      return calls < 3 ? busyResult() : okResult('m2');
    });
    const onReloaded = vi.fn();
    const logs: string[] = [];
    watch(home, {
      debounceMs: 30,
      retryDelayMs: 40,
      maxRetries: 5,
      reload,
      onReloaded,
      log: (message) => logs.push(message),
    });

    writeFileSync(configFile(home), 'model: m2\n', 'utf8');

    await waitFor(() => onReloaded.mock.calls.length === 1);
    expect(reload).toHaveBeenCalledTimes(3);
    expect(onReloaded).toHaveBeenCalledTimes(1);
    expect(onReloaded).toHaveBeenCalledWith(okResult('m2'));
    expect(logs.some((line) => line.includes('config file reload busy; retry 1/5'))).toBe(true);
    expect(logs.some((line) => line.includes('config file reload busy; retry 2/5'))).toBe(true);
    expect(logs.some((line) => line.includes('config file reloaded model=m2'))).toBe(true);

    await sleep(160);
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it('409 重试达到上限后停止；下一次文件变化重置重试预算并再次尝试', async () => {
    const home = makeHome();
    let calls = 0;
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => {
      calls += 1;
      return calls <= 3 ? busyResult() : okResult('m3');
    });
    const onReloaded = vi.fn();
    const logs: string[] = [];
    watch(home, {
      debounceMs: 30,
      retryDelayMs: 30,
      maxRetries: 2,
      reload,
      onReloaded,
      log: (message) => logs.push(message),
    });

    writeFileSync(configFile(home), 'model: m3\n', 'utf8');

    // 首次 + 2 次重试，共 3 次后放弃
    await waitFor(() => calls === 3);
    await sleep(180);
    expect(reload).toHaveBeenCalledTimes(3);
    expect(onReloaded).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes('config file reload failed after 2 retries'))).toBe(
      true,
    );

    // 新的文件变化重置重试预算，第 4 次调用成功
    writeFileSync(configFile(home), 'model: m3-again\n', 'utf8');
    await waitFor(() => onReloaded.mock.calls.length === 1);
    expect(reload).toHaveBeenCalledTimes(4);
    expect(onReloaded).toHaveBeenCalledWith(okResult('m3'));
  });

  it('后端未运行（无 backend 或 url/token 为空）时跳过 reload；后端恢复后改动继续生效', async () => {
    const home = makeHome();
    let backend: WatchedConfigBackend | null = null;
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => okResult());
    const logs: string[] = [];
    watch(home, {
      debounceMs: 40,
      getBackend: () => backend,
      reload,
      log: (message) => logs.push(message),
    });

    const file = configFile(home);
    writeFileSync(file, 'model: a\n', 'utf8');
    await waitFor(() => logs.some((line) => line.includes('backend not running')));
    expect(reload).not.toHaveBeenCalled();

    backend = { baseUrl: BACKEND.baseUrl, token: '' };
    writeFileSync(file, 'model: b\n', 'utf8');
    await waitFor(
      () => logs.filter((line) => line.includes('backend not running')).length >= 2,
    );
    expect(reload).not.toHaveBeenCalled();

    backend = BACKEND;
    writeFileSync(file, 'model: c\n', 'utf8');
    await waitFor(() => reload.mock.calls.length === 1);
    expect(reload).toHaveBeenCalledWith(BACKEND.baseUrl, BACKEND.token);
  });

  it('自身写入（writeProviders）被抑制；时间窗过后外部编辑仍会触发 reload', async () => {
    const home = makeHome();
    resetConfigSelfWrite();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => okResult());
    const onReloaded = vi.fn();
    const logs: string[] = [];
    watch(home, {
      debounceMs: 60,
      reload,
      onReloaded,
      log: (message) => logs.push(message),
    });

    writeProviders(home, [
      {
        name: 'p',
        protocol: 'openai',
        baseUrl: 'https://x/v1',
        apiKey: 'k',
        model: 'm',
        models: ['m'],
      },
    ]);

    expect(isConfigSelfWriteRecent()).toBe(true);
    await sleep(260);
    expect(reload).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes('config change ignored (self write)'))).toBe(true);

    // 等过自身写盘抑制窗口（1000ms）后再从外部编辑
    await sleep(900);
    appendFileSync(configFile(home), '\n# external edit\n', 'utf8');
    await waitFor(() => reload.mock.calls.length === 1);
    await sleep(200);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onReloaded).toHaveBeenCalledTimes(1);
  });

  it('config.yaml 删除后不触发 reload，重建后继续触发；stop 后不再触发且可重复调用', async () => {
    const home = makeHome();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => okResult());
    const logs: string[] = [];
    const watcher = watch(home, {
      debounceMs: 40,
      reload,
      log: (message) => logs.push(message),
    });
    const file = configFile(home);

    writeFileSync(file, 'model: a\n', 'utf8');
    await waitFor(() => reload.mock.calls.length === 1);

    unlinkSync(file);
    await waitFor(() => logs.some((line) => line.includes('config file missing')));
    await sleep(120);
    expect(reload).toHaveBeenCalledTimes(1);

    writeFileSync(file, 'model: b\n', 'utf8');
    await waitFor(() => reload.mock.calls.length === 2);
    expect(reload).toHaveBeenCalledTimes(2);

    watcher.stop();
    watcher.stop();
    writeFileSync(file, 'model: c\n', 'utf8');
    await sleep(220);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
