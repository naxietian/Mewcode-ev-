/**
 * 模型服务与首次启动设置：把用户填的 provider 写成 ~/.mewcode/config.yaml。
 * 纯逻辑放这里（可单测），窗口/设置页与写盘由 setupWindow / main / ipc 调。
 *
 * config.yaml 里 providers 是一个列表，后端把第一个当作当前使用的服务；
 * 桌面端设置页支持维护多个服务，保存时把“当前服务”放到第一位。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { markConfigSelfWrite } from './configSelfWrite';

/**
 * 收紧配置文件权限：POSIX 下设为 0600（仅当前用户可读写），避免同机其他用户读取
 * config.yaml 中的 API Key。Windows 没有 POSIX mode 语义，但同样安全调用；任何失败
 * 都吞掉，绝不阻断保存。
 */
export function restrictConfigPermissions(
  path: string,
  chmod: (path: string, mode: number) => void = chmodSync,
): void {
  try {
    chmod(path, 0o600);
  } catch {
    /* 权限收紧失败不阻断保存（例如 Windows / 只读文件系统） */
  }
}

/** 备份现有配置到 .bak（尽力而为），并把同样含敏感信息的备份权限收紧到 0600。 */
function backupConfigFile(path: string): void {
  try {
    copyFileSync(path, `${path}.bak`);
    restrictConfigPermissions(`${path}.bak`);
  } catch {
    /* 备份失败不阻断保存 */
  }
}

export type ProviderProtocol = 'openai' | 'openai-compat' | 'anthropic';

export interface SetupValues {
  apiKey: string;
  /** 用户没改 Key 时只更新其它字段，沿用原有 api_key */
  keepKey?: boolean;
  baseUrl: string;
  model: string;
  /** openai | openai-compat | anthropic */
  protocol: ProviderProtocol;
  /** 默认工作区目录；后端以它为 cwd（会话、文件历史都落在这里） */
  workspace: string;
}

export interface ProviderEntry {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  /** API Key 的环境变量名（可选）；填了它时 apiKey 可以为空，后端按该环境变量解析。 */
  apiKeyEnv?: string;
  /**
   * 标记 API Key 已保存到系统钥匙串（或后端加密文件），配置文件里不再写明文 api_key。
   * 仅作标记；后端以运行时凭据存储的实际查询结果为准。
   */
  apiKeyStored?: boolean;
  model: string;
  /** 桌面端保存/拉取到的候选模型（仅设置页用，实际请求使用 model）。 */
  models: string[];
  /** 模型列表里的全部候选（含未勾选）；仅设置页展示用，实际请求仍用 model。 */
  availableModels: string[];
  thinking: boolean;
  /** 可选推理等级：low / medium / high；缺省表示跟随模型/供应商默认。 */
  reasoningEffort?: ReasoningEffort;
  contextWindow?: number;
}

/** 可由桌面端选择的推理等级（与后端 ProviderConfig.REASONING_EFFORTS 对齐）。 */
export type ReasoningEffort = 'low' | 'medium' | 'high';
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/** 把任意输入归一化成合法等级；空/空白表示默认（返回 undefined）；非法值也返回 undefined。 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  return isReasoningEffort(v) ? v : undefined;
}

export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-1017';
export const DEFAULT_PROTOCOL: ProviderProtocol = 'openai-compat';
export const VALID_PROTOCOLS: ProviderProtocol[] = ['anthropic', 'openai', 'openai-compat'];

function isProtocol(value: string): value is ProviderProtocol {
  return (VALID_PROTOCOLS as string[]).includes(value);
}

export function emptyProvider(): ProviderEntry {
  return {
    name: '',
    protocol: 'openai-compat',
    baseUrl: '',
    apiKey: '',
    model: '',
    models: [],
    availableModels: [],
    thinking: false,
  };
}

/** YAML 单引号标量：内部单引号写成两个，其余字符原样。 */
export function yamlString(value: string): string {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

/** 读取 YAML 标量（支持单引号/双引号/纯文本，去掉尾注释）。 */
export function parseYamlScalar(raw: string): string {
  const v = String(raw ?? '').trim();
  if (v.startsWith("'")) {
    let out = '';
    for (let i = 1; i < v.length; i++) {
      if (v[i] === "'") {
        if (v[i + 1] === "'") {
          out += "'";
          i++;
        } else {
          break;
        }
      } else {
        out += v[i];
      }
    }
    return out;
  }
  if (v.startsWith('"')) {
    try {
      const end = v.lastIndexOf('"');
      if (end > 0) return JSON.parse(v.slice(0, end + 1)) as string;
    } catch {
      /* 回退到去引号 */
    }
    return v.slice(1).replace(/"$/, '');
  }
  return v.replace(/\s+#.*$/, '').trim();
}

function parseFlowList(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!inner.trim()) return [];
  const items: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          cur += inner[i + 1];
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      items.push(parseYamlScalar(cur));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(parseYamlScalar(cur));
  return items.filter((s) => s.length > 0);
}

function dedupeModels(list: string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of list ?? []) {
    const id = String(m ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 规范化外部输入（IPC / 旧配置），保证写出的 YAML 安全且字段完整。 */
export function normalizeProvider(raw: Partial<ProviderEntry>): ProviderEntry {
  const protocol = typeof raw.protocol === 'string' && isProtocol(raw.protocol) ? raw.protocol : 'openai-compat';
  const cw = typeof raw.contextWindow === 'number' ? raw.contextWindow : Number(raw.contextWindow);
  const models = dedupeModels(raw.models);
  const model = String(raw.model ?? '').trim();
  if (model && !models.includes(model)) models.unshift(model);
  const availableModels = dedupeModels(raw.availableModels);
  for (const m of models) {
    if (!availableModels.includes(m)) availableModels.push(m);
  }
  return {
    name: String(raw.name ?? '').trim(),
    protocol,
    baseUrl: String(raw.baseUrl ?? '').trim(),
    apiKey: String(raw.apiKey ?? '').trim(),
    ...(raw.apiKeyStored === true ? { apiKeyStored: true } : {}),
    ...(String(raw.apiKeyEnv ?? '').trim() ? { apiKeyEnv: String(raw.apiKeyEnv ?? '').trim() } : {}),
    model,
    models,
    availableModels,
    thinking: Boolean(raw.thinking),
    ...(normalizeReasoningEffort(raw.reasoningEffort)
      ? { reasoningEffort: normalizeReasoningEffort(raw.reasoningEffort) }
      : {}),
    ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: Math.floor(cw) } : {}),
  };
}

export function validateProviders(providers: ProviderEntry[]): string | null {
  if (!Array.isArray(providers) || providers.length === 0) return '至少保留一个模型服务';
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    const prefix = `第 ${i + 1} 个模型服务`;
    if (!p.name.trim()) return `${prefix}缺少服务名称`;
    if (!/^https?:\/\//i.test(p.baseUrl.trim())) return `${prefix}的 API 地址必须是 http(s) 地址`;
    if (!p.model.trim()) return `${prefix}未选择模型`;
    if (!p.apiKey.trim() && !(p.apiKeyEnv ?? '').trim() && !p.apiKeyStored) {
      return `${prefix}缺少 API Key（或 API Key 环境变量）`;
    }
    if (!isProtocol(p.protocol)) return `${prefix}的 API 格式无效`;
    if (p.reasoningEffort !== undefined && !isReasoningEffort(p.reasoningEffort)) {
      return `${prefix}的推理等级无效（只支持 low / medium / high 或默认）`;
    }
  }
  return null;
}

/** 只生成 providers 块（不含文件头与其它配置），便于合并进已有 config.yaml。 */
export function buildProviderEntriesBlock(providers: ProviderEntry[]): string {
  const lines = ['providers:'];
  for (const p of providers) {
    const models = dedupeModels(p.models);
    const model = p.model.trim();
    if (model && !models.includes(model)) models.unshift(model);
    const availableModels = dedupeModels(p.availableModels);
    for (const m of models) {
      if (!availableModels.includes(m)) availableModels.push(m);
    }
    const apiKey = (p.apiKey ?? '').trim();
    lines.push(`  - name: ${yamlString(p.name.trim())}`);
    lines.push(`    protocol: ${p.protocol}`);
    lines.push(`    base_url: ${yamlString(p.baseUrl.trim())}`);
    // 密钥已存入钥匙串时不再写明文 api_key（空值也省略），只写标记；旧行为/回退时仍写明文。
    if (apiKey) lines.push(`    api_key: ${yamlString(apiKey)}`);
    if (p.apiKeyStored) lines.push('    api_key_stored: true');
    if ((p.apiKeyEnv ?? '').trim()) lines.push(`    api_key_env: ${yamlString((p.apiKeyEnv ?? '').trim())}`);
    lines.push(`    model: ${yamlString(model)}`);
    if (models.length > 0) {
      lines.push('    models:');
      for (const m of models) lines.push(`      - ${yamlString(m)}`);
    }
    if (availableModels.length > 0) {
      lines.push('    available_models:');
      for (const m of availableModels) lines.push(`      - ${yamlString(m)}`);
    }
    if (p.thinking) lines.push('    thinking: true');
    if (isReasoningEffort(p.reasoningEffort)) lines.push(`    reasoning_effort: ${p.reasoningEffort}`);
    if (p.contextWindow && p.contextWindow > 0) lines.push(`    context_window: ${Math.floor(p.contextWindow)}`);
  }
  return lines.join('\n');
}

export function buildProvidersBlock(values: SetupValues, existing?: ProviderEntry): string {
  const base = existing ?? emptyProvider();
  const models = dedupeModels(base.models);
  const model = values.model.trim();
  if (model && !models.includes(model)) models.unshift(model);
  const availableModels = dedupeModels(base.availableModels);
  for (const m of models) {
    if (!availableModels.includes(m)) availableModels.push(m);
  }
  return buildProviderEntriesBlock([
    {
      name: base.name.trim() || 'default',
      protocol: values.protocol,
      baseUrl: values.baseUrl.trim(),
      apiKey: values.apiKey.trim(),
      ...(base.apiKeyStored ? { apiKeyStored: true } : {}),
      ...(base.apiKeyEnv ? { apiKeyEnv: base.apiKeyEnv } : {}),
      model,
      models,
      availableModels,
      thinking: base.thinking,
      ...(base.contextWindow ? { contextWindow: base.contextWindow } : {}),
    },
  ]);
}

export function buildConfigYaml(values: SetupValues): string {
  return [
    '# 由 mewcode 桌面端首次启动向导生成；改完重启应用生效。',
    buildProvidersBlock(values),
    'permission_mode: default',
    '',
  ].join('\n');
}

/**
 * 把 providers 块合并进已有 YAML：只替换顶层 `providers:` 段，其它顶层键
 * （mcp_servers/hooks/sandbox/permission_mode…）原样保留。没有 providers 就插到文件头。
 */
export function mergeConfigYaml(existing: string | null, providersBlock: string): string {
  if (!existing || !existing.trim()) {
    return `# 由 mewcode 桌面端设置向导生成；改完重启应用生效。\n${providersBlock}\n`;
  }
  const lines = existing.split(/\r?\n/);
  const start = lines.findIndex((l) => /^providers:\s*(#.*)?$/.test(l));
  if (start < 0) {
    return `${providersBlock}\n${existing}`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    // 下一个列 0 的顶层键（`key:`，不是列表项/注释/空行）标志着 providers 段结束
    if (/^[A-Za-z_][\w-]*\s*:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  return [...before, providersBlock, ...after].join('\n');
}

/** 解析 config.yaml 里的 providers 段（仅本工具写出的简单 YAML 子集）。 */
export function parseProvidersYaml(text: string): ProviderEntry[] {
  const lines = String(text ?? '').split(/\r?\n/);
  const out: ProviderEntry[] = [];
  let inProviders = false;
  let current: ProviderEntry | null = null;
  let listKey: 'models' | 'availableModels' | null = null;

  const assign = (target: ProviderEntry, key: string, rawValue: string): void => {
    switch (key) {
      case 'name':
        target.name = parseYamlScalar(rawValue);
        break;
      case 'protocol': {
        const v = parseYamlScalar(rawValue);
        target.protocol = isProtocol(v) ? v : 'openai-compat';
        break;
      }
      case 'base_url':
        target.baseUrl = parseYamlScalar(rawValue);
        break;
      case 'api_key':
        target.apiKey = parseYamlScalar(rawValue);
        break;
      case 'api_key_env':
        target.apiKeyEnv = parseYamlScalar(rawValue);
        break;
      case 'api_key_stored': {
        const v = parseYamlScalar(rawValue).toLowerCase();
        if (v === 'true' || v === 'yes' || v === '1') target.apiKeyStored = true;
        break;
      }
      case 'model':
        target.model = parseYamlScalar(rawValue);
        break;
      case 'thinking': {
        const v = parseYamlScalar(rawValue).toLowerCase();
        target.thinking = v === 'true' || v === 'yes' || v === '1';
        break;
      }
      case 'reasoning_effort': {
        const v = normalizeReasoningEffort(parseYamlScalar(rawValue));
        if (v) target.reasoningEffort = v;
        break;
      }
      case 'context_window': {
        const n = Number(parseYamlScalar(rawValue));
        if (Number.isFinite(n) && n > 0) target.contextWindow = Math.floor(n);
        break;
      }
      case 'models': {
        const v = rawValue.trim();
        if (v.startsWith('[')) target.models = parseFlowList(v);
        break;
      }
      case 'available_models': {
        const v = rawValue.trim();
        if (v.startsWith('[')) target.availableModels = parseFlowList(v);
        break;
      }
      default:
        break;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (!inProviders) {
      if (/^providers:\s*(#.*)?$/.test(line)) inProviders = true;
      continue;
    }
    // 顶层下一个键（非缩进）标志着 providers 段结束
    if (/^[A-Za-z_][\w-]*\s*:/.test(line)) break;
    if (/^\s*-\s+name:\s*/.test(line)) {
      if (current) out.push(current);
      current = emptyProvider();
      listKey = null;
      assign(current, 'name', line.replace(/^\s*-\s+name:\s*/, ''));
      continue;
    }
    if (!current) {
      const first = /^\s*-\s+([a-zA-Z_]+):\s*(.*)$/.exec(line);
      if (first) {
        current = emptyProvider();
        listKey =
          first[1] === 'models'
            ? 'models'
            : first[1] === 'available_models'
              ? 'availableModels'
              : null;
        assign(current, first[1], first[2]);
      }
      continue;
    }
    if (listKey && /^\s*-\s+/.test(line)) {
      const item = parseYamlScalar(line.replace(/^\s*-\s+/, ''));
      if (item) current[listKey].push(item);
      continue;
    }
    const m = /^\s+([a-zA-Z_]+):\s*(.*)$/.exec(line);
    if (m) {
      const key = m[1];
      listKey =
        key === 'models' && !m[2].trim().startsWith('[')
          ? 'models'
          : key === 'available_models' && !m[2].trim().startsWith('[')
            ? 'availableModels'
            : null;
      assign(current, key, m[2]);
      continue;
    }
    if (/^\s*$/.test(line)) {
      listKey = null;
    }
  }
  if (current) out.push(current);
  return out.map((p) => normalizeProvider(p));
}

/** 用户级配置路径；后端 ConfigLoader 会读 ~/.mewcode/config.yaml。 */
export function userConfigPath(home: string): string {
  return join(home, '.mewcode', 'config.yaml');
}

export function defaultWorkspace(home: string): string {
  return join(home, 'mewcode-workspace');
}

/** 目录里有没有可用的 provider 配置（只看 api_key 是否被填过）。 */
export function hasProviderConfig(dir: string): boolean {
  const file = join(dir, '.mewcode', 'config.yaml');
  const alt = join(dir, '.mewcode', 'config.yml');
  const path = existsSync(file) ? file : existsSync(alt) ? alt : null;
  if (!path) return false;
  try {
    return /^[\s-]*(?:api_key|api_key_env):\s*['"]?[^'"\s#]|^[\s-]*api_key_stored:\s*(?:true|yes|1)\b/im.test(
      readFileSync(path, 'utf8'),
    );
  } catch {
    return false;
  }
}

export function validateSetup(values: SetupValues): string | null {
  if (!values.keepKey && !values.apiKey.trim()) return 'API Key 不能为空';
  if (/^(sk-)?x{3,}|your[-_ ]?api[-_ ]?key/i.test(values.apiKey.trim())) return '请填写真实的 API Key';
  if (!/^https?:\/\//i.test(values.baseUrl.trim())) return 'Base URL 必须是 http(s) 地址';
  if (!values.model.trim()) return '模型名不能为空';
  if (!values.workspace.trim()) return '工作目录不能为空';
  if (values.workspace.trim().startsWith('~')) return '工作目录要写完整路径（不要用 ~）';
  return null;
}

function configPathFor(dir: string): string | null {
  const paths = [join(dir, '.mewcode', 'config.yaml'), join(dir, '.mewcode', 'config.yml')];
  return paths.find((p) => existsSync(p)) ?? null;
}

/** 读取用户级配置中的全部 provider（读不到返回空数组）。 */
export function readProviders(home: string): ProviderEntry[] {
  const path = configPathFor(home);
  if (!path) return [];
  try {
    return parseProvidersYaml(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * 写入 provider 列表：合并而非覆盖（保护 mcp_servers/hooks/permission_mode 等），
 * 先备份 .bak，再原子写（临时文件 + rename）。
 */
export function writeProviders(home: string, providers: ProviderEntry[]): string {
  const normalized = providers.map((p) => normalizeProvider(p));
  const problem = validateProviders(normalized);
  if (problem) throw new Error(problem);
  const path = userConfigPath(home);
  mkdirSync(join(home, '.mewcode'), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const merged = mergeConfigYaml(existing, buildProviderEntriesBlock(normalized));
  if (existing !== null) backupConfigFile(path);
  // 自身写盘：让 configWatcher 忽略本次 rename 事件（调用方会显式 reload，避免重复触发）。
  markConfigSelfWrite();
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, merged, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  restrictConfigPermissions(path);
  markConfigSelfWrite();
  return path;
}

/**
 * 写用户级配置（首启 / 独立配置窗）：合并而非覆盖，保留其它 provider，
 * 只更新第一个（当前服务）的字段。保留已有 api_key/models 语义。
 */
export function writeUserConfig(home: string, values: SetupValues): string {
  const existing = readProviders(home);
  const first = existing[0];
  let apiKey = values.apiKey.trim();
  if (values.keepKey && first?.apiKey) apiKey = first.apiKey;
  // 只有“保持已有钥匙串密钥且未输入新明文”时才保留 apiKeyStored 标记；
  // 新输入明文或保留的是明文密钥时清掉标记，避免与明文冲突。
  const keepStored = Boolean(values.keepKey && first?.apiKeyStored && !apiKey);
  const entry: ProviderEntry = normalizeProvider({
    ...(first ?? {}),
    apiKeyStored: keepStored,
    name: first?.name?.trim() || 'default',
    protocol: values.protocol,
    baseUrl: values.baseUrl,
    apiKey,
    model: values.model,
    models: first?.models?.length ? [...first.models, values.model] : [values.model],
  });
  return writeProviders(home, [entry, ...existing.slice(1)]);
}

/**
 * 切换当前服务（providers[0]）的模型并写回 config.yaml：
 * 只替换 providers 段（保留其它顶层配置与其余服务），重启后仍记得这次选择。
 * 只允许切到已勾选的模型（models）；若 models 为空则视为首次选定并写入 `[model]`。
 * 写盘成功后返回最新的 provider 列表；配置缺失/模型不合法时抛出带中文原因的 Error。
 */
export function setProviderModel(home: string, model: string): ProviderEntry[] {
  const providers = readProviders(home);
  if (providers.length === 0) throw new Error('还没有配置模型服务，请先在设置里添加');
  const target = String(model ?? '').trim();
  if (!target) throw new Error('模型名不能为空');
  const active = providers[0];
  if (active.models.length > 0 && !active.models.includes(target)) {
    throw new Error('该模型不在已勾选的模型列表中');
  }
  if (active.models.length === 0) active.models = [target];
  active.model = target;
  if (!active.models.includes(target)) active.models.push(target);
  writeProviders(home, providers);
  return providers;
}

/**
 * 切换当前服务（providers[0]）的推理等级并写回 config.yaml：
 * 传空字符串表示恢复默认（删除 reasoning_effort 字段）。只改写 providers 段，
 * 保留其它顶层配置与其余服务；重启后仍记得这次选择。
 * 无服务或等级非法时抛出带中文原因的 Error。
 */
export function setProviderReasoningEffort(home: string, reasoningEffort: string): ProviderEntry[] {
  const providers = readProviders(home);
  if (providers.length === 0) throw new Error('还没有配置模型服务，请先在设置里添加');
  const raw = String(reasoningEffort ?? '').trim().toLowerCase();
  const active = providers[0];
  if (raw === '') {
    delete active.reasoningEffort;
  } else if (isReasoningEffort(raw)) {
    active.reasoningEffort = raw;
  } else {
    throw new Error('不支持的推理等级：只允许 low / medium / high 或留空表示默认');
  }
  writeProviders(home, providers);
  return providers;
}

/** 可持久化到 config.yaml 的审批模式（plan 是会话内临时态，不落盘）。 */
export type PersistedPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';

const PERSISTED_PERMISSION_MODES: readonly PersistedPermissionMode[] = [
  'default',
  'acceptEdits',
  'bypassPermissions',
];

export function isPersistedPermissionMode(value: unknown): value is PersistedPermissionMode {
  return typeof value === 'string' && (PERSISTED_PERMISSION_MODES as readonly string[]).includes(value);
}

/** 读 config.yaml 顶层 permission_mode；缺失/非法/plan 一律回落 default（与后端 fromConfig 一致）。 */
export function readPermissionMode(home: string): PersistedPermissionMode {
  const path = configPathFor(home) ?? userConfigPath(home);
  if (!existsSync(path)) return 'default';
  try {
    const text = readFileSync(path, 'utf8');
    const m = /^permission_mode\s*:\s*['"]?([A-Za-z_]+)['"]?\s*(?:#.*)?$/m.exec(text);
    return isPersistedPermissionMode(m?.[1]) ? m[1] : 'default';
  } catch {
    return 'default';
  }
}

/**
 * 写 config.yaml 顶层 permission_mode：只改/插入这一行，保留 providers、models、
 * available_models、mcp_servers、hooks 等其它内容；先备份 .bak 再原子写。
 * 后端重启后由 ConfigLoader 读取并恢复审批模式。
 */
export function writePermissionMode(home: string, mode: string): PersistedPermissionMode {
  if (!isPersistedPermissionMode(mode)) throw new Error('不支持的审批模式');
  const value: PersistedPermissionMode = mode;
  const path = userConfigPath(home);
  mkdirSync(join(home, '.mewcode'), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^permission_mode\s*:/.test(lines[i])) {
      lines[i] = `permission_mode: ${value}`;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    const start = lines.findIndex((l) => /^providers:\s*(#.*)?$/.test(l));
    if (start >= 0) {
      lines.splice(start, 0, `permission_mode: ${value}`);
    } else if (existing.trim()) {
      lines.unshift(`permission_mode: ${value}`);
    } else {
      lines.splice(0, lines.length, `permission_mode: ${value}`, '');
    }
  }
  const next = lines.join('\n');
  if (existing) backupConfigFile(path);
  markConfigSelfWrite();
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, next, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  restrictConfigPermissions(path);
  markConfigSelfWrite();
  return value;
}

/** 读 config.yaml 顶层 enable_subagents（子智能体开关）；缺失/非法一律按开启处理。 */
export function readSubagentsEnabled(home: string): boolean {
  const path = configPathFor(home) ?? userConfigPath(home);
  if (!existsSync(path)) return true;
  try {
    const text = readFileSync(path, 'utf8');
    const m = /^enable_subagents\s*:\s*(.*)$/m.exec(text);
    if (!m) return true;
    const raw = parseYamlScalar(m[1]).toLowerCase();
    return !(raw === 'false' || raw === 'no' || raw === 'off' || raw === '0');
  } catch {
    return true;
  }
}

/**
 * 写 config.yaml 顶层 enable_subagents：只改/插入这一行（已有重复行会合并为一行），
 * 保留 providers/models/嵌套配置与注释；先备份 .bak 再原子写。
 * 后端重启后由 ConfigLoader 读取该开关；返回实际写入的布尔值。
 */
export function writeSubagentsEnabled(home: string, enabled: boolean): boolean {
  if (typeof enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
  const value = enabled;
  const path = userConfigPath(home);
  mkdirSync(join(home, '.mewcode'), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const out: string[] = [];
  let replaced = false;
  for (const line of lines) {
    if (/^enable_subagents\s*:/.test(line)) {
      if (!replaced) {
        out.push(`enable_subagents: ${value}`);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  if (!replaced) {
    // 优先插到 providers 之前（与 permission_mode 一致）；否则插到文件头注释之后的第一个顶层键前。
    let at = out.findIndex((l) => /^providers:\s*(#.*)?$/.test(l));
    if (at < 0) {
      at = out.findIndex((l) => !/^\s*(#.*)?$/.test(l) && !/^---\s*$/.test(l));
      if (at < 0) at = out.length > 0 && out[out.length - 1] === '' ? out.length - 1 : out.length;
    }
    out.splice(at, 0, `enable_subagents: ${value}`);
  }
  const next = out.join('\n');
  if (existing) backupConfigFile(path);
  markConfigSelfWrite();
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, next, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  restrictConfigPermissions(path);
  markConfigSelfWrite();
  return value;
}

// ── 高级配置（MCP / Hooks / 沙箱 / 审批 / 附件配额）与智能体三开关 ──────────────

/** MCP 服务条目（字段与后端 `McpServerConfig` 对齐）；`mcp_servers` 在 YAML 中是列表。 */
export interface McpServerEntry {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

/** Hook 条目（字段与后端 `HookConfig` 对齐；YAML 中 `onError` 写为 `on_error`）。 */
export interface HookEntry {
  id?: string;
  event: string;
  condition?: string;
  type?: string;
  command?: string;
  message?: string;
  reject?: boolean;
  once?: boolean;
  async?: boolean;
  onError?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** 超时秒数；<=0 / 缺省表示不设置超时。 */
  timeout?: number;
}

/** 沙箱配置（YAML 中 `autoAllow`→`auto_allow`、`networkEnabled`→`network_enabled`）。 */
export interface SandboxSettings {
  enabled: boolean;
  autoAllow: boolean;
  networkEnabled: boolean;
}

/** 附件配额，单位字节（YAML `attachments` 段的 max_workspace_bytes / max_session_bytes）。 */
export interface AttachmentQuotaSettings {
  maxWorkspaceBytes: number;
  maxSessionBytes: number;
}

/** 应用级 HTTP 代理（YAML `proxy` 段：enabled / host / port / no_proxy）。 */
export interface ProxySettings {
  enabled?: boolean;
  host?: string;
  port?: number;
  noProxy?: string;
}

/** 智能体三开关 + 递归深度（顶层 enable_subagents / enable_coordinator_mode / enable_fork / max_subagent_depth）。 */
export interface AgentSettings {
  subagentsEnabled: boolean;
  coordinatorMode: boolean;
  forkEnabled: boolean;
  maxSubagentDepth: number;
}

/** 写盘入参：三开关必填；递归深度可选（省略时保留文件中原值，缺省为 1 层）。 */
export type AgentSettingsPatch = Omit<AgentSettings, 'maxSubagentDepth'> & {
  maxSubagentDepth?: number;
};

/**
 * 高级配置增量补丁：只写传入的键；未传的段/键保持 config.yaml 原样。
 * `mcpServers: []` / `hooks: []` 表示清空对应列表（写出 `[]`）。
 */
export interface AdvancedConfigPatch {
  mcpServers?: McpServerEntry[];
  hooks?: HookEntry[];
  sandbox?: SandboxSettings;
  permissionMode?: PersistedPermissionMode;
  attachments?: AttachmentQuotaSettings;
  proxy?: ProxySettings;
}

/**
 * 把字符串写成 YAML 安全的带引号标量：普通字符串用单引号（内部 `'` 写成 `''`），
 * 含换行/制表等控制字符时用双引号 + JSON 转义（YAML 双引号标量兼容 JSON 转义），
 * 避免控制字符在单引号折行后语义被改变。
 */
function yamlQuoted(value: string): string {
  const s = String(value ?? '');
  if (/[\u0000-\u001f\u007f]/.test(s)) return JSON.stringify(s);
  return yamlString(s);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStringMap(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new Error(`${label} 必须是键值对象`);
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (typeof rawValue !== 'string') throw new Error(`${label} 的值必须是字符串（${key}）`);
    out[key] = rawValue;
  }
  return out;
}

function normalizeMcpServers(value: unknown): McpServerEntry[] {
  if (!Array.isArray(value)) throw new Error('mcpServers 必须是数组');
  const out: McpServerEntry[] = [];
  const seen = new Set<string>();
  value.forEach((raw, index) => {
    if (!isPlainObject(raw)) throw new Error(`第 ${index + 1} 个 MCP 服务格式无效`);
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) throw new Error(`第 ${index + 1} 个 MCP 服务缺少名称`);
    if (seen.has(name)) throw new Error(`MCP 服务名称重复：${name}`);
    seen.add(name);
    const readString = (key: string): string | undefined => {
      const v = raw[key];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== 'string') throw new Error(`MCP 服务 ${name} 的 ${key} 必须是字符串`);
      const text = v.trim();
      return text || undefined;
    };
    const command = readString('command');
    const url = readString('url');
    if (!command && !url) throw new Error(`MCP 服务 ${name} 需要填写 command 或 url`);
    let args: string[] | undefined;
    if (raw.args !== undefined && raw.args !== null) {
      if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string')) {
        throw new Error(`MCP 服务 ${name} 的 args 必须是字符串数组`);
      }
      if (raw.args.length > 0) args = [...(raw.args as string[])];
    }
    const headers = normalizeStringMap(raw.headers, `MCP 服务 ${name} 的 headers`);
    const env = normalizeStringMap(raw.env, `MCP 服务 ${name} 的 env`);
    out.push({
      name,
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(url ? { url } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
    });
  });
  return out;
}

function normalizeHooks(value: unknown): HookEntry[] {
  if (!Array.isArray(value)) throw new Error('hooks 必须是数组');
  return value.map((raw, index) => {
    if (!isPlainObject(raw)) throw new Error(`第 ${index + 1} 个 Hook 格式无效`);
    const at = `第 ${index + 1} 个 Hook`;
    const readString = (key: string, options: { keepWhitespace?: boolean } = {}): string | undefined => {
      const v = raw[key];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== 'string') throw new Error(`${at}的 ${key} 必须是字符串`);
      const text = options.keepWhitespace ? v : v.trim();
      return text || undefined;
    };
    const readBoolean = (key: string): boolean | undefined => {
      const v = raw[key];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== 'boolean') throw new Error(`${at}的 ${key} 必须是布尔值`);
      return v;
    };
    const event = readString('event');
    if (!event) throw new Error(`${at}缺少 event`);
    const id = readString('id');
    const condition = readString('condition');
    const type = readString('type');
    const command = readString('command');
    const message = readString('message');
    const reject = readBoolean('reject');
    const once = readBoolean('once');
    const asyncFlag = readBoolean('async');
    const onError = readString('onError');
    const url = readString('url');
    const method = readString('method');
    const headers = normalizeStringMap(raw.headers, `${at}的 headers`);
    const body = readString('body', { keepWhitespace: true });
    let timeout: number | undefined;
    if (raw.timeout !== undefined && raw.timeout !== null) {
      if (typeof raw.timeout !== 'number' || !Number.isInteger(raw.timeout) || raw.timeout < 0) {
        throw new Error(`${at}的 timeout 必须是非负整数（秒）`);
      }
      if (raw.timeout > 0) timeout = raw.timeout;
    }
    return {
      ...(id ? { id } : {}),
      event,
      ...(condition ? { condition } : {}),
      ...(type ? { type } : {}),
      ...(command ? { command } : {}),
      ...(message ? { message } : {}),
      ...(reject === true ? { reject: true } : {}),
      ...(once === true ? { once: true } : {}),
      ...(asyncFlag === true ? { async: true } : {}),
      ...(onError ? { onError } : {}),
      ...(url ? { url } : {}),
      ...(method ? { method } : {}),
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body ? { body } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    };
  });
}

export function normalizeSandbox(value: unknown): SandboxSettings {
  if (!isPlainObject(value)) throw new Error('sandbox 必须是对象');
  if (typeof value.enabled !== 'boolean') throw new Error('sandbox.enabled 必须是布尔值');
  if (typeof value.autoAllow !== 'boolean') throw new Error('sandbox.autoAllow 必须是布尔值');
  if (typeof value.networkEnabled !== 'boolean') throw new Error('sandbox.networkEnabled 必须是布尔值');
  return {
    enabled: value.enabled,
    autoAllow: value.autoAllow,
    networkEnabled: value.networkEnabled,
  };
}

export function normalizeAttachments(value: unknown): AttachmentQuotaSettings {
  if (!isPlainObject(value)) throw new Error('attachments 必须是对象');
  const readQuota = (key: 'maxWorkspaceBytes' | 'maxSessionBytes'): number => {
    const v = value[key];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
      throw new Error(`attachments.${key} 必须是正整数（字节）`);
    }
    return v;
  };
  return {
    maxWorkspaceBytes: readQuota('maxWorkspaceBytes'),
    maxSessionBytes: readQuota('maxSessionBytes'),
  };
}

export function normalizeProxy(value: unknown): ProxySettings {
  if (!isPlainObject(value)) throw new Error('proxy 必须是对象');
  const out: ProxySettings = {};
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') throw new Error('proxy.enabled 必须是布尔值');
    out.enabled = value.enabled;
  }
  if (value.host !== undefined) {
    if (typeof value.host !== 'string') throw new Error('proxy.host 必须是字符串');
    const host = value.host.trim();
    if (host) out.host = host;
  }
  if (value.port !== undefined) {
    if (typeof value.port !== 'number' || !Number.isInteger(value.port)) {
      throw new Error('proxy.port 必须是整数');
    }
    if (value.port < 1 || value.port > 65535) throw new Error('proxy.port 必须在 1 到 65535 之间');
    out.port = value.port;
  }
  if (value.noProxy !== undefined) {
    if (typeof value.noProxy !== 'string') throw new Error('proxy.noProxy 必须是字符串');
    out.noProxy = value.noProxy;
  }
  const enabled = out.enabled === true || (out.enabled === undefined && !!out.host);
  if (enabled) {
    if (!out.host) throw new Error('启用代理时 proxy.host 必填');
    if (out.port === undefined) throw new Error('启用代理时 proxy.port 必填');
  }
  return out;
}

interface NormalizedAdvancedPatch {
  mcpServers?: McpServerEntry[];
  hooks?: HookEntry[];
  sandbox?: SandboxSettings;
  permissionMode?: PersistedPermissionMode;
  attachments?: AttachmentQuotaSettings;
  proxy?: ProxySettings;
}

function normalizeAdvancedPatch(patch: AdvancedConfigPatch): NormalizedAdvancedPatch {
  if (!isPlainObject(patch)) throw new Error('无效的高级配置');
  const out: NormalizedAdvancedPatch = {};
  if (patch.mcpServers !== undefined) out.mcpServers = normalizeMcpServers(patch.mcpServers);
  if (patch.hooks !== undefined) out.hooks = normalizeHooks(patch.hooks);
  if (patch.sandbox !== undefined) out.sandbox = normalizeSandbox(patch.sandbox);
  if (patch.permissionMode !== undefined) {
    if (!isPersistedPermissionMode(patch.permissionMode)) throw new Error('不支持的审批模式');
    out.permissionMode = patch.permissionMode;
  }
  if (patch.attachments !== undefined) out.attachments = normalizeAttachments(patch.attachments);
  if (patch.proxy !== undefined) out.proxy = normalizeProxy(patch.proxy);
  if (Object.keys(out).length === 0) throw new Error('没有需要保存的高级配置');
  return out;
}

function buildMcpServersBlock(servers: McpServerEntry[]): string[] {
  if (servers.length === 0) return ['mcp_servers: []'];
  const lines = ['mcp_servers:'];
  for (const server of servers) {
    lines.push(`  - name: ${yamlQuoted(server.name)}`);
    if (server.command) lines.push(`    command: ${yamlQuoted(server.command)}`);
    if (server.args && server.args.length > 0) {
      lines.push('    args:');
      for (const arg of server.args) lines.push(`      - ${yamlQuoted(arg)}`);
    }
    if (server.url) lines.push(`    url: ${yamlQuoted(server.url)}`);
    if (server.headers && Object.keys(server.headers).length > 0) {
      lines.push('    headers:');
      for (const [key, value] of Object.entries(server.headers)) {
        lines.push(`      ${yamlQuoted(key)}: ${yamlQuoted(value)}`);
      }
    }
    if (server.env && Object.keys(server.env).length > 0) {
      lines.push('    env:');
      for (const [key, value] of Object.entries(server.env)) {
        lines.push(`      ${yamlQuoted(key)}: ${yamlQuoted(value)}`);
      }
    }
  }
  return lines;
}

function buildHooksBlock(hooks: HookEntry[]): string[] {
  if (hooks.length === 0) return ['hooks: []'];
  const lines = ['hooks:'];
  for (const hook of hooks) {
    lines.push(`  - event: ${yamlQuoted(hook.event)}`);
    if (hook.id) lines.push(`    id: ${yamlQuoted(hook.id)}`);
    if (hook.condition) lines.push(`    condition: ${yamlQuoted(hook.condition)}`);
    if (hook.type) lines.push(`    type: ${yamlQuoted(hook.type)}`);
    if (hook.command) lines.push(`    command: ${yamlQuoted(hook.command)}`);
    if (hook.message) lines.push(`    message: ${yamlQuoted(hook.message)}`);
    if (hook.reject === true) lines.push('    reject: true');
    if (hook.once === true) lines.push('    once: true');
    if (hook.async === true) lines.push('    async: true');
    if (hook.onError) lines.push(`    on_error: ${yamlQuoted(hook.onError)}`);
    if (hook.url) lines.push(`    url: ${yamlQuoted(hook.url)}`);
    if (hook.method) lines.push(`    method: ${yamlQuoted(hook.method)}`);
    if (hook.headers && Object.keys(hook.headers).length > 0) {
      lines.push('    headers:');
      for (const [key, value] of Object.entries(hook.headers)) {
        lines.push(`      ${yamlQuoted(key)}: ${yamlQuoted(value)}`);
      }
    }
    if (hook.body) lines.push(`    body: ${yamlQuoted(hook.body)}`);
    if (hook.timeout !== undefined && hook.timeout > 0) lines.push(`    timeout: ${hook.timeout}`);
  }
  return lines;
}

function buildSandboxBlock(sandbox: SandboxSettings): string[] {
  return [
    'sandbox:',
    `  enabled: ${sandbox.enabled}`,
    `  auto_allow: ${sandbox.autoAllow}`,
    `  network_enabled: ${sandbox.networkEnabled}`,
  ];
}

function buildAttachmentsBlock(attachments: AttachmentQuotaSettings): string[] {
  return [
    'attachments:',
    `  max_workspace_bytes: ${attachments.maxWorkspaceBytes}`,
    `  max_session_bytes: ${attachments.maxSessionBytes}`,
  ];
}

function buildProxyBlock(proxy: ProxySettings): string[] {
  const lines = ['proxy:'];
  if (proxy.enabled !== undefined) lines.push(`  enabled: ${proxy.enabled}`);
  if (proxy.host !== undefined) lines.push(`  host: ${yamlQuoted(proxy.host)}`);
  if (proxy.port !== undefined) lines.push(`  port: ${proxy.port}`);
  if (proxy.noProxy !== undefined) lines.push(`  no_proxy: ${yamlQuoted(proxy.noProxy)}`);
  if (lines.length === 1) lines.push('  enabled: false');
  return lines;
}

/** 找出所有列 0 的顶层 `key:` 段（含重复段）；段尾的空行与列 0 注释不并入该段。 */
function findTopLevelSections(lines: string[], key: string): Array<{ start: number; end: number }> {
  const re = new RegExp(`^${key}\\s*:`);
  const sections: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (
        /^[A-Za-z_][\w-]*\s*:/.test(lines[j]) ||
        /^---\s*$/.test(lines[j]) ||
        /^\.\.\.\s*$/.test(lines[j])
      ) {
        end = j;
        break;
      }
    }
    while (end > i + 1 && (/^\s*$/.test(lines[end - 1]) || /^#/.test(lines[end - 1]))) end--;
    sections.push({ start: i, end });
    i = end - 1;
  }
  return sections;
}

/** 新段插入位置：优先 providers 之前；否则文件头注释之后的第一个顶层键前；空文件插到末尾空行前。 */
function insertTopLevelBlock(lines: string[], block: string[]): string[] {
  const out = [...lines];
  let at = out.findIndex((l) => /^providers:\s*(#.*)?$/.test(l));
  if (at < 0) {
    at = out.findIndex((l) => !/^\s*(#.*)?$/.test(l) && !/^---\s*$/.test(l));
    if (at < 0) at = out.length > 0 && out[out.length - 1] === '' ? out.length - 1 : out.length;
  }
  out.splice(at, 0, ...block);
  return out;
}

/** 替换顶层单行标量键（有重复行时合并为一行）；不存在时插到 providers 前。 */
function replaceTopLevelScalar(lines: string[], key: string, valueLine: string): string[] {
  const re = new RegExp(`^${key}\\s*:`);
  const out: string[] = [];
  let replaced = false;
  for (const line of lines) {
    if (re.test(line)) {
      if (!replaced) {
        out.push(valueLine);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }
  return replaced ? out : insertTopLevelBlock(out, [valueLine]);
}

/** 替换顶层多行段（有重复段时合并为一段）；不存在时插到 providers 前。 */
function replaceTopLevelSection(lines: string[], key: string, block: string[]): string[] {
  const sections = findTopLevelSections(lines, key);
  if (sections.length === 0) return insertTopLevelBlock(lines, block);
  const byStart = new Map(sections.map((s) => [s.start, s] as const));
  const out: string[] = [];
  let inserted = false;
  for (let i = 0; i < lines.length; ) {
    const sec = byStart.get(i);
    if (sec) {
      if (!inserted) {
        out.push(...block);
        inserted = true;
      }
      i = sec.end;
      continue;
    }
    out.push(lines[i]);
    i += 1;
  }
  return out;
}

/** 原子写 config.yaml：先 .bak 备份、标记 self-write、临时文件(0600) + rename、收紧权限、再标记 self-write。 */
function writeConfigAtomic(path: string, existing: string | null, next: string): void {
  if (existing) backupConfigFile(path);
  // 自身写盘：让 configWatcher 忽略本次 rename 事件（调用方会显式 reload，避免重复触发）。
  markConfigSelfWrite();
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, next, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  restrictConfigPermissions(path);
  markConfigSelfWrite();
}

/**
 * 写高级配置（MCP 服务 / Hooks / 沙箱 / 审批模式 / 附件配额）到 config.yaml。
 * 采用增量合并：只替换 patch 传入的段/键，providers 等其它段与注释原样保留；
 * `mcpServers: []` / `hooks: []` 写出空列表以清空对应段；重复的段/键合并为一份。
 * 校验不通过时抛出带中文原因的 Error（不写盘）；原子写 + .bak 备份 + self-write 标记。
 */
export function writeAdvancedConfig(home: string, patch: AdvancedConfigPatch): string {
  const normalized = normalizeAdvancedPatch(patch);
  const path = userConfigPath(home);
  mkdirSync(join(home, '.mewcode'), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  let lines = (existing ?? '').split(/\r?\n/);
  if (normalized.mcpServers !== undefined) {
    lines = replaceTopLevelSection(lines, 'mcp_servers', buildMcpServersBlock(normalized.mcpServers));
  }
  if (normalized.hooks !== undefined) {
    lines = replaceTopLevelSection(lines, 'hooks', buildHooksBlock(normalized.hooks));
  }
  if (normalized.sandbox !== undefined) {
    lines = replaceTopLevelSection(lines, 'sandbox', buildSandboxBlock(normalized.sandbox));
  }
  if (normalized.permissionMode !== undefined) {
    lines = replaceTopLevelScalar(lines, 'permission_mode', `permission_mode: ${normalized.permissionMode}`);
  }
  if (normalized.attachments !== undefined) {
    lines = replaceTopLevelSection(lines, 'attachments', buildAttachmentsBlock(normalized.attachments));
  }
  if (normalized.proxy !== undefined) {
    lines = replaceTopLevelSection(lines, 'proxy', buildProxyBlock(normalized.proxy));
  }
  writeConfigAtomic(path, existing, lines.join('\n'));
  return path;
}

/** 从 config.yaml 文本中读取顶层 max_subagent_depth（0..5）；缺失/非法回退 fallback。 */
function readTopLevelDepth(text: string | null, fallback = 1): number {
  if (!text) return fallback;
  const match = /^max_subagent_depth:\s*(\d+)\s*(?:#.*)?$/m.exec(text);
  if (!match) return fallback;
  const parsed = Number(match[1]);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) return fallback;
  return parsed;
}

/**
 * 写智能体三开关与递归深度到 config.yaml 顶层
 * （enable_subagents / enable_coordinator_mode / enable_fork / max_subagent_depth）。
 * 已有重复键会合并为一行；保留 providers 等其它内容与注释；原子写 + .bak 备份 + self-write 标记。
 * 递归深度省略时保留文件原值（缺省 1 层），不新增该键。返回实际写入值。
 */
export function writeAgentSettings(home: string, settings: AgentSettingsPatch): AgentSettings {
  if (!isPlainObject(settings)) throw new Error('无效的智能体设置');
  if (typeof settings.subagentsEnabled !== 'boolean') throw new Error('subagentsEnabled 必须是布尔值');
  if (typeof settings.coordinatorMode !== 'boolean') throw new Error('coordinatorMode 必须是布尔值');
  if (typeof settings.forkEnabled !== 'boolean') throw new Error('forkEnabled 必须是布尔值');
  if (
    settings.maxSubagentDepth !== undefined &&
    (typeof settings.maxSubagentDepth !== 'number' ||
      !Number.isInteger(settings.maxSubagentDepth) ||
      settings.maxSubagentDepth < 0 ||
      settings.maxSubagentDepth > 5)
  ) {
    throw new Error('maxSubagentDepth 必须是 0 到 5 的整数');
  }
  const path = userConfigPath(home);
  mkdirSync(join(home, '.mewcode'), { recursive: true });
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const depth = settings.maxSubagentDepth ?? readTopLevelDepth(existing, 1);
  const value: AgentSettings = {
    subagentsEnabled: settings.subagentsEnabled,
    coordinatorMode: settings.coordinatorMode,
    forkEnabled: settings.forkEnabled,
    maxSubagentDepth: depth,
  };
  let lines = (existing ?? '').split(/\r?\n/);
  lines = replaceTopLevelScalar(lines, 'enable_subagents', `enable_subagents: ${value.subagentsEnabled}`);
  lines = replaceTopLevelScalar(
    lines,
    'enable_coordinator_mode',
    `enable_coordinator_mode: ${value.coordinatorMode}`,
  );
  lines = replaceTopLevelScalar(lines, 'enable_fork', `enable_fork: ${value.forkEnabled}`);
  if (settings.maxSubagentDepth !== undefined) {
    lines = replaceTopLevelScalar(lines, 'max_subagent_depth', `max_subagent_depth: ${depth}`);
  }
  writeConfigAtomic(path, existing, lines.join('\n'));
  return value;
}

/** 掩码显示：保留头 6 位和尾 4 位，中间打码（如 sk-ws-****fKOs）。 */
export function maskKey(key: string): string {
  const k = key.trim();
  if (k.length <= 10) return k.slice(0, 2) + '****' + k.slice(-2);
  return k.slice(0, 6) + '****' + k.slice(-4);
}

/** 从已有 config.yaml / config.yml 读出当前（第一个带 Key 的）provider；读不到返回 null。 */
export function readProviderConfig(dir: string): Partial<SetupValues> | null {
  const providers = readProviders(dir);
  const p = providers.find((item) => item.apiKey) ?? providers[0];
  if (!p || !p.apiKey) return null;
  return {
    apiKey: p.apiKey,
    baseUrl: p.baseUrl,
    model: p.model,
    protocol: p.protocol,
  };
}
