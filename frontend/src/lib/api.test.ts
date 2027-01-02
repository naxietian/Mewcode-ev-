import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  createApi,
  deleteCredential,
  exportBackup,
  importBackup,
  isValidCredentialProviderId,
  listCredentials,
  putCredential,
} from './api';
import {
  installPluginFromPath,
  installPluginFromZip,
  listBots,
  listPlugins,
  testBot,
  togglePlugin,
  uninstallPlugin,
  type PluginInfo,
} from './api';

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
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer tok-backup');
      // 未提供密码（及空字符串密码）时不发送 X-Backup-Password，保持普通 zip 导出。
      expect(headers['X-Backup-Password']).toBeUndefined();
      expect(result.filename).toBe('mewcode-backup-20261228.zip');
      expect(result.blob.size).toBe(4);

      const emptyPassword = await exportBackup(false, '');
      expect(emptyPassword.filename).toBe('mewcode-backup-20261228.zip');
      expect(calls[1]?.url).toBe('/backup/export?settingsOnly=false');
      expect(
        (calls[1]?.init.headers as Record<string, string>)['X-Backup-Password'],
      ).toBeUndefined();
    } finally {
      window.localStorage.removeItem('mewcode.token');
    }
  });

  it('exportBackup 携带密码时发送 X-Backup-Password 并解析加密备份文件名', async () => {
    window.localStorage.setItem('mewcode.token', 'tok-enc');
    const calls = mockFetch(
      () =>
        new Response(new Uint8Array([1, 2, 3, 4, 5]), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition':
              'attachment; filename="mewcode-backup-20261228-170000-encrypted.mewbackup"',
          },
        }),
    );
    try {
      const result = await exportBackup(false, 's3cret-pass');
      expect(calls[0]?.url).toBe('/backup/export?settingsOnly=false');
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer tok-enc');
      expect(headers['X-Backup-Password']).toBe('s3cret-pass');
      expect(result.filename).toBe('mewcode-backup-20261228-170000-encrypted.mewbackup');
      expect(result.blob.size).toBe(5);

      // 仅设置 + 密码同样透传密码头。
      await exportBackup(true, 'another-pass');
      expect(calls[1]?.url).toBe('/backup/export?settingsOnly=true');
      expect((calls[1]?.init.headers as Record<string, string>)['X-Backup-Password']).toBe(
        'another-pass',
      );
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

  it('exportBackup 密码过短时透传后端 400 invalid_request 错误', async () => {
    mockFetch(() =>
      json({ error: 'invalid_request', message: '备份密码至少需要 8 位' }, 400),
    );
    const error = await exportBackup(false, 'short').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(400);
    expect((error as ApiError).message).toBe(
      '导出备份失败：备份密码至少需要 8 位（invalid_request）',
    );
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
      // 未提供密码时不发送 X-Backup-Password（普通 zip 导入）。
      expect(
        (calls[0]?.init.headers as Record<string, string>)['X-Backup-Password'],
      ).toBeUndefined();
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

  it('importBackup 携带密码时发送 X-Backup-Password（加密备份 / .mewbackup 容器）', async () => {
    window.localStorage.setItem('mewcode.token', 'tok-enc-import');
    const calls = mockFetch(() =>
      json({
        ok: true,
        imported: 2,
        skipped: 0,
        settingsImported: true,
        replaced: true,
        settingsOnly: false,
        snapshot: '/home/u/.mewcode/backups/pre-import-20261228-170500.zip',
      }),
    );
    try {
      const encrypted = new Blob(['MEWBACKUP\x00\x01'], { type: 'application/octet-stream' });
      const result = await importBackup(encrypted, {
        mode: 'replace',
        settingsOnly: false,
        password: 's3cret-pass',
      });
      const url = calls[0]?.url ?? '';
      expect(url).toBe('/backup/import?mode=replace');
      expect(calls[0]?.init.method).toBe('POST');
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers['Content-Type']).toBe('application/zip');
      expect(headers.Authorization).toBe('Bearer tok-enc-import');
      expect(headers['X-Backup-Password']).toBe('s3cret-pass');
      expect(calls[0]?.init.body).toBe(encrypted);
      expect(result).toMatchObject({ ok: true, imported: 2, settingsImported: true });

      // 空字符串密码不发送请求头。
      await importBackup(new Blob(['zip']), { mode: 'merge', settingsOnly: true, password: '' });
      expect(calls[1]?.url).toBe('/backup/import?mode=merge&settingsOnly=true');
      expect(
        (calls[1]?.init.headers as Record<string, string>)['X-Backup-Password'],
      ).toBeUndefined();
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

  it('importBackup 加密备份密码错误/过短时透传后端错误', async () => {
    mockFetch(() =>
      json({ error: 'invalid_password', message: '备份密码错误或文件已损坏' }, 400),
    );
    const wrong = await importBackup(new Blob(['enc']), {
      mode: 'replace',
      password: 'wrong-password',
    }).catch((err: unknown) => err);
    expect(wrong).toBeInstanceOf(ApiError);
    expect((wrong as ApiError).status).toBe(400);
    expect((wrong as ApiError).message).toBe(
      '导入备份失败：备份密码错误或文件已损坏（invalid_password）',
    );

    mockFetch(() =>
      json({ error: 'invalid_request', message: '备份密码至少需要 8 位' }, 400),
    );
    await expect(
      importBackup(new Blob(['enc']), { mode: 'replace', password: 'short' }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('备份密码至少需要 8 位'),
    });
  });
});

/* -------------------------------------------------------------------------- */
/* 插件与机器人接口                                                             */
/* -------------------------------------------------------------------------- */

const samplePlugin: PluginInfo = {
  name: 'hello-plugin',
  version: '1.2.0',
  description: '示例插件',
  enabled: true,
  skills: ['greet'],
  commands: ['/hello'],
  agents: ['helper'],
  hooks: 2,
  mcpServers: ['demo-mcp'],
  installedAt: '2026-12-28T10:00:00Z',
  source: 'local',
};

/** 独立函数按 localStorage 的 mewcode.token 鉴权；测试内设置并在 finally 清理。 */
async function withStoredToken<T>(token: string, run: () => Promise<T>): Promise<T> {
  window.localStorage.setItem('mewcode.token', token);
  try {
    return await run();
  } finally {
    window.localStorage.removeItem('mewcode.token');
  }
}

describe('插件接口', () => {
  it('listPlugins GET /plugins 带 Bearer 令牌并解析 PluginInfo（缺省字段安全）', async () => {
    const calls = mockFetch(() =>
      json({
        ok: true,
        plugins: [
          samplePlugin,
          { name: 'bare-plugin', enabled: false, hooks: 3 },
          { version: '1.0.0' },
        ],
      }),
    );
    const result = await withStoredToken('tok-plugin', () => listPlugins());
    expect(calls[0]?.url).toBe('/plugins');
    expect(calls[0]?.init.method).toBeUndefined();
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer tok-plugin',
    );
    expect(result).toEqual([
      samplePlugin,
      {
        name: 'bare-plugin',
        version: '',
        description: '',
        enabled: false,
        skills: [],
        commands: [],
        agents: [],
        hooks: 3,
        mcpServers: [],
      },
    ]);
  });

  it('installPluginFromPath POST JSON；replace/trusted 才带 query 与对应字段', async () => {
    const calls = mockFetch(() => json({ ok: true, plugin: samplePlugin }));
    await withStoredToken('tok-install', async () => {
      await installPluginFromPath('/tmp/hello-plugin');
      expect(calls[0]?.url).toBe('/plugins/install');
      expect(calls[0]?.init.method).toBe('POST');
      expect((calls[0]?.init.headers as Record<string, string>)['Content-Type']).toBe(
        'application/json',
      );
      expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(
        'Bearer tok-install',
      );
      // 未确认可信时不发送 trusted 字段（由后端返回 400 trust_required）。
      expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ path: '/tmp/hello-plugin' });

      await installPluginFromPath('/tmp/hello-plugin.zip', { replace: true });
      expect(calls[1]?.url).toBe('/plugins/install?replace=1');
      expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
        path: '/tmp/hello-plugin.zip',
        replace: true,
      });

      await installPluginFromPath('/tmp/hello-plugin', { trusted: true });
      expect(calls[2]?.url).toBe('/plugins/install?trusted=true');
      expect(JSON.parse(String(calls[2]?.init.body))).toEqual({
        path: '/tmp/hello-plugin',
        trusted: true,
      });

      await installPluginFromPath('/tmp/hello-plugin', { replace: true, trusted: true });
      expect(calls[3]?.url).toBe('/plugins/install?replace=1&trusted=true');
      expect(JSON.parse(String(calls[3]?.init.body))).toEqual({
        path: '/tmp/hello-plugin',
        replace: true,
        trusted: true,
      });
    });
  });

  it('installPluginFromZip 以 application/zip 上传原始字节，replace/trusted 带 query', async () => {
    const calls = mockFetch(() => json({ ok: true, plugin: samplePlugin }));
    const zip = new Blob(['PK\x03\x04data'], { type: 'application/zip' });
    await withStoredToken('tok-zip', async () => {
      const result = await installPluginFromZip(zip, { replace: true, trusted: true });
      expect(calls[0]?.url).toBe('/plugins/install?replace=1&trusted=true');
      expect(calls[0]?.init.method).toBe('POST');
      const headers = calls[0]?.init.headers as Record<string, string>;
      expect(headers['Content-Type']).toBe('application/zip');
      expect(headers['Content-Type']).not.toContain('application/json');
      expect(headers.Authorization).toBe('Bearer tok-zip');
      expect(calls[0]?.init.body).toBe(zip);
      expect(result).toEqual(samplePlugin);

      await installPluginFromZip(zip, { trusted: true });
      expect(calls[1]?.url).toBe('/plugins/install?trusted=true');

      await installPluginFromZip(zip);
      expect(calls[2]?.url).toBe('/plugins/install');
    });
  });

  it('togglePlugin POST /plugins/toggle 并返回更新后的 plugin', async () => {
    const calls = mockFetch(() => json({ ok: true, plugin: { ...samplePlugin, enabled: false } }));
    const result = await withStoredToken('tok-toggle', () => togglePlugin('hello-plugin', false));
    expect(calls[0]?.url).toBe('/plugins/toggle');
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      name: 'hello-plugin',
      enabled: false,
    });
    expect(result.enabled).toBe(false);
    expect(result.name).toBe('hello-plugin');
  });

  it('uninstallPlugin POST /plugins/uninstall，兼容 {removed} 与 {name} 两种响应', async () => {
    const calls = mockFetch(({ url }) =>
      url === '/plugins/uninstall'
        ? json({ ok: true, name: 'hello-plugin' })
        : json({ ok: true, removed: true }),
    );
    await withStoredToken('tok-uninstall', async () => {
      await expect(uninstallPlugin('hello-plugin')).resolves.toEqual({
        ok: true,
        name: 'hello-plugin',
        removed: true,
      });
      expect(calls[0]?.url).toBe('/plugins/uninstall');
      expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ name: 'hello-plugin' });
    });

    const calls2 = mockFetch(() => json({ ok: true, removed: true }));
    await expect(withStoredToken('tok-uninstall2', () => uninstallPlugin('x'))).resolves.toEqual({
      ok: true,
      removed: true,
    });
    expect(calls2[0]?.url).toBe('/plugins/uninstall');
  });

  it('插件接口失败时抛 ApiError：优先中文 message，兜底 error 错误码', async () => {
    mockFetch(() =>
      json({ ok: false, error: 'io_error', message: '读取插件目录失败' }, 500),
    );
    const listErr = await listPlugins().catch((error: unknown) => error);
    expect(listErr).toBeInstanceOf(ApiError);
    expect((listErr as ApiError).status).toBe(500);
    expect((listErr as ApiError).message).toBe(
      '读取插件列表失败：读取插件目录失败（io_error）',
    );

    mockFetch(() =>
      json({ ok: false, error: 'too_large', message: '插件包超过 20 MiB 上限' }, 413),
    );
    const zipErr = await installPluginFromZip(new Blob(['x'])).catch((error: unknown) => error);
    expect(zipErr).toBeInstanceOf(ApiError);
    expect((zipErr as ApiError).status).toBe(413);
    expect((zipErr as ApiError).message).toBe(
      '安装插件失败：插件包超过 20 MiB 上限（too_large）',
    );

    mockFetch(() => json({ ok: false, error: 'plugin_not_found' }, 404));
    const toggleErr = await togglePlugin('missing', true).catch((error: unknown) => error);
    expect(toggleErr).toBeInstanceOf(ApiError);
    expect((toggleErr as ApiError).status).toBe(404);
    expect((toggleErr as ApiError).message).toBe('切换插件状态失败：plugin_not_found');
  });

  it('未确认可信时后端返回 400 trust_required，保留错误码供 UI 识别', async () => {
    mockFetch(() =>
      json({ error: 'trust_required', message: '安装插件需要显式确认 trusted=true' }, 400),
    );
    const pathErr = await withStoredToken('tok-untrusted', () =>
      installPluginFromPath('/tmp/hello-plugin'),
    ).catch((error: unknown) => error);
    expect(pathErr).toBeInstanceOf(ApiError);
    expect((pathErr as ApiError).status).toBe(400);
    expect((pathErr as ApiError).message).toBe(
      '安装插件失败：安装插件需要显式确认 trusted=true（trust_required）',
    );

    const zipErr = await installPluginFromZip(new Blob(['PK'])).catch((error: unknown) => error);
    expect(zipErr).toBeInstanceOf(ApiError);
    expect((zipErr as ApiError).status).toBe(400);
    expect((zipErr as ApiError).message).toContain('trust_required');
  });
});

describe('机器人接口', () => {
  it('listBots GET /bots 解析总开关与渠道，未知 type 回退 generic', async () => {
    const calls = mockFetch(() =>
      json({
        ok: true,
        enabled: true,
        channels: [
          {
            name: 'feishu-main',
            type: 'feishu',
            enabled: true,
            project: '/work/demo',
            webhookConfigured: false,
            tokenConfigured: true,
            secretConfigured: true,
            allowFrom: ['ou_1', 'ou_2'],
          },
          { name: 'onebot-qq', type: 'onebot', enabled: false, apiUrl: 'http://127.0.0.1:3000' },
          { name: 'unknown-kind', type: 'slack' },
          { type: 'feishu' },
        ],
      }),
    );
    const result = await withStoredToken('tok-bots', () => listBots());
    expect(calls[0]?.url).toBe('/bots');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer tok-bots',
    );
    expect(result).toEqual({
      enabled: true,
      channels: [
        {
          name: 'feishu-main',
          type: 'feishu',
          enabled: true,
          project: '/work/demo',
          webhookConfigured: false,
          tokenConfigured: true,
          secretConfigured: true,
          allowFrom: ['ou_1', 'ou_2'],
        },
        {
          name: 'onebot-qq',
          type: 'onebot',
          enabled: false,
          webhookConfigured: false,
          tokenConfigured: false,
          secretConfigured: false,
          allowFrom: [],
          apiUrl: 'http://127.0.0.1:3000',
        },
        {
          name: 'unknown-kind',
          type: 'generic',
          enabled: false,
          webhookConfigured: false,
          tokenConfigured: false,
          secretConfigured: false,
          allowFrom: [],
        },
      ],
    });
  });

  it('testBot POST /bots/test {name} 并解析 sent', async () => {
    const calls = mockFetch(() => json({ ok: true, sent: true }));
    const result = await withStoredToken('tok-test', () => testBot('feishu-main'));
    expect(calls[0]?.url).toBe('/bots/test');
    expect(calls[0]?.init.method).toBe('POST');
    expect((calls[0]?.init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ name: 'feishu-main' });
    expect(result).toEqual({ ok: true, sent: true });
  });

  it('listBots / testBot 失败时抛带中文说明的 ApiError', async () => {
    mockFetch(() => json({ ok: false, error: 'config_invalid', message: 'bots 配置格式错误' }, 500));
    await expect(listBots()).rejects.toMatchObject({
      status: 500,
      message: '读取机器人配置失败：bots 配置格式错误（config_invalid）',
    });

    mockFetch(() => json({ error: 'channel_not_found', message: '机器人渠道不存在' }, 404));
    const err = await testBot('missing').catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).message).toBe('发送测试消息失败：机器人渠道不存在（channel_not_found）');
  });

  it('createApi 实例同样暴露插件与机器人方法', async () => {
    const calls = mockFetch(({ url }) => {
      if (url === '/plugins') return json({ ok: true, plugins: [samplePlugin] });
      if (url.startsWith('/plugins/install')) return json({ ok: true, plugin: samplePlugin });
      if (url === '/plugins/toggle') return json({ ok: true, plugin: samplePlugin });
      if (url === '/plugins/uninstall') return json({ ok: true, removed: true });
      if (url === '/bots') {
        return json({ ok: true, enabled: false, channels: [] });
      }
      return json({ ok: true, sent: true });
    });
    const api = createApi('tok-client');
    await expect(api.listPlugins()).resolves.toEqual([samplePlugin]);
    await expect(
      api.installPluginFromPath('/tmp/p', { replace: true, trusted: true }),
    ).resolves.toEqual(samplePlugin);
    await expect(
      api.installPluginFromZip(new Blob(['PK']), { trusted: true }),
    ).resolves.toEqual(samplePlugin);
    await expect(api.togglePlugin('hello-plugin', true)).resolves.toEqual(samplePlugin);
    await expect(api.uninstallPlugin('hello-plugin')).resolves.toEqual({ ok: true, removed: true });
    await expect(api.listBots()).resolves.toEqual({ enabled: false, channels: [] });
    await expect(api.testBot('feishu-main')).resolves.toEqual({ ok: true, sent: true });

    expect(calls.map((call) => call.url)).toEqual([
      '/plugins',
      '/plugins/install?replace=1&trusted=true',
      '/plugins/install?trusted=true',
      '/plugins/toggle',
      '/plugins/uninstall',
      '/bots',
      '/bots/test',
    ]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      path: '/tmp/p',
      replace: true,
      trusted: true,
    });
    for (const call of calls) {
      expect((call.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-client');
    }
  });
});

describe('凭据（系统钥匙串）独立函数', () => {
  it('isValidCredentialProviderId 只接受 [A-Za-z0-9._-]+', () => {
    expect(isValidCredentialProviderId('deepseek')).toBe(true);
    expect(isValidCredentialProviderId('DeepSeek-v4.1_x')).toBe(true);
    expect(isValidCredentialProviderId('我的 DeepSeek')).toBe(false);
    expect(isValidCredentialProviderId('a/b')).toBe(false);
    expect(isValidCredentialProviderId('')).toBe(false);
    expect(isValidCredentialProviderId('  deepseek  ')).toBe(true);
  });

  it('listCredentials：GET /credentials 带 Bearer token，返回后端/可用性/stored', async () => {
    await withStoredToken('tok-cred', async () => {
      const calls = mockFetch(({ url }) => {
        expect(url).toBe('/credentials');
        return json({
          ok: true,
          backend: 'dpapi',
          available: true,
          stored: ['deepseek', 'backup'],
        });
      });
      const info = await listCredentials();
      expect(info).toEqual({
        ok: true,
        backend: 'dpapi',
        available: true,
        stored: ['deepseek', 'backup'],
      });
      expect(calls[0].init.method ?? 'GET').toBe('GET');
      expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(
        'Bearer tok-cred',
      );
    });
  });

  it('putCredential：PUT /credentials/{id} 发送 {"apiKey"} 并解析最新 stored', async () => {
    await withStoredToken('tok-cred', async () => {
      const calls = mockFetch(() =>
        json({
          ok: true,
          provider: 'deepseek',
          backend: 'keychain',
          available: true,
          stored: ['deepseek'],
        }),
      );
      const info = await putCredential('deepseek', 'sk-live-key');
      expect(info).toEqual({
        ok: true,
        provider: 'deepseek',
        backend: 'keychain',
        available: true,
        stored: ['deepseek'],
      });
      expect(calls[0].url).toBe('/credentials/deepseek');
      expect(calls[0].init.method).toBe('PUT');
      expect(JSON.parse(String(calls[0].init.body))).toEqual({ apiKey: 'sk-live-key' });
      expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(
        'Bearer tok-cred',
      );
    });
  });

  it('deleteCredential：DELETE /credentials/{id} 解析 deleted 与最新 stored', async () => {
    await withStoredToken('tok-cred', async () => {
      const calls = mockFetch(() =>
        json({
          ok: true,
          provider: 'deepseek',
          deleted: true,
          backend: 'file',
          available: false,
          stored: [],
        }),
      );
      const info = await deleteCredential('deepseek');
      expect(info).toEqual({
        ok: true,
        provider: 'deepseek',
        deleted: true,
        backend: 'file',
        available: false,
        stored: [],
      });
      expect(calls[0].url).toBe('/credentials/deepseek');
      expect(calls[0].init.method).toBe('DELETE');
    });
  });

  it('非法 providerId 本地拦截，不发请求且错误文案说明限制', async () => {
    const calls = mockFetch(() => json({ ok: true, stored: [] }));
    await expect(putCredential('我的 DeepSeek', 'sk-x')).rejects.toThrow(/仅支持字母、数字/);
    await expect(deleteCredential('a/b')).rejects.toThrow(/仅支持字母、数字/);
    expect(calls).toHaveLength(0);
  });

  it('401 映射为明确错误；400 优先使用后端 message；失败信息不含密钥', async () => {
    await withStoredToken('tok-cred', async () => {
      mockFetch(() => new Response('unauthorized', { status: 401 }));
      await expect(putCredential('deepseek', 'sk-live-key')).rejects.toMatchObject({
        message: expect.stringContaining('401'),
      });

      mockFetch(() =>
        json({ ok: false, error: 'invalid_provider_id', message: 'providerId 仅支持字母数字._-' }, 400),
      );
      let error: unknown;
      try {
        await putCredential('deepseek', 'sk-live-key');
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(400);
      expect((error as ApiError).message).toContain('providerId 仅支持字母数字._-');
      expect((error as ApiError).message).not.toContain('sk-live-key');
    });
  });
});
