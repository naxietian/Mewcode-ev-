import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LONG_MARKDOWN_COLLAPSE_THRESHOLD,
  Markdown,
  previewMarkdown,
  slugifyHeading,
} from './Markdown';

const clipboard = { writeText: vi.fn() };

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

/** jsdom 没有 scrollIntoView；用原型桩记录调用者与参数，验证锚点滚动到正确标题。 */
function stubScrollIntoView() {
  const calls: Array<{ el: Element; args: unknown[] }> = [];
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: function (this: HTMLElement, ...args: unknown[]) {
      calls.push({ el: this, args });
    },
  });
  return calls;
}

beforeEach(() => {
  clipboard.writeText = vi.fn().mockResolvedValue(undefined);
  setClipboard(clipboard);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(document, 'execCommand');
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  window.history.replaceState(null, '', '/');
});

describe('Markdown 代码块', () => {
  it('围栏代码块显示语言标签并用 highlight.js 着色（hljs-* class）', () => {
    const { container } = render(
      <Markdown
        text={['```js', 'const answer = 42;', '```'].join('\n')}
      />,
    );

    const block = screen.getByTestId('md-code-block');
    expect(block).toHaveAttribute('data-language', 'js');
    expect(screen.getByTestId('md-code-lang')).toHaveTextContent('js');
    expect(container.querySelector('.mew-code-body code.hljs')).not.toBeNull();
    expect(container.querySelector('.hljs-keyword')?.textContent).toBe('const');
    // 短代码块不出现折叠按钮
    expect(screen.queryByTestId('md-code-toggle')).toBeNull();
  });

  it('无语言标记时回退为 text，不做语法着色', () => {
    render(<Markdown text={['```', 'plain <b>text</b>', '```'].join('\n')} />);

    expect(screen.getByTestId('md-code-lang')).toHaveTextContent('text');
    expect(screen.queryByText('b')).toBeNull();
    const code = screen.getByTestId('md-code-block').querySelector('code');
    expect(code?.textContent).toBe('plain <b>text</b>');
    expect(code?.querySelector('.hljs-keyword')).toBeNull();
  });

  it('未知语言保留原名并降级为纯文本，不抛错', () => {
    render(<Markdown text={['```brainfuck', '+++', '```'].join('\n')} />);
    expect(screen.getByTestId('md-code-lang')).toHaveTextContent('brainfuck');
    expect(screen.getByTestId('md-code-block').querySelector('code')?.textContent).toBe('+++');
  });

  it('保留行内代码、表格与链接渲染', () => {
    render(
      <Markdown
        text={[
          '行内 `const a = 1` 与 [链接](https://example.com)。',
          '',
          '| 列 A | 列 B |',
          '| --- | --- |',
          '| 1 | 2 |',
        ].join('\n')}
      />,
    );

    expect(screen.queryByTestId('md-code-block')).toBeNull();
    expect(screen.getByText('const a = 1').tagName).toBe('CODE');
    const link = screen.getByRole('link', { name: '链接' });
    expect(link).toHaveAttribute('href', 'https://example.com');
    expect(link).toHaveAttribute('target', '_blank');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('列 A').tagName).toBe('TH');
  });

  it('复制按钮把原始代码写入剪贴板并显示「已复制」，1.5s 后恢复', async () => {
    vi.useFakeTimers();
    render(<Markdown text={['```bash', 'echo "hi"', 'ls -la', '```'].join('\n')} />);

    const copy = screen.getByTestId('md-code-copy');
    expect(copy).toHaveTextContent('复制');
    await act(async () => {
      fireEvent.click(copy);
      await Promise.resolve();
    });

    expect(clipboard.writeText).toHaveBeenCalledWith('echo "hi"\nls -la');
    expect(copy).toHaveTextContent('已复制');
    expect(copy).toHaveAttribute('data-copied', 'true');

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(copy).toHaveTextContent('复制');
    expect(copy).not.toHaveAttribute('data-copied');
  });

  it('剪贴板 API 不可用时回退 execCommand(copy)', async () => {
    setClipboard(undefined);
    const exec = vi.fn(() => true);
    (document as unknown as { execCommand: typeof exec }).execCommand = exec;
    render(<Markdown text={['```text', 'fallback', '```'].join('\n')} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('md-code-copy'));
      await Promise.resolve();
    });

    expect(exec).toHaveBeenCalledWith('copy');
    expect(screen.getByTestId('md-code-copy')).toHaveTextContent('已复制');
  });

  it('超过 12 行的代码块默认折叠，可展开/收起', () => {
    const lines = Array.from({ length: 13 }, (_, index) => `line ${index + 1}`);
    render(<Markdown text={['```text', ...lines, '```'].join('\n')} />);

    const block = screen.getByTestId('md-code-block');
    expect(block).toHaveAttribute('data-collapsed', 'true');
    const toggle = screen.getByTestId('md-code-toggle');
    expect(toggle).toHaveTextContent('展开全部');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(block.querySelector('.mew-code-body')).toHaveAttribute('data-collapsed', 'true');

    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent('收起');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(block).toHaveAttribute('data-collapsed', 'false');
    expect(block.querySelector('.mew-code-body')).toHaveAttribute('data-collapsed', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent('展开全部');
    expect(block).toHaveAttribute('data-collapsed', 'true');
  });

  it('恰为 12 行的代码块不折叠（阈值是严格大于 12）', () => {
    const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    render(<Markdown text={['```text', ...lines, '```'].join('\n')} />);
    expect(screen.queryByTestId('md-code-toggle')).toBeNull();
    expect(screen.getByTestId('md-code-block')).not.toHaveAttribute('data-collapsed');
  });
});

describe('Markdown 表格', () => {
  it('GFM 表格被包进 .mew-md-table-wrap 横向滚动容器，表格结构保持语义化', () => {
    const { container } = render(
      <Markdown
        text={[
          '前文',
          '',
          '| 名称 | 说明 | 数值 |',
          '| :--- | :---: | ---: |',
          '| Alpha | 第一行 | 1 |',
          '| Beta | 第二行 | 2 |',
        ].join('\n')}
      />,
    );

    const wrap = screen.getByTestId('md-table-wrap');
    expect(wrap.tagName).toBe('DIV');
    expect(wrap).toHaveClass('mew-md-table-wrap');
    // 容器挂在 .mew-markdown 内，表格是容器唯一子元素（紧贴包裹，不散落）
    expect(wrap.parentElement).toBe(container.querySelector('.mew-markdown'));
    const table = wrap.querySelector(':scope > table');
    expect(table).not.toBeNull();
    expect(screen.getByRole('table')).toBe(table);
    expect(wrap.children).toHaveLength(1);

    // 表头/单元格与对齐方式仍由 remark-gfm 语义化输出
    // （react-markdown 把 `:---:` 的 align 转成 inline style.textAlign，不是 align 属性）
    const headers = Array.from(table!.querySelectorAll('thead th'));
    expect(headers.map((th) => th.textContent)).toEqual(['名称', '说明', '数值']);
    expect(headers.map((th) => (th as HTMLElement).style.textAlign)).toEqual([
      'left',
      'center',
      'right',
    ]);
    const rows = Array.from(table!.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);
    expect(Array.from(rows[1].querySelectorAll('td')).map((td) => td.textContent)).toEqual([
      'Beta',
      '第二行',
      '2',
    ]);
  });

  it('多个表格各自拥有独立滚动容器，不嵌套也不合并', () => {
    render(
      <Markdown
        text={['| A | B |', '| --- | --- |', '| 1 | 2 |', '', '| C | D |', '| --- | --- |', '| 3 | 4 |'].join(
          '\n',
        )}
      />,
    );

    const wraps = screen.getAllByTestId('md-table-wrap');
    expect(wraps).toHaveLength(2);
    for (const wrap of wraps) {
      const tables = wrap.querySelectorAll('table');
      expect(tables).toHaveLength(1);
      expect(tables[0].parentElement).toBe(wrap);
    }
    expect(screen.getAllByRole('table')).toHaveLength(2);
  });
});

describe('Markdown 标题与锚点', () => {
  it('slugifyHeading 保留中英文/数字，清除标点，空结果回退 section', () => {
    expect(slugifyHeading('Hello, World!')).toBe('hello-world');
    expect(slugifyHeading('标题：中文 & 标点！')).toBe('标题中文-标点');
    expect(slugifyHeading('  API_v2  Guide  ')).toBe('api_v2-guide');
    expect(slugifyHeading('1. 安装步骤')).toBe('1-安装步骤');
    expect(slugifyHeading('!!!???')).toBe('section');
    expect(slugifyHeading('')).toBe('section');
  });

  it('中文标题生成稳定 id；重复标题依次追加 -2 / -3', () => {
    render(
      <Markdown
        text={['# 标题', '', '## 标题', '', '### 标题', '', '## 另一个标题'].join('\n')}
      />,
    );

    const h1 = screen.getByRole('heading', { level: 1 });
    const h2s = screen.getAllByRole('heading', { level: 2 });
    const h3 = screen.getByRole('heading', { level: 3 });
    expect(h1).toHaveAttribute('id', '标题');
    expect(h2s.map((h) => h.id)).toEqual(['标题-2', '另一个标题']);
    expect(h3).toHaveAttribute('id', '标题-3');

    const anchors = screen.getAllByTestId('md-heading-anchor');
    expect(anchors).toHaveLength(4);
    expect(anchors.map((a) => a.getAttribute('href'))).toEqual([
      '#标题',
      '#标题-2',
      '#标题-3',
      '#另一个标题',
    ]);
    for (const anchor of anchors) {
      expect(anchor).toHaveAttribute('aria-label', '本节链接');
      expect(anchor.tagName).toBe('A');
      // 锚点链接位于对应标题内部，方便 hover/聚焦联动
      expect(anchor.closest('h1, h2, h3')).not.toBeNull();
    }
    expect(h1.querySelector('a[aria-label="本节链接"]')).not.toBeNull();
  });

  it('h1–h6 都获得唯一 id 与锚点链接', () => {
    render(
      <Markdown
        text={[
          '# H1',
          '## H2',
          '### H3',
          '#### H4',
          '##### H5',
          '###### H6',
        ].join('\n')}
      />,
    );

    for (let level = 1; level <= 6; level += 1) {
      const heading = screen.getByRole('heading', { level });
      expect(heading).toHaveAttribute('id', `h${level}`);
      const anchor = heading.querySelector('a.mew-md-anchor');
      expect(anchor).not.toBeNull();
      expect(anchor).toHaveAttribute('href', `#h${level}`);
    }
  });

  it('点击锚点更新 location.hash 并滚动到对应标题', () => {
    const calls = stubScrollIntoView();
    render(<Markdown text={['## 第一节', '', '正文', '', '## 第二节', '', '正文'].join('\n')} />);

    const anchors = screen.getAllByTestId('md-heading-anchor');
    const second = document.getElementById('第二节');
    expect(second).not.toBeNull();

    fireEvent.click(anchors[1]);

    expect(decodeURIComponent(window.location.hash)).toBe('#第二节');
    expect(calls).toHaveLength(1);
    expect(calls[0].el).toBe(second);
    expect(calls[0].args).toEqual([{ behavior: 'smooth', block: 'start' }]);
  });

  it('标题内联格式与重复标题组合时仍按纯文本生成 slug', () => {
    render(
      <Markdown
        text={['## 使用 `vitest` 测试', '', '## 使用 `vitest` 测试'].join('\n')}
      />,
    );

    const headings = screen.getAllByRole('heading', { level: 2 });
    expect(headings.map((h) => h.id)).toEqual(['使用-vitest-测试', '使用-vitest-测试-2']);
    expect(headings[0].querySelector('code')?.textContent).toBe('vitest');
  });
});

describe('Markdown 链接', () => {
  it('http(s) 外链新窗口打开并带 noopener noreferrer；相对/锚点/邮件链接留在当前窗口', () => {
    render(
      <Markdown
        text={[
          '[官网](https://example.com "示例标题")',
          '[不安全吗](http://example.com/a?b=1)',
          '[文档](/docs/guide)',
          '[本节](#section-1)',
          '[邮件](mailto:dev@example.com)',
        ].join(' ')}
      />,
    );

    const https = screen.getByRole('link', { name: '官网' });
    expect(https).toHaveAttribute('href', 'https://example.com');
    expect(https).toHaveAttribute('title', '示例标题');
    expect(https).toHaveAttribute('target', '_blank');
    expect(https).toHaveAttribute('rel', 'noopener noreferrer');

    const http = screen.getByRole('link', { name: '不安全吗' });
    expect(http).toHaveAttribute('href', 'http://example.com/a?b=1');
    expect(http).toHaveAttribute('target', '_blank');
    expect(http).toHaveAttribute('rel', 'noopener noreferrer');

    const relative = screen.getByRole('link', { name: '文档' });
    expect(relative).toHaveAttribute('href', '/docs/guide');
    expect(relative).not.toHaveAttribute('target');
    expect(relative).not.toHaveAttribute('rel');

    const hash = screen.getByRole('link', { name: '本节' });
    expect(hash).toHaveAttribute('href', '#section-1');
    expect(hash).not.toHaveAttribute('target');
    expect(hash).not.toHaveAttribute('rel');

    const mail = screen.getByRole('link', { name: '邮件' });
    expect(mail).toHaveAttribute('href', 'mailto:dev@example.com');
    expect(mail).not.toHaveAttribute('target');
  });

  it('javascript: 等非安全协议不会被保留为可执行链接', () => {
    render(<Markdown text={'[危险](javascript:alert(1))'} />);
    const link = screen.getByText('危险');
    expect(link.tagName).toBe('A');
    expect((link.getAttribute('href') ?? '').toLowerCase()).not.toContain('javascript:');
  });
});

describe('Markdown 大内容延迟/折叠渲染', () => {
  it('折叠态代码块只渲染前 12 行并提示剩余行数，展开后补齐且复制仍是全文', async () => {
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    const raw = lines.join('\n');
    render(<Markdown text={['```text', ...lines, '```'].join('\n')} />);

    const block = screen.getByTestId('md-code-block');
    const code = block.querySelector('code')!;
    // 折叠态：第 13 行之后不进入 DOM，只渲染 12 行 + 提示条
    expect(code.textContent).toContain('line 1');
    expect(code.textContent).toContain('line 12');
    expect(code.textContent).not.toContain('line 13');
    expect(block.querySelectorAll('.mew-code-more')).toHaveLength(1);
    expect(screen.getByTestId('md-code-more')).toHaveTextContent('还有 8 行未展开');

    fireEvent.click(screen.getByTestId('md-code-toggle'));
    expect(block.querySelector('code')!.textContent).toContain('line 20');
    expect(screen.queryByTestId('md-code-more')).toBeNull();

    // 即便折叠态只高亮了前 12 行，复制按钮仍写入完整内容
    await act(async () => {
      fireEvent.click(screen.getByTestId('md-code-copy'));
      await Promise.resolve();
    });
    expect(clipboard.writeText).toHaveBeenCalledWith(raw);
  });

  it('超长正文默认只渲染预览，可展开查看全文并可再次收起', () => {
    const body = '长文内容。'.repeat(4500); // 22500 字 > 阈值
    const text = `## 长文标题\n\n${body}\n\n结尾标记TAIL`;
    expect(text.length).toBeGreaterThan(LONG_MARKDOWN_COLLAPSE_THRESHOLD);

    const { container } = render(<Markdown text={text} />);
    const root = container.querySelector('.mew-markdown')!;
    expect(root).toHaveAttribute('data-collapsed', 'true');
    // 预览只渲染开头（标题），不解析 2 万多字的正文
    expect(screen.getByText('长文标题')).toBeInTheDocument();
    expect(screen.queryByText(/结尾标记TAIL/)).toBeNull();
    expect(root.textContent).not.toContain('结尾标记TAIL');

    const toggle = screen.getByTestId('md-long-toggle');
    expect(toggle).toHaveTextContent(`展开全文（共 ${text.length} 字）`);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(root).not.toHaveAttribute('data-collapsed');
    expect(toggle).toHaveTextContent('收起全文');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/结尾标记TAIL/)).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(root).toHaveAttribute('data-collapsed', 'true');
    expect(root.textContent).not.toContain('结尾标记TAIL');
    expect(toggle).toHaveTextContent(`展开全文（共 ${text.length} 字）`);
  });

  it('未超过阈值的正文不出现展开按钮', () => {
    render(<Markdown text={'普通回复内容'.repeat(20)} />);
    expect(screen.queryByTestId('md-long-toggle')).toBeNull();
  });

  it('previewMarkdown 优先在段落边界截断，并闭合被截断的代码围栏', () => {
    const first = '第一段内容'.repeat(10);
    const text = `${first}\n\n${'第二段内容'.repeat(200)}`;
    const preview = previewMarkdown(text, 100);
    expect(preview).toBe(first);
    expect(preview).not.toContain('第二段');

    const fenced = ['```js', ...Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`), '```'].join(
      '\n',
    );
    const cut = previewMarkdown(fenced, 80);
    // 截断后补齐闭合围栏，避免预览把后文全部渲染成代码；且不包含靠后的行
    const fences = cut.split('\n').filter((line) => /^\s*```/.test(line));
    expect(fences.length % 2).toBe(0);
    expect(cut.endsWith('```')).toBe(true);
    expect(cut).not.toContain('v39');
    // 短文本原样返回
    expect(previewMarkdown('短文本', 80)).toBe('短文本');
  });
});
