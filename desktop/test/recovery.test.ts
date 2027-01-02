import { describe, expect, it } from 'vitest';
import { CrashRecovery, crashRecord } from '../src/recovery';

describe('CrashRecovery 自动重启策略', () => {
  it('时间窗内前两次崩溃自动重启，第三次回退人工处理', () => {
    let t = 1000;
    const r = new CrashRecovery({ maxAutoRestarts: 2, windowMs: 60_000, now: () => t });
    expect(r.recordCrash()).toMatchObject({ auto: true, attempt: 1 });
    t += 5000;
    expect(r.recordCrash()).toMatchObject({ auto: true, attempt: 2 });
    t += 5000;
    expect(r.recordCrash()).toMatchObject({ auto: false, attempt: 3, maxAutoRestarts: 2 });
  });

  it('超过时间窗的旧崩溃不计入次数（时间窗滑动）', () => {
    let t = 0;
    const r = new CrashRecovery({ maxAutoRestarts: 1, windowMs: 30_000, now: () => t });
    expect(r.recordCrash().auto).toBe(true);
    t = 20_000;
    expect(r.recordCrash().auto).toBe(false);
    // 两次旧崩溃都已滑出 30s 窗口，重新允许自动重启
    t = 55_000;
    expect(r.recordCrash()).toMatchObject({ auto: true, attempt: 1 });
  });

  it('reset 后计数清零', () => {
    let t = 0;
    const r = new CrashRecovery({ maxAutoRestarts: 1, now: () => t });
    r.recordCrash();
    r.recordCrash();
    r.reset();
    expect(r.recentCount()).toBe(0);
    expect(r.recordCrash()).toMatchObject({ auto: true, attempt: 1 });
  });

  it('maxAutoRestarts=0 时永不自动重启', () => {
    const r = new CrashRecovery({ maxAutoRestarts: 0 });
    expect(r.recordCrash().auto).toBe(false);
  });

  it('crashRecord 输出可解析的 JSON 记录', () => {
    const line = crashRecord(3221225477, null, 1_700_000_000_000);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.kind).toBe('backend-crash');
    expect(parsed.code).toBe(3221225477);
    expect(parsed.signal).toBeNull();
    expect(typeof parsed.at).toBe('string');
  });
});
