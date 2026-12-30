import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  installPluginFromPath,
  installPluginFromZip,
  listPlugins,
  togglePlugin,
  uninstallPlugin,
  type PluginInfo,
} from '../lib/api';
import { PluginsSettings } from './PluginsSettings';

vi.mock('../lib/api', () => ({
  listPlugins: vi.fn(),
  installPluginFromPath: vi.fn(),
  installPluginFromZip: vi.fn(),
  togglePlugin: vi.fn(),
  uninstallPlugin: vi.fn(),
}));

const makePlugin = (overrides: Partial<PluginInfo> = {}): PluginInfo => ({
  name: 'hello-plugin',
  version: '1.2.0',
  description: '一个用于演示的示例插件',
  enabled: true,
  skills: ['greet'],
  commands: ['/hello'],
  agents: ['helper'],
  hooks: 2,
  mcpServers: ['demo-mcp'],
  ...overrides,
});

const mockList = vi.mocked(listPlugins);
const mockToggle = vi.mocked(togglePlugin);
const mockUninstall = vi.mocked(uninstallPlugin);
const mockInstallPath = vi.mocked(installPluginFromPath);
const mockInstallZip = vi.mocked(installPluginFromZip);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('PluginsSettings', () => {
  it('加载中展示 loading，加载完成后展示插件卡片与组件摘要', async () => {
    let resolveList: (plugins: PluginInfo[]) => void = () => {};
    mockList.mockReturnValue(
      new Promise<PluginInfo[]>((resolve) => {
        resolveList = resolve;
      }),
    );

    render(<PluginsSettings />);
    expect(screen.getByTestId('plugins-loading')).toBeInTheDocument();
    expect(screen.getByText('正在加载插件列表…')).toBeInTheDocument();

    resolveList([
      makePlugin({
        name: 'hello-plugin',
        installedAt: '2026-12-28T10:00:00Z',
        source: 'local',
      }),
      makePlugin({
        name: 'bare-plugin',
        version: '',
        description: '',
        enabled: false,
        skills: [],
        commands: [],
        agents: [],
        hooks: 0,
        mcpServers: [],
      }),
      makePlugin({ name: 'broken-plugin', error: 'skill 目录缺少 SKILL.md' }),
    ]);

    const card = await screen.findByTestId('plugin-card-hello-plugin');
    expect(within(card).getByText('hello-plugin')).toBeInTheDocument();
    expect(within(card).getByText('v1.2.0')).toBeInTheDocument();
    expect(within(card).getByText('已启用')).toBeInTheDocument();
    expect(within(card).getByText('一个用于演示的示例插件')).toBeInTheDocument();

    const summary = within(card).getByTestId('plugin-summary-hello-plugin');
    expect(summary).toHaveTextContent('技能 1');
    expect(summary).toHaveTextContent('greet');
    expect(summary).toHaveTextContent('命令 1');
    expect(summary).toHaveTextContent('/hello');
    expect(summary).toHaveTextContent('智能体 1');
    expect(summary).toHaveTextContent('helper');
    expect(summary).toHaveTextContent('MCP 服务器 1');
    expect(summary).toHaveTextContent('demo-mcp');
    expect(summary).toHaveTextContent('Hooks 2');
    expect(card).toHaveTextContent('来源：local');
    expect(card).toHaveTextContent('安装于：2026-12-28T10:00:00Z');

    const toggle = screen.getByTestId('plugin-toggle-hello-plugin');
    expect(toggle).toHaveAttribute('role', 'switch');
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    const bare = screen.getByTestId('plugin-card-bare-plugin');
    expect(within(bare).getByText('未标注版本')).toBeInTheDocument();
    expect(within(bare).getByText('已禁用')).toBeInTheDocument();
    expect(within(bare).getByTestId('plugin-summary-bare-plugin')).toHaveTextContent(
      '未声明 skills / commands / agents / hooks / MCP 组件',
    );
    expect(screen.getByTestId('plugin-toggle-bare-plugin')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(bare).queryByTestId('plugin-error-bare-plugin')).toBeNull();

    const broken = screen.getByTestId('plugin-card-broken-plugin');
    expect(within(broken).getByTestId('plugin-error-broken-plugin')).toHaveTextContent(
      'skill 目录缺少 SKILL.md',
    );
    expect(broken).toHaveClass('has-error');

    expect(screen.getByText('已安装 3 个插件')).toBeInTheDocument();
    expect(screen.getByTestId('plugins-refresh')).toBeEnabled();
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  it('空列表展示空态，刷新按钮重新拉取列表', async () => {
    mockList.mockResolvedValueOnce([]).mockResolvedValueOnce([makePlugin()]);

    render(<PluginsSettings />);
    expect(await screen.findByTestId('plugins-empty')).toHaveTextContent('还没有安装插件');
    expect(screen.queryByTestId('plugins-list')).toBeNull();

    fireEvent.click(screen.getByTestId('plugins-refresh'));
    expect(await screen.findByTestId('plugin-card-hello-plugin')).toBeInTheDocument();
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('plugins-empty')).toBeNull();
  });

  it('切换开关调用 togglePlugin 并更新卡片与成功消息', async () => {
    const plugin = makePlugin();
    mockList.mockResolvedValue([plugin]);
    mockToggle.mockResolvedValueOnce({ ...plugin, enabled: false });

    render(<PluginsSettings />);
    await screen.findByTestId('plugin-card-hello-plugin');

    fireEvent.click(screen.getByTestId('plugin-toggle-hello-plugin'));
    await waitFor(() => expect(mockToggle).toHaveBeenCalledWith('hello-plugin', false));

    const toggle = screen.getByTestId('plugin-toggle-hello-plugin');
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(screen.getByTestId('plugin-card-hello-plugin')).toHaveTextContent('已禁用');
    const message = screen.getByTestId('plugins-message');
    expect(message).toHaveAttribute('data-kind', 'success');
    expect(message).toHaveTextContent('已禁用插件 hello-plugin');
    expect(screen.queryByTestId('plugins-load-error')).toBeNull();
  });

  it('切换失败时在 plugins-message 展示后端错误', async () => {
    mockList.mockResolvedValue([makePlugin()]);
    mockToggle.mockRejectedValueOnce(new Error('切换插件状态失败：插件目录不可写（io_error）'));

    render(<PluginsSettings />);
    await screen.findByTestId('plugin-card-hello-plugin');

    fireEvent.click(screen.getByTestId('plugin-toggle-hello-plugin'));
    const message = await screen.findByTestId('plugins-message');
    expect(message).toHaveAttribute('data-kind', 'error');
    expect(message).toHaveAttribute('role', 'alert');
    expect(message).toHaveTextContent('切换插件状态失败：插件目录不可写（io_error）');
    // 切换失败不移除卡片，开关保持原值。
    expect(screen.getByTestId('plugin-toggle-hello-plugin')).toHaveAttribute('aria-checked', 'true');
  });

  it('卸载调用 uninstallPlugin：成功后移除卡片并提示，失败时保留卡片并报错', async () => {
    mockList.mockResolvedValue([makePlugin(), makePlugin({ name: 'second-plugin' })]);
    mockUninstall
      .mockRejectedValueOnce(new Error('卸载插件失败：目录被占用（io_error）'))
      .mockResolvedValueOnce({ ok: true, name: 'hello-plugin', removed: true });

    render(<PluginsSettings />);
    await screen.findByTestId('plugin-card-hello-plugin');

    // 第一次卸载失败：卡片保留、错误消息展示。
    fireEvent.click(screen.getByTestId('plugin-uninstall-hello-plugin'));
    await waitFor(() => expect(mockUninstall).toHaveBeenCalledWith('hello-plugin'));
    const failed = await screen.findByTestId('plugins-message');
    expect(failed).toHaveAttribute('data-kind', 'error');
    expect(failed).toHaveTextContent('卸载插件失败：目录被占用（io_error）');
    expect(screen.getByTestId('plugin-card-hello-plugin')).toBeInTheDocument();

    // 第二次卸载成功：卡片移除、成功消息展示。
    fireEvent.click(screen.getByTestId('plugin-uninstall-hello-plugin'));
    await waitFor(() =>
      expect(screen.queryByTestId('plugin-card-hello-plugin')).not.toBeInTheDocument(),
    );
    const done = screen.getByTestId('plugins-message');
    expect(done).toHaveAttribute('data-kind', 'success');
    expect(done).toHaveTextContent('已卸载插件 hello-plugin');
    expect(screen.getByTestId('plugin-card-second-plugin')).toBeInTheDocument();
    expect(mockUninstall).toHaveBeenCalledTimes(2);
  });

  it('本地路径安装：先经安全确认再调用 installPluginFromPath（trusted:true），新插件加入列表并清空输入', async () => {
    mockList.mockResolvedValue([]);
    mockInstallPath.mockResolvedValueOnce(
      makePlugin({ name: 'demo-plugin', version: '0.3.0', enabled: true }),
    );

    render(<PluginsSettings />);
    await screen.findByTestId('plugins-empty');

    fireEvent.change(screen.getByTestId('plugin-install-path'), {
      target: { value: '  /home/me/plugins-src/demo-plugin  ' },
    });
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));

    // 确认前不调用安装接口，只展示安全确认步骤。
    expect(mockInstallPath).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('plugin-install-confirm-dialog');
    expect(dialog).toHaveAttribute('role', 'alertdialog');
    expect(dialog).toHaveTextContent('插件可执行任意命令、启动任意进程（Hooks/MCP），仅安装可信来源');
    expect(dialog).toHaveTextContent('/home/me/plugins-src/demo-plugin');
    expect(screen.getByTestId('plugin-install-confirm')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-install-cancel')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('plugin-install-confirm'));

    await waitFor(() =>
      expect(mockInstallPath).toHaveBeenCalledWith('/home/me/plugins-src/demo-plugin', {
        replace: false,
        trusted: true,
      }),
    );
    expect(await screen.findByTestId('plugin-card-demo-plugin')).toBeInTheDocument();
    expect(screen.getByTestId('plugins-message')).toHaveTextContent(
      '已安装插件 demo-plugin（v0.3.0）',
    );
    expect(screen.getByTestId('plugin-install-path')).toHaveValue('');
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    expect(screen.queryByTestId('plugins-empty')).toBeNull();

    // 勾选覆盖后再次安装：仍需确认，replace 与 trusted 同时透传为 true。
    mockInstallPath.mockResolvedValueOnce(
      makePlugin({ name: 'demo-plugin', version: '0.4.0', enabled: true }),
    );
    fireEvent.click(screen.getByTestId('plugin-install-replace'));
    expect(screen.getByTestId('plugin-install-replace')).toBeChecked();
    fireEvent.change(screen.getByTestId('plugin-install-path'), {
      target: { value: '/home/me/plugins-src/demo-plugin' },
    });
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    expect(mockInstallPath).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('plugin-install-confirm-dialog')).toHaveTextContent(
      '将覆盖同名插件',
    );
    fireEvent.click(screen.getByTestId('plugin-install-confirm'));
    await waitFor(() =>
      expect(mockInstallPath).toHaveBeenLastCalledWith('/home/me/plugins-src/demo-plugin', {
        replace: true,
        trusted: true,
      }),
    );
    // 同名插件更新而不是重复添加。
    await waitFor(() =>
      expect(screen.getByTestId('plugin-card-demo-plugin')).toHaveTextContent('v0.4.0'),
    );
    expect(screen.getAllByTestId(/^plugin-card-/)).toHaveLength(1);
  });

  it('路径为空时点击安装给出本地错误提示且不调用 API、不进入确认步骤', async () => {
    mockList.mockResolvedValue([]);
    render(<PluginsSettings />);
    await screen.findByTestId('plugins-empty');

    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    const message = screen.getByTestId('plugins-message');
    expect(message).toHaveAttribute('data-kind', 'error');
    expect(message).toHaveTextContent('请输入插件目录或 zip 文件的路径');
    expect(mockInstallPath).not.toHaveBeenCalled();
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();

    fireEvent.click(screen.getByTestId('plugin-install-zip-btn'));
    expect(screen.getByTestId('plugins-message')).toHaveTextContent('请先选择要上传的 .zip 插件包');
    expect(mockInstallZip).not.toHaveBeenCalled();
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
  });

  it('选择 zip 文件后先确认再上传安装：trusted:true 透传；失败时展示错误', async () => {
    mockList.mockResolvedValue([]);
    const file = new File(['PK\x03\x04zip'], 'demo-plugin.zip', { type: 'application/zip' });
    mockInstallZip.mockResolvedValueOnce(
      makePlugin({ name: 'zip-plugin', version: '2.0.0', enabled: true }),
    );

    render(<PluginsSettings />);
    await screen.findByTestId('plugins-empty');

    const input = screen.getByTestId('plugin-install-zip');
    expect(input).toHaveAttribute('type', 'file');
    expect(input).toHaveAttribute('accept', '.zip');

    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.click(screen.getByTestId('plugin-install-zip-btn'));

    // 未确认前不上传。
    expect(mockInstallZip).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('plugin-install-confirm-dialog');
    expect(dialog).toHaveTextContent('上传 zip 插件包「demo-plugin.zip」');
    expect(dialog).toHaveTextContent('插件可执行任意命令、启动任意进程（Hooks/MCP），仅安装可信来源');
    fireEvent.click(screen.getByTestId('plugin-install-confirm'));

    await waitFor(() =>
      expect(mockInstallZip).toHaveBeenCalledWith(file, { replace: false, trusted: true }),
    );
    expect(await screen.findByTestId('plugin-card-zip-plugin')).toBeInTheDocument();
    expect(screen.getByTestId('plugins-message')).toHaveTextContent(
      '已安装插件 zip-plugin（v2.0.0）',
    );
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();

    // 上传失败：错误消息展示，列表不变。
    const badFile = new File(['bad'], 'bad.zip', { type: 'application/zip' });
    mockInstallZip.mockRejectedValueOnce(
      new Error('安装插件失败：插件包超过 20 MiB 上限（too_large）'),
    );
    fireEvent.change(screen.getByTestId('plugin-install-zip'), {
      target: { files: [badFile] },
    });
    fireEvent.click(screen.getByTestId('plugin-install-replace'));
    expect(screen.getByTestId('plugin-install-replace')).toBeChecked();
    fireEvent.click(screen.getByTestId('plugin-install-zip-btn'));
    fireEvent.click(screen.getByTestId('plugin-install-confirm'));

    await waitFor(() =>
      expect(mockInstallZip).toHaveBeenLastCalledWith(badFile, { replace: true, trusted: true }),
    );
    const message = await screen.findByTestId('plugins-message');
    expect(message).toHaveAttribute('data-kind', 'error');
    expect(message).toHaveTextContent('安装插件失败：插件包超过 20 MiB 上限（too_large）');
    expect(screen.getAllByTestId(/^plugin-card-/)).toHaveLength(1);
    // 失败后确认步骤关闭，输入保留以便重试或修改。
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
  });

  it('取消安全确认：不调用安装接口、不改变输入，且修改目标后需重新确认', async () => {
    mockList.mockResolvedValue([]);
    render(<PluginsSettings />);
    await screen.findByTestId('plugins-empty');

    fireEvent.change(screen.getByTestId('plugin-install-path'), {
      target: { value: '/home/me/plugins-src/demo-plugin' },
    });
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    expect(screen.getByTestId('plugin-install-confirm-dialog')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('plugin-install-cancel'));
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    expect(mockInstallPath).not.toHaveBeenCalled();
    expect(screen.getByTestId('plugin-install-path')).toHaveValue(
      '/home/me/plugins-src/demo-plugin',
    );

    // 修改路径后旧的确认失效，必须重新点击安装并确认。
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    expect(screen.getByTestId('plugin-install-confirm-dialog')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('plugin-install-path'), {
      target: { value: '/home/me/plugins-src/other-plugin' },
    });
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    fireEvent.click(screen.getByTestId('plugin-install-replace'));
    // 切换覆盖选项同样要求重新确认。
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    fireEvent.click(screen.getByTestId('plugin-install-cancel'));
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    expect(mockInstallPath).not.toHaveBeenCalled();

    // zip 上传同样可取消。
    const file = new File(['PK'], 'demo.zip', { type: 'application/zip' });
    fireEvent.change(screen.getByTestId('plugin-install-zip'), { target: { files: [file] } });
    fireEvent.click(screen.getByTestId('plugin-install-zip-btn'));
    expect(screen.getByTestId('plugin-install-confirm-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plugin-install-cancel'));
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    expect(mockInstallZip).not.toHaveBeenCalled();
  });

  it('后端返回 trust_required 时在 plugins-message 展示安全提示并关闭确认步骤', async () => {
    mockList.mockResolvedValue([]);
    mockInstallPath.mockRejectedValueOnce(
      new Error('安装插件失败：安装插件需要显式确认 trusted=true（trust_required）'),
    );

    render(<PluginsSettings />);
    await screen.findByTestId('plugins-empty');

    fireEvent.change(screen.getByTestId('plugin-install-path'), {
      target: { value: '/home/me/plugins-src/untrusted-plugin' },
    });
    fireEvent.click(screen.getByTestId('plugin-install-dir-btn'));
    fireEvent.click(screen.getByTestId('plugin-install-confirm'));

    await waitFor(() =>
      expect(mockInstallPath).toHaveBeenCalledWith('/home/me/plugins-src/untrusted-plugin', {
        replace: false,
        trusted: true,
      }),
    );
    const message = await screen.findByTestId('plugins-message');
    expect(message).toHaveAttribute('data-kind', 'error');
    expect(message).toHaveAttribute('role', 'alert');
    expect(message).toHaveTextContent('仅安装可信来源');
    expect(message).toHaveTextContent('trust_required');
    expect(screen.queryByTestId('plugin-install-confirm-dialog')).toBeNull();
    expect(screen.queryByTestId('plugins-list')).toBeNull();
  });

  it('列表加载失败展示错误态，点击重试后恢复', async () => {
    mockList
      .mockRejectedValueOnce(new Error('读取插件列表失败：读取插件目录失败（io_error）'))
      .mockResolvedValueOnce([makePlugin()]);

    render(<PluginsSettings />);
    const errorState = await screen.findByTestId('plugins-error');
    expect(errorState).toHaveAttribute('role', 'alert');
    expect(errorState).toHaveTextContent('插件列表加载失败');
    expect(errorState).toHaveTextContent('读取插件列表失败：读取插件目录失败（io_error）');
    expect(screen.queryByTestId('plugins-empty')).toBeNull();

    fireEvent.click(screen.getByTestId('plugins-retry'));
    expect(await screen.findByTestId('plugin-card-hello-plugin')).toBeInTheDocument();
    expect(screen.queryByTestId('plugins-error')).toBeNull();
    expect(mockList).toHaveBeenCalledTimes(2);
  });
});
