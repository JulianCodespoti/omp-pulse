#!/usr/bin/env node
// Streaming fluidity, measured.
//
// "Streams smoothly" is a feel; this turns it into numbers so a pacing or
// rendering change can be judged against the last one instead of by eye. A
// realistic reply (prose, a list, a fenced block, a table) is streamed into a
// real conversation socket as the daemon's own `md` delta frames, on one of
// three arrival schedules, and the page records every animation frame:
//
//   frame p95 / over%   frame delta at the 95th percentile, and the share of
//                       frames over 1.5x the display budget (a visible stutter)
//   long                main-thread tasks over 50ms while streaming, and their total
//   step p95            95th percentile gap between two frames that grew the
//                       visible text: how even the typing looks
//   step cv             coefficient of variation of characters per growth step:
//                       0 is a metronome, over 1 reads as lumps
//   lag p50/p95         how far the visible text trails what has arrived (ms),
//                       from the rendered fraction against the arrival curve
//   settle              from the final frame to the whole reply on screen (ms)
//   shrink              frames where the visible text got SHORTER (a flash at the
//                       live-to-saved handoff); must be 0
//
// Arrival schedules (--arrival=):
//   steady   one ~4-character token every 12ms (an 80 tok/s model, frame by frame)
//   bursty   the same model, delivered in clumps every 160ms (a phone link)
//   stall    steady, then 1.4s of silence at 40%, then the backlog at once
//
//   node scripts/measure-stream.mjs                          # all schedules, the user's default mode
//   node scripts/measure-stream.mjs --worst --mode=instant   # 6x CPU, no pacing
//   node scripts/measure-stream.mjs --vite                   # live web/src instead of the embedded build
//
// Run bare, it re-executes itself under e2e/with-test-daemon.sh: the only
// daemon it can reach is a throwaway one. No prompt is sent and no omp child
// is spawned; write paths are stubbed in the page (scripts/ui/states).
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, loadPuppeteer, startWebApp } from "../e2e/lib/env.mjs";
import { makeEnv } from "./ui/states/env.mjs";
import { CLOCK, seedFixtures } from "./ui/states/fixtures.mjs";
import { pageShim } from "./ui/states/page-shim.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
if (!process.env.OMP_PULSE_TEST_BASE) {
  try {
    execFileSync(resolve(HERE, "../e2e/with-test-daemon.sh"), [process.execPath, fileURLToPath(import.meta.url), ...argv], { stdio: "inherit" });
    process.exit(0);
  } catch (e) {
    process.exit(typeof e.status === "number" ? e.status : 1);
  }
}
const arg = (name, fallback) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const WORST = argv.includes("--worst");
const VITE = argv.includes("--vite");
const JSON_OUT = argv.includes("--json");
const MODE = arg("mode", "smooth");
const RUNS = Number(arg("runs", "1"));
const ARRIVALS = arg("arrival", "steady,bursty,stall").split(",");
const BUDGET = WORST ? 16.7 : 1000 / 60;

const base = process.env.OMP_PULSE_TEST_BASE;
const token = process.env.OMP_PULSE_TEST_TOKEN;
const url = new URL(base);
if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.port === "7682") throw new Error(`refusing ${base}`);

const REPLY = [
  "Right: `paths` never rewrites the emitted import specifiers, so what `tsc` writes still says `@app/util` and Node cannot resolve it at runtime. There are three ways out, and which one fits depends on whether a bundler already sits in front of the output.",
  "",
  "## Options",
  "",
  "1. **Let the bundler resolve it.** If Vite, esbuild or webpack builds the final artefact, configure the same alias there and keep `paths` for the type checker only. Nothing else changes.",
  "2. **Rewrite after `tsc`.** [`tsc-alias`](https://github.com/justkey007/tsc-alias) walks the output and replaces each aliased specifier with a relative one. It is a build step, so it can drift from the config if someone edits one and not the other.",
  "3. **Use Node subpath imports.** Declare `\"imports\": { \"#app/*\": \"./dist/*\" }` in `package.json` and import `#app/util`. Node resolves it natively and TypeScript understands it under `moduleResolution: \"nodenext\"`.",
  "",
  "For a library I would pick the third: it needs no tooling and it is what consumers' resolvers already follow.",
  "",
  "```ts",
  "// package.json",
  "// \"imports\": { \"#app/*\": \"./dist/*.js\" }",
  "import { retry } from \"#app/util/retry\";",
  "",
  "export async function fetchWithRetry(url: string, attempts = 3): Promise<Response> {",
  "  return retry(() => fetch(url), { attempts, backoffMs: 250 });",
  "}",
  "```",
  "",
  "| Approach | Extra tooling | Works in Node directly | Drift risk |",
  "| --- | --- | --- | --- |",
  "| Bundler alias | none if bundled | no | low |",
  "| tsc-alias | one dev dependency | yes | medium |",
  "| Subpath imports | none | yes | none |",
  "",
  "### What changes in the repo",
  "",
  "- `package.json` gains the `imports` map and loses nothing.",
  "- `tsconfig.json` switches `moduleResolution` to `nodenext` and drops `paths`.",
  "- Every `@app/` import becomes `#app/`; a single codemod does it, and the type checker catches anything it misses.",
  "",
  "If you would rather keep the `@app/` spelling, the bundler route is the least disruptive, but it means the package only works once bundled. I can make the change either way; say which and I will run the codemod and the build to confirm the output resolves.",
].join("\n");

/** ~4-character tokens, the size a model streams. */
function tokens(text) {
  return text.match(/\s*[^\s]{1,4}|\s+/g) ?? [text];
}

/** [delayMs since start, chars] arrivals. */
function schedule(kind) {
  const toks = tokens(REPLY);
  const out = [];
  let t = 0;
  if (kind === "bursty") {
    let acc = "";
    let next = 160;
    for (const tok of toks) {
      t += 12; acc += tok;
      if (t >= next) { out.push([next, acc]); acc = ""; next += 160; }
    }
    if (acc) out.push([next, acc]);
    return out;
  }
  const stallAt = Math.floor(toks.length * 0.4);
  let acc = "";
  for (let i = 0; i < toks.length; i++) {
    t += 12;
    if (kind === "stall" && i >= stallAt && i < stallAt + Math.round(1400 / 12)) { acc += toks[i]; continue; }
    out.push([t, acc + toks[i]]);
    acc = "";
  }
  return out;
}

const pct = (xs, q) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const round = (x) => Math.round(x * 10) / 10;

function analyse(rec, totalChars) {
  const { frames, arrivals, longs, endAt } = rec;
  // Window: first visible text to settle.
  const finalLen = frames.at(-1)?.len ?? 0;
  const startIdx = frames.findIndex((f) => f.len > 0);
  const settleIdx = frames.findIndex((f, i) => i >= startIdx && f.t >= endAt && f.len >= finalLen);
  const win = frames.slice(startIdx, settleIdx + 1);
  const deltas = win.slice(1).map((f, i) => f.t - win[i].t);
  const steps = [];
  let lastStep = win[0]?.t ?? 0;
  const stepGaps = [];
  let shrink = 0;
  for (let i = 1; i < win.length; i++) {
    const d = win[i].len - win[i - 1].len;
    if (d < 0) shrink++;
    if (d > 0) { steps.push(d); stepGaps.push(win[i].t - lastStep); lastStep = win[i].t; }
  }
  const mean = steps.reduce((a, b) => a + b, 0) / (steps.length || 1);
  const sd = Math.sqrt(steps.reduce((a, b) => a + (b - mean) ** 2, 0) / (steps.length || 1));
  // Arrival curve in source chars, visible curve as a fraction of the final render.
  const arrivedAt = (frac) => { const need = frac * totalChars; const a = arrivals.find((x) => x.total >= need - 0.5); return a ? a.t : endAt; };
  const lags = win.filter((f) => f.t <= endAt).map((f) => Math.max(0, f.t - arrivedAt(f.len / finalLen)));
  const inWin = (l) => l.t >= (win[0]?.t ?? 0) && l.t <= (win.at(-1)?.t ?? 0);
  const ls = longs.filter(inWin);
  return {
    framesP95: round(pct(deltas, 0.95)),
    overPct: round((100 * deltas.filter((d) => d > 1.5 * BUDGET).length) / (deltas.length || 1)),
    long: ls.length,
    longMs: Math.round(ls.reduce((a, l) => a + l.d, 0)),
    stepP95: round(pct(stepGaps, 0.95)),
    stepCv: Math.round((sd / (mean || 1)) * 100) / 100,
    lagP50: Math.round(pct(lags, 0.5)),
    lagP95: Math.round(pct(lags, 0.95)),
    settle: Math.round((win.at(-1)?.t ?? endAt) - endAt),
    shrink,
  };
}

const listing = await seedFixtures({ base, token, sessionsRoot: process.env.OMP_PULSE_TEST_SESSIONS });
const vite = VITE ? await startWebApp({ base, port: 5291, vite: true }) : null;
const env = makeEnv({ base, token, appUrl: vite ? vite.url : `${base}/app/`, listing });
const puppeteer = await loadPuppeteer();
const browser = await puppeteer.launch({
  headless: true,
  executablePath: chromium(),
  args: ["--no-sandbox", "--disable-dev-shm-usage", `--user-data-dir=${mkdtempSync(`${tmpdir()}/omp-stream-`)}`,
    ...(WORST ? ["--disable-gpu", "--disable-gpu-compositing"] : [])],
});

const results = [];
try {
  for (const arrival of ARRIVALS) {
    for (let run = 0; run < RUNS; run++) {
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      await page.setBypassCSP(true);
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }, { name: "prefers-color-scheme", value: "dark" }]);
      const cdp = await page.createCDPSession();
      await cdp.send("Page.enable");
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      const cfg = {
        token, storage: { "omp-appearance": JSON.stringify({ streaming: MODE }) }, css: "", clock: CLOCK,
        notificationPermission: null, native: null, ompLocal: null, stubs: env.defaultStubs, ws: {},
      };
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${pageShim})(${JSON.stringify(cfg)});` });
      const path = env.path("tsconfig");
      await page.goto(env.appUrl + env.chatHash("tsconfig"), { waitUntil: "domcontentloaded" });
      await page.waitForSelector("[data-testid='chat-message']", { timeout: 20_000 });
      await page.waitForFunction(() => document.documentElement.getAttribute("data-capture-ws-chat") === "open", { timeout: 20_000 });
      // Warm the markdown chunk the way an open chat already has it.
      await new Promise((r) => setTimeout(r, 1500));
      if (WORST) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
      const plan = schedule(arrival);
      const PROFILE = process.env.STREAM_PROFILE;
      if (PROFILE) { await cdp.send("Profiler.enable"); await cdp.send("Profiler.setSamplingInterval", { interval: 200 }); await cdp.send("Profiler.start"); }
      const rec = await page.evaluate(async ({ plan, path, runningState }) => {
        const send = (frames) => window.dispatchEvent(new CustomEvent("capture:frames", { detail: JSON.stringify({ kind: "chat", frames }) }));
        const ev = (event) => ({ type: "event", event });
        const id = "bench-r1";
        const frames = []; const arrivals = []; const longs = [];
        new PerformanceObserver((list) => { for (const e of list.getEntries()) longs.push({ t: e.startTime, d: e.duration }); }).observe({ type: "longtask", buffered: false });
        const before = document.querySelectorAll("[data-testid='chat-message']").length;
        // The new reply: the transcript's text after the last row that was there before
        // (the live reply is not a message row of its own; the saved one that replaces it is).
        const anchor = document.querySelectorAll("[data-testid='chat-message']")[before - 1];
        const scroller = document.querySelector(".chat-scroll");
        const range = document.createRange();
        const visible = () => {
          if (!anchor?.isConnected || !scroller) return 0;
          range.setStartAfter(anchor);
          range.setEnd(scroller, scroller.childNodes.length);
          return range.toString().replace(/\s+/g, "").length;
        };
        const baseLen = visible();
        let done = false; let endAt = Infinity;
        const loop = (t) => { frames.push({ t, len: Math.max(0, visible() - baseLen) }); if (!done) requestAnimationFrame(loop); };
        requestAnimationFrame(loop);
        send([{ ...ev({ type: "agent_start" }), sessionState: runningState }]);
        send([{ type: "activity", path, now: { state: "writing", since: Date.now(), turnStartedAt: Date.now(), tools: 0 } }]);
        const t0 = performance.now();
        let text = "";
        let started = false;
        await new Promise((resolveAll) => {
          let i = 0;
          const next = () => {
            if (i >= plan.length) return resolveAll();
            const [at, chunk] = plan[i];
            const wait = t0 + at - performance.now();
            if (wait > 1) return setTimeout(next, wait);
            text += chunk; i++;
            // The daemon opens a reply with a full frame and continues it with suffix deltas.
            if (!started) send([ev({ type: "message_start", message: { role: "assistant", responseId: id, content: [{ type: "text", text }] } })]);
            else send([{ type: "md", id, a: chunk, g: text.length }]);
            started = true;
            arrivals.push({ t: performance.now(), total: text.length });
            next();
          };
          next();
        });
        endAt = performance.now();
        send([ev({ type: "message_end", message: { role: "assistant", responseId: id, content: [{ type: "text", text }], stopReason: "stop" } }), ev({ type: "agent_end", messages: [] })]);
        // Wait for the text to stop changing for a second.
        await new Promise((r) => { let last = -1; let since = performance.now(); const check = () => { const l = frames.at(-1)?.len ?? 0; if (l !== last) { last = l; since = performance.now(); } if (performance.now() - since > 1000 || performance.now() - endAt > 15000) r(); else setTimeout(check, 50); }; check(); });
        done = true;
        // The fence must end up highlighted (tokens are styled spans), not left plain.
        const highlighted = [...document.querySelectorAll("pre")].at(-1)?.querySelectorAll("span[style]").length ?? 0;
        return { frames, arrivals, longs, endAt, highlighted };
      }, { plan, path, runningState: env.runningState(env.row("tsconfig"), CLOCK, {}) });
      if (PROFILE) { const { profile } = await cdp.send("Profiler.stop"); (await import("node:fs")).writeFileSync(`${PROFILE}-${arrival}.cpuprofile`, JSON.stringify(profile)); }
      if (WORST) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      if (process.env.STREAM_DUMP) (await import("node:fs")).writeFileSync(`${process.env.STREAM_DUMP}-${arrival}.json`, JSON.stringify(rec));
      const r = { arrival, mode: MODE, ...analyse(rec, REPLY.length), highlighted: rec.highlighted };
      results.push(r);
      await context.close();
    }
  }
} finally {
  await browser.close();
  await vite?.stop?.();
}

if (JSON_OUT) console.log(JSON.stringify(results));
else {
  console.log(`\nstreaming: mode=${MODE} profile=${WORST ? "worst (6x CPU, software raster)" : "good"} app=${VITE ? "vite" : "embedded"}`);
  console.log("arrival  framesP95 over%  long(ms)  stepP95 stepCv  lagP50 lagP95  settle shrink  hl");
  for (const r of results) {
    console.log(`${r.arrival.padEnd(8)} ${String(r.framesP95).padStart(8)} ${String(r.overPct).padStart(5)} ${String(r.long).padStart(4)}(${String(r.longMs).padStart(4)}) ${String(r.stepP95).padStart(8)} ${String(r.stepCv).padStart(6)} ${String(r.lagP50).padStart(7)} ${String(r.lagP95).padStart(6)} ${String(r.settle).padStart(7)} ${String(r.shrink).padStart(6)} ${String(r.highlighted).padStart(4)}`);
  }
}
