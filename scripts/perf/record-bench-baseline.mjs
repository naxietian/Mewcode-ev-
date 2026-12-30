#!/usr/bin/env node
/**
 * 运行前端的 Vitest 基准（src/lib/virtualTimeline.bench.ts），并把结果整理成
 * `scripts/perf/baseline.json`（机器相关，仅作回归参考，不设 CI 硬门禁）。
 *
 * 用法：
 *   node scripts/perf/record-bench-baseline.mjs                 # 跑基准并更新 scripts/perf/baseline.json
 *   node scripts/perf/record-bench-baseline.mjs --out x.json    # 写到其它路径
 *   node scripts/perf/record-bench-baseline.mjs --raw           # 额外保留 Vitest 原始 JSON（.cache/perf/bench-raw.json）
 *   node scripts/perf/record-bench-baseline.mjs --help
 *
 * 说明：
 * - 需要 frontend/node_modules 已安装（`cd frontend && npm ci`）。
 * - 基准结果波动与机器负载相关（本机跑分请关闭其它重负载程序；连续跑两次取中位数更稳）。
 * - baseline.json 字段：meta（时间/机器/版本）+ benchmarks[]（suite、name、hz=次/秒、meanMs、medianMs、p99Ms、rmePct、samples）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FRONTEND = path.join(ROOT, 'frontend');
const IS_WIN = process.platform === 'win32';

const HELP = `用法: node scripts/perf/record-bench-baseline.mjs [选项]

选项:
  --out <file>   保存汇总基线的路径（默认 scripts/perf/baseline.json）
  --raw          在 .cache/perf/bench-raw.json 保留 Vitest 原始 JSON
  -h, --help     显示本帮助

示例:
  node scripts/perf/record-bench-baseline.mjs
  node scripts/perf/record-bench-baseline.mjs --raw
  npm run bench --prefix frontend          # 只看控制台表格，不落盘
`;

function parseArgs(argv) {
  const opts = { out: path.join(ROOT, 'scripts', 'perf', 'baseline.json'), raw: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      console.log(HELP);
      process.exit(0);
    } else if (a === '--raw') {
      opts.raw = true;
    } else if (a === '--out') {
      const v = argv[++i];
      if (!v) {
        console.error('错误: --out 需要一个文件路径');
        process.exit(2);
      }
      opts.out = path.resolve(process.cwd(), v);
    } else {
      console.error(`错误: 未知参数 ${a}（--help 查看用法）`);
      process.exit(2);
    }
  }
  return opts;
}

function winQuote(arg) {
  if (/^[A-Za-z0-9_./:=@*+,\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function runBench(rawPath) {
  const args = ['run', 'bench', '--', '--reporter=json', `--outputFile=${rawPath}`];
  const opts = { cwd: FRONTEND, encoding: 'utf8', timeout: 10 * 60 * 1000 };
  const res = IS_WIN
    ? spawnSync(['npm', ...args].map(winQuote).join(' '), { ...opts, shell: true })
    : spawnSync('npm', args, opts);
  if (res.error) throw res.error;
  if (res.status !== 0) {
    process.stderr.write(res.stdout || '');
    process.stderr.write(res.stderr || '');
    throw new Error(`基准运行失败（退出码 ${res.status}）`);
  }
}

function round(n, digits) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function readVitestVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(FRONTEND, 'node_modules', 'vitest', 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

function summarize(raw) {
  const benchmarks = [];
  for (const file of raw.testResults || []) {
    for (const ar of file.assertionResults || []) {
      for (const bench of ar.benchmarks || []) {
        for (const task of bench.tasks || []) {
          benchmarks.push({
            suite: (ar.ancestorTitles || []).join(' > '),
            name: task.name,
            hz: round(task.throughput?.mean ?? 0, 1),
            meanMs: round(task.latency?.mean ?? 0, 4),
            medianMs: round(task.latency?.p50 ?? 0, 4),
            p99Ms: round(task.latency?.p99 ?? 0, 4),
            rmePct: round(task.latency?.rme ?? 0, 2),
            samples: task.latency?.samplesCount ?? 0,
          });
        }
      }
    }
  }
  return benchmarks;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(FRONTEND, 'node_modules', 'vitest'))) {
    console.error('错误: 未找到 frontend/node_modules/vitest，请先执行 `cd frontend && npm ci`');
    process.exit(1);
  }

  const rawDir = path.join(ROOT, '.cache', 'perf');
  fs.mkdirSync(rawDir, { recursive: true });
  const rawPath = opts.raw
    ? path.join(rawDir, 'bench-raw.json')
    : path.join(os.tmpdir(), `mewcode-bench-${process.pid}-${Date.now()}.json`);

  console.log(`运行基准：cd frontend && npm run bench（原始结果 → ${path.relative(ROOT, rawPath)}）...`);
  const started = Date.now();
  runBench(rawPath);
  const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
  if (!opts.raw) fs.rmSync(rawPath, { force: true });

  const benchmarks = summarize(raw);
  if (benchmarks.length === 0) {
    console.error('错误: 基准结果中没有 benchmarks（检查 src/lib/virtualTimeline.bench.ts 是否被收集）');
    process.exit(1);
  }

  const cpu = os.cpus()[0];
  const report = {
    schema: 1,
    meta: {
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      cpu: cpu ? `${cpu.model} (${os.cpus().length} 逻辑核)` : 'unknown',
      totalMemGiB: round(os.totalmem() / 1024 ** 3, 1),
      vitest: readVitestVersion(),
      command: 'cd frontend && npm run bench -- --reporter=json',
      note: '机器相关基线，仅作回归参考；不设 CI 硬门禁。同一机器重跑波动通常在 ±10% 内。',
      durationSec: round((Date.now() - started) / 1000, 1),
      benchmarkCount: benchmarks.length,
    },
    benchmarks,
  };

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const pad = (s, n) => String(s).padEnd(n);
  console.log('');
  console.log(`${pad('基准', 46)} ${pad('hz', 12)} ${pad('mean(ms)', 10)} ${pad('p99(ms)', 9)} ${pad('rme', 7)} samples`);
  for (const b of benchmarks) {
    console.log(
      `${pad(b.name.slice(0, 44), 46)} ${pad(b.hz, 12)} ${pad(b.meanMs, 10)} ${pad(b.p99Ms, 9)} ${pad(`${b.rmePct}%`, 7)} ${b.samples}`,
    );
  }
  console.log('');
  console.log(`已写入 ${path.relative(ROOT, opts.out)}（${benchmarks.length} 项，耗时 ${report.meta.durationSec}s）`);
}

main();
