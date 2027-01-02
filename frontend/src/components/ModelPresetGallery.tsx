/// <reference types="vite/client" />
import { useMemo, useState } from 'react';
import {
  Check,
  CircleAlert,
  Eye,
  EyeOff,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { DesktopProvider, FetchModelsRequest, FetchModelsResult } from '../types/desktop';
import {
  PROVIDER_PRESETS,
  normalizeBaseUrl,
  type ProviderPreset,
} from '../lib/providerPresets';

/** 预设 vendor → assets/vendor-marks 里的文件基名（基元律动没有官方 SVG，用字母块）。 */
const MARK_FILES: Record<string, string> = {
  deepseek: 'deepseek-color',
  opencode: 'opencode',
  zhipu: 'zhipu-color',
  longcat: 'longcat-color',
  kimi: 'kimi-color',
  minimax: 'minimax-color',
  mimo: 'xiaomimimo',
  qwen: 'qwen-color',
};

const LETTER_MARKS: Record<string, string> = {
  tokenrhythm: '基',
};

/** Vite eager raw glob：构建时把 SVG 打成字符串，运行时内联渲染。 */
const MARK_SOURCES = import.meta.glob('../../assets/vendor-marks/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const MARK_BY_NAME = new Map<string, string>();
for (const [path, raw] of Object.entries(MARK_SOURCES)) {
  const file = path.split('/').pop()?.replace(/\.svg$/i, '') ?? '';
  if (file) MARK_BY_NAME.set(file, raw);
}

/**
 * 清理厂商 SVG：去掉 <title>/<style>/固定宽高/内联 style，
 * 并把品牌色 fill 改成 currentColor，让颜色跟随主题 CSS（深浅色都清晰）。
 * minimax 的渐变填充是 url(#...)，保持原样。
 */
function sanitizeMark(raw: string): string {
  return raw
    .replace(/<title>[\s\S]*?<\/title>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\s(?:width|height)="[^"]*"/gi, '')
    .replace(/\sstyle="[^"]*"/gi, '')
    .replace(/\bfill="#[0-9a-fA-F]{3,8}"/g, 'fill="currentColor"');
}

interface VendorMarkProps {
  vendor: string;
  size?: number;
  className?: string;
}

/** 厂商图标：已知厂商渲染内联 SVG，基元律动用品牌样式字母块「基」。 */
export function VendorMark({ vendor, size = 18, className = '' }: VendorMarkProps) {
  const file = MARK_FILES[vendor];
  const raw = file ? MARK_BY_NAME.get(file) : undefined;
  const letter = LETTER_MARKS[vendor];
  if (!raw) {
    return (
      <span
        className={`mew-vendor-mark mew-vendor-mark-letter${className ? ` ${className}` : ''}`}
        data-mark={vendor}
        aria-hidden="true"
        style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.56)) }}
      >
        {letter ?? '·'}
      </span>
    );
  }
  return (
    <span
      className={`mew-vendor-mark${className ? ` ${className}` : ''}`}
      data-mark={vendor}
      aria-hidden="true"
      style={{ width: size, height: size }}
      dangerouslySetInnerHTML={{ __html: sanitizeMark(raw) }}
    />
  );
}

export interface PresetSubmission {
  preset: ProviderPreset;
  baseUrl: string;
  apiKey: string;
  models: string[];
}

interface ModelPresetGalleryProps {
  presets?: readonly ProviderPreset[];
  existingProviders: readonly DesktopProvider[];
  fetchModels?: (req: FetchModelsRequest) => Promise<FetchModelsResult>;
  saving: boolean;
  saveError: string | null;
  saveOk: string | null;
  onClearFeedback: () => void;
  onSubmit: (input: PresetSubmission) => void;
}

function hostOf(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, '');
  } catch {
    return value;
  }
}

function PresetGallery({
  presets = PROVIDER_PRESETS,
  existingProviders,
  fetchModels,
  saving,
  saveError,
  saveOk,
  onClearFeedback,
  onSubmit,
}: ModelPresetGalleryProps) {
  const first = presets[0];
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(first?.id ?? '');
  const [baseUrl, setBaseUrl] = useState(first?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>(first ? [...first.models] : []);
  const [selectedModels, setSelectedModels] = useState<string[]>(first ? [...first.models] : []);
  const [fetching, setFetching] = useState(false);
  const [fetchNote, setFetchNote] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return presets;
    return presets.filter((preset) =>
      [preset.label, preset.name, preset.vendor, preset.description, preset.keyEnv, preset.baseUrl, ...preset.models].some(
        (text) => text.toLowerCase().includes(keyword),
      ),
    );
  }, [presets, query]);

  const selectedPreset = presets.find((preset) => preset.id === selectedId) ?? first;
  if (!selectedPreset) return null;

  const normalizedBase = normalizeBaseUrl(baseUrl);
  const existing = normalizedBase
    ? existingProviders.find(
        (provider) => provider.baseUrl.trim() && normalizeBaseUrl(provider.baseUrl) === normalizedBase,
      )
    : undefined;
  const hasSavedKey = Boolean(existing?.apiKey.trim() || existing?.apiKeyStored);
  const allSelected =
    availableModels.length > 0 && availableModels.every((model) => selectedModels.includes(model));

  function selectPreset(preset: ProviderPreset) {
    if (preset.id === selectedPreset.id) return;
    setSelectedId(preset.id);
    setBaseUrl(preset.baseUrl);
    setApiKey('');
    setShowKey(false);
    setAvailableModels([...preset.models]);
    setSelectedModels([...preset.models]);
    setFetching(false);
    setFetchNote(null);
    onClearFeedback();
  }

  function toggleModel(model: string) {
    onClearFeedback();
    setSelectedModels((current) => {
      if (current.includes(model)) {
        if (current.length <= 1) return current; // 至少保留 1 个模型
        return current.filter((item) => item !== model);
      }
      // 保持当前列表顺序，便于默认模型（第一个）稳定落在首位。
      return availableModels.filter((item) => item === model || current.includes(item));
    });
  }

  function selectAllModels() {
    onClearFeedback();
    setSelectedModels([...availableModels]);
  }

  async function handleRefreshModels() {
    if (saving || fetching) return;
    onClearFeedback();
    const url = baseUrl.trim();
    if (!/^https?:\/\//i.test(url)) {
      setFetchNote({ kind: 'error', text: '请先填写合法的 API 地址（以 http:// 或 https:// 开头）' });
      return;
    }
    const key = apiKey.trim() || existing?.apiKey.trim() || '';
    if (!key) {
      setFetchNote({ kind: 'error', text: '请先填写 API Key（或已有保存的密钥）再拉取模型列表' });
      return;
    }
    if (!fetchModels) {
      setFetchNote({ kind: 'error', text: '当前环境不支持拉取模型列表（请在桌面端使用）' });
      return;
    }
    setFetching(true);
    setFetchNote(null);
    try {
      const result = await fetchModels({
        baseUrl: url,
        apiKey: key,
        protocol: selectedPreset.protocol,
      });
      if (!result?.ok) {
        setFetchNote({ kind: 'error', text: result?.error || '拉取模型列表失败' });
        return;
      }
      const returned = Array.isArray(result.models)
        ? result.models.filter((model): model is string => typeof model === 'string' && model.trim() !== '')
        : [];
      // 默认模型优先，其次远端返回顺序，最后保留预设里其余模型（远端未返回的别名/旧模型）。
      const merged: string[] = [];
      for (const model of [selectedPreset.defaultModel, ...returned, ...selectedPreset.models]) {
        if (model && !merged.includes(model)) merged.push(model);
      }
      const selectAllBefore =
        availableModels.length > 0 && availableModels.every((model) => selectedModels.includes(model));
      const nextSelected = selectAllBefore
        ? merged
        : merged.filter(
            (model) => selectedModels.includes(model) || model === selectedPreset.defaultModel,
          );
      setAvailableModels(merged);
      setSelectedModels(nextSelected.length > 0 ? nextSelected : [selectedPreset.defaultModel]);
      setFetchNote({
        kind: 'ok',
        text:
          returned.length > 0
            ? `已从厂商拉取 ${returned.length} 个模型，共 ${merged.length} 个候选`
            : `接口返回 0 个模型，保留预设的 ${selectedPreset.models.length} 个模型`,
      });
    } catch (error) {
      setFetchNote({
        kind: 'error',
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setFetching(false);
    }
  }

  function handleSubmit() {
    if (saving) return;
    const models = availableModels.filter((model) => selectedModels.includes(model));
    onSubmit({
      preset: selectedPreset,
      baseUrl,
      apiKey,
      models: models.length > 0 ? models : [selectedPreset.defaultModel],
    });
  }

  const keyPlaceholder = `设置 ${selectedPreset.keyEnv}（保存在本机 ~/.mewcode/config.yaml）`;
  const addLabel = existing ? '保存并设为当前' : '添加供应商';

  return (
    <div className="mew-preset-gallery" data-testid="settings-model-presets">
      <div className="mew-preset-body">
        <aside className="mew-preset-sidebar" aria-label="推荐预设列表">
          <div className="mew-preset-search">
            <Search size={14} strokeWidth={1.9} className="mew-preset-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="mew-preset-search-input"
              data-testid="preset-search"
              value={query}
              placeholder="搜索厂商或模型…"
              aria-label="搜索厂商或模型"
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="mew-preset-search-clear"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
              >
                <X size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="mew-preset-list" role="listbox" aria-label="推荐预设">
            {filtered.map((preset) => {
              const selected = preset.id === selectedPreset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`mew-preset-item${selected ? ' is-selected' : ''}`}
                  data-testid={`preset-vendor-${preset.id}`}
                  onClick={() => selectPreset(preset)}
                >
                  <VendorMark vendor={preset.vendor} size={20} className="mew-preset-item-mark" />
                  <span className="mew-preset-item-text">
                    <span className="mew-preset-item-label">{preset.label}</span>
                    <span className="mew-preset-item-sub">{hostOf(preset.baseUrl)}</span>
                  </span>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <div className="mew-preset-list-empty" data-testid="preset-empty">
                没有匹配的供应商
              </div>
            )}
          </div>
        </aside>

        <div className="mew-preset-detail" data-testid="preset-detail">
          <div className="mew-preset-head">
            <span className="mew-preset-head-mark">
              <VendorMark vendor={selectedPreset.vendor} size={26} />
            </span>
            <div className="mew-preset-head-text">
              <h4 className="mew-preset-title" data-testid="preset-title">
                {selectedPreset.label}
              </h4>
              <p className="mew-preset-desc">{selectedPreset.description}</p>
            </div>
          </div>

          <div className="mew-preset-fields">
            <div className="mew-field">
              <span className="mew-field-label">API 格式</span>
              <div className="mew-preset-format" data-testid="preset-api-format">
                <span className="mew-preset-format-name">Chat Completions</span>
                <code className="mew-preset-format-path">/chat/completions</code>
              </div>
              <span className="mew-field-hint">
                走 OpenAI 兼容协议（openai-compat），请求路径由桌面壳自动补全。
              </span>
            </div>

            <div className="mew-field">
              <label className="mew-field-label" htmlFor="mew-preset-baseurl">
                Base URL
              </label>
              <input
                id="mew-preset-baseurl"
                className="mew-input"
                type="url"
                data-testid="preset-baseurl"
                value={baseUrl}
                spellCheck={false}
                placeholder={selectedPreset.baseUrl}
                disabled={saving}
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                  onClearFeedback();
                }}
              />
            </div>

            <div className="mew-field">
              <label className="mew-field-label" htmlFor="mew-preset-apikey">
                API Key
              </label>
              <div className="mew-secret-input">
                <input
                  id="mew-preset-apikey"
                  className="mew-input"
                  type={showKey ? 'text' : 'password'}
                  data-testid="preset-apikey"
                  value={apiKey}
                  placeholder={keyPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    onClearFeedback();
                  }}
                />
                <button
                  type="button"
                  className="mew-secret-toggle"
                  data-testid="preset-toggle-apikey"
                  aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                  aria-pressed={showKey}
                  onClick={() => setShowKey((value) => !value)}
                >
                  {showKey ? (
                    <EyeOff size={14} strokeWidth={1.8} aria-hidden="true" />
                  ) : (
                    <Eye size={14} strokeWidth={1.8} aria-hidden="true" />
                  )}
                </button>
              </div>
              {hasSavedKey ? (
                <span className="mew-preset-key-hint is-saved" data-testid="preset-saved-key-hint">
                  <ShieldCheck size={13} strokeWidth={1.9} aria-hidden="true" />
                  <span>
                    此连接已有可用的已保存密钥。
                    <span className="mew-preset-key-hint-sub">
                      留空即可沿用该密钥；填写新 Key 会覆盖旧密钥。
                    </span>
                  </span>
                </span>
              ) : (
                <span className="mew-field-hint" data-testid="preset-key-hint">
                  {apiKey.trim()
                    ? '密钥仅保存在本机配置文件中，不会写入日志。'
                    : `留空时后端读取环境变量 ${selectedPreset.keyEnv}；密钥仅保存在本机配置文件中，不会写入日志。`}
                </span>
              )}
            </div>

            <div className="mew-field mew-preset-models-field">
              <div className="mew-preset-models-head">
                <div className="mew-preset-models-title">
                  <span className="mew-field-label">模型列表</span>
                  <span className="mew-preset-models-count" data-testid="preset-model-count">
                    已选择 {selectedModels.length} / {availableModels.length}
                  </span>
                </div>
                <div className="mew-preset-models-actions">
                  <button
                    type="button"
                    className="mew-btn mew-preset-refresh"
                    data-testid="preset-refresh-models"
                    title="按当前 Base URL 与 API Key 从厂商拉取最新模型列表"
                    disabled={saving || fetching}
                    onClick={() => void handleRefreshModels()}
                  >
                    <RefreshCw
                      size={11}
                      strokeWidth={2}
                      className={fetching ? 'mew-spin' : undefined}
                      aria-hidden="true"
                    />
                    <span>{fetching ? '拉取中…' : '拉取模型'}</span>
                  </button>
                  <button
                    type="button"
                    className="mew-btn mew-preset-select-all"
                    data-testid="preset-select-all"
                    disabled={saving || allSelected}
                    onClick={selectAllModels}
                  >
                    全选
                  </button>
                </div>
              </div>
              <div
                className="mew-preset-models"
                role="group"
                aria-label="预设模型列表"
                data-testid="preset-model-list"
              >
                {availableModels.map((model) => {
                  const checked = selectedModels.includes(model);
                  return (
                    <button
                      key={model}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={model}
                      className={`mew-preset-model${checked ? ' is-checked' : ''}`}
                      data-testid="preset-model-option"
                      data-model={model}
                      disabled={saving || (checked && selectedModels.length === 1)}
                      onClick={() => toggleModel(model)}
                    >
                      <span className="mew-preset-model-check" aria-hidden="true">
                        {checked && <Check size={10} strokeWidth={2.6} />}
                      </span>
                      <span className="mew-preset-model-name">{model}</span>
                    </button>
                  );
                })}
              </div>
              {fetchNote ? (
                <span
                  className={`mew-preset-fetch-status is-${fetchNote.kind}`}
                  data-testid="preset-fetch-status"
                  data-kind={fetchNote.kind}
                  role={fetchNote.kind === 'error' ? 'alert' : 'status'}
                  aria-live="polite"
                >
                  {fetchNote.text}
                </span>
              ) : null}
              <span className="mew-field-hint">
                默认全选；至少保留 1 个。填好 API Key 后可点「拉取模型」获取厂商最新列表；第一个选中的模型作为当前模型，保存后仍可在「自定义供应商」里继续调整。
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="mew-model-actions mew-preset-actions">
        <div className="mew-model-action-status" data-testid="preset-status" aria-live="polite">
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
            className="mew-btn mew-settings-primary mew-preset-add-btn"
            data-testid="preset-add"
            disabled={saving}
            onClick={handleSubmit}
          >
            {saving ? (
              <LoaderCircle size={13} className="mew-spin" aria-hidden="true" />
            ) : existing ? (
              <Check size={13} strokeWidth={2.2} aria-hidden="true" />
            ) : (
              <Plus size={13} strokeWidth={2.2} aria-hidden="true" />
            )}
            <span>{saving ? '添加中…' : addLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export default PresetGallery;
