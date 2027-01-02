/**
 * 后端崩溃自动恢复策略（纯逻辑，便于单测）。
 *
 * 后端进程意外退出时，桌面壳不再立刻弹模态框打断用户，而是在时间窗内自动重启；
 * 连续崩溃超过上限才回退到人工弹窗，避免崩溃循环把用户困在重启里。
 */

export interface CrashRecoveryOptions {
  /** 时间窗内允许自动重启的最大次数，默认 2 次（首次崩溃 + 一次重试）。 */
  maxAutoRestarts?: number;
  /** 统计时间窗（毫秒），默认 60 秒。 */
  windowMs?: number;
  /** 时钟注入，测试用。 */
  now?: () => number;
}

export interface CrashDecision {
  /** 是否应自动重启。 */
  auto: boolean;
  /** 本次是时间窗内的第几次崩溃（1 起）。 */
  attempt: number;
  /** 时间窗内允许的最大自动重启次数。 */
  maxAutoRestarts: number;
}

export class CrashRecovery {
  private readonly maxAutoRestarts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private crashes: number[] = [];

  constructor(options: CrashRecoveryOptions = {}) {
    this.maxAutoRestarts = Math.max(0, options.maxAutoRestarts ?? 2);
    this.windowMs = Math.max(1, options.windowMs ?? 60_000);
    this.now = options.now ?? Date.now;
  }

  /** 记录一次意外退出，并给出是否应自动重启。 */
  recordCrash(at: number = this.now()): CrashDecision {
    this.crashes = this.crashes.filter((t) => at - t < this.windowMs);
    this.crashes.push(at);
    const attempt = this.crashes.length;
    return { auto: attempt <= this.maxAutoRestarts, attempt, maxAutoRestarts: this.maxAutoRestarts };
  }

  /** 清零时间窗计数；后端稳定运行一段时间后或用户手动重启时调用。 */
  reset(): void {
    this.crashes = [];
  }

  /** 当前时间窗内已记录的崩溃次数（只读，便于日志与测试）。 */
  recentCount(at: number = this.now()): number {
    return this.crashes.filter((t) => at - t < this.windowMs).length;
  }
}

/** 崩溃记录：写入桌面用户数据目录的 crash.log，便于事后排查。 */
export function crashRecord(
  code: number | null,
  signal: string | null,
  at: number = Date.now(),
): string {
  return JSON.stringify({
    at: new Date(at).toISOString(),
    kind: 'backend-crash',
    code: code ?? null,
    signal: signal ?? null,
  });
}
