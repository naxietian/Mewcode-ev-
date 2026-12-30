#!/usr/bin/env node
/**
 * E2E 用的 OpenAI-compat mock LLM（零依赖，仅 Node 内置 http）。
 *
 * 适配自本机验收脚本 `.cache/verify/r74-mock.mjs`：去掉硬编码路径/端口，日志可选，
 * 保留 E2E 常用场景（工具调用、技能加载、子代理、记忆召回 side-query、普通回声）。
 *
 * 用法：
 *   node scripts/e2e/mock-llm.mjs [--port 19014] [--log build/e2e/mock.log]
 *                                 [--memory-file <name>] [--help]
 *
 * 环境变量：MEWCODE_E2E_MOCK_PORT（--port 未给时生效；默认 19014）。
 *
 * 端点（都挂在同一端口）：
 *   POST /v1/chat/completions   OpenAI Chat Completions 流式 SSE；按最后一条用户任务消息触发场景
 *   GET  /v1/models             返回 mock-model 列表
 *   GET  /__state               {"requests":[...]}，供 E2E 断言服务端看到了什么请求
 *   POST /__reset               清空 requests
 *   GET  /__health              {"ok":true,"port":...}
 *
 * 场景（以最后一条用户任务文本开头匹配；自动跳过 <system-reminder> 与 Query: side-query）：
 *   CALL_BASH          → 调 Bash `echo mewcode-tool-ok`；拿到工具结果后回复 `BASH_RESULT: ...`
 *   CALL_SKILL:<n>     → 调 LoadSkill {name:<n>}；回复 `SKILL_RESULT: ...`
 *   CALL_AGENT:<t>     → 调 Agent {prompt:"Reply with the single word PONG.", subagent_type:<t>}；回复 `AGENT_RESULT: ...`
 *   CALL_AGENT_FORK    → 调 Agent（不带 subagent_type / team_name）；回复 `AGENT_FORK_RESULT: ...`
 *   Query:<...>        → 记忆召回选择器 side-query，直接回 JSON `{"selected_memories":[...]}`
 *   （其他）            → 回声 `已收到：<用户文本前 60 字>`
 *
 * 说明：`--memory-file <name>` 可让 Query: side-query 选中指定记忆文件（E2E 要断言记忆注入时用）；
 * 默认返回空数组，不注入任何记忆。`<n>` / `<t>` 是该场景的额外自定参数（技能名、子代理类型）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HELP = `mewcode E2E OpenAI-compat mock LLM

用法:
  node scripts/e2e/mock-llm.mjs [选项]

选项:
  --port <n>            监听端口（默认 MEWCODE_E2E_MOCK_PORT 或 19014）
  --log <path>          追加写请求日志到文件（默认只输出到 stdout；父进程可重定向）
  --memory-file <name>  记忆召回 side-query 选中的文件名（默认返回空数组）
  -h, --help            显示本帮助

场景（最后一条用户任务文本前缀）:
  CALL_BASH · CALL_SKILL:<name> · CALL_AGENT:<type> · CALL_AGENT_FORK · Query:<...> · 其他=回声
端点:
  POST /v1/chat/completions · GET /v1/models · GET /__state · POST /__reset · GET /__health
`;

function parseArgs(argv) {
  const opts = { port: null, log: null, memoryFile: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--port':
        opts.port = Number(next());
        break;
      case '--log':
        opts.log = next();
        break;
      case '--memory-file':
        opts.memoryFile = next();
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

const LOG_PREFIX = '[mock-llm]';
const logFile = { path: null };
const log = (message) => {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(`${LOG_PREFIX} ${message}`);
  if (logFile.path) {
    try {
      fs.mkdirSync(path.dirname(logFile.path), { recursive: true });
      fs.appendFileSync(logFile.path, `${line}\n`);
    } catch {
      /* 日志写失败不影响 mock 行为 */
    }
  }
};

const sseHead = (res) =>
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

/** 一次性返回一个工具调用回合（finish_reason=tool_calls）。 */
function sendToolCall(res, id, name, args) {
  sseHead(res);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

/** 把文本分两段、间隔 40ms 推出去，模拟真实流式输出。 */
function sendText(res, text) {
  sseHead(res);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`);
  const pieces = [text.slice(0, 8), text.slice(8)];
  let i = 0;
  const timer = setInterval(() => {
    if (i < pieces.length) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pieces[i] } }] })}\n\n`);
      i += 1;
    } else {
      clearInterval(timer);
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }, 40);
}

/** 取消息文本；content 可能是字符串或多模态分块数组。 */
function msgText(m) {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    let s = '';
    for (const p of m.content) if (p && p.type === 'text') s += String(p.text || '');
    return s;
  }
  return '';
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${LOG_PREFIX} 参数错误: ${error.message}\n`);
    console.error(HELP);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }
  const port = Number(opts.port ?? process.env.MEWCODE_E2E_MOCK_PORT ?? 19014);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`${LOG_PREFIX} 非法端口: ${opts.port ?? process.env.MEWCODE_E2E_MOCK_PORT}`);
    process.exit(2);
  }
  logFile.path = opts.log ? path.resolve(opts.log) : null;
  if (logFile.path) {
    fs.mkdirSync(path.dirname(logFile.path), { recursive: true });
    fs.writeFileSync(logFile.path, '', 'utf8');
  }
  const state = { requests: [] };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url || '/';
      if (url.startsWith('/__health')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, port }));
        return;
      }
      if (url.startsWith('/__state')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state));
        return;
      }
      if (url.startsWith('/__reset')) {
        state.requests.length = 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
        return;
      }
      if (url.endsWith('/chat/completions')) {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          /* 保持空请求体，走默认回声 */
        }
        const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
        const lastUserIdx = msgs.map((m) => m.role).lastIndexOf('user');
        const rawUserText = msgText(msgs[lastUserIdx]);
        // 任务用户消息：跳过 <system-reminder>（LTM / 记忆召回 / MCP 指令）与记忆召回选择器 side-query
        let taskIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i].role !== 'user') continue;
          const t = msgText(msgs[i]);
          if (t.startsWith('<system-reminder>') || t.startsWith('Query:')) continue;
          taskIdx = i;
          break;
        }
        const text = taskIdx >= 0 ? msgText(msgs[taskIdx]) : '';
        const tools = taskIdx >= 0 ? msgs.slice(taskIdx + 1).filter((m) => m.role === 'tool') : [];
        const n = tools.length;
        const lastTool = n > 0 ? String(tools[n - 1].content || '') : '';
        const toolNames = Array.isArray(parsed.tools)
          ? parsed.tools.map((t) => t && t.function && t.function.name).filter(Boolean)
          : [];
        const entry = {
          n: state.requests.length + 1,
          text: text.slice(0, 300),
          rawUser: rawUserText.slice(0, 120),
          tools: n,
          lastTool: lastTool.slice(0, 300),
          toolNames,
          model: parsed.model,
        };
        state.requests.push(entry);
        log(
          `req#${entry.n} tools=${n} model=${entry.model} text=${JSON.stringify(entry.text.slice(0, 80))} raw=${JSON.stringify(
            entry.rawUser.slice(0, 40),
          ).slice(0, 80)}`,
        );

        // 记忆召回选择器 side-query：直接回 JSON，避免被当成任务消息
        if (rawUserText.startsWith('Query:')) {
          sseHead(res);
          const picked = opts.memoryFile ? [opts.memoryFile] : [];
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify({ selected_memories: picked }) } }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (text.startsWith('CALL_BASH')) {
          if (n === 0) sendToolCall(res, `call_bash_${entry.n}`, 'Bash', { command: 'echo mewcode-tool-ok' });
          else sendText(res, `BASH_RESULT: ${lastTool.replace(/\s+/g, ' ').slice(0, 240)}`);
          return;
        }
        if (text.startsWith('CALL_SKILL:')) {
          const name = text.slice('CALL_SKILL:'.length).trim().split(/\s+/)[0] || '';
          if (n === 0) sendToolCall(res, `call_skill_${entry.n}`, 'LoadSkill', { name });
          else sendText(res, `SKILL_RESULT: ${lastTool.replace(/\s+/g, ' ').slice(0, 300)}`);
          return;
        }
        if (text.startsWith('CALL_AGENT_FORK')) {
          if (n === 0) {
            sendToolCall(res, `call_agent_fork_${entry.n}`, 'Agent', {
              description: 'e2e fork agent test',
              prompt: 'Reply with the single word PONG.',
            });
          } else {
            sendText(res, `AGENT_FORK_RESULT: ${lastTool.replace(/\s+/g, ' ').slice(0, 300)}`);
          }
          return;
        }
        if (text.startsWith('CALL_AGENT:')) {
          const type = text.slice('CALL_AGENT:'.length).trim().split(/\s+/)[0] || '';
          if (n === 0) {
            sendToolCall(res, `call_agent_${entry.n}`, 'Agent', {
              description: 'e2e custom agent test',
              prompt: 'Reply with the single word PONG.',
              subagent_type: type,
            });
          } else {
            sendText(res, `AGENT_RESULT: ${lastTool.replace(/\s+/g, ' ').slice(0, 300)}`);
          }
          return;
        }
        sendText(res, `已收到：${text.slice(0, 60) || '(空)'}`);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  server.on('error', (error) => {
    console.error(`${LOG_PREFIX} 启动失败: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    log(`listening on http://127.0.0.1:${port} (memory-file=${opts.memoryFile || '-'})`);
  });
  process.on('SIGINT', () => server.close(() => process.exit(0)));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
