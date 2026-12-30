#!/usr/bin/env node
/**
 * 生成 CycloneDX 1.4 JSON 软件物料清单（SBOM）。
 *
 * 数据来源：
 *   1. frontend/package-lock.json  （npm，lockfileVersion 3 的 packages 表）
 *   2. desktop/package-lock.json   （npm）
 *   3. ./gradlew dependencies --configuration runtimeClasspath --console=plain
 *      （Maven 坐标，取已解析版本 `x -> y` 的 y；忽略 `(c)` 约束项）
 *
 * 输出：build/sbom/sbom.cdx.json（可用 --out 覆盖）。
 * 用法：
 *   node scripts/sbom.mjs
 *   node scripts/sbom.mjs --out build/sbom/sbom.cdx.json --quiet
 *   node scripts/sbom.mjs --gradle-tree .cache/deps-tree.txt   # 离线/调试：复用已抓取的依赖树
 *
 * 局限（有意为之，见 docs/testing.md「SBOM」）：
 *   - 清单是扁平的组件库存，不含依赖图边（dependencies 字段省略）；
 *   - 不解析许可证、哈希与 CPE：npm 侧 license 字段可留空，Maven 侧不解析 POM；
 *   - npm 侧来自 lockfile，包含间接依赖（含跨平台可选依赖与开发依赖：dev 依赖标 scope=excluded）；
 *   - Maven 侧仅覆盖主 source set 的 runtimeClasspath，不含 test/build 配置与 Gradle 插件；
 *   - 不查询在线漏洞库，仅生成物料清单。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const DEFAULT_OUT = 'build/sbom/sbom.cdx.json';
const TOOL_NAME = 'mewcode-sbom';
const TOOL_VERSION = '1.0.0';

const HELP = `mewcode SBOM 生成器（CycloneDX 1.4 JSON）

用法:
  node scripts/sbom.mjs [选项]

选项:
  --out <path>         输出路径（相对仓库根或绝对路径；默认 ${DEFAULT_OUT}）
  --gradle-tree <file> 不调用 Gradle，改为从文件读取 dependencies 输出（离线/调试）
  --no-gradle          跳过 Maven 组件（只输出 npm 组件；不推荐用于发布）
  --quiet, -q          只输出最终摘要
  -h, --help           显示本帮助

退出码: 0 成功；1 生成/校验失败；2 参数错误。
`;

function parseArgs(argv) {
  const opts = { out: DEFAULT_OUT, gradleTree: null, gradle: true, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--out':
        opts.out = next();
        break;
      case '--gradle-tree':
        opts.gradleTree = next();
        break;
      case '--no-gradle':
        opts.gradle = false;
        break;
      case '--quiet':
      case '-q':
        opts.quiet = true;
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        throw new Error(`未知选项: ${arg}`);
    }
  }
  return opts;
}

// ── purl 构造 ─────────────────────────────────────────────────────────────
function npmPurl(name, version) {
  // npm 作用域包 @scope/name → pkg:npm/%40scope/name@version（purl 规范要求编码 @）。
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    const scope = name.slice(0, slash);
    const pkg = name.slice(slash + 1);
    return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(pkg)}@${encodeURIComponent(version)}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
}

function mavenPurl(group, artifact, version) {
  return `pkg:maven/${group}/${artifact}@${encodeURIComponent(version)}`;
}

// ── npm lockfile 解析 ─────────────────────────────────────────────────────
/**
 * 解析 lockfileVersion 3 的 packages 表。
 * 返回原始条目 [{name, version, dev, optional, direct, origin}]（未去重）。
 */
export function parseNpmLock(lockPath, origin, readFile = readFileSync) {
  if (!existsSync(lockPath)) throw new Error(`找不到 ${path.relative(ROOT, lockPath)}`);
  let lock;
  try {
    lock = JSON.parse(readFile(lockPath, 'utf8'));
  } catch (error) {
    throw new Error(`${path.relative(ROOT, lockPath)} 不是合法 JSON: ${error.message}`);
  }
  const packages = lock.packages;
  if (!packages || typeof packages !== 'object') {
    throw new Error(
      `${path.relative(ROOT, lockPath)} 缺少 packages 表（需要 lockfileVersion 2/3；当前 ${lock.lockfileVersion ?? '未知'}）`,
    );
  }
  const entries = [];
  for (const [key, meta] of Object.entries(packages)) {
    if (!key) continue; // 根包 ""，由 metadata.component 表示
    if (!meta || typeof meta !== 'object') continue;
    if (meta.link || !meta.version) continue; // workspace link / 无版本条目不进入库存
    const marker = 'node_modules/';
    const idx = key.lastIndexOf(marker);
    if (idx < 0) continue;
    const name = meta.name || key.slice(idx + marker.length);
    if (!name) continue;
    // 直接依赖：路径里只出现一次 node_modules/（如 node_modules/react、node_modules/@scope/pkg）
    const direct = key.indexOf(marker) === idx;
    entries.push({
      name,
      version: String(meta.version),
      dev: Boolean(meta.dev),
      optional: Boolean(meta.optional),
      direct,
      origin,
    });
  }
  return entries;
}

// ── Gradle dependencies 文本解析 ──────────────────────────────────────────
/**
 * 解析 `gradlew dependencies --configuration runtimeClasspath --console=plain` 输出。
 * 依赖行形如：
 *   +--- org.jline:jline:3.28.0
 *   |    \--- org.jetbrains.kotlin:kotlin-stdlib:2.0.0 -> 2.4.20 (*)
 *   |         +--- com.fasterxml.jackson.core:jackson-annotations:2.21 (c)
 * 返回去重后的 [{group, artifact, version, purl}]。
 * 说明：`(c)` 是“依赖约束”而非真实依赖，跳过；`->` 取实际解析到的版本。
 */
export function parseGradleDependencies(text) {
  const byKey = new Map();
  const lineRe =
    /^[| +\\-]*([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):([^\s()]+)(?:\s+->\s+([^\s()]+))?(?:\s+\(([^)]*)\))?\s*$/;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const m = lineRe.exec(line);
    if (!m) continue;
    const [, group, artifact, declared, resolved, annotation] = m;
    if (annotation && annotation.includes('c')) continue; // (c) 约束项，不是依赖
    const version = resolved || declared;
    if (!version || version === 'unspecified') continue;
    const key = `${group}:${artifact}:${version}`;
    if (byKey.has(key)) continue;
    byKey.set(key, {
      group,
      artifact,
      version,
      purl: mavenPurl(group, artifact, version),
    });
  }
  return [...byKey.values()].sort((a, b) => a.purl.localeCompare(b.purl));
}

function gradleCommand() {
  return IS_WIN ? { cmd: 'gradlew.bat', args: [] } : { cmd: 'bash', args: ['./gradlew'] };
}

function fetchGradleTree() {
  const { cmd, args } = gradleCommand();
  const fullArgs = [...args, 'dependencies', '--configuration', 'runtimeClasspath', '--console=plain'];
  const result = IS_WIN
    ? spawnSync([cmd, ...fullArgs].join(' '), {
        cwd: ROOT,
        encoding: 'utf8',
        shell: true,
        maxBuffer: 64 * 1024 * 1024,
      })
    : spawnSync(cmd, fullArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
  if (result.error) throw new Error(`无法执行 Gradle: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim().split(/\r?\n/).slice(-20).join('\n');
    const stdout = (result.stdout || '').trim().split(/\r?\n/).slice(-20).join('\n');
    throw new Error(
      `Gradle 依赖导出失败（exit ${result.status}）。可先执行 ./gradlew dependencies --configuration runtimeClasspath，或使用 --gradle-tree <file>。\n${stderr || stdout}`,
    );
  }
  return result.stdout || '';
}

// ── 组件合并与 SBOM 构造 ──────────────────────────────────────────────────
function rootVersion() {
  try {
    const r = spawnSync('git', ['describe', '--tags', '--always', '--dirty'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const v = (r.stdout || '').trim();
    if (r.status === 0 && v) return v.replace(/^v/, '');
  } catch {
    /* ignore */
  }
  return '0.0.0-dev';
}

function npmScope(entries) {
  const hasProd = entries.some((e) => !e.dev && !e.optional);
  const hasOptional = entries.some((e) => e.optional);
  const hasDev = entries.some((e) => e.dev);
  let scope = 'excluded';
  if (hasProd) scope = 'required';
  else if (hasOptional) scope = 'optional';
  let dev = 'false';
  if (hasDev && hasProd) dev = 'mixed';
  else if (hasDev) dev = 'true';
  return { scope, dev };
}

function buildComponents(npmEntries, mavenComponents) {
  // 1) npm：按 purl 去重合并（同版本可能同时被 frontend/desktop、直接/间接引用）。
  const byPurl = new Map();
  for (const e of npmEntries) {
    const purl = npmPurl(e.name, e.version);
    let acc = byPurl.get(purl);
    if (!acc) {
      acc = { name: e.name, version: e.version, purl, entries: [] };
      byPurl.set(purl, acc);
    }
    acc.entries.push(e);
  }
  const components = [];
  for (const acc of byPurl.values()) {
    const { scope, dev } = npmScope(acc.entries);
    const origins = [...new Set(acc.entries.map((e) => e.origin))].sort();
    const direct = acc.entries.some((e) => e.direct);
    components.push({
      type: 'library',
      'bom-ref': acc.purl,
      name: acc.name,
      version: acc.version,
      purl: acc.purl,
      scope,
      properties: [
        { name: 'mewcode:ecosystem', value: 'npm' },
        { name: 'mewcode:origin', value: origins.join(',') },
        { name: 'mewcode:direct', value: direct ? 'true' : 'false' },
        { name: 'mewcode:dev', value: dev },
      ],
    });
  }
  // 2) Maven：Gradle 已解析并去重，直接映射。
  for (const m of mavenComponents) {
    components.push({
      type: 'library',
      'bom-ref': m.purl,
      name: m.artifact,
      version: m.version,
      purl: m.purl,
      scope: 'required',
      properties: [
        { name: 'mewcode:ecosystem', value: 'maven' },
        { name: 'mewcode:origin', value: 'backend' },
        { name: 'mewcode:group', value: m.group },
      ],
    });
  }
  // 3) 稳定排序（按 purl），便于 diff 与复现。
  components.sort((a, b) => a.purl.localeCompare(b.purl));
  return components;
}

function deterministicSerial(components, version, timestamp) {
  // 由组件列表、版本与时间戳派生 uuid，同一输入重复生成得到同一 serialNumber。
  const digest = createHash('sha256')
    .update(components.map((c) => c.purl).join('\n'))
    .update('\n')
    .update(version)
    .update('\n')
    .update(timestamp)
    .digest('hex');
  const hex = digest.slice(0, 32);
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function buildSbom({ npmEntries, mavenComponents, version, timestamp }) {
  const components = buildComponents(npmEntries, mavenComponents);
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.4',
    serialNumber: deterministicSerial(components, version, timestamp),
    version: 1,
    metadata: {
      timestamp,
      tools: [{ vendor: 'mewcode', name: TOOL_NAME, version: TOOL_VERSION }],
      component: {
        type: 'application',
        'bom-ref': 'mewcode-root',
        name: 'mewcode',
        version,
        description: 'mewcode：Java 后端 + React/Vite 前端 + Electron 桌面壳',
      },
      properties: [
        { name: 'mewcode:sbom:format', value: 'CycloneDX 1.4 JSON' },
        { name: 'mewcode:sbom:generator', value: `scripts/sbom.mjs@${TOOL_VERSION}` },
        { name: 'mewcode:sbom:note', value: 'flat inventory; dependency graph and licenses intentionally omitted' },
      ],
    },
    components,
  };
}

function summarize(components) {
  const counts = new Map();
  for (const c of components) {
    const eco = c.properties.find((p) => p.name === 'mewcode:ecosystem')?.value ?? 'unknown';
    counts.set(eco, (counts.get(eco) ?? 0) + 1);
  }
  const scope = { required: 0, optional: 0, excluded: 0 };
  for (const c of components) if (c.scope in scope) scope[c.scope] += 1;
  return { counts, scope };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误: ${error.message}\n`);
    console.error(HELP);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }

  const npmEntries = [
    ...parseNpmLock(path.join(ROOT, 'frontend', 'package-lock.json'), 'frontend'),
    ...parseNpmLock(path.join(ROOT, 'desktop', 'package-lock.json'), 'desktop'),
  ];
  let mavenComponents = [];
  if (opts.gradleTree) {
    const treePath = path.resolve(ROOT, opts.gradleTree);
    if (!existsSync(treePath)) {
      console.error(`找不到依赖树文件: ${treePath}`);
      process.exit(1);
    }
    mavenComponents = parseGradleDependencies(readFileSync(treePath, 'utf8'));
  } else if (opts.gradle) {
    mavenComponents = parseGradleDependencies(fetchGradleTree());
  }

  const version = rootVersion();
  const timestamp = process.env.SOURCE_DATE_EPOCH
    ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString()
    : new Date().toISOString();
  const sbom = buildSbom({ npmEntries, mavenComponents, version, timestamp });

  // 自校验：必须是合法 JSON、CycloneDX 1.4、组件非空且每项含 name/version/purl/type。
  if (sbom.components.length === 0) throw new Error('生成的 SBOM 组件数为 0，数据源解析失败');
  for (const c of sbom.components) {
    if (!c.name || !c.version || !c.purl || !c.type) {
      throw new Error(`组件字段不完整: ${JSON.stringify(c)}`);
    }
  }
  if (sbom.bomFormat !== 'CycloneDX' || sbom.specVersion !== '1.4') {
    throw new Error('SBOM 头信息不是 CycloneDX 1.4');
  }

  const outPath = path.resolve(ROOT, opts.out);
  mkdirSync(path.dirname(outPath), { recursive: true });
  const json = `${JSON.stringify(sbom, null, 2)}\n`;
  writeFileSync(outPath, json, 'utf8');

  // 落盘后再解析一次，确认输出文件有效。
  const parsed = JSON.parse(readFileSync(outPath, 'utf8'));
  if (!Array.isArray(parsed.components) || parsed.components.length === 0) {
    throw new Error('落盘后的 SBOM 校验失败（components 为空）');
  }

  const { counts, scope } = summarize(sbom.components);
  const relOut = path.relative(ROOT, outPath) || outPath;
  const lines = [
    `SBOM 已生成: ${relOut}`,
    `  CycloneDX ${sbom.specVersion} · 应用 mewcode ${version} · serial ${sbom.serialNumber}`,
    `  组件总数: ${sbom.components.length}（${[...counts.entries()].map(([k, v]) => `${k} ${v}`).join('，')}）`,
    `  scope: required ${scope.required} / optional ${scope.optional} / excluded ${scope.excluded}`,
    `  大小: ${(Buffer.byteLength(json) / 1024).toFixed(1)} KB`,
  ];
  if (!opts.quiet) {
    lines.push(
      '  局限: 扁平库存（无依赖图边）、不含许可证与哈希、Maven 仅 runtimeClasspath、npm 含间接/可选/开发依赖。',
    );
    lines.push('  下一步: 可用 cyclonedx-cli / Dependency-Track 校验或导入；详见 docs/testing.md。');
  }
  console.log(lines.join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`SBOM 生成失败: ${error.message}`);
    process.exit(1);
  }
}
