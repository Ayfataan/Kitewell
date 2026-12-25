import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    // JSX files can opt into jsdom with @vitest-environment jsdom.
    include: ["src/**/*.test.{js,jsx}", "pwa/**/*.test.js"],
    setupFiles: ["src/sequenceCoordinator.setup.js"],
  },
});
