import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// 지도 앱은 Worker 정적 파일(/map/)로 나간다. 개발 중에는 /api를 wrangler dev(8787)로 넘긴다.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/map/",
  build: {
    outDir: fileURLToPath(new URL("../public/map", import.meta.url)),
    emptyOutDir: true,
    target: "es2022",
    chunkSizeWarningLimit: 1100
  },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8787" } }
});
