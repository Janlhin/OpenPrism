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
    // 空行风格归 Prettier 管：它重排 SCSS 之后，这批「空行前后」规则会与它互相打脸，
    // 这里只留规则语义（颜色、嵌套、!important），不再和格式化工具争排版
    "rule-empty-line-before": null,
    "at-rule-empty-line-before": null,
    "declaration-empty-line-before": null,
    "comment-empty-line-before": null,
    "custom-property-empty-line-before": null,
    "scss/dollar-variable-empty-line-before": null,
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
