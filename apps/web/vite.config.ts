import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 开发时前端在 5173，接口转发到单独跑的本地服务（pnpm --filter @vesper/server dev，端口 4321）
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: `http://127.0.0.1:${process.env.VESPER_PORT ?? 4321}`, ws: true },
    },
  },
  build: {
    rolldownOptions: { input: ["index.html", "figure.html"] },
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
});
