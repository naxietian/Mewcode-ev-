import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Copy,
  FileText,
  Image as ImageIcon,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import { ApiError, readAttachmentFile, readWorkspaceFile, writeWorkspaceFile } from '../lib/api';
import type { WorkspaceFileRead } from '../types/protocol';

/** 预览目标：工作区文件（相对路径）或会话附件（附件 id）。 */
export type FileViewerTarget = { path: string } | { attachmentId: string };

export interface FileViewerProps {
  target: FileViewerTarget | null;
  onClose: () => void;
}

/** 超过该字节数的文本降级为纯 <pre>（不渲染行号栏），避免超大文件把 DOM 撑爆。 */
const LARGE_TEXT_THRESHOLD = 200 * 1024;

/** 与后端 WorkspaceFileService 的上限保持一致，仅用于错误提示文案。 */
const TEXT_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const TITLE_ID = 'mew-file-viewer-title';

export function formatFileBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '0 B';
  if (size < 1024) return `${Math.round(size)} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : path;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

function errorCode(e: unknown): string | undefined {
  if (e instanceof ApiError && e.body && typeof e.body === 'object') {
    const code = (e.body as { error?: unknown }).error;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorMaxBytes(e: unknown): number | undefined {
  if (e instanceof ApiError && e.body && typeof e.body === 'object') {
    const value = (e.body as { maxBytes?: unknown }).maxBytes;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }
  return undefined;
}

/** 加载失败 → 用户可读文案（区分 404 / 越界 / 过大 / 未授权）。 */
export function describeLoadError(e: unknown): string {
  if (e instanceof ApiError) {
    const code = errorCode(e);
    if (code === 'file_not_found') return '文件不存在（可能已被删除或移走）';
    if (code === 'attachment_not_found') return '附件不存在或已失效';
    if (code === 'file_too_large' || e.status === 413) {
      const max = errorMaxBytes(e);
      if (max === TEXT_MAX_BYTES) return `文件过大，暂不支持预览（文本上限 ${formatFileBytes(TEXT_MAX_BYTES)}）`;
      if (max === IMAGE_MAX_BYTES) return `图片过大，暂不支持预览（图片上限 ${formatFileBytes(IMAGE_MAX_BYTES)}）`;
      return '文件过大，暂不支持预览';
    }
    if (code === 'invalid_path' || code === 'outside_workspace') {
      return '无法打开：路径无效或不在工作区内';
    }
    if (e.status === 401 || e.status === 403) {
      return '没有访问权限，请重新通过启动日志里的完整地址打开';
    }
    if (e.status === 404) return '文件不存在';
    return `加载失败（HTTP ${e.status}）`;
  }
  return '加载失败：网络错误或服务不可用';
}

/** 保存失败 → 用户可读文案（409 冲突单独给出可操作提示）。 */
export function describeSaveError(e: unknown): string {
  if (e instanceof ApiError) {
    const code = errorCode(e);
    if (e.status === 409 || code === 'hash_mismatch') {
      return '保存冲突：文件已在外部被修改。请先复制你的修改，再关闭并重新打开文件后保存。';
    }
    if (e.status === 413 || code === 'file_too_large') {
      return `保存失败：内容超过 ${formatFileBytes(TEXT_MAX_BYTES)} 上限。`;
    }
    if (code === 'not_text') return '保存失败：目标不是文本文件。';
    if (code === 'invalid_path' || code === 'outside_workspace') {
      return '保存失败：路径无效或不在工作区内。';
    }
    if (code === 'file_not_found' || e.status === 404) return '保存失败：文件不存在（可能已被删除）。';
    if (e.status === 401 || e.status === 403) return '保存失败：没有访问权限。';
    if (code === 'invalid_request' || e.status === 400) return '保存失败：请求内容无效。';
    return `保存失败（HTTP ${e.status}）`;
  }
  return '保存失败：网络错误或服务不可用';
}

/**
 * 通用文件预览/编辑弹层（文件页签里的工作区文件 + 用户消息里的附件）。
 * - 文本：行号 + 等宽只读视图；可切换编辑、Ctrl/Cmd+S 保存、hash 冲突保护。
 * - 图片：居中展示，点击放大/还原。
 * - 二进制：仅提示大小/类型。
 * - 未保存修改时关闭（Esc / 遮罩 / 关闭按钮）会先确认，避免误丢内容。
 */
export function FileViewer({ target, onClose }: FileViewerProps) {
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [data, setData] = useState<WorkspaceFileRead | null>(null);
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const saveRef = useRef<() => void>(() => undefined);

  const targetKey = target
    ? 'path' in target
      ? `path:${target.path}`
      : `attachment:${target.attachmentId}`
    : '';

  const isAttachmentTarget = target !== null && 'attachmentId' in target;
  const ready = !loading && loadError === null && data !== null;
  const dirty = data?.kind === 'text' && content !== original;
  const readOnly = isAttachmentTarget || Boolean(data?.attachmentId);

  // 按目标加载（path 或 attachment）。reloadTick 用于「重试」。
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setData(null);
    setContent('');
    setOriginal('');
    setEditing(false);
    setSaving(false);
    setSaveError(null);
    setSaved(false);
    setZoomed(false);
    setCopied(false);
    const pending = 'path' in target ? readWorkspaceFile(target.path) : readAttachmentFile(target.attachmentId);
    pending
      .then((file) => {
        if (cancelled) return;
        setData(file);
        if (file.kind === 'text') {
          const initial = file.content ?? '';
          setContent(initial);
          setOriginal(initial);
        }
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setLoadError(describeLoadError(e));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // 只跟目标标识与重试计数联动；target 对象引用变化不重新请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, reloadTick]);

  // 打开/切换目标后把焦点放到弹层上（Esc/Ctrl+S 的键盘可达性）。
  useEffect(() => {
    if (target) dialogRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const requestClose = useCallback(() => {
    if (dirty) {
      if (window.confirm('有未保存的修改，确定放弃并关闭吗？')) onClose();
      return;
    }
    onClose();
  }, [dirty, onClose]);

  const flashSaved = useCallback(() => {
    setSaved(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      setSaved(false);
    }, 2500);
  }, []);

  const handleSave = useCallback(async () => {
    if (!data || data.kind !== 'text' || saving || readOnly) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const result = await writeWorkspaceFile(data.path, content, data.hash);
      setData((prev) =>
        prev
          ? {
              ...prev,
              size: result.size,
              hash: result.hash,
              mtime: result.mtime,
              content,
            }
          : prev,
      );
      setOriginal(content);
      setEditing(false);
      flashSaved();
    } catch (e: unknown) {
      setSaveError(describeSaveError(e));
    } finally {
      setSaving(false);
    }
  }, [content, data, flashSaved, readOnly, saving]);

  saveRef.current = () => {
    void handleSave();
  };

  // Esc 关闭（dirty 时走确认）；编辑中 Ctrl/Cmd+S 保存。
  useEffect(() => {
    if (!target) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        requestClose();
        return;
      }
      if (editing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, requestClose, target]);

  const displayName = data?.name ?? (target && 'path' in target ? basename(target.path) : '附件预览');
  const displayPath = data?.path ?? (target && 'path' in target ? target.path : '');

  const lineNumbers = useMemo(() => {
    if (content.length > LARGE_TEXT_THRESHOLD) return null;
    const count = content.length === 0 ? 1 : content.split('\n').length;
    const lines: string[] = new Array(count);
    for (let i = 0; i < count; i += 1) lines[i] = String(i + 1);
    return lines.join('\n');
  }, [content]);

  async function handleCopyPath() {
    if (!displayPath) return;
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(displayPath);
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      /* 剪贴板不可用（非安全上下文/权限拒绝）时静默失败，路径仍可手动选择复制 */
    }
  }

  function startEdit() {
    if (readOnly) return;
    setSaveError(null);
    setSaved(false);
    setEditing(true);
  }

  function cancelEdit() {
    setContent(original);
    setEditing(false);
    setSaveError(null);
    setSaved(false);
  }

  if (!target) return null;

  function renderBody() {
    if (!data) return null;
    if (data.kind === 'image') {
      if (!data.dataUrl) {
        return (
          <div className="mew-file-viewer-state mew-file-viewer-state-error" role="alert">
            <AlertTriangle size={20} aria-hidden="true" />
            <p data-testid="file-viewer-error">图片数据缺失，无法预览</p>
          </div>
        );
      }
      return (
        <div className="mew-file-viewer-image-wrap" data-testid="file-viewer-content">
          <img
            className={`mew-file-viewer-image${zoomed ? ' is-zoomed' : ''}`}
            data-testid="file-viewer-image"
            data-zoomed={zoomed ? 'true' : 'false'}
            src={data.dataUrl}
            alt={displayName}
            title={zoomed ? '点击还原' : '点击放大'}
            onClick={() => setZoomed((current) => !current)}
          />
        </div>
      );
    }
    if (data.kind === 'binary') {
      const ext = extensionOf(displayName);
      return (
        <div className="mew-file-viewer-binary" data-testid="file-viewer-binary">
          <FileText size={40} strokeWidth={1.4} aria-hidden="true" />
          <p className="mew-file-viewer-binary-title">二进制文件暂不支持预览</p>
          <p className="mew-file-viewer-binary-meta" data-testid="file-viewer-binary-meta">
            大小 {formatFileBytes(data.size)} · 类型 {ext ? ext.toUpperCase() : '未知'}
          </p>
        </div>
      );
    }
    if (editing) {
      return (
        <div className="mew-file-viewer-edit" data-testid="file-viewer-content">
          <textarea
            ref={textareaRef}
            className="mew-file-viewer-textarea"
            data-testid="file-viewer-textarea"
            aria-label={`编辑 ${displayName}`}
            value={content}
            spellCheck={false}
            wrap="off"
            readOnly={saving}
            onChange={(event) => setContent(event.target.value)}
          />
        </div>
      );
    }
    return (
      <div className="mew-file-viewer-text" data-testid="file-viewer-content">
        {content.length === 0 ? (
          <div className="mew-file-viewer-empty" data-testid="file-viewer-empty">
            （空文件）
          </div>
        ) : (
          <div className="mew-file-viewer-code">
            {lineNumbers !== null && (
              <pre className="mew-file-viewer-gutter" data-testid="file-viewer-line-numbers" aria-hidden="true">
                {lineNumbers}
              </pre>
            )}
            <pre className="mew-file-viewer-pre" data-testid="file-viewer-text">
              {content}
            </pre>
          </div>
        )}
      </div>
    );
  }

  const titleIcon =
    data?.kind === 'image' ? (
      <ImageIcon size={16} aria-hidden="true" />
    ) : (
      <FileText size={16} aria-hidden="true" />
    );

  return createPortal(
    <div
      className="mew-file-viewer-backdrop"
      data-testid="file-viewer-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        className="mew-file-viewer"
        data-testid="file-viewer"
        data-kind={data?.kind ?? 'loading'}
        data-editing={editing ? 'true' : 'false'}
        data-dirty={dirty ? 'true' : 'false'}
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        tabIndex={-1}
      >
        <header className="mew-file-viewer-head">
          <div className="mew-file-viewer-heading">
            <div className="mew-file-viewer-title-row">
              <span className="mew-file-viewer-title-icon">{titleIcon}</span>
              <h2 className="mew-file-viewer-title" id={TITLE_ID} data-testid="file-viewer-title" title={displayPath || undefined}>
                {displayName}
              </h2>
              {dirty && (
                <span className="mew-file-viewer-dirty" data-testid="file-viewer-dirty" role="status">
                  未保存
                </span>
              )}
              {saved && (
                <span className="mew-file-viewer-saved" data-testid="file-viewer-saved" role="status">
                  <Check size={12} aria-hidden="true" />
                  已保存
                </span>
              )}
            </div>
            <div className="mew-file-viewer-path-row">
              <span className="mew-file-viewer-path" data-testid="file-viewer-path" title={displayPath || undefined}>
                {displayPath || ' '}
              </span>
              {displayPath && (
                <button
                  type="button"
                  className="mew-file-viewer-copy"
                  data-testid="file-viewer-copy-path"
                  aria-label="复制路径"
                  title="复制路径"
                  onClick={() => void handleCopyPath()}
                >
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copied ? '已复制' : '复制路径'}</span>
                </button>
              )}
            </div>
          </div>
          <button
            type="button"
            className="mew-file-viewer-close"
            data-testid="file-viewer-close"
            aria-label="关闭文件预览"
            title="关闭（Esc）"
            onClick={requestClose}
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </header>

        <div className="mew-file-viewer-body">
          {loading && (
            <div className="mew-file-viewer-state" data-testid="file-viewer-loading" role="status">
              <LoaderCircle className="mew-file-viewer-spin" size={20} aria-hidden="true" />
              <span>正在加载文件…</span>
            </div>
          )}
          {!loading && loadError !== null && (
            <div className="mew-file-viewer-state mew-file-viewer-state-error" role="alert">
              <AlertTriangle size={22} aria-hidden="true" />
              <p data-testid="file-viewer-error">{loadError}</p>
              <button
                type="button"
                className="mew-file-viewer-btn"
                data-testid="file-viewer-retry"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                <span>重试</span>
              </button>
            </div>
          )}
          {ready && renderBody()}
        </div>

        {ready && data?.kind === 'text' && (
          <footer className="mew-file-viewer-foot">
            <div className="mew-file-viewer-foot-status">
              {saveError !== null && (
                <div className="mew-file-viewer-save-error" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span data-testid="file-viewer-error">{saveError}</span>
                </div>
              )}
            </div>
            <div className="mew-file-viewer-foot-actions">
              {editing ? (
                <>
                  <button
                    type="button"
                    className="mew-file-viewer-btn"
                    data-testid="file-viewer-cancel"
                    onClick={cancelEdit}
                    disabled={saving}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="mew-file-viewer-btn mew-file-viewer-btn-primary"
                    data-testid="file-viewer-save"
                    onClick={() => void handleSave()}
                    disabled={saving}
                    title="保存（Ctrl+S）"
                  >
                    {saving ? (
                      <LoaderCircle className="mew-file-viewer-spin" size={14} aria-hidden="true" />
                    ) : (
                      <Save size={14} aria-hidden="true" />
                    )}
                    <span>{saving ? '保存中…' : '保存'}</span>
                  </button>
                </>
              ) : (
                <>
                  {readOnly && <span className="mew-file-viewer-readonly">附件只读</span>}
                  {!readOnly && (
                    <button
                      type="button"
                      className="mew-file-viewer-btn mew-file-viewer-btn-primary"
                      data-testid="file-viewer-edit"
                      onClick={startEdit}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      <span>编辑</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}
