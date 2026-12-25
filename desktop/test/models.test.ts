import { describe, expect, it, vi } from 'vitest';
import { extractModelIds, fetchModels, modelsUrlFor } from '../src/models';

function respond(status: number, body: unknown): typeof fetch {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  })) as unknown as typeof fetch;
}

describe('模型列表拉取', () => {
  it('按协议推导 /models 地址并去掉误填的端点', () => {
    expect(modelsUrlFor('https://api.deepseek.com/v1', 'openai-compat')).toBe('https://api.deepseek.com/v1/models');
    expect(modelsUrlFor('https://api.openai.com/v1/', 'openai')).toBe('https://api.openai.com/v1/models');
    expect(modelsUrlFor('https://api.deepseek.com/v1/chat/completions', 'openai-compat')).toBe('https://api.deepseek.com/v1/models');
    expect(modelsUrlFor('https://api.anthropic.com', 'anthropic')).toBe('https://api.anthropic.com/v1/models');
    expect(modelsUrlFor('https://api.anthropic.com/v1/messages', 'anthropic')).toBe('https://api.anthropic.com/v1/models');
    expect(modelsUrlFor('https://x/v1/models', 'openai')).toBe('https://x/v1/models');
    expect(modelsUrlFor('', 'openai')).toBe('');
  });

  it('从 OpenAI / Ollama / 数组响应提取并去重模型 id', () => {
    expect(extractModelIds({ data: [{ id: 'a' }, { id: 'b' }, { id: 'a' }] })).toEqual(['a', 'b']);
    expect(extractModelIds({ models: [{ name: 'llama3' }, { model: 'qwen' }] })).toEqual(['llama3', 'qwen']);
    expect(extractModelIds(['x', 'y', 'x'])).toEqual(['x', 'y']);
    expect(extractModelIds({ data: { models: [{ id: 'z' }] } })).toEqual(['z']);
    expect(extractModelIds(null)).toEqual([]);
  });

  it('OpenAI 兼容：带 Bearer 请求并返回模型', async () => {
    const f = respond(200, { data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] });
    const r = await fetchModels({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-1', protocol: 'openai-compat' }, { fetchImpl: f });
    expect(r).toEqual({ ok: true, models: ['deepseek-chat', 'deepseek-reasoner'] });
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe('https://api.deepseek.com/v1/models');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-1');
  });

  it('Anthropic：用 x-api-key 与版本头', async () => {
    const f = respond(200, { data: [{ id: 'claude-sonnet-4' }] });
    const r = await fetchModels({ baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant', protocol: 'anthropic' }, { fetchImpl: f });
    expect(r).toEqual({ ok: true, models: ['claude-sonnet-4'] });
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/models');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant');
    expect(headers['anthropic-version']).toBe('2023-06-01');
  });

  it('校验输入 / 上游错误 / 非 JSON / 网络异常', async () => {
    expect(await fetchModels({ baseUrl: 'not-a-url', apiKey: 'k', protocol: 'openai' })).toMatchObject({ ok: false });
    expect(await fetchModels({ baseUrl: 'https://x', apiKey: '', protocol: 'openai' })).toMatchObject({ ok: false });
    const err = await fetchModels({ baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai' }, { fetchImpl: respond(401, { error: { message: 'bad key' } }) });
    expect(err).toEqual({ ok: false, error: '获取模型列表失败（HTTP 401）：bad key' });
    const nonJson = await fetchModels({ baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai' }, { fetchImpl: respond(200, '<html>') });
    expect(nonJson).toMatchObject({ ok: false });
    const thrower = vi.fn(async () => {
      throw new Error('boom');
    }) as unknown as typeof fetch;
    const netErr = await fetchModels({ baseUrl: 'https://x/v1', apiKey: 'k', protocol: 'openai' }, { fetchImpl: thrower });
    expect(netErr.ok).toBe(false);
    expect(netErr.error).toContain('无法连接');
  });
});
