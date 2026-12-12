import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      "packages/superagent-core",
      "packages/protocol",
      "packages/harness-core",
      "packages/driver-local",
      "packages/driver-sandbox",
      "packages/browser-slot-agent",
      "packages/harness-server",
      "packages/ui",
      "apps/web",
      "apps/admin",
      "apps/control-plane"
    ]
  }
});
