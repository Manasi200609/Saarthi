import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const parsedPort = Number.parseInt(process.env.PORT ?? "", 10);
const serverPort = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 8787;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // Bind all interfaces so a phone on the same Wi-Fi can reach the dev UI
    // (Desktop shows the Network URL; use http://<pc-lan-ip>:5173 on Android).
    host: true,
    proxy: {
      "/api": `http://localhost:${serverPort}`,
    },
  },
  build: {
    outDir: "dist",
  },
});
