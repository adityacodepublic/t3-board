import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    "bridge-daemon": "src/bridge-daemon.ts",
    "mcp-stdio": "src/mcp-stdio.ts",
  },
  format: "esm",
  platform: "node",
  target: "node20",
  outDir: "dist",
  clean: true,
  dts: false,
  fixedExtension: false,
});
