import { useSyncExternalStore } from 'react';

/** 本机偏好（与模型配置分开保存，不进入 config.yaml）。 */
export const PREFS_STORAGE_KEY = 'mewcode.prefs';

/** 界面字号档位：小 / 标准 / 大 / 特大。 */
export const FONT_SCALE_IDS = ['sm', 'md', 'lg', 'xl'] as const;
export type FontScale = (typeof FONT_SCALE_IDS)[number];

export function isFontScale(value: unknown): value is FontScale {
  return typeof value === 'string' && (FONT_SCALE_IDS as readonly string[]).includes(value);
}

export interface Prefs {
  /** 工具结果完成后是否自动折叠；默认开启，保持与旧行为一致。 */
  toolResultsCollapsed: boolean;
  /** 界面字号缩放档位；仅本机生效，默认标准。 */
  fontScale: FontScale;
}

export const DEFAULT_PREFS: Prefs = { toolResultsCollapsed: true, fontScale: 'md' };

type PrefsListener = () => void;
const listeners = new Set<PrefsListener>();

/** 以原始字符串为缓存键：localStorage 被外部清空/改写后，下一次读取会重新解析。 */
let cachedRaw: string | null | undefined;
let cachedPrefs: Prefs = DEFAULT_PREFS;

function readRaw(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(PREFS_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeRaw(raw: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.setItem(PREFS_STORAGE_KEY, raw);
    return true;
  } catch {
    // 存储不可用（隐私模式/配额）时保留内存态，至少让当前会话的设置生效。
    return false;
  }
}

function parsePrefs(raw: string | null): Prefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as { toolResultsCollapsed?: unknown; fontScale?: unknown };
      // 逐字段回退：旧版本只保存了 toolResultsCollapsed，缺省的 fontScale 使用默认值。
      return {
        toolResultsCollapsed:
          typeof record.toolResultsCollapsed === 'boolean'
            ? record.toolResultsCollapsed
            : DEFAULT_PREFS.toolResultsCollapsed,
        fontScale: isFontScale(record.fontScale) ? record.fontScale : DEFAULT_PREFS.fontScale,
      };
    }
  } catch {
    // 损坏的 JSON 回退默认值。
  }
  return DEFAULT_PREFS;
}

export function getPrefs(): Prefs {
  const raw = readRaw();
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedPrefs = parsePrefs(raw);
  }
  return cachedPrefs;
}

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  const next: Prefs = { ...getPrefs(), [key]: value };
  const raw = JSON.stringify(next);
  cachedPrefs = next;
  // 写入成功时缓存键与存储同步；失败时仍把存储现状作为缓存键，让内存态在下一次读取时保留。
  cachedRaw = writeRaw(raw) ? raw : readRaw();
  listeners.forEach((listener) => listener());
}

export function subscribePrefs(listener: PrefsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React 订阅入口：通过 useSyncExternalStore 读取偏好，写入时同步刷新所有订阅者。 */
export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribePrefs, getPrefs, () => DEFAULT_PREFS);
}
