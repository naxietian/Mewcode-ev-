import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  exportBackup,
  getCurrentConfig,
  importBackup,
  type AgentSettingsConfigured,
  type AgentSettingsPatch,
  type AttachmentQuota,
  type BackupImportResult,
  type CurrentConfig,
  type HookEntry,
  type McpServerEntry,
  type ProxySettings,
  type SandboxSettings,
} from '../lib/api';
import type { AdvancedConfigPatch, DesktopBridge, ReloadConfigResult } from '../types/desktop';
import '../styles/advanced-settings.css';

export type AdvancedSection =
  | 'agents'
  | 'mcp'
  | 'hooks'
  | 'sandbox'
  | 'attachments'
  | 'proxy'
  | 'backup';

export interface AdvancedSettingsProps {
  section: AdvancedSection;
  bridge?: DesktopBridge;
  platform?: string;
  subagentsEnabled: boolean;
  coordinatorMode: boolean;
  forkEnabled: boolean;
  /** 子智能体递归深度上限 0..5；缺省 1 层。 */
  maxSubagentDepth?: number;
  onSetAgentSettings?: (patch: AgentSettingsPatch) => void | Promise<void>;
}

/** SettingsDialog 侧使用的别名，与 AdvancedSettingsProps 等价。 */
export type AdvancedSettingsPanelProps = AdvancedSettingsProps;

const MIB = 1024 * 1024;
const DEFAULT_WORKSPACE_MIB = 500;
const DEFAULT_SESSION_MIB = 200;

const SECTION_META: Record<AdvancedSection, { title: string; desc: string }> = {
  agents: {
    title: '智能体开关',
    desc: '控制子智能体、协调者模式、会话分叉与子智能体递归深度。开关由后端实时生效并持久化，无需保存。',
  },
  mcp: {
    title: 'MCP 服务',
    desc: '配置 Model Context Protocol 服务。保存后立即重载配置并尝试连接各服务。',
  },
  hooks: {
    title: 'Hooks',
    desc: '在会话与工具调用生命周期中执行命令或 HTTP 请求。保存后立即重载并生效。',
  },
  sandbox: {
    title: '沙箱与审批',
    desc: '配置命令执行沙箱与默认审批模式，保存后立即重载并生效。',
  },
  attachments: {
    title: '附件配额',
    desc: '限制工作区与单会话的附件总量（MiB），保存后立即生效。',
  },
  proxy: {
    title: '网络代理',
    desc: '为模型请求、Hook、技能下载与 MCP HTTP 配置应用级 HTTP 代理；保存后立即重载生效。',
  },
  backup: {
    title: '备份与恢复',
    desc: '导出或导入配置与工作区数据（会话、技能、命令、智能体、记忆）。',
  },
};

type PermissionModeValue = 'default' | 'acceptEdits' | 'bypassPermissions';

const PERMISSION_MODE_OPTIONS: ReadonlyArray<{ value: PermissionModeValue; label: string }> = [
  { value: 'default', label: '默认（每次询问）' },
  { value: 'acceptEdits', label: '自动接受文件编辑（acceptEdits）' },
  { value: 'bypassPermissions', label: '跳过权限检查（bypassPermissions）' },
];

function isPermissionModeValue(value: string): value is PermissionModeValue {
  return value === 'default' || value === 'acceptEdits' || value === 'bypassPermissions';
}

interface SelectOption {
  value: string;
  label: string;
}

function permissionModeOptionsFor(value: string): SelectOption[] {
  if (isPermissionModeValue(value)) return PERMISSION_MODE_OPTIONS.map((option) => ({ ...option }));
  return [...PERMISSION_MODE_OPTIONS, { value, label: `${value}（当前值，保持不变）` }];
}

const HOOK_EVENT_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: 'session_start', label: '会话开始（session_start）' },
  { value: 'session_end', label: '会话结束（session_end）' },
  { value: 'pre_tool_use', label: '工具调用前（pre_tool_use）' },
  { value: 'post_tool_use', label: '工具调用后（post_tool_use）' },
];

const HOOK_TYPE_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: 'command', label: '执行命令（command）' },
  { value: 'http', label: 'HTTP 请求（http）' },
];

const HOOK_METHOD_OPTIONS: ReadonlyArray<SelectOption> = ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map(
  (method) => ({ value: method, label: method }),
);

function optionsWithCurrent(base: ReadonlyArray<SelectOption>, value: string, suffix: string): SelectOption[] {
  if (base.some((option) => option.value === value)) return base.map((option) => ({ ...option }));
  return [...base.map((option) => ({ ...option })), { value, label: `${value}${suffix}` }];
}

function hookEventOptionsFor(event: string): SelectOption[] {
  return optionsWithCurrent(HOOK_EVENT_OPTIONS, event, '（保留当前值）');
}

function hookTypeOptionsFor(type: string): SelectOption[] {
  return optionsWithCurrent(HOOK_TYPE_OPTIONS, type, '（保留当前值）');
}

function hookMethodOptionsFor(method: string): SelectOption[] {
  return optionsWithCurrent(HOOK_METHOD_OPTIONS, method, '（保留当前值）');
}

function hookEventLabel(event: string): string {
  return HOOK_EVENT_OPTIONS.find((option) => option.value === event)?.label ?? event;
}

function hookTypeLabel(type: string): string {
  return HOOK_TYPE_OPTIONS.find((option) => option.value === type)?.label ?? type;
}

// ---------- 通用小工具 ----------

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

// 与后端约定一致：备份密码留空表示不使用密码，非空时至少 8 位（后端返回 400 invalid_request）。
const BACKUP_PASSWORD_MIN_LENGTH = 8;

function backupPasswordError(password: string, action: '导出' | '导入'): string | null {
  if (password === '') return null;
  if (password.length < BACKUP_PASSWORD_MIN_LENGTH) {
    return `${action}密码至少需要 ${BACKUP_PASSWORD_MIN_LENGTH} 位（当前 ${password.length} 位）；留空则不使用密码。`;
  }
  return null;
}

function bytesToMiBText(bytes: number | undefined, fallbackMiB: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return String(fallbackMiB);
  return String(Number((bytes / MIB).toFixed(6)));
}

function parseMiBToBytes(raw: string): { bytes?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: '请输入大于 0 的数值' };
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return { error: '请输入有效的数字' };
  if (value <= 0) return { error: '数值必须大于 0' };
  const bytes = Math.round(value * MIB);
  if (bytes <= 0) return { error: '换算后的字节数必须大于 0' };
  if (!Number.isSafeInteger(bytes)) return { error: '数值过大，请填写较小的 MiB 值' };
  return { bytes };
}

function formatQuota(bytes: number | undefined, fallbackMiB: number): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : fallbackMiB * MIB;
  const mib = value / MIB;
  const mibText = Number.isInteger(mib) ? String(mib) : String(Number(mib.toFixed(2)));
  return `${mibText} MiB（${value.toLocaleString('en-US')} 字节）`;
}

function splitArgs(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const tokens = trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return tokens.map((token) => {
    if (
      token.length >= 2 &&
      ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
    ) {
      return token.slice(1, -1);
    }
    return token;
  });
}

/** 解析 Headers 多行文本：每行 `Key: Value` 或 `Key=Value`，空行与 # 注释忽略。 */
function parseHeaderLines(text: string): { map: Record<string, string>; invalidLines: number[] } {
  const map: Record<string, string> = {};
  const invalidLines: number[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const colon = line.indexOf(':');
    const equals = line.indexOf('=');
    let separator = -1;
    if (colon > 0 && equals > 0) separator = Math.min(colon, equals);
    else if (colon > 0) separator = colon;
    else if (equals > 0) separator = equals;
    if (separator <= 0) {
      invalidLines.push(index + 1);
      return;
    }
    const key = line.slice(0, separator).trim();
    if (!key) {
      invalidLines.push(index + 1);
      return;
    }
    map[key] = line.slice(separator + 1).trim();
  });
  return { map, invalidLines };
}

/** 解析环境变量多行文本：每行 `KEY=VALUE`，空行与 # 注释忽略。 */
function parseEnvLines(text: string): { map: Record<string, string>; invalidLines: number[] } {
  const map: Record<string, string> = {};
  const invalidLines: number[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const separator = line.indexOf('=');
    if (separator <= 0) {
      invalidLines.push(index + 1);
      return;
    }
    const key = line.slice(0, separator).trim();
    if (!key) {
      invalidLines.push(index + 1);
      return;
    }
    map[key] = line.slice(separator + 1).trim();
  });
  return { map, invalidLines };
}

function headersToText(headers?: Record<string, string>): string {
  if (!headers) return '';
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

function envToText(env?: Record<string, string>): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

// ---------- MCP 草稿与校验 ----------

interface McpDraft {
  name: string;
  command: string;
  args: string;
  url: string;
  headers: string;
  env: string;
}

function createMcpDraft(): McpDraft {
  return { name: '', command: '', args: '', url: '', headers: '', env: '' };
}

function mcpEntryToDraft(entry: McpServerEntry): McpDraft {
  return {
    name: typeof entry?.name === 'string' ? entry.name : '',
    command: typeof entry?.command === 'string' ? entry.command : '',
    args: Array.isArray(entry?.args) ? entry.args.join(' ') : '',
    url: typeof entry?.url === 'string' ? entry.url : '',
    headers: headersToText(entry?.headers),
    env: envToText(entry?.env),
  };
}

function buildMcpServers(drafts: McpDraft[]): { servers: McpServerEntry[]; errors: Record<number, string> } {
  const errors: Record<number, string> = {};
  const servers: McpServerEntry[] = [];
  const nameIndexes = new Map<string, number[]>();
  drafts.forEach((draft, index) => {
    const name = draft.name.trim().toLowerCase();
    if (!name) return;
    const indexes = nameIndexes.get(name) ?? [];
    indexes.push(index);
    nameIndexes.set(name, indexes);
  });

  drafts.forEach((draft, index) => {
    const problems: string[] = [];
    const name = draft.name.trim();
    const command = draft.command.trim();
    const url = draft.url.trim();
    if (!name) problems.push('名称不能为空');
    else if ((nameIndexes.get(name.toLowerCase())?.length ?? 0) > 1) problems.push(`名称重复：${name}`);
    if (!command && !url) problems.push('命令与 URL 至少填写一项');
    if (url && !isHttpUrl(url)) problems.push('URL 必须为合法的 http(s) 地址');
    const headerResult = parseHeaderLines(draft.headers);
    if (headerResult.invalidLines.length > 0) {
      problems.push(`Headers 第 ${headerResult.invalidLines.join('、')} 行格式应为 Key: Value 或 Key=Value`);
    }
    const envResult = parseEnvLines(draft.env);
    if (envResult.invalidLines.length > 0) {
      problems.push(`环境变量第 ${envResult.invalidLines.join('、')} 行格式应为 KEY=VALUE`);
    }
    if (problems.length > 0) errors[index] = problems.join('；');

    const entry: McpServerEntry = { name };
    if (command) {
      entry.command = command;
      const args = splitArgs(draft.args);
      if (args.length > 0) entry.args = args;
    }
    if (url) entry.url = url;
    if (Object.keys(headerResult.map).length > 0) entry.headers = headerResult.map;
    if (Object.keys(envResult.map).length > 0) entry.env = envResult.map;
    servers.push(entry);
  });

  return { servers, errors };
}

// ---------- Hooks 草稿与校验 ----------

interface HookDraft {
  event: string;
  condition: string;
  type: string;
  command: string;
  message: string;
  reject: boolean;
  once: boolean;
  async: boolean;
  url: string;
  method: string;
  headers: string;
  body: string;
  timeout: string;
  /** 已有 hook 的 id 与 onError 原样保留，避免保存时丢失。 */
  id?: string;
  onError?: string;
}

function createHookDraft(): HookDraft {
  return {
    event: 'session_start',
    condition: '',
    type: 'command',
    command: '',
    message: '',
    reject: false,
    once: false,
    async: false,
    url: '',
    method: 'POST',
    headers: '',
    body: '',
    timeout: '',
  };
}

function hookEntryToDraft(entry: HookEntry): HookDraft {
  const event = typeof entry?.event === 'string' && entry.event.trim() ? entry.event.trim() : 'session_start';
  const type = typeof entry?.type === 'string' && entry.type.trim() ? entry.type.trim() : 'command';
  return {
    event,
    condition: typeof entry?.condition === 'string' ? entry.condition : '',
    type,
    command: typeof entry?.command === 'string' ? entry.command : '',
    message: typeof entry?.message === 'string' ? entry.message : '',
    reject: entry?.reject === true,
    once: entry?.once === true,
    async: entry?.async === true,
    url: typeof entry?.url === 'string' ? entry.url : '',
    method:
      typeof entry?.method === 'string' && entry.method.trim() ? entry.method.trim().toUpperCase() : 'POST',
    headers: headersToText(entry?.headers),
    body: typeof entry?.body === 'string' ? entry.body : '',
    timeout:
      typeof entry?.timeout === 'number' && Number.isFinite(entry.timeout) ? String(entry.timeout) : '',
    id: typeof entry?.id === 'string' && entry.id ? entry.id : undefined,
    onError: typeof entry?.onError === 'string' && entry.onError ? entry.onError : undefined,
  };
}

function buildHooks(drafts: HookDraft[]): { hooks: HookEntry[]; errors: Record<number, string> } {
  const errors: Record<number, string> = {};
  const hooks: HookEntry[] = [];

  drafts.forEach((draft, index) => {
    const problems: string[] = [];
    const event = draft.event.trim();
    const type = draft.type.trim();
    const command = draft.command.trim();
    const message = draft.message.trim();
    const url = draft.url.trim();

    if (!event) problems.push('事件不能为空');
    if (!type) problems.push('类型不能为空');

    let headers: Record<string, string> | undefined;
    if (type === 'command') {
      if (!command) problems.push('type=command 时命令不能为空');
    } else if (type === 'http') {
      if (!url) problems.push('type=http 时 URL 不能为空');
      else if (!isHttpUrl(url)) problems.push('URL 必须为合法的 http(s) 地址');
      const headerResult = parseHeaderLines(draft.headers);
      if (headerResult.invalidLines.length > 0) {
        problems.push(`Headers 第 ${headerResult.invalidLines.join('、')} 行格式应为 Key: Value 或 Key=Value`);
      }
      if (Object.keys(headerResult.map).length > 0) headers = headerResult.map;
    } else if (type === 'prompt') {
      if (!message) problems.push('type=prompt 时消息不能为空');
    } else if (type === 'agent') {
      if (!message && !command) problems.push('type=agent 时消息或命令至少填写一项');
    }

    let timeout: number | undefined;
    const timeoutText = draft.timeout.trim();
    if (timeoutText !== '') {
      if (!/^\d+$/.test(timeoutText)) {
        problems.push('超时时间必须为非负整数（秒）');
      } else {
        const parsed = Number(timeoutText);
        if (!Number.isSafeInteger(parsed) || parsed > 2147483647) problems.push('超时时间超出范围');
        else timeout = parsed;
      }
    }

    if (problems.length > 0) errors[index] = problems.join('；');

    const entry: HookEntry = { event, type };
    if (draft.id) entry.id = draft.id;
    if (draft.onError) entry.onError = draft.onError;
    if (draft.condition.trim()) entry.condition = draft.condition.trim();
    if (draft.reject) entry.reject = true;
    if (draft.once) entry.once = true;
    if (draft.async) entry.async = true;
    if (type === 'http') {
      if (url) entry.url = url;
      entry.method = (draft.method.trim() || 'POST').toUpperCase();
      if (headers) entry.headers = headers;
      if (draft.body.trim()) entry.body = draft.body;
      if (timeout !== undefined) entry.timeout = timeout;
    } else {
      if (command) entry.command = command;
      if (message) entry.message = message;
      if (timeout !== undefined) entry.timeout = timeout;
    }
    hooks.push(entry);
  });

  return { hooks, errors };
}

// ---------- mcpErrors 归一化 ----------

interface McpErrorItem {
  name: string;
  message: string;
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 兼容 Record<string,string> 与旧版 [{name,error}] 两种 mcpErrors 形状。 */
function normalizeMcpErrors(raw: unknown): McpErrorItem[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return raw.map((item, index) => {
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        const name = String(record.name ?? record.server ?? `#${index + 1}`);
        const message = String(record.error ?? record.message ?? '连接失败');
        return { name, message };
      }
      return { name: `#${index + 1}`, message: String(item) };
    });
  }
  if (typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(([name, value]) => ({
      name,
      message: value == null ? '连接失败' : stringifyUnknown(value),
    }));
  }
  return [];
}

function formatErrorPairs(errors: McpErrorItem[]): string {
  return errors.map((item) => `${item.name}：${item.message}`).join('；');
}

interface AttachErrors {
  workspace?: string;
  session?: string;
}

interface SaveFeedback {
  kind: 'success' | 'warning' | 'error';
  text: string;
}

// ---------- 面板组件 ----------

export function AdvancedSettingsPanel(props: AdvancedSettingsProps): JSX.Element {
  const {
    section,
    bridge,
    platform,
    subagentsEnabled,
    coordinatorMode,
    forkEnabled,
    maxSubagentDepth = 1,
    onSetAgentSettings,
  } = props;

  const canSave = typeof bridge?.saveAdvancedConfig === 'function';
  const meta = SECTION_META[section];

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [config, setConfig] = useState<CurrentConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<SaveFeedback | null>(null);
  const [serverErrors, setServerErrors] = useState<McpErrorItem[]>([]);

  // 智能体开关
  const [pendingAgent, setPendingAgent] = useState<keyof AgentSettingsPatch | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [agentsConfigured, setAgentsConfigured] = useState<AgentSettingsConfigured | null>(null);

  // MCP
  const [mcpDrafts, setMcpDrafts] = useState<McpDraft[]>([]);
  const [mcpRowErrors, setMcpRowErrors] = useState<Record<number, string>>({});
  const [mcpFormError, setMcpFormError] = useState<string | null>(null);

  // Hooks
  const [hookDrafts, setHookDrafts] = useState<HookDraft[]>([]);
  const [hookRowErrors, setHookRowErrors] = useState<Record<number, string>>({});
  const [hookFormError, setHookFormError] = useState<string | null>(null);

  // 沙箱与审批
  const [sandboxDraft, setSandboxDraft] = useState<SandboxSettings>({
    enabled: false,
    autoAllow: true,
    networkEnabled: false,
  });
  const [permissionMode, setPermissionMode] = useState('default');
  const [sandboxRuntime, setSandboxRuntime] = useState({
    driver: null as string | null,
    autoAllowEnforced: false,
    filesystemRestricted: false,
    networkRestricted: false,
  });

  // 附件配额
  const [workspaceMiB, setWorkspaceMiB] = useState(String(DEFAULT_WORKSPACE_MIB));
  const [sessionMiB, setSessionMiB] = useState(String(DEFAULT_SESSION_MIB));
  const [attachErrors, setAttachErrors] = useState<AttachErrors>({});
  const [attachFormError, setAttachFormError] = useState<string | null>(null);

  // 网络代理
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [proxyHost, setProxyHost] = useState('');
  const [proxyPort, setProxyPort] = useState('');
  const [proxyNoProxy, setProxyNoProxy] = useState('');
  const [proxyErrors, setProxyErrors] = useState<{ host?: string; port?: string }>({});
  const [proxyFormError, setProxyFormError] = useState<string | null>(null);

  // 备份与恢复
  const [backupSettingsOnly, setBackupSettingsOnly] = useState(false);
  const [backupMode, setBackupMode] = useState<'replace' | 'merge'>('replace');
  const [backupImportSettingsOnly, setBackupImportSettingsOnly] = useState(false);
  const [backupFile, setBackupFile] = useState<File | null>(null);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupFeedback, setBackupFeedback] = useState<SaveFeedback | null>(null);
  const [backupExportPassword, setBackupExportPassword] = useState('');
  const [backupExportPasswordVisible, setBackupExportPasswordVisible] = useState(false);
  const [backupExportPasswordError, setBackupExportPasswordError] = useState<string | null>(null);
  const [backupImportPassword, setBackupImportPassword] = useState('');
  const [backupImportPasswordVisible, setBackupImportPasswordVisible] = useState(false);
  const [backupImportPasswordError, setBackupImportPasswordError] = useState<string | null>(null);
  const backupFileRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef(0);

  const applyDrafts = useCallback((next: CurrentConfig) => {
    const mcpList = Array.isArray(next.mcpServers) ? next.mcpServers : [];
    const hookList = Array.isArray(next.hooks) ? next.hooks : [];
    setMcpDrafts(mcpList.map(mcpEntryToDraft));
    setHookDrafts(hookList.map(hookEntryToDraft));
    const sandbox = next.sandbox ?? { enabled: false, autoAllow: true, networkEnabled: false };
    setSandboxDraft({
      enabled: sandbox.enabled === true,
      autoAllow: sandbox.autoAllow !== false,
      networkEnabled: sandbox.networkEnabled === true,
    });
    setSandboxRuntime({
      driver: typeof sandbox.driver === 'string' ? sandbox.driver : null,
      autoAllowEnforced: sandbox.autoAllowEnforced === true,
      filesystemRestricted: sandbox.filesystemRestricted === true,
      networkRestricted: sandbox.networkRestricted === true,
    });
    setPermissionMode(
      typeof next.permissionMode === 'string' && next.permissionMode.trim()
        ? next.permissionMode.trim()
        : 'default',
    );
    setWorkspaceMiB(bytesToMiBText(next.attachments?.maxWorkspaceBytes, DEFAULT_WORKSPACE_MIB));
    setSessionMiB(bytesToMiBText(next.attachments?.maxSessionBytes, DEFAULT_SESSION_MIB));
    const proxy = next.proxyConfigured;
    if (proxy) {
      setProxyEnabled(proxy.enabled === true || (proxy.enabled === null && !!proxy.host));
      setProxyHost(proxy.host ?? '');
      setProxyPort(proxy.port === null || proxy.port === undefined ? '' : String(proxy.port));
      setProxyNoProxy(proxy.noProxy ?? '');
    } else {
      setProxyEnabled(false);
      setProxyHost('');
      setProxyPort('');
      setProxyNoProxy('');
    }
    setAgentsConfigured(next.configured ?? null);
    setServerErrors(normalizeMcpErrors(next.mcpErrors));
  }, []);

  const loadConfig = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial'): Promise<boolean> => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      if (mode === 'initial') {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const next = await getCurrentConfig();
        if (requestId !== requestIdRef.current) return false;
        setConfig(next);
        applyDrafts(next);
        setLoading(false);
        setLoadError(null);
        return true;
      } catch (error) {
        if (requestId !== requestIdRef.current) return false;
        setLoading(false);
        setLoadError(errorMessage(error, '加载配置失败，请检查后端服务是否已启动'));
        return false;
      }
    },
    [applyDrafts],
  );

  // 切换分区时重新拉取配置并重置本分区的临时状态。
  useEffect(() => {
    setConfig(null);
    setFeedback(null);
    setLoadError(null);
    setAgentError(null);
    setPendingAgent(null);
    setMcpRowErrors({});
    setMcpFormError(null);
    setHookRowErrors({});
    setHookFormError(null);
    setAttachErrors({});
    setAttachFormError(null);
    setProxyErrors({});
    setProxyFormError(null);
    setBackupFeedback(null);
    setBackupFile(null);
    setBackupExportPassword('');
    setBackupExportPasswordVisible(false);
    setBackupExportPasswordError(null);
    setBackupImportPassword('');
    setBackupImportPasswordVisible(false);
    setBackupImportPasswordError(null);
    if (backupFileRef.current) backupFileRef.current.value = '';
    setServerErrors([]);
    void loadConfig('initial');
    return () => {
      requestIdRef.current += 1;
    };
  }, [section, loadConfig]);

  const handleRetry = () => {
    setFeedback(null);
    void loadConfig(config ? 'refresh' : 'initial');
  };

  /**
   * 统一保存流程：写配置（bridge.saveAdvancedConfig）→ 重新拉取 getCurrentConfig →
   * 显示成功 / 失败 / 已保存但 MCP 连接失败（优先展示 mcpErrors 细节）。
   */
  const performSave = useCallback(
    async (patch: AdvancedConfigPatch): Promise<boolean> => {
      setFeedback(null);
      if (!bridge || typeof bridge.saveAdvancedConfig !== 'function') {
        setFeedback({ kind: 'error', text: '仅桌面版可保存高级设置' });
        return false;
      }
      const save = bridge.saveAdvancedConfig;
      setSaving(true);
      try {
        let result: ReloadConfigResult;
        try {
          result = await save(patch);
        } catch (error) {
          setFeedback({ kind: 'error', text: errorMessage(error, '保存失败，请稍后重试') });
          return false;
        }
        const resultErrors = normalizeMcpErrors(result?.mcpErrors);
        if (!result || result.ok === false) {
          setServerErrors(resultErrors);
          const base = result?.error?.trim() || '保存失败，请检查后端服务是否正常';
          const text = resultErrors.length > 0 ? `${base}（${formatErrorPairs(resultErrors)}）` : base;
          setFeedback({ kind: 'error', text });
          return false;
        }

        setServerErrors(resultErrors);
        const refreshed = await loadConfig('refresh');
        // getCurrentConfig 可能不包含刚返回的 mcpErrors，重新拉取后仍保留保存结果里的错误明细。
        if (resultErrors.length > 0) setServerErrors(resultErrors);

        if (!refreshed) {
          setFeedback({
            kind: 'warning',
            text: '配置已保存，但重新加载最新配置失败，请点击“重试”刷新。',
          });
          return false;
        }
        if (resultErrors.length > 0) {
          setFeedback({
            kind: 'warning',
            text: `配置已保存，但以下 MCP 服务连接失败：${formatErrorPairs(resultErrors)}`,
          });
          return false;
        }
        setFeedback({ kind: 'success', text: '保存成功，配置已重新加载' });
        return true;
      } finally {
        setSaving(false);
      }
    },
    [bridge, loadConfig],
  );

  // ---------- 智能体开关 ----------

  const handleAgentToggle = async (field: keyof AgentSettingsPatch, next: boolean) => {
    setAgentError(null);
    if (pendingAgent) return;
    if (!onSetAgentSettings) {
      setAgentError('当前环境不支持切换智能体开关，请稍后重试。');
      return;
    }
    setPendingAgent(field);
    const patch: AgentSettingsPatch =
      field === 'subagentsEnabled'
        ? { subagentsEnabled: next }
        : field === 'coordinatorMode'
          ? { coordinatorMode: next }
          : field === 'forkEnabled'
            ? { forkEnabled: next }
            : { maxSubagentDepth: next ? 1 : 0 };
    try {
      await onSetAgentSettings(patch);
    } catch (error) {
      setAgentError(errorMessage(error, '切换智能体开关失败，请稍后重试'));
    } finally {
      setPendingAgent(null);
    }
  };

  const handleDepthChange = async (next: number) => {
    setAgentError(null);
    if (pendingAgent) return;
    if (!onSetAgentSettings) {
      setAgentError('当前环境不支持修改子智能体递归深度，请稍后重试。');
      return;
    }
    const clamped = Math.max(0, Math.min(5, Math.trunc(next)));
    if (clamped === maxSubagentDepth) return;
    setPendingAgent('maxSubagentDepth');
    try {
      await onSetAgentSettings({ maxSubagentDepth: clamped });
    } catch (error) {
      setAgentError(errorMessage(error, '修改子智能体递归深度失败，请稍后重试'));
    } finally {
      setPendingAgent(null);
    }
  };

  // ---------- MCP 操作 ----------

  const updateMcpField = (index: number, field: keyof McpDraft, value: string) => {
    setMcpDrafts((previous) => previous.map((draft, i) => (i === index ? { ...draft, [field]: value } : draft)));
    setMcpRowErrors((previous) => {
      if (!(index in previous)) return previous;
      const next = { ...previous };
      delete next[index];
      return next;
    });
    setMcpFormError(null);
    setFeedback(null);
  };

  const addMcp = () => {
    setMcpDrafts((previous) => [...previous, createMcpDraft()]);
    setMcpRowErrors({});
    setMcpFormError(null);
    setFeedback(null);
  };

  const removeMcp = (index: number) => {
    setMcpDrafts((previous) => previous.filter((_, i) => i !== index));
    setMcpRowErrors({});
    setMcpFormError(null);
    setFeedback(null);
  };

  const handleSaveMcp = async () => {
    const { servers, errors } = buildMcpServers(mcpDrafts);
    const hasErrors = Object.keys(errors).length > 0;
    setMcpRowErrors(errors);
    if (hasErrors) {
      setMcpFormError('请先修正标红的 MCP 服务配置，再保存。');
      setFeedback(null);
      return;
    }
    setMcpFormError(null);
    await performSave({ mcpServers: servers });
  };

  // ---------- Hooks 操作 ----------

  const updateHook = (index: number, patch: Partial<HookDraft>) => {
    setHookDrafts((previous) => previous.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)));
    setHookRowErrors((previous) => {
      if (!(index in previous)) return previous;
      const next = { ...previous };
      delete next[index];
      return next;
    });
    setHookFormError(null);
    setFeedback(null);
  };

  const addHook = () => {
    setHookDrafts((previous) => [...previous, createHookDraft()]);
    setHookRowErrors({});
    setHookFormError(null);
    setFeedback(null);
  };

  const removeHook = (index: number) => {
    setHookDrafts((previous) => previous.filter((_, i) => i !== index));
    setHookRowErrors({});
    setHookFormError(null);
    setFeedback(null);
  };

  const handleSaveHooks = async () => {
    const { hooks, errors } = buildHooks(hookDrafts);
    const hasErrors = Object.keys(errors).length > 0;
    setHookRowErrors(errors);
    if (hasErrors) {
      setHookFormError('请先修正标红的 Hook 配置，再保存。');
      setFeedback(null);
      return;
    }
    setHookFormError(null);
    await performSave({ hooks });
  };

  // ---------- 沙箱与审批操作 ----------

  const updateSandbox = (patch: Partial<SandboxSettings>) => {
    setSandboxDraft((previous) => ({ ...previous, ...patch }));
    setFeedback(null);
  };

  const handleSaveSandbox = async () => {
    const patch: AdvancedConfigPatch = {
      sandbox: {
        enabled: sandboxDraft.enabled,
        autoAllow: sandboxDraft.autoAllow,
        networkEnabled: sandboxDraft.networkEnabled,
      },
    };
    if (isPermissionModeValue(permissionMode)) patch.permissionMode = permissionMode;
    await performSave(patch);
  };

  // ---------- 附件配额操作 ----------

  const updateWorkspaceMiB = (value: string) => {
    setWorkspaceMiB(value);
    setAttachErrors((previous) => (previous.workspace ? { ...previous, workspace: undefined } : previous));
    setAttachFormError(null);
    setFeedback(null);
  };

  const updateSessionMiB = (value: string) => {
    setSessionMiB(value);
    setAttachErrors((previous) => (previous.session ? { ...previous, session: undefined } : previous));
    setAttachFormError(null);
    setFeedback(null);
  };

  const handleSaveAttachments = async () => {
    const workspace = parseMiBToBytes(workspaceMiB);
    const session = parseMiBToBytes(sessionMiB);
    const errors: AttachErrors = {};
    if (workspace.error) errors.workspace = workspace.error;
    if (session.error) errors.session = session.error;
    setAttachErrors(errors);
    if (workspace.error || session.error || workspace.bytes === undefined || session.bytes === undefined) {
      setAttachFormError('请先修正附件配额后再保存（必须是大于 0 的数值）。');
      setFeedback(null);
      return;
    }
    setAttachFormError(null);
    const attachments: AttachmentQuota = {
      maxWorkspaceBytes: workspace.bytes,
      maxSessionBytes: session.bytes,
    };
    await performSave({ attachments });
  };

  // ---------- 网络代理 ----------

  const setErrorsCleared = () => {
    setProxyErrors({});
    setProxyFormError(null);
    setFeedback(null);
  };

  const updateProxyHost = (value: string) => {
    setProxyHost(value);
    setProxyErrors((previous) => (previous.host ? { ...previous, host: undefined } : previous));
    setProxyFormError(null);
    setFeedback(null);
  };

  const updateProxyPort = (value: string) => {
    setProxyPort(value);
    setProxyErrors((previous) => (previous.port ? { ...previous, port: undefined } : previous));
    setProxyFormError(null);
    setFeedback(null);
  };

  const handleSaveProxy = async () => {
    const errors: { host?: string; port?: string } = {};
    const host = proxyHost.trim();
    const portText = proxyPort.trim();
    const port = portText ? Number(portText) : undefined;
    if (proxyEnabled) {
      if (host && /\s/.test(host)) errors.host = '代理主机不能包含空白字符';
      if (!host) errors.host = '启用代理时必须填写代理主机';
      if (!portText) errors.port = '启用代理时必须填写端口';
      if (portText && (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535)) {
        errors.port = '端口必须是 1–65535 的整数';
      }
    }
    setProxyErrors(errors);
    if (errors.host || errors.port) {
      setProxyFormError('请先修正网络代理配置后再保存。');
      setFeedback(null);
      return;
    }
    setProxyFormError(null);
    const proxy: ProxySettings = { enabled: proxyEnabled, noProxy: proxyNoProxy.trim() };
    if (proxyEnabled) {
      if (host) proxy.host = host;
      if (portText && port !== undefined) proxy.port = port;
    }
    await performSave({ proxy });
  };

  // ---------- 备份与恢复 ----------

  const handleExportBackup = async () => {
    if (backupBusy) return;
    setBackupFeedback(null);
    setBackupExportPasswordError(null);
    const password = backupExportPassword;
    const passwordError = backupPasswordError(password, '导出');
    if (passwordError) {
      setBackupExportPasswordError(passwordError);
      return;
    }
    setBackupBusy('export');
    try {
      // 未设置密码时不传第二个参数，保持与旧调用/断言兼容；有密码时由 api 层附加 X-Backup-Password。
      const { blob, filename } = password
        ? await exportBackup(backupSettingsOnly, password)
        : await exportBackup(backupSettingsOnly);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10000);
      const sizeText = `${(blob.size / (1024 * 1024)).toFixed(2)} MiB`;
      const encryptionText = password
        ? '已使用密码加密（导入时需要提供同一密码）。'
        : '未加密（普通 zip）；如包含 config.yaml，其中可能有明文 API Key，建议设置密码加密或改用 api_key_env。';
      setBackupFeedback({ kind: 'success', text: `备份已导出：${filename}（${sizeText}）。${encryptionText}` });
      // 导出成功后不在组件状态中保留密码。
      setBackupExportPassword('');
      setBackupExportPasswordVisible(false);
      setBackupExportPasswordError(null);
    } catch (error) {
      setBackupFeedback({ kind: 'error', text: errorMessage(error, '导出备份失败，请稍后重试') });
    } finally {
      setBackupBusy(null);
    }
  };

  const handleImportBackup = async () => {
    if (backupBusy) return;
    setBackupFeedback(null);
    setBackupImportPasswordError(null);
    if (!backupFile) {
      setBackupFeedback({ kind: 'error', text: '请先选择要导入的备份 zip 文件。' });
      return;
    }
    const password = backupImportPassword;
    const passwordError = backupPasswordError(password, '导入');
    if (passwordError) {
      setBackupImportPasswordError(passwordError);
      return;
    }
    setBackupBusy('import');
    try {
      const options = { mode: backupMode, settingsOnly: backupImportSettingsOnly };
      // 未填写密码时不带 password 字段，保持与旧调用/断言兼容；填写后由 api 层附加 X-Backup-Password。
      const result: BackupImportResult = password
        ? await importBackup(backupFile, { ...options, password })
        : await importBackup(backupFile, options);
      const parts = [`导入完成：${result.imported} 个文件`];
      if (result.skipped > 0) parts.push(`${result.skipped} 个文件因已存在被跳过`);
      if (result.replaced) parts.push('已替换工作区数据');
      if (result.settingsImported) parts.push('设置已恢复并重载');
      if (result.snapshot) parts.push('已自动保存当前数据快照');
      setBackupFeedback({ kind: 'success', text: `${parts.join('，')}。` });
      // 导入成功后不在组件状态中保留密码。
      setBackupImportPassword('');
      setBackupImportPasswordVisible(false);
      setBackupImportPasswordError(null);
    } catch (error) {
      setBackupFeedback({ kind: 'error', text: errorMessage(error, '导入备份失败，请检查文件是否为有效的备份 zip') });
    } finally {
      setBackupBusy(null);
    }
  };

  // ---------- 渲染辅助 ----------

  const switchRow = (
    id: string,
    label: string,
    description: ReactNode,
    checked: boolean,
    onToggle: (next: boolean) => void,
    disabled = false,
  ) => {
    const labelId = `mew-adv-label-${id}`;
    return (
      <div className="mew-settings-row mew-adv-row">
        <div className="mew-settings-row-text">
          <div className="mew-settings-row-title" id={labelId}>
            {label}
          </div>
          <div className="mew-settings-row-desc">{description}</div>
        </div>
        <div className="mew-adv-switch-wrap">
          <span className={`mew-adv-state-chip${checked ? ' is-on' : ''}`}>{checked ? '已开启' : '已关闭'}</span>
          <button
            type="button"
            role="switch"
            data-testid={`settings-${id}`}
            aria-checked={checked}
            aria-labelledby={labelId}
            className={`mew-settings-switch mew-adv-switch${checked ? ' is-on' : ''}`}
            disabled={disabled}
            onClick={() => onToggle(!checked)}
          >
            <span className="mew-settings-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  };

  const renderSaveBar = (
    testId: string,
    label: string,
    onSave: () => void,
    hint?: string,
  ) => (
    <div className="mew-adv-actions">
      {hint && <span className="mew-adv-actions-hint">{hint}</span>}
      <button
        type="button"
        className="mew-btn mew-btn-primary mew-adv-save"
        data-testid={testId}
        onClick={onSave}
        disabled={!canSave || saving}
      >
        {saving ? '保存中…' : label}
      </button>
    </div>
  );

  const renderAgents = () => {
    const pending = pendingAgent !== null;
    const subagentsOn = subagentsEnabled;
    const coordinatorOn = subagentsEnabled && coordinatorMode;
    const forkOn = subagentsEnabled && !coordinatorMode && forkEnabled;
    const depth = Math.max(0, Math.min(5, Math.trunc(maxSubagentDepth)));
    // 联动规则下启用值可能低于持久化值（子智能体/协调者关闭时 fork 不生效），
    // 这种“按规则推导出的差异”不算配置漂移，只有按同一套规则归一化后仍不同才提示。
    const expectedCoordinator = agentsConfigured?.subagentsEnabled === true && agentsConfigured.coordinatorMode === true;
    const expectedFork =
      agentsConfigured?.subagentsEnabled === true &&
      agentsConfigured.coordinatorMode !== true &&
      agentsConfigured.forkEnabled === true;
    const configuredDepth = Math.max(
      0,
      Math.min(5, Math.trunc(agentsConfigured?.maxSubagentDepth ?? 1)),
    );
    const configuredMismatch =
      agentsConfigured != null &&
      (agentsConfigured.subagentsEnabled !== subagentsEnabled ||
        expectedCoordinator !== coordinatorMode ||
        expectedFork !== forkEnabled ||
        configuredDepth !== depth);
    const onOff = (value: boolean) => (value ? '开' : '关');

    return (
      <div className="mew-adv-section" data-testid="settings-agents">
        <div className="mew-settings-card mew-adv-card">
          {switchRow(
            'subagents-switch',
            '子智能体',
            '允许主智能体把任务分派给子智能体执行。关闭后，协调者模式与会话分叉会同步关闭并停用。',
            subagentsOn,
            (next) => void handleAgentToggle('subagentsEnabled', next),
            pending,
          )}
          <div className="mew-adv-divider" aria-hidden="true" />
          {switchRow(
            'coordinator-switch',
            '协调者模式',
            '启用多智能体协调：主智能体作为协调者调度各子智能体协作。开启协调者模式时，会话分叉需关闭。',
            coordinatorOn,
            (next) => void handleAgentToggle('coordinatorMode', next),
            !subagentsEnabled || pending,
          )}
          {!subagentsEnabled && (
            <div className="mew-adv-inline-hint" data-testid="settings-coordinator-hint">
              子智能体已关闭，协调者模式暂不可用；请先开启子智能体。
            </div>
          )}
          <div className="mew-adv-divider" aria-hidden="true" />
          {switchRow(
            'fork-switch',
            '会话分叉',
            '允许从当前会话分叉出新的会话分支继续探索。仅在子智能体开启且协调者模式关闭时可用。',
            forkOn,
            (next) => void handleAgentToggle('forkEnabled', next),
            !subagentsEnabled || coordinatorMode || pending,
          )}
          {subagentsEnabled && coordinatorMode && (
            <div className="mew-adv-inline-hint" data-testid="settings-fork-hint">
              协调者模式已开启，会话分叉暂不可用；关闭协调者模式后可重新开启。
            </div>
          )}
          <div className="mew-adv-divider" aria-hidden="true" />
          <div className="mew-adv-field mew-adv-agent-depth">
            <label className="mew-adv-label" htmlFor="mew-adv-subagent-depth">
              子智能体递归深度
            </label>
            <select
              id="mew-adv-subagent-depth"
              className="mew-adv-select"
              data-testid="subagent-depth-select"
              value={depth}
              disabled={pending}
              onChange={(event) => void handleDepthChange(Number(event.target.value))}
            >
              <option value={0}>0 层 — 禁止子智能体派生</option>
              <option value={1}>1 层 — 默认（子智能体不可再派生）</option>
              {[2, 3, 4, 5].map((level) => (
                <option key={level} value={level}>
                  {level} 层 — 最多 {level} 级嵌套
                </option>
              ))}
            </select>
            <div className="mew-adv-inline-hint" data-testid="subagent-depth-hint">
              主智能体处于第 0 层，它派生的子智能体为第 1 层；达到上限后，该层智能体不再拥有 Agent 工具。
              默认 1 层即单层子智能体，调大后子智能体可继续派生，结束仍会逐层汇报回主智能体。
            </div>
          </div>
        </div>

        {agentError && (
          <div className="mew-adv-banner is-error" role="alert" data-testid="settings-agents-error">
            <AlertCircle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">{agentError}</span>
          </div>
        )}

        {configuredMismatch && agentsConfigured && (
          <div
            className="mew-adv-banner is-warning"
            role="status"
            data-testid="settings-agents-configured-mismatch"
          >
            <Info size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">
              已持久化的配置（子智能体：{onOff(agentsConfigured.subagentsEnabled)} · 协调者：
              {onOff(agentsConfigured.coordinatorMode)} · 会话分叉：{onOff(agentsConfigured.forkEnabled)} · 递归深度：
              {configuredDepth} 层）与当前生效值不同，以后端重新加载或应用重启后的生效值为准。
            </span>
          </div>
        )}

        <div className="mew-adv-note">
          <Info size={15} aria-hidden="true" />
          <div>
            开关与递归深度由后端实时生效并持久化，无需点击保存。关闭子智能体时，协调者模式与会话分叉会同步关闭；开启协调者模式时，
            会话分叉需保持关闭。递归深度范围 0–5，默认 1 层；仅在子智能体开启时生效，可在启动前预先配置。
          </div>
        </div>
      </div>
    );
  };

  const renderMcp = () => (
    <div className="mew-adv-section" data-testid="settings-mcp">
      <div className="mew-adv-toolbar">
        <div className="mew-adv-toolbar-note">
          {mcpDrafts.length > 0
            ? `已配置 ${mcpDrafts.length} 个 MCP 服务；保存后立即重载并尝试连接。`
            : '尚未添加 MCP 服务；保存空列表会清空已配置的 MCP 服务。'}
        </div>
        <button type="button" className="mew-btn mew-adv-add" data-testid="settings-mcp-add" onClick={addMcp}>
          <Plus size={14} aria-hidden="true" /> 添加服务
        </button>
      </div>

      {mcpFormError && (
        <div className="mew-adv-banner is-error" role="alert" data-testid="settings-mcp-validation">
          <AlertCircle size={16} aria-hidden="true" />
          <span className="mew-adv-banner-text">{mcpFormError}</span>
        </div>
      )}

      {serverErrors.length > 0 && (
        <div className="mew-adv-banner is-warning" role="alert" data-testid="settings-mcp-errors">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="mew-adv-banner-text">
            <div className="mew-adv-banner-title">MCP 服务连接失败（配置已保存）</div>
            <ul className="mew-adv-error-list">
              {serverErrors.map((item) => (
                <li key={item.name} data-testid={`settings-mcp-server-error-${item.name}`}>
                  <code>{item.name}</code>：{item.message}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {mcpDrafts.length === 0 ? (
        <div className="mew-adv-empty" data-testid="settings-mcp-empty">
          还没有配置 MCP 服务。点击“添加服务”新建一项。
        </div>
      ) : (
        <div className="mew-adv-list" data-testid="settings-mcp-list">
          {mcpDrafts.map((draft, index) => {
            const rowError = mcpRowErrors[index];
            return (
              <div
                key={index}
                className={`mew-settings-card mew-adv-item${rowError ? ' has-error' : ''}`}
                data-testid={`settings-mcp-item-${index}`}
              >
                <div className="mew-adv-item-head">
                  <div className="mew-adv-item-title">
                    <span className="mew-adv-item-index">#{index + 1}</span>
                    <span className="mew-adv-item-name">{draft.name.trim() || '未命名服务'}</span>
                  </div>
                  <button
                    type="button"
                    className="mew-btn mew-adv-remove"
                    data-testid={`settings-mcp-remove-${index}`}
                    onClick={() => removeMcp(index)}
                  >
                    <Trash2 size={13} aria-hidden="true" /> 移除
                  </button>
                </div>

                {rowError && (
                  <div className="mew-adv-item-error" role="alert" data-testid={`settings-mcp-error-${index}`}>
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>{rowError}</span>
                  </div>
                )}

                <div className="mew-adv-grid">
                  <label className="mew-adv-field">
                    <span className="mew-adv-label">
                      名称 <span className="mew-adv-req" aria-hidden="true">*</span>
                    </span>
                    <input
                      type="text"
                      className="mew-adv-input"
                      data-testid={`settings-mcp-name-${index}`}
                      value={draft.name}
                      onChange={(event) => updateMcpField(index, 'name', event.target.value)}
                      placeholder="例如 filesystem"
                      aria-invalid={rowError ? true : undefined}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                  <label className="mew-adv-field">
                    <span className="mew-adv-label">命令</span>
                    <input
                      type="text"
                      className="mew-adv-input"
                      data-testid={`settings-mcp-command-${index}`}
                      value={draft.command}
                      onChange={(event) => updateMcpField(index, 'command', event.target.value)}
                      placeholder="例如 npx"
                      aria-invalid={rowError ? true : undefined}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                  <label className="mew-adv-field mew-adv-span-2">
                    <span className="mew-adv-label">参数</span>
                    <input
                      type="text"
                      className="mew-adv-input"
                      data-testid={`settings-mcp-args-${index}`}
                      value={draft.args}
                      onChange={(event) => updateMcpField(index, 'args', event.target.value)}
                      placeholder="以空格分隔，例如 -y @modelcontextprotocol/server-filesystem ./data"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                  <label className="mew-adv-field mew-adv-span-2">
                    <span className="mew-adv-label">URL</span>
                    <input
                      type="text"
                      className="mew-adv-input"
                      data-testid={`settings-mcp-url-${index}`}
                      value={draft.url}
                      onChange={(event) => updateMcpField(index, 'url', event.target.value)}
                      placeholder="远程 / SSE 服务地址，例如 https://example.com/mcp"
                      aria-invalid={rowError ? true : undefined}
                      spellCheck={false}
                      autoComplete="off"
                    />
                    <span className="mew-adv-hint">命令与 URL 至少填写一项；两者都填时优先使用命令。</span>
                  </label>
                  <label className="mew-adv-field">
                    <span className="mew-adv-label">Headers</span>
                    <textarea
                      className="mew-adv-textarea"
                      rows={3}
                      data-testid={`settings-mcp-headers-${index}`}
                      value={draft.headers}
                      onChange={(event) => updateMcpField(index, 'headers', event.target.value)}
                      placeholder={'Authorization: Bearer <token>\nX-Api-Key: ...'}
                      aria-invalid={rowError ? true : undefined}
                      spellCheck={false}
                    />
                    <span className="mew-adv-hint">每行一条，格式 Key: Value 或 Key=Value。</span>
                  </label>
                  <label className="mew-adv-field">
                    <span className="mew-adv-label">环境变量</span>
                    <textarea
                      className="mew-adv-textarea"
                      rows={3}
                      data-testid={`settings-mcp-env-${index}`}
                      value={draft.env}
                      onChange={(event) => updateMcpField(index, 'env', event.target.value)}
                      placeholder={'NODE_ENV=production\nAPI_KEY=...'}
                      aria-invalid={rowError ? true : undefined}
                      spellCheck={false}
                    />
                    <span className="mew-adv-hint">每行一条，格式 KEY=VALUE；值可包含 = 或 :。</span>
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="mew-adv-note">
        <Info size={15} aria-hidden="true" />
        <div>
          名称不可重复；命令与 URL 至少填写一项。保存后会立即重载配置并尝试连接所有 MCP 服务，连接失败的服务会在上方列出，
          不影响其余配置的保存。
        </div>
      </div>

      {renderSaveBar('settings-mcp-save', '保存 MCP 配置', () => void handleSaveMcp())}
    </div>
  );

  const renderHooks = () => (
    <div className="mew-adv-section" data-testid="settings-hooks">
      <div className="mew-adv-toolbar">
        <div className="mew-adv-toolbar-note">
          {hookDrafts.length > 0
            ? `已配置 ${hookDrafts.length} 个 Hook；保存后立即重载并生效。`
            : '尚未配置 Hook；保存空列表会清空已配置的 Hook。'}
        </div>
        <button type="button" className="mew-btn mew-adv-add" data-testid="settings-hook-add" onClick={addHook}>
          <Plus size={14} aria-hidden="true" /> 添加 Hook
        </button>
      </div>

      {hookFormError && (
        <div className="mew-adv-banner is-error" role="alert" data-testid="settings-hook-validation">
          <AlertCircle size={16} aria-hidden="true" />
          <span className="mew-adv-banner-text">{hookFormError}</span>
        </div>
      )}

      {hookDrafts.length === 0 ? (
        <div className="mew-adv-empty" data-testid="settings-hooks-empty">
          还没有配置 Hook。点击“添加 Hook”新建一条，在会话与工具调用生命周期中执行命令或 HTTP 请求。
        </div>
      ) : (
        <div className="mew-adv-list" data-testid="settings-hook-list">
          {hookDrafts.map((draft, index) => {
            const rowError = hookRowErrors[index];
            const isHttp = draft.type === 'http';
            return (
              <div
                key={index}
                className={`mew-settings-card mew-adv-item${rowError ? ' has-error' : ''}`}
                data-testid={`settings-hook-item-${index}`}
              >
                <div className="mew-adv-item-head">
                  <div className="mew-adv-item-title">
                    <span className="mew-adv-item-index">#{index + 1}</span>
                    <span className="mew-adv-item-name">
                      {hookEventLabel(draft.event)} · {hookTypeLabel(draft.type)}
                    </span>
                    {draft.reject && <span className="mew-adv-badge is-danger">拒绝</span>}
                    {draft.async && <span className="mew-adv-badge">异步</span>}
                    {draft.once && <span className="mew-adv-badge">仅一次</span>}
                  </div>
                  <button
                    type="button"
                    className="mew-btn mew-adv-remove"
                    data-testid={`settings-hook-remove-${index}`}
                    onClick={() => removeHook(index)}
                  >
                    <Trash2 size={13} aria-hidden="true" /> 移除
                  </button>
                </div>

                {rowError && (
                  <div className="mew-adv-item-error" role="alert" data-testid={`settings-hook-error-${index}`}>
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>{rowError}</span>
                  </div>
                )}

                <div className="mew-adv-grid">
                  <label className="mew-adv-field">
                    <span className="mew-adv-label">
                      事件 <span className="mew-adv-req" aria-hidden="true">*</span>
                    </span>
                    <select
                      className="mew-adv-select"
                      data-testid={`settings-hook-event-${index}`}
                      value={draft.event}
                      onChange={(event) => updateHook(index, { event: event.target.value })}
                      aria-invalid={rowError ? true : undefined}
                    >
                      {hookEventOptionsFor(draft.event).map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="mew-adv-field">
                    <span className="mew-adv-label">
                      类型 <span className="mew-adv-req" aria-hidden="true">*</span>
                    </span>
                    <select
                      className="mew-adv-select"
                      data-testid={`settings-hook-type-${index}`}
                      value={draft.type}
                      onChange={(event) => updateHook(index, { type: event.target.value })}
                      aria-invalid={rowError ? true : undefined}
                    >
                      {hookTypeOptionsFor(draft.type).map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="mew-adv-field mew-adv-span-2">
                    <span className="mew-adv-label">触发条件</span>
                    <input
                      type="text"
                      className="mew-adv-input"
                      data-testid={`settings-hook-condition-${index}`}
                      value={draft.condition}
                      onChange={(event) => updateHook(index, { condition: event.target.value })}
                      placeholder='可选，例如 tool == "Bash" 或 file_path =* "src/**"'
                      spellCheck={false}
                      autoComplete="off"
                    />
                    <span className="mew-adv-hint">
                      支持 ==、!=、=~（正则）、=*（glob）与 && / || / !；变量：tool、event、file_path、message。
                    </span>
                  </label>

                  {isHttp ? (
                    <>
                      <label className="mew-adv-field">
                        <span className="mew-adv-label">
                          URL <span className="mew-adv-req" aria-hidden="true">*</span>
                        </span>
                        <input
                          type="text"
                          className="mew-adv-input"
                          data-testid={`settings-hook-url-${index}`}
                          value={draft.url}
                          onChange={(event) => updateHook(index, { url: event.target.value })}
                          placeholder="https://example.com/hook"
                          aria-invalid={rowError ? true : undefined}
                          spellCheck={false}
                          autoComplete="off"
                        />
                      </label>
                      <label className="mew-adv-field">
                        <span className="mew-adv-label">请求方法</span>
                        <select
                          className="mew-adv-select"
                          data-testid={`settings-hook-method-${index}`}
                          value={draft.method}
                          onChange={(event) => updateHook(index, { method: event.target.value })}
                        >
                          {hookMethodOptionsFor(draft.method).map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="mew-adv-field mew-adv-span-2">
                        <span className="mew-adv-label">Headers</span>
                        <textarea
                          className="mew-adv-textarea"
                          rows={3}
                          data-testid={`settings-hook-headers-${index}`}
                          value={draft.headers}
                          onChange={(event) => updateHook(index, { headers: event.target.value })}
                          placeholder={'Content-Type: application/json\nAuthorization: Bearer <token>'}
                          spellCheck={false}
                        />
                        <span className="mew-adv-hint">每行一条，格式 Key: Value 或 Key=Value。</span>
                      </label>
                      <label className="mew-adv-field mew-adv-span-2">
                        <span className="mew-adv-label">请求体</span>
                        <textarea
                          className="mew-adv-textarea"
                          rows={3}
                          data-testid={`settings-hook-body-${index}`}
                          value={draft.body}
                          onChange={(event) => updateHook(index, { body: event.target.value })}
                          placeholder='{"event": "pre_tool_use", "tool": "{{tool}}"}'
                          spellCheck={false}
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <label className="mew-adv-field mew-adv-span-2">
                        <span className="mew-adv-label">
                          命令
                          {draft.type === 'command' && (
                            <span className="mew-adv-req" aria-hidden="true">
                              {' '}
                              *
                            </span>
                          )}
                        </span>
                        <input
                          type="text"
                          className="mew-adv-input"
                          data-testid={`settings-hook-command-${index}`}
                          value={draft.command}
                          onChange={(event) => updateHook(index, { command: event.target.value })}
                          placeholder={
                            draft.type === 'command'
                              ? '例如 echo "tool called: $MEWCODE_TOOL"'
                              : 'type=agent 时可作为回退命令'
                          }
                          aria-invalid={rowError ? true : undefined}
                          spellCheck={false}
                          autoComplete="off"
                        />
                      </label>
                      <label className="mew-adv-field mew-adv-span-2">
                        <span className="mew-adv-label">消息 / 提示词</span>
                        <textarea
                          className="mew-adv-textarea"
                          rows={2}
                          data-testid={`settings-hook-message-${index}`}
                          value={draft.message}
                          onChange={(event) => updateHook(index, { message: event.target.value })}
                          placeholder="type=prompt / agent 时使用；command 类型可留空"
                          spellCheck={false}
                        />
                      </label>
                    </>
                  )}

                  <label className="mew-adv-field">
                    <span className="mew-adv-label">超时（秒）</span>
                    <input
                      type="number"
                      min={0}
                      step={1}
                      className="mew-adv-input mew-adv-input-num"
                      data-testid={`settings-hook-timeout-${index}`}
                      value={draft.timeout}
                      onChange={(event) => updateHook(index, { timeout: event.target.value })}
                      placeholder="留空使用默认值；0 表示不限制"
                      aria-invalid={rowError ? true : undefined}
                    />
                    <span className="mew-adv-hint">非负整数；0 或留空表示使用默认超时。</span>
                  </label>

                  <div className="mew-adv-checks">
                    <label className="mew-adv-check">
                      <input
                        type="checkbox"
                        data-testid={`settings-hook-reject-${index}`}
                        checked={draft.reject}
                        onChange={(event) => updateHook(index, { reject: event.target.checked })}
                      />
                      <span>拒绝执行（reject）</span>
                    </label>
                    <span className="mew-adv-check-hint">reject 仅在“工具调用前（pre_tool_use）”事件生效。</span>
                    <label className="mew-adv-check">
                      <input
                        type="checkbox"
                        data-testid={`settings-hook-once-${index}`}
                        checked={draft.once}
                        onChange={(event) => updateHook(index, { once: event.target.checked })}
                      />
                      <span>仅触发一次（once）</span>
                    </label>
                    <label className="mew-adv-check">
                      <input
                        type="checkbox"
                        data-testid={`settings-hook-async-${index}`}
                        checked={draft.async}
                        onChange={(event) => updateHook(index, { async: event.target.checked })}
                      />
                      <span>异步执行（async）</span>
                    </label>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="mew-adv-note">
        <Info size={15} aria-hidden="true" />
        <div>
          Hook 会按事件依次触发：command 类型执行命令（需填写命令），http 类型发送 HTTP 请求（需填写合法的 http(s) URL）。
          保存后立即重载并生效；“拒绝执行”仅对“工具调用前”事件有意义。
        </div>
      </div>

      {renderSaveBar('settings-hook-save', '保存 Hooks', () => void handleSaveHooks())}
    </div>
  );

  // 注意：不能用 /win/i —— "darwin" 同样包含 "win"，这里只匹配以 win 开头的平台名（win32 / windows）。
  const isWindowsPlatform = typeof platform === 'string' && /^win/i.test(platform);
  const sandboxDriver = sandboxRuntime.driver;
  const sandboxCapabilityNote =
    sandboxDriver === 'job-object'
      ? '当前 Windows 沙箱由 Job Object 提供：限制进程数、作业内存与 CPU 时间，并在主进程退出/取消时清理子进程；不提供文件系统写入隔离与网络隔离，因此“沙箱内自动放行”不会生效（autoAllowEnforced=false），命令仍按审批流程执行。'
      : sandboxDriver === 'seatbelt' || sandboxDriver === 'bwrap'
        ? `当前沙箱驱动：${sandboxDriver === 'seatbelt' ? 'seatbelt（sandbox-exec）' : 'bwrap'}，提供文件系统与网络隔离${sandboxRuntime.autoAllowEnforced ? '；“沙箱内自动放行”已生效。' : '。'}`
        : isWindowsPlatform
          ? sandboxDraft.enabled
            ? '未检测到可用的 Job Object 沙箱驱动（旧后端可能尚未支持），开启沙箱后命令仍按审批流程执行。'
            : '当前未开启沙箱；开启后将由 Job Object 提供资源与生命周期隔离（不提供文件系统写入隔离与网络隔离，“沙箱内自动放行”不会生效），命令仍按审批流程执行。'
          : sandboxDraft.enabled
            ? '未检测到可用的沙箱驱动（旧后端可能尚未支持），开启沙箱后命令仍按审批流程执行。'
            : '沙箱依赖系统能力：macOS 使用 sandbox-exec，Linux 使用 bwrap；开启后提供文件系统与网络隔离，其他平台暂无系统级沙箱实现。';
  const sandboxPlatformNote = isWindowsPlatform
    ? `当前平台为 Windows：${sandboxCapabilityNote}`
    : sandboxCapabilityNote;
  const showAutoAllowWarning =
    sandboxDraft.enabled && sandboxDraft.autoAllow && sandboxRuntime.driver !== null && !sandboxRuntime.autoAllowEnforced;

  const renderSandbox = () => (
    <div className="mew-adv-section" data-testid="settings-sandbox">
      <div className="mew-settings-card mew-adv-card">
        {switchRow(
          'sandbox-enabled',
          '启用执行沙箱',
          '在受限环境中运行命令；关闭时命令按审批模式直接执行。',
          sandboxDraft.enabled,
          (next) => updateSandbox({ enabled: next }),
        )}
        <div className="mew-adv-divider" aria-hidden="true" />
        {switchRow(
          'sandbox-autoallow',
          '沙箱内自动放行',
          '沙箱已启用且可用时，自动允许在沙箱内执行的命令，不再逐条弹出审批（仅在启用沙箱时生效）。',
          sandboxDraft.autoAllow,
          (next) => updateSandbox({ autoAllow: next }),
        )}
        <div className="mew-adv-divider" aria-hidden="true" />
        {switchRow(
          'sandbox-network',
          '允许沙箱访问网络',
          '允许沙箱内的命令访问网络；关闭时沙箱内网络访问会被拦截（仅在启用沙箱时生效）。',
          sandboxDraft.networkEnabled,
          (next) => updateSandbox({ networkEnabled: next }),
        )}
        <div className="mew-adv-inline-hint mew-adv-platform-note" data-testid="settings-sandbox-platform-note">
          {sandboxPlatformNote}
        </div>
        {showAutoAllowWarning && (
          <div
            className="mew-adv-inline-hint mew-adv-platform-note"
            data-testid="settings-sandbox-autoallow-note"
            role="status"
          >
            当前沙箱驱动不支持文件系统隔离，“沙箱内自动放行”不会生效；命令仍会按审批流程执行。
          </div>
        )}
      </div>

      <div className="mew-settings-card mew-adv-card">
        <div className="mew-adv-card-head">
          <div className="mew-adv-card-title">默认审批模式</div>
          <div className="mew-adv-card-desc">
            选择新会话默认使用的审批模式；保存后写入配置并立即热重载。当前会话也可通过输入框底部的模式选择器临时切换。
          </div>
        </div>
        <label className="mew-adv-field">
          <span className="mew-adv-label">默认审批模式</span>
          <select
            className="mew-adv-select"
            data-testid="settings-permission-mode"
            value={permissionMode}
            onChange={(event) => {
              setPermissionMode(event.target.value);
              setFeedback(null);
            }}
          >
            {permissionModeOptionsFor(permissionMode).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {permissionMode === 'bypassPermissions' && (
          <div className="mew-adv-banner is-error" role="alert" data-testid="settings-permission-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">
              危险：跳过权限检查后，写文件、执行命令等操作不再弹出审批。请仅在可信环境中使用。
            </span>
          </div>
        )}
        <div className="mew-adv-note">
          <Info size={15} aria-hidden="true" />
          <div>
            默认审批模式保存后立即生效；保存沙箱与审批设置时会一并提交当前选择的审批模式。
          </div>
        </div>
      </div>

      {renderSaveBar('settings-sandbox-save', '保存沙箱与审批设置', () => void handleSaveSandbox())}
    </div>
  );

  const renderAttachments = () => {
    const quota = config?.attachments;
    return (
      <div className="mew-adv-section" data-testid="settings-attachments">
        <div className="mew-settings-card mew-adv-card">
          <label className="mew-adv-field">
            <span className="mew-adv-label">
              工作区附件配额（MiB） <span className="mew-adv-req" aria-hidden="true">*</span>
            </span>
            <input
              type="number"
              min={0}
              step="any"
              inputMode="decimal"
              className="mew-adv-input mew-adv-input-num"
              data-testid="settings-attach-workspace"
              value={workspaceMiB}
              onChange={(event) => updateWorkspaceMiB(event.target.value)}
              aria-invalid={attachErrors.workspace ? true : undefined}
            />
            {attachErrors.workspace && (
              <span
                className="mew-adv-inline-error"
                role="alert"
                data-testid="settings-attach-workspace-error"
              >
                {attachErrors.workspace}
              </span>
            )}
            <span className="mew-adv-hint">
              工作区所有数据文件中的附件总量上限，默认 500 MiB。
            </span>
          </label>

          <label className="mew-adv-field">
            <span className="mew-adv-label">
              单会话附件配额（MiB） <span className="mew-adv-req" aria-hidden="true">*</span>
            </span>
            <input
              type="number"
              min={0}
              step="any"
              inputMode="decimal"
              className="mew-adv-input mew-adv-input-num"
              data-testid="settings-attach-session"
              value={sessionMiB}
              onChange={(event) => updateSessionMiB(event.target.value)}
              aria-invalid={attachErrors.session ? true : undefined}
            />
            {attachErrors.session && (
              <span className="mew-adv-inline-error" role="alert" data-testid="settings-attach-session-error">
                {attachErrors.session}
              </span>
            )}
            <span className="mew-adv-hint">单个会话已引用附件的总量上限，默认 200 MiB。</span>
          </label>

          <div className="mew-adv-note">
            <Info size={15} aria-hidden="true" />
            <div>
              配额按字节保存：1 MiB = 1,048,576 字节，须为大于 0 的数值。超出配额后，上传附件或发送带附件的消息会被拒绝（413），
              不会落盘、不写会话日志，也不会触发回合。保存后立即生效。
            </div>
          </div>
        </div>

        {quota && (
          <div className="mew-adv-current" data-testid="settings-attachments-current">
            当前生效：工作区{' '}
            <code>{formatQuota(quota.maxWorkspaceBytes, DEFAULT_WORKSPACE_MIB)}</code> · 单会话{' '}
            <code>{formatQuota(quota.maxSessionBytes, DEFAULT_SESSION_MIB)}</code>
          </div>
        )}

        {attachFormError && (
          <div
            className="mew-adv-banner is-error"
            role="alert"
            data-testid="settings-attachments-validation"
          >
            <AlertCircle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">{attachFormError}</span>
          </div>
        )}

        {renderSaveBar(
          'settings-attachments-save',
          '保存附件配额',
          () => void handleSaveAttachments(),
          '保存后立即生效，无需重启',
        )}
      </div>
    );
  };

  const renderProxy = () => {
    const runtime = config?.proxy;
    const raw = config?.proxyConfigured;
    return (
      <div className="mew-adv-section" data-testid="settings-proxy">
        <div className="mew-settings-card mew-adv-card">
          {switchRow(
            'proxy-enabled',
            '启用 HTTP 代理',
            '为模型请求、Hook / Skill 下载与 MCP HTTP 请求配置应用级 HTTP 代理。关闭时若设置了环境变量（MEWCODE_PROXY / HTTPS_PROXY / HTTP_PROXY）仍会回退使用环境代理。',
            proxyEnabled,
            (next) => {
              setProxyEnabled(next);
              setProxyFormError(null);
              setErrorsCleared();
            },
          )}

          <label className="mew-adv-field">
            <span className="mew-adv-label">
              代理主机 <span className="mew-adv-req" aria-hidden="true">*</span>
            </span>
            <input
              type="text"
              className="mew-adv-input"
              data-testid="settings-proxy-host"
              placeholder="127.0.0.1"
              value={proxyHost}
              onChange={(event) => updateProxyHost(event.target.value)}
              aria-invalid={proxyErrors.host ? true : undefined}
            />
            {proxyErrors.host && (
              <span className="mew-adv-inline-error" role="alert" data-testid="settings-proxy-host-error">
                {proxyErrors.host}
              </span>
            )}
            <span className="mew-adv-hint">仅支持 HTTP 代理（HTTPS 目标通过 CONNECT 隧道）；不支持代理认证。</span>
          </label>

          <label className="mew-adv-field">
            <span className="mew-adv-label">
              端口 <span className="mew-adv-req" aria-hidden="true">*</span>
            </span>
            <input
              type="number"
              min={1}
              max={65535}
              step={1}
              inputMode="numeric"
              className="mew-adv-input mew-adv-input-num"
              data-testid="settings-proxy-port"
              placeholder="7890"
              value={proxyPort}
              onChange={(event) => updateProxyPort(event.target.value)}
              aria-invalid={proxyErrors.port ? true : undefined}
            />
            {proxyErrors.port && (
              <span className="mew-adv-inline-error" role="alert" data-testid="settings-proxy-port-error">
                {proxyErrors.port}
              </span>
            )}
            <span className="mew-adv-hint">范围 1–65535。</span>
          </label>

          <label className="mew-adv-field">
            <span className="mew-adv-label">不走代理的主机（NO_PROXY）</span>
            <input
              type="text"
              className="mew-adv-input"
              data-testid="settings-proxy-noproxy"
              placeholder="example.com, .corp.local"
              value={proxyNoProxy}
              onChange={(event) => {
                setProxyNoProxy(event.target.value);
                setProxyFormError(null);
                setFeedback(null);
              }}
            />
            <span className="mew-adv-hint">
              逗号分隔的域名或后缀，{`example.com`} 会同时匹配其子域；localhost、127.0.0.1、::1 始终绕过。
            </span>
          </label>

          <div className="mew-adv-note">
            <Info size={15} aria-hidden="true" />
            <div>
              保存后主进程写入 config.yaml 并触发后端热重载，无需重启。环境变量回退顺序：MEWCODE_PROXY →
              HTTPS_PROXY → HTTP_PROXY → ALL_PROXY；若 config.yaml 显式写了 enabled: false，则强制关闭且不再回退环境变量。
            </div>
          </div>
        </div>

        {runtime && (
          <div className="mew-adv-current" data-testid="settings-proxy-current">
            当前生效：
            <code>{runtime.enabled ? `${runtime.host}:${runtime.port}` : '未启用'}</code>
            {runtime.enabled && (
              <>
                {' '}· 来源 <code>{runtime.source}</code>
                {runtime.noProxy && (
                  <>
                    {' '}· 绕过 <code>{runtime.noProxy}</code>
                  </>
                )}
              </>
            )}
          </div>
        )}
        {raw && (
          <div className="mew-adv-current" data-testid="settings-proxy-configured">
            配置文件：{raw.configured ? '已配置 proxy 段' : '未配置 proxy 段（使用环境变量/直连）'}
            {raw.configured && (
              <>
                {' '}· enabled <code>{raw.enabled === null ? '未写（按 host 判定）' : String(raw.enabled)}</code>
                {raw.host && (
                  <>
                    {' '}· host <code>{raw.host}</code>
                  </>
                )}
                {raw.port !== null && (
                  <>
                    {' '}· port <code>{raw.port}</code>
                  </>
                )}
              </>
            )}
          </div>
        )}

        {proxyFormError && (
          <div
            className="mew-adv-banner is-error"
            role="alert"
            data-testid="settings-proxy-validation"
          >
            <AlertCircle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">{proxyFormError}</span>
          </div>
        )}

        {renderSaveBar(
          'settings-proxy-save',
          '保存网络代理设置',
          () => void handleSaveProxy(),
          '保存后立即重载生效，无需重启',
        )}
      </div>
    );
  };

  const renderBackup = () => (
    <div className="mew-adv-section" data-testid="settings-backup">
      <div className="mew-settings-card mew-adv-card">
        <div className="mew-adv-subtitle">导出备份</div>
        <div className="mew-adv-note">
          <Info size={15} aria-hidden="true" />
          <div>
            完整备份包含设置（config.yaml）与工作区数据（.mewcode 下的会话、技能、命令、智能体、记忆，以及工作区附件存储）；不包含其它目录与凭据缓存。
            “仅设置”备份只包含 config.yaml。
          </div>
        </div>
        {!backupSettingsOnly && (
          <div className="mew-adv-banner is-warning" role="alert" data-testid="backup-plaintext-warning">
            <AlertTriangle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">
              备份包含 config.yaml，其中可能含明文 API Key；建议设置密码加密或改用 api_key_env。
            </span>
          </div>
        )}
        <label className="mew-adv-check">
          <input
            type="checkbox"
            data-testid="settings-backup-settings-only"
            checked={backupSettingsOnly}
            onChange={(event) => {
              setBackupSettingsOnly(event.target.checked);
              setBackupExportPasswordError(null);
              setBackupFeedback(null);
            }}
          />
          <span>仅导出设置（不含会话与工作区数据）</span>
        </label>
        <div className="mew-adv-field">
          <label className="mew-adv-label" htmlFor="backup-export-password">
            导出密码（可选）
          </label>
          <div className="mew-secret-input">
            <input
              id="backup-export-password"
              type={backupExportPasswordVisible ? 'text' : 'password'}
              className="mew-input"
              data-testid="backup-export-password"
              value={backupExportPassword}
              placeholder="至少 8 位；留空则不加密"
              autoComplete="new-password"
              spellCheck={false}
              disabled={backupBusy !== null}
              aria-invalid={backupExportPasswordError ? true : undefined}
              aria-describedby="backup-export-password-hint"
              onChange={(event) => {
                setBackupExportPassword(event.target.value);
                setBackupExportPasswordError(null);
                setBackupFeedback(null);
              }}
            />
            <button
              type="button"
              className="mew-secret-toggle"
              data-testid="backup-export-password-toggle"
              aria-label={backupExportPasswordVisible ? '隐藏导出密码' : '显示导出密码'}
              aria-pressed={backupExportPasswordVisible}
              title={backupExportPasswordVisible ? '隐藏导出密码' : '显示导出密码'}
              disabled={backupBusy !== null}
              onClick={() => setBackupExportPasswordVisible((visible) => !visible)}
            >
              {backupExportPasswordVisible ? (
                <EyeOff size={15} aria-hidden="true" />
              ) : (
                <Eye size={15} aria-hidden="true" />
              )}
            </button>
          </div>
          <span className="mew-adv-hint" id="backup-export-password-hint">
            可选，至少 8 位；留空则导出不加密的普通 zip。设置密码后导出为加密备份容器（.mewbackup），导入时需要提供同一密码。
          </span>
          {backupExportPasswordError && (
            <span className="mew-adv-inline-error" role="alert" data-testid="backup-export-password-error">
              {backupExportPasswordError}
            </span>
          )}
        </div>
        <div className="mew-adv-actions">
          <button
            type="button"
            className="mew-btn mew-btn-primary mew-adv-save"
            data-testid="settings-backup-export"
            disabled={backupBusy !== null}
            onClick={() => void handleExportBackup()}
          >
            <Download size={14} aria-hidden="true" /> {backupBusy === 'export' ? '导出中…' : '导出备份'}
          </button>
        </div>
      </div>

      <div className="mew-settings-card mew-adv-card">
        <div className="mew-adv-subtitle">导入备份</div>
        <div className="mew-adv-note">
          <Info size={15} aria-hidden="true" />
          <div>
            导入前请先选择备份文件（普通 zip 或加密的 .mewbackup，后端会自动识别格式）。替换模式会先清空工作区数据再写入备份；合并模式只补充不存在的文件，不覆盖已有文件。
            导入加密备份时需填写导出时设置的密码；备份只允许写入白名单目录，包含越界路径或未知条目的压缩包会被整体拒绝。导入后请刷新页面以加载新的会话与配置。
          </div>
        </div>
        <label className="mew-adv-field">
          <span className="mew-adv-label">备份文件（.zip / .mewbackup）</span>
          <input
            ref={backupFileRef}
            type="file"
            accept=".zip,.mewbackup,application/zip,application/octet-stream"
            className="mew-adv-file"
            data-testid="settings-backup-file"
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              setBackupFile(file);
              setBackupImportPasswordError(null);
              setBackupFeedback(null);
              if (file) {
                const looksSettingsOnly = /-settings(?:\.zip|-.*\.mewbackup)$/i.test(file.name);
                setBackupImportSettingsOnly(looksSettingsOnly);
              }
            }}
          />
          {backupFile && (
            <span className="mew-adv-hint">
              已选择：{backupFile.name}（{(backupFile.size / (1024 * 1024)).toFixed(2)} MiB）
            </span>
          )}
          {backupFile && /\.mewbackup$/i.test(backupFile.name) && (
            <span className="mew-adv-hint" data-testid="backup-encrypted-hint">
              检测到加密备份文件：请在下方“导入密码”中填写导出时设置的密码（至少 8 位）；留空或密码错误会被后端拒绝。
            </span>
          )}
        </label>
        <label className="mew-adv-field">
          <span className="mew-adv-label">导入模式</span>
          <select
            className="mew-adv-input"
            data-testid="settings-backup-mode"
            value={backupMode}
            onChange={(event) => {
              setBackupMode(event.target.value === 'merge' ? 'merge' : 'replace');
              setBackupFeedback(null);
            }}
          >
            <option value="replace">替换（清空工作区数据后写入备份）</option>
            <option value="merge">合并（只补缺失文件，不覆盖已有文件）</option>
          </select>
        </label>
        <label className="mew-adv-check">
          <input
            type="checkbox"
            data-testid="settings-backup-import-settings-only"
            checked={backupImportSettingsOnly}
            onChange={(event) => {
              setBackupImportSettingsOnly(event.target.checked);
              setBackupFeedback(null);
            }}
          />
          <span>这是仅设置备份（只恢复 config.yaml，忽略工作区条目）</span>
        </label>
        <div className="mew-adv-field">
          <label className="mew-adv-label" htmlFor="backup-import-password">
            导入密码（可选，导入加密备份用）
          </label>
          <div className="mew-secret-input">
            <input
              id="backup-import-password"
              type={backupImportPasswordVisible ? 'text' : 'password'}
              className="mew-input"
              data-testid="backup-import-password"
              value={backupImportPassword}
              placeholder="加密备份必填；普通 zip 留空"
              autoComplete="off"
              spellCheck={false}
              disabled={backupBusy !== null}
              aria-invalid={backupImportPasswordError ? true : undefined}
              aria-describedby="backup-import-password-hint"
              onChange={(event) => {
                setBackupImportPassword(event.target.value);
                setBackupImportPasswordError(null);
                setBackupFeedback(null);
              }}
            />
            <button
              type="button"
              className="mew-secret-toggle"
              data-testid="backup-import-password-toggle"
              aria-label={backupImportPasswordVisible ? '隐藏导入密码' : '显示导入密码'}
              aria-pressed={backupImportPasswordVisible}
              title={backupImportPasswordVisible ? '隐藏导入密码' : '显示导入密码'}
              disabled={backupBusy !== null}
              onClick={() => setBackupImportPasswordVisible((visible) => !visible)}
            >
              {backupImportPasswordVisible ? (
                <EyeOff size={15} aria-hidden="true" />
              ) : (
                <Eye size={15} aria-hidden="true" />
              )}
            </button>
          </div>
          <span className="mew-adv-hint" id="backup-import-password-hint">
            导入加密备份（.mewbackup）时填写导出时设置的密码（至少 8 位）；普通 zip 留空即可，后端会自动识别加密/普通格式。
          </span>
          {backupImportPasswordError && (
            <span className="mew-adv-inline-error" role="alert" data-testid="backup-import-password-error">
              {backupImportPasswordError}
            </span>
          )}
        </div>
        <div className="mew-adv-actions">
          <button
            type="button"
            className="mew-btn mew-btn-primary mew-adv-save"
            data-testid="settings-backup-import"
            disabled={backupBusy !== null}
            onClick={() => void handleImportBackup()}
          >
            <Upload size={14} aria-hidden="true" /> {backupBusy === 'import' ? '导入中…' : '导入备份'}
          </button>
          <button
            type="button"
            className="mew-btn"
            data-testid="settings-backup-reload"
            onClick={() => window.location.reload()}
          >
            <RefreshCw size={14} aria-hidden="true" /> 刷新页面
          </button>
        </div>
      </div>

      {backupFeedback && (
        <div
          className={`mew-adv-banner ${
            backupFeedback.kind === 'success'
              ? 'is-success'
              : backupFeedback.kind === 'warning'
                ? 'is-warning'
                : 'is-error'
          }`}
          role={backupFeedback.kind === 'error' ? 'alert' : 'status'}
          data-testid="settings-backup-feedback"
          data-kind={backupFeedback.kind}
        >
          {backupFeedback.kind === 'success' ? (
            <CheckCircle2 size={16} aria-hidden="true" />
          ) : backupFeedback.kind === 'warning' ? (
            <AlertTriangle size={16} aria-hidden="true" />
          ) : (
            <AlertCircle size={16} aria-hidden="true" />
          )}
          <span className="mew-adv-banner-text">{backupFeedback.text}</span>
        </div>
      )}
    </div>
  );

  const renderLoading = () => (
    <div className="mew-adv-state" data-testid="settings-advanced-loading" role="status">
      <Loader2 size={18} className="mew-adv-spin" aria-hidden="true" />
      <span>正在加载当前配置…</span>
    </div>
  );

  const renderFatalError = () => (
    <div
      className="mew-adv-state mew-adv-state-error"
      data-testid="settings-advanced-load-error"
      role="alert"
    >
      <AlertCircle size={22} aria-hidden="true" />
      <div className="mew-adv-state-title">配置加载失败</div>
      <p className="mew-adv-state-desc">{loadError}</p>
      <button
        type="button"
        className="mew-btn mew-btn-primary mew-adv-retry"
        data-testid="settings-advanced-retry"
        onClick={handleRetry}
      >
        <RefreshCw size={14} aria-hidden="true" /> 重试
      </button>
    </div>
  );

  return (
    <section
      className="mew-settings-panel mew-adv-panel"
      data-testid={`settings-panel-${section}`}
      data-section={section}
      aria-busy={loading ? true : undefined}
    >
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">{meta.title}</h3>
        <p className="mew-settings-panel-desc">{meta.desc}</p>
      </header>

      {loading ? (
        renderLoading()
      ) : loadError && !config ? (
        renderFatalError()
      ) : config ? (
        <>
          {loadError && (
            <div className="mew-adv-banner is-error" role="alert" data-testid="settings-advanced-load-error">
              <AlertCircle size={16} aria-hidden="true" />
              <span className="mew-adv-banner-text">{loadError}</span>
              <button
                type="button"
                className="mew-btn mew-adv-retry"
                data-testid="settings-advanced-retry"
                onClick={handleRetry}
              >
                <RefreshCw size={13} aria-hidden="true" /> 重试
              </button>
            </div>
          )}

          {!canSave && section !== 'agents' && section !== 'backup' && (
            <div
              className="mew-adv-banner is-warning"
              role="status"
              data-testid="settings-advanced-desktop-only"
            >
              <Info size={16} aria-hidden="true" />
              <span className="mew-adv-banner-text">
                仅桌面版可保存高级设置；当前为浏览器环境，下方内容只能查看，无法保存。
              </span>
            </div>
          )}

          {feedback && section !== 'agents' && section !== 'backup' && (
            <div
              className={`mew-adv-banner ${
                feedback.kind === 'success' ? 'is-success' : feedback.kind === 'warning' ? 'is-warning' : 'is-error'
              }`}
              role={feedback.kind === 'error' ? 'alert' : 'status'}
              data-testid="settings-advanced-feedback"
              data-kind={feedback.kind}
            >
              {feedback.kind === 'success' ? (
                <CheckCircle2 size={16} aria-hidden="true" />
              ) : feedback.kind === 'warning' ? (
                <AlertTriangle size={16} aria-hidden="true" />
              ) : (
                <AlertCircle size={16} aria-hidden="true" />
              )}
              <span className="mew-adv-banner-text">{feedback.text}</span>
            </div>
          )}

          {section === 'agents' && renderAgents()}
          {section === 'mcp' && renderMcp()}
          {section === 'hooks' && renderHooks()}
          {section === 'sandbox' && renderSandbox()}
          {section === 'attachments' && renderAttachments()}
          {section === 'proxy' && renderProxy()}
          {section === 'backup' && renderBackup()}
        </>
      ) : null}
    </section>
  );
}
