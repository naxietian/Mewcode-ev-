import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, render, screen } from '@testing-library/react';
import {
  DEFAULT_PREFS,
  PREFS_STORAGE_KEY,
  getPrefs,
  isFontScale,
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
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'md' });
    expect(DEFAULT_PREFS.toolResultsCollapsed).toBe(true);
    expect(DEFAULT_PREFS.fontScale).toBe('md');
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
      toolResultsCollapsed: false,
      fontScale: 'md',
    });
    setPref('toolResultsCollapsed', true);
    expect(getPrefs().toolResultsCollapsed).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: true,
      fontScale: 'md',
    });
  });

  it('setPref 持久化 fontScale，并保留 toolResultsCollapsed', () => {
    setPref('toolResultsCollapsed', false);
    setPref('fontScale', 'xl');
    expect(getPrefs()).toEqual({ toolResultsCollapsed: false, fontScale: 'xl' });
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: false,
      fontScale: 'xl',
    });

    setPref('fontScale', 'md');
    expect(getPrefs()).toEqual({ toolResultsCollapsed: false, fontScale: 'md' });
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: false,
      fontScale: 'md',
    });
  });

  it('localStorage 中的损坏内容或非法值逐字段回退到默认值', () => {
    window.localStorage.setItem(PREFS_STORAGE_KEY, '{bad json');
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'md' });

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ toolResultsCollapsed: 'yes' }));
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'md' });

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(['toolResultsCollapsed']));
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'md' });

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false, fontScale: 'huge' }),
    );
    expect(getPrefs()).toEqual({ toolResultsCollapsed: false, fontScale: 'md' });

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false, fontScale: 2 }),
    );
    expect(getPrefs()).toEqual({ toolResultsCollapsed: false, fontScale: 'md' });
  });

  it('旧版只保存 toolResultsCollapsed 的偏好可兼容读取', () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: false }),
    );
    expect(getPrefs()).toEqual({ toolResultsCollapsed: false, fontScale: 'md' });
  });

  it('外部改写 localStorage 后下一次读取会重新解析', () => {
    setPref('toolResultsCollapsed', false);
    expect(getPrefs().toolResultsCollapsed).toBe(false);

    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: true, fontScale: 'lg' }),
    );
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'lg' });

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ toolResultsCollapsed: true }));
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'md' });

    window.localStorage.removeItem(PREFS_STORAGE_KEY);
    expect(getPrefs()).toEqual({ toolResultsCollapsed: true, fontScale: 'md' });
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
