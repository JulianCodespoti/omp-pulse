#!/usr/bin/env node
// A web client published while the daemon runs (scripts/deploy/pulse-deploy.sh):
// the page that is open goes on with the one it came from, screens it has not
// opened yet included, is told that there is another, and takes it when asked.
// Without a service worker, which would have every chunk stored: plain http, a
// private window and a cache that Android cleared have none.
//
// Builds two real clients, so their chunk names differ as they do in a deploy.
// No model calls.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chromium, loadPuppeteer } from "../lib/env.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const STATE = process.env.OMP_PULSE_TEST_STATE_DIR;
if (!BASE || !TOKEN || !STATE || BASE.includes("7682")) {
  console.error("run through e2e/with-test-daemon.sh node e2e/browser/verify-client-update.mjs, never against the live daemon");
  process.exit(2);
}
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLIENTS = join(STATE, "client");

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const version = async () => (await fetch(`${BASE}/api/version`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
const until = async (what, timeout = 10_000) => {
  for (const end = Date.now() + timeout; Date.now() < end;) {
    if (await what()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

function build(id) {
  const built = spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--base=./", "--outDir", join(CLIENTS, `.${id}`), "--emptyOutDir"],
    { cwd: join(ROOT, "web"), env: { ...process.env, VITE_RELEASE_ID: id }, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`vite build failed:\n${built.stdout}${built.stderr}`);
  renameSync(join(CLIENTS, `.${id}`), join(CLIENTS, id));
}
function publish(daemonId, id) {
  writeFileSync(join(CLIENTS, ".pointer"), `${id}\n`);
  renameSync(join(CLIENTS, ".pointer"), join(CLIENTS, `for-${daemonId}`));
}

const carried = await version();
const sources = spawnSync(join(ROOT, "scripts/release/release-id.sh"), ["daemon"], { encoding: "utf8" }).stdout.trim();
check("a deploy works out the identity that the daemon has", carried.daemonId === sources,
  `daemon ${carried.daemonId}, sources ${sources}; build the daemon again if they changed`);
build("client-a");
build("client-b");
publish("another-daemon", "client-b");
publish(carried.daemonId, "client-a");
check("the running daemon serves a published client", await until(async () => (await version()).releaseId === "client-a"));

const browserProfile = mkdtempSync(`${tmpdir()}/omp-client-update-`);
const browser = await (await loadPuppeteer()).launch({
  headless: true,
  executablePath: chromium(),
  args: ["--no-sandbox", "--disable-dev-shm-usage", `--user-data-dir=${browserProfile}`],
});
try {
  const page = await browser.newPage();
  await page.setBypassServiceWorker(true);
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  // Its other screens are not to be fetched ahead of time.
  await page.evaluateOnNewDocument(() => localStorage.setItem("omp-performance", "saver"));
  const missing = [];
  page.on("response", (response) => { if (response.status() >= 400 && response.url().includes("/app/assets/")) missing.push(response.url()); });
  await openPairedPage(page, `${BASE}/app/`, TOKEN, { waitUntil: "networkidle0" });
  const loaded = () => page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name.split("/app/")[1]));
  const only = (id, other) => readdirSync(join(CLIENTS, id, "assets"))
    .filter((name) => name.endsWith(".js") && !existsSync(join(CLIENTS, other, "assets", name)));
  const early = await loaded();
  const lazy = only("client-a", "client-b").filter((name) => !early.includes(`assets/${name}`));
  check("the page left screens for later, under names that only its own client has", lazy.length > 5, `${lazy.length} chunks`);

  publish(carried.daemonId, "client-b");
  check("/api/version names the new client", await until(async () => (await version()).releaseId === "client-b"));
  check("and the same daemon", (await version()).daemonId === carried.daemonId);
  check("a client published for another daemon changes nothing", await (async () => {
    publish("another-daemon", "client-a");
    await new Promise((resolve) => setTimeout(resolve, 500));
    return (await version()).releaseId === "client-b";
  })());

  const results = await page.evaluate((names) => Promise.all(names.map((name) =>
    import(new URL(`assets/${name}`, location.href).href).then(() => null, (error) => `${name}: ${error}`))), lazy.filter((name) => !name.includes("worker")));
  check("the open page still loads every chunk it had not needed yet", results.every((error) => error === null) && missing.length === 0,
    [...results.filter(Boolean), ...missing].slice(0, 3).join("; "));

  const other = await browser.newPage();
  await other.setBypassServiceWorker(true);
  await other.goto(`${BASE}/app/`, { waitUntil: "networkidle0" });
  const entry = readFileSync(join(CLIENTS, "client-b", "index.html"), "utf8").match(/assets\/index-[\w-]+\.js/)[0];
  check("a new page gets the new client", (await other.content()).includes(entry), entry);
  await other.close();

  // Told by the heartbeat, every 20 s, as it is of a new daemon.
  const banner = await page.waitForFunction(() => [...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Update"), { timeout: 30_000 })
    .catch(() => null);
  check("the open page offers the update", banner !== null);
  if (banner) {
    await Promise.all([page.waitForNavigation({ waitUntil: "networkidle0" }), banner.asElement().click()]);
    check("and takes it when asked", (await page.content()).includes(entry));
  }
} finally {
  await browser.close();
  rmSync(browserProfile, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
