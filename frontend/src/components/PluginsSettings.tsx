import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Loader2,
  Puzzle,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  installPluginFromPath,
  installPluginFromZip,
  listPlugins,
  togglePlugin,
  uninstallPlugin,
  type PluginInfo,
} from '../lib/api';
import '../styles/advanced-settings.css';

type MessageKind = 'success' | 'error';

interface PluginsMessage {
  kind: MessageKind;
  text: string;
}

type BusyState = null | 'refresh' | 'install-path' | 'install-zip' | `toggle:${string}` | `uninstall:${string}`;

/** 等待用户确认“仅安装可信来源”的安装请求；确认前绝不调用安装接口。 */
type PendingInstall =
  | { kind: 'path'; path: string }
  | { kind: 'zip'; file: File };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 安装前的安全确认文案：插件拥有与后端进程同等的执行能力。 */
const INSTALL_TRUST_WARNING =
  '插件可执行任意命令、启动任意进程（Hooks/MCP），仅安装可信来源。';

/**
 * 安装错误文案：后端在缺少 trusted=true 时返回 400 trust_required，
 * 这里转成用户能理解的安全提示（包含错误码便于排查）。
 */
function installErrorText(error: unknown): string {
  const text = errorText(error);
  if (text.includes('trust_required')) {
    return `安装被拒绝：未确认“仅安装可信来源”（trust_required）。${INSTALL_TRUST_WARNING}请确认来源可信后重试。`;
  }
  return text;
}

function pluginVersionLabel(plugin: PluginInfo): string {
  return plugin.version.trim() === '' ? '未标注版本' : `v${plugin.version.trim()}`;
}

/** 组件摘要：只展示非空分组，避免空插件卡片过于嘈杂。 */
function pluginComponentSummary(plugin: PluginInfo) {
  const groups: Array<{ key: string; label: string; items: string[] }> = [];
  if (plugin.skills.length > 0) groups.push({ key: 'skills', label: '技能', items: plugin.skills });
  if (plugin.commands.length > 0) groups.push({ key: 'commands', label: '命令', items: plugin.commands });
  if (plugin.agents.length > 0) groups.push({ key: 'agents', label: '智能体', items: plugin.agents });
  if (plugin.mcpServers.length > 0) {
    groups.push({ key: 'mcpServers', label: 'MCP 服务器', items: plugin.mcpServers });
  }
  return groups;
}

/**
 * 设置 → 高级 → 插件：列出 ~/.mewcode/plugins 下的已安装插件，
 * 支持启用/禁用、卸载，以及从本地目录/zip 路径或上传 zip 安装。
 */
export function PluginsSettings() {
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<PluginsMessage | null>(null);
  const [busy, setBusy] = useState<BusyState>(null);

  const [installPath, setInstallPath] = useState('');
  const [replace, setReplace] = useState(false);
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [pendingInstall, setPendingInstall] = useState<PendingInstall | null>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (mode: 'initial' | 'refresh') => {
    if (mode === 'initial') setLoading(true);
    else setBusy('refresh');
    try {
      const list = await listPlugins();
      setPlugins(list);
      setLoadError(null);
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
      if (mode === 'refresh') setBusy(null);
    }
  }, []);

  useEffect(() => {
    void load('initial');
  }, [load]);

  const upsertPlugin = useCallback((plugin: PluginInfo) => {
    setPlugins((prev) => {
      const index = prev.findIndex((item) => item.name === plugin.name);
      if (index < 0) return [...prev, plugin];
      const next = [...prev];
      next[index] = plugin;
      return next;
    });
  }, []);

  const handleRefresh = () => {
    setMessage(null);
    void load('refresh');
  };

  const handleToggle = async (plugin: PluginInfo) => {
    const nextEnabled = !plugin.enabled;
    setBusy(`toggle:${plugin.name}`);
    setMessage(null);
    try {
      const updated = await togglePlugin(plugin.name, nextEnabled);
      upsertPlugin(updated);
      setMessage({
        kind: 'success',
        text: `已${updated.enabled ? '启用' : '禁用'}插件 ${updated.name}`,
      });
    } catch (error) {
      setMessage({ kind: 'error', text: errorText(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleUninstall = async (plugin: PluginInfo) => {
    setBusy(`uninstall:${plugin.name}`);
    setMessage(null);
    try {
      await uninstallPlugin(plugin.name);
      setPlugins((prev) => prev.filter((item) => item.name !== plugin.name));
      setMessage({ kind: 'success', text: `已卸载插件 ${plugin.name}` });
    } catch (error) {
      setMessage({ kind: 'error', text: errorText(error) });
    } finally {
      setBusy(null);
    }
  };

  /** 第一步：校验输入并进入安全确认步骤（不调用安装接口）。 */
  const handleInstallPath = () => {
    const path = installPath.trim();
    if (path === '') {
      setMessage({ kind: 'error', text: '请输入插件目录或 zip 文件的路径' });
      return;
    }
    setMessage(null);
    setPendingInstall({ kind: 'path', path });
  };

  /** 第一步：校验 zip 并进入安全确认步骤（不调用安装接口）。 */
  const handleInstallZip = () => {
    if (!zipFile) {
      setMessage({ kind: 'error', text: '请先选择要上传的 .zip 插件包' });
      return;
    }
    setMessage(null);
    setPendingInstall({ kind: 'zip', file: zipFile });
  };

  const handleCancelInstall = () => {
    if (busy !== null) return;
    setPendingInstall(null);
  };

  /** 第二步：用户明确确认“仅安装可信来源”后，才携带 trusted:true 调用安装接口。 */
  const handleConfirmInstall = async () => {
    const pending = pendingInstall;
    if (!pending || busy !== null) return;
    const isPath = pending.kind === 'path';
    setBusy(isPath ? 'install-path' : 'install-zip');
    setMessage(null);
    try {
      const plugin = isPath
        ? await installPluginFromPath(pending.path, { replace, trusted: true })
        : await installPluginFromZip(pending.file, { replace, trusted: true });
      upsertPlugin(plugin);
      if (isPath) {
        setInstallPath('');
      } else {
        setZipFile(null);
        if (zipInputRef.current) zipInputRef.current.value = '';
      }
      setPendingInstall(null);
      setMessage({
        kind: 'success',
        text: `已安装插件 ${plugin.name}（${pluginVersionLabel(plugin)}）`,
      });
    } catch (error) {
      setPendingInstall(null);
      setMessage({ kind: 'error', text: installErrorText(error) });
    } finally {
      setBusy(null);
    }
  };

  const renderMessage = () =>
    message && (
      <div
        className={`mew-adv-banner ${message.kind === 'success' ? 'is-success' : 'is-error'}`}
        role={message.kind === 'error' ? 'alert' : 'status'}
        data-testid="plugins-message"
        data-kind={message.kind}
      >
        {message.kind === 'success' ? (
          <CheckCircle2 size={16} aria-hidden="true" />
        ) : (
          <AlertCircle size={16} aria-hidden="true" />
        )}
        <span className="mew-adv-banner-text">{message.text}</span>
      </div>
    );

  const renderLoading = () => (
    <div className="mew-adv-state" data-testid="plugins-loading" role="status">
      <Loader2 size={18} className="mew-adv-spin" aria-hidden="true" />
      <span>正在加载插件列表…</span>
    </div>
  );

  const renderLoadError = () => (
    <div className="mew-adv-state mew-adv-state-error" data-testid="plugins-error" role="alert">
      <AlertCircle size={22} aria-hidden="true" />
      <div className="mew-adv-state-title">插件列表加载失败</div>
      <p className="mew-adv-state-desc">{loadError}</p>
      <button
        type="button"
        className="mew-btn mew-btn-primary mew-adv-retry"
        data-testid="plugins-retry"
        disabled={busy !== null}
        onClick={handleRefresh}
      >
        <RefreshCw size={14} aria-hidden="true" /> 重试
      </button>
    </div>
  );

  const renderList = () => {
    if (loading) return renderLoading();
    if (loadError && plugins.length === 0) return renderLoadError();
    return (
      <>
        {loadError && (
          <div className="mew-adv-banner is-error" role="alert" data-testid="plugins-load-error">
            <AlertCircle size={16} aria-hidden="true" />
            <span className="mew-adv-banner-text">{loadError}</span>
            <button
              type="button"
              className="mew-btn mew-adv-retry"
              data-testid="plugins-retry"
              disabled={busy !== null}
              onClick={handleRefresh}
            >
              <RefreshCw size={13} aria-hidden="true" /> 重试
            </button>
          </div>
        )}
        {plugins.length === 0 ? (
          <div className="mew-adv-empty" data-testid="plugins-empty">
            <Puzzle size={22} aria-hidden="true" />
            <span>还没有安装插件。可以通过下方本地路径或上传 zip 包安装。</span>
          </div>
        ) : (
          <div className="mew-adv-list" data-testid="plugins-list">
            {plugins.map((plugin) => {
              const groups = pluginComponentSummary(plugin);
              const toggling = busy === `toggle:${plugin.name}`;
              const uninstalling = busy === `uninstall:${plugin.name}`;
              return (
                <div
                  key={plugin.name}
                  className={`mew-settings-card mew-adv-item mew-adv-plugin-card${plugin.error ? ' has-error' : ''}${
                    plugin.enabled ? '' : ' is-disabled'
                  }`}
                  data-testid={`plugin-card-${plugin.name}`}
                >
                  <div className="mew-adv-item-head mew-adv-plugin-head">
                    <div className="mew-adv-item-title mew-adv-plugin-title">
                      <span className="mew-adv-item-name">{plugin.name}</span>
                      <span className="mew-adv-badge">{pluginVersionLabel(plugin)}</span>
                      <span className={`mew-adv-state-chip${plugin.enabled ? ' is-on' : ''}`}>
                        {plugin.enabled ? '已启用' : '已禁用'}
                      </span>
                    </div>
                    <div className="mew-adv-switch-wrap">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={plugin.enabled}
                        aria-label={`启用插件 ${plugin.name}`}
                        className={`mew-settings-switch mew-adv-switch${plugin.enabled ? ' is-on' : ''}`}
                        data-testid={`plugin-toggle-${plugin.name}`}
                        disabled={busy !== null}
                        onClick={() => void handleToggle(plugin)}
                      >
                        <span className="mew-settings-switch-thumb" aria-hidden="true" />
                      </button>
                      {toggling && <Loader2 size={14} className="mew-adv-spin" aria-hidden="true" />}
                    </div>
                  </div>

                  {plugin.description.trim() !== '' && (
                    <p className="mew-adv-plugin-desc">{plugin.description}</p>
                  )}

                  {plugin.error && (
                    <div
                      className="mew-adv-item-error"
                      role="alert"
                      data-testid={`plugin-error-${plugin.name}`}
                    >
                      <AlertCircle size={14} aria-hidden="true" />
                      <span>{plugin.error}</span>
                    </div>
                  )}

                  <div
                    className="mew-adv-plugin-summary"
                    data-testid={`plugin-summary-${plugin.name}`}
                  >
                    {groups.length === 0 && plugin.hooks === 0 ? (
                      <span className="mew-adv-plugin-none">
                        未声明 skills / commands / agents / hooks / MCP 组件
                      </span>
                    ) : (
                      <>
                        {groups.map((group) => (
                          <div className="mew-adv-plugin-group" key={group.key} data-group={group.key}>
                            <span className="mew-adv-plugin-group-label">
                              {group.label} {group.items.length}
                            </span>
                            <span className="mew-adv-plugin-group-items">{group.items.join('、')}</span>
                          </div>
                        ))}
                        {plugin.hooks > 0 && (
                          <div className="mew-adv-plugin-group" data-group="hooks">
                            <span className="mew-adv-plugin-group-label">Hooks {plugin.hooks}</span>
                            <span className="mew-adv-plugin-group-items">生命周期钩子 {plugin.hooks} 个</span>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className="mew-adv-plugin-foot">
                    <div className="mew-adv-plugin-meta">
                      {plugin.source && <span>来源：{plugin.source}</span>}
                      {plugin.installedAt && <span>安装于：{plugin.installedAt}</span>}
                    </div>
                    <button
                      type="button"
                      className="mew-btn mew-adv-remove"
                      data-testid={`plugin-uninstall-${plugin.name}`}
                      disabled={busy !== null}
                      onClick={() => void handleUninstall(plugin)}
                    >
                      {uninstalling ? (
                        <Loader2 size={13} className="mew-adv-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 size={13} aria-hidden="true" />
                      )}
                      {uninstalling ? '卸载中…' : '卸载'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>
    );
  };

  const installing = busy === 'install-path' || busy === 'install-zip';
  const canRefresh = busy === null;

  return (
    <section
      className="mew-settings-panel mew-adv-panel"
      data-testid="settings-panel-plugins"
      data-section="plugins"
      aria-busy={loading ? true : undefined}
    >
      <header className="mew-settings-panel-head">
        <h3 className="mew-settings-panel-title">插件</h3>
        <p className="mew-settings-panel-desc">
          插件可携带 skills / commands / agents / hooks / MCP 服务器，安装于 ~/.mewcode/plugins；
          安装、启用、禁用或卸载后，在新的会话或重载配置后生效。
        </p>
      </header>

      <div className="mew-adv-toolbar">
        <div className="mew-adv-toolbar-note">
          {plugins.length > 0 ? `已安装 ${plugins.length} 个插件` : '管理已安装的插件'}
        </div>
        <button
          type="button"
          className="mew-btn"
          data-testid="plugins-refresh"
          disabled={!canRefresh}
          onClick={handleRefresh}
        >
          <RefreshCw
            size={13}
            className={busy === 'refresh' ? 'mew-adv-spin' : undefined}
            aria-hidden="true"
          />
          刷新
        </button>
      </div>

      {renderMessage()}

      {renderList()}

      <div className="mew-settings-card mew-adv-card mew-adv-plugin-install">
        <div className="mew-adv-card-head">
          <div className="mew-adv-card-title">安装插件</div>
          <div className="mew-adv-card-desc">
            输入本机插件目录或 .zip 文件的路径安装（桌面版或与后端同机时可用），也可以选择 zip
            插件包上传安装。安装后新会话或重载配置生效。
          </div>
        </div>

        <div className="mew-adv-plugin-install-row">
          <label className="mew-adv-field mew-adv-plugin-path-field">
            <span className="mew-adv-label">插件目录或 zip 路径</span>
            <input
              type="text"
              className="mew-adv-input"
              data-testid="plugin-install-path"
              value={installPath}
              onChange={(event) => {
                setInstallPath(event.target.value);
                // 目标变化后需要重新确认，避免确认的路径与实际安装的路径不一致。
                if (pendingInstall?.kind === 'path') setPendingInstall(null);
                if (message?.kind === 'error') setMessage(null);
              }}
              placeholder="例如 ~/.mewcode/plugins-src/my-plugin 或 /path/to/my-plugin.zip"
              spellCheck={false}
              autoComplete="off"
              disabled={installing}
            />
          </label>
          <button
            type="button"
            className="mew-btn mew-btn-primary mew-adv-plugin-install-btn"
            data-testid="plugin-install-dir-btn"
            disabled={busy !== null}
            onClick={() => void handleInstallPath()}
          >
            {busy === 'install-path' ? (
              <Loader2 size={14} className="mew-adv-spin" aria-hidden="true" />
            ) : (
              <FolderOpen size={14} aria-hidden="true" />
            )}
            {busy === 'install-path' ? '安装中…' : '安装目录'}
          </button>
        </div>

        <div className="mew-adv-plugin-install-row">
          <label className="mew-adv-field mew-adv-plugin-path-field">
            <span className="mew-adv-label">上传 zip 插件包</span>
            <input
              ref={zipInputRef}
              type="file"
              accept=".zip"
              className="mew-adv-file"
              data-testid="plugin-install-zip"
              disabled={installing}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                setZipFile(file);
                // 更换文件后需要重新确认。
                setPendingInstall(null);
                if (message?.kind === 'error') setMessage(null);
              }}
            />
          </label>
          <button
            type="button"
            className="mew-btn mew-btn-primary mew-adv-plugin-install-btn"
            data-testid="plugin-install-zip-btn"
            disabled={busy !== null}
            onClick={() => void handleInstallZip()}
          >
            {busy === 'install-zip' ? (
              <Loader2 size={14} className="mew-adv-spin" aria-hidden="true" />
            ) : (
              <Upload size={14} aria-hidden="true" />
            )}
            {busy === 'install-zip' ? '上传中…' : '上传安装'}
          </button>
        </div>

        <label className="mew-adv-check">
          <input
            type="checkbox"
            data-testid="plugin-install-replace"
            checked={replace}
            disabled={installing}
            onChange={(event) => {
              setReplace(event.target.checked);
              // 覆盖行为变化后需要重新确认。
              setPendingInstall(null);
            }}
          />
          <span>覆盖同名插件</span>
        </label>

        {pendingInstall && (
          <div
            className="mew-adv-plugin-confirm"
            role="alertdialog"
            aria-modal="false"
            aria-labelledby="plugin-install-confirm-title"
            aria-describedby="plugin-install-confirm-desc"
            data-testid="plugin-install-confirm-dialog"
          >
            <div className="mew-adv-banner is-warning" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span className="mew-adv-banner-text">
                <strong id="plugin-install-confirm-title">安全确认：</strong>
                <span id="plugin-install-confirm-desc">{INSTALL_TRUST_WARNING}</span>
              </span>
            </div>
            <p className="mew-adv-hint" data-testid="plugin-install-confirm-target">
              即将安装：
              {pendingInstall.kind === 'path'
                ? pendingInstall.path
                : `上传 zip 插件包「${pendingInstall.file.name || '未命名'}」`}
              {replace ? '（将覆盖同名插件）' : ''}
            </p>
            <div className="mew-adv-actions">
              <button
                type="button"
                className="mew-btn"
                data-testid="plugin-install-cancel"
                disabled={busy !== null}
                onClick={handleCancelInstall}
                autoFocus
              >
                取消
              </button>
              <button
                type="button"
                className="mew-btn mew-btn-primary"
                data-testid="plugin-install-confirm"
                disabled={busy !== null}
                onClick={() => void handleConfirmInstall()}
              >
                {installing && (
                  <Loader2 size={14} className="mew-adv-spin" aria-hidden="true" />
                )}
                {installing ? '安装中…' : '我已知晓风险，确认安装'}
              </button>
            </div>
          </div>
        )}

        {installing && (
          <div className="mew-adv-inline-hint" role="status">
            <Loader2 size={13} className="mew-adv-spin" aria-hidden="true" /> 正在安装插件…
          </div>
        )}
      </div>
    </section>
  );
}

export default PluginsSettings;
