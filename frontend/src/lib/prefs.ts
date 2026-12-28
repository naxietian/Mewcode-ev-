import { useSyncExternalStore } from 'react';

/** 本机偏好（与模型配置分开保存，不进入 config.yaml）。 */
export const PREFS_STORAGE_KEY = 'mewcode.prefs';

/** 界面字号档位：小 / 标准 / 大 / 特大。 */
export const FONT_SCALE_IDS = ['sm', 'md', 'lg', 'xl'] as const;
export type FontScale = (typeof FONT_SCALE_IDS)[number];

export function isFontScale(value: unknown): value is FontScale {
  return typeof value === 'string' && (FONT_SCALE_IDS as readonly string[]).includes(value);
}

/** 界面语言：简体中文 / English。 */
export const LANGUAGE_IDS = ['zh', 'en'] as const;
export type Language = (typeof LANGUAGE_IDS)[number];

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGE_IDS as readonly string[]).includes(value);
}

export interface Prefs {
  /** 工具结果完成后是否自动折叠；默认开启，保持与旧行为一致。 */
  toolResultsCollapsed: boolean;
  /** 界面字号缩放档位；仅本机生效，默认标准。 */
  fontScale: FontScale;
  /** 界面语言；默认简体中文，与旧行为一致。 */
  language: Language;
  /** 输入框高度（px）；可拖拽上下调整，默认比单行更大。 */
  composerHeight: number;
  /** 左侧会话栏宽度（px）；可拖拽左右调整。 */
  sidebarWidth: number;
}

export const COMPOSER_MIN_HEIGHT = 56;
export const COMPOSER_MAX_HEIGHT = 520;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;
export const DEFAULT_COMPOSER_HEIGHT = 104;
export const DEFAULT_SIDEBAR_WIDTH = 272;

export const DEFAULT_PREFS: Prefs = {
  toolResultsCollapsed: true,
  fontScale: 'md',
  language: 'zh',
  composerHeight: DEFAULT_COMPOSER_HEIGHT,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
};

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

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
      const record = parsed as {
        toolResultsCollapsed?: unknown;
        fontScale?: unknown;
        language?: unknown;
        composerHeight?: unknown;
        sidebarWidth?: unknown;
      };
      // 逐字段回退：旧版本只保存了 toolResultsCollapsed，缺省的 fontScale 使用默认值。
      return {
        toolResultsCollapsed:
          typeof record.toolResultsCollapsed === 'boolean'
            ? record.toolResultsCollapsed
            : DEFAULT_PREFS.toolResultsCollapsed,
        fontScale: isFontScale(record.fontScale) ? record.fontScale : DEFAULT_PREFS.fontScale,
        language: isLanguage(record.language) ? record.language : DEFAULT_PREFS.language,
        composerHeight:
          typeof record.composerHeight === 'number' && Number.isFinite(record.composerHeight)
            ? clampNumber(record.composerHeight, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT)
            : DEFAULT_PREFS.composerHeight,
        sidebarWidth:
          typeof record.sidebarWidth === 'number' && Number.isFinite(record.sidebarWidth)
            ? clampNumber(record.sidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
            : DEFAULT_PREFS.sidebarWidth,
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
  const merged: Prefs = { ...getPrefs(), [key]: value };
  // 数值型偏好写入时同样夹紧，避免调用方传入越界值后内存态与存储不一致。
  const next: Prefs = {
    ...merged,
    composerHeight: clampNumber(merged.composerHeight, COMPOSER_MIN_HEIGHT, COMPOSER_MAX_HEIGHT),
    sidebarWidth: clampNumber(merged.sidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH),
  };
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
