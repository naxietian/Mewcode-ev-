import { useState } from 'react';
import { Popover } from '@mantine/core';
import {
  AlertTriangle,
  ChevronRight,
  FilePen,
  Info,
  MessageSquareText,
  RotateCcw,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import type { Checkpoint } from '../types/protocol';

export type RewindMode = 'code_and_conversation' | 'conversation_only' | 'code_only';

const MODE_LABELS: Record<RewindMode, string> = {
  code_and_conversation: '恢复代码和对话',
  conversation_only: '只恢复对话',
  code_only: '只恢复代码',
};

const MODE_OPTIONS: { mode: RewindMode; hint: string; Icon: LucideIcon }[] = [
  { mode: 'code_and_conversation', hint: '文件还原，对话截断', Icon: RotateCcw },
  { mode: 'conversation_only', hint: '文件保持现状', Icon: MessageSquareText },
  { mode: 'code_only', hint: '对话保持现状', Icon: FilePen },
];

/** 选档后的二次确认说明：写清这一步到底动什么、不动什么。 */
function confirmHint(mode: RewindMode): string {
  switch (mode) {
    case 'code_and_conversation':
      return '文件将被还原，对话将被截断到此处。';
    case 'conversation_only':
      return '对话将被截断到此处，文件保持现状。';
    case 'code_only':
      return '文件将被还原，对话保持现状。';
  }
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function previewText(text: string): string {
  // 按码点切，避免把 emoji 的代理对切成半个字符
  const chars = Array.from(text);
  return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : text;
}

export interface CheckpointMarkerProps {
  checkpoint: Checkpoint;
  onRewind: (mode: RewindMode) => void;
  /** 观察窗/只读会话：标记可看不可点。 */
  disabled?: boolean;
}

/**
 * 时间线内联检查点：细线 + 中间可点的胶囊（回滚图标 + 检查点时间 + 回滚到此）。
 *
 * 点开先选三档之一，再在确认区核对 userText 与影响范围，确认后才回调 onRewind；
 * 只读会话下触发按钮 aria-disabled 且不展开。
 */
export function CheckpointMarker({ checkpoint, onRewind, disabled = false }: CheckpointMarkerProps) {
  const [opened, setOpened] = useState(false);
  const [pending, setPending] = useState<RewindMode | null>(null);

  const close = () => {
    setOpened(false);
    setPending(null);
  };

  const open = () => {
    if (!disabled) setOpened(true);
  };

  const confirm = () => {
    if (!pending) return;
    const mode = pending;
    close();
    onRewind(mode);
  };

  return (
    <div className="mew-cp" data-testid="checkpoint-marker">
      <span className="mew-cp-line" aria-hidden="true" />
      <Popover
        opened={opened}
        onChange={(next) => (next ? setOpened(true) : close())}
        position="top"
        offset={10}
        shadow="md"
        disabled={disabled}
        classNames={{ dropdown: 'mew-cp-pop' }}
      >
        <Popover.Target>
          <button
            type="button"
            className="mew-cp-pill"
            aria-disabled={disabled || undefined}
            onClick={open}
            data-testid="checkpoint-trigger"
          >
            <RotateCcw className="mew-cp-icon" size={13} strokeWidth={2} aria-hidden="true" />
            <span>检查点</span>
            {formatTime(checkpoint.ts) !== '' && <span className="mew-cp-time">{formatTime(checkpoint.ts)}</span>}
            <span className="mew-cp-dot" aria-hidden="true">
              ·
            </span>
            <span className="mew-cp-action">回滚到此</span>
          </button>
        </Popover.Target>
        <Popover.Dropdown>
          {pending === null ? (
            <div className="mew-cp-menu">
              <div className="mew-cp-menu-head">
                <span className="mew-cp-menu-glyph" aria-hidden="true">
                  <Undo2 size={14} strokeWidth={1.9} />
                </span>
                <div>
                  <div className="mew-cp-menu-title">回滚到这个检查点</div>
                  <p className="mew-cp-menu-sub">先选一种恢复范围，下一步再核对影响</p>
                </div>
              </div>
              <div className="mew-cp-modes">
                {MODE_OPTIONS.map((option) => (
                  <button
                    key={option.mode}
                    type="button"
                    className="mew-cp-mode"
                    onClick={() => setPending(option.mode)}
                  >
                    <span className="mew-cp-mode-icon" aria-hidden="true">
                      <option.Icon size={14} strokeWidth={1.9} />
                    </span>
                    <span className="mew-cp-mode-body">
                      <span className="mew-cp-mode-label">{MODE_LABELS[option.mode]}</span>
                      <span className="mew-cp-mode-hint">{option.hint}</span>
                    </span>
                    <ChevronRight className="mew-cp-mode-chev" size={14} strokeWidth={1.9} aria-hidden="true" />
                  </button>
                ))}
              </div>
              <div className="mew-cp-menu-foot">
                <span className="mew-cp-menu-tip">回滚前还会再确认一次</span>
                <button type="button" className="mew-btn-x is-ghost is-sm" onClick={close}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div className="mew-cp-confirm" data-testid="checkpoint-confirm">
              <div className="mew-cp-confirm-head">
                <span className="mew-cp-confirm-glyph" aria-hidden="true">
                  <AlertTriangle size={14} strokeWidth={1.9} />
                </span>
                <span className="mew-cp-confirm-title">确认回滚（{MODE_LABELS[pending]}）？</span>
              </div>
              {checkpoint.userText.trim() !== '' && (
                <blockquote className="mew-cp-quote">「{previewText(checkpoint.userText)}」</blockquote>
              )}
              <p className="mew-cp-hint">
                <Info size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>{confirmHint(pending)}</span>
              </p>
              <div className="mew-cp-actions">
                <button type="button" className="mew-btn-x is-ghost is-sm" onClick={() => setPending(null)}>
                  返回
                </button>
                <button type="button" className="mew-btn-x is-danger-solid is-sm" onClick={confirm}>
                  <RotateCcw size={12} strokeWidth={2.1} aria-hidden="true" />
                  <span>确认</span>
                </button>
              </div>
            </div>
          )}
        </Popover.Dropdown>
      </Popover>
      <span className="mew-cp-line" aria-hidden="true" />
    </div>
  );
}
