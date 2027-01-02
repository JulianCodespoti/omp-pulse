#!/usr/bin/env node
// A web client published while the daemon runs (scripts/deploy/pulse-deploy.sh):
// the page that is open goes on with the one it came from, screens it has not
// opened yet included, is told that there is another, and takes it when asked.
// Without a service worker, which would have every chunk stored: plain http, a
// private window and a cache that Android cleared have none.
//
// The one is the client of this source tree, which the harness has published. The
// other is that one again under other names, as a deploy leaves it: every hashed
// file has a new name, and so has the release. Building it a second and a third
// time took most of this suite and gave no more than that.
// No model calls.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { probeScript, resetScript } from "../../scripts/android/stale-client-reset.mjs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { recordCopies } from "../lib/coverage.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { atRest, until as untilTrue } from "../lib/wait.mjs";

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
const until = (what) => untilTrue("it", what, { timeout: 10_000 }).then(() => true, () => false);

/** Client `from` again as client `id`, as long a name, with every hashed file under another one. */
function rename(from, id) {
  const old = join(CLIENTS, from), made = join(CLIENTS, `.${id}`);
  // Without the compressed copies, which would still have the old names in them. The daemon serves the file itself then.
  cpSync(old, made, { recursive: true, dereference: true, filter: (path) => !/\.(br|gz)$/.test(path) });
  const hashed = /(?<=-)[\w-]{8}(?=\.(?:js|css|wasm|woff2)\b)/g;
  const assets = readdirSync(join(made, "assets"));
  const hashes = new Map(assets.map((name) => name.match(hashed)[0]).map((hash) => [hash, [...hash].reverse().join("")]));
  const renamed = (text) => text.replace(hashed, (hash) => hashes.get(hash) ?? hash).replaceAll(from, id);
  for (const file of [...assets.map((name) => `assets/${name}`), "index.html", "sw.js", "release-id"]) {
    if (/\.(js|css|html)$|release-id$/.test(file)) writeFileSync(join(made, file), renamed(readFileSync(join(made, file), "utf8")));
    if (file !== renamed(file)) renameSync(join(made, file), join(made, renamed(file)));
  }
  // The service worker takes a shell only with the hash it was built for.
  const shell = (dir) => createHash("sha256").update(readFileSync(join(dir, "index.html"))).digest("hex");
  writeFileSync(join(made, "sw.js"), readFileSync(join(made, "sw.js"), "utf8").replaceAll(shell(old), shell(made)));
  renameSync(made, join(CLIENTS, id));
  recordCopies(Object.fromEntries(assets.map((name) => [`assets/${renamed(name)}`, `assets/${name}`])));
}
function publish(daemonId, id) {
  writeFileSync(join(CLIENTS, ".pointer"), `${id}\n`);
  renameSync(join(CLIENTS, ".pointer"), join(CLIENTS, `for-${daemonId}`));
}

const carried = await version();
const sources = spawnSync(join(ROOT, "scripts/release/release-id.sh"), ["daemon"], { encoding: "utf8" }).stdout.trim();
check("a deploy works out the identity that the daemon has", carried.daemonId === sources,
  `daemon ${carried.daemonId}, sources ${sources}; build the daemon again if they changed`);
const first = carried.releaseId;
const second = [...first].reverse().join("");
rename(first, second);
publish("another-daemon", first);
publish(carried.daemonId, second);
check("the running daemon serves a published client", await until(async () => (await version()).releaseId === second));
publish("another-daemon", second);
publish(carried.daemonId, first);
if (!await until(async () => (await version()).releaseId === first)) throw new Error("the daemon does not go back to the first client");

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setBypassServiceWorker(true);
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  // Its other screens are not to be fetched ahead of time.
  await page.evaluateOnNewDocument(() => localStorage.setItem("omp-performance", "saver"));
  const missing = [];
  page.on("response", (response) => { if (response.status() >= 400 && response.url().includes("/app/assets/")) missing.push(response.url()); });
  await openPairedPage(page, `${BASE}/app/`, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='new-session-screen']", { timeout: 30_000 });
  const loaded = () => page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name.split("/app/")[1]));
  const only = (id, other) => readdirSync(join(CLIENTS, id, "assets"))
    .filter((name) => name.endsWith(".js") && !existsSync(join(CLIENTS, other, "assets", name)));
  const early = await loaded();
  const lazy = only(first, second).filter((name) => !early.includes(`assets/${name}`));
  check("the page left screens for later, under names that only its own client has", lazy.length > 5, `${lazy.length} chunks`);

  publish(carried.daemonId, second);
  check("/api/version names the new client", await until(async () => (await version()).releaseId === second));
  check("and the same daemon", (await version()).daemonId === carried.daemonId);
  check("a client published for another daemon changes nothing", await (async () => {
    publish("another-daemon", first);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return (await version()).releaseId === second;
  })());

  const results = await page.evaluate((names) => Promise.all(names.map((name) =>
    import(new URL(`assets/${name}`, location.href).href).then(() => null, (error) => `${name}: ${error}`))), lazy.filter((name) => !name.includes("worker")));
  check("the open page still loads every chunk it had not needed yet", results.every((error) => error === null) && missing.length === 0,
    [...results.filter(Boolean), ...missing].slice(0, 3).join("; "));

  const other = await browser.newPage();
  await other.setBypassServiceWorker(true);
  await other.goto(`${BASE}/app/`, { waitUntil: "domcontentloaded" });
  const entry = readFileSync(join(CLIENTS, second, "index.html"), "utf8").match(/assets\/index-[\w-]+\.js/)[0];
  check("a new page gets the new client", (await other.content()).includes(entry), entry);
  await other.close();

  // Told by the heartbeat, every 20 s, as it is of a new daemon.
  const banner = await page.waitForFunction(() => [...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Update"), { timeout: 30_000 })
    .catch(() => null);
  check("the open page offers the update", banner !== null);
  if (banner) {
    await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded" }), banner.asElement().click()]);
    check("and takes it when asked", (await page.content()).includes(entry));
  }

  // With a controller, a tap used to wait for another trip to sw.js even
  // when the entire advertised release was already on the phone. Hold just
  // that check. Both releases, the worker and the banner are real.
  await page.close();
  publish(carried.daemonId, first);
  if (!await until(async () => (await version()).releaseId === first)) throw new Error("first client not restored");
  const phone = await (await browser.createBrowserContext()).newPage();
  await phone.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await phone.evaluateOnNewDocument(() => {
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url, ...args) {
        super(url, ...args);
        if (new URL(url).pathname === "/ws/sessions") window.listing = this;
      }
    };
    // Don't let the once-at-start background check choose when to fetch.
    window.checks = 0;
    window.gate = Promise.withResolvers();
    ServiceWorkerRegistration.prototype.update = function () {
      if (!window.checking) {
        window.backgroundChecked = true;
        return Promise.resolve(this);
      }
      if (window.checking === "ready") {
        sessionStorage.setItem("rechecked", "yes");
        return Promise.resolve(this);
      }
      window.checks++;
      return window.gate.promise;
    };
  });
  await openPairedPage(phone, `${BASE}/app/`, TOKEN, { waitUntil: "domcontentloaded" });
  await phone.waitForFunction(() => navigator.serviceWorker.controller && window.backgroundChecked && window.listing?.readyState === WebSocket.OPEN);
  const stage = async (name) => {
    await phone.evaluate(async (id) => { await navigator.serviceWorker.register(`./sw.js?${id}`, { scope: "./" }); }, name);
    await phone.waitForFunction(async (id) => (await navigator.serviceWorker.ready).waiting?.scriptURL.endsWith(`?${id}`), {}, name);
  };
  await stage("older");
  publish(carried.daemonId, second);
  if (!await until(async () => (await version()).releaseId === second)) throw new Error("second client not served");
  // Deliver the heartbeat now rather than keeping the suite open for another 20 s.
  await phone.evaluate(({ releaseId, protocolVersion, minClientProtocolVersion }) => {
    const data = JSON.stringify({ type: "hb", v: releaseId, protocolVersion, minClientProtocolVersion });
    window.listing.dispatchEvent(new MessageEvent("message", { data }));
  }, await version());
  const action = '[data-testid="app-banner"] button';
  await phone.waitForSelector(action);
  await atRest(phone);
  await phone.evaluate(() => { window.checking = "slow"; });
  await phone.click(action);
  await phone.evaluate(() => window.dispatchEvent(new Event("app:update-now")));
  await phone.waitForFunction(() => window.checks > 0);
  await atRest(phone);
  const busy = await phone.evaluate(() => document.querySelector('[data-testid="app-banner"]')?.textContent || "gone");
  check("Update answers while looking for a newer release", busy.includes("Updating"), busy);
  const checks = await phone.evaluate(() => window.checks);
  check("one check even if Update is requested again", checks === 1, `${checks} checks`);
  const expired = await phone.waitForSelector('[data-slot="toast"][data-tone="error"]', { timeout: 15_000 }).catch(() => null);
  check("a stalled check reports failure and keeps this page", expired && !(await phone.content()).includes(entry));
  if (expired) {
    await phone.evaluate(() => window.gate.resolve());
    await atRest(phone);
    check("a late answer cannot activate the older worker", await phone.evaluate(async () =>
      (await navigator.serviceWorker.ready).waiting?.scriptURL.endsWith("?older")));
  }
  await stage("ready");
  await Promise.all([phone.waitForNavigation({ waitUntil: "domcontentloaded" }), phone.evaluate(() => {
    window.checking = "ready";
    const retry = document.querySelector('[data-slot="toast"][data-tone="error"] button');
    if (retry?.textContent.includes("Try again")) retry.click();
    else window.dispatchEvent(new Event("app:update-now"));
  })]);
  check("the advertised release took over", (await phone.content()).includes(entry));
  const rechecked = await phone.evaluate(() => sessionStorage.getItem("rechecked") || "no");
  check("a ready release takes no further trip to sw.js", rechecked === "no", `rechecked: ${rechecked}`);
  await phone.close();

  // The first visit to a paired computer after an APK upgrade. Use both
  // scripts from the shell and a real worker, without the update gate above.
  const app = await (await browser.createBrowserContext()).newPage();
  await app.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await app.evaluateOnNewDocument(probeScript(`${BASE}/app/`));
  await openPairedPage(app, `${BASE}/app/`, TOKEN, { waitUntil: "load" });
  const editor = '[data-testid="new-session-input"]';
  const visit = async () => {
    await app.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
    await app.reload({ waitUntil: "load" });
    await app.waitForSelector(editor, { visible: true });
    await atRest(app);
    if (!await app.evaluate(() => window.__ompHadController)) throw new Error("visit was not controlled at document start");
    return app.evaluate(() => performance.timeOrigin);
  };
  const finish = async (start) => {
    await app.evaluate(resetScript());
    await app.waitForFunction((start) => performance.timeOrigin !== start || window.__ompReset === "done", {}, start);
    await app.waitForSelector(editor, { visible: true });
    return app.evaluate((start) => performance.timeOrigin !== start, start);
  };
  const current = await visit();
  await app.tap(editor);
  const restarted = await finish(current);
  const focused = await app.$eval(editor, (el) => el === document.activeElement);
  check("Android keeps a current client on screen after an APK upgrade", !restarted && focused,
    `reloaded: ${restarted}, editor focused: ${focused}`);
  const stale = await visit();
  publish(carried.daemonId, first);
  if (!await until(async () => (await version()).releaseId === first)) throw new Error("first client not restored");
  check("an older cached pairing page still gets the client's replacement", await finish(stale) && !(await app.content()).includes(entry));
} finally {
  await browser.close();
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
