import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProviderEntriesBlock,
  emptyProvider,
  mergeConfigYaml,
  normalizeProvider,
  parseProvidersYaml,
  readPermissionMode,
  readProviders,
  readSubagentsEnabled,
  setProviderModel,
  setProviderReasoningEffort,
  validateProviders,
  writePermissionMode,
  writeProviders,
  writeSubagentsEnabled,
  writeUserConfig,
  type PersistedPermissionMode,
  type ProviderEntry,
} from '../src/setup';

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
