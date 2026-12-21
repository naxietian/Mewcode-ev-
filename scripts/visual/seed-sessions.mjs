#!/usr/bin/env node
/**
 * 视觉验收种子会话生成器（M6-A）。
 *
 * 直接按 mewcode 落盘格式写 `.mewcode/sessions/<sessionId>.jsonl`，不需要跑后端：
 *   - 每行一条记录：{ role, content, ts, tool_uses?, tool_results? }
 *   - ts 是 epoch 秒；tool_use = { tool_use_id, tool_name, arguments }
 *   - tool_result = { tool_use_id, content, is_error }，落在下一条 role:"user" 记录里
 *   - 检查点：.mewcode/file-history/<sessionId>/snapshots.jsonl + `<hash>@v<n>` / `<hash>@s<id>` 备份
 *   - 侧车：`<sid>.usage.jsonl`（逐轮用量）、`<sid>.changes.jsonl`（结构化文件变更，回放 file_change）、
 *     `<sid>.todos.json`（待办快照），字段与 SessionManager 落盘格式一致
 *   - updatedAt 取会话文件 mtime；标题取第一条 user 记录的完整 content
 *
 * 用法：
 *   node scripts/visual/seed-sessions.mjs [--workdir <dir>] [--now <epoch-ms|ISO>] [--fresh]
 *
 * 默认 workdir = <repo>/.cache/visual/workdir（也是 preview.ps1 启动 jar 时的 WorkingDirectory）。
 * 生成的四个历史会话 + 一个富内容当前会话，覆盖回放可还原的全部块类型：
 *   replay_user（用户气泡）、replay_assistant（Markdown）、tool_use/tool_result（工具成功/失败/长输出）、
 *   checkpoint（检查点）；另配好亮/暗主题、侧栏分组（今天/昨天/更早）与搜索所需的数据。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_WORKDIR = path.join(REPO_ROOT, '.cache', 'visual', 'workdir');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = { workdir: DEFAULT_WORKDIR, fresh: false, now: Date.now(), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fresh') opts.fresh = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--workdir') opts.workdir = path.resolve(argv[++i] ?? '');
    else if (arg.startsWith('--workdir=')) opts.workdir = path.resolve(arg.slice('--workdir='.length));
    else if (arg === '--now') opts.now = parseNow(argv[++i] ?? '');
    else if (arg.startsWith('--now=')) opts.now = parseNow(arg.slice('--now='.length));
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function parseNow(raw) {
  if (!raw) throw new Error('--now 需要一个毫秒时间戳或 ISO 时间');
  if (/^\d+$/.test(raw)) return Number(raw);
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new Error(`无法解析 --now: ${raw}`);
  return ms;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
const pad2 = (n) => String(n).padStart(2, '0');

function dateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}

function timeKey(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/** 本地时间：相对 now 的 daysAgo 天前 hh:mm。 */
function localAt(now, daysAgo, hh, mm) {
  const d = new Date(now);
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hh, mm, 0, 0);
  return d.getTime();
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

/** FileHistory 的备份名：SHA-256(绝对路径 UTF-8) 前 8 字节 hex（16 字符）。 */
function hashPrefix(absPath) {
  return createHash('sha256').update(absPath, 'utf8').digest('hex').slice(0, 16);
}

/** 会话 id：YYYYMMDD-HHMM-<标题哈希 4 位>，与真实 sessionId 形态一致。 */
function sessionIdFor(timeMs, title) {
  const tail = createHash('sha1').update(title, 'utf8').digest('hex').slice(0, 4);
  return `${dateKey(timeMs)}-${timeKey(timeMs)}-${tail}`;
}

function toolIdFor(sessionId, seq) {
  return 'toolu_01' + createHash('sha1').update(`${sessionId}:${seq}`, 'utf8').digest('hex').slice(0, 14);
}

// ---------------------------------------------------------------------------
// EditFile 的 diff（对齐 DiffUtil.buildDiff：公共前后缀 + 3 行上下文 + 200 行上限）
// ---------------------------------------------------------------------------
function buildDiff(oldText, newText) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aStart = prefix;
  const aEnd = a.length - suffix;
  const bStart = prefix;
  const bEnd = b.length - suffix;

  const ctxBefore = Math.min(3, aStart);
  const ctxAfter = Math.min(3, suffix);
  const out = [];
  const fmt = (mark, lineNo, text) => `${mark} ${String(lineNo).padStart(4)}  ${text}`;

  for (let i = aStart - ctxBefore; i < aStart; i += 1) out.push(fmt(' ', i + 1, a[i]));
  for (let i = aStart; i < aEnd; i += 1) out.push(fmt('-', i + 1, a[i]));
  for (let i = bStart; i < bEnd; i += 1) out.push(fmt('+', i + 1, b[i]));
  for (let k = 0; k < ctxAfter; k += 1) out.push(fmt(' ', aEnd + 1 + k, a[aEnd + k]));

  let truncated = false;
  if (out.length > 200) {
    out.length = 200;
    out.push('  … (diff truncated at 200 lines)');
    truncated = true;
  }
  return { text: out.join('\n'), additions: bEnd - bStart, removals: aEnd - aStart, truncated };
}

// ---------------------------------------------------------------------------
// 会话构造器：在内存里维护「工作目录文件状态」，工具结果按真实实现生成
// ---------------------------------------------------------------------------
function createBuilder({ id, startMs, workDir }) {
  const files = new Map(); // rel(/) -> content
  const tracked = new Map(); // abs -> { rel, version }
  const backups = []; // { name, content }
  const snapshots = [];
  const records = [];
  const changes = []; // { toolId, path, kind, before, after } → <sid>.changes.jsonl
  const usageRecords = []; // { turn, input, output, ts } → <sid>.usage.jsonl
  let todos = null; // TodoStore.Item[] → <sid>.todos.json
  let currentToolId = '';
  let clock = startMs;
  let toolSeq = 0;
  let snapSeq = 0;

  const absOf = (rel) => path.resolve(workDir, rel);
  const hex = (rel) => hashPrefix(absOf(rel));
  const absKey = (rel) => absOf(rel);

  function tick(gapSec = 20) {
    clock += gapSec * 1000;
    return Math.floor(clock / 1000);
  }

  function track(rel) {
    const key = absKey(rel);
    const old = files.get(rel);
    const prev = tracked.get(key);
    const version = prev ? prev.version + 1 : 1;
    if (old !== undefined) {
      backups.push({ name: `${hex(rel)}@v${version}`, content: old });
    }
    tracked.set(key, { rel, version });
  }

  function ok(content) {
    return { content, isError: false };
  }

  function err(content) {
    return { content, isError: true };
  }

  /** 预置只读基线文件：不写记录、不进入追踪（用于 ReadFile/Grep/EditFile 的原始内容）。 */
  function seed(rel, content) {
    files.set(rel, content);
  }

  // ---- 工具实现（对齐 Tool 输出格式） ----
  function writeFile(rel, content) {
    const before = files.get(rel);
    track(rel);
    files.set(rel, content);
    // 对齐 FileChangeProbe：WriteFile 首次落盘是 create，覆盖已有文件是 modify
    changes.push({
      toolId: currentToolId,
      path: rel,
      kind: before === undefined ? 'create' : 'modify',
      before: before ?? '',
      after: content,
    });
    return ok(`Successfully wrote to ${rel}`);
  }

  function editFile(rel, oldStr, newStr) {
    if (!files.has(rel)) return err(`Error: file not found: ${rel}`);
    const cur = files.get(rel);
    const idx = cur.indexOf(oldStr);
    if (idx < 0) return err('Error: old_string not found in file');
    const second = cur.indexOf(oldStr, idx + 1);
    if (second >= 0) {
      let count = 0;
      let from = 0;
      while (cur.indexOf(oldStr, from) >= 0) {
        count += 1;
        from = cur.indexOf(oldStr, from) + 1;
      }
      return err(`Error: old_string found ${count} times, must be unique`);
    }
    track(rel);
    const next = cur.slice(0, idx) + newStr + cur.slice(idx + oldStr.length);
    files.set(rel, next);
    changes.push({ toolId: currentToolId, path: rel, kind: 'modify', before: cur, after: next });
    const diff = buildDiff(cur, next);
    const addS = diff.additions === 1 ? '' : 's';
    const remS = diff.removals === 1 ? '' : 's';
    return ok(
      `Updated ${rel} with ${diff.additions} addition${addS} and ${diff.removals} removal${remS}\n${diff.text}`,
    );
  }

  function readFile(rel, offset, limit) {
    if (!files.has(rel)) return err(`Error: file not found: ${rel}`);
    const lines = files.get(rel).split('\n');
    const start = Math.max(0, (offset ?? 1) - 1);
    const end = limit ? Math.min(lines.length, start + limit) : lines.length;
    let out = '';
    for (let i = start; i < end; i += 1) out += `${i + 1}\t${lines[i]}\n`;
    return ok(out);
  }

  function grep(pattern, scope) {
    const regex = new RegExp(pattern);
    const prefix = scope ? scope.replace(/\/+$/, '') + '/' : '';
    const matches = [];
    for (const rel of [...files.keys()].sort()) {
      if (!rel.startsWith(prefix)) continue;
      const shown = prefix ? rel.slice(prefix.length).replace(/\//g, '\\') : rel.replace(/\//g, '\\');
      const lines = files.get(rel).split('\n');
      lines.forEach((line, i) => {
        if (regex.test(line)) matches.push(`${shown}:${i + 1}:${line}`);
      });
    }
    if (matches.length === 0) return ok('No matches found.');
    return ok(matches.join('\n'));
  }

  function glob(pattern) {
    const regex = globToRegExp(pattern);
    const hits = [...files.keys()].filter((rel) => regex.test(rel)).sort();
    if (hits.length === 0) return ok('No files matched the pattern.');
    return ok(hits.map((rel) => rel.replace(/\//g, '\\')).join('\n'));
  }

  /** 执行一个 tool_use：按 toolName 分派；可显式传 result 覆盖（Bash 等）。 */
  function exec(use) {
    // use() 返回的是真实线上格式 { tool_use_id, tool_name, arguments, result }；
    // 这里按 tool_name / arguments 取值（与 JSONL 中 tool_uses 的字段名一致）。
    const toolName = use.tool_name;
    const args = use.arguments ?? {};
    if (use.result) return use.result;
    currentToolId = use.tool_use_id;
    try {
      switch (toolName) {
        case 'ReadFile':
          return readFile(args.file_path, args.offset, args.limit);
        case 'WriteFile':
          return writeFile(args.file_path, args.content);
        case 'EditFile':
          return editFile(args.file_path, args.old_string, args.new_string);
        case 'Grep':
          return grep(args.pattern, args.path ?? '');
        case 'Glob':
          return glob(args.pattern);
        default:
          return err(`Error: unknown tool ${toolName}`);
      }
    } catch (e) {
      return err(`Error: ${e.message}`);
    }
  }

  function use(toolName, args, result) {
    toolSeq += 1;
    const tool_use_id = toolIdFor(id, toolSeq);
    return { tool_use_id, tool_name: toolName, arguments: args, result };
  }

  // ---- 写入记录 ----
  function user(content, gapSec = 18) {
    const ts = tick(gapSec);
    records.push({ role: 'user', content, ts });
    return records.length - 1;
  }

  /** 助手记录：text 可为空串；uses 为 tool use 数组。 */
  function assistant(text, uses = [], gapSec = 14) {
    const ts = tick(gapSec);
    const rec = { role: 'assistant', content: text, ts };
    // 落盘时只保留真实格式的三个字段，不把脚本内部的 result 写进 JSONL。
    if (uses.length > 0) {
      rec.tool_uses = uses.map((u) => ({
        tool_use_id: u.tool_use_id,
        tool_name: u.tool_name,
        arguments: u.arguments,
      }));
    }
    records.push(rec);
    return records.length - 1;
  }

  /** 工具结果记录：role:"user"、content 为空串、tool_results 数组。 */
  function toolResults(uses, gapSec = 8) {
    const ts = tick(gapSec);
    const tool_results = uses.map((u) => {
      const r = exec(u);
      return {
        tool_use_id: u.tool_use_id,
        content: r.content,
        is_error: r.isError,
      };
    });
    records.push({ role: 'user', content: '', ts, tool_results });
    return records.length - 1;
  }

  /**
   * 审批结算记录（M6-B 回放契约）：落盘为 role:"system", type:"permission"，
   * 回放时成对发出 permission_request + permission_settled，锚定同一条 record。
   */
  function permission(rec, gapSec = 8) {
    const ts = tick(gapSec);
    records.push({ role: 'system', type: 'permission', content: '', ts, permission: rec });
    return records.length - 1;
  }

  /**
   * 追问结算记录（M6-B 回放契约）：落盘为 role:"system", type:"ask_user"，
   * 回放时成对发出 ask_user + ask_user_settled，answers 以问题文本为 key。
   */
  function askUser(rec, gapSec = 8) {
    const ts = tick(gapSec);
    records.push({ role: 'system', type: 'ask_user', content: '', ts, ask_user: rec });
    return records.length - 1;
  }

  /** 在「某条用户消息之后、助手响应之前」落检查点：recordCount = 当前已落盘记录数。 */
  function checkpoint(userText) {
    snapSeq += 1;
    const recordCount = records.length;
    const backupsMap = {};
    for (const [abs, info] of tracked) {
      const content = files.get(info.rel);
      if (content === undefined) continue;
      const backupName = `${hex(info.rel)}@s${snapSeq}`;
      backups.push({ name: backupName, content });
      backupsMap[abs] = { backupName, version: info.version };
    }
    snapshots.push({
      id: snapSeq,
      messageIndex: recordCount,
      recordCount,
      userText,
      backups: backupsMap,
      // SnapshotRow.ts 用 epoch-millis long（FileHistory.SnapshotRow: ts 为 epoch-millis），
      // 不能写秒；否则 /checkpoints 与 CheckpointMarker 会显示成 1970 年。
      ts: clock,
    });
  }

  /** 记录一轮用量采样（落 <sid>.usage.jsonl；ts 为 epoch 秒，与 saveUsage 一致）。 */
  function usage(turn, input, output) {
    usageRecords.push({ turn, input, output, ts: Math.floor(clock / 1000) });
  }

  /** 记录最终待办快照（落 <sid>.todos.json；字段对齐 TodoStore.Item）。 */
  function setTodos(items) {
    todos = items.map((item, i) => ({
      id: item.id ?? `t${i + 1}`,
      content: item.content,
      status: item.status,
      priority: item.priority ?? null,
    }));
  }

  return {
    id,
    startMs,
    records,
    snapshots,
    backups,
    changes,
    usageRecords,
    get todos() {
      return todos;
    },
    files,
    tracked,
    get nowMs() {
      return clock;
    },
    user,
    assistant,
    toolResults,
    permission,
    askUser,
    use,
    checkpoint,
    writeFile,
    editFile,
    seed,
    usage,
    setTodos,
  };
}

// 极简 glob -> RegExp：支持双星号（可跨目录）、单星号与问号。
function globToRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+.|()[]{}'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  return new RegExp('^' + out + '$');
}

// ===========================================================================
// 富内容会话「为 mewcode 增加搜索高亮并修复移动端侧栏」的源码快照
// （只存在于种子工作目录里，用于 ReadFile/EditFile/Grep 输出与 diff 的真实感）
// ===========================================================================
const SRC_HIGHLIGHT_V1 = `// 把文本按关键词切成片段，供 React 渲染高亮。
export interface HighlightPart {
  text: string;
  match: boolean;
}

/**
 * 大小写不敏感地切分文本，保留原文大小写。
 * 查询为空时返回整段原文，不产生空片段。
 */
export function splitHighlight(text: string, query: string): HighlightPart[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [{ text, match: false }];

  const haystack = text.toLowerCase();
  const parts: HighlightPart[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const hit = haystack.indexOf(needle, cursor);
    if (hit < 0) {
      parts.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (hit > cursor) {
      parts.push({ text: text.slice(cursor, hit), match: false });
    }
    // 这里直接用了小写 needle，把原文的大小写弄丢了
    parts.push({ text: needle, match: true });
    cursor = hit + needle.length;
  }

  return parts;
}
`;

const HIGHLIGHT_EDIT_OLD = `    // 这里直接用了小写 needle，把原文的大小写弄丢了
    parts.push({ text: needle, match: true });`;

const HIGHLIGHT_EDIT_NEW = `    parts.push({ text: text.slice(hit, hit + needle.length), match: true });`;

const SRC_DOM_V1 = `// 在已渲染的消息 DOM 里把关键词包成 <mark class="mew-hl">。
import { splitHighlight } from './highlight';

export const HIGHLIGHT_CLASS = 'mew-hl';

const ALLOWED_TAGS = new Set([
  'P',
  'LI',
  'TD',
  'TH',
  'CODE',
  'EM',
  'STRONG',
  'A',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'SPAN',
]);

function collectTextNodes(root: HTMLElement): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const parent = current.parentElement;
    const value = current.nodeValue ?? '';
    if (
      parent &&
      value.trim() &&
      !parent.closest('mark.' + HIGHLIGHT_CLASS) &&
      ALLOWED_TAGS.has(parent.tagName)
    ) {
      nodes.push(current as Text);
    }
    current = walker.nextNode();
  }
  return nodes;
}

/** 清掉 root 内所有高亮，并合并被切开的文本节点。 */
export function clearHighlight(root: HTMLElement): void {
  for (const mark of Array.from(root.querySelectorAll('mark.' + HIGHLIGHT_CLASS))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark);
    parent.normalize();
  }
}

/** 在 root 内标记所有命中，返回标记数量。 */
export function highlightIn(root: HTMLElement, query: string): number {
  clearHighlight(root);
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;

  const nodes = collectTextNodes(root);
  let count = 0;

  for (const node of nodes) {
    const text = node.nodeValue ?? '';
    const parts = splitHighlight(text, needle);
    if (!parts.some((part) => part.match)) continue;

    const frag = document.createDocumentFragment();
    for (const part of parts) {
      if (part.match) {
        const mark = document.createElement('mark');
        mark.className = HIGHLIGHT_CLASS;
        mark.textContent = part.text;
        frag.appendChild(mark);
        count += 1;
      } else {
        frag.appendChild(document.createTextNode(part.text));
      }
    }
    node.parentNode.replaceChild(frag, node);
  }

  return count;
}
`;

const DOM_EDIT_OLD = `    node.parentNode.replaceChild(frag, node);
  }`;

const DOM_EDIT_NEW = `    const parent = node.parentNode;
    if (!parent) continue;
    parent.replaceChild(frag, node);
  }`;

const SRC_HIGHLIGHT_TEST = `import { describe, expect, it } from 'vitest';
import { splitHighlight } from './highlight';

describe('splitHighlight', () => {
  it('空查询返回整段原文', () => {
    expect(splitHighlight('搜索面板', '   ')).toEqual([{ text: '搜索面板', match: false }]);
  });

  it('命中在开头与结尾', () => {
    expect(splitHighlight('search panel search', 'search')).toEqual([
      { text: 'search', match: true },
      { text: ' panel ', match: false },
      { text: 'search', match: true },
    ]);
  });

  it('连续命中不合并', () => {
    expect(splitHighlight('aaaa', 'aa')).toEqual([
      { text: 'aa', match: true },
      { text: 'aa', match: true },
    ]);
  });

  it('大小写不敏感但保留原文大小写', () => {
    expect(splitHighlight('Search panel', 'search')).toEqual([
      { text: 'Search', match: true },
      { text: ' panel', match: false },
    ]);
  });

  it('未命中返回整段原文', () => {
    expect(splitHighlight('搜索面板', 'sidebar')).toEqual([{ text: '搜索面板', match: false }]);
  });
});
`;

const SRC_CSS_V1 = `/* 搜索命中高亮：颜色跟着亮/暗主题走。 */
.mew-hl {
  padding: 0 2px;
  border-radius: 3px;
  color: var(--mew-hl-fg, #0b3d2e);
  background: var(--mew-hl-bg, #b8f5d8);
  box-shadow: 0 0 0 1px var(--mew-hl-ring, rgba(15, 168, 120, 0.45));
}

.mew-hl[data-current='true'] {
  background: var(--mew-hl-current-bg, #6fe3b0);
  box-shadow: 0 0 0 2px var(--mew-hl-ring, rgba(15, 168, 120, 0.55));
}

.mew-search-hit {
  display: block;
  width: 100%;
  padding: 8px 10px;
  text-align: left;
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: pointer;
  background: transparent;
  color: inherit;
}

.mew-search-hit:hover,
.mew-search-hit.is-active {
  border-color: var(--mew-border);
  background: var(--mew-surface-2);
}

.mew-search-snippet {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
`;

const SRC_CSS_V2 = `/* 搜索命中高亮：颜色跟着亮/暗主题走。 */
.mew-hl {
  padding: 0 2px;
  border-radius: 3px;
  color: var(--mew-hl-fg, #0b3d2e);
  background: var(--mew-hl-bg, #b8f5d8);
  box-shadow: 0 0 0 1px var(--mew-hl-ring, rgba(15, 168, 120, 0.45));
}

.mew-hl[data-current='true'] {
  background: var(--mew-hl-current-bg, #6fe3b0);
  box-shadow: 0 0 0 2px var(--mew-hl-ring, rgba(15, 168, 120, 0.55));
}

/* 暗色下改用低亮度青绿，避免 mark 在深色消息里发白刺眼。 */
[data-mantine-color-scheme='dark'] .mew-hl {
  color: #04211a;
  background: #5fd6a8;
  box-shadow: 0 0 0 1px rgba(64, 214, 160, 0.55);
}

[data-mantine-color-scheme='dark'] .mew-hl[data-current='true'] {
  background: #8ff2c6;
  box-shadow: 0 0 0 2px rgba(64, 214, 160, 0.7);
}

.mew-search-hit {
  display: block;
  width: 100%;
  padding: 8px 10px;
  text-align: left;
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: pointer;
  background: transparent;
  color: inherit;
}

.mew-search-hit:hover,
.mew-search-hit.is-active {
  border-color: var(--mew-border);
  background: var(--mew-surface-2);
}

.mew-search-snippet {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* 移动端侧栏：窄屏下改为抽屉 + 遮罩。 */
@media (max-width: 719px) {
  .mew-shell .mew-sidebar {
    position: fixed;
    inset: 0 auto 0 0;
    z-index: 40;
    width: min(82vw, 300px);
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.38);
  }

  .mew-sidebar-backdrop {
    position: fixed;
    inset: 0;
    z-index: 30;
    background: rgba(7, 12, 10, 0.52);
  }

  .mew-topbar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--mew-border);
  }

  .mew-topbar-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
`;

const SRC_SEARCH_V1 = `import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Search, X } from 'lucide-react';
import { createApi } from '../lib/api';
import { readToken } from '../lib/token';
import type { SearchHit, SearchMatch } from '../types/protocol';

export type SearchFn = (query: string, limit?: number) => Promise<SearchHit[]>;

export interface SearchPanelProps {
  /** 命中某条结果：装配层负责把会话切过去并滚动到对应消息。 */
  onOpen: (hit: SearchHit, match: SearchMatch | null) => void;
  /** 搜索请求注入；缺省用 api.search。 */
  search?: SearchFn;
}

const DEBOUNCE_MS = 300;

const defaultSearch: SearchFn = (() => {
  let client: ReturnType<typeof createApi> | null = null;
  return (query, limit) => {
    client ??= createApi(readToken(''));
    return client.search(query, limit);
  };
})();

function roleLabel(role: string): string {
  if (role === 'user') return '你';
  if (role === 'assistant') return '助手';
  return '工具';
}

export function SearchPanel({ onOpen, search = defaultSearch }: SearchPanelProps) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestId = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setHits([]);
      setStatus('');
      setLoading(false);
      return;
    }
    const reqId = ++requestId.current;
    setLoading(true);
    const timer = window.setTimeout(() => {
      search(q)
        .then((result) => {
          if (reqId !== requestId.current) return;
          setHits(result);
          setStatus(result.length > 0 ? '找到 ' + result.length + ' 条结果' : '没有匹配的消息');
        })
        .catch(() => {
          if (reqId !== requestId.current) return;
          setHits([]);
          setStatus('搜索失败，请稍后重试');
        })
        .finally(() => {
          if (reqId === requestId.current) setLoading(false);
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, search]);

  const jumpTo = (hit: SearchHit, match: SearchMatch | null) => {
    setActiveId(hit.sessionId + ':' + hit.record);
    onOpen(hit, match);
    const root = document.querySelector<HTMLElement>('.mew-timeline');
    if (!root) return;
    const count = highlightIn(root, query);
    setStatus(count > 0 ? '已高亮 ' + count + ' 处' : '回到命中位置');
  };

  const isActive = (hit: SearchHit) => activeId === hit.sessionId + ':' + hit.record;

  return (
    <div className="mew-search-panel" role="dialog" aria-label="搜索会话">
      <div className="mew-search-head">
        <span className="mew-search-title">
          <Search size={14} />
          搜索会话
        </span>
        <button type="button" className="mew-icon-btn" aria-label="关闭搜索" onClick={() => onOpen({ sessionId: '', record: -1, role: '', snippet: '', matches: [] }, null)}>
          <X size={14} />
        </button>
      </div>

      <div className="mew-search-input">
        {loading ? <LoaderCircle size={14} className="mew-spin" /> : <Search size={14} />}
        <input
          ref={inputRef}
          value={query}
          placeholder="搜索消息内容、工具名或命令…"
          aria-label="搜索关键词"
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
      </div>

      <div className="mew-search-status">{status || '输入关键词搜索当前会话与历史会话'}</div>

      {hits.length === 0 ? (
        <div className="mew-search-empty">{loading ? '正在搜索…' : '没有找到匹配的消息'}</div>
      ) : (
        <div className="mew-search-results">
          {hits.map((hit) => (
            <button
              key={hit.sessionId + ':' + hit.record}
              type="button"
              className={isActive(hit) ? 'mew-search-hit is-active' : 'mew-search-hit'}
              onClick={() => jumpTo(hit, hit.matches[0] ?? null)}
            >
              <span className="mew-search-hit-meta">
                <span className="mew-pill">{roleLabel(hit.role)}</span>
                <span className="mew-search-record">#{hit.record}</span>
                {hit.sessionId !== undefined && <span className="mew-search-session">{hit.sessionId.slice(0, 8)}</span>}
              </span>
              <span className="mew-search-snippet">{hit.snippet}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
`;

// v2：等装配层切会话并滚动后再高亮（但 activeId 误写成 number，tsc 报错）。
const SEARCH_V2_OLD_ISACTIVE = `  const isActive = (hit: SearchHit) => activeId === hit.sessionId + ':' + hit.record;`;
const SEARCH_V2_NEW_ISACTIVE = `  const isActive = (hit: SearchHit) => activeId === String(hit.record);`;

const SEARCH_V2_OLD_JUMP = `  const jumpTo = (hit: SearchHit, match: SearchMatch | null) => {
    setActiveId(hit.sessionId + ':' + hit.record);
    onOpen(hit, match);
    const root = document.querySelector<HTMLElement>('.mew-timeline');
    if (!root) return;
    const count = highlightIn(root, query);
    setStatus(count > 0 ? '已高亮 ' + count + ' 处' : '回到命中位置');
  };`;

const SEARCH_V2_NEW_JUMP = `  const jumpTo = (hit: SearchHit, match: SearchMatch | null) => {
    setActiveId(hit.record);
    onOpen(hit, match);
    // 等装配层切换会话并滚动到位，再对目标消息做高亮
    window.setTimeout(() => {
      const root = document.querySelector<HTMLElement>('.mew-timeline');
      const target = root?.querySelector<HTMLElement>('[data-record="' + hit.record + '"]');
      if (!target) return;
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const count = highlightIn(target, query);
      setStatus(count > 0 ? '已高亮 ' + count + ' 处' : '回到命中位置');
    }, 260);
  };`;

// v3：只把 setActiveId 的参数转成字符串。
const SEARCH_V3_OLD = `    setActiveId(hit.record);
    onOpen(hit, match);`;
const SEARCH_V3_NEW = `    setActiveId(String(hit.record));
    onOpen(hit, match);`;

const SRC_SHELL_V1 = `import { useEffect, useMemo, useRef, useState } from 'react';
import { ActionIcon, Box, Group, ScrollArea, Text, Tooltip, useComputedColorScheme, useMantineColorScheme } from '@mantine/core';
import { Menu, Moon, Plus, Search, Sun, X } from 'lucide-react';
import type { SessionInfo } from '../types/protocol';
import { groupSessions } from '../lib/sessionGroups';
import { useAppStore } from '../lib/store';
import { Composer } from './Composer';
import { SearchPanel } from './SearchPanel';
import { StatusBar } from './StatusBar';
import { Timeline } from './Timeline';

const MOBILE_BREAKPOINT = 720;

export function formatMetaTime(updatedAt: number): string {
  if (!updatedAt) return '刚刚';
  const date = new Date(updatedAt);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return hh + ':' + mm;
  return String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
}

function currentTitle(sessions: SessionInfo[], sessionId: string): string {
  return sessions.find((item) => item.sessionId === sessionId)?.title ?? 'mewcode';
}

export function Shell() {
  const sessions = useAppStore((s) => s.sessions);
  const sessionId = useAppStore((s) => s.sessionId);
  const switchSession = useAppStore((s) => s.switchSession);
  const newSession = useAppStore((s) => s.newSession);
  const searchOpen = useAppStore((s) => s.searchOpen);
  const setSearchOpen = useAppStore((s) => s.setSearchOpen);
  const { setColorScheme } = useMantineColorScheme();
  const colorScheme = useComputedColorScheme('light', { getInitialValueInEffect: true });
  const [narrow, setNarrow] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const media = window.matchMedia('(max-width: ' + (MOBILE_BREAKPOINT - 1) + 'px)');
    const onChange = () => setNarrow(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setSearchOpen]);

  const groups = useMemo(() => groupSessions(sessions), [sessions]);
  const sidebarHidden = narrow && !mobileNavOpen;

  return (
    <Box ref={shellRef} className={narrow ? 'mew-shell is-narrow' : 'mew-shell'}>
      {!sidebarHidden && (
        <Box component="aside" className="mew-sidebar" aria-label="会话列表">
          <Group justify="space-between" className="mew-sidebar-head">
            <Group gap={8}>
              <span className="mew-logo" aria-hidden="true">m</span>
              <Text fw={700} size="sm">mewcode</Text>
            </Group>
            <Group gap={2}>
              <Tooltip label={colorScheme === 'dark' ? '切换到亮色' : '切换到暗色'}>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  size="sm"
                  aria-label="切换主题"
                  onClick={() => setColorScheme(colorScheme === 'dark' ? 'light' : 'dark')}
                >
                  {colorScheme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
                </ActionIcon>
              </Tooltip>
              <Tooltip label="新建会话">
                <ActionIcon variant="subtle" color="teal" size="sm" aria-label="新建会话" onClick={() => void newSession()}>
                  <Plus size={16} />
                </ActionIcon>
              </Tooltip>
            </Group>
          </Group>

          <button type="button" className="mew-search-trigger" onClick={() => setSearchOpen(!searchOpen)}>
            <Search size={14} />
            <span>搜索会话</span>
            <kbd>Ctrl K</kbd>
          </button>

          <ScrollArea className="mew-session-list" type="auto" offsetScrollbars>
            {groups.map((group) => (
              <div key={group.key} className="mew-session-group">
                <div className="mew-session-group-label">{group.label}</div>
                {group.sessions.map((session: SessionInfo) => (
                  <button
                    key={session.sessionId}
                    type="button"
                    className={session.current ? 'mew-session-item is-current' : 'mew-session-item'}
                    onClick={() => {
                      void switchSession(session.sessionId);
                    }}
                  >
                    <span className="mew-session-title">{session.title || '新会话'}</span>
                    <span className="mew-session-meta">
                      <span>{formatMetaTime(session.updatedAt)}</span>
                      {session.messageCount > 0 && <span>{session.messageCount} 条</span>}
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </ScrollArea>

          <div className="mew-sidebar-foot">
            <Text size="xs" c="dimmed">mewcode preview · 本地会话</Text>
          </div>
        </Box>
      )}

      <Box component="main" className="mew-main">
        {narrow && (
          <div className="mew-topbar">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="sm"
              aria-label={mobileNavOpen ? '收起侧栏' : '展开侧栏'}
              onClick={() => setMobileNavOpen((open) => !open)}
            >
              {mobileNavOpen ? <X size={16} /> : <Menu size={16} />}
            </ActionIcon>
            <Text fw={600} size="sm" className="mew-topbar-title">
              {currentTitle(sessions, sessionId)}
            </Text>
            <ActionIcon variant="subtle" color="gray" size="sm" aria-label="搜索" onClick={() => setSearchOpen(true)}>
              <Search size={15} />
            </ActionIcon>
          </div>
        )}
        <Timeline />
        <Composer />
        <StatusBar />
      </Box>

      {searchOpen && (
        <div
          className="mew-search-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setSearchOpen(false);
          }}
        >
          <SearchPanel onOpen={() => setSearchOpen(false)} />
        </div>
      )}
    </Box>
  );
}
`;

const SHELL_V2_OLD_EFFECT = `  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {`;

const SHELL_V2_NEW_EFFECT = `  useEffect(() => {
    // 点了某个会话就把移动端抽屉收起来
    setMobileNavOpen(false);
  }, [sessionId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {`;

const SHELL_V2_OLD_BACKDROP = `      <Box component="main" className="mew-main">`;

const SHELL_V2_NEW_BACKDROP = `      {narrow && mobileNavOpen && (
        <div className="mew-sidebar-backdrop" role="presentation" onClick={() => setMobileNavOpen(false)} />
      )}

      <Box component="main" className="mew-main">`;

// ===========================================================================
// 富内容当前会话：为 mewcode 增加搜索高亮并修复移动端侧栏
// ===========================================================================
const USER1 = '为 mewcode 增加搜索高亮并修复移动端侧栏：搜索命中后把消息里的关键词标出来并能跳到当前命中；720px 以下的侧栏要能收起、带遮罩、点会话自动关闭；高亮颜色要跟着亮/暗主题走。改完跑一遍类型检查、单测和构建，别动后端。';
const USER2 = '侧栏还是不行：窄屏点菜单能打开，但点会话后抽屉不收；点旁边空白也关不掉，内容区底下还漏出一截侧栏。另外亮色下高亮偏白、暗色下又太亮，两个主题都调一下对比度。';
const USER3 = '亮/暗两套主题我刚手动过了一遍，高亮和侧栏都正常。最后再跑一遍类型检查和全量单测，确认没有回归就收尾，不用提交。';

const SEARCH_IMPORT_OLD = "import { readToken } from '../lib/token';";
const SEARCH_IMPORT_NEW = "import { readToken } from '../lib/token';\nimport { highlightIn } from '../lib/domHighlight';";

function findLineCol(content, needle, innerNeedle) {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) {
      const col = innerNeedle ? lines[i].indexOf(innerNeedle) : lines[i].indexOf(needle);
      return { line: i + 1, col: col + 1 };
    }
  }
  throw new Error('seed: 找不到定位文本 ' + needle);
}

function buildRichSession(now, workDir) {
  // 富内容当前会话的 id 固定按当天 15:40 生成：同一天内重复 seed 会覆盖同一个文件，
  // 不会因为重跑而堆积多个「当前会话」；mtime 仍取 now，保证它排在最前。
  const id = sessionIdFor(localAt(now, 0, 15, 40), USER1);
  const startMs = now - 12 * 60 * 1000;
  const b = createBuilder({ id, startMs, workDir });
  // 基线文件（未追踪）：读取/编辑的原始内容
  b.seed('frontend/src/components/SearchPanel.tsx', SRC_SEARCH_V1);
  b.seed('frontend/src/components/Shell.tsx', SRC_SHELL_V1);
  b.seed('frontend/src/styles/highlight.css', SRC_CSS_V1);

  // v2 的 SearchPanel 内容（用于算 tsc 报错行号）
  const searchV2 = SRC_SEARCH_V1
    .replace(SEARCH_IMPORT_OLD, SEARCH_IMPORT_NEW)
    .replace(SEARCH_V2_OLD_ISACTIVE, SEARCH_V2_NEW_ISACTIVE)
    .replace(SEARCH_V2_OLD_JUMP, SEARCH_V2_NEW_JUMP);
  const activePos = findLineCol(searchV2, 'setActiveId(hit.record)', 'hit.record');
  const domPos = findLineCol(SRC_DOM_V1, 'node.parentNode.replaceChild', 'node.parentNode');

  const TSC_FAIL = [
    "src/components/SearchPanel.tsx(" + activePos.line + "," + activePos.col + "): error TS2345: Argument of type 'number' is not assignable to parameter of type 'SetStateAction<string | null>'.",
    "src/lib/domHighlight.ts(" + domPos.line + "," + domPos.col + "): error TS18047: 'node.parentNode' is possibly 'null'.",
    '',
    'Found 2 errors in 2 files.',
    '',
    'Exit code 2',
    '',
  ].join('\n');

  const VITEST_FAIL = [
    ' RUN  v5.1.2 D:/develop/mewcode-java/frontend',
    '',
    ' ❯ src/lib/highlight.test.ts (5 tests | 1 failed) 15ms',
    '   ✓ splitHighlight > 空查询返回整段原文',
    '   ✓ splitHighlight > 命中在开头与结尾',
    '   ✓ splitHighlight > 连续命中不合并',
    "   × splitHighlight > 大小写不敏感但保留原文大小写 6ms",
    "     → expected [ { text: 'search', match: true }, …(1) ] to deeply equal [ { text: 'Search', match: true }, …(1) ]",
    '   ✓ splitHighlight > 未命中返回整段原文',
    '',
    '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
    '',
    ' FAIL  src/lib/highlight.test.ts > splitHighlight > 大小写不敏感但保留原文大小写',
    "AssertionError: expected [ { text: 'search', match: true }, …(1) ] to deeply equal [ { text: 'Search', match: true }, …(1) ]",
    '',
    '- Expected',
    '+ Received',
    '',
    '  [',
    '    {',
    '-     "text": "Search",',
    '+     "text": "search",',
    '      "match": true,',
    '    },',
    '    {',
    '      "text": " panel",',
    '      "match": false,',
    '    },',
    '  ]',
    '',
    ' ❯ src/lib/highlight.test.ts:26:41',
    '     24|',
    "     25|   it('大小写不敏感但保留原文大小写', () => {",
    "     26|     expect(splitHighlight('Search panel', 'search')).toEqual([",
    '       |                                         ^',
    "     27|       { text: 'Search', match: true },",
    "     28|       { text: ' panel', match: false },",
    '     29|     ]);',
    '     30|   });',
    '',
    ' Test Files  1 failed (1)',
    '      Tests  1 failed | 4 passed (5)',
    '   Start at  10:06:41',
    '   Duration  380ms',
    '',
    'Exit code 1',
    '',
  ].join('\n');

  const VITEST_PASS = [
    ' RUN  v5.1.2 D:/develop/mewcode-java/frontend',
    '',
    ' ✓ src/lib/highlight.test.ts (5 tests) 12ms',
    '',
    ' Test Files  1 passed (1)',
    '      Tests  5 passed (5)',
    '   Start at  10:07:02',
    '   Duration  341ms',
    '',
  ].join('\n');

  const BUILD_OUT = [
    '> mewcode-web@0.1.0 build',
    '> tsc --noEmit && vite build',
    '',
    'vite v8.4.1 building client environment for production...',
    'transforming...',
    '✓ 1247 modules transformed.',
    'rendering chunks...',
    'computing gzip size...',
    'dist/index.html                     0.62 kB │ gzip:   0.36 kB',
    'dist/assets/index-8fK2mQa1.css     52.18 kB │ gzip:  11.32 kB',
    'dist/assets/index-B7x9cT2d.js     512.44 kB │ gzip: 162.51 kB',
    '✓ built in 1.38s',
    '',
  ].join('\n');

  const VITEST_DOT = [
    ' RUN  v5.1.2 D:/develop/mewcode-java/frontend',
    '',
    '····································································································',
    '',
    ' Test Files  31 passed (31)',
    '      Tests  202 passed (202)',
    '   Start at  10:07:40',
    '   Duration  4.82s',
    '',
  ].join('\n');

  // ---- 第 1 轮：读代码 → 纯函数/DOM 高亮 → 接线 → 修类型 → 修单测 ----
  b.user(USER1, 24);
  b.checkpoint(USER1); // recordCount = 1（无已追踪文件）

  let uses = [
    b.use('ReadFile', { file_path: 'frontend/src/components/SearchPanel.tsx' }),
    b.use('ReadFile', { file_path: 'frontend/src/components/Shell.tsx' }),
    b.use('Grep', { pattern: 'scrollIntoView|SearchPanel|mew-sidebar', path: 'frontend/src' }),
  ];
  b.assistant(
    '先看现有的搜索面板、侧栏和会话分组，确认高亮接在哪一层，以及仓库里有没有现成的高亮工具。',
    uses,
    16,
  );
  b.toolResults(uses, 9);

  uses = [
    b.use(
      'TodoWrite',
      {
        todos: [
          { content: '新增 splitHighlight 纯函数与单测', status: 'in_progress' },
          { content: 'DOM 高亮：TreeWalker + mark.mew-hl', status: 'pending' },
          { content: 'SearchPanel 跳转接入高亮', status: 'pending' },
          { content: '移动端侧栏遮罩与亮/暗高亮样式', status: 'pending' },
        ],
      },
      { content: '待办已更新：4 项（已完成 0 项）', isError: false },
    ),
    b.use('WriteFile', { file_path: 'frontend/src/lib/highlight.ts', content: SRC_HIGHLIGHT_V1 }),
  ];
  b.assistant(
    '结构清楚了：`SearchPanel` 负责命中列表和跳转，`Shell` 负责侧栏与搜索浮层；仓库里还没有任何高亮工具。\n\n按这个顺序改：\n\n1. 新增 `highlight.ts` 纯函数做大小写不敏感的切分；\n2. 新增 `domHighlight.ts`，用 `TreeWalker` 把文本节点包成 `mark.mew-hl`；\n3. 接进 `SearchPanel.jumpTo`，跳转时清旧高亮再标当前查询。\n\n先落纯函数和 DOM 高亮，再把 `SearchPanel` 的最小接线补上。',
    uses,
    22,
  );
  b.toolResults(uses, 8);

  uses = [
    b.use('WriteFile', { file_path: 'frontend/src/lib/domHighlight.ts', content: SRC_DOM_V1 }),
    b.use('WriteFile', { file_path: 'frontend/src/lib/highlight.test.ts', content: SRC_HIGHLIGHT_TEST }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/SearchPanel.tsx',
      old_string: SEARCH_IMPORT_OLD,
      new_string: SEARCH_IMPORT_NEW,
    }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/SearchPanel.tsx',
      old_string: SEARCH_V2_OLD_JUMP,
      new_string: SEARCH_V2_NEW_JUMP,
    }),
  ];
  b.assistant('接着写 DOM 高亮和单测，并把 `SearchPanel` 的跳转接上。', uses, 24);
  b.toolResults(uses, 10);

  uses = [
    b.use('Bash', { command: 'cd frontend && npx tsc --noEmit' }, { content: TSC_FAIL, isError: false }),
  ];
  b.assistant('主体逻辑接上了，先跑类型检查看看有没有漏的类型。', uses, 20);
  b.toolResults(uses, 7);

  uses = [
    b.use('EditFile', {
      file_path: 'frontend/src/lib/domHighlight.ts',
      old_string: DOM_EDIT_OLD,
      new_string: DOM_EDIT_NEW,
    }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/SearchPanel.tsx',
      old_string: SEARCH_V3_OLD,
      new_string: SEARCH_V3_NEW,
    }),
  ];
  b.assistant(
    '两处类型问题：`domHighlight` 里 `node.parentNode` 可能为 `null`；`SearchPanel` 的 `setActiveId` 传了 number，而 state 是 `string | null`。一起修掉。',
    uses,
    18,
  );
  b.toolResults(uses, 8);

  uses = [
    b.use(
      'Bash',
      { command: 'cd frontend && npx vitest run src/lib/highlight.test.ts' },
      { content: VITEST_FAIL, isError: false },
    ),
  ];
  b.assistant('类型过了。跑 `highlight` 的单测确认切分边界。', uses, 21);
  b.toolResults(uses, 6);

  uses = [
    b.use('EditFile', {
      file_path: 'frontend/src/lib/highlight.ts',
      old_string: HIGHLIGHT_EDIT_OLD,
      new_string: HIGHLIGHT_EDIT_NEW,
    }),
  ];
  b.assistant(
    '单测抓到一个真 bug：`splitHighlight` 用切出来的小写 `needle` 拼结果，把原文大小写丢了。改成按命中区间从原文切片。',
    uses,
    15,
  );
  b.toolResults(uses, 8);

  uses = [
    b.use(
      'Bash',
      { command: 'cd frontend && npx vitest run src/lib/highlight.test.ts' },
      { content: VITEST_PASS, isError: false },
    ),
  ];
  b.assistant('再跑一遍单测确认。', uses, 20);
  b.toolResults(uses, 7);

  uses = [
    b.use('Bash', { command: 'cd frontend && npx tsc --noEmit' }, { content: '', isError: false }),
  ];
  b.assistant('单测也过了，顺手再跑一次类型检查确认没有残留。', uses, 16);
  b.toolResults(uses, 8);
  b.usage(1, 16820, 3240);

  // ---- 第 2 轮：移动端侧栏 + 亮/暗主题高亮 ----
  b.user(USER2, 40);
  b.checkpoint(USER2); // recordCount = 20（已追踪 highlight.ts / domHighlight.ts / SearchPanel.tsx）

  uses = [
    // 先按旧上下文改 Shell 落空（old_string 对不上 → isError=true 的失败工具卡），
    // 再重新读文件、按实际内容改；这样种子里同时有「isError 失败」和「Exit code 失败」两种失败形态。
    b.use('EditFile', {
      file_path: 'frontend/src/components/Shell.tsx',
      old_string: '  // TODO: 窄屏切换会话时自动收起抽屉',
      new_string: '  // 窄屏切换会话时自动收起抽屉',
    }),
    b.use('ReadFile', { file_path: 'frontend/src/components/Shell.tsx', offset: 1, limit: 24 }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/Shell.tsx',
      old_string: SHELL_V2_OLD_EFFECT,
      new_string: SHELL_V2_NEW_EFFECT,
    }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/Shell.tsx',
      old_string: SHELL_V2_OLD_BACKDROP,
      new_string: SHELL_V2_NEW_BACKDROP,
    }),
    b.use('WriteFile', { file_path: 'frontend/src/styles/highlight.css', content: SRC_CSS_V2 }),
  ];
  b.assistant(
    '侧栏的问题在 `Shell`：窄屏下抽屉没有遮罩，也没有在切换会话时收起；高亮配色则缺一组暗色覆盖。\n\n先试着直接改 `Shell`，旧上下文对不上就重新读一遍文件再落改动：\n\n- `Shell` 加一个 `sessionId` 变化时自动关闭抽屉的 effect，并渲染 `.mew-sidebar-backdrop`；\n- `highlight.css` 补 `[data-mantine-color-scheme=\'dark\']` 下的 `mark.mew-hl` 配色和移动端侧栏样式。',
    uses,
    21,
  );
  b.toolResults(uses, 9);

  uses = [
    b.use(
      'Bash',
      { command: 'cd frontend && npm run build' },
      { content: BUILD_OUT, isError: false },
    ),
  ];
  b.assistant('侧栏和高亮样式都改完了，跑一遍完整构建确认 tsc + vite 都能过。', uses, 22);
  b.toolResults(uses, 6);
  b.usage(2, 21460, 2860);

  // ---- 第 3 轮：收尾验证 ----
  b.user(USER3, 44);
  b.checkpoint(USER3); // recordCount = 25（5 个文件都已追踪）

  uses = [
    b.use('Bash', { command: 'cd frontend && npx tsc --noEmit' }, { content: '', isError: false }),
    b.use(
      'Bash',
      { command: 'cd frontend && npx vitest run --reporter=dot' },
      { content: VITEST_DOT, isError: false },
    ),
  ];
  b.assistant('两套主题都过了一遍，最后做一次收尾验证：类型检查 + 全量单测。', uses, 18);
  b.toolResults(uses, 10);

  const FINAL_TEXT = [
    '已完成。总结如下。',
    '',
    '### 改动清单',
    '',
    '| 文件 | 改动 |',
    '| --- | --- |',
    '| `frontend/src/lib/highlight.ts` | 新增 `splitHighlight`，大小写不敏感切分并保留原文大小写 |',
    '| `frontend/src/lib/domHighlight.ts` | 新增 `highlightIn` / `clearHighlight`，`TreeWalker` 只处理白名单标签里的文本节点 |',
    '| `frontend/src/components/SearchPanel.tsx` | 跳转后等目标消息渲染，再滚动并高亮 |',
    '| `frontend/src/components/Shell.tsx` | 窄屏抽屉加遮罩，切换会话自动收起 |',
    '| `frontend/src/styles/highlight.css` | 亮/暗两套 `mark.mew-hl` 配色 + 移动端侧栏样式 |',
    '',
    '### 验证结果',
    '',
    '- `cd frontend && npx tsc --noEmit`：通过',
    '- `cd frontend && npx vitest run --reporter=dot`：31 个文件、202 条用例全部通过',
    '- `cd frontend && npm run build`：通过（`dist/` 已更新）',
    '',
    '### 用法',
    '',
    '```ts',
    "const parts = splitHighlight('Search panel', 'search');",
    "// [{ text: 'Search', match: true }, { text: ' panel', match: false }]",
    '```',
    '',
    '### 几个实现细节',
    '',
    '1. 高亮只遍历 `P / LI / TD / TH / CODE / EM / STRONG / A / BLOCKQUOTE / H1-H6 / SPAN` 里的文本节点，避免把 SVG 图标和属性文本切开；',
    '2. `clearHighlight` 会在重新标记前还原 `mark` 并调用 `normalize()` 合并文本节点，连续跳转不会残留旧高亮；',
    '3. 移动端断点与 `Shell` 的 `MOBILE_BREAKPOINT` 保持一致（720px，媒体查询写 `max-width: 719px`，避免两边差一像素）。',
    '',
    '> 注意：真实触屏手势（滑动返回）没有在浏览器里测；`<mark>` 目前没有 `aria` 标注，如果需要读屏提示可以后续补。',
    '',
    '下一步建议：把 `splitHighlight` 的边界用例（空文本、重叠查询、连续命中）留在单测里，后面做替换高亮时可以直接复用。',
    '',
    '参考：[highlight.ts](frontend/src/lib/highlight.ts) · [Shell.tsx](frontend/src/components/Shell.tsx)',
  ].join('\n');

  b.assistant(FINAL_TEXT, [], 24);
  b.usage(3, 24870, 1920);
  b.setTodos([
    { content: '新增 splitHighlight 纯函数与单测', status: 'completed' },
    { content: 'DOM 高亮：TreeWalker + mark.mew-hl', status: 'completed' },
    { content: 'SearchPanel 跳转接入高亮', status: 'completed' },
    { content: '移动端侧栏遮罩与亮/暗高亮样式', status: 'completed' },
    { content: '给 mark.mew-hl 补读屏 aria 标注（后续）', status: 'pending' },
  ]);

  // M6-B 回放补充：审批（允许一次 / 始终允许 / 拒绝带反馈）与追问（单选 + 多选 + 其他）。
  // 真实会话里这些记录由 RemoteServer 在结算时写入；种子直接按同一落盘格式写好，
  // 回放时会成对发出 *_request/ask_user 与 *_settled 帧，历史卡片按结论置灰。
  b.permission({
    id: 'seed-perm-allow',
    toolName: 'WriteFile',
    description: '写入 frontend/src/lib/highlight.ts',
    patternPreview: 'WriteFile(frontend/src/lib/**)',
    response: 'allow',
    feedback: '',
  });
  b.permission({
    id: 'seed-perm-always',
    toolName: 'EditFile',
    description: '修改 frontend/src/styles/global.css 的高亮配色',
    patternPreview: 'EditFile(frontend/src/styles/**)',
    response: 'allowAlways',
    feedback: '',
  });
  b.permission({
    id: 'seed-perm-deny',
    toolName: 'Bash',
    description: '执行 rm -rf frontend/dist 清掉旧构建产物',
    patternPreview: '',
    response: 'deny',
    feedback: '先别删，dist 里有上一版验收截图要对比；改成备份到 .cache/dist-old 再删',
  });
  b.askUser({
    id: 'seed-ask-1',
    questions: [
      {
        question: '高亮样式按哪套方案落地？',
        header: '方案',
        options: ['亮/暗两套独立 CSS 变量（推荐）', '只做亮色，暗色跟随系统反色'],
        multiSelect: false,
      },
      {
        question: '这次要一起验收哪些场景？（可多选）',
        header: '验收范围',
        options: ['亮色主题', '暗色主题', '窄屏（760px）'],
        multiSelect: true,
      },
      {
        question: '还有其他备注吗？',
        header: '备注',
        options: [],
        multiSelect: false,
      },
    ],
    answers: {
      '高亮样式按哪套方案落地？': '亮/暗两套独立 CSS 变量（推荐）',
      '这次要一起验收哪些场景？（可多选）': '亮色主题, 暗色主题',
      '还有其他备注吗？': '搜索命中后不要自动收起，键盘还能继续选',
    },
  });

  return { id, title: USER1, session: b };
}

// ===========================================================================
// 历史会话
// ===========================================================================
const SRC_DOM_V2 = SRC_DOM_V1.replace(DOM_EDIT_OLD, DOM_EDIT_NEW);

const HOOKS_SRC = [
  "import { useEffect, useRef, useState } from 'react';",
  '',
  '/** 搜索输入防抖：输入停止 delayMs 后才更新查询值。 */',
  'export function useDebouncedValue<T>(value: T, delayMs = 300): T {',
  '  const [debounced, setDebounced] = useState(value);',
  '  useEffect(() => {',
  '    const timer = window.setTimeout(() => setDebounced(value), delayMs);',
  '    return () => window.clearTimeout(timer);',
  '  }, [value, delayMs]);',
  '  return debounced;',
  '}',
  '',
  '/** 滚动到某条记录：record 为 null 或未变化时不动作。 */',
  'export function useScrollToRecord(container: HTMLElement | null, record: number | null) {',
  '  const last = useRef<number | null>(null);',
  '  useEffect(() => {',
  '    if (!container || record === null || record === last.current) return;',
  '    last.current = record;',
  "    const el = container.querySelector<HTMLElement>('[data-record=\"' + record + '\"]');",
  "    el?.scrollIntoView({ block: 'start', behavior: 'smooth' });",
  '  }, [container, record]);',
  '}',
  '',
].join('\n');

// ---------------------------------------------------------------------------
// 历史 1（昨天）：同一任务的更早一轮 + 长期记忆块
// ---------------------------------------------------------------------------
function buildHotHistory(now, workDir) {
  const title = '搜索高亮 + 侧栏 + 主题切换：顺手把单测补齐';
  const when = localAt(now, 1, 10, 42);
  const id = sessionIdFor(when, title);
  const b = createBuilder({ id, startMs: when - 25 * 60 * 1000, workDir });
  b.seed('frontend/src/components/SearchPanel.tsx', SRC_SEARCH_V1);
  b.seed('frontend/src/components/Shell.tsx', SRC_SHELL_V1);
  b.seed('frontend/src/styles/highlight.css', SRC_CSS_V1);

  const t0 = '为 mewcode 增加搜索高亮并修复移动端侧栏';
  const t1 = '顺手把搜索用的防抖和滚动定位抽成公共 hook';

  b.user(t0, 26);
  b.checkpoint(t0);

  let uses = [
    b.use('ReadFile', { file_path: 'frontend/src/components/SearchPanel.tsx' }),
    b.use('ReadFile', { file_path: 'frontend/src/styles/highlight.css' }),
    b.use('Grep', { pattern: 'scrollIntoView|mew-hl|mew-sidebar', path: 'frontend/src' }),
  ];
  b.assistant(
    '先把 `SearchPanel` 的跳转逻辑和现有的高亮样式看一遍，确认滚动定位和防抖目前散落在哪几个组件里。',
    uses,
    15,
  );
  b.toolResults(uses, 8);

  uses = [
    b.use(
      'TodoWrite',
      {
        todos: [
          { content: '搜索高亮（highlight.ts + domHighlight.ts）', status: 'in_progress' },
          { content: '移动端侧栏遮罩与亮/暗主题', status: 'pending' },
          { content: '抽出 useDebouncedValue / useScrollToRecord', status: 'pending' },
        ],
      },
      { content: '待办已更新：3 项（已完成 0 项）', isError: false },
    ),
    b.use('WriteFile', { file_path: 'frontend/src/lib/highlight.ts', content: SRC_HIGHLIGHT_V1 }),
    b.use('WriteFile', { file_path: 'frontend/src/lib/domHighlight.ts', content: SRC_DOM_V2 }),
  ];
  b.assistant(
    '高亮拆两层：`splitHighlight` 只做文本切分（纯函数、好测），`highlightIn` 负责 DOM 标记。先落这两个文件。',
    uses,
    18,
  );
  b.toolResults(uses, 9);

  uses = [
    b.use('EditFile', {
      file_path: 'frontend/src/components/SearchPanel.tsx',
      old_string: SEARCH_IMPORT_OLD,
      new_string: SEARCH_IMPORT_NEW,
    }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/SearchPanel.tsx',
      old_string: SEARCH_V2_OLD_JUMP,
      new_string: SEARCH_V2_NEW_JUMP,
    }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/SearchPanel.tsx',
      old_string: SEARCH_V3_OLD,
      new_string: SEARCH_V3_NEW,
    }),
  ];
  b.assistant(
    '把 `SearchPanel` 的 `jumpTo` 接上：清掉旧高亮，等目标消息渲染后滚到中间并标记当前查询；`activeId` 统一用记录号（字符串）。',
    uses,
    19,
  );
  b.toolResults(uses, 8);

  uses = [
    b.use('EditFile', {
      file_path: 'frontend/src/lib/highlight.ts',
      old_string: HIGHLIGHT_EDIT_OLD,
      new_string: HIGHLIGHT_EDIT_NEW,
    }),
    b.use(
      'Bash',
      { command: 'cd frontend && npx vitest run src/lib/highlight.test.ts' },
      {
        content: [
          ' RUN  v5.1.2 D:/develop/mewcode-java/frontend',
          '',
          ' ✓ src/lib/highlight.test.ts (5 tests) 12ms',
          '',
          ' Test Files  1 passed (1)',
          '      Tests  5 passed (5)',
          '   Start at  10:07:02',
          '   Duration  341ms',
          '',
        ].join('\n'),
        isError: false,
      },
    ),
  ];
  b.assistant(
    '`splitHighlight` 的首版会把命中的原文大小写弄丢，改成按命中区间从原文切片后重跑单测。',
    uses,
    17,
  );
  b.toolResults(uses, 9);

  uses = [
    b.use('EditFile', {
      file_path: 'frontend/src/components/Shell.tsx',
      old_string: SHELL_V2_OLD_EFFECT,
      new_string: SHELL_V2_NEW_EFFECT,
    }),
    b.use('EditFile', {
      file_path: 'frontend/src/components/Shell.tsx',
      old_string: SHELL_V2_OLD_BACKDROP,
      new_string: SHELL_V2_NEW_BACKDROP,
    }),
    b.use('WriteFile', { file_path: 'frontend/src/styles/highlight.css', content: SRC_CSS_V2 }),
    b.use(
      'Bash',
      { command: 'cd frontend && npm run build' },
      {
        content: [
          '> mewcode-web@0.1.0 build',
          '> tsc --noEmit && vite build',
          '',
          'vite v8.4.1 building client environment for production...',
          'transforming...',
          '✓ 1247 modules transformed.',
          'rendering chunks...',
          'computing gzip size...',
          'dist/index.html                     0.62 kB │ gzip:   0.36 kB',
          'dist/assets/index-8fK2mQa1.css     52.18 kB │ gzip:  11.32 kB',
          'dist/assets/index-B7x9cT2d.js     512.44 kB │ gzip: 162.51 kB',
          '✓ built in 1.38s',
          '',
        ].join('\n'),
        isError: false,
      },
    ),
  ];
  b.assistant(
    '补上移动端侧栏的遮罩、切换会话自动收起，以及暗色主题下的高亮配色，然后整体构建一次。',
    uses,
    23,
  );
  b.toolResults(uses, 11);

  b.user(t1, 30);
  b.checkpoint(t1);
  uses = [
    b.use('WriteFile', { file_path: 'frontend/src/lib/hooks.ts', content: HOOKS_SRC }),
    b.use('Bash', { command: 'cd frontend && npx tsc --noEmit' }, { content: '', isError: false }),
  ];
  b.assistant(
    '防抖和滚动定位抽成 `lib/hooks.ts` 的公共 hook，后面 `SearchPanel` 和消息列表可以逐步迁移；先落文件并跑类型检查。',
    uses,
    25,
  );
  b.toolResults(uses, 10);

  b.assistant(
    [
      '本轮完成：',
      '',
      '- 高亮：`splitHighlight`（大小写不敏感、保留原文）+ `highlightIn` / `clearHighlight`（TreeWalker + 标签白名单）；',
      '- 侧栏：窄屏抽屉加遮罩、切换会话自动收起；',
      '- 主题：`highlight.css` 增加暗色覆盖；',
      '- 复用：新增 `lib/hooks.ts`（`useDebouncedValue`、`useScrollToRecord`）。',
      '',
      '验证：`npx tsc --noEmit` 通过；`highlight.test.ts` 5 条全过；`npm run build` 通过。',
    ].join('\n'),
    [],
    20,
  );
  b.usage(1, 14200, 2810);
  b.usage(2, 17950, 1980);
  b.setTodos([
    { content: '搜索高亮（highlight.ts + domHighlight.ts）', status: 'completed' },
    { content: '移动端侧栏遮罩与亮/暗主题', status: 'completed' },
    { content: '抽出 useDebouncedValue / useScrollToRecord', status: 'completed' },
  ]);

  return { id, title, session: b };
}

// ---------------------------------------------------------------------------
// 历史 2（3 天前）：文档任务（长标题 + Markdown 富文本）
// ---------------------------------------------------------------------------
const DOCS_ARCH_V1 = [
  '# 架构总览',
  '',
  'mewcode 由三部分组成：',
  '',
  '- `src/main/java/com/mewcode`：Java 21 后端（会话、工具、权限、远程 UI）',
  '- `frontend`：React 19 + Mantine 9 的 Web 前端',
  '- `scripts`：构建与验收脚本',
  '',
  '## 目录结构',
  '',
  '```text',
  'src/main/java/com/mewcode/',
  '  agent/         Agent 循环与工具调度',
  '  remote/        RemoteServer（HTTP + SSE + WebSocket）',
  '  session/       SessionManager（JSONL 持久化）',
  '  tool/          工具框架与内置工具',
  'frontend/src/',
  '  components/    Shell / Timeline / Composer / SearchPanel ...',
  '  stores/        reduce.ts + store.ts',
  '```',
  '',
  '## 远程 UI',
  '',
  '`java -jar build/libs/mewcode.jar --remote=<port>` 会启动 `RemoteServer`，',
  '前端由 jar 内的 `web/` 资源提供（shadowJar 打包 `frontend/dist`）。',
  '',
  '> 详细验收步骤见 `scripts/accept-m5.ps1`。',
  '',
].join('\n');

const DOCS_ARCH_OLD = '  remote/        RemoteServer（HTTP + SSE + WebSocket）';
const DOCS_ARCH_NEW = [
  '  remote/        RemoteServer（HTTP + SSE + WebSocket）',
  '  filehistory/   检查点快照与回滚（.mewcode/file-history）',
  '  compact/       上下文压缩（/compact）',
].join('\n');

const DOCS_GUIDE = [
  '# 终端面板截图指南',
  '',
  '本文说明如何为终端面板（`TerminalPanel`）生成亮/暗两套截图。',
  '',
  '## 前置条件',
  '',
  '1. 已安装 Node.js 20+、JDK 21；',
  '2. 已执行 `cd frontend && npm run build`；',
  '3. 已执行 `.\\gradlew.bat shadowJar`。',
  '',
  '## 启动预览',
  '',
  '```powershell',
  'pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077',
  '```',
  '',
  '脚本会在 `.cache/visual/` 下写入 `19077.json`，里面包含 PID、URL、token 与日志路径。',
  '',
  '## 截图约定',
  '',
  '| 主题 | 地址参数 | 文件名 |',
  '| --- | --- | --- |',
  '| 亮色 | `?theme=light` | `terminal-light.png` |',
  '| 暗色 | `?theme=dark` | `terminal-dark.png` |',
  '',
  '> 截图前先打开一个终端面板，执行 `git status` 或 `ls`，让面板里有真实输出。',
  '',
  '## 常见问题',
  '',
  '- 页面空白：检查 URL 是否带了 `token`；',
  '- 样式错位：确认 `frontend/dist` 是最新构建，jar 内嵌资源不会自动热更新；',
  '- 端口占用：`preview.ps1` 会先停掉同端口旧进程。',
  '',
  '参考：[accept-m5.ps1](scripts/accept-m5.ps1) · [架构总览](docs/02-architecture/README.md)',
  '',
].join('\n');

const DOCS_GUIDE_OLD = '> 截图前先打开一个终端面板，执行 `git status` 或 `ls`，让面板里有真实输出。';
const DOCS_GUIDE_NEW = [
  '> 截图前先打开一个终端面板，执行 `git status` 或 `ls`，让面板里有真实输出。',
  '> 亮/暗两张都要出，文件名按上表固定，评审时按文件名对照。',
].join('\n');

function buildDocsHistory(now, workDir) {
  const title = '给项目补一份架构文档，并把终端面板的截图流程写清楚';
  const when = localAt(now, 3, 15, 18);
  const id = sessionIdFor(when, title);
  const b = createBuilder({ id, startMs: when - 22 * 60 * 1000, workDir });
  b.seed('docs/02-architecture/README.md', DOCS_ARCH_V1);
  b.seed('docs/01-getting-started/quickstart.md', '# 快速开始\n\n1. `cd frontend && npm install`\n2. `npm run build`\n3. `cd .. && .\\gradlew.bat shadowJar`\n4. `java -jar build\\libs\\mewcode.jar --remote=19077`\n');

  const t0 = title;
  b.user(t0, 20);
  b.checkpoint(t0);

  let uses = [
    b.use('ReadFile', { file_path: 'docs/02-architecture/README.md' }),
    b.use('Glob', { pattern: 'docs/**/*.md' }),
    b.use('Grep', { pattern: 'smoke-terminal|TerminalPanel|screenshot', path: 'docs' }),
  ];
  b.assistant(
    '先扫一遍现有文档，看看架构总览里哪些目录结构已经过时，以及终端面板的截图说明有没有落过文档。',
    uses,
    16,
  );
  b.toolResults(uses, 8);

  uses = [
    b.use('EditFile', {
      file_path: 'docs/02-architecture/README.md',
      old_string: DOCS_ARCH_OLD,
      new_string: DOCS_ARCH_NEW,
    }),
    b.use('WriteFile', { file_path: 'docs/03-frontend/screenshot-guide.md', content: DOCS_GUIDE }),
    b.use('Grep', { pattern: 'smoke-terminal|screenshot-guide', path: 'docs' }),
  ];
  b.assistant(
    '现状：`docs/02-architecture/README.md` 的目录结构缺了 `filehistory/` 和 `compact/`，终端面板的截图流程完全没有记录。\n\n- 更新架构总览的目录结构；\n- 新增 `docs/03-frontend/screenshot-guide.md`：前置条件、启动命令、亮/暗截图约定、常见问题；\n- 用 Grep 复查新文档是否被引用。',
    uses,
    19,
  );
  b.toolResults(uses, 10);

  b.assistant(
    [
      '文档已经补齐：',
      '',
      '### 改动',
      '',
      '| 文件 | 说明 |',
      '| --- | --- |',
      '| `docs/02-architecture/README.md` | 目录结构补上 `filehistory/`、`compact/` |',
      '| `docs/03-frontend/screenshot-guide.md` | 新增：终端面板亮/暗截图流程 |',
      '',
      '### 截图速查',
      '',
      '```powershell',
      'pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077',
      '# 亮色：http://127.0.0.1:19077/?token=<token>&theme=light',
      '# 暗色：http://127.0.0.1:19077/?token=<token>&theme=dark',
      '```',
      '',
      '> 注意：`preview.ps1` 的 `-Port` 要避开已有预览端口；截图前记得先打开一个终端面板。',
      '',
      '参考：[截图指南](docs/03-frontend/screenshot-guide.md)',
    ].join('\n'),
    [],
    22,
  );

  const t1 = '再补一条：截图要同时出亮色和暗色两张。';
  b.user(t1, 40);
  b.checkpoint(t1);
  uses = [
    b.use('EditFile', {
      file_path: 'docs/03-frontend/screenshot-guide.md',
      old_string: DOCS_GUIDE_OLD,
      new_string: DOCS_GUIDE_NEW,
    }),
  ];
  b.assistant('好，在截图约定下面补一条明确要求。', uses, 14);
  b.toolResults(uses, 8);
  b.assistant('已补上：亮/暗两张都要出，文件名按表格固定，评审时按文件名对照。', [], 12);
  b.usage(1, 9800, 1420);
  b.usage(2, 11200, 830);

  return { id, title, session: b };
}

// ---------------------------------------------------------------------------
// 历史 3（5 天前）：短问答，含两轮短消息
// ---------------------------------------------------------------------------
function buildOtherHistory(now, workDir) {
  const title = '解释一下 /compact 的触发条件';
  const when = localAt(now, 5, 9, 36);
  const id = sessionIdFor(when, title);
  const b = createBuilder({ id, startMs: when - 11 * 60 * 1000, workDir });
  b.seed(
    'docs/02-architecture/compact.md',
    [
      '# 上下文压缩（/compact）',
      '',
      '- 手动触发：输入 `/compact`，对当前会话做一次摘要压缩。',
      '- 自动触发：会话 token 用量超过模型上下文的 85% 时，在新一轮请求前自动压缩。',
      '- 压缩后会在 `.mewcode/sessions/<id>.jsonl` 追加一条 `compact_boundary` 记录，保留最近 N 条消息。',
      '- 历史检查点不会因压缩丢失：回滚依据的是 `file-history` 快照，与压缩边界无关。',
      '',
    ].join('\n'),
  );

  const t0 = title;
  b.user(t0, 18);
  b.checkpoint(t0);

  let uses = [
    b.use('ReadFile', { file_path: 'docs/02-architecture/compact.md' }),
    b.use('Grep', { pattern: 'compact_boundary|85%|/compact', path: 'docs' }),
  ];
  b.assistant('查一下仓库里对压缩边界的说明，再回答。', uses, 14);
  b.toolResults(uses, 7);

  b.assistant(
    [
      '`/compact` 有两条触发路径：',
      '',
      '1. **手动**：输入 `/compact`，立刻把当前会话压缩成摘要；',
      '2. **自动**：token 用量超过模型上下文窗口的 85% 时，在下一轮请求前自动压缩。',
      '',
      '压缩时会在会话 JSONL 末尾追加一条 `compact_boundary` 记录，并保留最近若干条消息；',
      '历史检查点基于 `file-history` 快照，**不受压缩影响**，仍然可以回滚。',
      '',
      '> 自动压缩只在发送新消息时检查，空闲状态不会主动触发。',
    ].join('\n'),
    [],
    18,
  );

  b.user('明白了，谢谢', 55);
  b.checkpoint('明白了，谢谢');
  b.assistant('不客气，有需要随时问。', [], 10);
  b.usage(1, 4200, 680);
  b.usage(2, 4650, 95);
  b.usage(3, 4820, 42);

  return { id, title, session: b };
}

// ---------------------------------------------------------------------------
// 历史 4（9 天前）：构建失败与长输出
// ---------------------------------------------------------------------------
const VITE_CONFIG_V1 = [
  "import { defineConfig } from 'vite';",
  "import react from '@vitejs/plugin-react';",
  '',
  'export default defineConfig({',
  '  plugins: [react()],',
  '  build: {',
  '    chunkSizeWarningLimit: 1600,',
  '    rollupOptions: {',
  '      output: {',
  '        manualChunks: {',
  "          react: ['react', 'react-dom'],",
  '        },',
  '      },',
  '    },',
  '  },',
  '});',
  '',
].join('\n');

const VITE_EDIT_OLD = [
  '        manualChunks: {',
  "          react: ['react', 'react-dom'],",
  '        },',
].join('\n');
const VITE_EDIT_NEW = [
  '        manualChunks(id) {',
  "          if (id.includes('node_modules')) return 'vendor';",
  '        },',
].join('\n');

function buildWipHistory(now, workDir) {
  const title = '排查前端构建 OOM';
  const when = localAt(now, 9, 11, 8);
  const id = sessionIdFor(when, title);
  const b = createBuilder({ id, startMs: when - 26 * 60 * 1000, workDir });
  b.seed('frontend/vite.config.ts', VITE_CONFIG_V1);

  const t0 = 'CI 上前端构建偶尔 OOM，帮我看看 vite 配置里 chunk 拆分能不能更保守一点。';
  b.user(t0, 18);
  b.checkpoint(t0);

  let uses = [
    b.use('ReadFile', { file_path: 'frontend/vite.config.ts' }),
    b.use('Glob', { pattern: 'frontend/*.config.*' }),
  ];
  b.assistant('先看 `vite` 的构建配置和 chunk 拆分策略。', uses, 15);
  b.toolResults(uses, 8);

  uses = [
    b.use('EditFile', {
      file_path: 'frontend/vite.config.ts',
      old_string: VITE_EDIT_OLD,
      new_string: VITE_EDIT_NEW,
    }),
  ];
  b.assistant(
    '现在只拆了 `react` / `react-dom`，其余依赖全落在主 chunk 里，构建时 Rollup 峰值内存会偏高。改成把 `node_modules` 统一归到 `vendor`，再看构建结果。',
    uses,
    22,
  );
  b.toolResults(uses, 9);

  uses = [
    b.use(
      'Bash',
      { command: 'cd frontend && npm run build' },
      {
        content: [
          '> mewcode-web@0.1.0 build',
          '> tsc --noEmit && vite build',
          '',
          'vite v8.4.1 building client environment for production...',
          'transforming...',
          '<--- Last few GCs --->',
          '',
          '[27412:0x7f8a1c0d0000]    18213 ms: Mark-Compact 4058.1 (4078.4) -> 4057.1 (4094.5) MB, 912.4 / 0.0 ms  (average mu = 0.104, current mu = 0.031) allocation failure',
          '[27412:0x7f8a1c0d0000]    18621 ms: Mark-Compact 4061.3 (4094.5) -> 4060.9 (4110.1) MB, 703.1 / 0.0 ms  (average mu = 0.087, current mu = 0.014) allocation failure',
          '',
          '<--- JS stacktrace --->',
          '',
          'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
          ' 1: 0xb9d1a0 node::Abort() [node]',
          ' 2: 0xac9e7a node::FatalError(char const*, char const*) [node]',
          ' 3: 0xb7e4d0 v8::Utils::ReportOOMFailure(v8::internal::Isolate*, v8::internal::OOMErrorKind, char const*, v8::internal::OOMErrorOrigin, bool) [node]',
          ' 4: 0xb7e824 v8::internal::V8::FatalProcessOutOfMemory(v8::internal::Isolate*, char const*, v8::internal::OOMErrorKind, v8::internal::OOMErrorOrigin, bool) [node]',
          ' 5: 0xd5a3c2 v8::internal::Heap::FatalProcessOutOfMemory(char const*) [node]',
          ' 6: 0xd5b1c0 v8::internal::Heap::CollectGarbage(v8::internal::AllocationSpace, v8::internal::GarbageCollectionReason, v8::GCCallbackFlags) [node]',
          '',
          'Exit code 134',
          '',
        ].join('\n'),
        isError: false,
      },
    ),
  ];
  b.assistant('跑一次完整构建看 OOM 是否复现。', uses, 20);
  b.toolResults(uses, 6);

  uses = [
    b.use(
      'Bash',
      {
        command: 'cd frontend && NODE_OPTIONS=--max-old-space-size=4096 npm run build',
        timeout: 120000,
      },
      {
        content: [
          '> mewcode-web@0.1.0 build',
          '> tsc --noEmit && vite build',
          '',
          'vite v8.4.1 building client environment for production...',
          'transforming...',
          '✓ 1247 modules transformed.',
          'rendering chunks...',
          'computing gzip size...',
          'dist/index.html                         0.62 kB │ gzip:   0.36 kB',
          'dist/assets/index-4c1d8a2f.css         52.18 kB │ gzip:  11.32 kB',
          'dist/assets/rolldown-runtime-9d2e1a7c.js   0.43 kB │ gzip:   0.27 kB',
          'dist/assets/vendor-7a91c3e0.js        388.21 kB │ gzip: 121.78 kB',
          'dist/assets/index-2f6b9d1a.js         124.36 kB │ gzip:  40.93 kB',
          '✓ built in 12.84s',
          '',
          '(!) Some chunks are larger than 500 kB after minification. Consider:',
          '- Using dynamic import() to code-split the application',
          '- Use build.rollupOptions.output.manualChunks to improve chunking: https://rollupjs.org/configuration-options/#output-manualchunks',
          '- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.',
          '',
        ].join('\n'),
        isError: false,
      },
    ),
  ];
  b.assistant('默认堆内存下确实复现了 OOM。把 Node 老生代上限提到 4 GB 再跑一次，确认是内存不足而不是死循环。', uses, 24);
  b.toolResults(uses, 15);

  b.assistant(
    [
      '结论：不是死循环，是构建峰值内存超过 Node 默认老生代上限（约 4 GB 机器上默认 2 GB 左右）。',
      '',
      '### 排查结果',
      '',
      '| 项 | 结果 |',
      '| --- | --- |',
      '| 默认堆构建 | `FATAL ERROR: Reached heap limit`，Exit code 134 |',
      '| `NODE_OPTIONS=--max-old-space-size=4096` | 成功，12.84s，产出 `vendor` + `index` 两个 chunk |',
      '| chunk 拆分 | `node_modules` 归入 `vendor`，主 chunk 从 512 kB 降到 124 kB |',
      '',
      '### 建议',
      '',
      '1. CI 的构建步骤加 `NODE_OPTIONS=--max-old-space-size=4096`；',
      '2. 保留 `vendor` 拆分，但 `manualChunks` 用函数形式时才不会把 `rolldown-runtime` 反复打进各个 chunk；',
      '3. 本地 `npm run build` 若仍偶尔失败，先 `rm -rf node_modules/.vite` 清缓存再试。',
      '',
      '> 目前只是缓解；要彻底降内存，下一步可以把 `monaco-editor` 改成按需动态 import。',
    ].join('\n'),
    [],
    20,
  );

  const t1 = '先这样，后面再看要不要把 monaco 也拆出去。';
  b.user(t1, 50);
  b.checkpoint(t1);
  b.assistant('好，先按上面的方案走；monaco 动态拆分的后续评估我记在待办里。', [], 12);
  b.usage(1, 12600, 2440);
  b.usage(2, 15200, 310);
  b.setTodos([
    { content: '定位构建 OOM 原因', status: 'completed' },
    { content: 'NODE_OPTIONS=4GB 构建验证', status: 'completed' },
    { content: '评估 monaco 动态拆分', status: 'pending' },
  ]);

  return { id, title, session: b };
}

// ===========================================================================
// 落盘
// ===========================================================================
function persistSession(workDir, { session, mtimeMs, meta }) {
  const sessionsDir = path.join(workDir, '.mewcode', 'sessions');
  const historyDir = path.join(workDir, '.mewcode', 'file-history', session.id);
  mkdirSync(sessionsDir, { recursive: true });

  const jsonlPath = path.join(sessionsDir, `${session.id}.jsonl`);
  writeFileSync(jsonlPath, session.records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const mtimeSec = Math.floor(mtimeMs / 1000);
  utimesSync(jsonlPath, mtimeSec, mtimeSec);

  if (session.snapshots.length > 0) {
    mkdirSync(historyDir, { recursive: true });
    writeFileSync(
      path.join(historyDir, 'snapshots.jsonl'),
      session.snapshots.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );
    for (const backup of session.backups) {
      writeFileSync(path.join(historyDir, backup.name), backup.content, 'utf8');
    }
  }
  // M6-B 侧车：用量 / 结构化文件变更 / 待办快照（与 SessionManager 落盘格式一致）
  if (session.usageRecords.length > 0) {
    writeFileSync(
      path.join(sessionsDir, `${session.id}.usage.jsonl`),
      session.usageRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
  }
  if (session.changes.length > 0) {
    writeFileSync(
      path.join(sessionsDir, `${session.id}.changes.jsonl`),
      session.changes.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
  }
  if (session.todos) {
    writeFileSync(
      path.join(sessionsDir, `${session.id}.todos.json`),
      JSON.stringify(session.todos),
      'utf8',
    );
  }
  // M6-C 侧车：会话元数据（重命名覆盖 / 置顶 / 归档），字段顺序与 SessionManager.saveMeta 一致
  if (meta) {
    writeFileSync(
      path.join(sessionsDir, `${session.id}.meta.json`),
      JSON.stringify({
        title: meta.title ?? '',
        pinned: Boolean(meta.pinned),
        archived: Boolean(meta.archived),
      }),
      'utf8',
    );
  }

  return {
    jsonlPath,
    records: session.records.length,
    snapshots: session.snapshots.length,
    backups: session.backups.length,
    checkpointRecords: session.snapshots.map((s) => s.recordCount),
    changes: session.changes.length,
    usage: session.usageRecords.length,
    todos: session.todos ? session.todos.length : 0,
    meta: meta ? { pinned: Boolean(meta.pinned), archived: Boolean(meta.archived) } : null,
  };
}

/**
 * 预览工作目录里的样例源码树：供 `@文件` 补全（GET /files）与侧栏/右面板验收使用。
 * 仅写 workDir 下的普通文件（不写 .mewcode/.cache，FileLister 会跳过这些目录）。
 * 内容固定、可重复覆盖；不依赖 java。
 */
function seedWorkdirFiles(workDir) {
  const files = {
    'README.md': [
      '# mewcode 预览工作目录',
      '',
      '> 本目录由 `scripts/visual/seed-sessions.mjs` 生成，仅用于界面验收（M6-A/M6-B/M6-C）。',
      '',
      '- 会话记录在 `.mewcode/sessions/` 下；',
      '- 源码文件用于演示 `@文件` 补全与右面板文件列表；',
      '- 不会影响仓库源码。',
      '',
    ].join('\n'),
    'src/App.tsx': [
      "import { MantineProvider } from '@mantine/core';",
      "import { Shell } from './components/Shell';",
      '',
      'export default function App() {',
      '  return (',
      '    <MantineProvider>',
      '      <Shell />',
      '    </MantineProvider>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'src/components/Shell.tsx': [
      '/** 三栏骨架：侧栏会话列表 / 主区时间线 / 右上下文面板。 */',
      'export function Shell() {',
      '  return <div className="mew-shell" />;',
      '}',
      '',
    ].join('\n'),
    'src/components/SearchPanel.tsx': [
      '/** 搜索浮层：Ctrl/⌘+K 聚焦、结果按会话分组、命中跳转。 */',
      'export function SearchPanel() {',
      '  return <div className="mew-search" role="search" />;',
      '}',
      '',
    ].join('\n'),
    'src/lib/highlight.ts': [
      '/** 把文本按关键词切成片段（大小写不敏感，保留原文大小写）。 */',
      'export interface Part {',
      '  text: string;',
      '  match: boolean;',
      '}',
      '',
      'export function splitHighlight(text: string, query: string): Part[] {',
      '  return [{ text, match: query.length > 0 && text.toLowerCase().includes(query.toLowerCase()) }];',
      '}',
      '',
    ].join('\n'),
    'src/lib/api.ts': [
      'export interface SessionInfo {',
      '  sessionId: string;',
      '  title?: string;',
      '  pinned?: boolean;',
      '  archived?: boolean;',
      '}',
      '',
      'export async function listSessions(): Promise<SessionInfo[]> {',
      '  return [];',
      '}',
      '',
    ].join('\n'),
    'docs/architecture.md': [
      '# 架构速览',
      '',
      '1. Java 后端：`Agent` / `StreamingExecutor` 负责工具循环，`RemoteServer` 暴露 REST + SSE；',
      '2. 前端：React + Mantine + CodeMirror，状态在 `stores/reduce.ts` 与 `stores/session.ts`；',
      '3. 会话落盘：JSONL 主日志 + `.usage/.changes/.todos/.meta` 侧车。',
      '',
    ].join('\n'),
    'docs/visual-qa.md': [
      '# 视觉验收记录',
      '',
      '- 亮/暗主题、三栏布局、右面板四页签、侧栏会话管理、@ 文件补全、审批/追问回放；',
      '- 截图位于 `docs/03-frontend/screenshots/`。',
      '',
    ].join('\n'),
    'scripts/accept.ps1': [
      '# 验收辅助脚本占位：真实仓库里对应 scripts/accept-m5.ps1',
      'Write-Host "mewcode visual preview"',
      '',
    ].join('\n'),
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(workDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return Object.keys(files).length;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法: node scripts/visual/seed-sessions.mjs [--workdir <dir>] [--now <epoch-ms|ISO>] [--fresh] [--help]');
    return;
  }

  const workDir = opts.workdir;
  const now = opts.now;
  const sessionsDir = path.join(workDir, '.mewcode', 'sessions');

  if (opts.fresh) {
    rmSync(path.join(workDir, '.mewcode'), { recursive: true, force: true });
  }
  mkdirSync(sessionsDir, { recursive: true });
  const workdirFiles = seedWorkdirFiles(workDir);

  // 历史上已生成的会话文件若 id 相同会被覆盖；--fresh 时会整体清空 .mewcode。
  const rich = buildRichSession(now, workDir);
  const hot = buildHotHistory(now, workDir);
  const docs = buildDocsHistory(now, workDir);
  const other = buildOtherHistory(now, workDir);
  const wip = buildWipHistory(now, workDir);

  const targets = [
    { ...rich, mtimeMs: now },
    { ...hot, mtimeMs: localAt(now, 1, 10, 42), meta: { title: '', pinned: true, archived: false } },
    { ...docs, mtimeMs: localAt(now, 3, 15, 18) },
    { ...other, mtimeMs: localAt(now, 5, 9, 36) },
    { ...wip, mtimeMs: localAt(now, 9, 11, 8), meta: { title: '', pinned: false, archived: true } },
  ];

  const summary = [];
  for (const target of targets) {
    const info = persistSession(workDir, {
      session: target.session,
      mtimeMs: target.mtimeMs,
      meta: target.meta,
    });
    summary.push({
      id: target.id,
      title: target.title,
      mtime: isoOf(target.mtimeMs),
      ...info,
    });
  }

  const fixturesPath = path.join(REPO_ROOT, '.cache', 'visual', 'fixtures.json');
  mkdirSync(path.dirname(fixturesPath), { recursive: true });
  writeFileSync(
    fixturesPath,
    JSON.stringify({ generatedAt: isoOf(now), workDir, sessions: summary }, null, 2) + '\n',
    'utf8',
  );

  console.log(`[seed] workdir = ${workDir}`);
  for (const s of summary) {
    const short = s.title.length > 22 ? s.title.slice(0, 22) + '…' : s.title;
    console.log(
      `[seed] ${s.id}  ${String(s.records).padStart(2)} 条记录  ${s.snapshots} 检查点(record=${s.checkpointRecords.join(',')})  ${s.usage} 条用量  ${s.changes} 条文件变更  ${s.todos} 条待办  ${s.meta ? (s.meta.pinned ? '置顶' : s.meta.archived ? '归档' : '') : ''}  mtime=${s.mtime}  «${short}»`,
    );
  }
  console.log(`[seed] 已写入 ${summary.length} 个会话 → ${sessionsDir}`);
  console.log(`[seed] 已写入 ${workdirFiles} 个预览源码文件（@ 文件补全 / GET /files）→ ${workDir}`);
  console.log(`[seed] 索引 → ${fixturesPath}`);
}

main();
