import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.js";

// Client tests: `npm test`. They live in test/, outside src/, so the i18n
// hard-coded-string check (which scans src/) and the production build never
// see them.
export default mergeConfig(viteConfig, defineConfig({
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{js,jsx}"],
  },
}));
