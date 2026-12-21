import { describe, expect, it } from 'vitest';
import { groupSessions, type SessionGroup, type SessionSummary } from './sessionGroups';
import type { SessionInfo } from '../types/protocol';

/** 本地时间构造（测试与实现都用本地自然日口径，避免依赖运行环境时区）。 */
function at(
  year: number,
  monthIndex: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
): number {
  return new Date(year, monthIndex, day, hour, minute, second, ms).getTime();
}

function session(sessionId: string, updatedAt?: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { sessionId, ...(updatedAt === undefined ? {} : { updatedAt }), ...extra };
}

/** 拍平成「组 key → 会话 id 列表」，便于断言分组与组内顺序。 */
function shape(groups: SessionGroup[]): Record<string, string[]> {
  return Object.fromEntries(groups.map((g) => [g.key, g.sessions.map((s) => s.sessionId)]));
}

describe('groupSessions（会话按本地自然日分组）', () => {
  const now = at(2026, 2, 10, 15, 0); // 2026-03-10 15:00 本地时间

  it('按本地自然日分为今天/昨天/更早，只返回非空组且顺序固定', () => {
    const sessions: SessionInfo[] = [
      session('earlier-1', at(2026, 2, 8, 12, 0)),
      session('yesterday-1', at(2026, 2, 9, 23, 59, 59)),
      session('today-1', at(2026, 2, 10, 9, 0)),
      session('earlier-2', at(2025, 11, 31, 12, 0)),
      session('today-2', at(2026, 2, 10, 14, 30)),
    ];

    const groups = groupSessions(sessions, now);

    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', 'earlier']);
    expect(groups.map((g) => g.label)).toEqual(['今天', '昨天', '更早']);
    expect(shape(groups)).toEqual({
      today: ['today-2', 'today-1'],
      yesterday: ['yesterday-1'],
      // 2026-03-08 晚于 2025-12-31：更早组内同样按 updatedAt 降序
      earlier: ['earlier-1', 'earlier-2'],
    });
  });

  it('只返回非空分组：没有今天会话时不会出现空的「今天」组', () => {
    const groups = groupSessions([session('old', at(2026, 1, 1, 8, 0))], now);
    expect(groups.map((g) => g.key)).toEqual(['earlier']);
    expect(groups[0]?.label).toBe('更早');
    expect(groups).toHaveLength(1);
  });

  it('缺失 / 0 / 非法 updatedAt 的会话归入今天，且不会沉底', () => {
    const sessions: SessionSummary[] = [
      session('timed-early', at(2026, 2, 10, 8, 0)),
      session('missing'),
      session('zero', 0),
      session('timed-late', at(2026, 2, 10, 14, 0)),
      session('nan', Number.NaN),
      session('negative', -1),
    ];

    const groups = groupSessions(sessions, now);

    expect(groups.map((g) => g.key)).toEqual(['today']);
    // 缺失时间的按「刚刚」处理：保持输入相对顺序，浮在今天普通会话之前。
    expect(shape(groups).today).toEqual([
      'missing',
      'zero',
      'nan',
      'negative',
      'timed-late',
      'timed-early',
    ]);
  });

  it('current 会话在组内置顶，其余按 updatedAt 降序', () => {
    const sessions: SessionSummary[] = [
      session('t-10', at(2026, 2, 10, 10, 0)),
      session('t-12', at(2026, 2, 10, 12, 0)),
      session('t-current', at(2026, 2, 10, 9, 0), { current: true }),
      session('t-11', at(2026, 2, 10, 11, 0)),
      session('y-08', at(2026, 2, 9, 8, 0)),
      session('y-current', at(2026, 2, 9, 7, 0), { current: true }),
      session('y-20', at(2026, 2, 9, 20, 0)),
    ];

    const groups = groupSessions(sessions, now);

    expect(shape(groups)).toEqual({
      today: ['t-current', 't-12', 't-11', 't-10'],
      yesterday: ['y-current', 'y-20', 'y-08'],
    });
    // current 只在所属组内置顶，不会把「昨天」的会话抬进「今天」
    expect(groups[1]?.sessions[0]?.current).toBe(true);
  });

  it('current 且缺失时间戳的会话归今天并置顶', () => {
    const sessions: SessionSummary[] = [
      session('timed', at(2026, 2, 10, 14, 0)),
      session('current-new', undefined, { current: true }),
      session('plain-new'),
    ];

    const groups = groupSessions(sessions, now);

    expect(shape(groups)).toEqual({ today: ['current-new', 'plain-new', 'timed'] });
  });

  it('空数组返回空分组，不抛异常', () => {
    expect(groupSessions([], now)).toEqual([]);
  });

  it('相同时间戳保持输入相对顺序（稳定排序）', () => {
    const same = at(2026, 2, 10, 10, 0);
    const groups = groupSessions(
      [
        session('a', same),
        session('later', at(2026, 2, 10, 11, 0)),
        session('b', same),
        session('c', same),
      ],
      now,
    );

    expect(shape(groups).today).toEqual(['later', 'a', 'b', 'c']);
  });

  it('多个 current 会话之间仍按 updatedAt 降序', () => {
    const groups = groupSessions(
      [
        session('c-old', at(2026, 2, 10, 8, 0), { current: true }),
        session('plain', at(2026, 2, 10, 12, 0)),
        session('c-new', at(2026, 2, 10, 9, 0), { current: true }),
      ],
      now,
    );

    expect(shape(groups).today).toEqual(['c-new', 'c-old', 'plain']);
  });

  it('未来时间归入今天', () => {
    const groups = groupSessions(
      [
        session('future-2d', at(2026, 2, 12, 10, 0)),
        session('future-1d', at(2026, 2, 11, 0, 0, 1)),
        session('today', at(2026, 2, 10, 14, 0)),
      ],
      now,
    );

    expect(groups.map((g) => g.key)).toEqual(['today']);
    expect(shape(groups).today).toEqual(['future-2d', 'future-1d', 'today']);
  });

  it('午夜边界：00:00:00.000 属于新的一天，前一天 23:59:59.999 属于昨天', () => {
    const midnight = at(2026, 2, 10, 0, 0, 0, 0);
    const groups = groupSessions(
      [
        session('just-before-midnight', at(2026, 2, 9, 23, 59, 59, 999)),
        session('exactly-midnight', at(2026, 2, 10, 0, 0, 0, 0)),
        session('yesterday-start', at(2026, 2, 9, 0, 0, 0, 0)),
        session('day-before-start', at(2026, 2, 8, 23, 59, 59, 999)),
      ],
      midnight,
    );

    expect(shape(groups)).toEqual({
      today: ['exactly-midnight'],
      yesterday: ['just-before-midnight', 'yesterday-start'],
      earlier: ['day-before-start'],
    });
  });

  it('跨年边界：元旦凌晨时 12 月 31 日属于昨天', () => {
    const newYear = at(2026, 0, 1, 0, 30);
    const groups = groupSessions(
      [
        session('ny-eve-late', at(2025, 11, 31, 23, 59)),
        session('ny-eve-start', at(2025, 11, 31, 0, 0)),
        session('ny-day', at(2026, 0, 1, 0, 0)),
        session('two-days-ago', at(2025, 11, 30, 23, 59)),
      ],
      newYear,
    );

    expect(shape(groups)).toEqual({
      today: ['ny-day'],
      yesterday: ['ny-eve-late', 'ny-eve-start'],
      earlier: ['two-days-ago'],
    });
  });

  it('跨月边界：月初凌晨时上月最后一天属于昨天', () => {
    const firstOfMonth = at(2026, 1, 1, 0, 10); // 2026-02-01 00:10
    const groups = groupSessions(
      [
        session('last-month', at(2026, 0, 28, 23, 59)), // 2026-01-28
        session('yesterday', at(2026, 0, 31, 18, 0)), // 2026-01-31
        session('today', at(2026, 1, 1, 0, 5)), // 2026-02-01
      ],
      firstOfMonth,
    );

    expect(shape(groups)).toEqual({
      today: ['today'],
      yesterday: ['yesterday'],
      earlier: ['last-month'],
    });
  });

  it('不修改入参（数组与会话对象），可安全传入冻结数据', () => {
    const input: SessionSummary[] = Object.freeze([
      Object.freeze(session('b', at(2026, 2, 10, 10, 0))),
      Object.freeze(session('a', at(2026, 2, 10, 12, 0))),
      Object.freeze(session('c', at(2026, 2, 8, 12, 0))),
    ]) as unknown as SessionSummary[];

    const groups = groupSessions(input, now);

    expect(shape(groups)).toEqual({
      today: ['a', 'b'],
      earlier: ['c'],
    });
    expect(input.map((s) => s.sessionId)).toEqual(['b', 'a', 'c']);
  });

  it('异常输入不抛异常：非法 now、null 条目、非数字时间戳', () => {
    const messy = [
      null,
      { sessionId: 'bad-ts', updatedAt: 'not-a-number' },
      { sessionId: 'ok', updatedAt: at(2026, 2, 10, 9, 0) },
    ] as unknown as SessionSummary[];

    expect(() => groupSessions(messy, Number.NaN)).not.toThrow();
    expect(() => groupSessions(messy, Number.POSITIVE_INFINITY)).not.toThrow();
    expect(() => groupSessions(undefined as unknown as SessionSummary[], now)).not.toThrow();

    const groups = groupSessions(messy, now);
    expect(shape(groups).today).toEqual(['bad-ts', 'ok']);
  });
});

describe('groupSessions（置顶 / 归档分组）', () => {
  const now = at(2026, 2, 10, 15, 0); // 2026-03-10 15:00 本地时间

  it('置顶组最前、归档组最后，且置顶/归档会话不再出现在日期组', () => {
    const sessions: SessionSummary[] = [
      session('earlier-1', at(2026, 2, 1, 12, 0)),
      session('pinned-old', at(2026, 2, 9, 8, 0), { pinned: true }),
      session('today-1', at(2026, 2, 10, 10, 0)),
      session('archived-today', at(2026, 2, 10, 12, 0), { archived: true }),
      session('pinned-new', at(2026, 2, 10, 9, 0), { pinned: true }),
      session('yesterday-1', at(2026, 2, 9, 20, 0)),
      session('archived-old', at(2025, 11, 31, 12, 0), { archived: true }),
      session('today-2', at(2026, 2, 10, 14, 0)),
    ];

    const groups = groupSessions(sessions, now);

    expect(groups.map((g) => g.key)).toEqual([
      'pinned',
      'today',
      'yesterday',
      'earlier',
      'archived',
    ]);
    expect(groups.map((g) => g.label)).toEqual(['置顶', '今天', '昨天', '更早', '已归档']);
    expect(shape(groups)).toEqual({
      pinned: ['pinned-new', 'pinned-old'],
      today: ['today-2', 'today-1'],
      yesterday: ['yesterday-1'],
      earlier: ['earlier-1'],
      archived: ['archived-today', 'archived-old'],
    });

    // 每个会话恰好出现一次：置顶/归档不会既在特殊组又在日期组。
    const ids = groups.flatMap((g) => g.sessions.map((s) => s.sessionId));
    expect(ids).toHaveLength(sessions.length);
    expect(new Set(ids).size).toBe(sessions.length);
    // 今天时间戳的归档项只在 archived 组，置顶项也不落回日期组
    expect(shape(groups).today).not.toContain('archived-today');
    expect(shape(groups).archived).toContain('archived-today');
    expect(shape(groups).today).not.toContain('pinned-old');
  });

  it('没有置顶/归档标记时输出与旧版完全一致（pinned/archived 为 false 同样视为未标记）', () => {
    const sessions: SessionSummary[] = [
      session('today-1', at(2026, 2, 10, 9, 0), { pinned: false, archived: false }),
      session('yesterday-1', at(2026, 2, 9, 23, 59, 59)),
      session('earlier-1', at(2026, 2, 8, 12, 0)),
    ];

    const groups = groupSessions(sessions, now);

    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', 'earlier']);
    expect(groups.map((g) => g.label)).toEqual(['今天', '昨天', '更早']);
    expect(shape(groups)).toEqual({
      today: ['today-1'],
      yesterday: ['yesterday-1'],
      earlier: ['earlier-1'],
    });
  });

  it('只返回出现的特殊组：仅置顶时无 archived 组，仅归档时无 pinned 组', () => {
    const onlyPinned = groupSessions(
      [session('p', at(2026, 2, 10, 9, 0), { pinned: true }), session('t', at(2026, 2, 10, 10, 0))],
      now,
    );
    expect(onlyPinned.map((g) => g.key)).toEqual(['pinned', 'today']);
    expect(onlyPinned.map((g) => g.label)).toEqual(['置顶', '今天']);
    expect(shape(onlyPinned)).toEqual({ pinned: ['p'], today: ['t'] });

    const onlyArchived = groupSessions(
      [session('a', at(2026, 2, 10, 9, 0), { archived: true })],
      now,
    );
    expect(onlyArchived.map((g) => g.key)).toEqual(['archived']);
    expect(onlyArchived.map((g) => g.label)).toEqual(['已归档']);
    expect(shape(onlyArchived)).toEqual({ archived: ['a'] });
  });

  it('同时带 pinned 与 archived 标记时按 pinned 处理，仅出现在置顶组', () => {
    const groups = groupSessions(
      [
        session('both', at(2026, 2, 10, 9, 0), { pinned: true, archived: true }),
        session('plain', at(2026, 2, 10, 10, 0)),
      ],
      now,
    );

    expect(groups.map((g) => g.key)).toEqual(['pinned', 'today']);
    expect(shape(groups)).toEqual({ pinned: ['both'], today: ['plain'] });
    expect(shape(groups).archived).toBeUndefined();
  });

  it('置顶组内排序沿用 current 优先、updatedAt 降序、输入顺序，缺失时间戳按刚刚处理', () => {
    const groups = groupSessions(
      [
        session('p-old', at(2026, 2, 10, 8, 0), { pinned: true }),
        session('p-current', at(2026, 2, 10, 7, 0), { pinned: true, current: true }),
        session('p-missing', undefined, { pinned: true }),
        session('p-new', at(2026, 2, 10, 14, 0), { pinned: true }),
        session('p-same-a', at(2026, 2, 10, 10, 0), { pinned: true }),
        session('p-same-b', at(2026, 2, 10, 10, 0), { pinned: true }),
      ],
      now,
    );

    expect(shape(groups).pinned).toEqual([
      'p-current',
      'p-missing',
      'p-new',
      'p-same-a',
      'p-same-b',
      'p-old',
    ]);
  });

  it('归档组内排序沿用 current 优先、updatedAt 降序、输入顺序', () => {
    const groups = groupSessions(
      [
        session('a-old', at(2026, 2, 9, 8, 0), { archived: true }),
        session('a-new', at(2026, 2, 10, 14, 0), { archived: true }),
        session('a-current', at(2025, 11, 31, 7, 0), { archived: true, current: true }),
        session('a-same-a', at(2026, 2, 8, 10, 0), { archived: true }),
        session('a-same-b', at(2026, 2, 8, 10, 0), { archived: true }),
      ],
      now,
    );

    expect(shape(groups)).toEqual({
      archived: ['a-current', 'a-new', 'a-old', 'a-same-a', 'a-same-b'],
    });
  });

  it('归档会话即便 updatedAt 是今天或昨天也不参与日期分组', () => {
    const groups = groupSessions(
      [
        session('today', at(2026, 2, 10, 9, 0)),
        session('archived-today', at(2026, 2, 10, 14, 0), { archived: true }),
        session('archived-yesterday', at(2026, 2, 9, 14, 0), { archived: true }),
        session('archived-earlier', at(2026, 1, 1, 14, 0), { archived: true }),
      ],
      now,
    );

    expect(groups.map((g) => g.key)).toEqual(['today', 'archived']);
    expect(shape(groups)).toEqual({
      today: ['today'],
      archived: ['archived-today', 'archived-yesterday', 'archived-earlier'],
    });
  });
});
