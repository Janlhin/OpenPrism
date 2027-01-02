import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "tailwindcss";
import autoprefixer from "autoprefixer";

export default defineConfig({
  plugins: [react()],
  // #327：Markdown 解析栈与 React 运行时拆成独立 chunk，首屏不再加载全部页面
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules")) {
            if (
              /react-markdown|remark-|unified|mdast|micromark|vfile|hast|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|character-entities|bail|is-plain-obj|trough|zwitch|longest-streak|markdown-table|devlop|escape-string-regexp/.test(
                id,
              )
            ) {
              return "markdown";
            }
            if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("/scheduler/")) {
              return "react-vendor";
            }
          }
          return undefined;
        },
      },
    },
  },
  // PostCSS 配置内联（原 postcss.config.js，2026-12-06 全 TS 化）：少一个配置文件，且类型能跟着 vite 走
  css: {
    postcss: {
      plugins: [tailwindcss(), autoprefixer()],
    },
  },
  server: {
    proxy: {
      // dev 下 /api 代理到本地服务器（SSE 不缓冲）
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: true },
    },
  },
});
