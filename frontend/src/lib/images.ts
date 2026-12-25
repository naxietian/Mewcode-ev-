/**
 * 图片输入相关的纯工具：白名单校验、File → base64、data URL 解析。
 * 约束与后端保持一致：允许 4 种 MIME、单条消息最多 4 张、单张 ≤ 5 MiB。
 */
import type { ChatImagePayload, ImageMediaType } from '../types/protocol';

export const IMAGE_MEDIA_TYPES: readonly ImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function isImageMediaType(value: unknown): value is ImageMediaType {
  return typeof value === 'string' && (IMAGE_MEDIA_TYPES as readonly string[]).includes(value);
}

/**
 * 把不可信的 images 字段归一成合法载荷列表：
 * 仅保留白名单 MIME + 非空原始 base64（拒绝 data: 前缀，避免二次编码）。
 */
export function normalizeImagePayloads(raw: unknown): ChatImagePayload[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatImagePayload[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const media = (item as { media_type?: unknown }).media_type;
    const data = (item as { data?: unknown }).data;
    if (!isImageMediaType(media)) continue;
    if (typeof data !== 'string' || data.length === 0 || data.startsWith('data:')) continue;
    out.push({ media_type: media, data });
  }
  return out;
}

/** 读文件为 data URL（FileReader 在浏览器和 jsdom 测试里都可用）。 */
export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('图片读取失败'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

/** data URL → wire 载荷（剥离 `data:<mime>;base64,` 前缀，只留原始 base64）。 */
export function dataUrlToPayload(dataUrl: string): ChatImagePayload | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  const media = match[1]!.toLowerCase();
  if (!isImageMediaType(media)) return null;
  const data = match[2]!.replace(/\s+/g, '');
  if (data.length === 0) return null;
  return { media_type: media, data };
}

/** wire 载荷 → 浏览器可直接渲染的 data URL（仅用于展示，不回写发送）。 */
export function imageDataUrl(image: ChatImagePayload): string {
  return `data:${image.media_type};base64,${image.data}`;
}

/** 展示用体积文本（如 `1.2 MB`）。 */
export function formatImageSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 给不认识 MIME 的 UI 文案一个短标签（PNG/JPEG/WEBP/GIF）。 */
export function imageMediaLabel(media: string): string {
  const sub = media.split('/')[1] ?? media;
  return sub.toUpperCase();
}
