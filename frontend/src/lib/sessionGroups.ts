/**
 * 侧栏会话列表的分组（M6-A 时间分组 + 置顶/归档分组）。
 *
 * 纯函数、无 React 依赖：Shell 渲染侧栏时调用 `groupSessions(sessions)` 即可拿到
 * 置顶 / 今天 / 昨天 / 更早 / 已归档（只返回非空组，顺序固定 pinned → today → yesterday → earlier → archived）。
 *
 * 口径：
 *  - `pinned === true` 的会话归入最前的「置顶」组，不再参与日期分组；
 *  - `archived === true` 的会话归入最后的「已归档」组，不再参与日期分组；
 *  - 同时 `pinned` 且 `archived` 时按 `pinned` 处理（服务端会规范化，前端仍保持稳）；
 *  - 其余会话按 **本地自然日** 切分（用本地年月日构造零点，兼容夏令时 23/25 小时日）；
 *  - `updatedAt` 是毫秒时间戳；缺失 / 0 / 非法值视为「新建或未落盘」，归入「今天」，
 *    排序时当作「刚刚」处理，浮在今天的普通会话之前（不会沉底或消失）；
 *  - 未来时间（时钟偏差等）同样归入「今天」；
 *  - 组内排序：`current === true` 的会话优先；其余按 `updatedAt` 降序；
 *    时间戳相同（或都缺失）时保持输入相对顺序（稳定排序）。置顶组与归档组沿用同一规则。
 */

import type { SessionInfo } from '../types/protocol';

export type SessionGroupKey = 'pinned' | 'today' | 'yesterday' | 'earlier' | 'archived';

/**
 * 协议层会话摘要的语义别名（`types/protocol.ts` 中实际类型名为 `SessionInfo`）。
 * 导出别名方便侧栏调用方统一从这里取类型，且与 `SessionInfo` 完全等价。
 */
export type SessionSummary = SessionInfo;

export interface SessionGroup {
  key: SessionGroupKey;
  label: string;
  sessions: SessionSummary[];
}

const GROUP_ORDER: readonly SessionGroupKey[] = [
  'pinned',
  'today',
  'yesterday',
  'earlier',
  'archived',
];

const GROUP_LABELS: Record<SessionGroupKey, string> = {
  pinned: '置顶',
  today: '今天',
  yesterday: '昨天',
  earlier: '更早',
  archived: '已归档',
};

/** 合法的毫秒时间戳：有限正数。缺失 / 0 / NaN / 非数字一律视为「没有时间戳」。 */
function hasValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** 本地自然日零点（毫秒）。用 Date 构造而非减 86400000，避免夏令时边界偏差。 */
function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 防御调用方传入非法 `now`：回退到当前时间，保证不抛异常。 */
function safeNow(now: number): number {
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
}

/** 排序用的有效时间：缺失时间戳按「刚刚」处理（新建/未落盘会话浮在今天顶部）。 */
function sortableTime(session: SessionSummary, now: number): number {
  return hasValidTimestamp(session.updatedAt) ? session.updatedAt : now;
}

/** 组内排序：current 优先 → updatedAt 降序 → 输入顺序（稳定）。不修改入参。 */
function sortGroup(group: readonly SessionSummary[], now: number): SessionSummary[] {
  return group
    .map((session, index) => ({ session, index }))
    .sort((a, b) => {
      const aPriority = a.session.current === true ? 0 : 1;
      const bPriority = b.session.current === true ? 0 : 1;
      if (aPriority !== bPriority) return aPriority - bPriority;

      const aTime = sortableTime(a.session, now);
      const bTime = sortableTime(b.session, now);
      if (aTime !== bTime) return bTime - aTime;

      // 时间相同或都缺失：保持输入相对顺序（显式 index 兜底，不依赖引擎排序稳定性）。
      return a.index - b.index;
    })
    .map((entry) => entry.session);
}

/**
 * 把会话按置顶 / 本地自然日 / 归档分组。
 *
 * @param sessions 会话列表（不要求已排序，不会被修改）
 * @param now      用于判定「今天/昨天」的基准时间（毫秒），默认当前时间；测试可注入固定值
 * @returns 非空分组，顺序 pinned → today → yesterday → earlier → archived
 */
export function groupSessions(
  sessions: readonly SessionSummary[],
  now: number = Date.now(),
): SessionGroup[] {
  const base = safeNow(now);
  const baseDate = new Date(base);
  const startOfToday = startOfLocalDay(base);
  // 昨天零点：用日期构造处理跨月 / 跨年 / 夏令时。
  const startOfYesterday = new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate() - 1,
  ).getTime();

  const buckets: Record<SessionGroupKey, SessionSummary[]> = {
    pinned: [],
    today: [],
    yesterday: [],
    earlier: [],
    archived: [],
  };

  // Array.isArray 兜底：即使调用方传了非数组（JS 侧）也不抛异常。
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || typeof session !== 'object') continue;

    // 置顶优先于归档：同时带两个标记时仍归入「置顶」，不在两组重复出现。
    if (session.pinned === true) {
      buckets.pinned.push(session);
      continue;
    }
    if (session.archived === true) {
      buckets.archived.push(session);
      continue;
    }

    const updatedAt: unknown = session.updatedAt;
    let key: SessionGroupKey;
    if (!hasValidTimestamp(updatedAt) || updatedAt >= startOfToday) {
      // 缺失 / 0 / 未来时间 → 今天
      key = 'today';
    } else if (updatedAt >= startOfYesterday) {
      key = 'yesterday';
    } else {
      key = 'earlier';
    }
    buckets[key].push(session);
  }

  return GROUP_ORDER.filter((key) => buckets[key].length > 0).map((key) => ({
    key,
    label: GROUP_LABELS[key],
    sessions: sortGroup(buckets[key], base),
  }));
}
