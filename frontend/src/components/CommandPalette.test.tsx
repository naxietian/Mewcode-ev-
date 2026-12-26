import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { CommandPalette } from './CommandPalette';
import type { CommandPaletteProps } from './CommandPalette';
import type { SettingsSectionId } from './SettingsDialog';
import type { SessionInfo } from '../types/protocol';

const SESSIONS: SessionInfo[] = [
  { sessionId: 's-1', title: '契约会话' },
  { sessionId: 's-2', title: '重构命令面板' },
  { sessionId: 's-3', title: '归档的对话', archived: true },
];

/** 受控包装：真实模拟 App 里 open/onOpenChange 的开关与回调记录。 */
type HarnessProps = Partial<CommandPaletteProps> & { initialOpen?: boolean };

function Harness({ initialOpen = false, onOpenChange, ...props }: HarnessProps) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <input data-testid="outside-input" aria-label="外部输入框" />
      <output data-testid="open-state">{open ? 'open' : 'closed'}</output>
      <CommandPalette
        {...props}
        open={open}
        onOpenChange={(next) => {
          onOpenChange?.(next);
          setOpen(next);
        }}
      />
    </div>
  );
}

function makeProps(overrides: Partial<CommandPaletteProps> = {}) {
  const onNewSession = vi.fn<() => void>();
  const onSearchSessions = vi.fn<() => void>();
  const onStopTask = vi.fn<() => void>();
  const onOpenSettings = vi.fn<(section: SettingsSectionId) => void>();
  const onToggleTheme = vi.fn<() => void>();
  const onToggleRightPanel = vi.fn<() => void>();
  const onSelectWorkspace = vi.fn<() => void>();
  const onSwitchSession = vi.fn<(sessionId: string) => void>();
  return {
    onNewSession,
    onSearchSessions,
    onStopTask,
    onOpenSettings,
    onToggleTheme,
    onToggleRightPanel,
    onSelectWorkspace,
    onSwitchSession,
    sessions: SESSIONS,
    currentSessionId: 's-1',
    theme: 'light' as const,
    running: false,
    ...overrides,
  };
}

function openWithShortcut() {
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
}

function paletteItem(commandId: string): HTMLElement {
  const item = screen
    .getAllByTestId('command-palette-item')
    .find((el) => el.getAttribute('data-command-id') === commandId);
  if (!item) throw new Error(`未找到命令项：${commandId}`);
  return item;
}

function itemIds(): Array<string | null> {
  return screen.getAllByTestId('command-palette-item').map((el) => el.getAttribute('data-command-id'));
}

function activeId(): string | null {
  return (
    screen
      .queryAllByTestId('command-palette-item')
      .find((el) => el.getAttribute('aria-selected') === 'true')
      ?.getAttribute('data-command-id') ?? null
  );
}

describe('CommandPalette（全局命令面板）', () => {
  it('Ctrl+K / ⌘K 全局开关面板、自动聚焦输入框；Esc 关闭并拦截默认行为', () => {
    const onOpenChange = vi.fn();
    render(<Harness {...makeProps({ onOpenChange })} />);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // 焦点在外部输入框时，捕获阶段拦截 Ctrl+K 并打开面板（不触发输入框自身行为）
    const outside = screen.getByTestId('outside-input') as HTMLInputElement;
    outside.focus();
    const ctrlK = createEvent.keyDown(outside, { key: 'k', ctrlKey: true });
    fireEvent(outside, ctrlK);
    expect(ctrlK.defaultPrevented).toBe(true);
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    expect(screen.getByTestId('command-palette-input')).toHaveFocus();
    expect(outside).not.toHaveFocus();
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    // 面板已打开时再按 Ctrl+K 关闭
    fireEvent.keyDown(screen.getByTestId('command-palette-input'), { key: 'k', ctrlKey: true });
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    // ⌘K（metaKey）与大小写 K 均可打开
    fireEvent.keyDown(document.body, { key: 'K', metaKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();

    // Esc 关闭并阻止事件继续传播（避免同时关闭下层弹层）
    const esc = createEvent.keyDown(window, { key: 'Escape' });
    fireEvent(window, esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('普通 k 与带 Alt 的 Ctrl+K 不打开面板', () => {
    render(<Harness {...makeProps()} />);
    fireEvent.keyDown(document.body, { key: 'k' });
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true, altKey: true });
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('按「操作 / 设置 / 会话」分组列出命令，归档会话不出现', () => {
    render(<Harness {...makeProps()} />);
    openWithShortcut();

    expect(screen.getByRole('dialog', { name: '全局命令面板' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '操作' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '设置' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '会话' })).toBeInTheDocument();

    const ids = itemIds();
    for (const expected of [
      'new-session',
      'search-sessions',
      'toggle-theme',
      'toggle-right-panel',
      'select-workspace',
      'settings-general',
      'settings-appearance',
      'settings-model-prefs',
      'settings-model',
      'settings-usage',
      'settings-logs',
      'settings-diagnostics',
      'settings-shortcuts',
      'settings-storage',
      'settings-about',
      'session-s-1',
      'session-s-2',
    ]) {
      expect(ids).toContain(expected);
    }
    // 归档会话不进入切换列表；running=false 时不显示「停止当前任务」
    expect(ids).not.toContain('session-s-3');
    expect(ids).not.toContain('stop-task');

    // 当前会话带提示；主题命令文案跟随当前主题
    expect(paletteItem('session-s-1')).toHaveTextContent('当前会话');
    expect(paletteItem('toggle-theme')).toHaveTextContent('切换到深色模式');
    expect(paletteItem('settings-general')).toHaveTextContent('打开设置');
    expect(paletteItem('settings-model')).toHaveTextContent('打开设置：模型服务');
    expect(paletteItem('settings-model-prefs')).toHaveTextContent('打开设置：模型偏好');
    expect(paletteItem('settings-logs')).toHaveTextContent('打开设置：日志');
    expect(paletteItem('settings-diagnostics')).toHaveTextContent('打开设置：诊断');
    expect(paletteItem('settings-shortcuts')).toHaveTextContent('打开设置：快捷键');
    expect(paletteItem('settings-about')).toHaveTextContent('打开设置：关于');

    // 第一项默认选中
    expect(paletteItem('new-session')).toHaveAttribute('aria-selected', 'true');
  });

  it('输入过滤命令：支持多关键词、设置名、会话标题与 ID；无匹配时显示空态', () => {
    const props = makeProps();
    render(<Harness {...props} />);
    openWithShortcut();
    const input = screen.getByTestId('command-palette-input');

    fireEvent.change(input, { target: { value: '模型服务' } });
    expect(itemIds()).toEqual(['settings-model']);

    fireEvent.change(input, { target: { value: '快捷键' } });
    expect(itemIds()).toEqual(['settings-shortcuts']);

    fireEvent.change(input, { target: { value: '重构' } });
    expect(itemIds()).toEqual(['session-s-2']);
    expect(paletteItem('session-s-2')).toHaveAttribute('aria-selected', 'true');

    fireEvent.change(input, { target: { value: 'S-1' } });
    expect(itemIds()).toEqual(['session-s-1']);

    // 多关键词取交集：命中「设置」+「外观」，但不会命中只带「外观」关键词的切换主题
    fireEvent.change(input, { target: { value: '设置 外观' } });
    expect(itemIds()).toEqual(['settings-appearance']);

    // 无结果：空态取代分组列表，键盘操作安全且不误执行
    fireEvent.change(input, { target: { value: '完全不存在的命令 xyz' } });
    expect(screen.queryAllByTestId('command-palette-item')).toHaveLength(0);
    expect(screen.queryByRole('group', { name: '操作' })).toBeNull();
    expect(screen.getByTestId('command-palette-empty')).toHaveTextContent('没有匹配的命令');
    expect(activeId()).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    expect(props.onNewSession).not.toHaveBeenCalled();
    expect(props.onSearchSessions).not.toHaveBeenCalled();
  });

  it('↑/↓ 移动选中项并循环，hover 可改变选中项，Enter 执行当前项并关闭面板', () => {
    const props = makeProps();
    render(<Harness {...props} />);
    openWithShortcut();
    const input = screen.getByTestId('command-palette-input');

    expect(activeId()).toBe('new-session');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeId()).toBe('search-sessions');

    // 鼠标 hover 设置选中项，键盘继续在其基础上移动
    fireEvent.mouseEnter(paletteItem('toggle-right-panel'));
    expect(activeId()).toBe('toggle-right-panel');
    expect(paletteItem('toggle-right-panel')).toHaveAttribute('aria-selected', 'true');
    expect(paletteItem('new-session')).toHaveAttribute('aria-selected', 'false');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(activeId()).toBe('toggle-theme');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeId()).toBe('select-workspace');
    // 操作组之后紧接设置组（通用、外观、…），会话组排在最后
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeId()).toBe('settings-general');
    // 从设置首项往上 5 次回到首项「新建会话」，再上移循环到末项（最后一个会话）
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(activeId()).toBe('new-session');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(activeId()).toBe('session-s-2');
    // 末项继续下移 → 循环到首项；首项上移 → 循环回末项
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeId()).toBe('new-session');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(activeId()).toBe('session-s-2');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onSwitchSession).toHaveBeenCalledWith('s-2');
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(screen.getByTestId('open-state')).toHaveTextContent('closed');
  });

  it('过滤后 Enter 执行「搜索会话」与设置命令；重新打开时查询自动清空', () => {
    const props = makeProps();
    render(<Harness {...props} />);
    openWithShortcut();
    const input = screen.getByTestId('command-palette-input');

    fireEvent.change(input, { target: { value: '搜索会话' } });
    expect(itemIds()).toEqual(['search-sessions']);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onSearchSessions).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    openWithShortcut();
    const reopened = screen.getByTestId('command-palette-input');
    expect(reopened).toHaveValue('');

    fireEvent.change(reopened, { target: { value: '快捷键' } });
    fireEvent.keyDown(reopened, { key: 'Enter' });
    expect(props.onOpenSettings).toHaveBeenCalledWith('shortcuts');
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('鼠标点击会话、设置、主题、右侧面板、工作区与新建项：执行回调并关闭面板', () => {
    const props = makeProps();
    render(<Harness {...props} />);

    openWithShortcut();
    fireEvent.click(paletteItem('new-session'));
    expect(props.onNewSession).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    openWithShortcut();
    fireEvent.click(paletteItem('session-s-2'));
    expect(props.onSwitchSession).toHaveBeenCalledWith('s-2');
    expect(screen.queryByTestId('command-palette')).toBeNull();

    openWithShortcut();
    fireEvent.click(paletteItem('settings-appearance'));
    expect(props.onOpenSettings).toHaveBeenCalledWith('appearance');
    expect(screen.queryByTestId('command-palette')).toBeNull();

    openWithShortcut();
    fireEvent.click(paletteItem('toggle-theme'));
    expect(props.onToggleTheme).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    openWithShortcut();
    fireEvent.click(paletteItem('toggle-right-panel'));
    expect(props.onToggleRightPanel).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    openWithShortcut();
    fireEvent.click(paletteItem('select-workspace'));
    expect(props.onSelectWorkspace).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('running=true 时提供「停止当前任务」；深色主题下切到浅色', () => {
    const props = makeProps({ running: true, theme: 'dark' });
    render(<Harness {...props} />);
    openWithShortcut();

    expect(paletteItem('toggle-theme')).toHaveTextContent('切换到浅色模式');
    expect(paletteItem('session-s-1')).toHaveTextContent('当前会话');

    fireEvent.click(paletteItem('stop-task'));
    expect(props.onStopTask).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('点击遮罩或遮罩上 mousedown 关闭；点击面板内部不关闭', () => {
    render(<Harness {...makeProps()} />);
    openWithShortcut();

    // 点击弹窗本体（事件目标是 modal 而非 backdrop）不关闭
    fireEvent.click(screen.getByTestId('command-palette'));
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByTestId('command-palette-input'));
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    // 输入文字不关闭
    fireEvent.change(screen.getByTestId('command-palette-input'), { target: { value: '设置' } });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('command-palette-backdrop'));
    expect(screen.queryByTestId('command-palette')).toBeNull();

    // 真实鼠标点击先触发 mousedown：在遮罩上按下即关闭
    openWithShortcut();
    fireEvent.mouseDown(screen.getByTestId('command-palette-backdrop'));
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('只读观察模式：即使传了编辑类回调也隐藏编辑命令，保留只读提示与安全命令', () => {
    const props = makeProps({ readOnly: true, running: true });
    render(<Harness {...props} />);
    openWithShortcut();

    const ids = itemIds();
    for (const hidden of [
      'new-session',
      'search-sessions',
      'stop-task',
      'select-workspace',
      'session-s-1',
      'session-s-2',
    ]) {
      expect(ids).not.toContain(hidden);
    }
    expect(screen.queryByRole('group', { name: '会话' })).toBeNull();
    expect(screen.getByTestId('command-palette-readonly')).toHaveTextContent('只读观察模式');
    // 跳过「操作」里可见的编辑类命令后，主题 / 右侧面板 / 设置仍在
    expect(ids).toEqual(expect.arrayContaining(['toggle-theme', 'toggle-right-panel', 'settings-shortcuts']));

    fireEvent.click(paletteItem('toggle-theme'));
    expect(props.onToggleTheme).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });
});
