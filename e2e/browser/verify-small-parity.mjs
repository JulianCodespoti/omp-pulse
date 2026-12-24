#!/usr/bin/env node
// The smaller omp parity surfaces, end to end against a REAL omp child:
//   - `/context` prints omp's breakdown with no terminal escapes left in it;
//   - todo edits through the exact `/todo` lines the board sends persist in the
//     session (get_state.todoPhases follows append/start/done);
//   - slow mode round-trips through get_state (skipped when the model has none);
//   - `/api/export` returns omp's HTML and leaves no file behind;
//   - a background job raises `backgroundWork` and the chat's "Background job
//     running" line, refuses delete while it runs, and both clear when omp
//     reports the session settled;
//   - delete removes the idle conversation.
// Uses the scripted model. Runs under e2e/with-test-daemon.sh. Exit code = failures.

import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "fs";
import { applyTodoEdit } from "../../web/src/app/tools/todo-edit.ts";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { until } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const STATE = process.env.OMP_PULSE_TEST_STATE_DIR;
if (!BASE || !TOKEN || !SESSIONS || !STATE) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682") || BASE.includes("7681")) {
  console.error("refusing to run against a live daemon");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const skip = (name, why) => console.log(`skip  ${name} — ${why}`);
const within = (what, condition, timeout) => until(what, condition, { timeout, every: 100 }).then(() => true, () => false);
const H = { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, { method: "POST", headers: H, body: JSON.stringify(body) });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, type, body: type.startsWith("application/json") ? await res.json() : await res.text() };
};

const CWD = "/tmp/night-sandbox/small/verify-parity";
mkdirSync(CWD, { recursive: true });
const dir = `${SESSIONS}/-tmp-night-sandbox-small-verify-parity`;
mkdirSync(dir, { recursive: true });
const file = `${dir}/2026-10-15T01-00-00-000Z_019ff500-0000-7000-0000-0000000000a1.jsonl`;
writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "019ff500-0000-7000-0000-0000000000a1", cwd: CWD, title: "Small parity fixture", timestamp: new Date().toISOString() })}\n`);
const command = (text) => post("/api/command", { sessionPath: file, text });
const state = async () => (await post("/api/rpc", { sessionPath: file, command: "get_state" })).body?.data ?? {};
const row = async () => {
  const res = await fetch(`${BASE}/api/sessions?limit=200`, { headers: H });
  const data = await res.json();
  const list = Array.isArray(data) ? data : data.sessions ?? data.rows ?? data.items ?? [];
  return list.find((s) => s.path === file);
};

// 1. /context: omp's own breakdown, clean.
const context = await command("/context");
const out = String(context.body?.output ?? "");
check("/context runs in the session's own agent", context.body?.ok === true, JSON.stringify(context.body).slice(0, 200));
check("/context prints the category breakdown", /^Context window: \d+ tokens \(\d+% used\)/.test(out) && /tokens$/m.test(out), out.slice(0, 160));
check("/context output carries no terminal escapes", !/[\u001b\u009b]/.test(out));

// 2. Todo edits as the Tasks tab makes them: its own edit, then `set_todos`.
const task = "Write the release notes";
const tasks = (s) => (Array.isArray(s.todoPhases) ? s.todoPhases : []).flatMap((p) => p.tasks ?? []);
const editBoard = async (action) => {
  const expectedPhases = (await state()).todoPhases ?? [];
  const selection = expectedPhases.flatMap((p, phase) =>
    p.tasks.flatMap((t, index) => (t.content === task ? [{ phase, task: index, content: task }] : [])));
  const next = applyTodoEdit(expectedPhases, action === "append" ? { action, content: task } : { action, selection });
  if (!next.ok) throw new Error(next.error);
  await post("/api/rpc", { sessionPath: file, command: "set_todos", params: { phases: next.phases, expectedPhases } });
};
await editBoard("append");
let found = tasks(await state()).find((t) => t.content === task);
check("todo append lands in the session board", found?.status === "pending", JSON.stringify(found));
await editBoard("start");
found = tasks(await state()).find((t) => t.content === task);
check("todo start marks it in progress", found?.status === "in_progress", JSON.stringify(found));
await editBoard("done");
found = tasks(await state()).find((t) => t.content === task);
check("todo done marks it completed", found?.status === "completed", JSON.stringify(found));

// 3. Slow mode round-trip.
const before = await state();
if (before.slowModeSupported === true) {
  await post("/api/rpc", { sessionPath: file, command: "set_slow_mode", params: { enabled: !before.slowModeEnabled } });
  const flipped = await state();
  check("slow mode switch reaches get_state", flipped.slowModeEnabled === !before.slowModeEnabled);
  await post("/api/rpc", { sessionPath: file, command: "set_slow_mode", params: { enabled: before.slowModeEnabled === true } });
  check("slow mode switches back", (await state()).slowModeEnabled === (before.slowModeEnabled === true));
} else {
  skip("slow mode round-trip", `model ${before.model?.provider}/${before.model?.id} reports slowModeSupported=false`);
}

// 4. Export download.
const exported = await post("/api/export", { sessionPath: file });
check("/api/export returns omp's HTML", exported.status === 200 && exported.type.startsWith("text/html") && /<html/i.test(String(exported.body)), `${exported.status} ${exported.type}`);
const exportDir = `${STATE}/exports`;
// The daemon removes it beside its answer, not before it (ExportTarget in export.rs).
check("the export file is gone once served", await within("the export file to go", () => !existsSync(exportDir) || readdirSync(exportDir).length === 0, 5_000));

// 5. Background job: projection, chat line, delete refusal, settle.
// omp's bash has no `async` any more: a command goes to the background after a
// minute, or as soon as the user says something more. And the job ends when it is
// told to, not after a time that has to be longer than the checks: `sleep 120` was
// two minutes of this suite.
const STARTED = `${CWD}/job-started`, FINISH = `${CWD}/job-finish`;
for (const mark of [STARTED, FINISH]) rmSync(mark, { force: true });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const prompt = (text, more) => post("/api/prompt", { sessionPath: file, commandId: `small-parity-${randomUUID()}`, text, ...more });
  await prompt(`Call the bash tool exactly once with command \`touch ${STARTED}; while [ ! -e ${FINISH} ]; do sleep 0.2; done\` and async: true. Do not wait for it. Then reply with the single word started.`);
  await until("the job to start", () => existsSync(STARTED), { timeout: 90_000 });
  await prompt("Do not wait for it. Reply with exactly: started", { delivery: "steer" });
  const pending = await within("backgroundWork", async () => (await row())?.sessionState?.backgroundWork === true, 90_000);
  check("an async job raises backgroundWork in the session state", pending);
  if (pending) {
    // The line is for the quiet stretch: the turn has yielded, the job runs.
    const quiet = await within("the turn to yield", async () => {
      const r = await row();
      return r?.sessionState?.backgroundWork === true && r?.sessionState?.turn !== "running";
    }, 60_000);
    check("the turn yields while the job keeps running", quiet);
    // Opened once the conversation has messages, so the deep link lands on it.
    await openPairedPage(page, `${BASE}/app/#s=${encodeURIComponent(file)}`, TOKEN, { waitUntil: "domcontentloaded" });
    const line = await page.waitForSelector("[data-testid='background-work']", { timeout: 30000 }).then(() => true, () => false);
    check("the chat shows 'Background job running'", line, line ? "" : `${(await page.evaluate(() => document.querySelector("[data-testid='live-turn-status']")?.getAttribute("aria-label") ?? "no status line"))} | row backgroundWork=${(await row())?.sessionState?.backgroundWork} turn=${(await row())?.sessionState?.turn}`);
    if (line) {
      // The line is status only (docs/internals/web-client.md, "Known
      // `backgroundWork:true`"); the job list is `/jobs` from the composer.
      const sent = [];
      page.on("request", (request) => {
        const route = new URL(request.url()).pathname;
        if (request.method() === "POST") sent.push(`${route} ${(request.postData() ?? "").slice(-120)}`);
      });
      await page.click("textarea");
      await page.keyboard.type("/jobs");
      await page.keyboard.press("Enter");
      const sheet = await page.waitForSelector("[data-testid='command-result-sheet']", { timeout: 20000 }).then(() => true, () => false);
      check("/jobs opens its output while the job runs", sheet, JSON.stringify({ sent, page: await page.evaluate(() => document.body.innerText.slice(-300)) }));
      await page.keyboard.press("Escape");
    }
    const refused = await post("/api/session/delete", { sessionPath: file });
    check("delete is refused while the job runs", refused.status === 409 && existsSync(file), `${refused.status} ${JSON.stringify(refused.body)}`);
    const running = (await row())?.sessionState?.backgroundWork === true;
    writeFileSync(FINISH, "");
    const settled = running && await within("omp to settle", async () => {
      const r = await row();
      return r?.sessionState?.backgroundWork !== true && r?.sessionState?.turn !== "running";
    }, 60_000);
    check("backgroundWork clears when omp settles", settled);
    const gone = await page.waitForSelector("[data-testid='background-work']", { hidden: true, timeout: 15000 }).then(() => true, () => false);
    check("the background line clears", gone);
  }
} finally {
  await browser.close();
}

// 6. Delete the idle conversation.
const deleted = await post("/api/session/delete", { sessionPath: file });
check("delete removes the idle conversation", deleted.body?.ok === true && !existsSync(file), JSON.stringify(deleted.body));

console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed");
process.exit(failures);
