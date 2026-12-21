import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** 助手正文的 Markdown 渲染（D5：增量批渲染由 store 侧保证，这里只负责语法）。 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="mew-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children, ...rest }) => (
            <a href={href} target="_blank" rel="noreferrer noopener" {...rest}>
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
