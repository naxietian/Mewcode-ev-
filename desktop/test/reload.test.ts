import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKEND_UNREACHABLE_ERROR, reloadBackendConfig } from '../src/reload';

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentLength: string | undefined;
}

interface TestServer {
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, captured: CapturedRequest) => void,
): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const captured: CapturedRequest = {
      method: req.method ?? '',
      url: req.url ?? '',
      authorization: req.headers.authorization,
      contentLength: req.headers['content-length'],
    };
    requests.push(captured);
    handler(req, res, captured);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const handle: TestServer = {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe('reloadBackendConfig（主进程配置热重载）', () => {
  it('POST /config/reload 携带 Bearer 令牌并解析 200 结果', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, provider: 'deepseek', model: 'deepseek-chat', protocol: 'openai' }));
    });

    const result = await reloadBackendConfig(server.url, 'tok-123');

    expect(result).toEqual({ ok: true, provider: 'deepseek', model: 'deepseek-chat', protocol: 'openai' });
    expect(result.restartRequired).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].method).toBe('POST');
    expect(server.requests[0].url).toBe('/config/reload');
    expect(server.requests[0].authorization).toBe('Bearer tok-123');
    // 无请求体：发送 Content-Length: 0，避免后端等待 body 直到超时
    expect(server.requests[0].contentLength).toBe('0');
  });

  it('200 带 restartRequired:true 时透传给调用方走重启兜底', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, restartRequired: true, provider: 'p', model: 'm1', protocol: 'openai-compat' }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({
      ok: true,
      restartRequired: true,
      provider: 'p',
      model: 'm1',
      protocol: 'openai-compat',
    });
  });

  it('200 但 restartRequired 非 true 时忽略该字段，不误触发重启', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, restartRequired: 'yes' }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: true });
    expect(result.restartRequired).toBeUndefined();
  });

  it('409 任务执行中返回错误提示且不标记成功', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '当前有任务正在执行，请等待结束后再保存' }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: false, error: '当前有任务正在执行，请等待结束后再保存' });
  });

  it('409 无 error 字段时使用默认忙提示', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: false, error: '当前有任务正在执行，请等待结束后再保存' });
  });

  it('400 配置错误返回后端 error 文案', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '模型名称不能为空' }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: false, error: '模型名称不能为空' });
  });

  it('未预期状态码返回带 HTTP 状态码的错误', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '内部错误' }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: false, error: '内部错误' });
  });

  it('200 空响应体视为失败，不误报配置生效', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end();
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('空响应');
  });

  it('200 非 JSON 响应体 (HTML/纯文本) 优雅返回错误', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>proxy error</html>');
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result.ok).toBe(false);
    expect(result.error).toContain('无法解析');
  });

  it('200 返回 JSON 但 ok:false 时视为失败，即使 HTTP 状态 200', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '模型不可用' }));
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: false, error: '模型不可用' });
  });

  it('连接被拒绝时返回后端不可达提示', async () => {
    const server = await startServer((_req, res) => res.end('{}'));
    await server.close();
    servers.splice(servers.indexOf(server), 1);

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
  });

  it('超时返回后端不可达提示且不无限等待', async () => {
    let serverRes: ServerResponse | undefined;
    const server = await startServer((_req, res) => {
      // 故意不响应，模拟后端卡死
      serverRes = res;
    });

    const started = Date.now();
    const result = await reloadBackendConfig(server.url, 't', { timeoutMs: 150 });
    const elapsed = Date.now() - started;

    expect(result).toEqual({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
    expect(elapsed).toBeLessThan(2000);
    serverRes?.destroy();
  });

  it('非法 baseUrl 返回后端不可达提示而不是抛出异常', async () => {
    const result = await reloadBackendConfig('not a url', 't');

    expect(result).toEqual({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
  });

  it('全量热重载：解析 permissionMode / subagentsEnabled，默认不带 httpStatus', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          provider: 'p',
          model: 'm',
          protocol: 'openai-compat',
          permissionMode: 'acceptEdits',
          subagentsEnabled: false,
        }),
      );
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({
      ok: true,
      provider: 'p',
      model: 'm',
      protocol: 'openai-compat',
      permissionMode: 'acceptEdits',
      subagentsEnabled: false,
    });
    expect(result.httpStatus).toBeUndefined();
  });

  it('全量热重载：解析智能体三值/configured/递归深度/hooks 数量/mcpServers/mcpErrors/attachments', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          provider: 'p',
          model: 'm',
          protocol: 'openai-compat',
          permissionMode: 'acceptEdits',
          subagentsEnabled: true,
          coordinatorMode: true,
          forkEnabled: false,
          maxSubagentDepth: 3,
          configured: { subagentsEnabled: true, coordinatorMode: true, forkEnabled: true, maxSubagentDepth: 3 },
          hooks: 2,
          mcpServers: ['fs', 'remote'],
          mcpErrors: ["MCP server 'remote': connection refused"],
          attachments: { maxWorkspaceBytes: 1048576, maxSessionBytes: 2097152 },
          reloaded: true,
        }),
      );
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result).toEqual({
      ok: true,
      provider: 'p',
      model: 'm',
      protocol: 'openai-compat',
      permissionMode: 'acceptEdits',
      subagentsEnabled: true,
      coordinatorMode: true,
      forkEnabled: false,
      maxSubagentDepth: 3,
      configured: { subagentsEnabled: true, coordinatorMode: true, forkEnabled: true, maxSubagentDepth: 3 },
      hooks: 2,
      mcpServers: ['fs', 'remote'],
      mcpErrors: ["MCP server 'remote': connection refused"],
      attachments: { maxWorkspaceBytes: 1048576, maxSessionBytes: 2097152 },
    });
  });

  it('旧后端缺少 maxSubagentDepth 时：configured 深度回退 1，生效深度字段省略', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
          configured: { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true },
        }),
      );
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result.maxSubagentDepth).toBeUndefined();
    expect(result.configured?.maxSubagentDepth).toBe(1);
  });

  it('非法 maxSubagentDepth（越界/非整数）回退 1 并夹紧 configured', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          maxSubagentDepth: 9,
          configured: { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true, maxSubagentDepth: 6 },
        }),
      );
    });

    const result = await reloadBackendConfig(server.url, 't');

    expect(result.maxSubagentDepth).toBe(1);
    expect(result.configured?.maxSubagentDepth).toBe(1);
  });

  it('全量热重载：mcpErrors 为空时不输出；mcpServers 兼容对象数组；对象形态 mcpErrors 归一化', async () => {
    const emptyErrors = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mcpServers: [{ name: 'a' }, { name: 'b' }], mcpErrors: [] }));
    });
    const r1 = await reloadBackendConfig(emptyErrors.url, 't');
    expect(r1).toEqual({ ok: true, mcpServers: ['a', 'b'] });
    expect(r1.mcpErrors).toBeUndefined();

    // 对象形态的 mcpErrors（未来兼容）归一化为 `MCP server 'name': msg`
    const mapErrors = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mcpErrors: { fs: 'timeout', remote: 'refused' } }));
    });
    const r2 = await reloadBackendConfig(mapErrors.url, 't');
    expect(r2).toEqual({
      ok: true,
      mcpErrors: ["MCP server 'fs': timeout", "MCP server 'remote': refused"],
    });
  });

  it('withStatus:true 时 200/409/400 附带 httpStatus，供 watcher 识别忙碌', async () => {
    const okServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, model: 'm' }));
    });
    const ok = await reloadBackendConfig(okServer.url, 't', { withStatus: true });
    expect(ok).toMatchObject({ ok: true, model: 'm', httpStatus: 200 });

    const busyServer = await startServer((_req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '当前有任务正在执行，请等待结束后再保存' }));
    });
    const busy = await reloadBackendConfig(busyServer.url, 't', { withStatus: true });
    expect(busy).toEqual({
      ok: false,
      error: '当前有任务正在执行，请等待结束后再保存',
      httpStatus: 409,
    });

    const badServer = await startServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'bad config' }));
    });
    const bad = await reloadBackendConfig(badServer.url, 't', { withStatus: true });
    expect(bad).toEqual({ ok: false, error: 'bad config', httpStatus: 400 });
  });

  it('withStatus:true 但后端不可达时不附带 httpStatus', async () => {
    const server = await startServer((_req, res) => res.end('{}'));
    await server.close();
    servers.splice(servers.indexOf(server), 1);

    const result = await reloadBackendConfig(server.url, 't', { withStatus: true });

    expect(result).toEqual({ ok: false, error: BACKEND_UNREACHABLE_ERROR });
    expect(result.httpStatus).toBeUndefined();
  });
});
