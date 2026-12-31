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

// S4/S5 客户端零换算（RTC#184 / 本仓 #250）：today 与日差只来自服务端（缝 A /api/today 的 date），
// 前端禁止用本地时钟做日期/时区计算。确需保留的非日期用途（节流/请求 key/时长窗口/上报时区）
// 必须行内 eslint-disable + 注释说明，且只允许走 days.ts 的单一出口（browserTzOffsetMinutes/formatTs）。
const zeroClockRules = {
  "no-restricted-syntax": [
    "error",
    {
      selector: "NewExpression[callee.name='Date'][arguments.length=0]",
      message:
        "客户端零换算：禁止无参 new Date()（本地时钟）；today/日差一律用服务端日期字段（缝 A /api/today 的 date）",
    },
    {
      selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
      message:
        "客户端零换算：禁止 Date.now() 做日期语义计算；仅限非日期用途（节流/请求 key/时长），需行内 eslint-disable + 注释",
    },
    {
      selector: "MemberExpression[property.name='getTimezoneOffset']",
      message: "客户端零换算：禁止读取本地时区做日期换算；上报浏览器时区统一走 days.ts 的 browserTzOffsetMinutes()",
    },
    {
      selector: "CallExpression[callee.property.name='toLocaleDateString']",
      message: "客户端零换算：禁止 toLocaleDateString 本地日期格式化；服务端时间戳展示统一走 days.ts 的 formatTs()",
    },
  ],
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
    files: ["web/src/**/*.{ts,tsx}", "web/vite.config.ts"],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: { ...shared, ...zeroClockRules },
  },
);
