import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 开发期把协议端点代理到 Java 服务（127.0.0.1:5200 是 RemoteServer 常用端口）。
// 运行时端口以 `Remote UI:` 日志为准；改端口只改这里的 target。
export default defineConfig({
  plugins: [react()],
  base: '/',
  server: {
    port: 5173,
    proxy: {
      '/events': 'http://127.0.0.1:5200',
      '/messages': 'http://127.0.0.1:5200',
      '/approvals': 'http://127.0.0.1:5200',
      '/sessions': 'http://127.0.0.1:5200',
      '/healthz': 'http://127.0.0.1:5200',
    },
  },
  build: { outDir: 'dist', sourcemap: false },
  test: {
    environment: 'jsdom',
    globals: true,
    // CI 覆盖率插桩下更慢：单测/钩子超时放宽，避免偶发超时（本地通常远低于该值）。
    testTimeout: 15_000,
    hookTimeout: 15_000,
    setupFiles: ['./src/setupTests.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    // 覆盖率：只统计产品源码（排除测试、基准、类型声明、入口与压测页），
    // 阈值按 2026-12 实测基线略低设置（见 docs/testing.md「覆盖率策略」）。
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.bench.ts',
        'src/setupTests.ts',
        'src/**/*.d.ts',
        'src/main.tsx',
        'src/perf/timeline-stress.tsx',
      ],
      // 实测基线（2026-12，916 个测试）：Statements 86.00% / Branches 78.47% /
      // Functions 91.72% / Lines 89.78%。阈值比基线低约 2–3 个百分点，避免正常
      // 重构或少量用例调整即误报，同时仍能拦住覆盖率明显下滑。调整基线请同步 docs/testing.md。
      thresholds: {
        statements: 84,
        branches: 76,
        functions: 89,
        lines: 87,
      },
    },
  },
});