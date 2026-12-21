import { create } from 'zustand';

export interface CommandInfo {
  name: string;
  description: string;
}

export interface Usage {
  input: number;
  output: number;
}

/** 当前上下文窗口占用（context_usage 事件 / 历史回放恢复）。 */
export interface ContextUsage {
  used: number;
  window: number;
}

/** 服务端 GET /sessions/{id}/usage 返回的逐轮用量。 */
export interface UsageTurn {
  turn: number;
  input: number;
  output: number;
}

export interface UiState {
  phase: 'idle' | 'streaming';
  commands: CommandInfo[];
  lastError: string | null;
  /** 最近一次 usage 事件（每个 run 的累计快照）；null = 本会话还没收到。 */
  usage: Usage | null;
  /** 本会话累计用量：GET /sessions/{id}/usage 的 totals（权威值）。 */
  usageTotals: Usage;
  /** 本会话逐轮用量：GET /sessions/{id}/usage 的 turns（权威值）；空数组 = 还没有记录。 */
  usageTurns: UsageTurn[];
  /** 最近一次 context_usage 事件；null = 还没收到。 */
  contextUsage: ContextUsage | null;
  setPhase: (phase: 'idle' | 'streaming') => void;
  setCommands: (commands: CommandInfo[]) => void;
  setLastError: (error: string | null) => void;
  setUsage: (usage: Usage | null) => void;
  setUsageTotals: (totals: Usage) => void;
  setUsageTurns: (turns: UsageTurn[]) => void;
  setContextUsage: (usage: ContextUsage | null) => void;
}

export const useUiStore = create<UiState>((set) => ({
  phase: 'idle',
  commands: [],
  lastError: null,
  usage: null,
  usageTotals: { input: 0, output: 0 },
  usageTurns: [],
  contextUsage: null,
  setPhase: (phase) => set({ phase }),
  setCommands: (commands) => set({ commands }),
  setLastError: (lastError) => set({ lastError }),
  setUsage: (usage) => set({ usage }),
  setUsageTotals: (usageTotals) => set({ usageTotals }),
  setUsageTurns: (usageTurns) => set({ usageTurns }),
  setContextUsage: (contextUsage) => set({ contextUsage }),
}));
