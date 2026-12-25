import { isFontScale, getPrefs, subscribePrefs, type FontScale } from './prefs';

export interface FontScaleOption {
  id: FontScale;
  label: string;
  zoom: number;
  hint: string;
}

/** 外观面板与全局缩放共用的字号档位元数据。 */
export const FONT_SCALES = [
  { id: 'sm', label: '小', zoom: 0.9, hint: '90%' },
  { id: 'md', label: '标准', zoom: 1, hint: '100%' },
  { id: 'lg', label: '大', zoom: 1.1, hint: '110%' },
  { id: 'xl', label: '特大', zoom: 1.25, hint: '125%' },
] as const satisfies readonly FontScaleOption[];

export const DEFAULT_FONT_SCALE: FontScale = 'md';
export const FONT_SCALE_ATTR = 'data-font-scale';

/** 读取当前偏好里的界面字号；非法或缺失时回退到标准。 */
export function getFontScale(): FontScale {
  try {
    const scale = getPrefs().fontScale;
    return isFontScale(scale) ? scale : DEFAULT_FONT_SCALE;
  } catch {
    return DEFAULT_FONT_SCALE;
  }
}

/**
 * 把字号档位写到 `<html data-font-scale="...">`，由 `styles/scale.css` 生效。
 * 不传参数时使用当前偏好；无 DOM 环境下安全返回，不抛错。
 */
export function applyFontScale(scale: FontScale = getFontScale()): FontScale {
  const next = isFontScale(scale) ? scale : DEFAULT_FONT_SCALE;
  if (typeof document === 'undefined' || !document.documentElement) return next;
  try {
    document.documentElement.dataset.fontScale = next;
  } catch {
    // 受限环境禁止写 dataset 时保持默认字号。
  }
  return next;
}

let unsubscribePrefs: (() => void) | null = null;

/**
 * 启动时调用一次：立即应用已保存的字号，并订阅后续偏好变化（设置页选择后实时生效）。
 * 重复调用（如 HMR）复用同一个订阅；返回的函数用于取消订阅。
 */
export function initFontScale(): () => void {
  applyFontScale();
  if (unsubscribePrefs) return unsubscribePrefs;
  unsubscribePrefs = subscribePrefs(() => {
    applyFontScale();
  });
  return () => {
    unsubscribePrefs?.();
    unsubscribePrefs = null;
  };
}
