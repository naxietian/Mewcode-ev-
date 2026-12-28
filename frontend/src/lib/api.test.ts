import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApi, exportBackup, importBackup } from './api';

type Call = { url: string; init: RequestInit };

function mockFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return handler({ url, init });
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

afterEach(() => vi.unstubAllGlobals());

describe('api 客户端', () => {
  it('所有请求都带 Bearer 令牌', async () => {
    const calls = mockFetch(() => json({ ok: true }));
    const api = createApi('tok-123');
    await api.healthz();
    expect(calls[0]?.url).toBe('/healthz');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-123');
  });

  it('sendMessage 以 JSON POST /messages，202 视为成功', async () => {
    const calls = mockFetch(() => json({ accepted: true }, 202));
    const api = createApi('t');
    await api.sendMessage('你好');
    expect(calls[0]?.url).toBe('/messages');
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ content: '你好' });
  });

  it('sendMessage 有图片时在 body 带 images（纯图片 content 可为空串）', async () => {
    const calls = mockFetch(() => json({ accepted: true }, 202));
    const api = createApi('t');
    const images = [
      { media_type: 'image/png' as const, data: 'aGVsbG8=' },
      { media_type: 'image/jpeg' as const, data: 'd29ybGQ=' },
    ];
    await api.sendMessage('看图', images);
    expect(calls[0]?.url).toBe('/messages');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ content: '看图', images });

    await api.sendMessage('', [images[0]!]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      content: '',
      images: [images[0]],
    });
  });

  it('sendMessage 图片为空数组时不带 images 字段，保持旧请求体', async () => {
    const calls = mockFetch(() => json({ accepted: true }, 202));
    const api = createApi('t');
    await api.sendMessage('无图', []);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ content: '无图' });
    expect('images' in JSON.parse(String(calls[0]?.init.body))).toBe(false);
  });

  it('settleApproval 遇到 409 返回 already_settled 而不是抛错', async () => {
    mockFetch(() => json({ error: 'already_settled' }, 409));
    const api = createApi('t');
    await expect(api.settleApproval('perm_1', 'allow')).resolves.toEqual({
      ok: false,
      reason: 'already_settled',
    });
  });

  it('非 2xx 抛出带状态码的 ApiError', async () => {
    mockFetch(() => json({ error: 'unauthorized' }, 401));
    const api = createApi('bad');
    const err = await api.healthz().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
  });

  it('listApprovals 返回 pending id 列表', async () => {
    mockFetch(() => json({ pending: ['perm_1', 'ask_2'] }));
    const api = createApi('t');
    await expect(api.listApprovals()).resolves.toEqual(['perm_1', 'ask_2']);
  });

  it('history 打 /sessions/{id}/messages 并带回 seq 与事件', async () => {
    const calls = mockFetch(() =>
      json({ sessionId: 's 1', seq: 7, events: [{ type: 'stream_text', seq: 7, sessionId: 's 1', ts: 0, data: { text: 'x' } }] }),
    );
    const api = createApi('t');
    const h = await api.history('s 1');
    expect(calls[0]?.url).toBe('/sessions/s%201/messages');
    expect(h.seq).toBe(7);
    expect(h.events).toHaveLength(1);
  });

  it('listCheckpoints / previewCheckpoint / usage 走会话子路径并解包', async () => {
    const calls = mockFetch(({ url }) => {
      if (url.endsWith('/checkpoints')) {
        return json({ checkpoints: [{ id: 3, recordCount: 7, userText: 'u', ts: 1, files: [] }] });
      }
      if (url.endsWith('/preview')) {
        return json({ userText: 'u', recordCount: 7, files: [{ path: 'a.ts', status: 'modified' }] });
      }
      return json({ turns: [{ turn: 1, input: 10, output: 2 }], totals: { input: 10, output: 2 } });
    });
    const api = createApi('t');

    const cps = await api.listCheckpoints('s 1');
    expect(calls[0]?.url).toBe('/sessions/s%201/checkpoints');
    expect(cps[0]?.id).toBe(3);

    const preview = await api.previewCheckpoint('s 1', 3);
    expect(calls[1]?.url).toBe('/sessions/s%201/checkpoints/3/preview');
    expect(preview.files[0]?.status).toBe('modified');

    const usage = await api.usage('s 1');
    expect(calls[2]?.url).toBe('/sessions/s%201/usage');
    expect(usage.totals.input).toBe(10);
  });

  it('rewindSession 以 JSON POST 提交 id 与 mode', async () => {
    const calls = mockFetch(() => json({ changedFiles: ['a.ts'], truncatedRecords: 2, mode: 'code_only' }));
    const api = createApi('t');
    const result = await api.rewindSession('s 1', 0, 'code_only');
    expect(calls[0]?.url).toBe('/sessions/s%201/rewind');
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ id: 0, mode: 'code_only' });
    expect(result.truncatedRecords).toBe(2);
  });

  it('search 带 q 与可选 limit 并解包 results', async () => {
    const calls = mockFetch(() =>
      json({
        results: [
          { sessionId: 's1', title: 't', mtime: 1, matches: [{ role: 'user', snippet: 'x', record: 0 }] },
        ],
      }),
    );
    const api = createApi('t');

    const hits = await api.search('回滚');
    expect(calls[0]?.url).toBe('/search?q=%E5%9B%9E%E6%BB%9A');
    expect(hits[0]?.sessionId).toBe('s1');

    await api.search('回滚', 5);
    expect(calls[1]?.url).toBe('/search?q=%E5%9B%9E%E6%BB%9A&limit=5');
  });

  it('patchSession 以 PATCH JSON 提交并返回更新后的会话摘要', async () => {
    const calls = mockFetch(() =>
      json({ sessionId: 's 1', title: '新标题', pinned: true, archived: false, messageCount: 2, current: true }),
    );
    const api = createApi('t');
    const updated = await api.patchSession('s 1', { title: '新标题', pinned: true });
    expect(calls[0]?.url).toBe('/sessions/s%201');
    expect(calls[0]?.init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ title: '新标题', pinned: true });
    expect(updated.title).toBe('新标题');
    expect(updated.pinned).toBe(true);
  });

  it('deleteSession 走 DELETE 并返回 currentSessionId', async () => {
    const calls = mockFetch(() => json({ ok: true, deleted: true, currentSessionId: 's-new' }));
    const api = createApi('t');
    const result = await api.deleteSession('s 1');
    expect(calls[0]?.url).toBe('/sessions/s%201');
    expect(calls[0]?.init.method).toBe('DELETE');
    expect(result.currentSessionId).toBe('s-new');
  });

  it('listFiles 带 q 与可选 limit 并解包 files', async () => {
    const calls = mockFetch(() => json({ files: ['src/A.java', 'src/B.java'] }));
    const api = createApi('t');
    const files = await api.listFiles('A.java');
    expect(calls[0]?.url).toBe('/files?q=A.java');
    expect(files).toEqual(['src/A.java', 'src/B.java']);

    await api.listFiles('src/', 8);
    expect(calls[1]?.url).toBe('/files?q=src%2F&limit=8');
  });

  it('setModel 以 JSON POST /model 提交 model 并解包返回', async () => {
    const calls = mockFetch(() =>
      json({ ok: true, model: 'deepseek-v4', provider: 'DeepSeek', models: ['deepseek-v4', 'kimi-k2'] }),
    );
    const api = createApi('t');
    const result = await api.setModel('deepseek-v4');
    expect(calls[0]?.url).toBe('/model');
    expect(calls[0]?.init.method).toBe('POST');
    expect((calls[0]?.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ model: 'deepseek-v4' });
    expect(result).toEqual({
      ok: true,
      model: 'deepseek-v4',
      provider: 'DeepSeek',
      models: ['deepseek-v4', 'kimi-k2'],
    });
  });

  it('setModel 非 2xx 抛 ApiError 并保留后端 error/message', async () => {
    mockFetch(() => json({ error: 'unknown_model', message: '模型不存在' }, 400));
    const api = createApi('t');
    const err = await api.setModel('nope').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).body).toEqual({ error: 'unknown_model', message: '模型不存在' });
  });

  it('setSubagents 以 JSON POST /subagents 提交 enabled 并解包返回', async () => {
    const calls = mockFetch(() => json({ ok: true, enabled: false }));
    const api = createApi('tok-sub');
    const result = await api.setSubagents(false);
    expect(calls[0]?.url).toBe('/subagents');
    expect(calls[0]?.init.method).toBe('POST');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-sub');
    expect((calls[0]?.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ enabled: false });
    expect(result).toEqual({ ok: true, enabled: false });
  });

  it('setPermissionMode 以 JSON POST /permission/mode 提交 mode 并解包返回', async () => {
    const calls = mockFetch(() => json({ ok: true, mode: 'acceptEdits', plan: false }));
    const api = createApi('t');
    const result = await api.setPermissionMode('acceptEdits');
    expect(calls[0]?.url).toBe('/permission/mode');
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ mode: 'acceptEdits' });
    expect(result).toEqual({ ok: true, mode: 'acceptEdits', plan: false });

    mockFetch(() => json({ error: 'invalid_mode', message: '不支持的审批模式' }, 400));
    const err = await api.setPermissionMode('weird' as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
  });

  it('sendMessage 有附件引用时带 attachments，空数组不带该字段', async () => {
    const calls = mockFetch(() => json({ accepted: true }, 202));
    const api = createApi('t');
    const attachments = [{ id: 'att_1', name: '截图.png' }, { id: 'att_2' }];
    await api.sendMessage('看附件', undefined, attachments);
    expect(calls[0]?.url).toBe('/messages');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ content: '看附件', attachments });

    await api.sendMessage('空附件', undefined, []);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ content: '空附件' });
    expect('attachments' in JSON.parse(String(calls[1]?.init.body))).toBe(false);
  });

  it('uploadAttachment 以 JSON POST /attachments 上传 base64 并解包结果', async () => {
    const calls = mockFetch(() => json({ id: 'att_1', media_type: 'image/png', size: 5, name: 'a.png' }));
    const api = createApi('tok-att');
    const res = await api.uploadAttachment({ media_type: 'image/png', data: 'aGVsbG8=', name: 'a.png' });
    expect(calls[0]?.url).toBe('/attachments');
    expect(calls[0]?.init.method).toBe('POST');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok-att');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      media_type: 'image/png',
      data: 'aGVsbG8=',
      name: 'a.png',
    });
    expect(res).toEqual({ id: 'att_1', media_type: 'image/png', size: 5, name: 'a.png' });

    // 无 name / 空白 name 不发送 name 字段
    await api.uploadAttachment({ media_type: 'image/jpeg', data: 'd29ybGQ=' });
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      media_type: 'image/jpeg',
      data: 'd29ybGQ=',
    });
    await api.uploadAttachment({ media_type: 'image/jpeg', data: 'd29ybGQ=', name: '   ' });
    expect('name' in JSON.parse(String(calls[2]?.init.body))).toBe(false);
  });

  it('editMessage 以 JSON POST /sessions/{id}/messages/{index}/edit 提交 content', async () => {
    const calls = mockFetch(() => json({ ok: true }, 202));
    const api = createApi('tok-e');
    await api.editMessage('s 1', 7, '改过的内容');
    expect(calls[0]?.url).toBe('/sessions/s%201/messages/7/edit');
    expect(calls[0]?.init.method).toBe('POST');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok-e');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ content: '改过的内容' });
  });

  it('regenerateMessage 以空 body POST /sessions/{id}/messages/{index}/regenerate', async () => {
    const calls = mockFetch(() => json({ ok: true }, 202));
    const api = createApi('t');
    await api.regenerateMessage('s 1', 3);
    expect(calls[0]?.url).toBe('/sessions/s%201/messages/3/regenerate');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.body).toBeUndefined();
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer t');
  });

  it('undoRewind 以 JSON POST /sessions/{id}/rewind/undo 提交 token', async () => {
    const calls = mockFetch(() => json({ ok: true, restored: true }));
    const api = createApi('tok-u');
    await api.undoRewind('s 1', 'opaque-token');
    expect(calls[0]?.url).toBe('/sessions/s%201/rewind/undo');
    expect(calls[0]?.init.method).toBe('POST');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-u');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ token: 'opaque-token' });
  });

  it('edit/undo 的错误状态码与 body 原样抛 ApiError（409 busy / 410 undo_expired）', async () => {
    mockFetch(({ url }) =>
      url.endsWith('/rewind/undo')
        ? json({ error: 'undo_expired' }, 410)
        : json({ error: 'busy' }, 409),
    );
    const api = createApi('t');
    const busy = await api.editMessage('s1', 0, 'x').catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(ApiError);
    expect((busy as ApiError).status).toBe(409);
    expect((busy as ApiError).body).toEqual({ error: 'busy' });
    const expired = await api.undoRewind('s1', 'tok').catch((e: unknown) => e);
    expect(expired).toBeInstanceOf(ApiError);
    expect((expired as ApiError).status).toBe(410);
    expect((expired as ApiError).body).toEqual({ error: 'undo_expired' });
  });

  it('rewindSession 透传响应里的 undoToken', async () => {
    mockFetch(() =>
      json({ changedFiles: [], truncatedRecords: 1, mode: 'code_only', undoToken: 'tok-1' }),
    );
    const api = createApi('t');
    const result = await api.rewindSession('s1', 0, 'code_only');
    expect(result.undoToken).toBe('tok-1');
  });

  it('getCurrentConfig 解析递归深度：生效值/configured 缺省回退 1，非法值夹紧', async () => {
    let call = 0;
    mockFetch(() => {
      if (call++ === 0) {
        return json({
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
          maxSubagentDepth: 3,
          configured: {
            subagentsEnabled: true,
            coordinatorMode: false,
            forkEnabled: true,
            maxSubagentDepth: 4,
          },
          mcpServers: [],
          hooks: [],
          sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
          attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
        });
      }
      // 旧后端：完全不带 maxSubagentDepth
      return json({
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: true,
        mcpServers: [],
        hooks: [],
        sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
        attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
      });
    });
    const api = createApi('t');
    const withDepth = await api.getCurrentConfig();
    expect(withDepth.maxSubagentDepth).toBe(3);
    expect(withDepth.configured?.maxSubagentDepth).toBe(4);

    const oldBackend = await api.getCurrentConfig();
    expect(oldBackend.maxSubagentDepth).toBe(1);
    expect(oldBackend.configured).toBeUndefined();

    // 越界夹紧到 0..5；configured 非整数（小数）回退到生效值
    mockFetch(() =>
      json({
        subagentsEnabled: true,
        maxSubagentDepth: 9,
        configured: { subagentsEnabled: true, coordinatorMode: false, forkEnabled: true, maxSubagentDepth: 2.5 },
        mcpServers: [],
        hooks: [],
        sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
        attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
      }),
    );
    const clamped = await api.getCurrentConfig();
    expect(clamped.maxSubagentDepth).toBe(5);
    expect(clamped.configured?.maxSubagentDepth).toBe(5);
  });

  it('setAgentSettings POST /agents 透传 maxSubagentDepth 并解析响应', async () => {
    const calls = mockFetch(() =>
      json({
        ok: true,
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: true,
        maxSubagentDepth: 2,
        configured: {
          subagentsEnabled: true,
          coordinatorMode: false,
          forkEnabled: true,
          maxSubagentDepth: 2,
        },
      }),
    );
    const api = createApi('t');
    const result = await api.setAgentSettings({ maxSubagentDepth: 2 });
    expect(calls[0]?.url).toBe('/agents');
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ maxSubagentDepth: 2 });
    expect(result.maxSubagentDepth).toBe(2);
    expect(result.configured.maxSubagentDepth).toBe(2);
  });
});

describe('代理配置解析与备份接口', () => {
  it('getCurrentConfig 解析 proxy 生效值与 proxyConfigured；缺省时不设置', async () => {
    mockFetch(() =>
      json({
        subagentsEnabled: true,
        coordinatorMode: false,
        forkEnabled: true,
        maxSubagentDepth: 1,
        mcpServers: [],
        hooks: [],
        sandbox: { enabled: false, autoAllow: true, networkEnabled: false },
        attachments: { maxWorkspaceBytes: 1024, maxSessionBytes: 2048 },
        proxy: { enabled: true, host: '127.0.0.1', port: 7890, noProxy: 'localhost', source: 'config' },
        proxyConfigured: {
          configured: true,
          enabled: true,
          host: '127.0.0.1',
          port: 7890,
          noProxy: 'localhost',
        },
      }),
    );
    const api = createApi('t');
    const config = await api.getCurrentConfig();
    expect(config.proxy).toEqual({
      enabled: true,
      host: '127.0.0.1',
      port: 7890,
      noProxy: 'localhost',
      source: 'config',
    });
    expect(config.proxyConfigured).toEqual({
      configured: true,
      enabled: true,
      host: '127.0.0.1',
      port: 7890,
      noProxy: 'localhost',
    });
  });

  it('exportBackup 请求 /backup/export?settingsOnly=... 并解析 content-disposition 文件名', async () => {
    window.localStorage.setItem('mewcode.token', 'tok-backup');
    const calls = mockFetch(
      () =>
        new Response('PK\x03\x04', {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="mewcode-backup-20261228.zip"',
          },
        }),
    );
    try {
      const result = await exportBackup(true);
      expect(calls[0]?.url).toBe('/backup/export?settingsOnly=true');
      expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(
        'Bearer tok-backup',
      );
      expect(result.filename).toBe('mewcode-backup-20261228.zip');
      expect(result.blob.size).toBe(4);
    } finally {
      window.localStorage.removeItem('mewcode.token');
    }
  });

  it('exportBackup 失败时抛 ApiError 并带后端详情', async () => {
    mockFetch(
      () => json({ ok: false, error: 'backup_too_large', message: '备份超过 128 MiB 上限' }, 413),
    );
    await expect(exportBackup(false)).rejects.toMatchObject({
      status: 413,
      message: expect.stringContaining('备份超过 128 MiB 上限'),
    });
  });

  it('importBackup 以 application/zip POST /backup/import?mode=merge&settingsOnly=true 并解析结果', async () => {
    window.localStorage.setItem('mewcode.token', 'tok-import');
    const calls = mockFetch(() =>
      json({
        ok: true,
        imported: 3,
        skipped: 1,
        settingsImported: true,
        replaced: false,
        settingsOnly: true,
        snapshot: '/home/u/.mewcode/backups/pre-import-20261228-160000.zip',
      }),
    );
    try {
      const file = new Blob(['zip']);
      const result = await importBackup(file, { mode: 'merge', settingsOnly: true });
      expect(calls[0]?.url).toBe('/backup/import?mode=merge&settingsOnly=true');
      expect(calls[0]?.init.method).toBe('POST');
      expect((calls[0]?.init.headers as Record<string, string>)['Content-Type']).toBe(
        'application/zip',
      );
      expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(
        'Bearer tok-import',
      );
      expect(result).toEqual({
        ok: true,
        imported: 3,
        skipped: 1,
        settingsImported: true,
        replaced: false,
        settingsOnly: true,
        snapshot: '/home/u/.mewcode/backups/pre-import-20261228-160000.zip',
      });
    } finally {
      window.localStorage.removeItem('mewcode.token');
    }
  });

  it('importBackup 失败时抛 ApiError', async () => {
    mockFetch(() =>
      json({ ok: false, error: 'backup_failed', message: '备份导入失败：非法路径' }, 400),
    );
    await expect(importBackup(new Blob(['x']), { mode: 'replace' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('非法路径'),
    });
  });
});
