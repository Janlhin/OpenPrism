// 前端最小单测基建（P0-6）：只测 web/src 下不依赖 DOM/RTL 的纯逻辑，node 环境即可，不引入新依赖。
// #387：启用 v8 覆盖率并按当前单测基线设起步阈值（1.25% 语句 / 45.28% 分支 / 11.37% 函数），随测试补齐逐步上调。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["web/src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["web/src/**/*.{ts,tsx}"],
      reporter: ["text"],
      thresholds: {
        statements: 1,
        branches: 40,
        functions: 10,
        lines: 1,
      },
    },
  },
});
