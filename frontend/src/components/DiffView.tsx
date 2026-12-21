import { useEffect, useRef, useState } from 'react';
import { MergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { FileDiff } from 'lucide-react';
import type { FileChangePayload } from '../types/protocol';

const KIND_LABEL: Record<string, string> = { create: '新增', modify: '修改', delete: '删除' };
const KIND_TONE: Record<string, 'accent' | 'warning' | 'danger' | 'muted'> = {
  create: 'accent',
  modify: 'warning',
  delete: 'danger',
};

const canUseCodeMirror = typeof navigator !== 'undefined' && !/jsdom/i.test(navigator.userAgent);

/**
 * 文件变更 Diff（D7）：浏览器里用 @codemirror/merge 双栏只读；
 * jsdom（无布局引擎）与 CM 初始化失败时回退纯文本 diff，保证测试与降级都不白屏。
 */

type DiffLineType = 'ctx' | 'add' | 'del';
interface DiffLine {
  type: DiffLineType;
  text: string;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmed.split('\n');
}

/**
 * 行级 LCS diff（仅用于降级视图）。先剥掉公共前后缀，只对中间的改动区做 DP；
 * 改动区过大时退化为"整段删 + 整段增"，避免 O(n·m) 卡住主线程。
 */
function computeDiff(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ type: 'ctx', text: a[i] });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  if (n === 0) {
    for (const text of midB) out.push({ type: 'add', text });
  } else if (m === 0) {
    for (const text of midA) out.push({ type: 'del', text });
  } else if (n * m > 250_000) {
    for (const text of midA) out.push({ type: 'del', text });
    for (const text of midB) out.push({ type: 'add', text });
  } else {
    const w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * w + j + 1] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        out.push({ type: 'ctx', text: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        out.push({ type: 'del', text: midA[i] });
        i++;
      } else {
        out.push({ type: 'add', text: midB[j] });
        j++;
      }
    }
    while (i < n) {
      out.push({ type: 'del', text: midA[i] });
      i++;
    }
    while (j < m) {
      out.push({ type: 'add', text: midB[j] });
      j++;
    }
  }

  for (let i = endA; i < a.length; i++) out.push({ type: 'ctx', text: a[i] });
  return out;
}

/** CodeMirror 主题：全部走卡片 token，亮/暗自动切换，与 Message 内卡片同一套配色。 */
const mergeTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--fg)',
    fontSize: '11.5px',
  },
  '.cm-scroller': {
    fontFamily: 'var(--mew-mono)',
    lineHeight: '1.7',
  },
  '.cm-content': {
    caretColor: 'transparent',
    padding: '6px 0',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--code-bg)',
    color: 'var(--fg-faint)',
    border: 'none',
    borderRight: '1px solid var(--border)',
  },
  '.cm-activeLine, .cm-activeLineGutter': {
    backgroundColor: 'transparent',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderColor: 'transparent',
  },
  '&.cm-merge-a .cm-changedLine, .cm-deletedChunk': {
    backgroundColor: 'color-mix(in srgb, var(--danger) 8%, transparent)',
  },
  '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 10%, transparent)',
  },
  '&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText': {
    background:
      'linear-gradient(color-mix(in srgb, var(--danger) 42%, transparent), color-mix(in srgb, var(--danger) 42%, transparent)) bottom/100% 2px no-repeat',
  },
  '&.cm-merge-b .cm-changedText': {
    background:
      'linear-gradient(color-mix(in srgb, var(--accent) 46%, transparent), color-mix(in srgb, var(--accent) 46%, transparent)) bottom/100% 2px no-repeat',
  },
  '&.cm-merge-b .cm-deletedText': {
    background: 'color-mix(in srgb, var(--danger) 20%, transparent)',
  },
  '.cm-changeGutter': {
    width: '3px',
    paddingLeft: '1px',
  },
  '&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter': {
    background: 'color-mix(in srgb, var(--danger) 68%, transparent)',
  },
  '&.cm-merge-b .cm-changedLineGutter': {
    background: 'color-mix(in srgb, var(--accent) 72%, transparent)',
  },
  '.cm-collapsedLines': {
    color: 'var(--fg-faint)',
    cursor: 'pointer',
    background:
      'linear-gradient(to bottom, transparent 0, color-mix(in srgb, var(--bg-soft) 88%, var(--border)) 30%, color-mix(in srgb, var(--bg-soft) 88%, var(--border)) 70%, transparent 100%)',
  },
});

const mergeExtensions = [EditorState.readOnly.of(true), EditorView.editable.of(false), mergeTheme];

export function DiffView({
  file,
  mode = 'split',
}: {
  file: FileChangePayload;
  /** 'split' 用 CodeMirror 双栏对比（消息流内大卡片用）；'unified' 用行级统一 diff（右面板窄栏用）。 */
  mode?: 'split' | 'unified';
}) {
  const host = useRef<HTMLDivElement>(null);
  const useUnified = mode === 'unified';
  const [failed, setFailed] = useState(!canUseCodeMirror || useUnified);
  const before = file.before ?? '';
  const after = file.after ?? '';

  useEffect(() => {
    if (!canUseCodeMirror || useUnified || !host.current) return;
    let view: MergeView | undefined;
    try {
      view = new MergeView({
        a: { doc: before, extensions: mergeExtensions },
        b: { doc: after, extensions: mergeExtensions },
        parent: host.current,
        highlightChanges: true,
        gutter: true,
      });
    } catch {
      setFailed(true);
    }
    return () => view?.destroy();
  }, [before, after, useUnified]);

  const lines = failed ? computeDiff(before, after) : [];
  const kindTone = KIND_TONE[file.kind] ?? 'muted';

  return (
    <article className="mew-diff" data-kind={file.kind} data-testid="diff-view">
      <header className="mew-diff-head">
        <span className="mew-diff-glyph" aria-hidden="true">
          <FileDiff size={13} strokeWidth={1.9} />
        </span>
        <span className="mew-diff-path" title={file.path}>
          {file.path}
        </span>
        <span className="mew-chip mew-diff-kind" data-tone={kindTone}>
          {KIND_LABEL[file.kind] ?? file.kind}
        </span>
      </header>

      {failed ? (
        <div className="mew-diff-fallback" data-testid="diff-fallback">
          {lines.length === 0 ? (
            <div className="mew-diff-empty">（空文件）</div>
          ) : (
            lines.map((line, i) => (
              <div className="mew-diff-line" data-type={line.type} key={i}>
                <span className="mew-diff-sign" aria-hidden="true">
                  {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                </span>
                <span className="mew-diff-code">{line.text === '' ? '\u00a0' : line.text}</span>
              </div>
            ))
          )}
        </div>
      ) : (
        <div ref={host} className="mew-diff-cm" data-testid="diff-cm" />
      )}
    </article>
  );
}
