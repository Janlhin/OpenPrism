// Oxlint 扁平配置（唯一代码规范入口，第二套 Linter 不再并存）
// 本仓库的工具链基线：Oxlint 是唯一的代码静态检查入口，类型感知规则走 tsgolint（直接跑 TS 7），
// 风格格式化统一交给 Prettier。只开有拦截价值的规则：未使用符号、悬空 Promise、宽松相等、显式 any。
// 旧 ESLint 配置（eslint.config.js，#472 退役）的规则映射如下：
//   @typescript-eslint/no-explicit-any           → typescript/no-explicit-any
//   @typescript-eslint/no-unused-vars（^_ 豁免）  → eslint/no-unused-vars
//   @typescript-eslint/no-floating-promises      → typescript/no-floating-promises（type-aware，tsgolint）
//   eqeqeq / no-undef                            → 同名规则
//   no-restricted-syntax（客户端零时钟四条）       → 本地 JS 插件 zero-clock/no-client-clock（lint/zero-clock.mjs）
import { defineConfig } from "oxlint";

export default defineConfig({
  ignorePatterns: [
    "node_modules/**",
    "web/node_modules/**",
    "web/dist/**",
    "src-tauri/target/**",
    "src-tauri/gen/**",
    "coverage/**",
    "deploy/**",
    "prototype/**",
    "docs/**",
    "mydocs/**",
    // 第三方 skill 资产（vendored 打包产物），不是本项目代码
    ".agents/**",
    ".claude/**",
  ],
  rules: {
    "typescript/no-explicit-any": "error",
    "eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    eqeqeq: ["error", "always"],
    // TS 自己检查未定义标识符；no-undef 不认识类型声明，对 TS 文件一律关闭（typescript-eslint 官方建议）
    "no-undef": "off",
    // 类型感知规则走 tsgolint 后端（options.typeAware 等价 CLI --type-aware）；
    // typeCheck 不开：全量类型检查由 typecheck:web 门禁负责，lint 不重复
    "typescript/no-floating-promises": "error",
    // 以下规则来自 Oxlint 默认 correctness 分类，不在旧 ESLint 规则面内，等价迁移一并关闭
    "typescript/await-thenable": "off",
    "typescript/no-misused-spread": "off",
    "unicorn/no-new-array": "off",
    "unicorn/no-useless-fallback-in-spread": "off",
    "unicorn/no-useless-spread": "off",
  },
  options: {
    typeAware: true,
  },
  jsPlugins: ["./lint/zero-clock.mjs"],
  overrides: [
    {
      files: ["web/src/**/*.{ts,tsx}", "web/vite.config.ts"],
      env: { browser: true },
      rules: {
        "zero-clock/no-client-clock": "error",
      },
    },
  ],
});
