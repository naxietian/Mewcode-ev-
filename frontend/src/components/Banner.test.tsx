import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Banner } from './Banner';

afterEach(cleanup);

describe('Banner', () => {
  it('按文案自动判定语义色调，支持旧 color 入参覆盖', () => {
    const { container, rerender } = render(<Banner text="连接断开，正在重连…" />);
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'warning');

    rerender(<Banner text="已导出：/tmp/session.md" />);
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'success');

    rerender(<Banner text="被观察的会话不存在或已结束" />);
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'danger');

    rerender(<Banner text="普通提示" color="blue" />);
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'info');

    rerender(<Banner text="旧红" color="red" />);
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'danger');

    rerender(<Banner text="旧绿" color="teal" />);
    expect(container.querySelector('.mew-banner')).toHaveAttribute('data-tone', 'success');
  });

  it('text 为空时不渲染', () => {
    const { container } = render(<Banner text={null} />);
    expect(container.querySelector('.mew-banner')).toBeNull();
  });

  it('role=status + aria-live=polite，供读屏播报', () => {
    render(<Banner text="事件出现缺口，正在重新同步…" />);
    const banner = screen.getByRole('status');
    expect(banner).toHaveAttribute('aria-live', 'polite');
    expect(banner).toHaveAttribute('aria-atomic', 'true');
    expect(banner).toHaveTextContent('事件出现缺口，正在重新同步…');
  });

  it('不传 onClose 时不渲染关闭按钮', () => {
    render(<Banner text="连接断开，正在重连…" />);
    expect(screen.queryByTestId('banner-close')).toBeNull();
    expect(screen.queryByRole('button', { name: '关闭提示' })).toBeNull();
  });

  it('传入 onClose 时渲染关闭按钮并触发回调', () => {
    const onClose = vi.fn();
    render(<Banner text="连接断开，正在重连…" onClose={onClose} />);
    const close = screen.getByTestId('banner-close');
    expect(close).toHaveAttribute('aria-label', '关闭提示');
    expect(close.tagName).toBe('BUTTON');
    expect(close.querySelector('svg')).not.toBeNull();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    // 关闭按钮只是回调，不自行隐藏（由父级状态决定）
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});
