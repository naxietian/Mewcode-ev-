/**
 * 面板拖拽公共逻辑：pointer 事件 + body 游标 + 失焦/取消清理。
 *
 * 拖拽期间由调用方直接改 DOM（样式/aria），松手再提交 React 状态或偏好，
 * 避免每次 pointermove 触发整棵树重渲染/xterm 重新 fit；这也让拖拽跟手、不“拖延”。
 */
export type ResizeAxis = 'horizontal' | 'vertical';

export interface PointerResizeStart {
  clientX: number;
  clientY: number;
  button?: number;
  pointerId?: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
  currentTarget?: {
    setPointerCapture?: (pointerId: number) => void;
    releasePointerCapture?: (pointerId: number) => void;
  } | null;
}

export interface PointerResizeOptions {
  axis: ResizeAxis;
  onMove: (clientX: number, clientY: number) => void;
  onEnd: (cancelled: boolean) => void;
}

export const RESIZE_CURSOR_CLASS: Record<ResizeAxis, string> = {
  horizontal: 'mew-resizing-horizontal',
  vertical: 'mew-resizing-vertical',
};

/**
 * 开始一次拖拽并返回清理函数；只响应主键（button 0 / 触摸/pen 的 button 0）。
 * 监听挂在 window 上，pointerup / pointercancel / window blur 都会结束拖拽，
 * 指针移出窗口或应用失焦时不会留下卡住的游标与监听器。
 */
export function startPointerResize(start: PointerResizeStart, options: PointerResizeOptions): () => void {
  if (typeof start.button === 'number' && start.button !== 0) return () => {};
  start.preventDefault?.();
  start.stopPropagation?.();

  const target = start.currentTarget ?? null;
  const pointerId = start.pointerId;
  if (typeof pointerId === 'number' && target?.setPointerCapture) {
    try {
      target.setPointerCapture(pointerId);
    } catch {
      /* jsdom 或已失效的 pointerId：退化为普通 window 监听 */
    }
  }

  const cursorClass = RESIZE_CURSOR_CLASS[options.axis];
  document.body.classList.add(cursorClass);

  let finished = false;
  const finish = (cancelled: boolean) => {
    if (finished) return;
    finished = true;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('blur', onBlur);
    document.body.classList.remove(cursorClass);
    if (typeof pointerId === 'number' && target?.releasePointerCapture) {
      try {
        target.releasePointerCapture(pointerId);
      } catch {
        /* 已释放/不支持 */
      }
    }
    options.onEnd(cancelled);
  };

  const onMove = (event: PointerEvent) => {
    options.onMove(event.clientX, event.clientY);
  };
  const onUp = () => finish(false);
  const onCancel = () => finish(true);
  const onBlur = () => finish(true);

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('blur', onBlur);

  return () => finish(true);
}
