import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../lib/api';
import type { WorkspaceFileRead, WorkspaceFileWriteResult } from '../types/protocol';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    readWorkspaceFile: vi.fn(),
    readAttachmentFile: vi.fn(),
    writeWorkspaceFile: vi.fn(),
  };
});

import {
  FileViewer,
  describeLoadError,
  describeSaveError,
  formatFileBytes,
  type FileViewerTarget,
} from './FileViewer';
import { readAttachmentFile, readWorkspaceFile, writeWorkspaceFile } from '../lib/api';

const readMock = vi.mocked(readWorkspaceFile);
const readAttMock = vi.mocked(readAttachmentFile);
const writeMock = vi.mocked(writeWorkspaceFile);

const TEXT_FILE: WorkspaceFileRead = {
  path: 'src/a.ts',
  name: 'a.ts',
  size: 32,
  kind: 'text',
  content: 'const a = 1;\nconst b = 2;\n',
  hash: 'hash-1',
  mtime: 1_700_000_000_000,
};

const SAVED_RESULT: WorkspaceFileWriteResult = {
  ok: true,
  path: 'src/a.ts',
  size: 7,
  hash: 'hash-2',
  mtime: 1_700_000_000_500,
};

function renderViewer(
  target: FileViewerTarget | null = { path: 'src/a.ts' },
  onClose: () => void = vi.fn(),
) {
  return render(<FileViewer target={target} onClose={onClose} />);
}

beforeEach(() => {
  readMock.mockReset();
  readAttMock.mockReset();
  writeMock.mockReset();
  readMock.mockResolvedValue(TEXT_FILE);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FileViewer 文本预览', () => {
  it('渲染文件名/路径/等宽文本与行号，显示「编辑」按钮', async () => {
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toBeInTheDocument());

    expect(readMock).toHaveBeenCalledWith('src/a.ts');
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('role', 'dialog');
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('file-viewer-title')).toHaveTextContent('a.ts');
    expect(screen.getByTestId('file-viewer-path')).toHaveTextContent('src/a.ts');
    expect(screen.getByTestId('file-viewer-path')).toHaveAttribute('title', 'src/a.ts');

    expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('const a = 1;');
    const gutter = screen.getByTestId('file-viewer-line-numbers');
    expect(gutter.textContent).toBe('1\n2\n3');
    expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument();
    expect(screen.queryByTestId('file-viewer-textarea')).toBeNull();
    expect(screen.queryByTestId('file-viewer-dirty')).toBeNull();
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-editing', 'false');
  });

  it('空文件给出「（空文件）」占位且仍可编辑', async () => {
    readMock.mockResolvedValue({ ...TEXT_FILE, content: '', size: 0 });
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-empty')).toBeInTheDocument());
    expect(screen.getByTestId('file-viewer-empty')).toHaveTextContent('（空文件）');
    expect(screen.queryByTestId('file-viewer-text')).toBeNull();
    expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument();
  });

  it('超过 200KB 的文本降级为纯 pre（不渲染行号栏）', async () => {
    const big = 'x'.repeat(205 * 1024);
    readMock.mockResolvedValue({ ...TEXT_FILE, content: big, size: big.length });
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toBeInTheDocument());
    expect(screen.queryByTestId('file-viewer-line-numbers')).toBeNull();
    expect(screen.getByTestId('file-viewer-text').textContent).toHaveLength(big.length);
  });

  it('加载中显示 loading，加载完成后替换为正文', async () => {
    let resolve!: (value: WorkspaceFileRead) => void;
    readMock.mockReturnValue(
      new Promise<WorkspaceFileRead>((res) => {
        resolve = res;
      }),
    );
    renderViewer();
    expect(screen.getByTestId('file-viewer-loading')).toHaveTextContent('正在加载文件…');
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-kind', 'loading');
    resolve(TEXT_FILE);
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toBeInTheDocument());
    expect(screen.queryByTestId('file-viewer-loading')).toBeNull();
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-kind', 'text');
  });

  it('target 为 null 时不渲染弹层，也不发请求', () => {
    renderViewer(null);
    expect(screen.queryByTestId('file-viewer')).toBeNull();
    expect(readMock).not.toHaveBeenCalled();
  });
});

describe('FileViewer 编辑与保存', () => {
  it('编辑 → 修改 → 保存：以 baseHash 调 write，成功后更新 hash/内容并留在预览态', async () => {
    writeMock.mockResolvedValueOnce(SAVED_RESULT);
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    const textarea = screen.getByTestId('file-viewer-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe(TEXT_FILE.content);
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-editing', 'true');
    expect(screen.getByTestId('file-viewer-save')).toBeInTheDocument();
    expect(screen.getByTestId('file-viewer-cancel')).toBeInTheDocument();
    expect(screen.queryByTestId('file-viewer-edit')).toBeNull();

    fireEvent.change(textarea, { target: { value: 'changed' } });
    expect(screen.getByTestId('file-viewer-dirty')).toHaveTextContent('未保存');
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-dirty', 'true');

    fireEvent.click(screen.getByTestId('file-viewer-save'));
    await waitFor(() =>
      expect(writeMock).toHaveBeenCalledWith('src/a.ts', 'changed', 'hash-1'),
    );
    await waitFor(() => expect(screen.getByTestId('file-viewer-saved')).toBeInTheDocument());

    // 不自动关闭：留在预览态，显示新内容，退出编辑态
    expect(screen.getByTestId('file-viewer')).toBeInTheDocument();
    expect(screen.getByTestId('file-viewer-saved')).toHaveTextContent('已保存');
    expect(screen.queryByTestId('file-viewer-textarea')).toBeNull();
    expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('changed');
    expect(screen.queryByTestId('file-viewer-dirty')).toBeNull();
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-editing', 'false');

    // 再次编辑保存：baseHash 已刷新为服务端返回的新 hash
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: 'changed again' },
    });
    writeMock.mockResolvedValueOnce({ ...SAVED_RESULT, hash: 'hash-3', size: 13 });
    fireEvent.click(screen.getByTestId('file-viewer-save'));
    await waitFor(() =>
      expect(writeMock).toHaveBeenLastCalledWith('src/a.ts', 'changed again', 'hash-2'),
    );
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('changed again'));
  });

  it('编辑中 Ctrl+S 触发保存', async () => {
    writeMock.mockResolvedValueOnce(SAVED_RESULT);
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: 'via ctrl s' },
    });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() =>
      expect(writeMock).toHaveBeenCalledWith('src/a.ts', 'via ctrl s', 'hash-1'),
    );
    await waitFor(() => expect(screen.getByTestId('file-viewer-saved')).toBeInTheDocument());
  });

  it('取消编辑：丢弃草稿并恢复原文（不调用 save）', async () => {
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: 'draft to discard' },
    });
    expect(screen.getByTestId('file-viewer-dirty')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('file-viewer-cancel'));
    expect(writeMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('file-viewer-textarea')).toBeNull();
    expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('const a = 1;');
    expect(screen.queryByTestId('file-viewer-dirty')).toBeNull();

    // 再进编辑：草稿没有污染 textarea
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    expect((screen.getByTestId('file-viewer-textarea') as HTMLTextAreaElement).value).toBe(
      TEXT_FILE.content,
    );
  });

  it('保存冲突（409 hash_mismatch）：显示友好冲突文案，保持编辑态与草稿', async () => {
    writeMock.mockRejectedValueOnce(
      new ApiError(409, 'Conflict', { error: 'hash_mismatch', hash: 'hash-external' }),
    );
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: 'my edit' },
    });
    fireEvent.click(screen.getByTestId('file-viewer-save'));

    await waitFor(() => expect(screen.getByTestId('file-viewer-error')).toBeInTheDocument());
    const error = screen.getByTestId('file-viewer-error');
    expect(error).toHaveTextContent('保存冲突');
    expect(error).toHaveTextContent('文件已在外部被修改');
    // 仍在编辑态，草稿保留，dirty 仍在
    expect(screen.getByTestId('file-viewer-textarea')).toHaveValue('my edit');
    expect(screen.getByTestId('file-viewer-dirty')).toBeInTheDocument();
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-editing', 'true');
    expect(screen.queryByTestId('file-viewer-saved')).toBeNull();
  });

  it('保存失败（413 过大 / 网络错误）给出对应文案且不退出编辑', async () => {
    writeMock.mockRejectedValueOnce(
      new ApiError(413, 'Payload Too Large', { error: 'file_too_large', maxBytes: 2 * 1024 * 1024 }),
    );
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: 'too big' },
    });
    fireEvent.click(screen.getByTestId('file-viewer-save'));
    await waitFor(() =>
      expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('2.0 MB'),
    );
    expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('保存失败');
    expect(screen.getByTestId('file-viewer-textarea')).toBeInTheDocument();
  });
});

describe('FileViewer 关闭保护（dirty）', () => {
  async function makeDirty(onClose: () => void) {
    renderViewer({ path: 'src/a.ts' }, onClose);
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: 'unsaved' },
    });
    expect(screen.getByTestId('file-viewer-dirty')).toBeInTheDocument();
  }

  it('关闭按钮/遮罩/Esc 在 dirty 时都先确认：取消 → 留在弹层；确认 → 关闭', async () => {
    const onClose = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm');
    confirmSpy.mockReturnValue(false);
    await makeDirty(onClose);

    // 关闭按钮
    fireEvent.click(screen.getByTestId('file-viewer-close'));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-viewer')).toBeInTheDocument();

    // 点遮罩
    fireEvent.click(screen.getByTestId('file-viewer-backdrop'));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();

    // Esc
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(confirmSpy).toHaveBeenCalledTimes(3);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-viewer')).toBeInTheDocument();

    // 确认放弃 → 关闭
    confirmSpy.mockReturnValue(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('未修改时 Esc / 关闭按钮 / 遮罩直接关闭，不弹确认', async () => {
    const onClose = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm');
    renderViewer({ path: 'src/a.ts' }, onClose);
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toBeInTheDocument());

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('file-viewer-close'));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('file-viewer-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('编辑后改回原文（不再 dirty）时关闭不弹确认', async () => {
    const onClose = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm');
    renderViewer({ path: 'src/a.ts' }, onClose);
    await waitFor(() => expect(screen.getByTestId('file-viewer-edit')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('file-viewer-edit'));
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), { target: { value: 'changed' } });
    expect(screen.getByTestId('file-viewer-dirty')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('file-viewer-textarea'), {
      target: { value: TEXT_FILE.content },
    });
    expect(screen.queryByTestId('file-viewer-dirty')).toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('FileViewer 图片 / 二进制 / 附件', () => {
  it('图片：展示 dataUrl 图片，点击放大/还原；无编辑入口', async () => {
    readMock.mockResolvedValue({
      path: 'assets/logo.png',
      name: 'logo.png',
      size: 2048,
      kind: 'image',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      hash: 'hash-img',
      mtime: 1_700_000_000_000,
    });
    renderViewer({ path: 'assets/logo.png' });
    const img = (await screen.findByTestId('file-viewer-image')) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(img).toHaveAttribute('data-zoomed', 'false');
    expect(screen.getByTestId('file-viewer-title')).toHaveTextContent('logo.png');
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-kind', 'image');

    // 图片不提供文本编辑/保存，也不渲染行号文本区
    expect(screen.queryByTestId('file-viewer-edit')).toBeNull();
    expect(screen.queryByTestId('file-viewer-save')).toBeNull();
    expect(screen.queryByTestId('file-viewer-text')).toBeNull();

    fireEvent.click(img);
    expect(screen.getByTestId('file-viewer-image')).toHaveAttribute('data-zoomed', 'true');
    fireEvent.click(screen.getByTestId('file-viewer-image'));
    expect(screen.getByTestId('file-viewer-image')).toHaveAttribute('data-zoomed', 'false');
  });

  it('图片 dataUrl 缺失时给出错误提示', async () => {
    readMock.mockResolvedValue({
      path: 'assets/broken.png',
      name: 'broken.png',
      size: 10,
      kind: 'image',
    });
    renderViewer({ path: 'assets/broken.png' });
    await waitFor(() =>
      expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('图片数据缺失'),
    );
    expect(screen.queryByTestId('file-viewer-image')).toBeNull();
  });

  it('二进制：提示暂不支持预览并显示大小/类型，无编辑入口', async () => {
    readMock.mockResolvedValue({
      path: 'dist/app.bin',
      name: 'app.bin',
      size: 2048,
      kind: 'binary',
      hash: 'hash-bin',
      mtime: 1_700_000_000_000,
    });
    renderViewer({ path: 'dist/app.bin' });
    const binary = await screen.findByTestId('file-viewer-binary');
    expect(binary).toHaveTextContent('二进制文件暂不支持预览');
    expect(screen.getByTestId('file-viewer-binary-meta')).toHaveTextContent('大小 2.0 KB · 类型 BIN');
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-kind', 'binary');
    expect(screen.queryByTestId('file-viewer-edit')).toBeNull();
    expect(screen.queryByTestId('file-viewer-text')).toBeNull();
    expect(screen.queryByTestId('file-viewer-textarea')).toBeNull();
  });

  it('附件目标：走 readAttachmentFile，只读（无编辑入口，显示「附件只读」）', async () => {
    readAttMock.mockResolvedValue({
      path: '.mewcode/attachments/att_9.txt',
      name: 'notes.txt',
      size: 5,
      kind: 'text',
      content: 'hello',
      hash: 'hash-att',
      mtime: 1_700_000_000_000,
      attachmentId: 'att_9',
    });
    renderViewer({ attachmentId: 'att_9' });
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('hello'));
    expect(readAttMock).toHaveBeenCalledWith('att_9');
    expect(readMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-viewer-title')).toHaveTextContent('notes.txt');
    expect(screen.getByTestId('file-viewer-path')).toHaveTextContent(
      '.mewcode/attachments/att_9.txt',
    );
    expect(screen.queryByTestId('file-viewer-edit')).toBeNull();
    expect(screen.queryByTestId('file-viewer-save')).toBeNull();
    expect(screen.getByTestId('file-viewer').textContent).toContain('附件只读');
  });

  it('附件图片：返回 dataUrl 时正常渲染图片', async () => {
    readAttMock.mockResolvedValue({
      path: '.mewcode/attachments/att_img.png',
      name: 'shot.png',
      size: 100,
      kind: 'image',
      dataUrl: 'data:image/png;base64,AAAA',
      hash: 'hash-img',
      mtime: 1,
      attachmentId: 'att_img',
    });
    renderViewer({ attachmentId: 'att_img' });
    const img = await screen.findByTestId('file-viewer-image');
    expect(img).toHaveAttribute('src', 'data:image/png;base64,AAAA');
    expect(screen.queryByTestId('file-viewer-edit')).toBeNull();
  });
});

describe('FileViewer 加载失败与重试', () => {
  it('404 file_not_found → 友好错误 + 重试成功后显示内容', async () => {
    readMock
      .mockRejectedValueOnce(new ApiError(404, 'Not Found', { error: 'file_not_found' }))
      .mockResolvedValueOnce(TEXT_FILE);
    renderViewer();
    await waitFor(() =>
      expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('文件不存在'),
    );
    expect(screen.getByTestId('file-viewer')).toHaveAttribute('data-kind', 'loading');
    expect(screen.queryByTestId('file-viewer-text')).toBeNull();
    expect(screen.getByTestId('file-viewer-retry')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('file-viewer-retry'));
    await waitFor(() => expect(screen.getByTestId('file-viewer-text')).toHaveTextContent('const a = 1;'));
    expect(readMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('file-viewer-error')).toBeNull();
    expect(screen.queryByTestId('file-viewer-retry')).toBeNull();
  });

  it('413 文件过大 → 带上限的提示', async () => {
    readMock.mockRejectedValueOnce(
      new ApiError(413, 'Payload Too Large', { error: 'file_too_large', maxBytes: 2 * 1024 * 1024 }),
    );
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-error')).toBeInTheDocument());
    expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('文件过大');
    expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('2.0 MB');
  });

  it('越界/非法路径 → 路径无效提示', async () => {
    readMock.mockRejectedValueOnce(new ApiError(400, 'Bad Request', { error: 'outside_workspace' }));
    renderViewer();
    await waitFor(() => expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('路径无效'));
  });

  it('404 attachment_not_found → 附件失效提示', async () => {
    readAttMock.mockRejectedValueOnce(
      new ApiError(404, 'Not Found', { error: 'attachment_not_found' }),
    );
    renderViewer({ attachmentId: 'att_gone' });
    await waitFor(() =>
      expect(screen.getByTestId('file-viewer-error')).toHaveTextContent('附件不存在或已失效'),
    );
  });
});

describe('FileViewer 纯函数', () => {
  it('formatFileBytes 按 B/KB/MB 格式化', () => {
    expect(formatFileBytes(0)).toBe('0 B');
    expect(formatFileBytes(512)).toBe('512 B');
    expect(formatFileBytes(2048)).toBe('2.0 KB');
    expect(formatFileBytes(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatFileBytes(-1)).toBe('0 B');
  });

  it('describeLoadError / describeSaveError 覆盖主要错误码', () => {
    expect(describeLoadError(new ApiError(404, 'x', { error: 'file_not_found' }))).toContain('文件不存在');
    expect(describeLoadError(new ApiError(404, 'x', { error: 'attachment_not_found' }))).toContain('附件不存在');
    expect(describeLoadError(new ApiError(400, 'x', { error: 'invalid_path' }))).toContain('路径无效');
    expect(describeLoadError(new ApiError(413, 'x', { error: 'file_too_large', maxBytes: 8 * 1024 * 1024 }))).toContain('8.0 MB');
    expect(describeLoadError(new ApiError(401, 'x'))).toContain('没有访问权限');
    expect(describeLoadError(new ApiError(500, 'x'))).toContain('500');
    expect(describeLoadError(new Error('boom'))).toContain('网络错误');

    expect(describeSaveError(new ApiError(409, 'x', { error: 'hash_mismatch' }))).toContain('保存冲突');
    expect(describeSaveError(new ApiError(413, 'x', { error: 'file_too_large' }))).toContain('2.0 MB');
    expect(describeSaveError(new ApiError(400, 'x', { error: 'not_text' }))).toContain('不是文本文件');
    expect(describeSaveError(new ApiError(404, 'x', { error: 'file_not_found' }))).toContain('文件不存在');
    expect(describeSaveError(new ApiError(500, 'x'))).toContain('500');
    expect(describeSaveError(new Error('boom'))).toContain('网络错误');
  });
});
