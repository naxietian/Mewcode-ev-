/**
 * 通用文件附件相关的纯工具：MIME 判定、File → raw base64、体积/类型展示、回放 files 归一。
 *
 * 约束与后端保持一致：
 * - 任意文件类型都可作为附件（不做扩展名白名单），仅图片走 images 白名单链路（4 张 / 5 MiB）；
 * - 通用文件单文件 ≤ 20 MiB，单条消息最多 8 个文件（图片与文件分别计数）；
 * - 非图片 media_type 缺失/非法时回退 `application/octet-stream`。
 */
import type { UserFile } from '../types/protocol';
import { formatImageSize, readFileAsDataUrl } from './images';

export const MAX_FILES_PER_MESSAGE = 8;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const FALLBACK_FILE_MEDIA_TYPE = 'application/octet-stream';

/** media_type 短标签中可读的 MIME 子类型。 */
const RAW_MEDIA_TYPES: readonly string[] = ['application/octet-stream'];

/** 扩展名 → MIME 的兜底映射（仅用于浏览器拿不到合法 `file.type` 时）。 */
const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};

/** 取文件名（去路径）的小写扩展名；无扩展名返回空串。 */
export function fileExtension(name: string): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const index = base.lastIndexOf('.');
  if (index <= 0 || index === base.length - 1) return '';
  return base.slice(index + 1).toLowerCase();
}

function isValidMediaType(value: string): boolean {
  // 只接受 `type/subtype` 形式（RFC 6838 允许的字符集），避免把 `text/plain; charset=utf-8` 或空串当合法类型。
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value);
}

/**
 * 计算上传用的 media_type：`file.type` 合法则直接使用；
 * 否则按扩展名映射（txt/md/json/csv/pdf/docx/xlsx/pptx/zip…）；再否则回退 `application/octet-stream`。
 */
export function fileMediaType(file: Pick<File, 'name' | 'type'> | { name?: string; type?: string }): string {
  const declared = (file.type ?? '').trim().toLowerCase();
  if (isValidMediaType(declared)) return declared;
  const mapped = EXTENSION_MEDIA_TYPES[fileExtension(file.name ?? '')];
  return mapped ?? FALLBACK_FILE_MEDIA_TYPE;
}

/** 读文件为原始 base64（FileReader data URL 去掉 `data:<mime>;base64,` 前缀）。 */
export async function readFileAsBase64(file: Blob): Promise<string> {
  const dataUrl = await readFileAsDataUrl(file);
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('文件读取失败');
  return dataUrl.slice(comma + 1).replace(/\s+/g, '');
}

/** 展示用体积文本（如 `1.2 MB`）；与图片共用同一格式。 */
export const formatFileSize = formatImageSize;

/** 展示用类型短标签（如 `PDF`、`MD`、`DOCX`）；优先用扩展名，其次 MIME 子类型。 */
export function fileMediaLabel(mediaType: string, name?: string): string {
  const ext = fileExtension(name ?? '');
  if (ext) return ext.toUpperCase();
  const media = (mediaType ?? '').trim().toLowerCase();
  if (media === '' || RAW_MEDIA_TYPES.includes(media)) return 'FILE';
  const sub = media.split('/')[1] ?? media;
  const cleaned = sub.split('+')[0] ?? sub;
  return (cleaned || 'FILE').toUpperCase();
}

/** 回放 files[] 归一：只保留 id/name/media_type/size 合法的条目；空数组安全。 */
export function normalizeUserFiles(raw: unknown): UserFile[] {
  if (!Array.isArray(raw)) return [];
  const out: UserFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || rec.id.trim().length === 0) continue;
    const name =
      typeof rec.name === 'string' && rec.name.trim().length > 0 ? rec.name : rec.id;
    const rawMedia = typeof rec.media_type === 'string' ? rec.media_type.trim().toLowerCase() : '';
    const mediaType = isValidMediaType(rawMedia) ? rawMedia : FALLBACK_FILE_MEDIA_TYPE;
    const size =
      typeof rec.size === 'number' && Number.isFinite(rec.size) && rec.size >= 0
        ? rec.size
        : 0;
    out.push({ id: rec.id, name, media_type: mediaType, size });
  }
  return out;
}
