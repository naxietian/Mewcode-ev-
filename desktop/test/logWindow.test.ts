import { describe, expect, it, vi } from 'vitest';

const created: Array<{ options: Record<string, unknown>; urls: string[]; menuRemoved: boolean }> = [];

vi.mock('electron', () => ({
  nativeTheme: { shouldUseDarkColors: true },
  BrowserWindow: class {
    record: { options: Record<string, unknown>; urls: string[]; menuRemoved: boolean };
    constructor(options: Record<string, unknown>) {
      this.record = { options, urls: [], menuRemoved: false };
      created.push(this.record);
    }
    loadURL(url: string) {
      this.record.urls.push(url);
      return Promise.resolve();
    }
    removeMenu() {
      this.record.menuRemoved = true;
    }
  },
}));

import { showLogWindow } from '../src/logWindow';

describe('showLogWindow（应用内日志窗）', () => {
  it('渲染 A 方案配色的日志快照并转义内容', () => {
    created.length = 0;
    showLogWindow('ok <script>alert(1)</script>\n第二行', 'mewcode 日志（main/backend 尾部 20KB）');
    expect(created).toHaveLength(1);
    const { options, urls, menuRemoved } = created[0];
    expect(options.title).toBe('mewcode 日志');
    expect(options.width).toBe(1000);
    expect(options.height).toBe(660);
    expect(options.backgroundColor).toBe('#0a0f0e');
    expect(menuRemoved).toBe(true);
    expect(urls[0].startsWith('data:text/html;charset=utf-8,')).toBe(true);
    const html = decodeURIComponent(urls[0].slice('data:text/html;charset=utf-8,'.length));
    expect(html).toContain('mewcode 日志');
    expect(html).toContain('ok &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('--bg:#f4f6f5');
    expect(html).toContain('--bg:#0a0f0e');
    expect(html).toContain('--accent:#0b8a68');
    expect(html).toContain('--accent:#34d399');
    expect(html).toContain('height:48px');
    expect(html).toContain('id="copy"');
    expect(html).toContain('复制全部');
  });

  it('悬挂于父窗口并支持浅色主题背景', () => {
    created.length = 0;
    const parent = { id: 'main' } as never;
    showLogWindow('', '标题', parent);
    const { options, urls } = created[0];
    expect(options.parent).toBe(parent);
    // nativeTheme mock 为深色，即使空日志仍应带出快照文案
    const html = decodeURIComponent(urls[0].slice('data:text/html;charset=utf-8,'.length));
    expect(html).toContain('(日志为空)');
  });
});
