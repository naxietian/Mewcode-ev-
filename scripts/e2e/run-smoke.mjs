#!/usr/bin/env node
/**
 * 打包产物冒烟包装器：调用 `scripts/e2e/pkg-smoke.ps1`（Windows PowerShell / pwsh）。
 *
 * 该冒烟**不需要 Electron 窗口**：直接以 win-unpacked 内置 JRE 启动内置 `mewcode.jar --remote=<port>`，
 * 校验 /healthz、/sessions、checkpoints、usage、search、rewind(410 snapshot_expired) 共 5 项。
 * 用于确认「打包后 JRE + jar + REST 路由」这条链路没被 electron-builder 配置破坏。
 *
 * 前置条件：Windows + PowerShell（pwsh 或 powershell.exe）；`cd desktop && npm run pack` 生成
 * `desktop/release/win-unpacked`（或通过 --pkg 指向其他解包目录）。
 *
 * 用法：
 *   node scripts/e2e/run-smoke.mjs
 *   node scripts/e2e/run-smoke.mjs --pkg desktop/release/win-unpacked --port 19300
 *   node scripts/e2e/run-smoke.mjs --keep-logs
 *   node scripts/e2e/run-smoke.mjs --help
 *
 * 退出码：透传 pkg-smoke.ps1（0 通过 / 1 失败）；参数错误 2；找不到 PowerShell 或非 Windows 时 2。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'e2e', 'pkg-smoke.ps1');

const HELP = `mewcode 打包产物冒烟（包装 scripts/e2e/pkg-smoke.ps1）

用 win-unpacked 内置 JRE 启动内置 jar（--remote），验 REST：healthz / sessions /
checkpoints / usage / search / rewind(410 snapshot_expired)。

用法:
  node scripts/e2e/run-smoke.mjs [选项]

选项:
  --pkg <dir>      打包解包目录（默认 desktop/release/win-unpacked）
  --port <n>       后端端口（默认 19300-19399 随机）
  --keep-logs      保留日志/临时文件（默认跑完清理）
  --ps <exe>       指定 PowerShell 可执行文件（默认优先 pwsh，其次 powershell）
  -h, --help       显示本帮助

前置条件:
  Windows；先执行 cd desktop && npm run pack 生成 desktop/release/win-unpacked
  （含 resources/runtime/bin/java.exe 与 resources/mewcode.jar）。

示例:
  node scripts/e2e/run-smoke.mjs
  node scripts/e2e/run-smoke.mjs --pkg desktop/release/win-unpacked --keep-logs

退出码: 0 全部通过；1 断言失败或产物缺失；2 环境/参数问题。
`;

function parseArgs(argv) {
  const opts = { pkg: null, port: null, keepLogs: false, ps: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--pkg':
        opts.pkg = next();
        break;
      case '--port':
        opts.port = Number(next());
        break;
      case '--keep-logs':
        opts.keepLogs = true;
        break;
      case '--ps':
        opts.ps = next();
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

function findPowerShell(preferred) {
  const candidates = preferred ? [preferred] : process.platform === 'win32' ? ['pwsh', 'powershell'] : ['pwsh'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
      stdio: 'ignore',
      timeout: 15_000,
    });
    if (probe.status === 0) return cmd;
  }
  return null;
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
  if (!fs.existsSync(SCRIPT)) {
    console.error(`找不到 ${path.relative(REPO, SCRIPT)}`);
    process.exit(2);
  }
  if (opts.port !== null && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
    console.error(`非法端口: ${opts.port}`);
    process.exit(2);
  }
  const ps = findPowerShell(opts.ps);
  if (!ps) {
    console.error('找不到 PowerShell（pwsh 或 powershell.exe）。该冒烟仅支持 Windows + PowerShell。');
    process.exit(2);
  }
  const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT];
  if (opts.pkg) psArgs.push('-Pkg', path.resolve(REPO, opts.pkg));
  if (opts.port !== null) psArgs.push('-Port', String(opts.port));
  if (opts.keepLogs) psArgs.push('-KeepLogs');
  console.log(`[run-smoke] ${ps} ${psArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
  const result = spawnSync(ps, psArgs, { cwd: REPO, stdio: 'inherit' });
  if (result.error) {
    console.error(`[run-smoke] 启动 PowerShell 失败: ${result.error.message}`);
    process.exit(2);
  }
  process.exit(result.status === null ? 1 : result.status);
}

main();
