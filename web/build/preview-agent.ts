// The scripts that go into a previewed page (src/preview-agent). They run in
// somebody else's page, so each is one classic script without imports, at a name
// that the daemon knows: it writes the first into the page and serves the others
// (src/server/preview/proxy.rs).
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { outDirPlugin } from "./finish.ts";

const SOURCES = fileURLToPath(new URL("../src/preview-agent/", import.meta.url));

export function previewAgent() {
  return outDirPlugin("preview-agent", async (outDir) => {
    await Promise.all(["boot", "agent", "draw"].map((name) => build({
      configFile: false,
      publicDir: false,
      logLevel: "warn",
      build: {
        outDir: join(outDir, "preview"),
        emptyOutDir: false,
        reportCompressedSize: false,
        lib: { entry: join(SOURCES, `${name}.ts`), formats: ["iife"], name: "pulse", fileName: () => `${name}.js` },
      },
    })));
  });
}
