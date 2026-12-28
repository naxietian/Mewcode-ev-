import { contextBridge, ipcRenderer } from 'electron';
import type {
  AdvancedConfigPatch,
  AgentSettingsPatch,
  DesktopConfigInfo,
  DesktopPermissionMode,
  ReloadConfigResult,
  SaveConfigResult,
  SetActiveModelResult,
  SetReasoningEffortResult,
  SetPermissionModeResult,
  UpdateState,
} from './ipc';

/** 渲染层唯一的桌面能力入口；页面本身仍是普通 web 页。 */
contextBridge.exposeInMainWorld('mewcodeDesktop', {
  selectProject: (): Promise<void> => ipcRenderer.invoke('project:select'),
  switchProject: (dir: string): Promise<void> => ipcRenderer.invoke('project:switch', dir),
  recentProjects: (): Promise<string[]> => ipcRenderer.invoke('project:recent'),
  /** 复制日志目录路径到剪贴板（不调用 Explorer）。 */
  copyLogsPath: (): Promise<{ path: string }> => ipcRenderer.invoke('logs:copy'),
  /** 打开主进程的日志查看窗。 */
  viewLogs: (): Promise<void> => ipcRenderer.invoke('logs:view'),
  /** 打开独立模型配置窗（兜底入口）；保存后主进程会自动重启后端。 */
  openSetup: (): Promise<void> => ipcRenderer.invoke('settings:open'),
  /** 读取用户级模型服务配置、日志目录与桌面环境信息。 */
  getConfig: (): Promise<DesktopConfigInfo> => ipcRenderer.invoke('config:get'),
  /** 保存模型服务列表（第一个为当前使用），主进程写 config.yaml 并热重载后端（不刷新页面）。 */
  saveConfig: (providers: unknown[]): Promise<SaveConfigResult> =>
    ipcRenderer.invoke('config:save', providers),
  /** 手动重新读取 config.yaml 并让后端全量热重载（模型/审批模式/子智能体/Hooks/MCP 等），不重启应用。 */
  reloadConfig: (): Promise<ReloadConfigResult> => ipcRenderer.invoke('config:reload'),
  /** 切换当前模型：主进程写 config.yaml 持久化并热重载后端；失败时配置可能已保存。 */
  setActiveModel: (model: string): Promise<SetActiveModelResult> => ipcRenderer.invoke('model:set', model),
  /** 切换当前服务的推理等级（空串=默认）：主进程写 config.yaml 并热重载后端。 */
  setReasoningEffort: (reasoningEffort: string): Promise<SetReasoningEffortResult> =>
    ipcRenderer.invoke('model:setReasoningEffort', reasoningEffort),
  /** 持久化审批模式到 config.yaml；重启应用后后端从配置恢复该模式。 */
  setPermissionMode: (mode: DesktopPermissionMode): Promise<SetPermissionModeResult> =>
    ipcRenderer.invoke('permission:set', mode),
  /** 持久化“子智能体”开关到 config.yaml；重启应用后后端从配置恢复该开关。 */
  setSubagentsEnabled: (enabled: boolean): Promise<{ ok: boolean; enabled?: boolean; error?: string }> =>
    ipcRenderer.invoke('subagents:set', enabled),
  /** 保存高级配置（MCP/Hooks/沙箱/审批/附件配额）到 config.yaml 并热重载后端（不重启应用）。 */
  saveAdvancedConfig: (patch: AdvancedConfigPatch): Promise<ReloadConfigResult> =>
    ipcRenderer.invoke('config:saveAdvanced', patch),
  /** 持久化智能体三开关（子智能体/协调者/fork）到 config.yaml；重启应用后后端从配置恢复。 */
  setAgentSettings: (settings: AgentSettingsPatch): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('agents:set', settings),
  /** 拉取远端模型列表（主进程发请求，避免渲染层 CORS）。 */
  fetchModels: (req: { baseUrl: string; apiKey: string; protocol: string }): Promise<{ ok: boolean; models?: string[]; error?: string }> =>
    ipcRenderer.invoke('models:fetch', req),
  /** 菜单/托盘请求打开设置分组；返回取消订阅函数。 */
  onOpenSettingsSection: (cb: (section: string) => void): (() => void) => {
    const listener = (_event: unknown, section: unknown): void => {
      cb(typeof section === 'string' ? section : 'model');
    };
    ipcRenderer.on('settings:open-section', listener as never);
    return () => ipcRenderer.removeListener('settings:open-section', listener as never);
  },
  backendUrl: (): Promise<string> => ipcRenderer.invoke('backend:url'),
  /** 主进程开一个只读观察窗；浏览器模式没有这个能力，前端回退 window.open。 */
  openObserve: (sessionId: string): Promise<{ url: string }> => ipcRenderer.invoke('observe:open', sessionId),
  /** 导出会话：主进程弹保存框并写盘；返回 {saved,path} 或 {saved:false,error}。 */
  saveFile: (filename: string, content: string): Promise<{ saved: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('export:save', filename, content),
  /** 把渲染层当前明暗同步给主进程，更新顶栏右上角窗口按钮配色。 */
  setWindowTheme: (dark: boolean): Promise<void> => ipcRenderer.invoke('window:theme', dark),
  /** 读取当前自动更新状态（设置 → 关于里展示）。 */
  getUpdateState: (): Promise<UpdateState> => ipcRenderer.invoke('updater:state'),
  /** 手动检查更新（设置 → 关于“检查更新”）。 */
  checkForUpdate: (): Promise<UpdateState> => ipcRenderer.invoke('updater:check'),
  /** 下载已发现的更新。 */
  downloadUpdate: (): Promise<UpdateState> => ipcRenderer.invoke('updater:download'),
  /** 退出并安装已下载的更新。 */
  installUpdate: (): Promise<boolean> => ipcRenderer.invoke('updater:install'),
  /** 主进程更新状态变化推送；返回取消订阅函数。 */
  onUpdateState: (cb: (state: UpdateState) => void): (() => void) => {
    const listener = (_event: unknown, state: unknown): void => {
      if (state && typeof state === 'object') cb(state as UpdateState);
    };
    ipcRenderer.on('updater:state', listener as never);
    return () => ipcRenderer.removeListener('updater:state', listener as never);
  },
});
