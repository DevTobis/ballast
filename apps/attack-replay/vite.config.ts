/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  // Relative asset paths, so the build works from any folder on any static host.
  base: "./",
  plugins: [react(), tailwindcss()],
  // The console's dev server is on 5173; `pnpm dev` starts both.
  server: { port: 5174 },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
