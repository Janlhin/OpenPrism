// 客户端零时钟插件（RTC#184 / 本仓 #250）：today 与日差只来自服务端（缝 A /api/today 的 date），
// 前端禁止用本地时钟做日期/时区计算。确需保留的非日期用途（节流/请求 key/时长窗口/上报时区）
// 必须行内 oxlint-disable + 注释说明，且只允许走 days.ts 的单一出口（browserTzOffsetMinutes/formatTs）。
// Oxlint 无原生 no-restricted-syntax，本插件以 ESLint 兼容 JS 插件 API 等价承载旧规则的四条 selector。
const messages = {
  noNewDate: "客户端零换算：禁止无参 new Date()（本地时钟）；today/日差一律用服务端日期字段（缝 A /api/today 的 date）",
  noDateNow:
    "客户端零换算：禁止 Date.now() 做日期语义计算；仅限非日期用途（节流/请求 key/时长），需行内 oxlint-disable + 注释",
  noTimezoneOffset:
    "客户端零换算：禁止读取本地时区做日期换算；上报浏览器时区统一走 days.ts 的 browserTzOffsetMinutes()",
  noToLocaleDateString:
    "客户端零换算：禁止 toLocaleDateString 本地日期格式化；服务端时间戳展示统一走 days.ts 的 formatTs()",
};

const isIdentifierNamed = (node, name) => node?.type === "Identifier" && node.name === name;

const noClientClock = {
  create(context) {
    return {
      NewExpression(node) {
        // 无参 new Date()（本地时钟）
        if (isIdentifierNamed(node.callee, "Date") && node.arguments?.length === 0) {
          context.report({ node, message: messages.noNewDate });
        }
      },
      CallExpression(node) {
        // Date.now()
        if (
          node.callee?.type === "MemberExpression" &&
          isIdentifierNamed(node.callee.object, "Date") &&
          isIdentifierNamed(node.callee.property, "now") &&
          !node.callee.computed
        ) {
          context.report({ node, message: messages.noDateNow });
        }
        // xxx.toLocaleDateString()
        if (
          node.callee?.type === "MemberExpression" &&
          isIdentifierNamed(node.callee.property, "toLocaleDateString") &&
          !node.callee.computed
        ) {
          context.report({ node, message: messages.noToLocaleDateString });
        }
      },
      MemberExpression(node) {
        // xxx.getTimezoneOffset（属性名命中即算，与旧 selector 一致）
        if (isIdentifierNamed(node.property, "getTimezoneOffset") && !node.computed) {
          context.report({ node, message: messages.noTimezoneOffset });
        }
      },
    };
  },
};

export default {
  meta: {
    name: "zero-clock",
  },
  rules: {
    "no-client-clock": noClientClock,
  },
};
