// Bundles page.jsx with the app's own plugins and stylesheet, so the replay runs the
// production component under the production CSS without starting the whole app.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordBundle } from "../coverage.mjs";

const HERE = fileURLToPath(new URL("./", import.meta.url));
const WEB = fileURLToPath(new URL("../../../web/", import.meta.url));
const webRequire = createRequire(join(WEB, "package.json"));
const fromWeb = (name) => import(pathToFileURL(webRequire.resolve(name)).href);

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

/**
 * Builds the page and serves it.
 *
 * @param {{ src?: string }} [options] `src`: another `web/src` to take the components
 *   from, for comparing two versions of the viewport with one harness
 * @returns {Promise<{ url: string, stop: () => void }>}
 */
export async function serveReplayPage({ src = join(WEB, "src") } = {}) {
  const [{ build }, react, tailwind] = await Promise.all([fromWeb("vite"), fromWeb("@vitejs/plugin-react"), fromWeb("@tailwindcss/vite")]);
  const out = mkdtempSync(join(tmpdir(), "omp-scroll-replay-"));
  await build({
    root: WEB,
    configFile: false,
    logLevel: "error",
    mode: "production",
    define: {
      "import.meta.env.VITE_RELEASE_ID": '"replay"',
      "import.meta.env.VITE_PROTOCOL_VERSION": "1",
      "import.meta.env.VITE_MIN_CLIENT_PROTOCOL_VERSION": "1",
    },
    // page.jsx lives outside web/: its packages are the app's.
    resolve: { alias: { "@": src }, dedupe: ["react", "react-dom", "shiki"] },
    plugins: [react.default(), tailwind.default(), recordBundle()],
    build: {
      outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, copyPublicDir: false,
      rollupOptions: { input: join(HERE, "page.jsx"), output: { entryFileNames: "page.js", assetFileNames: "[name][extname]" } },
    },
  });
  writeFileSync(join(out, "index.html"), `<!doctype html><html lang="en" class="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content">
<link rel="stylesheet" href="/page.css"></head><body><div id="root"></div><script>localStorage.setItem("omp-telemetry", "1")</script><script type="module" src="/page.js"></script></body></html>`);
  const server = createServer((req, res) => {
    const path = req.url === "/" ? "/index.html" : decodeURIComponent(new URL(req.url, "http://x").pathname);
    try {
      const body = readFileSync(join(out, path.slice(1)));
      res.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    dir: out,
    stop() { server.close(); rmSync(out, { recursive: true, force: true }); },
  };
}
