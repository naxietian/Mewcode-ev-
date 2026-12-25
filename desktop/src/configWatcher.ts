/**
 * config.yaml 文件监听：外部编辑（手动改文件 / Hooks / MCP / 审批模式等）后，
 * 防抖调用后端 `POST /config/reload`，让配置免重启生效。
 *
 * 监听父目录（~/.mewcode）而不是文件本身：编辑器原子保存（临时文件 + rename）会替换
 * 文件句柄，直接 watch 文件在 rename 后会失效；按文件名过滤只响应 config.yaml / config.yml。
 * 自身写盘（writeProviders / writePermissionMode / writeSubagentsEnabled）由
 * configSelfWrite 记录时间戳，watcher 在事件到达时忽略，避免重复触发 reload。
 */
import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isConfigSelfWriteRecent } from './configSelfWrite';
import { reloadBackendConfig, type ReloadBackendConfigResult } from './reload';
import { userConfigPath } from './setup';

export interface WatchedConfigBackend {
  baseUrl: string;
  token: string;
}

/** 注入的 reload 实现（默认走 loadBackendConfig + withStatus:true，便于识别 409）。 */
export type ConfigReloadFn = (baseUrl: string, token: string) => Promise<ReloadBackendConfigResult>;

export interface ConfigWatcherOptions {
  /** 用户 home 目录（$HOME / runtimeHome.dir），实际监听 `join(home, '.mewcode')`。 */
  home: string;
  /** 每次真正发起 reload 时读取当前后端；返回 null 或空 url/token 表示后端未运行，跳过本次。 */
  getBackend: () => WatchedConfigBackend | null;
  /** 防抖窗口，默认 350ms。 */
  debounceMs?: number;
  /** 409 忙碌后的重试间隔，默认 2500ms。 */
  retryDelayMs?: number;
  /** 409 忙碌后最多重试的次数（不含首次尝试），默认 5；下一次文件变化会重置计数。 */
  maxRetries?: number;
  /** 监听目录不可用时的重建间隔，默认 1000ms。 */
  rearmDelayMs?: number;
  /** 绕过网络层注入 reload（测试用）。 */
  reload?: ConfigReloadFn;
  /** 自身写盘判定（默认 configSelfWrite 时间窗；测试可注入）。 */
  isSelfWrite?: () => boolean;
  /** 写日志（主进程传 logLine('config', ...)）。 */
  log?: (message: string) => void;
  /** 热重载成功后的回调。 */
  onReloaded?: (result: ReloadBackendConfigResult) => void;
}

export interface ConfigWatcher {
  /** 停止监听并清理所有定时器；可重复调用。 */
  stop: () => void;
}

const CONFIG_FILE_NAMES = new Set(['config.yaml', 'config.yml']);
const DEFAULT_DEBOUNCE_MS = 350;
const DEFAULT_RETRY_DELAY_MS = 2_500;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_REARM_DELAY_MS = 1_000;

function isBusy(result: ReloadBackendConfigResult): boolean {
  if (result.httpStatus === 409) return true;
  const error = result.error ?? '';
  return error.includes('当前有任务正在执行') || error.toLowerCase().includes('busy');
}

export function startConfigWatcher(options: ConfigWatcherOptions): ConfigWatcher {
  const configDir = dirname(userConfigPath(options.home));
  const configFile = userConfigPath(options.home);
  const altConfigFile = configFile.replace(/config\.yaml$/, 'config.yml');
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const rearmDelayMs = options.rearmDelayMs ?? DEFAULT_REARM_DELAY_MS;
  const reload: ConfigReloadFn =
    options.reload ?? ((baseUrl, token) => reloadBackendConfig(baseUrl, token, { withStatus: true }));
  const isSelfWrite = options.isSelfWrite ?? (() => isConfigSelfWriteRecent());
  const log = options.log ?? (() => {});
  const onReloaded = options.onReloaded;

  let stopped = false;
  let watcher: FSWatcher | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let rearmTimer: NodeJS.Timeout | null = null;
  let running = false;
  let pendingAfterRun = false;
  let retryCount = 0;

  const clearRetry = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const runReload = async (): Promise<void> => {
    if (stopped) return;
    if (running) {
      pendingAfterRun = true;
      return;
    }
    // 文件被删除（或清理后尚未重建）：没有可加载的配置，跳过并记录，避免无意义地触发失败 reload。
    if (!existsSync(configFile) && !existsSync(altConfigFile)) {
      log('config change detected, config file missing; reload skipped');
      return;
    }
    const target = options.getBackend();
    if (!target || !target.baseUrl || !target.token) {
      log('config change detected, backend not running; reload skipped');
      return;
    }

    running = true;
    let result: ReloadBackendConfigResult;
    try {
      result = await reload(target.baseUrl, target.token);
    } catch (e) {
      result = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    running = false;
    if (stopped) return;

    // 运行期间又收到新的文件变化：丢弃本轮的重试状态，立刻按最新配置再来一次。
    if (pendingAfterRun) {
      pendingAfterRun = false;
      clearRetry();
      retryCount = 0;
      if (result.ok) {
        log(`config file reloaded model=${result.model ?? '-'} provider=${result.provider ?? '-'}`);
        try {
          onReloaded?.(result);
        } catch {
          /* 回调异常不影响监听 */
        }
      } else if (!isBusy(result)) {
        log(`config file reload failed: ${result.error ?? 'unknown error'}`);
      }
      void runReload();
      return;
    }

    if (result.ok) {
      retryCount = 0;
      log(`config file reloaded model=${result.model ?? '-'} provider=${result.provider ?? '-'}`);
      try {
        onReloaded?.(result);
      } catch {
        /* 回调异常不影响监听 */
      }
      return;
    }

    if (isBusy(result)) {
      if (retryCount >= maxRetries) {
        log(`config file reload failed after ${retryCount} retries: ${result.error ?? 'unknown error'}`);
        return;
      }
      retryCount += 1;
      log(`config file reload busy; retry ${retryCount}/${maxRetries} in ${retryDelayMs}ms`);
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void runReload();
      }, retryDelayMs);
      return;
    }

    log(`config file reload failed: ${result.error ?? 'unknown error'}`);
  };

  const handleFileChange = (name: string): void => {
    if (stopped) return;
    if (isSelfWrite()) {
      log(`config change ignored (self write) file=${name}`);
      return;
    }
    // 新的文件变化：重置防抖与 409 重试预算（下一次文件变化重置）。
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    clearRetry();
    retryCount = 0;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      // 事件到达后、防抖窗口内可能刚被上一次失败安排过重试；文件变化优先，直接清掉。
      clearRetry();
      retryCount = 0;
      void runReload();
    }, debounceMs);
  };

  const scheduleRearm = (reason: string): void => {
    if (stopped || rearmTimer) return;
    log(`config watcher unavailable (${reason}); retrying in ${rearmDelayMs}ms`);
    rearmTimer = setTimeout(() => {
      rearmTimer = null;
      arm();
    }, rearmDelayMs);
  };

  const arm = (): void => {
    if (stopped) return;
    try {
      mkdirSync(configDir, { recursive: true });
      const w = watch(configDir, { persistent: false }, (_eventType, filename) => {
        if (stopped) return;
        const name = typeof filename === 'string' ? basename(filename) : '';
        // 部分平台/事件拿不到文件名：保守地当作目标文件变化；能拿到时只认 config.yaml/.yml。
        if (name && !CONFIG_FILE_NAMES.has(name)) return;
        handleFileChange(name || 'config.yaml');
      });
      w.on('error', (e) => {
        if (watcher === w) watcher = null;
        try {
          w.close();
        } catch {
          /* ignore */
        }
        scheduleRearm(e instanceof Error ? e.message : String(e));
      });
      watcher = w;
    } catch (e) {
      scheduleRearm(e instanceof Error ? e.message : String(e));
    }
  };

  arm();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      clearRetry();
      if (rearmTimer) {
        clearTimeout(rearmTimer);
        rearmTimer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          /* ignore */
        }
        watcher = null;
      }
    },
  };
}
