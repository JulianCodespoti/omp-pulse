#!/usr/bin/env node
// A dev server that an agent started, opened from the phone: one tap, and the
// page works there as it does on the computer. The dev server is real (Vite,
// with React and Tailwind), and so are the daemon and the browser.
//
// Asserts what is easily lost on the way: assets and routes at the root, hot
// reload over its WebSocket without a reload, event streams, bodies, redirects
// and cookies; that the page cannot reach what Pulse keeps in the browser; that
// two dev servers do not meet; and that a server which goes away comes back.
// Prints how long the page took, beside the same page opened without Pulse.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.
// OMP_PULSE_SHOTS=<dir> also saves a picture of each step.

import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { Daemon } from "../lib/alerts.mjs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { freePort, startDevApp } from "../lib/dev-app.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH || new URL(BASE).port === "7682") {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  if (!ok) failures++;
};

const ROOT = mkdtempSync(`${SCRATCH}/live-preview-`);
const id = "019ff400-0000-7000-0000-0000000007d1";
const SESSION = `${SESSIONS}/-tmp-verify-live-preview/2026-08-21T02-00-00-000Z_${id}.jsonl`;
// Not in the chat's folder, nor below its agent: a helper of the agent started it as a service, which omp runs apart
// from every chat. No such server was ever offered.
const other = await startDevApp(join(ROOT, "admin"), { chat: SESSION.replace(".jsonl", "/Admin.jsonl") });
other.edit("index.html", "Northwind Coffee", "Northwind Admin");
// The newest is the one that the chat offers.
const shop = await startDevApp(join(ROOT, "shop"));

mkdirSync(join(SESSION, ".."), { recursive: true });
const at = new Date(Date.now() - 60_000).toISOString();
writeFileSync(SESSION, `${currentFormat([
  { type: "session", id, cwd: shop.cwd, title: "Live preview fixture", timestamp: at },
  { id: "u-1", type: "message", timestamp: at, message: { id: "mu-1", role: "user", content: [{ type: "text", text: "Start the shop." }] } },
  { id: "a-1", type: "message", timestamp: at, message: { id: "ma-1", role: "assistant", stopReason: "stop", content: [{ type: "text", text: `It runs at http://localhost:${shop.port}/orders/43, and the prices are at [the price list](http://localhost:${shop.port}/pricing).` }] } },
]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);

/** Requests that came to nothing. The page itself is only told that they did. */
const lost = [];
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: SHOTS ? 3 : 1, isMobile: true, hasTouch: true });
  page.on("requestfailed", (request) => lost.push(`${request.failure()?.errorText} ${request.url()}`));
  /** What a page said that it will need, in the answer that brought it. */
  const named = [];
  page.on("response", (answer) => { if (answer.request().isNavigationRequest() && answer.frame() !== page.mainFrame() && answer.ok()) named.push(answer.headers().link ?? ""); });
  const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await atRest(page); await page.screenshot({ path: join(SHOTS, `live-${name}.png`) }); } };
  const tap = async (selector) => {
    await page.waitForSelector(selector, { visible: true, timeout: 15_000 });
    await atRest(page);
    await page.tap(selector);
  };
  /** The frame that shows the page, once the page is drawn. */
  const live = async () => {
    await page.waitForSelector("[data-testid='live-page'][data-painted]", { timeout: 15_000 });
    return (await page.waitForSelector("[data-testid='preview-iframe']")).contentFrame();
  };
  const says = (frame, text) => frame.waitForFunction((wanted) => document.body.innerText.includes(wanted), { timeout: 10_000 }, text).then(() => true, () => false);
  /** When a page has drawn something, by its own clock. That it has loaded is no sign of it. */
  const drawn = (frame) => frame.waitForFunction(() => performance.getEntriesByName("first-contentful-paint")[0]?.startTime).then((value) => value.jsonValue());
  /** Whether it had drawn something already when Pulse showed it, for every time that it was opened. */
  const inTime = [];
  const noteDrawn = async (frame) => inTime.push(await frame.evaluate(() => performance.getEntriesByName("first-contentful-paint").length > 0));

  // ── as it is without Pulse, to compare with ───────────────────────────────
  /** From asking for the page until its first text is drawn, once everything it needs is in the browser's cache or not. */
  const direct = async () => {
    const plain = await browser.newPage();
    await plain.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await plain.goto(`http://localhost:${shop.port}/`);
    const ms = await drawn(plain);
    await plain.close();
    return Math.round(ms);
  };
  await direct(); // The dev server compiles what nobody has asked for yet.
  const withoutPulse = await direct();

  // ── one tap ───────────────────────────────────────────────────────────────
  await openPairedPage(page, `${BASE}/app/#s=${encodeURIComponent(SESSION)}`, TOKEN);
  await page.waitForSelector("[data-testid='preview-chip']", { visible: true, timeout: 15_000 });
  const offer = await page.$eval("[data-testid='preview-chip']", (chip) => chip.textContent);
  check("the chat offers the page of the newest dev server, by name and without a port", offer.includes("Northwind Coffee"), offer);
  await shot("chip");
  await atRest(page);
  const before = Date.now();
  await page.tap("[data-testid='preview-chip']");
  let frame = await live();
  await noteDrawn(frame);
  await drawn(frame);
  const first = Date.now() - before;
  check("it is the page", await says(frame, "Coffee, roasted this morning"));
  const loads = [first];
  /** Where the time went, by the clock of the page itself. */
  const spent = () => frame.evaluate(() => {
    const [nav] = performance.getEntriesByType("navigation");
    const [paint] = performance.getEntriesByName("first-contentful-paint");
    return [nav.redirectEnd, nav.responseEnd, nav.domContentLoadedEventEnd, paint.startTime].map(Math.round).join("/");
  });
  const details = [await spent()];
  for (let i = 0; i < 8; i++) {
    await tap("[data-testid='preview-close']");
    await page.waitForSelector("[data-testid='live-page']", { hidden: true });
    await atRest(page);
    const start = Date.now();
    await page.tap("[data-testid='preview-chip']");
    frame = await live();
    await noteDrawn(frame);
    await drawn(frame);
    loads.push(Date.now() - start);
    details.push(await spent());
  }
  // The quickest of them: a computer that is busy with something else slows any of them down.
  check("the page is on the screen within a second of the tap", Math.min(...loads) < 1000, loads.join(", "));
  check("it is shown when it has drawn something", inTime.some(Boolean), inTime.join(", "));
  console.log(`      tap to page: first ${first} ms, then ${loads.slice(1).join(", ")} ms; the page alone, without Pulse: ${withoutPulse} ms`);
  console.log(`      pass/page/modules/paint by the page's clock: ${details.join(", ")}`);
  await says(frame, "Coffee, roasted this morning");
  await shot("page");

  // ── assets and routes ─────────────────────────────────────────────────────
  check("its picture, its styles and its font size are the ones it has on the computer", await frame.evaluate(() => {
    const logo = document.querySelector("img[src='/logo.svg']");
    return logo.naturalWidth > 0 && getComputedStyle(document.querySelector("h1")).fontWeight === "700" && getComputedStyle(document.body).fontSize === "16px";
  }));
  check("nothing it asked for failed", await frame.evaluate(() => performance.getEntriesByType("resource").every((entry) => entry.responseStatus < 400)));
  check("the page names every module at once, so that none is found out about a round trip later", ["/src/App.tsx", "/src/Hero.tsx", "/src/router.ts"].every((file) => named.at(-1).includes(`<${file}>;rel=modulepreload`)), named.map((link) => link.match(/\/src\/[^>]+/g)));
  check("a module comes without its source map, and with it when a comment asks", await frame.evaluate(async () => {
    const [lean, whole] = await Promise.all([{}, { cache: "no-store", headers: { "x-pulse-whole": "1" } }].map(async (init) => (await fetch("/src/Hero.tsx", init)).text()));
    return !lean.includes("sourceMappingURL=data:") && whole.includes("sourceMappingURL=data:") && whole.startsWith(lean.trimEnd());
  }));
  await frame.tap("nav a[href='/pricing']");
  check("a link of its router goes there", await says(frame, "Three bags, every month"));
  await page.waitForFunction(() => document.querySelector("[data-testid='preview-address-pill']").textContent.includes("/pricing"));
  check("the bar says where the page is", true);

  // ── hot reload ────────────────────────────────────────────────────────────
  await frame.evaluate(() => { window.stillHere = true; });
  const edited = Date.now();
  shop.edit("src/Pricing.tsx", "Three bags, every month", "Three bags and a card, every month");
  check("an edit on the computer shows on the phone", await says(frame, "Three bags and a card"));
  check("without a reload", await frame.evaluate(() => window.stillHere === true), "the page was loaded again");
  console.log(`      edit to screen: ${Date.now() - edited} ms`);

  // ── a reload of a route ───────────────────────────────────────────────────
  const old = await page.$("[data-testid='preview-iframe']");
  await tap("[data-testid='preview-address-pill']");
  await tap("[data-testid='preview-reload']");
  await page.waitForFunction((before) => document.querySelector("[data-testid='preview-iframe']") !== before, { timeout: 10_000 }, old);
  frame = await live();
  check("a reload loads the page anew and stays on the route", await says(frame, "Three bags and a card") && await frame.evaluate(() => window.stillHere === undefined));

  // ── what a page talks about with its server ───────────────────────────────
  const talk = await frame.evaluate(async () => {
    const json = async (path, init) => (await fetch(path, init)).json();
    await json("/api/sign-in");
    const ticks = await new Promise((resolve) => {
      const seen = [];
      const events = new EventSource("/api/ticks");
      events.onmessage = ({ data }) => { seen.push({ data, at: performance.now() }); if (seen.length === 3) { events.close(); resolve(seen); } };
      events.onerror = () => resolve(seen);
    });
    const moved = await fetch("/api/old");
    return {
      cookies: document.cookie,
      who: await json("/api/who", { headers: { "x-test": "1" } }),
      echo: await json("/api/echo", { method: "PUT", body: new Uint8Array(3_000_000), headers: { "content-type": "application/octet-stream", authorization: "Bearer of-the-app" } }),
      ticks: ticks.map(({ data }) => data),
      spread: ticks.at(-1).at - ticks[0].at,
      moved: new URL(moved.url).pathname + new URL(moved.url).search,
      origin: location.origin,
    };
  });
  check("it reads the cookies it set, and only those", talk.cookies === "theme=warm", talk.cookies);
  check("its server gets them back, with the one scripts cannot see", talk.who.cookie === "sid=abc123; theme=warm", talk.who);
  check("its server is asked as by a browser on the computer", talk.who.host === `localhost:${shop.port}` && talk.who.forwarded === null, talk.who);
  check("a body of 3 MB arrives, with the app's own sign-in", talk.echo.bytes === 3_000_000 && talk.echo.auth === "Bearer of-the-app" && talk.echo.method === "PUT", talk.echo);
  check("events come one by one and not at the end", talk.ticks.join() === "1,2,3" && talk.spread > 80, talk);
  check("a redirect to localhost stays in the preview", talk.moved === "/pricing?from=old", talk.moved);

  // ── what it must not reach ────────────────────────────────────────────────
  const reached = await frame.evaluate(async (base) => {
    const tried = (what) => { try { return String(what()); } catch (error) { return error.name; } };
    const token = Object.keys(localStorage).filter((key) => key.includes("token"));
    const api = await fetch(`${base}/api/sessions`, { credentials: "include" }).then((answer) => `answered ${answer.status}`, (error) => error.name);
    return { parent: tried(() => parent.document.title), storage: tried(() => parent.localStorage.length), token, api, pulse: tried(() => window.__pulse__) };
  }, BASE);
  check("the page cannot read Pulse's window or storage", reached.parent === "SecurityError" && reached.storage === "SecurityError" && !reached.token.length, reached);
  check("nor ask Pulse anything", reached.api === "TypeError", reached.api);
  const stranger = await fetch(`${talk.origin.replace("localhost", "127.0.0.1")}/pricing`);
  check("without a pass nobody else gets the page", stranger.status === 403, String(stranger.status));
  check("the address on the phone is not the one of Pulse", talk.origin !== new URL(BASE).origin && talk.origin !== `http://localhost:${shop.port}`, talk.origin);

  // ── another dev server ────────────────────────────────────────────────────
  await frame.evaluate(() => { localStorage.setItem("basket", "3"); });
  await tap("[data-testid='preview-address-pill']");
  await page.waitForSelector("[data-testid='preview-other']", { visible: true, timeout: 10_000 });
  await shot("menu");
  const otherName = await page.$$eval("[data-testid='preview-other']", (rows) => rows.map((row) => row.textContent));
  check("the menu has the other dev server of the chat", otherName.some((name) => name.includes("Northwind Admin")), otherName.join(" | "));
  await page.evaluate(() => [...document.querySelectorAll("[data-testid='preview-other']")].find((row) => row.textContent.includes("Admin")).click());
  await page.waitForFunction((port) => document.querySelector("[data-testid='preview-address-pill']")?.textContent.includes(port), {}, String(other.port));
  frame = await live();
  await says(frame, "Coffee, roasted this morning");
  const fresh = await frame.evaluate(async () => ({ title: document.title, basket: localStorage.getItem("basket"), cookies: document.cookie, who: (await (await fetch("/api/who")).json()).cookie }));
  check("it starts with nothing of the first one's", fresh.title === "Northwind Admin" && fresh.basket === null && fresh.cookies === "" && fresh.who === "", fresh);
  await tap("[data-testid='preview-close']");
  await page.waitForSelector("[data-testid='live-page']", { hidden: true });

  // ── a link in the chat ────────────────────────────────────────────────────
  await atRest(page);
  await page.evaluate(() => [...document.querySelectorAll("[data-testid='page-link']")].find((link) => link.textContent.includes("orders/43")).click());
  frame = await live();
  check("a localhost link in the chat opens its own route", await says(frame, "Colombia Huila") && await frame.evaluate(() => location.pathname === "/orders/43"));
  const back = await frame.evaluate(async () => (await (await fetch("/api/who")).json()).cookie);
  check("the first server still knows its visitor", back === "sid=abc123; theme=warm", back);
  await shot("route");

  // ── a server that goes away ───────────────────────────────────────────────
  /** What becomes of a request to open a preview. */
  let opening = (request) => request.continue();
  page.on("request", (request) => void (request.method() === "POST" && request.url().endsWith("/api/preview/open") ? opening(request) : request.continue()));
  await page.setRequestInterception(true);
  await shop.stop();
  await tap("[data-testid='preview-address-pill']");
  await tap("[data-testid='preview-reload']");
  await page.waitForSelector("[data-testid='preview-problem']", { visible: true, timeout: 10_000 });
  await shot("down");
  const waits = await page.$eval("[data-testid='preview-problem']", (notice) => notice.textContent);
  check("a dev server that stopped is said to be stopped", waits.includes(`localhost:${shop.port} isn’t running`), waits);
  // Longer than the page waits between two tries, as on a bad connection.
  opening = async (request) => { await new Promise((done) => setTimeout(done, 2_500)); void request.continue(); };
  await shop.start();
  const returned = await page.waitForSelector("[data-testid='preview-problem']", { hidden: true, timeout: 15_000 }).then(() => true, () => false);
  frame = await live();
  check("and its page is back by itself, where it was, over a slow connection too", returned && await says(frame, "Colombia Huila"));
  await tap("[data-testid='preview-close']");

  // ── an address that the phone cannot reach ────────────────────────────────
  // As with a firewall on the computer. The browser has a page of its own for that, which loads like any other.
  await page.waitForSelector("[data-testid='live-page']", { hidden: true });
  const shut = `http://localhost:${await freePort()}`;
  opening = (request) => request.respond({ contentType: "application/json", body: JSON.stringify({ ok: true, url: `${shut}/__pulse__/open?ticket=none`, origin: shut }) });
  await tap("[data-testid='preview-chip']");
  const refusal = await page.waitForSelector("[data-testid='preview-problem']", { visible: true, timeout: 10_000 }).then((notice) => notice.evaluate((element) => element.textContent), () => "no word of it");
  check("an address that the phone cannot reach is said to be that, and is no page", refusal.includes(`can’t reach ${shut}`) && await page.$eval("[data-testid='page-comment']", (button) => button.disabled), refusal);

  // ── a plain address at home ───────────────────────────────────────────────
  // There a browser does not do as `Clear-Site-Data` says, though two dev servers share one address. To Pulse and to the
  // browser this is such an address, and nobody else can reach it.
  const daemon = new Daemon({ host: "127.0.0.2" });
  await daemon.start();
  const flat = await launchBrowser({ args: ["--host-resolver-rules=MAP home.test 127.0.0.2"] });
  try {
    const phone = await flat.newPage();
    await phone.goto(daemon.base.replace(daemon.host, "home.test"));
    const open = async (port) => {
      const { url } = await phone.evaluate(async (wanted, token) => (await fetch("/api/preview/open", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ port: wanted, path: "/" }) })).json(), port, TOKEN);
      const tab = await flat.newPage();
      await tab.goto(url);
      await tab.waitForFunction(() => document.body?.innerText.includes("Coffee, roasted this morning"));
      return tab;
    };
    const databases = (tab) => tab.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name).join());
    const one = await open(shop.port);
    await one.evaluate(() => new Promise((done) => {
      localStorage.setItem("basket", "3");
      indexedDB.open("orders", 1).onsuccess = ({ target }) => { target.result.close(); done(); };
    }));
    const again = await open(shop.port);
    const kept = { basket: await again.evaluate(() => localStorage.getItem("basket")), databases: await databases(again) };
    check("on a plain address at home a page keeps what it stored", kept.basket === "3" && kept.databases === "orders" && !await again.evaluate(() => isSecureContext), kept);
    const two = await open(other.port);
    const left = { title: await two.title(), basket: await two.evaluate(() => localStorage.getItem("basket")), databases: await databases(two) };
    check("and another dev server finds none of it", left.title === "Northwind Admin" && left.basket === null && left.databases === "", left);
  } finally {
    await flat.close();
    await daemon.stop();
  }
} catch (error) {
  failures++;
  console.log(`FAIL  ${error.stack}`);
  for (const request of lost.slice(-8)) console.log(`      lost: ${request}`);
  if (SHOTS) for (const page of await browser.pages()) await page.screenshot({ path: join(SHOTS, "live-failed.png") }).catch(() => undefined);
} finally {
  await browser.close();
  await shop.stop();
  await other.stop();
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(Math.min(failures, 100));
