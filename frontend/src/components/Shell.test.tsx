import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MantineProvider } from '@mantine/core';
import { Shell, statusLabel } from './Shell';
import { RIGHT_PANEL_OPEN_KEY, RightPanel } from './RightPanel';
import { useSessionStore } from '../stores/session';
import type { SessionInfo } from '../types/protocol';

const ORIGINAL_WIDTH = window.innerWidth;

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
}

beforeEach(() => {
  window.localStorage.clear();
  setViewportWidth(ORIGINAL_WIDTH);
  // 右面板新装默认收起；多数既有用例只关心三栏骨架，不依赖右面板
  useSessionStore.setState({ token: '', sessions: [], currentId: null, healthy: false });
});

afterEach(() => {
  setViewportWidth(ORIGINAL_WIDTH);
});

function renderShell(
  link: 'online' | 'reconnecting' | 'offline' = 'online',
  options?: { search?: boolean; foot?: boolean },
) {
  return render(
    <MantineProvider>
      <Shell
        link={link}
        onOpenSearchHit={options?.search === false ? undefined : () => undefined}
        // 侧栏底部图标栏（搜索/回收站/设置）仅在传 onOpenSettings 或有会话时渲染
        onOpenSettings={options?.foot ? () => undefined : undefined}
      >
        <div>时间线</div>
      </Shell>
    </MantineProvider>,
  );
}

describe('Shell（三栏骨架）', () => {
  it('顶栏左上为静态 M 品牌标（不做成链接/按钮），侧栏不再放品牌文字', () => {
    renderShell('reconnecting');
    const brand = screen.getByTestId('brand-mark');
    expect(brand).toHaveAttribute('aria-label', 'mewcode');
    expect(brand.closest('button,a')).toBeNull();
    expect(screen.queryByText('mewcode')).not.toBeInTheDocument();
    expect(screen.getByText('重连中…')).toBeInTheDocument();
  });

  it('会话为空时给出空态，不渲染假会话', () => {
    renderShell();
    expect(screen.getByText('还没有会话')).toBeInTheDocument();
    expect(screen.queryAllByTestId('session-item')).toHaveLength(0);
  });

  it('渲染会话列表并高亮当前会话', () => {
    useSessionStore.setState({ sessions: [{ sessionId: 's-a' }, { sessionId: 's-b' }], currentId: 's-b' });
    renderShell();
    expect(screen.getAllByTestId('session-item')).toHaveLength(2);
    expect(screen.getAllByTestId('session-item')[1]).toHaveAttribute('data-active', 'true');
  });

  it('顶栏工作区路径可点击切换；未提供回调时只读展示', () => {
    const onSelectWorkspace = vi.fn();
    const { unmount } = render(
      <MantineProvider>
        <Shell
          link="online"
          cwd="D:\\work\\demo"
          onSelectWorkspace={onSelectWorkspace}
          onOpenSearchHit={() => undefined}
        >
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    const button = screen.getByTestId('workspace-switch');
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveTextContent('…/work/demo');
    fireEvent.click(button);
    expect(onSelectWorkspace).toHaveBeenCalledTimes(1);
    unmount();

    render(
      <MantineProvider>
        <Shell link="online" cwd="D:\\work\\demo" onOpenSearchHit={() => undefined}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    expect(screen.queryByTestId('workspace-switch')).toBeNull();
    expect(screen.getByTestId('workspace-path')).toHaveTextContent('…/work/demo');
  });

  it('新会话按钮回调到装配层', () => {
    const onNew = vi.fn();
    render(
      <MantineProvider>
        <Shell link="online" onNewSession={onNew}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    fireEvent.click(screen.getByTestId('new-session'));
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it('导出按钮回调到装配层', () => {
    const onExport = vi.fn();
    render(
      <MantineProvider>
        <Shell link="online" onExport={onExport}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    fireEvent.click(screen.getByTestId('export-session'));
    expect(onExport).toHaveBeenCalledTimes(1);
  });

  it('侧栏不再有压测按钮（按用户要求在 AC8 后移除）', () => {
    render(
      <MantineProvider>
        <Shell link="online">
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    expect(screen.queryByTestId('seed-1000')).not.toBeInTheDocument();
  });

  it('点击旧会话把 currentId 切过去（App 再 activate + 回放）', () => {
    useSessionStore.setState({
      sessions: [
        { sessionId: '20260101-000000-m3t1', title: '第一条消息：苹果' },
        { sessionId: 's-new', title: '' },
      ] as never,
      currentId: 's-new',
    });
    renderShell();
    expect(screen.getByText('第一条消息：苹果')).toBeInTheDocument();
    expect(screen.getByText('新会话')).toBeInTheDocument();
    fireEvent.click(screen.getAllByTestId('session-item')[0]);
    expect(useSessionStore.getState().currentId).toBe('20260101-000000-m3t1');
  });

  it('状态文案三种取值', () => {
    expect(statusLabel('online')).toBe('已连接');
    expect(statusLabel('offline')).toBe('未连接');
  });

  it('观察模式：只读徽章出现，"＋ 新会话"与终端按钮不渲染', () => {
    render(
      <MantineProvider>
        <Shell link="online" readOnly onToggleTerminal={() => undefined} onNewSession={() => undefined}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    expect(screen.getByTestId('readonly-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('new-session')).not.toBeInTheDocument();
    expect(screen.queryByTestId('toggle-terminal')).not.toBeInTheDocument();
  });

  it('右键会话弹出菜单，点「在新窗口打开（只读）」才触发 onObserve(id)', async () => {
    const onObserve = vi.fn();
    useSessionStore.setState({ sessions: [{ sessionId: 's-a', title: '甲' }] as never, currentId: 's-a' });
    render(
      <MantineProvider>
        <Shell link="online" onObserve={onObserve}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    // 菜单项默认不渲染：右键前不应出现
    expect(screen.queryByText('在新窗口打开（只读）')).not.toBeInTheDocument();
    // 左键只切会话，不弹菜单（D1 反馈：只有右键才出现「在新窗口打开（只读）」）
    fireEvent.click(screen.getByTestId('session-item'));
    expect(screen.queryByText('在新窗口打开（只读）')).not.toBeInTheDocument();
    // 右键只弹菜单，不直接开窗
    fireEvent.contextMenu(screen.getByTestId('session-item'));
    expect(onObserve).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText('在新窗口打开（只读）'));
    expect(onObserve).toHaveBeenCalledWith('s-a');
  });

  it('观察窗里点会话不会切换目标（D3：不能随意切换）', () => {
    useSessionStore.setState({
      sessions: [
        { sessionId: 's-a', title: '甲' },
        { sessionId: 's-b', title: '乙' },
      ] as never,
      currentId: 's-a',
    });
    render(
      <MantineProvider>
        <Shell link="online" readOnly>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    fireEvent.click(screen.getAllByTestId('session-item')[1]!);
    expect(useSessionStore.getState().currentId).toBe('s-a');
  });
});

describe('Shell（设置入口与终端位置）', () => {
  it('侧栏底部为图标栏：搜索/回收站/设置，点击设置回调到装配层；旧快捷键提示不再堆在侧栏', () => {
    const onOpen = vi.fn();
    render(
      <MantineProvider>
        <Shell link="online" onOpenSettings={onOpen}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    expect(document.querySelector('.mew-sidebar-foot-row')).toBeNull();
    expect(screen.getByTestId('sidebar-foot')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-search')).toHaveAttribute('data-tip', '搜索会话');
    const recycle = screen.getByTestId('recycle-open');
    expect(recycle).toHaveAttribute('aria-label', '回收站');
    expect(recycle).toHaveAttribute('data-tip', '回收站');
    const button = screen.getByTestId('settings-open');
    expect(button).toHaveAttribute('aria-label', '设置');
    expect(button).toHaveAttribute('data-tip', '设置（Ctrl+,）');
    expect(screen.queryByText(/Shift\+Enter/)).toBeNull();
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('不传 onOpenSettings 时不渲染设置入口', () => {
    renderShell();
    expect(screen.queryByTestId('settings-open')).toBeNull();
  });

  it('终端面板排在输入区（footer）之后', () => {
    render(
      <MantineProvider>
        <Shell
          link="online"
          footer={<div data-testid="footer-probe">输入区</div>}
          terminal={<div data-testid="terminal-probe">终端</div>}
        >
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    const footer = screen.getByTestId('footer-probe');
    const terminal = screen.getByTestId('terminal-probe');
    // footer 在终端之前（DOCUMENT_POSITION_FOLLOWING 表示 terminal 跟在 footer 后）
    expect(footer.compareDocumentPosition(terminal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('Shell（搜索入口）', () => {
  it('点击侧栏搜索按钮把焦点移到 .mew-search 输入框，并全选已有内容便于覆盖', () => {
    renderShell('online', { foot: true });
    const input = document.querySelector<HTMLInputElement>('.mew-search input')!;
    expect(input).not.toHaveFocus();

    input.value = '旧关键词';
    fireEvent.click(screen.getByTestId('sidebar-search'));
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('旧关键词'.length);
  });

  it('窄屏（<=900）下点击搜索按钮先打开侧栏抽屉再聚焦搜索框', async () => {
    setViewportWidth(800);
    renderShell('online', { foot: true });
    const input = document.querySelector<HTMLInputElement>('.mew-search input')!;
    fireEvent.click(screen.getByTestId('sidebar-search'));
    await waitFor(() => expect(input).toHaveFocus());
  });

  it('Ctrl+K / ⌘K 不再由 Shell 接管：不拦截默认行为、不抢搜索框焦点（由全局命令面板处理）', () => {
    renderShell();
    const input = document.querySelector<HTMLInputElement>('.mew-search input')!;
    input.blur();

    const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ctrlK);
    expect(ctrlK.defaultPrevented).toBe(false);
    expect(input).not.toHaveFocus();

    const cmdK = new KeyboardEvent('keydown', { key: 'K', metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(cmdK);
    expect(cmdK.defaultPrevented).toBe(false);
    expect(input).not.toHaveFocus();
  });

  it('未挂载 SearchPanel 时搜索按钮不产生副作用，Ctrl+K 仍交给全局命令面板', () => {
    renderShell('online', { search: false, foot: true });
    expect(document.querySelector('.mew-search input')).toBeNull();
    fireEvent.click(screen.getByTestId('sidebar-search'));
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('Shell（右面板显隐与持久化）', () => {
  const aside = <div data-testid="aside-content">面板内容</div>;

  function renderWithAside(extra?: { readOnly?: boolean }) {
    return render(
      <MantineProvider>
        <Shell link="online" aside={aside} {...extra}>
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
  }

  it('新装（无 localStorage 记录）默认收起右面板，宽屏与窄屏都不自动展开', () => {
    setViewportWidth(1280);
    const wide = renderWithAside();
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    expect(screen.queryByTestId('aside-content')).not.toBeInTheDocument();
    expect(screen.getByTestId('toggle-panel')).toHaveAttribute('aria-pressed', 'false');
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBeNull();
    wide.unmount();

    setViewportWidth(1024);
    renderWithAside();
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    expect(screen.getByTestId('toggle-panel')).toHaveAttribute('aria-pressed', 'false');
  });

  it('顶栏按钮切换右面板并写入 localStorage，重新挂载后保持选择', () => {
    setViewportWidth(1280);
    const first = renderWithAside();
    // 新装默认收起：第一次点击是展开，写 '1'
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    expect(screen.getByTestId('right-aside')).toBeInTheDocument();
    expect(screen.getByTestId('aside-content')).toBeInTheDocument();
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBe('1');
    first.unmount();

    const second = renderWithAside();
    expect(screen.getByTestId('right-aside')).toBeInTheDocument();
    expect(screen.getByTestId('toggle-panel')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('toggle-panel'));
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBe('0');
    second.unmount();

    renderWithAside();
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
  });

  it('用户显式收起后，即使宽屏重挂载也保持收起（localStorage 优先于默认折叠）', () => {
    setViewportWidth(1440);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, '0');
    renderWithAside();
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
  });

  it('用户显式展开后，即使窄屏重挂载也保持展开（存储的偏好优先）', () => {
    setViewportWidth(900);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, '1');
    renderWithAside();
    expect(screen.getByTestId('right-aside')).toBeInTheDocument();
    expect(screen.getByTestId('aside-content')).toBeInTheDocument();
  });

  it('右面板头部的收起按钮通过 Shell 注入的上下文关闭面板', () => {
    setViewportWidth(1280);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, '1');
    render(
      <MantineProvider>
        <Shell
          link="online"
          aside={
            <RightPanel
              blocks={[]}
              todos={[]}
              sessionId="s-1"
              contextUsage={null}
              usage={null}
              usageTotals={{ input: 0, output: 0 }}
              usageTurns={[]}
            />
          }
        >
          <div>时间线</div>
        </Shell>
      </MantineProvider>,
    );
    expect(screen.getByTestId('right-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('panel-close'));
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBe('0');
  });

  it('没有 aside 时不渲染右栏，切换按钮仍可用且不影响主区域', () => {
    setViewportWidth(1280);
    window.localStorage.setItem(RIGHT_PANEL_OPEN_KEY, '1');
    renderShell();
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    expect(window.localStorage.getItem(RIGHT_PANEL_OPEN_KEY)).toBe('0');
  });

  it('观察只读模式下仍可切换右面板', () => {
    setViewportWidth(1280);
    renderWithAside({ readOnly: true });
    expect(screen.getByTestId('readonly-badge')).toBeInTheDocument();
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    expect(screen.getByTestId('right-aside')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('toggle-panel'));
    expect(screen.queryByTestId('right-aside')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// M6-B：会话管理（置顶 / 归档 / 重命名 / 删除）
// ---------------------------------------------------------------------------

const NOW = Date.now();

function makeSession(overrides: Partial<SessionInfo> & { sessionId: string }): SessionInfo {
  return { title: '会话', messageCount: 1, updatedAt: NOW, ...overrides };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * 渲染带管理回调的 Shell。会话列表不传时给一个「原始标题」会话；菜单/弹层通过
 * Portal 渲染在 body 下，因此断言用 screen，而不是 within(row)。
 */
function renderManaged(
  options: Partial<ComponentProps<typeof Shell>> & {
    sessions?: SessionInfo[];
    currentId?: string | null;
  } = {},
) {
  const {
    sessions = [makeSession({ sessionId: 's-1', title: '原始标题' })],
    currentId = null,
    ...rest
  } = options;
  useSessionStore.setState({ token: '', sessions, currentId, healthy: false });
  return render(
    <MantineProvider>
      <Shell link="online" {...rest}>
        <div>时间线</div>
      </Shell>
    </MantineProvider>,
  );
}

function sessionRow(sessionId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(
    `[data-testid="session-row"][data-session-id="${sessionId}"]`,
  );
  if (!row) throw new Error(`未找到会话行: ${sessionId}`);
  return row;
}

async function openMenuFor(sessionId: string, firstItemTestId: string) {
  fireEvent.click(within(sessionRow(sessionId)).getByTestId('session-menu'));
  return screen.findByTestId(firstItemTestId);
}

describe('Shell 会话操作菜单', () => {
  it('没有任何管理回调时不渲染「…」按钮，也不弹出菜单', () => {
    renderManaged();
    expect(screen.getByTestId('session-item')).toBeInTheDocument();
    expect(screen.queryByTestId('session-menu')).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByTestId('session-item'));
    expect(screen.queryByTestId('session-menu-rename')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-observe')).not.toBeInTheDocument();
  });

  it('「…」按钮可键盘聚焦，菜单按回调是否存在显示条目', async () => {
    const onRenameSession = vi.fn();
    const onObserve = vi.fn();
    renderManaged({ onRenameSession, onObserve });

    const trigger = screen.getByTestId('session-menu');
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger).toHaveAttribute('aria-label', '会话操作');
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    trigger.focus();
    expect(trigger).toHaveFocus();

    const renameItem = await openMenuFor('s-1', 'session-menu-rename');
    expect(renameItem).toHaveTextContent('重命名');
    expect(screen.getByTestId('session-menu-observe')).toHaveTextContent('在新窗口打开（只读）');
    expect(screen.queryByTestId('session-menu-pin')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-archive')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-delete')).not.toBeInTheDocument();
  });

  it('右键会话仍可打开完整菜单', async () => {
    const onRenameSession = vi.fn();
    const onTogglePin = vi.fn();
    const onToggleArchive = vi.fn();
    const onDeleteSession = vi.fn();
    renderManaged({ onRenameSession, onTogglePin, onToggleArchive, onDeleteSession });

    fireEvent.contextMenu(screen.getByTestId('session-item'));
    expect(await screen.findByTestId('session-menu-rename')).toBeInTheDocument();
    expect(screen.getByTestId('session-menu-pin')).toHaveTextContent('置顶');
    expect(screen.getByTestId('session-menu-archive')).toHaveTextContent('归档');
    expect(screen.getByTestId('session-menu-delete')).toHaveTextContent('删除会话');
    expect(screen.getByTestId('session-menu-delete').className).toContain('mew-menu-item-danger');
    // 未点菜单项，不应触发任何管理回调
    expect(onRenameSession).not.toHaveBeenCalled();
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(onToggleArchive).not.toHaveBeenCalled();
    expect(onDeleteSession).not.toHaveBeenCalled();
  });
});

describe('Shell 重命名会话', () => {
  async function startRename(onRenameSession: (...args: unknown[]) => unknown) {
    renderManaged({ onRenameSession: onRenameSession as never });
    const renameItem = await openMenuFor('s-1', 'session-menu-rename');
    fireEvent.click(renameItem);
    return screen.findByTestId('session-rename-input');
  }

  it('Enter 提交 trim 后的标题，成功后关闭输入', async () => {
    const onRenameSession = vi.fn();
    const input = await startRename(onRenameSession);
    expect(input).toHaveValue('原始标题');
    // 编辑中该行不再渲染主按钮 / 菜单触发按钮
    expect(screen.queryByTestId('session-item')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '  新标题  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(onRenameSession).toHaveBeenCalledWith('s-1', '新标题'));
    await waitFor(() =>
      expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('session-item')).toBeInTheDocument();
  });

  it('Esc 取消且不调用回调', async () => {
    const onRenameSession = vi.fn();
    const input = await startRename(onRenameSession);
    fireEvent.change(input, { target: { value: '不会提交' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument();
    expect(onRenameSession).not.toHaveBeenCalled();
  });

  it('blur：值未变化只关闭，值变化才提交', async () => {
    const onRenameSession = vi.fn();
    let input = await startRename(onRenameSession);
    fireEvent.blur(input);
    expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument();
    expect(onRenameSession).not.toHaveBeenCalled();

    const renameItem = await openMenuFor('s-1', 'session-menu-rename');
    fireEvent.click(renameItem);
    input = await screen.findByTestId('session-rename-input');
    fireEvent.change(input, { target: { value: '失焦提交' } });
    fireEvent.blur(input);

    await waitFor(() => expect(onRenameSession).toHaveBeenCalledWith('s-1', '失焦提交'));
    await waitFor(() =>
      expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument(),
    );
  });

  it('提交空串（trim 后为空）会调用 onRenameSession 清除重命名覆盖', async () => {
    const onRenameSession = vi.fn();
    const input = await startRename(onRenameSession);
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(onRenameSession).toHaveBeenCalledWith('s-1', ''));
    await waitFor(() =>
      expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument(),
    );
  });

  it('提交中禁用输入，且 Esc / blur 不会取消', async () => {
    const pending = deferred();
    const onRenameSession = vi.fn(() => pending.promise);
    renderManaged({ onRenameSession });
    fireEvent.click(await openMenuFor('s-1', 'session-menu-rename'));
    const input = await screen.findByTestId('session-rename-input');
    fireEvent.change(input, { target: { value: '提交中' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(onRenameSession).toHaveBeenCalledWith('s-1', '提交中'));
    expect(input).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(screen.getByTestId('session-rename-input')).toBeInTheDocument();

    pending.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument(),
    );
  });

  it('提交失败时保留输入并显示行内错误，可重试成功', async () => {
    const onRenameSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(undefined);
    const input = await startRename(onRenameSession);
    fireEvent.change(input, { target: { value: '重试标题' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('重命名失败');
    const retryInput = screen.getByTestId('session-rename-input');
    expect(retryInput).toHaveValue('重试标题');
    expect(retryInput).not.toBeDisabled();
    expect(retryInput).toHaveAttribute('aria-invalid', 'true');

    fireEvent.keyDown(retryInput, { key: 'Enter' });
    await waitFor(() => expect(onRenameSession).toHaveBeenCalledTimes(2));
    expect(onRenameSession).toHaveBeenLastCalledWith('s-1', '重试标题');
    await waitFor(() =>
      expect(screen.queryByTestId('session-rename-input')).not.toBeInTheDocument(),
    );
  });

  it('点击重命名输入框不会触发会话切换', async () => {
    const onRenameSession = vi.fn();
    renderManaged({
      sessions: [
        makeSession({ sessionId: 's-1', title: '会话一' }),
        makeSession({ sessionId: 's-2', title: '会话二' }),
      ],
      currentId: 's-1',
      onRenameSession,
    });
    fireEvent.click(await openMenuFor('s-2', 'session-menu-rename'));
    const input = await screen.findByTestId('session-rename-input');
    fireEvent.click(input);
    expect(useSessionStore.getState().currentId).toBe('s-1');
    expect(screen.getByTestId('session-rename-input')).toBeInTheDocument();
  });
});

describe('Shell 删除会话确认', () => {
  async function openDeleteDialog(onDeleteSession: (...args: unknown[]) => unknown) {
    renderManaged({ onDeleteSession: onDeleteSession as never });
    const deleteItem = await openMenuFor('s-1', 'session-menu-delete');
    fireEvent.click(deleteItem);
    return screen.findByTestId('delete-dialog');
  }

  it('点击删除先弹确认：文案明确，取消关闭且不调用回调', async () => {
    const onDeleteSession = vi.fn();
    const dialog = await openDeleteDialog(onDeleteSession);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent('删除会话');
    expect(dialog).toHaveTextContent('原始标题');
    expect(dialog).toHaveTextContent('此操作不可恢复');
    expect(screen.getByTestId('cancel-delete')).toHaveTextContent('取消');
    expect(screen.getByTestId('confirm-delete')).toHaveTextContent('删除');

    fireEvent.click(screen.getByTestId('cancel-delete'));
    await waitFor(() =>
      expect(screen.queryByTestId('delete-dialog')).not.toBeInTheDocument(),
    );
    expect(onDeleteSession).not.toHaveBeenCalled();
  });

  it('Esc 关闭确认弹层且不调用回调', async () => {
    const onDeleteSession = vi.fn();
    await openDeleteDialog(onDeleteSession);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('delete-dialog')).not.toBeInTheDocument(),
    );
    expect(onDeleteSession).not.toHaveBeenCalled();
  });

  it('确认后调用 onDeleteSession，提交中禁用按钮，成功后关闭', async () => {
    const pending = deferred();
    const onDeleteSession = vi.fn(() => pending.promise);
    await openDeleteDialog(onDeleteSession);
    fireEvent.click(screen.getByTestId('confirm-delete'));

    await waitFor(() => expect(onDeleteSession).toHaveBeenCalledWith('s-1'));
    expect(screen.getByTestId('confirm-delete')).toBeDisabled();
    expect(screen.getByTestId('confirm-delete')).toHaveTextContent('删除中…');
    expect(screen.getByTestId('cancel-delete')).toBeDisabled();
    // 提交中 Esc 不关闭，避免失败后错误无处展示
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByTestId('delete-dialog')).toBeInTheDocument();

    pending.resolve();
    await waitFor(() =>
      expect(screen.queryByTestId('delete-dialog')).not.toBeInTheDocument(),
    );
    expect(onDeleteSession).toHaveBeenCalledTimes(1);
  });

  it('删除失败时在弹层内显示错误并保留，可重试成功', async () => {
    const onDeleteSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(undefined);
    await openDeleteDialog(onDeleteSession);
    fireEvent.click(screen.getByTestId('confirm-delete'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('删除失败，请重试');
    expect(screen.getByTestId('delete-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-delete')).not.toBeDisabled();

    fireEvent.click(screen.getByTestId('confirm-delete'));
    await waitFor(() =>
      expect(screen.queryByTestId('delete-dialog')).not.toBeInTheDocument(),
    );
    expect(onDeleteSession).toHaveBeenCalledTimes(2);
  });
});

describe('Shell 置顶与归档', () => {
  it('点击「置顶」传入 pinned=true', async () => {
    const onTogglePin = vi.fn();
    renderManaged({ onTogglePin });
    const pinItem = await openMenuFor('s-1', 'session-menu-pin');
    expect(pinItem).toHaveTextContent('置顶');
    fireEvent.click(pinItem);
    await waitFor(() => expect(onTogglePin).toHaveBeenCalledWith('s-1', true));
  });

  it('已置顶会话显示「取消置顶」并传入 pinned=false，且归入置顶组', async () => {
    const onTogglePin = vi.fn();
    renderManaged({
      sessions: [
        makeSession({ sessionId: 's-1', title: '置顶会话', pinned: true }),
        makeSession({ sessionId: 's-2', title: '普通会话' }),
      ],
      onTogglePin,
    });
    expect(document.querySelector('[data-group="pinned"]')).toHaveTextContent('置顶');
    expect(document.querySelector('[data-group="pinned"]')).toHaveTextContent('置顶会话');
    const names = screen.getAllByTestId('session-item').map((el) => el.textContent ?? '');
    expect(names[0]).toContain('置顶会话');

    const pinItem = await openMenuFor('s-1', 'session-menu-pin');
    expect(pinItem).toHaveTextContent('取消置顶');
    fireEvent.click(pinItem);
    await waitFor(() => expect(onTogglePin).toHaveBeenCalledWith('s-1', false));
  });

  it('点击「归档」传入 archived=true', async () => {
    const onToggleArchive = vi.fn();
    renderManaged({ onToggleArchive });
    const archiveItem = await openMenuFor('s-1', 'session-menu-archive');
    expect(archiveItem).toHaveTextContent('归档');
    fireEvent.click(archiveItem);
    await waitFor(() => expect(onToggleArchive).toHaveBeenCalledWith('s-1', true));
  });

  it('归档对话不混入普通分组；点底部回收站可查看，并取消归档、置顶、重命名、删除', async () => {
    const onToggleArchive = vi.fn();
    const onTogglePin = vi.fn();
    const onRenameSession = vi.fn();
    const onDeleteSession = vi.fn();
    renderManaged({
      sessions: [
        makeSession({ sessionId: 's-1', title: '普通会话' }),
        makeSession({ sessionId: 's-arch', title: '归档会话', archived: true }),
      ],
      onToggleArchive,
      onTogglePin,
      onRenameSession,
      onDeleteSession,
    });

    // 归档项不出现在普通会话列表里，只在底部回收站计数中出现
    expect(screen.queryByText('归档会话')).not.toBeInTheDocument();
    expect(screen.getAllByTestId('session-item')).toHaveLength(1);
    expect(screen.queryByTestId('archived-toggle')).toBeNull();
    const recycle = screen.getByTestId('recycle-open');
    expect(recycle).toHaveAttribute('aria-label', '回收站（1 个已归档会话）');

    fireEvent.click(recycle);
    expect(await screen.findByTestId('recycle-view')).toBeInTheDocument();
    expect(await screen.findByText('归档会话')).toBeInTheDocument();
    expect(screen.getAllByTestId('session-item')).toHaveLength(1);
    expect(screen.getByTestId('recycle-list')).toHaveTextContent('归档的对话');

    const unarchive = await openMenuFor('s-arch', 'session-menu-archive');
    // 回收站里的归档项仍提供完整管理动作
    expect(screen.getByTestId('session-menu-rename')).toBeInTheDocument();
    expect(screen.getByTestId('session-menu-pin')).toHaveTextContent('置顶');
    expect(screen.getByTestId('session-menu-delete')).toHaveTextContent('删除会话');
    expect(unarchive).toHaveTextContent('取消归档');
    fireEvent.click(unarchive);
    await waitFor(() => expect(onToggleArchive).toHaveBeenCalledWith('s-arch', false));

    // 返回普通列表后归档项仍不在其中
    fireEvent.click(screen.getByTestId('recycle-back'));
    await waitFor(() => expect(screen.queryByTestId('recycle-view')).toBeNull());
    expect(screen.queryByText('归档会话')).not.toBeInTheDocument();
  });

  it('在回收站视图里点新建会话：退出回收站并回调新建，避免新建后仍停在归档列表看不到新会话', async () => {
    const onNewSession = vi.fn();
    renderManaged({
      sessions: [
        makeSession({ sessionId: 's-1', title: '普通会话' }),
        makeSession({ sessionId: 's-arch', title: '归档会话', archived: true }),
      ],
      onNewSession,
    });
    fireEvent.click(screen.getByTestId('recycle-open'));
    expect(await screen.findByTestId('recycle-view')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('new-session'));
    expect(onNewSession).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('recycle-view')).toBeNull());
    expect(screen.getByText('普通会话')).toBeInTheDocument();
  });
});

describe('Shell 只读观察窗（会话管理入口隐藏）', () => {
  it('隐藏「…」按钮与全部管理回调，左键不触发观察与切换', () => {
    const onObserve = vi.fn();
    const onRenameSession = vi.fn();
    const onTogglePin = vi.fn();
    const onToggleArchive = vi.fn();
    const onDeleteSession = vi.fn();
    renderManaged({
      sessions: [makeSession({ sessionId: 's-1', title: '只读会话' })],
      currentId: 's-1',
      readOnly: true,
      onObserve,
      onRenameSession,
      onTogglePin,
      onToggleArchive,
      onDeleteSession,
    });

    expect(screen.getByTestId('readonly-badge')).toBeInTheDocument();
    expect(screen.getByTestId('session-item')).toHaveAttribute('data-readonly', 'true');
    expect(screen.queryByTestId('session-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('session-item'));
    expect(onObserve).not.toHaveBeenCalled();
    expect(onRenameSession).not.toHaveBeenCalled();
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(onToggleArchive).not.toHaveBeenCalled();
    expect(onDeleteSession).not.toHaveBeenCalled();
  });

  it('右键只保留「在新窗口打开（只读）」，不出现管理项', async () => {
    const onObserve = vi.fn();
    const onRenameSession = vi.fn();
    const onTogglePin = vi.fn();
    const onToggleArchive = vi.fn();
    const onDeleteSession = vi.fn();
    renderManaged({
      sessions: [makeSession({ sessionId: 's-1', title: '只读会话' })],
      readOnly: true,
      onObserve,
      onRenameSession,
      onTogglePin,
      onToggleArchive,
      onDeleteSession,
    });

    fireEvent.contextMenu(screen.getByTestId('session-item'));
    const observe = await screen.findByTestId('session-menu-observe');
    expect(observe).toHaveTextContent('在新窗口打开（只读）');
    expect(screen.queryByTestId('session-menu-rename')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-pin')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-archive')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-delete')).not.toBeInTheDocument();

    fireEvent.click(observe);
    await waitFor(() => expect(onObserve).toHaveBeenCalledWith('s-1'));
    expect(onRenameSession).not.toHaveBeenCalled();
    expect(onTogglePin).not.toHaveBeenCalled();
    expect(onToggleArchive).not.toHaveBeenCalled();
    expect(onDeleteSession).not.toHaveBeenCalled();
  });

  it('只读下仍可打开回收站查看归档会话，但归档项没有任何管理入口', async () => {
    const onObserve = vi.fn();
    renderManaged({
      sessions: [
        makeSession({ sessionId: 's-1', title: '普通会话' }),
        makeSession({ sessionId: 's-arch', title: '归档会话', archived: true }),
      ],
      readOnly: true,
      onObserve,
      onOpenSettings: vi.fn(),
    });

    expect(screen.queryByTestId('session-menu')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('recycle-open'));
    expect(await screen.findByTestId('recycle-view')).toBeInTheDocument();
    expect(await screen.findByText('归档会话')).toBeInTheDocument();

    fireEvent.contextMenu(within(sessionRow('s-arch')).getByTestId('session-item'));
    const observe = await screen.findByTestId('session-menu-observe');
    expect(screen.queryByTestId('session-menu-rename')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-menu-delete')).not.toBeInTheDocument();
    fireEvent.click(observe);
    await waitFor(() => expect(onObserve).toHaveBeenCalledWith('s-arch'));
  });
});

describe('Shell 分叉会话徽标', () => {
  it('分叉会话显示「分叉」徽标与来源提示，普通会话不显示', () => {
    renderManaged({
      sessions: [
        makeSession({
          sessionId: 's-fork',
          title: '分叉会话',
          fork: {
            sourceSessionId: 's-1',
            sourceTitle: '原会话',
            forkRecord: 2,
            forkedAt: NOW,
          },
        }),
        makeSession({ sessionId: 's-1', title: '原会话' }),
      ],
    });
    const badge = within(sessionRow('s-fork')).getByTestId('session-fork-badge');
    expect(badge).toHaveTextContent('分叉');
    expect(badge).toHaveAttribute('title', '分叉自「原会话」');
    expect(within(sessionRow('s-1')).queryByTestId('session-fork-badge')).toBeNull();
  });

  it('来源标题缺失时兜底为「另一会话」', () => {
    renderManaged({
      sessions: [
        makeSession({
          sessionId: 's-fork',
          title: '分叉会话',
          fork: { sourceSessionId: 's-1', sourceTitle: '', forkRecord: 0, forkedAt: NOW },
        }),
      ],
    });
    expect(within(sessionRow('s-fork')).getByTestId('session-fork-badge')).toHaveAttribute(
      'title',
      '分叉自「另一会话」',
    );
  });
});
