import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Archive,
  Bot,
  ChartColumn,
  Check,
  CircleAlert,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  Info,
  Keyboard,
  LoaderCircle,
  MoreHorizontal,
  Moon,
  Palette,
  Paperclip,
  Plug,
  Plus,
  Puzzle,
  RadioTower,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Star,
  Stethoscope,
  Sun,
  Trash2,
  Webhook,
  X,
  type LucideIcon,
} from 'lucide-react';
import type {
  DesktopBridge,
  DesktopConfigInfo,
  DesktopProvider,
  FetchModelsResult,
  UpdateState,
} from '../types/desktop';
import {
  deleteCredential,
  isValidCredentialProviderId,
  listCredentials,
  putCredential,
  type AgentSettingsPatch,
  type CredentialBackend,
} from '../lib/api';
import { AdvancedSettingsPanel } from './AdvancedSettings';
import { BotsSettings } from './BotsSettings';
import { LanguageSelect } from './LanguageSelect';
import { PerformancePanel } from './PerformancePanel';
import { PluginsSettings } from './PluginsSettings';
import { setPref, usePrefs, type FontScale } from '../lib/prefs';
import { FONT_SCALES } from '../lib/fontScale';
import { normalizeBaseUrl } from '../lib/providerPresets';
import { fmt } from './StatusBar';
import {
  ModelPicker,
  formatContextWindow,
  readFavoriteModels,
  uniqueModels,
  writeFavoriteModels,
} from './ModelPicker';
import PresetGallery, { type PresetSubmission } from './ModelPresetGallery';
import '../styles/model-presets.css';

/* -------------------------------------------------------------------------- */
/* 快捷键与导航                                                                 */
/* -------------------------------------------------------------------------- */

export interface ShortcutRow {
  keys: string[];
  label: string;
}

/** 应用快捷键总表：侧栏不再堆叠提示，统一收进设置。 */
export const SHORTCUTS: ShortcutRow[] = [
  { keys: ['Enter'], label: '发送消息；任务执行中发送会进入待发送队列' },
  { keys: ['Shift+Enter'], label: '输入框内换行' },
  { keys: ['/'], label: '打开指令候选；↑/↓ 选择，Enter 或 Tab 采用，Esc 关闭' },
  { keys: ['@'], label: '补全工作区文件路径' },
  { keys: ['Ctrl+K', '⌘K'], label: '打开命令面板（新建会话、搜索、设置、切换会话）' },
  { keys: ['Ctrl+O', '⌘O'], label: '选择工作区目录（桌面端）' },
  { keys: ['Ctrl+`'], label: '打开或收起终端' },
  { keys: ['Ctrl+,', '⌘,'], label: '打开设置' },
  { keys: ['Ctrl+Enter', '⌘+Enter'], label: '在审批拒绝意见框中提交' },
  { keys: ['Esc'], label: '关闭弹层或候选菜单' },
];

export type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'model-prefs'
  | 'model'
  | 'usage'
  | 'logs'
  | 'diagnostics'
  | 'performance'
  | 'shortcuts'
  | 'storage'
  | 'about'
  | 'agents'
  | 'mcp'
  | 'hooks'
  | 'sandbox'
  | 'attachments'
  | 'proxy'
  | 'backup'
  | 'plugins'
  | 'bots';

/**
 * 「高级」分组下的分区：除 plugins / bots 由独立面板渲染外，
 * 其余统一由 AdvancedSettingsPanel 按 section 渲染。
 */
export type AdvancedSectionId =
  | 'agents'
  | 'mcp'
  | 'hooks'
  | 'sandbox'
  | 'attachments'
  | 'proxy'
  | 'backup'
  | 'plugins'
  | 'bots';

export const ADVANCED_SECTION_IDS: readonly AdvancedSectionId[] = [
  'agents',
  'mcp',
  'hooks',
  'sandbox',
  'attachments',
  'proxy',
  'backup',
  'plugins',
  'bots',
];

export function isAdvancedSection(id: SettingsSectionId): id is AdvancedSectionId {
  return (ADVANCED_SECTION_IDS as readonly SettingsSectionId[]).includes(id);
}

interface SettingsNavItem {
  id: SettingsSectionId;
  label: string;
  icon: LucideIcon;
  keywords: string[];
}

interface SettingsNavGroup {
  label: string;
  items: SettingsNavItem[];
}

/** 照 Reasonix 的设置导航分组；每一项都对应 mewcode 已有的真实能力。 */
export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    label: '偏好设置',
    items: [
      {
        id: 'general',
        label: '通用',
        icon: SlidersHorizontal,
        keywords: ['通用', '语言', '工作区', '工具结果', '折叠', '偏好', 'general'],
      },
      {
        id: 'appearance',
        label: '外观',
        icon: Palette,
        keywords: [
          '外观',
          '主题',
          '亮色',
          '暗色',
          '字号',
          '字体',
          '缩放',
          'theme',
          'appearance',
          'font',
          'scale',
          'zoom',
        ],
      },
    ],
  },
  {
    label: '模型',
    items: [
      {
        id: 'model-prefs',
        label: '模型偏好',
        icon: Sparkles,
        keywords: [
          '模型偏好',
          '模型',
          '收藏',
          '常用',
          '当前模型',
          '上下文',
          'context',
          'favorite',
          'model',
        ],
      },
      {
        id: 'model',
        label: '模型服务',
        icon: Cpu,
        keywords: ['模型', '模型服务', 'API Key', '配置', 'provider', 'model', '模型列表'],
      },
      {
        id: 'usage',
        label: '用量统计',
        icon: ChartColumn,
        keywords: ['用量', '统计', 'token', '上下文占用', '轮次', 'usage'],
      },
    ],
  },
  {
    label: '高级',
    items: [
      {
        id: 'agents',
        label: '智能体开关',
        icon: Bot,
        keywords: [
          '智能体',
          '子智能体',
          '协调者',
          '协调者模式',
          '团队',
          '分叉',
          '会话分叉',
          'agents',
          'subagents',
          'coordinator',
          'fork',
        ],
      },
      {
        id: 'mcp',
        label: 'MCP 服务',
        icon: Plug,
        keywords: ['MCP', 'mcp', '服务', '服务器', '工具', 'stdio', 'http', 'server'],
      },
      {
        id: 'hooks',
        label: 'Hooks',
        icon: Webhook,
        keywords: ['Hook', 'hooks', '钩子', '生命周期', '事件', '回调', 'command', 'webhook'],
      },
      {
        id: 'sandbox',
        label: '沙箱与审批',
        icon: ShieldCheck,
        keywords: ['沙箱', '审批', '权限', '安全', '网络', '自动允许', 'sandbox', 'approval', 'permission'],
      },
      {
        id: 'attachments',
        label: '附件配额',
        icon: Paperclip,
        keywords: ['附件', '配额', '大小', '上传', '工作区', '会话', 'attachment', 'quota', 'limit'],
      },
      {
        id: 'proxy',
        label: '网络代理',
        icon: Globe,
        keywords: ['代理', '网络', 'proxy', 'HTTP', 'HTTPS', 'NO_PROXY', 'host', 'port', '环境变量'],
      },
      {
        id: 'backup',
        label: '备份与恢复',
        icon: Archive,
        keywords: ['备份', '恢复', '导出', '导入', 'backup', 'restore', 'export', 'import', 'zip', '迁移'],
      },
      {
        id: 'plugins',
        label: '插件',
        icon: Puzzle,
        keywords: ['插件', '扩展', 'plugin', 'plugins', '安装', '卸载', 'skills', 'zip'],
      },
      {
        id: 'bots',
        label: '机器人',
        icon: RadioTower,
        keywords: [
          '机器人',
          'bot',
          'bots',
          '飞书',
          'feishu',
          'lark',
          '企业微信',
          'wecom',
          'onebot',
          'QQ',
          'webhook',
          '通知',
        ],
      },
    ],
  },
  {
    label: '诊断',
    items: [
      {
        id: 'logs',
        label: '日志',
        icon: ScrollText,
        keywords: ['日志', '诊断', 'log', '日志目录', '查看日志'],
      },
      {
        id: 'diagnostics',
        label: '诊断',
        icon: Stethoscope,
        keywords: ['诊断', '版本', '平台', '后端', '后端地址', '配置路径', 'diagnostic', 'version'],
      },
      {
        id: 'performance',
        label: '性能与观测',
        icon: Activity,
        keywords: ['性能', '监控', '指标', 'metrics', 'trace', '链路', '崩溃', 'crash', 'observability', '性能面板'],
      },
    ],
  },
  {
    label: '应用',
    items: [
      {
        id: 'shortcuts',
        label: '快捷键',
        icon: Keyboard,
        keywords: ['快捷键', '键盘', 'keyboard', 'shortcut'],
      },
      {
        id: 'storage',
        label: '存储与路径',
        icon: HardDrive,
        keywords: ['存储', '路径', '目录', '工作区', '配置', '会话', 'storage', 'path', 'directory'],
      },
      {
        id: 'about',
        label: '关于',
        icon: Info,
        keywords: ['关于', '版本', 'about', 'version'],
      },
    ],
  },
];

export interface SettingsDialogProps {
  theme: 'light' | 'dark';
  onToggleTheme?: () => void;
  onClose: () => void;
  /** 桌面壳桥接；缺省即浏览器版。 */
  bridge?: DesktopBridge;
  /** 打开设置时定位的分组（App 由侧栏、快捷键或桌面菜单事件传入）。 */
  initialSection?: SettingsSectionId;
  /** 本会话累计 token 用量（App 从 ui store 传入）。 */
  usageTotals?: { input: number; output: number };
  /** 本会话逐轮用量。 */
  usageTurns?: Array<{ turn: number; input: number; output: number }>;
  /** 最近一次请求的上下文占用；没有时为空。 */
  contextUsage?: { used: number; window: number } | null;
  /** 子智能体与团队协作开关；默认开启（迁入「智能体开关」面板，由 AdvancedSettingsPanel 展示）。 */
  subagentsEnabled?: boolean;
  /** @deprecated 智能体三开关统一走 `onSetAgentSettings`；保留字段兼容旧调用方。 */
  onToggleSubagents?: (enabled: boolean) => void | Promise<void>;
  /** 协调者模式开关（智能体三开关之一）；默认关闭。 */
  coordinatorMode?: boolean;
  /** 会话分叉开关（智能体三开关之一）；默认开启。 */
  forkEnabled?: boolean;
  /** 子智能体递归深度上限 0..5；默认 1 层。 */
  maxSubagentDepth?: number;
  /** 切换智能体三开关（子智能体/协调者/会话分叉）：由 App 调后端并回填生效值。 */
  onSetAgentSettings?: (patch: AgentSettingsPatch) => void | Promise<void>;
  /** 切换工作区目录（桌面端弹出目录选择框）；缺省时存储页按钮禁用。 */
  onSelectWorkspace?: () => void;
  /** 自动更新状态（桌面壳 `updater.ts` 推送）；缺省时不显示更新卡片。 */
  updateState?: UpdateState | null;
  /** 手动检查更新。 */
  onCheckUpdate?: () => void | Promise<void>;
  /** 下载已发现的新版本。 */
  onDownloadUpdate?: () => void | Promise<void>;
  /** 重启并安装已下载的更新。 */
  onInstallUpdate?: () => void | Promise<void>;
}

const APP_VERSION = '0.1.1';
const DEFAULT_SUBTITLE = '模型服务、用量、日志与外观';

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                   */
/* -------------------------------------------------------------------------- */

function platformLabel(platform: string): string {
  const key = platform.trim().toLowerCase();
  if (key === 'win32' || key === 'windows') return 'Windows';
  if (key === 'darwin' || key === 'macos') return 'macOS';
  if (key === 'linux') return 'Linux';
  return platform;
}

type CopyResult = { ok: true } | { ok: false; error: string };

/** 复制文本：优先异步剪贴板，退化到隐藏 textarea + execCommand。 */
async function writeClipboard(text: string): Promise<CopyResult> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    if (typeof document === 'undefined') return { ok: false, error: '当前环境不支持剪贴板' };
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(area);
    if (ok) return { ok: true };
    return { ok: false, error: '当前环境不支持剪贴板' };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* -------------------------------------------------------------------------- */
/* 通用面板                                                                     */
/* -------------------------------------------------------------------------- */

type ReloadConfigState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; message: string }
  | { status: 'error'; message: string };

interface GeneralPanelProps {
  info: DesktopConfigInfo | null;
  configLoading: boolean;
  isDesktop: boolean;
  toolCollapsed: boolean;
  onToggleToolCollapse: (next: boolean) => void;
  reloadState: ReloadConfigState;
  onReloadConfig: () => void;
}

function GeneralPanel({
  info,
  configLoading,
  isDesktop,
  toolCollapsed,
  onToggleToolCollapse,
  reloadState,
  onReloadConfig,
}: GeneralPanelProps) {
  const reloading = reloadState.status === 'loading';
  const workspace = info?.workspace?.trim() ?? '';
  const workspaceText = workspace
    ? workspace
    : configLoading
      ? '正在读取…'
      : isDesktop
        ? '未选择'
        : '未选择（桌面端可查看）';
  return (
    <section className="mew-settings-panel" data-testid="settings-panel-general">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">通用</h3>
        <p className="mew-settings-panel-desc">
          界面语言、当前工作区与工具结果的默认展示方式；这些偏好保存在本机，不写入模型配置。
        </p>
      </header>

      <div className="mew-settings-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">界面语言</span>
            <span className="mew-settings-row-desc">
              切换后立即生效；当前覆盖欢迎页、输入框、审批/提问卡片、横幅与状态栏，设置页其余部分仍在逐步翻译。
            </span>
          </div>
          <div data-testid="settings-language">
            <LanguageSelect />
          </div>
        </div>

        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">当前工作区</span>
            <span className="mew-settings-row-desc">
              {workspace
                ? '会话、终端与文件改动都发生在这个目录；可在侧栏切换项目。'
                : isDesktop
                  ? '尚未选择工作区；可在侧栏选择一个项目目录。'
                  : '浏览器版不会读取本机工作区路径；在桌面端可查看当前工作区。'}
            </span>
          </div>
          <code
            className="mew-settings-path mew-settings-path-inline"
            data-testid="settings-workspace"
            title={workspace || undefined}
          >
            {workspaceText}
          </code>
        </div>

        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">工具结果自动折叠</span>
            <span className="mew-settings-row-desc">
              工具执行完成后自动收起输出，点头部再展开；关闭后已完成的普通工具结果默认展开。
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={toolCollapsed}
            aria-label="工具结果自动折叠"
            className={`mew-settings-switch${toolCollapsed ? ' is-on' : ''}`}
            data-testid="settings-pref-tool-collapse"
            onClick={() => onToggleToolCollapse(!toolCollapsed)}
          >
            <span className="mew-settings-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mew-settings-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">输入习惯</span>
            <span className="mew-settings-row-desc" data-testid="settings-input-hint">
              <span className="mew-kbd">Enter</span> 发送消息，<span className="mew-kbd">Shift+Enter</span>{' '}
              换行；更多键位见「快捷键」。
            </span>
          </div>
        </div>
      </div>

      <div className="mew-settings-card" data-testid="settings-reload-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">重新加载配置</span>
            <span className="mew-settings-row-desc">
              重新读取 config.yaml（模型服务、审批模式、子智能体、Hooks、MCP 等）并立即生效，不重启应用。
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-secondary"
            data-testid="settings-reload-config"
            onClick={onReloadConfig}
            disabled={reloading}
            aria-busy={reloading}
          >
            {reloading ? (
              <LoaderCircle size={13} className="mew-spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={13} aria-hidden="true" />
            )}
            <span>{reloading ? '正在重新加载…' : '重新加载配置'}</span>
          </button>
        </div>
      </div>

      {reloadState.status === 'ok' && (
        <p className="mew-logs-status" data-testid="settings-reload-ok" role="status">
          <Check size={14} aria-hidden="true" />
          <span>{reloadState.message}</span>
        </p>
      )}
      {reloadState.status === 'error' && (
        <p className="mew-logs-status is-error" data-testid="settings-reload-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <span>{reloadState.message}</span>
        </p>
      )}

      <p className="mew-settings-note">
        工具结果折叠偏好保存在本机浏览器存储（mewcode.prefs），不会写入 ~/.mewcode/config.yaml。
      </p>
    </section>
  );
}

/** 外观面板：主题切换 + 界面字号缩放（字号为本机偏好，不写入 config.yaml）。 */
function AppearancePanel({
  theme,
  onToggleTheme,
  fontScale,
  onSelectFontScale,
}: {
  theme: 'light' | 'dark';
  onToggleTheme?: () => void;
  fontScale: FontScale;
  onSelectFontScale: (scale: FontScale) => void;
}) {
  const nextTheme = theme === 'dark' ? 'light' : 'dark';
  return (
    <section className="mew-settings-panel" data-testid="settings-panel-appearance">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">外观</h3>
        <p className="mew-settings-panel-desc">
          切换亮色 / 暗色主题；顶栏的太阳/月亮按钮与此处等效。界面字号可一键放大或缩小，浏览器与桌面端均可用。
        </p>
      </header>
      <div className="mew-settings-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">主题</span>
            <span className="mew-settings-row-desc">
              当前为{theme === 'dark' ? '暗色' : '亮色'}主题
              {onToggleTheme ? '，可在顶栏或此处切换' : '（由启动参数固定）'}
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-theme-btn"
            data-testid="settings-theme-toggle"
            onClick={onToggleTheme}
            disabled={!onToggleTheme}
          >
            {nextTheme === 'dark' ? (
              <Moon size={13} strokeWidth={1.9} aria-hidden="true" />
            ) : (
              <Sun size={13} strokeWidth={1.9} aria-hidden="true" />
            )}
            <span>切换到{nextTheme === 'dark' ? '暗色' : '亮色'}</span>
          </button>
        </div>
      </div>
      <div className="mew-settings-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">界面字号</span>
            <span className="mew-settings-row-desc" data-testid="settings-font-scale-desc">
              一键缩放界面文字与控件，设置立即生效；偏好保存在本机（mewcode.prefs），仅影响当前设备，不会写入
              ~/.mewcode/config.yaml。浏览器与桌面端均可用，无需桌面桥接。
            </span>
          </div>
          <div
            className="mew-settings-font-scale"
            data-testid="settings-font-scale"
            role="group"
            aria-label="界面字号"
          >
            {FONT_SCALES.map((option) => {
              const selected = fontScale === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  className={`mew-settings-font-btn${selected ? ' is-active' : ''}`}
                  data-testid={`settings-font-scale-${option.id}`}
                  aria-pressed={selected}
                  title={`${option.label}（${option.hint}）`}
                  onClick={() => onSelectFontScale(option.id)}
                >
                  <span className="mew-settings-font-label">{option.label}</span>
                  <span className="mew-settings-font-hint">{option.hint}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 模型偏好面板                                                                 */
/* -------------------------------------------------------------------------- */

interface ModelPrefsPanelProps {
  info: DesktopConfigInfo | null;
  configLoading: boolean;
  isDesktop: boolean;
  onGoToModel: () => void;
}

function ModelPrefsPanel({
  info,
  configLoading,
  isDesktop,
  onGoToModel,
}: ModelPrefsPanelProps) {
  const [favorites, setFavorites] = useState<string[]>(() => readFavoriteModels());
  const current = info?.providers?.[0];
  const contextLabel = current ? formatContextWindow(current.contextWindow) : null;
  const removeFavorite = useCallback((model: string) => {
    setFavorites((list) => writeFavoriteModels(list.filter((item) => item !== model)));
  }, []);

  return (
    <section className="mew-settings-panel" data-testid="settings-panel-model-prefs">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">模型偏好</h3>
        <p className="mew-settings-panel-desc">
          查看当前生效的模型服务与收藏的模型；具体地址、密钥与模型列表在「模型服务」页配置。
        </p>
      </header>

      {current ? (
        <div className="mew-settings-card mew-model-prefs-card">
          <div className="mew-model-prefs-hero">
            <div className="mew-model-prefs-hero-main">
              <span className="mew-model-prefs-kicker">当前模型</span>
              <span className="mew-model-prefs-model" data-testid="settings-current-model">
                {current.model.trim() || '未设置模型'}
              </span>
            </div>
            {contextLabel && (
              <span className="mew-model-ctx-badge" data-testid="settings-current-context">
                {contextLabel} 上下文
              </span>
            )}
          </div>
          <div className="mew-settings-row">
            <div className="mew-settings-row-text">
              <span className="mew-settings-row-title">模型服务</span>
              <span className="mew-settings-row-desc">
                {current.baseUrl.trim() || '未填写 API 地址'}
              </span>
            </div>
            <span className="mew-settings-readonly" data-testid="settings-current-provider">
              {current.name.trim() || '未命名服务'}
            </span>
          </div>
          <div className="mew-settings-row">
            <div className="mew-settings-row-text">
              <span className="mew-settings-row-title">协议与能力</span>
              <span className="mew-settings-row-desc">
                思考模式{current.thinking ? '已开启' : '未开启'}
                {current.reasoningEffort ? `；推理等级 ${reasoningEffortLabel(current.reasoningEffort)}` : ''}
                ；上下文窗口
                {contextLabel ? ` ${contextLabel}` : '未设置（由后端按模型推断）'}。
              </span>
            </div>
            <span className="mew-settings-readonly" data-testid="settings-current-protocol">
              {protocolLabel(current.protocol)}
            </span>
          </div>
        </div>
      ) : (
        <div className="mew-settings-card" data-testid="settings-model-prefs-empty">
          <div className="mew-settings-row">
            <div className="mew-settings-row-text">
              <span className="mew-settings-row-title">
                {configLoading ? '正在读取模型配置…' : '尚未配置模型服务'}
              </span>
              <span className="mew-settings-row-desc">
                {configLoading
                  ? '从本机 ~/.mewcode/config.yaml 读取当前模型服务。'
                  : isDesktop
                    ? '前往「模型服务」添加一个模型服务并保存，之后即可在这里查看当前模型。'
                    : '当前为浏览器版，模型服务由后端配置决定；桌面端可在应用内查看与修改。'}
              </span>
            </div>
          </div>
        </div>
      )}

      <div className="mew-settings-card">
        <div className="mew-model-prefs-list-head">
          <div>
            <span className="mew-settings-row-title">收藏的模型</span>
            <span className="mew-settings-row-desc">
              在「模型服务」的模型选择器里点星标即可收藏；收藏的模型会排在列表最前面。
            </span>
          </div>
          <span className="mew-model-prefs-count" data-testid="settings-favorites-count">
            {favorites.length} 个
          </span>
        </div>
        {favorites.length === 0 ? (
          <p className="mew-model-prefs-empty" data-testid="settings-favorites-empty">
            还没有收藏的模型。打开「模型服务」的模型选择器，点击模型右侧的星标即可收藏。
          </p>
        ) : (
          <div className="mew-model-prefs-favs" data-testid="settings-favorite-list">
            {favorites.map((model) => (
              <div
                className="mew-settings-row"
                key={model}
                data-testid="settings-favorite-item"
                data-model={model}
              >
                <div className="mew-settings-row-text">
                  <span className="mew-settings-row-title mew-model-prefs-fav-model">{model}</span>
                  <span className="mew-settings-row-desc">
                    {current && current.model === model ? '当前正在使用' : '收藏模型'}
                  </span>
                </div>
                <button
                  type="button"
                  className="mew-btn mew-settings-secondary mew-model-prefs-remove"
                  data-testid="settings-favorite-remove"
                  data-model={model}
                  aria-label={`取消收藏 ${model}`}
                  onClick={() => removeFavorite(model)}
                >
                  <Star
                    size={13}
                    strokeWidth={1.9}
                    fill="currentColor"
                    aria-hidden="true"
                  />
                  <span>取消收藏</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mew-model-prefs-actions">
        <button
          type="button"
          className="mew-btn mew-settings-primary"
          data-testid="settings-go-model"
          onClick={onGoToModel}
        >
          <Server size={13} strokeWidth={1.9} aria-hidden="true" />
          <span>前往模型服务</span>
        </button>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 用量统计面板                                                                 */
/* -------------------------------------------------------------------------- */

interface UsagePanelProps {
  totals?: { input: number; output: number };
  turns?: Array<{ turn: number; input: number; output: number }>;
  context?: { used: number; window: number } | null;
}

function contextPercentText(percent: number): string {
  const clamped = Math.min(100, Math.max(0, percent));
  return `${clamped < 10 ? clamped.toFixed(1) : Math.round(clamped)}%`;
}

function UsagePanel({ totals, turns = [], context }: UsagePanelProps) {
  const input = Number.isFinite(totals?.input) ? Math.max(0, totals?.input ?? 0) : 0;
  const output = Number.isFinite(totals?.output) ? Math.max(0, totals?.output ?? 0) : 0;
  const total = input + output;
  const hasContext = Boolean(context && context.window > 0 && context.used >= 0);
  const rawPercent = hasContext && context ? (context.used / context.window) * 100 : 0;
  const percent = Math.min(100, Math.max(0, rawPercent));
  const percentText = hasContext ? contextPercentText(rawPercent) : '—';

  return (
    <section className="mew-settings-panel" data-testid="settings-panel-usage">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">用量统计</h3>
        <p className="mew-settings-panel-desc">
          本会话的 token 消耗与上下文占用；切换会话后按新会话重新统计。
        </p>
      </header>

      <div className="mew-usage-cards">
        <div className="mew-usage-card" data-testid="settings-usage-input">
          <span className="mew-usage-card-label">累计输入</span>
          <span className="mew-usage-card-value" title={`${input.toLocaleString('en-US')} tokens`}>
            {fmt(input)}
          </span>
          <span className="mew-usage-card-unit">tokens</span>
        </div>
        <div className="mew-usage-card" data-testid="settings-usage-output">
          <span className="mew-usage-card-label">累计输出</span>
          <span className="mew-usage-card-value" title={`${output.toLocaleString('en-US')} tokens`}>
            {fmt(output)}
          </span>
          <span className="mew-usage-card-unit">tokens</span>
        </div>
        <div className="mew-usage-card is-total" data-testid="settings-usage-total">
          <span className="mew-usage-card-label">合计</span>
          <span className="mew-usage-card-value" title={`${total.toLocaleString('en-US')} tokens`}>
            {fmt(total)}
          </span>
          <span className="mew-usage-card-unit">tokens</span>
        </div>
        <div className="mew-usage-card" data-testid="settings-usage-turns-count">
          <span className="mew-usage-card-label">轮次数</span>
          <span className="mew-usage-card-value">{turns.length}</span>
          <span className="mew-usage-card-unit">轮</span>
        </div>
      </div>

      <div className="mew-settings-card mew-usage-context" data-testid="settings-usage-context">
        <div className="mew-usage-context-head">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">上下文占用</span>
            <span className="mew-settings-row-desc" data-testid="settings-usage-context-usage">
              {hasContext && context
                ? `${fmt(context.used)} / ${fmt(context.window)} tokens`
                : '暂无上下文占用数据'}
            </span>
          </div>
          <span
            className="mew-usage-percent"
            data-testid="settings-usage-context-percent"
            title={hasContext && context ? `${rawPercent.toFixed(1)}%` : undefined}
          >
            {percentText}
          </span>
        </div>
        <div
          className="mew-usage-meter"
          role="progressbar"
          aria-label="上下文占用"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={hasContext ? Math.round(percent) : 0}
        >
          <div
            className={`mew-usage-meter-fill${percent >= 80 ? ' is-warning' : ''}${
              percent >= 95 ? ' is-danger' : ''
            }`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>

      <div className="mew-settings-card mew-usage-turns">
        <div className="mew-usage-turns-head">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">轮次明细</span>
            <span className="mew-settings-row-desc">按对话轮次统计输入与输出 tokens。</span>
          </div>
        </div>
        {turns.length === 0 ? (
          <p className="mew-usage-empty" data-testid="settings-usage-empty">
            本会话尚无用量记录
          </p>
        ) : (
          <div className="mew-usage-table-wrap">
            <table className="mew-usage-table" data-testid="settings-usage-table">
              <thead>
                <tr>
                  <th scope="col">轮次</th>
                  <th scope="col">输入</th>
                  <th scope="col">输出</th>
                </tr>
              </thead>
              <tbody>
                {turns.map((turn) => (
                  <tr key={turn.turn} data-testid="settings-usage-turn">
                    <td>{turn.turn}</td>
                    <td title={`${turn.input.toLocaleString('en-US')} tokens`}>{fmt(turn.input)}</td>
                    <td title={`${turn.output.toLocaleString('en-US')} tokens`}>{fmt(turn.output)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 诊断面板                                                                     */
/* -------------------------------------------------------------------------- */

interface DiagnosticsPanelProps {
  info: DesktopConfigInfo | null;
  configLoading: boolean;
  isDesktop: boolean;
  bridge?: DesktopBridge;
}

function diagnosticsRows(info: DesktopConfigInfo | null) {
  const rows: Array<{ key: string; label: string; value: string }> = [
    { key: 'version', label: '应用版本', value: info?.version?.trim() || APP_VERSION },
    {
      key: 'platform',
      label: '运行平台',
      value: info?.platform?.trim() ? platformLabel(info.platform.trim()) : '—',
    },
    { key: 'backendUrl', label: '后端地址', value: info?.backendUrl?.trim() || '—' },
    { key: 'home', label: '运行家目录', value: info?.home?.trim() || '—' },
    { key: 'configPath', label: '配置文件', value: info?.configPath?.trim() || '—' },
    { key: 'logsDir', label: '日志目录', value: info?.logsDir?.trim() || '—' },
    { key: 'userData', label: '用户数据目录', value: info?.userData?.trim() || '—' },
    { key: 'workspace', label: '当前工作区', value: info?.workspace?.trim() || '—' },
  ];
  return rows;
}

function DiagnosticsPanel({ info, configLoading, isDesktop, bridge }: DiagnosticsPanelProps) {
  const rows = useMemo(() => diagnosticsRows(info), [info]);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [copyLogsStatus, setCopyLogsStatus] = useState<{
    kind: 'ok' | 'error';
    text: string;
  } | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);

  async function handleCopyDiagnostics() {
    setCopied(false);
    setCopyError(null);
    const summary = [
      'mewcode 诊断信息',
      ...rows.map((row) => `${row.label}: ${row.value}`),
      `客户端: ${isDesktop ? '桌面版' : '浏览器版'}`,
    ].join('\n');
    const result = await writeClipboard(summary);
    if (result.ok) {
      setCopied(true);
    } else {
      setCopyError(result.error);
    }
  }

  async function handleViewLogs() {
    if (!bridge?.viewLogs) return;
    setViewError(null);
    try {
      await bridge.viewLogs();
    } catch (error) {
      setViewError(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleCopyLogsPath() {
    if (!bridge?.copyLogsPath) return;
    setCopyLogsStatus(null);
    try {
      const result = await bridge.copyLogsPath();
      const path = result?.path || info?.logsDir || '';
      setCopyLogsStatus({ kind: 'ok', text: path ? `已复制：${path}` : '已复制日志目录路径' });
    } catch (error) {
      setCopyLogsStatus({
        kind: 'error',
        text: `复制失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const missing: string[] = [];
  if (!bridge) {
    missing.push('仅桌面版支持应用内查看日志与复制日志目录路径；浏览器版可复制诊断信息或前往日志目录查看。');
  } else {
    if (!bridge.viewLogs) missing.push('当前桌面壳不支持应用内查看日志，请更新桌面端。');
    if (!bridge.copyLogsPath) missing.push('当前桌面壳不支持复制日志目录路径，请更新桌面端。');
  }

  return (
    <section className="mew-settings-panel" data-testid="settings-panel-diagnostics">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">诊断</h3>
        <p className="mew-settings-panel-desc">
          汇总应用版本、平台、后端地址与关键目录；排查问题时可直接复制诊断信息发给维护者。
        </p>
      </header>

      <div className="mew-settings-card mew-diag-card" data-testid="settings-diagnostics">
        {rows.map((row) => (
          <div
            className="mew-settings-row mew-diag-row"
            key={row.key}
            data-testid="settings-diagnostics-row"
            data-key={row.key}
          >
            <div className="mew-settings-row-text">
              <span className="mew-settings-row-title">{row.label}</span>
            </div>
            <code
              className="mew-settings-path mew-settings-path-inline"
              data-testid="settings-diagnostics-value"
              data-key={row.key}
              title={row.value}
            >
              {configLoading && row.value === '—' ? '正在读取…' : row.value}
            </code>
          </div>
        ))}
      </div>

      <div className="mew-settings-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">查看应用内日志</span>
            <span className="mew-settings-row-desc">
              在应用内日志窗口查看主进程与后端的最新输出；无需调用系统资源管理器。
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-secondary"
            data-testid="settings-diagnostics-view-logs"
            onClick={() => void handleViewLogs()}
            disabled={!bridge?.viewLogs}
          >
            <ScrollText size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>查看应用内日志</span>
          </button>
        </div>
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">复制日志目录路径</span>
            <span className="mew-settings-row-desc">
              将 logs/ 目录的完整路径复制到剪贴板，可自行粘贴到文件管理器或终端。
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-secondary"
            data-testid="settings-diagnostics-copy-logs-path"
            onClick={() => void handleCopyLogsPath()}
            disabled={!bridge?.copyLogsPath}
          >
            <Copy size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>复制日志目录路径</span>
          </button>
        </div>
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">复制诊断信息</span>
            <span className="mew-settings-row-desc">
              把上面的版本、平台、后端地址与目录拼成一段文本，方便贴进问题反馈。
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-primary"
            data-testid="settings-copy-diagnostics"
            onClick={() => void handleCopyDiagnostics()}
          >
            {copied ? (
              <Check size={13} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Copy size={13} strokeWidth={1.9} aria-hidden="true" />
            )}
            <span>复制诊断信息</span>
          </button>
        </div>
      </div>

      {copied && (
        <p className="mew-logs-status" data-testid="settings-diagnostics-copied" role="status">
          <Check size={13} strokeWidth={2} aria-hidden="true" />
          <span>已复制诊断信息</span>
        </p>
      )}
      {copyError && (
        <p
          className="mew-logs-status is-error"
          data-testid="settings-diagnostics-copy-error"
          role="alert"
        >
          <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
          <span>复制失败：{copyError}</span>
        </p>
      )}
      {copyLogsStatus && (
        <p
          className={`mew-logs-status${copyLogsStatus.kind === 'error' ? ' is-error' : ''}`}
          data-testid="settings-diagnostics-copy-logs-status"
          role="status"
        >
          {copyLogsStatus.kind === 'ok' ? (
            <Check size={13} strokeWidth={2} aria-hidden="true" />
          ) : (
            <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
          )}
          <span>{copyLogsStatus.text}</span>
        </p>
      )}
      {viewError && (
        <p
          className="mew-logs-status is-error"
          data-testid="settings-diagnostics-view-logs-error"
          role="alert"
        >
          <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
          <span>打开应用内日志失败：{viewError}</span>
        </p>
      )}
      {missing.length > 0 && (
        <p className="mew-settings-note" data-testid="settings-diagnostics-note">
          {missing.join(' ')}
        </p>
      )}
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 存储与路径面板                                                               */
/* -------------------------------------------------------------------------- */

interface StoragePanelProps {
  info: DesktopConfigInfo | null;
  configLoading: boolean;
  isDesktop: boolean;
  onSelectWorkspace?: () => void;
}

interface StorageRow {
  key: string;
  label: string;
  value: string;
  hint: string;
  placeholder: string;
}

function StoragePanel({
  info,
  configLoading,
  isDesktop,
  onSelectWorkspace,
}: StoragePanelProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const rows = useMemo<StorageRow[]>(() => {
    const workspace = info?.workspace?.trim() ?? '';
    const sessionDir = workspace ? `${workspace.replace(/[\\/]+$/, '')}/.mewcode/sessions` : '';
    const pathPlaceholder = configLoading ? '正在读取…' : isDesktop ? '未提供' : '浏览器版不读取本机路径';
    return [
      {
        key: 'workspace',
        label: '当前工作区',
        value: workspace,
        hint: '当前会话、终端与文件改动所在目录。',
        placeholder: configLoading ? '正在读取…' : isDesktop ? '未选择工作区' : '未选择（桌面端可查看）',
      },
      {
        key: 'userData',
        label: '用户数据目录',
        value: info?.userData?.trim() ?? '',
        hint: '桌面壳保存缓存、窗口状态等数据的目录。',
        placeholder: pathPlaceholder,
      },
      {
        key: 'home',
        label: '运行家目录',
        value: info?.home?.trim() ?? '',
        hint: '后端读取配置与用户级资源的根目录。',
        placeholder: pathPlaceholder,
      },
      {
        key: 'configPath',
        label: '配置文件',
        value: info?.configPath?.trim() ?? '',
        hint: '模型服务与运行设置保存在此文件中。',
        placeholder: pathPlaceholder,
      },
      {
        key: 'sessionsDir',
        label: '会话目录',
        value: sessionDir,
        hint: '会话记录与操作日志按工作区保存在这里。',
        placeholder: configLoading ? '正在读取…' : workspace ? pathPlaceholder : '选择工作区后显示',
      },
      {
        key: 'logsDir',
        label: '日志目录',
        value: info?.logsDir?.trim() ?? '',
        hint: '包含 main.log 与 backend.log，可在「日志」页直接查看。',
        placeholder: pathPlaceholder,
      },
    ];
  }, [info, configLoading, isDesktop]);

  async function handleCopy(row: StorageRow) {
    if (!row.value) return;
    setCopiedKey(null);
    setErrorKey(null);
    const result = await writeClipboard(row.value);
    if (result.ok) {
      setCopiedKey(row.key);
    } else {
      setErrorKey(row.key);
    }
  }

  return (
    <section className="mew-settings-panel" data-testid="settings-panel-storage">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">存储与路径</h3>
        <p className="mew-settings-panel-desc">
          工作区可在此或顶栏路径处直接切换；其余路径只读展示，每行可单独复制。这些路径来自桌面壳与后端配置。
        </p>
      </header>

      <div className="mew-settings-card mew-storage-card">
        {rows.map((row) => (
          <div
            className="mew-settings-row mew-storage-row"
            key={row.key}
            data-testid="settings-storage-row"
            data-key={row.key}
          >
            <div className="mew-settings-row-text">
              <span className="mew-settings-row-title">{row.label}</span>
              <span className="mew-settings-row-desc">{row.hint}</span>
              <code
                className={`mew-settings-path${row.value ? '' : ' is-empty'}`}
                data-testid="settings-storage-value"
                data-key={row.key}
                title={row.value || undefined}
              >
                {row.value || row.placeholder}
              </code>
            </div>
            <div className="mew-storage-actions">
              {row.key === 'workspace' && (
                <button
                  type="button"
                  className="mew-btn mew-settings-secondary mew-storage-switch"
                  data-testid="settings-select-workspace"
                  onClick={onSelectWorkspace}
                  disabled={!onSelectWorkspace}
                  title={onSelectWorkspace ? '选择其他目录作为工作区' : '桌面端可切换工作区'}
                >
                  切换工作区…
                </button>
              )}
              {copiedKey === row.key && (
                <span className="mew-storage-copied" data-testid="settings-storage-copied" role="status">
                  <Check size={13} strokeWidth={2} aria-hidden="true" />
                  <span>已复制</span>
                </span>
              )}
              {errorKey === row.key && (
                <span
                  className="mew-storage-copy-error"
                  data-testid="settings-storage-copy-error"
                  role="alert"
                >
                  复制失败
                </span>
              )}
              <button
                type="button"
                className="mew-btn mew-settings-secondary mew-storage-copy"
                data-testid="settings-storage-copy"
                data-key={row.key}
                aria-label={`复制${row.label}`}
                onClick={() => void handleCopy(row)}
                disabled={!row.value}
              >
                <Copy size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>复制</span>
              </button>
            </div>
          </div>
        ))}
      </div>

      <p className="mew-settings-note" data-testid="settings-storage-note">
        {isDesktop
          ? '工作区可在此或顶栏路径处直接切换；其余路径为只读展示，模型配置请前往「模型服务」。'
          : '浏览器版不读取本机路径；安装桌面版后可在此切换工作区，并查看、复制配置与会话/日志目录。'}
      </p>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 模型服务表单辅助                                                             */
/* -------------------------------------------------------------------------- */

const PROTOCOLS: Array<{ value: DesktopProvider['protocol']; label: string }> = [
  { value: 'openai-compat', label: 'OpenAI 兼容（OpenAI Compatible）' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic Messages' },
];

function protocolLabel(protocol: DesktopProvider['protocol']): string {
  return PROTOCOLS.find((item) => item.value === protocol)?.label ?? protocol;
}

/** 推理等级选项：默认=请求时不发送 reasoning_effort，由模型/供应商自行决定。 */
const REASONING_EFFORT_CHOICES: Array<{
  value: '' | 'low' | 'medium' | 'high';
  label: string;
}> = [
  { value: '', label: '默认（不发送 reasoning_effort）' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

function reasoningEffortLabel(value: DesktopProvider['reasoningEffort'] | undefined): string {
  return REASONING_EFFORT_CHOICES.find((choice) => choice.value === (value ?? ''))?.label ?? '默认';
}

function protocolShortLabel(protocol: DesktopProvider['protocol']): string {
  if (protocol === 'anthropic') return 'Anthropic';
  if (protocol === 'openai') return 'OpenAI';
  return 'OpenAI 兼容';
}

function baseUrlHint(protocol: DesktopProvider['protocol']): string {
  if (protocol === 'anthropic') {
    return 'Anthropic 接口根地址，例如 https://api.anthropic.com；请求路径由主进程按协议补全。';
  }
  if (protocol === 'openai') {
    return 'OpenAI 接口根地址，例如 https://api.openai.com/v1；会自动补 /chat/completions。';
  }
  return 'OpenAI 兼容接口根地址；会自动补 /chat/completions（已填写完整路径时直接使用）。';
}

function baseUrlPlaceholder(protocol: DesktopProvider['protocol']): string {
  if (protocol === 'anthropic') return 'https://api.anthropic.com';
  if (protocol === 'openai') return 'https://api.openai.com/v1';
  return 'https://api.example.com/v1';
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/** 编辑态服务：`availableModels` 是模型列表里的全部候选；`selectedModels` 是其中勾选启用的子集。 */
interface EditorProvider extends Omit<DesktopProvider, 'models'> {
  key: string;
  /** 模型列表里展示的全部候选（已保存 + 本次拉取 + 手动添加 + 当前）。 */
  availableModels: string[];
  /** 模型列表里被勾选的模型（多选）；保存时写入 models，当前模型需包含在其中。 */
  selectedModels: string[];
}

let providerKeyCounter = 0;
function nextProviderKey(): string {
  providerKeyCounter += 1;
  return `provider-${providerKeyCounter}`;
}

function emptyProvider(overrides: Partial<DesktopProvider> = {}): DesktopProvider {
  return {
    name: '新服务',
    protocol: 'openai-compat',
    baseUrl: '',
    apiKey: '',
    model: '',
    thinking: false,
    ...overrides,
  };
}

function hydrateProvider(provider: DesktopProvider, key: string): EditorProvider {
  const model = typeof provider.model === 'string' ? provider.model : '';
  const saved = uniqueModels(provider.models, [model]);
  const available = uniqueModels(provider.availableModels, provider.models, [model]);
  return {
    key,
    name: typeof provider.name === 'string' ? provider.name : '',
    protocol:
      provider.protocol === 'openai' || provider.protocol === 'anthropic'
        ? provider.protocol
        : 'openai-compat',
    baseUrl: typeof provider.baseUrl === 'string' ? provider.baseUrl : '',
    apiKey: typeof provider.apiKey === 'string' ? provider.apiKey : '',
    apiKeyEnv: typeof provider.apiKeyEnv === 'string' ? provider.apiKeyEnv : '',
    ...(provider.apiKeyStored === true ? { apiKeyStored: true } : {}),
    model,
    thinking: Boolean(provider.thinking),
    reasoningEffort: provider.reasoningEffort,
    contextWindow:
      typeof provider.contextWindow === 'number' && provider.contextWindow > 0
        ? Math.floor(provider.contextWindow)
        : undefined,
    availableModels: available,
    selectedModels: saved,
  };
}

/** 当前编辑态下会落盘的模型列表：按模型列表顺序，仅保留已勾选的模型。 */
function persistedModelsOf(
  provider: Pick<EditorProvider, 'availableModels' | 'selectedModels' | 'model'>,
): string[] {
  const selected = new Set(provider.selectedModels);
  return uniqueModels(
    provider.availableModels.filter((model) => selected.has(model)),
    provider.selectedModels,
  );
}

/**
 * 当前编辑态下会落盘的候选模型列表：保留所有未勾选的候选，
 * 这样保存后再次打开设置仍能看到它们、继续勾选；实际请求只使用 model。
 */
function persistedAvailableModelsOf(
  provider: Pick<EditorProvider, 'availableModels' | 'selectedModels' | 'model'>,
): string[] {
  return uniqueModels(provider.availableModels, persistedModelsOf(provider), [provider.model]);
}

/**
 * 保存时丢弃空的可选字段，避免把 thinking: false / 空 models 写回配置。
 * `hasStoredKey` 为 true 时 apiKey 不落盘（已存入系统钥匙串/后端加密文件），仅写 apiKeyStored 标记；
 * 服务名称非法（无法作为钥匙串标识）时保持明文写入 YAML（旧行为），由调用方在 UI 警告。
 */
function toPersistedProvider(provider: EditorProvider, hasStoredKey: boolean): DesktopProvider {
  const result: DesktopProvider = {
    name: provider.name.trim(),
    protocol: provider.protocol,
    baseUrl: provider.baseUrl.trim(),
    apiKey: hasStoredKey ? '' : provider.apiKey.trim(),
    model: provider.model.trim(),
  };
  if (hasStoredKey) result.apiKeyStored = true;
  const apiKeyEnv = (provider.apiKeyEnv ?? '').trim();
  if (apiKeyEnv) result.apiKeyEnv = apiKeyEnv;
  const models = persistedModelsOf(provider);
  if (models.length > 0) result.models = models;
  const availableModels = persistedAvailableModelsOf(provider);
  if (availableModels.length > 0) result.availableModels = availableModels;
  if (provider.thinking) result.thinking = true;
  if (provider.reasoningEffort) result.reasoningEffort = provider.reasoningEffort;
  if (typeof provider.contextWindow === 'number' && provider.contextWindow > 0) {
    result.contextWindow = Math.floor(provider.contextWindow);
  }
  return result;
}

/** 仅比较会落盘的字段，用于 dirty 判断（不比较 UI 的 key）。 */
function projectionOf(provider: EditorProvider): string {
  return JSON.stringify({
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    apiKeyEnv: provider.apiKeyEnv ?? '',
    model: provider.model,
    models: persistedModelsOf(provider),
    availableModels: persistedAvailableModelsOf(provider),
    thinking: Boolean(provider.thinking),
    reasoningEffort: provider.reasoningEffort ?? '',
    contextWindow: provider.contextWindow ?? null,
  });
}

interface EditorSeed {
  providers: EditorProvider[];
  snapshot: string[];
}

function createEditorSeed(initialProviders: DesktopProvider[]): EditorSeed {
  const bases = initialProviders.length > 0 ? initialProviders : [emptyProvider()];
  const providers = bases.map((provider) => hydrateProvider(provider, nextProviderKey()));
  return { providers, snapshot: providers.map(projectionOf) };
}

/** 服务名称能否作为系统钥匙串的 providerId（仅允许 [A-Za-z0-9._-]+）。 */
function canUseCredentialStore(provider: Pick<EditorProvider, 'name'>): boolean {
  return isValidCredentialProviderId(provider.name.trim());
}

/**
 * 判断服务是否已有“系统钥匙串/后端加密文件”里的密钥：
 * - 凭据接口成功返回时，以实时 stored 列表为准（按当前服务名匹配；改名后旧名下的密钥不再算数）；
 * - 凭据接口不可用/未返回时，退回 YAML 标记 apiKeyStored，避免阻塞旧后端或离线场景。
 */
function hasStoredCredential(
  provider: Pick<EditorProvider, 'name' | 'apiKeyStored'>,
  storedIds: readonly string[],
  credentialsReady: boolean,
): boolean {
  if (!canUseCredentialStore(provider)) return false;
  if (credentialsReady) return storedIds.includes(provider.name.trim());
  return provider.apiKeyStored === true;
}

function validateProviders(
  providers: EditorProvider[],
  hasStoredKey: (provider: EditorProvider) => boolean,
): { index: number; message: string } | null {
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    const label = provider.name.trim() || `服务 ${index + 1}`;
    if (!provider.name.trim()) {
      return { index, message: `服务 ${index + 1}：服务名称不能为空` };
    }
    if (!isHttpUrl(provider.baseUrl.trim())) {
      return { index, message: `服务“${label}”：API 地址需以 http:// 或 https:// 开头` };
    }
    if (
      !provider.apiKey.trim() &&
      !(provider.apiKeyEnv ?? '').trim() &&
      !hasStoredKey(provider)
    ) {
      return { index, message: `服务“${label}”：API Key 不能为空` };
    }
    if (!provider.model.trim()) {
      return { index, message: `服务“${label}”：请选择或填写模型` };
    }
    if (provider.selectedModels.length === 0) {
      return { index, message: `服务“${label}”：请至少勾选一个模型` };
    }
    if (!provider.selectedModels.includes(provider.model.trim())) {
      return { index, message: `服务“${label}”：当前模型需在已勾选的模型中` };
    }
  }
  return null;
}

/** 初始占位服务（无任何配置内容）——添加推荐预设时顺手移除。 */
function isBlankProvider(provider: EditorProvider): boolean {
  return (
    !provider.baseUrl.trim() &&
    !provider.apiKey.trim() &&
    !(provider.apiKeyEnv ?? '').trim() &&
    !provider.model.trim() &&
    provider.availableModels.length === 0 &&
    provider.selectedModels.length === 0
  );
}

/* -------------------------------------------------------------------------- */
/* 模型服务编辑器（模型选择器 + 服务表单）                                       */
/* -------------------------------------------------------------------------- */

interface ModelEditorProps {
  bridge: DesktopBridge;
  initialProviders: DesktopProvider[];
  /** 保存成功并热加载后通知弹窗同步配置快照（不关闭弹窗、不刷新页面）。 */
  onSaved?: (providers: DesktopProvider[]) => void;
}

interface FetchStatus {
  key: string;
  kind: 'ok' | 'error';
  text: string;
}

function ModelEditor({ bridge, initialProviders, onSaved }: ModelEditorProps) {
  const [seed] = useState<EditorSeed>(() => createEditorSeed(initialProviders));
  const [providers, setProviders] = useState<EditorProvider[]>(seed.providers);
  const [snapshot, setSnapshot] = useState<string[]>(seed.snapshot);
  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveOk, setSaveOk] = useState<string | null>(null);
  // 空配置默认落在「推荐预设」，已有供应商则保持原来的「自定义供应商」体验。
  const [editorTab, setEditorTab] = useState<'presets' | 'custom'>(() =>
    initialProviders.length > 0 ? 'custom' : 'presets',
  );
  const [showKey, setShowKey] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fetchingKey, setFetchingKey] = useState<string | null>(null);
  const [fetchStatus, setFetchStatus] = useState<FetchStatus | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [addModelOpen, setAddModelOpen] = useState(false);
  const [addModelValue, setAddModelValue] = useState('');
  const [storedIds, setStoredIds] = useState<string[]>([]);
  const [credentialBackend, setCredentialBackend] = useState<CredentialBackend | null>(null);
  const [credentialAvailable, setCredentialAvailable] = useState(false);
  const [credentialsReady, setCredentialsReady] = useState(false);
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  // 钥匙串内容已变化（移除已保存密钥）但配置尚未保存：让保存按钮可用，以便保存并 reload 生效。
  const [credentialChanged, setCredentialChanged] = useState(false);
  const [removingKey, setRemovingKey] = useState(false);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const addModelInputRef = useRef<HTMLInputElement>(null);

  const selectedProvider = providers[selectedIndex] ?? providers[0];
  const selectedKey = selectedProvider?.key ?? '';
  const selectedFetchStatus = fetchStatus && fetchStatus.key === selectedKey ? fetchStatus : null;
  const fetchingForSelected = fetchingKey !== null && fetchingKey === selectedKey;

  const nameId = `mew-model-${selectedKey}-name`;
  const protocolId = `mew-model-${selectedKey}-protocol`;
  const baseUrlId = `mew-model-${selectedKey}-baseurl`;
  const apiKeyId = `mew-model-${selectedKey}-apikey`;
  const contextId = `mew-model-${selectedKey}-context`;

  const currentProjection = useMemo(() => JSON.stringify(providers.map(projectionOf)), [providers]);
  const dirty =
    activeIndex !== 0 || currentProjection !== JSON.stringify(snapshot) || credentialChanged;
  const isSelectedStored = selectedProvider
    ? hasStoredCredential(selectedProvider, storedIds, credentialsReady)
    : false;
  const selectedNameInvalid = selectedProvider
    ? Boolean(selectedProvider.name.trim()) && !canUseCredentialStore(selectedProvider)
    : false;
  const usesFileFallback = credentialBackend === 'file' || !credentialAvailable;
  const storedStatusText = !credentialsReady
    ? '已保存密钥（系统钥匙串状态未同步），重启/热重载后生效。'
    : usesFileFallback
      ? '已保存到后端加密文件（系统钥匙串不可用），重启/热重载后生效。'
      : '已保存到系统钥匙串，重启/热重载后生效。';
  // 模型选择器只列出每个服务里已勾选的模型（当前模型始终由选择器兜底展示）。
  const pickerProviders = useMemo(
    () =>
      providers.map((provider) => ({
        ...provider,
        availableModels: provider.availableModels.filter((model) =>
          provider.selectedModels.includes(model),
        ),
      })),
    [providers],
  );

  // 点击「...」菜单外部时收起。
  useEffect(() => {
    if (!modelMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (modelMenuRef.current?.contains(event.target as Node)) return;
      setModelMenuOpen(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [modelMenuOpen]);

  // 打开「添加模型」时自动聚焦输入框。
  useEffect(() => {
    if (!addModelOpen) return;
    addModelInputRef.current?.focus();
  }, [addModelOpen]);

  // 读取凭据存储状态（已保存密钥的 providerId 列表；接口绝不返回密钥明文）。
  const refreshCredentials = useCallback(async () => {
    try {
      const info = await listCredentials();
      setStoredIds(info.stored);
      setCredentialBackend(info.backend);
      setCredentialAvailable(info.available);
      setCredentialsReady(true);
      setCredentialsError(null);
    } catch (error) {
      // 凭据接口不可用（旧后端/网络异常）时退回 YAML 标记与旧保存流程，不阻塞编辑。
      setStoredIds([]);
      setCredentialBackend(null);
      setCredentialAvailable(false);
      setCredentialsReady(false);
      setCredentialsError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  // 打开模型服务页时同步一次钥匙串状态。
  useEffect(() => {
    void refreshCredentials();
  }, [refreshCredentials]);

  const clearFeedback = useCallback(() => {
    setSaveError(null);
    setSaveOk(null);
  }, []);

  const updateProvider = useCallback(
    (key: string, updater: (provider: EditorProvider) => EditorProvider) => {
      setProviders((current) =>
        current.map((provider) => (provider.key === key ? updater(provider) : provider)),
      );
    },
    [],
  );

  const patchSelected = useCallback(
    (patch: Partial<DesktopProvider>) => {
      if (!selectedProvider) return;
      const key = selectedProvider.key;
      updateProvider(key, (provider) => ({ ...provider, ...patch }));
      clearFeedback();
      if ('baseUrl' in patch || 'apiKey' in patch || 'protocol' in patch) {
        setFetchStatus((current) => (current?.key === key ? null : current));
      }
    },
    [clearFeedback, selectedProvider, updateProvider],
  );

  const selectProvider = useCallback(
    (index: number) => {
      setSelectedIndex(index);
      setShowKey(false);
      setPickerOpen(false);
      setModelMenuOpen(false);
      setAddModelOpen(false);
      setAddModelValue('');
      clearFeedback();
    },
    [clearFeedback],
  );

  const addProvider = useCallback(() => {
    if (saving) return;
    const created = hydrateProvider(emptyProvider(), nextProviderKey());
    setProviders((current) => [...current, created]);
    setSelectedIndex(providers.length);
    setShowKey(false);
    setPickerOpen(false);
    setModelMenuOpen(false);
    setAddModelOpen(false);
    setAddModelValue('');
    setFetchStatus(null);
    clearFeedback();
  }, [clearFeedback, providers.length, saving]);

  const removeProvider = useCallback(
    (index: number) => {
      if (providers.length <= 1 || saving) return;
      const next = providers.filter((_, current) => current !== index);
      let nextActive = activeIndex;
      if (index < nextActive) nextActive -= 1;
      else if (index === nextActive) nextActive = Math.min(nextActive, next.length - 1);
      let nextSelected = selectedIndex;
      if (index < nextSelected) nextSelected -= 1;
      else if (index === nextSelected) nextSelected = Math.min(index, next.length - 1);
      setProviders(next);
      setActiveIndex(nextActive);
      setSelectedIndex(nextSelected);
      setShowKey(false);
      setPickerOpen(false);
      setModelMenuOpen(false);
      setAddModelOpen(false);
      setAddModelValue('');
      setFetchStatus(null);
      clearFeedback();
    },
    [activeIndex, clearFeedback, providers, saving, selectedIndex],
  );

  const setSelectedAsActive = useCallback(() => {
    if (saving || !selectedProvider || selectedIndex === activeIndex) return;
    setActiveIndex(selectedIndex);
    clearFeedback();
  }, [activeIndex, clearFeedback, saving, selectedIndex, selectedProvider]);

  /**
   * 模型选择器里选中某个模型：写回所属服务，并把该服务设为当前服务——选中的模型即当前模型，
   * 保存时会连同所属服务排在第一位热加载生效。
   */
  const pickModel = useCallback(
    (providerKey: string, modelId: string) => {
      const index = providers.findIndex((provider) => provider.key === providerKey);
      if (index < 0) return;
      updateProvider(providerKey, (provider) => ({
        ...provider,
        model: modelId,
        availableModels: uniqueModels(provider.availableModels, [provider.model, modelId]),
        // 从选择器里选中的模型一定是已勾选启用的；若此前被清空，会自动重新勾上。
        selectedModels: uniqueModels(provider.selectedModels, [modelId]),
      }));
      setSelectedIndex(index);
      setActiveIndex(index);
      setShowKey(false);
      setPickerOpen(false);
      setModelMenuOpen(false);
      clearFeedback();
    },
    [clearFeedback, providers, updateProvider],
  );

  /** 手动添加模型到当前编辑中的服务：加入列表并勾选；该服务还没有当前模型时顺手设为当前。 */
  const addManualModel = useCallback(
    (modelId: string) => {
      if (!selectedProvider) return;
      const value = modelId.trim();
      if (!value) return;
      updateProvider(selectedProvider.key, (provider) => {
        const currentSelected = provider.selectedModels.includes(provider.model);
        const nextModel = provider.model.trim() === '' || !currentSelected ? value : provider.model;
        return {
          ...provider,
          availableModels: uniqueModels(provider.availableModels, [provider.model, value]),
          selectedModels: uniqueModels(provider.selectedModels, [value]),
          model: nextModel,
        };
      });
      clearFeedback();
    },
    [clearFeedback, selectedProvider, updateProvider],
  );

  /** 模型列表行复选框：勾选/取消。取消当前模型时，若还有其它已选模型则自动切换当前模型。 */
  const toggleModel = useCallback(
    (providerKey: string, modelId: string, checked: boolean) => {
      updateProvider(providerKey, (provider) => {
        if (checked) {
          const selected = uniqueModels(provider.selectedModels, [modelId]);
          const currentSelected = provider.selectedModels.includes(provider.model);
          const nextModel = provider.model.trim() === '' || !currentSelected ? modelId : provider.model;
          return {
            ...provider,
            availableModels: uniqueModels(provider.availableModels, [provider.model, modelId]),
            selectedModels: selected,
            model: nextModel,
          };
        }
        const selected = provider.selectedModels.filter((item) => item !== modelId);
        const nextModel =
          provider.model === modelId ? (selected[0] ?? provider.model) : provider.model;
        return { ...provider, selectedModels: selected, model: nextModel };
      });
      clearFeedback();
    },
    [clearFeedback, updateProvider],
  );

  /** 全选：勾选列表里的全部模型（含当前模型）。 */
  const selectAllModels = useCallback(() => {
    if (!selectedProvider) return;
    updateProvider(selectedProvider.key, (provider) => {
      const available = uniqueModels(provider.availableModels, [provider.model]);
      const selected = uniqueModels(available, provider.selectedModels);
      const nextModel = selected.includes(provider.model) ? provider.model : (selected[0] ?? provider.model);
      return { ...provider, availableModels: available, selectedModels: selected, model: nextModel };
    });
    setModelMenuOpen(false);
    clearFeedback();
  }, [clearFeedback, selectedProvider, updateProvider]);

  /** 清空：取消勾选全部模型；当前模型字段保留，但需重新勾选才能保存。 */
  const clearModels = useCallback(() => {
    if (!selectedProvider) return;
    updateProvider(selectedProvider.key, (provider) => ({ ...provider, selectedModels: [] }));
    setModelMenuOpen(false);
    clearFeedback();
  }, [clearFeedback, selectedProvider, updateProvider]);

  const handleContextWindow = useCallback(
    (raw: string) => {
      if (raw.trim() === '') {
        patchSelected({ contextWindow: undefined });
        return;
      }
      const parsed = Number(raw);
      patchSelected({
        contextWindow: Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined,
      });
    },
    [patchSelected],
  );

  async function handleFetchModels() {
    if (!selectedProvider || fetchingKey !== null) return;
    const target = selectedProvider;
    const baseUrl = target.baseUrl.trim();
    const apiKey = target.apiKey.trim();
    if (!baseUrl || !isHttpUrl(baseUrl)) {
      setFetchStatus({
        key: target.key,
        kind: 'error',
        text: '请先填写合法的 API 地址（以 http:// 或 https:// 开头）',
      });
      return;
    }
    if (!apiKey) {
      setFetchStatus({ key: target.key, kind: 'error', text: '请先填写 API Key，再获取模型列表' });
      return;
    }
    if (!bridge.fetchModels) {
      setFetchStatus({ key: target.key, kind: 'error', text: '当前桌面壳不支持自动获取模型列表' });
      return;
    }
    setFetchingKey(target.key);
    setFetchStatus(null);
    clearFeedback();
    try {
      const result: FetchModelsResult = await bridge.fetchModels({
        baseUrl,
        apiKey,
        protocol: target.protocol,
      });
      if (!result?.ok) {
        setFetchStatus({ key: target.key, kind: 'error', text: result?.error || '获取模型列表失败' });
        return;
      }
      const returned = Array.isArray(result.models)
        ? result.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '')
        : [];
      updateProvider(target.key, (provider) => {
        // 远端新出现的模型默认勾选（沿用此前行为）；已保存/手动添加但远端未返回的模型保留原勾选状态；
        // 当前模型始终保留在列表与勾选中。
        const fresh = returned.filter((model) => !provider.availableModels.includes(model));
        return {
          ...provider,
          availableModels: uniqueModels(returned, provider.availableModels, [provider.model]),
          selectedModels: uniqueModels(provider.selectedModels, fresh, [provider.model]),
        };
      });
      setFetchStatus({ key: target.key, kind: 'ok', text: `已获取 ${returned.length} 个模型` });
    } catch (error) {
      setFetchStatus({
        key: target.key,
        kind: 'error',
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setFetchingKey((current) => (current === target.key ? null : current));
    }
  }

  function handleReset() {
    if (saving) return;
    const restored = seed.providers.map((provider) => ({
      ...provider,
      availableModels: [...provider.availableModels],
      selectedModels: [...provider.selectedModels],
    }));
    setProviders(restored);
    setActiveIndex(0);
    setSelectedIndex(0);
    setShowKey(false);
    setPickerOpen(false);
    setModelMenuOpen(false);
    setAddModelOpen(false);
    setAddModelValue('');
    setFetchingKey(null);
    setFetchStatus(null);
    clearFeedback();
    // 已删除的钥匙串密钥无法通过「重置」恢复，仅重新同步当前钥匙串状态。
    void refreshCredentials();
  }

  async function handleRemoveStoredKey() {
    if (!selectedProvider || removingKey || saving) return;
    const name = selectedProvider.name.trim();
    if (!canUseCredentialStore(selectedProvider)) return;
    clearFeedback();
    setRemovingKey(true);
    try {
      const result = await deleteCredential(name);
      setStoredIds(result.stored);
      setCredentialBackend(result.backend);
      setCredentialAvailable(result.available);
      setCredentialsReady(true);
      setCredentialChanged(true);
      const location =
        result.backend === 'file' || !result.available ? '后端加密文件' : '系统钥匙串';
      if (result.deleted) {
        setSaveOk(
          `已从${location}移除「${name}」的密钥。` +
            ((selectedProvider.apiKeyEnv ?? '').trim()
              ? '当前仍可通过 API Key 环境变量提供密钥；点击「保存更改」以重新加载配置。'
              : '若未填写新的 API Key 或 API Key 环境变量，请补填后点击「保存更改」；否则重新加载配置会因缺少密钥而失败。'),
        );
      } else {
        setSaveOk('钥匙串中没有该服务的已保存密钥，状态已同步。');
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setRemovingKey(false);
    }
  }

  async function handleSave() {
    if (saving) return;
    clearFeedback();
    setPickerOpen(false);
    if (providers.length === 0) {
      setSaveError('至少需要一个模型服务');
      return;
    }
    const isStored = (provider: EditorProvider): boolean =>
      hasStoredCredential(provider, storedIds, credentialsReady);
    const invalid = validateProviders(providers, isStored);
    if (invalid) {
      setSelectedIndex(invalid.index);
      setFetchStatus(null);
      setSaveError(invalid.message);
      return;
    }
    if (!bridge.saveConfig) {
      setSaveError('当前桌面壳不支持保存配置，请更新桌面端或打开独立配置窗口。');
      return;
    }
    const active = providers[activeIndex] ?? providers[0];
    // 当前服务排到第一位：后端与桌面壳都以第一个服务作为默认使用。
    const orderedRaw = [active, ...providers.filter((provider) => provider.key !== active.key)];
    // 新填写的 Key 且服务名可作为钥匙串标识 → 先 PUT 到钥匙串，成功后配置里不落明文。
    const willStore = (provider: EditorProvider): boolean =>
      provider.apiKey.trim() !== '' && canUseCredentialStore(provider);
    const ordered = orderedRaw.map((provider) =>
      toPersistedProvider(provider, willStore(provider) || isStored(provider)),
    );
    // 非法名称无法作为钥匙串标识：按旧行为明文写入 YAML，保存成功后在提示里警告。
    const plaintextFallback = orderedRaw
      .filter((provider) => provider.apiKey.trim() !== '' && !canUseCredentialStore(provider))
      .map((provider) => provider.name.trim());
    setSaving(true);
    try {
      let nextStored = [...storedIds];
      for (const provider of orderedRaw) {
        if (!willStore(provider)) continue;
        const name = provider.name.trim();
        const stored = await putCredential(name, provider.apiKey.trim());
        nextStored = stored.stored;
        setStoredIds(stored.stored);
        if (!nextStored.includes(name)) {
          setSaving(false);
          setSaveError(`服务“${name}”的 API Key 未能写入系统钥匙串，已中止保存，请重试。`);
          return;
        }
      }
      const result = await bridge.saveConfig(ordered);
      if (!result?.ok) {
        setSaving(false);
        setSaveError(result?.error || '保存失败，请检查配置后重试');
        return;
      }
      // 热加载成功后以后端回报的生效模型为准（通常与首个服务的 model 一致）。
      const effectiveModel =
        typeof result.model === 'string' && result.model.trim() ? result.model.trim() : '';
      const savedPersisted = ordered.map((provider, index) =>
        index === 0 && effectiveModel && provider.model !== effectiveModel
          ? {
              ...provider,
              model: effectiveModel,
              models: uniqueModels(provider.models, [effectiveModel]),
              availableModels: uniqueModels(provider.availableModels, provider.models, [effectiveModel]),
            }
          : provider,
      );
      const savedProviders = savedPersisted.map((provider) =>
        hydrateProvider(provider, nextProviderKey()),
      );
      setProviders(savedProviders);
      setActiveIndex(0);
      setSelectedIndex(0);
      setSnapshot(savedProviders.map(projectionOf));
      setStoredIds(nextStored);
      setCredentialChanged(false);
      setFetchingKey(null);
      setFetchStatus(null);
      setSaving(false);
      setSaveOk(
        (result.restartRequired
          ? '已保存，后端正在重启以应用新协议…'
          : '已保存并生效') +
          (plaintextFallback.length > 0
            ? `；服务「${plaintextFallback.join('、')}」名称含不支持字符，无法作为钥匙串标识，API Key 已按旧方式明文保存在本机配置文件，建议改用字母、数字、点、下划线和连字符命名。`
            : ''),
      );
      onSaved?.(savedPersisted);
    } catch (error) {
      setSaving(false);
      setSaveError(error instanceof Error ? error.message : String(error));
    }
  }

  const switchEditorTab = useCallback(
    (next: 'presets' | 'custom') => {
      if (next === editorTab) return;
      setEditorTab(next);
      clearFeedback();
      setPickerOpen(false);
      setModelMenuOpen(false);
      setAddModelOpen(false);
      setFetchStatus(null);
    },
    [clearFeedback, editorTab],
  );

  /**
   * 推荐预设「添加供应商」：只写入编辑态 providers（含 apiKeyEnv），移除空占位，
   * 新服务排到首位并设为当前，切到「自定义供应商」并选中，提示用户确认后点「保存更改」。
   * 不调用 saveConfig——真正落盘仍走 handleSave。
   */
  const handlePresetAdd = useCallback(
    (input: PresetSubmission) => {
      if (saving) return;
      clearFeedback();
      const { preset } = input;
      const baseUrl = input.baseUrl.trim();
      if (!isHttpUrl(baseUrl)) {
        setSaveError('API 地址需以 http:// 或 https:// 开头');
        return;
      }
      const models = uniqueModels(input.models);
      if (models.length === 0) {
        setSaveError('请至少勾选一个模型');
        return;
      }
      // 默认模型仍在勾选列表里就用它，否则用勾选列表里的第一个。
      const model = models.includes(preset.defaultModel) ? preset.defaultModel : models[0];
      const apiKey = input.apiKey.trim();
      const keyEnv = preset.keyEnv.trim();
      const normalized = normalizeBaseUrl(baseUrl);
      const existing = providers.find(
        (provider) => provider.baseUrl.trim() && normalizeBaseUrl(provider.baseUrl) === normalized,
      );
      const created: EditorProvider = {
        key: existing?.key ?? nextProviderKey(),
        name: existing?.name.trim() || preset.name.trim() || preset.label.trim() || '新服务',
        protocol: 'openai-compat',
        baseUrl,
        // 已有同 Base URL 的服务且 Key 留空时沿用旧 Key；否则以本次填写为准。
        apiKey: apiKey || existing?.apiKey || '',
        apiKeyEnv: keyEnv || existing?.apiKeyEnv || '',
        ...(existing?.apiKeyStored ? { apiKeyStored: true } : {}),
        model,
        thinking: false,
        reasoningEffort: existing?.reasoningEffort,
        contextWindow: existing?.contextWindow,
        availableModels: models,
        selectedModels: models,
      };
      const rest = providers.filter(
        (provider) => provider.key !== created.key && !isBlankProvider(provider),
      );
      setProviders([created, ...rest]);
      setActiveIndex(0);
      setSelectedIndex(0);
      setShowKey(false);
      setPickerOpen(false);
      setModelMenuOpen(false);
      setAddModelOpen(false);
      setAddModelValue('');
      setFetchingKey(null);
      setFetchStatus(null);
      setSaveOk(
        existing
          ? `已更新「${preset.label}」，请确认 API Key 后点击「保存更改」。`
          : `已添加「${preset.label}」，请确认 API Key 后点击「保存更改」。`,
      );
      setEditorTab('custom');
    },
    [clearFeedback, providers, saving],
  );

  const focusConfigure = useCallback(() => {
    setPickerOpen(false);
    const node = document.getElementById(contextId) ?? document.getElementById(baseUrlId) ?? document.getElementById(nameId);
    if (node) {
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' });
      node.focus();
    }
  }, [baseUrlId, contextId, nameId]);

  if (!selectedProvider) return null;

  const activeIsSelected = selectedIndex === activeIndex;
  const modelCandidates = uniqueModels(selectedProvider.availableModels, [selectedProvider.model]);
  const selectedModelSet = new Set(selectedProvider.selectedModels);

  return (
    <div className="mew-model-editor-wrap" data-testid="settings-model-editor">
      <div className="mew-model-tabs" role="tablist" aria-label="模型服务配置方式">
        <button
          type="button"
          role="tab"
          id="mew-model-tab-presets"
          aria-selected={editorTab === 'presets'}
          className={`mew-model-tab${editorTab === 'presets' ? ' is-active' : ''}`}
          data-testid="model-tab-presets"
          onClick={() => switchEditorTab('presets')}
        >
          推荐预设
        </button>
        <button
          type="button"
          role="tab"
          id="mew-model-tab-custom"
          aria-selected={editorTab === 'custom'}
          className={`mew-model-tab${editorTab === 'custom' ? ' is-active' : ''}`}
          data-testid="model-tab-custom"
          onClick={() => switchEditorTab('custom')}
        >
          自定义供应商
        </button>
      </div>
      {editorTab === 'presets' ? (
        <PresetGallery
          existingProviders={providers.map((provider) => ({
            ...provider,
            apiKeyStored: hasStoredCredential(provider, storedIds, credentialsReady),
          }))}
          fetchModels={bridge.fetchModels}
          saving={saving}
          saveError={saveError}
          saveOk={saveOk}
          onClearFeedback={clearFeedback}
          onSubmit={handlePresetAdd}
        />
      ) : (
        <>
          <div className="mew-model-editor">
            <aside className="mew-model-providers" aria-label="模型服务列表">
          <div className="mew-model-provider-list" data-testid="settings-provider-list">
            {providers.map((provider, index) => {
              const isActive = index === activeIndex;
              const isSelected = index === selectedIndex;
              const displayName = provider.name.trim() || '未命名服务';
              return (
                <div
                  key={provider.key}
                  className={`mew-model-provider${isSelected ? ' is-selected' : ''}`}
                  data-testid="settings-provider-item"
                  data-index={index}
                  data-active={isActive ? 'true' : 'false'}
                  data-selected={isSelected ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    className="mew-model-provider-main"
                    aria-pressed={isSelected}
                    onClick={() => selectProvider(index)}
                  >
                    <span className="mew-model-provider-top">
                      <span className="mew-model-provider-name">{displayName}</span>
                      {isActive && (
                        <span
                          className="mew-model-provider-current"
                          data-testid="settings-provider-current"
                        >
                          当前
                        </span>
                      )}
                    </span>
                    <span className="mew-model-provider-sub">
                      {protocolShortLabel(provider.protocol)} · {provider.baseUrl.trim() || '未填写地址'}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="mew-model-provider-del"
                    data-testid="settings-provider-delete"
                    data-index={index}
                    aria-label={`删除 ${displayName}`}
                    title="删除服务"
                    disabled={providers.length <= 1 || saving}
                    onClick={() => removeProvider(index)}
                  >
                    <Trash2 size={13} strokeWidth={1.9} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="mew-model-add"
            data-testid="settings-provider-add"
            onClick={addProvider}
            disabled={saving}
          >
            <Plus size={13} strokeWidth={2} aria-hidden="true" />
            <span>添加模型服务</span>
          </button>
        </aside>

        <div className="mew-model-form" data-testid="settings-model-form">
          <div className="mew-model-form-head">
            <div className="mew-model-form-title-row">
              <h4 className="mew-model-form-title">{selectedProvider.name.trim() || '未命名服务'}</h4>
              <button
                type="button"
                className={`mew-btn mew-model-set-active${activeIsSelected ? ' is-current' : ''}`}
                data-testid="settings-set-active"
                onClick={setSelectedAsActive}
                disabled={saving || activeIsSelected}
                title="保存后，当前服务会排在第一位并作为默认模型服务"
              >
                {activeIsSelected ? '当前服务' : '设为当前服务'}
              </button>
            </div>
            <p className="mew-model-form-hint">
              第一个服务为当前使用；保存后热加载生效，无需重启应用。API Key 优先保存到系统钥匙串（不可用时写入后端加密文件），不会写入日志；重启应用后仍生效，热重载后生效。
            </p>
          </div>

          <div className="mew-model-grid">
            <div className="mew-field">
              <label className="mew-field-label" htmlFor={nameId}>
                服务名称
              </label>
              <input
                id={nameId}
                className="mew-input"
                type="text"
                data-testid="settings-field-name"
                value={selectedProvider.name}
                placeholder="例如：Reasonix"
                spellCheck={false}
                autoComplete="off"
                disabled={saving}
                onChange={(event) => patchSelected({ name: event.target.value })}
              />
              <span className="mew-field-hint" data-testid="settings-name-hint">
                {selectedNameInvalid
                  ? '服务名称仅支持字母、数字、点、下划线和连字符（. _ -）；当前名称无法作为系统钥匙串标识，保存时 API Key 将按旧方式以明文写入本机配置文件。'
                  : '仅支持字母、数字、点、下划线和连字符（. _ -），用作系统钥匙串标识。'}
              </span>
            </div>
            <div className="mew-field">
              <label className="mew-field-label" htmlFor={protocolId}>
                API 格式
              </label>
              <select
                id={protocolId}
                className="mew-input mew-select"
                data-testid="settings-field-protocol"
                value={selectedProvider.protocol}
                aria-label="API 格式"
                disabled={saving}
                onChange={(event) =>
                  patchSelected({ protocol: event.target.value as DesktopProvider['protocol'] })
                }
              >
                {PROTOCOLS.map((protocol) => (
                  <option key={protocol.value} value={protocol.value}>
                    {protocol.label}
                  </option>
                ))}
              </select>
              <span className="mew-field-hint" data-testid="settings-protocol-label">
                {protocolLabel(selectedProvider.protocol)}
              </span>
            </div>
          </div>

          <div className="mew-field">
            <label className="mew-field-label" htmlFor={baseUrlId}>
              API 地址
            </label>
            <input
              id={baseUrlId}
              className="mew-input"
              type="url"
              data-testid="settings-field-baseurl"
              value={selectedProvider.baseUrl}
              placeholder={baseUrlPlaceholder(selectedProvider.protocol)}
              spellCheck={false}
              autoComplete="off"
              disabled={saving}
              onChange={(event) => patchSelected({ baseUrl: event.target.value })}
            />
            <span className="mew-field-hint" data-testid="settings-baseurl-hint">
              {baseUrlHint(selectedProvider.protocol)}
            </span>
          </div>

          <div className="mew-field">
            <label className="mew-field-label" htmlFor={apiKeyId}>
              API Key
            </label>
            <div className="mew-secret-input">
              <input
                id={apiKeyId}
                className="mew-input"
                type={showKey ? 'text' : 'password'}
                data-testid="settings-field-apikey"
                value={selectedProvider.apiKey}
                placeholder="sk-…"
                spellCheck={false}
                autoComplete="off"
                disabled={saving}
                onChange={(event) => patchSelected({ apiKey: event.target.value })}
              />
              <button
                type="button"
                className="mew-secret-toggle"
                data-testid="settings-toggle-apikey"
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                aria-pressed={showKey}
                title={showKey ? '隐藏 API Key' : '显示 API Key'}
                onClick={() => setShowKey((visible) => !visible)}
              >
                {showKey ? (
                  <EyeOff size={14} strokeWidth={1.9} aria-hidden="true" />
                ) : (
                  <Eye size={14} strokeWidth={1.9} aria-hidden="true" />
                )}
              </button>
            </div>
            <span className="mew-field-hint" data-testid="settings-apikey-hint">
              {isSelectedStored
                ? '该服务的密钥已由凭据存储托管，输入框留空即可；填写新值并保存会覆盖已保存密钥。'
                : selectedProvider.apiKey.trim()
                  ? `保存后密钥会存入${usesFileFallback ? '后端加密文件' : '系统钥匙串'}，不会写入日志或明文配置。`
                  : (selectedProvider.apiKeyEnv ?? '').trim()
                    ? `留空时后端读取环境变量 ${selectedProvider.apiKeyEnv!.trim()}；也可填写密钥以存入${usesFileFallback ? '后端加密文件' : '系统钥匙串'}。`
                    : '必填；保存后密钥会存入系统钥匙串，不会写入日志或明文配置。'}
            </span>
            {isSelectedStored && (
              <div className="mew-credential-row" data-testid="settings-credential-row">
                <span className="mew-field-hint" data-testid="settings-stored-key-status">
                  {storedStatusText}
                </span>
                <button
                  type="button"
                  className="mew-btn mew-btn-ghost mew-credential-remove"
                  data-testid="settings-remove-stored-key"
                  disabled={saving || removingKey}
                  onClick={() => void handleRemoveStoredKey()}
                >
                  {removingKey ? '移除中…' : '移除已保存密钥'}
                </button>
              </div>
            )}
            {credentialsError && (
              <span
                className="mew-field-hint mew-credential-warning"
                data-testid="settings-credentials-error"
              >
                无法读取系统钥匙串状态（{credentialsError}）；保存时若无法写入凭据存储将中止保存，不会回退明文，请确认后端正在运行。
              </span>
            )}
          </div>

          <div className="mew-field">
            <label className="mew-field-label" htmlFor={`mew-model-${selectedKey}-apikey-env`}>
              密钥环境变量（可选）
            </label>
            <input
              id={`mew-model-${selectedKey}-apikey-env`}
              className="mew-input"
              type="text"
              data-testid="settings-field-apikey-env"
              value={selectedProvider.apiKeyEnv ?? ''}
              placeholder="例如 DEEPSEEK_API_KEY"
              spellCheck={false}
              autoComplete="off"
              disabled={saving}
              onChange={(event) => patchSelected({ apiKeyEnv: event.target.value })}
            />
            <span className="mew-field-hint">
              API Key 留空时后端读取该环境变量；钥匙串中已保存的密钥优先于该环境变量，两者填其一即可；密钥不会写入日志。
            </span>
          </div>

          <div className="mew-model-section mew-models-section" data-testid="settings-model-list-section">
            <div className="mew-models-head">
              <div className="mew-models-head-main">
                <span className="mew-field-label">模型列表</span>
                <span className="mew-models-count" data-testid="settings-model-selected-count">
                  已选择 {selectedProvider.selectedModels.length} 个
                </span>
              </div>
              <div className="mew-models-actions">
                <button
                  type="button"
                  className="mew-models-icon-btn"
                  data-testid="settings-fetch-models"
                  aria-label={fetchingForSelected ? '正在刷新模型列表' : '刷新模型列表'}
                  title={fetchingForSelected ? '正在刷新模型列表' : '刷新模型列表'}
                  onClick={() => void handleFetchModels()}
                  disabled={fetchingKey !== null || saving}
                >
                  {fetchingForSelected ? (
                    <LoaderCircle size={14} className="mew-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="mew-btn mew-models-add-btn"
                  data-testid="settings-add-model"
                  onClick={() => {
                    setModelMenuOpen(false);
                    setAddModelOpen((open) => !open);
                    setAddModelValue('');
                  }}
                  disabled={saving}
                >
                  <Plus size={13} strokeWidth={2} aria-hidden="true" />
                  <span>添加模型</span>
                </button>
                <div className="mew-models-menu" ref={modelMenuRef}>
                  <button
                    type="button"
                    className="mew-models-icon-btn"
                    data-testid="settings-models-more"
                    aria-label="模型列表操作"
                    aria-haspopup="menu"
                    aria-expanded={modelMenuOpen}
                    title="模型列表操作"
                    onClick={() => setModelMenuOpen((open) => !open)}
                    disabled={saving}
                  >
                    <MoreHorizontal size={16} strokeWidth={1.9} aria-hidden="true" />
                  </button>
                  {modelMenuOpen && (
                    <div
                      className="mew-models-menu-pop"
                      role="menu"
                      aria-label="模型列表操作"
                      data-testid="settings-models-menu"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="settings-models-select-all"
                        onClick={selectAllModels}
                      >
                        <Check size={13} strokeWidth={2} aria-hidden="true" />
                        <span>全选</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="settings-models-clear"
                        onClick={clearModels}
                      >
                        <X size={13} strokeWidth={2} aria-hidden="true" />
                        <span>清空</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
            {addModelOpen && (
              <form
                className="mew-models-add"
                data-testid="settings-add-model-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const value = addModelValue.trim();
                  if (!value) return;
                  addManualModel(value);
                  setAddModelValue('');
                  setAddModelOpen(false);
                }}
              >
                <input
                  ref={addModelInputRef}
                  className="mew-input mew-models-add-input"
                  data-testid="settings-add-model-input"
                  value={addModelValue}
                  placeholder="输入模型 ID，例如 deepseek-v4.1-flash-1017"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={saving}
                  onChange={(event) => setAddModelValue(event.target.value)}
                  onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      setAddModelOpen(false);
                      setAddModelValue('');
                    }
                  }}
                />
                <button
                  type="submit"
                  className="mew-btn mew-btn-primary mew-models-add-confirm"
                  data-testid="settings-add-model-confirm"
                  disabled={saving || addModelValue.trim() === ''}
                >
                  添加
                </button>
                <button
                  type="button"
                  className="mew-btn mew-models-add-cancel"
                  onClick={() => {
                    setAddModelOpen(false);
                    setAddModelValue('');
                  }}
                >
                  取消
                </button>
              </form>
            )}
            {selectedFetchStatus && (
              <p
                className={`mew-model-fetch-status${selectedFetchStatus.kind === 'error' ? ' is-error' : ''}`}
                data-testid="settings-fetch-status"
                role="status"
              >
                {selectedFetchStatus.kind === 'ok' ? (
                  <Check size={12} strokeWidth={2} aria-hidden="true" />
                ) : (
                  <CircleAlert size={12} strokeWidth={1.9} aria-hidden="true" />
                )}
                <span>{selectedFetchStatus.text}</span>
              </p>
            )}
            {modelCandidates.length === 0 ? (
              <div className="mew-models-empty" data-testid="settings-models-empty">
                还没有模型。点击刷新从服务端获取，或添加模型 ID。
              </div>
            ) : (
              <div
                className="mew-models-list"
                role="group"
                aria-label="模型列表"
                data-testid="settings-model-list"
              >
                {modelCandidates.map((model) => {
                  const checked = selectedModelSet.has(model);
                  const isCurrent = model === selectedProvider.model;
                  return (
                    <label
                      key={model}
                      className={`mew-models-row${checked ? ' is-checked' : ''}${isCurrent ? ' is-current' : ''}`}
                      data-testid="settings-model-row"
                      data-model={model}
                    >
                      <input
                        type="checkbox"
                        className="mew-models-check"
                        data-testid="settings-model-check"
                        checked={checked}
                        disabled={saving}
                        onChange={(event) => toggleModel(selectedProvider.key, model, event.target.checked)}
                      />
                      <span className="mew-models-name" title={model}>
                        {model}
                      </span>
                      <span className="mew-models-badges">
                        {isCurrent && <span className="mew-models-current-badge">当前</span>}
                        {selectedProvider.contextWindow ? (
                          <span
                            className="mew-models-badge"
                            title={`上下文窗口 ${selectedProvider.contextWindow.toLocaleString()} tokens`}
                          >
                            {formatContextWindow(selectedProvider.contextWindow)}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="mew-models-picker-row">
              <span className="mew-models-picker-label">当前模型</span>
              <ModelPicker
                providers={pickerProviders}
                selectedProviderKey={selectedProvider.key}
                currentModel={selectedProvider.model}
                open={pickerOpen}
                onOpenChange={setPickerOpen}
                onSelect={pickModel}
                onAddManual={addManualModel}
                onConfigure={focusConfigure}
                disabled={saving}
              />
            </div>
            <span className="mew-model-picker-hint">
              勾选的模型会保存在配置里，并出现在“当前模型”选择器中；取消当前模型时会自动切到下一个已勾选模型，清空后需重新勾选才能保存。
            </span>
          </div>

          <div className="mew-model-advanced">
            <div className="mew-model-advanced-title">高级</div>
            <label className="mew-model-adv-check">
              <input
                type="checkbox"
                data-testid="settings-field-thinking"
                checked={Boolean(selectedProvider.thinking)}
                disabled={saving}
                onChange={(event) => patchSelected({ thinking: event.target.checked })}
              />
              <span>
                <span className="mew-model-adv-label">思考模式</span>
                <span className="mew-model-adv-desc">请求时启用思考/推理参数（取决于服务端支持）。</span>
              </span>
            </label>
            <div className="mew-field mew-field-reasoning">
              <label className="mew-field-label" htmlFor={`${selectedProvider.key}-reasoning`}>
                推理等级
              </label>
              <select
                id={`${selectedProvider.key}-reasoning`}
                className="mew-input mew-select"
                data-testid="settings-field-reasoning"
                value={selectedProvider.reasoningEffort ?? ''}
                disabled={saving}
                onChange={(event) =>
                  patchSelected({
                    reasoningEffort: (event.target.value || undefined) as
                      | DesktopProvider['reasoningEffort']
                      | undefined,
                  })
                }
              >
                {REASONING_EFFORT_CHOICES.map((choice) => (
                  <option key={choice.value || 'default'} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
              <span className="mew-field-hint">
                DeepSeek 等 OpenAI 兼容接口会发送 reasoning_effort=low/medium/high；默认不发送，
                由模型默认（DeepSeek 通常为 high）。可在输入框的模型菜单里临时切换。
              </span>
            </div>
            <div className="mew-field mew-field-context">
              <label className="mew-field-label" htmlFor={contextId}>
                上下文窗口
              </label>
              <input
                id={contextId}
                className="mew-input"
                type="number"
                min={0}
                step={1024}
                inputMode="numeric"
                data-testid="settings-field-context"
                value={selectedProvider.contextWindow ?? ''}
                placeholder="自动按模型推断"
                disabled={saving}
                onChange={(event) => handleContextWindow(event.target.value)}
              />
              <span className="mew-field-hint">可选；留空或 0 表示由后端按模型自动推断。</span>
            </div>
          </div>
        </div>
          </div>

          <div className="mew-model-actions">
        <div className="mew-model-action-status" data-testid="settings-model-status" aria-live="polite">
          {saveError ? (
            <span className="mew-model-error" data-testid="settings-model-error" role="alert">
              <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>{saveError}</span>
            </span>
          ) : saveOk ? (
            <span
              className="mew-model-ok"
              data-testid="settings-model-saved"
              data-state={saveOk.includes('正在重启') ? 'restarting' : 'active'}
              role="status"
            >
              <Check size={13} strokeWidth={2} aria-hidden="true" />
              <span>{saveOk}</span>
            </span>
          ) : null}
        </div>
        <div className="mew-model-action-buttons">
          <button
            type="button"
            className="mew-btn mew-settings-secondary"
            data-testid="settings-reset"
            onClick={handleReset}
            disabled={!dirty || saving}
          >
            重置
          </button>
          <button
            type="button"
            className="mew-btn mew-settings-primary"
            data-testid="settings-save"
            onClick={() => void handleSave()}
            disabled={!dirty || saving || providers.length === 0}
          >
            {saving && <LoaderCircle size={13} className="mew-spin" aria-hidden="true" />}
            <span>{saving ? '保存中…' : '保存更改'}</span>
          </button>
        </div>
      </div>
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 模型服务加载 / 错误 / 浏览器回退                                             */
/* -------------------------------------------------------------------------- */

function ModelLoading() {
  return (
    <div className="mew-model-state" data-testid="settings-model-loading" role="status">
      <div className="mew-model-state-card">
        <LoaderCircle
          size={16}
          className="mew-model-state-icon mew-spin"
          strokeWidth={1.9}
          aria-hidden="true"
        />
        <div className="mew-model-state-body">
          <span className="mew-model-state-title">正在读取模型服务配置…</span>
          <span className="mew-model-state-desc">
            从本机 ~/.mewcode/config.yaml 读取服务列表与日志目录。
          </span>
        </div>
      </div>
    </div>
  );
}

function ModelLoadError({
  error,
  bridge,
  onRetry,
}: {
  error: string;
  bridge?: DesktopBridge;
  onRetry: () => void;
}) {
  return (
    <div className="mew-model-state" data-testid="settings-model-load-error">
      <div className="mew-model-state-card">
        <CircleAlert
          size={16}
          className="mew-model-state-icon is-error"
          strokeWidth={1.9}
          aria-hidden="true"
        />
        <div className="mew-model-state-body">
          <span className="mew-model-state-title">读取模型服务配置失败</span>
          <span className="mew-model-state-desc">{error}</span>
        </div>
      </div>
      <div className="mew-model-state-actions">
        <button
          type="button"
          className="mew-btn mew-settings-secondary"
          data-testid="settings-model-retry"
          onClick={onRetry}
        >
          <RefreshCw size={13} strokeWidth={1.9} aria-hidden="true" />
          <span>重试</span>
        </button>
        {bridge?.openSetup && (
          <button
            type="button"
            className="mew-btn mew-settings-secondary"
            data-testid="settings-model-open-setup"
            onClick={() => {
              void bridge.openSetup?.();
            }}
          >
            <Settings2 size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>打开独立配置窗口</span>
          </button>
        )}
      </div>
    </div>
  );
}

function ModelFallback({ bridge }: { bridge?: DesktopBridge }) {
  const hasBridge = Boolean(bridge);
  const openSetup = bridge?.openSetup;
  return (
    <>
      <div className="mew-settings-card" data-testid="settings-model-fallback">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">模型服务配置</span>
            <span className="mew-settings-row-desc">
              {hasBridge
                ? '当前桌面壳未提供应用内模型配置；可打开独立配置窗口，或编辑 ~/.mewcode/config.yaml 后重启后端。'
                : '模型服务在桌面端设置中配置（浏览器版只读当前后端配置）。'}
            </span>
          </div>
          {openSetup && (
            <button
              type="button"
              className="mew-btn mew-settings-secondary"
              data-testid="settings-open-setup"
              onClick={() => {
                void openSetup();
              }}
            >
              <Settings2 size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>打开独立配置窗口</span>
            </button>
          )}
        </div>
      </div>
      <p className="mew-settings-note" data-testid="settings-model-note">
        {hasBridge
          ? '模型配置保存在 ~/.mewcode/config.yaml；在应用内保存后会热加载生效，无需重启应用。'
          : '模型配置保存在 ~/.mewcode/config.yaml；如需在应用内修改，请使用桌面版。'}
      </p>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* 日志面板                                                                     */
/* -------------------------------------------------------------------------- */

interface LogsPanelProps {
  bridge?: DesktopBridge;
  logsDir?: string;
  logsDirLoading: boolean;
}

function LogsPanel({ bridge, logsDir, logsDirLoading }: LogsPanelProps) {
  const [copyStatus, setCopyStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);

  async function handleViewLogs() {
    if (!bridge?.viewLogs) return;
    setViewError(null);
    try {
      await bridge.viewLogs();
    } catch (error) {
      setViewError(error instanceof Error ? error.message : String(error));
    }
  }

  async function handleCopyPath() {
    if (!bridge?.copyLogsPath) return;
    setCopyStatus(null);
    try {
      const result = await bridge.copyLogsPath();
      const path = result?.path || logsDir || '';
      setCopyStatus({
        kind: 'ok',
        text: path ? `已复制：${path}` : '已复制日志目录路径',
      });
    } catch (error) {
      setCopyStatus({
        kind: 'error',
        text: `复制失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const missing: string[] = [];
  if (!bridge) {
    missing.push('仅桌面版支持应用内查看日志与复制路径；浏览器版可前往用户数据目录的 logs/ 查看。');
  } else {
    if (!bridge.viewLogs) missing.push('当前桌面壳不支持应用内查看日志，请更新桌面端。');
    if (!bridge.copyLogsPath) missing.push('当前桌面壳不支持复制日志目录路径，请更新桌面端。');
  }

  return (
    <section className="mew-settings-panel mew-settings-panel-logs" data-testid="settings-panel-logs">
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">日志</h3>
        <p className="mew-settings-panel-desc">
          排查启动、模型请求或重启问题；日志位于用户数据目录的 logs/ 下（main.log、backend.log）。
        </p>
      </header>
      <div className="mew-settings-card mew-logs-card">
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">查看应用内日志</span>
            <span className="mew-settings-row-desc">
              在应用内日志窗口查看主进程与后端的最新输出；无需调用系统资源管理器，始终可用。
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-primary"
            data-testid="settings-view-logs"
            onClick={() => void handleViewLogs()}
            disabled={!bridge?.viewLogs}
          >
            <ScrollText size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>查看应用内日志</span>
          </button>
        </div>
        <div className="mew-settings-row">
          <div className="mew-settings-row-text">
            <span className="mew-settings-row-title">复制日志目录路径</span>
            <span className="mew-settings-row-desc">
              将 logs/ 目录的完整路径复制到剪贴板，可自行粘贴到文件管理器或终端。
            </span>
          </div>
          <button
            type="button"
            className="mew-btn mew-settings-secondary"
            data-testid="settings-copy-logs-path"
            onClick={() => void handleCopyPath()}
            disabled={!bridge?.copyLogsPath}
          >
            <Copy size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>复制日志目录路径</span>
          </button>
        </div>
      </div>
      {copyStatus && (
        <p
          className={`mew-logs-status${copyStatus.kind === 'error' ? ' is-error' : ''}`}
          data-testid="settings-copy-status"
          role="status"
        >
          {copyStatus.kind === 'ok' ? (
            <Check size={13} strokeWidth={2} aria-hidden="true" />
          ) : (
            <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
          )}
          <span>{copyStatus.text}</span>
        </p>
      )}
      {viewError && (
        <p className="mew-logs-status is-error" data-testid="settings-view-logs-error" role="alert">
          <CircleAlert size={13} strokeWidth={1.9} aria-hidden="true" />
          <span>打开应用内日志失败：{viewError}</span>
        </p>
      )}
      {logsDir ? (
        <div className="mew-logs-path" data-testid="settings-logs-path">
          <div className="mew-logs-path-head">
            <ScrollText size={13} strokeWidth={1.9} aria-hidden="true" />
            <span>日志目录</span>
          </div>
          <code className="mew-logs-path-value">{logsDir}</code>
          <span className="mew-logs-path-hint">包含 main.log 与 backend.log</span>
        </div>
      ) : logsDirLoading ? (
        <p className="mew-logs-path-pending" data-testid="settings-logs-path-loading" role="status">
          <LoaderCircle size={13} className="mew-spin" aria-hidden="true" />
          <span>正在读取日志目录…</span>
        </p>
      ) : null}
      <p className="mew-settings-note" data-testid="settings-logs-note">
        本机安全软件可能拦截系统资源管理器打开目录；可复制路径后自行粘贴，或直接使用上方应用内查看。
        {missing.length > 0 ? ` ${missing.join(' ')}` : ''}
      </p>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* 设置弹窗                                                                     */
/* -------------------------------------------------------------------------- */

type ConfigLoadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; info: DesktopConfigInfo }
  | { status: 'error'; error: string };

export function SettingsDialog({
  theme,
  onToggleTheme,
  onClose,
  bridge,
  initialSection,
  usageTotals,
  usageTurns,
  contextUsage,
  subagentsEnabled,
  coordinatorMode,
  forkEnabled,
  maxSubagentDepth,
  onSetAgentSettings,
  onSelectWorkspace,
  updateState,
  onCheckUpdate,
  onDownloadUpdate,
  onInstallUpdate,
}: SettingsDialogProps) {
  const [active, setActive] = useState<SettingsSectionId>(() => initialSection ?? 'general');
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const configRequestRef = useRef(0);
  const prefs = usePrefs();
  const [configState, setConfigState] = useState<ConfigLoadState>(() =>
    bridge?.getConfig ? { status: 'loading' } : { status: 'idle' },
  );
  const [reloadState, setReloadState] = useState<ReloadConfigState>({ status: 'idle' });
  const reloadingRef = useRef(false);

  useEffect(() => {
    if (initialSection) setActive(initialSection);
  }, [initialSection]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const loadConfig = useCallback(async () => {
    const getConfig = bridge?.getConfig;
    if (!getConfig) {
      setConfigState({ status: 'idle' });
      return;
    }
    const requestId = configRequestRef.current + 1;
    configRequestRef.current = requestId;
    // 已有快照时静默刷新（如手动重载配置后回读），避免通用页/模型页闪一下 loading。
    setConfigState((current) => (current.status === 'ready' ? current : { status: 'loading' }));
    try {
      const info = await getConfig();
      if (requestId !== configRequestRef.current) return;
      setConfigState({ status: 'ready', info });
    } catch (error) {
      if (requestId !== configRequestRef.current) return;
      setConfigState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [bridge]);

  useEffect(() => {
    const getConfig = bridge?.getConfig;
    if (getConfig) {
      void loadConfig();
    } else {
      setConfigState({ status: 'idle' });
    }
    return () => {
      // 弹窗关闭或桥接变化后忽略迟到的读取结果。
      configRequestRef.current += 1;
    };
  }, [bridge, loadConfig]);

  /** 保存并热加载后同步快照，供「模型偏好」「诊断」等页面立即读取最新配置。 */
  const handleProvidersSaved = useCallback((providers: DesktopProvider[]) => {
    setConfigState((current) =>
      current.status === 'ready'
        ? { ...current, info: { ...current.info, providers } }
        : current,
    );
  }, []);

  /**
   * 手动重新读取 config.yaml 并让后端全量热重载（模型服务/审批模式/子智能体/Hooks/MCP 等）。
   * 成功后重新拉取快照，让弹窗内模型偏好/诊断等页面展示最新配置；并发点击由 ref 兜底拦截。
   */
  const handleReloadConfig = useCallback(async () => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    const reload = window.mewcodeDesktop?.reloadConfig ?? bridge?.reloadConfig;
    if (!reload) {
      reloadingRef.current = false;
      setReloadState({
        status: 'error',
        message: '当前环境不支持重新加载配置（桌面壳不可用或版本过旧），请在桌面应用中重试。',
      });
      return;
    }
    setReloadState({ status: 'loading' });
    try {
      const result = await reload();
      if (!result || !result.ok) {
        setReloadState({
          status: 'error',
          message: `重新加载失败：${result?.error || '请稍后重试'}`,
        });
        return;
      }
      setReloadState({ status: 'ok', message: '配置已重新加载' });
      // 配置已生效：重新读取快照，刷新弹窗里展示的模型列表/路径等。
      void loadConfig();
    } catch (error) {
      setReloadState({
        status: 'error',
        message: `重新加载失败：${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      reloadingRef.current = false;
    }
  }, [bridge, loadConfig]);

  const handleToggleToolCollapse = useCallback((next: boolean) => {
    setPref('toolResultsCollapsed', next);
  }, []);

  const handleSelectFontScale = useCallback((next: FontScale) => {
    setPref('fontScale', next);
  }, []);

  const handleGoToModel = useCallback(() => {
    setQuery('');
    setActive('model');
  }, []);

  const visibleGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return SETTINGS_NAV;
    return SETTINGS_NAV.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.keywords.some((keyword) => keyword.toLowerCase().includes(q)),
      ),
    })).filter((group) => group.items.length > 0);
  }, [query]);

  const visibleIds = useMemo(
    () => visibleGroups.flatMap((group) => group.items.map((item) => item.id)),
    [visibleGroups],
  );
  // 搜索把当前页筛掉时，临时展示第一条匹配项，避免右侧还停在已隐藏的页。
  const effectiveActive = visibleIds.includes(active) ? active : (visibleIds[0] ?? active);

  const hasModelConfig = Boolean(bridge?.getConfig);
  const modelEditorActive =
    effectiveActive === 'model' && hasModelConfig && configState.status === 'ready';
  const info = configState.status === 'ready' ? configState.info : null;
  const configLoading = configState.status === 'loading';
  const logsDir = info?.logsDir;
  const logsDirLoading =
    hasModelConfig && (configState.status === 'loading' || configState.status === 'idle');
  const isDesktop = Boolean(bridge);
  /** 平台标识：优先桌面壳配置快照，浏览器回退 navigator.platform，供高级设置面板展示/判断。 */
  const platform =
    info?.platform ?? (typeof navigator !== 'undefined' ? navigator.platform : undefined);

  return (
    <div
      className="mew-modal-backdrop"
      data-testid="settings-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="mew-modal mew-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mew-settings-title"
        data-testid="settings-dialog"
      >
        <div className="mew-settings-head">
          <div className="mew-settings-heading">
            <span className="mew-settings-icon" aria-hidden="true">
              <Settings2 size={16} strokeWidth={1.9} />
            </span>
            <div>
              <h2 className="mew-modal-title" id="mew-settings-title">
                设置
              </h2>
              <p className="mew-settings-sub">{DEFAULT_SUBTITLE}</p>
            </div>
          </div>
          <button
            type="button"
            className="mew-icon-btn mew-settings-close"
            aria-label="关闭设置"
            data-testid="settings-close"
            onClick={onClose}
          >
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>

        <div className="mew-settings-body">
          <aside className="mew-settings-nav" aria-label="设置导航">
            <label className="mew-settings-search">
              <Search size={14} strokeWidth={1.9} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                placeholder="搜索设置"
                aria-label="搜索设置"
                data-testid="settings-search"
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <nav className="mew-settings-nav-scroll">
              {visibleGroups.length === 0 ? (
                <p className="mew-settings-nav-empty" data-testid="settings-search-empty">
                  没有匹配的设置项
                </p>
              ) : (
                visibleGroups.map((group) => (
                  <div className="mew-settings-nav-group" key={group.label}>
                    <div className="mew-settings-nav-label">{group.label}</div>
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      const selected = item.id === effectiveActive;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`mew-settings-nav-item${selected ? ' is-active' : ''}`}
                          aria-current={selected ? 'page' : undefined}
                          data-testid={`settings-nav-${item.id}`}
                          onClick={() => setActive(item.id)}
                        >
                          <Icon size={15} strokeWidth={1.9} aria-hidden="true" />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </nav>
          </aside>

          <div className={`mew-settings-content${modelEditorActive ? ' is-model-editor' : ''}`}>
            {effectiveActive === 'general' && (
              <GeneralPanel
                info={info}
                configLoading={configLoading}
                isDesktop={isDesktop}
                toolCollapsed={prefs.toolResultsCollapsed}
                onToggleToolCollapse={handleToggleToolCollapse}
                reloadState={reloadState}
                onReloadConfig={() => {
                  void handleReloadConfig();
                }}
              />
            )}

            {effectiveActive === 'appearance' && (
              <AppearancePanel
                theme={theme}
                onToggleTheme={onToggleTheme}
                fontScale={prefs.fontScale}
                onSelectFontScale={handleSelectFontScale}
              />
            )}

            {effectiveActive === 'model-prefs' && (
              <ModelPrefsPanel
                info={info}
                configLoading={configLoading}
                isDesktop={isDesktop}
                onGoToModel={handleGoToModel}
              />
            )}

            {effectiveActive === 'model' && (
              <section
                className={`mew-settings-panel mew-settings-panel-model${modelEditorActive ? ' is-editor' : ''}`}
                data-testid="settings-panel-model"
              >
                <header className="mew-settings-panel-head">
                  <h3 className="mew-settings-panel-title">模型服务</h3>
                  <p className="mew-settings-panel-desc">
                    配置多个模型服务；第一个服务为当前使用；保存后热加载生效，无需重启应用。在模型选择器里搜索、收藏并切换当前模型。
                  </p>
                </header>
                {hasModelConfig ? (
                  configState.status === 'ready' ? (
                    <ModelEditor
                      bridge={bridge as DesktopBridge}
                      initialProviders={configState.info.providers}
                      onSaved={handleProvidersSaved}
                    />
                  ) : configState.status === 'error' ? (
                    <ModelLoadError
                      error={configState.error}
                      bridge={bridge}
                      onRetry={() => void loadConfig()}
                    />
                  ) : (
                    <ModelLoading />
                  )
                ) : (
                  <ModelFallback bridge={bridge} />
                )}
              </section>
            )}

            {isAdvancedSection(effectiveActive) &&
              effectiveActive !== 'plugins' &&
              effectiveActive !== 'bots' && (
                <AdvancedSettingsPanel
                  section={effectiveActive}
                  bridge={bridge}
                  platform={platform}
                  subagentsEnabled={subagentsEnabled ?? true}
                  coordinatorMode={coordinatorMode ?? false}
                  forkEnabled={forkEnabled ?? true}
                  maxSubagentDepth={maxSubagentDepth ?? 1}
                  onSetAgentSettings={onSetAgentSettings}
                />
              )}

            {effectiveActive === 'plugins' && <PluginsSettings />}

            {effectiveActive === 'bots' && <BotsSettings />}

            {effectiveActive === 'usage' && (
              <UsagePanel totals={usageTotals} turns={usageTurns} context={contextUsage} />
            )}

            {effectiveActive === 'logs' && (
              <LogsPanel bridge={bridge} logsDir={logsDir} logsDirLoading={logsDirLoading} />
            )}

            {effectiveActive === 'diagnostics' && (
              <DiagnosticsPanel
                info={info}
                configLoading={configLoading}
                isDesktop={isDesktop}
                bridge={bridge}
              />
            )}

            {effectiveActive === 'performance' && <PerformancePanel />}

            {effectiveActive === 'shortcuts' && (
              <section className="mew-settings-panel" data-testid="settings-panel-shortcuts">
                <header className="mew-settings-panel-head">
                  <h3 className="mew-settings-panel-title">快捷键</h3>
                  <p className="mew-settings-panel-desc">
                    侧栏旧提示统一收进这里；输入框与候选菜单遵循同一套键位。
                  </p>
                </header>
                <ul className="mew-shortcut-list mew-settings-card">
                  {SHORTCUTS.map((row) => (
                    <li className="mew-shortcut-row" key={row.label}>
                      <span className="mew-shortcut-keys">
                        {row.keys.map((key) => (
                          <span className="mew-kbd" key={key}>
                            {key}
                          </span>
                        ))}
                      </span>
                      <span className="mew-shortcut-label">{row.label}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {effectiveActive === 'storage' && (
              <StoragePanel
                info={info}
                configLoading={configLoading}
                isDesktop={isDesktop}
                onSelectWorkspace={onSelectWorkspace}
              />
            )}

            {effectiveActive === 'about' && (
              <section className="mew-settings-panel" data-testid="settings-panel-about">
                <header className="mew-settings-panel-head">
                  <h3 className="mew-settings-panel-title">关于</h3>
                  <p className="mew-settings-panel-desc">
                    mewcode {info?.version?.trim() || APP_VERSION} · 本地优先的 AI 编程代理
                  </p>
                </header>
                <div className="mew-settings-card">
                  <div className="mew-settings-row">
                    <div className="mew-settings-row-text">
                      <span className="mew-settings-row-title">配置与数据</span>
                      <span className="mew-settings-row-desc">
                        {isDesktop
                          ? '模型配置在 ~/.mewcode/config.yaml；会话与操作记录保存在工作区的 .mewcode/ 目录；归档的对话在左侧“回收站”里。'
                          : '偏好设置保存在本机浏览器中；会话与操作记录保存在工作区的 .mewcode/ 目录；归档的对话在左侧“回收站”里。'}
                      </span>
                    </div>
                  </div>
                  {info?.platform?.trim() && (
                    <div className="mew-settings-row">
                      <div className="mew-settings-row-text">
                        <span className="mew-settings-row-title">运行平台</span>
                        <span className="mew-settings-row-desc">
                          {platformLabel(info.platform.trim())}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
                {updateState && (
                  <div className="mew-settings-card mew-updater-card" data-testid="updater-card">
                    <div className="mew-settings-row">
                      <div className="mew-settings-row-text">
                        <span className="mew-settings-row-title">应用更新</span>
                        <span className="mew-settings-row-desc" data-testid="updater-status">
                          {updateState.phase === 'checking'
                            ? '正在检查更新…'
                            : updateState.phase === 'available'
                              ? `发现新版本 v${updateState.version ?? ''}`
                              : updateState.phase === 'not-available'
                                ? '已是最新版本'
                                : updateState.phase === 'downloading'
                                  ? `正在下载更新… ${Math.round(updateState.percent ?? 0)}%`
                                  : updateState.phase === 'downloaded'
                                    ? `更新 v${updateState.version ?? ''} 已下载，重启后安装`
                                    : updateState.phase === 'error'
                                      ? `更新失败：${updateState.error || '未知错误'}`
                                      : updateState.phase === 'disabled'
                                        ? '当前环境不支持自动更新（仅打包版可用）'
                                        : '尚未检查更新'}
                        </span>
                      </div>
                      <div className="mew-updater-actions">
                        {updateState.phase === 'available' && (
                          <button
                            type="button"
                            className="mew-btn mew-btn-primary"
                            data-testid="updater-download"
                            onClick={() => void onDownloadUpdate?.()}
                          >
                            下载更新
                          </button>
                        )}
                        {updateState.phase === 'downloaded' && (
                          <button
                            type="button"
                            className="mew-btn mew-btn-primary"
                            data-testid="updater-install"
                            onClick={() => void onInstallUpdate?.()}
                          >
                            重启并安装
                          </button>
                        )}
                        {(updateState.phase === 'error' ||
                          updateState.phase === 'not-available' ||
                          updateState.phase === 'idle') && (
                          <button
                            type="button"
                            className="mew-btn"
                            data-testid="updater-check"
                            disabled={!updateState.canCheck && updateState.phase !== 'not-available'}
                            onClick={() => void onCheckUpdate?.()}
                          >
                            {updateState.phase === 'error' ? '重试' : '检查更新'}
                          </button>
                        )}
                      </div>
                    </div>
                    {(updateState.phase === 'downloading' || updateState.phase === 'downloaded') && (
                      <div className="mew-updater-progress" data-testid="updater-progress">
                        <div
                          className="mew-updater-progress-bar"
                          style={{ width: `${Math.min(100, Math.max(0, updateState.percent ?? 0))}%` }}
                        />
                      </div>
                    )}
                    {updateState.releaseNotes && updateState.phase !== 'not-available' && (
                      <pre className="mew-updater-notes" data-testid="updater-notes">
                        {updateState.releaseNotes}
                      </pre>
                    )}
                  </div>
                )}
                <p className="mew-settings-note">
                  版本 {info?.version?.trim() || APP_VERSION}
                  {info?.platform?.trim() ? ` · ${platformLabel(info.platform.trim())}` : ''}
                  {isDesktop ? ' · 桌面版' : ' · 浏览器版'}。模型配置、日志已收进左侧导航，菜单入口仍然保留。
                </p>
              </section>
            )}
          </div>
        </div>

        <div className="mew-modal-actions mew-settings-actions">
          <button type="button" className="mew-btn" data-testid="settings-done" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
