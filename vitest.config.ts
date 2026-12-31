// 前端最小单测基建（P0-6）：只测 web/src 下不依赖 DOM/RTL 的纯逻辑，node 环境即可，不引入新依赖。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["web/src/**/*.test.ts"],
  },
});
