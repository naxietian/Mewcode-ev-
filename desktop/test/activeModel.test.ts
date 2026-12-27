import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  switchActiveModel,
  switchReasoningEffort,
  type ActiveModelDeps,
} from '../src/activeModel';
import { BACKEND_UNREACHABLE_ERROR, type ReloadBackendConfigResult } from '../src/reload';
import { emptyProvider, readProviders, writeProviders, type ProviderEntry } from '../src/setup';

const dirs: string[] = [];
function tempHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'mewcode-active-model-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function provider(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    ...emptyProvider(),
    name: 'deepseek',
    protocol: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-1234567890',
    model: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    ...overrides,
  };
}

/** 已有一个可切换模型（deepseek-chat / deepseek-reasoner）的 home。 */
function homeWithProvider(): string {
  const home = tempHome();
  writeProviders(home, [provider()]);
  return home;
}

function deps(home: string, overrides: Partial<ActiveModelDeps> = {}): ActiveModelDeps {
  return {
    home,
    isBackendReady: () => true,
    backendUrl: () => 'http://127.0.0.1:5200',
    backendToken: () => 'tok-1',
    ...overrides,
  };
}

function reloadOk(model?: string): ReturnType<typeof vi.fn> {
  return vi.fn(async (): Promise<ReloadBackendConfigResult> => (model ? { ok: true, model } : { ok: true }));
}

describe('switchActiveModel（写盘 + 热重载后端）', () => {
  it('后端就绪且热重载成功：返回后端生效模型，配置持久化', async () => {
    const home = homeWithProvider();
    const reload = reloadOk('deepseek-reasoner');
    const log = vi.fn();

    const result = await switchActiveModel('  deepseek-reasoner  ', deps(home, { reload, log }));

    expect(result).toEqual({ ok: true, model: 'deepseek-reasoner' });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith('http://127.0.0.1:5200', 'tok-1');
    const saved = readProviders(home);
    expect(saved[0].model).toBe('deepseek-reasoner');
    expect(saved[0].models).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(log).toHaveBeenCalled();
  });

  it('热重载 200 未回传 model 时回显请求的（去空白）模型', async () => {
    const home = homeWithProvider();
    const reload = reloadOk();

    const result = await switchActiveModel(' deepseek-reasoner ', deps(home, { reload }));

    expect(result).toEqual({ ok: true, model: 'deepseek-reasoner' });
    expect(readProviders(home)[0].model).toBe('deepseek-reasoner');
  });

  it('热重载失败（如任务执行中）：配置保持已保存，返回 ok:false + model + 原始错误', async () => {
    const home = homeWithProvider();
    const busy = '当前有任务正在执行，请等待结束后再保存';
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => ({ ok: false, error: busy }));

    const result = await switchActiveModel('deepseek-reasoner', deps(home, { reload }));

    expect(result).toEqual({ ok: false, model: 'deepseek-reasoner', error: busy });
    // 写盘发生在重载之前：即使本次未生效，重启后仍是新模型
    expect(readProviders(home)[0].model).toBe('deepseek-reasoner');
  });

  it('后端未运行：不调用重载，返回“配置已保存但后端未运行”提示且配置已保存', async () => {
    const home = homeWithProvider();
    const reload = reloadOk('deepseek-reasoner');

    const result = await switchActiveModel(
      'deepseek-reasoner',
      deps(home, { reload, isBackendReady: () => false, backendUrl: () => '' }),
    );

    expect(result).toEqual({ ok: false, model: 'deepseek-reasoner', error: BACKEND_UNREACHABLE_ERROR });
    expect(reload).not.toHaveBeenCalled();
    expect(readProviders(home)[0].model).toBe('deepseek-reasoner');
  });

  it('没有 provider 配置：写盘抛错，原样返回错误且不调用重载', async () => {
    const home = tempHome();
    const reload = reloadOk('deepseek-reasoner');

    const result = await switchActiveModel('deepseek-reasoner', deps(home, { reload }));

    expect(result).toEqual({ ok: false, error: '还没有配置模型服务，请先在设置里添加' });
    expect(result.model).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it('模型不在已勾选列表 / 模型名为空：不写盘也不重载', async () => {
    const home = homeWithProvider();
    const configPath = join(home, '.mewcode', 'config.yaml');
    const before = readFileSync(configPath, 'utf8');
    const reload = reloadOk('x');

    await expect(switchActiveModel('gpt-4o', deps(home, { reload }))).resolves.toEqual({
      ok: false,
      error: '该模型不在已勾选的模型列表中',
    });
    await expect(switchActiveModel('   ', deps(home, { reload }))).resolves.toEqual({
      ok: false,
      error: '模型名不能为空',
    });

    expect(reload).not.toHaveBeenCalled();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(readProviders(home)[0].model).toBe('deepseek-chat');
  });

  it('重载实现意外抛错时兜底为后端不可达，不向外 reject', async () => {
    const home = homeWithProvider();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => {
      throw new Error('boom');
    });

    const result = await switchActiveModel('deepseek-reasoner', deps(home, { reload }));

    expect(result).toEqual({ ok: false, model: 'deepseek-reasoner', error: BACKEND_UNREACHABLE_ERROR });
    expect(readProviders(home)[0].model).toBe('deepseek-reasoner');
  });
});

describe('switchReasoningEffort（写盘 + 热重载后端）', () => {
  it('high：写入配置并热重载成功，返回生效等级', async () => {
    const home = homeWithProvider();
    const reload = reloadOk();
    const log = vi.fn();

    const result = await switchReasoningEffort('  HIGH ', deps(home, { reload, log }));

    expect(result).toEqual({ ok: true, reasoningEffort: 'high' });
    expect(reload).toHaveBeenCalledWith('http://127.0.0.1:5200', 'tok-1');
    expect(readProviders(home)[0].reasoningEffort).toBe('high');
  });

  it('空串：删除字段恢复默认并热重载，返回空串', async () => {
    const home = homeWithProvider();
    const reload = reloadOk();
    await switchReasoningEffort('low', deps(home, { reload }));
    expect(readProviders(home)[0].reasoningEffort).toBe('low');

    const result = await switchReasoningEffort('', deps(home, { reload }));

    expect(result).toEqual({ ok: true, reasoningEffort: '' });
    expect(readProviders(home)[0].reasoningEffort).toBeUndefined();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('非法值：不落盘、不重载', async () => {
    const home = homeWithProvider();
    const reload = reloadOk();
    const configPath = join(home, '.mewcode', 'config.yaml');
    const before = readFileSync(configPath, 'utf8');

    const result = await switchReasoningEffort('max', deps(home, { reload }));

    expect(result).toEqual({
      ok: false,
      error: '不支持的推理等级：只允许 low / medium / high 或留空表示默认',
    });
    expect(reload).not.toHaveBeenCalled();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it('后端未就绪：配置已保存但返回不可达（不 reject）', async () => {
    const home = homeWithProvider();
    const reload = reloadOk();
    const result = await switchReasoningEffort(
      'medium',
      deps(home, { reload, isBackendReady: () => false }),
    );

    expect(result).toEqual({
      ok: false,
      reasoningEffort: 'medium',
      error: BACKEND_UNREACHABLE_ERROR,
    });
    expect(reload).not.toHaveBeenCalled();
    expect(readProviders(home)[0].reasoningEffort).toBe('medium');
  });

  it('重载失败时透传后端错误并保留已保存等级', async () => {
    const home = homeWithProvider();
    const reload = vi.fn(async (): Promise<ReloadBackendConfigResult> => ({
      ok: false,
      error: '忙碌，稍后重试',
    }));
    const result = await switchReasoningEffort('low', deps(home, { reload }));

    expect(result).toEqual({ ok: false, reasoningEffort: 'low', error: '忙碌，稍后重试' });
    expect(readProviders(home)[0].reasoningEffort).toBe('low');
  });
});
