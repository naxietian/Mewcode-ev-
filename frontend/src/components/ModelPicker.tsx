import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Plus, Search, Settings2, Star, X } from 'lucide-react';

/* -------------------------------------------------------------------------- */
/* 共享的模型 / 收藏辅助                                                         */
/* -------------------------------------------------------------------------- */

export const FAVORITE_MODELS_KEY = 'mewcode.favoriteModels';

/** 保序去重；空值丢弃，模型 ID 保持原样。 */
export function uniqueModels(...lists: Array<readonly (string | undefined | null)[] | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of lists) {
    for (const raw of list ?? []) {
      if (typeof raw !== 'string') continue;
      const value = raw.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/** 上下文窗口徽标：1000000 → 1M，262144 → 262.1K，128000 → 128K。 */
export function formatContextWindow(tokens?: number | null): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${thousands.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.floor(tokens));
}

export function readFavoriteModels(): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(FAVORITE_MODELS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return uniqueModels(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return [];
  }
}

export function writeFavoriteModels(models: string[]): string[] {
  const next = uniqueModels(models);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(FAVORITE_MODELS_KEY, JSON.stringify(next));
    }
  } catch {
    // 存储不可用时仅维持内存态。
  }
  return next;
}

export function toggleFavoriteModel(current: string[], model: string): string[] {
  return current.includes(model) ? current.filter((item) => item !== model) : [...current, model];
}

/** 收藏模型（localStorage `mewcode.favoriteModels`）：模型服务 picker 与模型偏好页共用。 */
export function useFavoriteModels(): [string[], (model: string) => void] {
  const [favorites, setFavorites] = useState<string[]>(() => readFavoriteModels());
  const toggleFavorite = useCallback((model: string) => {
    setFavorites((current) => writeFavoriteModels(toggleFavoriteModel(current, model)));
  }, []);
  return [favorites, toggleFavorite];
}

/* -------------------------------------------------------------------------- */
/* 模型选择 popover                                                             */
/* -------------------------------------------------------------------------- */

export interface ModelPickerProvider {
  key: string;
  name: string;
  model: string;
  models?: string[];
  availableModels?: string[];
  contextWindow?: number;
}

export interface ModelPickerProps {
  providers: ModelPickerProvider[];
  selectedProviderKey: string;
  /** 当前选中服务正在使用的模型（为空时展示“选择模型”）。 */
  currentModel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 选中某个模型：由其所属服务负责写入 model/models，并切换编辑中的服务。 */
  onSelect: (providerKey: string, model: string) => void;
  /** 手动添加模型到当前编辑中的服务。 */
  onAddManual: (model: string) => void;
  onConfigure?: () => void;
  disabled?: boolean;
}

interface ModelOption {
  key: string;
  providerKey: string;
  providerName: string;
  model: string;
  contextWindow?: number;
}

interface ModelOptionRowProps {
  id: string;
  option: ModelOption;
  isCurrent: boolean;
  isActive: boolean;
  isFavorite: boolean;
  onChoose: (providerKey: string, model: string) => void;
  onToggleFavorite: (model: string) => void;
}

interface PopoverPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

/** 单行 memo：收藏/搜索/键盘高亮变化时只重渲染真正变化的行。 */
const ModelOptionRow = memo(function ModelOptionRow({
  id,
  option,
  isCurrent,
  isActive,
  isFavorite,
  onChoose,
  onToggleFavorite,
}: ModelOptionRowProps) {
  const contextLabel = formatContextWindow(option.contextWindow);
  return (
    <div
      id={id}
      role="option"
      aria-selected={isCurrent}
      data-testid="settings-model-option"
      data-model={option.model}
      data-provider={option.providerName}
      className={`mew-model-option${isCurrent ? ' is-current' : ''}${isActive ? ' is-active' : ''}`}
      onClick={() => onChoose(option.providerKey, option.model)}
    >
      <span className="mew-model-option-main">
        <span className="mew-model-option-id" title={option.model}>
          {option.model}
        </span>
        <span className="mew-model-option-meta">
          <span className="mew-model-option-provider" title={option.providerName}>
            {option.providerName}
          </span>
          {contextLabel && (
            <span
              className="mew-model-ctx-badge"
              title={option.contextWindow ? `上下文窗口 ${option.contextWindow.toLocaleString('en-US')} tokens` : undefined}
            >
              {contextLabel}
            </span>
          )}
        </span>
      </span>
      {isCurrent && (
        <Check size={14} strokeWidth={2.2} className="mew-model-option-check" aria-hidden="true" />
      )}
      <button
        type="button"
        className={`mew-model-star${isFavorite ? ' is-fav' : ''}`}
        data-testid="settings-model-star"
        data-model={option.model}
        aria-label={isFavorite ? `取消收藏 ${option.model}` : `收藏 ${option.model}`}
        aria-pressed={isFavorite}
        title={isFavorite ? '取消收藏' : '收藏模型'}
        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          onToggleFavorite(option.model);
        }}
      >
        <Star
          size={14}
          strokeWidth={1.9}
          fill={isFavorite ? 'currentColor' : 'none'}
          aria-hidden="true"
        />
      </button>
    </div>
  );
});

/**
 * Reasonix 风格模型选择器：搜索、供应商、上下文徽标、收藏星标与当前高亮。
 * 候选项汇总全部服务的模型（按收藏优先排序），因此可按模型或供应商搜索。
 */
export const ModelPicker = memo(function ModelPicker({
  providers,
  selectedProviderKey,
  currentModel,
  open,
  onOpenChange,
  onSelect,
  onAddManual,
  onConfigure,
  disabled = false,
}: ModelPickerProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [manual, setManual] = useState('');
  const [position, setPosition] = useState<PopoverPosition | null>(null);
  const [favorites, toggleFavorite] = useFavoriteModels();
  const rawId = useId();
  const baseId = useMemo(() => `mew-model-picker-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId]);
  const listboxId = `${baseId}-listbox`;
  const optionId = useCallback((index: number) => `${baseId}-opt-${index}`, [baseId]);

  const selectedProvider = useMemo(
    () => providers.find((provider) => provider.key === selectedProviderKey),
    [providers, selectedProviderKey],
  );
  const triggerContext = formatContextWindow(selectedProvider?.contextWindow);

  const options = useMemo<ModelOption[]>(() => {
    const result: ModelOption[] = [];
    for (const provider of providers) {
      const providerName = provider.name.trim() || '未命名服务';
      const models = uniqueModels(provider.availableModels, provider.models, [provider.model]);
      for (const model of models) {
        result.push({
          key: `${provider.key}:${model}`,
          providerKey: provider.key,
          providerName,
          model,
          contextWindow: provider.contextWindow,
        });
      }
    }
    return result;
  }, [providers]);

  const ordered = useMemo<ModelOption[]>(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? options.filter(
          (option) =>
            option.model.toLowerCase().includes(q) || option.providerName.toLowerCase().includes(q),
        )
      : options;
    if (favorites.length === 0 || filtered.length <= 1) return filtered;
    const favoriteSet = new Set(favorites);
    return [...filtered].sort((a, b) => Number(favoriteSet.has(b.model)) - Number(favoriteSet.has(a.model)));
  }, [options, query, favorites]);

  // 打开时清空搜索并聚焦搜索框。
  useEffect(() => {
    if (!open) return;
    setQuery('');
    searchRef.current?.focus();
  }, [open]);

  // 打开、搜索/收藏/候选项变化后，把键盘高亮定位到当前模型（不在结果里则回到第一项）。
  // 方向键只改 activeIndex，不会改变 ordered，因此不会被此效果覆盖。
  useEffect(() => {
    if (!open) return;
    const currentIndex = ordered.findIndex(
      (option) => option.providerKey === selectedProviderKey && option.model === currentModel,
    );
    setActiveIndex(currentIndex >= 0 ? currentIndex : 0);
  }, [open, ordered, selectedProviderKey, currentModel]);

  // popover 通过 portal 挂到 body，按触发按钮位置做 fixed 定位（jsdom 下退化为视口左上角）。
  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth;
    const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight;
    const rect = trigger?.getBoundingClientRect();
    const width = Math.min(Math.max(rect?.width ?? 0, 300), Math.max(240, viewportWidth - 16));
    const left = Math.min(
      Math.max(8, rect?.left ?? 8),
      Math.max(8, viewportWidth - width - 8),
    );
    const top = rect?.bottom ?? 0;
    const bottom = rect?.top ?? 0;
    const spaceBelow = viewportHeight - top - 12;
    const spaceAbove = bottom - 12;
    const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.min(380, Math.max(160, available));
    setPosition(
      openUp
        ? { bottom: viewportHeight - bottom + 6, left, width, maxHeight }
        : { top: top + 6, left, width, maxHeight },
    );
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  // 键盘高亮项滚动到可视区。
  useEffect(() => {
    if (!open) return;
    const node = document.getElementById(optionId(activeIndex));
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [open, activeIndex, optionId]);

  // 点击 popover 外部关闭；点击触发按钮自身由 onClick 切换，不在此处理。
  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [open, onOpenChange]);

  const choose = useCallback(
    (providerKey: string, model: string) => {
      onSelect(providerKey, model);
      onOpenChange(false);
    },
    [onSelect, onOpenChange],
  );

  const moveActive = useCallback(
    (delta: number) => {
      if (ordered.length === 0) return;
      setActiveIndex((index) => {
        const next = index + delta;
        if (next < 0) return 0;
        if (next >= ordered.length) return ordered.length - 1;
        return next;
      });
    },
    [ordered.length],
  );

  const addManual = useCallback(() => {
    const value = manual.trim();
    if (!value) return;
    onAddManual(value);
    setManual('');
  }, [manual, onAddManual]);

  const handleTriggerClick = useCallback(() => {
    if (disabled) return;
    if (!open) {
      // 先算好位置再打开：popover 与搜索框同一帧挂载，聚焦效果才能落到搜索框上。
      updatePosition();
      onOpenChange(true);
    } else {
      onOpenChange(false);
    }
  }, [disabled, open, onOpenChange, updatePosition]);

  const handleSearchChange = useCallback((value: string) => {
    setQuery(value);
    setActiveIndex(0);
  }, []);

  const handleWrapperKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape' && open) {
        // 先关 popover，避免 Esc 冒泡到设置弹窗把整个对话框关掉。
        event.preventDefault();
        event.stopPropagation();
        onOpenChange(false);
        return;
      }
      if (!open) {
        if (event.key === 'ArrowDown' && event.target === triggerRef.current) {
          event.preventDefault();
          updatePosition();
          onOpenChange(true);
        }
        return;
      }
      const target = event.target as HTMLElement | null;
      // 手动输入框自己处理 Enter；按钮（星标/添加/配置）走原生点击。
      if (target?.closest('[data-model-manual-input="true"]')) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveActive(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveActive(-1);
        return;
      }
      if (event.key === 'Enter') {
        if (target?.closest('button')) return;
        const option = ordered[activeIndex];
        if (option) {
          event.preventDefault();
          choose(option.providerKey, option.model);
        }
      }
    },
    [activeIndex, choose, moveActive, onOpenChange, open, ordered],
  );

  const activeOption = ordered[activeIndex];

  return (
    <div
      ref={wrapperRef}
      className={`mew-model-picker${open ? ' is-open' : ''}`}
      onKeyDown={handleWrapperKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`mew-model-picker-trigger${open ? ' is-open' : ''}${
          currentModel.trim() ? '' : ' is-placeholder'
        }`}
        data-testid="settings-model-picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        title="选择模型"
        disabled={disabled}
        onClick={handleTriggerClick}
      >
        <span className="mew-model-picker-value">
          <span className="mew-model-picker-model">{currentModel.trim() || '选择模型'}</span>
          {triggerContext && <span className="mew-model-ctx-badge">{triggerContext}</span>}
        </span>
        <ChevronDown
          size={15}
          strokeWidth={1.9}
          className="mew-model-picker-caret"
          aria-hidden="true"
        />
      </button>

      {open &&
        position &&
        createPortal(
          <div
            ref={popoverRef}
            className="mew-model-picker-popover"
            data-testid="settings-model-picker"
            style={{
              top: position.top,
              bottom: position.bottom,
              left: position.left,
              width: position.width,
            }}
          >
          <div className="mew-model-picker-search">
            <Search size={14} strokeWidth={1.9} aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              className="mew-model-picker-search-input"
              data-testid="settings-model-search"
              value={query}
              placeholder="搜索模型或供应商…"
              aria-label="搜索模型或供应商"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => handleSearchChange(event.target.value)}
            />
            {query && (
              <button
                type="button"
                className="mew-model-picker-clear"
                aria-label="清除搜索"
                onClick={() => handleSearchChange('')}
              >
                <X size={13} strokeWidth={1.9} aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            id={listboxId}
            className="mew-model-picker-list"
            role="listbox"
            aria-label="模型列表"
            aria-activedescendant={activeOption ? optionId(activeIndex) : undefined}
            style={{ maxHeight: Math.max(120, position.maxHeight - 104) }}
            tabIndex={-1}
          >
            {ordered.length === 0 ? (
              <p className="mew-model-picker-empty" data-testid="settings-model-empty">
                {query.trim() || options.length > 0
                  ? '没有匹配的模型'
                  : '还没有可用模型；点击「刷新模型列表」或手动添加'}
              </p>
            ) : (
              ordered.map((option, index) => (
                <ModelOptionRow
                  key={option.key}
                  id={optionId(index)}
                  option={option}
                  isCurrent={option.providerKey === selectedProviderKey && option.model === currentModel}
                  isActive={index === activeIndex}
                  isFavorite={favorites.includes(option.model)}
                  onChoose={choose}
                  onToggleFavorite={toggleFavorite}
                />
              ))
            )}
          </div>

          <div className="mew-model-picker-foot">
            <div className="mew-model-manual">
              <input
                className="mew-input mew-model-manual-input"
                type="text"
                data-testid="settings-model-manual"
                data-model-manual-input="true"
                value={manual}
                placeholder="手动输入模型 ID"
                aria-label="手动添加模型"
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
                onChange={(event) => setManual(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addManual();
                  }
                }}
              />
              <button
                type="button"
                className="mew-btn mew-model-manual-add"
                data-testid="settings-model-add"
                onClick={addManual}
                disabled={disabled || manual.trim() === ''}
              >
                <Plus size={13} strokeWidth={2} aria-hidden="true" />
                <span>添加</span>
              </button>
            </div>
            {onConfigure && (
              <button
                type="button"
                className="mew-model-configure"
                data-testid="settings-model-configure"
                onClick={onConfigure}
              >
                <Settings2 size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>配置模型</span>
              </button>
            )}
          </div>
          </div>,
          document.body,
        )}
    </div>
  );
});
