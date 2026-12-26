/**
 * 真实浏览器压力测试页（由 `scripts/perf/timeline-stress.mjs` 驱动）。
 *
 * 通过 Vite dev server 访问 `/src/perf/timeline-stress.html?count=1000|5000`，
 * 用真实布局/真实 ResizeObserver 渲染 Timeline，而不是 jsdom 模拟。
 * 暴露 `window.__perf = { count, readyAt }` 供 CDP 脚本采样首屏时间。
 */
import { useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import '@mantine/core/styles.css';
import '@fontsource-variable/jetbrains-mono';
import '../styles/global.css';
import '../styles/cards.css';
import { Timeline } from '../components/Timeline';
import type { Block } from '../stores/reduce';

interface PerfState {
  count: number;
  /** 双 rAF 后记录：首屏窗口行已完成一次布局与绘制。 */
  readyAt: number;
}

declare global {
  interface Window {
    __perf?: PerfState;
  }
}

const params = new URLSearchParams(location.search);
const rawCount = Number(params.get('count') ?? 1000);
const count = Math.min(20000, Math.max(1, Number.isFinite(rawCount) ? Math.floor(rawCount) : 1000));
const outline = params.get('outline') !== '0';

const TOPICS = [
  '帮我核对构建脚本里新增的 Gradle 任务，确认没有破坏现有缓存',
  '检查会话回放的时间线渲染，找出滚动位置丢失的原因',
  '把审批卡的结算状态补全，并补上对应的单测',
  '审阅这个模块的错误处理，统一失败重试的提示文案',
  '分析工具卡展开后的高度抖动，给出修复方案',
  '核对搜索面板的跳转定位，目标块在更早分页时也要能滚过去',
  '为图片与文件消息补全回放逻辑，避免出现空气泡',
  '整理这份性能报告，列出首屏、DOM 数与滚动帧率',
];

/** 生成贴近真实长会话的混合块：用户/带 Markdown 的助手/短助手/思考。 */
function makeBlocks(total: number): Block[] {
  const blocks: Block[] = [];
  for (let i = 0; i < total; i += 1) {
    const turn = Math.floor(i / 4);
    switch (i % 4) {
      case 0:
        blocks.push({
          id: `u-${i}`,
          kind: 'user',
          text: `第 ${turn + 1} 轮：${TOPICS[turn % TOPICS.length]}（模块 m${turn % 40}）`,
          ...(outline ? { record: turn } : {}),
        });
        break;
      case 1:
        blocks.push({
          id: `a-${i}`,
          kind: 'assistant',
          text:
            `### 分析结果 ${i}\n\n` +
            `已检查 \`src/module-${i % 40}.ts\` 与相关测试：\n\n` +
            `- 构建通过，发现 ${i % 7} 个可优化点\n` +
            `- 第 ${(i % 5) + 1} 处依赖版本已对齐\n\n` +
            '```ts\n' +
            `export function check${i}(value: number): boolean {\n` +
            `  return value > ${i};\n` +
            '}\n' +
            '```\n',
        });
        break;
      case 2:
        blocks.push({
          id: `a-${i}`,
          kind: 'assistant',
          text: `已更新模块 \`m${i % 40}\`，运行测试通过（${3 + (i % 9)} 个用例）。接下来继续核对剩余差异。`,
        });
        break;
      default:
        blocks.push({
          id: `t-${i}`,
          kind: 'thinking',
          text: `正在核对第 ${i} 块的构建日志与依赖版本差异，准备下一步修改。`,
        });
    }
  }
  return blocks;
}

const blocks = makeBlocks(count);

function StressApp() {
  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        window.__perf = { count, readyAt: performance.now() };
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, []);

  return (
    <MantineProvider>
      <div
        data-testid="perf-shell"
        style={{ height: '100vh', width: '100vw', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      >
        <Timeline blocks={blocks} sessionId={`perf-${count}`} />
      </div>
    </MantineProvider>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<StressApp />);
