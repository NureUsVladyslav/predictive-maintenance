import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// У розробці запити /api проксуються на API (порт 3000). ABI контрактів лежать у каталозі abi/ на рівень вище.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: true,
    fs: { allow: [".."] },
    proxy: { "/api": process.env.API_URL ?? "http://127.0.0.1:3000" },
  },
  preview: { port: 5173, host: true, proxy: { "/api": process.env.API_URL ?? "http://127.0.0.1:3000" } },
});
