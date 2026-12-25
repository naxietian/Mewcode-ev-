/**
 * Windows 窗口控制按钮覆盖层（Window Controls Overlay）的主题参数。
 * 顶栏本身是应用自绘的标题栏，原生最小化/最大化/关闭按钮叠在顶栏右侧；
 * 覆盖层底色与顶栏背景一致、符号色与顶栏图标一致，避免出现两块颜色。
 * 取值与 frontend/src/styles/global.css 的 --bg / --fg-dim 对齐。
 */
export const TITLEBAR_HEIGHT = 48;

export interface TitleBarTheme {
  color: string;
  symbolColor: string;
  height: number;
}

/**
 * 覆盖层底色用透明：原生按钮只负责图标和点击区域，顶栏自己的背景与
 * 底部 1px 分隔线完整透出，避免覆盖层色块盖住底线、与顶栏形成割裂。
 * 若平台不支持透明（会回退成黑色/不透明），再由调用方降级为同色覆盖。
 */
export const TITLEBAR_OVERLAY_COLOR = 'rgba(0, 0, 0, 0)';

export function titleBarTheme(dark: boolean): TitleBarTheme {
  return {
    color: TITLEBAR_OVERLAY_COLOR,
    symbolColor: dark ? '#9fb0ac' : '#52615d',
    height: TITLEBAR_HEIGHT,
  };
}

/** 窗口加载期/标题栏底色，与 frontend --bg 对齐。 */
export function titleBarBackground(dark: boolean): string {
  return dark ? '#0a0f0e' : '#f4f6f5';
}
