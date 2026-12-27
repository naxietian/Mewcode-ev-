import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { ToolCard } from './ToolCard';
import type { Block } from '../stores/reduce';

const tool = (output: string, isError = false): Block => ({
  id: 'b1',
  kind: 'tool',
  toolId: 't1',
  toolName: 'Bash',
  args: { command: 'nope' },
  output,
  isError,
});

function renderCard(b: Block) {
  return render(
    <MantineProvider>
      <ToolCard block={b} />
    </MantineProvider>,
  );
}

describe('ToolCard（工具卡）', () => {
  it('非零退出码显示失败并标红', () => {
    renderCard(tool('boom\nExit code 1\n'));
    expect(screen.getByTestId('tool-card')).toHaveAttribute('data-error', 'true');
    expect(screen.getByText('失败')).toBeInTheDocument();
  });

  it('正常输出显示完成', () => {
    renderCard(tool('ok\n'));
    expect(screen.getByTestId('tool-card')).not.toHaveAttribute('data-error');
    expect(screen.getByText('完成')).toBeInTheDocument();
  });

  it('执行中默认保持单行；点开头部才显示流式增量与参数', () => {
    const { container } = renderCard({
      id: 'b2',
      kind: 'tool',
      toolId: 't2',
      toolName: 'Bash',
      args: { command: 'slow' },
      outputStream: 'line1\n',
    });
    const head = container.querySelector('.mew-tool-head') as HTMLButtonElement;
    expect(head).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/line1/)).not.toBeInTheDocument();
    expect(screen.getByText('执行中')).toBeInTheDocument();
    fireEvent.click(head);
    expect(screen.getByText(/line1/)).toBeInTheDocument();
  });
});