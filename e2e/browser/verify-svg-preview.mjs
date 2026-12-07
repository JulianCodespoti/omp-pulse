#!/usr/bin/env node
// SVG on the phone: an .svg in the Files sheet and a ```svg fence in a reply
// show as pictures, an SVG a reply embeds by its absolute path loads through the
// authenticated /api/image, and every SVG the daemon serves is sandboxed.
//
// Asserts what only a real browser and a real daemon can: the image decodes
// (naturalWidth), the daemon's response headers, the 403 for an SVG the
// conversation never embedded, and that nothing in the SVG ran.
//
// Runs under e2e/with-test-daemon.sh. No model call. Exit = failure count.

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { chromium, loadPuppeteer, startWebApp } from "../lib/env.mjs";

const puppeteer = await loadPuppeteer();

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const SCRATCH = process.env.OMP_PULSE_TEST_TMP;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// A script in the SVG would set window.svgRan, and an external load would show
// up as a request to the synthetic host.
const drawing = (extra = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><script>window.svgRan = true</script><image href="http://svg-external.invalid/x.png" width="10" height="10"/><rect width="120" height="80" fill="#4af"/><circle cx="60" cy="40" r="24" fill="#fa4"/>${extra}</svg>\n`;
const CWD = mkdtempSync(`${SCRATCH}/svg-preview-`);
mkdirSync(`${CWD}/art`, { recursive: true });
const FILE_SVG = drawing();
writeFileSync(`${CWD}/logo.svg`, FILE_SVG);
writeFileSync(`${CWD}/broken.svg`, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="4"');
// Past the daemon's 1 MB preview limit: valid when whole, never drawn from its prefix.
writeFileSync(`${CWD}/big.svg`, drawing(`<!--${"x".repeat(1_200_000)}-->`));
// Embedded by the conversation below, by absolute path.
const EMBEDDED = `${CWD}/art/embedded.svg`;
writeFileSync(EMBEDDED, FILE_SVG);
// Exists, is an SVG, but no message mentions it.
const UNREFERENCED = `${CWD}/art/unreferenced.svg`;
writeFileSync(UNREFERENCED, FILE_SVG);

const DIR = "-tmp-verify-svg-preview";
const FILE = "2026-08-21T01-00-00-000Z_019ff400-0000-7000-0000-0000000005e1.jsonl";
const SESSION = `${SESSIONS}/${DIR}/${FILE}`;
const TITLE = "SVG preview fixture Zinnia";
const BASE_MS = Date.now() - 2 * 60 * 60 * 1000;
const ts = (offsetSeconds) => new Date(BASE_MS + offsetSeconds * 1000).toISOString();
const MALFORMED = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4"';
const entries = [
  { type: "session", id: "019ff400-0000-7000-0000-0000000005e1", cwd: CWD, title: TITLE },
  { id: "e-u-1", type: "message", timestamp: ts(0), message: { id: "m-u-1", role: "user", content: [{ type: "text", text: "Draw something." }] } },
  { id: "e-a-1", type: "message", timestamp: ts(1), message: { id: "m-a-1", role: "assistant", content: [{ type: "text", text: `Here is a fence:\n\n\`\`\`svg\n${FILE_SVG}\`\`\`\n\nAnd a broken one:\n\n\`\`\`svg\n${MALFORMED}\n\`\`\`\n\nDone.` }] } },
  { id: "e-a-2", type: "message", timestamp: ts(2), message: { id: "m-a-2", role: "assistant", content: [{ type: "text", text: `And a file on disk:\n\n![Embedded drawing](${EMBEDDED})\n` }] } },
];
mkdirSync(`${SESSIONS}/${DIR}`, { recursive: true });
writeFileSync(SESSION, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
const when = new Date(Date.now() - 60_000);
utimesSync(SESSION, when, when);

// ── /api/image: what the daemon serves ──────────────────────────────────────
const image = (path, token = TOKEN) =>
  fetch(`${BASE}/api/image?${new URLSearchParams({ session: SESSION, path })}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
const served = await image(EMBEDDED);
check("an SVG the conversation embeds is served", served.status === 200, `HTTP ${served.status}`);
check("it is served as image/svg+xml", served.headers.get("content-type") === "image/svg+xml", String(served.headers.get("content-type")));
check("its bytes are the file's", (await served.text()) === FILE_SVG);
const policy = served.headers.get("content-security-policy") ?? "";
check("it is served under a sandbox Content-Security-Policy", /^sandbox\s*;/.test(policy) && policy.includes("default-src 'none'"), policy || "no header");
check("it is served with X-Content-Type-Options: nosniff", served.headers.get("x-content-type-options") === "nosniff");
const refused = await image(UNREFERENCED);
check("an existing SVG the conversation never embeds is refused", refused.status === 403, `HTTP ${refused.status}`);
check("an unauthenticated read is refused", (await image(EMBEDDED, "")).status === 401);

const webApp = await startWebApp({ base: BASE, port: 5412 });
try {
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: chromium(),
    args: ["--no-sandbox", "--disable-dev-shm-usage", `--user-data-dir=${mkdtempSync(`${tmpdir()}/omp-svg-`)}`],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 140)));
  const external = [];
  page.on("request", (request) => { if (request.url().includes("svg-external.invalid")) external.push(request.url()); });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const drawn = (selector) => page.evaluate((s) => {
    const img = document.querySelector(s);
    return Boolean(img && img.complete && img.naturalWidth > 0);
  }, selector);

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "networkidle0" });
  await page.reload({ waitUntil: "networkidle0" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-row']", { timeout: 20000 });
  await page.evaluate((needle) => {
    const rows = Array.from(document.querySelectorAll("[data-testid='session-row']"));
    const row = rows.find((r) => (r.textContent || "").includes(needle)) || rows[0];
    if (row instanceof HTMLElement) row.click();
  }, "Zinnia");
  await page.waitForSelector("[data-testid='composer-input']", { timeout: 20000 });

  // ── ```svg fences ─────────────────────────────────────────────────────────
  await page.waitForSelector("[data-testid='svg-fence-preview'] img", { timeout: 20000 }).catch(() => undefined);
  await page.waitForFunction(() => document.querySelector("[data-testid='svg-fence-preview'] img")?.complete, { timeout: 10000 }).catch(() => undefined);
  check("a closed svg fence previews as a decoded picture", await drawn("[data-testid='svg-fence-preview'] img"));
  const src = await page.evaluate(() => document.querySelector("[data-testid='svg-fence-preview'] img")?.getAttribute("src") ?? "");
  check("the fence's picture is a blob URL, not the markup", src.startsWith("blob:"), src.slice(0, 40));
  check("the SVG's own script never ran", (await page.evaluate(() => window.svgRan)) === undefined);
  check("the SVG's external image was never requested", external.length === 0, external[0] ?? "");
  const unavailable = await page.evaluate(() => (document.querySelector("[data-testid='svg-fence-unavailable']")?.textContent ?? "").trim());
  check("a malformed fence says so and shows its source", /isn.t valid/.test(unavailable) && (await page.evaluate((m) => (document.body.textContent || "").includes(m), MALFORMED)), unavailable);
  await page.evaluate(() => document.querySelector("[data-testid='svg-fence-toggle'] [data-value='source']")?.click());
  const sourceShown = await page.waitForFunction(() => (document.querySelector("[data-testid='svg-fence'] pre code")?.textContent ?? "").includes("<circle"), { timeout: 8000 }).then(() => true, () => false);
  check("Source shows the fence's markup", sourceShown);
  check("the picture's blob URL is released when Source is chosen", await page.evaluate(async (blobUrl) => {
    try { await fetch(blobUrl); return false; } catch { return true; }
  }, src));

  // ── an absolute-path SVG the reply embeds ─────────────────────────────────
  await page.waitForFunction(() => [...document.querySelectorAll("img")].some((i) => i.alt === "Embedded drawing" && i.complete && i.naturalWidth > 0), { timeout: 20000 })
    .then(() => check("an SVG embedded by absolute path loads through /api/image", true), () => check("an SVG embedded by absolute path loads through /api/image", false, "no decoded <img alt='Embedded drawing'>"));

  // ── the Files sheet ───────────────────────────────────────────────────────
  const openTab = async (value) => {
    await page.evaluate((v) => document.querySelector(`[data-testid='workspace-tabs'] [data-value='${v}']`)?.click(), value);
    await page.waitForSelector(`[data-testid='workspace-tabs'] [data-value='${value}'][aria-selected='true']`, { timeout: 8000 });
  };
  const openFile = async (name) => {
    await page.waitForFunction((n) => [...document.querySelectorAll("[data-testid='files-tab'] span")].some((s) => s.textContent === n), { timeout: 15000 }, name);
    await page.evaluate((n) => [...document.querySelectorAll("[data-testid='files-tab'] span")].find((s) => s.textContent === n)?.closest("button,[role=button]")?.click(), name);
  };
  const closeSheet = async () => {
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-testid='file-edit'], [data-testid='file-svg-toggle'], [data-testid='file-content']"), { timeout: 8000 }).catch(() => undefined);
    await wait(400);
  };
  await openTab("files");

  await openFile("logo.svg");
  await page.waitForSelector("[data-testid='file-svg-preview'] img", { timeout: 15000 }).catch(() => undefined);
  await page.waitForFunction(() => document.querySelector("[data-testid='file-svg-preview'] img")?.complete, { timeout: 10000 }).catch(() => undefined);
  check("an .svg file opens on its decoded picture", await drawn("[data-testid='file-svg-preview'] img"));
  check("the viewer is still a viewer, not a navigation to the SVG", new URL(page.url()).pathname === new URL(webApp.url).pathname);
  await page.evaluate(() => document.querySelector("[data-testid='file-svg-toggle'] [data-value='source']")?.click());
  const fileSource = await page.waitForFunction(() => document.querySelector("[data-testid='file-content']")?.textContent || false, { timeout: 8000 }).then((h) => h.jsonValue(), () => "");
  check("Source shows the file's exact text", fileSource === FILE_SVG || fileSource === FILE_SVG.replace(/\n$/, ""), fileSource.slice(0, 60));
  check("the SVG file's script never ran", (await page.evaluate(() => window.svgRan)) === undefined);
  await closeSheet();

  await openFile("broken.svg");
  await page.waitForSelector("[data-testid='file-svg-unavailable']", { timeout: 15000 }).catch(() => undefined);
  const broken = await page.evaluate(() => ({
    note: (document.querySelector("[data-testid='file-svg-unavailable']")?.textContent ?? "").trim(),
    text: document.querySelector("[data-testid='file-content']")?.textContent ?? "",
    images: document.querySelectorAll("[data-testid='file-svg-preview'] img").length,
  }));
  check("a malformed .svg explains itself and shows its text", /isn.t valid/.test(broken.note) && broken.text.includes("<rect") && broken.images === 0, broken.note);
  await closeSheet();

  await openFile("big.svg");
  await page.waitForSelector("[data-testid='file-svg-unavailable']", { timeout: 20000 }).catch(() => undefined);
  const big = await page.evaluate(() => ({
    note: (document.querySelector("[data-testid='file-svg-unavailable']")?.textContent ?? "").trim(),
    images: document.querySelectorAll("[data-testid='file-svg-preview'] img").length,
    truncated: (document.body.textContent || "").includes("Showing the first 1 MB"),
  }));
  check("a .svg past the 1 MB preview is never drawn from its prefix", /Only the start/.test(big.note) && big.images === 0 && big.truncated, big.note);

  check("no page errors across SVG previews", pageErrors.length === 0, pageErrors[0] ?? "");
  await browser.close();
} finally {
  webApp.stop();
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
