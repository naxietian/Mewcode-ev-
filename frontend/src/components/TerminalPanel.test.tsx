import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBytes } from '../lib/base64';

type TermOptions = { theme?: Record<string, unknown>; [key: string]: unknown };

const h = vi.hoisted(() => ({
  writes: [] as Uint8Array[],
  terms: [] as Array<{ options: TermOptions }>,
  fitCalls: 0,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: TermOptions = {};
    constructor(options?: TermOptions) {
      this.options = { ...(options ?? {}) };
      h.terms.push(this);
    }
    loadAddon = vi.fn();
    open = vi.fn();
    dispose = vi.fn();
    write = (data: string | Uint8Array) => h.writes.push(data as Uint8Array);
    onData = vi.fn(() => ({ dispose: vi.fn() }));
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = () => {
      h.fitCalls += 1;
    };
  },
}));

class FakeSocket {
  static instances: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 1;
  url: string;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  emit(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  open() {
    this.onopen?.();
  }
}

const HEIGHT_KEY = 'mewcode.terminalHeight';

function resetRootTheme() {
  const root = document.documentElement;
  root.removeAttribute('data-mantine-color-scheme');
  root.removeAttribute('data-theme');
  root.classList.remove('dark', 'light', 'theme-dark', 'theme-light');
  root.style.cssText = '';
}

beforeEach(() => {
  FakeSocket.instances = [];
  h.writes = [];
  h.terms = [];
  h.fitCalls = 0;
  resetRootTheme();
  window.localStorage.clear();
  // jsdom 视口默认 768 高；显式固定，避免宿主环境影响 70vh 断言。
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 768 });
  // jsdom 没有 PointerEvent：用 MouseEvent 垫一层，保证 clientY/button 透传。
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
  vi.stubGlobal('WebSocket', Object.assign(FakeSocket, { OPEN: 1 }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  resetRootTheme();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

async function mount(scheme?: 'light' | 'dark') {
  const mod = await import('./TerminalPanel');
  const Panel = mod.TerminalPanel;
  const renderTree = (nextScheme?: 'light' | 'dark') => (
    <MantineProvider forceColorScheme={nextScheme}>
      <Panel sessionId="s1" token="tok" />
    </MantineProvider>
  );
  const view = render(renderTree(scheme));
  const socket = FakeSocket.instances[0]!;
  socket.open();
  return { view, socket, rerender: (nextScheme?: 'light' | 'dark') => view.rerender(renderTree(nextScheme)) };
}

describe('TerminalPanel（/terminal 帧）', () => {
  it('打开连接后发 terminal_open，带会话与尺寸', async () => {
    const { socket } = await mount();
    expect(socket.url).toContain('/terminal?token=tok');
    expect(socket.sent[0]).toMatchObject({ type: 'terminal_open', sessionId: 's1', cols: 80, rows: 24 });
  });

  it('terminal_ready 写缓冲快照，terminal_output 写增量字节', async () => {
    const { socket } = await mount();
    socket.emit({ type: 'terminal_ready', sessionId: 's1', shell: 'pwsh.exe', cols: 80, rows: 24, buffered: encodeBytes(new TextEncoder().encode('旧输出')) });
    socket.emit({ type: 'terminal_output', data: encodeBytes(new TextEncoder().encode('新输出')) });
    const text = h.writes.map((bytes) => new TextDecoder().decode(bytes)).join('');
    expect(text).toBe('旧输出新输出');
  });

  it('terminal_error 显示可读原因但不崩溃', async () => {
    const { socket } = await mount();
    socket.emit({ type: 'terminal_error', message: '终端不可用：ConPTY 不可用' });
    await waitFor(() => expect(screen.getByText(/终端不可用：ConPTY 不可用/)).toBeTruthy());
  });

  it('收起/卸载时发 terminal_close 只解除跟随', async () => {
    const { view, socket } = await mount();
    view.unmount();
    expect(socket.sent.some((frame) => frame.type === 'terminal_close')).toBe(true);
    expect(socket.closed).toBe(true);
  });
});

describe('TerminalPanel（主题跟随）', () => {
  it('xterm theme 从 :root token 读取，并在亮/暗切换时更新', async () => {
    const root = document.documentElement;
    root.style.setProperty('--code-bg', '#101418');
    root.style.setProperty('--fg', '#e6f0ec');
    root.style.setProperty('--accent', '#34d399');
    root.style.setProperty('--accent-ring', 'rgba(52, 211, 153, 0.22)');

    const { rerender } = await mount('dark');
    await waitFor(() =>
      expect(h.terms[0]?.options.theme).toMatchObject({
        background: '#101418',
        foreground: '#e6f0ec',
        cursor: '#34d399',
        selectionBackground: 'rgba(52, 211, 153, 0.22)',
        green: '#34d399',
        brightBlack: '#6d7e7a',
      }),
    );
    expect(root.getAttribute('data-mantine-color-scheme')).toBe('dark');

    root.style.setProperty('--code-bg', '#f4f7f6');
    root.style.setProperty('--fg', '#15201d');
    root.style.setProperty('--accent', '#0b8a68');
    root.style.setProperty('--accent-ring', 'rgba(11, 138, 104, 0.22)');
    rerender('light');

    await waitFor(() =>
      expect(h.terms[0]?.options.theme).toMatchObject({
        background: '#f4f7f6',
        foreground: '#15201d',
        cursor: '#0b8a68',
        selectionBackground: 'rgba(11, 138, 104, 0.22)',
        green: '#0b8a68',
        brightBlack: '#85938f',
      }),
    );
    // 只切换主题不应重建 xterm / 重连。
    expect(h.terms).toHaveLength(1);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('缺 token 时回退到内置亮/暗调色板；detectTerminalScheme 兼容 data-theme', async () => {
    const mod = await import('./TerminalPanel');
    expect(mod.buildTerminalTheme('dark', () => '')).toMatchObject({
      background: '#0d1412',
      foreground: '#e9f0ee',
      cursor: '#34d399',
      green: '#34d399',
    });
    expect(mod.buildTerminalTheme('light', () => '')).toMatchObject({
      background: '#f4f7f6',
      foreground: '#15201d',
      cursor: '#0b8a68',
      green: '#0b8a68',
    });

    document.documentElement.setAttribute('data-theme', 'dark');
    expect(mod.detectTerminalScheme()).toBe('dark');
    document.documentElement.setAttribute('data-theme', 'light');
    expect(mod.detectTerminalScheme()).toBe('light');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.classList.add('dark');
    expect(mod.detectTerminalScheme()).toBe('dark');
    document.documentElement.classList.remove('dark');
  });
});

describe('TerminalPanel（高度拖拽 / 键盘 / 持久化）', () => {
  it('默认 300px，separator 可访问属性完整，键盘上下/Home/End 调整并持久化，调整后触发 fit', async () => {
    window.localStorage.setItem(HEIGHT_KEY, '300');
    const { socket } = await mount();
    const panel = screen.getByTestId('terminal-panel');
    const handle = screen.getByTestId('terminal-resize');
    const max = Math.floor(window.innerHeight * 0.7);

    expect(panel).toHaveAttribute('data-height', '300');
    expect(handle).toHaveAttribute('role', 'separator');
    expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
    expect(handle).toHaveAttribute('aria-valuenow', '300');
    expect(handle).toHaveAttribute('aria-valuemin', '140');
    expect(handle).toHaveAttribute('aria-valuemax', String(max));
    expect(handle).toHaveAttribute('tabindex', '0');

    // 等初始 fit（挂载 fit + 高度 effect 的 rAF fit）落定。
    await waitFor(() => expect(h.fitCalls).toBeGreaterThanOrEqual(2));
    const fitsBefore = h.fitCalls;

    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(panel).toHaveAttribute('data-height', '320');
    expect(handle).toHaveAttribute('aria-valuenow', '320');
    expect(window.localStorage.getItem(HEIGHT_KEY)).toBe('320');
    await waitFor(() => expect(h.fitCalls).toBeGreaterThan(fitsBefore));
    expect(socket.sent.some((frame) => frame.type === 'terminal_resize')).toBe(true);

    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(panel).toHaveAttribute('data-height', '300');

    fireEvent.keyDown(handle, { key: 'ArrowUp', shiftKey: true });
    expect(panel).toHaveAttribute('data-height', '360');

    fireEvent.keyDown(handle, { key: 'End' });
    expect(panel).toHaveAttribute('data-height', String(max));
    expect(window.localStorage.getItem(HEIGHT_KEY)).toBe(String(max));

    fireEvent.keyDown(handle, { key: 'Home' });
    expect(panel).toHaveAttribute('data-height', '140');

    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(panel).toHaveAttribute('data-height', '140');
  });

  it('拖拽顶部边缘：向上增高、向下降低，受 140px / 70vh 夹取，松手结束拖拽', async () => {
    window.localStorage.setItem(HEIGHT_KEY, '300');
    await mount();
    const panel = screen.getByTestId('terminal-panel');
    const handle = screen.getByTestId('terminal-resize');
    const max = Math.floor(window.innerHeight * 0.7);

    fireEvent.pointerDown(handle, { button: 0, clientY: 400 });
    expect(panel).toHaveAttribute('data-dragging', 'true');

    fireEvent.pointerMove(window, { clientY: 350 });
    expect(panel).toHaveAttribute('data-height', '350');
    expect(window.localStorage.getItem(HEIGHT_KEY)).toBe('350');

    fireEvent.pointerMove(window, { clientY: 2000 });
    expect(panel).toHaveAttribute('data-height', '140');

    fireEvent.pointerMove(window, { clientY: 0 });
    expect(panel).toHaveAttribute('data-height', String(max));

    fireEvent.pointerUp(window);
    expect(panel).not.toHaveAttribute('data-dragging');

    // 松手后的 pointermove 不再改变高度。
    fireEvent.pointerMove(window, { clientY: 100 });
    expect(panel).toHaveAttribute('data-height', String(max));
  });

  it('拖拽中不 fit（避免卡顿），松手后只补一次 fit；blur 会取消拖拽并清理游标', async () => {
    window.localStorage.setItem(HEIGHT_KEY, '300');
    await mount();
    const panel = screen.getByTestId('terminal-panel');
    const handle = screen.getByTestId('terminal-resize');
    await waitFor(() => expect(h.fitCalls).toBeGreaterThanOrEqual(2));
    const fitsBefore = h.fitCalls;

    fireEvent.pointerDown(handle, { button: 0, clientY: 500 });
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(true);
    // 连续多次 move：DOM 立即跟手，但不触发 xterm fit / terminal_resize 帧。
    fireEvent.pointerMove(window, { clientY: 450 });
    fireEvent.pointerMove(window, { clientY: 400 });
    fireEvent.pointerMove(window, { clientY: 360 });
    expect(panel).toHaveAttribute('data-height', '440');
    expect(panel.style.height).toBe('440px');
    expect(handle).toHaveAttribute('aria-valuenow', '440');
    expect(window.localStorage.getItem(HEIGHT_KEY)).toBe('440');
    expect(h.fitCalls).toBe(fitsBefore);

    fireEvent.pointerUp(window);
    expect(panel).not.toHaveAttribute('data-dragging');
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(false);
    await waitFor(() => expect(h.fitCalls).toBeGreaterThan(fitsBefore));

    // 失焦：取消拖拽、按最后高度落盘并清理游标，后续 move 不再生效。
    fireEvent.pointerDown(handle, { button: 0, clientY: 500 });
    fireEvent.pointerMove(window, { clientY: 450 });
    expect(panel).toHaveAttribute('data-height', '490');
    fireEvent.blur(window);
    expect(panel).not.toHaveAttribute('data-dragging');
    expect(document.body.classList.contains('mew-resizing-vertical')).toBe(false);
    fireEvent.pointerMove(window, { clientY: 100 });
    expect(panel).toHaveAttribute('data-height', '490');
    expect(window.localStorage.getItem(HEIGHT_KEY)).toBe('490');
  });

  it('双击手柄恢复默认高度 300px；非主键按下不开始拖拽', async () => {
    window.localStorage.setItem(HEIGHT_KEY, '420');
    await mount();
    const panel = screen.getByTestId('terminal-panel');
    const handle = screen.getByTestId('terminal-resize');

    fireEvent.pointerDown(handle, { button: 2, clientY: 500 });
    expect(panel).not.toHaveAttribute('data-dragging');
    fireEvent.pointerMove(window, { clientY: 100 });
    expect(panel).toHaveAttribute('data-height', '420');

    fireEvent.doubleClick(handle);
    expect(panel).toHaveAttribute('data-height', '300');
    expect(window.localStorage.getItem(HEIGHT_KEY)).toBe('300');
  });

  it('从 localStorage 恢复高度并夹取非法/越界值', async () => {
    window.localStorage.setItem(HEIGHT_KEY, '420');
    const first = await mount();
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-height', '420');
    expect(h.terms[0]?.options.theme).toBeTruthy();
    first.view.unmount();

    // 越界值（低于最小值、高于 70vh、非法字符串）分别夹取/回退。
    FakeSocket.instances = [];
    h.terms = [];
    window.localStorage.setItem(HEIGHT_KEY, '50');
    const second = await mount();
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-height', '140');
    second.view.unmount();

    FakeSocket.instances = [];
    h.terms = [];
    window.localStorage.setItem(HEIGHT_KEY, '99999');
    const third = await mount();
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-height', String(Math.floor(window.innerHeight * 0.7)));
    third.view.unmount();

    FakeSocket.instances = [];
    h.terms = [];
    window.localStorage.setItem(HEIGHT_KEY, 'oops');
    await mount();
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-height', '300');
  });

  it('不传 onClose 时不显示收起按钮；传入时点击触发回调', async () => {
    const { view } = await mount();
    expect(screen.queryByTestId('terminal-close')).toBeNull();
    view.unmount();

    FakeSocket.instances = [];
    const mod = await import('./TerminalPanel');
    const onClose = vi.fn();
    render(
      <MantineProvider>
        <mod.TerminalPanel sessionId="s1" token="tok" onClose={onClose} />
      </MantineProvider>,
    );
    fireEvent.click(screen.getByTestId('terminal-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
