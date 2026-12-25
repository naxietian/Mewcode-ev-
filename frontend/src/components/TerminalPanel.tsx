/**
 * 终端面板（spec C1–C5）：xterm 只负责显示与键盘，字节走 `/terminal`。
 *
 * <p>关键约定：
 * - 帧里一律 base64（任意字节，容忍 ANSI 转义与中文）；
 * - 面板关闭只解除跟随，服务端进程保留，切回会话重新 open 会收到缓冲快照（C3）；
 * - 终端连不上只影响这块面板，不抛到 App（C5/C6）；
 * - M6：xterm 主题跟随应用亮/暗（读 :root 上的语义 token），高度可拖顶部边缘调整并持久化。
 */
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import { Button, Group, Paper, Text } from '@mantine/core';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { decodeBytes, encodeBytes, encodeString } from '../lib/base64';
import { wsUrl } from '../lib/endpoint';
import '@xterm/xterm/css/xterm.css';
import '../styles/terminal.css';

type Phase = 'connecting' | 'ready' | 'closed' | 'exited' | 'error';
type Scheme = 'light' | 'dark';

export const TERMINAL_HEIGHT_KEY = 'mewcode.terminalHeight';
export const TERMINAL_MIN_HEIGHT = 140;
export const TERMINAL_DEFAULT_HEIGHT = 300;
export const TERMINAL_MAX_RATIO = 0.7;
const KEYBOARD_STEP = 20;

/** 当前视口下允许的最大高度（约 70vh，至少保留最小高度）。 */
export function maxTerminalHeight(viewportHeight?: number): number {
  const viewport =
    typeof viewportHeight === 'number'
      ? viewportHeight
      : typeof window !== 'undefined' && Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : 800;
  return Math.max(TERMINAL_MIN_HEIGHT, Math.floor(Math.max(viewport, 1) * TERMINAL_MAX_RATIO));
}

export function clampTerminalHeight(value: number, viewportHeight?: number): number {
  if (!Number.isFinite(value)) return TERMINAL_DEFAULT_HEIGHT;
  return Math.min(Math.max(Math.round(value), TERMINAL_MIN_HEIGHT), maxTerminalHeight(viewportHeight));
}

function readStoredTerminalHeight(): number {
  try {
    const raw = window.localStorage.getItem(TERMINAL_HEIGHT_KEY);
    if (raw === null) return clampTerminalHeight(TERMINAL_DEFAULT_HEIGHT);
    const parsed = Number.parseInt(raw, 10);
    return clampTerminalHeight(Number.isFinite(parsed) ? parsed : TERMINAL_DEFAULT_HEIGHT);
  } catch {
    return clampTerminalHeight(TERMINAL_DEFAULT_HEIGHT);
  }
}

/** 亮/暗 xterm ANSI 调色板；背景/前景/光标/选区优先读 CSS token，缺失时用此回退。 */
const DARK_ANSI = {
  black: '#1a2421',
  red: '#ff8787',
  green: '#34d399',
  yellow: '#fcc419',
  blue: '#74c0fc',
  magenta: '#d0bfff',
  cyan: '#66d9e8',
  white: '#e9f0ee',
  brightBlack: '#6d7e7a',
  brightRed: '#ffa8a8',
  brightGreen: '#6ee7b7',
  brightYellow: '#ffe066',
  brightBlue: '#a5d8ff',
  brightMagenta: '#eebefa',
  brightCyan: '#99e9f2',
  brightWhite: '#ffffff',
} as const;

const LIGHT_ANSI = {
  black: '#15201d',
  red: '#c92a2a',
  green: '#0b8a68',
  yellow: '#b7791f',
  blue: '#1971c2',
  magenta: '#9c36b5',
  cyan: '#0c8599',
  white: '#52615d',
  brightBlack: '#85938f',
  brightRed: '#e03131',
  brightGreen: '#12a678',
  brightYellow: '#e8a020',
  brightBlue: '#339af0',
  brightMagenta: '#be4bdb',
  brightCyan: '#22b8cf',
  brightWhite: '#ffffff',
} as const;

function cssVar(name: string): string {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return '';
  try {
    return window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    return '';
  }
}

/**
 * 主题来源：Mantine 在 :root 写 `data-mantine-color-scheme`；同时兼容 `data-theme` / class。
 * 都没有时跟随系统 prefers-color-scheme。
 */
export function detectTerminalScheme(): Scheme {
  if (typeof document === 'undefined') return 'dark';
  const root = document.documentElement;
  const attr = root.getAttribute('data-mantine-color-scheme') ?? root.getAttribute('data-theme');
  if (attr === 'light' || attr === 'dark') return attr;
  if (root.classList.contains('dark') || root.classList.contains('theme-dark')) return 'dark';
  if (root.classList.contains('light') || root.classList.contains('theme-light')) return 'light';
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

/** 构造 xterm theme：容器背景/前景/光标/选区走 token（--code-bg / --fg / --accent / --accent-ring）。 */
export function buildTerminalTheme(
  scheme: Scheme = detectTerminalScheme(),
  readVar: (name: string) => string = cssVar,
): ITheme {
  const dark = scheme === 'dark';
  const pick = (name: string, fallback: string) => readVar(name) || fallback;
  const background = pick('--code-bg', dark ? '#0d1412' : '#f4f7f6');
  const foreground = pick('--fg', dark ? '#e9f0ee' : '#15201d');
  const accent = pick('--accent', dark ? '#34d399' : '#0b8a68');
  return {
    background,
    foreground,
    cursor: accent,
    cursorAccent: background,
    selectionBackground: pick('--accent-ring', dark ? 'rgba(52, 211, 153, 0.22)' : 'rgba(11, 138, 104, 0.22)'),
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
  };
}

function scheduleFrame(callback: () => void): number {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    return window.requestAnimationFrame(callback);
  }
  return window.setTimeout(callback, 0) as unknown as number;
}

function cancelScheduledFrame(id: number) {
  if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(id);
  } else {
    window.clearTimeout(id);
  }
}

export function TerminalPanel(props: { sessionId: string; token: string; onClose?: () => void }) {
  const holder = useRef<HTMLDivElement>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const dragStart = useRef<{ y: number; height: number } | null>(null);
  const [phase, setPhase] = useState<Phase>('connecting');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [height, setHeight] = useState<number>(readStoredTerminalHeight);
  const [dragging, setDragging] = useState(false);

  const maxHeight = maxTerminalHeight();

  // 高度持久化：拖拽 / 键盘调整后写入 localStorage，刷新/重开面板恢复。
  useEffect(() => {
    try {
      window.localStorage.setItem(TERMINAL_HEIGHT_KEY, String(height));
    } catch {
      /* 隐私模式 / 配额不足：仅本次会话生效 */
    }
  }, [height]);

  // 高度变化后下一帧再 fit（同时等布局稳定）；ResizeObserver 仍负责其他尺寸变化。
  useEffect(() => {
    const id = scheduleFrame(() => fitRef.current?.());
    return () => cancelScheduledFrame(id);
  }, [height]);

  // 拖拽顶部边缘：监听 window 的 pointermove/up，卸载时自动清理。
  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      const start = dragStart.current;
      if (!start) return;
      // 顶部边缘向上拖（clientY 减小）→ 面板增高。
      setHeight(clampTerminalHeight(start.height + (start.y - event.clientY)));
    };
    const onEnd = () => {
      dragStart.current = null;
      setDragging(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
  }, [dragging]);

  useEffect(() => {
    const element = holder.current;
    if (!element) return;
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Cascadia Mono, Consolas, monospace',
      scrollback: 5000,
      theme: buildTerminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    fit.fit();

    const socket = new WebSocket(wsUrl('/terminal', props.token));
    let disposed = false;
    const send = (frame: object) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    };
    const resizeFrame = () => ({ type: 'terminal_resize', cols: term.cols, rows: term.rows });
    fitRef.current = () => {
      fit.fit();
      send(resizeFrame());
    };

    // 主题切换：Mantine 改 :root[data-mantine-color-scheme]，也可能改 data-theme / class。
    const applyTheme = () => {
      term.options.theme = buildTerminalTheme();
    };
    const themeObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(applyTheme) : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-mantine-color-scheme', 'data-theme', 'class'],
    });
    const media =
      typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    media?.addEventListener?.('change', applyTheme);

    socket.onopen = () => {
      send({ type: 'terminal_open', sessionId: props.sessionId, cols: term.cols, rows: term.rows });
    };
    socket.onmessage = (event) => {
      let frame: { type?: string; data?: string; buffered?: string; message?: string; code?: number };
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      switch (frame.type) {
        case 'terminal_ready':
          term.write(decodeBytes(frame.buffered ?? ''));
          setPhase('ready');
          break;
        case 'terminal_output':
          term.write(decodeBytes(frame.data ?? ''));
          break;
        case 'terminal_exit':
          setPhase('exited');
          setNotice(`进程已退出（code=${frame.code ?? -1}），点"重连"重新打开`);
          break;
        case 'terminal_error':
          setPhase('error');
          setNotice(frame.message ?? '终端不可用');
          break;
        default:
          break;
      }
    };
    socket.onclose = () => {
      if (!disposed) setPhase((p) => (p === 'exited' || p === 'error' ? p : 'closed'));
    };

    const input = term.onData((text) =>
      send({ type: 'terminal_input', data: encodeBytes(new TextEncoder().encode(text)) }),
    );
    const observer = new ResizeObserver(() => {
      fit.fit();
      send(resizeFrame());
    });
    observer.observe(element);

    // 窗口尺寸变化：rAF 合并 fit + resize 帧（ResizeObserver 之外的兜底）。
    let windowFrame: number | null = null;
    const onWindowResize = () => {
      if (windowFrame !== null) cancelScheduledFrame(windowFrame);
      windowFrame = scheduleFrame(() => {
        windowFrame = null;
        if (disposed) return;
        fit.fit();
        send(resizeFrame());
      });
    };
    window.addEventListener('resize', onWindowResize);

    return () => {
      disposed = true;
      if (windowFrame !== null) cancelScheduledFrame(windowFrame);
      window.removeEventListener('resize', onWindowResize);
      fitRef.current = null;
      themeObserver?.disconnect();
      media?.removeEventListener?.('change', applyTheme);
      observer.disconnect();
      input.dispose();
      // 只解除跟随：进程保留，切回来还能看到原来的输出（C3）
      send({ type: 'terminal_close' });
      socket.close();
      term.dispose();
    };
  }, [attempt, props.sessionId, props.token]);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragStart.current = { y: event.clientY, height };
    setDragging(true);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEYBOARD_STEP * 3 : KEYBOARD_STEP;
    let next: number | null = null;
    if (event.key === 'ArrowUp') next = height + step;
    else if (event.key === 'ArrowDown') next = height - step;
    else if (event.key === 'Home') next = TERMINAL_MIN_HEIGHT;
    else if (event.key === 'End') next = maxHeight;
    if (next === null) return;
    event.preventDefault();
    setHeight(clampTerminalHeight(next));
  };

  return (
    <Paper
      withBorder
      className="mew-terminal"
      style={{ height, display: 'flex', flexDirection: 'column' }}
      data-testid="terminal-panel"
      data-height={height}
      data-dragging={dragging ? 'true' : undefined}
    >
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整终端高度"
        aria-valuenow={height}
        aria-valuemin={TERMINAL_MIN_HEIGHT}
        aria-valuemax={maxHeight}
        aria-valuetext={`${height} 像素`}
        tabIndex={0}
        className="mew-terminal-resize"
        data-testid="terminal-resize"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
      />
      <Group justify="space-between" px="xs" py={4} className="mew-terminal-head">
        <Text size="xs" c="dimmed">
          终端 · {phase === 'ready' ? '已连接' : phase === 'connecting' ? '连接中…' : phase === 'closed' ? '连接断开' : phase === 'exited' ? '已退出' : '不可用'}
          {notice && phase !== 'ready' ? ` · ${notice}` : ''}
        </Text>
        <Group gap={4}>
          {(phase === 'closed' || phase === 'exited' || phase === 'error') && (
            <Button size="compact-xs" variant="subtle" data-testid="terminal-reconnect" onClick={() => setAttempt((n) => n + 1)}>
              重连
            </Button>
          )}
          {props.onClose && (
            <Button size="compact-xs" variant="subtle" data-testid="terminal-close" onClick={() => props.onClose?.()}>
              收起
            </Button>
          )}
        </Group>
      </Group>
      <div ref={holder} className="mew-terminal-host" data-testid="terminal-host" />
    </Paper>
  );
}

/** 键盘输入 → 帧 data 的便捷函数（测试直接复用，避免重复 TextEncoder）。 */
export function inputFrame(text: string): string {
  return JSON.stringify({ type: 'terminal_input', data: encodeString(text) });
}
