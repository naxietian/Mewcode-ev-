// 用 jlink 裁一个只够跑 mewcode.jar 的运行时，供 electron-builder 打进 resources/runtime。
// 用法：node scripts/build-jre.mjs [--jar <path>] [--out <dir>] [--java-home <dir>]
// 依赖：JAVA_HOME 指向 JDK 21（jlink 在 bin 下）。Node 版跨平台（Windows/macOS/Linux），
// 替代原先依赖 PowerShell 的实现（GitHub 的 ubuntu runner 上没有 pwsh）。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(scriptDir, '..');
const repo = resolve(desktop, '..');
const isWin = process.platform === 'win32';
const exe = isWin ? '.exe' : '';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function getJavaMajor(jdkHome) {
  const release = join(jdkHome, 'release');
  if (!existsSync(release)) return 0;
  const m = readFileSync(release, 'utf8').match(/JAVA_VERSION="(\d+)/);
  return m ? Number(m[1]) : 0;
}

let jar = arg('jar', '') || join(repo, 'build', 'libs', 'mewcode.jar');
let out = arg('out', '') || join(desktop, 'build', 'jre');
let javaHome = arg('java-home', '') || process.env.JAVA_HOME || '';

if (!existsSync(jar)) {
  console.error(`[build-jre] 找不到 jar：${jar}（先跑 gradlew.bat shadowJar / ./gradlew shadowJar）`);
  process.exit(1);
}

// 项目 toolchain 是 21；系统 JAVA_HOME 可能是 17，不能拿 17 的 jlink 裁 21 的包。
if (javaHome && getJavaMajor(javaHome) < 21) {
  const parent = dirname(javaHome);
  try {
    const sibling = readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('jdk-21'))
      .map((d) => join(parent, d.name))
      .find((p) => getJavaMajor(p) >= 21);
    if (sibling) javaHome = sibling;
  } catch {
    // ignore
  }
}
if (!javaHome || !existsSync(javaHome)) {
  console.error('[build-jre] JAVA_HOME 未设置，或没有可用的 JDK 21（可用 --java-home 指定）');
  process.exit(1);
}
const major = getJavaMajor(javaHome);
if (major < 21) {
  console.error(`[build-jre] jlink 需要 JDK 21（jar 是 21 编的），当前：${javaHome}（major=${major}）`);
  process.exit(1);
}
const jlink = join(javaHome, 'bin', `jlink${exe}`);
if (!existsSync(jlink)) {
  console.error(`[build-jre] JavaHome 下没有 jlink：${jlink}`);
  process.exit(1);
}

// fat jar 把第三方库摊平了，jdeps 会漏运行期模块；直接按 Java SE 聚合模块 + 几个 JDK 扩展模块。
const modules = 'java.se,jdk.crypto.ec,jdk.unsupported,jdk.zipfs,jdk.localedata,jdk.charsets,jdk.management';

rmSync(out, { recursive: true, force: true });
mkdirSync(dirname(out), { recursive: true });

console.log(`[build-jre] jlink --add-modules ${modules}`);
const r = spawnSync(
  jlink,
  ['--add-modules', modules, '--strip-debug', '--no-header-files', '--no-man-pages', '--compress=2', '--output', out],
  { stdio: 'inherit' },
);
if (r.error) {
  console.error(`[build-jre] 启动 jlink 失败：${r.error.message}`);
  process.exit(1);
}
if (r.status !== 0) {
  console.error(`[build-jre] jlink 失败，exit=${r.status}`);
  process.exit(r.status || 1);
}

const javaExe = join(out, 'bin', `java${exe}`);
if (!existsSync(javaExe)) {
  console.error(`[build-jre] jlink 产物里没有 bin/java${exe}`);
  process.exit(1);
}

function dirSize(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    total += st.isDirectory() ? dirSize(p) : st.size;
  }
  return total;
}
const mb = Math.round((dirSize(out) / (1024 * 1024)) * 10) / 10;
console.log(`[build-jre] 运行时已生成：${out}（${mb} MB，模块：${modules}，java=${javaExe}）`);
