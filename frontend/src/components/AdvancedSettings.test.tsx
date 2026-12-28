import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdvancedSettingsPanel, type AdvancedSettingsProps } from './AdvancedSettings';
import { getCurrentConfig, type CurrentConfig } from '../lib/api';
import type { AdvancedConfigPatch, DesktopBridge, ReloadConfigResult } from '../types/desktop';

// 只替换配置读取；面板对 api 的其余依赖均为类型（编译期擦除）。
vi.mock('../lib/api', () => ({
  getCurrentConfig: vi.fn(),
}));

const mockedGetCurrentConfig = vi.mocked(getCurrentConfig);

const MIB = 1024 * 1024;
const WORKSPACE_BYTES = 500 * MIB; // 524_288_000
const SESSION_BYTES = 200 * MIB; // 209_715_200

function makeConfig(overrides: Partial<CurrentConfig> = {}): CurrentConfig {
  return {
    subagentsEnabled: true,
    coordinatorMode: false,
    forkEnabled: true,
    mcpServers: [],
    hooks: [],
    sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
    attachments: { maxWorkspaceBytes: WORKSPACE_BYTES, maxSessionBytes: SESSION_BYTES },
    ...overrides,
  };
}

function makeBridge(result: ReloadConfigResult = { ok: true }) {
  const saveAdvancedConfig = vi.fn(
    async (_patch: AdvancedConfigPatch): Promise<ReloadConfigResult> => result,
  );
  const bridge: DesktopBridge = { saveAdvancedConfig };
  return { bridge, saveAdvancedConfig };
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

function renderPanel(overrides: Partial<AdvancedSettingsProps> = {}) {
  return render(
    <AdvancedSettingsPanel
      section="mcp"
      subagentsEnabled
      coordinatorMode={false}
      forkEnabled
      {...overrides}
    />,
  );
}

beforeEach(() => {
  mockedGetCurrentConfig.mockReset();
  mockedGetCurrentConfig.mockResolvedValue(makeConfig());
});

/* -------------------------------------------------------------------------- */
/* 智能体开关（agents）                                                        */
/* -------------------------------------------------------------------------- */

describe('智能体开关（agents）', () => {
  it('子智能体关闭时，协调者与会话分叉显示关闭且不可用', async () => {
    const onSetAgentSettings = vi.fn();
    renderPanel({
      section: 'agents',
      subagentsEnabled: false,
      coordinatorMode: false,
      forkEnabled: true,
      onSetAgentSettings,
    });
    const subagents = await screen.findByTestId('settings-subagents-switch');
    const coordinator = screen.getByTestId('settings-coordinator-switch');
    const fork = screen.getByTestId('settings-fork-switch');

    expect(screen.getByRole('switch', { name: '子智能体' })).toBe(subagents);
    expect(subagents).toHaveAttribute('aria-checked', 'false');
    expect(subagents).toBeEnabled();
    expect(coordinator).toHaveAttribute('aria-checked', 'false');
    expect(coordinator).toBeDisabled();
    expect(fork).toHaveAttribute('aria-checked', 'false');
    expect(fork).toBeDisabled();
    expect(screen.getByTestId('settings-coordinator-hint')).toHaveTextContent('子智能体已关闭');

    fireEvent.click(coordinator);
    fireEvent.click(fork);
    expect(onSetAgentSettings).not.toHaveBeenCalled();
  });

  it('协调者开启时，会话分叉显示关闭且不可用', async () => {
    const onSetAgentSettings = vi.fn();
    renderPanel({
      section: 'agents',
      subagentsEnabled: true,
      coordinatorMode: true,
      forkEnabled: true,
      onSetAgentSettings,
    });
    const subagents = await screen.findByTestId('settings-subagents-switch');
    const coordinator = screen.getByTestId('settings-coordinator-switch');
    const fork = screen.getByTestId('settings-fork-switch');

    expect(subagents).toHaveAttribute('aria-checked', 'true');
    expect(coordinator).toHaveAttribute('aria-checked', 'true');
    expect(coordinator).toBeEnabled();
    expect(fork).toHaveAttribute('aria-checked', 'false');
    expect(fork).toBeDisabled();
    expect(screen.getByTestId('settings-fork-hint')).toHaveTextContent('协调者模式已开启');

    fireEvent.click(fork);
    expect(onSetAgentSettings).not.toHaveBeenCalled();
  });

  it('点击开关按字段发送最小 patch，且回调完成前不做乐观更新', async () => {
    const onSetAgentSettings = vi.fn().mockResolvedValue(undefined);
    renderPanel({
      section: 'agents',
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
      onSetAgentSettings,
    });
    const subagents = await screen.findByTestId('settings-subagents-switch');
    const coordinator = screen.getByTestId('settings-coordinator-switch');
    const fork = screen.getByTestId('settings-fork-switch');

    fireEvent.click(fork);
    await waitFor(() => expect(onSetAgentSettings).toHaveBeenNthCalledWith(1, { forkEnabled: false }));
    await waitFor(() => expect(fork).toBeEnabled());
    // 面板不乐观更新：生效值仍以 props 为准。
    expect(fork).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(coordinator);
    await waitFor(() => expect(onSetAgentSettings).toHaveBeenNthCalledWith(2, { coordinatorMode: true }));
    await waitFor(() => expect(coordinator).toBeEnabled());
    expect(coordinator).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(subagents);
    await waitFor(() => expect(onSetAgentSettings).toHaveBeenNthCalledWith(3, { subagentsEnabled: false }));
    await waitFor(() => expect(subagents).toBeEnabled());
    expect(subagents).toHaveAttribute('aria-checked', 'true');
    expect(onSetAgentSettings).toHaveBeenCalledTimes(3);
  });

  it('回调未完成时禁用三个开关，防止重复提交', async () => {
    const gate = deferred<void>();
    const onSetAgentSettings = vi.fn(() => gate.promise);
    renderPanel({
      section: 'agents',
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
      onSetAgentSettings,
    });
    const subagents = await screen.findByTestId('settings-subagents-switch');
    const coordinator = screen.getByTestId('settings-coordinator-switch');
    const fork = screen.getByTestId('settings-fork-switch');

    fireEvent.click(fork);
    await waitFor(() => expect(onSetAgentSettings).toHaveBeenCalledWith({ forkEnabled: false }));
    await waitFor(() => expect(fork).toBeDisabled());
    expect(subagents).toBeDisabled();
    expect(coordinator).toBeDisabled();

    fireEvent.click(subagents);
    expect(onSetAgentSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      gate.resolve(undefined);
      await gate.promise;
    });
    await waitFor(() => expect(fork).toBeEnabled());
    expect(subagents).toBeEnabled();
    expect(coordinator).toBeEnabled();
    expect(fork).toHaveAttribute('aria-checked', 'true');
  });

  it('回调失败时显示错误并恢复开关可用', async () => {
    const onSetAgentSettings = vi.fn().mockRejectedValue(new Error('切换智能体开关失败：后端忙碌'));
    renderPanel({
      section: 'agents',
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
      onSetAgentSettings,
    });
    const fork = await screen.findByTestId('settings-fork-switch');
    fireEvent.click(fork);

    const error = await screen.findByTestId('settings-agents-error');
    expect(error).toHaveTextContent('后端忙碌');
    expect(fork).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(fork).toBeEnabled());
    expect(screen.queryByTestId('settings-advanced-feedback')).toBeNull();
  });

  it('缺少 onSetAgentSettings 时提示无法切换且不发起调用', async () => {
    renderPanel({
      section: 'agents',
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
    });
    const fork = await screen.findByTestId('settings-fork-switch');
    fireEvent.click(fork);
    expect(await screen.findByTestId('settings-agents-error')).toHaveTextContent(
      '当前环境不支持切换智能体开关',
    );
    expect(fork).toHaveAttribute('aria-checked', 'true');
    expect(fork).toBeEnabled();
  });

  it('configured 与生效值不一致时展示提示，一致时不展示', async () => {
    mockedGetCurrentConfig.mockResolvedValueOnce(
      makeConfig({
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: false,
        configured: { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true },
      }),
    );
    const first = renderPanel({ section: 'agents', forkEnabled: false });
    const mismatch = await screen.findByTestId('settings-agents-configured-mismatch');
    expect(mismatch).toHaveTextContent('已持久化的配置');
    expect(mismatch).toHaveTextContent('与当前生效值不同');
    first.unmount();

    mockedGetCurrentConfig.mockResolvedValueOnce(
      makeConfig({
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: true,
        configured: { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true },
      }),
    );
    renderPanel({ section: 'agents' });
    await screen.findByTestId('settings-fork-switch');
    expect(screen.queryByTestId('settings-agents-configured-mismatch')).toBeNull();
  });

  it('联动规则推导出的差异不算配置漂移，不展示提示', async () => {
    mockedGetCurrentConfig.mockResolvedValueOnce(
      makeConfig({
        subagentsEnabled: false,
        coordinatorMode: false,
        forkEnabled: false,
        configured: { subagentsEnabled: false, coordinatorMode: true, forkEnabled: true },
      }),
    );
    renderPanel({
      section: 'agents',
      subagentsEnabled: false,
      coordinatorMode: false,
      forkEnabled: false,
    });
    await screen.findByTestId('settings-subagents-switch');
    expect(screen.queryByTestId('settings-agents-configured-mismatch')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* MCP 服务（mcp）                                                             */
/* -------------------------------------------------------------------------- */

describe('MCP 服务（mcp）', () => {
  it('先展示加载态，随后回填已有 MCP 服务', async () => {
    const gate = deferred<CurrentConfig>();
    mockedGetCurrentConfig.mockReturnValueOnce(gate.promise);
    renderPanel({ section: 'mcp' });
    expect(screen.getByTestId('settings-advanced-loading')).toHaveTextContent('正在加载当前配置');

    await act(async () => {
      gate.resolve(
        makeConfig({
          mcpServers: [
            {
              name: 'filesystem',
              command: 'npx',
              args: ['-y', 'server-fs', './data'],
              headers: { Authorization: 'Bearer x' },
              env: { NODE_ENV: 'production', TOKEN: 'a=b' },
            },
          ],
        }),
      );
      await gate.promise;
    });

    expect(await screen.findByTestId('settings-mcp-name-0')).toHaveValue('filesystem');
    expect(screen.getByTestId('settings-mcp-command-0')).toHaveValue('npx');
    expect(screen.getByTestId('settings-mcp-args-0')).toHaveValue('-y server-fs ./data');
    expect(screen.getByTestId('settings-mcp-url-0')).toHaveValue('');
    expect(screen.getByTestId('settings-mcp-headers-0')).toHaveValue('Authorization: Bearer x');
    expect(screen.getByTestId('settings-mcp-env-0')).toHaveValue('NODE_ENV=production\nTOKEN=a=b');
    expect(screen.queryByTestId('settings-mcp-empty')).toBeNull();
    expect(screen.queryByTestId('settings-advanced-loading')).toBeNull();
  });

  it('添加、编辑并保存 MCP 服务：提交 patch、重新拉取并回填', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    const savedServer = {
      name: 'fs',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      headers: { Authorization: 'Bearer token-123' },
      env: { NODE_ENV: 'production' },
    };
    mockedGetCurrentConfig
      .mockResolvedValueOnce(makeConfig())
      .mockResolvedValueOnce(makeConfig({ mcpServers: [savedServer] }));
    renderPanel({ section: 'mcp', bridge });

    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'fs' } });
    fireEvent.change(screen.getByTestId('settings-mcp-command-0'), { target: { value: 'npx' } });
    fireEvent.change(screen.getByTestId('settings-mcp-args-0'), {
      target: { value: '-y "@modelcontextprotocol/server-filesystem" /tmp' },
    });
    fireEvent.change(screen.getByTestId('settings-mcp-headers-0'), {
      target: { value: 'Authorization: Bearer token-123' },
    });
    fireEvent.change(screen.getByTestId('settings-mcp-env-0'), {
      target: { value: 'NODE_ENV=production' },
    });

    fireEvent.click(screen.getByTestId('settings-mcp-save'));

    await waitFor(() => expect(saveAdvancedConfig).toHaveBeenCalledTimes(1));
    expect(saveAdvancedConfig).toHaveBeenCalledWith({ mcpServers: [savedServer] });
    const feedback = await screen.findByTestId('settings-advanced-feedback');
    expect(feedback).toHaveAttribute('data-kind', 'success');
    expect(feedback).toHaveTextContent('保存成功');

    await waitFor(() => expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2));
    // 服务端回填（args 由数组重新用空格连接，证明来自重新拉取的配置而不是本地草稿）。
    await waitFor(() =>
      expect(screen.getByTestId('settings-mcp-args-0')).toHaveValue(
        '-y @modelcontextprotocol/server-filesystem /tmp',
      ),
    );
    expect(screen.getByTestId('settings-mcp-name-0')).toHaveValue('fs');
    expect(screen.getByTestId('settings-mcp-headers-0')).toHaveValue('Authorization: Bearer token-123');
    expect(screen.getByTestId('settings-mcp-env-0')).toHaveValue('NODE_ENV=production');
  });

  it('移除 MCP 服务后保存空列表', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(
        makeConfig({
          mcpServers: [
            { name: 'alpha', command: 'npx', args: ['a'] },
            { name: 'beta', url: 'https://beta.example/mcp' },
          ],
        }),
      )
      .mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'mcp', bridge });

    expect(await screen.findByTestId('settings-mcp-name-0')).toHaveValue('alpha');
    expect(screen.getByTestId('settings-mcp-name-1')).toHaveValue('beta');
    fireEvent.click(screen.getByTestId('settings-mcp-remove-0'));
    expect(screen.getByTestId('settings-mcp-name-0')).toHaveValue('beta');
    expect(screen.queryByTestId('settings-mcp-name-1')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-mcp-remove-0'));
    expect(await screen.findByTestId('settings-mcp-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-mcp-save'));
    await waitFor(() => expect(saveAdvancedConfig).toHaveBeenCalledWith({ mcpServers: [] }));
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
  });

  it('校验名称、命令/URL、重复名称与 headers/env 格式', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig.mockResolvedValueOnce(makeConfig()).mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'mcp', bridge });
    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.click(screen.getByTestId('settings-mcp-add'));

    // 两行都为空：名称必填 + 命令/URL 至少一项。
    fireEvent.click(screen.getByTestId('settings-mcp-save'));
    await waitFor(() => expect(screen.getByTestId('settings-mcp-error-0')).toHaveTextContent('名称不能为空'));
    expect(screen.getByTestId('settings-mcp-error-0')).toHaveTextContent('命令与 URL 至少填写一项');
    expect(screen.getByTestId('settings-mcp-error-1')).toHaveTextContent('名称不能为空');
    expect(screen.getByTestId('settings-mcp-error-1')).toHaveTextContent('命令与 URL 至少填写一项');
    expect(screen.getByTestId('settings-mcp-validation')).toHaveTextContent('请先修正标红的 MCP 服务配置');
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    // 重复名称、非法 URL、非法 headers。
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'same' } });
    fireEvent.change(screen.getByTestId('settings-mcp-command-0'), { target: { value: 'npx' } });
    fireEvent.change(screen.getByTestId('settings-mcp-url-0'), { target: { value: 'ftp://bad' } });
    fireEvent.change(screen.getByTestId('settings-mcp-headers-0'), { target: { value: 'BadHeader' } });
    fireEvent.change(screen.getByTestId('settings-mcp-name-1'), { target: { value: 'same' } });
    fireEvent.change(screen.getByTestId('settings-mcp-url-1'), {
      target: { value: 'https://ok.example/mcp' },
    });
    fireEvent.click(screen.getByTestId('settings-mcp-save'));

    await waitFor(() => expect(screen.getByTestId('settings-mcp-error-0')).toHaveTextContent('名称重复：same'));
    expect(screen.getByTestId('settings-mcp-error-0')).toHaveTextContent('URL 必须为合法的 http(s) 地址');
    expect(screen.getByTestId('settings-mcp-error-0')).toHaveTextContent(
      'Headers 第 1 行格式应为 Key: Value 或 Key=Value',
    );
    expect(screen.getByTestId('settings-mcp-error-1')).toHaveTextContent('名称重复：same');
    expect(screen.getByTestId('settings-mcp-error-1')).not.toHaveTextContent('命令与 URL 至少填写一项');
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    // 修正后保存；错误提示随编辑清除。
    fireEvent.change(screen.getByTestId('settings-mcp-url-0'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('settings-mcp-headers-0'), { target: { value: 'X-A: 1' } });
    fireEvent.change(screen.getByTestId('settings-mcp-name-1'), { target: { value: 'other' } });
    expect(screen.queryByTestId('settings-mcp-error-0')).toBeNull();
    expect(screen.queryByTestId('settings-mcp-error-1')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-mcp-save'));

    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        mcpServers: [
          { name: 'same', command: 'npx', headers: { 'X-A': '1' } },
          { name: 'other', url: 'https://ok.example/mcp' },
        ],
      }),
    );
    expect(screen.queryByTestId('settings-mcp-validation')).toBeNull();
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
  });

  it('加载时展示 getCurrentConfig 返回的 mcpErrors', async () => {
    mockedGetCurrentConfig.mockResolvedValueOnce(
      makeConfig({
        mcpServers: [{ name: 'x', command: 'npx' }],
        mcpErrors: { x: 'spawn failed', y: 'timeout' },
      }),
    );
    renderPanel({ section: 'mcp' });
    const banner = await screen.findByTestId('settings-mcp-errors');
    expect(banner).toHaveTextContent('MCP 服务连接失败');
    expect(screen.getByTestId('settings-mcp-server-error-x')).toHaveTextContent('spawn failed');
    expect(screen.getByTestId('settings-mcp-server-error-y')).toHaveTextContent('timeout');
  });

  it('保存成功但 MCP 连接失败：保留 mcpErrors、提示警告并展示错误明细', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge({
      ok: true,
      mcpErrors: { filesystem: 'connect ECONNREFUSED' },
    });
    mockedGetCurrentConfig
      .mockResolvedValueOnce(makeConfig())
      .mockResolvedValueOnce(
        makeConfig({
          mcpServers: [{ name: 'filesystem', command: 'npx', args: ['-y', 'fs'] }],
          mcpErrors: { filesystem: 'connect ECONNREFUSED' },
        }),
      );
    renderPanel({ section: 'mcp', bridge });
    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'filesystem' } });
    fireEvent.change(screen.getByTestId('settings-mcp-command-0'), { target: { value: 'npx' } });
    fireEvent.change(screen.getByTestId('settings-mcp-args-0'), { target: { value: '-y fs' } });
    fireEvent.click(screen.getByTestId('settings-mcp-save'));

    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        mcpServers: [{ name: 'filesystem', command: 'npx', args: ['-y', 'fs'] }],
      }),
    );
    const feedback = await screen.findByTestId('settings-advanced-feedback');
    expect(feedback).toHaveAttribute('data-kind', 'warning');
    expect(feedback).toHaveTextContent('配置已保存');
    expect(feedback).toHaveTextContent('filesystem：connect ECONNREFUSED');
    expect(await screen.findByTestId('settings-mcp-errors')).toHaveTextContent('connect ECONNREFUSED');
    expect(screen.getByTestId('settings-mcp-server-error-filesystem')).toHaveTextContent(
      'connect ECONNREFUSED',
    );
    expect(screen.getByTestId('settings-mcp-name-0')).toHaveValue('filesystem');
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2);
  });

  it('保存失败（ok:false / 抛错）时展示错误，且不重新拉取配置', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge({
      ok: false,
      error: '配置无效：mcp_servers[0].name 重复',
    });
    renderPanel({ section: 'mcp', bridge });
    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'a' } });
    fireEvent.change(screen.getByTestId('settings-mcp-command-0'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByTestId('settings-mcp-save'));

    let feedback = await screen.findByTestId('settings-advanced-feedback');
    expect(feedback).toHaveAttribute('data-kind', 'error');
    expect(feedback).toHaveTextContent('配置无效：mcp_servers[0].name 重复');
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('settings-mcp-name-0')).toHaveValue('a');

    saveAdvancedConfig.mockRejectedValueOnce(new Error('IPC 调用失败'));
    fireEvent.click(screen.getByTestId('settings-mcp-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-advanced-feedback')).toHaveTextContent('IPC 调用失败'),
    );
    feedback = screen.getByTestId('settings-advanced-feedback');
    expect(feedback).toHaveAttribute('data-kind', 'error');
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(1);
  });

  it('保存期间禁用保存按钮，完成后恢复', async () => {
    const gate = deferred<ReloadConfigResult>();
    const saveAdvancedConfig = vi.fn(() => gate.promise);
    const bridge: DesktopBridge = { saveAdvancedConfig };
    mockedGetCurrentConfig.mockResolvedValueOnce(makeConfig()).mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'mcp', bridge });
    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'a' } });
    fireEvent.change(screen.getByTestId('settings-mcp-command-0'), { target: { value: 'npx' } });
    const saveButton = screen.getByTestId('settings-mcp-save');

    fireEvent.click(saveButton);
    await waitFor(() => expect(saveButton).toBeDisabled());
    expect(saveButton).toHaveTextContent('保存中');
    fireEvent.click(saveButton);
    expect(saveAdvancedConfig).toHaveBeenCalledTimes(1);

    await act(async () => {
      gate.resolve({ ok: true });
      await gate.promise;
    });
    await screen.findByTestId('settings-advanced-feedback');
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(saveButton).toHaveTextContent('保存 MCP 配置');
  });
});

/* -------------------------------------------------------------------------- */
/* Hooks                                                                       */
/* -------------------------------------------------------------------------- */

describe('Hooks 配置', () => {
  it('回填已有 Hook、保留 id/onError 等未展示字段，并保存新添加的 Hook', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(
        makeConfig({
          hooks: [
            {
              id: 'h-1',
              event: 'pre_tool_use',
              type: 'command',
              command: 'echo hi',
              condition: 'tool == "Bash"',
              reject: true,
              once: true,
              async: true,
              onError: 'ignore',
              timeout: 5,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'hooks', bridge });

    expect(await screen.findByTestId('settings-hook-event-0')).toHaveValue('pre_tool_use');
    expect(screen.getByTestId('settings-hook-type-0')).toHaveValue('command');
    expect(screen.getByTestId('settings-hook-condition-0')).toHaveValue('tool == "Bash"');
    expect(screen.getByTestId('settings-hook-command-0')).toHaveValue('echo hi');
    expect(screen.getByTestId('settings-hook-timeout-0')).toHaveValue(5);
    expect(screen.getByTestId('settings-hook-reject-0')).toBeChecked();
    expect(screen.getByTestId('settings-hook-once-0')).toBeChecked();
    expect(screen.getByTestId('settings-hook-async-0')).toBeChecked();
    expect(screen.queryByTestId('settings-hook-url-0')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-hook-add'));
    expect(screen.getByTestId('settings-hook-event-1')).toHaveValue('session_start');
    expect(screen.getByTestId('settings-hook-type-1')).toHaveValue('command');
    fireEvent.change(screen.getByTestId('settings-hook-event-1'), { target: { value: 'post_tool_use' } });
    fireEvent.change(screen.getByTestId('settings-hook-command-1'), {
      target: { value: 'echo done' },
    });
    fireEvent.click(screen.getByTestId('settings-hook-save'));

    await waitFor(() => expect(saveAdvancedConfig).toHaveBeenCalledTimes(1));
    expect(saveAdvancedConfig).toHaveBeenCalledWith({
      hooks: [
        {
          event: 'pre_tool_use',
          type: 'command',
          id: 'h-1',
          onError: 'ignore',
          condition: 'tool == "Bash"',
          reject: true,
          once: true,
          async: true,
          command: 'echo hi',
          timeout: 5,
        },
        { event: 'post_tool_use', type: 'command', command: 'echo done' },
      ],
    });
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2);
  });

  it('添加 HTTP 类型 Hook：切换类型显示 URL/方法/Headers/体，并校验必填与格式', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig.mockResolvedValueOnce(makeConfig()).mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'hooks', bridge });
    await screen.findByTestId('settings-hooks-empty');
    fireEvent.click(screen.getByTestId('settings-hook-add'));
    expect(screen.queryByTestId('settings-hook-url-0')).toBeNull();

    fireEvent.change(screen.getByTestId('settings-hook-type-0'), { target: { value: 'http' } });
    expect(screen.getByTestId('settings-hook-url-0')).toBeInTheDocument();
    expect(screen.getByTestId('settings-hook-method-0')).toHaveValue('POST');
    expect(screen.getByTestId('settings-hook-headers-0')).toBeInTheDocument();
    expect(screen.getByTestId('settings-hook-body-0')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-hook-command-0')).toBeNull();
    expect(screen.queryByTestId('settings-hook-message-0')).toBeNull();

    // 空 URL。
    fireEvent.click(screen.getByTestId('settings-hook-save'));
    expect(await screen.findByTestId('settings-hook-error-0')).toHaveTextContent(
      'type=http 时 URL 不能为空',
    );
    expect(screen.getByTestId('settings-hook-validation')).toHaveTextContent('请先修正标红的 Hook 配置');
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    // 非法 URL。
    fireEvent.change(screen.getByTestId('settings-hook-url-0'), { target: { value: 'not-a-url' } });
    fireEvent.click(screen.getByTestId('settings-hook-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-hook-error-0')).toHaveTextContent(
        'URL 必须为合法的 http(s) 地址',
      ),
    );
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    // 非法超时。
    fireEvent.change(screen.getByTestId('settings-hook-url-0'), {
      target: { value: 'https://example.com/hook' },
    });
    fireEvent.change(screen.getByTestId('settings-hook-timeout-0'), { target: { value: '-1' } });
    fireEvent.click(screen.getByTestId('settings-hook-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-hook-error-0')).toHaveTextContent(
        '超时时间必须为非负整数（秒）',
      ),
    );
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    // 非法 headers。
    fireEvent.change(screen.getByTestId('settings-hook-timeout-0'), { target: { value: '5' } });
    fireEvent.change(screen.getByTestId('settings-hook-headers-0'), { target: { value: 'BadHeader' } });
    fireEvent.click(screen.getByTestId('settings-hook-save'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-hook-error-0')).toHaveTextContent(
        'Headers 第 1 行格式应为 Key: Value 或 Key=Value',
      ),
    );
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    // 修正后保存。
    fireEvent.change(screen.getByTestId('settings-hook-headers-0'), {
      target: { value: 'Content-Type: application/json' },
    });
    fireEvent.change(screen.getByTestId('settings-hook-body-0'), { target: { value: '{"ok":true}' } });
    fireEvent.change(screen.getByTestId('settings-hook-event-0'), { target: { value: 'pre_tool_use' } });
    fireEvent.change(screen.getByTestId('settings-hook-method-0'), { target: { value: 'PUT' } });
    fireEvent.click(screen.getByTestId('settings-hook-save'));

    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        hooks: [
          {
            event: 'pre_tool_use',
            type: 'http',
            url: 'https://example.com/hook',
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: '{"ok":true}',
            timeout: 5,
          },
        ],
      }),
    );
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
  });

  it('保留未知事件/类型/方法，并按类型校验 prompt/agent', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(
        makeConfig({
          hooks: [
            { id: 'h1', event: 'custom_event', type: 'prompt', onError: 'fail' },
            {
              id: 'h2',
              event: 'pre_tool_use',
              type: 'agent',
              command: 'echo fallback',
              once: true,
              async: true,
              timeout: 0,
            },
            {
              id: 'h3',
              event: 'session_end',
              type: 'http',
              url: 'https://hook.example/x',
              method: 'GET',
              headers: { 'X-Test': '1' },
              timeout: 0,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'hooks', bridge });

    expect(await screen.findByTestId('settings-hook-event-0')).toHaveValue('custom_event');
    expect(screen.getByTestId('settings-hook-type-0')).toHaveValue('prompt');
    expect(screen.getByTestId('settings-hook-type-2')).toHaveValue('http');
    expect(screen.getByTestId('settings-hook-method-2')).toHaveValue('GET');
    expect(screen.getByTestId('settings-hook-timeout-2')).toHaveValue(0);
    expect(screen.getByTestId('settings-hook-event-0')).toHaveDisplayValue('custom_event（保留当前值）');
    expect(screen.getByTestId('settings-hook-type-0')).toHaveDisplayValue('prompt（保留当前值）');

    fireEvent.click(screen.getByTestId('settings-hook-save'));
    expect(await screen.findByTestId('settings-hook-error-0')).toHaveTextContent(
      'type=prompt 时消息不能为空',
    );
    expect(screen.queryByTestId('settings-hook-error-1')).toBeNull();
    expect(screen.queryByTestId('settings-hook-error-2')).toBeNull();
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('settings-hook-message-0'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('settings-hook-save'));
    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        hooks: [
          { event: 'custom_event', type: 'prompt', id: 'h1', onError: 'fail', message: 'hello' },
          {
            event: 'pre_tool_use',
            type: 'agent',
            id: 'h2',
            once: true,
            async: true,
            command: 'echo fallback',
            timeout: 0,
          },
          {
            event: 'session_end',
            type: 'http',
            id: 'h3',
            url: 'https://hook.example/x',
            method: 'GET',
            headers: { 'X-Test': '1' },
            timeout: 0,
          },
        ],
      }),
    );
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
  });

  it('移除 Hook 并保存空列表', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(
        makeConfig({
          hooks: [{ id: 'h1', event: 'session_start', type: 'command', command: 'echo hi' }],
        }),
      )
      .mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'hooks', bridge });
    await screen.findByTestId('settings-hook-command-0');
    fireEvent.click(screen.getByTestId('settings-hook-remove-0'));
    expect(await screen.findByTestId('settings-hooks-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-hook-save'));
    await waitFor(() => expect(saveAdvancedConfig).toHaveBeenCalledWith({ hooks: [] }));
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
  });
});

/* -------------------------------------------------------------------------- */
/* 沙箱与审批（sandbox）                                                        */
/* -------------------------------------------------------------------------- */

describe('沙箱与审批（sandbox）', () => {
  it('回填沙箱三开关与审批模式，修改后一并保存并重新拉取', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(
        makeConfig({
          sandbox: { enabled: true, autoAllow: false, networkEnabled: true },
          permissionMode: 'acceptEdits',
        }),
      )
      .mockResolvedValueOnce(
        makeConfig({
          sandbox: { enabled: true, autoAllow: true, networkEnabled: false },
          permissionMode: 'bypassPermissions',
        }),
      );
    renderPanel({ section: 'sandbox', bridge });

    const enabledSwitch = await screen.findByTestId('settings-sandbox-enabled');
    expect(enabledSwitch).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('settings-sandbox-autoallow')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('settings-sandbox-network')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('settings-permission-mode')).toHaveValue('acceptEdits');
    expect(screen.queryByTestId('settings-permission-warning')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-sandbox-autoallow'));
    fireEvent.click(screen.getByTestId('settings-sandbox-network'));
    fireEvent.change(screen.getByTestId('settings-permission-mode'), {
      target: { value: 'bypassPermissions' },
    });
    expect(screen.getByTestId('settings-permission-warning')).toHaveTextContent('跳过权限检查');
    fireEvent.click(screen.getByTestId('settings-sandbox-save'));

    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        sandbox: { enabled: true, autoAllow: true, networkEnabled: false },
        permissionMode: 'bypassPermissions',
      }),
    );
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
    await waitFor(() => expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('settings-sandbox-autoallow')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('settings-sandbox-network')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('settings-permission-mode')).toHaveValue('bypassPermissions');
  });

  it('未知审批模式保留当前值且不提交 permissionMode；缺失时回退 default', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(makeConfig({ permissionMode: 'customMode' }))
      .mockResolvedValueOnce(makeConfig({ permissionMode: 'customMode' }));
    const first = renderPanel({ section: 'sandbox', bridge });

    const select = await screen.findByTestId('settings-permission-mode');
    expect(select).toHaveValue('customMode');
    expect(screen.getByRole('option', { name: 'customMode（当前值，保持不变）' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('settings-sandbox-save'));

    await waitFor(() => expect(saveAdvancedConfig).toHaveBeenCalledTimes(1));
    expect(saveAdvancedConfig).toHaveBeenCalledWith({
      sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
    });
    expect(saveAdvancedConfig.mock.calls[0]?.[0]).not.toHaveProperty('permissionMode');
    first.unmount();

    mockedGetCurrentConfig.mockResolvedValueOnce(makeConfig({ permissionMode: undefined }));
    renderPanel({ section: 'sandbox', bridge });
    expect(await screen.findByTestId('settings-permission-mode')).toHaveValue('default');
  });

  it('按平台显示沙箱说明（Windows 与 macOS 文案不同）', async () => {
    const first = renderPanel({ section: 'sandbox', platform: 'win32' });
    const winNote = await screen.findByTestId('settings-sandbox-platform-note');
    expect(winNote).toHaveTextContent('当前平台为 Windows');
    expect(winNote).toHaveTextContent('sandbox-exec');
    first.unmount();

    renderPanel({ section: 'sandbox', platform: 'darwin' });
    const macNote = await screen.findByTestId('settings-sandbox-platform-note');
    expect(macNote).not.toHaveTextContent('当前平台为 Windows');
    expect(macNote).toHaveTextContent('macOS 使用 sandbox-exec');
  });
});

/* -------------------------------------------------------------------------- */
/* 附件配额（attachments）                                                      */
/* -------------------------------------------------------------------------- */

describe('附件配额（attachments）', () => {
  it('回填默认 500/200 MiB，换算为字节保存并刷新当前生效值', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(makeConfig())
      .mockResolvedValueOnce(
        makeConfig({ attachments: { maxWorkspaceBytes: 1_572_864, maxSessionBytes: 314_572_800 } }),
      );
    renderPanel({ section: 'attachments', bridge });

    const workspace = await screen.findByTestId('settings-attach-workspace');
    const session = screen.getByTestId('settings-attach-session');
    expect(workspace).toHaveValue(500);
    expect(session).toHaveValue(200);
    expect(screen.getByTestId('settings-attachments-current')).toHaveTextContent(
      '500 MiB（524,288,000 字节）',
    );
    expect(screen.getByTestId('settings-attachments-current')).toHaveTextContent(
      '200 MiB（209,715,200 字节）',
    );

    fireEvent.change(workspace, { target: { value: '1.5' } });
    fireEvent.change(session, { target: { value: '300' } });
    fireEvent.click(screen.getByTestId('settings-attachments-save'));

    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        attachments: { maxWorkspaceBytes: 1_572_864, maxSessionBytes: 314_572_800 },
      }),
    );
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
    await waitFor(() => expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId('settings-attachments-current')).toHaveTextContent(
        '1.5 MiB（1,572,864 字节）',
      ),
    );
    expect(screen.getByTestId('settings-attach-workspace')).toHaveValue(1.5);
    expect(screen.getByTestId('settings-attach-session')).toHaveValue(300);
  });

  it('校验附件配额：空值、0/负数、超范围时阻止保存并提示', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    renderPanel({ section: 'attachments', bridge });
    const workspace = await screen.findByTestId('settings-attach-workspace');
    const session = screen.getByTestId('settings-attach-session');

    fireEvent.change(workspace, { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('settings-attachments-save'));
    expect(await screen.findByTestId('settings-attach-workspace-error')).toHaveTextContent('数值必须大于 0');
    expect(screen.getByTestId('settings-attachments-validation')).toHaveTextContent('请先修正附件配额');
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    fireEvent.change(workspace, { target: { value: '' } });
    expect(screen.queryByTestId('settings-attach-workspace-error')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-attachments-save'));
    expect(await screen.findByTestId('settings-attach-workspace-error')).toHaveTextContent(
      '请输入大于 0 的数值',
    );

    fireEvent.change(workspace, { target: { value: '999999999999999' } });
    fireEvent.click(screen.getByTestId('settings-attachments-save'));
    expect(await screen.findByTestId('settings-attach-workspace-error')).toHaveTextContent(
      '数值过大，请填写较小的 MiB 值',
    );

    fireEvent.change(workspace, { target: { value: '500' } });
    fireEvent.change(session, { target: { value: '-1' } });
    fireEvent.click(screen.getByTestId('settings-attachments-save'));
    expect(await screen.findByTestId('settings-attach-session-error')).toHaveTextContent('数值必须大于 0');
    expect(screen.queryByTestId('settings-attach-workspace-error')).toBeNull();
    expect(saveAdvancedConfig).not.toHaveBeenCalled();

    fireEvent.change(workspace, { target: { value: '0.5' } });
    fireEvent.change(session, { target: { value: '200' } });
    fireEvent.click(screen.getByTestId('settings-attachments-save'));
    await waitFor(() =>
      expect(saveAdvancedConfig).toHaveBeenCalledWith({
        attachments: { maxWorkspaceBytes: 524_288, maxSessionBytes: 209_715_200 },
      }),
    );
    expect(await screen.findByTestId('settings-advanced-feedback')).toHaveAttribute('data-kind', 'success');
    expect(screen.queryByTestId('settings-attach-session-error')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 加载、降级与重试                                                             */
/* -------------------------------------------------------------------------- */

describe('加载、降级与重试', () => {
  it('无 bridge 或旧版桥时提示仅桌面版可保存并禁用保存按钮；agents 分区不受影响', async () => {
    const first = renderPanel({ section: 'mcp' });
    expect(await screen.findByTestId('settings-advanced-desktop-only')).toHaveTextContent(
      '仅桌面版可保存高级设置',
    );
    expect(screen.getByTestId('settings-mcp-save')).toBeDisabled();
    first.unmount();

    const oldBridge: DesktopBridge = { reloadConfig: vi.fn(async () => ({ ok: true })) };
    const view = renderPanel({ section: 'mcp', bridge: oldBridge });
    expect(await screen.findByTestId('settings-advanced-desktop-only')).toHaveTextContent(
      '仅桌面版可保存高级设置',
    );
    expect(screen.getByTestId('settings-mcp-save')).toBeDisabled();

    view.rerender(
      <AdvancedSettingsPanel
        section="attachments"
        bridge={oldBridge}
        subagentsEnabled
        coordinatorMode={false}
        forkEnabled
      />,
    );
    expect(await screen.findByTestId('settings-attach-workspace')).toBeInTheDocument();
    expect(screen.getByTestId('settings-advanced-desktop-only')).toHaveTextContent(
      '仅桌面版可保存高级设置',
    );
    expect(screen.getByTestId('settings-attachments-save')).toBeDisabled();

    view.rerender(
      <AdvancedSettingsPanel
        section="agents"
        bridge={oldBridge}
        subagentsEnabled
        coordinatorMode={false}
        forkEnabled
      />,
    );
    await screen.findByTestId('settings-subagents-switch');
    expect(screen.queryByTestId('settings-advanced-desktop-only')).toBeNull();
    expect(screen.queryByTestId('settings-mcp-save')).toBeNull();
  });

  it('getCurrentConfig 失败时展示错误，可重试直到成功', async () => {
    mockedGetCurrentConfig
      .mockRejectedValueOnce(new Error('获取当前配置失败：无法连接后端'))
      .mockRejectedValueOnce(new Error('获取当前配置失败：仍不可用'))
      .mockResolvedValueOnce(makeConfig());
    renderPanel({ section: 'mcp' });

    const fatal = await screen.findByTestId('settings-advanced-load-error');
    expect(fatal).toHaveTextContent('配置加载失败');
    expect(fatal).toHaveTextContent('无法连接后端');
    expect(screen.getAllByTestId('settings-advanced-retry')[0]).toHaveTextContent('重试');

    fireEvent.click(screen.getAllByTestId('settings-advanced-retry')[0]);
    await waitFor(() =>
      expect(screen.getByTestId('settings-advanced-load-error')).toHaveTextContent('仍不可用'),
    );
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getAllByTestId('settings-advanced-retry')[0]);
    expect(await screen.findByTestId('settings-mcp-add')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-advanced-load-error')).toBeNull();
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(3);
  });

  it('保存成功但重新拉取失败：提示已保存、展示内联错误并可重试刷新', async () => {
    const { bridge, saveAdvancedConfig } = makeBridge();
    mockedGetCurrentConfig
      .mockResolvedValueOnce(makeConfig())
      .mockRejectedValueOnce(new Error('后端暂时不可用'))
      .mockResolvedValueOnce(makeConfig({ mcpServers: [{ name: 'a', command: 'npx' }] }));
    renderPanel({ section: 'mcp', bridge });
    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'a' } });
    fireEvent.change(screen.getByTestId('settings-mcp-command-0'), { target: { value: 'npx' } });
    fireEvent.click(screen.getByTestId('settings-mcp-save'));

    const feedback = await screen.findByTestId('settings-advanced-feedback');
    expect(feedback).toHaveAttribute('data-kind', 'warning');
    expect(feedback).toHaveTextContent('配置已保存，但重新加载最新配置失败');
    expect(saveAdvancedConfig).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('settings-advanced-load-error')).toHaveTextContent('后端暂时不可用');
    expect(screen.getByTestId('settings-mcp-name-0')).toHaveValue('a');

    fireEvent.click(screen.getByTestId('settings-advanced-retry'));
    await waitFor(() => expect(screen.queryByTestId('settings-advanced-load-error')).toBeNull());
    expect(screen.queryByTestId('settings-advanced-feedback')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('settings-mcp-name-0')).toHaveValue('a'));
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(3);
  });

  it('切换分区时重新拉取配置并重置草稿', async () => {
    const view = renderPanel({ section: 'mcp' });
    await screen.findByTestId('settings-mcp-empty');
    fireEvent.click(screen.getByTestId('settings-mcp-add'));
    fireEvent.change(screen.getByTestId('settings-mcp-name-0'), { target: { value: 'draft-only' } });
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(1);

    view.rerender(
      <AdvancedSettingsPanel
        section="hooks"
        subagentsEnabled
        coordinatorMode={false}
        forkEnabled
      />,
    );
    expect(await screen.findByTestId('settings-hooks-empty')).toBeInTheDocument();
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(2);

    view.rerender(
      <AdvancedSettingsPanel section="mcp" subagentsEnabled coordinatorMode={false} forkEnabled />,
    );
    expect(await screen.findByTestId('settings-mcp-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-mcp-name-0')).toBeNull();
    expect(mockedGetCurrentConfig).toHaveBeenCalledTimes(3);
  });
});
