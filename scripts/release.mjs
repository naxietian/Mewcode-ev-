#!/usr/bin/env node
/**
 * mewcode 一键发行脚本（本地）。
 *
 * 用法：
 *   node scripts/release.mjs <version> [options]
 *
 *   <version>            目标版本号（semver，如 0.4.0 或 0.4.0-rc.1；tag 为 v<version>）
 *   --dry-run            只做静态校验并打印执行计划，不修改任何文件、不跑测试/构建/打包
 *   --skip-tests         跳过测试门禁（gradlew test、前端 npm test + tsc、桌面 npm test + typecheck）
 *   --skip-build         跳过前端构建 / gradlew shadowJar / 桌面打包，复用 --out 目录已有产物，
 *                        仅重新执行 win zip / SHA256SUMS / release.json / 产物校验
 *   --out=<dir>          输出目录。默认自动选择 desktop/releaseNN（NN 为现有最大编号 + 1）；
 *                        不带路径分隔符的名字（如 release75）解析到 desktop/ 下，其余相对路径
 *                        相对仓库根目录，绝对路径原样使用
 *   --allow-dirty        仅用于 --dry-run：允许工作区有未提交改动（真实发布始终要求 git 干净）
 *   --check-frontend     额外校验 jar 内 web 资源与 frontend/dist 一致（--skip-build 复用产物时，
 *                        若前端已构建可显式指定；正常构建流程会自动校验）
 *   --ci                 CI 模式：允许 tag 已存在（由 tag 触发）与工作区有未提交改动（构建产物）；
 *                        仅用于 GitHub Actions，本地发布不要使用
 *   --help               显示帮助
 *
 * 执行顺序：
 *   1. 静态校验（semver、发布说明、git 干净、tag 不存在、版本升级方向、输出目录、工具链）
 *   2. 更新 frontend/desktop 的 package.json 与 package-lock.json 的 version 字段（仅 version）
 *   3. 测试门禁
 *   4. 前端构建 → gradlew shadowJar → 桌面打包（npm run dist -- -c.directories.output=<out>）
 *   5. Windows 免安装 zip（mewcode-<version>-win-unpacked.zip，根目录 mewcode-<version>-win-unpacked/）
 *   6. SHA256SUMS.txt（对所有根发布产物排序后逐项 SHA256）
 *   7. release.json 元数据
 *   8. 调用 scripts/verify-release.mjs 严格校验产物
 *
 * 说明：
 * - ELECTRON_BUILDER_CACHE / TEMP / TMP（以及 ELECTRON_CACHE）统一指向仓库 .cache/ 下目录；
 *   CSC_IDENTITY_AUTO_DISCOVERY=false；如设置了 WIN_CSC_LINK / CSC_KEY_PASSWORD 则沿用（本地签名）。
 * - 脚本不 commit、不打 tag：成功后按摘要里的命令提交、打 tag、推送即可触发 CI 自动发布。
 * - 纯 Node 实现（无新增依赖），Windows Git Bash / Linux / macOS 通用；zip 优先使用
 *   desktop/node_modules/7zip-bin 自带的 7za。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const desktopDir = path.join(repoRoot, 'desktop');
const frontendDir = path.join(repoRoot, 'frontend');
const cacheDir = path.join(repoRoot, '.cache');
const verifyScript = path.join(scriptDir, 'verify-release.mjs');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const MB = 1024 * 1024;
const IS_WIN = process.platform === 'win32';
const PLATFORM_KEY =
  process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';

const ARTIFACT_RES = [
  /\.exe$/i,
  /\.zip$/i,
  /\.dmg$/i,
  /\.AppImage$/i,
  /\.deb$/i,
  /\.blockmap$/i,
  /^latest(?:-[a-z]+)?\.yml$/i,
];

class ReleaseError extends Error {}

// ---------------------------------------------------------------------------
// 参数与输出
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`用法: node scripts/release.mjs <version> [options]

  <version>          目标版本号（semver，如 0.4.0 / 0.4.0-rc.1；tag 为 v<version>）
  --dry-run          只做静态校验并打印计划，不写文件、不跑测试/构建/打包
  --skip-tests       跳过测试门禁（gradlew test、前端 npm test + tsc、桌面 npm test + typecheck）
  --skip-build       跳过前端构建 / shadowJar / 桌面打包，复用 --out 已有产物，仅做 zip/校验和/元数据/校验
  --out=<dir>        输出目录（默认自动选择 desktop/releaseNN；如 release75 解析到 desktop/ 下）
  --allow-dirty      仅 dry-run：允许工作区有未提交改动（真实发布始终要求 git 干净）
  --check-frontend   额外校验 jar 内 web 资源与 frontend/dist 一致（--skip-build 复用产物时可显式指定）
  --ci               CI 模式：允许 tag 已存在（tag 触发）与工作区有未提交改动（构建产物），仅 GitHub Actions 使用
  --help             显示帮助

示例:
  node scripts/release.mjs 0.4.0 --dry-run
  node scripts/release.mjs 0.4.0
  node scripts/release.mjs 0.4.0 --dry-run --allow-dirty
  node scripts/release.mjs 0.4.0 --skip-build --out=desktop/release75
  node scripts/release.mjs 0.4.0 --skip-build --skip-tests --ci --check-frontend --out=desktop/release`);
}

function parseArgs(argv) {
  const opts = {
    version: null,
    dryRun: false,
    skipTests: false,
    skipBuild: false,
    out: null,
    allowDirty: false,
    checkFrontend: false,
    ci: false,
    help: false,
    unknown: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--dry-run') opts.dryRun = true;
    else if (raw === '--skip-tests') opts.skipTests = true;
    else if (raw === '--skip-build') opts.skipBuild = true;
    else if (raw === '--allow-dirty') opts.allowDirty = true;
    else if (raw === '--check-frontend') opts.checkFrontend = true;
    else if (raw === '--ci') opts.ci = true;
    else if (raw.startsWith('--out=')) opts.out = raw.slice('--out='.length);
    else if (raw === '--out') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) opts.unknown.push('--out（缺少目录参数）');
      else {
        opts.out = next;
        i += 1;
      }
    } else if (raw.startsWith('--')) opts.unknown.push(raw);
    else if (!opts.version) opts.version = raw;
    else opts.unknown.push(raw);
  }
  return opts;
}

function log(msg = '') {
  console.log(msg);
}

let stepNo = 0;
const stepLog = [];
function beginStep(title) {
  stepNo += 1;
  stepLog.push(title);
  log(`\n== [${stepNo}] ${title} ==`);
}

function formatArg(a) {
  const s = String(a);
  return /[\s"']/.test(s) ? JSON.stringify(s) : s;
}

function formatCommand(cmd, args) {
  return [cmd, ...args].map(formatArg).join(' ');
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function parseSemver(version) {
  const m = String(version).match(SEMVER_RE);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : [],
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new ReleaseError(`无法比较版本号：${a} / ${b}`);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const max = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < max; i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function fmtBytes(n) {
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

function runCapture(cmd, args, { cwd = repoRoot, env = process.env } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  return {
    status: r.status === null ? -1 : r.status,
    stdout: String(r.stdout || '').trim(),
    stderr: String(r.stderr || '').trim(),
    error: r.error || null,
  };
}

function git(args) {
  return runCapture('git', args, { cwd: repoRoot });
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

function listReleaseArtifacts(dir) {
  return listFiles(dir).filter(
    (f) => !/^builder-/i.test(f) && ARTIFACT_RES.some((re) => re.test(f)),
  );
}

// ---------------------------------------------------------------------------
// 版本字段更新（只改 version，避免重排 lock；改后做 JSON 深比较校验）
// ---------------------------------------------------------------------------

function assertVersionPatch(oldJson, newText, target, isLock, rel) {
  let newJson;
  try {
    newJson = JSON.parse(newText);
  } catch (e) {
    throw new Error(`更新后 JSON 非法：${e.message}`);
  }
  const clone = JSON.parse(JSON.stringify(oldJson));
  clone.version = target;
  if (isLock) clone.packages[''].version = target;
  if (JSON.stringify(clone) !== JSON.stringify(newJson)) {
    throw new Error('只修改 version 字段的自检未通过（可能匹配到错误位置），已中止以免破坏文件');
  }
  if (newJson.version !== target) throw new Error('顶层 version 字段未更新');
  if (isLock && newJson.packages[''].version !== target) {
    throw new Error('packages[""].version 字段未更新');
  }
}

function patchLockText(rel, text, json, target) {
  if (!json.packages || !json.packages[''] || typeof json.packages[''].version !== 'string') {
    throw new Error('lock 缺少 packages[""].version');
  }
  const topOld = json.version;
  const rootOld = json.packages[''].version;
  if (topOld === target && rootOld === target) {
    return { text, changed: false, old: target };
  }
  let out = text;
  if (topOld !== target) {
    const re = /^(\s{2}"version"\s*:\s*")([^"]*)(")/m;
    if (!re.test(out)) throw new Error('找不到顶层 version 字段');
    out = out.replace(re, (m, p1, _old, p3) => `${p1}${target}${p3}`);
  }
  if (rootOld !== target) {
    const reRoot = /("packages"\s*:\s*\{\s*""\s*:\s*\{[\s\S]{0,800}?"version"\s*:\s*")([^"]*)(")/;
    if (!reRoot.test(out)) throw new Error('找不到 packages[""].version 字段');
    out = out.replace(reRoot, (m, p1, _old, p3) => `${p1}${target}${p3}`);
  }
  assertVersionPatch(json, out, target, true, rel);
  return {
    text: out,
    changed: out !== text,
    old: topOld === rootOld ? String(topOld) : `${topOld} / packages[""] ${rootOld}`,
  };
}

/**
 * 计算四个版本文件的更新方案（不写盘）。返回 { files, desktopVersion, frontendVersion, errors }。
 */
function planVersionBump(target) {
  const specs = [
    { rel: 'frontend/package.json', kind: 'package' },
    { rel: 'frontend/package-lock.json', kind: 'lock' },
    { rel: 'desktop/package.json', kind: 'package' },
    { rel: 'desktop/package-lock.json', kind: 'lock' },
  ];
  const result = { files: [], desktopVersion: null, frontendVersion: null, errors: [] };
  const loaded = new Map();
  for (const spec of specs) {
    const abs = path.join(repoRoot, spec.rel);
    if (!existsSync(abs)) {
      result.errors.push(`缺少文件 ${spec.rel}`);
      continue;
    }
    try {
      const text = readFileSync(abs, 'utf8');
      const json = JSON.parse(text);
      loaded.set(spec.rel, { abs, text, json });
    } catch (e) {
      result.errors.push(`${spec.rel} 不是合法 JSON：${e.message}`);
    }
  }
  if (result.errors.length > 0) return result;

  const dPkg = loaded.get('desktop/package.json').json;
  const fPkg = loaded.get('frontend/package.json').json;
  result.desktopVersion = dPkg.version;
  result.frontendVersion = fPkg.version;
  if (typeof dPkg.version !== 'string' || !SEMVER_RE.test(dPkg.version)) {
    result.errors.push(`desktop/package.json 当前 version 非法：${dPkg.version}`);
    return result;
  }
  if (typeof fPkg.version !== 'string' || !SEMVER_RE.test(fPkg.version)) {
    result.errors.push(`frontend/package.json 当前 version 非法：${fPkg.version}`);
    return result;
  }
  if (compareSemver(target, dPkg.version) < 0) {
    result.errors.push(
      `目标版本 ${target} 低于当前 desktop/package.json 版本 ${dPkg.version}；不允许降级发布（回滚请发新补丁版本）`,
    );
    return result;
  }
  for (const spec of specs) {
    const { abs, text, json } = loaded.get(spec.rel);
    try {
      let patched;
      if (spec.kind === 'package') {
        if (json.version === target) {
          patched = { text, changed: false, old: String(json.version) };
        } else {
          const re = /^(\s{2}"version"\s*:\s*")([^"]*)(")/m;
          if (!re.test(text)) throw new Error('找不到顶层 version 字段');
          const updated = text.replace(re, (m, p1, _old, p3) => `${p1}${target}${p3}`);
          assertVersionPatch(json, updated, target, false, spec.rel);
          patched = { text: updated, changed: true, old: String(json.version) };
        }
      } else {
        patched = patchLockText(spec.rel, text, json, target);
      }
      result.files.push({ rel: spec.rel, abs, target, ...patched });
    } catch (e) {
      result.errors.push(`更新 ${spec.rel} 失败：${e.message}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 输出目录 / 环境 / 工具链
// ---------------------------------------------------------------------------

function resolveOutDir(opts) {
  if (opts.out) {
    const raw = opts.out;
    if (path.isAbsolute(raw)) return path.resolve(raw);
    if (!raw.includes('/') && !raw.includes('\\')) return path.resolve(desktopDir, raw);
    return path.resolve(repoRoot, raw);
  }
  const nums = listDirs(desktopDir)
    .map((name) => name.match(/^release(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  let n = nums.length > 0 ? Math.max(...nums) + 1 : 1;
  while (existsSync(path.join(desktopDir, `release${n}`))) n += 1;
  return path.join(desktopDir, `release${n}`);
}

function getJavaMajor(jdkHome) {
  const release = path.join(jdkHome, 'release');
  if (!existsSync(release)) return 0;
  const m = readFileSync(release, 'utf8').match(/JAVA_VERSION="(\d+)/);
  return m ? Number(m[1]) : 0;
}

/**
 * 找到可用的 JDK 21（JAVA_HOME 可能是 17；与 desktop/scripts/build-jre.mjs 的探测逻辑保持一致）。
 * 顺序：JAVA_HOME → JAVA_HOME_21_* → JAVA_HOME 同级 jdk-21* 目录 → 常见 JDK 安装目录。
 */
function findJdk21() {
  const candidates = [];
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };
  if (process.env.JAVA_HOME) push(process.env.JAVA_HOME);
  for (const key of ['JAVA_HOME_21_X64', 'JAVA_HOME_21_ARM64', 'JAVA_HOME_21_AARCH64']) {
    if (process.env[key]) push(process.env[key]);
  }
  const scans = [];
  if (process.env.JAVA_HOME) scans.push(path.dirname(process.env.JAVA_HOME));
  scans.push('/usr/lib/jvm', '/Library/Java/JavaVirtualMachines');
  if (IS_WIN) {
    scans.push('C:\\Program Files\\Java', 'C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Microsoft');
  }
  for (const base of scans) {
    try {
      for (const d of readdirSync(base, { withFileTypes: true })) {
        if (d.isDirectory() && /jdk-?21/i.test(d.name)) push(path.join(base, d.name));
      }
    } catch {
      // ignore
    }
  }
  for (const home of candidates) {
    const major = getJavaMajor(home);
    if (major < 21) continue;
    const jlink = path.join(home, 'bin', IS_WIN ? 'jlink.exe' : 'jlink');
    if (existsSync(jlink)) return { home, major, jlink };
  }
  return null;
}

function prepareEnv(jdk) {
  const env = { ...process.env };
  env.ELECTRON_BUILDER_CACHE = path.join(cacheDir, 'electron-builder');
  env.ELECTRON_CACHE = path.join(cacheDir, 'electron');
  env.TEMP = path.join(cacheDir, 'tmp');
  env.TMP = env.TEMP;
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  if (jdk) env.JAVA_HOME = jdk.home;
  return env;
}

function ensureEnvDirs() {
  for (const dir of [
    path.join(cacheDir, 'electron-builder'),
    path.join(cacheDir, 'electron'),
    path.join(cacheDir, 'tmp'),
    path.join(desktopDir, '.cache'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
}

function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c) && /npm-cli\.js$/i.test(c)) return c;
  }
  return null;
}

function resolveZipTool() {
  const plat = IS_WIN ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
  const archMap = { x64: ['x64'], arm64: ['arm64', 'x64'], ia32: ['ia32', 'x64'], arm: ['arm', 'arm64', 'x64'] };
  const archs = archMap[process.arch] || ['x64'];
  const exe = IS_WIN ? '7za.exe' : '7za';
  for (const arch of archs) {
    const p = path.join(desktopDir, 'node_modules', '7zip-bin', plat, arch, exe);
    if (existsSync(p)) {
      return {
        display: `7za (7zip-bin/${plat}/${arch})`,
        cmd: p,
        args: (zipPath, folder) => ['a', '-tzip', '-mx=1', '-bd', '-y', zipPath, folder],
      };
    }
  }
  if (!IS_WIN) {
    const r = spawnSync('zip', ['-v'], { stdio: 'ignore' });
    if (!r.error) {
      return {
        display: 'zip',
        cmd: 'zip',
        args: (zipPath, folder) => ['-r', '-1', '-q', zipPath, folder],
      };
    }
  }
  for (const name of IS_WIN ? ['7z.exe', '7za.exe'] : ['7z', '7za']) {
    const r = spawnSync(name, ['i'], { stdio: 'ignore' });
    if (!r.error && r.status === 0) {
      return {
        display: name,
        cmd: name,
        args: (zipPath, folder) => ['a', '-tzip', '-mx=1', '-bd', '-y', zipPath, folder],
      };
    }
  }
  if (IS_WIN) {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(tar)) {
      return {
        display: 'tar.exe (bsdtar)',
        cmd: tar,
        args: (zipPath, folder) => ['-a', '-c', '-f', zipPath, folder],
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 执行器
// ---------------------------------------------------------------------------

function runCommand(label, cmd, args, { cwd = repoRoot, env = process.env } = {}) {
  const where = cwd === repoRoot ? '' : `   (cwd: ${path.relative(repoRoot, cwd) || '.'})`;
  log(`\n$ ${formatCommand(cmd, args)}${where}`);
  const result = spawnSync(cmd, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw new ReleaseError(`${label} 启动失败：${result.error.message}`);
  if (result.status !== 0) throw new ReleaseError(`${label} 失败（exit ${result.status}）`);
  return result;
}

function runNpm(label, npmArgs, cwd, env) {
  const cli = resolveNpmCli();
  if (cli) return runCommand(label, process.execPath, [cli, ...npmArgs], { cwd, env });
  log(`\n$ npm ${npmArgs.map(formatArg).join(' ')}   (cwd: ${path.relative(repoRoot, cwd) || '.'})`);
  const result = spawnSync(IS_WIN ? 'npm.cmd' : 'npm', npmArgs, {
    cwd,
    env,
    stdio: 'inherit',
    shell: IS_WIN,
    windowsHide: true,
  });
  if (result.error) throw new ReleaseError(`${label} 启动失败：${result.error.message}`);
  if (result.status !== 0) throw new ReleaseError(`${label} 失败（exit ${result.status}）`);
  return result;
}

function runGradle(label, tasks, env) {
  const args = [...tasks, '--no-daemon', '--console=plain'];
  if (IS_WIN) {
    const gradlew = path.join(repoRoot, 'gradlew.bat');
    if (!existsSync(gradlew)) throw new ReleaseError(`找不到 ${gradlew}`);
    log(`\n$ gradlew.bat ${args.join(' ')}`);
    const result = spawnSync(`"${gradlew}" ${args.join(' ')}`, {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      shell: true,
      windowsHide: true,
    });
    if (result.error) throw new ReleaseError(`${label} 启动失败：${result.error.message}`);
    if (result.status !== 0) throw new ReleaseError(`${label} 失败（exit ${result.status}）`);
    return result;
  }
  const gradlew = path.join(repoRoot, 'gradlew');
  if (!existsSync(gradlew)) throw new ReleaseError(`找不到 ${gradlew}`);
  return runCommand(label, '/bin/sh', [gradlew, ...args], { cwd: repoRoot, env });
}

function ensureDeps(label, dir, env) {
  if (existsSync(path.join(dir, 'node_modules'))) return;
  log(`[deps] ${label} 缺少 node_modules，自动执行 npm ci ...`);
  runNpm(`${label} 依赖安装 (npm ci)`, ['ci'], dir, env);
}

function readNotes(version) {
  const rel = `docs/releases/v${version}.md`;
  const abs = path.join(repoRoot, rel);
  if (!existsSync(abs)) return { rel, abs, exists: false, size: 0, text: '' };
  const text = readFileSync(abs, 'utf8');
  return { rel, abs, exists: true, size: Buffer.byteLength(text, 'utf8'), text };
}

// ---------------------------------------------------------------------------
// 静态校验
// ---------------------------------------------------------------------------

function staticChecks(opts, version) {
  const checks = [];
  const add = (level, label, detail = '') => checks.push({ level, label, detail });
  const validVersion = SEMVER_RE.test(version);

  // 1) semver
  if (validVersion) add('OK', '版本号 semver', version);
  else add('FAIL', '版本号 semver', `"${version}" 不合法（应为 X.Y.Z 或 X.Y.Z-预发布）`);

  // 2) 发布说明
  if (validVersion) {
    const notes = readNotes(version);
    if (!notes.exists) {
      add('FAIL', '发布说明', `缺少 ${notes.rel}（请先撰写发布说明，CI 也会把它作为 Release 正文）`);
    } else if (notes.size < 20) {
      add('FAIL', '发布说明', `${notes.rel} 内容过短（${notes.size} B）`);
    } else {
      add('OK', '发布说明', `${notes.rel}（${fmtBytes(notes.size)}）`);
    }
  }

  // 3) git 状态
  const gitInfo = {
    inside: false,
    head: '',
    branch: '',
    dirty: [],
    tagName: validVersion ? `v${version}` : '',
    tagExists: false,
  };
  const inside = git(['rev-parse', '--is-inside-work-tree']);
  if (inside.error || inside.status !== 0 || inside.stdout !== 'true') {
    add('FAIL', 'git 仓库', '当前目录不是 git 仓库（或 git 不可用）');
  } else {
    gitInfo.inside = true;
    const head = git(['rev-parse', '--short', 'HEAD']);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    gitInfo.head = head.stdout;
    gitInfo.branch = branch.stdout;
    add('OK', 'git 仓库', `分支 ${gitInfo.branch || '?'} @ ${gitInfo.head || '?'}`);
    const status = git(['status', '--porcelain', '--untracked-files=normal']);
    gitInfo.dirty = status.status === 0 ? status.stdout.split(/\r?\n/).filter(Boolean) : [];
    if (gitInfo.dirty.length > 0) {
      const preview = gitInfo.dirty.slice(0, 10).join('；') + (gitInfo.dirty.length > 10 ? ` 等 ${gitInfo.dirty.length} 项` : '');
      if ((opts.dryRun && opts.allowDirty) || opts.ci) {
        add(
          'WARN',
          'git 工作区',
          `有 ${gitInfo.dirty.length} 个未提交改动（${opts.ci ? '--ci：CI 构建产物/依赖目录允许' : '--allow-dirty 仅用于 dry-run 预览'}）；${preview}`,
        );
      } else {
        add(
          'FAIL',
          'git 工作区',
          `不干净（${gitInfo.dirty.length} 个未提交改动），请先 commit 或 stash；${preview}`,
        );
      }
    } else {
      add('OK', 'git 工作区', '干净');
    }
    if (validVersion) {
      const tag = git(['rev-parse', '--verify', '--quiet', `refs/tags/${gitInfo.tagName}`]);
      gitInfo.tagExists = tag.status === 0;
      if (gitInfo.tagExists) {
        if (opts.ci) {
          add('WARN', `tag ${gitInfo.tagName}`, '已存在（--ci：由 tag 触发，允许）');
        } else {
          add('FAIL', `tag ${gitInfo.tagName}`, '已存在；发布新版本请提升版本号（不要覆盖已发布 tag）');
        }
      } else {
        add('OK', `tag ${gitInfo.tagName}`, '尚不存在');
      }
    }
  }

  // 4) 版本升级方案
  let bump = null;
  if (validVersion) {
    bump = planVersionBump(version);
    if (bump.errors.length > 0) {
      for (const err of bump.errors) add('FAIL', '版本字段更新', err);
    } else {
      const changed = bump.files.filter((f) => f.changed);
      if (changed.length === 0) {
        add(
          'OK',
          '版本字段',
          `4 个文件均已是 ${version}（frontend/desktop 与两个 lock 无需更新）`,
        );
      } else {
        add(
          'OK',
          '版本字段更新计划',
          changed.map((f) => `${f.rel}: ${f.old} → ${version}`).join('；'),
        );
      }
    }
  }

  // 5) 输出目录
  const outDir = resolveOutDir(opts);
  const outRel = path.relative(repoRoot, outDir).split(path.sep).join('/') || '.';
  let outState = 'new';
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) {
      add('FAIL', '输出目录', `${outRel} 已存在但不是目录`);
      outState = 'invalid';
    } else {
      const entries = readdirSync(outDir);
      outState = entries.length > 0 ? 'existing' : 'empty';
    }
  }
  if (outState !== 'invalid') {
    if (opts.skipBuild) {
      if (outState === 'new') {
        add('FAIL', '输出目录（--skip-build）', `${outRel} 不存在；--skip-build 需配合 --out 指向已有产物目录`);
      } else if (outState === 'empty') {
        add('FAIL', '输出目录（--skip-build）', `${outRel} 为空，没有可复用产物`);
      } else {
        add('OK', '输出目录（--skip-build 复用）', `${outRel}（已有产物）`);
      }
    } else if (outState === 'existing') {
      add(
        'FAIL',
        '输出目录',
        `${outRel} 已存在且非空；请换 --out，或加 --skip-build 复用已有产物（不会自动清空已有目录）`,
      );
    } else {
      add('OK', '输出目录', `${outRel}${outState === 'empty' ? '（已存在，空目录）' : '（自动选择）'}`);
    }
  }

  // 6) 工具链 / 依赖（仅信息与前置检查）
  const needsGradle = !opts.skipBuild || !opts.skipTests;
  let jdk = null;
  if (needsGradle) {
    const gradlew = path.join(repoRoot, IS_WIN ? 'gradlew.bat' : 'gradlew');
    if (!existsSync(gradlew)) add('FAIL', 'Gradle wrapper', `缺少 ${path.relative(repoRoot, gradlew)}`);
    jdk = findJdk21();
    if (jdk) {
      const envHome = process.env.JAVA_HOME || '';
      const switched = envHome && path.resolve(envHome) !== path.resolve(jdk.home);
      add(
        'OK',
        'JDK 21（gradle toolchain / jlink）',
        `${jdk.home}（Java ${jdk.major}）${switched ? `；JAVA_HOME=${envHome || '未设置'}，已为子进程切到 JDK 21` : ''}`,
      );
    } else {
      const envHome = process.env.JAVA_HOME || '（未设置）';
      add(
        'FAIL',
        'JDK 21（gradle toolchain / jlink）',
        `未找到 JDK 21；JAVA_HOME=${envHome}${process.env.JAVA_HOME ? `（Java ${getJavaMajor(process.env.JAVA_HOME) || '?'}）` : ''}；gradle toolchain 与 desktop/scripts/build-jre.mjs 都需要 JDK 21（请设置 JAVA_HOME 指向 JDK 21）`,
      );
    }
  } else {
    add('INFO', 'JDK / Gradle', '已跳过（--skip-tests 且 --skip-build）');
  }

  const frontendNeedsDeps = !opts.skipBuild || !opts.skipTests;
  const desktopNeedsDeps = !opts.skipBuild || !opts.skipTests;
  if (frontendNeedsDeps) {
    if (existsSync(path.join(frontendDir, 'node_modules'))) add('OK', '前端依赖', 'frontend/node_modules 已安装');
    else add('INFO', '前端依赖', '未安装，运行时会自动执行 npm ci');
  }
  if (desktopNeedsDeps) {
    if (existsSync(path.join(desktopDir, 'node_modules'))) {
      add('OK', '桌面依赖', 'desktop/node_modules 已安装');
    } else {
      add('INFO', '桌面依赖', '未安装，运行时会自动执行 npm ci');
    }
  }
  if (!resolveNpmCli()) {
    add('WARN', 'npm', '未定位到 npm-cli.js，将退回 npm 命令执行');
  }

  if (IS_WIN && (!opts.skipBuild || outState === 'existing')) {
    const tool = resolveZipTool();
    if (tool) {
      add('OK', 'zip 工具', tool.display);
    } else if (!existsSync(path.join(desktopDir, 'node_modules'))) {
      add('WARN', 'zip 工具', '桌面依赖未安装；npm ci 后应可使用 7zip-bin 的 7za');
    } else {
      add('FAIL', 'zip 工具', '找不到 7zip-bin 的 7za，也未找到系统 zip/7z/tar.exe；无法生成 win zip');
    }
  } else if (!IS_WIN) {
    add('INFO', 'win zip', `当前平台 ${process.platform}，不生成 Windows 免安装 zip（release.mjs 以 Windows 本地发布为主）`);
  }

  if (!existsSync(verifyScript)) {
    add('FAIL', '校验脚本', '缺少 scripts/verify-release.mjs');
  } else {
    add('OK', '校验脚本', 'scripts/verify-release.mjs 存在');
  }

  const failures = checks.filter((c) => c.level === 'FAIL');
  return { checks, failures, outDir, outRel, outState, gitInfo, bump, jdk };
}

function printChecks(checks) {
  for (const c of checks) {
    const detail = c.detail ? ` — ${c.detail}` : '';
    log(`[${c.level}] ${c.label}${detail}`);
  }
}

function printDryRunPlan({ opts, version, outDir, outRel, outState, bump, gitInfo, jdk }) {
  const tag = `v${version}`;
  const env = prepareEnv(jdk);
  const relOut = path.relative(desktopDir, outDir) || '.';
  const notes = readNotes(version);
  log('');
  log('================  DRY-RUN 执行计划  ================');
  log(`目标版本 : ${version}（tag ${tag}）`);
  log(`当前版本 : desktop ${bump ? bump.desktopVersion : '?'} / frontend ${bump ? bump.frontendVersion : '?'}`);
  log(`发布说明 : ${notes.rel}（${fmtBytes(notes.size)}）`);
  log(`输出目录 : ${outRel}（${outState === 'new' ? '自动新建' : outState === 'empty' ? '已存在空目录' : '已存在，--skip-build 复用'}）`);
  log(`git      : ${gitInfo.branch || '?'} @ ${gitInfo.head || '?'}（HEAD，脚本不自动 commit/tag）`);
  log('版本更新 :');
  for (const f of bump ? bump.files : []) {
    log(`  - ${f.rel}: ${f.changed ? `${f.old} → ${f.target}` : `已是 ${f.target}（跳过）`}`);
  }
  log('环境变量 :');
  log(`  ELECTRON_BUILDER_CACHE=${env.ELECTRON_BUILDER_CACHE}`);
  log(`  ELECTRON_CACHE=${env.ELECTRON_CACHE}`);
  log(`  TEMP=${env.TEMP}`);
  log(`  TMP=${env.TMP}`);
  log(`  CSC_IDENTITY_AUTO_DISCOVERY=${env.CSC_IDENTITY_AUTO_DISCOVERY}`);
  log(`  JAVA_HOME=${env.JAVA_HOME || '（未设置）'}`);
  log('步骤 :');
  let n = 0;
  const item = (title, detail) => {
    n += 1;
    log(`  ${n}. ${title}${detail ? `\n     ${detail}` : ''}`);
  };
  item(
    '更新版本字段（仅 version）',
    (bump ? bump.files.filter((f) => f.changed) : []).map((f) => f.rel).join(', ') || '无需修改',
  );
  if (opts.skipTests) item('测试门禁（--skip-tests 跳过）', '');
  else
    item(
      '测试门禁',
      'gradlew test；frontend: npm test + node node_modules/typescript/bin/tsc --noEmit；desktop: npm run typecheck + npm test',
    );
  const gradlew = IS_WIN ? 'gradlew.bat' : './gradlew';
  const npmRun = IS_WIN ? 'npm run dist -- -c.directories.output=' : 'npm run dist -- -c.directories.output=';
  if (opts.skipBuild) {
    item('构建/打包（--skip-build 跳过）', '复用输出目录已有产物');
  } else {
    item('前端构建', 'cwd frontend: npm run build');
    item('后端构建', `cwd 仓库根: ${gradlew} shadowJar --no-daemon --console=plain`);
    item('桌面打包', `cwd desktop: ${npmRun}${relOut}（npm run dist，内部依次 build → jre → electron-builder）`);
  }
  if (IS_WIN) {
    const tool = resolveZipTool();
    item(
      'Windows 免安装 zip',
      `mewcode-${version}-win-unpacked.zip（根目录 mewcode-${version}-win-unpacked/，工具：${tool ? tool.display : '未找到'}；复用 ${outRel}/win-unpacked）`,
    );
  } else {
    item('Windows 免安装 zip', '跳过（非 Windows 平台）');
  }
  item('SHA256SUMS.txt', '对根发布产物（exe/zip/dmg/AppImage/deb/blockmap/latest*.yml）排序后逐项 SHA256');
  item('release.json', '版本、commit、产物 SHA256、nested jar/asar、测试门禁与签名状态');
  const planCheckFrontend =
    opts.checkFrontend || (!opts.skipBuild && existsSync(path.join(frontendDir, 'dist', 'index.html')));
  item(
    '产物校验',
    `node scripts/verify-release.mjs ${outRel} --platform=${PLATFORM_KEY} --expect-version=${version}${planCheckFrontend ? ' --check-frontend' : ''}`,
  );
  log('');
  log('DRY-RUN 完成：未修改任何文件，未执行测试/构建/打包。去掉 --dry-run 即按以上步骤真正发布。');
}

// ---------------------------------------------------------------------------
// 实际步骤：测试门禁 / 构建 / zip / 校验和 / 元数据 / 校验
// ---------------------------------------------------------------------------

function runTestGate(env) {
  beginStep('测试门禁（后端 + 前端 + 桌面）');
  ensureDeps('前端', frontendDir, env);
  ensureDeps('桌面', desktopDir, env);
  runGradle('后端测试 (gradlew test)', ['test'], env);
  runNpm('前端测试 (npm test)', ['test'], frontendDir, env);
  const tsc = path.join(frontendDir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) {
    throw new ReleaseError('找不到 frontend/node_modules/typescript/bin/tsc；请先在前端目录执行 npm ci');
  }
  runCommand('前端类型检查 (tsc --noEmit)', process.execPath, [tsc, '--noEmit'], {
    cwd: frontendDir,
    env,
  });
  runNpm('桌面类型检查 (npm run typecheck)', ['run', 'typecheck'], desktopDir, env);
  runNpm('桌面测试 (npm test)', ['test'], desktopDir, env);
  log('[tests] 测试门禁全部通过');
}

function runBuild(env, outDir, version) {
  // 前端构建
  beginStep('前端构建（npm run build）');
  ensureDeps('前端', frontendDir, env);
  runNpm('前端构建 (npm run build)', ['run', 'build'], frontendDir, env);
  const distIndex = path.join(frontendDir, 'dist', 'index.html');
  if (!existsSync(distIndex)) throw new ReleaseError('前端构建后未找到 frontend/dist/index.html');
  const html = readFileSync(distIndex, 'utf8');
  const assets = [...new Set([...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/g)].map((m) => m[1]))];
  log(`[frontend] frontend/dist/index.html 已生成，引用资源：${assets.join(', ') || '（无）'}`);

  // 后端 shadowJar
  beginStep('后端构建（gradlew shadowJar）');
  runGradle('后端 shadowJar', ['shadowJar'], env);
  const jar = path.join(repoRoot, 'build', 'libs', 'mewcode.jar');
  if (!existsSync(jar)) throw new ReleaseError('shadowJar 后未找到 build/libs/mewcode.jar');
  log(`[backend] build/libs/mewcode.jar（${fmtBytes(statSync(jar).size)}）`);

  // 桌面打包
  beginStep('桌面打包（npm run dist -- -c.directories.output=<out>）');
  ensureDeps('桌面', desktopDir, env);
  const relOut = path.relative(desktopDir, outDir) || '.';
  runNpm('桌面打包 (electron-builder)', ['run', 'dist', '--', `-c.directories.output=${relOut}`], desktopDir, env);

  // 检查 electron-builder 产物
  const produced = listReleaseArtifacts(outDir);
  const problems = [];
  if (IS_WIN) {
    if (!existsSync(path.join(outDir, 'latest.yml'))) problems.push('缺少 latest.yml');
    if (!listFiles(outDir).some((f) => /-setup\.exe$/i.test(f))) problems.push('缺少 *-setup.exe');
    const unpacked = ['win-unpacked', `mewcode-${version}-win-unpacked`]
      .map((n) => path.join(outDir, n))
      .find((p) => existsSync(p));
    if (!unpacked) problems.push('缺少 win-unpacked/ 目录');
  } else if (process.platform === 'darwin') {
    if (!existsSync(path.join(outDir, 'latest-mac.yml'))) problems.push('缺少 latest-mac.yml');
    if (!listFiles(outDir).some((f) => /\.dmg$/i.test(f))) problems.push('缺少 *.dmg');
    if (!listFiles(outDir).some((f) => /\.zip$/i.test(f))) problems.push('缺少 *.zip');
  } else {
    if (!existsSync(path.join(outDir, 'latest-linux.yml'))) problems.push('缺少 latest-linux.yml');
    if (!listFiles(outDir).some((f) => /\.AppImage$/i.test(f))) problems.push('缺少 *.AppImage');
    if (!listFiles(outDir).some((f) => /\.deb$/i.test(f))) problems.push('缺少 *.deb');
  }
  if (problems.length > 0) {
    throw new ReleaseError(`桌面打包产物不完整：${problems.join('；')}（已生成：${produced.join(', ') || '无'}）`);
  }
  log(`[desktop] 已生成 ${produced.length} 个发布产物：${produced.join(', ')}`);
}

function mirrorTree(src, dst) {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) mirrorTree(s, d);
    else if (entry.isSymbolicLink()) copyFileSync(s, d);
    else if (entry.isFile()) {
      try {
        linkSync(s, d);
      } catch {
        copyFileSync(s, d);
      }
    }
  }
}

function runWinZip(env, outDir, version) {
  const unpacked = ['win-unpacked', `mewcode-${version}-win-unpacked`]
    .map((n) => path.join(outDir, n))
    .find((p) => existsSync(p));
  if (!unpacked) {
    const existingZip = listFiles(outDir).find((f) => /-win(?:-unpacked)?\.zip$/i.test(f));
    if (existingZip) {
      log(`[zip] 未找到 win-unpacked/，保留已有 ${existingZip}（--skip-build 复用场景）`);
      return null;
    }
    throw new ReleaseError('找不到 win-unpacked/，无法生成 Windows 免安装 zip');
  }
  beginStep('Windows 免安装 zip');
  const tool = resolveZipTool();
  if (!tool) {
    throw new ReleaseError('找不到 zip 打包工具（期望 desktop/node_modules/7zip-bin 的 7za，或系统 zip/7z/tar）');
  }
  const folderName = `mewcode-${version}-win-unpacked`;
  const zipName = `${folderName}.zip`;
  const zipPath = path.join(outDir, zipName);
  const stageBase = path.resolve(cacheDir, 'zip-stage');
  const stageRoot = path.join(stageBase, `${version}-${process.pid}`);
  if (!path.resolve(stageRoot).startsWith(stageBase + path.sep)) {
    throw new ReleaseError('内部错误：zip staging 路径越界');
  }
  const tmpZip = `${zipName}.tmp-${process.pid}.zip`;
  const tmpZipAbs = path.join(outDir, tmpZip);
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageRoot, { recursive: true });
  try {
    const stageFolder = path.join(stageRoot, folderName);
    mirrorTree(unpacked, stageFolder);
    rmSync(tmpZipAbs, { force: true });
    log(`\n$ ${tool.display} ${formatCommand(tool.cmd, tool.args(tmpZipAbs, folderName))}   (cwd: .cache/zip-stage/${version}-${process.pid})`);
    const result = spawnSync(tool.cmd, tool.args(tmpZipAbs, folderName), {
      cwd: stageRoot,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    if (result.error) throw new ReleaseError(`zip 打包启动失败：${result.error.message}`);
    if (result.status !== 0) throw new ReleaseError(`zip 打包失败（exit ${result.status}）`);
    if (!existsSync(tmpZipAbs)) throw new ReleaseError('zip 打包未生成文件');
    rmSync(zipPath, { force: true });
    renameSync(tmpZipAbs, zipPath);
    const size = statSync(zipPath).size;
    if (size < 20 * MB) throw new ReleaseError(`生成的 zip 过小（${fmtBytes(size)}），疑似打包异常`);
    log(`[zip] ${zipName}（${fmtBytes(size)}）`);
    return { zipName, size };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
    if (existsSync(tmpZipAbs)) rmSync(tmpZipAbs, { force: true });
  }
}

async function writeChecksums(outDir) {
  beginStep('SHA256SUMS.txt');
  const artifacts = listReleaseArtifacts(outDir);
  if (artifacts.length === 0) throw new ReleaseError(`输出目录没有任何发布产物：${outDir}`);
  const lines = [];
  for (const name of artifacts) {
    const sha256 = await hashFile(path.join(outDir, name), 'sha256');
    lines.push(`${sha256}  ${name}`);
  }
  writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`, 'utf8');
  log(`[sums] 已写入 SHA256SUMS.txt（${lines.length} 项）：${artifacts.join(', ')}`);
  return artifacts;
}

async function writeReleaseJson({ outDir, version, artifacts, opts }) {
  beginStep('release.json 元数据');
  const head = git(['rev-parse', 'HEAD']);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const artifactsMeta = [];
  for (const name of artifacts) {
    const p = path.join(outDir, name);
    artifactsMeta.push({
      name,
      size: statSync(p).size,
      sha256: await hashFile(p, 'sha256'),
    });
  }
  const nested = {};
  const unpacked = ['win-unpacked', `mewcode-${version}-win-unpacked`]
    .map((n) => path.join(outDir, n))
    .find((p) => existsSync(p));
  if (unpacked) {
    for (const [key, rel] of [
      ['jar', 'resources/mewcode.jar'],
      ['appAsar', 'resources/app.asar'],
    ]) {
      const p = path.join(unpacked, rel);
      if (!existsSync(p)) continue;
      nested[key] = {
        path: path.relative(outDir, p).split(path.sep).join('/'),
        size: statSync(p).size,
        sha256: await hashFile(p, 'sha256'),
      };
    }
  }
  const signingFile = path.join(outDir, 'signing-skipped.txt');
  let signing = {
    status: 'unknown',
    note: '未发现 signing-skipped.txt；如已签名可用 desktop/scripts/verify-signature.ps1 复核',
  };
  if (existsSync(signingFile)) {
    signing = { status: 'skipped', note: readFileSync(signingFile, 'utf8').trim() };
  }
  const meta = {
    name: 'mewcode',
    version,
    tag: `v${version}`,
    commit: head.status === 0 ? head.stdout : '',
    branch: branch.status === 0 ? branch.stdout : '',
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    releaseNotes: `docs/releases/v${version}.md`,
    testGate: opts.skipTests ? 'skipped' : 'passed',
    build: opts.skipBuild ? 'reused' : 'performed',
    checksums: 'SHA256SUMS.txt',
    artifacts: artifactsMeta,
    nested,
    signing,
  };
  writeFileSync(path.join(outDir, 'release.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  log(
    `[meta] 已写入 release.json（version=${version}，artifacts=${artifactsMeta.length}，nested=${Object.keys(nested).join('/') || '无'}，signing=${signing.status}）`,
  );
  return meta;
}

function runVerify(outDir, version, opts) {
  beginStep('产物校验（scripts/verify-release.mjs）');
  const args = [
    verifyScript,
    outDir,
    `--platform=${PLATFORM_KEY}`,
    `--expect-version=${version}`,
  ];
  if (opts.checkFrontend) {
    if (!existsSync(path.join(frontendDir, 'dist', 'index.html'))) {
      throw new ReleaseError(
        '--check-frontend 需要 frontend/dist/index.html；请先在前端目录执行 npm run build，或去掉该选项',
      );
    }
    args.push('--check-frontend');
  } else if (!opts.skipBuild && existsSync(path.join(frontendDir, 'dist', 'index.html'))) {
    args.push('--check-frontend');
  }
  log(`\n$ ${formatCommand(process.execPath, args)}`);
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, env: process.env, stdio: 'inherit' });
  if (result.error) throw new ReleaseError(`校验脚本启动失败：${result.error.message}`);
  if (result.status !== 0) {
    throw new ReleaseError(
      `产物校验未通过（verify-release 退出码 ${result.status}）；请根据上方 [FAIL] 项修复后重跑`,
    );
  }
  log('[verify] 产物校验通过');
}

function printSummary({ version, outDir, outRel, artifacts, meta, opts, env }) {
  log('');
  log('================  发布构建完成  ================');
  log(`版本     : v${version}`);
  log(`输出目录 : ${outRel}`);
  log(`测试门禁 : ${opts.skipTests ? '已跳过（--skip-tests）' : '通过'}`);
  log(`构建     : ${opts.skipBuild ? '复用已有产物（--skip-build）' : '已完成'}`);
  log(`产物校验 : 通过`);
  log('');
  log('产物清单：');
  const byName = new Map(meta.artifacts.map((a) => [a.name, a]));
  const extras = [];
  for (const name of [...artifacts, 'SHA256SUMS.txt', 'release.json']) {
    const p = path.join(outDir, name);
    if (!existsSync(p)) continue;
    const size = statSync(p).size;
    const a = byName.get(name);
    log(`  - ${name.padEnd(44)} ${fmtBytes(size).padStart(10)}${a ? `  sha256 ${a.sha256.slice(0, 16)}…` : ''}`);
  }
  if (meta.nested) {
    for (const [key, val] of Object.entries(meta.nested)) {
      log(`  - ${val.path.padEnd(44)} ${fmtBytes(val.size).padStart(10)}  sha256 ${val.sha256.slice(0, 16)}…（${key}，已含在 zip 内）`);
    }
  }
  void extras;
  log('');
  if (meta.signing.status === 'skipped') {
    log(`签名状态 : ${meta.signing.note}`);
  } else {
    log(`签名状态 : 未知 — ${meta.signing.note}`);
  }
  log('');
  log('下一步（脚本不会自动 commit / 打 tag；发布产物目录 desktop/releaseNN 不纳入 git）：');
  log(`  git add -A   # 版本字段、发布说明、源码改动；release 目录已在 .gitignore 中`);
  log(`  git commit -m "chore(release): v${version}"`);
  log(`  git tag v${version}`);
  log(`  git push origin HEAD && git push origin v${version}`);
  log('');
  log('推送 tag 后 GitHub Actions 会重新构建三平台产物、跑测试门禁并自动发布 Release（见 docs/release-process.md）。');
  log('本地复验：node scripts/verify-release.mjs ' + outRel);
  void env;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function run(opts) {
  const version = opts.version;
  log(`mewcode 发行脚本 —— 目标版本 ${version}${opts.dryRun ? '（DRY-RUN）' : ''}`);

  // 1. 静态校验
  beginStep('静态校验');
  const stat = staticChecks(opts, version);
  printChecks(stat.checks);
  if (stat.failures.length > 0) {
    log(`\n静态校验失败（${stat.failures.length} 项），发布中止。`);
    for (const f of stat.failures) log(`  - ${f.label}：${f.detail}`);
    return 1;
  }
  const { outDir, outRel, outState, gitInfo, bump, jdk } = stat;
  const env = prepareEnv(jdk);

  if (opts.dryRun) {
    printDryRunPlan({ opts, version, outDir, outRel, outState, bump, gitInfo, jdk });
    return 0;
  }

  // 2. 更新版本字段
  beginStep('更新版本字段（package.json + package-lock.json）');
  for (const f of bump.files) {
    if (f.changed) {
      writeFileSync(f.abs, f.text, 'utf8');
      log(`[version] ${f.rel}: ${f.old} → ${f.target}`);
    } else {
      log(`[version] ${f.rel}: 已是 ${f.target}（无需修改）`);
    }
  }
  ensureEnvDirs();
  log(`[env] ELECTRON_BUILDER_CACHE=${env.ELECTRON_BUILDER_CACHE}`);
  log(`[env] TEMP=TMP=${env.TEMP}`);
  log(`[env] JAVA_HOME=${env.JAVA_HOME || '（未设置）'}`);
  if (opts.skipBuild) {
    log('[warn] --skip-build：跳过前端构建 / shadowJar / 桌面打包，复用输出目录已有产物；若产物版本与目标版本不一致，最后校验会失败');
  }

  // 3. 测试门禁
  if (opts.skipTests) {
    beginStep('测试门禁（已跳过：--skip-tests）');
  } else {
    runTestGate(env);
  }

  // 4. 构建与打包
  if (opts.skipBuild) {
    beginStep('构建与打包（已跳过：--skip-build）');
    if (!existsSync(outDir)) throw new ReleaseError(`--skip-build 的输出目录不存在：${outDir}`);
  } else {
    mkdirSync(outDir, { recursive: true });
    runBuild(env, outDir, version);
  }

  // 5. Windows 免安装 zip
  if (IS_WIN) {
    runWinZip(env, outDir, version);
  } else {
    beginStep('Windows 免安装 zip（跳过：非 Windows 平台）');
  }

  // 6. SHA256SUMS
  const artifacts = await writeChecksums(outDir);

  // 7. release.json
  const meta = await writeReleaseJson({ outDir, version, artifacts, opts });

  // 8. 产物校验
  runVerify(outDir, version, opts);

  // 9. 摘要
  printSummary({ version, outDir, outRel, artifacts, meta, opts, env });
  return 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return 0;
  }
  if (opts.unknown.length > 0) {
    console.error(`未知/多余参数：${opts.unknown.join(', ')}\n`);
    printUsage();
    return 2;
  }
  if (!opts.version) {
    console.error('缺少参数 <version>\n');
    printUsage();
    return 2;
  }
  if (opts.allowDirty && !opts.dryRun) {
    // 真实发布要求 git 干净；--allow-dirty 只影响 dry-run，这里仅提示
    log('[warn] --allow-dirty 仅对 --dry-run 生效；真实发布始终要求 git 工作区干净');
  }
  try {
    return await run(opts);
  } catch (e) {
    if (e instanceof ReleaseError) {
      console.error(`\n✖ 发布中止：${e.message}`);
      return 1;
    }
    console.error(`\n✖ 发布失败：${e && e.stack ? e.stack : e}`);
    return 1;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`发布失败：${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  },
);
