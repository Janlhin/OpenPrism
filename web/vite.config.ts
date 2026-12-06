import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "tailwindcss";
import autoprefixer from "autoprefixer";

export default defineConfig({
  plugins: [react()],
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
