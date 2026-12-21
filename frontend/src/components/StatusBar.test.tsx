import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { STATUS_EXPANDED_KEY, StatusBar, fmt, pressureLevel } from './StatusBar';

beforeEach(() => {
  window.localStorage.clear();
});

function renderBar(props: Partial<Parameters<typeof StatusBar>[0]> = {}) {
  return render(
    <MantineProvider>
      <StatusBar sessionId="abcdef123456" blocks={3} usage={null} {...props} />
    </MantineProvider>,
  );
}

function progressSection(): HTMLElement {
  const section = screen.getByTestId('context-bar').querySelector('[role="progressbar"]');
  expect(section).not.toBeNull();
  return section as HTMLElement;
}

describe('fmt（用量数字缩写）', () => {
  it('千/百万级各保留一位小数，小数量原样', () => {
    expect(fmt(0)).toBe('0');
    expect(fmt(999)).toBe('999');
    expect(fmt(1_000)).toBe('1.0k');
    expect(fmt(1_234)).toBe('1.2k');
    expect(fmt(1_000_000)).toBe('1.0M');
    expect(fmt(2_500_000)).toBe('2.5M');
  });

  it('999_960 四舍五入到百万级，不显示 1000.0k', () => {
    expect(fmt(999_960)).toBe('1.0M');
    expect(fmt(999_999)).toBe('1.0M');
    expect(fmt(999_499)).toBe('999.5k');
  });
});

describe('StatusBar（本轮/累计用量与上下文压力）', () => {
  it('本轮 ↑ 与本轮 ↓、累计缩写、上下文压力条按比例填充', () => {
    renderBar({
      usage: { input: 100, output: 20 },
      totals: { input: 1_000, output: 200 },
      context: { used: 50_000, window: 200_000 },
    });
    expect(screen.getByTestId('usage')).toHaveTextContent('本轮 ↑100 ↓20');
    expect(screen.getByTestId('usage-totals')).toHaveTextContent('累计 ↑1.0k ↓200');
    const bar = screen.getByTestId('context-bar');
    expect(bar).toHaveAttribute('data-level', 'ok');
    expect(progressSection()).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByTestId('context-percent')).toHaveTextContent('25%');
  });

  it('低于 10% 时百分比保留一位小数，小对话能看到增长', () => {
    renderBar({ context: { used: 611, window: 128_000 } });
    expect(screen.getByTestId('context-percent')).toHaveTextContent('0.5%');
  });

  it('上下文占用 80%–95% 用警示色、≥95% 用危急色', () => {
    const first = renderBar({ context: { used: 85_000, window: 100_000 } });
    expect(screen.getByTestId('context-bar')).toHaveAttribute('data-level', 'warning');
    expect(progressSection().getAttribute('style') ?? '').toContain('yellow');
    first.unmount();

    renderBar({ context: { used: 96_000, window: 100_000 } });
    expect(screen.getByTestId('context-bar')).toHaveAttribute('data-level', 'error');
    expect(progressSection().getAttribute('style') ?? '').toContain('red');
  });

  it('缺 usage / context 时显示占位且不渲染压力条', () => {
    renderBar({ usage: null, totals: undefined, context: undefined });
    expect(screen.queryByTestId('context-bar')).not.toBeInTheDocument();
    expect(screen.getByTestId('usage')).toHaveTextContent('本轮 —');
    expect(screen.getByTestId('usage-totals')).toHaveTextContent('累计 ↑0 ↓0');
  });

  it('used 为 0 时即使 window 有值也不渲染压力条', () => {
    renderBar({ context: { used: 0, window: 100_000 } });
    expect(screen.queryByTestId('context-bar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('context-percent')).not.toBeInTheDocument();
  });
});

describe('StatusBar（紧凑默认 / 展开切换 / 持久化）', () => {
  it('默认是紧凑单行：仍保留小进度条、百分比与用量锚点，但不显示标签与数值明细', () => {
    renderBar({
      usage: { input: 100, output: 20 },
      totals: { input: 1_000, output: 200 },
      context: { used: 50_000, window: 200_000 },
    });
    const bar = screen.getByTestId('status-bar');
    expect(bar).toHaveAttribute('data-expanded', 'false');
    expect(bar.className).toContain('is-compact');
    expect(screen.getByTestId('statusbar-toggle')).toHaveAccessibleName('展开状态栏详情');
    expect(screen.getByTestId('statusbar-toggle')).toHaveTextContent('详情');
    expect(screen.getByTestId('usage')).toHaveTextContent('本轮 ↑100 ↓20');
    expect(screen.getByTestId('usage-totals')).toHaveTextContent('累计 ↑1.0k ↓200');
    expect(progressSection()).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByTestId('context-percent')).toHaveTextContent('25%');
    // 紧凑模式不渲染展开态才有的标签与 used/window 明细
    expect(screen.queryByTestId('context-values')).not.toBeInTheDocument();
    expect(screen.queryByText('上下文')).not.toBeInTheDocument();
    // 默认不写 localStorage，只有用户切换后才持久化
    expect(window.localStorage.getItem(STATUS_EXPANDED_KEY)).toBeNull();
  });

  it('点击「详情」展开完整布局，并把展开态写入 localStorage', () => {
    renderBar({
      usage: { input: 100, output: 20 },
      totals: { input: 1_000, output: 200 },
      context: { used: 50_000, window: 200_000 },
    });
    fireEvent.click(screen.getByTestId('statusbar-toggle'));
    const bar = screen.getByTestId('status-bar');
    expect(bar).toHaveAttribute('data-expanded', 'true');
    expect(bar.className).toContain('is-expanded');
    expect(screen.getByTestId('statusbar-toggle')).toHaveAccessibleName('收起状态栏详情');
    expect(screen.getByTestId('statusbar-toggle')).toHaveTextContent('收起');
    expect(screen.getByTestId('context-values')).toHaveTextContent('50.0k / 200.0k');
    expect(screen.getByText('上下文')).toBeInTheDocument();
    expect(screen.getByTestId('usage')).toHaveTextContent('本轮 ↑100 ↓20');
    expect(progressSection()).toHaveAttribute('aria-valuenow', '25');
    expect(window.localStorage.getItem(STATUS_EXPANDED_KEY)).toBe('1');
  });

  it('重新挂载时读取持久化的展开态；再次点击收起重写为 0', () => {
    const first = renderBar({
      usage: { input: 100, output: 20 },
      context: { used: 50_000, window: 200_000 },
    });
    fireEvent.click(screen.getByTestId('statusbar-toggle'));
    expect(window.localStorage.getItem(STATUS_EXPANDED_KEY)).toBe('1');
    first.unmount();

    const second = renderBar({
      usage: { input: 100, output: 20 },
      context: { used: 50_000, window: 200_000 },
    });
    expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'true');
    expect(screen.getByTestId('context-values')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('statusbar-toggle'));
    expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'false');
    expect(window.localStorage.getItem(STATUS_EXPANDED_KEY)).toBe('0');
    second.unmount();

    renderBar({
      usage: { input: 100, output: 20 },
      context: { used: 50_000, window: 200_000 },
    });
    expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'false');
  });

  it('localStorage 里存的是旧值/非法值时回退为紧凑默认态', () => {
    window.localStorage.setItem(STATUS_EXPANDED_KEY, 'yes');
    renderBar({ context: { used: 50_000, window: 200_000 } });
    expect(screen.getByTestId('status-bar')).toHaveAttribute('data-expanded', 'false');
  });

  it('展开态下 80%–95% 仍是警示黄、≥95% 仍是危急红（语义与颜色不因布局变化）', () => {
    window.localStorage.setItem(STATUS_EXPANDED_KEY, '1');
    const first = renderBar({ context: { used: 85_000, window: 100_000 } });
    expect(screen.getByTestId('context-bar')).toHaveAttribute('data-level', 'warning');
    expect(progressSection().getAttribute('style') ?? '').toContain('yellow');
    expect(screen.getByTestId('context-values')).toHaveTextContent('85.0k / 100.0k');
    first.unmount();

    renderBar({ context: { used: 96_000, window: 100_000 } });
    expect(screen.getByTestId('context-bar')).toHaveAttribute('data-level', 'error');
    expect(progressSection().getAttribute('style') ?? '').toContain('red');
    expect(screen.getByTestId('context-values')).toHaveTextContent('96.0k / 100.0k');
  });

  it('压力分级边界：80% 起警告，95% 起危急', () => {
    expect(pressureLevel(0.79)).toBe('ok');
    expect(pressureLevel(0.8)).toBe('warning');
    expect(pressureLevel(0.949)).toBe('warning');
    expect(pressureLevel(0.95)).toBe('error');
  });
});
