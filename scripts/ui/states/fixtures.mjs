// Corpus for the UI-state capture: e2e/lib/ux-fixture.mjs (the review corpus,
// every content shape the transcript renders) plus a handful of sessions that
// exist only to put one specific state on screen.
//
// Working directories live under /tmp/omp-ux-cwd, the scratch sandbox the
// review corpus already uses: they must exist (omp refuses a missing cwd) and
// they must never be a real project path.

import { execFileSync } from "node:child_process";
import { crc32, deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SANDBOX = "/tmp/omp-ux-cwd";

const DIFF = [
  "--- a/src/payments/pool.ts",
  "+++ b/src/payments/pool.ts",
  "@@ -9,7 +9,8 @@ import { Pool } from \"undici\";",
  " ",
  " export const pool = new Pool(origin, {",
  "   connections: 32,",
  "-  keepAliveTimeout: 4_000,",
  "+  keepAliveTimeout: 10_000,",
  "+  retry: 0, // the policy above owns retries",
  " });",
  " ",
  ...Array.from({ length: 230 }, (_, i) => (i % 3 === 0 ? `+// generated line ${i}` : ` const unchanged${i} = ${i};`)),
].join("\n");

/** A 480×300 gradient PNG: a 1×1 pixel (the review corpus) makes the image viewer look broken. `red` tells one from another. */
export function gradientPng(w = 480, h = 300, red = 60) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 3;
      raw[o] = red + Math.round((x / w) * 60) * (red === 60 ? 2 : 1);
      raw[o + 1] = 40 + Math.round((y / h) * 90);
      raw[o + 2] = 200 - Math.round((x / w) * 80);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

/**
 * The instant every capture renders at: the page clock is pinned here
 * (page-shim.mjs), and every fixture time and stub timestamp is relative to
 * it, so relative times read the same on every run and screenshots can be
 * compared pixel for pixel. After the review corpus (2026-08-28), so its
 * sessions read as weeks old rather than in the future.
 */
export const CLOCK = Date.UTC(2026, 8, 20, 9, 0, 0);

let clock = CLOCK - 2 * 86_400_000;
const at = (mins) => new Date((clock += mins * 60_000)).toISOString();

function write(sessionsRoot, slug, title, cwd, entries, ageMinutes) {
  const dir = `${sessionsRoot}/${slug}`;
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const id = `019ff500-0000-7000-0000-${String(slug.length * 7919 + title.length).padStart(12, "0")}`;
  const file = `${dir}/2026-09-01T00-00-00-000Z_${id}.jsonl`;
  // Chained id/parentId: /api/tree and the timeline need them (ux-fixture.mjs).
  let prev = null;
  const all = [{ type: "session", id, cwd, title }, ...entries].map((e, i) => {
    const eid = e.id ?? `${slug}-e${i}`;
    const out = prev ? { ...e, id: eid, parentId: prev } : { ...e, id: eid };
    prev = eid;
    return out;
  });
  writeFileSync(file, all.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const when = new Date(CLOCK - ageMinutes * 60_000);
  utimesSync(file, when, when);
  return file;
}

/** Director's conversations, which no listing names: where `seedExtras` writes them. */
const directorAt = (id) => (sessionsRoot) => `${sessionsRoot}/.pulse-director/2026-09-01T00-00-00-000Z_${id}.jsonl`;
export const directorRetryFile = directorAt("019ff500-0000-7000-0000-000000118809");
export const directorFile = directorAt("019ff500-0000-7000-0000-000000118793");
export const directorJobsFile = directorAt("019ff500-0000-7000-0000-000000118798");
export const directorOpenFile = directorAt("019ff500-0000-7000-0000-000000118803");
export const directorWaitingFile = directorAt("019ff500-0000-7000-0000-000000118806");
export const directorSettledFile = directorAt("019ff500-0000-7000-0000-000000118808");

const user = (text, mins = 2) => ({ type: "message", timestamp: at(mins), message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (content, extra = {}, mins = 1) => ({ type: "message", timestamp: at(mins), message: { role: "assistant", content, ...extra } });
const result = (callId, text, isError = false) => ({ type: "message", timestamp: at(0), message: { role: "toolResult", toolCallId: callId, isError, content: [{ type: "text", text }] } });

/** A small retry-flow diagram: two boxes and an arrow, no text, so no font reaches the baseline. */
export const CAPTURE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="96" viewBox="0 0 240 96"><rect x="12" y="24" width="72" height="48" rx="8" fill="#e8eefc" stroke="#3b5bdb" stroke-width="3"/><rect x="156" y="24" width="72" height="48" rx="8" fill="#e6f7ec" stroke="#2b8a3e" stroke-width="3"/><path d="M92 48h56m-12-10 12 10-12 10" fill="none" stroke="#495057" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>\n';

/** A finished command: the call and its result, with how each command of a script ended. */
const ran = (id, command, output, details = {}) => [
  assistant([{ type: "toolCall", id, name: "bash", arguments: { command } }], { stopReason: "toolUse" }),
  { type: "message", timestamp: at(0), message: { role: "toolResult", toolCallId: id, toolName: "bash", isError: false, content: [{ type: "text", text: output }], details: { exitCode: 0, ...details } } },
];

function seedExtras(sessionsRoot) {
  // Files for the Files sheet / viewer / editor, in the main fixture's cwd.
  const payments = `${SANDBOX}/payments`;
  mkdirSync(`${payments}/src/payments`, { recursive: true });
  // Dated from CLOCK like everything else: the Files sheet shows each entry's
  // age, and a file written "now" reads differently on every run.
  const files = {
    "README.md": "# payments\n\nRetry policy lives in `src/payments/policy.ts`.\n",
    "package.json": '{\n  "name": "payments",\n  "private": true\n}\n',
    "src/payments/pool.ts": 'import { Pool } from "undici";\n\nexport const pool = new Pool(origin, {\n  connections: 32,\n  retry: 0,\n});\n',
    "src/payments/policy.ts": "export function shouldRetry(status: number): boolean {\n  return status === 429 || status >= 500;\n}\n",
    // The SVG viewer's states: a drawing, and one cut off mid-tag.
    "retry-flow.svg": CAPTURE_SVG,
    "broken.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="60"',
  };
  const when = new Date(CLOCK - 30 * 60_000);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(`${payments}/${name}`, content);
    utimesSync(`${payments}/${name}`, when, when);
  }
  for (const dir of ["src/payments", "src", "."]) utimesSync(`${payments}/${dir}`, when, when);

  write(sessionsRoot, "-Capture-empty", "Capture: empty conversation", `${SANDBOX}/empty`, [], 20);

  // Two calendar days, every marker kind, a provider error, a file tool, a
  // diff long enough to collapse, and a tool call with no result (running).
  clock = CLOCK - 2 * 86_400_000;
  write(sessionsRoot, "-Capture-parts", "Capture: part variants", `${SANDBOX}/payments`, [
    user("Walk me through the retry change."),
    assistant([{ type: "text", text: "Starting with the current pool configuration." }]),
    { type: "model_change", timestamp: at(1), model: "anthropic/claude-opus-4-1" },
    { type: "thinking_level_change", timestamp: at(0), thinkingLevel: "high" },
    { type: "service_tier_change", timestamp: at(0), serviceTier: "priority" },
    { type: "compaction", timestamp: at(1), tokensBefore: 182_000, tokensAfter: 31_000, summary: "Earlier turns compacted." },
    (() => { clock += 86_400_000; return user("Continue from yesterday."); })(),
    assistant([{ type: "toolCall", id: "cap_read", name: "read", intent: "Reading the pool", arguments: { path: "src/payments/pool.ts" } }]),
    result("cap_read", 'import { Pool } from "undici";\n\nexport const pool = new Pool(origin, {\n  connections: 32,\n});'),
    assistant([{ type: "toolCall", id: "cap_edit", name: "edit", intent: "Raising keep-alive and disabling transport retry", arguments: { path: "src/payments/pool.ts" } }]),
    result("cap_edit", DIFF),
    { type: "title_change", timestamp: at(0), title: "Capture: part variants" },
    assistant([{ type: "text", text: "Half an answer before the provider fell over" }], { stopReason: "error", errorMessage: "provider error: 529 overloaded_error — the upstream model is at capacity" }),
    user("Run the suite again."),
    assistant([{ type: "toolCall", id: "cap_running", name: "bash", intent: "Running the payments suite", arguments: { command: "npm test -- payments" } }]),
  ], 8);

  const edit = result("cap_retry", "Updated two files.");
  edit.message.toolName = "edit";
  edit.message.details = { perFileResults: [
    { path: "src/payments/client.ts", diff: [
      "@@ -12,4 +12,4 @@", " const options = {", "-  retries: 3,", "+  retries: 0,", "   timeout: 4500,", " };",
      "@@ -53,3 +53,4 @@", " return post(url, {", "+  signal: request.signal,", "   body: payment,", " });",
    ].join("\n") },
    { path: "test/payments/client.test.ts", diff: [
      "@@ -38,3 +38,3 @@", " await charge(order);", "-expect(attempts).toBe(3);", "+expect(attempts).toBe(1);", " expect(res.ok).toBe(true);",
    ].join("\n") },
  ] };
  write(sessionsRoot, "-Capture-code", "Capture: source example", `${SANDBOX}/payments`, [
    user("What would the retry policy look like in TypeScript?"),
    assistant([{ type: "text", text: [
      "Only retry requests that are safe to repeat.", "", "```ts startLine=18",
      "type RequestInfo = {", "  method: string;", "  attempts: number;", "  status: number;", "};", "",
      "const maxAttempts = 3;", "const transient = new Set([429, 502, 503, 504]);", "",
      "export function shouldRetry(", "  request: RequestInfo,", "): boolean {",
      "  const { method, attempts, status } = request;", "", "  if (attempts >= maxAttempts) {", "    return false;", "  }", "",
      "  if (method !== 'GET' && method !== 'HEAD') {", "    return false;", "  }", "", "  return transient.has(status);", "}", "```",
    ].join("\n") }]),
  ], 128);
  write(sessionsRoot, "-Capture-changes", "Capture: recorded changes", `${SANDBOX}/payments`, [
    user("Make sure a timeout can't charge someone twice."),
    assistant([{ type: "toolCall", id: "cap_retry", name: "edit", intent: "Disabling transport retries", arguments: { path: "src/payments/client.ts" } }]),
    edit,
    assistant([{ type: "text", text: "The payment client now makes **one attempt** per charge. A timeout cancels the request instead of retrying it.\n\nI updated the test to check that the client only sends one request." }]),
  ], 125);

  write(sessionsRoot, "-Capture-long", "Capture: very long reply", `${SANDBOX}/payments`, [
    user("Paste the whole incident log."),
    assistant([{ type: "text", text: "## Incident log\n\n" + Array.from({ length: 260 }, (_, i) => `${i + 1}. 09:${String(i % 60).padStart(2, "0")} retry attempt observed on \`POST /charges\` — status 429, Retry-After 2s.`).join("\n") }]),
    // The long reply must be an EARLIER turn: only the newest reply is always
    // shown in full, so the collapsed form is captured on an older one.
    user("Thanks. Is that the whole log?"),
    assistant([{ type: "text", text: "Yes, that is everything from the incident window." }]),
  ], 30);

  write(sessionsRoot, "-Capture-image", "Capture: image reply", `${SANDBOX}/payments`, [
    user("Show me the latency chart."),
    assistant([
      { type: "text", text: "Here is the p99 over the incident window:" },
      // Anthropic-style `source` blocks render as the "not transferred" placeholder…
      { type: "image", source: { type: "base64", media_type: "image/png", data: gradientPng(8, 8) } },
      { type: "text", text: "…and the same chart in omp's own image form:" },
      // …omp's top-level data/mimeType form renders inline (web/src/domain/messages.ts).
      { type: "image", data: gradientPng(), mimeType: "image/png" },
    ]),
  ], 35);

  // What an agent looked at while it worked: phone screens, and every third one a desktop's.
  const looked = (turn, count) => Array.from({ length: count }, (_, i) => [
    assistant([{ type: "toolCall", id: `shot-${turn}-${i}`, name: "read", arguments: { path: `shots/${turn}-${i}.png` } }], { stopReason: "toolUse" }),
    { type: "message", timestamp: at(0), message: { role: "toolResult", toolCallId: `shot-${turn}-${i}`, toolName: "read", isError: false, content: [
      { type: "image", data: i % 3 === 2 ? gradientPng(720, 450, 20 * i) : gradientPng(206, 420, 20 * i + turn), mimeType: "image/png" }] } },
  ]).flat();
  write(sessionsRoot, "-Capture-shots", "Capture: pictures of the work", `${SANDBOX}/payments`, [
    user("Check the new header on both screens."), ...looked(1, 2), assistant([{ type: "text", text: "Both look right." }]),
    user("And every page under it?"), ...looked(2, 8), assistant([{ type: "text", text: "All eight pages show the new header. Nothing else moved." }]),
  ], 36);

  const review = `${SANDBOX}/design-review`;
  mkdirSync(`${review}/ui-audit-captures`, { recursive: true });
  writeFileSync(`${review}/ui-audit-captures/screen-dark.png`, Buffer.from(gradientPng(), "base64"));
  write(sessionsRoot, "-Capture-review", "Capture: workspace image embed", review, [
    user("Show me the new colour palette."),
    assistant([{ type: "text", text: '### Design review\n\n<img src="ui-audit-captures/screen-dark.png" alt="Proposed colour palette" width="340">\n\nThe same image is available in the project.' }]),
  ], 70);

  // A turn whose reply names what it made. Written after the turn began, so
  // the daemon counts them as its results; README.md is older and is not one.
  const made = `${SANDBOX}/quarterly`;
  mkdirSync(`${made}/out`, { recursive: true });
  const results = {
    "README.md": "# quarterly\n",
    "out/summary.md": "---\nowner: payments\n---\n# Second quarter\n\nRetries fell by **two thirds** after the client stopped repeating charges.\n\n| Month | Retries |\n|---|---|\n| April | 312 |\n| May | 140 |\n| June | 98 |\n\nThe chart is in [the same folder](chart.svg).\n",
    "out/retries.csv": "month,retries,share\nApril,312,56.7%\nMay,140,25.5%\nJune,98,17.8%\n",
    "out/chart.svg": CAPTURE_SVG,
    "out/screen.png": Buffer.from(gradientPng(), "base64"),
  };
  for (const [name, content] of Object.entries(results)) {
    writeFileSync(`${made}/${name}`, content);
    const when = new Date(CLOCK - (name === "README.md" ? 5 * 86_400_000 : 60 * 60_000));
    utimesSync(`${made}/${name}`, when, when);
  }
  clock = CLOCK - 75 * 60_000;
  write(sessionsRoot, "-Capture-made", "Capture: files made", made, [
    user("Write up the second quarter.", 0),
    ...ran("made-1", "python plot.py --quarter 2", "ok"),
    assistant([{ type: "text", text: "The write-up is in `out/summary.md`, with the numbers in `out/retries.csv`, the chart in `out/chart.svg` and a screenshot in `out/screen.png`. I kept the layout from `README.md`." }], { stopReason: "stop" }, 16),
  ], 59);

  // What a turn checked: one turn for each thing the line under its reply can say.
  const edited = (id, path) => [
    assistant([{ type: "toolCall", id, name: "edit", arguments: { path } }], { stopReason: "toolUse" }),
    { type: "message", timestamp: at(0), message: { role: "toolResult", toolCallId: id, toolName: "edit", content: [{ type: "text", text: "ok" }], details: { path, diff: "@@ -1 +1 @@\n-const retries = 3;\n+const retries = 0;", op: "update" }, isError: false } },
  ];
  const done = (text) => assistant([{ type: "text", text }], { stopReason: "stop" });
  clock = CLOCK - 120 * 60_000;
  write(sessionsRoot, "-Capture-checks", "Capture: checks", `${SANDBOX}/payments`, [
    user("Stop retrying failed charges."),
    ...edited("chk-a1", "src/payments/client.ts"),
    ...ran("chk-a2", "npm run typecheck", "0 errors"),
    ...ran("chk-a3", "npm test -- payments", "Tests  34 passed (34)"),
    ...ran("chk-a4", "npm run lint", "ok"),
    done("Failed charges are no longer retried. Types, tests and lint pass."),
    user("Do the same for refunds."),
    ...edited("chk-b1", "src/payments/refunds.ts"),
    ...ran("chk-b2", "npm run typecheck && npm test -- refunds 2>&1 | tail -20", "FAIL src/payments/refunds.test.ts\n  expected 1 charge, got 2\n\nTests  1 failed | 11 passed (12)", { commands: [["npm run typecheck", 0], ["npm test -- refunds 2>&1", 1], ["tail -20", 0]] }),
    ...ran("chk-b3", "cd packages/api && npx tsc --noEmit", "ok"),
    done("Refunds follow the same policy now. All tests pass."),
    user("Rename the policy as well."),
    ...ran("chk-c1", "npm test -- payments", "Tests  34 passed (34)"),
    ...edited("chk-c2", "src/payments/policy.ts"),
    ...ran("chk-c3", "npm run typecheck", "0 errors"),
    done("The policy is called `chargeOnce` everywhere."),
    user("And raise the pool size."),
    ...edited("chk-d1", "src/payments/pool.ts"),
    done("The pool now holds 64 connections."),
  ], 61);
}

/** Director explains a chat, drafts for it, is corrected, and learns from that. */
function seedDirector(sessionsRoot) {
  const target = `${sessionsRoot}/-Capture-image/2026-09-01T00-00-00-000Z_payments.jsonl`;
  const tool = (id, name, args, output) => [
    assistant([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse" }),
    { type: "message", timestamp: at(0), message: { role: "toolResult", toolCallId: id, toolName: name, isError: false, content: [{ type: "text", text: output }] } },
  ];
  const draft = (id, message, rules) => tool(`dir-${id}`, "pulse_draft_message", { sessionPath: target, chatTitle: "Fix double retries", message, rules },
    `Shown to the user as draft ${id} for "Fix double retries". Not sent.\npath: ${target}`);
  clock = CLOCK - 9 * 60_000;
  const file = write(sessionsRoot, ".pulse-director", "Director", `${SANDBOX}/empty`, [
    user("What should I say next in the retries chat?", 0),
    ...tool("dir-read", "pulse_read_chat", { sessionPath: target }, "Chat: Fix double retries"),
    ...draft("d1", "Please proceed with the implementation. Before doing so, run the full test suite, summarise the results in a table and wait for my confirmation."),
    assistant([{ type: "text", text: "It has found the cause and is waiting for a go-ahead." }], { stopReason: "stop" }),
    user("Way too much. It knows how to test, just tell it to go"),
    ...draft("d2", "Go ahead and fix it, then ship it to test. I want no customer to ever be charged twice again.", ["r1"]),
    ...tool("dir-suggest", "pulse_remember", { action: "suggest", text: "When an agent only needs a go-ahead, give the go-ahead and nothing else." }, "r2 suggested (version 7)\nWaiting for their answer."),
    assistant([{ type: "text", text: "Shorter now. The last sentence is the goal you gave this chat at the start; it is what lets the agent decide the rest itself." }], { stopReason: "stop" }),
  ], 1);
  if (file !== directorFile(sessionsRoot)) throw new Error(`Director's fixture is at ${file}`);
  const jobs = write(sessionsRoot, ".pulse-director", "Director jobs", `${SANDBOX}/empty`, [
    user("Check my running chats every 30 minutes and tell me if any need steering", 0),
    ...tool("dir-job", "pulse_job", { action: "create", title: "Check running chats", every: 30, watch: "chats" }, "j1 active\nCheck running chats\nEvery 30 min"),
    assistant([{ type: "text", text: "You’ll only hear from it when one needs you." }], { stopReason: "stop" }),
    { type: "custom_message", timestamp: at(0), customType: "pulse-job-report", display: true,
      content: "Your job \"Check running chats\" (j1) found something.",
      details: { job: "j1", title: "Check running chats", at: CLOCK, report: { chats: [{
        path: target, title: "Fix double retries", why: "It found the cause an hour ago and is waiting for your go-ahead.",
        message: "Go ahead and fix it, then ship it to test. I want no customer to ever be charged twice again.", draft: "d2", rules: ["r1"],
      }] } } },
  ], 1);
  if (jobs !== directorJobsFile(sessionsRoot)) throw new Error(`Director's fixture with jobs is at ${jobs}`);
}

/** The chats that Director's look is photographed with (recipes.mjs `lookRoom`). */
export const LOOK = { retries: "/here/0.jsonl", billing: "/here/4.jsonl", printer: "pulse://desk/C:/there/1.jsonl" };

/** Three conversations: a job's report, drafts that wait, and drafts that went or were replaced. */
function seedDirectorLook(sessionsRoot) {
  const tool = (id, name, args, output) => [
    assistant([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse" }),
    { type: "message", timestamp: at(0), message: { role: "toolResult", toolCallId: id, toolName: name, isError: false, content: [{ type: "text", text: output }] } },
  ];
  const draft = (id, path, title, message) => tool(`look-${id}`, "pulse_draft_message", { sessionPath: path, chatTitle: title, message },
    `Shown to the user as draft ${id} for "${title}". Not sent.\npath: ${path}`);
  const said = (text) => assistant([{ type: "text", text }], { stopReason: "stop" });
  const place = (title, expected, entries) => {
    const file = write(sessionsRoot, ".pulse-director", title, `${SANDBOX}/empty`, entries, 1);
    if (file !== expected(sessionsRoot)) throw new Error(`${title} is at ${file}`);
  };
  // A newly created chat isn't listed yet. The same turn retries by path.
  const path = "/work/checkout/019ff500-0000-7000-0000-0000abcde123.jsonl";
  const title = "Fix double retries";
  const message = "Go ahead and fix it, then ship it to test. No customer should ever be charged twice.";
  clock = CLOCK - 8 * 60_000;
  place("Director recovered draft", directorRetryFile, [
    user("Start a chat for the checkout fix and draft the first message.", 0),
    ...tool("started", "pulse_start_chat", { cwd: "/work/checkout" }, `Started a new chat in checkout, id abcde123.\nIt is empty, and begins on their default model. Show them its first message with pulse_draft_message.\npath: ${path}`),
    assistant([{ type: "thinking", thinking: "Keep the brief focused on preventing a second charge." },
      { type: "toolCall", id: "short", name: "pulse_draft_message", arguments: { sessionPath: "abcde123", chatTitle: title, message } }], { stopReason: "toolUse" }),
    result("short", 'There is no chat "abcde123". pulse_search_chats finds one by what was said in it.', true),
    ...draft("d22", path, title, message),
    said("The checkout chat is ready. I kept the brief to one outcome."),
  ]);
  clock = CLOCK - 40 * 60_000;
  place("Director look open", directorOpenFile, [
    user("Keep an eye on my chats", 0),
    said("I’ll look every 30 minutes."),
    { type: "custom_message", timestamp: at(30), customType: "pulse-job-report", display: true,
      content: "Your job \"Check my chats\" (j1) found something.",
      details: { job: "j1", title: "Check my chats", at: CLOCK, report: { chats: [{
        path: LOOK.billing, title: "Move billing to the new API", why: "Two callers still use the old one.",
        message: "Move the last two callers as well, then remove the old client.", draft: "d31", rules: [],
      }] } } },
  ]);
  clock = CLOCK - 12 * 60_000;
  place("Director look waiting", directorWaitingFile, [
    user("What do I tell the retries chat?", 0),
    ...draft("d11", LOOK.retries, "Fix double retries", "Go ahead and fix it, then ship it to test. No customer should ever be charged twice."),
    said("It’s waiting for your go-ahead."),
    user("And the printer one?", 3),
    ...draft("d12", LOOK.printer, "Port the printer driver", "Use the new spooler and drop the old one."),
    said("It can’t choose between the two."),
  ]);
  clock = CLOCK - 9 * 60_000;
  place("Director look, went off", directorSettledFile, [
    user("What do I tell the retries chat?", 0),
    ...draft("d21", LOOK.retries, "Fix double retries", "Please proceed with the implementation. Before doing so, run the full test suite, summarise the results in a table and wait for my confirmation."),
    said("It’s waiting for your go-ahead."),
    user("Way too much. It knows how to test, just tell it to go", 1),
    ...draft("d22", LOOK.retries, "Fix double retries", "Go ahead and fix it, then ship it to test. No customer should ever be charged twice."),
    said("Shorter now."),
    user("Good. Anything else?", 2),
    said("No, that was the last one."),
  ]);
}

async function listing(base, token) {
  const r = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`GET /api/sessions → ${r.status}`);
  return (await r.json()).sessions ?? [];
}

/** Seed the corpus into the ISOLATED sessions root; resolve once the daemon lists all of it. */
export async function seedFixtures({ base, token, sessionsRoot }) {
  execFileSync(process.execPath, [resolve(ROOT, "e2e/lib/ux-fixture.mjs"), sessionsRoot], { stdio: "ignore" });
  seedExtras(sessionsRoot);
  seedDirector(sessionsRoot);
  seedDirectorLook(sessionsRoot);
  const expected = ["Fix double retries", "Capture: empty conversation", "Capture: part variants", "Capture: very long reply", "Capture: image reply", "Capture: pictures of the work", "Capture: workspace image embed", "Capture: recorded changes", "Capture: source example", "Capture: files made", "Capture: checks", "scratch"];
  for (let i = 0; i < 100; i++) {
    const rows = await listing(base, token);
    if (expected.every((t) => rows.some((r) => (r.title ?? "").includes(t)))) return rows;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("daemon never listed the seeded fixtures");
}
