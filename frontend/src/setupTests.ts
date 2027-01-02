import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

// CI（尤其是覆盖率插桩下）比本地慢：放宽 waitFor/findBy 默认 1s 超时，避免偶发超时误报。
// 真正失败的用例仍会在 5s 内失败；配合 vite.config.ts 的 testTimeout 使用。
configure({ asyncUtilTimeout: 5000 });

// jsdom 缺 Mantine 依赖的两个浏览器 API：只做最小桩，不模拟行为。
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

if (!('ResizeObserver' in window)) {
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// jsdom 没有 FontFaceSet；Mantine Autosize 在 loadingdone 上挂监听。
if (!document.fonts) {
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { addEventListener: () => undefined, removeEventListener: () => undefined },
  });
}