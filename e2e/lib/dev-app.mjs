// An ordinary app under its real dev server (e2e/fixtures/preview-app): Vite with
// React and Tailwind, as an agent starts one in a project.
import { spawn } from "child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { connect, createServer } from "net";
import { join } from "path";
import { fileURLToPath } from "url";
import { until } from "./wait.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export async function freePort() {
  const { promise, resolve } = Promise.withResolvers();
  const server = createServer().listen(0, "127.0.0.1", () => resolve(server.address().port));
  const port = await promise;
  server.close();
  return port;
}

const listens = (port) => {
  const { promise, resolve } = Promise.withResolvers();
  const socket = connect(port, "localhost", () => { socket.destroy(); resolve(true); }).on("error", () => resolve(false));
  return promise;
};

/**
 * Makes the project in `cwd`, and starts its dev server there as an agent's shell does: omp names the chat
 * to every command, by its session file `chat`.
 */
export async function startDevApp(cwd, { port, chat } = {}) {
  cpSync(here("../fixtures/preview-app"), cwd, { recursive: true });
  const modules = join(cwd, "node_modules");
  if (!existsSync(modules)) {
    // What web/ has installed, in a folder of its own: Vite keeps its cache in there and empties it when it starts,
    // under the feet of every other dev server that has the same one.
    mkdirSync(modules);
    const installed = here("../../web/node_modules");
    for (const name of readdirSync(installed)) if (!name.startsWith(".")) symlinkSync(join(installed, name), join(modules, name));
  }
  const app = {
    cwd,
    port: port ?? await freePort(),
    server: null,
    async start() {
      // No browser of its own, and no colours in what it writes.
      app.server = spawn(process.execPath, [join(cwd, "node_modules/vite/bin/vite.js"), "--port", String(app.port), "--strictPort"], {
        cwd, env: { ...process.env, BROWSER: "none", NO_COLOR: "1", ...(chat && { PI_SESSION_FILE: chat }) }, stdio: ["ignore", "pipe", "pipe"],
      });
      let said = "";
      for (const stream of [app.server.stdout, app.server.stderr]) stream.on("data", (chunk) => { said += chunk; });
      await until(`the dev server on ${app.port}: ${said}`, () => listens(app.port), { timeout: 30_000 });
    },
    async stop() {
      app.server?.kill();
      await until(`port ${app.port} to be free`, async () => !await listens(app.port));
    },
    /** A change to a source file, as an agent makes one. */
    edit(file, from, to) {
      const path = join(cwd, file);
      const before = readFileSync(path, "utf8");
      if (!before.includes(from)) throw new Error(`${file} does not say “${from}”`);
      writeFileSync(path, before.replace(from, to));
    },
  };
  await app.start();
  return app;
}
