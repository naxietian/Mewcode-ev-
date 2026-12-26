import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  applyUpdateCacheBase,
  createUpdateService,
  normalizeReleaseNotes,
  resolveUpdateCacheBase,
  type UpdaterLike,
} from '../src/updater';

class FakeUpdater implements UpdaterLike {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  forceDevUpdateConfig = false;
  feed: unknown = null;
  checkCalls = 0;
  downloadCalls = 0;
  installCalls: Array<[boolean | undefined, boolean | undefined]> = [];
  checkError: Error | null = null;
  downloadError: Error | null = null;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  setFeedURL(options: unknown): void {
    this.feed = options;
  }
  on(event: string, listener: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(...args);
  }
  async checkForUpdates(): Promise<unknown> {
    this.checkCalls += 1;
    if (this.checkError) throw this.checkError;
    return null;
  }
  async downloadUpdate(): Promise<unknown> {
    this.downloadCalls += 1;
    if (this.downloadError) throw this.downloadError;
    return null;
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.installCalls.push([isSilent, isForceRunAfter]);
  }
}

const info = {
  version: '0.1.3',
  releaseName: 'mewcode v0.1.3',
  releaseNotes: '## 更新\n- 自动更新\n- 文件预览',
  releaseDate: '2026-12-26T10:00:00.000Z',
};

describe('自动更新状态机', () => {
  it('开发环境且没有更新源时禁用检查', () => {
    const updater = new FakeUpdater();
    const service = createUpdateService({ updater, currentVersion: '0.1.2', packaged: false });
    const state = service.getState();
    expect(state.phase).toBe('disabled');
    expect(state.canCheck).toBe(false);
    expect(state.error).toContain('开发模式');
    expect(updater.autoDownload).toBe(false);
  });

  it('MEWCODE_UPDATE_FEED 覆盖为 generic 源，并在打包版设置 feed', () => {
    const updater = new FakeUpdater();
    const service = createUpdateService({
      updater,
      currentVersion: '0.1.2',
      packaged: true,
      feedUrl: 'http://127.0.0.1:19011',
    });
    expect(updater.feed).toEqual({ provider: 'generic', url: 'http://127.0.0.1:19011' });
    expect(service.getState().canCheck).toBe(true);
    expect(updater.autoDownload).toBe(false);
    expect(updater.autoInstallOnAppQuit).toBe(false);
  });

  it('检查发现新版本：状态 available，release notes 归一化', async () => {
    const updater = new FakeUpdater();
    const states: string[] = [];
    const service = createUpdateService({
      updater,
      currentVersion: '0.1.2',
      packaged: true,
      onState: (s) => states.push(s.phase),
    });
    const pending = service.check(true);
    expect(service.getState().phase).toBe('checking');
    expect(service.getState().manual).toBe(true);
    updater.emit('update-available', info);
    await pending;
    const state = service.getState();
    expect(state.phase).toBe('available');
    expect(state.version).toBe('0.1.3');
    expect(state.releaseName).toBe('mewcode v0.1.3');
    expect(state.releaseNotes).toContain('自动更新');
    expect(state.releaseDate).toBe(info.releaseDate);
    expect(state.error).toBeUndefined();
    expect(states).toEqual(['checking', 'available']);
    expect(updater.checkCalls).toBe(1);
  });

  it('检查结果为最新：not-available', async () => {
    const updater = new FakeUpdater();
    const service = createUpdateService({ updater, currentVersion: '0.1.2', packaged: true });
    const pending = service.check(true);
    updater.emit('update-not-available', { version: '0.1.2' });
    await pending;
    expect(service.getState().phase).toBe('not-available');
    expect(service.getState().version).toBeUndefined();
  });

  it('检查抛错进入 error 并保留可读信息', async () => {
    const updater = new FakeUpdater();
    updater.checkError = new Error('net::ERR_CONNECTION_REFUSED\n    at stack line');
    const service = createUpdateService({ updater, currentVersion: '0.1.2', packaged: true });
    await service.check(true);
    const state = service.getState();
    expect(state.phase).toBe('error');
    expect(state.error).toBe('net::ERR_CONNECTION_REFUSED');
  });

  it('下载进度 → 下载完成 → 安装', async () => {
    const updater = new FakeUpdater();
    const service = createUpdateService({ updater, currentVersion: '0.1.2', packaged: true });
    // 未发现版本时下载是空操作
    await service.download();
    expect(updater.downloadCalls).toBe(0);
    expect(service.install()).toBe(false);

    const pendingCheck = service.check(false);
    updater.emit('update-available', info);
    await pendingCheck;

    const pendingDownload = service.download();
    expect(service.getState().phase).toBe('downloading');
    updater.emit('download-progress', { percent: 42.34, transferred: 100, total: 236, bytesPerSecond: 99 });
    expect(service.getState().percent).toBe(42.3);
    expect(service.getState().transferred).toBe(100);
    updater.emit('update-downloaded', info);
    await pendingDownload;
    expect(service.getState().phase).toBe('downloaded');
    expect(service.getState().percent).toBe(100);
    expect(updater.downloadCalls).toBe(1);

    expect(service.install()).toBe(true);
    expect(updater.installCalls).toEqual([[false, true]]);
  });

  it('下载失败进入 error，可再次检查重试', async () => {
    const updater = new FakeUpdater();
    const service = createUpdateService({ updater, currentVersion: '0.1.2', packaged: true });
    const pendingCheck = service.check(true);
    updater.emit('update-available', info);
    await pendingCheck;
    updater.downloadError = new Error('sha512 mismatch');
    await service.download();
    expect(service.getState().phase).toBe('error');
    expect(service.getState().error).toBe('sha512 mismatch');

    updater.downloadError = null;
    updater.checkError = null;
    const retry = service.check(true);
    updater.emit('update-available', info);
    await retry;
    expect(service.getState().phase).toBe('available');
  });

  it('autoCheck 延迟触发一次；手动检查不重复', async () => {
    vi.useFakeTimers();
    try {
      const updater = new FakeUpdater();
      const service = createUpdateService({
        updater,
        currentVersion: '0.1.2',
        packaged: true,
        autoCheck: true,
        checkDelayMs: 2500,
      });
      service.start();
      expect(updater.checkCalls).toBe(0);
      vi.advanceTimersByTime(2499);
      expect(updater.checkCalls).toBe(0);
      vi.advanceTimersByTime(1);
      await vi.runOnlyPendingTimersAsync();
      expect(updater.checkCalls).toBe(1);
      service.start();
      vi.advanceTimersByTime(5000);
      expect(updater.checkCalls).toBe(1);
      service.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('release notes 归一化', () => {
  it('数组按版本拼接并截断超长内容', () => {
    expect(
      normalizeReleaseNotes([
        { version: '0.1.3', note: '修复 A' },
        { version: '0.1.2', note: null },
        { version: '0.1.1', note: '修复 B' },
      ]),
    ).toBe('v0.1.3\n修复 A\n\nv0.1.1\n修复 B');
    const long = normalizeReleaseNotes('x'.repeat(5000));
    expect(long!.length).toBe(4001);
  });
});

describe('更新缓存目录', () => {
  it('默认放在 userData/update-cache，环境变量或显式参数可覆盖', () => {
    const prev = process.env.MEWCODE_UPDATE_CACHE_DIR;
    delete process.env.MEWCODE_UPDATE_CACHE_DIR;
    try {
      expect(resolveUpdateCacheBase('ud')).toBe(path.join('ud', 'update-cache'));
      process.env.MEWCODE_UPDATE_CACHE_DIR = 'tmp/upd-cache';
      expect(resolveUpdateCacheBase('ud')).toBe('tmp/upd-cache');
      expect(resolveUpdateCacheBase('ud', 'explicit/base')).toBe('explicit/base');
    } finally {
      if (prev === undefined) delete process.env.MEWCODE_UPDATE_CACHE_DIR;
      else process.env.MEWCODE_UPDATE_CACHE_DIR = prev;
    }
  });

  it('包装 updater.app，覆盖 baseCachePath 且保留其余适配器方法', () => {
    const app = {
      baseCachePath: '/old/path',
      version: '0.1.2',
      getName: () => 'MewCode',
    };
    const updater = new FakeUpdater() as UpdaterLike & { app?: typeof app };
    updater.app = app;
    applyUpdateCacheBase(updater, '/new/path');
    expect(updater.app!.baseCachePath).toBe('/new/path');
    expect(updater.app!.version).toBe('0.1.2');
    expect(updater.app!.getName()).toBe('MewCode');
  });

  it('没有 app 适配器时静默跳过', () => {
    const updater = new FakeUpdater();
    expect(() => applyUpdateCacheBase(updater, '/new/path')).not.toThrow();
  });
});
