// ESLint 扁平配置（唯一代码规范入口，第二套 Linter 不再并存）
// 本仓库的工具链基线：ESLint 是唯一的代码静态检查入口，风格格式化统一交给 Prettier。
// 只开有拦截价值的规则：未使用符号、悬空 Promise、宽松相等、显式 any；风格格式化交给 Prettier。
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

const shared = {
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/no-explicit-any": "error",
  "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
  eqeqeq: ["error", "always"],
  // TS 自己检查未定义标识符；no-undef 不认识类型声明，对 TS 文件一律关闭（typescript-eslint 官方建议）
  "no-undef": "off",
};

export default tseslint.config(
  {
    ignores: [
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
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "test/**/*.ts", "vitest.config.ts"],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: shared,
  },
  {
    files: ["web/src/**/*.{ts,tsx}", "web/vite.config.ts"],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: shared,
  },
);
