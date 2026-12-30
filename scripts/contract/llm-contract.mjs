#!/usr/bin/env node
/**
 * 真实模型契约测试（LLM contract test）：
 * 用真实 provider 跑一次非交互 `-p` 端到端链路，验证「配置 → HTTP 协议客户端 →
 * 流式解析 → PrintMode stream-json 事件 → 退出码」整条契约没有回归。
 *
 * 它不替代单元测试（JUnit / Vitest 里都是 mock SSE），而是补上「真实服务端返回格式」
 * 这一层无法 mock 的验证：换 provider、升级模型、改协议客户端后手动/发版前跑一次。
 *
 * 用法：
 *   MEWCODE_CONTRACT_BASE_URL=https://.../v1 \
 *   MEWCODE_CONTRACT_API_KEY=sk-... \
 *   MEWCODE_CONTRACT_MODEL=deepseek-chat \
 *   node scripts/contract/llm-contract.mjs
 *
 * 环境变量：
 *   MEWCODE_CONTRACT_BASE_URL  必填。与 provider 的 base_url 一致（openai-compat 通常带 /v1；
 *                              anthropic 填 https://api.anthropic.com）。
 *   MEWCODE_CONTRACT_API_KEY   必填。只写入临时 config.yaml，不打印、不落库，结束后删除。
 *   MEWCODE_CONTRACT_MODEL     必填。实际请求的模型名。
 *   MEWCODE_CONTRACT_PROTOCOL  可选。anthropic | openai | openai-compat，默认 openai-compat。
 *   MEWCODE_CONTRACT_JAR       可选。jar 路径；默认自动找 build/libs/mewcode*.jar。
 *   MEWCODE_CONTRACT_PROMPT    可选。提示词，默认 "Reply with exactly: OK"。
 *   MEWCODE_CONTRACT_EXPECT    可选。期望最终结果包含的子串，默认 "OK"。
 *   MEWCODE_CONTRACT_TIMEOUT_MS 可选。进程超时毫秒，默认 180000（3 分钟）。
 *   MEWCODE_CONTRACT_KEEP=1    可选。保留临时目录（失败排查用）。
 *
 * 退出码：0 通过，或缺少必填环境变量时 SKIP（仍为 0，方便本地/CI 安全跳过）；
 *         1 契约校验失败（退出码/输出/error 事件/jar 缺失）；2 参数或配置错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_WIN = process.platform === 'win32';
const VALID_PROTOCOLS = ['anthropic', 'openai', 'openai-compat'];
const DEFAULT_PROTOCOL = 'openai-compat';
const DEFAULT_PROMPT = 'Reply with exactly: OK';
const DEFAULT_EXPECT = 'OK';
const DEFAULT_TIMEOUT_MS = 180_000;

const HELP = `mewcode 真实模型契约测试

用法:
  MEWCODE_CONTRACT_BASE_URL=<url> MEWCODE_CONTRACT_API_KEY=<key> MEWCODE_CONTRACT_MODEL=<model> \\
    node scripts/contract/llm-contract.mjs [选项]

选项:
  --jar <path>        指定可执行 fat jar（默认 build/libs/mewcode*.jar，可用 MEWCODE_CONTRACT_JAR）
  --report <path>     把本次结果写成 JSON（不含 API key；适合 CI artifact）
  --keep              保留临时目录（等同 MEWCODE_CONTRACT_KEEP=1）
  --verbose           透传 java 进程 stdout/stderr 与配置路径（调试用）
  -h, --help          显示本帮助

环境变量:
  MEWCODE_CONTRACT_BASE_URL   （必填）provider base_url
  MEWCODE_CONTRACT_API_KEY    （必填）API key，仅写入临时 config.yaml
  MEWCODE_CONTRACT_MODEL      （必填）模型名
  MEWCODE_CONTRACT_PROTOCOL   （可选）anthropic | openai | openai-compat，默认 ${DEFAULT_PROTOCOL}
  MEWCODE_CONTRACT_PROMPT     （可选）提示词，默认 "${DEFAULT_PROMPT}"
  MEWCODE_CONTRACT_EXPECT     （可选）期望输出包含的子串，默认 "${DEFAULT_EXPECT}"
  MEWCODE_CONTRACT_TIMEOUT_MS （可选）超时毫秒，默认 ${DEFAULT_TIMEOUT_MS}
  MEWCODE_CONTRACT_JAR        （可选）jar 路径
  MEWCODE_CONTRACT_KEEP       （可选）设为 1 保留临时目录

校验项:
  1. java 进程退出码为 0；
  2. stream-json 事件流里存在 type=result 事件，且 result 文本包含期望子串（默认 OK）；
  3. 事件流里没有 type=error 事件。

缺少必填环境变量时打印 SKIP 并以 0 退出（未配置真实模型服务不算失败）。
详细说明见 scripts/contract/README.md。
`;

function parseArgs(argv) {
  const opts = { jar: null, report: null, keep: false, verbose: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--jar':
        opts.jar = next();
        break;
      case '--report':
        opts.report = next();
        break;
      case '--keep':
        opts.keep = true;
        break;
      case '--verbose':
        opts.verbose = true;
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

function makePainter() {
  const enabled = !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return { bold: wrap('1'), dim: wrap('2'), red: wrap('31'), green: wrap('32'), yellow: wrap('33'), cyan: wrap('36') };
}

/** YAML 双引号标量：JSON 字符串即合法的 YAML 双引号标量，可安全承载 URL / key / 模型名。 */
function yamlString(value) {
  return JSON.stringify(String(value));
}

function buildConfigYaml({ protocol, baseUrl, apiKey, model }) {
  return [
    '# 由 scripts/contract/llm-contract.mjs 生成的临时配置（真实模型契约测试）。',
    '# 该文件位于临时目录，测试结束即删除；请勿提交到仓库。',
    'providers:',
    '  - name: "contract"',
    `    protocol: ${protocol}`,
    `    base_url: ${yamlString(baseUrl)}`,
    `    model: ${yamlString(model)}`,
    `    api_key: ${yamlString(apiKey)}`,
    '    thinking: false',
    'permission_mode: bypassPermissions',
    'enable_subagents: false',
    'enable_coordinator_mode: false',
    'enable_fork: false',
    'mcp_servers: []',
    '',
  ].join('\n');
}

/** 找到可执行的 fat jar：优先 build/libs/mewcode.jar，其次其它 mewcode*.jar（排除 sources/javadoc/original）。 */
function findJar(explicitJar) {
  if (explicitJar || process.env.MEWCODE_CONTRACT_JAR) {
    const p = path.resolve(ROOT, explicitJar || process.env.MEWCODE_CONTRACT_JAR);
    if (!existsSync(p)) throw new Error(`指定的 jar 不存在: ${p}`);
    return p;
  }
  const libsDir = path.join(ROOT, 'build', 'libs');
  if (!existsSync(libsDir)) {
    throw new Error(`未找到 ${path.relative(ROOT, libsDir)}；请先执行 ./gradlew shadowJar 构建 fat jar`);
  }
  const jars = readdirSync(libsDir)
    .filter((name) => /^mewcode.*\.jar$/.test(name))
    .filter((name) => !/-(sources|javadoc|original)\.jar$/.test(name))
    .sort((a, b) => {
      if (a === 'mewcode.jar') return -1;
      if (b === 'mewcode.jar') return 1;
      return a.localeCompare(b);
    });
  if (jars.length === 0) {
    throw new Error(`build/libs 下没有 mewcode*.jar；请先执行 ./gradlew shadowJar 构建 fat jar`);
  }
  return path.join(libsDir, jars[0]);
}

/**
 * 解析 stream-json 输出：逐行 JSON。返回 {events, nonJsonLines}。
 * PrintMode 只向 stdout 打 JSON 事件；非 JSON 行（若有）通常是 JVM 警告，保留用于诊断。
 */
function parseEvents(stdout) {
  const events = [];
  const nonJsonLines = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        events.push(JSON.parse(line));
        continue;
      } catch {
        /* fallthrough：当作非 JSON 行 */
      }
    }
    nonJsonLines.push(line);
  }
  return { events, nonJsonLines };
}

/** 根据事件流判定契约是否满足；纯函数便于审阅/回归。 */
function evaluate({ exitCode, signal, error, timedOut, stdout, stderr, expect }) {
  const { events, nonJsonLines } = parseEvents(stdout);
  const errorEvents = events.filter((e) => e && e.type === 'error');
  const resultEvents = events.filter((e) => e && e.type === 'result');
  const resultEvent = resultEvents[resultEvents.length - 1] || null;
  const toolErrorEvents = events.filter((e) => e && e.type === 'tool_result' && e.is_error === true);
  const toolUseEvents = events.filter((e) => e && e.type === 'tool_use');
  const text = typeof resultEvent?.result === 'string' ? resultEvent.result : '';

  const failures = [];
  if (error) failures.push(`无法启动 java 进程: ${error.message}`);
  if (timedOut) failures.push('进程超时被终止');
  if (exitCode !== 0) failures.push(`退出码非 0: ${exitCode}${signal ? `（signal ${signal}）` : ''}`);
  if (errorEvents.length > 0) {
    failures.push(
      `出现 ${errorEvents.length} 个 error 事件: ${errorEvents.map((e) => e.message || JSON.stringify(e)).join(' | ')}`,
    );
  }
  if (!resultEvent) failures.push('事件流中缺少 type=result 事件');
  else if (!text.includes(expect)) {
    failures.push(`result 文本未包含期望子串 ${JSON.stringify(expect)}；实际: ${JSON.stringify(text.slice(0, 300))}`);
  }
  return {
    ok: failures.length === 0,
    failures,
    events,
    nonJsonLines,
    errorEvents,
    resultEvent,
    resultText: text,
    toolUseEvents,
    toolErrorEvents,
  };
}

function truncate(text, max = 2000) {
  const s = String(text || '');
  return s.length <= max ? s : `${s.slice(0, max)}…（截断，共 ${s.length} 字符）`;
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
  const paint = makePainter();

  // ── 环境变量 ──
  const env = {
    baseUrl: (process.env.MEWCODE_CONTRACT_BASE_URL || '').trim(),
    apiKey: (process.env.MEWCODE_CONTRACT_API_KEY || '').trim(),
    model: (process.env.MEWCODE_CONTRACT_MODEL || '').trim(),
    protocol: (process.env.MEWCODE_CONTRACT_PROTOCOL || DEFAULT_PROTOCOL).trim(),
    prompt: process.env.MEWCODE_CONTRACT_PROMPT || DEFAULT_PROMPT,
    expect: process.env.MEWCODE_CONTRACT_EXPECT ?? DEFAULT_EXPECT,
    timeoutMs: Number(process.env.MEWCODE_CONTRACT_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
    keep: opts.keep || process.env.MEWCODE_CONTRACT_KEEP === '1',
  };
  const missing = [
    ['MEWCODE_CONTRACT_BASE_URL', env.baseUrl],
    ['MEWCODE_CONTRACT_API_KEY', env.apiKey],
    ['MEWCODE_CONTRACT_MODEL', env.model],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    console.log(paint.yellow('SKIP'), `真实模型契约测试未运行：缺少环境变量 ${missing.join('、')}。`);
    console.log(paint.dim('  配置后重跑，例如：'));
    console.log(
      paint.dim(
        '  MEWCODE_CONTRACT_BASE_URL=https://api.example.com/v1 MEWCODE_CONTRACT_API_KEY=sk-xxx MEWCODE_CONTRACT_MODEL=your-model node scripts/contract/llm-contract.mjs',
      ),
    );
    console.log(paint.dim('  说明见 scripts/contract/README.md（未配置真实模型服务时返回 0，不阻塞本地/CI）。'));
    process.exit(0);
  }
  if (!VALID_PROTOCOLS.includes(env.protocol)) {
    console.error(`MEWCODE_CONTRACT_PROTOCOL 非法: ${JSON.stringify(env.protocol)}（可选: ${VALID_PROTOCOLS.join(', ')}）`);
    process.exit(2);
  }
  if (!Number.isFinite(env.timeoutMs) || env.timeoutMs <= 0) {
    console.error(`MEWCODE_CONTRACT_TIMEOUT_MS 必须是正数，收到: ${process.env.MEWCODE_CONTRACT_TIMEOUT_MS}`);
    process.exit(2);
  }

  // ── 定位 jar ──
  let jar;
  try {
    jar = findJar(opts.jar);
  } catch (error) {
    console.error(paint.red(`契约测试失败: ${error.message}`));
    process.exit(1);
  }

  // ── 临时目录 + config.yaml + 干净工作目录 ──
  // 用临时目录作为 cwd，避免读到仓库的 CLAUDE.md/AGENTS.md/记忆，也不在仓库留下会话文件。
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'mewcode-contract-'));
  const workDir = path.join(tempDir, 'work');
  mkdirSync(workDir, { recursive: true });
  const configPath = path.join(tempDir, 'config.yaml');
  writeFileSync(configPath, buildConfigYaml(env), 'utf8');

  const args = ['-jar', jar, '-p', env.prompt, '--output-format', 'stream-json', configPath];
  const displayCmd = ['java', '-jar', jar, '-p', JSON.stringify(env.prompt), '--output-format', 'stream-json', configPath].join(' ');
  const started = Date.now();
  if (opts.verbose) console.log(paint.dim(`$ ${displayCmd}\n  cwd=${workDir}`));

  let result;
  let timedOut = false;
  try {
    result = spawnSync('java', args, {
      cwd: workDir,
      encoding: 'utf8',
      timeout: env.timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      env: process.env,
    });
    if (result.error && result.error.code === 'ETIMEDOUT') timedOut = true;
  } catch (error) {
    result = { error, status: null, signal: null, stdout: '', stderr: '' };
  }
  const durationMs = Date.now() - started;

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  const evaluation = evaluate({
    exitCode: result.status,
    signal: result.signal,
    error: result.error && !timedOut ? result.error : null,
    timedOut,
    stdout,
    stderr,
    expect: env.expect,
  });

  // ── 输出 ──
  const host = (() => {
    try {
      return new URL(env.baseUrl).host;
    } catch {
      return env.baseUrl;
    }
  })();
  console.log(
    paint.bold(`mewcode 真实模型契约测试`) +
      paint.dim(` · protocol=${env.protocol} · model=${env.model} · host=${host} · jar=${path.relative(ROOT, jar)}`),
  );
  if (opts.verbose) {
    for (const e of evaluation.events) console.log(paint.dim(`  event: ${JSON.stringify(e).slice(0, 400)}`));
    for (const line of evaluation.nonJsonLines.slice(0, 20)) console.log(paint.dim(`  stdout(non-json): ${line}`));
  }

  const resultSummary = {
    ok: evaluation.ok,
    protocol: env.protocol,
    model: env.model,
    baseUrlHost: host,
    jar: path.relative(ROOT, jar),
    prompt: env.prompt,
    expect: env.expect,
    exitCode: result.status,
    signal: result.signal || null,
    timedOut,
    durationMs,
    resultText: evaluation.resultText,
    resultTruncated: evaluation.resultText.length > 2000,
    numTurns: evaluation.resultEvent?.num_turns ?? null,
    usage: evaluation.resultEvent?.usage ?? null,
    toolCalls: evaluation.toolUseEvents.map((e) => e.tool_name),
    toolErrorCount: evaluation.toolErrorEvents.length,
    errorEvents: evaluation.errorEvents,
    eventCount: evaluation.events.length,
    nonJsonLineCount: evaluation.nonJsonLines.length,
    failures: evaluation.failures,
    timestamp: new Date().toISOString(),
  };

  if (opts.report) {
    const reportPath = path.resolve(ROOT, opts.report);
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(resultSummary, null, 2)}\n`, 'utf8');
    console.log(paint.dim(`  报告已写入: ${path.relative(ROOT, reportPath)}`));
  }

  if (evaluation.ok) {
    const turns = resultSummary.numTurns ?? '?';
    const usage = resultSummary.usage
      ? `tokens in=${resultSummary.usage.input_tokens} out=${resultSummary.usage.output_tokens}`
      : 'tokens n/a';
    console.log(
      `${paint.green('✔ PASS')} 契约满足：exit=0 · result 含 ${JSON.stringify(env.expect)} · 无 error 事件 ` +
        paint.dim(`(${durationMs}ms · ${evaluation.events.length} 个事件 · ${turns} turns · ${usage} · 工具调用 ${resultSummary.toolCalls.length})`),
    );
    console.log(paint.dim(`  结果: ${JSON.stringify(truncate(evaluation.resultText, 200))}`));
  } else {
    console.log(paint.red(`✘ FAIL`) + ` 契约未满足（${durationMs}ms）:`);
    for (const f of evaluation.failures) console.log(paint.red(`  - ${f}`));
    if (evaluation.resultText) console.log(paint.dim(`  result: ${JSON.stringify(truncate(evaluation.resultText, 500))}`));
    if (evaluation.nonJsonLines.length > 0) {
      console.log(paint.dim(`  stdout 非 JSON 行（${evaluation.nonJsonLines.length}）:`));
      for (const line of evaluation.nonJsonLines.slice(0, 10)) console.log(paint.dim(`    ${line.slice(0, 300)}`));
    }
    if (stderr.trim()) {
      console.log(paint.dim('  stderr（末尾 25 行）:'));
      for (const line of stderr.trimEnd().split(/\r?\n/).slice(-25)) console.log(paint.dim(`    ${line}`));
    }
    if (!stdout.trim()) console.log(paint.dim('  stdout 为空'));
  }

  if (env.keep) {
    console.log(paint.dim(`  已保留临时目录: ${tempDir}（config.yaml 含 API key，排查后请手动删除）`));
  } else {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
  process.exit(evaluation.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
