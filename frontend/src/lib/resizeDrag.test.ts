import { afterEach, describe, expect, it, vi } from 'vitest';
import { startPointerResize, type PointerResizeStart } from './resizeDrag';

function pointerStart(overrides: Partial<PointerResizeStart> = {}): PointerResizeStart {
  return {
    clientX: 100,
    clientY: 100,
    button: 0,
    pointerId: 7,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    currentTarget: null,
    ...overrides,
  };
}

function pointerEvent(type: string, init: { clientX?: number; clientY?: number } = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  return event;
}

afterEach(() => {
  document.body.className = '';
  document.body.removeAttribute('style');
});

describe('startPointerResize', () => {
  it('拖拽期间添加 body 游标类、转发 move，pointerup 结束并只回调一次', () => {
    const onMove = vi.fn();
    const onEnd = vi.fn();
    const start = pointerStart();
    const cleanup = startPointerResize(start, { axis: 'horizontal', onMove, onEnd });

    expect(start.preventDefault).toHaveBeenCalled();
    expect(start.stopPropagation).toHaveBeenCalled();
    expect(document.body.classList.contains('mew-resizing-horizontal')).toBe(true);

    window.dispatchEvent(pointerEvent('pointermove', { clientX: 160, clientY: 20 }));
    expect(onMove).toHaveBeenLastCalledWith(160, 20);
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 220, clientY: 30 }));
    expect(onMove).toHaveBeenLastCalledWith(220, 30);
    expect(onEnd).not.toHaveBeenCalled();

    window.dispatchEvent(pointerEvent('pointerup'));
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith(false);
    expect(document.body.classList.contains('mew-resizing-horizontal')).toBe(false);

    // 结束后监听器已移除，继续 move 不再回调。
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 999 }));
    expect(onMove).toHaveBeenCalledTimes(2);
    cleanup();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('pointercancel / blur / 主动 cleanup 均按取消结束，且只回调一次', () => {
    for (const trigger of ['pointercancel', 'blur', 'cleanup'] as const) {
      const onEnd = vi.fn();
      const cleanup = startPointerResize(pointerStart(), {
        axis: 'vertical',
        onMove: vi.fn(),
        onEnd,
      });
      expect(document.body.classList.contains('mew-resizing-vertical')).toBe(true);
      if (trigger === 'cleanup') cleanup();
      else window.dispatchEvent(new Event(trigger));
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(onEnd).toHaveBeenCalledWith(true);
      expect(document.body.classList.contains('mew-resizing-vertical')).toBe(false);
      cleanup();
      window.dispatchEvent(new Event('pointercancel'));
      expect(onEnd).toHaveBeenCalledTimes(1);
    }
  });

  it('非主键不启动拖拽、不添加游标类', () => {
    const onMove = vi.fn();
    const onEnd = vi.fn();
    const preventDefault = vi.fn();
    const cleanup = startPointerResize(pointerStart({ button: 2, preventDefault }), {
      axis: 'vertical',
      onMove,
      onEnd,
    });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(false);
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 5, clientY: 5 }));
    expect(onMove).not.toHaveBeenCalled();
    cleanup();
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('支持 pointer capture 时捕获/释放，并在不可捕获时静默降级', () => {
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    startPointerResize(pointerStart({ currentTarget: { setPointerCapture, releasePointerCapture } }), {
      axis: 'horizontal',
      onMove: vi.fn(),
      onEnd: vi.fn(),
    });
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    window.dispatchEvent(pointerEvent('pointerup'));
    expect(releasePointerCapture).toHaveBeenCalledWith(7);

    // 抛错的宿主环境（如 jsdom 的未实现实现）不影响拖拽。
    const throwing = {
      setPointerCapture: vi.fn(() => {
        throw new Error('not supported');
      }),
      releasePointerCapture: vi.fn(() => {
        throw new Error('not supported');
      }),
    };
    const onMove = vi.fn();
    startPointerResize(pointerStart({ currentTarget: throwing }), {
      axis: 'horizontal',
      onMove,
      onEnd: vi.fn(),
    });
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 42 }));
    expect(onMove).toHaveBeenCalledWith(42, 0);
    expect(() => window.dispatchEvent(pointerEvent('pointerup'))).not.toThrow();
  });
});
