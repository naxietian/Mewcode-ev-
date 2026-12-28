import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, render, screen } from '@testing-library/react';
import {
  DEFAULT_PREFS,
  PREFS_STORAGE_KEY,
  getPrefs,
  isFontScale,
  isLanguage,
  setPref,
  usePrefs,
} from './prefs';

function PrefProbe() {
  const prefs = usePrefs();
  return createElement(
    'span',
    null,
    createElement('span', { 'data-testid': 'pref-value' }, String(prefs.toolResultsCollapsed)),
    createElement('span', { 'data-testid': 'pref-font-scale' }, prefs.fontScale),
  );
}

beforeEach(() => {
  window.localStorage.removeItem(PREFS_STORAGE_KEY);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.removeItem(PREFS_STORAGE_KEY);
});

describe('prefs', () => {
  it('未写入偏好时默认开启工具结果自动折叠，字号默认标准', () => {
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
    expect(DEFAULT_PREFS.toolResultsCollapsed).toBe(true);
    expect(DEFAULT_PREFS.fontScale).toBe('md');
    expect(DEFAULT_PREFS.composerHeight).toBe(104);
    expect(DEFAULT_PREFS.sidebarWidth).toBe(272);
  });

  it('isFontScale 只接受四档合法字号', () => {
    expect(['sm', 'md', 'lg', 'xl'].every(isFontScale)).toBe(true);
    expect(isFontScale('huge')).toBe(false);
    expect(isFontScale('')).toBe(false);
    expect(isFontScale(1)).toBe(false);
    expect(isFontScale(undefined)).toBe(false);
  });

  it('setPref 写入 localStorage 并立即反映到 getPrefs', () => {
    setPref('toolResultsCollapsed', false);
    expect(getPrefs().toolResultsCollapsed).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      ...DEFAULT_PREFS,
      toolResultsCollapsed: false,
    });
    setPref('toolResultsCollapsed', true);
    expect(getPrefs().toolResultsCollapsed).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      ...DEFAULT_PREFS,
      toolResultsCollapsed: true,
    });
  });

  it('setPref 持久化 fontScale，并保留 toolResultsCollapsed', () => {
    setPref('toolResultsCollapsed', false);
    setPref('fontScale', 'xl');
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: false, fontScale: 'xl' });
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      ...DEFAULT_PREFS,
      toolResultsCollapsed: false,
      fontScale: 'xl',
    });

    setPref('fontScale', 'md');
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: false, fontScale: 'md' });
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      ...DEFAULT_PREFS,
      toolResultsCollapsed: false,
      fontScale: 'md',
    });
  });

  it('localStorage 中的损坏内容或非法值逐字段回退到默认值', () => {
    window.localStorage.setItem(PREFS_STORAGE_KEY, '{bad json');
    expect(getPrefs()).toEqual(DEFAULT_PREFS);

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ toolResultsCollapsed: 'yes' }));
    expect(getPrefs()).toEqual(DEFAULT_PREFS);

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(['toolResultsCollapsed']));
    expect(getPrefs()).toEqual(DEFAULT_PREFS);

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false, fontScale: 'huge' }),
    );
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: false });

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false, fontScale: 2 }),
    );
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: false });
  });

  it('旧版只保存 toolResultsCollapsed 的偏好可兼容读取', () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false }),
    );
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: false });
  });

  it('composerHeight 与 sidebarWidth 会被夹紧到合法范围，非法值回退默认', () => {
    setPref('composerHeight', 10);
    expect(getPrefs().composerHeight).toBe(56);
    setPref('composerHeight', 9999);
    expect(getPrefs().composerHeight).toBe(520);
    setPref('sidebarWidth', 10);
    expect(getPrefs().sidebarWidth).toBe(200);
    setPref('sidebarWidth', 9999);
    expect(getPrefs().sidebarWidth).toBe(480);

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ composerHeight: 'tall', sidebarWidth: null }),
    );
    expect(getPrefs().composerHeight).toBe(104);
    expect(getPrefs().sidebarWidth).toBe(272);
  });

  it('外部改写 localStorage 后下一次读取会重新解析', () => {
    setPref('toolResultsCollapsed', false);
    expect(getPrefs().toolResultsCollapsed).toBe(false);

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: true, fontScale: 'lg' }),
    );
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: true, fontScale: 'lg' });

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ toolResultsCollapsed: true }));
    expect(getPrefs()).toEqual(DEFAULT_PREFS);

    window.localStorage.removeItem(PREFS_STORAGE_KEY);
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
  });

  it('usePrefs 订阅 setPref 的变化并刷新组件', () => {
    render(createElement(PrefProbe));
    expect(screen.getByTestId('pref-value')).toHaveTextContent('true');
    expect(screen.getByTestId('pref-font-scale')).toHaveTextContent('md');

    act(() => {
      setPref('toolResultsCollapsed', false);
    });
    expect(screen.getByTestId('pref-value')).toHaveTextContent('false');

    act(() => {
      setPref('toolResultsCollapsed', true);
    });
    expect(screen.getByTestId('pref-value')).toHaveTextContent('true');

    act(() => {
      setPref('fontScale', 'lg');
    });
    expect(screen.getByTestId('pref-font-scale')).toHaveTextContent('lg');

    act(() => {
      setPref('fontScale', 'xl');
    });
    expect(screen.getByTestId('pref-font-scale')).toHaveTextContent('xl');
  });

  it('language 默认 zh，isLanguage 只接受 zh/en，setPref 持久化并保留其它字段', () => {
    expect(DEFAULT_PREFS.language).toBe('zh');
    expect(isLanguage('zh')).toBe(true);
    expect(isLanguage('en')).toBe(true);
    expect(isLanguage('fr')).toBe(false);
    expect(isLanguage('zh-CN')).toBe(false);
    expect(isLanguage(undefined)).toBe(false);

    setPref('toolResultsCollapsed', false);
    setPref('language', 'en');
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, toolResultsCollapsed: false, language: 'en' });
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      ...DEFAULT_PREFS,
      toolResultsCollapsed: false,
      language: 'en',
    });

    setPref('language', 'zh');
    expect(getPrefs().language).toBe('zh');
  });

  it('localStorage 中非法 language（含旧数据缺失）回退默认 zh', () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ language: 'fr', fontScale: 'lg' }),
    );
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, fontScale: 'lg' });
    expect(getPrefs().language).toBe('zh');

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ language: 'EN' }));
    expect(getPrefs().language).toBe('zh');

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ language: 1 }));
    expect(getPrefs().language).toBe('zh');

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ fontScale: 'lg' }));
    expect(getPrefs().language).toBe('zh');
  });

  it('存储不可用时仍保留内存态，不抛错', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    expect(() => setPref('toolResultsCollapsed', false)).not.toThrow();
    // jsdom 里 setItem 抛错后 localStorage 未写入，但内存缓存已更新。
    expect(getPrefs().toolResultsCollapsed).toBe(false);
    setItem.mockRestore();
  });
});
