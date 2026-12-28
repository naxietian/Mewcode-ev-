import { describe, expect, it, vi } from 'vitest';

const expose = vi.fn();
const invoke = vi.fn();
const on = vi.fn();
const removeListener = vi.fn();

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { invoke, on, removeListener },
}));

describe('preload 暴露面', () => {
  it('只向 window.mewcodeDesktop 暴露 26 个白名单能力', async () => {
    await import('../src/preload');
    expect(expose).toHaveBeenCalledTimes(1);
    const [name, api] = expose.mock.calls[0];
    expect(name).toBe('mewcodeDesktop');
    expect(Object.keys(api)).toHaveLength(26);
    expect(Object.keys(api).sort()).toEqual([
      'backendUrl',
      'checkForUpdate',
      'copyLogsPath',
      'downloadUpdate',
      'fetchModels',
      'getConfig',
      'getUpdateState',
      'installUpdate',
      'onOpenSettingsSection',
      'onUpdateState',
      'openObserve',
      'openSetup',
      'recentProjects',
      'reloadConfig',
      'saveAdvancedConfig',
      'saveConfig',
      'saveFile',
      'selectProject',
      'setActiveModel',
      'setAgentSettings',
      'setPermissionMode',
      'setReasoningEffort',
      'setSubagentsEnabled',
      'setWindowTheme',
      'switchProject',
      'viewLogs',
    ]);
  });

  it('调用转发到对应 IPC 通道', async () => {
    await import('../src/preload');
    const api = expose.mock.calls[0][1];
    await api.selectProject();
    await api.switchProject('C:\\proj');
    await api.recentProjects();
    await api.copyLogsPath();
    await api.viewLogs();
    await api.openSetup();
    await api.getConfig();
    await api.saveConfig([{ name: 'p' }]);
    await api.reloadConfig();
    await api.setActiveModel('deepseek-reasoner');
    await api.setReasoningEffort('high');
    await api.setPermissionMode('acceptEdits');
    await api.setSubagentsEnabled(false);
    const advancedPatch = {
      mcpServers: [{ name: 'm', url: 'https://x/mcp' }],
      hooks: [],
      sandbox: { enabled: true, autoAllow: true, networkEnabled: false },
      permissionMode: 'acceptEdits',
      attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
    };
    const agentSettings = { subagentsEnabled: true, coordinatorMode: true, forkEnabled: false };
    await api.saveAdvancedConfig(advancedPatch);
    await api.setAgentSettings(agentSettings);
    await api.fetchModels({ baseUrl: 'https://x', apiKey: 'k', protocol: 'openai' });
    await api.backendUrl();
    await api.openObserve('s_1');
    await api.saveFile('a.md', '# hi');
    await api.setWindowTheme(true);
    await api.getUpdateState();
    await api.checkForUpdate();
    await api.downloadUpdate();
    await api.installUpdate();
    expect(invoke.mock.calls).toEqual([
      ['project:select'],
      ['project:switch', 'C:\\proj'],
      ['project:recent'],
      ['logs:copy'],
      ['logs:view'],
      ['settings:open'],
      ['config:get'],
      ['config:save', [{ name: 'p' }]],
      ['config:reload'],
      ['model:set', 'deepseek-reasoner'],
      ['model:setReasoningEffort', 'high'],
      ['permission:set', 'acceptEdits'],
      ['subagents:set', false],
      ['config:saveAdvanced', advancedPatch],
      ['agents:set', agentSettings],
      ['models:fetch', { baseUrl: 'https://x', apiKey: 'k', protocol: 'openai' }],
      ['backend:url'],
      ['observe:open', 's_1'],
      ['export:save', 'a.md', '# hi'],
      ['window:theme', true],
      ['updater:state'],
      ['updater:check'],
      ['updater:download'],
      ['updater:install'],
    ]);
  });

  it('onUpdateState 订阅并返回取消函数', async () => {
    await import('../src/preload');
    const api = expose.mock.calls[0][1];
    const cb = vi.fn();
    const off = api.onUpdateState(cb);
    expect(on).toHaveBeenCalledWith('updater:state', expect.any(Function));
    const listener = on.mock.calls[on.mock.calls.length - 1][1] as (e: unknown, s: unknown) => void;
    listener({}, { phase: 'available', currentVersion: '0.1.2', version: '0.1.3', canCheck: true });
    expect(cb).toHaveBeenCalledWith({
      phase: 'available',
      currentVersion: '0.1.2',
      version: '0.1.3',
      canCheck: true,
    });
    listener({}, 'not-an-object');
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    expect(removeListener).toHaveBeenCalledWith('updater:state', listener);
  });

  it('onOpenSettingsSection 订阅并返回取消函数', async () => {
    await import('../src/preload');
    const api = expose.mock.calls[0][1];
    const cb = vi.fn();
    const off = api.onOpenSettingsSection(cb);
    expect(on).toHaveBeenCalledWith('settings:open-section', expect.any(Function));
    const listener = on.mock.calls[on.mock.calls.length - 1][1] as (e: unknown, s: unknown) => void;
    listener({}, 'logs');
    expect(cb).toHaveBeenCalledWith('logs');
    listener({}, 42);
    expect(cb).toHaveBeenLastCalledWith('model');
    off();
    expect(removeListener).toHaveBeenCalledWith('settings:open-section', listener);
  });
});
