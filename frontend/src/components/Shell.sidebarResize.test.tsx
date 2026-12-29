import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Shell } from './Shell';
import { PREFS_STORAGE_KEY } from '../lib/prefs';
import { useSessionStore } from '../stores/session';

const ORIGINAL_WIDTH = window.innerWidth;
const ORIGINAL_HEIGHT = window.innerHeight;

function setViewport(width: number, height = 840) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true });
}

function storedPrefs(): Record<string, unknown> {
  return JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}') as Record<string, unknown>;
}

function renderShell() {
  return render(
    <MantineProvider>
      <Shell link="online" onOpenSettings={() => undefined}>
        <div>时间线</div>
      </Shell>
    </MantineProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  setViewport(1024);
  useSessionStore.setState({ token: '', sessions: [], currentId: null, healthy: false });
  // jsdom 没有 PointerEvent：用 MouseEvent 垫一层，保证 clientX/button/pointerId 透传。
  if (typeof (window as unknown as { PointerEvent?: unknown }).PointerEvent === 'undefined') {
    class PointerEventPolyfill extends MouseEvent {
      pointerId: number;
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
        this.pointerType = init.pointerType ?? 'mouse';
      }
    }
    vi.stubGlobal('PointerEvent', PointerEventPolyfill);
  }
});

afterEach(() => {
  cleanup();
  setViewport(ORIGINAL_WIDTH, ORIGINAL_HEIGHT);
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe('Shell 侧栏拖拽（右边缘）', () => {
  it('pointer 拖拽实时改侧栏宽度，松手才持久化；宽度夹在 200..min(480, 46vw)', () => {
    renderShell();
    const resizer = screen.getByTestId('sidebar-resizer');
    const aside = document.querySelector('.mew-sidebar') as HTMLElement;
    expect(resizer).toHaveAttribute('role', 'separator');
    expect(resizer).toHaveAttribute('aria-orientation', 'vertical');
    expect(resizer).toHaveAttribute('tabindex', '0');
    expect(resizer).toHaveAttribute('aria-valuenow', '272');
    expect(resizer).toHaveAttribute('aria-valuemin', '200');
    expect(resizer).toHaveAttribute('aria-valuemax', '471');
    expect(aside.style.width).toBe('272px');

    fireEvent.pointerDown(resizer, { button: 0, clientX: 272, pointerId: 1 });
    expect(document.body.classList.contains('mew-resizing-horizontal')).toBe(true);
    fireEvent.pointerMove(window, { clientX: 372 });
    // 拖拽中直接改 DOM（不走 React 状态），立即跟手。
    expect(aside.style.width).toBe('372px');
    expect(aside.style.flexBasis).toBe('372px');
    expect(resizer).toHaveAttribute('aria-valuenow', '372');
    expect(storedPrefs().sidebarWidth).toBeUndefined();

    // 向右拖到极限：471（1024 * 46%）；向左拖到 200。
    fireEvent.pointerMove(window, { clientX: 9999 });
    expect(aside.style.width).toBe('471px');
    fireEvent.pointerMove(window, { clientX: -9999 });
    expect(aside.style.width).toBe('200px');

    fireEvent.pointerMove(window, { clientX: 400 });
    expect(aside.style.width).toBe('400px');
    fireEvent.pointerUp(window);
    expect(document.body.classList.contains('mew-resizing-horizontal')).toBe(false);
    expect(resizer).toHaveAttribute('aria-valuenow', '400');
    expect(storedPrefs().sidebarWidth).toBe(400);
    // 松手后的 move 不再改变宽度。
    fireEvent.pointerMove(window, { clientX: 260 });
    expect(aside.style.width).toBe('400px');
  });

  it('window blur 会结束拖拽、清理游标并提交最后宽度', () => {
    renderShell();
    const resizer = screen.getByTestId('sidebar-resizer');
    const aside = document.querySelector('.mew-sidebar') as HTMLElement;

    fireEvent.pointerDown(resizer, { button: 0, clientX: 272, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 330 });
    expect(aside.style.width).toBe('330px');
    // 点击其他区域（pointercancel）或窗口失焦都会取消拖拽，不能留下卡住的 col-resize。
    fireEvent.blur(window);
    expect(document.body.classList.contains('mew-resizing-horizontal')).toBe(false);
    expect(storedPrefs().sidebarWidth).toBe(330);
    fireEvent.pointerMove(window, { clientX: 450 });
    expect(aside.style.width).toBe('330px');
  });

  it('非主键按下不开始拖拽', () => {
    renderShell();
    const resizer = screen.getByTestId('sidebar-resizer');
    fireEvent.pointerDown(resizer, { button: 2, clientX: 272, pointerId: 3 });
    expect(document.body.classList.contains('mew-resizing-horizontal')).toBe(false);
    fireEvent.pointerMove(window, { clientX: 380 });
    expect(document.querySelector('.mew-sidebar')).toHaveStyle({ width: '272px' });
  });

  it('键盘微调（←/→ 16px、Shift 48px、Home/End）；双击复位 272px', () => {
    renderShell();
    const resizer = screen.getByTestId('sidebar-resizer');
    const aside = document.querySelector('.mew-sidebar') as HTMLElement;

    fireEvent.keyDown(resizer, { key: 'ArrowRight' });
    expect(aside.style.width).toBe('288px');
    expect(storedPrefs().sidebarWidth).toBe(288);

    fireEvent.keyDown(resizer, { key: 'ArrowLeft', shiftKey: true });
    expect(aside.style.width).toBe('240px');
    expect(storedPrefs().sidebarWidth).toBe(240);

    fireEvent.keyDown(resizer, { key: 'Home' });
    expect(aside.style.width).toBe('200px');
    expect(storedPrefs().sidebarWidth).toBe(200);

    fireEvent.keyDown(resizer, { key: 'End' });
    expect(aside.style.width).toBe('471px');
    expect(storedPrefs().sidebarWidth).toBe(471);

    fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
    expect(aside.style.width).toBe('455px');

    fireEvent.doubleClick(resizer);
    expect(aside.style.width).toBe('272px');
    expect(storedPrefs().sidebarWidth).toBe(272);

    // 其它按键不处理。
    fireEvent.keyDown(resizer, { key: 'a' });
    expect(aside.style.width).toBe('272px');
  });
});
