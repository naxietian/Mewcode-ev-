import { ipcMain } from 'electron';
import type { SetActiveModelResult, SetReasoningEffortResult } from './activeModel';
import type { FetchModelsRequest, FetchModelsResult } from './models';
import type {
  AdvancedConfigPatch,
  AgentSettings,
  AgentSettingsPatch,
  AttachmentQuotaSettings,
  HookEntry,
  McpServerEntry,
  ProviderEntry,
  SandboxSettings,
} from './setup';
import type { UpdateState } from './updater';

export type {
  AdvancedConfigPatch,
  AgentSettings,
  AgentSettingsPatch,
  AttachmentQuotaSettings,
  HookEntry,
  McpServerEntry,
  SandboxSettings,
  SetActiveModelResult,
  SetReasoningEffortResult,
  UpdateState,
};

/** `config:get` 返回的桌面环境与配置信息；字段名保持向后兼容（providers/home/logsDir）。 */
export interface DesktopConfigInfo {
  providers: ProviderEntry[];
  home: string;
  logsDir: string;
  /** 用户级 config.yaml 的完整路径（与 writeProviders 写入位置一致）。 */
  configPath: string;
  /** Electron userData 目录（config.json / logs / tmp 所在）。 */
  userData: string;
  /** 当前后端使用的工作区目录；尚未确定时为空串。 */
  workspace: string;
  version: string;
  platform: string;
  /** 当前运行后端的 URL；未就绪时为空串。 */
  backendUrl: string;
}

/** `config:save` 的返回：热重载成功返回 ok+model/provider；需要重启兜底时带 restartRequired。 */
export interface SaveConfigResult {
  ok: boolean;
  error?: string;
  restartRequired?: boolean;
  model?: string;
  provider?: string;
  protocol?: string;
}

export type DesktopPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';

/**
 * `config:reload` 的返回：手动重新读取 config.yaml 并通知后端全量热重载。
 * 200 成功返回实际生效的模型/服务/协议/审批模式/子智能体开关；后端忙碌(409)、配置无效(400)、
 * 后端未运行分别带明确 error（不重启、不修改 config.json）。
 */
export interface ReloadConfigResult {
  ok: boolean;
  error?: string;
  restartRequired?: boolean;
  model?: string;
  provider?: string;
  protocol?: string;
  permissionMode?: DesktopPermissionMode;
  subagentsEnabled?: boolean;
  /** 有效协调者模式（coordinator 原始 && subagents 原始）；全量热重载时由后端返回。 */
  coordinatorMode?: boolean;
  /** 有效 fork 开关（fork 原始 && subagents 原始 && !有效协调者）；全量热重载时由后端返回。 */
  forkEnabled?: boolean;
  /** 子智能体递归深度上限（0..5）；全量热重载时由后端返回，旧后端缺省 1。 */
  maxSubagentDepth?: number;
  /** 配置中保存的原始三值 + 递归深度（未做有效值归一化），用于设置页回显开关。 */
  configured?: AgentSettings;
  /** 已加载的 Hook 数量（/config/reload 返回数量；/config/current 才是对象数组）。 */
  hooks?: number;
  /** 已加载的 MCP 服务名称列表（/config/reload 返回名称数组）。 */
  mcpServers?: string[];
  /** 部分 MCP 服务连接失败时的明细（按服务名归并）；全部成功时省略。 */
  mcpErrors?: Record<string, string>;
  /** 沙箱有效配置（保存高级配置后由写入补丁回填）。 */
  sandbox?: SandboxSettings;
  /** 附件配额（字节，保存高级配置后由后端/补丁回填）。 */
  attachments?: AttachmentQuotaSettings;
}

/** `permission:set` 的返回：ok+实际写入的模式；写盘失败带 error（前端保留已生效的运行时模式）。 */
export interface SetPermissionModeResult {
  ok: boolean;
  permissionMode?: DesktopPermissionMode;
  error?: string;
}

/** `subagents:set` 的返回：ok+实际写入的开关；写盘失败带 error。 */
export type SetSubagentsEnabledResult =
  | { ok: true; enabled: boolean }
  | { ok: false; error: string };

export interface IpcDeps {
  selectProject: () => Promise<void>;
  switchProject: (dir: string) => Promise<void>;
  recentProjects: () => string[];
  /** 复制日志目录路径到剪贴板（不调用 Explorer；本机安全软件会拦 openPath）。 */
  copyLogsPath: () => { path: string };
  /** 打开日志查看窗（主进程读 logs/main.log 与 backend.log）。 */
  viewLogs: () => void;
  /** 打开模型配置（API Key / 模型服务）设置窗；保存后主进程重启后端。 */
  openSetup: () => void;
  /** 读取用户级模型服务配置、日志目录与桌面环境信息。 */
  getConfig: () => DesktopConfigInfo;
  /** 保存模型服务列表（第一个为当前使用）：写 config.yaml 后热重载后端，不刷新页面。 */
  saveConfig: (providers: ProviderEntry[]) => Promise<SaveConfigResult>;
  /** 手动重新读取 config.yaml 并通知后端全量热重载（模型/审批模式/子智能体/Hooks/MCP 等）。 */
  reloadConfig: () => Promise<ReloadConfigResult>;
  /** 切换当前模型：写 config.yaml 持久化并热重载后端；失败时配置可能已保存。 */
  setActiveModel: (model: string) => Promise<SetActiveModelResult>;
  /** 切换当前服务的推理等级：写 config.yaml 并热重载后端；空串表示恢复默认。 */
  setReasoningEffort: (reasoningEffort: string) => Promise<SetReasoningEffortResult>;
  /** 持久化审批模式到 config.yaml（运行时切换由渲染层先调后端 /permission/mode 成功后调用）。 */
  savePermissionMode: (mode: DesktopPermissionMode) => SetPermissionModeResult;
  /** 持久化“子智能体”开关（enable_subagents）到 config.yaml。 */
  saveSubagentsEnabled: (enabled: boolean) => SetSubagentsEnabledResult;
  /** 写高级配置（MCP/Hooks/沙箱/审批/附件配额）后热重载后端；失败时配置可能已保存。 */
  saveAdvancedConfig: (patch: AdvancedConfigPatch) => Promise<ReloadConfigResult>;
  /** 持久化智能体三开关（enable_subagents / enable_coordinator_mode / enable_fork）到 config.yaml。 */
  setAgentSettings: (settings: AgentSettingsPatch) => Promise<{ ok: boolean; error?: string }>;
  /** 用给定 Base URL/Key/协议拉取远端模型列表。 */
  fetchModels: (req: FetchModelsRequest) => Promise<FetchModelsResult>;
  getUrl: () => string;
  /** 打开只读观察窗：主进程建窗并返回窗口 URL（浏览器模式由前端自己 window.open）。 */
  openObserve: (sessionId: string) => { url: string } | null;
  /** 导出会话：主进程弹保存框并写盘（绕开浏览器下载目录的权限问题）。 */
  saveFile: (filename: string, content: string) => Promise<{ saved: boolean; path?: string; error?: string }>;
  /** 同步 WCO 窗口按钮颜色：渲染层明暗主题变化时调用。 */
  applyTitleBarTheme: (dark: boolean) => void;
  /** 读取当前自动更新状态。 */
  getUpdateState: () => UpdateState;
  /** 手动检查更新（渲染层“检查更新”按钮）；返回检查后的状态。 */
  checkForUpdates: (manual: boolean) => Promise<UpdateState>;
  /** 下载已发现的更新；返回开始/完成后的状态。 */
  downloadUpdate: () => Promise<UpdateState>;
  /** 退出并安装已下载的更新；只在已下载时生效。 */
  installUpdate: () => boolean;
}

/** 渲染进程全部能力都在白名单里；不暴露任意文件读写。 */
export function registerIpc(deps: IpcDeps): void {
  ipcMain.handle('project:select', () => deps.selectProject());
  ipcMain.handle('project:switch', (_e, dir: unknown) => {
    if (typeof dir !== 'string' || dir.length === 0) throw new Error('invalid project path');
    return deps.switchProject(dir);
  });
  ipcMain.handle('project:recent', () => deps.recentProjects());
  ipcMain.handle('logs:copy', () => deps.copyLogsPath());
  ipcMain.handle('logs:view', () => deps.viewLogs());
  ipcMain.handle('settings:open', () => deps.openSetup());
  ipcMain.handle('config:get', () => deps.getConfig());
  ipcMain.handle('config:save', (_e, providers: unknown) => {
    if (!Array.isArray(providers) || providers.length === 0) throw new Error('invalid providers');
    for (const p of providers) {
      if (!p || typeof p !== 'object') throw new Error('invalid provider');
    }
    return deps.saveConfig(providers as ProviderEntry[]);
  });
  ipcMain.handle('config:reload', () => deps.reloadConfig());
  ipcMain.handle('model:set', (_e, model: unknown) => {
    if (typeof model !== 'string') return { ok: false, error: '无效的模型' };
    return deps.setActiveModel(model);
  });
  ipcMain.handle('model:setReasoningEffort', (_e, reasoningEffort: unknown) => {
    if (typeof reasoningEffort !== 'string') return { ok: false, error: '无效的推理等级' };
    return deps.setReasoningEffort(reasoningEffort);
  });
  ipcMain.handle('permission:set', (_e, mode: unknown) => {
    if (
      mode !== 'default' &&
      mode !== 'acceptEdits' &&
      mode !== 'bypassPermissions'
    ) {
      return { ok: false, error: '不支持的审批模式' };
    }
    return deps.savePermissionMode(mode);
  });
  ipcMain.handle('subagents:set', (_e, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须是布尔值' };
    return deps.saveSubagentsEnabled(enabled);
  });
  ipcMain.handle('config:saveAdvanced', (_e, patch: unknown) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: '无效的高级配置' };
    }
    return deps.saveAdvancedConfig(patch as AdvancedConfigPatch);
  });
  ipcMain.handle('agents:set', (_e, settings: unknown) => {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return { ok: false, error: '无效的智能体设置' };
    }
    const s = settings as Record<string, unknown>;
    if (
      typeof s.subagentsEnabled !== 'boolean' ||
      typeof s.coordinatorMode !== 'boolean' ||
      typeof s.forkEnabled !== 'boolean'
    ) {
      return { ok: false, error: '智能体设置必须是布尔值' };
    }
    if (
      s.maxSubagentDepth !== undefined &&
      (typeof s.maxSubagentDepth !== 'number' ||
        !Number.isInteger(s.maxSubagentDepth) ||
        s.maxSubagentDepth < 0 ||
        s.maxSubagentDepth > 5)
    ) {
      return { ok: false, error: 'maxSubagentDepth 必须是 0 到 5 的整数' };
    }
    return deps.setAgentSettings({
      subagentsEnabled: s.subagentsEnabled,
      coordinatorMode: s.coordinatorMode,
      forkEnabled: s.forkEnabled,
      ...(s.maxSubagentDepth !== undefined ? { maxSubagentDepth: s.maxSubagentDepth } : {}),
    });
  });
  ipcMain.handle('models:fetch', (_e, req: unknown) => {
    if (!req || typeof req !== 'object') throw new Error('invalid model request');
    const r = req as Record<string, unknown>;
    if (typeof r.baseUrl !== 'string' || typeof r.apiKey !== 'string') throw new Error('invalid model request');
    const protocol =
      r.protocol === 'openai' || r.protocol === 'anthropic' || r.protocol === 'openai-compat'
        ? r.protocol
        : 'openai-compat';
    return deps.fetchModels({ baseUrl: r.baseUrl, apiKey: r.apiKey, protocol });
  });
  ipcMain.handle('backend:url', () => deps.getUrl());
  ipcMain.handle('observe:open', (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 64) {
      throw new Error('invalid session id');
    }
    const opened = deps.openObserve(sessionId);
    if (!opened) throw new Error('backend not ready');
    return opened;
  });
  ipcMain.handle('export:save', (_e, filename: unknown, content: unknown) => {
    if (typeof filename !== 'string' || filename.length === 0) throw new Error('invalid filename');
    if (typeof content !== 'string') throw new Error('invalid content');
    return deps.saveFile(filename, content);
  });
  ipcMain.handle('window:theme', (_e, dark: unknown) => {
    if (typeof dark !== 'boolean') throw new Error('invalid theme');
    deps.applyTitleBarTheme(dark);
  });
  ipcMain.handle('updater:state', () => deps.getUpdateState());
  ipcMain.handle('updater:check', () => deps.checkForUpdates(true));
  ipcMain.handle('updater:download', () => deps.downloadUpdate());
  ipcMain.handle('updater:install', () => deps.installUpdate());
}
