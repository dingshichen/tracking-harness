import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

export default defineConfig(({ mode }) => {
  const appEnv = mode === "test" ? {} : loadEnv(mode, __dirname, ["VITE_", "CONTROL_CENTER_"]);
  const rootEnv = mode === "test" ? {} : loadEnv(mode, repoRoot, ["VITE_", "CONTROL_CENTER_"]);
  const startupControlCenterUrl =
    mode === "test"
      ? ""
      : (
          process.env.VITE_CONTROL_CENTER_URL ||
          process.env.CONTROL_CENTER_URL ||
          appEnv.VITE_CONTROL_CENTER_URL ||
          appEnv.CONTROL_CENTER_URL ||
          rootEnv.VITE_CONTROL_CENTER_URL ||
          rootEnv.CONTROL_CENTER_URL ||
          ""
        ).trim();

  const startupControlCenterPortalUrl =
    mode === "test"
      ? ""
      : (
          process.env.VITE_CONTROL_CENTER_PORTAL_URL ||
          process.env.CONTROL_CENTER_PORTAL_URL ||
          appEnv.VITE_CONTROL_CENTER_PORTAL_URL ||
          appEnv.CONTROL_CENTER_PORTAL_URL ||
          rootEnv.VITE_CONTROL_CENTER_PORTAL_URL ||
          rootEnv.CONTROL_CENTER_PORTAL_URL ||
          ""
        ).trim();

  return {
    plugins: [react(), tailwindcss()],
    define: {
      __STARTUP_CONTROL_CENTER_URL__: JSON.stringify(startupControlCenterUrl),
      __STARTUP_CONTROL_CENTER_PORTAL_URL__: JSON.stringify(startupControlCenterPortalUrl)
    },
    clearScreen: false,
    server: {
      host: "127.0.0.1",
      port: 15174,
      strictPort: true
    }
  };
});
