import { useEffect, useId, useRef, useState } from 'react';
import {
  Bot,
  ChevronDown,
  FilePenLine,
  FileText,
  Globe,
  ListTodo,
  LoaderCircle,
  Search,
  Terminal,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { Block } from '../stores/reduce';
import { describeTool } from '../lib/toolSchema';
import { usePrefs } from '../lib/prefs';
import { DiffView } from './DiffView';

/** 工具类别 → 图标与色调：让一屏工具卡靠"形状"就能扫读，而不是靠颜色。 */
function toolVisual(toolName: string | undefined): { kind: string; Icon: LucideIcon } {
  const name = toolName || '';
  if (/^(bash|shell|terminal|exec|command)/i.test(name)) return { kind: 'shell', Icon: Terminal };
  if (/^(write|edit|create|patch|apply)/i.test(name) || /(write|edit)/i.test(name)) return { kind: 'edit', Icon: FilePenLine };
  if (/^read|^file|^cat/i.test(name)) return { kind: 'read', Icon: FileText };
  if (/glob|search|grep|find|list/i.test(name)) return { kind: 'search', Icon: Search };
  if (/web|fetch|http|browse|url/i.test(name)) return { kind: 'web', Icon: Globe };
  if (/task|agent|subagent/i.test(name)) return { kind: 'agent', Icon: Bot };
  if (/todo|plan/i.test(name)) return { kind: 'plan', Icon: ListTodo };
  return { kind: 'generic', Icon: Wrench };
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return `${ms}ms`;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 参数展示：字符串原样、对象 JSON 缩进，其余转字符串。 */
function formatArgValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function argEntries(args: unknown): [string, unknown][] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  return Object.entries(args as Record<string, unknown>);
}

/** 失败摘要：取输出中第一条非空行（合并空白）；折叠态下头部也能直接看到错因首行。 */
function firstErrorLine(text: string | undefined): string | null {
  if (!text) return null;
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ? line.replace(/\s+/g, ' ') : null;
}

/** 工具卡（D6 schema 驱动）：单行头部（图标 + 工具名 + 摘要 + 耗时 + 状态）+ 可展开的参数/输出；文件变更内嵌 DiffView。 */
export function ToolCard({ block }: { block: Block }) {
  const view = describeTool({ toolName: block.toolName, args: block.args, fileChange: block.fileChange });
  const { kind, Icon } = toolVisual(block.toolName);
  // BashTool 故意不把非零退出码标成 isError（避免影响模型语义），前端按 "Exit code N" 判失败
  const exitFailed = /(^|\n)Exit code [1-9]\d*/.test(block.output ?? '');
  const failed = block.isError || exitFailed;
  const running = !failed && block.output === undefined;
  const status = failed ? '失败' : running ? '执行中' : '完成';
  // 执行中显示流式增量（outputStream），结束后显示终态（output）
  const shown = block.output ?? block.outputStream;
  const hasOutput = shown !== undefined && shown !== '';
  const lineCount = shown ? Math.max(1, shown.replace(/\n$/, '').split('\n').length) : 0;
  const errorSummary = failed ? firstErrorLine(shown) : null;
  const errorText =
    errorSummary && errorSummary.length > 160 ? `${errorSummary.slice(0, 157)}…` : errorSummary;
  const errorTitle =
    errorSummary && errorSummary.length > 300 ? `${errorSummary.slice(0, 297)}…` : errorSummary;

  // 默认折叠策略（v0.1.8 紧凑行）：只有文件变更（diff）默认展开；
  // 运行中/已完成/失败结果都保持单行，点开头部才看流式增量或完整输出。
  // 通用设置里关闭“工具结果自动折叠”后，普通工具结果默认展开。
  const prefs = usePrefs();
  const [open, setOpen] = useState<boolean>(
    () => Boolean(view.file) || !prefs.toolResultsCollapsed,
  );
  const wasRunningRef = useRef(running);
  useEffect(() => {
    // 用户在执行中手动展开看实时输出，结束后自动收起来（文件变更除外）。
    if (wasRunningRef.current && !running && !view.file && prefs.toolResultsCollapsed) {
      setOpen(false);
    }
    wasRunningRef.current = running;
  }, [running, view.file, prefs.toolResultsCollapsed]);
  const bodyId = useId();
  const params = argEntries(block.args);

  return (
    <article
      className="mew-tool"
      data-testid="tool-card"
      data-error={failed || undefined}
      data-status={failed ? 'failed' : running ? 'running' : 'done'}
      data-open={open || undefined}
    >
      <button
        type="button"
        className="mew-tool-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="mew-tool-glyph" data-kind={kind} aria-hidden="true">
          <Icon size={14} strokeWidth={1.9} />
        </span>
        <span className="mew-tool-name">{view.toolName || '工具'}</span>
        {view.detail && (
          <span className="mew-tool-detail" title={view.detail}>
            {view.detail}
          </span>
        )}
        {failed && errorText && (
          <span className="mew-tool-error" data-testid="tool-error-summary" title={errorTitle ?? undefined}>
            {errorText}
          </span>
        )}
        <span className="mew-tool-meta">
          {typeof block.elapsed === 'number' && <span className="mew-tool-elapsed">{formatElapsed(block.elapsed)}</span>}
          {failed ? (
            <span className="mew-tool-state" data-tone="danger">
              <X size={11} strokeWidth={2.4} aria-hidden="true" />
              失败
            </span>
          ) : running ? (
            <span className="mew-tool-state" data-tone="running">
              <LoaderCircle className="mew-spin" size={11} strokeWidth={2.2} aria-hidden="true" />
              执行中
            </span>
          ) : (
            <>
              <span className="mew-tool-dot" aria-hidden="true" />
              <span className="mew-sr-only">{status}</span>
            </>
          )}
          <ChevronDown className="mew-tool-chev" size={14} strokeWidth={1.9} aria-hidden="true" />
        </span>
      </button>

      {open && (
        <div className="mew-tool-body" id={bodyId}>
          {params.length > 0 && (
            <div className="mew-tool-section">
              <div className="mew-tool-sec-head">
                <span>参数</span>
                <i aria-hidden="true" />
                <span className="mew-tool-sec-meta">{params.length} 项</span>
              </div>
              <dl className="mew-tool-params">
                {params.map(([key, value]) => (
                  <div className="mew-tool-param" key={key}>
                    <dt>{key}</dt>
                    <dd>{formatArgValue(value)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          <div className="mew-tool-section">
            <div className="mew-tool-sec-head">
              <span>{running ? '实时输出' : '输出'}</span>
              <i aria-hidden="true" />
              <span className="mew-tool-sec-meta">
                {running ? (
                  <>
                    <span className="mew-pulse-dot" aria-hidden="true" />
                    流式
                  </>
                ) : (
                  `${lineCount} 行`
                )}
              </span>
            </div>
            {hasOutput ? (
              <pre className="mew-tool-output">{shown}</pre>
            ) : (
              <div className="mew-tool-empty" data-running={running || undefined}>
                {running ? (
                  <>
                    <LoaderCircle className="mew-spin" size={13} strokeWidth={2} aria-hidden="true" />
                    等待输出…
                  </>
                ) : (
                  '没有输出'
                )}
              </div>
            )}
          </div>

          {view.file && (
            <div className="mew-tool-section">
              <DiffView file={view.file} />
            </div>
          )}
        </div>
      )}
    </article>
  );
}
