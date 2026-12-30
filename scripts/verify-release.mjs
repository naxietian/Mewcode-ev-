#!/usr/bin/env node
/**
 * 校验 mewcode 发布目录（desktop/releaseNN 或 GitHub Release 下载合并目录）。
 *
 * 用法：
 *   node scripts/verify-release.mjs <dir|version> [options]
 *
 *   <dir|version>        发布目录路径（如 desktop/release74），或版本号（如 0.3.1 / v0.3.1，
 *                        自动在 desktop/release* 中查找匹配该版本的目录）。
 *   --platform=<p>       auto（默认）| win | mac | linux | publish
 *                        win/mac/linux 用于各平台构建机本地校验；publish 用于发布前校验
 *                        三平台产物已合并到同一目录（不要求 win-unpacked 目录）。
 *   --expect-version=<v> 期望版本号；提供时会严格校验 desktop/package.json 与产物版本一致。
 *                        未提供时以产物内版本为准，与当前仓库 package.json 不一致仅告警
 *                        （用于校验历史 release 目录）。
 *   --check-frontend     额外校验 jar 内 web 资源与当前 frontend/dist 构建一致（发布刚构建完时使用）。
 *   --legacy             强制按历史 release 目录布局校验（允许旧 zip 命名、旧 SHA256SUMS 格式、
 *                        无 release.json 等；release74 这类目录会自动兼容）。
 *   --json               仅输出 JSON 结果（便于 CI 消费）。
 *   --help               打印帮助。
 *
 * 退出码：0 = 通过（允许告警）；1 = 存在校验失败；2 = 参数/目录/IO 错误。
 *
 * 设计：纯 Node 实现（zlib inflateRaw + CRC32 + 手写 ZIP/asar/latest.yml 解析），
 * 不依赖 unzip/7z/sha256sum 等外部命令，Windows Git Bash、Linux、macOS 行为一致。
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInflateRaw, inflateRawSync } from 'node:zlib';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const MB = 1024 * 1024;

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

class Reporter {
  constructor() {
    this.checks = [];
  }

  add(level, label, detail) {
    this.checks.push({ level, label, detail: detail || '' });
  }

  ok(label, detail) {
    this.add('OK', label, detail);
  }

  fail(label, detail) {
    this.add('FAIL', label, detail);
  }

  warn(label, detail) {
    this.add('WARN', label, detail);
  }

  info(label, detail) {
    this.add('INFO', label, detail);
  }

  get failures() {
    return this.checks.filter((c) => c.level === 'FAIL');
  }

  get warnings() {
    return this.checks.filter((c) => c.level === 'WARN');
  }

  print() {
    for (const c of this.checks) {
      const detail = c.detail ? ` — ${c.detail}` : '';
      console.log(`[${c.level}] ${c.label}${detail}`);
    }
  }
}

function stripV(version) {
  return String(version || '').replace(/^v/i, '');
}

function fmtBytes(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return String(n);
  if (n >= 1024 * MB) return `${(n / (1024 * MB)).toFixed(2)} GB`;
  if (n >= MB) return `${(n / MB).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function hashFile(file, algorithm, encoding = 'hex') {
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm);
    const stream = createReadStream(file, { highWaterMark: 1 << 20 });
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest(encoding)));
  });
}

function listFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function fileSize(file) {
  return statSync(file).size;
}

// ---------------------------------------------------------------------------
// CRC32（ZIP 完整性校验用）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, buf) {
  let c = crc;
  for (let i = 0; i < buf.length; i += 1) {
    c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  }
  return c >>> 0;
}

// ---------------------------------------------------------------------------
// ZIP 解析（支持 stored/deflate、ZIP64 尺寸扩展；不支持加密）
// ---------------------------------------------------------------------------

function readZipEntries(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 22) throw new Error('文件过小，不是有效 ZIP');
    const tailLen = Math.min(size, 65557 + 20);
    const tail = Buffer.alloc(tailLen);
    readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('找不到 ZIP 目录结尾记录（EOCD），文件可能损坏');
    let total = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorPos = eocd - 20;
      if (locatorPos < 0 || tail.readUInt32LE(locatorPos) !== 0x07064b50) {
        throw new Error('ZIP64 目录定位记录缺失，文件可能损坏');
      }
      const z64Off = Number(tail.readBigUInt64LE(locatorPos + 8));
      const z64 = Buffer.alloc(56);
      readSync(fd, z64, 0, 56, z64Off);
      if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error('ZIP64 EOCD 签名无效');
      total = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }
    if (cdOffset + cdSize > size) throw new Error('中央目录越界，文件可能损坏');
    const cd = Buffer.alloc(cdSize);
    readSync(fd, cd, 0, cdSize, cdOffset);
    const entries = [];
    let pos = 0;
    for (let i = 0; i < total; i += 1) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error(`中央目录第 ${i} 项损坏`);
      }
      const flags = cd.readUInt16LE(pos + 8);
      const method = cd.readUInt16LE(pos + 10);
      const crc = cd.readUInt32LE(pos + 16);
      let csize = cd.readUInt32LE(pos + 20);
      let usize = cd.readUInt32LE(pos + 24);
      const nlen = cd.readUInt16LE(pos + 28);
      const elen = cd.readUInt16LE(pos + 30);
      const clen = cd.readUInt16LE(pos + 32);
      let lho = cd.readUInt32LE(pos + 42);
      const nameRaw = cd.subarray(pos + 46, pos + 46 + nlen);
      const extra = cd.subarray(pos + 46 + nlen, pos + 46 + nlen + elen);
      if (usize === 0xffffffff || csize === 0xffffffff || lho === 0xffffffff) {
        let ep = 0;
        let found = false;
        while (ep + 4 <= extra.length) {
          const id = extra.readUInt16LE(ep);
          const len = extra.readUInt16LE(ep + 2);
          if (id === 0x0001) {
            let q = ep + 4;
            const end = Math.min(ep + 4 + len, extra.length);
            if (usize === 0xffffffff && q + 8 <= end) {
              usize = Number(extra.readBigUInt64LE(q));
              q += 8;
            }
            if (csize === 0xffffffff && q + 8 <= end) {
              csize = Number(extra.readBigUInt64LE(q));
              q += 8;
            }
            if (lho === 0xffffffff && q + 8 <= end) {
              lho = Number(extra.readBigUInt64LE(q));
              q += 8;
            }
            found = true;
            break;
          }
          ep += 4 + len;
        }
        if (!found) throw new Error(`第 ${i} 项需要 ZIP64 扩展字段但缺失`);
      }
      let name;
      try {
        name = new TextDecoder('utf-8', { fatal: true }).decode(nameRaw);
      } catch {
        name = nameRaw.toString('latin1');
      }
      entries.push({
        name: name.replace(/\\/g, '/'),
        flags,
        method,
        crc,
        csize,
        usize,
        lho,
      });
      pos += 46 + nlen + elen + clen;
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** 读取 ZIP 条目的本地文件头，返回数据区起点。 */
function zipEntryDataStart(fd, entry, fileSize) {
  if (entry.flags & 0x0001) throw new Error(`ZIP 条目已加密，无法校验（${entry.name}）`);
  const lh = Buffer.alloc(30);
  const n = readSync(fd, lh, 0, 30, entry.lho);
  if (n < 30 || lh.readUInt32LE(0) !== 0x04034b50) {
    throw new Error(`本地文件头签名无效（${entry.name}）`);
  }
  const nlen = lh.readUInt16LE(26);
  const elen = lh.readUInt16LE(28);
  const dataStart = entry.lho + 30 + nlen + elen;
  if (dataStart + entry.csize > fileSize) throw new Error(`数据区越界（${entry.name}）`);
  return dataStart;
}

/**
 * 解压并完整校验一个 ZIP 条目：输出大小、CRC32、SHA256。
 * 不把整块数据留在内存里（流式），适合校验 200MB+ 的 exe。
 */
function extractZipEntry(file, entry) {
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}（${entry.name}）`);
  }
  const fd = openSync(file, 'r');
  let dataStart;
  let fileSize;
  try {
    fileSize = fstatSync(fd).size;
    dataStart = zipEntryDataStart(fd, entry, fileSize);
  } finally {
    closeSync(fd);
  }
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let bytes = 0;
    let crc = 0xffffffff;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      const finalCrc = (crc ^ 0xffffffff) >>> 0;
      if (bytes !== entry.usize) {
        return fail(new Error(`解压后大小不符（${entry.name}）：期望 ${entry.usize}，实际 ${bytes}`));
      }
      if (finalCrc !== entry.crc) {
        return fail(
          new Error(
            `CRC32 校验失败（${entry.name}）：期望 ${entry.crc.toString(16)}，实际 ${finalCrc.toString(16)}`,
          ),
        );
      }
      settled = true;
      resolve({ bytes, crc: finalCrc, sha256: hash.digest('hex') });
    };
    const onData = (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
      crc = crc32Update(crc, chunk);
    };

    if (entry.csize === 0) {
      if (entry.method === 0) {
        succeed();
        return;
      }
      // deflate 流为空的情况交给 zlib 处理
    }
    const rs = createReadStream(file, {
      start: dataStart,
      end: dataStart + Math.max(entry.csize - 1, 0),
      highWaterMark: 1 << 20,
    });
    rs.on('error', fail);
    if (entry.method === 8) {
      const inflate = createInflateRaw();
      inflate.on('error', fail);
      inflate.on('data', onData);
      inflate.on('end', succeed);
      rs.pipe(inflate);
    } else {
      rs.on('data', onData);
      rs.on('end', succeed);
    }
  });
}

/** 读取小条目内容（用于 index.html / MANIFEST.MF），限制最大 16MB。 */
function readZipEntryBuffer(file, entry, maxBytes = 16 * MB) {
  if (entry.usize > maxBytes) throw new Error(`条目过大，拒绝整块读取（${entry.name}，${entry.usize} B）`);
  const fd = openSync(file, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    const dataStart = zipEntryDataStart(fd, entry, fileSize);
    const comp = Buffer.alloc(entry.csize);
    if (entry.csize > 0) readSync(fd, comp, 0, entry.csize, dataStart);
    let raw;
    if (entry.method === 0) raw = comp;
    else if (entry.method === 8) raw = inflateRawSync(comp);
    else throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}（${entry.name}）`);
    if (raw.length !== entry.usize) throw new Error(`解压后大小不符（${entry.name}）`);
    if (entry.method === 8 || entry.method === 0) {
      const crc = (crc32Update(0xffffffff, raw) ^ 0xffffffff) >>> 0;
      if (crc !== entry.crc) throw new Error(`CRC32 校验失败（${entry.name}）`);
    }
    return raw;
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// asar / latest.yml 解析
// ---------------------------------------------------------------------------

/** 读取 Electron app.asar 内的 package.json。 */
function readAsarPackage(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const head = Buffer.alloc(16);
    const n = readSync(fd, head, 0, 16, 0);
    if (n < 16) throw new Error('app.asar 头部不完整');
    const h1 = head.readUInt32LE(0);
    const headerSize = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    if (h1 !== 4 || jsonLen <= 0 || 16 + jsonLen > size) {
      throw new Error('app.asar 头部格式不符合预期');
    }
    const jsonBuf = Buffer.alloc(jsonLen);
    readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const pkgEntry = header.files && header.files['package.json'];
    if (!pkgEntry || pkgEntry.offset === undefined || pkgEntry.size === undefined) {
      throw new Error('app.asar 内缺少 package.json');
    }
    const dataStart = 8 + headerSize;
    const pkgSize = Number(pkgEntry.size);
    const offset = Number(pkgEntry.offset);
    if (pkgSize > 4 * MB || dataStart + offset + pkgSize > size) {
      throw new Error('app.asar 内 package.json 位置非法');
    }
    const pkgBuf = Buffer.alloc(pkgSize);
    readSync(fd, pkgBuf, 0, pkgSize, dataStart + offset);
    return JSON.parse(pkgBuf.toString('utf8'));
  } finally {
    closeSync(fd);
  }
}

function unquoteYaml(value) {
  let v = String(value || '').trim();
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
    v = v.slice(1, -1);
  }
  return v;
}

/**
 * 解析 electron-builder 生成的 latest*.yml（只覆盖其使用的简单 YAML 子集）：
 * 顶层标量 + `files:` 数组（url/sha512/size/blockMapSize 等）。
 */
function parseLatestYml(text) {
  const out = { version: null, path: null, sha512: null, releaseDate: null, files: [] };
  const lines = String(text).split(/\r?\n/);
  let inFiles = false;
  let current = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (inFiles) {
      if (/^\s*-\s+/.test(line)) {
        const m = line.match(/^\s*-\s+([A-Za-z0-9_]+):\s*(.*)$/);
        current = {};
        if (m) current[m[1]] = unquoteYaml(m[2]);
        out.files.push(current);
        continue;
      }
      if (/^\s+/.test(line) && current) {
        const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/);
        if (m) current[m[1]] = unquoteYaml(m[2]);
        continue;
      }
      if (/^\S/.test(line)) {
        inFiles = false;
        current = null;
        // fall through to top-level parsing
      } else {
        continue;
      }
    }
    if (/^files:\s*$/.test(line)) {
      inFiles = true;
      current = null;
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (m) out[m[1]] = unquoteYaml(m[2]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 目录 / 版本解析
// ---------------------------------------------------------------------------

function resolveReleaseDirByVersion(input) {
  const ver = stripV(input);
  if (!SEMVER_RE.test(ver)) return null;
  const desktopDir = path.join(repoRoot, 'desktop');
  if (!existsSync(desktopDir)) return null;
  const candidates = listDirs(desktopDir)
    .filter((name) => /^release(\d+)?$/.test(name))
    .map((name) => ({ dir: path.join(desktopDir, name), num: name === 'release' ? -1 : Number(name.slice(7)) }))
    .sort((a, b) => b.num - a.num);
  for (const c of candidates) {
    let v = null;
    const rel = readJson(path.join(c.dir, 'release.json'));
    if (rel && rel.version) v = String(rel.version);
    if (!v) {
      const ymlFile = ['latest.yml', 'latest-mac.yml', 'latest-linux.yml']
        .map((n) => path.join(c.dir, n))
        .find((p) => existsSync(p));
      if (ymlFile) {
        try {
          v = parseLatestYml(readFileSync(ymlFile, 'utf8')).version;
        } catch {
          v = null;
        }
      }
    }
    if (!v) {
      const exe = listFiles(c.dir).find((f) => /-setup\.exe$/i.test(f));
      if (exe) {
        const m = exe.match(/^mewcode-(.+)-setup\.exe$/);
        if (m) v = m[1];
      }
    }
    if (v === ver) return c.dir;
  }
  return null;
}

function detectPlatform(dir) {
  const files = listFiles(dir);
  if (files.some((f) => /-setup\.exe$/i.test(f)) || files.includes('latest.yml')) return 'win';
  if (files.some((f) => /\.dmg$/i.test(f)) || files.includes('latest-mac.yml')) return 'mac';
  if (files.some((f) => /\.(AppImage|deb)$/i.test(f)) || files.includes('latest-linux.yml')) return 'linux';
  return 'win';
}

function classifyArtifacts(files) {
  const isDistributable = (f) => /\.(exe|zip|dmg|AppImage|deb)$/i.test(f) || /^latest(?:-[a-z]+)?\.yml$/i.test(f);
  return {
    isDistributable,
    distributables: files.filter(isDistributable),
    blockmaps: files.filter((f) => /\.blockmap$/i.test(f)),
  };
}

// ---------------------------------------------------------------------------
// latest*.yml 通用校验
// ---------------------------------------------------------------------------

async function verifyLatestYml(ctx, ymlName) {
  const { r, dir, expected, ymls, publish } = ctx;
  const yml = ymls[ymlName];
  const label = `${ymlName}`;
  if (!yml) {
    r.fail(label, `缺少 ${ymlName}`);
    return;
  }
  const version = stripV(yml.version || '');
  if (!version) {
    r.fail(label, '缺少 version 字段');
  } else if (version !== expected) {
    r.fail(label, `version=${version} 与期望版本 ${expected} 不一致`);
  } else {
    r.ok(label, `version=${version}，files=${yml.files.length} 项`);
  }

  const files = listFiles(dir);
  const findByUrl = (url) => {
    const clean = decodeURIComponent(String(url || '').split('?')[0]);
    const base = path.basename(clean.replace(/\\/g, '/'));
    return files.includes(base) ? base : null;
  };

  if (!Array.isArray(yml.files) || yml.files.length === 0) {
    r.fail(`${label} files 列表`, '为空或缺失（无法校验 sha512/大小）');
  } else {
    for (const entry of yml.files) {
      const url = entry.url || entry.path;
      if (!url) {
        r.fail(`${label} files 条目`, '缺少 url');
        continue;
      }
      const name = findByUrl(url);
      if (!name) {
        r.fail(`${label} 引用文件`, `${url} 在目录中不存在`);
        continue;
      }
      const file = path.join(dir, name);
      const size = fileSize(file);
      const problems = [];
      if (entry.size !== undefined && entry.size !== '' && Number(entry.size) !== size) {
        problems.push(`size 期望 ${entry.size}，实际 ${size}`);
      }
      if (entry.sha512) {
        const got = await hashFile(file, 'sha512', 'base64');
        if (got !== entry.sha512) problems.push('sha512 不匹配');
      } else {
        problems.push('条目缺少 sha512');
      }
      if (problems.length) r.fail(`${label} → ${name}`, problems.join('；'));
      else r.ok(`${label} → ${name}`, `sha512/size 匹配（${fmtBytes(size)}）`);
    }
  }

  if (yml.path) {
    const name = findByUrl(yml.path);
    if (!name) {
      r.fail(`${label} path`, `${yml.path} 在目录中不存在`);
    } else {
      const file = path.join(dir, name);
      const problems = [];
      if (yml.sha512) {
        const got = await hashFile(file, 'sha512', 'base64');
        if (got !== yml.sha512) problems.push('sha512 不匹配');
      }
      if (problems.length) r.fail(`${label} path 校验`, `${name}：${problems.join('；')}`);
      else r.ok(`${label} path`, `指向 ${name}，顶层 sha512 匹配`);
      if (publish && !/\.exe$/i.test(name)) {
        // 发布目录里 latest*.yml 的 path 必须是可下载的安装包
        r.fail(`${label} path`, `path=${name} 不是安装包`);
      }
    }
  } else {
    r.warn(`${label} path`, '缺少 path 字段');
  }
}

// ---------------------------------------------------------------------------
// jar 内 web 资源校验
// ---------------------------------------------------------------------------

async function verifyJarWeb(ctx, jarFile, title) {
  const { r, expected, opts } = ctx;
  let entries;
  try {
    entries = readZipEntries(jarFile);
  } catch (e) {
    r.fail(`${title} 是有效 ZIP`, `${jarFile}：${e.message}`);
    return null;
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const problems = [];
  const indexEntry = byName.get('web/index.html');
  if (!indexEntry) {
    r.fail(`${title} web 资源`, 'jar 内缺少 web/index.html');
    return null;
  }
  if (!byName.has('com/mewcode/MewCode.class')) problems.push('缺少主类 com/mewcode/MewCode.class');
  let html;
  try {
    html = readZipEntryBuffer(jarFile, indexEntry).toString('utf8');
  } catch (e) {
    r.fail(`${title} web/index.html`, `无法解压：${e.message}`);
    return null;
  }
  const refs = [...new Set([...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map((m) => m[1]))];
  if (!refs.some((x) => /\.js$/.test(x)) || !refs.some((x) => /\.css$/.test(x))) {
    problems.push('web/index.html 未引用 js/css 构建产物');
  }
  for (const ref of refs) {
    const entryName = `web${ref}`;
    if (!byName.has(entryName)) problems.push(`index.html 引用的 ${ref} 在 jar 内不存在`);
  }
  let manifestVersion = null;
  const manifestEntry = byName.get('META-INF/MANIFEST.MF');
  if (manifestEntry) {
    try {
      const manifest = readZipEntryBuffer(jarFile, manifestEntry).toString('utf8');
      const mainClass = (manifest.match(/^Main-Class:\s*(.+)$/m) || [])[1];
      if (!mainClass || !mainClass.includes('MewCode')) problems.push('MANIFEST.MF 缺少 Main-Class: com.mewcode.MewCode');
      const impl = (manifest.match(/^Implementation-Version:\s*(.+)$/m) || [])[1];
      manifestVersion = impl ? impl.trim() : null;
    } catch (e) {
      problems.push(`MANIFEST.MF 无法解析：${e.message}`);
    }
  } else {
    problems.push('缺少 META-INF/MANIFEST.MF');
  }
  if (manifestVersion && manifestVersion !== expected) {
    problems.push(`MANIFEST Implementation-Version=${manifestVersion} 与期望版本 ${expected} 不一致`);
  } else if (manifestVersion) {
    r.ok(`${title} 版本`, `MANIFEST Implementation-Version=${manifestVersion}`);
  }

  if (opts.checkFrontend) {
    const distIndex = path.join(repoRoot, 'frontend', 'dist', 'index.html');
    if (!existsSync(distIndex)) {
      problems.push('指定了 --check-frontend 但未找到 frontend/dist/index.html（请先构建前端）');
    } else {
      const distHtml = readFileSync(distIndex, 'utf8');
      const distRefs = [...new Set([...distHtml.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map((m) => m[1]))];
      const missingInJar = distRefs.filter((x) => !refs.includes(x));
      const extraInJar = refs.filter((x) => !distRefs.includes(x));
      if (missingInJar.length || extraInJar.length) {
        problems.push(
          `jar 内 web 资源与当前 frontend/dist 不一致：jar 缺 [${missingInJar.join(', ')}]，jar 多 [${extraInJar.join(', ')}]`,
        );
      } else {
        // 进一步比对 JS/CSS 内容指纹
        for (const ref of distRefs) {
          const entry = byName.get(`web${ref}`);
          const distFile = path.join(repoRoot, 'frontend', 'dist', ref.replace(/^\//, ''));
          if (!entry || !existsSync(distFile)) continue;
          const got = await extractZipEntry(jarFile, entry);
          const want = await hashFile(distFile, 'sha256');
          if (got.sha256 !== want) problems.push(`jar 内 ${ref} 与 frontend/dist 对应文件内容不一致`);
        }
      }
    }
  }

  if (problems.length) {
    r.fail(`${title} web 资源`, problems.join('；'));
  } else {
    r.ok(`${title} web 资源完整`, `web/index.html 引用 ${refs.length} 个资源（${refs.join(', ')}）`);
  }
  return { entries, refs, indexSha256: null };
}

// ---------------------------------------------------------------------------
// Windows 校验
// ---------------------------------------------------------------------------

function findUnpackedDir(dir, expected) {
  const dirs = listDirs(dir);
  const preferred = ['win-unpacked', `mewcode-${expected}-win-unpacked`];
  for (const name of preferred) {
    if (dirs.includes(name)) return { name, path: path.join(dir, name) };
  }
  const other = dirs.find((d) => /-win-unpacked$/.test(d));
  return other ? { name: other, path: path.join(dir, other) } : null;
}

function findWinZip(dir, expected) {
  const files = listFiles(dir);
  const preferred = [
    `mewcode-${expected}-win-unpacked.zip`,
    `mewcode-${expected}-win.zip`,
    `mewcode-${expected}-win-x64.zip`,
  ];
  for (const name of preferred) {
    if (files.includes(name)) return name;
  }
  return files.find((f) => /-win[^/]*\.zip$/i.test(f) || /-win-unpacked\.zip$/i.test(f)) || null;
}

async function verifyWin(ctx) {
  const { r, dir, expected, ymls, publish, opts } = ctx;
  const files = listFiles(dir);
  const prefix = publish ? '[win/publish]' : '[win]';

  // 1) 安装包 exe
  let setupName = `mewcode-${expected}-setup.exe`;
  let setupPath = path.join(dir, setupName);
  if (!existsSync(setupPath)) {
    const cands = files.filter((f) => /-setup\.exe$/i.test(f));
    if (cands.length > 0) {
      setupName = cands[0];
      setupPath = path.join(dir, setupName);
      r.warn(`${prefix} 安装包命名`, `未找到标准名 ${`mewcode-${expected}-setup.exe`}，实际使用 ${setupName}`);
    }
  }
  if (!existsSync(setupPath)) {
    r.fail(`${prefix} 安装包 exe`, `未找到 mewcode-${expected}-setup.exe（或任意 *-setup.exe）`);
  } else {
    const size = fileSize(setupPath);
    if (size < 20 * MB) r.fail(`${prefix} 安装包 exe 大小`, `${setupName} 仅 ${fmtBytes(size)}，疑似未完整构建`);
    else r.ok(`${prefix} 安装包 exe`, `${setupName}（${fmtBytes(size)}）`);
    const m = setupName.match(/^mewcode-(.+)-setup\.exe$/);
    if (!m) r.warn(`${prefix} 安装包命名`, `${setupName} 不符合 mewcode-<version>-setup.exe`);
    else if (m[1] !== expected) r.fail(`${prefix} 安装包版本`, `文件名版本 ${m[1]} 与期望 ${expected} 不一致`);
  }

  // 2) latest.yml
  await verifyLatestYml(ctx, 'latest.yml');
  // latest.yml 应指向安装包
  const yml = ymls['latest.yml'];
  if (yml && yml.path && setupName) {
    const pathBase = path.basename(String(yml.path).split('/').pop());
    if (pathBase !== setupName) {
      r.fail(`${prefix} latest.yml 与安装包`, `latest.yml path=${pathBase}，但目录中的安装包是 ${setupName}`);
    }
  }

  // 3) 免安装 zip
  const zipName = findWinZip(dir, expected);
  const unpacked = findUnpackedDir(dir, expected);
  let zipExeInfo = null;
  let zipJarInfo = null;
  let zipAsarInfo = null;

  if (!zipName) {
    r.fail(`${prefix} 免安装 zip`, `未找到 mewcode-${expected}-win-unpacked.zip（或历史命名 mewcode-${expected}-win.zip）`);
  } else {
    const zipPath = path.join(dir, zipName);
    const standard = [`mewcode-${expected}-win-unpacked.zip`, `mewcode-${expected}-win.zip`];
    if (!standard.includes(zipName)) {
      r.warn(`${prefix} zip 命名`, `非标准命名 ${zipName}`);
    }
    const zm = zipName.match(/^mewcode-(.+?)-win(?:-unpacked)?\.zip$/);
    if (zm && zm[1] !== expected) {
      r.fail(`${prefix} zip 版本`, `文件名版本 ${zm[1]} 与期望 ${expected} 不一致`);
    }
    const size = fileSize(zipPath);
    if (size < 20 * MB) {
      r.fail(`${prefix} zip 大小`, `${zipName} 仅 ${fmtBytes(size)}，疑似未完整打包`);
    } else {
      r.ok(`${prefix} 免安装 zip`, `${zipName}（${fmtBytes(size)}）`);
    }
    let entries = null;
    try {
      entries = readZipEntries(zipPath);
    } catch (e) {
      r.fail(`${prefix} zip 结构`, `${zipName} 不是有效 ZIP：${e.message}`);
    }
    if (entries) {
      const findEntry = (suffix) => entries.find((e) => e.name === suffix || e.name.endsWith(`/${suffix}`));
      const exeEntry = findEntry('mewcode.exe');
      const jarEntry = findEntry('resources/mewcode.jar');
      const asarEntry = findEntry('resources/app.asar');
      const javaEntry = findEntry('resources/runtime/bin/java.exe');
      const launcherEntry = findEntry('启动-mewcode.cmd');
      const problems = [];
      if (!exeEntry) problems.push('缺少 mewcode.exe');
      if (!jarEntry) problems.push('缺少 resources/mewcode.jar');
      if (!asarEntry) problems.push('缺少 resources/app.asar');
      if (!javaEntry) problems.push('缺少 resources/runtime/bin/java.exe');
      if (!launcherEntry) r.warn(`${prefix} zip 启动脚本`, 'zip 内未找到 启动-mewcode.cmd');
      if (exeEntry) {
        const rootPrefix = exeEntry.name.slice(0, exeEntry.name.length - 'mewcode.exe'.length);
        if (rootPrefix === '') {
          r.warn(`${prefix} zip 根目录`, 'zip 根目录直接是文件（历史 CI 布局），推荐根目录为 mewcode-<version>-win-unpacked/');
        } else if (rootPrefix === 'win-unpacked/') {
          r.warn(`${prefix} zip 根目录`, 'zip 根目录为 win-unpacked/，推荐 mewcode-<version>-win-unpacked/');
        } else if (rootPrefix !== `mewcode-${expected}-win-unpacked/`) {
          const rm = rootPrefix.match(/^mewcode-(.+?)-win-unpacked\/$/);
          if (rm && rm[1] !== expected) {
            problems.push(`zip 根目录版本 ${rm[1]} 与期望 ${expected} 不一致`);
          } else {
            r.warn(`${prefix} zip 根目录`, `非标准根目录 ${rootPrefix}`);
          }
        }
      }
      if (problems.length) {
        r.fail(`${prefix} zip 内容`, problems.join('；'));
      } else {
        r.ok(`${prefix} zip 内容`, `共 ${entries.length} 个条目，含 mewcode.exe / mewcode.jar / app.asar / runtime`);
      }
      // 真正解压并校验关键条目（可解压 + CRC32 + sha256），避免“能列出目录但解压坏”的假阳性
      if (exeEntry && jarEntry && asarEntry) {
        try {
          zipExeInfo = await extractZipEntry(zipPath, exeEntry);
          zipJarInfo = await extractZipEntry(zipPath, jarEntry);
          zipAsarInfo = await extractZipEntry(zipPath, asarEntry);
          r.ok(
            `${prefix} zip 可解压`,
            `mewcode.exe ${fmtBytes(zipExeInfo.bytes)} / mewcode.jar ${fmtBytes(zipJarInfo.bytes)} / app.asar ${fmtBytes(zipAsarInfo.bytes)} 解压校验通过（CRC32 一致）`,
          );
        } catch (e) {
          r.fail(`${prefix} zip 可解压`, e.message);
        }
      }
    }
  }

  // 4) win-unpacked 目录
  if (!unpacked) {
    if (publish) {
      r.info(`${prefix} win-unpacked 目录`, '发布目录（publish）不要求保留 win-unpacked，已由 zip 覆盖');
    } else {
      r.fail(`${prefix} win-unpacked 目录`, `未找到 win-unpacked/ 或 mewcode-${expected}-win-unpacked/`);
    }
  } else {
    const base = unpacked.path;
    const exePath = path.join(base, 'mewcode.exe');
    const jarPath = path.join(base, 'resources', 'mewcode.jar');
    const asarPath = path.join(base, 'resources', 'app.asar');
    const runtimeJava = path.join(base, 'resources', 'runtime', 'bin', 'java.exe');
    const dirProblems = [];
    let exeInfo = null;
    let jarInfo = null;
    let asarInfo = null;
    if (!existsSync(exePath)) dirProblems.push('缺少 mewcode.exe');
    else if (fileSize(exePath) < 20 * MB) dirProblems.push(`mewcode.exe 仅 ${fmtBytes(fileSize(exePath))}`);
    if (!existsSync(runtimeJava)) dirProblems.push('缺少 resources/runtime/bin/java.exe');
    if (!existsSync(jarPath)) dirProblems.push('缺少 resources/mewcode.jar');
    if (!existsSync(asarPath)) dirProblems.push('缺少 resources/app.asar');
    if (!existsSync(path.join(base, '启动-mewcode.cmd'))) {
      r.warn(`${prefix} 启动脚本`, `${unpacked.name}/启动-mewcode.cmd 不存在`);
    }
    if (!existsSync(path.join(base, 'resources', 'app-update.yml'))) {
      r.warn(`${prefix} app-update.yml`, `${unpacked.name}/resources/app-update.yml 不存在（自动更新元数据）`);
    }
    if (dirProblems.length) {
      r.fail(`${prefix} win-unpacked 内容`, dirProblems.join('；'));
    } else {
      r.ok(`${prefix} win-unpacked 内容`, `${unpacked.name}/：mewcode.exe / mewcode.jar / app.asar / runtime 齐全`);
      exeInfo = { size: fileSize(exePath), sha256: await hashFile(exePath, 'sha256') };
      jarInfo = { size: fileSize(jarPath), sha256: await hashFile(jarPath, 'sha256') };
      asarInfo = { size: fileSize(asarPath), sha256: await hashFile(asarPath, 'sha256') };

      // app.asar 里的 package.json 版本
      try {
        const pkg = readAsarPackage(asarPath);
        if (pkg.version !== expected) {
          r.fail(`${prefix} app.asar 版本`, `resources/app.asar 内 package.json version=${pkg.version}，期望 ${expected}`);
        } else {
          r.ok(`${prefix} app.asar 版本`, `package.json version=${pkg.version}（name=${pkg.name}）`);
        }
      } catch (e) {
        r.fail(`${prefix} app.asar 可解析`, e.message);
      }

      // jar 内 web 资源
      await verifyJarWeb(ctx, jarPath, `${prefix} jar`);

      // 与 zip 内同名文件比对（zip 根目录版本）
      if (zipExeInfo && zipExeInfo.sha256 !== exeInfo.sha256) {
        r.fail(`${prefix} zip 与 win-unpacked 一致性`, `mewcode.exe 内容不一致（zip ${zipExeInfo.sha256.slice(0, 12)}… vs dir ${exeInfo.sha256.slice(0, 12)}…）`);
      } else if (zipExeInfo) {
        r.ok(`${prefix} zip 与 win-unpacked 一致性`, 'mewcode.exe / mewcode.jar / app.asar 的 SHA256 一致');
      }
      if (zipJarInfo && zipJarInfo.sha256 !== jarInfo.sha256) {
        r.fail(`${prefix} zip 与 win-unpacked 一致性`, 'mewcode.jar SHA256 不一致');
      }
      if (zipAsarInfo && zipAsarInfo.sha256 !== asarInfo.sha256) {
        r.fail(`${prefix} zip 与 win-unpacked 一致性`, 'app.asar SHA256 不一致');
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// macOS 校验
// ---------------------------------------------------------------------------

function findDmgFiles(files, expected) {
  return files.filter((f) => /\.dmg$/i.test(f) && f.includes(expected));
}

function findMacZipFiles(files, expected) {
  return files.filter((f) => /\.zip$/i.test(f) && f.includes(expected) && !/win/i.test(f) && !/-win-unpacked/i.test(f));
}

function readDmgTrailer(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(512);
    readSync(fd, buf, 0, 512, size - 512);
    return buf;
  } finally {
    closeSync(fd);
  }
}

async function verifyMac(ctx) {
  const { r, dir, expected, publish } = ctx;
  const files = listFiles(dir);
  const prefix = publish ? '[mac/publish]' : '[mac]';

  await verifyLatestYml(ctx, 'latest-mac.yml');

  const dmgs = findDmgFiles(files, expected);
  const zips = findMacZipFiles(files, expected);
  if (dmgs.length === 0) {
    r.fail(`${prefix} 安装包 dmg`, `未找到含版本 ${expected} 的 *.dmg`);
  } else {
    const archs = new Set();
    for (const name of dmgs) {
      const size = fileSize(path.join(dir, name));
      const am = name.match(/-(x64|arm64|universal)\.dmg$/i);
      if (am) archs.add(am[1].toLowerCase());
      if (size < 10 * MB) {
        r.fail(`${prefix} dmg 大小`, `${name} 仅 ${fmtBytes(size)}`);
        continue;
      }
      try {
        const trailer = readDmgTrailer(path.join(dir, name));
        if (trailer.subarray(0, 4).toString('latin1') !== 'koly') {
          r.fail(`${prefix} dmg 完整性`, `${name} 缺少 UDIF koly 尾部标识，可能损坏`);
        } else {
          r.ok(`${prefix} dmg`, `${name}（${fmtBytes(size)}，UDIF 尾部有效）`);
        }
      } catch (e) {
        r.fail(`${prefix} dmg 完整性`, `${name}：${e.message}`);
      }
    }
    if (!archs.has('x64') || !archs.has('arm64')) {
      r.fail(`${prefix} dmg 架构覆盖`, `架构仅 [${[...archs].join(', ') || '未知'}]，期望同时含 x64 与 arm64`);
    }
  }

  if (zips.length === 0) {
    r.fail(`${prefix} 免安装 zip`, `未找到含版本 ${expected} 的 macOS *.zip`);
  } else {
    const archs = new Set();
    for (const name of zips) {
      const size = fileSize(path.join(dir, name));
      const am = name.match(/-(x64|arm64|universal)\.zip$/i);
      if (am) archs.add(am[1].toLowerCase());
      if (size < 10 * MB) r.fail(`${prefix} zip 大小`, `${name} 仅 ${fmtBytes(size)}`);
      let entries = null;
      try {
        entries = readZipEntries(path.join(dir, name));
      } catch (e) {
        r.fail(`${prefix} zip 结构`, `${name} 不是有效 ZIP：${e.message}`);
        continue;
      }
      const hasExe = entries.some((e) => /(^|\/)Contents\/MacOS\/mewcode$/i.test(e.name));
      const hasJar = entries.some((e) => /(^|\/)Contents\/Resources\/mewcode\.jar$/i.test(e.name));
      const hasAsar = entries.some((e) => /(^|\/)Contents\/Resources\/app\.asar$/i.test(e.name));
      if (!hasExe || !hasJar || !hasAsar) {
        r.fail(
          `${prefix} zip 内容`,
          `${name} 缺少 mewcode.app 关键文件（exe=${hasExe}, jar=${hasJar}, asar=${hasAsar}）`,
        );
      } else {
        r.ok(`${prefix} zip`, `${name}（${fmtBytes(size)}，含 mewcode.app / mewcode.jar / app.asar，${entries.length} 条目）`);
      }
    }
    if (!archs.has('x64') || !archs.has('arm64')) {
      r.fail(`${prefix} zip 架构覆盖`, `架构仅 [${[...archs].join(', ') || '未知'}]，期望同时含 x64 与 arm64`);
    }
  }

  // 可选：未打包 app 目录（CI 构建目录通常有 mac/ 与 mac-arm64/）
  const unpackedDirs = listDirs(dir).filter((d) => /^mac(-arm64)?$/.test(d));
  for (const d of unpackedDirs) {
    const base = path.join(dir, d);
    const appDir = listDirs(base).find((x) => x.endsWith('.app'));
    if (!appDir) continue;
    const app = path.join(base, appDir);
    const exe = path.join(app, 'Contents', 'MacOS', 'mewcode');
    const jar = path.join(app, 'Contents', 'Resources', 'mewcode.jar');
    const asar = path.join(app, 'Contents', 'Resources', 'app.asar');
    const problems = [];
    if (!existsSync(exe)) problems.push('缺少 Contents/MacOS/mewcode');
    if (!existsSync(jar)) problems.push('缺少 Contents/Resources/mewcode.jar');
    if (!existsSync(asar)) problems.push('缺少 Contents/Resources/app.asar');
    if (problems.length) {
      r.fail(`${prefix} ${d} 未打包目录`, problems.join('；'));
      continue;
    }
    try {
      const pkg = readAsarPackage(asar);
      if (pkg.version !== expected) {
        r.fail(`${prefix} ${d} app.asar 版本`, `version=${pkg.version}，期望 ${expected}`);
      } else {
        r.ok(`${prefix} ${d} 未打包目录`, `app.asar version=${pkg.version}，mewcode.jar 存在`);
      }
    } catch (e) {
      r.fail(`${prefix} ${d} app.asar 可解析`, e.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Linux 校验
// ---------------------------------------------------------------------------

function readMagic(file, len) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, 0);
    return buf;
  } finally {
    closeSync(fd);
  }
}

async function verifyLinux(ctx) {
  const { r, dir, expected, publish } = ctx;
  const files = listFiles(dir);
  const prefix = publish ? '[linux/publish]' : '[linux]';

  await verifyLatestYml(ctx, 'latest-linux.yml');

  const appImages = files.filter((f) => /\.AppImage$/i.test(f) && f.includes(expected));
  const debs = files.filter((f) => /\.deb$/i.test(f) && f.includes(expected));

  if (appImages.length === 0) {
    r.fail(`${prefix} AppImage`, `未找到含版本 ${expected} 的 *.AppImage`);
  } else {
    for (const name of appImages) {
      const p = path.join(dir, name);
      const size = fileSize(p);
      if (size < 10 * MB) {
        r.fail(`${prefix} AppImage 大小`, `${name} 仅 ${fmtBytes(size)}`);
        continue;
      }
      const magic = readMagic(p, 4);
      if (magic.toString('latin1') !== '\x7fELF') {
        r.fail(`${prefix} AppImage 完整性`, `${name} 不是 ELF 文件（AppImage 应为 ELF+squashfs）`);
      } else {
        r.ok(`${prefix} AppImage`, `${name}（${fmtBytes(size)}，ELF 头有效）`);
      }
    }
  }

  if (debs.length === 0) {
    r.fail(`${prefix} deb`, `未找到含版本 ${expected} 的 *.deb`);
  } else {
    for (const name of debs) {
      const p = path.join(dir, name);
      const size = fileSize(p);
      if (size < 10 * MB) {
        r.fail(`${prefix} deb 大小`, `${name} 仅 ${fmtBytes(size)}`);
        continue;
      }
      const magic = readMagic(p, 8);
      if (magic.toString('latin1') !== '!<arch>\n') {
        r.fail(`${prefix} deb 完整性`, `${name} 不是 ar 归档（deb 文件头无效）`);
      } else {
        r.ok(`${prefix} deb`, `${name}（${fmtBytes(size)}，ar 头有效）`);
      }
    }
  }

  const unpackedDirs = listDirs(dir).filter((d) => d === 'linux-unpacked' || d === `mewcode-${expected}-linux-unpacked`);
  for (const d of unpackedDirs) {
    const base = path.join(dir, d);
    const jar = path.join(base, 'resources', 'mewcode.jar');
    const asar = path.join(base, 'resources', 'app.asar');
    // Linux 可执行文件名取 electron-builder 默认规则：package.json 的 name（mewcode-desktop），
    // 兼容产品名（mewcode）；macOS/Windows 的 app 名仍为 productName。
    const exeCandidates = ['mewcode', 'mewcode-desktop'].map((n) => path.join(base, n));
    const exe = exeCandidates.find((p) => existsSync(p));
    const problems = [];
    if (!exe) problems.push('缺少 mewcode / mewcode-desktop 可执行文件');
    if (!existsSync(jar)) problems.push('缺少 resources/mewcode.jar');
    if (!existsSync(asar)) problems.push('缺少 resources/app.asar');
    if (problems.length) {
      r.fail(`${prefix} ${d} 未打包目录`, problems.join('；'));
      continue;
    }
    try {
      const pkg = readAsarPackage(asar);
      if (pkg.version !== expected) {
        r.fail(`${prefix} ${d} app.asar 版本`, `version=${pkg.version}，期望 ${expected}`);
      } else {
        r.ok(`${prefix} ${d} 未打包目录`, `app.asar version=${pkg.version}，mewcode.jar 存在`);
      }
    } catch (e) {
      r.fail(`${prefix} ${d} app.asar 可解析`, e.message);
    }
  }
}

// ---------------------------------------------------------------------------
// SHA256SUMS / release.json（所有平台通用）
// ---------------------------------------------------------------------------

function findChecksumFile(dir) {
  const files = listFiles(dir);
  for (const name of ['SHA256SUMS.txt', 'SHA256SUMS']) {
    if (files.includes(name)) return name;
  }
  return null;
}

function resolveChecksumEntryPath(dir, name) {
  const clean = name.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(clean) || clean.split('/').includes('..')) return null;
  const direct = path.join(dir, clean);
  if (existsSync(direct) && statSync(direct).isFile()) return direct;
  if (!clean.includes('/')) {
    // 历史 SHA256SUMS 会把 resources 里的文件写成裸文件名
    const unpacked = listDirs(dir).filter((d) => /-win-unpacked$/.test(d) || d === 'win-unpacked');
    for (const d of unpacked) {
      for (const sub of ['resources', '']) {
        const p = path.join(dir, d, sub, clean);
        if (existsSync(p) && statSync(p).isFile()) return p;
      }
    }
  }
  return null;
}

async function verifyChecksums(ctx) {
  const { r, dir, platform, legacy } = ctx;
  const files = listFiles(dir);
  const sumsName = findChecksumFile(dir);
  if (!sumsName) {
    r.fail('SHA256SUMS', '缺少 SHA256SUMS.txt（或 SHA256SUMS）');
    return;
  }
  let text;
  try {
    text = readFileSync(path.join(dir, sumsName), 'utf8');
  } catch (e) {
    r.fail('SHA256SUMS 可读', e.message);
    return;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) {
    r.fail('SHA256SUMS 内容', `${sumsName} 为空`);
    return;
  }
  const listed = new Map();
  let bad = 0;
  let formatLegacy = false;
  for (const line of lines) {
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+?)(?:\s+\((\d+) bytes\))?$/);
    if (!m) {
      r.fail('SHA256SUMS 行格式', `无法解析：${line.slice(0, 80)}`);
      bad += 1;
      continue;
    }
    const hash = m[1].toLowerCase();
    const name = m[2].trim();
    const expectedBytes = m[3] !== undefined ? Number(m[3]) : null;
    if (expectedBytes !== null) formatLegacy = true;
    listed.set(name.replace(/\\/g, '/'), hash);
    const file = resolveChecksumEntryPath(dir, name);
    if (!file) {
      r.fail(`SHA256SUMS 条目 ${name}`, '文件不存在');
      bad += 1;
      continue;
    }
    const size = fileSize(file);
    const actual = await hashFile(file, 'sha256');
    if (actual !== hash) {
      r.fail(`SHA256SUMS 条目 ${name}`, `SHA256 不匹配（期望 ${hash.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
      bad += 1;
    } else if (expectedBytes !== null && expectedBytes !== size) {
      r.fail(`SHA256SUMS 条目 ${name}`, `大小不匹配（期望 ${expectedBytes}，实际 ${size}）`);
      bad += 1;
    }
  }
  if (bad === 0) {
    r.ok(`SHA256SUMS 逐项重算`, `${sumsName} ${lines.length} 项全部匹配（SHA256 + 大小）`);
    if (formatLegacy) r.info('SHA256SUMS 格式', '历史格式（文件名 + (bytes) 后缀），已兼容解析');
  }

  // 覆盖性：目录里的主要发布产物都必须出现在 SHA256SUMS 中
  const { distributables, blockmaps } = classifyArtifacts(files);
  const relevant = distributables.filter((f) => !/^builder-/i.test(f));
  const unlisted = relevant.filter((f) => !listed.has(f));
  if (unlisted.length) {
    r.fail('SHA256SUMS 覆盖面', `以下产物未被校验和覆盖：${unlisted.join(', ')}`);
  } else {
    r.ok('SHA256SUMS 覆盖面', `目录内 ${relevant.length} 个发布产物均已列入`);
  }
  const unlistedBlockmaps = blockmaps.filter((f) => !listed.has(f));
  if (unlistedBlockmaps.length) {
    if (ctx.hasReleaseJson) {
      r.fail('SHA256SUMS blockmap 覆盖', `blockmap 未列入：${unlistedBlockmaps.join(', ')}`);
    } else {
      r.warn('SHA256SUMS blockmap 覆盖', `blockmap 未列入（历史布局可接受）：${unlistedBlockmaps.join(', ')}`);
    }
  }
  void platform;
  void legacy;
}

async function verifyReleaseJson(ctx) {
  const { r, dir, expected } = ctx;
  const relPath = path.join(dir, 'release.json');
  if (!existsSync(relPath)) {
    r.info('release.json', '不存在（历史 release 布局；release.mjs 生成后会自动校验）');
    return;
  }
  let rel;
  try {
    rel = JSON.parse(readFileSync(relPath, 'utf8'));
  } catch (e) {
    r.fail('release.json 可解析', e.message);
    return;
  }
  const problems = [];
  if (String(rel.version) !== expected) problems.push(`version=${rel.version}，期望 ${expected}`);
  if (rel.tag && rel.tag !== `v${expected}`) problems.push(`tag=${rel.tag}，期望 v${expected}`);
  if (!Array.isArray(rel.artifacts) || rel.artifacts.length === 0) {
    problems.push('缺少 artifacts 列表');
  } else {
    for (const a of rel.artifacts) {
      if (!a || !a.name) continue;
      const p = path.join(dir, a.name);
      if (!existsSync(p)) {
        problems.push(`artifacts 中的 ${a.name} 不存在`);
        continue;
      }
      const size = fileSize(p);
      if (typeof a.size === 'number' && a.size !== size) problems.push(`${a.name} 大小 ${a.size} 与实际 ${size} 不符`);
      if (a.sha256) {
        const got = await hashFile(p, 'sha256');
        if (got !== a.sha256) problems.push(`${a.name} SHA256 不匹配`);
      } else {
        problems.push(`${a.name} 缺少 sha256`);
      }
    }
  }
  if (rel.nested && typeof rel.nested === 'object') {
    for (const [key, val] of Object.entries(rel.nested)) {
      if (!val || !val.path) continue;
      const p = path.join(dir, val.path);
      if (!existsSync(p)) {
        problems.push(`nested.${key} 指向的 ${val.path} 不存在`);
        continue;
      }
      if (typeof val.size === 'number' && val.size !== fileSize(p)) problems.push(`nested.${key} 大小不符`);
      if (val.sha256) {
        const got = await hashFile(p, 'sha256');
        if (got !== val.sha256) problems.push(`nested.${key} SHA256 不匹配`);
      }
    }
  }
  if (problems.length) r.fail('release.json 元数据一致性', problems.join('；'));
  else r.ok('release.json 元数据', `version=${rel.version}，artifacts=${Array.isArray(rel.artifacts) ? rel.artifacts.length : 0} 项，SHA256/大小一致`);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export async function verifyRelease(options = {}) {
  const dir = path.resolve(options.dir || '.');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`release 目录不存在：${dir}`);
  }
  const r = new Reporter();
  let platform = options.platform || 'auto';
  if (platform === 'auto') platform = detectPlatform(dir);
  const files = listFiles(dir);

  // 读取 latest*.yml（用于版本推断与校验）
  const ymls = {};
  for (const name of ['latest.yml', 'latest-mac.yml', 'latest-linux.yml']) {
    const p = path.join(dir, name);
    if (!existsSync(p)) continue;
    try {
      ymls[name] = parseLatestYml(readFileSync(p, 'utf8'));
    } catch (e) {
      r.fail(`${name} 可解析`, e.message);
    }
  }

  // 版本来源汇总
  const sources = {};
  const relJsonPath = path.join(dir, 'release.json');
  let relJson = null;
  if (existsSync(relJsonPath)) {
    relJson = readJson(relJsonPath);
    if (relJson && relJson.version) sources['release.json'] = String(relJson.version);
  }
  for (const [name, yml] of Object.entries(ymls)) {
    if (yml.version) sources[name] = stripV(yml.version);
  }
  for (const f of files) {
    let m = f.match(/^mewcode-(.+)-setup\.exe$/i);
    if (m) {
      sources['安装包文件名'] = m[1];
      break;
    }
  }
  if (!sources['安装包文件名']) {
    for (const f of files) {
      const m = f.match(/^mewcode-(.+?)-(?:win-unpacked|win|x64|arm64|amd64|universal)(?:\.dmg|\.zip|\.AppImage|\.deb)$/i);
      if (m) {
        sources['产物文件名'] = m[1];
        break;
      }
    }
  }

  const repoDesktop = readJson(path.join(repoRoot, 'desktop', 'package.json'));
  const repoFrontend = readJson(path.join(repoRoot, 'frontend', 'package.json'));
  const expectGiven = Boolean(options.expectVersion);
  let expected = null;
  if (expectGiven) {
    expected = stripV(options.expectVersion);
    if (!SEMVER_RE.test(expected)) {
      r.fail('--expect-version 格式', `不是合法 semver：${options.expectVersion}`);
    }
  } else if (Object.keys(sources).length > 0) {
    expected = Object.values(sources)[0];
  } else if (repoDesktop && repoDesktop.version) {
    expected = String(repoDesktop.version);
  }

  if (!options.quiet) {
    console.log(`== 校验 release 目录：${dir}`);
    console.log(`   平台：${platform}${options.legacy ? '（legacy 模式）' : ''}    期望版本：${expected || '（无法确定）'}`);
  }

  if (!expected) {
    r.fail('版本号', '无法从产物或 desktop/package.json 推断版本；请用 --expect-version=<version> 指定');
  } else {
    if (!SEMVER_RE.test(expected)) r.fail('版本号格式', `${expected} 不是合法 semver`);
    // 各来源版本一致
    const mismatch = Object.entries(sources).filter(([, v]) => v !== expected);
    if (mismatch.length) {
      r.fail('产物版本一致性', mismatch.map(([k, v]) => `${k}=${v}`).join('，') + `，期望 ${expected}`);
    } else if (Object.keys(sources).length > 1) {
      r.ok('产物版本一致性', `${Object.entries(sources).map(([k, v]) => `${k}=${v}`).join('，')}`);
    }
    // 仓库 package.json
    if (repoDesktop && typeof repoDesktop.version === 'string') {
      if (repoDesktop.version !== expected) {
        if (expectGiven) {
          r.fail('desktop/package.json 版本', `当前为 ${repoDesktop.version}，与期望发布版本 ${expected} 不一致`);
        } else {
          r.warn(
            'desktop/package.json 版本',
            `当前为 ${repoDesktop.version}，被校验目录为 ${expected}（校验历史 release 时通常正常；发布/CI 请加 --expect-version）`,
          );
        }
      } else {
        r.ok('desktop/package.json 版本', `${repoDesktop.version} 与产物一致`);
      }
    } else {
      r.warn('desktop/package.json 版本', '未找到仓库 desktop/package.json，跳过比对');
    }
    if (repoFrontend && typeof repoFrontend.version === 'string') {
      if (repoFrontend.version !== expected) {
        r.warn(
          'frontend/package.json 版本',
          `当前为 ${repoFrontend.version}，与发布版本 ${expected} 不一致（release.mjs 会同步 frontend/desktop 版本；历史 release 可忽略）`,
        );
      } else {
        r.ok('frontend/package.json 版本', `${repoFrontend.version} 与产物一致`);
      }
    }
  }

  const ctx = {
    r,
    dir,
    expected,
    ymls,
    opts: options,
    legacy: Boolean(options.legacy),
    publish: platform === 'publish',
    hasReleaseJson: Boolean(relJson),
    platform,
  };

  if (expected) {
    if (platform === 'win') {
      await verifyWin(ctx);
      await verifyJarStandaloneIfNoUnpacked(ctx);
    } else if (platform === 'mac') {
      await verifyMac(ctx);
    } else if (platform === 'linux') {
      await verifyLinux(ctx);
    } else if (platform === 'publish') {
      await verifyWin(ctx);
      await verifyMac(ctx);
      await verifyLinux(ctx);
    } else {
      r.fail('--platform', `未知平台 ${platform}（可选 auto|win|mac|linux|publish）`);
    }
    await verifyChecksums(ctx);
    await verifyReleaseJson(ctx);
  }

  return {
    ok: r.failures.length === 0,
    dir,
    platform,
    version: expected,
    checks: r.checks,
    failures: r.failures,
    warnings: r.warnings,
  };
}

/**
 * 当 win 目录没有 win-unpacked（例如 publish 合并目录）时，release.json.nested 里的
 * jar/asar 校验会因文件不存在而失败，这里只做说明性检查；jar web 校验在 win-unpacked 存在时才做。
 */
async function verifyJarStandaloneIfNoUnpacked(ctx) {
  const { r, dir, expected, publish } = ctx;
  // 发布目录不要求 win-unpacked；如果需要校验 jar 内 web 资源，请对 Windows 构建目录运行 verify
  if (!publish) return;
  const files = listFiles(dir);
  if (files.includes(`mewcode-${expected}-win-unpacked.zip`) || files.some((f) => /-win[^/]*\.zip$/i.test(f))) {
    r.info('jar web 资源', 'publish 目录仅含 zip；jar 内 web 资源已在 win 构建机的 verify（--platform=win）中校验');
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`用法: node scripts/verify-release.mjs <dir|version> [options]

  <dir|version>        发布目录路径（如 desktop/release74），或版本号（如 0.3.1 / v0.3.1，
                       自动在 desktop/release* 中查找对应目录）
  --platform=<p>       auto（默认）| win | mac | linux | publish
  --expect-version=<v> 期望版本；提供时严格校验 desktop/package.json 与产物版本一致
  --check-frontend     额外比对 jar 内 web 资源与当前 frontend/dist 构建
  --legacy             按历史 release 目录布局校验（release74 这类目录也会自动兼容）
  --json               只输出 JSON
  --help               显示帮助

退出码：0 通过（可有告警）；1 校验失败；2 参数/目录错误`);
}

function parseArgs(argv) {
  const args = {
    target: null,
    platform: 'auto',
    expectVersion: null,
    checkFrontend: false,
    legacy: false,
    json: false,
    help: false,
  };
  for (const raw of argv) {
    if (raw === '--help' || raw === '-h') args.help = true;
    else if (raw === '--json') args.json = true;
    else if (raw === '--check-frontend') args.checkFrontend = true;
    else if (raw === '--legacy') args.legacy = true;
    else if (raw === '--dry-run') {
      // 兼容从 release.mjs 透传的未知参数？不接受，明确报错
      args.unknown = raw;
    } else if (raw.startsWith('--platform=')) args.platform = raw.slice('--platform='.length);
    else if (raw.startsWith('--expect-version=')) args.expectVersion = raw.slice('--expect-version='.length);
    else if (raw.startsWith('--')) args.unknown = raw;
    else if (!args.target) args.target = raw;
    else args.unknown = raw;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return 0;
  }
  if (args.unknown) {
    console.error(`未知参数：${args.unknown}\n`);
    printUsage();
    return 2;
  }
  if (!args.target) {
    console.error('缺少参数 <dir|version>\n');
    printUsage();
    return 2;
  }
  if (!['auto', 'win', 'mac', 'linux', 'publish'].includes(args.platform)) {
    console.error(`--platform 取值非法：${args.platform}（可选 auto|win|mac|linux|publish）`);
    return 2;
  }

  let dir = null;
  if (existsSync(args.target) && statSync(args.target).isDirectory()) {
    dir = path.resolve(args.target);
  } else {
    dir = resolveReleaseDirByVersion(args.target);
    if (!dir) {
      console.error(`找不到发布目录：${args.target}`);
      console.error('若传入的是版本号，请确认 desktop/releaseNN 中存在对应 version 的产物（release.json / latest*.yml / *-setup.exe）。');
      return 2;
    }
    if (!args.json) console.log(`[INFO] 版本 ${args.target} 对应发布目录：${dir}`);
  }

  let result;
  try {
    result = await verifyRelease({
      dir,
      platform: args.platform,
      expectVersion: args.expectVersion,
      checkFrontend: args.checkFrontend,
      legacy: args.legacy,
      quiet: args.json,
    });
  } catch (e) {
    console.error(`校验出错：${e.message}`);
    return 2;
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('');
    for (const c of result.checks) {
      const detail = c.detail ? ` — ${c.detail}` : '';
      console.log(`[${c.level}] ${c.label}${detail}`);
    }
    console.log('');
    const failCount = result.failures.length;
    const warnCount = result.warnings.length;
    const okCount = result.checks.filter((c) => c.level === 'OK').length;
    if (result.ok) {
      console.log(`结果：通过（${okCount} 项通过，${warnCount} 个告警）`);
    } else {
      console.log(`结果：失败（${failCount} 项失败，${okCount} 项通过，${warnCount} 个告警）`);
      console.log('校验失败项：');
      for (const f of result.failures) console.log(`  - ${f.label}${f.detail ? `：${f.detail}` : ''}`);
    }
  }
  return result.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`校验出错：${err && err.stack ? err.stack : err}`);
      process.exitCode = 2;
    },
  );
}
