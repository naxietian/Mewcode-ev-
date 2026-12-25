/**
 * 跨组件跳转到时间线指定块（搜索跳转 / 右侧步骤 / 检查点等）。
 * Timeline 监听该事件：目标块被历史分页折叠在更早页时先展开 `visibleFrom`，再在 DOM 就绪后滚动。
 * 已挂载的块由调用方自行滚动即可，事件只作为“目标尚未挂载”的兜底。
 */
export const TIMELINE_JUMP_EVENT = 'mew:timeline-jump';

export interface TimelineJumpDetail {
  /** 定位到带 `data-block-id` 的块（步骤/检查点等）。 */
  blockId?: string;
  /** 定位到带 `data-record` 的用户消息块（搜索跳转）。 */
  record?: number;
  /** 直接按绝对块下标定位。 */
  blockIndex?: number;
}
