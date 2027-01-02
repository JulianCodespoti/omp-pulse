// What a build adds to the files Vite wrote: licence notices and compressed
// copies. Both cost seconds and hardly ever come out differently, so results are
// kept by content in node_modules/.cache and a build does only what changed.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CACHE = join(ROOT, "web/node_modules/.cache/omp-pulse");
const CACHE_DAYS = 2;

const digest = (...parts: (string | Buffer)[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** The kept result `key`, made by `make` when there is none yet. */
async function kept(key: string, make: (path: string) => Promise<void>): Promise<string> {
  const path = join(CACHE, key);
  const now = new Date();
  try {
    // Marks it as in use, for `dropUnused`.
    await utimes(path, now, now);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(CACHE, { recursive: true });
    // Another build may be making the same one: whole or not there, never half.
    const partial = `${path}.${process.pid}`;
    await make(partial);
    await rename(partial, path).catch(async (raced: NodeJS.ErrnoException) => {
      if (raced.code !== "ENOTEMPTY" && raced.code !== "EEXIST") throw raced;
      await rm(partial, { recursive: true });
    });
  }
  return path;
}

async function dropUnused(): Promise<void> {
  const oldest = Date.now() - CACHE_DAYS * 86_400_000;
  await Promise.all((await readdir(CACHE)).map(async (name) => {
    const path = join(CACHE, name);
    const used = await stat(path).catch(() => null);
    if (used && used.mtimeMs < oldest) await rm(path, { recursive: true, force: true });
  }));
}

export function outDirPlugin(name: string, finish: (outDir: string) => Promise<void>) {
  let outDir = "";
  return {
    name,
    apply: "build" as const,
    configResolved(config: { root: string; build: { outDir: string } }) {
      outDir = resolve(config.root, config.build.outDir);
    },
    // closeBundle, not generateBundle: files vite copies from `public/`
    // (sw.js, offline.html, the manifest) are only on disk by now.
    closeBundle: { order: "post" as const, sequential: true, handler: () => finish(outDir) },
  };
}

// ── Third-party licence notices ─────────────────────────────────────────────
// Every build path runs `vite build`, and cargo embeds / Capacitor bundles /
// the deploy publishes its output, so generating here makes the crate and npm
// notices ship with all of them. Fails the build when cargo metadata or
// web/node_modules is missing.
const LICENSE_SCRIPT = "scripts/release/third-party-licenses.mjs";
const LICENSE_INPUTS = [
  LICENSE_SCRIPT, "scripts/release/targets.json", "Cargo.toml", "Cargo.lock", "web/package.json", "web/package-lock.json",
];

export function thirdPartyLicenses() {
  return outDirPlugin("third-party-licenses", async (outDir) => {
    const inputs = await Promise.all(LICENSE_INPUTS.map((path) => readFile(join(ROOT, path))));
    const notices = await kept(`licenses-${digest(...inputs)}`, async (path) => {
      const { stdout } = await promisify(execFile)(process.execPath, [join(ROOT, LICENSE_SCRIPT), path]);
      process.stdout.write(stdout);
    });
    await cp(join(notices, "licenses"), join(outDir, "licenses"), { recursive: true });
  });
}

// ── Precompressed sidecars ──────────────────────────────────────────────────
// The daemon used to gzip-6 every static response for remote clients at
// RUNTIME: ~85 ms of phone CPU per cold remote load, and gzip only. Writing
// `<file>.br` (quality 11) and `<file>.gz` (level 9) once here lets
// `src/server/assets.rs` serve stored bytes instead (br is ~16% smaller than
// gzip on these chunks). Loopback still gets identity: decoding costs the
// on-phone WebView more than the saved memcpy. Android's aaptOptions ignore
// the sidecars, so the bundled shell does not carry them.
//
// Quality 11 took five of a build's eight seconds, one file after the other and
// mostly for files that never change (pdf.js alone: 1.2 s). The asynchronous
// calls run on libuv's threads.
const PRECOMPRESS = /\.(js|mjs|css|html|svg|json|webmanifest)$/;
const PRECOMPRESS_MIN_BYTES = 1024;

const CODINGS = {
  gz: (body: Buffer) => promisify(gzip)(body, { level: 9 }),
  br: (body: Buffer) => promisify(brotliCompress)(body, {
    params: {
      [zlib.BROTLI_PARAM_QUALITY]: zlib.BROTLI_MAX_QUALITY,
      [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
      [zlib.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  }),
};

export function precompressOutput() {
  return outDirPlugin("precompress-output", async (outDir) => {
    const entries = await readdir(outDir, { recursive: true, withFileTypes: true });
    const files = await Promise.all(entries
      .filter((entry) => entry.isFile() && PRECOMPRESS.test(entry.name))
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return { path, body: await readFile(path) };
      }));
    await Promise.all(files
      .filter(({ body }) => body.length >= PRECOMPRESS_MIN_BYTES)
      // Largest first: the last one to start decides when it is over.
      .sort((a, b) => b.body.length - a.body.length)
      .flatMap(({ path, body }) => {
        const key = digest(body);
        return Object.entries(CODINGS).map(async ([suffix, compress]) => {
          const stored = await kept(`${key}.${suffix}`, async (target) => writeFile(target, await compress(body)));
          await cp(stored, `${path}.${suffix}`);
        });
      }));
    await dropUnused();
  });
}
