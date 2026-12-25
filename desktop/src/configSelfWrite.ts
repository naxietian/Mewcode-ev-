/**
 * 自身写盘标记：桌面端 saveConfig / 切换模型 / 审批模式 / 子智能体开关写 config.yaml 时
 * 记录时间戳，configWatcher 在收到文件事件时据此忽略自身写入，避免重复触发 reload。
 *
 * 纯时间窗（不比较内容）：宁可极少数“自身写盘后 1s 内的外部编辑”被忽略，
 * 也不要因为自身写盘导致重复 reload / 重启循环。外部编辑在 1s 之后保存仍会正常生效。
 */
export const CONFIG_SELF_WRITE_WINDOW_MS = 1_000;

let lastSelfWriteAt = 0;

/** 在写 config.yaml 前/后调用，告诉 watcher 这段时间内的文件事件来自自身。 */
export function markConfigSelfWrite(now: number = Date.now()): void {
  lastSelfWriteAt = now;
}

/** 当前是否处于自身写盘时间窗内。 */
export function isConfigSelfWriteRecent(
  now: number = Date.now(),
  windowMs: number = CONFIG_SELF_WRITE_WINDOW_MS,
): boolean {
  return lastSelfWriteAt > 0 && now - lastSelfWriteAt <= windowMs;
}

/** 仅测试用：清空时间窗，避免用例之间相互影响。 */
export function resetConfigSelfWrite(): void {
  lastSelfWriteAt = 0;
}
