// Stylelint：样式层唯一静态检查入口，其余样式文件一律引用 token 变量
// theme.scss 是 token 的唯一出处，因此颜色字面量只在那里合法；其余样式文件一律引用变量。
export default {
  extends: ["stylelint-config-standard-scss"],
  rules: {
    "color-no-hex": [true, { message: "颜色必须引用 token 变量，不要写字面色值" }],
    "max-nesting-depth": 3,
    "declaration-no-important": true,
    // Tailwind 的 @tailwind / @apply / @screen 不是 SCSS 原生 at-rule，这里显式放行
    "scss/at-rule-no-unknown": [true, { ignoreAtRules: ["tailwind", "apply", "screen", "layer"] }],
  },
  overrides: [
    {
      files: ["web/src/theme.scss"],
      rules: {
        "color-no-hex": null,
      },
    },
  ],
};
