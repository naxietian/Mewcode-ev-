import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 设置弹窗的滚动/布局回归护栏。
 *
 * 背景：
 * - 全屏 `backdrop-filter` 叠加弹窗 `animation-fill-mode: both` 残留的 transform，
 *   会让设置页滚动从合成器滚动退化成主线程重绘（实测 90 帧中 87 帧 >25ms）。
 * - 模型选择器的 trigger 位于纵向 flex 容器 `.mew-model-picker` 内，
 *   把 `flex: 0 1 280px` 写在 trigger 上会被当成 flex-basis = 高度 280px。
 */
const css = readFileSync(resolve(process.cwd(), 'src/styles/global.css'), 'utf8');

function ruleBody(selector: string, source = css): string {
  const start = source.indexOf(`${selector} {`);
  expect(start, `missing rule: ${selector}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('}', start);
  return source.slice(start, end + 1);
}

describe('设置弹窗滚动与模型选择器布局', () => {
  it('弹窗遮罩不做全屏 backdrop-filter，弹窗动画不长期保留 transform', () => {
    const backdrop = ruleBody('.mew-modal-backdrop');
    expect(backdrop).not.toContain('backdrop-filter');
    const modal = ruleBody('.mew-modal');
    expect(modal).not.toMatch(/animation:[^;]*\bboth\b/);
  });

  it('模型选择器的宽度设在纵向容器上，trigger 保持 36px 高', () => {
    const picker = ruleBody('.mew-models-picker-row .mew-model-picker');
    expect(picker).toContain('flex: 0 1 280px');
    const trigger = ruleBody('.mew-models-picker-row .mew-model-picker-trigger');
    expect(trigger).not.toContain('flex: 0 1 280px');
    expect(trigger).toContain('height: 36px');
    expect(trigger).toContain('width: 100%');
  });

  it('设置页滚动容器阻止滚动链穿透', () => {
    for (const selector of [
      '.mew-settings-content',
      '.mew-model-form',
      '.mew-models-list',
      '.mew-model-provider-list',
      '.mew-settings-nav-scroll',
    ]) {
      expect(ruleBody(selector)).toContain('overscroll-behavior: contain');
    }
  });
});
