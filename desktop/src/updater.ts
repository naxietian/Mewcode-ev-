/**
 * 自动更新服务（electron-updater 的薄封装）。
 *
 * 设计：
 * - 不自动下载、不自动安装：发现新版本后由用户在“设置 → 关于”里点“下载更新”，
 *   下载完成后再点“重启并安装”，避免后台静默消耗流量或打断当前任务。
 * - 状态机与 electron-updater 解耦：UpdaterLike 可注入假实现，单测不启动 Electron。
 * - 更新源：默认读打包时写入 app-update.yml 的 GitHub Releases 配置；
 *   `MEWCODE_UPDATE_FEED` 环境变量可覆盖为 generic 源（本地部署 / 内网 / E2E 验证）。
 * - 开发态默认禁用（electron-updater 在未打包应用里不会工作）；显式设置
 *   `MEWCODE_UPDATE_FEED` 时置 forceDevUpdateConfig 以便开发时也能联调。
 */

import path from 'node:path';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'
  | 'disabled';

/** 传给渲染层的更新状态；所有字段可 JSON 序列化。 */
export interface UpdateState {
  phase: UpdatePhase;
  /** 当前应用版本（app.getVersion()）。 */
  currentVersion: string;
  /** 新版本号（有可用更新时）。 */
  version?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseDate?: string;
  /** 下载进度 0–100。 */
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  /** 最近一次错误或“为什么不能检查”的原因。 */
  error?: string;
  checkedAt?: number;
  /** 上次检查是否为手动触发。 */
  manual?: boolean;
  /** 当前环境是否允许检查更新（打包版，或显式指定了更新源）。 */
  canCheck: boolean;
}

export interface UpdateProgressInfo {
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}

export interface UpdateInfoLike {
  version: string;
  releaseName?: string | null;
  releaseNotes?: string | Array<{ version: string; note: string | null }> | null;
  releaseDate?: string;
}

/** electron-updater AppUpdater 的最小子集；测试注入假对象。 */
export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  forceDevUpdateConfig?: boolean;
  setFeedURL?: (options: unknown) => void;
  checkForUpdates?: () => Promise<unknown>;
  downloadUpdate?: () => Promise<unknown>;
  quitAndInstall?: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface UpdateServiceOptions {
  updater: UpdaterLike;
  currentVersion: string;
  /** app.isPackaged。 */
  packaged: boolean;
  /** 覆盖更新源（generic URL）；为空则用打包配置。 */
  feedUrl?: string;
  /** 启动后是否自动检查一次。 */
  autoCheck?: boolean;
  /** 启动后延迟多久自动检查（毫秒）。 */
  checkDelayMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  onState?: (state: UpdateState) => void;
}

export interface UpdateService {
  getState: () => UpdateState;
  /** 启动自动检查计时器（仅当 canCheck 且 autoCheck）。 */
  start: () => void;
  stop: () => void;
  /** 检查更新；返回本次检查结束后的状态。 */
  check: (manual?: boolean) => Promise<UpdateState>;
  /** 下载已发现的更新。 */
  download: () => Promise<UpdateState>;
  /** 退出并安装已下载的更新；仅在 phase=downloaded 时生效。 */
  install: () => boolean;
}

const MAX_NOTES_CHARS = 4000;

/** 把 electron-updater 的 releaseNotes（字符串或按版本分段的数组）压成展示文本。 */
export function normalizeReleaseNotes(
  notes: UpdateInfoLike['releaseNotes'],
): string | undefined {
  let text = '';
  if (typeof notes === 'string') {
    text = notes;
  } else if (Array.isArray(notes)) {
    text = notes
      .map((n) => {
        const body = (n.note ?? '').trim();
        return body ? `v${n.version}\n${body}` : '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  text = text.trim();
  if (!text) return undefined;
  return text.length > MAX_NOTES_CHARS ? `${text.slice(0, MAX_NOTES_CHARS)}…` : text;
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || '检查更新失败';
  return firstLine.length > 400 ? `${firstLine.slice(0, 400)}…` : firstLine;
}

/**
 * 更新缓存基目录：默认放到应用自己的 userData 下（`<userData>/update-cache`），
 * 避免未签名应用在部分机器上写 `%LOCALAPPDATA%` 被安全策略拒绝；
 * `MEWCODE_UPDATE_CACHE_DIR` 或显式参数可覆盖（本地部署 / E2E）。
 */
export function resolveUpdateCacheBase(userDataPath: string, cacheBase?: string): string {
  const explicit = cacheBase?.trim() || process.env.MEWCODE_UPDATE_CACHE_DIR?.trim();
  return explicit || path.join(userDataPath, 'update-cache');
}

/**
 * 包装 electron-updater 的 AppAdapter，仅覆盖 `baseCachePath`（其余方法经原型继承）。
 * electron-updater 通过 `app.baseCachePath` 决定下载缓存位置；`app` 在类型上是
 * protected readonly，运行时是普通属性，可替换为包装后的适配器。
 */
export function applyUpdateCacheBase(updater: UpdaterLike, base: string): void {
  const holder = updater as unknown as { app?: { baseCachePath?: string } };
  if (!holder.app || typeof holder.app.baseCachePath !== 'string') return;
  const adapter = Object.create(holder.app) as { baseCachePath: string };
  Object.defineProperty(adapter, 'baseCachePath', {
    get: () => base,
    configurable: true,
  });
  holder.app = adapter;
}

/** 创建更新服务；不触发任何 I/O，直到调用 start() 或 check()。 */
export function createUpdateService(opts: UpdateServiceOptions): UpdateService {
  const {
    updater,
    currentVersion,
    packaged,
    feedUrl,
    autoCheck = true,
    checkDelayMs = 6000,
    now = () => Date.now(),
    log = () => {},
    onState = () => {},
  } = opts;

  const canCheck = packaged || Boolean(feedUrl);
  let state: UpdateState = {
    phase: canCheck ? 'idle' : 'disabled',
    currentVersion,
    canCheck,
    ...(canCheck ? {} : { error: '开发模式不检查更新（以打包版运行，或设置 MEWCODE_UPDATE_FEED 后可检查）' }),
  };
  /** 最近一次发现的新版本；下载/重试以它为准。 */
  let pendingVersion: string | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;

  const emit = (): void => {
    onState({ ...state });
  };
  const set = (patch: Partial<UpdateState>): void => {
    state = { ...state, ...patch };
    emit();
  };
  const applyInfo = (info: UpdateInfoLike | undefined, patch: Partial<UpdateState>): void => {
    pendingVersion = info?.version ?? pendingVersion;
    set({
      ...patch,
      ...(info?.version ? { version: info.version } : {}),
      ...(info?.releaseName ? { releaseName: info.releaseName } : {}),
      ...(info?.releaseDate ? { releaseDate: info.releaseDate } : {}),
      releaseNotes: normalizeReleaseNotes(info?.releaseNotes) ?? state.releaseNotes,
    });
  };

  // 不后台静默下载/安装；由用户显式操作。
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowPrerelease = false;
  if (feedUrl) {
    updater.forceDevUpdateConfig = !packaged;
    try {
      updater.setFeedURL?.({ provider: 'generic', url: feedUrl });
      log(`feed override url=${feedUrl}`);
    } catch (e) {
      log(`setFeedURL failed: ${errorText(e)}`);
    }
  }

  updater.on('checking-for-update', () => {
    set({ phase: 'checking', error: undefined });
  });
  updater.on('update-available', (info) => {
    applyInfo(info as UpdateInfoLike | undefined, {
      phase: 'available',
      checkedAt: now(),
      error: undefined,
      percent: undefined,
      transferred: undefined,
      total: undefined,
      bytesPerSecond: undefined,
    });
    log(`update available version=${pendingVersion ?? '-'}`);
  });
  updater.on('update-not-available', () => {
    pendingVersion = undefined;
    set({
      phase: 'not-available',
      checkedAt: now(),
      error: undefined,
      version: undefined,
      releaseName: undefined,
      releaseNotes: undefined,
      releaseDate: undefined,
    });
    log('update not available');
  });
  updater.on('download-progress', (progress) => {
    const p = (progress ?? {}) as UpdateProgressInfo;
    set({
      phase: 'downloading',
      percent: typeof p.percent === 'number' ? Math.round(p.percent * 10) / 10 : state.percent,
      transferred: p.transferred,
      total: p.total,
      bytesPerSecond: p.bytesPerSecond,
    });
  });
  updater.on('update-downloaded', (info) => {
    applyInfo(info as UpdateInfoLike | undefined, {
      phase: 'downloaded',
      percent: 100,
      error: undefined,
    });
    log(`update downloaded version=${pendingVersion ?? '-'}`);
  });
  updater.on('error', (error) => {
    set({
      phase: 'error',
      error: errorText(error),
      checkedAt: state.checkedAt ?? now(),
    });
    log(`update error: ${errorText(error)}`);
  });

  const service: UpdateService = {
    getState: () => ({ ...state }),
    start: () => {
      if (!canCheck || !autoCheck || timer || started) return;
      started = true;
      timer = setTimeout(() => {
        timer = null;
        void service.check(false);
      }, Math.max(0, checkDelayMs));
      timer.unref?.();
    },
    stop: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    check: async (manual = false) => {
      if (!canCheck) return { ...state };
      if (state.phase === 'checking' || state.phase === 'downloading') return { ...state };
      set({ phase: 'checking', manual, error: undefined });
      try {
        await updater.checkForUpdates?.();
      } catch (e) {
        set({ phase: 'error', error: errorText(e), checkedAt: now() });
        log(`update check failed: ${errorText(e)}`);
        return { ...state };
      }
      // 兜底：某些实现只 resolve 不发事件时，别让状态永远停在 checking。
      if ((state.phase as string) === 'checking') {
        set({ phase: 'not-available', checkedAt: now() });
      }
      return { ...state };
    },
    download: async () => {
      if (!canCheck || !pendingVersion) return { ...state };
      if (state.phase === 'downloading' || state.phase === 'downloaded') return { ...state };
      set({
        phase: 'downloading',
        percent: 0,
        transferred: 0,
        total: state.total,
        bytesPerSecond: undefined,
        error: undefined,
      });
      try {
        await updater.downloadUpdate?.();
      } catch (e) {
        set({ phase: 'error', error: errorText(e), checkedAt: now() });
        log(`update download failed: ${errorText(e)}`);
        return { ...state };
      }
      if ((state.phase as string) === 'downloading') {
        // 某些实现下载完成只 resolve 不发 update-downloaded。
        set({ phase: 'downloaded', percent: 100, error: undefined });
      }
      return { ...state };
    },
    install: () => {
      if (state.phase !== 'downloaded') return false;
      log(`quitAndInstall version=${pendingVersion ?? '-'}`);
      updater.quitAndInstall?.(false, true);
      return true;
    },
  };
  return service;
}
