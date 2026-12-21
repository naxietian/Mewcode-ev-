import { useEffect, useRef, useState } from 'react';
import { Box, ScrollArea, Stack } from '@mantine/core';
import { AlertTriangle, Brain, ChevronRight, Command, Keyboard, MessageSquareText, Terminal } from 'lucide-react';
import type { Block } from '../stores/reduce';
import type { Decision } from '../lib/approval';
import type { Checkpoint } from '../types/protocol';
import { Markdown } from './Markdown';
import { ToolCard } from './ToolCard';
import { ApprovalCard } from './ApprovalCard';
import { QuestionCard, type Answer } from './QuestionCard';
import { CheckpointMarker } from './CheckpointMarker';

export interface TimelineProps {
  blocks: Block[];
  decisions?: Record<string, Decision>;
  onDecide?: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  onAnswer?: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  /** 检查点回滚：收到检查点与三档之一（默认 no-op）。 */
  onRewind?: (checkpoint: Checkpoint, mode: string) => void;
  /** 观察窗：审批/提问卡可看不可点。 */
  readOnly?: boolean;
  /** 本轮已发送、还没收到第一个思考/正文/工具事件：尾部显示「等待模型响应」占位。 */
  waiting?: boolean;
}

/** 时间线：块按到达顺序渲染；思考块默认折叠；滚动自动跟随到底部。 */
export function Timeline({
  blocks,
  decisions = {},
  onDecide = () => undefined,
  onAnswer = () => undefined,
  onRewind = () => undefined,
  readOnly = false,
  waiting = false,
}: TimelineProps) {
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = viewport.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [blocks.length, waiting]);

  if (blocks.length === 0 && !waiting) {
    return <EmptyState />;
  }

  return (
    <ScrollArea h="100%" viewportRef={viewport} type="auto" className="mew-timeline">
      <div className="mew-timeline-inner">
        <Stack gap={0} style={{ gap: 14 }}>
          {blocks.map((b) => (
            <BlockView
              key={b.id}
              block={b}
              decisions={decisions}
              onDecide={onDecide}
              onAnswer={onAnswer}
              onRewind={onRewind}
              readOnly={readOnly}
            />
          ))}
          {waiting ? <WaitingHint /> : null}
        </Stack>
      </div>
    </ScrollArea>
  );
}

/** 空态：给出产品说明与三条上手提示，而不是只有一句灰字。 */
function EmptyState() {
  return (
    <div className="mew-empty" data-testid="timeline-empty">
      <div className="mew-empty-mark">
        <MessageSquareText size={22} strokeWidth={1.8} />
      </div>
      <div className="mew-empty-title">还没有消息，发一句话开始</div>
      <p className="mew-empty-sub">
        描述你的任务，mewcode 会读取仓库、执行命令、修改文件，把每一步摊开给你看。
      </p>
      <div className="mew-empty-hints">
        <div className="mew-empty-hints-row">
          <Command size={13} strokeWidth={1.9} />
          <span>
            输入 <span className="mew-kbd">/</span> 查看可用命令
          </span>
        </div>
        <div className="mew-empty-hints-row">
          <Keyboard size={13} strokeWidth={1.9} />
          <span>
            <span className="mew-kbd">Enter</span> 发送，<span className="mew-kbd">Shift+Enter</span> 换行
          </span>
        </div>
        <div className="mew-empty-hints-row">
          <Terminal size={13} strokeWidth={1.9} />
          <span>
            <span className="mew-kbd">Ctrl+`</span> 开关终端面板
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * 「等待模型响应…」占位：发送到第一个思考/正文/工具事件之间可能静默几十秒
 * （服务商排队 / 大上下文首字慢），这段原先界面完全静止。带已等待秒数，
 * 让用户能区分"在等"和"卡死"。
 */
function WaitingHint() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="mew-waiting" data-testid="waiting-hint" role="status">
      <span className="mew-waiting-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span>
        等待模型响应…{seconds > 0 ? ` 已 ${seconds}s` : ''}
      </span>
    </div>
  );
}

function BlockView(props: {
  block: Block;
  decisions: Record<string, Decision>;
  onDecide: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  onAnswer: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  onRewind: (checkpoint: Checkpoint, mode: string) => void;
  readOnly: boolean;
}) {
  const { block } = props;
  return (
    <Box
      // 搜索跳转按块序号定位 DOM：别依赖 ScrollArea 内部层级，认这个属性就行。
      data-record={typeof block.record === 'number' ? block.record : undefined}
      data-block-id={block.id}
      data-kind={block.kind}
    >
      {renderBlockView(props)}
    </Box>
  );
}

function renderBlockView(props: {
  block: Block;
  decisions: Record<string, Decision>;
  onDecide: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  onAnswer: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  onRewind: (checkpoint: Checkpoint, mode: string) => void;
  readOnly: boolean;
}) {
  const { block } = props;
  switch (block.kind) {
    case 'user':
      return (
        <div className="mew-msg-user">
          <div className="mew-bubble-user">{block.text}</div>
        </div>
      );
    case 'assistant':
      return (
        <div className="mew-assistant">
          <Markdown text={block.text ?? ''} />
        </div>
      );
    case 'thinking':
      return <ThinkingBlock text={block.text ?? ''} />;
    case 'tool':
      return <ToolCard block={block} />;
    case 'permission': {
      const permission = block.permission;
      if (!permission) return null;
      // 会话层 decisions（旧会话/兜底）优先；重启后没有 decisions 时用块内回放结算结论。
      const decision = props.decisions[permission.id] ?? permission.decision;
      // 拒绝反馈只在拒绝态透传：旧会话只有 decisions 时没有块内 feedback，自然不显示。
      const feedback = decision === 'deny' ? permission.feedback : undefined;
      return (
        <ApprovalCard
          // 事件里可能带 patternPreview（后端新字段），Block 类型暂未声明，这里透传给审批卡。
          permission={permission as NonNullable<Block['permission']> & { patternPreview?: string }}
          decision={decision}
          feedback={feedback}
          onDecide={props.onDecide}
          readOnly={props.readOnly}
        />
      );
    }
    case 'question': {
      const askId = block.askId ?? '';
      // 旧会话/兜底看 decisions；回放或实时 settled 帧则直接看块内 answers。
      const settled =
        (askId ? props.decisions[askId] !== undefined : false) || block.answers !== undefined;
      return (
        <QuestionCard
          id={askId}
          questions={block.questions ?? []}
          settled={settled}
          answers={block.answers}
          onAnswer={props.onAnswer}
          readOnly={props.readOnly}
        />
      );
    }
    case 'checkpoint': {
      const checkpoint = block.checkpoint;
      if (!checkpoint) return null;
      return (
        <CheckpointMarker
          checkpoint={checkpoint}
          onRewind={(mode) => props.onRewind(checkpoint, mode)}
          disabled={props.readOnly}
        />
      );
    }
    case 'error':
      return (
        <div className="mew-msg-error" role="alert">
          <AlertTriangle size={15} strokeWidth={1.9} />
          <span>{block.text}</span>
        </div>
      );
    case 'compact':
      return (
        <div className="mew-meta-row">
          <span>
            {block.compact
              ? `上下文已压缩 · 保留 ${block.compact.keepCount} 条 · 摘要 ${block.compact.summaryChars} 字`
              : block.text}
          </span>
        </div>
      );
    case 'retry':
      return (
        <div className="mew-meta-row" data-tone="warning">
          <span>
            {block.retry?.reason || '重试'}（{block.retry?.waitMs ?? 0}ms 后）
          </span>
        </div>
      );
    case 'system':
      return (
        <div className="mew-meta-row">
          <span>{block.text}</span>
        </div>
      );
    default:
      return null;
  }
}

function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mew-thinking">
      <button
        type="button"
        className="mew-thinking-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Brain size={13} strokeWidth={1.9} />
        <span>思考</span>
        <ChevronRight
          size={13}
          strokeWidth={2}
          style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform .15s ease' }}
        />
      </button>
      {open && (
        <div className="mew-thinking-body" data-testid="thinking-content">
          {text}
        </div>
      )}
    </div>
  );
}
