#!/usr/bin/env node
/**
 * 统一本地 QA 编排：一条命令跑后端（Gradle/JUnit）、前端（tsc + Vitest + Vite build）、
 * 桌面端（tsc + Vitest）。跨平台（Windows / macOS / Linux），零第三方依赖。
 *
 * 用法：
 *   node scripts/qa.mjs                 # 全量：后端测试 + 前端 typecheck/test/build + 桌面 typecheck/test
 *   node scripts/qa.mjs --fast          # 快速冒烟：后端/前端代表性测试子集 + 桌面全量，不构建
 *   node scripts/qa.mjs --coverage      # 前端改用 test:coverage（带 v8 覆盖率与阈值）
 *   node scripts/qa.mjs --no-backend    # 只跑前端 + 桌面（--no-frontend / --no-desktop 同理）
 *   node scripts/qa.mjs --help          # 查看全部选项
 *
 * 退出码：0 全部通过；1 有步骤失败；2 参数错误。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const DEFAULT_TIMEOUT_SEC = 1800;

// ── 参数解析 ─────────────────────────────────────────────────────────────
const HELP = `mewcode 本地 QA 编排（跨平台）

用法:
  node scripts/qa.mjs [选项]

选项:
  --fast                快速冒烟：后端/前端只跑代表性测试子集，跳过 tsc 与构建（桌面全量仍跑）
  --coverage            前端测试使用覆盖率模式（npm run test:coverage，含阈值检查）；--fast 下忽略
  --no-backend          跳过后端（Gradle）步骤
  --no-frontend         跳过前端步骤
  --no-desktop          跳过桌面端步骤
  --no-build            跳过前端生产构建（vite build）
  --bail                首个步骤失败后立即停止（默认跑完所有步骤再汇总）
  --quiet               不实时透传子进程输出，仅失败时打印末尾日志
  --timeout <sec>       单步超时秒数（默认 ${DEFAULT_TIMEOUT_SEC}；0 表示不限时）
  --list                只打印将要执行的步骤，不执行
  --color / --no-color  强制开启/关闭彩色输出（默认跟随 TTY 与 NO_COLOR）
  -h, --help            显示本帮助

示例:
  node scripts/qa.mjs --fast
  node scripts/qa.mjs --no-backend --coverage
  node scripts/qa.mjs --no-frontend --no-desktop --no-build

说明:
  - 后端：./gradlew test（Windows 用 gradlew.bat；POSIX 用 bash ./gradlew，避免执行位缺失）
  - 前端：npx tsc --noEmit、npm test（或 npm run test:coverage）、npm run build
  - 桌面：npm run typecheck、npm test
  - 工作目录固定在仓库根；各子步骤在对应子包目录执行。
  - 覆盖率基线/阈值见 docs/testing.md；CI 工作流见 .github/workflows/ci.yml。
`;

const FAST_BACKEND_TESTS = [
  'com.mewcode.config.*',
  'com.mewcode.memory.InstructionLoaderTest',
  'com.mewcode.print.PrintModeToolFilterTest',
];
const FAST_FRONTEND_TESTS = [
  'src/lib/base64.test.ts',
  'src/lib/prefs.test.ts',
  'src/components/toolGrouping.test.ts',
  'src/perf/virtual-timeline.test.tsx',
];

function parseArgs(argv) {
  const opts = {
    fast: false,
    coverage: false,
    backend: true,
    frontend: true,
    desktop: true,
    build: true,
    bail: false,
    quiet: false,
    color: undefined,
    timeout: DEFAULT_TIMEOUT_SEC,
    list: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--fast':
        opts.fast = true;
        break;
      case '--coverage':
        opts.coverage = true;
        break;
      case '--backend':
        opts.backend = true;
        break;
      case '--no-backend':
        opts.backend = false;
        break;
      case '--frontend':
        opts.frontend = true;
        break;
      case '--no-frontend':
        opts.frontend = false;
        break;
      case '--desktop':
        opts.desktop = true;
        break;
      case '--no-desktop':
        opts.desktop = false;
        break;
      case '--no-build':
        opts.build = false;
        break;
      case '--bail':
        opts.bail = true;
        break;
      case '--quiet':
      case '-q':
        opts.quiet = true;
        break;
      case '--color':
        opts.color = true;
        break;
      case '--no-color':
        opts.color = false;
        break;
      case '--timeout': {
        const raw = next();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) throw new Error(`--timeout 需要非负数字，收到: ${raw}`);
        opts.timeout = value;
        break;
      }
      case '--list':
        opts.list = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        if (arg.startsWith('--timeout=')) {
          const value = Number(arg.slice('--timeout='.length));
          if (!Number.isFinite(value) || value < 0) throw new Error(`--timeout 需要非负数字，收到: ${arg}`);
          opts.timeout = value;
        } else {
          throw new Error(`未知选项: ${arg}`);
        }
    }
  }
  return opts;
}

// ── 步骤定义 ─────────────────────────────────────────────────────────────
function gradleCmd(args) {
  // 仓库里 gradlew 的 git mode 是 100644，POSIX 上直接用 ./gradlew 会 Permission denied；
  // 用 bash 显式执行脚本，避免要求用户先 chmod。
  return IS_WIN ? { cmd: 'gradlew.bat', args } : { cmd: 'bash', args: ['./gradlew', ...args] };
}

function frontendTestArgs(opts) {
  if (opts.fast) return ['vitest', 'run', ...FAST_FRONTEND_TESTS];
  return opts.coverage ? ['run', 'test:coverage'] : ['test'];
}

function buildPlan(opts) {
  const plan = [];
  if (opts.backend) {
    if (opts.fast) {
      const tests = FAST_BACKEND_TESTS.flatMap((t) => ['--tests', t]);
      plan.push({
        group: 'backend',
        name: 'gradle fast tests',
        cwd: ROOT,
        ...gradleCmd(['test', '--console=plain', ...tests]),
      });
    } else {
      plan.push({
        group: 'backend',
        name: 'gradle test',
        cwd: ROOT,
        ...gradleCmd(['test', '--console=plain']),
      });
    }
  }
  if (opts.frontend) {
    const cwd = path.join(ROOT, 'frontend');
    if (!opts.fast) {
      plan.push({ group: 'frontend', name: 'typecheck', cwd, cmd: 'npx', args: ['tsc', '--noEmit'] });
    }
    if (opts.fast) {
      plan.push({
        group: 'frontend',
        name: 'vitest fast tests',
        cwd,
        cmd: 'npx',
        args: frontendTestArgs(opts),
      });
    } else if (opts.coverage) {
      plan.push({ group: 'frontend', name: 'test (coverage)', cwd, cmd: 'npm', args: ['run', 'test:coverage'] });
    } else {
      plan.push({ group: 'frontend', name: 'test', cwd, cmd: 'npm', args: ['test'] });
    }
    if (opts.build && !opts.fast) {
      plan.push({ group: 'frontend', name: 'build', cwd, cmd: 'npm', args: ['run', 'build'] });
    }
  }
  if (opts.desktop) {
    const cwd = path.join(ROOT, 'desktop');
    plan.push({ group: 'desktop', name: 'typecheck', cwd, cmd: 'npm', args: ['run', 'typecheck'] });
    plan.push({ group: 'desktop', name: 'test', cwd, cmd: 'npm', args: ['test'] });
  }
  return plan;
}

// ── 终端输出 ─────────────────────────────────────────────────────────────
function makePainter(opts) {
  const enabled =
    opts.color === true ||
    (opts.color !== false && process.env.FORCE_COLOR !== '0' && Boolean(process.stdout.isTTY));
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    cyan: wrap('36'),
    enabled,
  };
}

function fmtDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const total = Math.round(ms / 100) / 10;
  if (total < 60) return `${total.toFixed(1)}s`;
  const m = Math.floor(total / 60);
  const s = Math.round((total - m * 60) * 10) / 10;
  return `${m}m${s.toFixed(1)}s`;
}

function winQuote(arg) {
  if (/^[A-Za-z0-9_./:=@*+,\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

// ── 子进程执行 ───────────────────────────────────────────────────────────
let activeChild = null;

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (IS_WIN) {
    // Windows 下 child 可能是 cmd.exe 外壳，需连同子进程树一起结束。
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

function runStep(step, opts, paint) {
  return new Promise((resolve) => {
    const started = Date.now();
    const quiet = opts.quiet;
    let timedOut = false;
    let tail = '';

    const isWinShell = IS_WIN;
    let child;
    if (isWinShell) {
      const cmdline = [step.cmd, ...(step.args || []).map(winQuote)].join(' ');
      child = spawn(cmdline, {
        cwd: step.cwd,
        env: process.env,
        shell: true,
        stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      });
    } else {
      child = spawn(step.cmd, step.args || [], {
        cwd: step.cwd,
        env: process.env,
        shell: false,
        stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      });
    }
    activeChild = child;

    if (quiet) {
      const onData = (chunk) => {
        tail += chunk.toString();
        // 只保留末尾约 16KB，避免长日志占内存。
        if (tail.length > 16384) tail = tail.slice(-16384);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
    }

    let timer = null;
    if (opts.timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, opts.timeout * 1000);
      timer.unref?.();
    }

    const finish = (code, signal, error) => {
      if (timer) clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      const durationMs = Date.now() - started;
      const ok = !error && !timedOut && code === 0;
      if (ok) {
        console.log(`${paint.green('✔ PASS')} ${paint.bold(step.group)} · ${step.name} ${paint.dim(`(${fmtDuration(durationMs)})`)}`);
      } else {
        const detail = error
          ? `spawn error: ${error.message}`
          : timedOut
            ? `timeout after ${opts.timeout}s`
            : `exit code ${code}${signal ? ` (signal ${signal})` : ''}`;
        console.log(`${paint.red('✘ FAIL')} ${paint.bold(step.group)} · ${step.name} ${paint.dim(`(${fmtDuration(durationMs)})`)} — ${detail}`);
        if (quiet && tail.trim()) {
          const lines = tail.trimEnd().split(/\r?\n/);
          const shown = lines.slice(-120);
          if (lines.length > shown.length) {
            console.log(paint.dim(`  … 仅显示最后 ${shown.length} 行（共 ${lines.length} 行）`));
          }
          console.log(paint.dim('  ┌─ 子进程输出 ─'));
          for (const line of shown) console.log(paint.dim('  │ ') + line);
        }
      }
      resolve({ ...step, ok, durationMs, detail: ok ? '' : 'failed' });
    };

    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

// ── 主流程 ───────────────────────────────────────────────────────────────
async function main() {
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
  const paint = makePainter(opts);
  const plan = buildPlan(opts);

  if (opts.list) {
    if (plan.length === 0) {
      console.log('没有启用的步骤（所有套件都被关闭）。');
      process.exit(0);
    }
    for (const [i, step] of plan.entries()) {
      const display = [step.cmd, ...(step.args || [])].join(' ');
      console.log(`${i + 1}. [${step.group}] ${step.name}\n   $ ${display}  (cwd: ${path.relative(ROOT, step.cwd) || '.'})`);
    }
    process.exit(0);
  }

  const startedAt = Date.now();
  console.log(paint.bold(`mewcode QA${opts.fast ? ' · fast' : ''}${opts.coverage && !opts.fast ? ' · coverage' : ''}`));
  console.log(
    paint.dim(
      `套件: 后端=${opts.backend ? 'on' : 'off'} 前端=${opts.frontend ? 'on' : 'off'} 桌面=${opts.desktop ? 'on' : 'off'}` +
        `${opts.fast ? ' · 跳过 typecheck/build' : opts.build ? '' : ' · 跳过前端 build'}` +
        `${opts.coverage && opts.fast ? ' · --fast 下忽略 --coverage' : ''}`,
    ),
  );
  console.log(paint.dim(`仓库: ${ROOT}`));
  console.log('');

  const results = [];
  for (const [i, step] of plan.entries()) {
    console.log(paint.cyan(`▶ [${i + 1}/${plan.length}] ${step.group} · ${step.name}`));
    const result = await runStep(step, opts, paint);
    results.push(result);
    if (!result.ok && opts.bail) {
      console.log(paint.yellow(`--bail 生效：${plan.length - i - 1} 个后续步骤未执行`));
      break;
    }
  }

  const totalMs = Date.now() - startedAt;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  const skippedGroups = [
    !opts.backend ? 'backend' : null,
    !opts.frontend ? 'frontend' : null,
    !opts.desktop ? 'desktop' : null,
  ].filter(Boolean);

  // ── 摘要 ──
  console.log('');
  console.log(paint.bold('──────── QA 摘要 ────────'));
  const nameWidth = Math.max(4, ...results.map((r) => r.name.length));
  const groupWidth = Math.max(7, ...results.map((r) => r.group.length));
  for (const r of results) {
    const status = r.ok ? paint.green('PASS') : paint.red('FAIL');
    console.log(
      `  ${status}  ${r.group.padEnd(groupWidth)}  ${r.name.padEnd(nameWidth)}  ${paint.dim(fmtDuration(r.durationMs))}`,
    );
  }
  for (const g of skippedGroups) {
    console.log(`  ${paint.yellow('SKIP')}  ${g.padEnd(groupWidth)}  ${paint.dim('(已通过 --no-* 关闭)')}`);
  }
  const notRun = plan.length - results.length;
  if (notRun > 0) {
    console.log(`  ${paint.yellow('SKIP')}  ${paint.dim(`${notRun} 个步骤因 --bail 未执行`)}`);
  }
  console.log('');
  const summary = `${passed} 通过 / ${failed.length} 失败${notRun ? ` / ${notRun} 未执行` : ''} · 用时 ${fmtDuration(totalMs)}`;
  if (failed.length === 0) {
    console.log(paint.green(paint.bold(`✔ QA 全部通过：${summary}`)));
  } else {
    console.log(paint.red(paint.bold(`✘ QA 失败：${summary}`)));
    for (const r of failed) console.log(paint.red(`  - ${r.group} · ${r.name}`));
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

process.on('SIGINT', () => {
  if (activeChild) killTree(activeChild);
  console.error('\n已中断（SIGINT）。');
  process.exit(130);
});
process.on('SIGTERM', () => {
  if (activeChild) killTree(activeChild);
  process.exit(143);
});

main();
