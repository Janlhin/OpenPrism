// 提交信息校验：沿用 Conventional Commits 的骨架，type 枚举按本仓库实际提交习惯登记。
// 本仓库提交多为直述中文长句，下面几条会被中文长句误伤的规则一律关闭。
// 本地插件规则：拦截「合成」提交（#385，见 AGENTS.md 禁止事项 7 与 DECISIONS.md D-27）。
// 多 PR 不再手工堆进一个提交，各自用标准 merge / squash 落地，保证可独立 revert。
const noSynthesisRule = {
  rules: {
    'no-synthesis-commit': ({ subject }) => [
      !/合成/.test(subject ?? ''),
      '禁止「合成」提交：按 PR 分别用标准 merge 或 squash 合并，一条提交只做一件事（见 DECISIONS.md D-27）',
    ],
  },
};

export default {
  extends: ['@commitlint/config-conventional'],
  plugins: [noSynthesisRule],
  rules: {
    'type-enum': [
      2,
      'always',
      ['web', 'feat', 'fix', 'refactor', 'perf', 'docs', 'test', 'chore', 'ci', 'build', 'style', 'revert'],
    ],
    // 中文没有大小写之分，不查标题大小写
    'subject-case': [0],
    // 标题末尾允许留句号以外的自然写法，不查句尾停点
    'subject-full-stop': [0],
    // 直述长句不卡标题长度
    'header-max-length': [0],
    // 正文按自然段写，不卡单行长度
    'body-max-line-length': [0],
    // 禁止标题含「合成」的提交（本地插件规则）
    'no-synthesis-commit': [2, 'always'],
  },
};
