import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import '../styles/markdown.css';

/**
 * 只注册常用语言（bundle 可控；highlight.js 全量包会明显增大首屏）。
 * 未注册的语言仍可渲染，只是不做语法着色，标签保留原文。
 */
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('python', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

/**
 * 折叠判定规则（SSR / jsdom 可确定性测试）：
 * - 纯代码行数 > COLLAPSE_LINE_THRESHOLD（12 行）时默认折叠，显示「展开全部」；
 * - 折叠态视觉上限由 markdown.css 的 `max-height: 400px` 控制，并带底部渐变遮罩；
 * - 这里不依赖 DOM 高度测量，避免 jsdom 无布局、流式渲染中高度抖动导致闪烁。
 */
export const COLLAPSE_LINE_THRESHOLD = 12;
const COPY_FEEDBACK_MS = 1500;
/**
 * 超长正文折叠：单条助手消息超过该字符数时默认只渲染开头一段，
 * 避免几万字的回复在首屏做全量 Markdown 解析/排版（流式期间同样生效）。
 */
export const LONG_MARKDOWN_COLLAPSE_THRESHOLD = 20000;
/** 折叠态预览保留的字符数（在段落/换行边界截断）。 */
export const LONG_MARKDOWN_PREVIEW_CHARS = 6000;
const FENCE_LINE_PATTERN = /^\s*(`{3,}|~{3,})/;

type HastNode = {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

function textOf(node: HastNode | undefined): string {
  if (!node) return '';
  if (typeof node.value === 'string' && node.type !== 'element') return node.value;
  return (node.children ?? []).map(textOf).join('');
}

const HEADING_TAG_PATTERN = /^h[1-6]$/;

/**
 * 标题 slug：保留中英文 / 数字 / 组合符，空白折叠为 `-`，其余标点去掉；空标题回退 `section`。
 * 例：`Hello, 世界!` → `hello-世界`；`标题` → `标题`。
 */
export function slugifyHeading(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}

/** 同一份 Markdown 内去重：重复标题依次追加 `-2`、`-3`…（`标题`、`标题-2`）。 */
function uniqueHeadingId(text: string, used: Set<string>): string {
  const base = slugifyHeading(text);
  let id = base;
  let suffix = 2;
  while (used.has(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

/**
 * rehype 插件：给 h1–h6 写入稳定且块内唯一的 `id`。
 * - 每次渲染新建 `used`：同样的输入永远得到同样的 slug（SSR / 重渲染稳定）；
 * - 已有 `id` 的标题（如 remark-gfm 脚注的 `footnote-label`）保留原 id，避免破坏引用。
 */
function rehypeHeadingIds() {
  return (tree: unknown) => {
    const used = new Set<string>();
    const visit = (node: HastNode) => {
      if (node.type === 'element' && node.tagName && HEADING_TAG_PATTERN.test(node.tagName)) {
        const existing = node.properties?.id;
        const id =
          typeof existing === 'string' && existing.length > 0
            ? existing
            : uniqueHeadingId(textOf(node), used);
        used.add(id);
        node.properties = { ...(node.properties ?? {}), id };
        return;
      }
      node.children?.forEach(visit);
    };
    visit(tree as HastNode);
  };
}

/** 标题锚点点击：更新 `location.hash` 并滚到标题（pushState 不触发浏览器默认跳转）。 */
function handleHeadingAnchorClick(event: ReactMouseEvent<HTMLAnchorElement>) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  const href = event.currentTarget.getAttribute('href') ?? '';
  const id = href.startsWith('#') ? href.slice(1) : '';
  if (!id) return;
  event.preventDefault();
  try {
    window.history.pushState(null, '', `#${id}`);
  } catch {
    window.location.hash = id;
  }
  // 用 closest 定位本次点击的标题：多个消息里可能出现同名 slug，不能只靠 getElementById。
  const heading = event.currentTarget.closest('h1,h2,h3,h4,h5,h6');
  if (heading && typeof heading.scrollIntoView === 'function') {
    heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

/** 从 react-markdown 的 <pre> hast 节点里取语言与原始代码。 */
function extractCode(node: unknown): { language: string; raw: string } {
  const pre = node as HastNode | undefined;
  const codeNode = pre?.children?.find((child) => child.tagName === 'code') ?? pre?.children?.[0];
  const className = codeNode?.properties?.className;
  const classes = Array.isArray(className)
    ? className.map(String)
    : typeof className === 'string'
      ? className.split(/\s+/)
      : [];
  const langClass = classes.find((name) => name.startsWith('language-'));
  const language = (langClass ? langClass.slice('language-'.length) : '').trim().toLowerCase() || 'text';
  // 围栏代码块在 hast 里通常以单个换行结尾；复制/计数时去掉它，避免多出一行空行。
  const raw = textOf(codeNode).replace(/\n$/, '');
  return { language, raw };
}

function escapeHtml(source: string): string {
  return source
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightCode(raw: string, language: string): string {
  if (language === 'text' || language === 'plaintext' || language === 'plain') return escapeHtml(raw);
  if (!hljs.getLanguage(language)) return escapeHtml(raw);
  try {
    return hljs.highlight(raw, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(raw);
  }
}

/** 剪贴板优先走异步 API；不可用/被拒绝时退回 execCommand('copy')。 */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 权限被拒或非安全上下文：尝试回退 */
  }
  try {
    if (typeof document.execCommand !== 'function') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * 折叠态只高亮/渲染前 N 行：几千行的超长代码块（如大工具输出贴进正文）在首屏
 * 不必全量跑 highlight.js；展开后才高亮全文。复制始终使用完整 raw。
 */
function previewCode(raw: string, lines: number): string {
  const all = raw.split('\n');
  if (all.length <= lines) return raw;
  return all.slice(0, lines).join('\n');
}

function CodeBlock({ language, raw }: { language: string; raw: string }) {
  const lineCount = raw === '' ? 1 : raw.split('\n').length;
  const collapsible = lineCount > COLLAPSE_LINE_THRESHOLD;
  const [collapsed, setCollapsed] = useState(collapsible);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  const hiddenLines = collapsible && collapsed ? Math.max(0, lineCount - COLLAPSE_LINE_THRESHOLD) : 0;

  const html = useMemo(() => {
    if (collapsible && collapsed) {
      return highlightCode(previewCode(raw, COLLAPSE_LINE_THRESHOLD), language);
    }
    return highlightCode(raw, language);
  }, [collapsible, collapsed, language, raw]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const handleCopy = async () => {
    if (!(await copyToClipboard(raw))) return;
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setCopied(false);
      timer.current = null;
    }, COPY_FEEDBACK_MS);
  };

  return (
    <div
      className="mew-code-block"
      data-testid="md-code-block"
      data-language={language}
      data-collapsed={collapsible ? (collapsed ? 'true' : 'false') : undefined}
    >
      <div className="mew-code-head">
        <span className="mew-code-lang" data-testid="md-code-lang">
          {language}
        </span>
        <div className="mew-code-actions">
          {collapsible && (
            <button
              type="button"
              className="mew-code-btn"
              data-testid="md-code-toggle"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((value) => !value)}
            >
              {collapsed ? '展开全部' : '收起'}
            </button>
          )}
          <button
            type="button"
            className="mew-code-btn"
            data-testid="md-code-copy"
            data-copied={copied ? 'true' : undefined}
            aria-label={copied ? '已复制代码' : '复制代码'}
            onClick={() => void handleCopy()}
          >
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </div>
      <div className="mew-code-body" data-collapsed={collapsed ? 'true' : 'false'}>
        <pre>
          <code className={`hljs language-${language.replace(/[^\w+-]/g, '')}`} dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      </div>
      {hiddenLines > 0 ? (
        <div
          className="mew-code-more"
          data-testid="md-code-more"
          style={{ padding: '4px 12px 8px', fontSize: 12, opacity: 0.7 }}
        >
          还有 {hiddenLines} 行未展开
        </div>
      ) : null}
    </div>
  );
}

type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
type HeadingProps = ComponentProps<'h1'>;

/** h1–h6 统一渲染：保留 rehype 写入的 id，并在标题后附一个可点击的 `#` 锚点。 */
function createHeading(level: 1 | 2 | 3 | 4 | 5 | 6) {
  const Tag = `h${level}` as HeadingTag;
  return function Heading({ id, children }: HeadingProps) {
    const anchorId = typeof id === 'string' && id ? id : null;
    return (
      <Tag id={anchorId ?? undefined} className="mew-md-heading">
        {children}
        {anchorId ? (
          <a
            className="mew-md-anchor"
            href={`#${anchorId}`}
            aria-label="本节链接"
            title="跳转到本节"
            data-testid="md-heading-anchor"
            onClick={handleHeadingAnchorClick}
          >
            #
          </a>
        ) : null}
      </Tag>
    );
  };
}

const components: Components = {
  a: ({ node, href, title, children, ...rest }) => {
    // react-markdown 把 hast 节点塞在 `node` 里透传；它不是 DOM 属性，不能落到 <a> 上。
    void node;
    const external = typeof href === 'string' && /^https?:\/\//i.test(href.trim());
    return (
      <a
        href={href}
        title={title}
        {...rest}
        {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {children}
      </a>
    );
  },
  table: ({ children }) => (
    <div className="mew-md-table-wrap" data-testid="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
  h1: createHeading(1),
  h2: createHeading(2),
  h3: createHeading(3),
  h4: createHeading(4),
  h5: createHeading(5),
  h6: createHeading(6),
  pre: ({ node }) => {
    const { language, raw } = extractCode(node);
    return <CodeBlock language={language} raw={raw} />;
  },
};

/**
 * 截取超长正文的可读预览：优先在段落/换行边界截断；若截断点仍在未闭合的围栏代码块里，
 * 补一个闭合围栏，避免预览把后文全部渲染成代码。
 */
export function previewMarkdown(text: string, limit = LONG_MARKDOWN_PREVIEW_CHARS): string {
  if (text.length <= limit) return text;
  let cut = text.lastIndexOf('\n\n', limit);
  if (cut < Math.floor(limit / 2)) cut = text.lastIndexOf('\n', limit);
  if (cut <= 0) cut = limit;
  let head = text.slice(0, cut);
  const fences = head.split('\n').filter((line) => FENCE_LINE_PATTERN.test(line));
  if (fences.length % 2 === 1) {
    const marker = FENCE_LINE_PATTERN.exec(fences[fences.length - 1] ?? '')?.[1] ?? '```';
    head += `\n${marker}`;
  }
  return head;
}

/**
 * Markdown 正文（memo）：超长正文折叠时预览文本稳定，流式追加只会更新字数按钮，
 * 不会每个 chunk 都重新解析整段 Markdown。
 */
const MarkdownBody = memo(function MarkdownBody({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeHeadingIds]}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
});

/** 助手正文的 Markdown 渲染（D5：增量批渲染由 store 侧保证，这里只负责语法）。 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const long = text.length > LONG_MARKDOWN_COLLAPSE_THRESHOLD;
  const [expanded, setExpanded] = useState(false);
  const collapsed = long && !expanded;
  const visibleText = collapsed ? previewMarkdown(text) : text;
  return (
    <div className="mew-markdown" data-collapsed={collapsed ? 'true' : undefined}>
      <MarkdownBody text={visibleText} />
      {long ? (
        <div
          className="mew-markdown-more"
          style={{ display: 'flex', justifyContent: 'center', marginTop: 8 }}
        >
          <button
            type="button"
            className="mew-code-btn"
            data-testid="md-long-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            style={{ padding: '4px 12px', borderRadius: 6, cursor: 'pointer' }}
          >
            {expanded ? '收起全文' : `展开全文（共 ${text.length} 字）`}
          </button>
        </div>
      ) : null}
    </div>
  );
});
