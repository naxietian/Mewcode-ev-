import { describe, expect, it } from 'vitest';

import {
  TITLEBAR_HEIGHT,
  TITLEBAR_OVERLAY_COLOR,
  titleBarBackground,
  titleBarTheme,
} from '../src/titlebar';

describe('窗口控制按钮覆盖层主题', () => {
  it('高度与前端顶栏一致（48px，整数）', () => {
    expect(TITLEBAR_HEIGHT).toBe(48);
    expect(titleBarTheme(false).height).toBe(48);
    expect(titleBarTheme(true).height).toBe(48);
  });

  it('覆盖层底色透明，符号色对齐顶栏图标色', () => {
    expect(TITLEBAR_OVERLAY_COLOR).toBe('rgba(0, 0, 0, 0)');
    expect(titleBarTheme(false)).toEqual({
      color: TITLEBAR_OVERLAY_COLOR,
      symbolColor: '#52615d',
      height: 48,
    });
    expect(titleBarTheme(true)).toEqual({
      color: TITLEBAR_OVERLAY_COLOR,
      symbolColor: '#9fb0ac',
      height: 48,
    });
  });

  it('加载期底色与顶栏 --bg 一致', () => {
    expect(titleBarBackground(false)).toBe('#f4f6f5');
    expect(titleBarBackground(true)).toBe('#0a0f0e');
  });
});
