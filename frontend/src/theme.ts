import { createTheme, type MantineColorsTuple } from '@mantine/core';

/**
 * 设计 token 映射（spec D3 / M6-A）：
 *  - 语义色一律走 CSS 自定义属性（见 src/styles/global.css），组件不写字面量颜色；
 *  - 品牌强调色保留 mew 青绿（用户指定保留），浅色用 8 档、深色用 5 档保证对比度；
 *  - 字体：正文系统 UI 字体，代码/路径/数字 JetBrains Mono。
 */
const mew: MantineColorsTuple = [
  '#e8f8f2',
  '#cdf0e3',
  '#9fe3cc',
  '#67d3b0',
  '#3cc498',
  '#1eb88a',
  '#12a678',
  '#0b8a68',
  '#087a5c',
  '#066a50',
];

const FONT_SANS =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';
const FONT_MONO =
  '"JetBrains Mono Variable", "JetBrains Mono", "Fira Code", "Cascadia Code", Consolas, "Courier New", monospace';

export const theme = createTheme({
  primaryColor: 'mew',
  colors: { mew },
  primaryShade: { light: 8, dark: 5 },
  defaultRadius: 'md',
  fontFamily: FONT_SANS,
  fontFamilyMonospace: FONT_MONO,
  fontSizes: {
    xs: '0.75rem',
    sm: '0.875rem',
    md: '1rem',
    lg: '1.125rem',
    xl: '1.25rem',
  },
  spacing: {
    xs: '0.5rem',
    sm: '0.75rem',
    md: '1rem',
    lg: '1.5rem',
    xl: '2rem',
  },
  headings: {
    fontFamily: FONT_SANS,
    fontWeight: '600',
    sizes: {
      h1: { fontSize: '1.5rem', lineHeight: '1.9rem', fontWeight: '600' },
      h2: { fontSize: '1.25rem', lineHeight: '1.6rem', fontWeight: '600' },
      h3: { fontSize: '1.125rem', lineHeight: '1.45rem', fontWeight: '600' },
    },
  },
  components: {
    // 输入框和按钮的视觉统一由 global.css 的语义 token 接管，这里只调默认尺寸/圆角。
    Textarea: { defaultProps: { radius: 'md' } },
    Button: { defaultProps: { radius: 'md' } },
    Badge: { defaultProps: { radius: 'sm' } },
    Tooltip: { defaultProps: { radius: 'sm' } },
    Paper: { defaultProps: { radius: 'lg' } },
  },
});

export type AppColorScheme = 'light' | 'dark' | 'auto';

/** ?theme=light|dark 可强制；缺省按系统（Mantine auto → prefers-color-scheme）。 */
export function resolveColorScheme(raw: string | null | undefined): AppColorScheme {
  return raw === 'light' || raw === 'dark' ? raw : 'auto';
}

/**
 * 解析最终生效的明暗：?theme 强制 > localStorage 记忆 > 系统偏好。
 * 返回 'light' | 'dark'（'auto' 只作为「跟随系统」的偏好存储，不直接用于渲染）。
 */
export function resolveEffectiveScheme(
  forced: string | null | undefined,
  stored: string | null | undefined,
  systemDark: boolean,
): 'light' | 'dark' {
  if (forced === 'light' || forced === 'dark') return forced;
  if (stored === 'light' || stored === 'dark') return stored;
  return systemDark ? 'dark' : 'light';
}
