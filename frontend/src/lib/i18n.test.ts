import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement, Fragment } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { PREFS_STORAGE_KEY, getPrefs, setPref } from './prefs';
import {
  DICTIONARIES,
  getLang,
  setLang,
  t,
  translate,
  useI18n,
  type Lang,
} from './i18n';
import { LanguageSelect } from '../components/LanguageSelect';
import { Welcome } from '../components/Welcome';

const ZH_TITLE = 'Hey，开始今天的创作吧！';
const EN_TITLE = "Hey, let's start creating today!";

beforeEach(() => {
  window.localStorage.removeItem(PREFS_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(PREFS_STORAGE_KEY);
  document.documentElement.removeAttribute('lang');
});

describe('i18n 纯函数', () => {
  it('默认语言为 zh，t 返回中文文案', () => {
    expect(getLang()).toBe('zh');
    expect(t('welcome.title')).toBe(ZH_TITLE);
    expect(t('status.blocks', { count: 3 })).toBe('· 3 块');
    expect(t('common.cancel')).toBe('取消');
  });

  it('translate 支持 {name} 占位符插值，未知变量保持原样', () => {
    expect(translate('zh', 'status.contextTitle', { used: '1.2k', window: '128k' })).toBe(
      '上下文 1.2k / 128k tokens',
    );
    expect(translate('en', 'status.turn', { input: '1.2k', output: '300' })).toBe(
      'Turn ↑1.2k ↓300',
    );
    expect(translate('en', 'question.defaultHeader', { index: 2 })).toBe('Question 2');
    expect(translate('zh', 'question.defaultHeader', { index: 1 })).toBe('问题 1');
    expect(translate('en', 'status.blocks', { other: 'x' })).toBe('· {count} blocks');
  });

  it('en 缺失的 key 回退 zh 字典，zh 也缺失时回退 key 本身', () => {
    const enTable = DICTIONARIES.en as unknown as Record<string, string>;
    const original = enTable['welcome.example0'];
    delete enTable['welcome.example0'];
    try {
      expect(translate('en', 'welcome.example0')).toBe(DICTIONARIES.zh['welcome.example0']);
    } finally {
      enTable['welcome.example0'] = original;
    }

    expect(translate('en', 'no.such.key')).toBe('no.such.key');
    expect(translate('zh', 'no.such.key')).toBe('no.such.key');
    expect(t('no.such.key')).toBe('no.such.key');
    // 非法运行时语言参数按 zh 处理，不抛错。
    expect(translate('fr' as unknown as Lang, 'welcome.title')).toBe(ZH_TITLE);
  });

  it('setLang 切换为 en 后 t 返回英文、持久化到 localStorage 并同步 html lang', () => {
    setLang('en');
    expect(getLang()).toBe('en');
    expect(t('welcome.title')).toBe(EN_TITLE);
    expect(t('common.cancel')).toBe('Cancel');
    expect(document.documentElement.lang).toBe('en');
    expect(getPrefs().language).toBe('en');
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toMatchObject({
      language: 'en',
    });

    setLang('zh');
    expect(getLang()).toBe('zh');
    expect(t('welcome.title')).toBe(ZH_TITLE);
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(getPrefs().language).toBe('zh');
  });

  it('非法 prefs.language 回退 zh', () => {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ language: 'fr' }));
    expect(getLang()).toBe('zh');
    expect(t('welcome.title')).toBe(ZH_TITLE);

    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ language: 123 }));
    expect(getLang()).toBe('zh');
    expect(t('common.submit')).toBe('提交');
  });

  it('启动时读取已持久化的 en 偏好', () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ language: 'en', fontScale: 'lg' }),
    );
    expect(getLang()).toBe('en');
    expect(t('welcome.title')).toBe(EN_TITLE);
    expect(getPrefs().fontScale).toBe('lg');
  });
});

describe('useI18n', () => {
  it('挂载后返回当前语言并在 setLang 后即时重渲染', () => {
    const { result } = renderHook(() => useI18n());
    expect(result.current.lang).toBe('zh');
    expect(result.current.t('welcome.title')).toBe(ZH_TITLE);
    expect(document.documentElement.lang).toBe('zh-CN');

    act(() => {
      result.current.setLang('en');
    });
    expect(result.current.lang).toBe('en');
    expect(result.current.t('welcome.title')).toBe(EN_TITLE);
    expect(document.documentElement.lang).toBe('en');

    act(() => {
      result.current.setLang('zh');
    });
    expect(result.current.lang).toBe('zh');
    expect(result.current.t('welcome.title')).toBe(ZH_TITLE);
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  it('通过 setPref 外部切换语言时已挂载组件同样刷新', () => {
    const { result } = renderHook(() => useI18n());
    expect(result.current.t('common.cancel')).toBe('取消');

    act(() => {
      setPref('language', 'en');
    });
    expect(result.current.lang).toBe('en');
    expect(result.current.t('common.cancel')).toBe('Cancel');
    expect(document.documentElement.lang).toBe('en');

    act(() => {
      setPref('language', 'zh');
    });
    expect(result.current.lang).toBe('zh');
    expect(result.current.t('common.cancel')).toBe('取消');
  });

  it('初始持久化 en 时首次挂载即为英文并同步 html lang', () => {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ language: 'en' }));
    const { result } = renderHook(() => useI18n());
    expect(result.current.lang).toBe('en');
    expect(result.current.t('welcome.title')).toBe(EN_TITLE);
    expect(document.documentElement.lang).toBe('en');
  });
});

describe('LanguageSelect 与界面切换', () => {
  it('下拉选项为简体中文 / English，带 aria-label，切换后 Welcome 文案立即变化并持久化', () => {
    render(
      createElement(
        Fragment,
        null,
        createElement(LanguageSelect),
        createElement(Welcome, { configured: true, onOpenModelSettings: () => {} }),
      ),
    );

    const select = screen.getByTestId('language-select');
    expect(select.tagName).toBe('SELECT');
    expect(select).toHaveAttribute('aria-label', '界面语言');
    expect(select).toHaveValue('zh');
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toEqual([
      '简体中文',
      'English',
    ]);
    expect(screen.getByTestId('timeline-empty')).toHaveTextContent(ZH_TITLE);
    expect(screen.getByText('试着这样问')).toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'en' } });

    expect(screen.getByTestId('timeline-empty')).toHaveTextContent(EN_TITLE);
    expect(screen.getByText('Try asking')).toBeInTheDocument();
    expect(screen.getByTestId('language-select')).toHaveAttribute('aria-label', 'Language');
    expect(screen.getByTestId('language-select')).toHaveValue('en');
    expect(document.documentElement.lang).toBe('en');
    expect(getPrefs().language).toBe('en');
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toMatchObject({
      language: 'en',
    });

    fireEvent.change(screen.getByTestId('language-select'), { target: { value: 'zh' } });
    expect(screen.getByTestId('timeline-empty')).toHaveTextContent(ZH_TITLE);
    expect(document.documentElement.lang).toBe('zh-CN');
  });
});
