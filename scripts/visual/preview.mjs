#!/usr/bin/env node
/**
 * M6-A 视觉验收预览服务（Node 实现，零依赖）。
 *
 * 一条命令完成：
 *   1) 构建前端（npm run build，失败回退 node 直跑 tsc + vite）；
 *   2) 构建后端 jar（gradlew.bat shadowJar，内嵌 frontend/dist → web/）；
 *   3) 用 seed-sessions.mjs 生成种子会话（默认写 .cache/visual/workdir）；
 *   4) 后台启动 `java -jar build/libs/mewcode.jar --remote=<port> <config>`，
 *      WorkingDirectory=种子工作目录，MEWCODE_CONFIG 指向仓库 .mewcode/config.yaml；
 *   5) 从日志取 token，轮询 /healthz 200，校验 / 与 /sessions，打印 URL 并写状态文件；
 *   6) 退出码 0 表示已就绪，java 进程保持后台运行。
 *
 * 用法（在仓库根目录）：
 *   node scripts/visual/preview.mjs --port 19077 [--fresh] [--skip-build]
 *   node scripts/visual/preview.mjs --port 19077 --stop
 *   pwsh -NoProfile -File scripts/visual/preview.ps1 -Port 19077 [-SkipBuild] [-Fresh] [-Stop]
 *
 * 为什么有 .mjs 版本：在受限（workspace-write）沙箱里，PowerShell 再启动 pwsh.exe 会被拒绝
 * （named pipe denied），但 `node scripts/visual/preview.mjs` 本身可以直接运行；
 * preview.ps1 只是它的薄封装，在有完整权限/普通终端里同样可用。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CACHE = path.join(ROOT, '.cache', 'visual');
const WORKDIR = path.join(CACHE, 'workdir');
const FRONTEND = path.join(ROOT, 'frontend');
const JAR = path.join(ROOT, 'build', 'libs', 'mewcode.jar');
const CONFIG = path.join(ROOT, '.mewcode', 'config.yaml');
const DIST_INDEX = path.join(FRONTEND, 'dist', 'index.html');
const SEED = path.join(HERE, 'seed-sessions.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[preview] ${msg}`);
const warn = (msg) => console.log(`[preview][warn] ${msg}`);
const fail = (msg) => {
  console.error(`[preview][error] ${msg}`);
  process.exit(1);
};

function parseArgs(argv) {
  const opts = { port: 19077, skipBuild: false, fresh: false, stop: false, wait: 75, help: false, java: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (/^--?port$/i.test(a)) opts.port = Number(argv[++i]);
    else if (/^--?skip-?build$/i.test(a)) opts.skipBuild = true;
    else if (/^--?fresh$/i.test(a)) opts.fresh = true;
    else if (/^--?stop$/i.test(a)) opts.stop = true;
    else if (/^--?wait(seconds)?$/i.test(a)) opts.wait = Number(argv[++i]);
    else if (/^--?java$/i.test(a)) opts.java = argv[++i] || '';
    else if (/^--?help$/i.test(a) || a === '-h') opts.help = true;
    else fail(`未知参数：${a}（--help 查看用法）`);
  }
  if (!Number.isInteger(opts.port) || opts.port <= 0 || opts.port > 65535) fail(`无效端口：${opts.port}`);
  if (!Number.isFinite(opts.wait) || opts.wait <= 0) opts.wait = 75;
  return opts;
}

function tail(file, lines = 25) {
  try {
    if (!fs.existsSync(file)) return '';
    const text = fs.readFileSync(file, 'utf8');
    return text.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

function showTail(file, lines = 25, label) {
  const t = tail(file, lines);
  if (!t) return;
  console.log(`----- ${label || file} (tail ${lines}) -----`);
  console.log(t.split('\n').map((l) => `  ${l}`).join('\n'));
}

// ---------------- 进程 / 端口工具 ----------------

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid, reason) {
  if (!pid || !isAlive(pid)) return false;
  try {
    process.kill(pid);
  } catch {
    return false;
  }
  return true;
}

function waitPortClosed(port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const finish = (closed) => {
        if (done) return;
        done = true;
        sock.destroy();
        if (closed) return resolve(true);
        if (Date.now() - start >= timeoutMs) return resolve(false);
        setTimeout(tryOnce, 250);
      };
      sock.once('connect', () => finish(false));
      sock.once('error', () => finish(true));
      sock.setTimeout(500, () => finish(true));
    };
    tryOnce();
  });
}

function portIsListening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(v);
    };
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.setTimeout(600, () => finish(false));
  });
}

/** 用 netstat 找出监听指定端口的 PID（输出重定向到文件，避免沙箱 pipe 限制）。 */
function listenerPids(port) {
  const out = path.join(CACHE, '_netstat.txt');
  try {
    const fd = fs.openSync(out, 'w');
    try {
      spawnSync('netstat', ['-ano', '-p', 'tcp'], { stdio: ['ignore', fd, fd], windowsHide: true });
    } finally {
      fs.closeSync(fd);
    }
    const text = fs.readFileSync(out, 'utf8');
    const pids = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line)) continue;
      const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
      if (m && Number(m[1]) === port) pids.add(Number(m[2]));
    }
    return [...pids];
  } catch {
    return [];
  } finally {
    try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
  }
}

function imageName(pid) {
  const out = path.join(CACHE, '_tasklist.txt');
  try {
    const fd = fs.openSync(out, 'w');
    try {
      spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { stdio: ['ignore', fd, fd], windowsHide: true });
    } finally {
      fs.closeSync(fd);
    }
    const text = fs.readFileSync(out, 'utf8').trim();
    const m = text.match(/^"([^"]+)"/);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  } finally {
    try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
  }
}

/** 停止指定端口的预览服务：状态文件 PID + 监听该端口的 mewcode java 兜底。 */
function stopByPort(port) {
  const stateFile = path.join(CACHE, `${port}.json`);
  let stopped = 0;
  if (fs.existsSync(stateFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (state.pid && killPid(state.pid)) {
        log(`已停止旧预览进程 PID ${state.pid}（状态文件端口 ${port}）`);
        stopped += 1;
      }
    } catch { /* ignore */ }
    try { fs.rmSync(stateFile, { force: true }); } catch { /* ignore */ }
  }
  const pids = listenerPids(port);
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const img = imageName(pid);
    if (img.startsWith('java')) {
      if (killPid(pid)) {
        log(`已停止占用端口 ${port} 的 java 进程 PID ${pid}`);
        stopped += 1;
      }
    } else {
      warn(`端口 ${port} 被非预览进程 PID ${pid}（${img || '未知'}）占用，未处理。`);
    }
  }
  if (stopped === 0 && !pids.length) log(`端口 ${port} 上没有运行中的预览进程。`);
  return stopped;
}

// 在指定目录执行一条命令（输出重定向到日志），返回真实退出码。
// 通过临时 .cmd 文件执行：避免 PowerShell 管道/参数转义问题，退出码稳定。
function runCaught(name, cwd, commandLine, logPath) {
  if (!fs.existsSync(CACHE)) fs.mkdirSync(CACHE, { recursive: true });
  const cmdFile = path.join(CACHE, `_run-${name}.cmd`);
  const body = `@echo off\r\ncd /d "${cwd}"\r\n${commandLine} > "${logPath}" 2>&1\r\nexit /b %errorlevel%\r\n`;
  fs.writeFileSync(cmdFile, body, 'ascii');
  try {
    const r = spawnSync('cmd.exe', ['/d', '/c', cmdFile], { stdio: 'ignore', windowsHide: true, cwd: ROOT });
    if (r.error) return { status: -1, error: String(r.error) };
    return { status: r.status === null ? -1 : r.status };
  } finally {
    try { fs.rmSync(cmdFile, { force: true }); } catch { /* ignore */ }
  }
}

// ---------------- 构建产物检查 ----------------

function listInputFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listInputFiles(p));
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

/** 前端源码是否比 dist/index.html 新。 */
function distStale() {
  if (!fs.existsSync(DIST_INDEX)) return true;
  let newest = fs.statSync(DIST_INDEX).mtimeMs;
  const inputs = listInputFiles(path.join(FRONTEND, 'src'));
  for (const name of ['package.json', 'tsconfig.json', 'vite.config.ts', 'vite.config.js', 'index.html']) {
    const p = path.join(FRONTEND, name);
    if (fs.existsSync(p)) inputs.push(p);
  }
  for (const f of inputs) {
    try {
      const t = fs.statSync(f).mtimeMs;
      if (t > newest) newest = t;
    } catch { /* ignore */ }
  }
  return newest > fs.statSync(DIST_INDEX).mtimeMs;
}

/** jar 内嵌的 web/index.html 是否与 frontend/dist/index.html 一致；无法检查返回 null。 */
function jarEmbedsDist() {
  const tmp = path.join(CACHE, '_embedded-index.html');
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      const r = spawnSync('tar', ['-xf', JAR, '-O', 'web/index.html'], { stdio: ['ignore', fd, fd], windowsHide: true });
      if (r.error || r.status !== 0) return null;
    } finally {
      fs.closeSync(fd);
    }
    if (!fs.existsSync(tmp)) return null;
    const a = createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
    const b = createHash('sha256').update(fs.readFileSync(DIST_INDEX)).digest('hex');
    return a === b;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

// ---------------- Java 运行时选择（jar 以 Java 21 编译，运行时需 21+） ----------------

function readJavaVersion(home) {
  try {
    const rel = path.join(home, 'release');
    if (!fs.existsSync(rel)) return null;
    const m = fs.readFileSync(rel, 'utf8').match(/JAVA_VERSION="([^"]+)"/);
    if (!m) return null;
    const ver = m[1];
    const mm = ver.match(/^1\.(\d+)/) || ver.match(/^(\d+)/);
    const major = mm ? Number(mm[1]) : NaN;
    return Number.isFinite(major) ? { ver, major } : null;
  } catch {
    return null;
  }
}

function collectJavaHomes() {
  const homes = [];
  const addHome = (p) => {
    if (!p) return;
    const n = path.resolve(p);
    if (!homes.includes(n)) homes.push(n);
  };
  const addExe = (exe) => {
    if (exe && fs.existsSync(exe)) addHome(path.dirname(path.dirname(path.resolve(exe))));
  };
  const env = process.env;
  for (const key of ['MEWCODE_JAVA', 'PREVIEW_JAVA']) {
    const v = env[key];
    if (!v) continue;
    if (/java(\.exe)?$/i.test(v) && fs.existsSync(v)) addExe(v);
    else addHome(v);
  }
  if (env.JAVA_HOME) {
    const exe = path.join(env.JAVA_HOME, 'bin', 'java.exe');
    if (fs.existsSync(exe)) addExe(exe);
  }
  const scan = (dir, prefix) => {
    try {
      for (const n of fs.readdirSync(dir)) {
        if (prefix && !n.toLowerCase().startsWith(prefix)) continue;
        const exe = path.join(dir, n, 'bin', 'java.exe');
        if (fs.existsSync(exe)) addExe(exe);
      }
    } catch { /* ignore */ }
  };
  const userHome = env.USERPROFILE || env.HOME || '';
  if (userHome) scan(path.join(userHome, '.jdks'));
  scan('C:\\Program Files\\Java', 'jdk');
  scan('C:\\Program Files\\Java\\latest', 'jdk');
  scan('C:\\Program Files\\Eclipse Adoptium', 'jdk');
  scan('C:\\Program Files\\Microsoft', 'jdk');
  scan('C:\\Program Files\\Zulu', 'zulu');
  if (env.JAVA_HOME) {
    // 常见布局：D:\develop\jdk（17）+ D:\develop\jdk-21.0.13.1（21）
    const parent = path.dirname(env.JAVA_HOME);
    try {
      for (const n of fs.readdirSync(parent)) {
        if (/^jdk[-_]?/i.test(n)) {
          const exe = path.join(parent, n, 'bin', 'java.exe');
          if (fs.existsSync(exe)) addExe(exe);
        }
      }
    } catch { /* ignore */ }
  }
  return homes;
}

function resolveJava(requiredMajor = 21) {
  const found = [];
  for (const home of collectJavaHomes()) {
    const exe = path.join(home, 'bin', 'java.exe');
    if (!fs.existsSync(exe)) continue;
    const v = readJavaVersion(home);
    if (v) found.push({ exe, home, ver: v.ver, major: v.major });
  }
  const ok = found.filter((j) => j.major >= requiredMajor);
  if (ok.length) {
    // 优先与 gradle toolchain 一致的 21；否则取满足条件的最低版本
    ok.sort((a, b) => (a.major === requiredMajor ? 0 : 1) - (b.major === requiredMajor ? 0 : 1) || a.major - b.major);
    return { ...ok[0], all: found };
  }
  // 兜底：PATH 上的 java（javapath 没有 release 元数据），用 `java -version` 探测
  const tmp = path.join(CACHE, '_java-version.txt');
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      spawnSync('java', ['-version'], { stdio: ['ignore', fd, fd], windowsHide: true, timeout: 8000 });
    } finally {
      fs.closeSync(fd);
    }
    const txt = fs.readFileSync(tmp, 'utf8');
    const m = txt.match(/version "(\d+)(?:\.(\d+))?/);
    if (m && Number(m[1]) >= requiredMajor) {
      const ver = (txt.match(/version "([^"]+)"/) || [])[1] || m[1];
      return { exe: 'java', home: null, ver, major: Number(m[1]), all: found };
    }
  } catch { /* ignore */ } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
  const desc = found.length
    ? found.map((j) => `${j.exe} (Java ${j.ver})`).join('；')
    : '未发现含 release 元数据的 JDK';
  fail(`找不到 Java ${requiredMajor}+（jar 以 Java 21 编译）。JAVA_HOME=${process.env.JAVA_HOME || '(未设置)'}；候选：${desc}。` +
    '可设置环境变量 MEWCODE_JAVA 指向 Java 21 的 bin\\java.exe（如 D:\\develop\\jdk-21.0.13.1）后重试。');
}

// ---------------- 主流程 ----------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`用法: node scripts/visual/preview.mjs --port <port> [--fresh] [--skip-build] [--wait <秒>] [--stop] [--java <JDK21>]`);
    console.log(`  或: pwsh -NoProfile -File scripts/visual/preview.ps1 -Port <port> [-SkipBuild] [-Fresh] [-Stop] [-Java <JDK21>]`);
    console.log(`Java 选择: --java / MEWCODE_JAVA → JAVA_HOME（仅 ≥21）→ 扫描已知 JDK 位置 → PATH（需 Java 21+；JAVA_HOME=17 会被跳过）`);
    return;
  }
  if (opts.java) process.env.MEWCODE_JAVA = opts.java;
  if (!fs.existsSync(CACHE)) fs.mkdirSync(CACHE, { recursive: true });

  const port = opts.port;
  const stateFile = path.join(CACHE, `${port}.json`);
  const logFile = path.join(CACHE, `preview-${port}.log`);
  const errFile = path.join(CACHE, `preview-${port}.err.log`);

  if (opts.stop) {
    stopByPort(port);
    log(`端口 ${port} 的预览服务已处理。`);
    return;
  }

  // 0) 停旧进程 / 检查端口
  log(`检查端口 ${port} 上的旧预览进程…`);
  stopByPort(port);
  if (await portIsListening(port)) {
    fail(`端口 ${port} 仍被占用（PID: ${listenerPids(port).join(', ') || '未知'}）。请换端口，或手动结束占用进程。`);
  }

  // 1) 构建
  if (opts.skipBuild) {
    log('跳过构建（--skip-build）');
    if (!fs.existsSync(JAR)) {
      fail(`--skip-build 需要已存在的 ${JAR}；请去掉 --skip-build 先完整构建一次。`);
    }
    if (!fs.existsSync(DIST_INDEX)) {
      warn('frontend/dist/index.html 不存在；如果 jar 是旧构建，页面可能 404。建议去掉 --skip-build 重新构建。');
    } else {
      const jarTime = fs.statSync(JAR).mtimeMs;
      const distTime = fs.statSync(DIST_INDEX).mtimeMs;
      const embedded = jarEmbedsDist();
      if (embedded === true) {
        // 内容一致时以内容为准：dist 重新构建但字节相同（例如只重跑了一次 build）不算旧
        log('jar 内嵌的 web/index.html 与 frontend/dist/index.html 一致。');
      } else {
        if (distStale()) {
          warn('frontend/dist 比 frontend/src（或 package.json / vite 配置）旧：jar 内嵌的是旧前端！请去掉 --skip-build 重新构建，或在 frontend 下手动 npm run build + gradlew.bat shadowJar。');
        }
        if (jarTime < distTime) {
          warn(`build/libs/mewcode.jar 比 frontend/dist 旧（jar ${new Date(jarTime).toLocaleTimeString('zh-CN', { hour12: false })} < dist ${new Date(distTime).toLocaleTimeString('zh-CN', { hour12: false })}）：需要重新 gradlew.bat shadowJar 才能让 jar 内嵌最新 dist。`);
        }
        if (embedded === false) {
          warn('jar 内嵌的 web/index.html 与 frontend/dist/index.html 不一致（jar 没带上最新前端）；请重新 gradlew.bat shadowJar。');
        } else {
          log('跳过 jar 内嵌前端一致性检查（无法读取 zip）。');
        }
      }
    }
  } else {
    // 1a) 前端
    log('构建前端：npm run build（tsc --noEmit + vite build）…');
    const feLog = path.join(CACHE, 'build-frontend.log');
    let r = runCaught('frontend', FRONTEND, 'npm run build', feLog);
    if (r.status !== 0) {
      warn(`npm run build 失败（exit ${r.status}），回退到 node 直跑 tsc --noEmit + vite build…`);
      const feLog2 = path.join(CACHE, 'build-frontend-fallback.log');
      r = runCaught('frontend-fallback', FRONTEND, 'node node_modules\\typescript\\bin\\tsc --noEmit && node node_modules\\vite\\bin\\vite.js build', feLog2);
      if (r.status !== 0) {
        showTail(feLog, 15, 'build-frontend.log');
        showTail(feLog2, 25, 'build-frontend-fallback.log');
        fail(`前端构建失败（npm 与 tsc+vite 回退均失败）。日志：${feLog} / ${feLog2}`);
      }
    }
    if (!fs.existsSync(DIST_INDEX)) {
      showTail(feLog, 25, 'build-frontend.log');
      fail(`前端构建完成但缺少 ${DIST_INDEX}。`);
    }
    log('前端构建完成（frontend/dist 已更新）。');

    // 1b) 后端 jar
    log('构建后端：gradlew.bat shadowJar（约 1-2 分钟）…');
    const grLog = path.join(CACHE, 'build-gradle.log');
    r = runCaught('gradle', ROOT, 'gradlew.bat shadowJar --console=plain', grLog);
    if (r.status !== 0) {
      showTail(grLog, 30, 'build-gradle.log');
      let hint = '';
      try {
        const glog = fs.readFileSync(grLog, 'utf8');
        if (/gradle-[\d.]+-bin\.zip\.lck|Access is denied|拒绝访问/.test(glog)) {
          hint = '（gradle 需要写用户目录 ~/.gradle；当前受限沙箱不允许写工作区外路径。请在有完整权限的终端运行，或加 --skip-build 复用现有 jar。）';
        }
      } catch { /* ignore */ }
      fail(`gradlew.bat shadowJar 失败（exit ${r.status}）${hint}。日志：${grLog}`);
    }
    if (!fs.existsSync(JAR)) {
      showTail(grLog, 20, 'build-gradle.log');
      fail(`gradle 完成但缺少 ${JAR}。`);
    }
    log(`jar 构建完成：${JAR}（${(fs.statSync(JAR).size / 1024 / 1024).toFixed(1)} MB）`);
    const embedded = jarEmbedsDist();
    if (embedded === false) {
      warn('jar 内嵌的 web/index.html 与 frontend/dist/index.html 不一致（构建顺序或缓存异常）；请检查 build.gradle.kts 的 processResources。');
    } else if (embedded === true) {
      log('已确认 jar 内嵌的 web/index.html 为最新 dist。');
    }
  }

  // 2) 种子会话
  log(`准备种子会话 → ${WORKDIR}`);
  const seedLog = path.join(CACHE, 'seed.log');
  const sessionsDir = path.join(WORKDIR, '.mewcode', 'sessions');
  let seedLine = `node "${SEED}" --workdir "${WORKDIR}"`;
  if (opts.fresh || !fs.existsSync(sessionsDir)) seedLine += ' --fresh';
  const sr = runCaught('seed', ROOT, seedLine, seedLog);
  if (fs.existsSync(seedLog)) {
    for (const line of fs.readFileSync(seedLog, 'utf8').split(/\r?\n/)) {
      if (line.trim()) console.log(`  ${line}`);
    }
  }
  if (sr.status !== 0) fail(`种子会话生成失败（exit ${sr.status}）。日志：${seedLog}`);

  // 3) 启动预览服务
  // 注意：本机 JAVA_HOME=D:\develop\jdk 是 Java 17，而 jar 以 Java 21 编译；
  // 不能直接信 JAVA_HOME，必须选 21+ 的运行时，否则会报 UnsupportedClassVersionError (class file 65.0)。
  const jv = resolveJava(21);
  const java = jv.exe;
  log(`Java 运行时：${java}（Java ${jv.ver}）`);
  try { fs.rmSync(logFile, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(errFile, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(stateFile, { force: true }); } catch { /* ignore */ }

  const childArgs = ['-jar', JAR, `--remote=${port}`, CONFIG];
  log(`启动预览服务：java -jar mewcode.jar --remote=${port} <config>（WorkingDirectory=${WORKDIR}）…`);
  const outFd = fs.openSync(logFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  let child;
  try {
    child = spawn(java, childArgs, {
      cwd: WORKDIR,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
      env: { ...process.env, MEWCODE_CONFIG: CONFIG },
    });
  } catch (e) {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    fail(`无法启动 java：${e.message}`);
  }
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  let spawnError = null;
  child.on('error', (e) => { spawnError = e; });
  child.unref();
  const pid = child.pid;
  if (!pid) fail(`java 进程启动失败${spawnError ? `：${spawnError.message}` : ''}。`);
  log(`java 已启动（PID ${pid}），等待 token 与 /healthz…`);

  // 4) 轮询日志取 token
  const deadline = Date.now() + opts.wait * 1000;
  let token = null;
  let url = null;
  let exited = false;
  while (Date.now() < deadline) {
    await sleep(400);
    if (!isAlive(pid)) { exited = true; break; }
    let text = '';
    for (const f of [logFile, errFile]) {
      try { if (fs.existsSync(f)) text += fs.readFileSync(f, 'utf8'); } catch { /* ignore */ }
    }
    if (!url) {
      const m = text.match(/Remote UI:\s*(http:\/\/[^\s]+)/);
      if (m) url = m[1];
    }
    if (!token) {
      const m = text.match(/token=([0-9a-fA-F]+)/);
      if (m) token = m[1];
    }
    if (token && url) break;
  }
  if (exited || !token) {
    showTail(logFile, 30, 'stdout');
    showTail(errFile, 30, 'stderr');
    if (isAlive(pid)) killPid(pid);
    fail(`预览服务未能在 ${opts.wait} 秒内打印 token（进程已退出=${exited}）。日志：${logFile} / ${errFile}`);
  }
  const base = `http://127.0.0.1:${port}`;

  // 5) 等 /healthz 200
  let healthy = false;
  const healthDeadline = Date.now() + 30000;
  while (Date.now() < healthDeadline) {
    if (!isAlive(pid)) break;
    try {
      const resp = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (resp.status === 200) { healthy = true; break; }
    } catch { /* retry */ }
    await sleep(400);
  }
  if (!healthy) {
    showTail(logFile, 30, 'stdout');
    showTail(errFile, 30, 'stderr');
    if (isAlive(pid)) killPid(pid);
    fail(`预览服务未能在 30 秒内通过 /healthz 检查。日志：${logFile}`);
  }

  // 6) 冒烟校验 / 与 /sessions
  try {
    const resp = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) });
    if (resp.status !== 200) warn(`GET / 返回 HTTP ${resp.status}`);
    else {
      const html = await resp.text();
      if (!/root|mewcode/i.test(html)) warn('GET / 返回 HTML 但未发现 root 挂载点或 mewcode 字样，请人工确认。');
    }
  } catch (e) {
    warn(`GET / 校验失败：${e.message}`);
  }

  let sessions = [];
  try {
    const resp = await fetch(`${base}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const obj = await resp.json();
    sessions = Array.isArray(obj) ? obj : (Array.isArray(obj.sessions) ? obj.sessions : []);
  } catch (e) {
    showTail(logFile, 20, 'stdout');
    showTail(errFile, 20, 'stderr');
    if (isAlive(pid)) killPid(pid);
    fail(`GET /sessions 校验失败（token 无效或接口异常）：${e.message}`);
  }
  if (sessions.length === 0) {
    warn('/sessions 返回 0 个会话；请检查种子目录是否与服务端 sessions 目录一致。');
  }

  // 7) 状态文件 + 输出
  const urlLight = `${base}/?token=${token}&theme=light`;
  const urlDark = `${base}/?token=${token}&theme=dark`;
  const state = {
    port,
    pid,
    url: `${base}/?token=${token}`,
    token,
    urlLight,
    urlDark,
    logPath: logFile,
    errLogPath: errFile,
    workDir: WORKDIR,
    jarPath: JAR,
    javaPath: java,
    javaVersion: jv.ver,
    sessionCount: sessions.length,
    sessions: sessions.map((s) => ({
      id: s.sessionId,
      title: s.title,
      messageCount: s.messageCount,
      updatedAt: s.updatedAt,
      current: s.current,
    })),
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');

  console.log('');
  console.log(`URL=${base}/?token=${token}`);
  console.log(`URL_LIGHT=${urlLight}`);
  console.log(`URL_DARK=${urlDark}`);
  console.log(`PORT=${port}`);
  console.log(`PID=${pid}`);
  console.log(`TOKEN=${token}`);
  console.log(`LOG=${logFile}`);
  console.log(`STATE=${stateFile}`);
  console.log(`SESSIONS=${sessions.length}`);
  for (const s of sessions) {
    console.log(`  - ${s.sessionId} | ${s.messageCount} 条 | current=${s.current} | ${s.title}`);
  }
  log(`预览服务已就绪（后台运行中）。停止：node scripts/visual/preview.mjs --port ${port} --stop（或 pwsh -NoProfile -File scripts/visual/stop.ps1 -Port ${port}）`);
}

main().catch((e) => {
  console.error(`[preview][error] ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
