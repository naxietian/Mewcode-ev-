import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SettingsDialog, SHORTCUTS, type SettingsDialogProps } from './SettingsDialog';
import { FAVORITE_MODELS_KEY } from './ModelPicker';
import { PREFS_STORAGE_KEY, getPrefs } from '../lib/prefs';
import type {
  DesktopBridge,
  DesktopConfigInfo,
  DesktopProvider,
  FetchModelsResult,
  ReloadConfigResult,
} from '../types/desktop';

// 高级设置面板（智能体 / MCP / Hooks / 沙箱 / 附件）由并行任务实现：本文件只验证
// SettingsDialog 的导航、条件渲染与 props 透传，用探针替换面板本体，避免与面板内控件耦合。
vi.mock('./AdvancedSettings', async () => {
  const { createElement } = await import('react');
  return {
    AdvancedSettingsPanel: (props: {
      section: string;
      subagentsEnabled: boolean;
      coordinatorMode: boolean;
      forkEnabled: boolean;
      platform?: string;
      bridge?: unknown;
      onSetAgentSettings?: (patch: {
        subagentsEnabled?: boolean;
        coordinatorMode?: boolean;
        forkEnabled?: boolean;
      }) => void | Promise<void>;
    }) =>
      createElement(
        'div',
        {
          'data-testid': 'advanced-probe',
          'data-section': props.section,
          'data-subagents': String(props.subagentsEnabled),
          'data-coordinator': String(props.coordinatorMode),
          'data-fork': String(props.forkEnabled),
          'data-platform': String(props.platform ?? ''),
          'data-has-bridge': String(Boolean(props.bridge)),
          'data-has-callback': String(typeof props.onSetAgentSettings === 'function'),
        },
        createElement(
          'button',
          {
            'data-testid': 'probe-subagents-off',
            onClick: () => void props.onSetAgentSettings?.({ subagentsEnabled: false }),
          },
          '关子智能体',
        ),
      ),
  };
});

// 插件 / 机器人面板由独立组件实现（内部各自 mock ../lib/api 并覆盖自身交互）；
// 设置弹窗测试只验证分区路由，用探针替换面板本体。
vi.mock('./PluginsSettings', async () => {
  const { createElement } = await import('react');
  return {
    PluginsSettings: () => createElement('div', { 'data-testid': 'plugins-probe' }, '插件面板'),
  };
});

vi.mock('./BotsSettings', async () => {
  const { createElement } = await import('react');
  return {
    BotsSettings: () => createElement('div', { 'data-testid': 'bots-probe' }, '机器人面板'),
  };
});

// 凭据（系统钥匙串）接口：默认“空钥匙串 + PUT/DELETE 成功”，个别测试覆盖返回值；
// isValidCredentialProviderId 等纯函数保留真实实现。
const credentialMocks = vi.hoisted(() => ({
  listCredentials: vi.fn(),
  putCredential: vi.fn(),
  deleteCredential: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    listCredentials: credentialMocks.listCredentials,
    putCredential: credentialMocks.putCredential,
    deleteCredential: credentialMocks.deleteCredential,
  };
});

/* -------------------------------------------------------------------------- */
/* 测试夹具                                                                     */
/* -------------------------------------------------------------------------- */

const baseProvider = (overrides: Partial<DesktopProvider> = {}): DesktopProvider => ({
  name: 'Reasonix',
  protocol: 'openai-compat',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o',
  models: ['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4'],
  thinking: true,
  contextWindow: 262144,
  ...overrides,
});

const backupProvider = (overrides: Partial<DesktopProvider> = {}): DesktopProvider => ({
  name: 'Backup',
  protocol: 'openai',
  baseUrl: 'https://backup.example.com/v1',
  apiKey: 'sk-backup',
  model: 'backup-model',
  models: ['backup-model'],
  contextWindow: 128000,
  ...overrides,
});

const baseInfo = (overrides: Partial<DesktopConfigInfo> = {}): DesktopConfigInfo => ({
  providers: [baseProvider()],
  home: 'C:\\Users\\dev\\.mewcode',
  logsDir: 'C:\\Users\\dev\\AppData\\Roaming\\mewcode\\logs',
  configPath: 'C:\\Users\\dev\\.mewcode\\config.yaml',
  userData: 'C:\\Users\\dev\\AppData\\Roaming\\mewcode',
  workspace: 'D:\\work\\mewcode-demo',
  version: '0.1.1',
  platform: 'win32',
  backendUrl: 'http://127.0.0.1:8765',
  ...overrides,
});

interface BridgeHarness {
  bridge: DesktopBridge;
  getConfig: Mock;
  saveConfig: Mock;
  fetchModels: Mock;
  viewLogs: Mock;
  copyLogsPath: Mock;
}

function makeBridge(
  options: {
    info?: DesktopConfigInfo;
    overrides?: Partial<DesktopBridge>;
  } = {},
): BridgeHarness {
  const info = options.info ?? baseInfo();
  const getConfig = vi.fn().mockResolvedValue(info);
  const saveConfig = vi.fn().mockResolvedValue({ ok: true });
  const fetchModels = vi.fn().mockResolvedValue({ ok: true, models: [] as string[] });
  const viewLogs = vi.fn().mockResolvedValue(undefined);
  const copyLogsPath = vi.fn().mockResolvedValue({ ok: true, path: info.logsDir });
  const bridge = {
    getConfig,
    saveConfig,
    fetchModels,
    viewLogs,
    copyLogsPath,
    ...options.overrides,
  } as unknown as DesktopBridge;
  return { bridge, getConfig, saveConfig, fetchModels, viewLogs, copyLogsPath };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 模拟 Electron preload 注入的 window.mewcodeDesktop（只挂本次测试需要的字段）。 */
function setDesktopBridge(patch: Partial<DesktopBridge>): void {
  Object.defineProperty(window, 'mewcodeDesktop', {
    value: patch,
    configurable: true,
    writable: true,
  });
}

const clipboardWrite = vi.fn();

function renderDialog(props: Partial<SettingsDialogProps> = {}) {
  const onClose = vi.fn();
  const onToggleTheme = vi.fn();
  const utils = render(
    <SettingsDialog
      theme="dark"
      onClose={onClose}
      onToggleTheme={onToggleTheme}
      {...props}
    />,
  );
  return { onClose, onToggleTheme, ...utils };
}

async function waitForEditor() {
  await waitFor(() => expect(screen.getByTestId('settings-model-editor')).toBeInTheDocument());
}

function optionModels(): string[] {
  return screen
    .getAllByTestId('settings-model-option')
    .map((node) => node.getAttribute('data-model') ?? '');
}

function findOption(model: string): HTMLElement {
  const node = screen
    .getAllByTestId('settings-model-option')
    .find((item) => item.getAttribute('data-model') === model);
  if (!node) throw new Error(`未找到模型选项：${model}`);
  return node;
}

function openPicker(): HTMLElement {
  const trigger = screen.getByTestId('settings-model-picker-trigger');
  fireEvent.click(trigger);
  return screen.getByTestId('settings-model-picker');
}

function modelRows(): HTMLElement[] {
  return screen.getAllByTestId('settings-model-row');
}

function findRow(model: string): HTMLElement {
  const node = modelRows().find((item) => item.getAttribute('data-model') === model);
  if (!node) throw new Error(`未找到模型行：${model}`);
  return node;
}

function toggleRow(model: string): void {
  fireEvent.click(within(findRow(model)).getByTestId('settings-model-check'));
}

function pickerModelNames(): string[] {
  return within(screen.getByTestId('settings-model-picker'))
    .getAllByTestId('settings-model-option')
    .map((node) => node.getAttribute('data-model') ?? '');
}

function providerItems(): HTMLElement[] {
  return screen.getAllByTestId('settings-provider-item');
}

function favoriteModels(): string[] {
  return JSON.parse(window.localStorage.getItem(FAVORITE_MODELS_KEY) ?? '[]') as string[];
}

function expectNoRestartText() {
  expect(screen.queryByText(/正在重启后端…/)).toBeNull();
  expect(screen.queryByText('正在重启后端…')).toBeNull();
}

beforeEach(() => {
  window.localStorage.clear();
  credentialMocks.listCredentials.mockReset();
  credentialMocks.listCredentials.mockResolvedValue({
    ok: true,
    backend: 'dpapi',
    available: true,
    stored: [],
  });
  credentialMocks.putCredential.mockReset();
  credentialMocks.putCredential.mockImplementation(async (providerId: string) => ({
    ok: true,
    provider: providerId,
    backend: 'dpapi',
    available: true,
    stored: [providerId],
  }));
  credentialMocks.deleteCredential.mockReset();
  credentialMocks.deleteCredential.mockResolvedValue({
    ok: true,
    provider: 'Reasonix',
    deleted: true,
    backend: 'dpapi',
    available: true,
    stored: [],
  });
  clipboardWrite.mockReset();
  clipboardWrite.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: clipboardWrite },
    configurable: true,
  });
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(window, 'mewcodeDesktop');
});

/* -------------------------------------------------------------------------- */
/* 导航与通用                                                                   */
/* -------------------------------------------------------------------------- */

describe('SettingsDialog 导航与通用', () => {
  it('默认打开「通用」，展示五个分组与二十个入口，并保留标题副标题', () => {
    renderDialog();

    const dialog = screen.getByTestId('settings-dialog');
    expect(within(dialog).getByText('设置')).toBeInTheDocument();
    expect(within(dialog).getByText('模型服务、用量、日志与外观')).toBeInTheDocument();

    const nav = screen.getByRole('complementary', { name: '设置导航' });
    expect(
      Array.from(nav.querySelectorAll('.mew-settings-nav-label')).map((node) => node.textContent),
    ).toEqual(['偏好设置', '模型', '高级', '诊断', '应用']);
    expect(within(nav).getAllByRole('button')).toHaveLength(20);

    for (const id of [
      'general',
      'appearance',
      'model-prefs',
      'model',
      'usage',
      'logs',
      'diagnostics',
      'performance',
      'shortcuts',
      'storage',
      'about',
      'agents',
      'mcp',
      'hooks',
      'sandbox',
      'attachments',
      'proxy',
      'backup',
      'plugins',
      'bots',
    ]) {
      expect(screen.getByTestId(`settings-nav-${id}`)).toBeInTheDocument();
    }

    expect(screen.getByTestId('settings-panel-general')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-panel-appearance')).toBeNull();
    expect(screen.getByTestId('settings-language')).toHaveTextContent('简体中文');
    expect(screen.getByTestId('settings-input-hint')).toHaveTextContent('Enter');
    expect(screen.getByTestId('settings-input-hint')).toHaveTextContent('Shift+Enter');
    expect(screen.getByTestId('settings-nav-general')).toHaveAttribute('aria-current', 'page');
  });

  it('initialSection 可定位到指定分组', () => {
    renderDialog({ initialSection: 'usage' });
    expect(screen.getByTestId('settings-panel-usage')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-panel-general')).toBeNull();
    expect(screen.getByTestId('settings-nav-usage')).toHaveAttribute('aria-current', 'page');
  });

  it('工具结果自动折叠开关默认开启，切换后写入 prefs 并同步 localStorage', () => {
    renderDialog();
    const toggle = screen.getByTestId('settings-pref-tool-collapse');
    expect(toggle).toHaveAttribute('role', 'switch');
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: false,
      fontScale: 'md',
      composerHeight: 104,
      sidebarWidth: 272,
      language: 'zh',
    });

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: true,
      fontScale: 'md',
      composerHeight: 104,
      sidebarWidth: 272,
      language: 'zh',
    });
  });

  it('浏览器版通用显示工作区占位；桌面版显示真实工作区', async () => {
    const first = renderDialog();
    expect(screen.getByTestId('settings-workspace')).toHaveTextContent('未选择（桌面端可查看）');
    first.unmount();

    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge });
    await waitFor(() =>
      expect(screen.getByTestId('settings-workspace')).toHaveTextContent('D:\\work\\mewcode-demo'),
    );
    expect(screen.getByTestId('settings-workspace')).toHaveAttribute('title', 'D:\\work\\mewcode-demo');
  });

  it('Esc、遮罩、关闭按钮与「完成」都会触发 onClose', () => {
    const { onClose } = renderDialog();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('settings-close'));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.mouseDown(screen.getByTestId('settings-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByTestId('settings-done'));
    expect(onClose).toHaveBeenCalledTimes(4);
  });
});

/* -------------------------------------------------------------------------- */
/* 外观 / 快捷键 / 关于                                                         */
/* -------------------------------------------------------------------------- */

describe('外观、快捷键与关于', () => {
  it('外观页沿用主题切换，点击触发 onToggleTheme', () => {
    const { onToggleTheme } = renderDialog({ theme: 'dark' });
    fireEvent.click(screen.getByTestId('settings-nav-appearance'));
    expect(screen.getByTestId('settings-panel-appearance')).toBeInTheDocument();
    expect(screen.getByText('当前为暗色主题，可在顶栏或此处切换')).toBeInTheDocument();

    const toggle = screen.getByTestId('settings-theme-toggle');
    expect(toggle).toHaveTextContent('切换到亮色');
    fireEvent.click(toggle);
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
  });

  it('未提供 onToggleTheme 时主题按钮禁用并说明由启动参数固定', () => {
    renderDialog({ theme: 'light', onToggleTheme: undefined });
    fireEvent.click(screen.getByTestId('settings-nav-appearance'));
    const toggle = screen.getByTestId('settings-theme-toggle');
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveTextContent('切换到暗色');
    expect(screen.getByText('当前为亮色主题（由启动参数固定）')).toBeInTheDocument();
  });

  it('界面字号提供四档，默认选中「标准」，文案说明仅保存本机', () => {
    renderDialog();
    fireEvent.click(screen.getByTestId('settings-nav-appearance'));

    const group = screen.getByTestId('settings-font-scale');
    expect(group).toHaveAttribute('role', 'group');
    expect(group).toHaveAttribute('aria-label', '界面字号');
    expect(within(group).getAllByRole('button')).toHaveLength(4);

    for (const [id, label, hint] of [
      ['sm', '小', '90%'],
      ['md', '标准', '100%'],
      ['lg', '大', '110%'],
      ['xl', '特大', '125%'],
    ] as const) {
      const btn = screen.getByTestId(`settings-font-scale-${id}`);
      expect(btn).toHaveTextContent(label);
      expect(btn).toHaveTextContent(hint);
      expect(btn).toHaveAttribute('aria-pressed', id === 'md' ? 'true' : 'false');
      expect(btn.classList.contains('is-active')).toBe(id === 'md');
    }

    const desc = screen.getByTestId('settings-font-scale-desc');
    expect(desc).toHaveTextContent('mewcode.prefs');
    expect(desc).toHaveTextContent('config.yaml');
    expect(desc).toHaveTextContent('仅影响当前设备');
  });

  it('选择「大」会写入 mewcode.prefs 并更新选中态，不影响主题', () => {
    const { onToggleTheme } = renderDialog();
    fireEvent.click(screen.getByTestId('settings-nav-appearance'));
    fireEvent.click(screen.getByTestId('settings-font-scale-lg'));

    expect(screen.getByTestId('settings-font-scale-lg')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('settings-font-scale-lg')).toHaveClass('is-active');
    expect(screen.getByTestId('settings-font-scale-md')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('settings-font-scale-md')).not.toHaveClass('is-active');
    expect(onToggleTheme).not.toHaveBeenCalled();
    expect(getPrefs().fontScale).toBe('lg');
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: true,
      fontScale: 'lg',
      composerHeight: 104,
      sidebarWidth: 272,
      language: 'zh',
    });
  });

  it('重新打开设置时从 localStorage 恢复已保存的字号档位', () => {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ toolResultsCollapsed: true, fontScale: 'xl' }),
    );
    renderDialog({ initialSection: 'appearance' });

    expect(screen.getByTestId('settings-font-scale-xl')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('settings-font-scale-xl')).toHaveClass('is-active');
    expect(screen.getByTestId('settings-font-scale-md')).toHaveAttribute('aria-pressed', 'false');
  });

  it('浏览器版（无桌面桥接）同样可以切换字号并持久化', () => {
    renderDialog({ bridge: undefined });
    fireEvent.click(screen.getByTestId('settings-nav-appearance'));

    fireEvent.click(screen.getByTestId('settings-font-scale-sm'));
    expect(screen.getByTestId('settings-font-scale-sm')).toHaveAttribute('aria-pressed', 'true');
    expect(getPrefs().fontScale).toBe('sm');

    fireEvent.click(screen.getByTestId('settings-font-scale-xl'));
    expect(screen.getByTestId('settings-font-scale-xl')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('settings-font-scale-sm')).toHaveAttribute('aria-pressed', 'false');
    expect(JSON.parse(window.localStorage.getItem(PREFS_STORAGE_KEY) ?? '{}')).toEqual({
      toolResultsCollapsed: true,
      fontScale: 'xl',
      composerHeight: 104,
      sidebarWidth: 272,
      language: 'zh',
    });
  });

  it('快捷键页渲染 SHORTCUTS 全表', () => {
    renderDialog({ initialSection: 'shortcuts' });
    expect(screen.getByTestId('settings-panel-shortcuts')).toBeInTheDocument();
    const rows = document.querySelectorAll('.mew-shortcut-row');
    expect(rows).toHaveLength(SHORTCUTS.length);
    expect(screen.getByText('打开设置')).toBeInTheDocument();
    expect(screen.getByText('发送消息；任务执行中发送会进入待发送队列')).toBeInTheDocument();
    expect(screen.getByText('Ctrl+,')).toBeInTheDocument();
  });

  it('关于页展示版本与平台（桌面版）', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'about' });
    const panel = screen.getByTestId('settings-panel-about');
    expect(panel).toHaveTextContent('mewcode 0.1.1');
    await waitFor(() => expect(within(panel).getByText('Windows')).toBeInTheDocument());
    expect(panel).toHaveTextContent('桌面版');
  });

  it('关于页在浏览器版回退为浏览器版说明', () => {
    renderDialog({ initialSection: 'about' });
    const panel = screen.getByTestId('settings-panel-about');
    expect(panel).toHaveTextContent('mewcode 0.1.1');
    expect(panel).toHaveTextContent('浏览器版');
    expect(within(panel).queryByText('运行平台')).toBeNull();
  });

  it('关于页应用更新卡片：展示检查/下载/已下载/失败/最新状态并触发对应动作', () => {
    const onCheckUpdate = vi.fn();
    const onDownloadUpdate = vi.fn();
    const onInstallUpdate = vi.fn();
    const base = { currentVersion: '0.1.2', canCheck: true } as const;
    const { rerender } = renderDialog({
      initialSection: 'about',
      updateState: {
        ...base,
        phase: 'available',
        version: '0.2.0',
        releaseNotes: '修复若干问题',
      },
      onCheckUpdate,
      onDownloadUpdate,
      onInstallUpdate,
    });
    expect(screen.getByTestId('updater-status')).toHaveTextContent('发现新版本 v0.2.0');
    expect(screen.getByTestId('updater-notes')).toHaveTextContent('修复若干问题');
    fireEvent.click(screen.getByTestId('updater-download'));
    expect(onDownloadUpdate).toHaveBeenCalledTimes(1);

    rerender(
      <SettingsDialog
        theme="dark"
        onClose={vi.fn()}
        initialSection="about"
        updateState={{ ...base, phase: 'downloading', version: '0.2.0', percent: 55 }}
        onCheckUpdate={onCheckUpdate}
        onDownloadUpdate={onDownloadUpdate}
        onInstallUpdate={onInstallUpdate}
      />,
    );
    expect(screen.getByTestId('updater-status')).toHaveTextContent('正在下载更新… 55%');
    expect(screen.getByTestId('updater-progress')).toBeInTheDocument();

    rerender(
      <SettingsDialog
        theme="dark"
        onClose={vi.fn()}
        initialSection="about"
        updateState={{ ...base, phase: 'downloaded', version: '0.2.0', percent: 100 }}
        onCheckUpdate={onCheckUpdate}
        onDownloadUpdate={onDownloadUpdate}
        onInstallUpdate={onInstallUpdate}
      />,
    );
    fireEvent.click(screen.getByTestId('updater-install'));
    expect(onInstallUpdate).toHaveBeenCalledTimes(1);

    rerender(
      <SettingsDialog
        theme="dark"
        onClose={vi.fn()}
        initialSection="about"
        updateState={{ ...base, phase: 'error', version: '0.2.0', error: '下载失败' }}
        onCheckUpdate={onCheckUpdate}
        onDownloadUpdate={onDownloadUpdate}
        onInstallUpdate={onInstallUpdate}
      />,
    );
    expect(screen.getByTestId('updater-status')).toHaveTextContent('更新失败：下载失败');
    fireEvent.click(screen.getByTestId('updater-check'));
    expect(onCheckUpdate).toHaveBeenCalledTimes(1);

    rerender(
      <SettingsDialog
        theme="dark"
        onClose={vi.fn()}
        initialSection="about"
        updateState={{ ...base, phase: 'not-available' }}
        onCheckUpdate={onCheckUpdate}
        onDownloadUpdate={onDownloadUpdate}
        onInstallUpdate={onInstallUpdate}
      />,
    );
    expect(screen.getByTestId('updater-status')).toHaveTextContent('已是最新版本');
    expect(screen.getByTestId('updater-check')).not.toBeDisabled();
  });
});

/* -------------------------------------------------------------------------- */
/* 模型偏好                                                                     */
/* -------------------------------------------------------------------------- */

describe('模型偏好', () => {
  it('展示当前模型/服务/协议/上下文与收藏列表，可移除收藏并前往模型服务', async () => {
    window.localStorage.setItem(
      FAVORITE_MODELS_KEY,
      JSON.stringify(['gpt-4o', 'claude-sonnet-4']),
    );
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model-prefs' });

    expect(screen.getByTestId('settings-panel-model-prefs')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('settings-current-model')).toHaveTextContent('gpt-4o'),
    );
    expect(screen.getByTestId('settings-current-provider')).toHaveTextContent('Reasonix');
    expect(screen.getByTestId('settings-current-protocol')).toHaveTextContent(
      'OpenAI 兼容（OpenAI Compatible）',
    );
    expect(screen.getByTestId('settings-current-context')).toHaveTextContent('262.1K 上下文');
    expect(screen.getByTestId('settings-panel-model-prefs')).toHaveTextContent(
      '思考模式已开启；上下文窗口 262.1K',
    );

    expect(screen.getByTestId('settings-favorites-count')).toHaveTextContent('2 个');
    const items = screen.getAllByTestId('settings-favorite-item');
    expect(items.map((item) => item.getAttribute('data-model'))).toEqual([
      'gpt-4o',
      'claude-sonnet-4',
    ]);
    expect(items[0]).toHaveTextContent('当前正在使用');
    expect(items[1]).toHaveTextContent('收藏模型');
    expect(items[1]).toHaveTextContent('claude-sonnet-4');

    const removeButtons = screen.getAllByTestId('settings-favorite-remove');
    fireEvent.click(removeButtons[1]);
    expect(favoriteModels()).toEqual(['gpt-4o']);
    expect(screen.getByTestId('settings-favorites-count')).toHaveTextContent('1 个');
    expect(screen.getAllByTestId('settings-favorite-item')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('settings-go-model'));
    expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument();
    await waitForEditor();
  });

  it('浏览器版显示无配置回退与空收藏说明', () => {
    renderDialog({ initialSection: 'model-prefs' });
    expect(screen.getByTestId('settings-model-prefs-empty')).toHaveTextContent('尚未配置模型服务');
    expect(screen.getByTestId('settings-model-prefs-empty')).toHaveTextContent('浏览器版');
    expect(screen.getByTestId('settings-favorites-empty')).toHaveTextContent('还没有收藏的模型');
    expect(screen.getByTestId('settings-favorites-count')).toHaveTextContent('0 个');
  });

  it('桌面版无服务时给出前往模型服务的引导', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [] }) });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model-prefs' });
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-prefs-empty')).toHaveTextContent(
        '前往「模型服务」添加一个模型服务并保存',
      ),
    );
    expect(screen.getByTestId('settings-favorites-empty')).toBeInTheDocument();
  });

  it('子智能体开关已迁到「高级 → 智能体开关」，模型偏好不再渲染该行', () => {
    renderDialog({ initialSection: 'model-prefs', subagentsEnabled: true });

    expect(screen.getByTestId('settings-panel-model-prefs')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-subagents-row')).toBeNull();
    expect(screen.queryByTestId('settings-subagents-switch')).toBeNull();
    expect(screen.queryByTestId('settings-subagents-note')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 高级设置分组（智能体 / MCP / Hooks / 沙箱 / 附件）                           */
/* -------------------------------------------------------------------------- */

describe('高级设置分组', () => {
  it('导航包含 9 个高级入口，点击分别渲染对应面板并传入 section', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge });
    await waitFor(() => expect(bridge.getConfig).toHaveBeenCalled());

    const nav = screen.getByRole('complementary', { name: '设置导航' });
    for (const [id, label] of [
      ['agents', '智能体开关'],
      ['mcp', 'MCP 服务'],
      ['hooks', 'Hooks'],
      ['sandbox', '沙箱与审批'],
      ['attachments', '附件配额'],
      ['proxy', '网络代理'],
      ['backup', '备份与恢复'],
    ] as const) {
      const item = screen.getByTestId(`settings-nav-${id}`);
      expect(item).toHaveTextContent(label);
      fireEvent.click(item);
      const probe = await screen.findByTestId('advanced-probe');
      expect(probe).toHaveAttribute('data-section', id);
      expect(screen.getByTestId(`settings-nav-${id}`)).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByTestId('settings-panel-general')).toBeNull();
    }

    // 插件 / 机器人：高级分组下的独立面板，不经过 AdvancedSettingsPanel。
    for (const [id, label, probeId] of [
      ['plugins', '插件', 'plugins-probe'],
      ['bots', '机器人', 'bots-probe'],
    ] as const) {
      const item = screen.getByTestId(`settings-nav-${id}`);
      expect(item).toHaveTextContent(label);
      fireEvent.click(item);
      expect(await screen.findByTestId(probeId)).toBeInTheDocument();
      expect(screen.queryByTestId('advanced-probe')).toBeNull();
      expect(screen.getByTestId(`settings-nav-${id}`)).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByTestId('settings-panel-general')).toBeNull();
    }
    expect(within(nav).getAllByRole('button')).toHaveLength(20);
  });

  it('插件 / 机器人分区通过 initialSection 直接定位并只渲染各自面板', async () => {
    renderDialog({ initialSection: 'plugins' });
    expect(await screen.findByTestId('plugins-probe')).toBeInTheDocument();
    expect(screen.queryByTestId('advanced-probe')).toBeNull();
    expect(screen.queryByTestId('bots-probe')).toBeNull();
    expect(screen.getByTestId('settings-nav-plugins')).toHaveAttribute('aria-current', 'page');

    fireEvent.click(screen.getByTestId('settings-nav-bots'));
    expect(await screen.findByTestId('bots-probe')).toBeInTheDocument();
    expect(screen.queryByTestId('plugins-probe')).toBeNull();
    expect(screen.queryByTestId('advanced-probe')).toBeNull();
    expect(screen.getByTestId('settings-nav-bots')).toHaveAttribute('aria-current', 'page');
  });

  it('仅高级分组渲染面板：通用/模型偏好等不渲染 AdvancedSettingsPanel', () => {
    renderDialog();
    expect(screen.queryByTestId('advanced-probe')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-nav-model-prefs'));
    expect(screen.queryByTestId('advanced-probe')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-nav-usage'));
    expect(screen.queryByTestId('advanced-probe')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-nav-mcp'));
    expect(screen.getByTestId('advanced-probe')).toHaveAttribute('data-section', 'mcp');
  });

  it('向面板透传 bridge、platform、三开关值，并把 onSetAgentSettings 回调原样接入', async () => {
    const onSetAgentSettings = vi.fn();
    const bridge = makeBridge({ info: baseInfo({ platform: 'darwin' }) });
    renderDialog({
      bridge: bridge.bridge,
      initialSection: 'agents',
      subagentsEnabled: false,
      coordinatorMode: true,
      forkEnabled: false,
      onSetAgentSettings,
    });
    const probe = await screen.findByTestId('advanced-probe');
    expect(probe).toHaveAttribute('data-section', 'agents');
    expect(probe).toHaveAttribute('data-has-bridge', 'true');
    // 配置读取完成后 platform 取桌面壳给出的系统平台
    await waitFor(() => expect(probe).toHaveAttribute('data-platform', 'darwin'));
    expect(probe).toHaveAttribute('data-subagents', 'false');
    expect(probe).toHaveAttribute('data-coordinator', 'true');
    expect(probe).toHaveAttribute('data-fork', 'false');
    expect(probe).toHaveAttribute('data-has-callback', 'true');

    fireEvent.click(screen.getByTestId('probe-subagents-off'));
    expect(onSetAgentSettings).toHaveBeenCalledTimes(1);
    expect(onSetAgentSettings).toHaveBeenCalledWith({ subagentsEnabled: false });
  });

  it('三开关未传入时使用默认值 true/false/true', async () => {
    renderDialog({ initialSection: 'agents' });
    const probe = await screen.findByTestId('advanced-probe');
    expect(probe).toHaveAttribute('data-subagents', 'true');
    expect(probe).toHaveAttribute('data-coordinator', 'false');
    expect(probe).toHaveAttribute('data-fork', 'true');
  });

  it('浏览器版：bridge 缺省、platform 回退到 navigator.platform、回调未传时面板拿到无回调', async () => {
    renderDialog({ initialSection: 'mcp' });
    const probe = await screen.findByTestId('advanced-probe');
    expect(probe).toHaveAttribute('data-section', 'mcp');
    expect(probe).toHaveAttribute('data-has-bridge', 'false');
    expect(probe).toHaveAttribute('data-has-callback', 'false');
    expect(probe).toHaveAttribute('data-platform', String(navigator.platform ?? ''));
  });

  it('initialSection 可直接定位到高级分组', async () => {
    renderDialog({ initialSection: 'attachments' });
    const probe = await screen.findByTestId('advanced-probe');
    expect(probe).toHaveAttribute('data-section', 'attachments');
    expect(screen.getByTestId('settings-nav-attachments')).toHaveAttribute('aria-current', 'page');
  });
});

/* -------------------------------------------------------------------------- */
/* 用量统计                                                                     */
/* -------------------------------------------------------------------------- */

describe('用量统计', () => {
  it('展示累计输入/输出/合计/轮次、上下文占用与进度条及轮次明细', () => {
    renderDialog({
      initialSection: 'usage',
      usageTotals: { input: 12800, output: 3400 },
      usageTurns: [
        { turn: 1, input: 6000, output: 1200 },
        { turn: 2, input: 6800, output: 2200 },
      ],
      contextUsage: { used: 45000, window: 128000 },
    });

    expect(screen.getByTestId('settings-panel-usage')).toBeInTheDocument();
    expect(screen.getByTestId('settings-usage-input')).toHaveTextContent('12.8k');
    expect(screen.getByTestId('settings-usage-output')).toHaveTextContent('3.4k');
    expect(screen.getByTestId('settings-usage-total')).toHaveTextContent('16.2k');
    expect(screen.getByTestId('settings-usage-turns-count')).toHaveTextContent('2');

    expect(screen.getByTestId('settings-usage-context-usage')).toHaveTextContent(
      '45.0k / 128.0k tokens',
    );
    expect(screen.getByTestId('settings-usage-context-percent')).toHaveTextContent('35%');
    const bar = screen.getByRole('progressbar', { name: '上下文占用' });
    expect(bar).toHaveAttribute('aria-valuenow', '35');
    expect(bar.firstElementChild).toHaveStyle({ width: '35.15625%' });

    const table = screen.getByTestId('settings-usage-table');
    expect(within(table).getByText('轮次')).toBeInTheDocument();
    expect(within(table).getByText('输入')).toBeInTheDocument();
    expect(within(table).getByText('输出')).toBeInTheDocument();
    const rows = screen.getAllByTestId('settings-usage-turn');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('1');
    expect(rows[0]).toHaveTextContent('6.0k');
    expect(rows[0]).toHaveTextContent('1.2k');
    expect(rows[1]).toHaveTextContent('2');
    expect(rows[1]).toHaveTextContent('6.8k');
    expect(rows[1]).toHaveTextContent('2.2k');
    expect(screen.queryByTestId('settings-usage-empty')).toBeNull();
  });

  it('无用量数据时展示零值与空状态，低频上下文保留一位小数', () => {
    const first = renderDialog({ initialSection: 'usage' });
    expect(screen.getByTestId('settings-usage-input')).toHaveTextContent('0');
    expect(screen.getByTestId('settings-usage-output')).toHaveTextContent('0');
    expect(screen.getByTestId('settings-usage-total')).toHaveTextContent('0');
    expect(screen.getByTestId('settings-usage-turns-count')).toHaveTextContent('0');
    expect(screen.getByTestId('settings-usage-empty')).toHaveTextContent('本会话尚无用量记录');
    expect(screen.getByTestId('settings-usage-context-usage')).toHaveTextContent(
      '暂无上下文占用数据',
    );
    expect(screen.getByTestId('settings-usage-context-percent')).toHaveTextContent('—');
    expect(screen.queryByTestId('settings-usage-table')).toBeNull();
    first.unmount();

    renderDialog({
      initialSection: 'usage',
      usageTotals: { input: 640, output: 80 },
      contextUsage: { used: 6400, window: 128000 },
    });
    expect(screen.getByTestId('settings-usage-context-percent')).toHaveTextContent('5.0%');
    expect(screen.getByRole('progressbar', { name: '上下文占用' })).toHaveAttribute(
      'aria-valuenow',
      '5',
    );
  });

  it('上下文占用偏高时进度条切换警示色', () => {
    renderDialog({
      initialSection: 'usage',
      contextUsage: { used: 110000, window: 128000 },
    });
    expect(screen.getByTestId('settings-usage-context-percent')).toHaveTextContent('86%');
    const fill = screen.getByRole('progressbar', { name: '上下文占用' }).firstElementChild;
    expect(fill).toHaveClass('is-warning');
    expect(fill).not.toHaveClass('is-danger');
  });
});

/* -------------------------------------------------------------------------- */
/* 诊断                                                                         */
/* -------------------------------------------------------------------------- */

describe('诊断', () => {
  const diagValue = (key: string): HTMLElement => {
    const node = screen
      .getAllByTestId('settings-diagnostics-value')
      .find((item) => item.getAttribute('data-key') === key);
    if (!node) throw new Error(`未找到诊断项：${key}`);
    return node;
  };

  it('浏览器版展示只读信息与桌面动作回退，并支持复制诊断信息', async () => {
    renderDialog({ initialSection: 'diagnostics' });
    expect(screen.getByTestId('settings-diagnostics')).toBeInTheDocument();
    expect(screen.getAllByTestId('settings-diagnostics-row')).toHaveLength(8);
    expect(diagValue('version')).toHaveTextContent('0.1.1');
    expect(diagValue('platform')).toHaveTextContent('—');
    expect(diagValue('backendUrl')).toHaveTextContent('—');

    expect(screen.getByTestId('settings-diagnostics-view-logs')).toBeDisabled();
    expect(screen.getByTestId('settings-diagnostics-copy-logs-path')).toBeDisabled();
    expect(screen.getByTestId('settings-diagnostics-note')).toHaveTextContent(
      '仅桌面版支持应用内查看日志与复制日志目录路径',
    );

    fireEvent.click(screen.getByTestId('settings-copy-diagnostics'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-diagnostics-copied')).toHaveTextContent('已复制诊断信息'),
    );
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    const copiedText = String(clipboardWrite.mock.calls[0][0]);
    expect(copiedText.split('\n')[0]).toBe('mewcode 诊断信息');
    expect(copiedText).toContain('应用版本: 0.1.1');
    expect(copiedText).toContain('运行平台: —');
    expect(copiedText).toContain('后端地址: —');
    expect(copiedText).toContain('客户端: 浏览器版');
  });

  it('复制诊断信息失败时展示错误', async () => {
    clipboardWrite.mockRejectedValueOnce(new Error('没有剪贴板权限'));
    renderDialog({ initialSection: 'diagnostics' });
    fireEvent.click(screen.getByTestId('settings-copy-diagnostics'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-diagnostics-copy-error')).toHaveTextContent(
        '复制失败：没有剪贴板权限',
      ),
    );
    expect(screen.queryByTestId('settings-diagnostics-copied')).toBeNull();
  });

  it('桌面版展示版本/平台/后端地址/目录，并可查看日志、复制日志路径与诊断信息', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'diagnostics' });
    await waitFor(() => expect(diagValue('version')).toHaveTextContent('0.1.1'));
    expect(diagValue('platform')).toHaveTextContent('Windows');
    expect(diagValue('backendUrl')).toHaveTextContent('http://127.0.0.1:8765');
    expect(diagValue('home')).toHaveTextContent('C:\\Users\\dev\\.mewcode');
    expect(diagValue('configPath')).toHaveTextContent('C:\\Users\\dev\\.mewcode\\config.yaml');
    expect(diagValue('logsDir')).toHaveTextContent(
      'C:\\Users\\dev\\AppData\\Roaming\\mewcode\\logs',
    );
    expect(diagValue('userData')).toHaveTextContent('C:\\Users\\dev\\AppData\\Roaming\\mewcode');
    expect(diagValue('workspace')).toHaveTextContent('D:\\work\\mewcode-demo');
    expect(screen.queryByTestId('settings-diagnostics-note')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-diagnostics-view-logs'));
    await waitFor(() => expect(bridge.viewLogs).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('settings-diagnostics-copy-logs-path'));
    await waitFor(() => expect(bridge.copyLogsPath).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('settings-diagnostics-copy-logs-status')).toHaveTextContent(
        '已复制：C:\\Users\\dev\\AppData\\Roaming\\mewcode\\logs',
      ),
    );

    fireEvent.click(screen.getByTestId('settings-copy-diagnostics'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-diagnostics-copied')).toBeInTheDocument(),
    );
    const copiedText = String(clipboardWrite.mock.calls[0][0]);
    expect(copiedText).toContain('运行平台: Windows');
    expect(copiedText).toContain('配置文件: C:\\Users\\dev\\.mewcode\\config.yaml');
    expect(copiedText).toContain('当前工作区: D:\\work\\mewcode-demo');
    expect(copiedText).toContain('客户端: 桌面版');
  });
});

/* -------------------------------------------------------------------------- */
/* 存储与路径                                                                   */
/* -------------------------------------------------------------------------- */

describe('存储与路径', () => {
  const storageRow = (key: string): HTMLElement => {
    const node = screen
      .getAllByTestId('settings-storage-row')
      .find((item) => item.getAttribute('data-key') === key);
    if (!node) throw new Error(`未找到存储行：${key}`);
    return node;
  };
  const storageValue = (key: string): string =>
    within(storageRow(key)).getByTestId('settings-storage-value').textContent ?? '';
  const storageCopyButton = (key: string): HTMLButtonElement => {
    const node = screen
      .getAllByTestId('settings-storage-copy')
      .find((item) => item.getAttribute('data-key') === key);
    if (!node) throw new Error(`未找到复制按钮：${key}`);
    return node as HTMLButtonElement;
  };

  it('桌面版只读列出全部路径，并支持逐行复制与会话目录拼接', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'storage' });
    expect(screen.getByTestId('settings-panel-storage')).toBeInTheDocument();
    await waitFor(() =>
      expect(storageValue('workspace')).toBe('D:\\work\\mewcode-demo'),
    );
    expect(screen.getAllByTestId('settings-storage-row')).toHaveLength(6);
    expect(storageValue('userData')).toBe('C:\\Users\\dev\\AppData\\Roaming\\mewcode');
    expect(storageValue('home')).toBe('C:\\Users\\dev\\.mewcode');
    expect(storageValue('configPath')).toBe('C:\\Users\\dev\\.mewcode\\config.yaml');
    expect(storageValue('sessionsDir')).toBe('D:\\work\\mewcode-demo/.mewcode/sessions');
    expect(storageValue('logsDir')).toBe('C:\\Users\\dev\\AppData\\Roaming\\mewcode\\logs');
    expect(screen.getByTestId('settings-storage-note')).toHaveTextContent(
      '工作区可在此或顶栏路径处直接切换',
    );
    expect(screen.getByTestId('settings-select-workspace')).toBeDisabled();

    fireEvent.click(storageCopyButton('sessionsDir'));
    await waitFor(() =>
      expect(within(storageRow('sessionsDir')).getByTestId('settings-storage-copied')).toHaveTextContent(
        '已复制',
      ),
    );
    expect(clipboardWrite).toHaveBeenLastCalledWith('D:\\work\\mewcode-demo/.mewcode/sessions');
    expect(within(storageRow('workspace')).queryByTestId('settings-storage-copied')).toBeNull();

    fireEvent.click(storageCopyButton('workspace'));
    await waitFor(() =>
      expect(within(storageRow('workspace')).getByTestId('settings-storage-copied')).toBeInTheDocument(),
    );
    expect(clipboardWrite).toHaveBeenLastCalledWith('D:\\work\\mewcode-demo');
    expect(within(storageRow('sessionsDir')).queryByTestId('settings-storage-copied')).toBeNull();
  });

  it('桌面版存储页的「切换工作区…」按钮触发回调', async () => {
    const onSelectWorkspace = vi.fn();
    renderDialog({
      bridge: makeBridge().bridge,
      initialSection: 'storage',
      onSelectWorkspace,
    });
    await waitFor(() => expect(storageValue('workspace')).toBe('D:\\work\\mewcode-demo'));
    const button = screen.getByTestId('settings-select-workspace');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onSelectWorkspace).toHaveBeenCalledTimes(1);
  });

  it('复制失败时在对应行展示错误', async () => {
    clipboardWrite.mockRejectedValueOnce(new Error('剪贴板被占用'));
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'storage' });
    await waitFor(() => expect(storageValue('workspace')).toBe('D:\\work\\mewcode-demo'));
    fireEvent.click(storageCopyButton('workspace'));
    await waitFor(() =>
      expect(within(storageRow('workspace')).getByTestId('settings-storage-copy-error')).toHaveTextContent(
        '复制失败',
      ),
    );
    expect(within(storageRow('workspace')).queryByTestId('settings-storage-copied')).toBeNull();
  });

  it('浏览器版展示占位文案并禁用复制', () => {
    renderDialog({ initialSection: 'storage' });
    expect(storageValue('workspace')).toBe('未选择（桌面端可查看）');
    expect(storageValue('userData')).toBe('浏览器版不读取本机路径');
    expect(storageValue('home')).toBe('浏览器版不读取本机路径');
    expect(storageValue('configPath')).toBe('浏览器版不读取本机路径');
    expect(storageValue('sessionsDir')).toBe('选择工作区后显示');
    expect(storageValue('logsDir')).toBe('浏览器版不读取本机路径');
    for (const button of screen.getAllByTestId('settings-storage-copy')) {
      expect(button).toBeDisabled();
    }
    expect(screen.getByTestId('settings-select-workspace')).toBeDisabled();
    expect(screen.getByTestId('settings-storage-note')).toHaveTextContent(
      '浏览器版不读取本机路径',
    );
    expect(screen.queryByTestId('settings-storage-copied')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 日志                                                                         */
/* -------------------------------------------------------------------------- */

describe('日志页', () => {
  it('桌面版读取日志目录并支持查看应用内日志与复制路径', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'logs' });
    expect(screen.getByTestId('settings-logs-path-loading')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('settings-logs-path')).toHaveTextContent(
        'C:\\Users\\dev\\AppData\\Roaming\\mewcode\\logs',
      ),
    );
    expect(screen.queryByTestId('settings-logs-path-loading')).toBeNull();

    const viewLogs = screen.getByTestId('settings-view-logs');
    const copyPath = screen.getByTestId('settings-copy-logs-path');
    expect(viewLogs).toBeEnabled();
    expect(copyPath).toBeEnabled();

    fireEvent.click(viewLogs);
    await waitFor(() => expect(bridge.viewLogs).toHaveBeenCalledTimes(1));

    fireEvent.click(copyPath);
    await waitFor(() =>
      expect(screen.getByTestId('settings-copy-status')).toHaveTextContent(
        '已复制：C:\\Users\\dev\\AppData\\Roaming\\mewcode\\logs',
      ),
    );
    expect(bridge.copyLogsPath).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('settings-logs-note')).not.toHaveTextContent('仅桌面版支持');
  });

  it('浏览器版禁用桌面动作并展示回退说明', () => {
    renderDialog({ initialSection: 'logs' });
    expect(screen.getByTestId('settings-panel-logs')).toBeInTheDocument();
    expect(screen.getByTestId('settings-view-logs')).toBeDisabled();
    expect(screen.getByTestId('settings-copy-logs-path')).toBeDisabled();
    expect(screen.getByTestId('settings-logs-note')).toHaveTextContent('仅桌面版支持应用内查看日志');
    expect(screen.queryByTestId('settings-logs-path')).toBeNull();
    expect(screen.queryByTestId('settings-logs-path-loading')).toBeNull();
  });

  it('查看日志与复制路径失败时展示错误信息', async () => {
    const bridge = makeBridge({
      overrides: {
        viewLogs: vi.fn().mockRejectedValue(new Error('窗口创建失败')),
        copyLogsPath: vi.fn().mockRejectedValue(new Error('剪贴板不可用')),
      },
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'logs' });

    fireEvent.click(screen.getByTestId('settings-view-logs'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-view-logs-error')).toHaveTextContent(
        '打开应用内日志失败：窗口创建失败',
      ),
    );

    fireEvent.click(screen.getByTestId('settings-copy-logs-path'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-copy-status')).toHaveTextContent(
        '复制失败：剪贴板不可用',
      ),
    );
    expect(screen.getByTestId('settings-copy-status')).toHaveClass('is-error');
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：加载 / 回退 / 读取失败                                             */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 加载与回退', () => {
  it('浏览器版显示回退说明且不提供编辑器', () => {
    renderDialog({ initialSection: 'model' });
    expect(screen.getByTestId('settings-panel-model')).toBeInTheDocument();
    expect(screen.getByTestId('settings-model-fallback')).toHaveTextContent(
      '模型服务在桌面端设置中配置',
    );
    expect(screen.getByTestId('settings-model-note')).toHaveTextContent(
      '如需在应用内修改，请使用桌面版',
    );
    expect(screen.queryByTestId('settings-model-editor')).toBeNull();
    expect(screen.queryByTestId('settings-open-setup')).toBeNull();
  });

  it('桌面壳未提供 getConfig 但提供 openSetup 时可打开独立配置窗口', () => {
    const openSetup = vi.fn();
    const bridge = makeBridge({
      overrides: { getConfig: undefined, openSetup } as unknown as Partial<DesktopBridge>,
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    expect(screen.getByTestId('settings-model-fallback')).toHaveTextContent(
      '当前桌面壳未提供应用内模型配置',
    );
    expect(screen.getByTestId('settings-model-note')).toHaveTextContent('热加载生效');
    fireEvent.click(screen.getByTestId('settings-open-setup'));
    expect(openSetup).toHaveBeenCalledTimes(1);
  });

  it('读取中展示 loading，失败展示错误并可重试', async () => {
    const pending = deferred<DesktopConfigInfo>();
    const openSetup = vi.fn();
    const bridge = makeBridge({ overrides: { openSetup } });
    bridge.getConfig.mockReturnValueOnce(pending.promise);

    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    expect(screen.getByTestId('settings-model-loading')).toHaveTextContent(
      '正在读取模型服务配置…',
    );
    expect(screen.queryByTestId('settings-model-editor')).toBeNull();

    await act(async () => {
      pending.reject(new Error('config.yaml 解析失败'));
    });
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-load-error')).toHaveTextContent(
        'config.yaml 解析失败',
      ),
    );

    fireEvent.click(screen.getByTestId('settings-model-open-setup'));
    expect(openSetup).toHaveBeenCalledTimes(1);

    bridge.getConfig.mockResolvedValueOnce(baseInfo());
    fireEvent.click(screen.getByTestId('settings-model-retry'));
    await waitForEditor();
    expect(screen.queryByTestId('settings-model-load-error')).toBeNull();
    expect(providerItems()).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：服务列表与表单                                                     */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 服务列表与表单', () => {
  it('切换服务、设为当前服务并按当前服务优先保存', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    let items = providerItems();
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute('data-active', 'true');
    expect(items[0]).toHaveAttribute('data-selected', 'true');
    expect(within(items[0]).getByTestId('settings-provider-current')).toHaveTextContent('当前');
    expect(items[1]).toHaveAttribute('data-active', 'false');
    expect(within(items[1]).queryByTestId('settings-provider-current')).toBeNull();
    expect(screen.getByTestId('settings-save')).toBeDisabled();

    // 选中第二个服务编辑，但不改变当前服务。
    fireEvent.click(within(items[1]).getByText('Backup'));
    items = providerItems();
    expect(items[1]).toHaveAttribute('data-selected', 'true');
    expect(items[0]).toHaveAttribute('data-selected', 'false');
    expect(screen.getByTestId('settings-field-name')).toHaveValue('Backup');
    expect(screen.getByTestId('settings-field-baseurl')).toHaveValue(
      'https://backup.example.com/v1',
    );
    expect(screen.getByTestId('settings-set-active')).toHaveTextContent('设为当前服务');
    // 仅切换编辑目标不产生改动，保存仍禁用；设为当前服务后才可保存。
    expect(screen.getByTestId('settings-save')).toBeDisabled();

    fireEvent.click(screen.getByTestId('settings-set-active'));
    expect(screen.getByTestId('settings-save')).toBeEnabled();
    items = providerItems();
    expect(items[1]).toHaveAttribute('data-active', 'true');
    expect(within(items[1]).getByTestId('settings-provider-current')).toHaveTextContent('当前');
    expect(items[0]).toHaveAttribute('data-active', 'false');
    expect(screen.getByTestId('settings-set-active')).toHaveTextContent('当前服务');
    expect(screen.getByTestId('settings-set-active')).toBeDisabled();

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );

    expect(bridge.saveConfig).toHaveBeenCalledTimes(1);
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload.map((provider) => provider.name)).toEqual(['Backup', 'Reasonix']);
    expect(payload[0]).toMatchObject({
      name: 'Backup',
      protocol: 'openai',
      baseUrl: 'https://backup.example.com/v1',
      apiKey: '',
      apiKeyStored: true,
      model: 'backup-model',
      models: ['backup-model'],
      contextWindow: 128000,
    });
    expect(payload[1]).toMatchObject({
      name: 'Reasonix',
      apiKey: '',
      apiKeyStored: true,
      model: 'gpt-4o',
      models: ['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4'],
      thinking: true,
      contextWindow: 262144,
    });
    // 明文 Key 先按顺序存入系统钥匙串，配置载荷不再携带明文。
    expect(credentialMocks.putCredential.mock.calls).toEqual([
      ['Backup', 'sk-backup'],
      ['Reasonix', 'sk-test'],
    ]);
    expect(JSON.stringify(payload)).not.toContain('sk-backup');
    expect(JSON.stringify(payload)).not.toContain('sk-test');
  });

  it('添加服务后自动选中新服务，删除到只剩一个时禁用删除', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('settings-provider-add'));
    let items = providerItems();
    expect(items).toHaveLength(2);
    expect(items[1]).toHaveAttribute('data-selected', 'true');
    expect(items[1]).toHaveAttribute('data-active', 'false');
    expect(screen.getByTestId('settings-field-name')).toHaveValue('新服务');
    expect(screen.getByTestId('settings-field-baseurl')).toHaveValue('');
    expect(within(items[1]).getByTestId('settings-provider-delete')).toBeEnabled();

    fireEvent.click(within(items[1]).getByTestId('settings-provider-delete'));
    items = providerItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute('data-selected', 'true');
    expect(within(items[0]).getByTestId('settings-provider-delete')).toBeDisabled();
  });

  it('删除当前选中之前的服务后，选中项与当前项索引正确回落', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    // 选中第二个服务再删除第一个服务。
    fireEvent.click(within(providerItems()[1]).getByText('Backup'));
    expect(screen.getByTestId('settings-field-name')).toHaveValue('Backup');
    fireEvent.click(within(providerItems()[0]).getByTestId('settings-provider-delete'));

    const items = providerItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveAttribute('data-selected', 'true');
    expect(items[0]).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('settings-field-name')).toHaveValue('Backup');
  });

  it('API Key 默认隐藏，可切换明文显示', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const input = screen.getByTestId('settings-field-apikey');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveValue('sk-test');

    const toggle = screen.getByTestId('settings-toggle-apikey');
    expect(toggle).toHaveAttribute('aria-label', '显示 API Key');
    fireEvent.click(toggle);
    expect(input).toHaveAttribute('type', 'text');
    expect(toggle).toHaveAttribute('aria-label', '隐藏 API Key');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(toggle);
    expect(input).toHaveAttribute('type', 'password');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });

  it('切换协议会同步更新协议标签、地址提示与占位符', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const select = screen.getByTestId('settings-field-protocol');
    fireEvent.change(select, { target: { value: 'anthropic' } });
    expect(screen.getByTestId('settings-protocol-label')).toHaveTextContent('Anthropic Messages');
    expect(screen.getByTestId('settings-baseurl-hint')).toHaveTextContent('Anthropic 接口根地址');
    expect(screen.getByTestId('settings-field-baseurl')).toHaveAttribute(
      'placeholder',
      'https://api.anthropic.com',
    );

    fireEvent.change(select, { target: { value: 'openai' } });
    expect(screen.getByTestId('settings-protocol-label')).toHaveTextContent('OpenAI');
    expect(screen.getByTestId('settings-baseurl-hint')).toHaveTextContent('OpenAI 接口根地址');
    expect(screen.getByTestId('settings-field-baseurl')).toHaveAttribute(
      'placeholder',
      'https://api.openai.com/v1',
    );

    fireEvent.change(select, { target: { value: 'openai-compat' } });
    expect(screen.getByTestId('settings-baseurl-hint')).toHaveTextContent('OpenAI 兼容接口根地址');
    expect(screen.getByTestId('settings-field-baseurl')).toHaveAttribute(
      'placeholder',
      'https://api.example.com/v1',
    );
  });

  it('重置恢复初始配置并清空脏状态', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    expect(screen.getByTestId('settings-reset')).toBeDisabled();
    fireEvent.change(screen.getByTestId('settings-field-name'), { target: { value: '改名服务' } });
    expect(screen.getByTestId('settings-field-name')).toHaveValue('改名服务');
    expect(screen.getByTestId('settings-save')).toBeEnabled();
    expect(screen.getByTestId('settings-reset')).toBeEnabled();

    fireEvent.click(screen.getByTestId('settings-reset'));
    expect(screen.getByTestId('settings-field-name')).toHaveValue('Reasonix');
    expect(screen.getByTestId('settings-save')).toBeDisabled();
    expect(screen.getByTestId('settings-reset')).toBeDisabled();
  });

  it('上下文窗口留空表示自动推断，输入数字会写入保存结果', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [baseProvider({ contextWindow: undefined })] }) });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const input = screen.getByTestId('settings-field-context');
    expect(input).toHaveValue(null);
    fireEvent.change(input, { target: { value: '131072' } });
    expect(input).toHaveValue(131072);
    expect(screen.getByTestId('settings-save')).toBeEnabled();

    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByTestId('settings-save')).toBeDisabled();
  });

  it('推理等级：默认不落盘；选择 High 保存写入 reasoningEffort=high', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const select = screen.getByTestId('settings-field-reasoning') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(Array.from(select.options).map((option) => option.value)).toEqual([
      '',
      'low',
      'medium',
      'high',
    ]);
    expect(screen.getByTestId('settings-save')).toBeDisabled();

    fireEvent.change(select, { target: { value: 'high' } });
    expect(select.value).toBe('high');
    expect(screen.getByTestId('settings-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].reasoningEffort).toBe('high');
  });

  it('推理等级：已有 low 时回显，改回默认后保存结果不包含 reasoningEffort', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider({ reasoningEffort: 'low' })] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const select = screen.getByTestId('settings-field-reasoning') as HTMLSelectElement;
    expect(select.value).toBe('low');
    fireEvent.change(select, { target: { value: '' } });
    expect(screen.getByTestId('settings-save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0]).not.toHaveProperty('reasoningEffort');
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：校验                                                               */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 校验', () => {
  it('服务名称为空时阻止保存并展示错误，编辑后清除错误', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-name'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent('服务 1：服务名称不能为空');
    expect(bridge.saveConfig).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('settings-field-name'), { target: { value: '新名字' } });
    expect(screen.queryByTestId('settings-model-error')).toBeNull();
  });

  it('API 地址不是 http(s) 时阻止保存', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-baseurl'), {
      target: { value: 'ftp://example.com' },
    });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
      '服务“Reasonix”：API 地址需以 http:// 或 https:// 开头',
    );
    expect(bridge.saveConfig).not.toHaveBeenCalled();
  });

  it('API Key 为空时阻止保存', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-apikey'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
      '服务“Reasonix”：API Key 不能为空',
    );
    expect(bridge.saveConfig).not.toHaveBeenCalled();
  });

  it('未选择模型时阻止保存并提示选择或填写模型', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [
          baseProvider({ name: '待完善', model: '', models: [], thinking: false }),
        ],
      }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-apikey'), { target: { value: 'sk-new' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
      '服务“待完善”：请选择或填写模型',
    );
    expect(bridge.saveConfig).not.toHaveBeenCalled();
  });

  it('校验失败时自动选中出错的服务', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('settings-provider-add'));
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
      '服务“新服务”：API 地址需以 http:// 或 https:// 开头',
    );
    expect(providerItems()[1]).toHaveAttribute('data-selected', 'true');
    expect(bridge.saveConfig).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：模型选择器                                                         */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 模型选择器', () => {
  it('触发器展示当前模型与上下文徽标；popover 汇总全部服务的模型并高亮当前项', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const trigger = screen.getByTestId('settings-model-picker-trigger');
    expect(trigger).toHaveTextContent('gpt-4o');
    expect(within(trigger).getByText('262.1K')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('settings-model-picker')).toBeNull();

    const popover = openPicker();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    // popover 通过 portal 挂到 body，避免被模型表单滚动容器裁切。
    expect(screen.getByTestId('settings-model-editor')).not.toContainElement(popover);

    const search = screen.getByTestId('settings-model-search');
    expect(search).toHaveAttribute('placeholder', '搜索模型或供应商…');
    expect(search).toHaveFocus();
    expect(within(popover).getByRole('listbox', { name: '模型列表' })).toBeInTheDocument();

    expect(optionModels()).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
      'claude-sonnet-4',
      'backup-model',
    ]);
    const options = screen.getAllByTestId('settings-model-option');
    for (const option of options) {
      expect(option).toHaveAttribute('role', 'option');
    }
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[0]).toHaveClass('is-current');
    expect(options[1]).toHaveAttribute('aria-selected', 'false');
    expect(options[1]).not.toHaveClass('is-current');

    expect(within(options[0]).getByText('Reasonix')).toBeInTheDocument();
    expect(within(options[0]).getAllByText('262.1K').length).toBeGreaterThanOrEqual(1);
    const backupOption = findOption('backup-model');
    expect(within(backupOption).getByText('Backup')).toBeInTheDocument();
    expect(within(backupOption).getByText('128K')).toBeInTheDocument();
    expect(within(popover).getAllByText('262.1K')).toHaveLength(3);

    // 再次点击触发器收起。
    fireEvent.click(trigger);
    expect(screen.queryByTestId('settings-model-picker')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('搜索按模型或供应商过滤（大小写不敏感），无结果时给出空态并可清除', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    openPicker();

    const search = screen.getByTestId('settings-model-search');
    fireEvent.change(search, { target: { value: 'mini' } });
    expect(optionModels()).toEqual(['gpt-4o-mini']);

    fireEvent.change(search, { target: { value: 'BACKUP' } });
    expect(optionModels()).toEqual(['backup-model']);

    fireEvent.change(search, { target: { value: 'reasonix' } });
    expect(optionModels()).toEqual(['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4']);

    fireEvent.change(search, { target: { value: 'zzz-不存在' } });
    expect(screen.queryAllByTestId('settings-model-option')).toHaveLength(0);
    expect(screen.getByTestId('settings-model-empty')).toHaveTextContent('没有匹配的模型');

    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(optionModels()).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
      'claude-sonnet-4',
      'backup-model',
    ]);
    expect(search).toHaveValue('');
  });

  it('收藏星标：写入 localStorage、收藏优先排序、不改变当前选择', async () => {
    window.localStorage.setItem(FAVORITE_MODELS_KEY, JSON.stringify(['claude-sonnet-4']));
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    openPicker();

    // 收藏的 claude-sonnet-4 排在第一位，但当前模型仍是 gpt-4o。
    expect(optionModels()).toEqual([
      'claude-sonnet-4',
      'gpt-4o',
      'gpt-4o-mini',
      'backup-model',
    ]);
    expect(findOption('gpt-4o')).toHaveAttribute('aria-selected', 'true');
    expect(findOption('claude-sonnet-4')).toHaveAttribute('aria-selected', 'false');
    expect(
      within(findOption('claude-sonnet-4')).getByTestId('settings-model-star'),
    ).toHaveAttribute('aria-pressed', 'true');

    // 收藏 backup-model：不选中、不关闭 popover、不改变当前模型。
    fireEvent.click(
      within(findOption('backup-model')).getByTestId('settings-model-star'),
    );
    expect(favoriteModels()).toEqual(['claude-sonnet-4', 'backup-model']);
    expect(optionModels().slice(0, 2)).toEqual(['claude-sonnet-4', 'backup-model']);
    expect(
      within(findOption('backup-model')).getByTestId('settings-model-star'),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('settings-model-picker')).toBeInTheDocument();
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('gpt-4o');
    expect(findOption('gpt-4o')).toHaveAttribute('aria-selected', 'true');
    expect(findOption('gpt-4o')).toHaveClass('is-current');
    expect(onClose).not.toHaveBeenCalled();

    // 再次点击取消收藏。
    fireEvent.click(
      within(findOption('backup-model')).getByTestId('settings-model-star'),
    );
    expect(favoriteModels()).toEqual(['claude-sonnet-4']);
    expect(
      within(findOption('backup-model')).getByTestId('settings-model-star'),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('gpt-4o');
  });

  it('点击选项选中当前模型并关闭 popover，重新打开后高亮新模型', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    openPicker();
    fireEvent.click(findOption('gpt-4o-mini'));

    expect(screen.queryByTestId('settings-model-picker')).toBeNull();
    const trigger = screen.getByTestId('settings-model-picker-trigger');
    expect(trigger).toHaveTextContent('gpt-4o-mini');
    expect(screen.getByTestId('settings-save')).toBeEnabled();

    openPicker();
    expect(findOption('gpt-4o-mini')).toHaveAttribute('aria-selected', 'true');
    expect(findOption('gpt-4o-mini')).toHaveClass('is-current');
    expect(findOption('gpt-4o')).toHaveAttribute('aria-selected', 'false');
  });

  it('选择其他服务的模型会把该服务切换为当前服务，保存后模型偏好同步更新', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    openPicker();
    fireEvent.click(findOption('backup-model'));

    expect(screen.queryByTestId('settings-model-picker')).toBeNull();
    expect(screen.getByTestId('settings-field-name')).toHaveValue('Backup');
    expect(providerItems()[1]).toHaveAttribute('data-active', 'true');
    expect(providerItems()[1]).toHaveAttribute('data-selected', 'true');
    expect(within(providerItems()[1]).getByTestId('settings-provider-current')).toHaveTextContent(
      '当前',
    );
    expect(providerItems()[0]).toHaveAttribute('data-active', 'false');
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('backup-model');

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload.map((provider) => provider.name)).toEqual(['Backup', 'Reasonix']);
    expect(payload[0].model).toBe('backup-model');
    expect(payload[1].model).toBe('gpt-4o');
    expect(onClose).not.toHaveBeenCalled();

    // 保存成功后配置快照立即更新：模型偏好显示新当前模型。
    fireEvent.click(screen.getByTestId('settings-nav-model-prefs'));
    expect(screen.getByTestId('settings-current-model')).toHaveTextContent('backup-model');
    expect(screen.getByTestId('settings-current-provider')).toHaveTextContent('Backup');
  });

  it('键盘 ↑/↓ 移动高亮、Enter 选中、Esc 仅关闭 popover 不关闭设置弹窗', async () => {
    const bridge = makeBridge();
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    openPicker();
    const search = screen.getByTestId('settings-model-search');
    expect(search).toHaveFocus();
    expect(screen.getAllByTestId('settings-model-option')[0]).toHaveClass('is-active');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(screen.getAllByTestId('settings-model-option')[1]).toHaveClass('is-active');
    expect(screen.getAllByTestId('settings-model-option')[0]).not.toHaveClass('is-active');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(screen.getAllByTestId('settings-model-option')[2]).toHaveClass('is-active');

    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(screen.getAllByTestId('settings-model-option')[1]).toHaveClass('is-active');

    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByTestId('settings-model-picker')).toBeNull();
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('gpt-4o-mini');

    // 重新打开后 Esc 只收起 popover。
    openPicker();
    fireEvent.keyDown(screen.getByTestId('settings-model-search'), { key: 'Escape' });
    expect(screen.queryByTestId('settings-model-picker')).toBeNull();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // 触发器上按 ↓ 也能展开。
    const trigger = screen.getByTestId('settings-model-picker-trigger');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(screen.getByTestId('settings-model-picker')).toBeInTheDocument();
    expect(screen.getByTestId('settings-model-search')).toHaveFocus();
  });

  it('手动添加模型：不改变已有当前模型，候选合并进保存结果', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [baseProvider({ models: ['gpt-4o', 'gpt-4o-mini'] })],
      }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    openPicker();
    const manual = screen.getByTestId('settings-model-manual');
    fireEvent.change(manual, { target: { value: 'manual-1' } });
    fireEvent.click(screen.getByTestId('settings-model-add'));

    expect(manual).toHaveValue('');
    expect(optionModels()).toContain('manual-1');
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('gpt-4o');
    expect(findOption('gpt-4o')).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(screen.getByTestId('settings-model-search'), { key: 'Escape' });
    expect(screen.queryByTestId('settings-model-picker')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].model).toBe('gpt-4o');
    expect(payload[0].models).toEqual(['gpt-4o', 'gpt-4o-mini', 'manual-1']);
  });

  it('服务还没有模型时，手动添加的模型自动设为当前模型', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [
          baseProvider({
            name: '待完善',
            model: '',
            models: [],
            thinking: false,
            contextWindow: undefined,
          }),
        ],
      }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const trigger = screen.getByTestId('settings-model-picker-trigger');
    expect(trigger).toHaveTextContent('选择模型');
    expect(trigger).toHaveClass('is-placeholder');

    openPicker();
    expect(screen.getByTestId('settings-model-empty')).toHaveTextContent(
      '还没有可用模型；点击「刷新模型列表」或手动添加',
    );

    const manual = screen.getByTestId('settings-model-manual');
    fireEvent.change(manual, { target: { value: 'first-model' } });
    // 手动输入框里按 Enter 直接添加。
    fireEvent.keyDown(manual, { key: 'Enter' });
    expect(manual).toHaveValue('');
    expect(optionModels()).toEqual(['first-model']);
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('first-model');
    expect(screen.getByTestId('settings-model-picker')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('settings-model-search'), { key: 'Escape' });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].model).toBe('first-model');
    expect(payload[0].models).toEqual(['first-model']);
    expect(payload[0].contextWindow).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：刷新模型列表                                                       */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 刷新模型列表', () => {
  it('点击刷新：加载中禁用按钮，成功后与已有/当前模型合并并可用于保存', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [baseProvider({ models: ['gpt-4o', 'gpt-4o-mini'] })],
      }),
    });
    const pending = deferred<FetchModelsResult>();
    bridge.fetchModels.mockReturnValueOnce(pending.promise);
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    const fetchButton = screen.getByTestId('settings-fetch-models');
    expect(fetchButton).toHaveAttribute('aria-label', '刷新模型列表');
    fireEvent.click(fetchButton);
    expect(fetchButton).toBeDisabled();
    expect(fetchButton).toHaveAttribute('aria-label', '正在刷新模型列表');
    expect(bridge.fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      protocol: 'openai-compat',
    });

    await act(async () => {
      pending.resolve({
        ok: true,
        models: ['fresh-a', 'fresh-b', 'gpt-4o', 'fresh-a'],
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent('已获取 4 个模型'),
    );
    expect(fetchButton).toBeEnabled();

    openPicker();
    expect(optionModels()).toEqual(['fresh-a', 'fresh-b', 'gpt-4o', 'gpt-4o-mini']);
    // 当前模型仍在列表中；拉取结果不自动改当前模型。
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('gpt-4o');
    expect(findOption('gpt-4o')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(screen.getByTestId('settings-model-search'), { key: 'Escape' });

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].model).toBe('gpt-4o');
    expect(payload[0].models).toEqual(['fresh-a', 'fresh-b', 'gpt-4o', 'gpt-4o-mini']);
  });

  it('刷新失败与异常时展示错误状态，并保留已有模型列表', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    bridge.fetchModels.mockResolvedValueOnce({ ok: false, error: '401 Unauthorized' });
    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent('401 Unauthorized'),
    );
    expect(screen.getByTestId('settings-fetch-status')).toHaveClass('is-error');

    bridge.fetchModels.mockRejectedValueOnce(new Error('网络超时'));
    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent('网络超时'),
    );
    expect(screen.getByTestId('settings-fetch-status')).toHaveClass('is-error');
    expect(screen.getByTestId('settings-fetch-models')).toBeEnabled();

    openPicker();
    expect(optionModels()).toEqual(['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4']);
  });

  it('缺少地址或 Key 时给出预检提示，不调用 fetchModels', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('settings-provider-add'));
    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent(
      '请先填写合法的 API 地址（以 http:// 或 https:// 开头）',
    );

    fireEvent.change(screen.getByTestId('settings-field-baseurl'), {
      target: { value: 'https://new.example.com/v1' },
    });
    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent(
      '请先填写 API Key，再获取模型列表',
    );
    expect(bridge.fetchModels).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('settings-field-apikey'), {
      target: { value: 'sk-new' },
    });
    bridge.fetchModels.mockResolvedValueOnce({ ok: true, models: ['new-model'] });
    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent('已获取 1 个模型'),
    );
    expect(bridge.fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://new.example.com/v1',
      apiKey: 'sk-new',
      protocol: 'openai-compat',
    });
  });

  it('桌面壳不支持 fetchModels 时提示回退', async () => {
    const bridge = makeBridge({
      overrides: { fetchModels: undefined } as unknown as Partial<DesktopBridge>,
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent(
      '当前桌面壳不支持自动获取模型列表',
    );
  });

  it('切换服务后只展示当前编辑服务的刷新状态', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider(), backupProvider()] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent('已获取 0 个模型'),
    );

    fireEvent.click(within(providerItems()[1]).getByText('Backup'));
    expect(screen.queryByTestId('settings-fetch-status')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：模型列表多选                                                       */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 模型列表多选', () => {
  it('展示已选择数量与复选框；取消勾选只影响保存的 models，候选行仍保留', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 3 个');
    expect(modelRows().map((row) => row.getAttribute('data-model'))).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
      'claude-sonnet-4',
    ]);
    for (const row of modelRows()) {
      expect(within(row).getByTestId('settings-model-check')).toBeChecked();
    }
    expect(findRow('gpt-4o')).toHaveClass('is-current');

    toggleRow('gpt-4o-mini');
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 2 个');
    expect(within(findRow('gpt-4o-mini')).getByTestId('settings-model-check')).not.toBeChecked();
    // 取消勾选后候选行仍在列表里，只是不再启用。
    expect(modelRows()).toHaveLength(3);
    // 当前模型不受影响。
    expect(findRow('gpt-4o')).toHaveClass('is-current');

    openPicker();
    expect(pickerModelNames()).toEqual(['gpt-4o', 'claude-sonnet-4']);
    fireEvent.keyDown(screen.getByTestId('settings-model-search'), { key: 'Escape' });

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].model).toBe('gpt-4o');
    expect(payload[0].models).toEqual(['gpt-4o', 'claude-sonnet-4']);
    // 未勾选的候选也保留在 availableModels 里，保存后行仍在且仍未勾选。
    expect(payload[0].availableModels).toEqual(['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4']);
    expect(modelRows()).toHaveLength(3);
    expect(within(findRow('gpt-4o-mini')).getByTestId('settings-model-check')).not.toBeChecked();
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 2 个');
  });

  it('取消当前模型时自动切到下一个已勾选模型；全部取消后阻止保存', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [baseProvider({ models: ['gpt-4o', 'gpt-4o-mini'] })],
      }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    toggleRow('gpt-4o');
    expect(findRow('gpt-4o')).not.toHaveClass('is-current');
    expect(findRow('gpt-4o-mini')).toHaveClass('is-current');
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('gpt-4o-mini');
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 1 个');

    toggleRow('gpt-4o-mini');
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 0 个');
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
      '服务“Reasonix”：请至少勾选一个模型',
    );
    expect(bridge.saveConfig).not.toHaveBeenCalled();

    // 把已取消的模型重新勾上即可保存。
    toggleRow('gpt-4o');
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 1 个');
    expect(findRow('gpt-4o')).toHaveClass('is-current');
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].models).toEqual(['gpt-4o']);
  });

  it('“...”菜单支持清空/全选；添加模型会勾选并追加到列表，且不改变已有当前模型', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('settings-models-more'));
    expect(screen.getByTestId('settings-models-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-models-clear'));
    expect(screen.queryByTestId('settings-models-menu')).toBeNull();
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 0 个');
    for (const row of modelRows()) {
      expect(within(row).getByTestId('settings-model-check')).not.toBeChecked();
    }
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent('请至少勾选一个模型');

    fireEvent.click(screen.getByTestId('settings-models-more'));
    fireEvent.click(screen.getByTestId('settings-models-select-all'));
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 3 个');
    for (const row of modelRows()) {
      expect(within(row).getByTestId('settings-model-check')).toBeChecked();
    }

    fireEvent.click(screen.getByTestId('settings-add-model'));
    const input = screen.getByTestId('settings-add-model-input');
    fireEvent.change(input, { target: { value: 'my-model-1' } });
    fireEvent.click(screen.getByTestId('settings-add-model-confirm'));
    expect(screen.queryByTestId('settings-add-model-form')).toBeNull();
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 4 个');
    expect(findRow('my-model-1')).toBeInTheDocument();
    expect(within(findRow('my-model-1')).getByTestId('settings-model-check')).toBeChecked();
    // 已有当前模型 gpt-4o 保持不变。
    expect(findRow('gpt-4o')).toHaveClass('is-current');

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].model).toBe('gpt-4o');
    expect(payload[0].models).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
      'claude-sonnet-4',
      'my-model-1',
    ]);
  });

  it('刷新模型列表：新模型自动勾选，已保存但已取消的不复活，并保留原勾选', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [baseProvider({ models: ['gpt-4o', 'gpt-4o-mini'] })],
      }),
    });
    bridge.fetchModels.mockResolvedValueOnce({
      ok: true,
      models: ['gpt-4o', 'gpt-4o-mini', 'fresh-a', 'fresh-b'],
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    toggleRow('gpt-4o-mini');
    fireEvent.click(screen.getByTestId('settings-fetch-models'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-fetch-status')).toHaveTextContent('已获取 4 个模型'),
    );
    expect(screen.getByTestId('settings-model-selected-count')).toHaveTextContent('已选择 3 个');
    expect(within(findRow('gpt-4o')).getByTestId('settings-model-check')).toBeChecked();
    expect(within(findRow('gpt-4o-mini')).getByTestId('settings-model-check')).not.toBeChecked();
    expect(within(findRow('fresh-a')).getByTestId('settings-model-check')).toBeChecked();
    expect(within(findRow('fresh-b')).getByTestId('settings-model-check')).toBeChecked();

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0].model).toBe('gpt-4o');
    expect(payload[0].models).toEqual(['gpt-4o', 'fresh-a', 'fresh-b']);
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：保存与热加载                                                       */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 保存与热加载', () => {
  it('保存成功：不关闭弹窗、不显示重启文案、展示已保存并生效并更新快照', async () => {
    const bridge = makeBridge();
    bridge.saveConfig.mockResolvedValueOnce({ ok: true, model: 'resolved-model' });
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    expect(screen.getByTestId('settings-save')).toBeDisabled();
    openPicker();
    fireEvent.click(findOption('gpt-4o-mini'));
    expect(screen.getByTestId('settings-save')).toBeEnabled();

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );

    expect(screen.getByTestId('settings-model-saved')).toHaveAttribute('data-state', 'active');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expectNoRestartText();
    expect(screen.getByTestId('settings-save')).toBeDisabled();
    expect(screen.queryByTestId('settings-model-error')).toBeNull();

    expect(bridge.saveConfig).toHaveBeenCalledTimes(1);
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload).toHaveLength(1);
    expect(payload[0]).toMatchObject({
      name: 'Reasonix',
      protocol: 'openai-compat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      apiKeyStored: true,
      model: 'gpt-4o-mini',
      models: ['gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4'],
      thinking: true,
      contextWindow: 262144,
    });
    expect(credentialMocks.putCredential).toHaveBeenCalledWith('Reasonix', 'sk-test');

    // 后端回报的生效模型会写回编辑态与配置快照，而不是触发页面刷新。
    expect(screen.getByTestId('settings-model-picker-trigger')).toHaveTextContent('resolved-model');
    fireEvent.click(screen.getByTestId('settings-nav-model-prefs'));
    expect(screen.getByTestId('settings-current-model')).toHaveTextContent('resolved-model');
    expect(screen.getByTestId('settings-current-provider')).toHaveTextContent('Reasonix');
  });

  it('restartRequired 时提示后端正在重启以应用新协议，且不关闭弹窗', async () => {
    const bridge = makeBridge();
    bridge.saveConfig.mockResolvedValueOnce({ ok: true, restartRequired: true });
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-name'), {
      target: { value: 'Reasonix 2' },
    });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent(
        '已保存，后端正在重启以应用新协议…',
      ),
    );
    expect(screen.getByTestId('settings-model-saved')).toHaveAttribute('data-state', 'restarting');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText(/正在重启后端…/)).toBeNull();
  });

  it('保存返回失败时展示错误、保持弹窗打开，重试成功后恢复', async () => {
    const bridge = makeBridge();
    bridge.saveConfig.mockResolvedValueOnce({
      ok: false,
      error: '配置写入失败：权限不足',
    });
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-name'), { target: { value: '改名' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
        '配置写入失败：权限不足',
      ),
    );
    expect(screen.queryByTestId('settings-model-saved')).toBeNull();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-save')).toBeEnabled();

    // 第二次保存成功（沿用默认 mock）。
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    expect(screen.queryByTestId('settings-model-error')).toBeNull();
    expect(bridge.saveConfig).toHaveBeenCalledTimes(2);
  });

  it('saveConfig 抛错时展示错误并恢复按钮', async () => {
    const bridge = makeBridge();
    bridge.saveConfig.mockRejectedValueOnce(new Error('IPC 超时'));
    const { onClose } = renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-name'), { target: { value: '改名' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-error')).toHaveTextContent('IPC 超时'),
    );
    expect(screen.getByTestId('settings-save')).toBeEnabled();
    expect(screen.getByTestId('settings-save')).toHaveTextContent('保存更改');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('保存中按钮禁用并显示保存中，完成后恢复', async () => {
    const bridge = makeBridge();
    const pending = deferred<{ ok: boolean }>();
    bridge.saveConfig.mockReturnValueOnce(pending.promise);
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('settings-field-name'), { target: { value: '改名' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    expect(screen.getByTestId('settings-save')).toBeDisabled();
    expect(screen.getByTestId('settings-save')).toHaveTextContent('保存中…');

    await act(async () => {
      pending.resolve({ ok: true });
    });
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    expect(screen.getByTestId('settings-save')).toBeDisabled();
    expect(screen.getByTestId('settings-save')).toHaveTextContent('保存更改');
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务：推荐预设（Reasonix 风格）                                           */
/* -------------------------------------------------------------------------- */

function presetVendorButtons(): HTMLElement[] {
  return screen.getAllByTestId(/^preset-vendor-/);
}

function presetVendor(id: string): HTMLElement {
  return screen.getByTestId(`preset-vendor-${id}`);
}

function presetModels(): HTMLElement[] {
  return screen.getAllByTestId('preset-model-option');
}

function presetModel(model: string): HTMLElement {
  const node = presetModels().find((item) => item.getAttribute('data-model') === model);
  if (!node) throw new Error(`未找到预设模型：${model}`);
  return node;
}

describe('模型服务 - 推荐预设', () => {
  it('空配置默认进入推荐预设：9 个厂商齐全，DeepSeek 展示格式、Base URL 与模型列表', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [] }) });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    expect(screen.getByTestId('model-tab-presets')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('model-tab-custom')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('settings-model-presets')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-provider-list')).toBeNull();

    expect(presetVendorButtons().map((node) => node.getAttribute('data-testid'))).toEqual([
      'preset-vendor-deepseek',
      'preset-vendor-opencode',
      'preset-vendor-zhipu',
      'preset-vendor-longcat',
      'preset-vendor-tokenrhythm',
      'preset-vendor-kimi',
      'preset-vendor-minimax',
      'preset-vendor-mimo',
      'preset-vendor-qwen',
    ]);
    expect(within(presetVendor('deepseek')).getByText('DeepSeek')).toBeInTheDocument();
    // 基元律动没有官方 SVG，用品牌样式字母块「基」。
    expect(within(presetVendor('tokenrhythm')).getByText('基')).toBeInTheDocument();
    expect(presetVendor('deepseek')).toHaveAttribute('aria-selected', 'true');

    expect(screen.getByTestId('preset-title')).toHaveTextContent('DeepSeek');
    const format = screen.getByTestId('preset-api-format');
    expect(format).toHaveTextContent('Chat Completions');
    expect(format).toHaveTextContent('/chat/completions');
    expect(screen.getByTestId('preset-baseurl')).toHaveValue('https://api.deepseek.com/v1');
    expect(screen.getByTestId('preset-apikey')).toHaveAttribute('type', 'password');
    expect(screen.getByTestId('preset-apikey')).toHaveAttribute(
      'placeholder',
      '设置 DEEPSEEK_API_KEY（保存在本机 ~/.mewcode/config.yaml）',
    );
    expect(presetModels().map((node) => node.getAttribute('data-model'))).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
    ]);
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 2 / 2');

    fireEvent.click(presetVendor('qwen'));
    expect(presetVendor('qwen')).toHaveAttribute('aria-selected', 'true');
    expect(presetVendor('deepseek')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('preset-title')).toHaveTextContent('阿里云百炼 / Qwen');
    expect(screen.getByTestId('preset-baseurl')).toHaveValue(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    expect(screen.getByTestId('preset-apikey')).toHaveAttribute(
      'placeholder',
      '设置 QWEN_API_KEY（保存在本机 ~/.mewcode/config.yaml）',
    );
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 10 / 10');
  });

  it('搜索过滤厂商、勾选模型（至少保留一个）', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [] }) });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.change(screen.getByTestId('preset-search'), { target: { value: 'Moonshot' } });
    expect(presetVendorButtons()).toHaveLength(1);
    expect(presetVendor('kimi')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('preset-search'), { target: { value: 'zzz-not-found' } });
    expect(screen.queryAllByTestId(/^preset-vendor-/)).toHaveLength(0);
    expect(screen.getByTestId('preset-empty')).toHaveTextContent('没有匹配的供应商');

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(presetVendorButtons()).toHaveLength(9);

    fireEvent.click(presetVendor('deepseek'));
    const flash = presetModel('deepseek-flash');
    const pro = presetModel('deepseek-v4-pro');
    expect(flash).toHaveAttribute('aria-checked', 'true');
    expect(pro).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(pro);
    expect(pro).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 1 / 2');

    // 至少保留一个模型：最后一个已勾选的模型不可取消。
    fireEvent.click(flash);
    expect(flash).toBeDisabled();
    expect(flash).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 1 / 2');

    fireEvent.click(screen.getByTestId('preset-select-all'));
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 2 / 2');
    expect(presetModel('deepseek-v4-pro')).toHaveAttribute('aria-checked', 'true');
  });

  it('填写 Key 并选择模型后添加：切到自定义并选中新服务，保存时置于首位且写入 apiKeyEnv', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [] }) });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    // Base URL 非法时阻止添加，并停留在推荐预设。
    const baseUrlInput = screen.getByTestId('preset-baseurl');
    fireEvent.change(baseUrlInput, { target: { value: 'ftp://invalid' } });
    fireEvent.click(screen.getByTestId('preset-add'));
    expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
      'API 地址需以 http:// 或 https:// 开头',
    );
    expect(screen.getByTestId('settings-model-presets')).toBeInTheDocument();

    fireEvent.change(baseUrlInput, { target: { value: 'https://api.deepseek.com/v1' } });
    fireEvent.change(screen.getByTestId('preset-apikey'), { target: { value: 'sk-deepseek' } });
    // 取消默认模型 deepseek-flash，只保留 deepseek-v4-pro。
    fireEvent.click(presetModel('deepseek-flash'));
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 1 / 2');

    fireEvent.click(screen.getByTestId('preset-add'));

    expect(screen.getByTestId('model-tab-custom')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('settings-model-presets')).toBeNull();
    const items = providerItems();
    expect(items).toHaveLength(1); // 空占位服务被移除
    expect(items[0]).toHaveAttribute('data-selected', 'true');
    expect(items[0]).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('settings-field-name')).toHaveValue('deepseek');
    expect(screen.getByTestId('settings-field-baseurl')).toHaveValue('https://api.deepseek.com/v1');
    expect(screen.getByTestId('settings-field-apikey')).toHaveValue('sk-deepseek');
    expect(screen.getByTestId('settings-field-apikey-env')).toHaveValue('DEEPSEEK_API_KEY');
    expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已添加「DeepSeek」');

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );

    expect(bridge.saveConfig).toHaveBeenCalledTimes(1);
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload).toHaveLength(1);
    expect(payload[0]).toMatchObject({
      name: 'deepseek',
      protocol: 'openai-compat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      apiKeyStored: true,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      model: 'deepseek-v4-pro',
      models: ['deepseek-v4-pro'],
      availableModels: ['deepseek-v4-pro'],
    });
    expect(credentialMocks.putCredential).toHaveBeenCalledWith('deepseek', 'sk-deepseek');
    expect(payload[0].thinking).toBeUndefined();
    expect(payload[0].contextWindow).toBeUndefined();
  });

  it('已有同 Base URL 的服务时提示已保存密钥；留空 Key 沿用旧 Key 更新并设为当前', async () => {
    const existing = baseProvider({
      name: '我的 DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-old-key',
      model: 'old-model',
      models: ['old-model'],
      availableModels: ['old-model'],
    });
    const bridge = makeBridge({
      info: baseInfo({ providers: [existing, backupProvider()] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    // 已有服务时默认仍是「自定义供应商」。
    expect(screen.getByTestId('model-tab-custom')).toHaveAttribute('aria-selected', 'true');
    expect(providerItems()).toHaveLength(2);

    fireEvent.click(screen.getByTestId('model-tab-presets'));
    expect(screen.getByTestId('settings-model-presets')).toBeInTheDocument();
    expect(screen.getByTestId('preset-saved-key-hint')).toHaveTextContent(
      '此连接已有可用的已保存密钥。',
    );
    expect(screen.getByTestId('preset-add')).toHaveTextContent('保存并设为当前');

    // 留空 Key 直接保存：沿用旧 Key。
    fireEvent.click(screen.getByTestId('preset-add'));
    expect(screen.getByTestId('model-tab-custom')).toHaveAttribute('aria-selected', 'true');
    const items = providerItems();
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute('data-selected', 'true');
    expect(items[0]).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('settings-field-name')).toHaveValue('我的 DeepSeek');
    expect(screen.getByTestId('settings-field-apikey')).toHaveValue('sk-old-key');
    expect(screen.getByTestId('settings-field-apikey-env')).toHaveValue('DEEPSEEK_API_KEY');
    expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已更新「DeepSeek」');

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );

    expect(bridge.saveConfig).toHaveBeenCalledTimes(1);
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload.map((provider) => provider.name)).toEqual(['我的 DeepSeek', 'Backup']);
    expect(payload[0]).toMatchObject({
      name: '我的 DeepSeek',
      protocol: 'openai-compat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-old-key',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      model: 'deepseek-flash',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
      availableModels: ['deepseek-flash', 'deepseek-v4-pro'],
      contextWindow: 262144,
    });
  });

  it('同 Base URL 的服务没有已保存 Key 时不显示沿用提示', async () => {
    const existing = baseProvider({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
    });
    const bridge = makeBridge({ info: baseInfo({ providers: [existing] }) });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('model-tab-presets'));
    expect(screen.queryByTestId('preset-saved-key-hint')).toBeNull();
    expect(screen.getByTestId('preset-key-hint')).toHaveTextContent(
      '留空时后端读取环境变量 DEEPSEEK_API_KEY',
    );
    expect(screen.getByTestId('preset-add')).toHaveTextContent('保存并设为当前');
  });

  it('推荐预设可拉取厂商最新模型列表：合并远端候选并随保存写入', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [] }) });
    bridge.fetchModels.mockResolvedValueOnce({
      ok: true,
      models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5-preview'],
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    // 未填 Key 时提示且不请求。
    fireEvent.click(screen.getByTestId('preset-refresh-models'));
    expect(screen.getByTestId('preset-fetch-status')).toHaveTextContent('请先填写 API Key');
    expect(bridge.fetchModels).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('preset-apikey'), { target: { value: 'sk-deepseek' } });
    fireEvent.click(screen.getByTestId('preset-refresh-models'));
    await waitFor(() =>
      expect(screen.getByTestId('preset-fetch-status')).toHaveTextContent(
        '已从厂商拉取 3 个模型，共 3 个候选',
      ),
    );
    expect(bridge.fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-deepseek',
      protocol: 'openai-compat',
    });
    expect(presetModels().map((node) => node.getAttribute('data-model'))).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
      'deepseek-v5-preview',
    ]);
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 3 / 3');
    expect(presetModel('deepseek-v5-preview')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByTestId('preset-add'));
    expect(screen.getByTestId('model-tab-custom')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );

    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0]).toMatchObject({
      model: 'deepseek-flash',
      models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5-preview'],
      availableModels: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5-preview'],
    });
  });

  it('拉取失败保留预设列表并提示；取消部分模型后刷新不自动勾选新模型', async () => {
    const bridge = makeBridge({ info: baseInfo({ providers: [] }) });
    bridge.fetchModels.mockResolvedValueOnce({
      ok: false,
      error: '获取模型列表失败（HTTP 401）：invalid key',
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    fireEvent.change(screen.getByTestId('preset-apikey'), { target: { value: 'sk-bad' } });
    fireEvent.click(screen.getByTestId('preset-refresh-models'));
    await waitFor(() =>
      expect(screen.getByTestId('preset-fetch-status')).toHaveTextContent('HTTP 401'),
    );
    expect(screen.getByTestId('preset-fetch-status')).toHaveAttribute('data-kind', 'error');
    expect(presetModels().map((node) => node.getAttribute('data-model'))).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
    ]);

    fireEvent.click(presetModel('deepseek-v4-pro'));
    bridge.fetchModels.mockResolvedValueOnce({
      ok: true,
      models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v5-preview'],
    });
    fireEvent.click(screen.getByTestId('preset-refresh-models'));
    await waitFor(() =>
      expect(screen.getByTestId('preset-fetch-status')).toHaveTextContent(
        '已从厂商拉取 3 个模型，共 3 个候选',
      ),
    );
    expect(presetModels().map((node) => node.getAttribute('data-model'))).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
      'deepseek-v5-preview',
    ]);
    expect(presetModel('deepseek-flash')).toHaveAttribute('aria-checked', 'true');
    expect(presetModel('deepseek-v4-pro')).toHaveAttribute('aria-checked', 'false');
    expect(presetModel('deepseek-v5-preview')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('preset-model-count')).toHaveTextContent('已选择 1 / 3');
  });

  it('已有同 Base URL 的已保存密钥时，Key 留空也能拉取模型列表', async () => {
    const existing = baseProvider({
      name: '我的 DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-old-key',
    });
    const bridge = makeBridge({ info: baseInfo({ providers: [existing] }) });
    bridge.fetchModels.mockResolvedValueOnce({ ok: true, models: ['deepseek-flash', 'deepseek-v6'] });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    fireEvent.click(screen.getByTestId('model-tab-presets'));
    fireEvent.click(screen.getByTestId('preset-refresh-models'));
    await waitFor(() =>
      expect(screen.getByTestId('preset-fetch-status')).toHaveTextContent('已从厂商拉取 2 个模型'),
    );
    expect(bridge.fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-old-key',
      protocol: 'openai-compat',
    });
    expect(presetModel('deepseek-v6')).toHaveAttribute('aria-checked', 'true');
  });

  it('已有服务时默认自定义供应商，可切到推荐预设再切回且保留编辑态', async () => {
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();

    expect(screen.getByTestId('model-tab-custom')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('model-tab-presets')).toHaveAttribute('aria-selected', 'false');
    expect(providerItems()).toHaveLength(1);

    fireEvent.click(screen.getByTestId('model-tab-presets'));
    expect(screen.getByTestId('settings-model-presets')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-provider-list')).toBeNull();

    fireEvent.click(screen.getByTestId('model-tab-custom'));
    expect(providerItems()).toHaveLength(1);
    expect(screen.getByTestId('settings-field-name')).toHaveValue('Reasonix');
  });
});

/* -------------------------------------------------------------------------- */
/* 重新加载配置（config.yaml 全量热重载）                                       */
/* -------------------------------------------------------------------------- */

describe('通用 - 重新加载配置', () => {
  it('成功：按钮 loading 后提示「配置已重新加载」，并重新读取快照刷新弹窗内模型信息', async () => {
    const reloadConfig = vi.fn().mockResolvedValue({
      ok: true,
      model: 'gpt-4o-mini',
      provider: 'Reasonix',
      protocol: 'openai-compat',
      permissionMode: 'acceptEdits',
      subagentsEnabled: false,
    } satisfies ReloadConfigResult);
    setDesktopBridge({ reloadConfig });
    const bridge = makeBridge();
    bridge.getConfig
      .mockResolvedValueOnce(baseInfo())
      .mockResolvedValueOnce(
        baseInfo({ providers: [baseProvider({ model: 'gpt-4o-mini' })] }),
      );
    const { onClose } = renderDialog({ bridge: bridge.bridge });
    await waitFor(() => expect(bridge.getConfig).toHaveBeenCalledTimes(1));

    const button = screen.getByTestId('settings-reload-config');
    expect(button).toHaveTextContent('重新加载配置');
    expect(button).toBeEnabled();
    expect(screen.getByTestId('settings-reload-card')).toHaveTextContent(
      '重新读取 config.yaml（模型服务、审批模式、子智能体、Hooks、MCP 等）并立即生效，不重启应用',
    );

    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-ok')).toHaveTextContent('配置已重新加载'),
    );

    expect(reloadConfig).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('settings-reload-error')).toBeNull();
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expectNoRestartText();
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent('重新加载配置');

    // 成功后重新拉取配置快照：模型偏好页展示最新模型。
    await waitFor(() => expect(bridge.getConfig).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('settings-nav-model-prefs'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-current-model')).toHaveTextContent('gpt-4o-mini'),
    );
  });

  it('失败（409 忙碌）：展示明确错误、不刷新配置，重试成功后可恢复', async () => {
    const reloadConfig = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: '当前有任务正在执行，请等待结束后再保存',
      } satisfies ReloadConfigResult)
      .mockResolvedValueOnce({ ok: true, model: 'm1' } satisfies ReloadConfigResult);
    setDesktopBridge({ reloadConfig });
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge });
    await waitFor(() => expect(bridge.getConfig).toHaveBeenCalledTimes(1));

    const button = screen.getByTestId('settings-reload-config');
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-error')).toHaveTextContent(
        '重新加载失败：当前有任务正在执行，请等待结束后再保存',
      ),
    );

    expect(screen.queryByTestId('settings-reload-ok')).toBeNull();
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent('重新加载配置');
    expect(screen.getByTestId('settings-dialog')).toBeInTheDocument();
    expect(bridge.getConfig).toHaveBeenCalledTimes(1);

    // 再次点击重试成功，错误提示消失。
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-ok')).toHaveTextContent('配置已重新加载'),
    );
    expect(screen.queryByTestId('settings-reload-error')).toBeNull();
    expect(reloadConfig).toHaveBeenCalledTimes(2);
  });

  it('reloadConfig 抛错时展示错误并恢复按钮', async () => {
    const reloadConfig = vi.fn().mockRejectedValueOnce(new Error('IPC 超时'));
    setDesktopBridge({ reloadConfig });
    renderDialog();

    const button = screen.getByTestId('settings-reload-config');
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-error')).toHaveTextContent(
        '重新加载失败：IPC 超时',
      ),
    );

    expect(screen.queryByTestId('settings-reload-ok')).toBeNull();
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent('重新加载配置');
    expect(reloadConfig).toHaveBeenCalledTimes(1);
  });

  it('加载中按钮禁用并显示「正在重新加载…」，连续点击不会重复发起；完成后可再次触发', async () => {
    const pending = deferred<ReloadConfigResult>();
    const reloadConfig = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, model: 'm2' } satisfies ReloadConfigResult);
    setDesktopBridge({ reloadConfig });
    renderDialog();

    const button = screen.getByTestId('settings-reload-config');
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('正在重新加载…');
    expect(button).toHaveAttribute('aria-busy', 'true');

    // 禁用期间连续点击（含事件冒泡）不会重复触发。
    fireEvent.click(button);
    fireEvent.click(button);
    expect(reloadConfig).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({ ok: true, model: 'm2' });
    });
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-ok')).toHaveTextContent('配置已重新加载'),
    );
    expect(reloadConfig).toHaveBeenCalledTimes(1);
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent('重新加载配置');
    expect(button).not.toHaveAttribute('aria-busy', 'true');

    fireEvent.click(button);
    await waitFor(() => expect(reloadConfig).toHaveBeenCalledTimes(2));
  });

  it('桌面 API 不存在（纯浏览器无 bridge）时给出降级提示，不崩溃', async () => {
    Reflect.deleteProperty(window, 'mewcodeDesktop');
    renderDialog();

    const button = screen.getByTestId('settings-reload-config');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-error')).toHaveTextContent(
        '当前环境不支持重新加载配置（桌面壳不可用或版本过旧），请在桌面应用中重试。',
      ),
    );
    expect(screen.queryByTestId('settings-reload-ok')).toBeNull();
    expect(button).toBeEnabled();
    expect(screen.getByTestId('settings-reload-card')).toBeInTheDocument();
  });

  it('bridge 未提供 reloadConfig 且桌面壳不可用时同样降级；桌面壳缺失但 bridge 提供时仍可重载', async () => {
    Reflect.deleteProperty(window, 'mewcodeDesktop');
    const first = renderDialog({ bridge: makeBridge().bridge });
    fireEvent.click(screen.getByTestId('settings-reload-config'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-error')).toHaveTextContent(
        '当前环境不支持重新加载配置（桌面壳不可用或版本过旧），请在桌面应用中重试。',
      ),
    );
    first.unmount();

    // 旧版桌面壳没有 window.mewcodeDesktop.reloadConfig 时，回退到 bridge 传进来的实现。
    const bridgeReload = vi.fn().mockResolvedValue({ ok: true, model: 'm3' });
    renderDialog({ bridge: makeBridge({ overrides: { reloadConfig: bridgeReload } }).bridge });
    fireEvent.click(screen.getByTestId('settings-reload-config'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-reload-ok')).toHaveTextContent('配置已重新加载'),
    );
    expect(bridgeReload).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 设置搜索                                                                     */
/* -------------------------------------------------------------------------- */

describe('设置搜索', () => {
  it('按标签与关键词过滤导航，并临时展示第一条匹配面板', () => {
    renderDialog();
    const search = screen.getByTestId('settings-search');

    fireEvent.change(search, { target: { value: '用量' } });
    expect(screen.getByTestId('settings-nav-usage')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-general')).toBeNull();
    expect(screen.getByTestId('settings-panel-usage')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-panel-general')).toBeNull();

    // 英文关键词 keyboard 命中快捷键。
    fireEvent.change(search, { target: { value: 'keyboard' } });
    expect(screen.getByTestId('settings-nav-shortcuts')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-usage')).toBeNull();
    expect(screen.getByTestId('settings-panel-shortcuts')).toBeInTheDocument();

    // 主题命中外观。
    fireEvent.change(search, { target: { value: '主题' } });
    expect(screen.getByTestId('settings-nav-appearance')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-shortcuts')).toBeNull();
    expect(screen.getByTestId('settings-panel-appearance')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: '不存在的设置项xyz' } });
    expect(screen.getByTestId('settings-search-empty')).toHaveTextContent('没有匹配的设置项');
    expect(screen.queryByTestId('settings-nav-general')).toBeNull();

    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByTestId('settings-nav-general')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-about')).toBeInTheDocument();
    expect(screen.getByTestId('settings-panel-general')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-search-empty')).toBeNull();
  });

  it('点击搜索后的导航项会切换面板并保留搜索词', () => {
    renderDialog();
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: '诊断' } });
    // 日志与诊断都带“诊断”关键词。
    expect(screen.getByTestId('settings-nav-logs')).toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-diagnostics')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-nav-diagnostics'));
    expect(screen.getByTestId('settings-panel-diagnostics')).toBeInTheDocument();
    expect(screen.getByTestId('settings-search')).toHaveValue('诊断');
  });
});

/* -------------------------------------------------------------------------- */
/* 测试文件自检                                                                 */
/* -------------------------------------------------------------------------- */

describe('测试夹具自检', () => {
  it('baseProvider 满足校验要求，方便定位失败原因', () => {
    const provider = baseProvider();
    expect(provider.name).toBe('Reasonix');
    expect(provider.baseUrl.startsWith('https://')).toBe(true);
    expect(provider.apiKey).not.toBe('');
    expect(provider.model).not.toBe('');
  });
});

/* -------------------------------------------------------------------------- */
/* 模型服务 - 系统钥匙串凭据                                                    */
/* -------------------------------------------------------------------------- */

describe('模型服务 - 系统钥匙串凭据', () => {
  const storedInfo = (stored: string[] = ['Reasonix']) => ({
    ok: true as const,
    backend: 'dpapi' as const,
    available: true,
    stored,
  });

  it('已存在钥匙串密钥：回显状态文案，留空 API Key 可保存且不调 PUT', async () => {
    credentialMocks.listCredentials.mockResolvedValue(storedInfo());
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider({ apiKey: '', apiKeyStored: true })] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    await waitFor(() =>
      expect(screen.getByTestId('settings-stored-key-status')).toHaveTextContent(
        '已保存到系统钥匙串，重启/热重载后生效。',
      ),
    );
    expect(screen.getByTestId('settings-credential-row')).toBeInTheDocument();
    expect(screen.getByTestId('settings-remove-stored-key')).toHaveTextContent('移除已保存密钥');
    expect(screen.queryByTestId('settings-credentials-error')).toBeNull();
    expect(screen.getByTestId('settings-field-apikey')).toHaveValue('');

    fireEvent.change(screen.getByTestId('settings-field-context'), { target: { value: '64000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    expect(credentialMocks.putCredential).not.toHaveBeenCalled();
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0]).toMatchObject({
      name: 'Reasonix',
      apiKey: '',
      apiKeyStored: true,
      contextWindow: 64000,
    });
  });

  it('回退加密文件后端时状态文案说明后端加密文件', async () => {
    credentialMocks.listCredentials.mockResolvedValue({
      ok: true,
      backend: 'file',
      available: false,
      stored: ['Reasonix'],
    });
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider({ apiKey: '', apiKeyStored: true })] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    await waitFor(() =>
      expect(screen.getByTestId('settings-stored-key-status')).toHaveTextContent(
        '已保存到后端加密文件（系统钥匙串不可用），重启/热重载后生效。',
      ),
    );
  });

  it('PUT 失败时中止保存、展示错误且不调用 saveConfig', async () => {
    credentialMocks.putCredential.mockRejectedValue(
      new Error('保存 API Key 到系统钥匙串失败：HTTP 500：钥匙串写入失败'),
    );
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    fireEvent.change(screen.getByTestId('settings-field-context'), { target: { value: '64000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
        '保存 API Key 到系统钥匙串失败：HTTP 500：钥匙串写入失败',
      ),
    );
    expect(credentialMocks.putCredential).toHaveBeenCalledWith('Reasonix', 'sk-test');
    expect(bridge.saveConfig).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-save')).toBeEnabled();
  });

  it('PUT 成功但 stored 未包含该服务时中止保存并提示', async () => {
    credentialMocks.putCredential.mockResolvedValue({
      ok: true,
      provider: 'Reasonix',
      backend: 'dpapi',
      available: true,
      stored: [],
    });
    const bridge = makeBridge();
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    fireEvent.change(screen.getByTestId('settings-field-context'), { target: { value: '64000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
        '未能写入系统钥匙串，已中止保存',
      ),
    );
    expect(bridge.saveConfig).not.toHaveBeenCalled();
  });

  it('非法服务名称：不调 PUT，回退明文保存并在提示与名称提示中警告', async () => {
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider({ name: '我的 服务', apiKey: 'sk-plain' })] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    expect(screen.getByTestId('settings-name-hint')).toHaveTextContent(
      '当前名称无法作为系统钥匙串标识',
    );
    fireEvent.change(screen.getByTestId('settings-field-context'), { target: { value: '64000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    expect(credentialMocks.putCredential).not.toHaveBeenCalled();
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0]).toMatchObject({
      name: '我的 服务',
      apiKey: 'sk-plain',
      contextWindow: 64000,
    });
    expect(payload[0].apiKeyStored).toBeUndefined();
    expect(screen.getByTestId('settings-model-saved')).toHaveTextContent(
      '明文保存在本机配置文件',
    );
  });

  it('移除已保存密钥：DELETE 后同步状态，未补填 Key 时保存被拦截并提示', async () => {
    credentialMocks.listCredentials.mockResolvedValue(storedInfo());
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider({ apiKey: '', apiKeyStored: true })] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    await waitFor(() =>
      expect(screen.getByTestId('settings-stored-key-status')).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByTestId('settings-remove-stored-key'));
    await waitFor(() => expect(credentialMocks.deleteCredential).toHaveBeenCalledWith('Reasonix'));
    await waitFor(() => expect(screen.queryByTestId('settings-credential-row')).toBeNull());
    expect(screen.getByTestId('settings-model-saved')).toHaveTextContent(
      '已从系统钥匙串移除「Reasonix」的密钥',
    );
    expect(screen.getByTestId('settings-model-saved')).toHaveTextContent(
      '重新加载配置会因缺少密钥而失败',
    );
    expect(screen.getByTestId('settings-save')).toBeEnabled();

    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-error')).toHaveTextContent(
        '服务“Reasonix”：API Key 不能为空',
      ),
    );
    expect(bridge.saveConfig).not.toHaveBeenCalled();
  });

  it('有 apiKeyEnv 且 Key 留空：不调 PUT，按 env 保存', async () => {
    const bridge = makeBridge({
      info: baseInfo({
        providers: [baseProvider({ apiKey: '', apiKeyEnv: 'REASONIX_API_KEY' })],
      }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    fireEvent.change(screen.getByTestId('settings-field-context'), { target: { value: '64000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    expect(credentialMocks.putCredential).not.toHaveBeenCalled();
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0]).toMatchObject({
      apiKey: '',
      apiKeyEnv: 'REASONIX_API_KEY',
      contextWindow: 64000,
    });
    expect(payload[0].apiKeyStored).toBeUndefined();
  });

  it('凭据接口不可用：退回 YAML apiKeyStored 标记保存，并提示状态未同步', async () => {
    credentialMocks.listCredentials.mockRejectedValue(new Error('请求失败：HTTP 404'));
    const bridge = makeBridge({
      info: baseInfo({ providers: [baseProvider({ apiKey: '', apiKeyStored: true })] }),
    });
    renderDialog({ bridge: bridge.bridge, initialSection: 'model' });
    await waitForEditor();
    await waitFor(() =>
      expect(screen.getByTestId('settings-credentials-error')).toHaveTextContent(
        '无法读取系统钥匙串状态',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('settings-stored-key-status')).toHaveTextContent(
        '已保存密钥（系统钥匙串状态未同步）',
      ),
    );
    fireEvent.change(screen.getByTestId('settings-field-context'), { target: { value: '64000' } });
    fireEvent.click(screen.getByTestId('settings-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-model-saved')).toHaveTextContent('已保存并生效'),
    );
    expect(credentialMocks.putCredential).not.toHaveBeenCalled();
    const payload = bridge.saveConfig.mock.calls[0][0] as DesktopProvider[];
    expect(payload[0]).toMatchObject({ apiKey: '', apiKeyStored: true });
  });
});
