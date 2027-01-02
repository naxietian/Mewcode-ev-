import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isValidCredentialProviderId,
  prepareProvidersForSave,
  putCredentialHttp,
} from '../src/credentials';
import { emptyProvider, type ProviderEntry } from '../src/setup';

function provider(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    ...emptyProvider(),
    name: 'deepseek',
    protocol: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-1234567890',
    model: 'deepseek-chat',
    models: ['deepseek-chat'],
    thinking: false,
    ...overrides,
  };
}

const servers: Server[] = [];

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('isValidCredentialProviderId', () => {
  it('只接受 [A-Za-z0-9._-]+，拒绝中文/空格/斜杠', () => {
    expect(isValidCredentialProviderId('deepseek')).toBe(true);
    expect(isValidCredentialProviderId('DeepSeek-v4.1_x')).toBe(true);
    expect(isValidCredentialProviderId('我的 DeepSeek')).toBe(false);
    expect(isValidCredentialProviderId('a/b')).toBe(false);
    expect(isValidCredentialProviderId('')).toBe(false);
    expect(isValidCredentialProviderId('  deepseek  ')).toBe(true);
  });
});

describe('prepareProvidersForSave', () => {
  it('合法的明文 apiKey 先 PUT 到钥匙串，成功后剥离 apiKey 并置 apiKeyStored', async () => {
    const put = vi.fn().mockResolvedValue({ ok: true, provider: 'deepseek', stored: ['deepseek'] });
    const prepared = await prepareProvidersForSave([provider()], put);
    expect(put).toHaveBeenCalledWith('deepseek', 'sk-test-1234567890');
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.providers[0]).toMatchObject({
      name: 'deepseek',
      apiKey: '',
      apiKeyStored: true,
    });
    expect(prepared.warnings).toEqual([]);
    expect(JSON.stringify(prepared.providers)).not.toContain('sk-test-1234567890');
  });

  it('PUT 失败时中止保存并返回错误（不含密钥明文）', async () => {
    const put = vi.fn().mockResolvedValue({ ok: false, error: '未授权（401），请检查访问令牌后重试' });
    const prepared = await prepareProvidersForSave([provider()], put);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.error).toContain('未能保存到系统钥匙串');
    expect(prepared.error).toContain('本次保存已中止');
    expect(prepared.error).not.toContain('sk-test-1234567890');
  });

  it('PUT 抛异常或响应 stored 未包含该服务时中止保存', async () => {
    const throwing = vi.fn().mockRejectedValue(new Error('boom'));
    const failed = await prepareProvidersForSave([provider()], throwing);
    expect(failed.ok).toBe(false);

    const missing = vi
      .fn()
      .mockResolvedValue({ ok: true, provider: 'deepseek', stored: ['other'] });
    const aborted = await prepareProvidersForSave([provider()], missing);
    expect(aborted.ok).toBe(false);
    if (aborted.ok) return;
    expect(aborted.error).toContain('未出现在系统钥匙串中');
  });

  it('非法服务名（中文/空格）不调 PUT，保留明文并产生 warning', async () => {
    const put = vi.fn().mockResolvedValue({ ok: true, provider: 'x', stored: ['x'] });
    const prepared = await prepareProvidersForSave(
      [provider({ name: '我的 DeepSeek', apiKey: 'sk-old-key' })],
      put,
    );
    expect(put).not.toHaveBeenCalled();
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.providers[0].apiKey).toBe('sk-old-key');
    expect(prepared.providers[0].apiKeyStored).toBeUndefined();
    expect(prepared.warnings).toHaveLength(1);
    expect(prepared.warnings[0]).toContain('我的 DeepSeek');
    expect(prepared.warnings[0]).not.toContain('sk-old-key');
  });

  it('apiKey 为空时原样保留（不调 PUT），apiKeyStored/apiKeyEnv 标记不丢', async () => {
    const put = vi.fn();
    const prepared = await prepareProvidersForSave(
      [
        provider({ apiKey: '', apiKeyStored: true }),
        provider({ name: 'backup', apiKey: '', apiKeyEnv: 'BACKUP_API_KEY' }),
      ],
      put,
    );
    expect(put).not.toHaveBeenCalled();
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.providers[0]).toMatchObject({ apiKey: '', apiKeyStored: true });
    expect(prepared.providers[1]).toMatchObject({ apiKey: '', apiKeyEnv: 'BACKUP_API_KEY' });
  });
});

describe('putCredentialHttp', () => {
  it('PUT /credentials/{id}：携带 Bearer token 与 {"apiKey"}，解析 stored', async () => {
    const seen: { method?: string; url?: string; auth?: string; body?: string } = {};
    const server = await startServer((req, res, body) => {
      seen.method = req.method;
      seen.url = req.url;
      seen.auth = req.headers.authorization;
      seen.body = body;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, provider: 'deepseek', stored: ['deepseek'] }));
    });
    const result = await putCredentialHttp(server.url, 'tok-123', 'deepseek', 'sk-live-key');
    expect(result).toEqual({ ok: true, provider: 'deepseek', stored: ['deepseek'] });
    expect(seen).toEqual({
      method: 'PUT',
      url: '/credentials/deepseek',
      auth: 'Bearer tok-123',
      body: JSON.stringify({ apiKey: 'sk-live-key' }),
    });
  });

  it('非 200（400/401/500）映射为错误，优先使用后端 message 且不回显 key', async () => {
    const server = await startServer((req, res, _body) => {
      if (req.url === '/credentials/bad-name') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'invalid_provider_id',
            message: 'providerId 仅支持字母数字._-',
          }),
        );
        return;
      }
      if (req.url === '/credentials/empty-key') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'empty_api_key', message: 'API Key 不能为空' }));
        return;
      }
      if (req.url === '/credentials/unauth') {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'credential_store_error', message: '钥匙串写入失败' }));
    });

    const badName = await putCredentialHttp(server.url, 'tok', 'bad-name', 'sk-secret');
    expect(badName.ok).toBe(false);
    if (!badName.ok) {
      expect(badName.error).toContain('HTTP 400');
      expect(badName.error).toContain('providerId 仅支持');
      expect(badName.error).not.toContain('sk-secret');
    }

    const emptyKey = await putCredentialHttp(server.url, 'tok', 'empty-key', 'sk-secret');
    expect(emptyKey.ok).toBe(false);
    if (!emptyKey.ok) expect(emptyKey.error).toContain('API Key 不能为空');

    const unauth = await putCredentialHttp(server.url, 'tok', 'unauth', 'sk-secret');
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.error).toContain('401');

    const storeError = await putCredentialHttp(server.url, 'tok', 'boom', 'sk-secret');
    expect(storeError.ok).toBe(false);
    if (!storeError.ok) expect(storeError.error).toContain('钥匙串写入失败');
  });

  it('本地校验非法 id 不发请求；后端地址无效/不可达返回错误而不抛异常', async () => {
    const result = await putCredentialHttp('http://127.0.0.1:1', 'tok', '我的 服务', 'sk-secret');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('仅支持字母、数字');

    const badUrl = await putCredentialHttp('', 'tok', 'deepseek', 'sk-secret');
    expect(badUrl.ok).toBe(false);

    const unreachable = await putCredentialHttp(
      'http://127.0.0.1:1',
      'tok',
      'deepseek',
      'sk-secret',
      { timeoutMs: 1500 },
    );
    expect(unreachable.ok).toBe(false);
    if (!unreachable.ok) {
      expect(unreachable.error).not.toContain('sk-secret');
      expect(unreachable.error.length).toBeGreaterThan(0);
    }
  });
});
