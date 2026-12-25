import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PREFS_STORAGE_KEY, getPrefs, setPref } from './prefs';
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALES,
  FONT_SCALE_ATTR,
  applyFontScale,
  getFontScale,
  initFontScale,
} from './fontScale';

let cleanup: (() => void) | null = null;

function currentAttr(): string | undefined {
  return document.documentElement.dataset.fontScale;
}

beforeEach(() => {
  window.localStorage.removeItem(PREFS_STORAGE_KEY);
  delete document.documentElement.dataset.fontScale;
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
  window.localStorage.removeItem(PREFS_STORAGE_KEY);
  delete document.documentElement.dataset.fontScale;
});

describe('fontScale', () => {
  it('FONT_SCALES 元数据覆盖四档并保持顺序', () => {
    expect(FONT_SCALES.map((item) => item.id)).toEqual(['sm', 'md', 'lg', 'xl']);
    expect(FONT_SCALES.map((item) => item.label)).toEqual(['小', '标准', '大', '特大']);
    expect(FONT_SCALES.map((item) => item.zoom)).toEqual([0.9, 1, 1.1, 1.25]);
    expect(FONT_SCALES.map((item) => item.hint)).toEqual(['90%', '100%', '110%', '125%']);
    expect(DEFAULT_FONT_SCALE).toBe('md');
    expect(FONT_SCALE_ATTR).toBe('data-font-scale');
  });

  it('getFontScale 读取偏好，默认标准，随 setPref 变化', () => {
    expect(getFontScale()).toBe('md');
    setPref('fontScale', 'lg');
    expect(getFontScale()).toBe('lg');
    setPref('fontScale', 'sm');
    expect(getFontScale()).toBe('sm');
  });

  it('applyFontScale 写入 html data-font-scale，省略参数时使用当前偏好', () => {
    setPref('fontScale', 'xl');
    expect(applyFontScale()).toBe('xl');
    expect(currentAttr()).toBe('xl');

    applyFontScale('sm');
    expect(currentAttr()).toBe('sm');
    expect(applyFontScale('lg')).toBe('lg');
    expect(currentAttr()).toBe('lg');
  });

  it('applyFontScale 对非法档位回退为标准', () => {
    applyFontScale('huge' as never);
    expect(currentAttr()).toBe('md');

    // 损坏/非法存储值由 getPrefs 回退，applyFontScale() 也跟着回退。
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: true, fontScale: 'giant' }),
    );
    expect(applyFontScale()).toBe('md');
    expect(currentAttr()).toBe('md');
  });

  it('无 document 环境下 applyFontScale 安全返回且不抛错', () => {
    vi.stubGlobal('document', undefined);
    expect(() => applyFontScale('lg')).not.toThrow();
    expect(applyFontScale('xl')).toBe('xl');
    expect(applyFontScale('bad' as never)).toBe('md');
  });

  it('initFontScale 启动时应用已保存字号并订阅后续变化', () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false, fontScale: 'lg' }),
    );
    cleanup = initFontScale();
    expect(currentAttr()).toBe('lg');

    setPref('fontScale', 'xl');
    expect(currentAttr()).toBe('xl');
    expect(getPrefs().fontScale).toBe('xl');

    setPref('fontScale', 'sm');
    expect(currentAttr()).toBe('sm');

    cleanup();
    cleanup = null;
    setPref('fontScale', 'md');
    // 取消订阅后不再跟随偏好更新。
    expect(currentAttr()).toBe('sm');
  });

  it('initFontScale 重复调用（如 HMR）复用同一个订阅', () => {
    const first = initFontScale();
    const second = initFontScale();
    cleanup = first;
    expect(currentAttr()).toBe('md');

    setPref('fontScale', 'lg');
    expect(currentAttr()).toBe('lg');

    first();
    second();
    cleanup = null;
    setPref('fontScale', 'xl');
    expect(currentAttr()).toBe('lg');
  });

  it('未初始化时 setPref 不会自行写入 data-font-scale', () => {
    setPref('fontScale', 'lg');
    expect(currentAttr()).toBeUndefined();
  });
});
