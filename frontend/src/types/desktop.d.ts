import type {
  AgentSettingsConfigured,
  AttachmentQuota,
  HookEntry,
  McpServerEntry,
  ProxySettings,
  SandboxSettings,
} from '../lib/api';

/**
 * Electron 壳（desktop/src/preload.ts）通过 contextBridge 注入的桌面能力。
 * 纯浏览器里不存在；调用方必须判空后回退。
 */
export interface DesktopProvider {
  name: string;
  protocol: 'openai' | 'openai-compat' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  /** 可选的密钥环境变量名（如 DEEPSEEK_API_KEY）：apiKey 留空时后端读取该环境变量。 */
  apiKeyEnv?: string;
  /** 密钥已保存到系统钥匙串/后端加密文件（YAML 标记 api_key_stored）；此时 apiKey 为空。 */
  apiKeyStored?: boolean;
  model: string;
  /** 已勾选启用的模型列表（保存时只写这份；当前 model 需在其中）。 */
  models?: string[];
  /** 模型列表里展示的全部候选（含未勾选）；仅设置页使用，不参与实际请求。 */
  availableModels?: string[];
  thinking?: boolean;
  /** 推理等级（low/medium/high）；缺省=跟随模型/供应商默认。 */
  reasoningEffort?: 'low' | 'medium' | 'high';
  contextWindow?: number;
}

export interface DesktopConfigInfo {
  providers: DesktopProvider[];
  home: string;
  logsDir: string;
  /** 配置文件 ~/.mewcode/config.yaml 的绝对路径（桌面壳可选扩展）。 */
  configPath?: string;
  /** Electron userData 目录。 */
  userData?: string;
  /** 当前/最近工作区目录。 */
  workspace?: string;
  /** 桌面壳版本号。 */
  version?: string;
  /** 运行平台（win32/darwin/linux）。 */
  platform?: string;
  /** 当前后端地址（后端未就绪时为空）。 */
  backendUrl?: string;
}

export interface FetchModelsRequest {
  baseUrl: string;
  apiKey: string;
  protocol: DesktopProvider['protocol'];
}

export interface FetchModelsResult {
  ok: boolean;
  models?: string[];
  error?: string;
}

export interface SaveConfigResult {
  ok: boolean;
  error?: string;
  /** 热加载成功后当前生效的模型。 */
  model?: string;
  /** 极少数无法热加载的情况（如协议切换）由桌面壳触发重启。 */
  restartRequired?: boolean;
}

export type DesktopPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';

/** 自动更新状态机（桌面壳 `updater.ts` 输出的只读状态）。 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'
  | 'disabled';

export interface UpdateState {
  phase: UpdatePhase;
  currentVersion: string;
  /** 发现的新版本号（available/downloading/downloaded/error 时可能有）。 */
  version?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseDate?: string;
  /** 下载进度 0-100（downloading/downloaded 时）。 */
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  error?: string;
  checkedAt?: number;
  /** 最近一次检查是否由用户手动触发。 */
  manual?: boolean;
  /** 当前环境是否允许检查更新（打包版且有更新源）。 */
  canCheck?: boolean;
}

export interface SetPermissionModeResult {
  ok: boolean;
  permissionMode?: DesktopPermissionMode;
  error?: string;
}

/**
 * 手动重新读取 config.yaml 并让后端全量热重载的结果（模型服务/审批模式/子智能体/Hooks/MCP 等）。
 * 后端忙碌(409)、配置无效(400)、后端未运行分别带明确 error；不重启应用、不修改 config.json。
 */
export interface ReloadConfigResult {
  ok: boolean;
  error?: string;
  /** 极少数无法热重载的情况由桌面壳触发后端重启兜底。 */
  restartRequired?: boolean;
  model?: string;
  provider?: string;
  protocol?: string;
  permissionMode?: DesktopPermissionMode;
  /** 生效的智能体三开关（与后端 /config/reload、/config/current 对齐）。 */
  subagentsEnabled?: boolean;
  coordinatorMode?: boolean;
  forkEnabled?: boolean;
  /** 配置文件中持久化的原始三值（与生效值可能不同，例如关闭子智能体时协调者存储值被清除）。 */
  configured?: AgentSettingsConfigured;
  /** 热重载后的 MCP 连接错误（服务名 → 错误信息）。 */
  mcpErrors?: Record<string, string>;
  /** 保存高级配置后回读的全量配置（供面板刷新列表，无需再次请求）。 */
  mcpServers?: McpServerEntry[];
  hooks?: HookEntry[];
  sandbox?: SandboxSettings;
  attachments?: AttachmentQuota;
}

/** 桌面端保存高级配置（MCP / Hooks / 沙箱 / 审批模式 / 附件配额）的局部补丁。 */
export interface AdvancedConfigPatch {
  mcpServers?: McpServerEntry[];
  hooks?: HookEntry[];
  sandbox?: SandboxSettings;
  permissionMode?: DesktopPermissionMode;
  attachments?: AttachmentQuota;
  proxy?: ProxySettings;
}

export interface DesktopBridge {
  /** 打开应用内日志查看窗。 */
  viewLogs?: () => Promise<void>;
  /** 复制日志目录路径到剪贴板（不调用资源管理器；本机安全软件会拦 openPath）。 */
  copyLogsPath?: () => Promise<{ path: string }>;
  /** 打开独立模型配置窗（首启/兜底入口）；保存后主进程重启后端。 */
  openSetup?: () => Promise<void>;
  /** 读取用户级模型服务配置（含日志目录等）。 */
  getConfig?: () => Promise<DesktopConfigInfo>;
  /** 保存模型服务列表（第一个为当前使用），主进程写入 config.yaml 并重启后端。 */
  saveConfig?: (providers: DesktopProvider[]) => Promise<SaveConfigResult>;
  /**
   * 手动重新读取 config.yaml（模型服务、审批模式、子智能体、Hooks、MCP 等）并让后端全量热重载，
   * 不重启应用；旧版桌面壳可能没有此方法，调用方必须判空。
   */
  reloadConfig?: () => Promise<ReloadConfigResult>;
  /**
   * 切换当前模型（Composer 底部模型选择器）：主进程调用后端 `POST /model` 并持久化到 config.yaml，
   * 后端热加载后向 SSE 广播 `model` 事件；渲染层不再重复调后端接口。
   */
  setActiveModel?: (model: string) => Promise<{ ok: boolean; model?: string; error?: string }>;
  /**
   * 切换当前服务的推理等级（''=恢复默认）：主进程写 config.yaml 并热重载后端，
   * 后端广播 `model` 事件（带 reasoningEffort）；旧版桌面壳可能没有此方法，调用方必须判空。
   */
  setReasoningEffort?: (reasoningEffort: string) => Promise<{ ok: boolean; reasoningEffort?: string; error?: string }>;
  /**
   * 持久化审批模式到 config.yaml：运行时切换成功后由渲染层调用；重启应用后后端按配置恢复。
   * 旧版桌面壳可能没有此方法，调用方必须判空。
   */
  setPermissionMode?: (mode: DesktopPermissionMode) => Promise<SetPermissionModeResult>;
  /**
   * 持久化“子智能体”开关到 config.yaml（enable_subagents）；重启应用后后端按配置恢复。
   * 旧版桌面壳可能没有此方法，调用方必须判空。
   */
  setSubagentsEnabled?: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean; error?: string }>;
  /**
   * 持久化智能体三开关与递归深度（enable_subagents / enable_coordinator_mode / enable_fork / max_subagent_depth）
   * 到 config.yaml。仅在运行时切换成功且需要落盘时调用；旧版桌面壳可能没有此方法，调用方必须判空。
   */
  setAgentSettings?: (settings: {
    subagentsEnabled: boolean;
    coordinatorMode: boolean;
    forkEnabled: boolean;
    /** 子智能体递归深度上限 0..5；旧版桌面壳可能忽略。 */
    maxSubagentDepth?: number;
  }) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 保存高级配置（MCP 服务 / Hooks / 沙箱 / 审批模式 / 附件配额）到 config.yaml 并热重载。
   * 返回保存与重载结果（含 mcpErrors 细节与最新配置）；旧版桌面壳可能没有此方法。
   */
  saveAdvancedConfig?: (patch: AdvancedConfigPatch) => Promise<ReloadConfigResult>;
  /** 用给定 Base URL/Key/协议拉取远端模型列表（主进程发请求，避免 CORS）。 */
  fetchModels?: (req: FetchModelsRequest) => Promise<FetchModelsResult>;
  /** 菜单/托盘请求打开设置页的某个分组（主进程 → 渲染层事件）。 */
  onOpenSettingsSection?: (cb: (section: string) => void) => () => void;
  /** 选择/切换项目目录。 */
  selectProject?: () => Promise<void>;
  switchProject?: (dir: string) => Promise<void>;
  recentProjects?: () => Promise<string[]>;
  backendUrl?: () => Promise<string>;
  /** 导出文件走主进程保存框（绕开 Chromium 下载目录的 ACL 问题）。 */
  saveFile?: (filename: string, content: string) => Promise<{ saved: boolean; path?: string; error?: string }>;
  /** 打开某个会话的只读观察窗；后端未就绪时返回 null。 */
  openObserve?: (sessionId: string) => Promise<{ url: string } | null>;
  /** 同步顶栏明暗给桌面壳，更新右上角原生窗口按钮配色。 */
  setWindowTheme?: (dark: boolean) => Promise<void>;
  /** 读取当前自动更新状态；旧版桌面壳没有此方法。 */
  getUpdateState?: () => Promise<UpdateState>;
  /** 手动检查更新；返回检查开始/结束后的状态。 */
  checkForUpdate?: () => Promise<UpdateState>;
  /** 下载已发现的新版本；返回当前状态。 */
  downloadUpdate?: () => Promise<UpdateState>;
  /** 退出并安装已下载的更新；失败返回 false。 */
  installUpdate?: () => Promise<boolean>;
  /** 订阅自动更新状态变化；返回取消订阅函数。 */
  onUpdateState?: (cb: (state: UpdateState) => void) => () => void;
}

declare global {
  interface Window {
    mewcodeDesktop?: DesktopBridge;
  }
}

export {};
