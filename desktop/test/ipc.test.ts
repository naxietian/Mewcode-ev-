import { describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));

import { registerIpc, type IpcDeps } from '../src/ipc';

function deps(overrides: Partial<IpcDeps> = {}): IpcDeps {
  return {
    selectProject: vi.fn(async () => {}),
    switchProject: vi.fn(async () => {}),
    recentProjects: vi.fn(() => ['C:\\a']),
    copyLogsPath: vi.fn(() => ({ path: 'C:\\logs' })),
    viewLogs: vi.fn(),
    openSetup: vi.fn(),
    getConfig: vi.fn(() => ({
      providers: [],
      home: 'C:\\home',
      logsDir: 'C:\\logs',
      configPath: 'C:\\home\\.mewcode\\config.yaml',
      userData: 'C:\\Users\\u\\AppData\\Roaming\\mewcode-desktop',
      workspace: 'C:\\proj',
      version: '0.1.1',
      platform: 'win32',
      backendUrl: 'http://127.0.0.1:5200',
    })),
    saveConfig: vi.fn(async () => ({ ok: true })),
    reloadConfig: vi.fn(async () => ({ ok: true, model: 'm1', provider: 'p' })),
    setActiveModel: vi.fn(async (model: string) => ({ ok: true, model })),
    setReasoningEffort: vi.fn(async (reasoningEffort: string) => ({
      ok: true,
      reasoningEffort,
    })),
    savePermissionMode: vi.fn((mode: 'default' | 'acceptEdits' | 'bypassPermissions') => ({
      ok: true,
      permissionMode: mode,
    })),
    saveSubagentsEnabled: vi.fn((enabled: boolean) => ({ ok: true as const, enabled })),
    saveAdvancedConfig: vi.fn(async () => ({ ok: true })),
    setAgentSettings: vi.fn(async () => ({ ok: true })),
    fetchModels: vi.fn(async () => ({ ok: true, models: ['m1'] })),
    getUrl: vi.fn(() => 'http://127.0.0.1:5200/?token=x'),
    openObserve: vi.fn(() => ({ url: 'http://127.0.0.1:5200/?observe=1&session=s_1' })),
    saveFile: vi.fn(async () => ({ saved: true, path: 'C:\\Docs\\a.md' })),
    applyTitleBarTheme: vi.fn(),
    getUpdateState: vi.fn(() => ({
      phase: 'idle' as const,
      currentVersion: '0.1.2',
      canCheck: true,
    })),
    checkForUpdates: vi.fn(async () => ({
      phase: 'available' as const,
      currentVersion: '0.1.2',
      version: '0.1.3',
      canCheck: true,
    })),
    downloadUpdate: vi.fn(async () => ({
      phase: 'downloaded' as const,
      currentVersion: '0.1.2',
      version: '0.1.3',
      canCheck: true,
    })),
    installUpdate: vi.fn(() => true),
    ...overrides,
  };
}

describe('IPC 白名单', () => {
  it('注册 24 个通道且转发到依赖', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    expect([...handlers.keys()].sort()).toEqual([
      'agents:set',
      'backend:url',
      'config:get',
      'config:reload',
      'config:save',
      'config:saveAdvanced',
      'export:save',
      'logs:copy',
      'logs:view',
      'model:set',
      'model:setReasoningEffort',
      'models:fetch',
      'observe:open',
      'permission:set',
      'project:recent',
      'project:select',
      'project:switch',
      'settings:open',
      'subagents:set',
      'updater:check',
      'updater:download',
      'updater:install',
      'updater:state',
      'window:theme',
    ]);
    await handlers.get('project:select')!({});
    await handlers.get('project:switch')!({}, 'C:\\b');
    await handlers.get('export:save')!({}, 'a.md', '# hi');
    await handlers.get('window:theme')!({}, true);
    await handlers.get('updater:state')!({});
    await handlers.get('updater:check')!({});
    await handlers.get('updater:download')!({});
    expect(handlers.get('updater:install')!({})).toBe(true);
    expect(d.getUpdateState).toHaveBeenCalledTimes(1);
    expect(d.checkForUpdates).toHaveBeenLastCalledWith(true);
    expect(d.downloadUpdate).toHaveBeenCalledTimes(1);
    handlers.get('logs:view')!({});
    handlers.get('settings:open')!({});
    expect(d.selectProject).toHaveBeenCalled();
    expect(d.switchProject).toHaveBeenCalledWith('C:\\b');
    expect(d.saveFile).toHaveBeenCalledWith('a.md', '# hi');
    expect(d.applyTitleBarTheme).toHaveBeenCalledWith(true);
    expect(d.viewLogs).toHaveBeenCalledTimes(1);
    expect(d.openSetup).toHaveBeenCalledTimes(1);
    expect(handlers.get('project:recent')!({})).toEqual(['C:\\a']);
    expect(handlers.get('logs:copy')!({})).toEqual({ path: 'C:\\logs' });
    expect(handlers.get('backend:url')!({})).toBe('http://127.0.0.1:5200/?token=x');
    expect(handlers.get('observe:open')!({}, 's_1')).toEqual({
      url: 'http://127.0.0.1:5200/?observe=1&session=s_1',
    });
  });

  it('读取/保存模型服务与拉取模型列表', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    expect(handlers.get('config:get')!({})).toEqual({
      providers: [],
      home: 'C:\\home',
      logsDir: 'C:\\logs',
      configPath: 'C:\\home\\.mewcode\\config.yaml',
      userData: 'C:\\Users\\u\\AppData\\Roaming\\mewcode-desktop',
      workspace: 'C:\\proj',
      version: '0.1.1',
      platform: 'win32',
      backendUrl: 'http://127.0.0.1:5200',
    });
    const provider = { name: 'p', protocol: 'openai', baseUrl: 'https://x/v1', apiKey: 'k', model: 'm', models: ['m'] };
    const saved = await handlers.get('config:save')!({}, [provider]);
    expect(saved).toEqual({ ok: true });
    expect(d.saveConfig).toHaveBeenCalledWith([provider]);

    // saveConfig 的结果（含热重载失败提示 / 重启兜底标记）原样透传给渲染层
    const busy = deps({ saveConfig: vi.fn(async () => ({ ok: false, error: '当前有任务正在执行，请等待结束后再保存' })) });
    handlers.clear();
    registerIpc(busy);
    await expect(handlers.get('config:save')!({}, [provider])).resolves.toEqual({
      ok: false,
      error: '当前有任务正在执行，请等待结束后再保存',
    });
    const restarted = deps({ saveConfig: vi.fn(async () => ({ ok: true, restartRequired: true, model: 'm' })) });
    handlers.clear();
    registerIpc(restarted);
    await expect(handlers.get('config:save')!({}, [provider])).resolves.toEqual({ ok: true, restartRequired: true, model: 'm' });
    // config:reload 直接转发 reloadConfig，成功（含 permissionMode/subagentsEnabled 回显）与失败结果均透传
    handlers.clear();
    registerIpc(d);
    await expect(handlers.get('config:reload')!({})).resolves.toEqual({ ok: true, model: 'm1', provider: 'p' });
    expect(d.reloadConfig).toHaveBeenCalledTimes(1);
    handlers.clear();
    const manualBusy = deps({
      reloadConfig: vi.fn(async () => ({
        ok: false,
        error: '当前有任务正在执行，请等待结束后再保存',
      })),
    });
    registerIpc(manualBusy);
    await expect(handlers.get('config:reload')!({})).resolves.toEqual({
      ok: false,
      error: '当前有任务正在执行，请等待结束后再保存',
    });
    const manualOk = deps({
      reloadConfig: vi.fn(async () => ({
        ok: true,
        model: 'm2',
        provider: 'p2',
        protocol: 'anthropic',
        permissionMode: 'acceptEdits' as const,
        subagentsEnabled: false,
      })),
    });
    handlers.clear();
    registerIpc(manualOk);
    await expect(handlers.get('config:reload')!({})).resolves.toEqual({
      ok: true,
      model: 'm2',
      provider: 'p2',
      protocol: 'anthropic',
      permissionMode: 'acceptEdits',
      subagentsEnabled: false,
    });
    // 恢复原依赖，后续 models:fetch 断言继续作用于 d
    handlers.clear();
    registerIpc(d);
    await handlers.get('models:fetch')!({}, { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai' });
    expect(d.fetchModels).toHaveBeenCalledWith({ baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai' });
    // 协议缺省 / 非法时按 openai-compat 处理
    await handlers.get('models:fetch')!({}, { baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'weird' });
    expect(d.fetchModels).toHaveBeenLastCalledWith({ baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai-compat' });
  });

  it('model:set 校验类型并转发 setActiveModel（含失败/错误透传）', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    const set = handlers.get('model:set')!;
    expect(await set({}, 'deepseek-reasoner')).toEqual({ ok: true, model: 'deepseek-reasoner' });
    expect(d.setActiveModel).toHaveBeenCalledWith('deepseek-reasoner');
    // 非字符串（缺参/数字/null/对象/数组）不转发，直接返回中文错误
    for (const bad of [undefined, 42, null, {}, ['m']]) {
      expect(await set({}, bad)).toEqual({ ok: false, error: '无效的模型' });
    }
    expect(d.setActiveModel).toHaveBeenCalledTimes(1);

    // 依赖返回的失败结果（模型不在已勾选列表、后端未运行等）原样透传
    handlers.clear();
    const failing = deps({
      setActiveModel: vi.fn(async () => ({ ok: false, model: 'm2', error: '该模型不在已勾选的模型列表中' })),
    });
    registerIpc(failing);
    await expect(handlers.get('model:set')!({}, 'm2')).resolves.toEqual({
      ok: false,
      model: 'm2',
      error: '该模型不在已勾选的模型列表中',
    });
    expect(failing.setActiveModel).toHaveBeenCalledWith('m2');
  });

  it('model:setReasoningEffort 校验类型并转发 setReasoningEffort（失败/错误透传）', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    const set = handlers.get('model:setReasoningEffort')!;
    expect(await set({}, 'high')).toEqual({ ok: true, reasoningEffort: 'high' });
    expect(d.setReasoningEffort).toHaveBeenCalledWith('high');
    expect(await set({}, '')).toEqual({ ok: true, reasoningEffort: '' });
    expect(d.setReasoningEffort).toHaveBeenCalledWith('');
    for (const bad of [undefined, 42, null, {}, ['high']]) {
      expect(await set({}, bad)).toEqual({ ok: false, error: '无效的推理等级' });
    }
    expect(d.setReasoningEffort).toHaveBeenCalledTimes(2);

    handlers.clear();
    const failing = deps({
      setReasoningEffort: vi.fn(async () => ({
        ok: false,
        error: '当前有任务在执行，请等待结束后再切换推理等级',
      })),
    });
    registerIpc(failing);
    await expect(handlers.get('model:setReasoningEffort')!({}, 'low')).resolves.toEqual({
      ok: false,
      error: '当前有任务在执行，请等待结束后再切换推理等级',
    });
  });

  it('permission:set 校验审批模式并转发 savePermissionMode（失败结果透传）', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    const set = handlers.get('permission:set')!;
    expect(set({}, 'acceptEdits')).toEqual({ ok: true, permissionMode: 'acceptEdits' });
    expect(d.savePermissionMode).toHaveBeenCalledWith('acceptEdits');
    expect(set({}, 'bypassPermissions')).toEqual({ ok: true, permissionMode: 'bypassPermissions' });
    expect(d.savePermissionMode).toHaveBeenCalledWith('bypassPermissions');
    // plan 是临时态、不落盘；非法类型/未知值一律拒绝且不转发
    for (const bad of ['plan', 'nope', '', undefined, 42, null, {}, ['default']]) {
      expect(set({}, bad)).toEqual({ ok: false, error: '不支持的审批模式' });
    }
    expect(d.savePermissionMode).toHaveBeenCalledTimes(2);

    handlers.clear();
    const failing = deps({
      savePermissionMode: vi.fn(() => ({ ok: false, error: '磁盘只读' })),
    });
    registerIpc(failing);
    expect(handlers.get('permission:set')!({}, 'default')).toEqual({ ok: false, error: '磁盘只读' });
  });

  it('subagents:set 校验布尔值并转发 saveSubagentsEnabled（失败结果透传）', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    const set = handlers.get('subagents:set')!;
    expect(set({}, true)).toEqual({ ok: true, enabled: true });
    expect(d.saveSubagentsEnabled).toHaveBeenCalledWith(true);
    expect(set({}, false)).toEqual({ ok: true, enabled: false });
    expect(d.saveSubagentsEnabled).toHaveBeenCalledWith(false);
    // 非布尔值（缺参/字符串/数字/null/对象/数组）一律拒绝且不转发
    for (const bad of [undefined, 'true', 'false', 1, 0, null, {}, ['true']]) {
      expect(set({}, bad)).toEqual({ ok: false, error: 'enabled 必须是布尔值' });
    }
    expect(d.saveSubagentsEnabled).toHaveBeenCalledTimes(2);

    handlers.clear();
    const failing = deps({
      saveSubagentsEnabled: vi.fn(() => ({ ok: false as const, error: '磁盘只读' })),
    });
    registerIpc(failing);
    expect(handlers.get('subagents:set')!({}, true)).toEqual({ ok: false, error: '磁盘只读' });
    expect(failing.saveSubagentsEnabled).toHaveBeenCalledWith(true);
  });

  it('config:saveAdvanced 校验对象并转发 saveAdvancedConfig（字段透传）', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    const save = handlers.get('config:saveAdvanced')!;
    const patch = {
      mcpServers: [{ name: 'm1', url: 'https://x/mcp' }],
      permissionMode: 'acceptEdits',
      sandbox: { enabled: true, autoAllow: false, networkEnabled: true },
      attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
    };
    await expect(save({}, patch)).resolves.toEqual({ ok: true });
    expect(d.saveAdvancedConfig).toHaveBeenCalledWith(patch);
    // 非 plain object（缺参/数组/字符串/数字/null）不转发，直接返回中文错误
    for (const bad of [undefined, null, 'x', 42, ['mcp_servers'], []]) {
      expect(await save({}, bad)).toEqual({ ok: false, error: '无效的高级配置' });
    }
    expect(d.saveAdvancedConfig).toHaveBeenCalledTimes(1);

    // 依赖返回的失败结果（写盘失败 / 后端不可达 / 热重载 409）原样透传
    handlers.clear();
    const failing = deps({
      saveAdvancedConfig: vi.fn(async () => ({
        ok: false as const,
        error: '当前有任务正在执行，请等待结束后再保存',
      })),
    });
    registerIpc(failing);
    await expect(handlers.get('config:saveAdvanced')!({}, { permissionMode: 'default' })).resolves.toEqual({
      ok: false,
      error: '当前有任务正在执行，请等待结束后再保存',
    });
    expect(failing.saveAdvancedConfig).toHaveBeenCalledWith({ permissionMode: 'default' });

    // 成功结果（含 coordinatorMode/forkEnabled/hooks/mcpServers/mcpErrors/sandbox/attachments）原样透传
    handlers.clear();
    const full = deps({
      saveAdvancedConfig: vi.fn(async () => ({
        ok: true as const,
        model: 'm1',
        provider: 'p1',
        protocol: 'openai',
        permissionMode: 'acceptEdits' as const,
        subagentsEnabled: true,
        coordinatorMode: true,
        forkEnabled: false,
        configured: { subagentsEnabled: true, coordinatorMode: true, forkEnabled: true },
        hooks: 0,
        mcpServers: ['m1'],
        mcpErrors: { m1: 'connection refused' },
        sandbox: { enabled: true, autoAllow: false, networkEnabled: true },
        attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
      })),
    });
    registerIpc(full);
    await expect(
      handlers.get('config:saveAdvanced')!({}, { sandbox: { enabled: true, autoAllow: false, networkEnabled: true } }),
    ).resolves.toEqual({
      ok: true,
      model: 'm1',
      provider: 'p1',
      protocol: 'openai',
      permissionMode: 'acceptEdits',
      subagentsEnabled: true,
      coordinatorMode: true,
      forkEnabled: false,
      configured: { subagentsEnabled: true, coordinatorMode: true, forkEnabled: true },
      hooks: 0,
      mcpServers: ['m1'],
      mcpErrors: { m1: 'connection refused' },
      sandbox: { enabled: true, autoAllow: false, networkEnabled: true },
      attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
    });
  });

  it('agents:set 校验三布尔与可选递归深度并转发 setAgentSettings（失败结果透传）', async () => {
    handlers.clear();
    const d = deps();
    registerIpc(d);
    const set = handlers.get('agents:set')!;
    const settings = { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true };
    await expect(set({}, settings)).resolves.toEqual({ ok: true });
    expect(d.setAgentSettings).toHaveBeenCalledWith(settings);
    expect(d.setAgentSettings).toHaveBeenCalledTimes(1);

    // 带递归深度（0..5 整数）时一并转发
    const withDepth = { ...settings, maxSubagentDepth: 0 };
    await expect(set({}, withDepth)).resolves.toEqual({ ok: true });
    expect(d.setAgentSettings).toHaveBeenLastCalledWith(withDepth);
    const withDepth5 = { ...settings, maxSubagentDepth: 5 };
    await expect(set({}, withDepth5)).resolves.toEqual({ ok: true });
    expect(d.setAgentSettings).toHaveBeenLastCalledWith(withDepth5);
    const callsAfterValid = d.setAgentSettings.mock.calls.length;

    // 非对象 / 字段非布尔 / 缺字段 / 非法深度一律拒绝且不转发
    const badCases: unknown[] = [
      undefined,
      null,
      'x',
      42,
      [],
      {},
      { subagentsEnabled: true, coordinatorMode: false },
      { subagentsEnabled: true, coordinatorMode: false, forkEnabled: 'true' },
      { subagentsEnabled: 1, coordinatorMode: false, forkEnabled: true },
      { subagentsEnabled: true, coordinatorMode: null, forkEnabled: true },
      { ...settings, maxSubagentDepth: -1 },
      { ...settings, maxSubagentDepth: 6 },
      { ...settings, maxSubagentDepth: 1.5 },
      { ...settings, maxSubagentDepth: '2' },
      { ...settings, maxSubagentDepth: null },
    ];
    for (const bad of badCases) {
      const result = (await set({}, bad)) as { ok: boolean; error?: string };
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    }
    expect(d.setAgentSettings).toHaveBeenCalledTimes(callsAfterValid);

    // 写盘失败结果透传
    handlers.clear();
    const failing = deps({
      setAgentSettings: vi.fn(async () => ({ ok: false as const, error: '磁盘只读' })),
    });
    registerIpc(failing);
    await expect(handlers.get('agents:set')!({}, settings)).resolves.toEqual({
      ok: false,
      error: '磁盘只读',
    });
    expect(failing.setAgentSettings).toHaveBeenCalledWith(settings);
  });

  it('拒绝空路径/非法参数', () => {
    handlers.clear();
    registerIpc(deps());
    const fn = handlers.get('project:switch')!;
    expect(() => fn({}, '')).toThrow('invalid project path');
    expect(() => fn({}, 42)).toThrow('invalid project path');
    const observe = handlers.get('observe:open')!;
    expect(() => observe({}, '')).toThrow('invalid session id');
    expect(() => observe({}, 42)).toThrow('invalid session id');
    const theme = handlers.get('window:theme')!;
    expect(() => theme({}, 'dark')).toThrow('invalid theme');
    expect(() => theme({}, undefined)).toThrow('invalid theme');
    const save = handlers.get('config:save')!;
    expect(() => save({}, [])).toThrow('invalid providers');
    expect(() => save({}, 'x')).toThrow('invalid providers');
    expect(() => save({}, [null])).toThrow('invalid provider');
    const models = handlers.get('models:fetch')!;
    expect(() => models({}, null)).toThrow('invalid model request');
    expect(() => models({}, { baseUrl: 'https://x', apiKey: 42 })).toThrow('invalid model request');
  });
});
