import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildProviderEntriesBlock,
  emptyProvider,
  hasProviderConfig,
  mergeConfigYaml,
  normalizeProvider,
  parseProvidersYaml,
  readPermissionMode,
  readProviders,
  readSubagentsEnabled,
  restrictConfigPermissions,
  setProviderModel,
  setProviderReasoningEffort,
  userConfigPath,
  validateProviders,
  writeAdvancedConfig,
  writeAgentSettings,
  writePermissionMode,
  writeProviders,
  writeSubagentsEnabled,
  writeUserConfig,
  type AdvancedConfigPatch,
  type PersistedPermissionMode,
  type ProviderEntry,
} from '../src/setup';
import { isConfigSelfWriteRecent, resetConfigSelfWrite } from '../src/configSelfWrite';

const dirs: string[] = [];
function tempHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'mewcode-setup-'));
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
    thinking: true,
    contextWindow: 128000,
    ...overrides,
  };
}

describe('多模型服务配置读写', () => {
  it('多 provider 往返（含 models/thinking/context_window 与引号转义）', () => {
    const home = tempHome();
    const list = [
      provider({ name: "DeepSeek's", apiKey: "sk-a'b", model: 'deepseek-chat', models: ['deepseek-chat'], availableModels: ['deepseek-chat', 'deepseek-reasoner'] }),
      provider({ name: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant', model: 'claude-sonnet-4', models: ['claude-sonnet-4'], availableModels: ['claude-sonnet-4', 'claude-opus-4'], thinking: false, contextWindow: undefined }),
    ];
    const path = writeProviders(home, list);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('providers:');
    expect(text).toContain("name: 'DeepSeek''s'");
    expect(text).toContain('protocol: anthropic');
    expect(text).not.toContain('thinking: true\n    protocol');
    const back = readProviders(home);
    expect(back).toHaveLength(2);
    expect(back[0].name).toBe("DeepSeek's");
    expect(back[0].apiKey).toBe("sk-a'b");
    expect(back[0].models).toEqual(['deepseek-chat']);
    expect(back[0].availableModels).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(back[0].thinking).toBe(true);
    expect(back[0].contextWindow).toBe(128000);
    expect(back[1].protocol).toBe('anthropic');
    expect(back[1].thinking).toBe(false);
    expect(back[1].contextWindow).toBeUndefined();
    expect(back[1].models).toEqual(['claude-sonnet-4']);
    expect(back[1].availableModels).toEqual(['claude-sonnet-4', 'claude-opus-4']);
  });

  it('合并写盘保留其它顶层配置段与注释', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    const existing = `# top comment\nproviders:\n  - name: 'old'\n    protocol: openai\n    base_url: 'https://old/v1'\n    api_key: 'sk-old'\n    model: 'old-model'\npermission_mode: default\nmcp_servers:\n  foo:\n    command: bar\n`;
    writeFileSync(join(mc, 'config.yaml'), existing, { encoding: 'utf8', flag: 'w' });
    writeProviders(home, [provider()]);
    const text = readFileSync(join(home, '.mewcode', 'config.yaml'), 'utf8');
    expect(text).toContain('permission_mode: default');
    expect(text).toContain('mcp_servers:\n  foo:\n    command: bar');
    expect(text).not.toContain('old-model');
    // .bak 保留了旧内容
    expect(readFileSync(join(home, '.mewcode', 'config.yaml.bak'), 'utf8')).toContain('old-model');
  });

  it('校验：至少一个服务，字段缺失/协议非法有明确错误', () => {
    expect(validateProviders([])).toContain('至少保留一个');
    expect(validateProviders([provider({ name: ' ' })])).toContain('缺少服务名称');
    expect(validateProviders([provider({ baseUrl: 'ftp://x' })])).toContain('http(s)');
    expect(validateProviders([provider({ model: '' })])).toContain('未选择模型');
    expect(validateProviders([provider({ apiKey: '' })])).toContain('API Key');
    expect(validateProviders([provider({ protocol: 'x' as never })])).toContain('API 格式');
    expect(validateProviders([provider()])).toBeNull();
  });

  it('normalizeProvider 补全默认、去重并补入当前模型', () => {
    const p = normalizeProvider({ name: ' x ', protocol: 'bogus' as never, model: 'm2', models: ['m1', 'm1', 'm2'] });
    expect(p.name).toBe('x');
    expect(p.protocol).toBe('openai-compat');
    expect(p.models).toEqual(['m1', 'm2']);
    expect(normalizeProvider({ model: 'm9', models: ['m1'] }).models).toEqual(['m9', 'm1']);
    expect(normalizeProvider({ model: 'm9', models: ['m1'], availableModels: ['m1', 'm2'] }).availableModels).toEqual([
      'm1',
      'm2',
      'm9',
    ]);
    expect(normalizeProvider({ model: 'm9', models: ['m1'] }).availableModels).toEqual(['m9', 'm1']);
    expect(p.contextWindow).toBeUndefined();
    expect(normalizeProvider({ contextWindow: 1000.9 }).contextWindow).toBe(1000);
  });

  it('writeUserConfig 只更新第一个 provider，保留其余与旧 Key', () => {
    const home = tempHome();
    writeProviders(home, [provider({ name: 'first', apiKey: 'sk-old-key' }), provider({ name: 'second', apiKey: 'sk-2' })]);
    writeUserConfig(home, {
      apiKey: '',
      keepKey: true,
      baseUrl: 'https://new.example/v1',
      model: 'new-model',
      protocol: 'openai',
      workspace: 'C:\\ws',
    });
    const list = readProviders(home);
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe('first');
    expect(list[0].apiKey).toBe('sk-old-key');
    expect(list[0].baseUrl).toBe('https://new.example/v1');
    expect(list[0].model).toBe('new-model');
    expect(list[0].models).toContain('new-model');
    expect(list[1].name).toBe('second');
  });

  it('parseProvidersYaml 兼容旧版单 provider 与 flow 列表', () => {
    const old = `providers:\n  - name: default\n    protocol: openai-compat\n    base_url: 'https://x/v1' # comment\n    api_key: 'sk-1'\n    model: 'm1'\n    models: [m1, 'm2']\n`;
    const list = parseProvidersYaml(old);
    expect(list).toHaveLength(1);
    expect(list[0].baseUrl).toBe('https://x/v1');
    expect(list[0].models).toEqual(['m1', 'm2']);
    expect(parseProvidersYaml('')).toEqual([]);
  });

  it('parseProvidersYaml 保留 available_models（块列表与 flow 列表）', () => {
    const text = `providers:\n  - name: a\n    protocol: openai-compat\n    base_url: 'https://x/v1'\n    api_key: 'sk-1'\n    model: 'm1'\n    models:\n      - 'm1'\n    available_models:\n      - 'm1'\n      - 'm2'\n  - name: b\n    protocol: openai\n    base_url: 'https://y/v1'\n    api_key: 'sk-2'\n    model: 'n1'\n    models: [n1]\n    available_models: [n1, n2]\n`;
    const list = parseProvidersYaml(text);
    expect(list).toHaveLength(2);
    expect(list[0].models).toEqual(['m1']);
    expect(list[0].availableModels).toEqual(['m1', 'm2']);
    expect(list[1].models).toEqual(['n1']);
    expect(list[1].availableModels).toEqual(['n1', 'n2']);
  });

  it('mergeConfigYaml 无现有内容/无 providers 段时插入', () => {
    const block = buildProviderEntriesBlock([provider()]);
    expect(mergeConfigYaml(null, block)).toContain('providers:');
    const merged = mergeConfigYaml('permission_mode: plan\n', block);
    expect(merged.indexOf('providers:')).toBeLessThan(merged.indexOf('permission_mode: plan'));
  });
});

describe('setProviderModel（切换当前模型并持久化）', () => {
  it('切到已勾选模型：写回 config.yaml、返回最新列表并保留其它字段/服务', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    writeProviders(home, [
      provider({
        name: 'active',
        model: 'deepseek-chat',
        models: ['deepseek-chat', 'deepseek-reasoner'],
        availableModels: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4'],
      }),
      provider({
        name: 'second',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant',
        model: 'claude-sonnet-4',
        models: ['claude-sonnet-4', 'claude-opus-4'],
      }),
    ]);
    // 手动追加其它顶层配置，验证切换模型只替换 providers 段、不覆盖它们
    const path = join(mc, 'config.yaml');
    writeFileSync(
      path,
      `${readFileSync(path, 'utf8')}permission_mode: plan\nmcp_servers:\n  foo:\n    command: bar\n`,
      'utf8',
    );

    const updated = setProviderModel(home, '  deepseek-reasoner  ');

    expect(updated).toHaveLength(2);
    expect(updated[0].model).toBe('deepseek-reasoner');
    expect(updated[0].models).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    // 其余服务原样保留
    expect(updated[1].name).toBe('second');
    expect(updated[1].model).toBe('claude-sonnet-4');

    const back = readProviders(home);
    expect(back[0].model).toBe('deepseek-reasoner');
    expect(back[0].models).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(back[0].availableModels).toEqual(['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4']);
    // 当前服务的其它字段不丢
    expect(back[0].name).toBe('active');
    expect(back[0].baseUrl).toBe('https://api.deepseek.com/v1');
    expect(back[0].apiKey).toBe('sk-test-1234567890');
    expect(back[0].thinking).toBe(true);
    expect(back[0].contextWindow).toBe(128000);
    expect(back[1]).toMatchObject({
      name: 'second',
      model: 'claude-sonnet-4',
      protocol: 'anthropic',
      apiKey: 'sk-ant',
    });
    // 其它顶层配置段保留
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('permission_mode: plan');
    expect(text).toContain('mcp_servers:\n  foo:\n    command: bar');
    expect(text).toContain("model: 'deepseek-reasoner'");
  });

  it('模型不在已勾选列表时抛错且不改写配置', () => {
    const home = tempHome();
    writeProviders(home, [
      provider({ model: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-reasoner'] }),
    ]);
    const path = join(home, '.mewcode', 'config.yaml');
    const before = readFileSync(path, 'utf8');

    expect(() => setProviderModel(home, 'gpt-4o')).toThrow('该模型不在已勾选的模型列表中');

    expect(readProviders(home)[0].model).toBe('deepseek-chat');
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('没有 provider / 模型名为空时抛错且不写坏配置', () => {
    const empty = tempHome();
    expect(() => setProviderModel(empty, 'deepseek-chat')).toThrow('还没有配置模型服务，请先在设置里添加');

    const home = tempHome();
    writeProviders(home, [provider()]);
    expect(() => setProviderModel(home, '')).toThrow('模型名不能为空');
    expect(() => setProviderModel(home, '   ')).toThrow('模型名不能为空');
    expect(readProviders(home)[0].model).toBe('deepseek-chat');
  });

  it('models 为空时把当前模型写成 [model] 并同步 available_models', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    writeFileSync(
      join(mc, 'config.yaml'),
      "providers:\n  - name: 'p'\n    protocol: openai-compat\n    base_url: 'https://x/v1'\n    api_key: 'sk-1'\n    model: ''\n",
      'utf8',
    );

    const updated = setProviderModel(home, 'm-new');

    expect(updated[0].model).toBe('m-new');
    expect(updated[0].models).toEqual(['m-new']);
    const back = readProviders(home);
    expect(back[0].model).toBe('m-new');
    expect(back[0].models).toEqual(['m-new']);
    expect(back[0].availableModels).toEqual(['m-new']);
  });
});

describe('审批模式持久化（writePermissionMode / readPermissionMode）', () => {
  it('更新已有 permission_mode：原地替换、不重复插入，并保留 providers/models/其它顶层段', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    writeProviders(home, [
      provider({
        model: 'deepseek-chat',
        models: ['deepseek-chat', 'deepseek-reasoner'],
        availableModels: ['deepseek-chat', 'deepseek-reasoner'],
      }),
    ]);
    const path = join(mc, 'config.yaml');
    writeFileSync(
      path,
      `${readFileSync(path, 'utf8')}permission_mode: default\nmcp_servers:\n  foo:\n    command: bar\n`,
      'utf8',
    );

    const saved = writePermissionMode(home, 'acceptEdits');

    expect(saved).toBe('acceptEdits');
    expect(readPermissionMode(home)).toBe('acceptEdits');
    const text = readFileSync(path, 'utf8');
    expect(text.match(/^permission_mode:/gm)).toHaveLength(1);
    expect(text).toContain('permission_mode: acceptEdits');
    expect(text).not.toContain('permission_mode: default');
    expect(text).toContain('mcp_servers:\n  foo:\n    command: bar');
    // 模型配置原样保留
    const back = readProviders(home);
    expect(back[0].model).toBe('deepseek-chat');
    expect(back[0].models).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(back[0].availableModels).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    // 已生成 .bak 备份
    expect(readFileSync(`${path}.bak`, 'utf8')).toContain('permission_mode: default');
  });

  it('缺少 permission_mode 时插入到 providers 之前，且同样保留其它配置', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    writeProviders(home, [provider()]);
    const path = join(mc, 'config.yaml');
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^permission_mode:.*\n/m, ''), 'utf8');
    writeFileSync(path, `${readFileSync(path, 'utf8')}hooks:\n  - name: h\n`, 'utf8');

    writePermissionMode(home, 'bypassPermissions');

    expect(readPermissionMode(home)).toBe('bypassPermissions');
    const text = readFileSync(path, 'utf8');
    expect(text.indexOf('permission_mode: bypassPermissions')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('permission_mode: bypassPermissions')).toBeLessThan(text.indexOf('providers:'));
    expect(text).toContain('hooks:\n  - name: h');
    expect(readProviders(home)[0].model).toBe('deepseek-chat');
  });

  it('配置不存在时也能写入；readPermissionMode 对缺失/非法/plan 回退 default', () => {
    const home = tempHome();
    expect(readPermissionMode(home)).toBe('default');
    writePermissionMode(home, 'default');
    expect(readPermissionMode(home)).toBe('default');

    const mc = join(home, '.mewcode');
    const path = join(mc, 'config.yaml');
    const raw = "permission_mode: plan\nproviders: []\n";
    writeFileSync(path, raw, 'utf8');
    expect(readPermissionMode(home)).toBe('default');
    writeFileSync(path, "permission_mode: nope\nproviders: []\n", 'utf8');
    expect(readPermissionMode(home)).toBe('default');
  });

  it('非法模式抛错且不改写已有配置；plan 不允许落盘', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    const path = join(home, '.mewcode', 'config.yaml');
    const before = readFileSync(path, 'utf8');
    for (const bad of ['plan', 'nope', '', 'ACCEPT_EDITS']) {
      expect(() => writePermissionMode(home, bad)).toThrow('不支持的审批模式');
    }
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(readPermissionMode(home)).toBe('default');
  });

  it('三种合法模式都能写入并读回', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    const modes: PersistedPermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions'];
    for (const mode of modes) {
      expect(writePermissionMode(home, mode)).toBe(mode);
      expect(readPermissionMode(home)).toBe(mode);
    }
  });
});

describe('子智能体开关持久化（readSubagentsEnabled / writeSubagentsEnabled）', () => {
  it('缺失配置/缺失字段/非法值默认开启；true/false 正确读回；只认顶层键', () => {
    const home = tempHome();
    expect(readSubagentsEnabled(home)).toBe(true);

    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    const path = join(mc, 'config.yaml');
    writeFileSync(path, 'providers: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(true);

    writeFileSync(path, 'enable_subagents: false\nproviders: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(false);
    writeFileSync(path, 'enable_subagents: true\nproviders: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(true);
    // 引号 / 行尾注释 / 大小写
    writeFileSync(path, "enable_subagents: 'false'  # 关闭\nproviders: []\n", 'utf8');
    expect(readSubagentsEnabled(home)).toBe(false);
    writeFileSync(path, 'enable_subagents: FALSE\nproviders: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(false);
    writeFileSync(path, 'enable_subagents: "true"\nproviders: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(true);
    // 非法值回落开启
    writeFileSync(path, 'enable_subagents: maybe\nproviders: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(true);
    // 嵌套同名键不算顶层
    writeFileSync(path, 'mcp_servers:\n  enable_subagents: false\nproviders: []\n', 'utf8');
    expect(readSubagentsEnabled(home)).toBe(true);
  });

  it('插入新字段：插到 providers 前，保留 providers/permission_mode/mcp/hooks/注释并生成 .bak', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    const path = join(mc, 'config.yaml');
    const existing = `# header comment\nproviders:\n  - name: 'old'\n    protocol: openai\n    base_url: 'https://old/v1'\n    api_key: 'sk-old'\n    model: 'old-model'\npermission_mode: acceptEdits\nmcp_servers:\n  foo:\n    command: bar\nhooks:\n  - name: h\n`;
    writeFileSync(path, existing, 'utf8');

    expect(writeSubagentsEnabled(home, false)).toBe(false);

    const text = readFileSync(path, 'utf8');
    expect(text.match(/^enable_subagents:/gm)).toHaveLength(1);
    expect(text).toContain('enable_subagents: false');
    expect(text.indexOf('enable_subagents: false')).toBeLessThan(text.indexOf('providers:'));
    expect(text).toContain('# header comment');
    expect(text).toContain('permission_mode: acceptEdits');
    expect(text).toContain('mcp_servers:\n  foo:\n    command: bar');
    expect(text).toContain('hooks:\n  - name: h');
    expect(text).toContain("model: 'old-model'");
    // 原有配置读取不受影响
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readPermissionMode(home)).toBe('acceptEdits');
    expect(readProviders(home)[0].model).toBe('old-model');
    // .bak 保留插入前内容
    expect(readFileSync(`${path}.bak`, 'utf8')).toBe(existing);
  });

  it('更新已有字段：原地替换为 true/false，不重复插入，保留其它配置与注释', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    const path = join(home, '.mewcode', 'config.yaml');
    writeFileSync(
      path,
      `${readFileSync(path, 'utf8')}# 子智能体开关\nenable_subagents: true\nmcp_servers:\n  foo:\n    command: bar\n`,
      'utf8',
    );

    expect(writeSubagentsEnabled(home, false)).toBe(false);
    expect(readSubagentsEnabled(home)).toBe(false);
    let text = readFileSync(path, 'utf8');
    expect(text.match(/^enable_subagents:/gm)).toHaveLength(1);
    expect(text).toContain('# 子智能体开关');
    expect(text).toContain('enable_subagents: false');
    expect(text).not.toContain('enable_subagents: true');
    expect(text).toContain('mcp_servers:\n  foo:\n    command: bar');
    expect(readProviders(home)[0].model).toBe('deepseek-chat');
    expect(readPermissionMode(home)).toBe('default');

    // 再切回 true 仍只有一行
    expect(writeSubagentsEnabled(home, true)).toBe(true);
    expect(readSubagentsEnabled(home)).toBe(true);
    text = readFileSync(path, 'utf8');
    expect(text.match(/^enable_subagents:/gm)).toHaveLength(1);
    expect(text).toContain('enable_subagents: true');
    expect(text).not.toContain('enable_subagents: false');
  });

  it('已有重复 enable_subagents 行时合并为一行且保留中间与其它顶层配置', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    const path = join(mc, 'config.yaml');
    writeFileSync(
      path,
      `enable_subagents: true\npermission_mode: default\nenable_subagents: false\nmcp_servers:\n  foo:\n    command: bar\nproviders:\n  - name: 'p'\n    protocol: openai\n    base_url: 'https://x/v1'\n    api_key: 'sk-1'\n    model: 'm1'\n`,
      'utf8',
    );

    expect(writeSubagentsEnabled(home, false)).toBe(false);

    const text = readFileSync(path, 'utf8');
    expect(text.match(/^enable_subagents:/gm)).toHaveLength(1);
    expect(text).toContain('enable_subagents: false');
    expect(text).toContain('permission_mode: default');
    expect(text).toContain('mcp_servers:\n  foo:\n    command: bar');
    expect(readProviders(home)[0].apiKey).toBe('sk-1');
    expect(readSubagentsEnabled(home)).toBe(false);
  });

  it('配置不存在时创建最小文件；无 providers 时插到文件头注释之后；非法入参抛错且不改写', () => {
    const home = tempHome();
    const path = join(home, '.mewcode', 'config.yaml');
    expect(readSubagentsEnabled(home)).toBe(true);
    expect(writeSubagentsEnabled(home, true)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('enable_subagents: true\n');
    expect(readSubagentsEnabled(home)).toBe(true);
    // 新建文件不产生 .bak；后续修改会备份上一次内容
    expect(existsSync(`${path}.bak`)).toBe(false);
    expect(writeSubagentsEnabled(home, false)).toBe(false);
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('enable_subagents: false\n');
    expect(readFileSync(`${path}.bak`, 'utf8')).toBe('enable_subagents: true\n');

    const before = readFileSync(path, 'utf8');
    expect(() => writeSubagentsEnabled(home, 'false' as never)).toThrow('enabled 必须是布尔值');
    expect(() => writeSubagentsEnabled(home, 0 as never)).toThrow('enabled 必须是布尔值');
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(readSubagentsEnabled(home)).toBe(false);

    // 没有 providers 的配置：保留文件头注释，插到第一个顶层键前
    const home2 = tempHome();
    const mc = join(home2, '.mewcode');
    mkdirSync(mc, { recursive: true });
    const path2 = join(mc, 'config.yaml');
    writeFileSync(path2, '# only comment\nmcp_servers:\n  foo:\n    command: bar\n', 'utf8');
    writeSubagentsEnabled(home2, false);
    const text2 = readFileSync(path2, 'utf8');
    expect(text2.startsWith('# only comment\nenable_subagents: false\nmcp_servers:')).toBe(true);
    expect(text2).toContain('mcp_servers:\n  foo:\n    command: bar');
  });

  it('迁移：旧配置无该字段时读为开启；写入后 writeProviders / writePermissionMode / setProviderModel 均保留它', () => {
    const home = tempHome();
    writeProviders(home, [
      provider({ model: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-reasoner'] }),
    ]);
    const path = join(home, '.mewcode', 'config.yaml');
    expect(readFileSync(path, 'utf8')).not.toContain('enable_subagents');
    expect(readSubagentsEnabled(home)).toBe(true);

    writeSubagentsEnabled(home, false);
    expect(readSubagentsEnabled(home)).toBe(false);

    writeProviders(home, [provider({ name: 'next', model: 'deepseek-reasoner', models: ['deepseek-reasoner'] })]);
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readFileSync(path, 'utf8')).toContain('enable_subagents: false');
    expect(readProviders(home)[0].name).toBe('next');

    writePermissionMode(home, 'acceptEdits');
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readPermissionMode(home)).toBe('acceptEdits');

    setProviderModel(home, 'deepseek-reasoner');
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readProviders(home)[0].model).toBe('deepseek-reasoner');
    // 再开启后，后续写盘仍保留最新的 true
    writeSubagentsEnabled(home, true);
    writeProviders(home, [provider()]);
    expect(readSubagentsEnabled(home)).toBe(true);
  });

  it('writeProviders 保留位于 providers 之前的 enable_subagents；writePermissionMode 保留它', () => {
    const home = tempHome();
    const mc = join(home, '.mewcode');
    mkdirSync(mc, { recursive: true });
    const path = join(mc, 'config.yaml');
    writeFileSync(
      path,
      "enable_subagents: false\nproviders:\n  - name: 'old'\n    protocol: openai\n    base_url: 'https://old/v1'\n    api_key: 'sk-old'\n    model: 'old-model'\npermission_mode: default\nmcp_servers:\n  foo:\n    command: bar\n",
      'utf8',
    );

    writeProviders(home, [provider()]);
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readProviders(home)[0].name).toBe('deepseek');
    expect(readFileSync(path, 'utf8')).toContain('enable_subagents: false');

    writePermissionMode(home, 'bypassPermissions');
    expect(readSubagentsEnabled(home)).toBe(false);
    expect(readPermissionMode(home)).toBe('bypassPermissions');
    expect(readFileSync(path, 'utf8')).toContain('mcp_servers:\n  foo:\n    command: bar');
  });
});

describe('推理等级持久化（setProviderReasoningEffort）', () => {
  it('写入 high 后 YAML 含 reasoning_effort 且解析回显；空串删除字段', () => {
    const home = tempHome();
    writeProviders(home, [provider({ thinking: true, reasoningEffort: 'low' })]);
    const path = join(home, '.mewcode', 'config.yaml');
    expect(readFileSync(path, 'utf8')).toContain('reasoning_effort: low');

    const updated = setProviderReasoningEffort(home, '  HIGH  ');
    expect(updated[0].reasoningEffort).toBe('high');
    expect(readProviders(home)[0].reasoningEffort).toBe('high');
    expect(readFileSync(path, 'utf8')).toContain('reasoning_effort: high');
    // 不影响其它字段
    expect(readProviders(home)[0]).toMatchObject({
      name: 'deepseek',
      model: 'deepseek-chat',
      thinking: true,
      contextWindow: 128000,
    });

    setProviderReasoningEffort(home, '');
    expect(readProviders(home)[0].reasoningEffort).toBeUndefined();
    expect(readFileSync(path, 'utf8')).not.toContain('reasoning_effort');
  });

  it('非法值和无服务时抛错且不改配置', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    expect(() => setProviderReasoningEffort(home, 'max')).toThrow(
      '不支持的推理等级：只允许 low / medium / high 或留空表示默认',
    );
    expect(readProviders(home)[0].reasoningEffort).toBeUndefined();

    const empty = tempHome();
    expect(() => setProviderReasoningEffort(empty, 'high')).toThrow(
      '还没有配置模型服务，请先在设置里添加',
    );
  });

  it('normalizeProvider 保留合法 reasoningEffort，validateProviders 拒绝非法值', () => {
    expect(normalizeProvider(provider({ reasoningEffort: 'medium' })).reasoningEffort).toBe('medium');
    expect(
      normalizeProvider(provider({ reasoningEffort: 'turbo' as never })).reasoningEffort,
    ).toBeUndefined();

    const ok = validateProviders([provider({ reasoningEffort: 'low' })]);
    expect(ok).toBeNull();
    const bad = validateProviders([provider({ reasoningEffort: 'turbo' as never })]);
    expect(bad).toContain('推理等级无效');
  });
});

function writeRawConfig(home: string, text: string): string {
  const path = userConfigPath(home);
  mkdirSync(join(home, '.mewcode'), { recursive: true });
  writeFileSync(path, text, 'utf8');
  return path;
}

describe('高级配置写盘（writeAdvancedConfig）', () => {
  it('全量写入 MCP/Hooks/沙箱/审批/附件并保留 providers、其它键与注释', () => {
    const home = tempHome();
    const path = writeProviders(home, [provider({ name: 'deepseek' })]);
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, `# 用户手写注释\nenable_fork: true\n${original}`, 'utf8');

    const patch: AdvancedConfigPatch = {
      mcpServers: [
        {
          name: 'fs',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\work space'],
          env: { DEBUG: '1', NODE_OPTIONS: '--max-old-space-size=512' },
        },
        {
          name: 'remote',
          url: 'https://mcp.example.com/sse',
          headers: { Authorization: 'Bearer tok' },
        },
      ],
      hooks: [
        {
          id: 'h1',
          event: 'PreToolUse',
          condition: 'write_file',
          type: 'command',
          command: 'node check.js',
          message: '禁止写入',
          reject: true,
          once: true,
          async: true,
          onError: 'ignore',
          timeout: 30,
        },
        {
          event: 'PostToolUse',
          type: 'http',
          url: 'https://hooks.example.com/notify',
          method: 'POST',
          headers: { 'X-Token': 'abc' },
          body: '{"ok":true}',
          timeout: 5,
        },
      ],
      sandbox: { enabled: true, autoAllow: false, networkEnabled: true },
      permissionMode: 'acceptEdits',
      attachments: { maxWorkspaceBytes: 1048576, maxSessionBytes: 2097152 },
    };
    resetConfigSelfWrite();
    const writtenPath = writeAdvancedConfig(home, patch);
    expect(writtenPath).toBe(path);
    const text = readFileSync(path, 'utf8');

    // 保留未涉及的其它键/注释/providers，且新段插在 providers 之前
    expect(text.startsWith('# 用户手写注释\nenable_fork: true\n')).toBe(true);
    expect(readProviders(home).map((p) => p.name)).toEqual(['deepseek']);
    expect(text.indexOf('mcp_servers:')).toBeLessThan(text.indexOf('providers:'));
    expect(text.indexOf('hooks:')).toBeLessThan(text.indexOf('providers:'));
    expect(text.indexOf('sandbox:')).toBeLessThan(text.indexOf('providers:'));
    expect(text.indexOf('permission_mode: acceptEdits')).toBeLessThan(text.indexOf('providers:'));
    expect(text.indexOf('attachments:')).toBeLessThan(text.indexOf('providers:'));

    // MCP 段（stdio 与 http 两种）
    expect(text).toContain(
      `mcp_servers:\n  - name: 'fs'\n    command: 'npx'\n    args:\n      - '-y'\n      - '@modelcontextprotocol/server-filesystem'\n      - 'C:\\work space'\n    env:\n      'DEBUG': '1'\n      'NODE_OPTIONS': '--max-old-space-size=512'\n  - name: 'remote'\n    url: 'https://mcp.example.com/sse'\n    headers:\n      'Authorization': 'Bearer tok'`,
    );
    // Hooks 段（command 与 http；onError → on_error；真值布尔才写出）
    expect(text).toContain(
      `hooks:\n  - event: 'PreToolUse'\n    id: 'h1'\n    condition: 'write_file'\n    type: 'command'\n    command: 'node check.js'\n    message: '禁止写入'\n    reject: true\n    once: true\n    async: true\n    on_error: 'ignore'\n    timeout: 30\n  - event: 'PostToolUse'\n    type: 'http'\n    url: 'https://hooks.example.com/notify'\n    method: 'POST'\n    headers:\n      'X-Token': 'abc'\n    body: '{"ok":true}'\n    timeout: 5`,
    );
    // 沙箱 / 审批 / 附件（字节数不加引号，snake_case 键）
    expect(text).toContain('sandbox:\n  enabled: true\n  auto_allow: false\n  network_enabled: true');
    expect(text).toContain('permission_mode: acceptEdits');
    expect(text).toContain('attachments:\n  max_workspace_bytes: 1048576\n  max_session_bytes: 2097152');

    // 原子写：生成 .bak 备份（写前内容）并标记 self-write（让 watcher 忽略本次事件）
    expect(existsSync(`${path}.bak`)).toBe(true);
    expect(readFileSync(`${path}.bak`, 'utf8')).toContain('providers:');
    expect(isConfigSelfWriteRecent()).toBe(true);
  });

  it('增量补丁只替换涉及段/键，其它高级段保持原样，不产生重复段', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    writeAdvancedConfig(home, {
      mcpServers: [{ name: 'fs', command: 'npx' }],
      hooks: [{ event: 'PreToolUse', command: 'echo hi' }],
      sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
      permissionMode: 'default',
      attachments: { maxWorkspaceBytes: 500, maxSessionBytes: 2000 },
    });
    const path = userConfigPath(home);

    writeAdvancedConfig(home, { permissionMode: 'bypassPermissions' });
    let text = readFileSync(path, 'utf8');
    expect(text).toContain('permission_mode: bypassPermissions');
    expect(text).not.toContain('permission_mode: default');
    expect(text).toContain("  - name: 'fs'\n    command: 'npx'");
    expect(text).toContain("  - event: 'PreToolUse'\n    command: 'echo hi'");
    expect(text).toContain('sandbox:\n  enabled: false\n  auto_allow: true\n  network_enabled: false');
    expect(text).toContain('attachments:\n  max_workspace_bytes: 500\n  max_session_bytes: 2000');
    expect(readProviders(home)).toHaveLength(1);

    writeAdvancedConfig(home, { sandbox: { enabled: true, autoAllow: false, networkEnabled: true } });
    text = readFileSync(path, 'utf8');
    expect(text).toContain('sandbox:\n  enabled: true\n  auto_allow: false\n  network_enabled: true');
    expect(text).toContain('permission_mode: bypassPermissions');
    expect(text).toContain('max_workspace_bytes: 500');
    expect(text.match(/^mcp_servers:/gm)).toHaveLength(1);
    expect(text.match(/^hooks:/gm)).toHaveLength(1);
    expect(text.match(/^sandbox:/gm)).toHaveLength(1);
    expect(text.match(/^permission_mode:/gm)).toHaveLength(1);
    expect(text.match(/^attachments:/gm)).toHaveLength(1);
  });

  it('空数组写出 [] 清空 mcp_servers/hooks，其余段保留', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    writeAdvancedConfig(home, {
      mcpServers: [
        { name: 'a', command: 'x' },
        { name: 'b', url: 'https://b' },
      ],
      hooks: [{ event: 'PreToolUse', command: 'x' }],
      sandbox: { enabled: true, autoAllow: false, networkEnabled: false },
      permissionMode: 'acceptEdits',
      attachments: { maxWorkspaceBytes: 1, maxSessionBytes: 2 },
    });
    const path = userConfigPath(home);
    writeAdvancedConfig(home, { mcpServers: [], hooks: [] });
    const text = readFileSync(path, 'utf8');
    expect(text.match(/^mcp_servers: \[\]$/m)).toBeTruthy();
    expect(text.match(/^hooks: \[\]$/m)).toBeTruthy();
    expect(text).not.toContain("name: 'a'");
    expect(text).not.toContain("event: 'PreToolUse'");
    expect(text).toContain('sandbox:\n  enabled: true\n  auto_allow: false\n  network_enabled: false');
    expect(text).toContain('permission_mode: acceptEdits');
    expect(text).toContain('max_workspace_bytes: 1');
    expect(readProviders(home)).toHaveLength(1);
  });

  it('没有 config.yaml 时新建文件并只写指定段', () => {
    const home = tempHome();
    const path = writeAdvancedConfig(home, {
      permissionMode: 'default',
      attachments: { maxWorkspaceBytes: 10, maxSessionBytes: 20 },
    });
    expect(path).toBe(userConfigPath(home));
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('permission_mode: default');
    expect(text).toContain('attachments:\n  max_workspace_bytes: 10\n  max_session_bytes: 20');
    expect(text).not.toContain('mcp_servers');
    expect(text).not.toContain('hooks');
    expect(text).not.toContain('sandbox');
  });

  it('重复的顶层键/段合并为一份，其它配置保持原样', () => {
    const home = tempHome();
    const path = writeRawConfig(
      home,
      [
        '# 注释保留',
        'permission_mode: default',
        'mcp_servers:',
        '  - name: "old"',
        '    command: "old"',
        'enable_fork: true',
        'mcp_servers:',
        '  - name: "old2"',
        '    url: "https://old2"',
        'permission_mode: acceptEdits',
        'hooks:',
        '  - event: "Old"',
        '  - event: "Old2"',
        'providers:',
        '  - name: "deepseek"',
        '',
      ].join('\n'),
    );
    writeAdvancedConfig(home, {
      mcpServers: [{ name: 'new', command: 'new-cmd' }],
      permissionMode: 'bypassPermissions',
      hooks: [{ event: 'New' }],
    });
    const text = readFileSync(path, 'utf8');
    expect(text.match(/^mcp_servers:/gm)).toHaveLength(1);
    expect(text.match(/^permission_mode:/gm)).toHaveLength(1);
    expect(text.match(/^hooks:/gm)).toHaveLength(1);
    expect(text).toContain("  - name: 'new'\n    command: 'new-cmd'");
    expect(text).toContain("  - event: 'New'");
    expect(text).not.toContain('old2');
    expect(text).not.toContain('Old2');
    expect(text).toContain('permission_mode: bypassPermissions');
    expect(text).toContain('enable_fork: true');
    expect(text).toContain('# 注释保留');
    expect(text).toContain('providers:');
  });

  it('可选字段为空时省略，仅有必要键', () => {
    const home = tempHome();
    const path = writeAdvancedConfig(home, {
      mcpServers: [{ name: 'u', url: 'https://u/mcp' }],
      hooks: [{ event: 'Stop', reject: false, once: false, async: false }],
    });
    const text = readFileSync(path, 'utf8');
    expect(text).toContain("mcp_servers:\n  - name: 'u'\n    url: 'https://u/mcp'");
    expect(text).toContain("hooks:\n  - event: 'Stop'");
    expect(text).not.toContain('command:');
    expect(text).not.toContain('args:');
    expect(text).not.toContain('headers:');
    expect(text).not.toContain('env:');
    expect(text).not.toContain('reject:');
    expect(text).not.toContain('once:');
    expect(text).not.toContain('async:');
    expect(text).not.toContain('timeout:');
  });

  it('YAML 转义：单引号、冒号、井号、换行与控制字符', () => {
    const home = tempHome();
    const path = writeAdvancedConfig(home, {
      mcpServers: [
        {
          name: "O'Brien's",
          command: 'C:\\Program Files\\node.exe',
          args: ['--flag=a:b#c', "it's"],
          headers: { "X-O'Brien": "a'b: c #d\nline2", 'X-Ctrl': 'tab\there\u0007' },
        },
      ],
      hooks: [
        {
          event: 'PreToolUse',
          command: "node -e \"console.log('hi: #1')\"",
          message: 'line1\nline2',
          body: 'a\nb\t"c"',
        },
      ],
    });
    const text = readFileSync(path, 'utf8');
    // 普通字符串用单引号，内部单引号写成两个；反斜杠在单引号中原样保留
    expect(text).toContain("name: 'O''Brien''s'");
    expect(text).toContain("command: 'C:\\Program Files\\node.exe'");
    expect(text).toContain("      - '--flag=a:b#c'\n      - 'it''s'");
    expect(text).toContain("      'X-O''Brien': \"a'b: c #d\\nline2\"");
    expect(text).toContain(`      'X-Ctrl': "tab\\there\\u0007"`);
    // 含换行/制表/控制字符的标量用双引号 + JSON 转义，保证 YAML 往返语义不变
    expect(text).toContain('message: "line1\\nline2"');
    expect(text).toContain('body: "a\\nb\\t\\"c\\""');
    // 单引号内的双引号与 `#` 保持原样（不需要转义）
    expect(text).toContain(`command: 'node -e "console.log(''hi: #1'')"'`);
    // 文件里不得出现原始控制字符（换行/制表符是合法行结构，不含其它控制字符）
    expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    // 双引号标量可被标准 JSON 解析还原（验证转义正确）
    expect(JSON.parse('"a\'b: c #d\\nline2"')).toBe("a'b: c #d\nline2");
    expect(JSON.parse('"a\\nb\\t\\"c\\""')).toBe('a\nb\t"c"');
    expect(JSON.parse('"tab\\there\\u0007"')).toBe('tab\there\u0007');
  });

  it('校验失败抛中文错误且不改写原配置', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    writeAdvancedConfig(home, { permissionMode: 'acceptEdits' });
    const path = userConfigPath(home);
    const before = readFileSync(path, 'utf8');
    const badPatches: Array<[unknown, string]> = [
      [{}, '没有需要保存的高级配置'],
      [{ mcpServers: 'x' }, 'mcpServers 必须是数组'],
      [{ mcpServers: [{ name: '' }] }, '第 1 个 MCP 服务缺少名称'],
      [
        { mcpServers: [{ name: 'a', command: 'x' }, { name: 'a', url: 'https://a' }] },
        'MCP 服务名称重复：a',
      ],
      [{ mcpServers: [{ name: 'a' }] }, 'MCP 服务 a 需要填写 command 或 url'],
      [{ mcpServers: [{ name: 'a', command: 'x', args: [1] }] }, 'MCP 服务 a 的 args 必须是字符串数组'],
      [{ hooks: {} }, 'hooks 必须是数组'],
      [{ hooks: [{ command: 'x' }] }, '第 1 个 Hook缺少 event'],
      [{ hooks: [{ event: 'X', timeout: 1.5 }] }, '第 1 个 Hook的 timeout 必须是非负整数（秒）'],
      [{ hooks: [{ event: 'X', reject: 'yes' }] }, '第 1 个 Hook的 reject 必须是布尔值'],
      [{ sandbox: { enabled: true, autoAllow: false } }, 'sandbox.networkEnabled 必须是布尔值'],
      [{ permissionMode: 'plan' }, '不支持的审批模式'],
      [
        { attachments: { maxWorkspaceBytes: 0, maxSessionBytes: 10 } },
        'attachments.maxWorkspaceBytes 必须是正整数（字节）',
      ],
      [
        { attachments: { maxWorkspaceBytes: 1, maxSessionBytes: -5 } },
        'attachments.maxSessionBytes 必须是正整数（字节）',
      ],
    ];
    for (const [patch, message] of badPatches) {
      expect(() => writeAdvancedConfig(home, patch as AdvancedConfigPatch)).toThrow(message);
      expect(readFileSync(path, 'utf8')).toBe(before);
    }
  });
});

describe('智能体开关写盘（writeAgentSettings）', () => {
  it('写入三个顶层键并保留 providers、注释与其它键，生成备份并标记 self-write', () => {
    const home = tempHome();
    const path = writeProviders(home, [provider({ name: 'deepseek' })]);
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, `# 用户注释\nenable_fork: true\n${original}`, 'utf8');
    resetConfigSelfWrite();
    const saved = writeAgentSettings(home, {
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: false,
    });
    expect(saved).toEqual({
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: false,
      maxSubagentDepth: 1,
    });
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('enable_subagents: true');
    expect(text).toContain('enable_coordinator_mode: false');
    expect(text).toContain('enable_fork: false');
    // 已有的 enable_fork: true 被替换为 false（不新增重复行）
    expect(text.match(/^enable_fork:/gm)).toHaveLength(1);
    expect(text.match(/^enable_subagents:/gm)).toHaveLength(1);
    expect(text.match(/^enable_coordinator_mode:/gm)).toHaveLength(1);
    expect(text).toContain('# 用户注释');
    expect(readProviders(home)).toHaveLength(1);
    // 原子写备份与 self-write 标记
    expect(existsSync(`${path}.bak`)).toBe(true);
    expect(readFileSync(`${path}.bak`, 'utf8')).toContain('providers:');
    expect(isConfigSelfWriteRecent()).toBe(true);
  });

  it('已有重复键合并为一行，其它段顺序与内容保持稳定', () => {
    const home = tempHome();
    const path = writeRawConfig(
      home,
      [
        '# 头部注释',
        'enable_subagents: false',
        'providers:',
        '  - name: "keep"',
        'enable_coordinator_mode: true',
        'enable_fork: true',
        'enable_subagents: true',
        'enable_fork: false',
        'permission_mode: acceptEdits',
        '',
      ].join('\n'),
    );
    writeAgentSettings(home, { subagentsEnabled: false, coordinatorMode: true, forkEnabled: true });
    const text = readFileSync(path, 'utf8');
    expect(text.match(/^enable_subagents:/gm)).toHaveLength(1);
    expect(text.match(/^enable_coordinator_mode:/gm)).toHaveLength(1);
    expect(text.match(/^enable_fork:/gm)).toHaveLength(1);
    expect(text).toContain('enable_subagents: false');
    expect(text).toContain('enable_coordinator_mode: true');
    expect(text).toContain('enable_fork: true');
    expect(text).not.toContain('enable_subagents: true');
    expect(text).toContain('permission_mode: acceptEdits');
    expect(text).toContain('  - name: "keep"');
    expect(text).toContain('# 头部注释');
  });

  it('无 config.yaml 时新建文件；非布尔值抛错且不写盘', () => {
    const home = tempHome();
    const path = userConfigPath(home);
    expect(() =>
      writeAgentSettings(home, {
        subagentsEnabled: true,
        coordinatorMode: 'no' as never,
        forkEnabled: false,
      }),
    ).toThrow('coordinatorMode 必须是布尔值');
    expect(existsSync(path)).toBe(false);

    writeAgentSettings(home, { subagentsEnabled: true, coordinatorMode: true, forkEnabled: false });
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('enable_subagents: true');
    expect(text).toContain('enable_coordinator_mode: true');
    expect(text).toContain('enable_fork: false');
    // 首次创建没有旧文件可备份
    expect(existsSync(`${path}.bak`)).toBe(false);
  });

  it('写入递归深度 max_subagent_depth；省略时保留文件原值，非法值抛错且不写盘', () => {
    const home = tempHome();
    const path = writeProviders(home, [provider({ name: 'deepseek' })]);

    // 显式写入 3 层
    const saved = writeAgentSettings(home, {
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
      maxSubagentDepth: 3,
    });
    expect(saved.maxSubagentDepth).toBe(3);
    let text = readFileSync(path, 'utf8');
    expect(text).toContain('max_subagent_depth: 3');

    // 省略深度：保留 3，不新增/不覆盖
    const kept = writeAgentSettings(home, {
      subagentsEnabled: false,
      coordinatorMode: false,
      forkEnabled: true,
    });
    expect(kept.maxSubagentDepth).toBe(3);
    text = readFileSync(path, 'utf8');
    expect(text.match(/^max_subagent_depth:/gm)).toHaveLength(1);
    expect(text).toContain('max_subagent_depth: 3');

    // 0 层（禁止派生）也可写
    const zero = writeAgentSettings(home, {
      subagentsEnabled: true,
      coordinatorMode: false,
      forkEnabled: true,
      maxSubagentDepth: 0,
    });
    expect(zero.maxSubagentDepth).toBe(0);
    expect(readFileSync(path, 'utf8')).toContain('max_subagent_depth: 0');

    // 非法值：越界、非整数、非数字都拒绝且不改文件
    const before = readFileSync(path, 'utf8');
    const badDepths = [6, -1, 1.5, '2' as never, null as never];
    for (const bad of badDepths) {
      expect(() =>
        writeAgentSettings(home, {
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
          maxSubagentDepth: bad,
        }),
      ).toThrow('maxSubagentDepth 必须是 0 到 5 的整数');
      expect(readFileSync(path, 'utf8')).toBe(before);
    }
  });
});

describe('网络代理写盘（writeAdvancedConfig proxy）', () => {
  it('写入 proxy 段并保留其它高级段；关闭时只写 enabled: false', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    writeAdvancedConfig(home, {
      mcpServers: [{ name: 'fs', command: 'npx' }],
      proxy: { enabled: true, host: '127.0.0.1', port: 7890, noProxy: 'localhost, .corp.local' },
    });
    const path = userConfigPath(home);
    let text = readFileSync(path, 'utf8');
    expect(text).toContain(
      "proxy:\n  enabled: true\n  host: '127.0.0.1'\n  port: 7890\n  no_proxy: 'localhost, .corp.local'",
    );
    expect(text.match(/^proxy:/gm)).toHaveLength(1);
    expect(text).toContain("mcp_servers:\n  - name: 'fs'\n    command: 'npx'");
    expect(readProviders(home)).toHaveLength(1);

    writeAdvancedConfig(home, { proxy: { enabled: false, noProxy: '' } });
    text = readFileSync(path, 'utf8');
    expect(text).toContain("proxy:\n  enabled: false\n  no_proxy: ''");
    expect(text).not.toContain('host:');
    expect(text.match(/^proxy:/gm)).toHaveLength(1);
    expect(text).toContain("mcp_servers:\n  - name: 'fs'\n    command: 'npx'");

    // 再次开启会替换旧 proxy 段，不产生重复段
    writeAdvancedConfig(home, { proxy: { enabled: true, host: 'proxy.lan', port: 8080 } });
    text = readFileSync(path, 'utf8');
    expect(text).toContain("proxy:\n  enabled: true\n  host: 'proxy.lan'\n  port: 8080");
    expect(text.match(/^proxy:/gm)).toHaveLength(1);
  });

  it('校验 host/port：enabled 为真或缺省且有 host 时必填 host 与合法端口', () => {
    const home = tempHome();
    writeProviders(home, [provider()]);
    expect(() =>
      writeAdvancedConfig(home, { proxy: { enabled: true, host: '', port: 7890, noProxy: '' } }),
    ).toThrow('启用代理时 proxy.host 必填');
    expect(() =>
      writeAdvancedConfig(home, { proxy: { enabled: true, host: '127.0.0.1', noProxy: '' } }),
    ).toThrow('启用代理时 proxy.port 必填');
    expect(() =>
      writeAdvancedConfig(home, { proxy: { enabled: true, host: '127.0.0.1', port: 0 } }),
    ).toThrow('proxy.port 必须在 1 到 65535 之间');
    expect(() =>
      writeAdvancedConfig(home, { proxy: { enabled: true, host: '127.0.0.1', port: 1.5 } }),
    ).toThrow('proxy.port 必须是整数');
    // 关闭时允许只写 enabled/noProxy
    expect(() =>
      writeAdvancedConfig(home, { proxy: { enabled: false, noProxy: 'localhost' } }),
    ).not.toThrow();
  });
});

describe('配置文件权限收紧（0600）', () => {
  it('restrictConfigPermissions 以 0600 调用 chmod；chmod 失败时静默忽略', () => {
    const chmod = vi.fn();
    restrictConfigPermissions('/tmp/mewcode-config.yaml', chmod);
    expect(chmod).toHaveBeenCalledTimes(1);
    expect(chmod).toHaveBeenCalledWith('/tmp/mewcode-config.yaml', 0o600);

    const failing = vi.fn(() => {
      throw new Error('EPERM: operation not permitted');
    });
    expect(() => restrictConfigPermissions('/tmp/mewcode-config.yaml', failing)).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'writeProviders / writePermissionMode / writeSubagentsEnabled / writeAdvancedConfig 写后权限为 0600（含旧 0644 文件与 .bak）',
    () => {
      const home = tempHome();
      const path = writeProviders(home, [provider()]);
      expect(statSync(path).mode & 0o777).toBe(0o600);

      writePermissionMode(home, 'acceptEdits');
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(`${path}.bak`).mode & 0o777).toBe(0o600);

      writeSubagentsEnabled(home, false);
      expect(statSync(path).mode & 0o777).toBe(0o600);

      writeAdvancedConfig(home, { proxy: { enabled: false, noProxy: 'localhost' } });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(`${path}.bak`).mode & 0o777).toBe(0o600);

      // 旧版本写出的 0644 配置及其 .bak：再次写入后都应被收紧到 0600。
      const legacyHome = tempHome();
      mkdirSync(join(legacyHome, '.mewcode'), { recursive: true });
      const legacyPath = userConfigPath(legacyHome);
      writeFileSync(legacyPath, 'providers: []\n', { mode: 0o644 });
      chmodSync(legacyPath, 0o644);
      expect(statSync(legacyPath).mode & 0o777).toBe(0o644);
      writeProviders(legacyHome, [provider()]);
      expect(statSync(legacyPath).mode & 0o777).toBe(0o600);
      expect(statSync(`${legacyPath}.bak`).mode & 0o777).toBe(0o600);
    },
  );
});

describe('系统钥匙串凭据（apiKeyStored）', () => {
  it('normalizeProvider 保留 apiKeyStored:true，未设置时不输出该字段', () => {
    expect(normalizeProvider({ ...provider({ apiKey: '' }), apiKeyStored: true }).apiKeyStored).toBe(
      true,
    );
    const plain = normalizeProvider(provider());
    expect(plain.apiKeyStored).toBeUndefined();
    expect('apiKeyStored' in plain).toBe(false);
  });

  it('validateProviders 允许 apiKeyStored 时无 apiKey/apiKeyEnv，但三者都没有仍报错', () => {
    expect(
      validateProviders([provider({ apiKey: '', apiKeyEnv: undefined, apiKeyStored: true })]),
    ).toBeNull();
    expect(
      validateProviders([provider({ apiKey: '', apiKeyEnv: undefined })]),
    ).toMatch(/API Key/);
    expect(
      validateProviders([provider({ apiKey: '', apiKeyEnv: undefined, apiKeyStored: false })]),
    ).toMatch(/API Key/);
  });

  it('buildProviderEntriesBlock：apiKey 为空时省略 api_key 行（不再写空串），有 stored 时写 api_key_stored', () => {
    const block = buildProviderEntriesBlock([
      provider({ name: 'deepseek', apiKey: '', apiKeyStored: true }),
    ]);
    expect(block).not.toContain('api_key:');
    expect(block).toContain('api_key_stored: true');
    expect(block).not.toContain("api_key: ''");

    const withEnv = buildProviderEntriesBlock([
      provider({ name: 'backup', apiKey: '', apiKeyEnv: 'BACKUP_API_KEY' }),
    ]);
    expect(withEnv).not.toContain('api_key:');
    expect(withEnv).toContain("api_key_env: 'BACKUP_API_KEY'");
    expect(withEnv).not.toContain('api_key_stored');

    const plaintext = buildProviderEntriesBlock([provider({ apiKey: 'sk-plain' })]);
    expect(plaintext).toContain("api_key: 'sk-plain'");
    expect(plaintext).not.toContain('api_key_stored');
  });

  it('YAML 往返：只有 api_key_stored 的服务不落明文，解析后恢复 apiKeyStored 标记', () => {
    const home = tempHome();
    const path = writeProviders(home, [
      provider({ name: 'deepseek', apiKey: '', apiKeyStored: true }),
    ]);
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain('sk-test-1234567890');
    expect(text).not.toContain('api_key:');
    expect(text).toContain('api_key_stored: true');

    const back = readProviders(home);
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({
      name: 'deepseek',
      apiKey: '',
      apiKeyStored: true,
      model: 'deepseek-chat',
    });
  });

  it('hasProviderConfig：仅 api_key_stored: true 也视为已配置', () => {
    const home = tempHome();
    mkdirSync(join(home, '.mewcode'), { recursive: true });
    writeFileSync(
      userConfigPath(home),
      "providers:\n  - name: 'deepseek'\n    protocol: openai-compat\n    base_url: 'https://api.deepseek.com/v1'\n    api_key_stored: true\n    model: 'deepseek-chat'\n",
    );
    expect(hasProviderConfig(home)).toBe(true);

    const emptyHome = tempHome();
    mkdirSync(join(emptyHome, '.mewcode'), { recursive: true });
    writeFileSync(userConfigPath(emptyHome), 'providers: []\n');
    expect(hasProviderConfig(emptyHome)).toBe(false);
  });

  it('writeUserConfig keepKey：首个服务仅钥匙串密钥时保留 apiKeyStored；输入新 Key 时清掉标记', () => {
    const home = tempHome();
    writeProviders(home, [provider({ name: 'deepseek', apiKey: '', apiKeyStored: true })]);
    writeUserConfig(home, {
      apiKey: '',
      keepKey: true,
      protocol: 'openai-compat',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      workspace: join(home, 'ws'),
    });
    const kept = readProviders(home)[0];
    expect(kept).toMatchObject({ apiKey: '', apiKeyStored: true, model: 'deepseek-reasoner' });
    expect(readFileSync(userConfigPath(home), 'utf8')).not.toContain('api_key:');

    writeUserConfig(home, {
      apiKey: 'sk-new-key',
      protocol: 'openai-compat',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
      workspace: join(home, 'ws'),
    });
    const replaced = readProviders(home)[0];
    expect(replaced.apiKey).toBe('sk-new-key');
    expect(replaced.apiKeyStored).toBeUndefined();
  });
});
