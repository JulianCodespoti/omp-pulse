// The catalogue of UI states. One entry per distinct thing the owner can see.
//
// A recipe is { id, group, title, note?, embeddedOnly?, setup?, mask?, run }:
//   embeddedOnly: the state needs a real release id, so `--vite` (a "dev"
//     build) skips it rather than failing it.
//   mask: selectors hidden just before the shot because their pixels are
//     random by nature (a live microphone level). Use sparingly: a masked
//     region is invisible to the baseline diff.
//   setup (object, or fn(env) → object), applied before the app boots:
//     hash      appended to the app URL (`env.chatHash(title)` deep-links a chat)
//     unpaired  boot without a token (pairing screen)
//     storage   extra localStorage entries
//     stubs     [{ method?, path ('/api/x', '/api/x*', any same-origin path), query?, rpc?, skip?,
//                  status?, body?, delay?, hang?, fail? (reject like an unreachable host),
//                  real? (ask the daemon: only for a POST that changes nothing) }] — first match wins
//     ws        { chat?, sessions? }: 'real' (default) | 'hang' | 'fail'
//     native    { status, permission }: stub the Android bridge
//     notificationPermission  override Notification.permission
//     hold      [RegExp] requests left unanswered (lazy chunks)
//     refuse    [RegExp] requests that fail as with no network (lazy chunks)
//     enforceCsp  keep the browser's Content-Security-Policy enforcement ON for this page. Every other
//               recipe runs with it bypassed; set it where the state is the sandbox frame's own CSP
//               (the plugin sandbox probes: fetch / importScripts / eval read "blocked" only under it).
//   run(ui): drive to the state; the engine settles and shoots when it returns.
//
// Adding a state: append a recipe. Keep it independent (it gets a fresh page
// with every origin store wiped) and end on a condition — a selector or
// text — never a sleep.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";

import { CAPTURE_SVG, CLOCK, directorFile, directorJobsFile, directorOpenFile, directorRetryFile, directorSettledFile, directorWaitingFile, gradientPng, LOOK } from "./fixtures.mjs";

const MAIN = "Fix double retries";
const PARTS = "Capture: part variants";
const MADE = "Capture: files made";
const CHECKS = "Capture: checks";
/** Stub and frame timestamps: the page clock is pinned to CLOCK (fixtures.mjs). */
const now = CLOCK;
const PROTOCOL = JSON.parse(readFileSync(new URL("../../../protocol-version.json", import.meta.url), "utf8"));

// Protocol frames for synthetic live turns (web/src/domain/protocol.ts).
const ev = (event) => ({ type: "event", event });

// Narrator briefs: real plain-english payloads, one widget line each.
const NARRATION = JSON.parse(readFileSync(new URL("./narration-fixture.json", import.meta.url), "utf8"));
async function selectReply(ui) {
  await ui.chat();
  await ui.text("A timeout cancels the request");
  await ui.page.evaluate(() => {
    const box = document.querySelector(".is-assistant [data-testid='reply-text']");
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    const quote = "A timeout cancels the request instead of retrying it.";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.data.indexOf(quote);
      if (start === -1) continue;
      window.getSelection().setBaseAndExtent(node, start, node, start + quote.length);
      return;
    }
    throw new Error("Missing quote in reply");
  });
  await ui.el("[data-testid='quote-selection']");
}

/** Point at a spot on the picture that is open for comments, and write about it. */
async function commentOnSpot(ui, x, y, words) {
  await ui.el("[data-testid='image-viewer-stage'][data-commenting]");
  await ui.page.waitForFunction(() => document.querySelector("[data-testid='image-viewer-stage'] img")?.naturalWidth > 0);
  await ui.quiet();
  const box = await ui.page.$eval("[data-testid='image-viewer-stage'] img", (img) => { const { x, y, width, height } = img.getBoundingClientRect(); return { x, y, width, height }; });
  await ui.page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  await ui.el("[data-testid='comment-note']");
  await ui.page.keyboard.type(words);
}
/** The chat's beginning: every page of earlier messages loads as its top comes into view. */
async function toTop(ui, text) {
  for (let page = 0; page < 12; page++) {
    await ui.scroll(".chat-scroll", 0);
    if (await ui.page.evaluate((words) => document.querySelector(".chat-scroll")?.textContent.includes(words), text)) break;
    await ui.settle();
  }
  await ui.revealText(text);
}
async function openMadePicture(ui) {
  await ui.chat();
  await ui.click("[data-testid='made-file'][aria-label='Open screen.png']");
  await ui.click("[data-testid='comment-start']");
}

async function reviewEdits(ui) {
  await ui.chat();
  await ui.click("[data-testid='edit-summary-review']");
  await ui.el("[data-testid='change-nav']");
}

async function extensionUpdates(ui, { warning = true } = {}) {
  await ui.chat(); await ui.socket("chat");
  await ui.frames("chat", [
    ...(warning ? [ev({ type: "extension_ui_request", id: "cap-hook-warn", method: "notify", message: "Hook pre-commit: 1 formatting fix applied", notifyType: "warning" })] : []),
    ev({ type: "extension_ui_request", id: "cap-hook-status", method: "setStatus", statusKey: "hook-lint", statusText: "Lint hook: clean" }),
    ev({ type: "extension_ui_request", id: "cap-freehand-status", method: "setStatus", statusKey: "freehand", statusText: "Freehand" }),
    ev({ type: "extension_ui_request", id: "cap-hook-widget", method: "setWidget", widgetKey: "Hook summary", widgetLines: ["1 file formatted"], widgetPlacement: "belowEditor" }),
  ]);
  if (warning) await ui.el("[data-testid='extension-notice']");
}

async function runningWorkers(ui) {
  await ui.chat(); await ui.socket("chat");
  const agents = ["Check the retry budget", "Audit webhook callers", "Verify the backoff calculation"].map((displayName, i) => ({
    id: `scout-${i + 1}`, kind: "sub", displayName, createdAt: now - i * 1000, status: "running", hasSessionFile: true,
  }));
  await ui.frames("chat", [{
    ...ev({ type: "live_agents", agents }),
    sessionState: {
      daemonInstanceId: "camera-agents", revision: 100, bindingEpoch: 2, owner: { kind: "bridge" }, turn: "idle",
      confidence: "confirmed", connection: "connected", observedAt: now, activity: null,
      capabilities: { read: true, send: true }, activeAgents: agents.length,
    },
  }]);
  await ui.el("[data-testid='composer-agent-target']");
}

async function narrate(ui, payload) {
  await ui.chat(); await ui.socket("chat");
  await ui.frames("chat", [ev({ type: "extension_ui_request", id: "cap-narration", method: "setWidget", widgetKey: "plain-english", widgetLines: [payload], widgetPlacement: "aboveEditor" })]);
  await ui.el("[data-testid='narration-card']");
}
async function openBrief(ui) {
  await ui.click("[data-testid='narration-card']");
  await ui.el("[data-testid='narration-sheet']");
}
const PAGE_LINKS_REPLY = "The report is at src/payments/retry-report.html and the dashboard runs at http://localhost:5173/retries.";
const RETRY_REPORT_HTML = '<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>body{margin:0;padding:24px;background:#f8f9fa;color:#212529;font:16px sans-serif}h1{margin:0 0 12px;font-size:22px}.ok{color:#2b8a3e}.bar{height:12px;width:60%;background:#3b5bdb;border-radius:6px}</style></head><body><h1>Retry report</h1><p class="ok">429 and 5xx retry; 4xx does not.</p><div class="bar"></div></body></html>';
const WORKSPACE_REPORT = `<!doctype html>
<meta name="viewport" content="width=device-width">
<style>
  body { font:16px sans-serif; margin:24px; color:#202530 }
  h1 { font-size:22px }
  .ok { color:#237541 }
  progress { accent-color:#4056da }
</style>
<h1>Retry report</h1>
<p class="ok">Retry 429 and 5xx.</p>
<p>Skip other 4xx responses.</p>
<progress value="3" max="5"></progress>
`;
const DEV_SERVERS = {
  method: "GET", path: "/api/preview/servers",
  body: { ok: true, servers: [
    { port: 5173, title: "Checkout", program: "node", page: true, mine: true },
    { port: 6006, title: "Storybook", program: "node", page: true, mine: true },
    { port: 8000, title: null, program: null, page: false, mine: false },
  ] },
};
const NEEDS_OPERATOR = {
  ok: false, code: "needs_operator",
  error: "Tailscale only lets an administrator give previews an address. Run this once on your computer, then open the preview again.",
  command: "sudo tailscale set --operator=$USER",
};
/** A chat whose folder has the report that its agent names. The daemon itself opens the page, which has Pulse's script in it then. */
function reportChat(env) {
  const page = `${env.row(MADE).cwd}/src/payments/retry-report.html`;
  mkdirSync(dirname(page), { recursive: true });
  writeFileSync(page, RETRY_REPORT_HTML);
  return { hash: env.chatHash(MADE), stubs: [MADE_STUB, { method: "POST", path: "/api/preview/file", real: true }] };
}
async function openReport(ui) {
  await ui.chat(); await ui.socket("chat");
  await ui.frames("chat", streamingFrames([{ type: "text", text: PAGE_LINKS_REPLY }]));
  // The rich layer draws page links; a chip tapped on the plain paint before it is replaced.
  await ui.el("[data-testid='page-link']");
  await ui.clickText("src/payments/retry-report.html", { exact: true });
  await ui.el("[data-testid='live-page'][data-painted]");
  await previewFrameShows(ui, "h1");
}
/** Puts a finger on what `selector` is in the page. */
async function tapOnPage(ui, selector) {
  const iframe = await ui.el("[data-testid='preview-iframe']");
  const { x, y } = await (await (await iframe.contentFrame()).$(selector)).boundingBox();
  await ui.page.touchscreen.tap(x + 12, y + 6);
}
/** Wait until the sandboxed preview frame (another origin) has drawn `selector`. */
async function previewFrameShows(ui, selector) {
  for (let tries = 0; tries < 200; tries++) {
    const frames = ui.page.frames().filter((f) => f !== ui.page.mainFrame());
    for (const frame of frames) if (await frame.$(selector).catch(() => null)) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`preview frame never showed ${selector}`);
}
// A receipt left on the phone after a restart, without an optimistic echo.
// Write only the camera's isolated outbox, then notify the real queue reader.
async function retainedSend(ui, refused) {
  await ui.chat();
  await ui.settle();
  const height = () => ui.page.$eval(".composer-dock", el => el.getBoundingClientRect().height);
  const before = await height();
  const namespace = `cred-${createHash("sha256").update(ui.env.token).digest("hex")}`;
  await ui.page.evaluate(async ({ namespace, refused, now }) => {
    const commandId = "camera-send", sessionPath = decodeURIComponent(location.hash.slice(3));
    const state = refused ? "completed" : "failed";
    const text = refused ? "Review the release plan and tell me which tasks need approval." : "Run the checks again with the new timeout.";
    const error = refused ? undefined : "The agent could not start.";
    const receipt = { commandId, state, sessionPath, createdAt: now, updatedAt: now, code: refused ? "agent_refused" : "agent_rejected", error };
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("omp-pulse-outbox");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("commands-v3", "readwrite");
        tx.objectStore("commands-v3").put({ ...receipt, namespace, storageKey: `${namespace}:${commandId}`, id: commandId,
          text, images: [], imageCount: 0, imageBytes: 0, droppedImages: false, receipt });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
    window.dispatchEvent(new StorageEvent("storage", { key: `omp-pulse-queue-v3:${namespace}` }));
  }, { namespace, refused, now: CLOCK });
  await ui.el('.chat-scroll [data-command-id="camera-send"]');
  await ui.settle();
  if (Math.abs(await height() - before) > 1) throw Error("A delivery notice resized the composer");
}

/** A short turn that ran and ended: only then does the chat ask how full its context is. */
async function finishedTurn(ui) {
  const message = { role: "assistant", responseId: "cap-done", stopReason: "stop", content: [{ type: "text", text: "Done." }] };
  await ui.socket("chat");
  await ui.frames("chat", [ev({ type: "agent_start" }), ev({ type: "message_start", message }), ev({ type: "message_end", message }), ev({ type: "agent_end" })]);
}
const streamingFrames = (content) => [
  ev({ type: "agent_start" }),
  ev({ type: "message_start", message: { role: "assistant", responseId: "cap-r1", content } }),
];
const ASK = (extra) => ev({ type: "extension_ui_request", id: "capture-dialog-7", title: "Which retry budget should the webhook client use?", ...extra });
// Older RPC hosts walk the form field by field; current hosts send the whole
// form, which the daemon projects into an ask with plain-text questions.
const RETRY_FORM = '<form><p>Retry policy for the webhook client.</p><fieldset><legend>Which failures should retry?</legend><label><input type="checkbox" name="retry" value="5xx" checked> Server errors (5xx)</label><label><input type="checkbox" name="retry" value="timeout"> Timeouts</label></fieldset><label>Notes<textarea name="notes"></textarea></label></form>';
const ASK_FORM_FRAMES = (dialog) => [
  ...streamingFrames([
    { type: "text", text: "Two choices before I change the retry policy." },
    { type: "toolCall", id: "cap-ask", name: "ask", arguments: { html: RETRY_FORM } },
  ]),
  ev({ type: "tool_execution_start", toolCallId: "cap-ask", toolName: "ask", args: { html: RETRY_FORM } }),
  ev({ type: "extension_ui_request", id: "cap-ask-field", ...dialog }),
];

/** Questions as the daemon reads them out of an agent's form (src/sessions/jsonl/ask_form.rs). */
const words = (text, style = {}) => ({ text, ...style });
const says = (...spans) => ({ type: "text", spans });
const cell = (text, head) => ({ blocks: [says(words(text))], ...(head ? { head } : {}) });
const choices = (...labels) => labels.map((label) => ({ label }));
const ASKS = {
  debugging: {
    questions: [
      {
        id: "q0", question: "Is it on?", multi: false, options: choices("It's on now", "I can't right now"), recommended: 0, form: { required: false, allowCustom: true, initialOptions: [0] },
        before: [
          says(words("Your phone is on the network and this computer is already paired with it, but "), words("Wireless debugging is switched off", { bold: true }), words(", so I can't reach the ChatGPT app.")),
          says(words("On the phone: "), words("Settings → Developer options → Wireless debugging → On", { bold: true }), words(". No code is needed. Keep the phone on this Wi-Fi.")),
        ]
      },
      {
        id: "q1", question: "To see how it looks while it's working, may I send a few harmless test questions?", multi: false, recommended: 0, form: { required: false, allowCustom: true, initialOptions: [0] },
        options: choices("Yes, in a Temporary chat, so nothing is kept in your history", "No, only look at screens and the code")
      },
    ]
  },
  store: {
    questions: [
      {
        id: "q0", question: "Which store should the queue use?", multi: false, recommended: 0, form: { required: false, allowCustom: true, initialOptions: [0] },
        before: [
          says(words("Retries are lost when the server restarts", { bold: true }), words(", because the queue lives in memory. I measured two stores with "), words("npm run bench", { code: true }), words(":")),
          { type: "table", rows: [[cell("Store", true), cell("Write", true), cell("Setup", true)], [cell("SQLite"), cell("0.4 ms"), cell("None")], [cell("Redis"), cell("0.1 ms"), cell("A server to run")]] },
          { type: "code", lang: "diff", text: "-const queue = new Map();\n+const queue = openQueue(config.store);" },
          { type: "mermaid", source: "flowchart LR\n  A[Webhook] --> B[Queue]\n  B --> C{Sent?}\n  C -->|no| B\n  C -->|yes| D[Done]" },
        ],
        blocks: [says(words("Both pass the tests. See "), words("the notes on durability", { href: "https://www.sqlite.org/atomiccommit.html" }), words("."))],
        options: [
          { label: "SQLite: one file beside the app", blocks: [says(words("Nothing to install. Enough for about 2,000 webhooks a second."))] },
          { label: "Redis: a server of its own", blocks: [says(words("Faster, and it needs a password and backups."))] },
          { label: "Postgres", disabled: true },
        ],
      },
      { id: "q1", question: "How many days should failed ones be kept?", multi: false, options: [], form: { required: false, allowCustom: true, kind: "number", min: "1", max: "90", initialText: "14" } },
    ],
    after: [says(words("Whatever you pick, I'll move the 312 waiting retries over first."))],
  },
  findings: {
    questions: [
      ["N+1 queries in /orders", "Every order loads its customer again: 41 queries for one page.", { type: "svg", label: "Queries per page", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 90"><rect width="320" height="90" fill="#fff"/><g font-family="sans-serif" font-size="13" fill="#222"><text x="8" y="30">/orders</text><text x="8" y="66">/users</text></g><rect x="80" y="16" width="205" height="18" rx="4" fill="#7c5cff"/><rect x="80" y="52" width="25" height="18" rx="4" fill="#b9b3d9"/></svg>' }],
      ["The badge count lags after logging out", "It shows the last person's count for up to a minute."],
      ["Unused export in util/paths.ts", null],
    ].map(([question, detail, picture], index) => ({
      id: `q${index}`, question, multi: false, options: choices("Fix", "Ignore"), form: { required: false, allowCustom: false, card: true },
      ...(index === 0 ? { before: [says(words("Which findings should I fix?"))] } : {}),
      ...(detail ? { blocks: [...(picture ? [picture] : []), says(words(detail))] } : {}),
    }))
  },
};
async function askOnPhone(ui, ask) {
  await ui.chat(); await ui.socket("chat");
  await ui.frames("chat", ASK_FORM_FRAMES({ method: "ask", ...ask }));
  await ui.el("[data-testid='extension-dialog'] [data-testid='ask-form']");
}

const RICH_BLOCKS = `Search is about four times faster, but one test still fails.

:::stats
- 240 → 61 ms · response
- 14 → 2 · errors
- 512 → 190 MB · memory
:::

:::steps
- ✓ Unit tests passed
- ✓ Lint passed
- ✗ Sign-in test timed out after \`30 s\`
- ○ Load test not run
:::

:::warning Before shipping
Re-run the **sign-in** test. It may be a real failure:

1. Check \`src/auth/session.ts\`
2. Look for a slow redirect
:::

:::cards
:::card 1. Keep the cache
Simple, and fast enough for now.
:::
:::card 2. Move it to SQLite
Survives a restart, but needs a migration.
:::
:::

:::tab Bash
\`\`\`sh
npm test -- auth
\`\`\`
:::
:::tab PowerShell
\`npm test\`
:::

:::details Full timings
All runs were on the same machine.
:::`;
const RICH_CHARTS = `| Step | Time |
| --- | ---: |
| Index read | 31 ms |
| Ranking with the new scorer | 18 ms |
| Snippets | 12 ms |
| Total | 61 ms |

| Metric | Before | After |
| --- | ---: | ---: |
| Latency | 240 ms | 61 ms |
| Memory | 512 MB | 190 MB |

| Model | Cost | Latency | Notes |
| --- | ---: | ---: | --- |
| Opus | $1.20 | 3.2 s | best answers |
| Muse | $0.40 | 900 ms | fastest |
| Astra | $0.90 | 2.1 s | steady |`;
const DEVICE_ADMIN = { device: { id: "owner", name: "Desktop owner", role: "admin", lastSeenAt: now - 60_000 } };
const DEVICES = {
  devices: [
    DEVICE_ADMIN.device,
    { id: "phone-1", name: "Pixel 9", role: "control", lastSeenAt: now - 5 * 60_000 },
    { id: "phone-2", name: "Work iPad", role: "read", lastSeenAt: now - 3 * 86_400_000 },
    { id: "phone-3", name: "Old phone", role: "control", lastSeenAt: now - 40 * 86_400_000, revokedAt: now - 30 * 86_400_000 },
  ],
};
const DIRS = (n) => ({
  ok: true,
  path: "/tmp/omp-ux-cwd",
  parent: "/tmp",
  dirs: ["payments", "scratch", "observability", "flaky", "reports", "physics", "omp", "infra", "docs", "notes"].slice(0, n).map((name) => ({ name, path: `/tmp/omp-ux-cwd/${name}` })),
});
/** Pick a command from the slash palette. Enter is not used: it runs whatever row is highlighted, which ran /compact for "/usage". */
async function runSlash(ui, name) {
  await focusComposer(ui);
  await ui.page.keyboard.type(`/${name.slice(0, 3)}`);
  await ui.clickText(`/${name}`, { within: "[data-testid='slash-palette']" });
}

/** ⋯ in the chat header opens the session actions sheet; `row` is a row's testid (`session-settings`, `session-rename`, …). */
async function openSessionMenu(ui, row) {
  await ui.click("[data-testid='session-actions']");
  await ui.click(`[data-testid='session-actions-sheet'] [data-testid='${row}']`);
}
/** The chat's Activity, from Chat settings: ⋮ offers it only while something in it is unread. */
async function openActivity(ui) {
  await openSessionMenu(ui, "session-settings");
  await ui.click("[data-testid='session-settings-sheet'] [data-testid='session-activity']");
}
/** One of the workspace drawer's pages (SessionPager), opened from its tab. */
async function openWorkspaceTab(ui, tab) {
  // Programmatic: selecting the tab opens the closed drawer; no pointer path is needed.
  await ui.page.evaluate((t) => document.querySelector(`[data-testid='workspace-tabs'] [data-value='${t}']`)?.click(), tab);
  await ui.el(`[data-testid='workspace-tabs'] [data-value='${tab}'][aria-selected='true']`);
}
/** Settings hangs off the drawer: the ☰ on the home screen (new chat, or the most recent chat it opens to), then the drawer's Settings row. */
async function openDrawer(ui) {
  await ui.click("[data-testid='new-session-menu'], [data-testid='session-back']");
  await ui.el("[data-testid='switcher-settings']");
}
/** Pins the nth chat of the list, as a person does: pairing forgets the pins that storage held. */
async function pinRow(ui, nth) {
  await ui.longPress(`[data-testid='switcher-sessions'] section[aria-label='Recent'] [data-slot='chat-entry']:nth-of-type(${nth}) [data-testid='session-row']`);
  await ui.click("[data-testid='drawer-action-pin']");
  await ui.settle();
}
/** This computer's notification inbox: two replies and a question in the open chat, one in another, one already read. */
const INBOX_STUB = (env) => ({
  method: "GET", path: "/api/notifications",
  body: {
    daemonId: "daemon-capture", cursor: "c9",
    notifications: [
      { daemonId: "daemon-capture", notificationId: "daemon-capture-1", kind: "agent_end", title: "Fix double retries", body: "Retries are capped at five and the webhook test passes.", sessionPath: env.path(MAIN), tag: "t1", read: true, dismissed: false },
      { daemonId: "daemon-capture", notificationId: "daemon-capture-2", kind: "agent_end", title: "Capture: part variants", body: "Done. Every part type renders.", sessionPath: env.path(PARTS), tag: "t2", read: false, dismissed: false },
      { daemonId: "daemon-capture", notificationId: "daemon-capture-3", kind: "needs_input", title: "Capture: part variants", body: "Mirror the pool fix into the webhook client?", sessionPath: env.path(PARTS), tag: "t3", reqId: 3, read: false, dismissed: false },
      { daemonId: "daemon-capture", notificationId: "daemon-capture-4", kind: "agent_end", title: "Fix double retries", body: "Added a regression test for the double retry.", sessionPath: env.path(MAIN), tag: "t4", read: false, dismissed: false },
    ],
  },
});
async function openSettings(ui) {
  await openDrawer(ui);
  await ui.click("[data-testid='switcher-settings']");
  await ui.el("[data-testid='settings-screen']");
}
async function openComputer(ui) {
  await openSettings(ui);
  await ui.click("[data-testid='settings-computer']");
  await ui.el("[data-settings-page='computer']");
}
/** A Settings root row that has no testid, by its title; waits for the pushed page. */
async function openSettingsRow(ui, title, page) {
  await openSettings(ui);
  await ui.clickText(title, { within: "[data-settings-page='root']", exact: true });
  await ui.el(`[data-settings-page='${page}']`);
}
/** Android run-mode state (platform/local-mode.ts LocalState): a phone that can run omp itself. */
const PHONE = (extra) => ({ mode: "phone", phase: "ready", supported: true, installed: true, laptopUrl: null, downloadBytes: 0, progress: -1, message: "", error: null, ompVersion: "capture", phoneTools: true, ...extra });
const PROVIDERS = [
  { id: "anthropic", label: "Anthropic (Claude Pro/Max)", signedIn: true },
  { id: "openai-codex", label: "ChatGPT Plus/Pro (Codex Subscription)", signedIn: false },
  { id: "github-copilot", label: "GitHub Copilot", signedIn: false },
  { id: "openrouter", label: "OpenRouter", signedIn: false },
  { id: "google-gemini-cli", label: "Google Cloud Code Assist (Gemini CLI)", signedIn: false },
  { id: "deepseek", label: "DeepSeek", signedIn: false },
];
/** The shim's OmpLocal answers `[]`/`{}` to everything; give the call a recipe cares about a real answer (JSON-encoded, like the native side). */
const patchBridge = (ui, answers) =>
  ui.page.evaluate((a) => {
    for (const [k, v] of Object.entries(a)) {
      const json = JSON.stringify(v);
      if (k === "providers") {
        window.OmpLocal.providersStart = () => { };
        window.OmpLocal.providersPoll = () => JSON.stringify({ running: false, raw: json });
      } else {
        window.OmpLocal[k] = () => json;
      }
    }
    window.OmpLocal.setPhoneTools = () => { };
  }, answers);
/** Three signed-in providers, one limit near its cap and one saved reset. */
const planLimit = (label, percent, hours, extra) => ({ label, percent, endsAt: now + hours * 3_600_000 + 30_000, expires: false, notes: [], ...extra });
const PLANS = [
  { provider: "anthropic", account: "me@example.com", notes: [], savedResets: { count: 1, expiresAt: new Date(now + 50 * 3_600_000).toISOString() },
    limits: [planLimit("Claude 5 Hour", 62, 2), planLimit("Claude 7 Day", 41, 76), planLimit("Claude 7 Day (Opus)", 93, 76)] },
  { provider: "openai-codex", account: "me@example.com", notes: [], limits: [planLimit("Codex 5 Hour", 12, 4), planLimit("Codex Weekly", 27, 120)] },
  { provider: "github-copilot", notes: [], limits: [planLimit("Premium Requests", 21, 432, { window: "Monthly", amount: { used: 314, limit: 1500, unit: "requests" } })] },
];
// The daemon's answer for the "files made" fixture: every POST is stubbed, this read included.
const MADE_STUB = {
  method: "POST", path: "/api/file-info",
  body: { ok: true, files: [["out/summary.md", 312], ["out/retries.csv", 78], ["out/chart.svg", 640], ["out/screen.png", 1_840]].map(([path, size]) => ({ path, size, mtime: now - 3_600_000 })) },
};
// A file that no command and no reply names: found by its time.
const SCRIPT_MADE_STUB = { method: "POST", path: "/api/changed-files", body: { ok: true, files: [{ path: "out/by-region.xlsx", size: 5_120, mtime: now - 3_700_000, named: false }] } };
/** The line that says `line`, in the middle of the screen, under the reply that begins with `reply`. Opened when it has `rows`. */
const showChecks = async (ui, reply, line, rows = 0) => {
  if (!await ui.page.$("[data-testid='turn-checks']")) await ui.chat();
  await ui.revealText(reply);
  const at = (text) => [...document.querySelectorAll("[data-testid='turn-checks']")].find((one) => one.textContent.startsWith(text));
  await ui.page.waitForFunction(`(${at})(${JSON.stringify(line)})`);
  await ui.page.evaluate(`(${at})(${JSON.stringify(line)}).scrollIntoView({ block: "center" })`);
  if (!rows) return;
  await ui.page.evaluate(`(${at})(${JSON.stringify(line)}).querySelector("button").click()`);
  await ui.page.waitForFunction((count) => document.querySelectorAll("[data-testid='turn-check']").length === count, {}, rows);
};
const USAGE_STUB = { method: "GET", path: "/api/omp/usage", body: { ok: true, plans: PLANS } };
/** get_state with every field the Chat settings sheet can show (the default stub omits auto-retry and slow mode). */
const FULL_STATE = { ok: true, data: { model: { provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1" }, thinkingLevel: "medium", isStreaming: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", interruptMode: "immediate", autoCompactionEnabled: true, autoRetryEnabled: true, fastModeEnabled: false, slowModeSupported: true, slowModeEnabled: false, contextUsage: { percent: 34, tokens: 68_000, contextWindow: 200_000 }, messageCount: 84, queuedMessageCount: 0 } };
const stateStub = (extra) => ({ method: "POST", path: "/api/rpc", rpc: "get_state", ...extra });
const CONTROLS = { ok: true, data: { cost: { spent: 0.42, warnCost: 2, maxCost: 5 }, advisor: { enabled: false, status: "Advisor is disabled." }, prewalk: null, cacheWarming: "idle" } };
const controlsStub = (extra) => ({ method: "POST", path: "/api/rpc", rpc: "get_session_controls", ...extra });
const usdSetting = (key, label, value) => ({ key, value, source: value === null ? "default" : "global", schema: { type: "number", label, description: "", projectScope: false } });
const OMP_CONFIG_STUB = { method: "GET", path: "/api/omp/config", body: { ok: true, settings: [usdSetting("session.warnCost", "Warn at", null), usdSetting("session.maxCost", "Stop at", 10)] } };
const OMP_SETTINGS_FIXTURE = [
  { key: "defaultThinkingLevel", value: "medium", source: "global", schema: { type: "enum", enum: ["minimal", "low", "medium", "high", "xhigh", "max", "auto"], label: "Default thinking level", description: "Reasoning effort for models that support it.", projectScope: false } },
  { key: "enabledModels", value: ["anthropic/*", "openai-codex/*"], source: "global", schema: { type: "string[]", label: "Enabled models", description: "Model selector patterns available to pick; an empty list leaves them unrestricted.", projectScope: false } },
  { key: "retry.maxRetries", value: 3, source: "default", schema: { type: "number", min: 0, unit: "attempts", label: "Maximum retries", description: "How many times to retry a failed model request.", projectScope: false } },
  { key: "providers.cacheWarming", value: "idle", source: "global", schema: { type: "enum", enum: ["off", "streaming", "idle"], label: "Keep replies fast", description: "When to refresh the provider's prompt cache before it expires.", projectScope: false } },
  { key: "tier.openai", value: "priority", source: "global", schema: { type: "enum", enum: ["none", "auto", "default", "flex", "scale", "priority", "ultrafast"], label: "OpenAI service tier", description: "Processing tier for eligible OpenAI-family requests.", projectScope: false } },
  { key: "compaction.enabled", value: true, source: "default", schema: { type: "boolean", label: "Automatic compaction", description: "Compact context when it reaches the configured threshold.", projectScope: false } },
  { key: "advisor.enabled", value: true, source: "global", schema: { type: "boolean", label: "Advisor", description: "Use the advisor model to review turns.", projectScope: false } },
];
const OMP_AGENTS_FIXTURE = {
  ok: true,
  agents: [
    { name: "explore", description: "Fast codebase scout for finding files and tracing definitions.", source: "bundled", definitionModel: "@smol", definitionThinking: "low", override: { model: "anthropic/claude-sonnet-4-5", thinking: "medium", source: "global" }, disabled: false, projectScope: false },
    { name: "oracle", description: "Deep reasoning reviewer for architectural trade-offs and subtle bugs.", source: "bundled", definitionModel: "@slow", definitionThinking: "high", disabled: false, projectScope: false },
    { name: "reviewer", description: "Strict diff auditor focused on regressions and edge cases.", source: "user", definitionModel: "openai/gpt-5", definitionThinking: "high", disabled: true, disabledSource: "global", projectScope: false },
  ],
  roles: [
    { role: "default", label: "Default", model: "anthropic/claude-opus-4-1", source: "global", projectScope: true },
    { role: "smol", label: "Fast", model: "anthropic/claude-sonnet-4-5", source: "global", projectScope: true },
    { role: "slow", label: "Thinking", model: "openai/gpt-5", source: "default", projectScope: true },
    { role: "plan", label: "Architect", model: "anthropic/claude-opus-4-1", source: "global", projectScope: true },
  ],
};
const OMP_SKILLS_FIXTURE = {
  ok: true,
  skills: [
    { name: "aae", description: "Autonomously optimize or speed up a program with falsifiable hypotheses and benchmarks.", source: "native:user", enabled: true, removable: true },
    { name: "chatgpt-cli", description: "Ask ChatGPT (web) through the local gpt CLI for second opinions or blind reviews.", source: "native:user", enabled: true, removable: true },
    { name: "deslop-content", description: "Write clear human-read text and strip AI tells from existing prose.", source: "custom:user", enabled: false, removable: false },
  ],
};
const OMP_SKILL_DETAIL_FIXTURE = {
  ok: true,
  skill: {
    name: "aae",
    source: "native:user",
    filePath: "/home/dev/.omp/agent/skills/aae/SKILL.md",
    removable: true,
    content: "---\nname: aae\ndescription: Agentic Algorithm Engineering\n---\n\n# Agentic Algorithm Engineering\n\nFollow the hypothesis → benchmark → keep/discard loop.\n\n- Measure before changing code\n- Change one variable per experiment\n- Keep only statistically validated wins\n",
  },
};
const OMP_PLUGINS_FIXTURE = {
  ok: true,
  plugins: [
    { name: "@omp/git-helpers", version: "1.4.2", description: "Branch helpers, PR summaries, and stack rebasing.", scope: "user", enabled: true, features: [{ name: "auto-commit-msg", enabled: true }, { name: "pr-review-comments", enabled: false }] },
    { name: "@omp/postgres-tools", version: "0.9.0", description: "Read-only schema inspection and EXPLAIN helpers.", scope: "user", enabled: false },
  ],
};
const OMP_MODELS_FIXTURE = {
  ok: true,
  models: [
    { provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1", contextWindow: 1_000_000, reasoning: true, thinking: { efforts: ["low", "medium", "high"] } },
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200_000, reasoning: true, thinking: { efforts: ["low", "medium", "high"] } },
    { provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 400_000, reasoning: true, thinking: { efforts: ["minimal", "low", "medium", "high"] } },
  ],
};
const OMP_ADMIN_STUBS = [
  { method: "GET", path: "/api/device", body: DEVICE_ADMIN },
  { method: "GET", path: "/api/omp/config", body: { ok: true, settings: OMP_SETTINGS_FIXTURE } },
  { method: "GET", path: "/api/omp/agents", body: OMP_AGENTS_FIXTURE },
  { method: "GET", path: "/api/omp/skills", body: OMP_SKILLS_FIXTURE },
  { method: "GET", path: "/api/omp/skills/content", body: OMP_SKILL_DETAIL_FIXTURE },
  { method: "GET", path: "/api/omp/plugins", body: OMP_PLUGINS_FIXTURE },
  { method: "GET", path: "/api/omp/models", body: OMP_MODELS_FIXTURE },
];
const OMP_FULL_CATALOG_FIXTURE = [
  { key: "defaultThinkingLevel", value: "high", source: "global", schema: { type: "enum", enum: ["minimal", "low", "medium", "high", "xhigh", "max", "auto"], label: "Default thinking level", description: "Reasoning effort for models that support it.", tab: "model", group: "Thinking", projectScope: false } },
  { key: "session.warnCost", value: 2.5, source: "global", schema: { type: "number", min: 0, unit: "USD", label: "Spending warning", description: "Warn when a conversation and its subagents reach this cost in USD.", tab: "model", group: "Budget", projectScope: false } },
  { key: "session.maxCost", value: null, source: "default", schema: { type: "number", min: 0, unit: "USD", label: "Spending cap", description: "Block new model requests after reaching this cost in USD.", tab: "model", group: "Budget", projectScope: false } },
  { key: "advisor.enabled", value: true, source: "global", schema: { type: "boolean", label: "Advisor", description: "Use the advisor model to review turns and provide feedback.", tab: "model", group: "Advisor", projectScope: false } },
  { key: "prewalk.enabled", value: false, source: "default", schema: { type: "boolean", label: "Switch model after planning", description: "Plan with the active model, then switch models at the first eligible edit.", tab: "model", group: "Prewalk", projectScope: false } },
  { key: "prewalk.auto", value: "suggest", source: "global", schema: { type: "enum", enum: ["off", "suggest", "on"], label: "Switch by itself", description: "Have the judge model decide when to recommend or arm prewalk.", tab: "model", group: "Prewalk", projectScope: false } },
  { key: "retry.maxRetries", value: 3, source: "default", schema: { type: "number", min: 0, unit: "attempts", label: "Maximum retries", description: "How many times to retry a failed model request.", tab: "model", group: "Retries", projectScope: false } },
  { key: "retry.maxDelayMs", value: 30000, source: "default", schema: { type: "number", min: 0, unit: "ms", label: "Maximum retry delay", description: "Fail instead of waiting longer than this; zero disables the ceiling.", tab: "model", group: "Retries", projectScope: false } },
  { key: "enabledModels", value: ["anthropic/*", "openai-codex/*"], source: "global", schema: { type: "string[]", label: "Enabled models", description: "Model selector patterns available to pick.", tab: "model", group: "Models", projectScope: false } },
  { key: "magicKeywords.enabled", value: true, source: "default", schema: { type: "boolean", label: "Magic keywords", description: "Highlight and trigger special prompt keywords such as ultrathink.", tab: "interaction", group: "Prompt", projectScope: false } },
  { key: "autoResume", value: false, source: "default", schema: { type: "boolean", label: "Auto resume", description: "Automatically resume the most recent session in the current directory.", tab: "interaction", group: "Startup", projectScope: false } },
  { key: "compaction.midTurnEnabled", value: true, source: "default", schema: { type: "boolean", label: "Mid-turn compaction", description: "Allow compaction at safe tool-loop boundaries during a turn.", tab: "context", group: "Compaction", projectScope: false } },
  { key: "compaction.thresholdPercent", value: 80, source: "global", schema: { type: "number", min: -1, max: 100, unit: "%", label: "Context threshold", description: "Percentage of the context window before compacting automatically.", tab: "context", group: "Compaction", projectScope: false } },
  { key: "compaction.autoContinue", value: true, source: "default", schema: { type: "boolean", label: "Continue after compaction", description: "Resume work automatically after compacting.", tab: "context", group: "Compaction", projectScope: false } },
  { key: "memories.enabled", value: true, source: "default", schema: { type: "boolean", label: "Memories", description: "Remember useful facts across sessions.", tab: "memory", group: "General", projectScope: false } },
  { key: "edit.mode", value: "hashline", source: "default", schema: { type: "enum", enum: ["replace", "patch", "hashline", "apply_patch", "sloppy", "magic", "none"], label: "Edit mode", description: "Edit tool variant offered to the model.", tab: "files", group: "Editing", projectScope: false } },
  { key: "git.enabled", value: true, source: "default", schema: { type: "boolean", label: "Git metadata", description: "Show git branch, status, and PR information.", tab: "files", group: "Git", projectScope: false } },
  { key: "bash.interceptPython", value: false, source: "default", schema: { type: "boolean", label: "Intercept Python", description: "Route inline Python scripts through the dedicated runner.", tab: "shell", group: "Bash", projectScope: false } },
  { key: "skills.enabled", value: true, source: "default", schema: { type: "boolean", label: "Skills", description: "Allow omp to discover and load skills.", tab: "tools", group: "Skills", projectScope: false } },
  { key: "browser.relay", value: true, source: "global", schema: { type: "boolean", label: "Browser relay", description: "Drive Chrome through the local browser extension.", tab: "tools", group: "Browser", projectScope: false } },
  { key: "task.enableEffort", value: true, source: "default", schema: { type: "boolean", label: "Per-task effort", description: "Allow callers to request a reasoning effort for each subagent spawn.", tab: "tasks", group: "Subagents", projectScope: false } },
  { key: "task.maxEffort", value: "high", source: "default", schema: { type: "enum", enum: ["minimal", "low", "medium", "high", "xhigh", "max"], label: "Maximum task effort", description: "Maximum reasoning effort available to task spawns.", tab: "tasks", group: "Subagents", projectScope: false } },
  { key: "task.isolation.mode", value: "auto", source: "default", schema: { type: "enum", enum: ["auto", "worktree", "none"], label: "Isolation Backend", description: "Backend used for isolated subagent worktrees.", tab: "tasks", group: "Isolation", projectScope: false } },
  { key: "providers.cacheWarming", value: "idle", source: "project", schema: { type: "enum", enum: ["off", "streaming", "idle"], label: "Keep replies fast", description: "When to refresh the provider's prompt cache before it expires.", tab: "providers", group: "Prompt Cache", projectScope: false } },
  { key: "tier.openai", value: "priority", source: "global", schema: { type: "enum", enum: ["none", "auto", "default", "flex", "scale", "priority", "ultrafast"], label: "OpenAI service tier", description: "Processing tier for eligible OpenAI-family requests.", tab: "providers", group: "Service Tiers", projectScope: false } },
  { key: "tier.anthropic", value: "none", source: "default", schema: { type: "enum", enum: ["none", "priority"], label: "Anthropic service tier", description: "Processing tier for eligible Claude requests.", tab: "providers", group: "Service Tiers", projectScope: false } },
  { key: "composer.tokenRate", value: true, source: "global", schema: { type: "boolean", label: "Generation rate", description: "Show a live generation tok/s readout next to the session title.", tab: "appearance", group: "Composer", projectScope: false } },
  { key: "theme.dark", value: "dark-cosmos", source: "global", schema: { type: "string", label: "Dark theme", description: "Theme used when the terminal has a dark background.", tab: "appearance", group: "Theme", projectScope: false } },
  { key: "statusLine.preset", value: "full", source: "global", schema: { type: "enum", enum: ["default", "minimal", "compact", "full", "nerd", "ascii", "custom"], label: "Status line preset", description: "Pre-built status line configurations.", tab: "appearance", group: "Status Line", projectScope: false } },
  { key: "colorBlindMode", value: false, source: "default", schema: { type: "boolean", label: "Color-blind mode", description: "Use blue instead of green for diff additions.", tab: "appearance", group: "Theme", projectScope: false } },
];
const OMP_FULL_CATALOG_STUBS = [
  ...OMP_ADMIN_STUBS.filter((s) => s.path !== "/api/omp/config"),
  { method: "GET", path: "/api/omp/config", body: { ok: true, settings: OMP_FULL_CATALOG_FIXTURE } },
];
const modelsStub = (extra) => ({ method: "POST", path: "/api/rpc", rpc: "get_available_models", ...extra });
/** Feed native hypotheses through the same take-scoped bridge as Android. */
async function installSpeech(ui) {
  await ui.page.evaluate(() => {
    const listeners = new Map();
    const speech = {
      isAvailable: async () => ({ available: true }),
      start: async ({ takeId }) => {
        window.voiceTake = takeId;
        window.voiceEvent = (name, fields) => listeners.get(name)?.({ takeId, ...fields });
        return { started: true };
      },
      stop: async () => {}, cancel: async () => {},
      addListener: async (name, callback) => {
        listeners.set(name, callback);
        return { remove: async () => listeners.delete(name) };
      },
    };
    window.Capacitor = { isNativePlatform: () => true, Plugins: { OmpSpeech: speech } };
  });
}
const callStubs = [
  { method: "POST", path: "/api/call/start", body: { ok: true, callId: "call", sdpAnswer: "answer" } },
  { method: "POST", path: "/api/call/renew", body: { ok: true, active: true, phase: "listening" } },
  { method: "POST", path: "/api/call/end", body: { ok: true } },
];
/** A connected call without a voice service on the other end. */
async function startCall(ui) {
  await ui.page.evaluate(() => {
    window.RTCPeerConnection = class extends EventTarget {
      iceGatheringState = "complete"; connectionState = "new"; localDescription = { type: "offer", sdp: "offer" };
      addTrack() {} createDataChannel() {} close() {}
      async createOffer() { return this.localDescription; }
      async setLocalDescription() {}
      async setRemoteDescription() { setTimeout(() => { this.connectionState = "connected"; this.onconnectionstatechange?.(); }); }
    };
  });
  await ui.type("[data-testid='composer-input']", "/live");
  await ui.click("[data-testid='composer-send-btn']");
  await ui.el("[data-testid='call-timer']");
}
async function speak(ui, words) {
  await installSpeech(ui);
  await ui.click("[data-testid='voice-button']");
  await ui.el("[data-testid='dictation-insert']");
  await ui.page.evaluate(text => window.voiceEvent("speechPartial", { text }), words);
  await ui.page.waitForFunction(text => document.querySelector("[data-testid='composer-input'],[data-testid='new-session-input']")?.value.endsWith(text), {}, words);
}

const MIN = 60_000;
const directorRule = (seq, id, state, by, ago, kind, text, more = {}) => ({ seq, id, state, by, changed: CLOCK - ago * MIN, kind, text, ...more });
const OLD_GOAL = directorRule(1, "r1", "active", "you", 60 * 24 * 9, "prompting", "Ask for the end state, not the steps.", { quote: "remember to just say what I want at the end" });
const GOAL = directorRule(2, "r1", "active", "you", 60 * 24 * 2, "prompting", "Ask for the end state and make it ambitious. Leave the steps to the agent.",
  { when: "Briefs for new work. Not short replies or go-aheads.", why: "You rejected a step-by-step brief and sent the one that only named the goal.", quote: "remember to just say what I want at the end" });
const GO_AHEAD = directorRule(7, "r2", "suggested", "director", 1, "prompting", "When an agent only needs a go-ahead, give the go-ahead and nothing else.",
  { when: "The agent has proposed the obvious next step. Not when it asked a question.", why: "The first draft added a test run and a report you did not ask for.", quote: "It knows how to test, just tell it to go" });
const directorMemory = {
  ok: true, limit: 6000, maxRules: 30, sharedChars: 43, used: 264,
  rules: [GOAL, GO_AHEAD,
    directorRule(3, "r3", "active", "you", 60 * 24, "you", "Lead with whether I need to do anything.", { scope: "all", quote: "I only want to know if it needs me" }),
    directorRule(4, "r4", "active", "you", 60 * 5, "fact", "Deploys to test need no approval. Deploys to production do."),
    directorRule(6, "r5", "removed", "you", 60 * 3, "you", "Always give two options.")],
  changes: [OLD_GOAL, GOAL,
    directorRule(3, "r3", "active", "director", 60 * 24, "you", "Lead with whether I need to do anything."),
    directorRule(4, "r4", "active", "you", 60 * 5, "fact", "Deploys to test need no approval. Deploys to production do."),
    directorRule(5, "r5", "active", "director", 60 * 4, "you", "Always give two options."),
    directorRule(6, "r5", "removed", "you", 60 * 3, "you", "Always give two options."), GO_AHEAD],
};
const directorDrafts = {
  ok: true, score: { asked: 1, first: 1 },
  drafts: [
    { id: "d2", at: CLOCK - 2 * MIN, session: "/fixture/a.jsonl", title: "Fix double retries", text: "Go ahead and fix it, then ship it to test. I want no customer to ever be charged twice again.", rules: ["r1"], outcome: { fate: "waiting" }, open: true },
    { id: "d1", at: CLOCK - 6 * MIN, session: "/fixture/a.jsonl", title: "Fix double retries", text: "Please proceed with the implementation. Before doing so, run the full test suite, summarise the results in a table and wait for my confirmation.", rules: [], outcome: { fate: "redrafted" } },
    { id: "d0", at: CLOCK - 300 * MIN, session: "/fixture/b.jsonl", title: "Refactor sidebar navigation", text: "This looks good, merge it", rules: [], outcome: { fate: "sent", reply: "Merged into main. All checks passed.", next: "" } },
  ],
};
const directorJob = (id, title, when, more = {}) => ({
  id, title, when, task: "Look at the chats at work.", quote: "", watch: { kind: "chats", of: [] }, schedule: { every: 30 }, state: "active", why: "", next: CLOCK + 12 * MIN,
  running: null, looks: 0, runs: 0, cost: 0, log: [], ...more,
});
const directorJobs = {
  ok: true,
  jobs: [
    directorJob("j1", "Check running chats", "Every 30 min", {
      task: "Find the chats that need steering: waiting for an answer, stuck, going round in circles, or off what was asked. Say why and what to tell them. Leave out chats that are getting on with it.",
      looks: 46, runs: 9, cost: 0.41,
      log: [
        { at: CLOCK - 2 * MIN, outcome: "told", text: "Fix double retries: It found the cause an hour ago and is waiting for your go-ahead.", cost: 0.05 },
        { at: CLOCK - 95 * MIN, outcome: "quiet", text: "Both chats are on track.", cost: 0.03 },
        { at: CLOCK - 190 * MIN, outcome: "told", text: "Refactor sidebar navigation: It has run the same failing test four times.", cost: 0.06 },
      ],
    }),
    directorJob("j2", "Morning summary", "Weekdays 08:00", { next: CLOCK + 14 * 60 * MIN }),
    directorJob("j3", "Watch the release notes", "Every 2 hours", { running: { session: "/fixture/run.jsonl", started: CLOCK } }),
    directorJob("j4", "Tell me when the build is done", "Every 10 min", { state: "paused", why: "Finished" }),
  ],
};
const pushProject = "/work/checkout";
const pushWorkers = ["Retry policy", "Payment receipts", "Checkout integration"].map((title, i) => ({
  path: `/fixture/worker-${i}.jsonl`, title, cwd: pushProject,
}));
const pushPolicy = {
  mode: "supervise", events: true, project: pushProject, moves: ["verify", "redirect"], budget: 500,
  deadline: CLOCK + 60 * MIN, limit: 3, restrictions: "", model: "", brief: "",
  push: pushWorkers.map(({ path }, i) => ({ path, check: `npm test -- ${["retries", "receipts", "checkout"][i]}`, integration: i === 2 })),
};
const pushJob = directorJob("j5", "Finish checkout", "Every 30 min", {
  task: "Check the selected workers. Hold integration until the other checks pass.",
  policy: pushPolicy, looks: 5,
  shift: { started: CLOCK - 3 * MIN, base: 0, workers: 0.08, comparisons: 0, cases: [],
    actions: [{ at: CLOCK - MIN, path: pushWorkers[1].path, action: "verify", result: "arrived" }],
    board: pushWorkers.map(({ path, title }, i) => ({ path, title, state: ["passed", "working", "waiting"][i] })),
  },
});
const learned = [
  { title: "Release / Verify the client before switching", project: "/work/checkout", author: "agent", state: "active" },
  { title: "Checks / Reproduce duplicate retries", project: "/work/billing", author: "you", locked: true, state: "active" },
  { title: "Build / Choose an installed JDK", project: null, author: "director", skill: true, state: "active" },
  { title: "Tests / Old runner flags", project: "/work/checkout", author: "agent", state: "stale" },
].map((page,i) => ({ ...page, id:i+1, revision:i+1, action:"save", at:CLOCK-(i+1)*21*MIN }));
const catalogue = { ok: true, pages: learned, activity: learned, helpful: 1, harmful: 1, changes: 4,
  usage:{ searches: 14, reads: 8, historySearches: 2, returnedBytes: 4068 }, setting: { mode: "use", revision: 1 } };
const directorKnows = (memory = directorMemory, drafts = directorDrafts, jobs = directorJobs) => [
  { method: "GET", path: "/api/director/jobs", body: jobs },
  { method: "GET", path: "/api/director/library", body: catalogue },
  { method: "GET", path: "/api/director/memory", body: memory },
  { method: "GET", path: "/api/director/drafts", body: drafts },
];
/** Director's own conversation, with what it knows open on `tab`. */
const directorPage = (tab, more = async () => {}) => async ui => {
  await ui.el("[data-testid='director-header']");
  await ui.click("[data-testid='director-header-pill']");
  const row = tab === "jobs" || tab === "library" ? tab : "rules";
  await ui.click(`[data-testid='director-${row}-row']`);
  await ui.el(`[data-testid='director-${row}']`);
  if (tab !== row) {
    await ui.click(`[data-testid='workspace-tabs'] [data-value='${tab}']`);
    await ui.page.waitForFunction((page) => document.querySelector(`#session-page-${page}`)?.inert === false, {}, tab);
  }
  await more(ui);
};
function directorRoom(env, stubs = directorKnows(), file = directorFile) {
  const setup = directorSetup(env);
  const sessionPath = file(dirname(dirname(env.path(MAIN))));
  const session = setup.stubs.find((stub) => stub.path === "/api/director/session");
  return { hash: `#s=${encodeURIComponent(sessionPath)}`, stubs: [{ ...session, body: { ...session.body, sessionPath, exists: true } }, ...setup.stubs, ...stubs] };
}
function directorSetup(env, title = MAIN) {
  return {
    hash: env.chatHash(title),
    stubs: [
      {
        method: "GET",
        path: "/api/director/session",
        body: {
          ok: true,
          sessionPath: null,
          exists: false,
          running: false,
          model: "",
        },
      },
    ],
  };
}
/**
 * Director with the chats of three computers: this one, the one the phone has known longest, goes
 * without a name, desk-pc answers and attic is off. `busy`: something is going on in them.
 * `answered`: the retries chat has been written to, and is at work.
 */
function lookRoom(env, { file = null, busy = true, answered = false, drafts = [], off = true } = {}) {
  const at = (minutes) => CLOCK - minutes * MIN;
  const quiet = (title, minutes) => ({ title, activeAt: at(minutes) });
  const asks = (title, minutes, question) => ({ title, activeAt: at(minutes), pendingAsk: { question, options: ["Yes", "No"] }, status: "waiting" });
  const works = (title, minutes, activity) => ({ title, status: "streaming", streaming: true, running: true, activeAt: at(0),
    now: { state: "tool", tool: "bash", label: "npm test", since: at(1), turnStartedAt: at(minutes), tools: 14, ...activity } });
  const said = (title, minutes, gist) => ({ title, activeAt: at(minutes), snippet: { role: "assistant", text: gist, gist } });
  const place = (rows, from) => env.listing.slice(0, rows.length).map((row, i) => ({
    ...row, sessionState: undefined, live: false, snippet: null, status: "idle", running: false, revision: "2", path: `${from}/${i}.jsonl`, ...rows[i] }));
  const here = place(busy ? [
    answered ? works("Fix double retries", 5, { step: "Applying the fix" }) : asks("Fix double retries", 9, "Should a 409 be retried too?"),
    said("Speed up image uploads", 6, "Uploads are 3× faster. All tests pass."),
    quiet("Weekly report script", 95),
    quiet("Clean up old feature flags", 320),
    { ...quiet("Move billing to the new API", 31), sessionState: env.listing.find((row) => row.title?.includes(MAIN)).sessionState },
  ] : [quiet("Fix double retries", 9), quiet("Weekly report script", 95)], "/here");
  const there = place(busy ? [
    asks("Installer for the desktop app", 3, "Sign it with the test certificate?"),
    works("Port the printer driver", 41, { todo: { text: "Comparing the two spoolers", at: 2, total: 5 } }),
    quiet("Registry clean-up", 150),
  ] : [quiet("Port the printer driver", 41)], "C:/there");
  const url = (name) => `https://${name}.example-tailnet.ts.net/app/`;
  const read = (rows) => rows.map((row) => [row.path, row.snippet ? "r:1" : "r:2"]);
  const room = file ? directorRoom(env, [], file) : { ...directorSetup(env), hash: env.chatHash(MAIN) };
  return {
    ...room,
    ompLocal: { ...PHONE({ mode: "laptop", computers: [...(off ? [url("attic")] : []), url("desk-pc"), env.appUrl] }), otherChats: [
      { url: url("desk-pc"), state: "online", sessions: there, seen: Object.fromEntries(read(there)) },
      ...(off ? [{ url: url("attic"), state: "offline", sessions: [] }] : []),
    ] },
    stubs: [
      { method: "GET", path: "/api/awaiting", body: { ok: true, sessions: [] } },
      { method: "GET", path: "/api/sessions", body: { sessions: here, projects: [] } },
      { method: "GET", path: "/api/computers", body: { ok: true, here: "laptop", home: null, computers: [{ id: "desk", name: "desk-pc", url: url("desk-pc"), reach: "online" }] } },
      ...directorKnows({ ...directorMemory, rules: [] }, { ok: true, score: { asked: 0, first: 0 }, drafts },
        { ok: true, jobs: [directorJob("j1", "Check my chats", "Every 30 min")] }),
      ...room.stubs,
    ],
    storage: Object.fromEntries(read(here).map(([path, seen]) => [`omp-seen:${path}`, seen])),
  };
}
const lookDraft = (id, session, title, text, ago, more) => ({ id, at: CLOCK - ago * MIN, session, title, text, rules: [], outcome: { fate: "waiting" }, open: true, ...more });
const WAITING = [
  lookDraft("d12", LOOK.printer, "Port the printer driver", "Use the new spooler and drop the old one.", 5),
  lookDraft("d11", LOOK.retries, "Fix double retries", "Go ahead and fix it, then ship it to test. No customer should ever be charged twice.", 11,
    { outcome: { fate: "other", sent: "Is it only the web client?", sentAt: CLOCK - 7 * MIN } }),
];
const SETTLED = [
  lookDraft("d22", LOOK.retries, "Fix double retries", "Go ahead and fix it, then ship it to test. No customer should ever be charged twice.", 6,
    { outcome: { fate: "sent", sentAt: CLOCK - 5 * MIN }, open: false }),
  lookDraft("d21", LOOK.retries, "Fix double retries", "Please proceed with the implementation. Before doing so, run the full test suite, summarise the results in a table and wait for my confirmation.", 8,
    { outcome: { fate: "redrafted" }, open: false }),
];
/** Somebody is in the middle of talking to Director: it worked on an answer while this was on screen. */
async function talked(ui) {
  await ui.socket("chat");
  // `ui.frames` takes the authority of a turn from the chat's row in the listing, where Director has none.
  const { sessionState } = ui.env.listing.find((row) => row.title?.includes(MAIN));
  const running = ui.env.runningState({ sessionState }, CLOCK, {});
  const frame = (type, state) => ui.page.evaluate((detail) => window.dispatchEvent(new CustomEvent("capture:frames", { detail })),
    JSON.stringify({ kind: "chat", frames: [{ ...ev({ type }), sessionState: state }] }));
  await frame("agent_start", running);
  await ui.quiet();
  await frame("agent_end", { ...running, turn: "idle", revision: running.revision + 1, activity: null });
  await ui.quiet();
}
/** The daemon accepts what is sent; its answer names the command, so no fixed one can stand for it. */
async function acceptSends(ui) {
  await ui.page.evaluate(() => {
    const real = window.fetch;
    window.fetch = (url, init) => {
      if (!String(url).endsWith("/api/prompt")) return real(url, init);
      const { commandId, sessionPath } = JSON.parse(init.body), at = Date.now();
      return Promise.resolve(Response.json({ ok: true, receipt: { commandId, sessionPath, state: "forwarded", createdAt: at, updatedAt: at },
        receiptBinding: { version: 1, requestedSessionPath: sessionPath, canonicalSessionPath: sessionPath } }));
    };
  });
}
async function openDirectorTab(ui) {
  await ui.chat();
  await ui.click("[data-testid='tab-director']");
  await ui.el("[data-testid='director-header']");
}
async function discussReply(ui) {
  await ui.chat();
  await ui.clickMatching("[data-testid='message-more']", "");
  await ui.clickText("Discuss with Director", { exact: true });
  await ui.el("[data-testid='director-quoted-source']");
}

async function focusComposer(ui) {
  await ui.chat();
  await ui.click("[data-testid='composer-input']");
}
/** The model stands on the composer while that is in use. */
async function openModelPicker(ui) {
  await focusComposer(ui);
  await ui.click("[data-testid='composer-model']");
}

/** Real deletion owns the Undo deadline; keep its drain transition from the camera's global 1ms clamp. */
async function deleteWithUndo(ui) {
  await ui.sessions();
  await ui.page.addStyleTag({ content: "[data-slot='notice-progress']{transition-duration:5s!important}" });
  await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']");
  await ui.click("[data-testid='drawer-action-delete']");
  await ui.el("[data-slot='toast'] [data-slot='notice-progress']");
}

const cachedLinkFailure = {
  ws: { sessions: "fail" },
  stubs: [
    { method: "GET", path: "/api/sessions", skip: 1, fail: true },
    { method: "GET", path: "/api/version", fail: true },
  ],
};

/** Plugin catalogue entries (web/src/domain/plugins.ts PluginInfo, camelCase on the wire). */
const HASH = (c) => c.repeat(64);
const HOST_USAGE = {
  id: "host-usage", name: "Host usage", version: "0.1.0", description: "Load and memory of the computer running the daemon",
  status: "enabled", hash: HASH("a"), slots: ["drawer", "composer.status", "page", "workspace"], linked: true,
  sources: [
    { id: "load", command: ["cat", "/proc/loadavg"], intervalS: 10, timeoutS: 5 },
    { id: "mem", command: ["cat", "/proc/meminfo"], intervalS: 10, timeoutS: 5 },
    { id: "host", command: ["uname", "-sn"], intervalS: 3600, timeoutS: 5 },
  ],
};
const PLUGIN_CATALOGUE = [
  HOST_USAGE,
  {
    id: "ci-status", name: "CI status", version: "1.2.0", description: "Latest pipeline result for the current branch", status: "needs_review", hash: HASH("b"), slots: ["drawer"], linked: false,
    sources: [{ id: "pipelines", command: ["gh", "run", "list", "--branch", "main", "--limit", "5", "--json", "status,conclusion,displayTitle,headBranch,updatedAt"], intervalS: 60, timeoutS: 15 }]
  },
  // Approved once, then edited: the row must say it changed, not that it is new.
  {
    id: "deploy-notes", name: "Deploy notes", version: "0.3.1", description: "Recent deploys of this project", status: "needs_review", changed: true, hash: HASH("c"), slots: ["page"], linked: true,
    sources: [{ id: "log", command: ["git", "log", "--oneline", "-5"], intervalS: 300, timeoutS: 5 }]
  },
  { id: "weather", name: "Weather", version: "2.0.0", description: "", status: "disabled", hash: HASH("d"), slots: ["composer.status"], linked: false, sources: [] },
  { id: "broken-plugin", name: "broken-plugin", version: "", description: "", status: "invalid", hash: "", slots: [], linked: true, sources: [], error: "pulse-plugin.toml: unknown key `slot` at line 7" },
];
const pluginsStub = (plugins) => ({ method: "GET", path: "/api/plugins", body: { ok: true, plugins } });
/** Fixed readings for host-usage's three sources, taken at the pinned page clock. */
const HOST_READINGS = {
  load: "0.52 0.58 0.59 1/467 12345\n",
  mem: ["MemTotal:       16318412 kB", "MemFree:         2145120 kB", "MemAvailable:    9876540 kB", "Buffers:          412344 kB", "Cached:          6123456 kB", "SwapTotal:       4194300 kB", "SwapFree:        4194300 kB", ""].join("\n"),
  host: "Linux workstation\n",
};
/**
 * Stubs are JSON-only (page-shim.mjs wraps every body in JSON.stringify with a JSON content type), so a plugin's
 * script cannot be served as text by a stub. Instead, once the app has booted, wrap window.fetch for the plugin
 * routes: the catalogue, each plugin's script as text/javascript, and its sources. The capture daemon has no
 * plugins, so the boot-time catalogue is empty and nothing has tried to start a plugin yet. Recipes that run a
 * plugin set `enforceCsp`: the sandbox frame's own Content-Security-Policy must stay on.
 *
 *   plugins   the catalogue (PluginInfo[]) to answer with
 *   scripts   { [pluginId]: script text }
 *   readings  { ["pluginId/sourceId"]: text } or a function of the real clock `(realNowMs) => that`
 *             (the worker's Date is not pinned, so relative times in a reading must be built from the real clock)
 */
async function servePlugins(ui, { plugins, scripts = {}, readings = {} }) {
  await ui.quiet();
  const table = typeof readings === "function" ? readings(Date.now()) : readings;
  await ui.page.evaluate(({ scripts, plugins, readings, at }) => {
    const previous = window.fetch;
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    window.fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "GET") {
        if (url.pathname === "/api/plugins") return Promise.resolve(json({ ok: true, plugins }));
        const script = url.pathname.match(/^\/api\/plugins\/([^/]+)\/client\.js$/)?.[1];
        if (script && script in scripts)
          return Promise.resolve(new Response(scripts[script], { status: 200, headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } }));
        const source = url.pathname.match(/^\/api\/plugins\/([^/]+)\/sources\/([^/]+)$/);
        if (source && `${source[1]}/${source[2]}` in readings)
          return Promise.resolve(json({ ok: true, reading: { ok: true, text: readings[`${source[1]}/${source[2]}`], exitCode: 0, fetchedAtMs: at, truncated: false } }));
      }
      return previous(input, init);
    };
  }, { scripts, plugins, readings: table, at: now });
}
/** A shipped example's client.js, read from the repository so the shot always shows what ships. */
const exampleScript = (name) => readFileSync(new URL(`../../../examples/plugins/${name}/client.js`, import.meta.url), "utf8");
const serveHostUsagePlugin = (ui, plugins) =>
  servePlugins(ui, {
    plugins,
    scripts: { "host-usage": exampleScript("host-usage") },
    readings: Object.fromEntries(Object.entries(HOST_READINGS).map(([source, text]) => [`host-usage/${source}`, text])),
  });
/** visibilitychange makes the app reload the plugin catalogue; repeat until `selector` shows (a reload already in flight coalesces). */
const nudgeUntil = (ui, selector) =>
  ui.page.waitForFunction((sel) => {
    document.dispatchEvent(new Event("visibilitychange"));
    return !!document.querySelector(sel);
  }, { polling: 500, timeout: 20_000 }, selector);
const DRAWER_CHIP = "[data-testid='plugin-slot-drawer'] [data-testid='plugin-chip']";
/** host-usage alone, running: serve it, open the drawer and wait for its chips. */
async function runHostUsagePlugin(ui) {
  await serveHostUsagePlugin(ui, [HOST_USAGE]);
  await openDrawer(ui);
  await nudgeUntil(ui, DRAWER_CHIP);
}
/** The plugin's own page, reached the way a user does: a tap on its first drawer chip (served beforehand). */
async function openPluginPageFromDrawer(ui) {
  await openDrawer(ui);
  await nudgeUntil(ui, DRAWER_CHIP);
  await ui.click(DRAWER_CHIP);
  await ui.el("[data-testid='plugin-page']");
}

/** The Chats list, reached the way a person does: the drawer, then "See all…". */
async function openChatsList(ui) {
  await ui.sessions();
}
// Slice 2 stand-ins and shipped examples. Slice 2 PluginInfo fields (permissions, tools, messages, options, optionValues, actions).
const info = (extra) => ({ description: "", status: "enabled", slots: [], sources: [], linked: true, permissions: [], tools: [], messages: [], options: [], optionValues: {}, actions: [], ...extra });
const OPS_HELPER = info({
  id: "ops-helper", name: "Ops helper", version: "0.3.0", description: "Row chips, quick prompts and a card for scheduled jobs", status: "needs_review", hash: HASH("e"),
  slots: ["session.row", "session.menu", "composer.actions", "transcript.tool", "transcript.message", "page"],
  permissions: ["session.compose", "session.prompt"], tools: ["schedule_*", "mcp__cron__list"], messages: ["ops:card"],
  actions: [
    { id: "restart", label: "Restart a user service", command: ["systemctl", "--user", "restart", "{arg}"], argPattern: "[A-Za-z0-9@._:-]+\\.service", timeoutS: 30 },
    { id: "timers", label: "List timers", command: ["systemctl", "--user", "list-timers", "--no-pager"], timeoutS: 10 },
  ],
  options: [
    { id: "verbose", label: "Show details on cards", type: "bool", choices: [], default: false },
    { id: "threshold", label: "Warn above", type: "choice", choices: ["70", "80", "90"], default: "80" },
    { id: "prefix", label: "Prompt prefix", type: "text", choices: [], default: "" },
  ],
  optionValues: { verbose: false, threshold: "80", prefix: "Please " },
});
const ROW_CHIPS = info({ id: "row-chips", name: "Row chips", version: "0.1.0", description: "The model family on every conversation row", hash: HASH("f"), slots: ["session.row"] });
// ctx.session.model is "provider/model-id" (or empty).
const ROW_CHIPS_SCRIPT = `
pulse.slot("session.row", async (ctx) => {
  const session = ctx && ctx.session;
  if (!session) return null;
  const name = String(session.model || "").split("/").pop();
  return pulse.ui.chip(name ? name.replace(/-\\d.*$/, "") : "no model", { tone: session.status === "working" ? "accent" : "muted" });
});
`;
const QUICK_PROMPTS = info({
  id: "quick-prompts", name: "Quick prompts", version: "0.2.0", description: "Canned prompts in the menus", hash: HASH("1"),
  slots: ["session.menu", "composer.actions"], permissions: ["session.compose"],
});
const QUICK_PROMPTS_SCRIPT = `
const TEXT = {
  summarise: "Summarise this conversation in five bullet points.",
  title: "Suggest a shorter title for this conversation.",
  review: "Review my last change for bugs.",
  tests: "Run the tests and report only the failures.",
  explain: "Explain the last error in plain words.",
};
pulse.slot("session.menu", async () =>
  pulse.ui.list([
    { id: "summarise", label: "Summarise this chat", detail: "Puts a prompt in the message box" },
    { id: "title", label: "Suggest a title", detail: "Puts a prompt in the message box" },
  ], { actions: { click: "pick" } }));
pulse.slot("composer.actions", async () =>
  pulse.ui.list([
    { id: "review", label: "Review my last change", detail: "Puts a prompt in the message box" },
    { id: "tests", label: "Run the tests", detail: "Puts a prompt in the message box" },
    { id: "explain", label: "Explain the last error" },
  ], { actions: { click: "pick" } }));
pulse.on("action", (event) => {
  if (event.act === "pick" && event.item && TEXT[event.item]) pulse.composer.insert(TEXT[event.item]);
});
`;
// A second workspace plugin, so the Plugins page needs its picker; it also shows what ctx.session carries there.
const SESSION_FACTS = info({
  id: "session-facts", name: "Session facts", version: "0.1.0", description: "The open conversation's model and folder", hash: HASH("5"),
  slots: ["workspace"], permissions: ["session.read"],
});
const SESSION_FACTS_SCRIPT = `
pulse.slot("workspace", async (ctx) => {
  const s = ctx && ctx.session;
  if (!s) return pulse.ui.empty("No conversation open");
  return pulse.ui.card("This chat", [pulse.ui.kv([
    { key: "title", value: s.title || "Untitled" },
    { key: "model", value: s.model || "unknown" },
    { key: "folder", value: s.cwd || "none" },
    { key: "status", value: s.status, tone: s.status === "needs-you" ? "warning" : s.status === "working" ? "accent" : "neutral" },
  ])]);
});
`;
const BASH_CARD = info({ id: "bash-card", name: "Bash card", version: "0.1.0", description: "Draws bash calls as a summary card", hash: HASH("2"), slots: ["transcript.tool"], tools: ["bash"] });
const BASH_CARD_SCRIPT = `
pulse.slot("transcript.tool", async (ctx) => {
  const call = ctx && ctx.call;
  if (!call) return null;
  const args = call.args && typeof call.args === "object" ? call.args : {};
  const lines = String(call.output || "").split("\\n").filter(Boolean).length;
  const tone = call.state === "error" ? "error" : "success";
  return pulse.ui.col([
    pulse.ui.kv([
      { key: "command", value: String(args.command || "") },
      { key: "result", value: call.state, tone },
      { key: "output", value: lines + (lines === 1 ? " line" : " lines") },
    ]),
    pulse.ui.progress(Math.min(1, lines / 20), "Output: " + lines + " of 20 lines", { tone }),
  ]);
});
`;
const PROVIDER_USAGE = info({
  id: "provider-usage", name: "Provider usage", version: "0.1.0", description: "How much of each model provider's usage limits you have used, from omp usage", hash: HASH("3"),
  slots: ["composer.status", "drawer", "page"],
  sources: [{ id: "usage", command: ["omp", "usage", "--json", "--redact"], intervalS: 300, timeoutS: 30 }],
  options: [
    { id: "warn_at", label: "Warn from this used percentage", type: "choice", choices: ["70", "80", "90"], default: "80" },
    { id: "composer_chip", label: "Show usage in Extensions", type: "bool", choices: [], default: true },
  ],
  optionValues: { warn_at: "80", composer_chip: true },
});
/** `omp usage --json --redact`: { reports: [{ provider, fetchedAt, limits: [{ label, window: { id, resetsAt }, amount: { usedFraction } }] }] }. Times are relative to the real clock, offset 15 s so minute rounding is stable. */
const providerUsageReadings = (t) => {
  const min = 60_000;
  const ahead = (m) => t + m * min + 15_000;
  const limit = (label, id, used, resetsInMin) => ({ label, window: { id, resetsAt: ahead(resetsInMin) }, amount: { usedFraction: used } });
  return {
    "provider-usage/usage": JSON.stringify({
      reports: [
        { provider: "anthropic", fetchedAt: t - 2 * min, limits: [limit("5 hour window", "5h", 0.96, 95), limit("Weekly", "7d", 0.42, 3 * 24 * 60 + 5 * 60)] },
        { provider: "openai", fetchedAt: t - 2 * min, limits: [limit("Daily requests", "1d", 0.31, 9 * 60 + 40), limit("Monthly tokens", "30d", 0.12, 18 * 24 * 60)] },
      ],
    }),
  };
};
const SYSTEMD_TIMERS = info({
  id: "systemd-timers", name: "Systemd timers", version: "0.1.0", description: "Your systemd user timers and the services they run, with a tap to run one now", hash: HASH("4"),
  slots: ["drawer", "page"],
  sources: [
    { id: "timers", command: ["systemctl", "--user", "list-timers", "--all", "--output=json", "--no-pager"], intervalS: 30, timeoutS: 5 },
    { id: "units", command: ["systemctl", "--user", "list-units", "--type=service", "--all", "--output=json", "--no-pager"], intervalS: 30, timeoutS: 5 },
  ],
  options: [{ id: "show_inactive", label: "Show timers with no next run", type: "bool", choices: [], default: false }],
  optionValues: { show_inactive: false },
  actions: [{ id: "start", label: "Start the service a timer runs", command: ["systemctl", "--user", "start", "{arg}"], argPattern: "[A-Za-z0-9@._:-]+\\.service", timeoutS: 60 }],
});
/** systemctl's JSON: timers carry microseconds since the epoch (0 = never) and the unit they activate; units carry active/sub state. */
const systemdTimersReadings = (t) => {
  const min = 60_000;
  const us = (ms) => Math.round(ms * 1000);
  const timer = (name, nextInMin, lastAgoMin) => ({
    unit: `${name}.timer`, activates: `${name}.service`,
    next: nextInMin === null ? 0 : us(t + nextInMin * min + 15_000), last: lastAgoMin === null ? 0 : us(t - lastAgoMin * min + 15_000),
  });
  const unit = (name, active, sub, description) => ({ unit: `${name}.service`, load: "loaded", active, sub, description });
  return {
    "systemd-timers/timers": JSON.stringify([
      timer("backup", 130, 21 * 60 + 50),
      timer("omp-pulse-update", 47, 13 * 60 + 13),
      timer("photo-sync", 12, 48),
      timer("logrotate", 6 * 60 + 5, 17 * 60 + 55),
      timer("one-shot-cleanup", null, null),
    ]),
    "systemd-timers/units": JSON.stringify([
      unit("backup", "inactive", "dead", "Nightly backup"),
      unit("omp-pulse-update", "inactive", "dead", "Update omp-pulse"),
      unit("photo-sync", "failed", "failed", "Photo library sync"),
      unit("logrotate", "inactive", "dead", "Rotate logs"),
      unit("one-shot-cleanup", "inactive", "dead", "One-off cleanup"),
    ]),
  };
};
function controlRoom(env) {
  const room = lookRoom(env, { drafts: WAITING });
  const rows = room.stubs.find(s => s.path === "/api/sessions").body.sessions;
  Object.assign(rows[2], { lastTurnOutcome: "failed", snippet: { role: "assistant", text: "Starting the export" } });
  return room;
}

// Eight concurrent turns. The long step and the reply are different cuts of
// the same update; the person has already acted outside the suggestion.
async function review(ui, path) {
  await openDrawer(ui);
  const selector = `[data-testid=inspect-chat][data-session-path="${path}"]`;
  await ui.el(selector);
  await ui.page.evaluate(selector => document.querySelector(selector).scrollIntoView({ block: "center" }), selector);
  await ui.click(selector);
  await ui.el("[data-testid=chat-detail]");
}

export const RECIPES = [
  { id: "control-tab", group: "Sessions", title: "Manage a composer tab", setup: controlRoom,
    run: async ui => { await ui.chat(); await ui.click('[data-testid=working-chat][aria-current="page"]'); await ui.text("Save name"); } },
  { id: "control-chat", group: "Sessions", title: "Chat tabs above the composer", setup: controlRoom,
    run: async ui => { await ui.chat(); await ui.el("[data-testid=working-chat]"); } },
  { id: "control-home", group: "Sessions", title: "Working set on a new chat", setup: env => ({ ...controlRoom(env), hash: "" }),
    run: async ui => { await ui.newSession(); await ui.el("[data-testid=working-chat]"); } },
  { id: "control-director", group: "Sessions", title: "Return to an agent from Director",
    setup: env => lookRoom(env, { file: directorWaitingFile, answered: true, drafts: WAITING }),
    run: async ui => { await ui.chat(); await ui.el("[data-testid=working-chat]"); } },
  { id: "control-inbox", group: "Sessions", title: "Needs you, working, replies and a stopped agent", setup: controlRoom,
    run: async ui => { await openDrawer(ui); await ui.text("Comparing the two spoolers"); await ui.text("Draft"); } },
  { id: "control-result", group: "Sessions", title: "Latest result and message time", setup: controlRoom,
    run: async ui => review(ui, "/here/1.jsonl") },
  { id: "control-return", group: "Sessions", title: "Same step on the next inspection", setup: controlRoom,
    run: async ui => {
      await review(ui, "C:/there/1.jsonl");
      await ui.settle();
      const selector = "[data-testid=inspect-chat][data-session-path='C:/there/1.jsonl']";
      await ui.click(selector); await ui.click(selector); await ui.text("Same step");
    } },
  { id: "control-draft", group: "Sessions", title: "A draft beside the question it answers", setup: controlRoom,
    run: async ui => { await review(ui, LOOK.retries); await ui.el("[data-testid=chat-detail] [data-testid=director-draft-send]"); } },
  { id: "control-edit", group: "Sessions", title: "Edit without leaving the inbox", setup: controlRoom,
    run: async ui => { await review(ui, LOOK.retries); await ui.click("[data-testid=chat-detail] [data-testid=director-draft-edit]"); await ui.el("[data-testid=inline-draft-input]"); } },
  { id: "control-stopped", group: "Sessions", title: "Failed turn, not the previous reply", setup: controlRoom,
    run: async ui => review(ui, "/here/2.jsonl") },
  { id: "control-remote", group: "Sessions", title: "Opening a chat on the second computer", setup: controlRoom,
    run: async ui => { await openDrawer(ui); await ui.click("[data-testid=session-row][data-session-path='C:/there/1.jsonl']"); await ui.text("Opening on desk-pc"); } },
  // ── Pairing ───────────────────────────────────────────────────────────────
  {
    id: "pair-default", group: "Pairing", title: "Pairing screen", setup: { unpaired: true },
    run: (ui) => ui.text("Connect your computer")
  },
  {
    id: "pair-enter-code", group: "Pairing", title: "Enter code", setup: { unpaired: true },
    run: async (ui) => { await ui.clickText("Enter code", { exact: true }); await ui.el("#pairing-code"); }
  },
  {
    id: "pair-code-prefilled", group: "Pairing", title: "Pairing from a link", note: "#pair= fills the code",
    setup: { unpaired: true, hash: "#pair=483920" },
    run: (ui) => ui.el("#pairing-code")
  },
  {
    id: "pair-android-link", group: "Pairing", title: "Android: confirm a pairing link",
    setup: { unpaired: true, hash: "#pair=483920", ompLocal: PHONE({ mode: "laptop" }) },
    run: async (ui) => { await ui.el('[data-testid="pair-back"]'); await ui.el("#pairing-code"); }
  },
  {
    id: "pair-busy", group: "Pairing", title: "Pairing in progress",
    setup: { unpaired: true, stubs: [{ method: "POST", path: "/api/pair", hang: true }] },
    run: async (ui) => {
      await ui.clickText("Enter code", { exact: true });
      await ui.type("#pairing-code", "483920");
      await ui.clickText("Connect", { exact: true });
      await ui.text("Connecting…");
    }
  },
  {
    id: "pair-error", group: "Pairing", title: "Pairing rejected",
    setup: { unpaired: true, stubs: [{ method: "POST", path: "/api/pair", status: 401, body: { ok: false, error: "That pairing code has expired. Generate a new one on the desktop." } }] },
    run: async (ui) => {
      await ui.clickText("Enter code", { exact: true });
      await ui.type("#pairing-code", "000000");
      await ui.clickText("Connect", { exact: true });
      await ui.el("#pairing-code-error [role='alert']");
    }
  },
  {
    id: "pair-notifications", group: "Pairing", title: "Paired: offer notifications", note: "the last step; a phone that cannot be asked skips it",
    setup: (env) => ({ unpaired: true, hash: "#pair=483920", stubs: [{ method: "POST", path: "/api/pair", body: { ok: true, token: env.token } }], notificationPermission: "default" }),
    run: async (ui) => { await ui.clickText("Connect", { exact: true }); await ui.el("[data-testid='paired-notifications']"); }
  },
  {
    id: "pair-iphone-tab", group: "Pairing", title: "iPhone: Safari tab, before the code is used",
    setup: { unpaired: true, hash: "#pair=483920", userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1" },
    run: (ui) => ui.el("[data-testid='pair-home-screen']")
  },
  {
    id: "pair-lazy-splash", group: "Pairing", title: "Pairing chunk loading", note: "Suspense fallback while the PairScreen chunk is in flight",
    setup: { unpaired: true, hold: [/PairScreen/] },
    run: (ui) => ui.el("main svg")
  },

  // ── Notifications ─────────────────────────────────────────────────────────
  {
    id: "chat-inbox-strip", group: "Notifications", title: "Chat: its own unread notifications",
    note: "only this conversation's question row; its finished reply gets no row (the transcript is the reply) and is read once the chat is seen",
    setup: (env) => ({ hash: env.chatHash(PARTS), stubs: [INBOX_STUB(env)] }),
    run: async (ui) => { await ui.chat(); await openActivity(ui); await ui.el("[data-testid='chat-inbox-row']"); }
  },

  ...[false, true].map(expanded => ({
    id: expanded ? "chat-notifications-expanded" : "chat-notifications-folded", group: "Notifications",
    title: expanded ? "Earlier notifications for this chat" : "One update, two more on demand",
    setup: (env) => {
      const stub = INBOX_STUB(env);
      const row = stub.body.notifications[2];
      stub.body.notifications.push(
        { ...row, notificationId: "daemon-capture-5", tag: "t5", reqId: 5, body: "Include a backoff test?" },
        { ...row, notificationId: "daemon-capture-6", tag: "t6", reqId: 6, body: "Which failures should retry?" },
      );
      return { hash: env.chatHash(PARTS), stubs: [stub] };
    },
    run: async (ui) => {
      await ui.chat();
      await openActivity(ui);
      const more = "[data-testid='chat-inbox-more']";
      await ui.el(more);
      if (expanded) await ui.click(more);
      await ui.el(`${more}[aria-expanded='${expanded}']`);
    },
  })),

  // ── Sessions list ─────────────────────────────────────────────────────────
  {
    id: "sessions-loading", group: "Sessions", title: "Loading skeletons",
    setup: { stubs: [{ method: "GET", path: "/api/sessions", hang: true }] },
    run: async (ui) => { await ui.allChats(); await ui.el("[aria-label='Loading chats']"); }
  },
  { id: "sessions-populated", group: "Sessions", title: "Session drawer", run: (ui) => ui.sessions() },
  {
    id: "sessions-empty", group: "Sessions", title: "No chats yet",
    setup: { stubs: [{ method: "GET", path: "/api/sessions", body: { sessions: [], projects: [] } }] },
    run: async (ui) => { await ui.allChats(); await ui.el("[data-testid='switcher-empty']"); }
  },
  {
    id: "drawer-no-chats", group: "Sessions", title: "Phone drawer: no chats yet",
    setup: { ompLocal: PHONE(), stubs: [{ method: "GET", path: "/api/sessions", body: { sessions: [], projects: [] } }] },
    run: async (ui) => { await openDrawer(ui); await ui.el("[data-testid='switcher-empty']"); await ui.el("[data-testid='switcher-new-chat']"); }
  },
  {
    id: "sessions-offline", group: "Sessions", title: "Couldn't load chats", note: "listing transport failure, nothing cached",
    setup: { stubs: [{ method: "GET", path: "/api/sessions", fail: true }] },
    run: async (ui) => { await ui.allChats(); await ui.el("[data-testid='link-banner']"); }
  },
  {
    id: "sessions-reconnecting", group: "Sessions", title: "Reconnecting with rows", note: "the first listing lands, the next poll cannot reach the computer",
    setup: { ws: { sessions: "fail" }, stubs: [{ method: "GET", path: "/api/sessions", skip: 2, fail: true }, { method: "GET", path: "/api/version", fail: true }] },
    run: async (ui) => { await ui.sessions(); await ui.probeLink(); await ui.el("[data-testid='session-switcher'][data-open] [data-testid='link-banner']"); }
  },
  {
    id: "sessions-running", group: "Sessions", title: "Working row and computer row", note: "one dot beside Working; the part-variants row is open on the computer",
    setup: (env) => ({ stubs: [env.listingStub((r) => r.title?.includes(MAIN) ? { sessionState: undefined, status: "streaming", streaming: true, running: true } : r.title?.includes(PARTS) ? { live: true, ownerPid: 4242 } : null)] }),
    run: async (ui) => {
      await ui.allChats();
      await ui.el("[data-slot='session-status'][data-state='working']");
      await ui.el("[data-slot='session-status'][data-state='on-computer']");
    }
  },
  {
    id: "sessions-status-lines", group: "Sessions", title: "What each chat has to tell", note: "a question, a task of a list, an agent's own words, two replies nobody opened, and read chats one line high",
    setup: (env) => {
      const at = (minutes) => now - minutes * 60_000;
      const working = (title, minutes, activity) => ({ title, status: "streaming", streaming: true, running: true, activeAt: at(0), now: { state: "tool", tool: "bash", label: "cd ~/shop; npm test", since: at(1), turnStartedAt: at(minutes), tools: 14, ...activity } });
      const said = (title, minutes, gist) => ({ title, status: "idle", running: false, activeAt: at(minutes), revision: "2", snippet: gist ? { role: "assistant", text: gist, gist } : null });
      const rows = [
        { ...said("Add rate limits to the API", 14), pendingAsk: { question: "Limit by user or by IP address?", options: ["User", "IP address"] } },
        working("Fix flaky checkout tests", 12, { todo: { text: "Running checkout tests", at: 4, total: 7 } }),
        working("Move billing to the new API", 95, { step: "Moving the invoice client over, then its tests and the last of the callers" }),
        said("Speed up image uploads", 6, "Uploads are 3× faster. All tests pass."), said("Upgrade the database driver", 38, "Two tests still fail, both in search."),
        said("Weekly report script", 95), said("Dark mode for the settings page", 180), said("Clean up old feature flags", 320),
      ];
      const list = env.listing.slice(0, rows.length).map((row, i) => ({ ...row, sessionState: undefined, live: false, snippet: null, ...rows[i] }));
      return {
        stubs: [{ method: "GET", path: "/api/awaiting", body: { ok: true, sessions: [list[0].path] } }, { method: "GET", path: "/api/sessions", body: { sessions: list, projects: [] } }],
        storage: { "omp-appearance": JSON.stringify({ sessionTime: "relative" }), ...Object.fromEntries(list.map(({ path }, i) => [`omp-seen:${path}`, i === 3 || i === 4 ? "r:1" : "r:2"])) },
      };
    },
    run: async (ui) => { await openDrawer(ui); await ui.text("4 of 7"); await ui.text("Uploads are 3× faster. All tests pass."); }
  },
  {
    id: "sessions-two-computers", group: "Sessions", title: "One list for all computers", note: "the chats of another computer stand among these and say where they are; a third computer is off",
    setup: (env) => {
      const at = (minutes) => now - minutes * 60_000;
      const idle = { sessionState: undefined, live: false, snippet: null, status: "idle", running: false, revision: "2" };
      const working = (title, minutes, activity) => ({ title, status: "streaming", streaming: true, running: true, activeAt: at(0), now: { state: "tool", tool: "bash", label: "npm test", since: at(1), turnStartedAt: at(minutes), tools: 14, ...activity } });
      const said = (title, minutes, gist) => ({ title, activeAt: at(minutes), snippet: { role: "assistant", text: gist, gist } });
      const place = (rows, from) => env.listing.slice(0, rows.length).map((row, i) => ({ ...row, ...idle, path: `${from}/${i}.jsonl`, ...rows[i] }));
      const here = place([
        working("Fix flaky checkout tests", 12, { todo: { text: "Running checkout tests", at: 4, total: 7 } }),
        said("Speed up image uploads", 6, "Uploads are 3× faster. All tests pass."), { title: "Weekly report script", activeAt: at(95) }, { title: "Clean up old feature flags", activeAt: at(320) },
      ], "/here");
      const there = place([
        { title: "Installer for the desktop app", activeAt: at(3), pendingAsk: { question: "Sign it with the test certificate?", options: ["Yes", "No"] } },
        working("Port the printer driver", 41, { step: "Comparing the two spoolers" }),
        said("Nightly build is slow", 22, "The build is down from 19 to 7 minutes."), { title: "Registry clean-up", activeAt: at(150) },
      ], "C:/there");
      const url = (name) => `https://${name}.example-tailnet.ts.net/app/`;
      return {
        ompLocal: { ...PHONE({ mode: "laptop", computers: [url("attic"), url("desk-pc"), env.appUrl] }), otherChats: [
          { url: url("desk-pc"), state: "online", sessions: there, awaiting: [there[0].path], seen: Object.fromEntries(there.map(({ path }, i) => [path, i === 2 ? "r:1" : "r:2"])) },
          { url: url("attic"), state: "offline", sessions: [] },
        ] },
        stubs: [{ method: "GET", path: "/api/awaiting", body: { ok: true, sessions: [] } }, { method: "GET", path: "/api/sessions", body: { sessions: here, projects: [] } }],
        storage: { "omp-appearance": JSON.stringify({ sessionTime: "relative" }), ...Object.fromEntries(here.map(({ path }, i) => [`omp-seen:${path}`, i === 1 ? "r:1" : "r:2"])) },
      };
    },
    run: async (ui) => { await openDrawer(ui); await ui.text("Comparing the two spoolers"); await ui.text("attic is offline"); }
  },
  {
    id: "sessions-saved", group: "Sessions", title: "Chats available offline",
    setup: (env) => {
      const url = "https://desk-pc.example-tailnet.ts.net/app/";
      const saved = ["Port the printer driver", "Nightly build is slow"].map((title, i) => ({ title, path: `C:/desk/${i}.jsonl`, activeAt: now - i * 60_000 }));
      return { ompLocal: PHONE({ mode: "laptop", computers: [url, env.appUrl], otherChats: [{ url, state: "offline", seen: { "": { until: Date.now() + 86_400_000, chats: saved } } }] }) };
    },
    run: async (ui) => { await openDrawer(ui); await ui.click("[data-testid='offline-chats']"); await ui.text("Nightly build is slow"); }
  },
  {
    id: "sessions-one-computer", group: "Sessions", title: "The list narrowed to one computer", note: "chosen over the list; the others are a choice away",
    setup: (env) => ({ ompLocal: PHONE({ mode: "laptop", computers: ["https://desk-pc.example-tailnet.ts.net/app/", env.appUrl], shared: { computer: new URL(env.appUrl).origin },
      otherChats: [{ url: "https://desk-pc.example-tailnet.ts.net/app/", state: "online", sessions: [] }] }) }),
    run: async (ui) => { await openDrawer(ui); await ui.click("[data-testid='switcher-computer']"); await ui.el("[data-testid='run-on-switcher-all']"); }
  },
  {
    id: "new-session-two-computers", group: "New session", title: "A new chat, and which computer it is for",
    setup: (env) => ({ ompLocal: PHONE({ mode: "laptop", computers: ["https://desk-pc.example-tailnet.ts.net/app/", env.appUrl] }) }),
    run: async (ui) => { await ui.newSession(); await ui.el("[data-testid='new-session-computer']"); }
  },
  {
    id: "sessions-over-chat", group: "Sessions", title: "NovaSidebar over busy chat", note: "verifies background blur and smoked glass legibility over dense transcript content",
    setup: (env) => ({ hash: env.chatHash("Capture: very long reply"), stubs: [env.listingStub((r) => r.title?.includes(MAIN) ? { sessionState: undefined, status: "streaming", streaming: true, running: true } : null)] }),
    run: async (ui) => {
      await ui.chat();
      await openDrawer(ui);
      await ui.el("[data-slot='session-status'][data-state='working']");
    }
  },
  {
    id: "sessions-project-sheet", group: "Sessions", title: "All projects page",
    run: async (ui) => { await openDrawer(ui); await ui.click("[data-testid='switcher-projects']"); await ui.el("[data-testid='projects-list'] [data-testid='project-row']"); }
  },
  {
    id: "sessions-project-filter", group: "Sessions", title: "Filtered to one project",
    run: async (ui) => { await openDrawer(ui); await ui.click("[data-testid='switcher-project']"); await ui.el("[data-testid='project-new-chat']"); await ui.sessions(); }
  },
  {
    id: "sessions-needs-reply", group: "Sessions", title: "Needs you row", note: "awaiting + pendingAsk: glyph and question preview",
    setup: (env) => ({
      stubs: [
        { method: "GET", path: "/api/awaiting", body: { ok: true, sessions: [env.path(MAIN)] } },
        env.listingStub((r) => r.title?.includes(MAIN) ? { pendingAsk: { question: "Mirror the pool fix into the webhook client?", options: ["Yes, same change", "No, leave webhooks", "Show me the diff first"] } } : null),
      ]
    }),
    run: async (ui) => { await ui.allChats(); await ui.el("[data-testid='session-row'][data-state='needs-you']"); }
  },
  {
    id: "sessions-answer-sheet", group: "Sessions", title: "Answer sheet", note: "a tap on a Needs you row answers in place, with all of the question",
    setup: (env) => ({
      stubs: [
        { method: "GET", path: "/api/awaiting", body: { ok: true, sessions: [env.path(MAIN)] } },
        { method: "GET", path: "/api/ask", body: { ok: true, session: env.path(MAIN), requests: [{ id: "d1", method: "ask", ...ASKS.debugging }], asked: null } },
        env.listingStub((r) => r.title?.includes(MAIN) ? { pendingAsk: { question: "Mirror the pool fix into the webhook client?", options: ["Yes, same change", "No, leave webhooks", "Show me the diff first"] } } : null),
      ]
    }),
    run: async (ui) => { await ui.allChats(); await ui.click("[data-testid='session-row'][data-state='needs-you']"); await ui.el("[data-testid='extension-dialog'] [data-testid='ask-form']"); }
  },
  {
    id: "sessions-live-desktop", group: "Sessions", title: "On computer",
    setup: (env) => ({ stubs: [env.listingStub((r) => r.title?.includes("tsconfig") ? { live: true, ownerPid: 4242 } : null)] }),
    run: async (ui) => { await ui.allChats(); await ui.el("[data-slot='session-status'][data-state='on-computer']"); }
  },
  {
    id: "sessions-unread", group: "Sessions", title: "Unread replies", note: "seen revision older than the listing's: rows get the unread dot, not Needs you",
    setup: (env) => ({ stubs: [env.listingStub(() => ({ revision: "2" }))], storage: Object.fromEntries(env.listing.map((r) => [`omp-seen:${r.path}`, "r:1"])) }),
    run: async (ui) => { await ui.allChats(); await ui.el("[data-slot='session-status'][data-state='unread']"); }
  },
  {
    id: "sessions-pinned", group: "Sessions", title: "Pinned chats",
    run: async (ui) => { await openDrawer(ui); await pinRow(ui, 3); await pinRow(ui, 2); await ui.el("[data-testid='switcher-sessions'] section[aria-label='Pinned'] [data-testid='session-row']"); }
  },
  {
    id: "sessions-search", group: "Sessions", title: "Search: titles and messages",
    // Title (`?q=`) and message (/api/search) results land independently; wait
    // for both so the shot never catches one group alone.
    run: async (ui) => {
      await ui.sessions();
      await ui.click("[data-testid='switcher-search-toggle']");
      const messages = ui.page.waitForResponse((r) => r.url().includes("/api/search?"));
      await ui.type("[data-testid='session-search']", "undici");
      await messages;
      await ui.el("[data-testid='message-results']");
    }
  },
  {
    id: "sessions-search-empty", group: "Sessions", title: "Search matches nothing",
    run: async (ui) => { await ui.sessions(); await ui.click("[data-testid='switcher-search-toggle']"); await ui.type("[data-testid='session-search']", "zzqx-nothing"); await ui.el("[data-testid='empty-no-search']"); }
  },
  {
    id: "sessions-search-error", group: "Sessions", title: "Search failed",
    setup: { stubs: [{ method: "GET", path: "/api/sessions", query: "q=", status: 500, body: { ok: false, error: "index unavailable" } }] },
    run: async (ui) => { await ui.sessions(); await ui.click("[data-testid='switcher-search-toggle']"); await ui.type("[data-testid='session-search']", "alpha"); await ui.el("[data-testid='search-error']"); }
  },
  {
    id: "sessions-messages-searching", group: "Sessions", title: "Message search in flight",
    setup: { stubs: [{ method: "GET", path: "/api/search", hang: true }] },
    run: async (ui) => { await ui.sessions(); await ui.click("[data-testid='switcher-search-toggle']"); await ui.type("[data-testid='session-search']", "undici"); await ui.el("[data-testid='message-search-loading']"); }
  },
  {
    id: "sessions-actions-sheet", group: "Sessions", title: "Chat actions",
    run: async (ui) => { await ui.sessions(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']"); await ui.click("[data-testid='drawer-action-more']"); await ui.el("[data-testid='action-sheet']"); }
  },
  {
    id: "sessions-actions-working", group: "Sessions", title: "Chat actions: working (Stop)",
    setup: (env) => ({ stubs: [env.listingStub((r) => r.title?.includes(MAIN) ? { sessionState: undefined, status: "streaming", streaming: true, running: true } : null)] }),
    run: async (ui) => { await ui.allChats(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row'][data-state='working']"); await ui.click("[data-testid='drawer-action-more']"); await ui.el("[data-testid='action-stop']"); }
  },
  {
    id: "sessions-rename", group: "Sessions", title: "Rename chat",
    run: async (ui) => { await ui.sessions(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']"); await ui.click("[data-testid='drawer-action-rename']"); await ui.el("[data-testid='rename-input']"); }
  },
  {
    id: "sessions-rename-error", group: "Sessions", title: "Rename refused",
    setup: { stubs: [{ method: "POST", path: "/api/rpc", rpc: "set_session_name", body: { ok: false, error: "This session is open in a desktop terminal.", code: "session_owned_by_terminal" } }] },
    run: async (ui) => {
      await ui.sessions(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']"); await ui.click("[data-testid='drawer-action-rename']");
      await ui.click("[data-testid='rename-input']");
      await ui.page.keyboard.down("Control"); await ui.page.keyboard.press("KeyA"); await ui.page.keyboard.up("Control");
      await ui.page.keyboard.type("Payments retry fix"); await ui.click("[data-testid='rename-save']");
      await ui.el("[role='alert'], [data-slot='app-banner']");
    }
  },
  {
    id: "sessions-rename-empty", group: "Sessions", title: "Rename: empty name", note: "Save is disabled rather than raising an error after the tap",
    run: async (ui) => {
      await ui.sessions(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']"); await ui.click("[data-testid='drawer-action-rename']");
      await ui.click("[data-testid='rename-input']");
      await ui.page.keyboard.down("Control"); await ui.page.keyboard.press("KeyA"); await ui.page.keyboard.up("Control");
      await ui.page.keyboard.press("Backspace");
      await ui.el("[data-testid='rename-save']:disabled");
    }
  },
  {
    id: "sessions-change-model", group: "Sessions", title: "Change model from the list",
    run: async (ui) => { await ui.sessions(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']"); await ui.click("[data-testid='drawer-action-more']"); await ui.click("[data-testid='action-change-model']"); await ui.el("[data-testid='model-item']"); }
  },
  {
    id: "sessions-delete-undo", group: "Sessions", title: "Deleted, with Undo",
    run: async (ui) => { await ui.sessions(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']"); await ui.click("[data-testid='drawer-action-delete']"); await ui.el("[role='status']"); }
  },
  {
    id: "update-banner", group: "Sessions", title: "Update available banner", note: "heartbeat names a different release",
    run: async (ui) => {
      await ui.sessions(); await ui.socket("sessions");
      await ui.frames("sessions", [{ type: "hb", v: "capture-newer-release", ...PROTOCOL }]);
      await ui.text("A new version is ready");
    }
  },
  {
    id: "protocol-banner", group: "Sessions", title: "Server protocol too old", note: "heartbeat protocolVersion below the client's",
    run: async (ui) => {
      await ui.sessions(); await ui.socket("sessions");
      await ui.frames("sessions", [{ type: "hb", v: "capture-old-release", protocolVersion: 1, minClientProtocolVersion: 1 }]);
      await ui.text("Update omp-pulse on your computer");
    }
  },

  // ── New session ───────────────────────────────────────────────────────────
  {
    id: "new-session", group: "New session", title: "New session (defaults)",
    run: async (ui) => { await ui.newSession(); await ui.el("[data-testid='new-session-screen']"); }
  },
  {
    id: "new-session-focused", group: "New session", title: "Describe a task above the keyboard",
    run: async (ui) => {
      await ui.newSession();
      await ui.click("[data-testid='new-session-input']");
      await ui.page.setViewport({ ...ui.page.viewport(), height: 484 });
    }
  },
  {
    id: "new-session-projects", group: "New session", title: "Project sheet",
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-project']"); await ui.el("[data-testid='project-row']"); }
  },
  {
    id: "new-session-folders", group: "New session", title: "Folder browser",
    setup: { stubs: [{ method: "GET", path: "/api/browse", body: DIRS(5) }] },
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-project']"); await ui.click("[data-testid='project-other-folder']"); await ui.el("[data-testid='dir-row']"); }
  },
  {
    id: "new-session-folders-loading", group: "New session", title: "Folder browser loading",
    setup: { stubs: [{ method: "GET", path: "/api/browse", hang: true }] },
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-project']"); await ui.click("[data-testid='project-other-folder']"); await ui.el("[data-testid='project-sheet']"); }
  },
  {
    id: "new-session-filter-empty", group: "New session", title: "Folder filter: no match",
    setup: { stubs: [{ method: "GET", path: "/api/browse", body: DIRS(10) }] },
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-project']"); await ui.click("[data-testid='project-other-folder']"); await ui.type("[data-testid='folder-filter']", "zzqx"); await ui.text("No results"); }
  },
  {
    id: "new-session-no-subdirs", group: "New session", title: "No folders here",
    setup: { stubs: [{ method: "GET", path: "/api/browse", body: { ok: true, path: "/tmp/omp-ux-cwd/empty", parent: "/tmp/omp-ux-cwd", dirs: [] } }] },
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-project']"); await ui.click("[data-testid='project-other-folder']"); await ui.text("No folders here"); }
  },
  {
    id: "new-session-folder-error", group: "New session", title: "Folder browser failed",
    setup: { stubs: [{ method: "GET", path: "/api/browse", status: 500, body: { ok: false, error: "permission denied reading /tmp/omp-ux-cwd" } }] },
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-project']"); await ui.click("[data-testid='project-other-folder']"); await ui.el("[role='alert']"); }
  },
  {
    id: "new-session-model", group: "New session", title: "Model picker (unsaved choice)",
    run: async (ui) => { await ui.newSession(); await ui.click("[data-testid='new-session-model']"); await ui.el("[data-testid='model-item']"); }
  },
  {
    id: "new-session-model-speed", group: "New session", title: "New chat: model speed before sending",
    setup: {
      stubs: [
        {
          method: "GET", path: "/api/omp/models", body: {
            ok: true, models: [
              {
                provider: "openai-codex", id: "gpt-5.5", name: "GPT-5.5", reasoning: true,
                thinking: { efforts: ["low", "medium", "high"] }, speedChoices: ["std", "fast", "slow", "ultrafast"]
              },
            ]
          }
        },
        { method: "GET", path: "/api/model-usage", body: { ok: true, models: ["openai-codex/gpt-5.5"] } },
      ]
    },
    run: async (ui) => {
      await ui.newSession(); await ui.click("[data-testid='new-session-model']");
      await ui.click("[data-testid='model-speed']"); await ui.el("[data-testid='model-speed-fast']");
    }
  },
  {
    id: "new-session-plus", group: "New session", title: "New chat: composer actions",
    run: async (ui) => {
      await ui.newSession(); await ui.click("[data-testid='composer-plus-btn']");
      await ui.el("[data-testid='composer-plus-sheet'] [data-testid='composer-commands']");
    }
  },
  {
    id: "new-session-commands", group: "New session", title: "New chat: browse project commands",
    run: async (ui) => {
      await ui.newSession(); await ui.click("[data-testid='composer-plus-btn']");
      await ui.click("[data-testid='composer-commands']"); await ui.el("[data-testid='command-palette'] [data-testid='command-row']");
    }
  },
  {
    id: "new-session-creating", group: "New session", title: "Starting session",
    setup: { stubs: [{ method: "POST", path: "/api/new", hang: true }] },
    run: async (ui) => { await ui.newSession(); await ui.type("[data-testid='new-session-input']", "Fix the flaky test"); await ui.click("[data-testid='new-session-send']"); }
  },
  {
    id: "new-session-error", group: "New session", title: "Start failed",
    setup: { stubs: [{ method: "POST", path: "/api/new", status: 400, body: { ok: false, error: "invalid cwd" } }] },
    run: async (ui) => { await ui.newSession(); await ui.type("[data-testid='new-session-input']", "Fix the flaky test"); await ui.click("[data-testid='new-session-send']"); await ui.el("[data-testid='new-session-error']"); }
  },

  // ── Settings ──────────────────────────────────────────────────────────────
  { id: "settings", group: "Settings", title: "Settings (browser)", run: openSettings },
  {
    id: "settings-bottom", group: "Settings", title: "Settings scrolled to the end",
    run: async (ui) => { await openSettings(ui); await ui.revealText("Clear saved copies"); }
  },
  {
    id: "settings-push-denied", group: "Settings", title: "Push blocked by the browser", setup: { notificationPermission: "denied" },
    run: async (ui) => { await openSettingsRow(ui, "Notifications", "notifications"); await ui.text("Allow them in your browser"); }
  },
  {
    id: "settings-appearance", group: "Settings", title: "Appearance",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-appearance']"); await ui.el("[data-settings-page='appearance'] [data-testid='appearance-preview']"); }
  },
  {
    id: "settings-appearance-colour", group: "Settings", title: "Appearance: Coloured markdown on",
    setup: { storage: { "omp-appearance": JSON.stringify({ colourMarkdown: true }) } },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-appearance']"); await ui.el("[data-testid='appearance-colour-markdown']"); }
  },
  {
    id: "chat-markdown-coloured", group: "Chat", title: "Coloured markdown: heading, bold, inline code, table",
    setup: (env) => ({ hash: env.chatHash(MAIN), storage: { "omp-appearance": JSON.stringify({ colourMarkdown: true }) } }),
    run: async (ui) => { await ui.chat(); await toTop(ui, "What I found"); }
  },
  {
    id: "chat-workspace-image", group: "Chat", title: "A project-relative image tag renders in the reply",
    setup: (env) => ({ hash: env.chatHash("Capture: workspace image embed") }),
    run: async (ui) => {
      await ui.chat();
      await ui.page.waitForFunction(() => document.querySelector('img[alt="Proposed colour palette"]')?.naturalWidth === 480);
    }
  },
  {
    id: "chat-workspace-image-remote", group: "Chat", title: "An unreachable remote image can be saved from its host",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", streamingFrames([{ type: "text", text: "The companion mockup is on the design computer:\n\n![Light mockup](https://design-review.invalid/light.png)" }]));
      await ui.el("[data-testid='image-save']");
      await ui.el("[data-image-state='remote-failed']");
    }
  },
  {
    id: "chat-markdown-svg", group: "Chat", title: "A closed ```svg fence previews; an open one stays source",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", streamingFrames([{ type: "text", text: `The flow:\n\n\`\`\`svg\n${CAPTURE_SVG}\`\`\`\n\nAnd the next one, still arriving:\n\n\`\`\`svg\n<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">` }]));
      await ui.el("[data-testid='svg-fence-preview'] img");
      await ui.page.waitForFunction(() => document.querySelector("[data-testid='svg-fence-preview'] img")?.naturalWidth > 0);
    }
  },
  // The whole reply is taller than the screen: dark shows its first half, light its end.
  ...["dark", "light"].flatMap((theme) => [["blocks", RICH_BLOCKS, "[data-rich='stats']"], ["charts", RICH_CHARTS, "[data-testid='table-chart']"]].map(([part, text, ready]) => ({
    id: `chat-rich-${part}-${theme}`, group: "Chat", title: `Rich reply (${part}), ${theme}`,
    setup: (env) => ({ hash: env.chatHash(MAIN), ...(theme === "light" ? { storage: { "omp-appearance": JSON.stringify({ background: "light" }) } } : {}) }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", streamingFrames([{ type: "text", text: theme === "dark" ? text.split("\n\n:::cards")[0] : text }]));
      await ui.el(ready);
    }
  }))),
  {
    id: "composer-pdf-attached", group: "Composer", title: "A PDF saved on the computer and referenced by the draft",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [{ method: "POST", path: "/api/attachment", body: { ok: true, name: "Building report.pdf" } }] }),
    run: async (ui) => {
      await ui.chat();
      const input = await ui.page.waitForSelector("input[type=file]:not([accept])");
      await input.evaluate((el) => {
        const files = new DataTransfer();
        files.items.add(new File(["%PDF-1.7"], "Building report.pdf", { type: "application/pdf" }));
        el.files = files.files;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await ui.text("Building report.pdf");
    }
  },
  {
    id: "chat-daylight-light", group: "Chat", title: "Daylight Light theme: conversation, header and composer",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), storage: { "omp-appearance": JSON.stringify({ background: "light" }) } }),
    run: async (ui) => { await ui.chat(); }
  },
  {
    id: "session-settings-daylight-light", group: "Session sheets", title: "Daylight Light theme: Chat settings sheet",
    setup: (env) => ({ hash: env.chatHash(MAIN), storage: { "omp-appearance": JSON.stringify({ background: "light" }) } }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.el("[data-testid='session-settings-sheet']"); }
  },
  {
    id: "settings-appearance-larger", group: "Settings", title: "Appearance: Larger, compact",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-appearance']"); await ui.clickText("Text", { within: "[data-testid='appearance-tabs']", exact: true }); await ui.clickText("Larger", { within: "[data-testid='appearance-text-size']", exact: true }); await ui.click("[data-testid='appearance-density']"); await ui.click("[data-testid='appearance-density-compact']"); await ui.text("Reset appearance"); }
  },
  {
    id: "settings-computer", group: "Settings", title: "Computer",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES }] },
    run: openComputer
  },
  {
    id: "settings-about", group: "Settings", title: "About",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-about']"); await ui.text("Status"); }
  },
  {
    id: "settings-update", group: "Settings", title: "Update available", embeddedOnly: true,
    setup: { stubs: [{ method: "GET", path: "/api/version", body: { ok: true, version: "capture-newer", releaseId: "capture-newer", ...PROTOCOL } }] },
    run: async (ui) => {
      await openSettings(ui); await ui.click("[data-testid='settings-about']"); await ui.text("App build");
      const developmentBuild = await ui.page.$eval("[data-settings-page='about']", (el) => /App build\s*dev/.test(el.textContent));
      if (developmentBuild) throw new Error("Embedded app build is dev; Settings deliberately suppresses Update available for development builds");
      await ui.text("Update available");
    }
  },
  {
    id: "settings-diagnostics", group: "Settings", title: "Diagnostics",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-diagnostics']"); await ui.el("[data-testid='connection-health']"); }
  },
  {
    id: "settings-diagnostics-technical", group: "Settings", title: "Diagnostics: technical details",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-diagnostics']"); await ui.click("[data-testid='diagnostics-technical']"); await ui.el("[data-testid='diagnostics-details']"); }
  },
  {
    id: "settings-diagnostics-loading", group: "Settings", title: "Diagnostics loading",
    setup: { stubs: [{ method: "GET", path: "/api/health", hang: true }] },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-diagnostics']"); await ui.text("Checking"); await ui.revealText("Checking"); }
  },
  {
    id: "settings-diagnostics-error", group: "Settings", title: "Diagnostics failed",
    setup: { stubs: [{ method: "GET", path: "/api/health", status: 503, body: { ok: false, error: "health probe timed out" } }] },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-diagnostics']"); await ui.el("[data-testid='connection-health'] [role='alert'], [role='alert']"); }
  },
  {
    id: "settings-diagnostics-credentials", group: "Settings", title: "Diagnostics: credential override",
    setup: { stubs: [{ method: "GET", path: "/api/health", body: { ok: true, observedAt: now, releaseId: "build", protocolVersion: 1, minClientProtocolVersion: 1, credentials: { environmentKeys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], brokerEnvironmentConfigured: true, effectiveSource: "environment" }, session: null } }] },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-diagnostics']"); await ui.click("[data-testid='diagnostics-technical']"); await ui.revealText("ANTHROPIC_API_KEY"); }
  },
  {
    id: "settings-clear-cache", group: "Settings", title: "Confirm: clear cached conversations",
    run: async (ui) => { await openSettings(ui); await ui.clickText("Clear saved copies"); await ui.text("Clear saved copies?"); }
  },
  {
    id: "settings-forget", group: "Settings", title: "Confirm: forget pairing",
    run: async (ui) => { await openSettings(ui); await ui.clickText("Unpair this phone"); await ui.text("Unpair this phone?"); }
  },
  // Android phone mode: the controls are grouped under "Run on this phone", with no PC pairing and an obvious Stop.
  {
    id: "settings-phone", group: "Settings", title: "Settings (Android, running on this phone)", setup: { ompLocal: PHONE() },
    run: async (ui) => { await openSettings(ui); await ui.el("[data-testid='settings-stop-phone']"); }
  },
  {
    id: "settings-phone-stop", group: "Settings", title: "Confirm: stop phone mode", setup: { ompLocal: PHONE() },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-stop-phone']"); await ui.text("Stop phone mode?"); }
  },
  {
    id: "settings-phone-device-access", group: "Settings", title: "Device access (Android, running on this phone)", setup: {
      ompLocal: PHONE(),
      stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES }]
    },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-device-access']"); await ui.el("[data-settings-page='computer']"); }
  },
  // The chooser after Stop phone mode: the runtime is installed, so it offers to resume instead of setting up again.
  {
    id: "onboarding-phone-stopped", group: "Settings", title: "Welcome after stopping phone mode",
    setup: { ompLocal: PHONE({ mode: "unset", installed: true }) },
    run: async (ui) => { await ui.text("Phone mode is off"); await ui.el("[data-testid='onboarding-phone']"); }
  },
  {
    id: "onboarding-phone-saved-computers", group: "Settings", title: "Phone mode off: continue on a saved computer",
    setup: { ompLocal: PHONE({ mode: "unset", computers: ["https://studio.example-tailnet.ts.net/app/", "https://desk.example-tailnet.ts.net/app/"], computerStatus: { "https://studio.example-tailnet.ts.net/app/": "online", "https://desk.example-tailnet.ts.net/app/": "offline" } }) },
    run: async (ui) => { await ui.el("[data-testid='onboarding-computer-list']"); await ui.text("Online"); await ui.text("Offline"); }
  },
  {
    id: "onboarding-phone-computers-checking", group: "Settings", title: "Phone mode off: checking saved computers",
    setup: { ompLocal: PHONE({ mode: "unset", computers: ["https://studio.example-tailnet.ts.net/app/", "https://desk.example-tailnet.ts.net/app/"], computerStatus: { "https://studio.example-tailnet.ts.net/app/": "checking", "https://desk.example-tailnet.ts.net/app/": "checking" } }) },
    run: async (ui) => { await ui.el("[data-testid='onboarding-computer-list']"); await ui.text("Checking"); }
  },
  // First run: "Run on this phone" tapped, the runtime still downloading and unpacking.
  {
    id: "onboarding-phone-setting-up", group: "Settings", title: "First run: setting up omp on this phone",
    setup: { ompLocal: PHONE({ mode: "unset", installed: false, phase: "installing", progress: 42, message: "Installing omp", downloadBytes: 180_000_000 }) },
    run: async (ui) => { await ui.click("[data-testid='onboarding-phone']"); await ui.text("Setting up omp"); await ui.text("42%"); }
  },
  // Android run mode: a phone running omp itself, no computer connected yet.
  {
    id: "settings-run-on-connect", group: "Settings", title: "Run on › Computer: connect by scanning",
    setup: { ompLocal: { mode: "phone", phase: "ready", supported: true, laptopUrl: null, downloadBytes: 0, progress: -1, message: "", error: null, ompVersion: "capture" } },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-run-on']"); await ui.clickText("Computer", { within: "[data-testid='run-on']", exact: true }); await ui.el("[data-testid='connect-computer']"); }
  },
  {
    id: "sessions-run-on-switcher", group: "Settings", title: "Drawer: switch between phone and computers",
    setup: { ompLocal: { mode: "laptop", phase: "ready", supported: true, installed: true, laptopUrl: "https://studio.example-tailnet.ts.net/app/", computers: ["https://studio.example-tailnet.ts.net/app/", "https://desk.example-tailnet.ts.net/app/"], downloadBytes: 0, progress: -1, message: "", error: null, ompVersion: "capture" } },
    run: async (ui) => { await openDrawer(ui); await ui.click("[data-testid='switcher-computer']"); await ui.el("[data-testid='run-on-switcher-sheet'] [data-testid='run-on-switcher-option']"); }
  },

  // ── Device access (Settings › Computer) ───────────────────────────────────
  {
    id: "devices-loading", group: "Device access", title: "Paired devices loading",
    // The bootstrap answers for the device too, so both have to wait.
    setup: { stubs: [{ method: "GET", path: "/api/device", hang: true }, { method: "GET", path: "/api/bootstrap", hang: true }] },
    run: async (ui) => { await openComputer(ui); await ui.el("[data-testid='device-access'] [aria-busy='true']"); }
  },
  {
    id: "devices-error", group: "Device access", title: "Paired devices failed",
    setup: { stubs: [{ method: "GET", path: "/api/device", status: 500, body: { ok: false, error: "device registry unavailable" } }] },
    run: async (ui) => { await openComputer(ui); await ui.el("[data-testid='device-access-error']"); }
  },
  {
    id: "devices-admin", group: "Device access", title: "Admin: all devices",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES }] },
    run: async (ui) => { await openComputer(ui); const el = await ui.el("[data-testid='paired-device'][data-device-id='phone-3']"); await el.scrollIntoView(); }
  },
  {
    id: "devices-read-only", group: "Device access", title: "Read-only device",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: { device: { id: "phone-2", name: "Work iPad", role: "read", lastSeenAt: now } } }] },
    run: async (ui) => { await openComputer(ui); const el = await ui.el("[data-testid='device-access']"); await el.scrollIntoView(); }
  },
  {
    id: "devices-pair-dialog", group: "Device access", title: "Pair another device",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES }] },
    run: async (ui) => { await openComputer(ui); await ui.click("[data-testid='pair-another-device']"); await ui.el("#new-device-name"); }
  },
  {
    id: "devices-pairing-code", group: "Device access", title: "Pairing code issued (QR)",
    setup: {
      stubs: [
        { method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES },
        { method: "POST", path: "/api/devices/pairing-codes", body: { ok: true, code: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", expiresAt: now + 5 * 60_000 } },
      ]
    },
    run: async (ui) => { await openComputer(ui); await ui.click("[data-testid='pair-another-device']"); await ui.type("#new-device-name", "Tablet"); await ui.clickText("Create pairing code", { exact: true }); await ui.el("[data-testid='pairing-qr']"); }
  },
  {
    id: "devices-pairing-code-typed", group: "Device access", title: "Pairing code: typed fallback expanded",
    setup: {
      stubs: [
        { method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES },
        { method: "POST", path: "/api/devices/pairing-codes", body: { ok: true, code: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", expiresAt: now + 5 * 60_000 } },
      ]
    },
    run: async (ui) => { await openComputer(ui); await ui.click("[data-testid='pair-another-device']"); await ui.clickText("Create pairing code", { exact: true }); await ui.clickText("Show code"); await ui.el("[data-testid='pairing-code']"); }
  },
  {
    id: "devices-revoke", group: "Device access", title: "Confirm: remove device",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/devices", body: DEVICES }] },
    run: async (ui) => { await openComputer(ui); await ui.click("[data-device-id='phone-2'] [data-testid='remove-device']"); await ui.text("Remove Work iPad?"); }
  },

  // ── Conversation ──────────────────────────────────────────────────────────
  {
    id: "chat-lazy-splash", group: "Chat", title: "Chat chunk loading",
    setup: (env) => ({ hash: env.chatHash(MAIN), hold: [/ChatScreen/] }),
    run: (ui) => ui.el("main[aria-label='Loading chat']")
  },
  {
    id: "chat-opening", group: "Chat", title: "Opening a session",
    setup: (env) => ({ hash: env.chatHash(MAIN), ws: { chat: "hang" }, stubs: [{ method: "GET", path: "/api/history", hang: true }] }),
    run: (ui) => ui.text("Opening")
  },
  { id: "chat", group: "Chat", title: "Transcript (latest)", setup: (env) => ({ hash: env.chatHash(MAIN) }), run: (ui) => ui.chat() },
  {
    id: "chat-top", group: "Chat", title: "Transcript scrolled to the top", note: "reaching the top pages the previous turns in and re-anchors",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await ui.scroll(".chat-scroll", 0); }
  },
  {
    id: "chat-load-earlier-loading", group: "Chat", title: "Loading earlier turns",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [{ method: "GET", path: "/api/history", query: "before=", hang: true }] }),
    // Reaching the top arms the next page by itself; the stub holds it in flight.
    run: async (ui) => { await ui.chat(); await ui.scroll(".chat-scroll", 0); await ui.text("Loading earlier messages"); }
  },
  {
    id: "chat-empty", group: "Chat", title: "Empty conversation", setup: (env) => ({ hash: env.chatHash("Capture: empty conversation") }),
    run: async (ui) => { await ui.el("[data-testid='chat-empty']"); await ui.text("What should we work on?"); }
  },
  { id: "chat-short", group: "Chat", title: "Short exchange", setup: (env) => ({ hash: env.chatHash("tsconfig") }), run: (ui) => ui.chat() },
  {
    id: "chat-empty-focused", group: "Chat", title: "Writing the first message above the keyboard",
    setup: env => ({ hash: env.chatHash("Capture: empty conversation") }),
    run: async ui => {
      await ui.el("[data-testid='chat-empty']");
      await ui.click("[data-testid='composer-input']");
      await ui.page.setViewport({ ...ui.page.viewport(), height: 484 });
    }
  },
  {
    id: "chat-header-long-title", group: "Chat", title: "Header: long title", note: "one 56px row: the title truncates over its project, between the buttons",
    setup: (env) => ({ hash: env.chatHash("p99 latency") }),
    run: async (ui) => { await ui.chat(); await ui.page.waitForFunction(() => document.querySelector("[data-testid='chat-heading']")?.textContent.includes("p99")); }
  },
  {
    id: "chat-thinking-expanded", group: "Chat", title: "Reasoning expanded",
    setup: (env) => ({ hash: env.chatHash("p99 latency") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='turn-work-title'], [data-testid='thought-toggle']"); await ui.text("excludes queueing"); }
  },
  {
    id: "chat-tool-error", group: "Chat", title: "Failed tool call", setup: (env) => ({ hash: env.chatHash("CI is red") }),
    run: async (ui) => { await ui.chat(); await ui.text("Failed"); }
  },
  {
    id: "chat-tool-error-expanded", group: "Chat", title: "Failed tool call expanded", setup: (env) => ({ hash: env.chatHash("CI is red") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='turn-work-title']"); await ui.click("[data-testid='tool-row'][data-state='error']"); await ui.el("[data-testid='work-step-detail']"); }
  },
  {
    id: "chat-parts", group: "Chat", title: "Error turn and unfinished tool", note: "provider error message and an unresolved historical bash call",
    setup: (env) => ({ hash: env.chatHash(PARTS) }), run: async (ui) => { await ui.chat(); await ui.revealText("Half an answer"); await ui.el("[data-testid='turn-footer']"); }
  },
  {
    id: "chat-markers", group: "Chat", title: "Markers and day separator",
    setup: (env) => ({ hash: env.chatHash(PARTS) }),
    run: async (ui) => { await ui.chat(); await ui.scroll(".chat-scroll", 0); await ui.text("compacted"); }
  },
  {
    id: "chat-code-inline", group: "Chat", title: "Long code in a reply",
    setup: (env) => ({ hash: env.chatHash("Capture: source example") }),
    run: async (ui) => {
      await ui.chat();
      await ui.el("[data-testid='expand-reply-code']");
      // The camera can correct a bad landing to take a useful shot. Here the
      // landing itself is the regression: the long fence must not need help.
      if (ui.warnings.length) throw new Error(ui.warnings.join("; "));
    }
  },
  {
    id: "chat-code-reader", group: "Chat", title: "Read a code sample full screen with line wrapping",
    setup: (env) => ({ hash: env.chatHash("Capture: source example") }),
    run: async (ui) => {
      await ui.chat();
      await ui.click("[data-testid='expand-reply-code']");
      await ui.el("[data-testid='reply-code-reader']");
      await ui.click("[data-testid='code-reader-wrap']");
    }
  },
  {
    id: "chat-code-quote", group: "Chat", title: "Ask about selected code without copying the gutter",
    setup: (env) => ({ hash: env.chatHash("Capture: source example") }),
    run: async (ui) => {
      await ui.chat();
      await ui.click("[data-testid='expand-reply-code']");
      await ui.el("[data-testid='reply-code-reader']");
      await ui.page.evaluate(() => {
        const rows = document.querySelectorAll("[data-testid='reader-line']");
        const range = document.createRange();
        range.setStartBefore(rows[6]);
        range.setEndAfter(rows[7]);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
      });
      await ui.click("[data-testid='reply-code-reader'] [data-testid='quote-selection']");
      await ui.click("[data-testid='compact-reference-details']");
      const quote = await ui.el("[data-testid='compact-reference-text']");
      if (await quote.evaluate(el => el.textContent.trim()) !== "const maxAttempts = 3;\nconst transient = new Set([429, 502, 503, 504]);") {
        throw new Error("Selected code differs from the original two lines");
      }
    }
  },
  {
    id: "chat-quote-selection", group: "Chat", title: "Select part of a reply",
    setup: (env) => ({ hash: env.chatHash("Capture: recorded changes") }), run: selectReply
  },
  {
    id: "chat-quote-draft", group: "Chat", title: "Ask about a passage",
    setup: (env) => ({ hash: env.chatHash("Capture: recorded changes") }),
    run: async (ui) => {
      await selectReply(ui);
      await ui.page.tap("[data-testid='quote-selection']");
      await ui.el("[data-testid='compact-reference-row']");
      await ui.page.keyboard.type("What if the payment went through?");
    }
  },
  {
    id: "chat-review-changes", group: "Chat", title: "Review the recorded changes in a reply",
    setup: (env) => ({ hash: env.chatHash("Capture: recorded changes") }),
    run: async (ui) => {
      await reviewEdits(ui);
      await ui.click("[aria-label='Next change']");
      await ui.text("2 of 3");
    }
  },
  {
    id: "chat-review-find", group: "Chat", title: "Find in recorded changes",
    setup: (env) => ({ hash: env.chatHash("Capture: recorded changes") }),
    run: async (ui) => {
      await reviewEdits(ui);
      await ui.click("[data-testid='code-reader-find-toggle']");
      await ui.page.type("[data-testid='code-reader-find-input']", "attempts");
      await ui.text("1/2");
    }
  },
  {
    id: "chat-review-quote", group: "Chat", title: "Check a quoted change before sending",
    setup: (env) => ({ hash: env.chatHash("Capture: recorded changes") }),
    run: async (ui) => {
      await reviewEdits(ui);
      await ui.click("[data-testid='quote-change']");
      await ui.click("[data-testid='compact-reference-details']");
      await ui.text("Quoted change");
    }
  },
  {
    id: "chat-diff-expanded", group: "Chat", title: "Diff expanded",
    setup: (env) => ({ hash: env.chatHash(PARTS) }),
    run: async (ui) => {
      await ui.chat();
      await ui.page.$$eval("[data-testid='turn-work-title'][aria-expanded='false']", (buttons) => buttons.forEach((button) => button.click()));
      await ui.click("[data-testid='work-step'][data-category='edit'] [data-testid='tool-row']");
      await ui.el("[data-testid='work-step-detail']"); await ui.click("[data-testid='show-all']");
      await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid='work-step-detail'] [data-testid='diff-line']").length > 200);
    }
  },
  {
    id: "chat-long-reply", group: "Chat", title: "Very long reply (collapsed)", setup: (env) => ({ hash: env.chatHash("Capture: very long reply") }),
    run: async (ui) => { await ui.chat(); await ui.text("Read more"); }
  },
  {
    id: "chat-image-viewer", group: "Chat", title: "Image viewer",
    setup: (env) => ({ hash: env.chatHash("Capture: image reply") }),
    run: async (ui) => { await ui.chat(); await ui.click("button[aria-label^='Open image']"); await ui.el("[data-testid='image-viewer-stage']"); }
  },
  {
    id: "chat-compare", group: "Chat", title: "Before and after",
    setup: (env) => ({ hash: env.chatHash("Capture: pictures of the work") }),
    run: async (ui) => {
      await ui.chat(); await ui.text("+3");
      const photos = "[data-testid='run-photo']:not([hidden]) [data-testid='image-open']";
      await ui.page.waitForFunction((s) => document.querySelectorAll(s).length >= 5, {}, photos);
      await ui.page.$$eval(photos, (all) => all.at(-4).click());
      await ui.click("button[aria-label='Compare images']");
      await ui.el("[data-testid='compare-stage'] [role='slider']");
      await ui.page.waitForFunction(() => [...document.querySelectorAll("[data-testid='compare-stage'] img")].filter((img) => img.naturalWidth).length === 2);
    }
  },
  {
    id: "chat-pictures", group: "Chat", title: "Pictures an agent looked at", note: "three to a row, a desktop's screen whole, the rest behind +N",
    setup: (env) => ({ hash: env.chatHash("Capture: pictures of the work") }),
    run: async (ui) => { await ui.chat(); await ui.text("+3"); await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid='run-photo']:not([hidden]) [data-testid='image-open'] img").length >= 5); }
  },
  {
    id: "chat-pictures-viewer", group: "Chat", title: "Between two pictures", note: "a sideways drag in the viewer, half way to the next",
    setup: (env) => ({ hash: env.chatHash("Capture: pictures of the work") }),
    run: async (ui) => {
      await ui.chat(); await ui.text("+3");
      await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid='run-photo']:not([hidden]) [data-testid='image-open'] img").length >= 5);
      await ui.page.$$eval("[data-testid='run-photo']:not([hidden]) [data-testid='image-open']", (all) => all.at(-4).click());
      await ui.text("2 of 8");
      await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid='image-viewer-stage'] img").length === 3);
      const { width, height } = ui.page.viewport();
      await ui.page.mouse.move(width * 0.75, height / 2); await ui.page.mouse.down(); await ui.page.mouse.move(width * 0.3, height / 2, { steps: 4 });
    }
  },
  {
    id: "chat-image", group: "Chat", title: "Images: placeholder and inline", note: "base64 source blocks are not shipped to the phone; top-level data is",
    setup: (env) => ({ hash: env.chatHash("Capture: image reply") }),
    run: async (ui) => { await ui.el("button[aria-label^='Open image'] img"); await ui.text("Image not on this device"); }
  },
  {
    id: "director-start", group: "Director", title: "Director empty room via bottom tab bar",
    setup: env => directorSetup(env),
    run: async ui => {
      await openDirectorTab(ui);
      await ui.el("[data-testid='director-empty']");
    }
  },
  {
    id: "director-focused", group: "Director", title: "Writing to Director above the keyboard",
    setup: env => directorSetup(env),
    run: async ui => {
      await openDirectorTab(ui);
      await ui.type("[data-testid='composer-input']", "Which chats need an answer?");
      await ui.page.setViewport({ ...ui.page.viewport(), height: 484 });
    }
  },
  {
    id: "director-profile", group: "Director", title: "Director profile sheet",
    setup: env => directorSetup(env),
    run: async ui => {
      await openDirectorTab(ui);
      await ui.click("[data-testid='director-header-pill']");
      await ui.el("[data-testid='director-profile-sheet']");
    }
  },
  {
    id: "director-drafted", group: "Director", title: "A corrected draft, ready to send, and what Director learned from it",
    setup: env => directorRoom(env),
    run: async ui => {
      await ui.el("[data-testid='director-draft'][data-fate='waiting']");
      await ui.el("[data-testid='director-memory-card'][data-state='suggested']");
    }
  },
  {
    id: "director-answered", group: "Director", title: "The draft sent and the suggestion remembered",
    setup: env => directorRoom(env, directorKnows(
      { ...directorMemory, rules: directorMemory.rules.map((rule) => rule === GO_AHEAD ? { ...rule, state: "active" } : rule) },
      { ...directorDrafts, drafts: directorDrafts.drafts.map((draft) => draft.id === "d2" ? { ...draft, outcome: { fate: "sent" }, open: false } : draft) },
    )),
    run: async ui => {
      await ui.el("[data-testid='director-draft'][data-fate='sent']");
      await ui.el("[data-testid='director-memory-card'][data-state='active']");
    }
  },
  {
    id: "director-drafted-light", group: "Director", title: "Daylight Light theme: a draft and a suggestion",
    setup: env => ({ ...directorRoom(env), storage: { "omp-appearance": JSON.stringify({ background: "light" }) } }),
    run: async ui => { await ui.el("[data-testid='director-draft'][data-fate='waiting']"); }
  },
  {
    id: "director-look-open", group: "Director", title: "Opened with things going on, on three computers, one of them off",
    setup: env => lookRoom(env, { file: directorOpenFile, drafts: [lookDraft("d31", LOOK.billing, "Move billing to the new API", "Move the last two callers as well, then remove the old client.", 0)] }),
    run: async ui => { await ui.el("[data-testid='director-job-report'] [data-testid='director-draft-send']"); await ui.chat(); }
  },
  {
    id: "director-look-waiting", group: "Director", title: "Two drafts that wait, one of them for a chat that was written in since",
    setup: env => lookRoom(env, { file: directorWaitingFile, answered: true, drafts: WAITING }),
    run: async ui => { await ui.el("[data-testid='director-draft-since']"); await talked(ui); }
  },
  {
    id: "director-look-settled", group: "Director", title: "A draft that was replaced and one that was sent, between the reader's own messages",
    setup: env => lookRoom(env, { file: directorSettledFile, answered: true, drafts: SETTLED }),
    run: async ui => { await ui.el("[data-testid='director-draft'][data-fate='sent']"); await talked(ui); }
  },
  {
    id: "director-look-unsent", group: "Director", title: "A draft that was never sent and one that went out with changes, in daylight",
    setup: env => {
      const [second, first] = SETTLED;
      const room = lookRoom(env, { file: directorSettledFile, answered: true, drafts: [{ ...second, outcome: { ...second.outcome, fate: "reworded" } }, { ...first, outcome: { fate: "unused" } }] });
      return { ...room, storage: { ...room.storage, "omp-appearance": JSON.stringify({ background: "light" }) } };
    },
    run: async ui => { await ui.el("[data-testid='director-draft'][data-fate='reworded']"); await talked(ui); }
  },
  {
    id: "director-look-just-sent", group: "Director", title: "Send was tapped: the draft says it went, and where to",
    setup: env => lookRoom(env, { file: directorOpenFile, drafts: [lookDraft("d31", LOOK.billing, "Move billing to the new API", "Move the last two callers as well, then remove the old client.", 0)] }),
    run: async ui => { await ui.chat(); await acceptSends(ui); await ui.click("[data-testid='director-draft-send']"); await ui.el("[data-testid='director-draft'][data-fate='sent']"); }
  },
  {
    id: "director-look-empty", group: "Director", title: "Before the first message, with things going on",
    setup: env => lookRoom(env),
    run: async ui => { await openDirectorTab(ui); await ui.el("[data-testid='director-empty']"); }
  },
  {
    id: "director-look-quiet", group: "Director", title: "Nothing needs the reader",
    setup: env => lookRoom(env, { file: directorSettledFile, drafts: SETTLED, busy: false, off: false }),
    run: async ui => { await ui.el("[data-testid='director-draft'][data-fate='sent']"); await ui.chat(); }
  },
  {
    id: "director-retry", group: "Director", title: "One sent draft after a short ID lookup failed and a retry by path succeeded",
    setup: env => directorRoom(env, directorKnows(directorMemory, { ...directorDrafts, drafts: [{ ...SETTLED[0], session: "/work/checkout/019ff500-0000-7000-0000-0000abcde123.jsonl" }] }), directorRetryFile),
    run: async ui => {
      await ui.el("[data-testid='director-draft'][data-fate='sent']");
      await ui.chat();
      const clean = await ui.page.evaluate(() =>
        document.querySelectorAll('[data-testid="director-draft"]').length === 1 &&
        !document.querySelector('[data-testid="director-draft-error"], [data-testid="director-draft-send"]') &&
        !document.querySelector('[data-testid="turn-work-title"]')?.textContent.includes("error"));
      if (!clean) throw new Error("A recovered draft left a duplicate card, Send action or error");
    },
  },
  {
    id: "director-library-activity", group: "Director", title: "Changes to project knowledge",
    setup: env => directorRoom(env), run: directorPage("library", async ui => {
      await ui.click("[data-testid='library-tab'] [data-value='Activity']");
      await ui.el("[data-testid='library-tab'] [data-value='Activity'][aria-checked='true']");
    }),
  },
  {
    id: "director-library-detail", group: "Director", title: "A lesson and its revision history",
    setup: env => {
      const page = { ...learned[0], basedOn: [], text: "Build the client first. Check its release ID against the running daemon before switching the checkout workers.", expires: CLOCK + 90 * 24 * MIN * 60 };
      return directorRoom(env, [{ method: "GET", path: "/api/director/library", query: "id=1", body: { ok: true, page, versions: [page], state: "active", helpful: false } }, ...directorKnows()]);
    },
    run: directorPage("library", async ui => { await ui.click("[data-testid='library-row']"); await ui.el("[data-testid='library-text']"); }),
  },
  {
    id: "director-library", group: "Director", title: "Project knowledge",
    setup: env => directorRoom(env), run: directorPage("library", ui => ui.el("[data-testid='library-row']")),
  },
  {
    id: "director-library-settings", group: "Director", title: "Learning mode and optional idle review",
    setup: env => directorRoom(env), run: directorPage("library", async ui => {
      await ui.click("[data-testid='library-configure']");
      await ui.el("[data-testid='library-settings'] [data-testid='library-review']");
    }),
  },
  {
    id: "director-library-archive", group: "Director", title: "Withdrawn and stale pages",
    setup: env => directorRoom(env), run: directorPage("library", async ui => {
      await ui.click("[data-testid='library-archive']");
      await ui.el("[data-testid='library-archive'][aria-pressed='true']");
    }),
  },
  {
    id: "director-library-performance", group: "Director", title: "Lookup costs and direct feedback rather than inferred accuracy",
    setup: env => directorRoom(env), run: directorPage("library", async ui => {
      await ui.click("[data-testid='library-tab'] [data-value='Performance']");
      await ui.el("[data-testid='library-performance']");
    }),
  },
  {
    id: "director-library-add", group: "Director", title: "A computer-wide lesson",
    setup: env => directorRoom(env), run: directorPage("library", async ui => {
      await ui.click("[data-testid='library-add']");
      await ui.el("[data-testid='library-editor']");
    }),
  },
  {
    id: "director-rules", group: "Director", title: "What Director knows: a suggestion to answer and the rules in force",
    setup: env => directorRoom(env), run: directorPage("rules", ui => ui.el("[data-testid='rule-row']")),
  },
  {
    id: "director-rules-source", group: "Director", title: "Source of a suggested rule",
    setup: env => directorRoom(env), run: directorPage("rules", async ui => {
      await ui.click("[data-testid='director-rules'] [data-testid='rule-source']");
      await ui.el("[data-testid='director-rules'] [data-testid='rule-source'][aria-expanded='true']");
    }),
  },
  ...[
    ["review", "A paused fact and a possible conflict"],
    ["settings", "A completed weekly review and rule usage"],
  ].map(([view, title]) => ({
    id: `director-rules-${view}`, group: "Director", title,
    setup: env => directorRoom(env, directorKnows({ ...directorMemory,
      rules: [GOAL, directorRule(4, "r4", "active", "you", 60 * 24 * 92, "fact", "The test server runs on the laptop.", { scope: "all", needsCheck: true })],
    }, directorDrafts, { ok: true, jobs: [directorJob("j5", "Weekly rule review", "Mon 09:00", { watch: { kind: "review" }, tokens: 4192, runs: 1,
      lastReview: { at: CLOCK - 3 * MIN, messages: 37, partial: true, suggestions: 0, repeats: 1, wrong: 0, checks: [{ id: "r1", seq: 2, quote: "I want the steps included in my briefs now" }] } })] })),
    run: directorPage("rules", async ui => {
      await ui.el("[data-testid='rule-check']");
      if (view === "review") return;
      await ui.click("[data-testid='rules-configure']");
      await ui.el("[data-testid='rule-score']");
    }),
  })),
  {
    id: "director-rule-files", group: "Director", title: "A rule triggered by an edit rather than every prompt",
    setup: env => directorRoom(env),
    run: directorPage("rules", async ui => {
      await ui.click("[data-testid='rule-add']");
      await ui.type("[data-testid='rule-text']", "Keep migrations reversible.");
      await ui.click("[data-testid='rule-scope'] [data-value='files']");
      await ui.type("[data-testid='rule-trigger']", "migrations/*.sql");
    }),
  },
  {
    id: "director-rules-none", group: "Director", title: "What Director knows before it has learned anything",
    setup: env => directorRoom(env, directorKnows({ ok: true, rules: [], changes: [], limit: 6000, used: 0 }, { ok: true, drafts: [], score: { asked: 0, first: 0 } })),
    run: directorPage("rules", ui => ui.el("[data-testid='director-rules-empty']")),
  },
  {
    id: "director-rule", group: "Director", title: "One rule: its wording, why it is there and how it changed",
    setup: env => directorRoom(env),
    run: directorPage("rules", async ui => { await ui.click("[data-testid='rule-row']"); await ui.el("[data-testid='rule-versions']"); }),
  },
  {
    id: "director-rule-versions", group: "Director", title: "Earlier wording and restore action",
    setup: env => directorRoom(env), run: directorPage("rules", async ui => {
      await ui.click("[data-testid='rule-row']");
      await ui.click("[data-testid='rule-versions'] button");
      await ui.el("[data-testid='rule-versions'] [aria-label='Restore this version']");
    }),
  },
  {
    id: "director-history", group: "Director", title: "Every change to what Director knows, with undo",
    setup: env => directorRoom(env), run: directorPage("history", ui => ui.el("[data-testid='memory-undo']")),
  },
  {
    id: "director-history-open", group: "Director", title: "A rule before and after an edit",
    setup: env => directorRoom(env), run: directorPage("history", async ui => {
      await ui.click("[data-testid='memory-change']:nth-last-child(2) summary");
      await ui.el("[data-testid='memory-change'] details[open]");
    }),
  },
  {
    id: "director-drafts-open", group: "Director", title: "Sent draft and the reply it received",
    setup: env => directorRoom(env), run: directorPage("drafts", async ui => {
      await ui.click("[data-testid='draft-row'][data-fate='sent'] button");
      await ui.el("[data-testid='draft-row'] [aria-expanded='true']");
    }),
  },
  {
    id: "director-drafts", group: "Director", title: "What came of each draft, and how many went out as first written",
    setup: env => directorRoom(env), run: directorPage("drafts", ui => ui.el("[data-testid='director-score']")),
  },
  {
    id: "director-reported", group: "Director", title: "A job set up in a sentence, and what it found half an hour later",
    setup: env => directorRoom(env, directorKnows(), directorJobsFile),
    run: async ui => {
      await ui.el("[data-testid='director-job-card'][data-state='active']");
      await ui.el("[data-testid='director-job-report'] [data-testid='director-draft-send']");
    }
  },
  {
    id: "director-jobs", group: "Director", title: "The jobs Director repeats: due, at work and finished",
    setup: env => directorRoom(env), run: directorPage("jobs", ui => ui.el("[data-testid='job-row']")),
  },
  {
    id: "director-jobs-none", group: "Director", title: "Director before it has a job",
    setup: env => directorRoom(env, directorKnows(directorMemory, directorDrafts, { ok: true, jobs: [] })),
    run: directorPage("jobs", ui => ui.el("[data-testid='director-jobs-empty']")),
  },
  {
    id: "director-job", group: "Director", title: "One job: what it looks for, what it cost and what it found",
    setup: env => directorRoom(env),
    run: directorPage("jobs", async ui => { await ui.click("[data-testid='job-row'] button"); await ui.el("[data-testid='job-run-row']"); }),
  },
  {
    id: "director-supervision", group: "Director", title: "Choose a project and the actions Director may take",
    setup: env => directorRoom(env),
    run: directorPage("jobs", async ui => {
      await ui.click("[data-testid='job-row'] button");
      await ui.click("[data-testid='job-configure']");
      await ui.click("[data-testid='shift-mode'] [data-value='supervise']");
      await ui.el("[data-testid='shift-limit']");
    }),
  },
  ...[
    ["board", "Checks and the integration barrier"],
    ["editor", "Choose checks and an integration worker"],
    ["picker", "Add another chat to the push"],
  ].map(([view, title]) => ({
    id: `director-push-${view}`, group: "Director", title: `Coding push: ${title}`,
    setup: env => directorRoom(env, [
      ...directorKnows(directorMemory, directorDrafts, { ok: true, jobs: [pushJob] }),
      { method: "GET", path: "/api/sessions", query: "q=", body: { sessions: pushWorkers, projects: [] } },
    ]),
    run: directorPage("jobs", async ui => {
      await ui.click("[data-testid='job-row'] button");
      await ui.el("[data-testid='push-board']");
      if (view === "board") return;
      await ui.click("[data-testid='job-configure']");
      await ui.el("[data-testid='push-lanes']");
      if (view === "picker") {
        await ui.click("[aria-label='Remove Checkout integration']");
        await ui.click("[aria-label='Remove Payment receipts']");
        await ui.el("[data-testid='push-add']:enabled");
        await ui.page.$eval("[data-testid='push-add']", button => button.scrollIntoView({ block: "center" }));
        await ui.click("[data-testid='push-add']");
        await ui.el("[data-slot='dropdown-menu-item'][data-value='/fixture/worker-1.jsonl']");
      }
    }),
  })),
  {
    id: "director-discuss", group: "Director", title: "Discuss a chat reply inside Director",
    setup: env => directorSetup(env),
    run: async ui => {
      await discussReply(ui);
      await ui.el("[data-testid='director-header']");
    }
  },
  {
    id: "chat-user-actions", group: "Chat", title: "User message actions",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='chat-message'].is-user"); await ui.text("Edit"); }
  },
  {
    id: "chat-continued-in-copy", group: "Chat", title: "Original of a chat that went on in a copy", note: "omp copies a chat another omp has open; the newer turns are in the copy only",
    setup: (env) => ({
      hash: env.chatHash("tsconfig"), stubs: [env.listingStub((row) => row.path === env.path("tsconfig") ? { continuedIn: env.row(MAIN).path } : null)],
    }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='view-copy']"); }
  },
  {
    id: "chat-branch-original", group: "Chat", title: "Branch with a link to the original",
    setup: (env) => ({
      hash: env.chatHash(MAIN), stubs: [env.listingStub(r => r.title?.includes(MAIN) ? { parentSession: env.path("tsconfig") } : null)],
    }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='view-original']"); }
  },
  {
    id: "chat-edit-message", group: "Chat", title: "Edit a sent message",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='chat-message'].is-user"); await ui.clickText("Edit", { exact: true }); await ui.el("[data-testid='edit-message-input']"); }
  },
  {
    id: "chat-assistant-actions", group: "Chat", title: "Assistant message actions (long press)",
    // Assistant prose is all selectable text, so long-press has no blank point
    // to land on once tool cards collapse into runs: the visible More actions
    // button on the newest reply is the way in.
    setup: (env) => ({ hash: env.chatHash(PARTS) }),
    run: async (ui) => { await ui.chat(); await ui.clickMatching("[data-testid='message-more']", ""); await ui.text("Copy as markdown"); }
  },
  {
    id: "chat-jump-latest", group: "Chat", title: "Jump to latest (scrolled up)",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await ui.scroll(".chat-scroll", "middle"); await ui.el("[data-testid='jump-nav'][aria-hidden='false']"); }
  },

  {
    id: "chat-outdated-extension", group: "Chat", title: "Activity: omp on the computer runs an old Pulse extension", note: "a terminal omp keeps the extension it started with until it restarts",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [env.listingStub((row) => row.path === env.path("tsconfig") ? { bridge: true, linkOutdated: true } : null)] }),
    run: async (ui) => { await ui.chat(); await openActivity(ui); await ui.el("[data-testid='extension-outdated']"); }
  },

  // ── Connection ────────────────────────────────────────────────────────────
  {
    id: "chat-connecting", group: "Connection", title: "Connecting", note: "the header stays quiet: no indicator until the socket actually fails",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), ws: { chat: "hang" } }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='session-actions']"); }
  },
  {
    id: "chat-reconnecting", group: "Connection", title: "Reconnecting",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), ws: { chat: "fail" } }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='chat-offline-hint']"); await ui.text("Connecting"); }
  },
  {
    id: "chat-offline", group: "Connection", title: "Offline pill", note: "the ONE offline indicator, under the header",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.page.setOfflineMode(true); await ui.el("[data-testid='chat-offline-hint']"); await ui.text("You’re offline"); }
  },
  {
    id: "chat-offline-queued", group: "Connection", title: "Offline: message not sent yet",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.page.setOfflineMode(true); await ui.el("[data-testid='chat-offline-hint']");
      await ui.type("[data-testid='composer-input']", "Queue this until I am back online");
      await ui.click("[data-testid='composer-send-btn']");
      // The outbox preserves the bubble and names the connection it is waiting for.
      await ui.text("Waiting", 15_000);
    }
  },
  {
    id: "chat-link-unreachable", group: "Connection", title: "Can’t reach your computer",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), ws: { chat: "hang", sessions: "hang" }, stubs: [{ method: "GET", path: "/api/version", fail: true }] }),
    run: async (ui) => { await ui.chat(); await ui.probeLink(); await ui.el("[data-testid='chat-offline-hint'][data-link='unreachable']"); await ui.text("Can’t reach"); }
  },
  {
    id: "chat-link-back-online", group: "Connection", title: "Back online after an outage",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.page.setOfflineMode(true); await ui.el("[data-testid='chat-offline-hint'][data-link='offline']");
      await ui.page.waitForFunction(() => {
        const root = document.documentElement;
        if (document.querySelector("[data-testid='chat-offline-hint']")?.getAttribute("data-link") !== "offline") {
          delete root.dataset.captureOutageAt; return false;
        }
        root.dataset.captureOutageAt ??= String(Date.now());
        return Date.now() - Number(root.dataset.captureOutageAt) >= 3100;
      }, { timeout: 10_000 });
      await ui.page.setOfflineMode(false);
      await ui.probeLink();
      await ui.text("Back online");
    }
  },
  {
    id: "chat-send-waiting", group: "Connection", title: "Message waiting for connection",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.page.setOfflineMode(true); await ui.el("[data-testid='chat-offline-hint'][data-link='offline']");
      await ui.type("[data-testid='composer-input']", "Send the retry notes when the connection returns.");
      await ui.click("[data-testid='composer-send-btn']");
      await ui.el("[data-testid='send-status']");
      await ui.text("Waiting", 15_000);
    }
  },
  {
    id: "chat-send-failed", group: "Connection", title: "Message not sent", note: "a refused send: the reason once, Edit and a labelled Discard under the bubble",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/prompt", status: 409, body: { ok: false, code: "agent_rejected", error: "agent_rejected: Agent is already processing." } }] }),
    run: async (ui) => {
      await ui.chat();
      await ui.type("[data-testid='composer-input']", "Send the retry notes now.");
      await ui.click("[data-testid='composer-send-btn']");
      await ui.el("[data-testid='send-status'][data-state='failed']", 15_000);
      await ui.text("Discard");
    }
  },
  {
    id: "chat-context-warning", group: "Connection", title: "Context nearly full",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/rpc", rpc: "get_state", body: { ok: true, data: { model: { provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1" }, contextUsage: { percent: 91, tokens: 182_000, contextWindow: 200_000 } } } }] }),
    run: async (ui) => { await ui.chat(); await finishedTurn(ui); await ui.page.waitForFunction(() => document.querySelector("[data-testid='composer-context']")?.textContent?.includes("91%")); }
  },
  {
    id: "chat-compact-offer", group: "Connection", title: "Compaction offered", note: "from 80% on an idle turn the row above the composer offers to compact",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/rpc", rpc: "get_state", body: { ok: true, data: { model: { provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1" }, contextUsage: { percent: 82, tokens: 164_000, contextWindow: 200_000 } } } }] }),
    run: async (ui) => { await ui.chat(); await finishedTurn(ui); await openActivity(ui); await ui.el("[data-testid='compact-pill'][data-state='offer']"); }
  },
  {
    id: "chat-compacting", group: "Connection", title: "Compacting", note: "omp answers the compact request only when it is done; the row holds the running state for the whole wait",
    setup: (env) => ({
      hash: env.chatHash("tsconfig"), stubs: [
        { method: "POST", path: "/api/rpc", rpc: "compact", hang: true },
        { method: "POST", path: "/api/rpc", rpc: "get_state", body: { ok: true, data: { model: { provider: "anthropic", id: "claude-opus-4-1", name: "Claude Opus 4.1" }, contextUsage: { percent: 82, tokens: 164_000, contextWindow: 200_000 } } } },
      ]
    }),
    run: async (ui) => { await ui.chat(); await finishedTurn(ui); await openActivity(ui); await ui.click("[data-testid='compact-pill-run']"); await ui.click("[data-testid='compact-confirm']:enabled"); await ui.el("[data-testid='compact-pill'][data-state='compacting']"); }
  },
  {
    id: "chat-error-banner", group: "Connection", title: "Error banner",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.socket("chat"); await ui.frames("chat", [{ type: "error", message: "The session file moved on disk; showing the last copy." }]); await ui.el("[data-testid='chat-error'] [aria-label='Dismiss']"); }
  },
  {
    id: "chat-child-died", group: "Connection", title: "Agent stopped unexpectedly", note: "a dead child: the danger notice offers Retry, and no footer claims the turn is running",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.socket("chat"); await ui.frames("chat", [{ type: "error", message: "agent process exited (code 137)" }]); await ui.el("[data-testid='chat-error']"); await ui.text("The agent stopped unexpectedly."); }
  },
  // ── Live turn (synthetic frames, no model) ────────────────────────────────
  {
    id: "live-thinking", group: "Live turn", title: "Agent working, thinking",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.socket("chat"); await ui.frames("chat", streamingFrames([{ type: "thinking", thinking: "The emitted import specifiers depend on the bundler, not on tsc's resolver…" }])); await ui.el("[data-testid='composer-stop-btn']"); }
  },
  {
    id: "live-streaming", group: "Live turn", title: "Streaming reply",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [...streamingFrames([{ type: "text", text: "Right: `paths` never rewrites output. If you want the emitted JS to resolve, you have three options:\n\n1. Let the bundler resolve it" }]), { type: "md", id: "cap-r1", a: "\n2. Run `tsc-alias` after `tsc`\n3. Use Node subpath imports", g: 1 }]);
      // The daemon's own activity frame on the conversation socket: the live
      // turn footer follows it and runs its clock from turnStartedAt.
      await ui.frames("chat", [{ type: "activity", path: ui.env.path("tsconfig"), now: { state: "writing", since: now - 3_000, turnStartedAt: now - 42_000, tools: 0 } }]);
      await ui.text("subpath imports");
      await ui.el("[data-testid='composer-stop-btn']"); await ui.el("[data-testid='turn-footer'][data-state='running']");
    }
  },
  {
    id: "chat-laptop-form-ask", group: "Live turn", title: "Question of an unlinked terminal",
    note: "no dialog of it is within reach: all of the question can be read, and it is answered on the computer",
    setup: (env) => ({
      hash: env.chatHash(MAIN), stubs: [
        { method: "GET", path: "/api/awaiting", body: { ok: true, sessions: [env.path(MAIN)] } },
        { method: "GET", path: "/api/ask", body: { ok: true, session: env.path(MAIN), requests: [], asked: ASKS.debugging } },
        env.listingStub((r) => r.title?.includes(MAIN) ? { status: "waiting", live: true, pendingAsk: { id: "toolu_capture_form", index: 0, total: 1, form: true, question: "Is it on?", options: [] } } : null),
      ]
    }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='answer-sheet'] [data-testid='ask-record']"); await ui.text("Is it on?"); }
  },
  {
    id: "live-tool-running", group: "Live turn", title: "Tool running with live output",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [
        ...streamingFrames([
          { type: "text", text: "Running the build to confirm." },
          { type: "toolCall", id: "cap-live-1", name: "bash", intent: "Building with tsc", arguments: { command: "npx tsc -p . && node dist/index.js" } },
        ]),
        ev({ type: "tool_execution_start", toolCallId: "cap-live-1", toolName: "bash", intent: "Building with tsc", args: { command: "npx tsc -p . && node dist/index.js" } }),
        ev({ type: "tool_execution_update", toolCallId: "cap-live-1", toolName: "bash", partialResult: "src/index.ts → dist/index.js\nsrc/util/paths.ts → dist/util/paths.js\nError [ERR_MODULE_NOT_FOUND]: Cannot find package '@app/util'" }),
      ]);
      await ui.text("Building with tsc");
    }
  },
  {
    id: "live-partial", group: "Live turn", title: "Desktop partial line",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [ev({ type: "agent_start" }), { type: "partial", offset: 999_999, text: '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Checking the tsconfig on the desktop side' }]);
      await ui.el("[data-testid='partial-line']");
    }
  },
  // The question is the shared BottomSheet: it opens on arrival, and closing
  // it leaves a question row in the track strip to reopen it.
  {
    id: "live-desktop-choice", group: "Live turn", title: "Desktop question: choice",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.socket("chat"); await ui.frames("chat", [ASK({ method: "select", options: ["3 attempts", "5 attempts (Recommended)", "No retries"] })]); await ui.el("[data-testid='extension-dialog'] [data-testid='extension-dialog-option']"); }
  },
  {
    id: "live-desktop-text", group: "Live turn", title: "Desktop question: free text",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.socket("chat"); await ui.frames("chat", [ASK({ method: "input", placeholder: "e.g. 3" })]); await ui.el("[data-testid='extension-dialog'] [data-testid='extension-dialog-input']"); }
  },
  {
    id: "live-question-banner", group: "Live turn", title: "Desktop question: closed, waiting in the strip",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [ASK({ method: "select", options: ["3 attempts", "5 attempts (Recommended)", "No retries"] })]);
      await ui.click("[data-testid='extension-dialog'] [data-testid='sheet-close']");
      await ui.el("[data-testid='track-strip'] [data-testid='question-banner']");
      await ui.text("Which retry budget should the webhook client use?");
    }
  },
  {
    id: "live-ask-form", group: "Live turn", title: "Agent question: what to do, and two questions",
    note: "the explanation comes first, the recommended answers are picked, and one tap sends both",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await askOnPhone(ui, ASKS.debugging); await ui.text("Wireless debugging is switched off"); await ui.el("[data-testid='extension-dialog-next'], [data-testid='extension-dialog-submit']"); }
  },
  {
    id: "live-ask-long", group: "Live turn", title: "Agent question: below the fold",
    note: "a table, a diff and a diagram lead up to it; the button names the question and goes there, and cannot send before it has been on the screen",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await askOnPhone(ui, ASKS.store); await ui.el("[data-testid='extension-dialog-next'][data-step='read']"); await ui.el("[data-testid='ask-diagram'] img"); }
  },
  {
    id: "live-ask-long-end", group: "Live turn", title: "Agent question: read to its end", note: "choices with what they mean, a text box with its hint, and Send",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await askOnPhone(ui, ASKS.store); await ui.el("[data-testid='ask-diagram'] img");
      await ui.scroll("[data-testid='extension-dialog'] [data-slot='scroll-area-viewport']", "bottom");
      await ui.el("[data-testid='extension-dialog-submit']");
    }
  },
  {
    id: "live-ask-deck", group: "Live turn", title: "Agent question: quick verdicts", note: "a deck: every card its picture, its question and two answers; none is required",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await askOnPhone(ui, ASKS.findings); await ui.click("[data-ask-question='q0'] [role='radio']:last-child"); await ui.el("[data-testid='ask-svg'] img"); }
  },
  {
    id: "live-ask-checkbox", group: "Live turn", title: "Agent question: checkbox field", note: "a ticked choice, Done selecting as its own button (Nerd Font glyph stripped), and Stop turn because cancelling any field ends the turn",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", ASK_FORM_FRAMES({ method: "select", title: "Retry policy for the webhook client.\n\n(1 selected) Which failures should retry?", options: ["Server errors (5xx)", "Timeouts", "Rate limits (429)", "Other (type your own)", "\uF00C Done selecting"], initialIndex: 0, selectionMarker: "checkbox", checkedIndices: [0], markableCount: 4 }));
      await ui.el("[data-testid='extension-dialog'] [role='checkbox'][aria-checked='true']");
    }
  },
  {
    id: "live-ask-blank-field", group: "Live turn", title: "Agent question: optional text field", note: "an empty optional field can be left blank instead of ending the turn",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", ASK_FORM_FRAMES({ method: "input", title: "Retry policy for the webhook client.\n\nAnything else I should know?" }));
      await ui.el("[data-testid='extension-dialog-input']");
      await ui.text("Leave blank");
    }
  },
  {
    id: "live-ask-deck", group: "Live turn", title: "Agent question: quick verdicts", note: "a deck: every card its picture, its question and two answers; none is required",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await askOnPhone(ui, ASKS.findings); await ui.click("[data-ask-question='q0'] [role='radio']:last-child"); await ui.el("[data-testid='ask-svg'] img"); }
  },
  {
    id: "chat-track-strip", group: "Live turn", title: "Workspace badge and a waiting question", note: "question row, tasks 2 left, two running agents, 2 changed files",
    setup: (env) => ({
      hash: env.chatHash("tsconfig"), stubs: [{
        method: "GET", path: "/api/changes", body: {
          ok: true, cwd: "/tmp/omp-ux-cwd", repoRoot: "/tmp/omp-ux-cwd", branch: "main", notRepo: false, truncated: false, totals: { files: 2, additions: 120, deletions: 34 }, files: [
            { path: "src/webhook/client.ts", status: "modified", additions: 96, deletions: 30, binary: false, patch: "", patchTruncated: false },
            { path: "src/webhook/retry.ts", status: "added", additions: 24, deletions: 4, binary: false, patch: "", patchTruncated: false },
          ]
        }
      }]
    }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      const ts = new Date(now).toISOString();
      await ui.frames("chat", [{
        type: "entries", entries: [
          {
            type: "message", id: "cap-track-1", timestamp: ts, message: {
              role: "assistant", content: [
                { type: "toolCall", id: "cap-todo", name: "todo", arguments: {} },
                { type: "toolCall", id: "cap-task", name: "task", intent: "Auditing retry callers", arguments: { tasks: [{ name: "CallerAudit", agent: "scout", task: "Find every retry caller" }, { name: "BudgetCheck", agent: "scout", task: "Check the retry budget" }] } },
              ]
            }
          },
          {
            type: "message", id: "cap-track-2", timestamp: ts, message: {
              role: "toolResult", toolCallId: "cap-todo", toolName: "todo", isError: false, content: [{ type: "text", text: "Updated" }], details: {
                phases: [{
                  name: "Fix retries", tasks: [
                    { content: "Reproduce the double retry", status: "completed" },
                    { content: "Cap the retry budget", status: "in_progress" },
                    { content: "Add a regression test", status: "pending" },
                  ]
                }]
              }
            }
          },
          // omp's task returns at spawn time; both agents are still pending.
          {
            type: "message", id: "cap-track-3", timestamp: ts, message: {
              role: "toolResult", toolCallId: "cap-task", toolName: "task", isError: false, content: [{ type: "text", text: "Spawned 2 background agents using task." }], details: {
                results: [], progress: [
                  { index: 0, id: "CallerAudit", agent: "scout", status: "pending" },
                  { index: 1, id: "BudgetCheck", agent: "scout", status: "pending" },
                ]
              }
            }
          },
        ]
      }]);
      await ui.frames("chat", [ASK({ method: "select", options: ["3 attempts", "5 attempts (Recommended)", "No retries"] })]);
      await ui.click("[data-testid='extension-dialog'] [data-testid='sheet-close']");
      await ui.el("[data-testid='track-strip'] [data-testid='question-banner']");
    }
  },
  {
    id: "live-catch-up", group: "Live turn", title: "Read from the first new message",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat"); await ui.settle(); await ui.scroll(".chat-scroll", "middle");
      await ui.el("[data-testid='jump-nav'][aria-hidden='false']");
      const entries = ["The timeout was retried twice.", "The retry guard is in place.", "The tests passed."].map((text, i) => ({
        type: "message", id: `cap-unread-${i}`, timestamp: new Date(now).toISOString(),
        message: { role: "assistant", responseId: `unread-${i}`, content: [{ type: "text", text }] },
      }));
      await ui.frames("chat", [{ type: "entries", entries }]);
      await ui.el("[data-testid='catch-up']");
    }
  },
  {
    id: "live-thought-prose-call", group: "Live turn", title: "Reasoning stays above the sentence and command",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      const thought = { type: "thinking", thinking: "Check which build reads the shared configuration before changing the imports." };
      await ui.frames("chat", streamingFrames([thought]));
      await ui.el("[data-testid='thought-text']");
      await ui.frames("chat", [ev({ type: "message_update", message: { role: "assistant", responseId: "cap-r1", content: [
        thought, { type: "text", text: "I’ll check the import paths first." },
        { type: "toolCall", id: "cap-read-config", name: "bash", arguments: { command: "npm run typecheck" } },
      ] } })]);
      await ui.text("I’ll check the import paths first."); await ui.el("[data-testid='thought-text']");
    }
  },
  {
    id: "live-new-below", group: "Live turn", title: "New messages below (scrolled up)",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      // Middle, not top: reaching the top pages history in, and a prepend
      // changes the first row, which ThumbNav rightly does not count as news.
      await ui.chat(); await ui.socket("chat"); await ui.settle(); await ui.scroll(".chat-scroll", "middle"); await ui.el("[data-testid='jump-nav'][aria-hidden='false']");
      await ui.frames("chat", [{ type: "entries", entries: [{ type: "message", id: "cap-new-1", timestamp: new Date(now).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Webhook client patched as well." }] } }] }]);
      await ui.el("[data-testid='jump-nav'] [data-testid='latest-messages-count']"); await ui.text("1 new");
    }
  },

  // ── Composer ──────────────────────────────────────────────────────────────
  { id: "composer-focused", group: "Composer", title: "Composer focused", setup: (env) => ({ hash: env.chatHash(PARTS) }), run: focusComposer },
  {
    id: "composer-filled", group: "Composer", title: "Composer with a draft",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("Can you add tsc-alias to the build and show me the diff?"); }
  },
  {
    id: "composer-attachment", group: "Composer", title: "Image attached",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat();
      const input = await ui.page.$("input[type='file'][multiple]");
      await input.uploadFile(await tmpPng());
      await ui.el("[aria-label^='Remove']");
    }
  },
  {
    id: "composer-plus-menu", group: "Composer", title: "Plus sheet", note: "attachments, history, skills and commands", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='composer-plus-btn']"); await ui.el("[data-testid='composer-plus-sheet'] [data-testid='composer-commands']"); await ui.text("Commands"); }
  },
  {
    id: "composer-slash", group: "Composer", title: "Slash palette", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("/"); await ui.el("[data-testid='slash-palette']"); }
  },
  {
    id: "composer-slash-filtered", group: "Composer", title: "Slash palette filtered", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("/mo"); await ui.el("[data-testid='slash-palette']"); }
  },
  {
    id: "composer-slash-unknown", group: "Composer", title: "Unknown command", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("/no-such-command"); await ui.el("[data-testid='uncatalogued-command']"); }
  },
  {
    id: "composer-commands-sheet", group: "Composer", title: "Command palette sheet", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='composer-plus-btn']"); await ui.click("[data-testid='composer-plus-sheet'] [data-testid='composer-commands']"); await ui.el("[data-testid='command-palette']"); }
  },
  ...[false, true].map(dismiss => ({
    id: dismiss ? "delivery-director-dismissed" : "delivery-director-refused", group: "Director",
    title: dismiss ? "Director after swiping the notice away" : "Director refused a message with no matching bubble",
    setup: env => directorRoom(env, directorKnows(), directorSettledFile),
    run: async ui => {
      await ui.el("[data-testid='director-header']");
      await retainedSend(ui, true);
      if (!dismiss) return;
      const target = await ui.page.$('[data-command-id="camera-send"]');
      const box = await target.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const finger = await ui.page.touchscreen.touchStart(x, y);
      await finger.move(x - 30, y);
      await finger.move(x - 100, y);
      await finger.end();
      await ui.page.waitForSelector('[data-testid="queued-messages"]', { hidden: true });
      await ui.el("[data-testid='director-header']");
    },
  })),
  ...["failed", "details", "outbox", "review"].map(state => ({
    id: `delivery-chat-${state}`, group: "Composer", title: `Unsent message: ${state}`,
    setup: env => ({ hash: env.chatHash("tsconfig") }),
    run: async ui => {
      await retainedSend(ui, false);
      if (state === "failed") return;
      if (state === "details") {
        await ui.click('[data-command-id="camera-send"] summary');
        await ui.el('[data-command-id="camera-send"] details[open] [aria-label="Edit"]');
        return;
      }
      await ui.click('[data-command-id="camera-send"] [aria-label="Dismiss notification"]');
      if (state === "review") {
        await ui.socket("chat");
        await ui.frames("chat", [ev({ type: "queue_update", steering: [], followUp: ["Check the retry limit as well."], followUpIds: ["held-camera"] })]);
        await ui.click('[data-kind="followUp"] [aria-label="Dismiss notification"]');
      }
      await ui.click('[data-testid="composer-plus-btn"]');
      await ui.el('[data-testid="composer-outbox"]');
      if (state === "review") {
        await ui.click('[data-testid="composer-outbox"]');
        await ui.el('[data-testid="outbox-sheet"] [aria-label="Edit"]');
        await ui.el('[data-testid="outbox-sheet"] [aria-label="Remove queued message"]');
        if (await ui.page.$('.chat-scroll [data-testid="queued-message"]')) throw Error("Review restored a dismissed preview");
      }
    },
  })),
  {
    id: "delivery-chat-queued", group: "Composer", title: "Queued follow-up during a reply",
    setup: env => ({ hash: env.chatHash("tsconfig") }),
    run: async ui => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [...streamingFrames([{ type: "text", text: "I'm checking the timeout now." }]),
        ev({ type: "queue_update", steering: [], followUp: ["Check the retry limit as well."], followUpIds: ["held-camera"] })]);
      await ui.el('[data-testid="queued-message"][data-kind="followUp"]');
    },
  },
  {
    id: "composer-sending", group: "Composer", title: "Sent, awaiting receipt", note: "optimistic echo with its delivery state",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/prompt", hang: true }, { method: "GET", path: "/api/receipts*", hang: true }] }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("Ship it."); await ui.click("[data-testid='composer-send-btn']"); await ui.text("Ship it."); }
  },
  ...[["listening", "Listening"], ["working", "Working"], ["muted", "Muted"], ["elsewhere", "Seen from another chat"]].map(([state, title]) => ({
    id: `call-${state}`, group: "Voice call", title: `Voice call: ${title}`,
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: callStubs }),
    // The clock runs, and the mark follows the (fake) microphone.
    mask: ["[data-testid='call-timer']", "[data-testid='call-mark']"],
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await startCall(ui);
      if (state === "working") {
        await ui.frames("chat", [
          ev({ type: "live_phase", phase: "working" }),
          ev({ type: "live_transcript", role: "user", turn: 1, text: "Why does the sign-in test fail, and is it the redirect we changed last week?", final: true }),
        ]);
        await ui.text("Why does the sign-in test fail");
      }
      if (state === "muted") { await ui.click("[data-testid='call-mute']"); await ui.text("Muted"); }
      if (state === "elsewhere") {
        await openDrawer(ui);
        await ui.page.evaluate((title) => [...document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row']")]
          .find((row) => row.textContent.includes(title)).click(), "Rewrite the onboarding guide");
        await ui.el("[data-testid='call-return-bar']");
      }
    }
  })),
  {
    id: "composer-voice-live", group: "Composer", title: "Live Android dictation",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async ui => { await ui.chat(); await speak(ui, "Check the failing tests and tell me what changed before you edit anything."); },
  },
  {
    id: "composer-voice-image", group: "Composer", title: "Dictating while inspecting a screenshot",
    setup: env => ({ hash: env.chatHash("Capture: image reply") }),
    run: async ui => {
      await ui.chat(); await speak(ui, "Look at the menu.");
      await ui.click("button[aria-label^='Open image']");
      await ui.el("[data-testid='image-dictation']");
      const phrase = await ui.page.evaluate(() => {
        window.voiceEvent("speechFinal", { text: "Look at the menu.", complete: true });
        return window.voiceTake;
      });
      await ui.page.waitForFunction(id => window.voiceTake !== id, {}, phrase);
      const silence = await ui.page.evaluate(() => {
        window.voiceEvent("speechError", { code: "no_match" });
        return window.voiceTake;
      });
      await ui.page.waitForFunction(id => window.voiceTake !== id, {}, silence);
      await ui.page.evaluate(() => window.voiceEvent("speechPartial", { text: "Move the icon left." }));
      await ui.page.waitForFunction(() => document.querySelector("[data-testid='composer-input']")?.value === "Look at the menu. Move the icon left.");
      await ui.el("[data-testid='image-dictation']");
    },
  },
  {
    id: "composer-voice-review", group: "Composer", title: "Finished from the screenshot, ready to review",
    setup: env => ({ hash: env.chatHash("Capture: image reply") }),
    run: async ui => {
      await ui.chat(); await speak(ui, "Check the spacing.");
      await ui.click("button[aria-label^='Open image']");
      await ui.click("[data-testid='image-dictation']");
      await ui.page.evaluate(() => window.voiceEvent("speechFinal", { text: "Check the spacing above the button.", complete: true }));
      await ui.page.waitForFunction(() => !!document.querySelector("[data-testid='image-viewer-stage']") && !document.querySelector("[data-testid='image-dictation']") && document.activeElement?.tagName !== "TEXTAREA");
      await ui.click("button[aria-label='Close image']");
      await ui.page.waitForFunction(() => document.querySelector("[data-testid='composer-input']")?.value === "Check the spacing above the button." && !!document.querySelector("[data-testid='composer-send-btn']"));
    },
  },
  {
    id: "composer-voice-partial", group: "Composer", title: "Android returned only part of the sentence",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async ui => {
      await ui.chat(); await speak(ui, "Check the failing tests and");
      await ui.click("[data-testid='dictation-insert']");
      await ui.page.evaluate(() => window.voiceEvent("speechError", { code: "no_match" }));
      await ui.el("[data-testid='voice-review']");
    },
  },
  {
    id: "composer-voice-conflict", group: "Composer", title: "Unsent voice instruction beside a newer draft",
    setup: env => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/transcribe", delay: 900, body: { ok: true, text: "Check the failing tests." } }] }),
    run: async ui => {
      await ui.chat(); await ui.click("[data-testid='voice-button']"); await ui.el("[role='timer']"); await ui.sleep(600);
      await ui.click("[data-testid='dictation-insert']");
      await ui.type("[data-testid='composer-input']", "Also check the Android build");
      await ui.el("[data-testid='voice-recovery']");
    },
  },
  {
    id: "new-session-voice-live", group: "New session", title: "Live first instruction",
    run: async ui => { await ui.newSession(); await speak(ui, "Review the latest changes and explain how the tests work."); },
  },
  {
    id: "composer-voice-recording", group: "Composer", title: "Dictation recording", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    // The meter follows the live (fake) microphone level: random by nature.
    mask: ["[data-testid='dictation-status'] > span[aria-hidden]"],
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='voice-button']"); await ui.el("[data-testid='dictation-bar'] [role='timer']"); }
  },
  {
    id: "composer-voice-transcribing", group: "Composer", title: "Dictation transcribing",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/transcribe", hang: true }] }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='voice-button']"); await ui.el("[role='timer']"); await ui.sleep(600); await ui.click("[data-testid='dictation-insert']"); await ui.text("Transcribing"); }
  },
  {
    id: "composer-multiline", group: "Composer", title: "Typing several lines", note: "one input row that grows as the draft wraps",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("First line of a longer message that wraps past the width of the card"); await ui.page.keyboard.down("Shift"); await ui.page.keyboard.press("Enter"); await ui.page.keyboard.up("Shift"); await ui.page.keyboard.type("Second line"); }
  },

  {
    id: "composer-stop-with-draft", group: "Composer", title: "Draft with Send and compact Stop",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", streamingFrames([{ type: "text", text: "Checking the retry policy now." }]));
      await ui.type("[data-testid='composer-input']", "Also check the webhook client.");
      await ui.el("[data-testid='composer-stop-btn']"); await ui.el("[data-testid='composer-send-btn']:not(:disabled)");
    }
  },
  // ── Model picker ──────────────────────────────────────────────────────────
  {
    id: "model-picker", group: "Model picker", title: "Model picker", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await openModelPicker(ui); await ui.el("[data-testid='model-item']"); }
  },
  {
    id: "model-picker-details", group: "Model picker", title: "Model details", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await openModelPicker(ui); await ui.click("[data-testid='model-info']"); await ui.el("[data-testid='model-metrics']"); }
  },
  {
    id: "model-picker-search-empty", group: "Model picker", title: "Model search: no match", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await openModelPicker(ui); await ui.type("[data-testid='model-search']", "zzqx"); }
  },
  {
    id: "model-picker-thinking", group: "Model picker", title: "Model and thinking", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await openModelPicker(ui); await ui.el("[data-testid='model-thinking']"); }
  },

  // ── Commands ──────────────────────────────────────────────────────────────
  {
    id: "command-usage", group: "Commands", title: "/usage result", setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [USAGE_STUB] }),
    run: async (ui) => { await runSlash(ui, "usage"); await ui.el("[data-testid='command-result-sheet']"); await ui.el("[data-testid='usage-summary'], [data-testid='usage-details']"); }
  },
  {
    id: "command-context", group: "Commands", title: "/context result",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/command", body: { ok: true, output: "Context usage\nSystem prompt: 12,000 tokens\nTools: 6,000 tokens\nMessages: 50,000 tokens\nFree: 132,000 tokens", agentInvoked: false } }] }),
    run: async (ui) => { await runSlash(ui, "context"); await ui.el("[data-testid='command-result-sheet']"); await ui.text("132,000"); }
  },
  {
    id: "command-rename-input", group: "Commands", title: "/rename argument sheet", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await runSlash(ui, "rename"); await ui.el("[data-testid='command-input-sheet']"); }
  },
  {
    id: "command-compact-refused", group: "Commands", title: "/compact refused",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "POST", path: "/api/rpc", rpc: "compact", body: { ok: false, error: "Nothing to compact (session too small)" } }] }),
    // The shared compaction pill owns refusals, including slash-command requests.
    run: async (ui) => { await runSlash(ui, "compact"); await ui.click("[data-testid='compact-confirm']:enabled"); await ui.el("[data-testid='compact-pill']"); await ui.text("Nothing to compact"); }
  },

  // ── Session sheets ────────────────────────────────────────────────────────
  {
    id: "session-menu", group: "Session sheets", title: "Chat actions (⋯) sheet", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='session-actions']"); await ui.el("[data-testid='session-actions-sheet'] [data-testid='session-settings']"); }
  },
  {
    id: "session-open-queued", group: "Session sheets", title: "Open on computer queued during a reply",
    setup: (env) => ({
      hash: env.chatHash(MAIN), stubs: [
        { method: "POST", path: "/api/desktop/open", body: { ok: true, queued: true } },
        { method: "GET", path: "/api/desktop/open", body: { ok: true, queued: true } },
      ]
    }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", streamingFrames([{ type: "text", text: "Checking the retry policy now." }]));
      await ui.el("[data-testid='composer-stop-btn']");
      await openSessionMenu(ui, "session-open-on-computer");
      await ui.text("Will open on your computer when this chat is idle.");
    }
  },
  {
    id: "files-sheet", group: "Session sheets", title: "Files tab: listing", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.el("[data-testid='files-tab']"); await ui.text("README.md"); }
  },
  {
    id: "files-search", group: "Session sheets", title: "Files: search the project", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.type("[data-testid='project-file-search']", "readme"); await ui.el("[data-testid='project-file-results']"); await ui.text("README.md"); }
  },
  {
    id: "file-viewer", group: "Session sheets", title: "File viewer", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.clickText("README.md", { within: "[data-testid='files-tab']", exact: true }); await ui.el("[data-testid='file-edit']"); }
  },
  {
    id: "file-editor", group: "Session sheets", title: "File editor", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.clickText("README.md", { within: "[data-testid='files-tab']", exact: true }); await ui.click("[data-testid='file-edit']"); await ui.el("[data-testid='file-editor']"); }
  },
  {
    id: "made-files", group: "Chat", title: "Files a reply made, listed under it", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB, SCRIPT_MADE_STUB] }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='made-files-all']"); await ui.click("[data-testid='made-files-all']"); await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid='made-file']").length === 5 && document.querySelector("[data-testid='made-file'] img")?.naturalWidth > 0); }
  },
  {
    id: "checks-passed", group: "Chat", title: "Under a reply: its checks passed", setup: (env) => ({ hash: env.chatHash(CHECKS) }),
    // The first turn is above the page the chat opens on: it is read once the view is near the top.
    run: async (ui) => { await ui.chat(); await ui.revealText("Refunds follow the same policy"); await showChecks(ui, "Failed charges are no longer retried", "3 checks passed"); }
  },
  {
    id: "checks-failed", group: "Chat", title: "Under a reply: one check failed, opened to its output", setup: (env) => ({ hash: env.chatHash(CHECKS) }),
    run: async (ui) => {
      await showChecks(ui, "Refunds follow the same policy", "1 of 3 checks failed", 3);
      await ui.page.evaluate(() => document.querySelectorAll("[data-testid='turn-check'] button")[1].click());
      await ui.text("expected 1 charge, got 2");
    }
  },
  {
    id: "checks-out-of-date", group: "Chat", title: "Under a reply: a check from before the last change", setup: (env) => ({ hash: env.chatHash(CHECKS) }),
    run: async (ui) => { await showChecks(ui, "The policy is called", "1 check passed, 1 out of date", 2); await ui.el("[data-testid='turn-check']"); }
  },
  {
    id: "checks-none", group: "Chat", title: "Under a reply: code changed and nothing checked it", setup: (env) => ({ hash: env.chatHash(CHECKS) }),
    run: async (ui) => { await showChecks(ui, "The pool now holds", "No checks ran"); }
  },
  ...["view", "point", "measure", "comment", "damaged"].map((state) => ({
    id: `file-viewer-model-${state}`, group: "Session sheets", title: `STL model: ${state}`,
    setup(env) {
      const path = `out/wedge-${state}.stl`;
      const points = [[0, 0, 0], [60, 0, 0], [60, 40, 0], [0, 40, 0], [0, 40, 30], [60, 40, 30]];
      const faces = [[0, 2, 1], [2, 0, 3], [0, 1, 5], [5, 4, 0], [4, 5, 2], [2, 3, 4], [4, 3, 0], [1, 2, 5]];
      const stl = state === "damaged" ? "solid wedge\nvertex 1 2 3" : `solid wedge\n${faces.map((face) =>
        `facet normal 0 0 0\nouter loop\n${face.map((i) => `vertex ${points[i].join(" ")}`).join("\n")}\nendloop\nendfacet`).join("\n")}\nendsolid wedge\n`;
      writeFileSync(`${env.row(MADE).cwd}/${path}`, stl);
      const files = [{ path, size: stl.length, mtime: now - 3_700_000, named: false }];
      return { hash: env.chatHash(MADE), stubs: [MADE_STUB, { ...SCRIPT_MADE_STUB, body: { ok: true, files } }] };
    },
    async run(ui) {
      await ui.chat();
      await ui.click("[data-testid='made-files-all']");
      await ui.click(`[data-testid='made-file'][aria-label='Open wedge-${state}.stl']`);
      if (state === "damaged") return ui.el("[data-testid='file-unreadable']");
      await ui.el("[data-testid='file-model'] canvas");
      if (state === "view") return;
      if (state === "comment") await ui.click("[aria-label='Comment on model']");
      await ui.click("[data-testid='file-model'] canvas");
      if (state === "comment") return ui.el("[data-testid='model-pin']");
      await ui.el("[data-testid='model-inspection']");
      if (state === "measure") {
        const box = await (await ui.page.$("[data-testid='file-model'] canvas")).boundingBox();
        await ui.page.mouse.click(box.width * 0.67, box.height / 2);
        await ui.page.waitForFunction(() => document.querySelector("[data-testid='model-inspection']")?.textContent.endsWith("mm") && !document.querySelector("[data-testid='model-inspection']").textContent.includes("X"));
      }
    },
  })),
  {
    id: "file-viewer-markdown", group: "Session sheets", title: "File viewer: Markdown, formatted", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='made-file'][aria-label='Open summary.md']"); await ui.el("[data-testid='file-markdown'] [data-testid='table-chart']"); }
  },
  {
    id: "file-viewer-table", group: "Session sheets", title: "File viewer: a CSV as a table, one cell picked", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='made-file'][aria-label='Open retries.csv']"); await ui.el("[data-testid='sheet-grid']"); await ui.page.evaluate(() => document.querySelectorAll("[data-testid='sheet-grid'] td")[4].click()); }
  },
  {
    id: "comment-picture", group: "Session sheets", title: "Commenting on a picture: the spot, and its words", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => {
      await openMadePicture(ui);
      await commentOnSpot(ui, 0.3, 0.3, "This corner is too dark.");
      await ui.click("[data-testid='comment-save']");
      await ui.text("1 comment");
      await commentOnSpot(ui, 0.7, 0.6, "Move this up, level with the title.");
    }
  },
  {
    id: "comment-picture-start", group: "Session sheets", title: "Commenting on a picture: before the first tap", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => { await openMadePicture(ui); await ui.el("[data-testid='comment-hint']"); }
  },
  {
    id: "comment-cell", group: "Session sheets", title: "Commenting on a cell", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => {
      await ui.chat(); await ui.click("[data-testid='made-file'][aria-label='Open retries.csv']"); await ui.el("[data-testid='sheet-grid']");
      await ui.page.evaluate(() => document.querySelectorAll("[data-testid='sheet-grid'] td")[4].click());
      await ui.click("[data-testid='comment-start']"); await ui.type("[data-testid='comment-note']", "This should match the invoice.");
    }
  },
  {
    id: "comment-paragraph", group: "Session sheets", title: "Commenting on a paragraph of a document", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => {
      await ui.chat(); await ui.click("[data-testid='made-file'][aria-label='Open summary.md']"); await ui.el("[data-testid='file-markdown'] [data-testid='table-chart']");
      await ui.click("[data-testid='comment-start']"); await ui.click("[data-testid='file-markdown'] p"); await ui.type("[data-testid='comment-note']", "Say by how many.");
    }
  },
  {
    id: "composer-comments", group: "Composer", title: "A draft holding comments on two files", setup: (env) => ({ hash: env.chatHash(MADE), stubs: [MADE_STUB] }),
    run: async (ui) => {
      await openMadePicture(ui);
      for (const [x, y, words] of [[0.3, 0.3, "This corner is too dark."], [0.7, 0.6, "Move this up, level with the title."]]) {
        await commentOnSpot(ui, x, y, words);
        await ui.click("[data-testid='comment-save']");
        await ui.page.waitForSelector("[data-testid='comment-editor']", { hidden: true });
      }
      await ui.click("[data-testid='comment-done']");
      await ui.page.waitForSelector("[data-testid='image-viewer-stage']", { hidden: true });
      await ui.click("[data-testid='sheet-close']");
      await ui.page.waitForSelector("[data-testid='file-image']", { hidden: true });
      await ui.click("[data-testid='made-file'][aria-label='Open retries.csv']"); await ui.el("[data-testid='sheet-grid']");
      await ui.page.evaluate(() => document.querySelectorAll("[data-testid='sheet-grid'] td")[4].click());
      await ui.click("[data-testid='comment-start']"); await ui.type("[data-testid='comment-note']", "This should match the invoice."); await ui.click("[data-testid='comment-save']");
      await ui.page.waitForSelector("[data-testid='comment-editor']", { hidden: true });
      await ui.click("[data-testid='sheet-close']");
      await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid='comment-row']").length === 3 && !document.querySelector("[data-testid='sheet-grid']"));
    }
  },
  {
    id: "watch-working", group: "Chat", title: "Watching another chat: working",
    setup: (env) => ({
      hash: env.chatHash(MADE), storage: { "omp-pulse-watched-chat": JSON.stringify({ path: env.path(MAIN), corner: "top-right" }) },
      stubs: [MADE_STUB, env.listingStub((r) => r.title?.includes(MAIN) ? { sessionState: undefined, status: "streaming", streaming: true, running: true, now: { state: "tool", tool: "Bash", label: "npm test -- payments", since: now - 9_000, turnStartedAt: now - 252_000, tools: 6 }, snippet: { role: "assistant", text: "The pool no longer retries. Running the payments suite to check the webhook path." } } : null)],
    }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='watch-card'][data-tone='running']"); }
  },
  {
    id: "watch-done", group: "Chat", title: "Watching another chat: done, in a lower corner",
    setup: (env) => ({ hash: env.chatHash(MADE), storage: { "omp-pulse-watched-chat": JSON.stringify({ path: env.path(MAIN), corner: "bottom-left" }) }, stubs: [MADE_STUB] }),
    run: async (ui) => { await ui.chat(); await ui.el("[data-testid='watch-card'][data-tone='success']"); }
  },
  {
    id: "file-viewer-svg", group: "Session sheets", title: "File viewer: an .svg as a picture", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.clickText("retry-flow.svg", { within: "[data-testid='files-tab']", exact: true }); await ui.el("[data-testid='file-svg-preview'] img"); await ui.page.waitForFunction(() => document.querySelector("[data-testid='file-svg-preview'] img")?.naturalWidth > 0); }
  },
  {
    id: "file-viewer-svg-source", group: "Session sheets", title: "File viewer: an .svg's source", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.clickText("retry-flow.svg", { within: "[data-testid='files-tab']", exact: true }); await ui.el("[data-testid='file-svg-toggle']"); await ui.click("[data-testid='file-svg-toggle'] [data-value='source']"); await ui.el("[data-testid='file-content']"); }
  },
  {
    id: "file-viewer-svg-broken", group: "Session sheets", title: "File viewer: a malformed .svg falls back to its text", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "files"); await ui.clickText("broken.svg", { within: "[data-testid='files-tab']", exact: true }); await ui.el("[data-testid='file-svg-unavailable']"); }
  },
  {
    id: "chat-page-links", group: "Chat", title: "Links to the computer's localhost and HTML files open as pages",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", streamingFrames([{ type: "text", text: PAGE_LINKS_REPLY }]));
      await ui.el("[data-testid='page-link']");
    }
  },
  {
    id: "page-preview-file", group: "Session sheets", title: "Page preview: an HTML file the agent wrote",
    setup: reportChat,
    run: openReport,
  },
  ...[
    ["comment", "Live preview: what to do to comment"],
    ["words", "Live preview: an element, and what should change"],
    ["pins", "Live preview: two comments, ready to send"],
    ["draft", "Live preview: its comments in the draft"],
    ["words-light", "Live preview: an element, on a light theme"],
  ].map(([step, title]) => ({
    id: `live-preview-${step}`, group: "Session sheets", title,
    setup: (env) => ({ ...reportChat(env), ...(step === "words-light" ? { storage: { "omp-appearance": JSON.stringify({ background: "light" }) } } : {}) }),
    async run(ui) {
      await openReport(ui);
      await ui.click("[data-testid='page-comment']");
      await ui.text("Tap what should change");
      if (step === "comment") return;
      const words = { h1: "Say which retries it means", ".bar": "Show the budget beside the bar" };
      for (const [selector, note] of Object.entries(words)) {
        await tapOnPage(ui, selector);
        await ui.type("[data-testid='comment-note']", note);
        if (step.startsWith("words")) return;
        await ui.click("[data-testid='comment-save']");
        await ui.el("[data-testid='comment-hint']");
        // The page comes back down from above the words.
        await ui.settle();
      }
      if (step === "pins") return;
      await ui.click("[data-testid='comment-done']");
      await ui.click("[data-testid='preview-close']");
      await ui.el("[data-testid='comment-list']");
    },
  })),
  {
    id: "live-preview-start", group: "Session sheets", title: "Live preview: what runs on the computer",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [DEV_SERVERS] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.click("[data-testid='session-preview']"); await ui.el("[data-testid='preview-server']"); }
  },
  {
    id: "live-preview-command", group: "Session sheets", title: "Live preview: a command to run on the computer first",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [DEV_SERVERS, { method: "POST", path: "/api/preview/open", status: 409, body: NEEDS_OPERATOR }] }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='preview-chip']"); await ui.el("[data-testid='preview-problem']"); }
  },
  {
    id: "live-preview-old-app", group: "Session sheets", title: "Live preview: an Android app that must be updated first",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [DEV_SERVERS], native: { status: {}, permission: { display: "granted" } } }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='preview-chip']"); await ui.el("[data-testid='preview-old-app']"); }
  },
  {
    id: "agents-sheet", group: "Session sheets", title: "Agents tab", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "agents"); await ui.el("[data-testid='agents-tab']"); }
  },
  {
    id: "timeline-sheet", group: "Session sheets", title: "Tasks tab: timeline", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "tasks"); await ui.el("[data-testid='tasks-tab'] [data-timeline-row-id]"); await ui.text("Follow-up"); }
  },
  {
    id: "session-switcher", group: "Panels", title: "Session switcher", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='session-back']"); await ui.el("[data-testid='session-switcher'] [data-testid='session-row']"); }
  },
  {
    id: "global-palette", group: "Panels", title: "Global palette: panels", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      await ui.chat(); await ui.click("[data-testid='composer-plus-btn']"); await ui.click("[data-testid='composer-commands']");
      await ui.click("[data-testid='command-palette'] input");
      await ui.page.keyboard.down("Control"); await ui.page.keyboard.press("KeyA"); await ui.page.keyboard.up("Control"); await ui.page.keyboard.press("Backspace");
      await ui.el("[data-testid='palette-panels']");
    }
  },
  ...["changes", "files", "agents", "tasks", "terminal"].map((tab) => ({
    id: `workspace-${tab}`, group: "Panels", title: `Workspace: ${tab}`, setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, tab); await ui.el(`[data-testid='workspace-tab-${tab}']`); },
  })),
  {
    id: "terminal-sheet", group: "Session sheets", title: "Terminal tab", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "terminal"); await ui.el("[data-testid='terminal-tab'] [data-testid='bash-run']"); }
  },
  {
    id: "terminal-result", group: "Session sheets", title: "Terminal result",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [{ method: "POST", path: "/api/bash", body: { ok: true, result: { output: "README.md\npackage.json\nsrc\n", exitCode: 0, cancelled: false, truncated: false } } }] }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "terminal"); await ui.type("[data-testid='terminal-tab'] input, [data-testid='terminal-tab'] textarea", "ls"); await ui.click("[data-testid='bash-run']"); await ui.el("[data-testid='bash-output']"); await ui.text("package.json"); }
  },
  {
    id: "session-settings-sheet", group: "Session sheets", title: "Chat settings", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.el("[data-testid='session-settings-sheet']"); }
  },

  // ── Settings pages (the sub-pages the UI inventory found without a state) ─
  // Notifications is a pushed page in both the browser and the Android shell.
  {
    id: "settings-notifications-help", group: "Settings pages", title: "Notifications: blocked, recovery guidance",
    setup: { notificationPermission: "denied" },
    run: async (ui) => { await openSettingsRow(ui, "Notifications", "notifications"); await ui.text("Allow them in your browser"); }
  },
  {
    id: "settings-notifications-native", group: "Settings pages", title: "Notifications in the Android app",
    setup: { native: { status: {}, permission: { display: "granted" } } },
    run: async (ui) => { await openSettingsRow(ui, "Notifications", "notifications"); await ui.text("Quiet hours"); }
  },
  {
    id: "settings-providers", group: "Settings pages", title: "Model providers (computer)", note: "administrator device can add providers",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/providers", body: { providers: PROVIDERS } }, { method: "GET", path: "/api/providers/login", body: { running: false, exitCode: null, output: "" } }] },
    run: async (ui) => { await openSettingsRow(ui, "Model providers", "providers"); await ui.el("[data-testid='provider-signed-in-row']"); await ui.el("[data-testid='provider-add']"); }
  },
  {
    id: "settings-providers-none", group: "Settings pages", title: "Model providers (computer): nothing signed in",
    setup: { stubs: [modelsStub({ body: { ok: true, data: { models: [] } } }), { method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/providers", body: { providers: PROVIDERS.map((p) => ({ ...p, signedIn: false })) } }, { method: "GET", path: "/api/providers/login", body: { running: false, exitCode: null, output: "" } }] },
    run: async (ui) => { await openSettingsRow(ui, "Model providers", "providers"); await ui.el("[data-testid='provider-empty']"); }
  },
  {
    id: "settings-providers-auth-failed", group: "Settings pages", title: "Model providers (computer): provider access failed",
    setup: { stubs: [{ method: "GET", path: "/api/device", body: DEVICE_ADMIN }, { method: "GET", path: "/api/providers", status: 500, body: { ok: false, error: "No API key for provider anthropic" } }] },
    run: async (ui) => { await openSettingsRow(ui, "Model providers", "providers"); await ui.el("[data-settings-page='providers'] [role='alert']"); }
  },
  {
    id: "settings-providers-control", group: "Settings pages", title: "Model providers (computer): control device",
    note: "A phone paired as control; the daemon refuses it the provider list (403), as the real one does. The providers that serve models, then one line: only an admin device can add providers, and how to make this phone an admin (omp-pulse pair in code). No red access error, no Add a provider row",
    setup: {
      stubs: [
        { method: "GET", path: "/api/device", body: { device: DEVICES.devices[1] } },
        { method: "GET", path: "/api/providers", status: 403, body: { ok: false, error: "forbidden" } },
        { method: "GET", path: "/api/providers/login", status: 403, body: { ok: false, error: "forbidden" } },
      ]
    },
    run: async (ui) => { await openSettingsRow(ui, "Model providers", "providers"); await ui.text("Only an admin device can add providers."); }
  },
  {
    id: "settings-providers-android-callback", group: "Settings pages", title: "Model providers (paired Android): browser callback",
    setup: {
      ompLocal: PHONE({ mode: "laptop" }), stubs: [
        { method: "GET", path: "/api/device", body: DEVICE_ADMIN },
        { method: "GET", path: "/api/providers", body: { providers: PROVIDERS } },
        {
          method: "GET", path: "/api/providers/login", body: {
            provider: "anthropic", running: true, exitCode: null,
            output: "Open this URL in your browser:\nhttps://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=capture\nWaiting for browser authentication..."
          }
        },
      ]
    },
    run: async (ui) => {
      await openSettingsRow(ui, "Model providers", "providers");
      await ui.el("button[data-testid='provider-auth-link']");
          }
  },
  {
    id: "settings-providers-phone", group: "Settings pages", title: "Model providers (phone): sign-in", note: "Android phone mode signs in through the local bridge",
    setup: { ompLocal: PHONE() },
    run: async (ui) => { await patchBridge(ui, { providers: PROVIDERS }); await openSettingsRow(ui, "Model providers", "providers"); await ui.text("Anthropic (Claude Pro/Max)"); }
  },
  {
    id: "settings-providers-phone-picker", group: "Settings pages", title: "Model providers (phone): provider menu",
    setup: { ompLocal: PHONE() },
    run: async (ui) => { await patchBridge(ui, { providers: PROVIDERS }); await openSettingsRow(ui, "Model providers", "providers"); await ui.click("[data-testid='provider-add']:not(:disabled)"); await ui.el("[data-testid='provider-add-sheet']"); }
  },
  {
    id: "settings-providers-phone-signing-in", group: "Settings pages", title: "Model providers (phone): signing in", note: "omp login is waiting for a pasted code or API key",
    setup: { ompLocal: PHONE() },
    run: async (ui) => {
      await patchBridge(ui, { providers: PROVIDERS, loginState: { provider: "anthropic", running: true, exitCode: null, output: "Open this link to sign in:\nhttps://claude.ai/oauth/authorize?code=true&client_id=9d1c250a\n\nPaste the code here if the browser doesn't return." } });
      await openSettingsRow(ui, "Model providers", "providers");
      await ui.el("[data-testid='provider-auth-link']");
      await ui.el("input[aria-label='Code, redirect link or API key']");
    }
  },
  {
    id: "settings-providers-phone-failed", group: "Settings pages", title: "Model providers (phone): sign-in failed",
    setup: { ompLocal: PHONE() },
    run: async (ui) => {
      await patchBridge(ui, { providers: PROVIDERS, loginState: { running: false, exitCode: 1, output: "Error: access_denied: the user cancelled the request" } });
      await openSettingsRow(ui, "Model providers", "providers");
      await ui.text("Anthropic (Claude Pro/Max)");
      await ui.click("[data-testid='provider-add']"); await ui.click("[data-testid='provider-openrouter']");
      await ui.el("[data-testid='provider-failed']");
    }
  },
  {
    id: "settings-run-on-phone", group: "Settings pages", title: "Run on (phone)", setup: { ompLocal: PHONE() },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-run-on']"); await ui.el("[data-testid='run-on']"); await ui.text("Connect your computer"); }
  },
  {
    id: "settings-run-on-preparing", group: "Settings pages", title: "Run on: preparing the phone runtime",
    setup: { ompLocal: PHONE({ mode: "laptop", laptopUrl: "https://studio.example-tailnet.ts.net/app/", computers: ["https://studio.example-tailnet.ts.net/app/"], phase: "installing", progress: 42, message: "Installing omp", downloadBytes: 180_000_000 }) },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-run-on']"); await ui.clickText("This phone", { within: "[data-testid='run-on']", exact: true }); await ui.text("Installing omp"); }
  },
  {
    id: "settings-run-on-error", group: "Settings pages", title: "Run on: phone setup failed",
    setup: { ompLocal: PHONE({ phase: "error", error: "Couldn't unpack the runtime: no space left on device" }) },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-run-on']"); await ui.text("Phone setup couldn"); }
  },
  {
    id: "settings-run-on-computers", group: "Settings pages", title: "Run on (computer): saved computers",
    setup: { ompLocal: PHONE({ mode: "laptop", laptopUrl: "https://studio.example-tailnet.ts.net/app/", computers: ["https://studio.example-tailnet.ts.net/app/", "https://desk.example-tailnet.ts.net/app/"] }) },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-run-on']"); await ui.el("[data-testid='computer-row']"); }
  },
  {
    id: "settings-run-on-forget", group: "Settings pages", title: "Confirm: forget a computer", note: "the trailing Forget button opens the confirmation",
    setup: { ompLocal: PHONE({ mode: "laptop", laptopUrl: "https://studio.example-tailnet.ts.net/app/", computers: ["https://studio.example-tailnet.ts.net/app/", "https://desk.example-tailnet.ts.net/app/"] }) },
    run: async (ui) => {
      await openSettings(ui); await ui.click("[data-testid='settings-run-on']"); await ui.el("[data-testid='computer-row']");
      await ui.click("[data-testid='forget-computer-button']");
      await ui.el("[data-testid='forget-computer']");
    }
  },
  {
    id: "settings-phone-access", group: "Settings pages", title: "Phone access", setup: { ompLocal: PHONE() },
    run: async (ui) => { await patchBridge(ui, { access: { storage: true, battery: true } }); await openSettingsRow(ui, "Phone access", "phone-access"); await ui.el("[data-testid='phone-tools']"); }
  },
  {
    id: "settings-phone-access-bottom", group: "Settings pages", title: "Phone access: explanations", setup: { ompLocal: PHONE() },
    run: async (ui) => { await patchBridge(ui, { access: { storage: true, battery: true } }); await openSettingsRow(ui, "Phone access", "phone-access"); await ui.revealText("App settings"); }
  },
  {
    id: "settings-repair-pairing", group: "Settings pages", title: "Repair a rejected computer pairing",
    setup: { ompLocal: PHONE({ mode: "laptop", laptopUrl: "https://studio.example-tailnet.ts.net/app/" }), stubs: [{ method: "GET", path: "/api/version", status: 401, body: { ok: false, error: "Invalid token" } }] },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-repair-pairing']"); await ui.el("[data-testid='pair-screen']"); await ui.text("Repair pairing"); }
  },
  {
    id: "settings-repair-pairing-enter", group: "Settings pages", title: "Repair pairing: enter code",
    setup: { ompLocal: PHONE({ mode: "laptop", laptopUrl: "https://studio.example-tailnet.ts.net/app/" }), stubs: [{ method: "GET", path: "/api/version", status: 401, body: { ok: false, error: "Invalid token" } }] },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-repair-pairing']"); await ui.clickText("Enter code", { exact: true }); await ui.el("#pairing-code"); }
  },
  {
    id: "settings-appearance-text", group: "Settings pages", title: "Appearance: Text tab",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-appearance']"); await ui.clickText("Text", { within: "[data-testid='appearance-tabs']", exact: true }); await ui.el("[data-testid='appearance-text-size']"); }
  },
  {
    id: "settings-appearance-chat", group: "Settings pages", title: "Appearance: Chat tab",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-appearance']"); await ui.clickText("Chat", { within: "[data-testid='appearance-tabs']", exact: true }); await ui.el("[data-settings-page='appearance'] [data-testid='appearance-wrap'], [data-settings-page='appearance'] [data-slot='row']"); }
  },
  {
    id: "settings-appearance-controls", group: "Settings pages", title: "Appearance: Controls tab",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-appearance']"); await ui.clickText("Controls", { within: "[data-testid='appearance-tabs']", exact: true }); await ui.el("[data-testid='appearance-haptics']"); }
  },
  {
    id: "settings-performance", group: "Settings pages", title: "Settings › Performance",
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-performance']"); await ui.el("[data-testid='performance-settings']"); }
  },
  {
    id: "settings-recording", group: "Settings pages", title: "Diagnostics: recording on",
    setup: { stubs: [{ method: "GET", path: "/api/telemetry", body: { ok: true, telemetry: { enabled: true, bytes: 12_900_000, limitBytes: 209_715_200, since: now - 9 * 86_400_000 } } }] },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-diagnostics']"); await ui.el("[data-testid='recording'] [data-testid='recording-delete']"); }
  },
  {
    id: "settings-omp", group: "Settings pages", title: "Settings › omp settings",
    setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp']"); await ui.el("[data-testid='omp-setting-defaultThinkingLevel']"); }
  },
  {
    id: "settings-omp-catalog", group: "Settings pages", title: "Settings › omp settings (Model tab)",
    setup: { stubs: OMP_FULL_CATALOG_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp']"); await ui.click("[data-testid='omp-settings-all']"); await ui.el("[data-testid='omp-settings-tabs']"); }
  },
  {
    id: "settings-omp-category", group: "Settings pages", title: "Settings › omp settings (Customised tab)",
    setup: { stubs: OMP_FULL_CATALOG_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp']"); await ui.click("[data-testid='omp-settings-tab-modified']"); await ui.el("[data-testid='omp-settings-section-modified']"); }
  },
  {
    id: "settings-omp-search", group: "Settings pages", title: "Settings › omp settings (search)",
    setup: { stubs: OMP_FULL_CATALOG_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp']"); await ui.click("[data-testid='omp-settings-all']"); await ui.type("[data-testid='omp-settings-search']", "compaction"); await ui.el("[data-testid='omp-settings-search-results']"); }
  },
  {
    id: "settings-agents", group: "Settings pages", title: "Settings › Agents and roles",
    setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-agents-and-roles']"); await ui.el("[data-testid='agent-setting-explore']"); }
  },
  {
    id: "settings-agent-editor", group: "Settings pages", title: "Settings › Agent editor sheet",
    setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-agents-and-roles']"); await ui.click("[data-testid='agent-setting-explore']"); await ui.el("[data-testid='agent-settings-editor']"); }
  },
  {
    id: "settings-skills", group: "Settings pages", title: "Settings › Skills",
    setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-skills']"); await ui.el("[data-testid='omp-skill-aae']"); }
  },
  {
    id: "settings-skill-detail", group: "Settings pages", title: "Settings › Skill detail reader",
    setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-skills']"); await ui.click("[data-testid='omp-skill-aae'] > button"); await ui.el("[data-testid='omp-skill-detail']"); await ui.text("Agentic Algorithm Engineering"); }
  },
  {
    id: "settings-omp-plugins", group: "Settings pages", title: "Settings › omp plugins",
    setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp-plugins']"); await ui.el("[data-testid='omp-plugin-@omp/git-helpers']"); }
  },

  // ── Usage: /usage and the header's context ring open one surface ──
  {
    id: "session-usage-bottom", group: "Usage", title: "Usage: scrolled to the details grid",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [USAGE_STUB] }),
    run: async (ui) => { await runSlash(ui, "usage"); await ui.el("[data-testid='usage-limits']"); await ui.revealText("Cache write"); }
  },
  {
    id: "session-usage-loading", group: "Usage", title: "Usage: provider limits loading",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "GET", path: "/api/omp/usage", hang: true }] }),
    run: async (ui) => { await runSlash(ui, "usage"); await ui.el("[data-testid='usage-limits-loading']"); }
  },
  {
    id: "session-usage-error", group: "Usage", title: "Usage: provider limits failed (Retry in the limits group)",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "GET", path: "/api/omp/usage", status: 502, body: { ok: false, error: "Your computer didn’t answer." } }] }),
    run: async (ui) => { await runSlash(ui, "usage"); await ui.el("[data-testid='usage-limits-error']"); }
  },
  {
    id: "session-usage-ring", group: "Usage", title: "Header context meter: opens Usage",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [USAGE_STUB, stateStub({ body: FULL_STATE })] }),
    run: async (ui) => { await ui.chat(); await finishedTurn(ui); await ui.click("[data-testid='composer-context']"); await ui.el("[data-testid='usage-context']"); await ui.text("68K"); }
  },

  // ── Chat settings, section by section ─────────────────────────────────
  {
    id: "session-settings-context", group: "Chat settings", title: "Chat settings: Context + Compact",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.el("[data-testid='settings-context']"); await ui.revealText("Compact"); }
  },
  {
    id: "session-settings-messages", group: "Chat settings", title: "Chat settings: Messages page",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.click("[data-testid='settings-messages']"); await ui.el("[data-testid='setting-steering']"); }
  },
  {
    id: "session-settings-behaviour", group: "Chat settings", title: "Chat settings: this conversation's switches and More",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE }), controlsStub({ body: CONTROLS })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.el("[data-testid='settings-cache']"); await ui.revealText("Keep replies fast"); }
  },
  {
    id: "session-settings-choice", group: "Chat settings", title: "Chat settings: a Messages choice changed inline (no nested sheet)",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.click("[data-testid='settings-messages']"); await ui.click("[data-testid='setting-steering']"); await ui.el("[role='menuitemradio'], [role='menuitem']"); }
  },
  {
    id: "session-settings-spending", group: "Chat settings", title: "Chat settings: Spending caps page",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE }), controlsStub({ body: CONTROLS }), OMP_CONFIG_STUB] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.click("[data-testid='settings-spending']"); await ui.el("[data-testid='session-warn-cost']"); await ui.text("Stop at"); }
  },
  {
    id: "session-settings-prewalk", group: "Chat settings", title: "Chat settings: Switch model after planning",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE }), controlsStub({ body: CONTROLS }), { method: "GET", path: "/api/omp/models", body: OMP_MODELS_FIXTURE }] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.click("[data-testid='settings-prewalk']"); await ui.el("[data-testid='prewalk-target']"); }
  },
  {
    id: "session-compact-sheet", group: "Chat settings", title: "Session: Compact sheet",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE })] }),
    run: async (ui) => {
      await ui.chat();
      await focusComposer(ui);
      await ui.page.keyboard.type("/compact");
      await ui.click("[data-testid='slash-palette'] [data-slot='row']");
      await ui.el("[data-testid='compact-sheet'] [data-testid='compact-style']");
    }
  },
  {
    id: "session-settings-outdated", group: "Chat settings", title: "Chat settings: desktop extension too old for conversation controls",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE }), controlsStub({ body: { ok: false, code: "desktop_extension_outdated", error: "omp on your computer is running an older Pulse extension. Restart omp there to use these controls." } })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.el("[data-testid='controls-outdated']"); await ui.revealText("Restart omp on your computer"); }
  },
  {
    id: "session-settings-compact-confirm", group: "Chat settings", title: "Chat settings: confirm compaction (inline)",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ body: FULL_STATE })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.clickText("Compact"); await ui.el("[data-testid='compact-confirm']"); }
  },
  {
    id: "session-settings-loading", group: "Chat settings", title: "Chat settings: loading",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ hang: true })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.text("Loading settings"); }
  },
  {
    id: "session-settings-owned", group: "Chat settings", title: "Chat settings: open on the computer",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ status: 409, body: { ok: false, error: "This session is open in a desktop terminal.", code: "session_owned_by_terminal" } })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.text("Open on your computer"); }
  },
  {
    id: "session-settings-error", group: "Chat settings", title: "Chat settings: failed to load",
    setup: (env) => ({ hash: env.chatHash(MAIN), stubs: [stateStub({ status: 500, body: { ok: false, error: "Your computer didn’t answer. The chat may still be starting." } })] }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.text("Couldn’t load settings"); }
  },

  // ── Model picker states ───────────────────────────────────────────────────
  {
    id: "model-picker-loading", group: "Model picker", title: "Model picker: loading", setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [modelsStub({ hang: true })] }),
    run: async (ui) => { await openModelPicker(ui); await ui.el("[data-testid='model-picker']"); }
  },
  {
    id: "model-picker-stalled", group: "Model picker", title: "Model picker: taking longer than usual", setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [modelsStub({ hang: true })] }),
    run: async (ui) => { await openModelPicker(ui); await ui.text("Taking longer than usual"); }
  },
  {
    id: "model-picker-empty", group: "Model picker", title: "Model picker: no models (no provider signed in)", setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [modelsStub({ body: { ok: true, data: { models: [] } } })] }),
    run: async (ui) => { await openModelPicker(ui); await ui.text("Add a provider"); }
  },
  {
    id: "model-picker-auth", group: "Model picker", title: "Model picker: provider sign-in needed", setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [modelsStub({ status: 500, body: { ok: false, error: "No API key for provider anthropic" } })] }),
    run: async (ui) => { await openModelPicker(ui); await ui.el("[data-testid='model-load-failed']"); }
  },
  {
    id: "model-picker-speed", group: "Model picker", title: "Model picker: model speed choices",
    setup: (env) => {
      const model = { provider: "openai-codex", id: "gpt-5.5", name: "GPT-5.5" };
      return {
        hash: env.chatHash("tsconfig"), stubs: [
          {
            method: "POST", path: "/api/rpc", rpc: "get_model_picker", body: {
              ok: true, data: {
                rows: [{ ...model, current: true, thinking: ["low", "medium", "high"] }], recent: 1, total: 1,
              }
            }
          },
          stateStub({
            body: {
              ok: true, data: {
                ...FULL_STATE.data, model, modelSpeed: {
                  provider: model.provider, modelId: model.id, choices: ["std", "fast", "slow", "ultrafast"],
                  configured: "std", active: "std",
                }
              }
            }
          }),
        ]
      };
    },
    run: async (ui) => {
      await openModelPicker(ui);
      await ui.click("[data-testid='model-speed']"); await ui.el("[data-testid='model-speed-ultrafast']");
    }
  },

  // ── ⋯ menu destinations ───────────────────────────────────────────────────
  {
    id: "session-menu-rename", group: "Session menu", title: "⋯ › Rename", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-rename"); await ui.el("[data-testid='command-input-sheet']"); }
  },

  // ── Workspace: Changes with content ───────────────────────────────────────
  {
    id: "workspace-changes-files", group: "Workspace", title: "Workspace › Changes: files", note: "a git repo with two changed files",
    setup: (env) => ({
      hash: env.chatHash(MAIN), stubs: [{
        method: "GET", path: "/api/changes", body: {
          ok: true, cwd: "/tmp/omp-ux-cwd", repoRoot: "/tmp/omp-ux-cwd", branch: "main", notRepo: false, truncated: false, totals: { files: 2, additions: 4, deletions: 2 }, files: [
            { path: "src/webhook/client.ts", status: "modified", additions: 3, deletions: 2, binary: false, patch: "@@ -10,5 +10,6 @@ export async function send(req) {\n   const budget = retryBudget(req);\n-  for (let i = 0; i < budget + 1; i++) {\n-    await attempt(req);\n+  for (let i = 0; i < budget; i++) {\n+    const ok = await attempt(req);\n+    if (ok) return;\n   }\n", patchTruncated: false },
            { path: "src/webhook/retry.ts", status: "added", additions: 1, deletions: 0, binary: false, patch: "@@ -0,0 +1,1 @@\n+export const retryBudget = (req) => req.budget ?? 3;\n", patchTruncated: false },
          ]
        }
      }]
    }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "changes"); await ui.el("[data-testid='changes-list']"); }
  },
  {
    id: "workspace-changes-expanded", group: "Workspace", title: "Workspace › Changes: a file expanded",
    setup: (env) => ({
      hash: env.chatHash(MAIN), stubs: [{
        method: "GET", path: "/api/changes", body: {
          ok: true, cwd: "/tmp/omp-ux-cwd", repoRoot: "/tmp/omp-ux-cwd", branch: "main", notRepo: false, truncated: false, totals: { files: 1, additions: 3, deletions: 2 }, files: [
            { path: "src/webhook/client.ts", status: "modified", additions: 3, deletions: 2, binary: false, patch: "@@ -10,5 +10,6 @@ export async function send(req) {\n   const budget = retryBudget(req);\n-  for (let i = 0; i < budget + 1; i++) {\n-    await attempt(req);\n+  for (let i = 0; i < budget; i++) {\n+    const ok = await attempt(req);\n+    if (ok) return;\n   }\n", patchTruncated: false },
          ]
        }
      }]
    }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "changes"); await ui.click("[data-testid='changes-file'] button"); await ui.text("retryBudget"); }
  },

  ...[
    ["composer-reply", "Prediction in the empty message box"],
    ["composer-reply-focused", "Space to accept the inline prediction"],
    ["composer-reply-draft", "Suggested replies beside an existing draft"],
    ["composer-reply-choices", "Add a suggested reply below the draft"],
  ].map(([id, title]) => ({
    id, title, group: "Composer",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [{ type: "entries", entries: [
        { type: "message", id: "reply-ready", message: { role: "assistant", responseId: "ready", stopReason: "stop",
          content: [{ type: "text", text: "The imports resolve now. I haven’t run the tests yet." }] } },
        { type: "model_usage", id: "reply-offer", parentId: "reply-ready",
          composerPrediction: "Run the tests and show me what fails.\nShow me the diff" },
      ] }]);
      await ui.el('[data-testid="composer-reply-ghost"]');
      if (id === "composer-reply-focused") {
        await ui.click('[data-testid="composer-input"]');
        await ui.el('[data-testid="composer-reply-hint"]');
      } else if (id !== "composer-reply") {
        await ui.type('[data-testid="composer-input"]', "Check Windows as well.");
        if (id === "composer-reply-choices") {
          await ui.click('[data-testid="composer-replies"]');
          await ui.el('[data-testid="composer-reply-choice"]');
        }
      }
    },
  })),
  {
    id: "composer-storage-full", group: "Composer", title: "Unsaved draft on a full device",
    setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => {
      await ui.chat();
      await ui.page.evaluate(() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("omp-draft:")) throw new DOMException("Full", "QuotaExceededError");
          write.call(this, key, value);
        };
      });
      await ui.type("[data-testid='composer-input']", "Check the retry budget before we send this.");
      await ui.el("[data-testid='draft-storage-warning']");
    }
  },
  ...[
    ["diff", "Changes: review a saved HTML file"],
    ["source", "Changes: read the working file"],
    ["preview", "Changes: preview the saved page"],
  ].map(([step, title]) => ({
    id: `workspace-html-${step}`, group: "Workspace", title,
    setup: (env) => {
      // The daemon itself opens the page, so the file is there.
      const folder = env.row(MAIN).cwd;
      mkdirSync(`${folder}/web`, { recursive: true });
      writeFileSync(`${folder}/web/report.html`, WORKSPACE_REPORT);
      return { hash: env.chatHash(MAIN), stubs: [
        { method: "GET", path: "/api/changes", body: {
          ok: true, cwd: folder, repoRoot: folder, branch: "main", notRepo: false, truncated: false,
          totals: { files: 1, additions: 2, deletions: 1 }, files: [
            { path: "web/report.html", status: "modified", additions: 2, deletions: 1, binary: false, patchTruncated: false,
              patch: `@@ -9,3 +9,4 @@
 <h1>Retry report</h1>
-<p>Retry all errors.</p>
+<p class="ok">Retry 429 and 5xx.</p>
+<p>Skip other 4xx responses.</p>
 <progress value="3" max="5"></progress>\n` },
          ]
        } },
        { method: "GET", path: "/api/file", body: { ok: true, content: WORKSPACE_REPORT, size: WORKSPACE_REPORT.length } },
        { method: "POST", path: "/api/preview/file", real: true },
      ] };
    },
    run: async (ui) => {
      await ui.chat(); await openWorkspaceTab(ui, "changes");
      await ui.click("[data-testid='changes-file'] button");
      await ui.el("[data-testid='changes-open-file']");
      if (step === "diff") return;
      await ui.click("[data-testid='changes-open-file']");
      await ui.el("[data-testid='file-preview-page']");
      if (step !== "preview") return;
      await ui.click("[data-testid='file-preview-page']");
      await ui.el("[data-testid='live-page'][data-painted]");
      await previewFrameShows(ui, "h1");
    }
  })),

  // ── Other secondary sheets that had no state ──────────────────────────────
  {
    id: "composer-history-sheet", group: "Sheets", title: "Composer + › History", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='composer-plus-btn']"); await ui.click("[data-testid='composer-plus-sheet'] [data-testid='composer-history']"); await ui.el("[data-testid='history-sheet']"); }
  },
  {
    id: "composer-skills-sheet", group: "Sheets", title: "Composer + › Insert skill", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='composer-plus-btn']"); await ui.click("[data-testid='composer-plus-sheet'] [data-testid='composer-insert-skill']"); await ui.el("[data-testid='skill-picker']"); }
  },
  {
    id: "pair-help-sheet", group: "Sheets", title: "Pairing help sheet", setup: {
      unpaired: true,
      stubs: [{ method: "POST", path: "/api/pair", status: 401, body: { ok: false, error: "That pairing code has expired. Generate a new one on the desktop." } }]
    },
    run: async (ui) => {
      await ui.clickText("Enter code", { exact: true }); await ui.type("#pairing-code", "000000"); await ui.clickText("Connect", { exact: true });
      await ui.el("#pairing-code-error [role='alert']"); await ui.clickText("Help", { exact: true }); await ui.text("New code");
    }
  },
  {
    id: "workspace-tasks-row-actions", group: "Sheets", title: "Tasks › row actions sheet", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "tasks"); await ui.el("[data-testid='tasks-tab'] [data-timeline-row-id]"); await ui.click("[data-testid='timeline-row-menu']"); await ui.el("[data-testid='timeline-row-actions']"); }
  },
  // ── Notice stack ──────────────────────────────────────────────────────────
  { id: "toast-undo", group: "Notices", title: "Undo with its real deadline", run: deleteWithUndo },
  {
    id: "toast-two", group: "Notices", title: "Undo protected beside a passive toast",
    run: async (ui) => {
      await deleteWithUndo(ui); await ui.toast({ message: "Link copied", tone: "success" });
      await ui.page.waitForFunction(() => document.querySelectorAll("[data-slot='toast']").length === 2);
      await ui.text("Undo");
    }
  },
  {
    id: "toast-error-expanded", group: "Notices", title: "Long error expanded by a tap",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat();
      await ui.toast({ message: "The session could not be renamed because it is open in a desktop terminal without the omp-pulse extension. Your draft is kept on this phone.", tone: "error" });
      await ui.click("[data-slot='toast'] [data-slot='notice-pill']");
      await ui.el("[data-slot='toast'] .break-words:not(.line-clamp-2)");
    }
  },
  {
    id: "toast-over-terminal", group: "Notices", title: "The terminal makes room for a notice: its field and Run stay clear",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await openWorkspaceTab(ui, "terminal"); await ui.el("[data-testid='terminal-tab'] [data-testid='bash-run']");
      await ui.toast({ message: "gone/model isn't available here. Using local/current." });
    }
  },
  {
    id: "toast-reply-ready", group: "Notices", title: "Reply ready: conversation title, Open and Dismiss",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat();
      await ui.toast({ message: "Reply ready", tone: "success", title: MAIN, open: ui.env.chatHash(MAIN), dismissible: true });
      await ui.text(MAIN); await ui.el("[data-slot='toast'] button");
    }
  },
  {
    id: "chat-extension-feedback", group: "Notices", title: "A hook warning above the input, no standing labels or footer",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await extensionUpdates(ui); }
  },
  {
    id: "chat-extension-quiet", group: "Notices", title: "Two statuses and a widget, no change in composer height",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await extensionUpdates(ui);
      await ui.click("[data-testid='extension-notice'] button[aria-label='Dismiss notice']");
      await ui.page.waitForFunction(() => !document.querySelector("[data-testid='extension-notice']"));
    }
  },
  {
    id: "chat-extension-menu", group: "Notices", title: "Routine updates in the + menu",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await extensionUpdates(ui, { warning: false });
      await ui.click("[data-testid='composer-plus-btn']");
      await ui.el("[data-testid='composer-extensions']");
    }
  },
  {
    id: "chat-extension-reader", group: "Notices", title: "Extensions: notices, status and the full widget",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await extensionUpdates(ui);
      await ui.click("[data-testid='extension-notice-toggle']");
      await ui.el("[data-testid='extension-sheet'] [data-testid='extension-widget']");
    }
  },
  {
    id: "chat-extension-plugin", group: "Plugins", title: "Host usage in Extensions, reached through the + menu",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), enforceCsp: true }),
    run: async (ui) => {
      await ui.chat();
      await serveHostUsagePlugin(ui, [HOST_USAGE]);
      await ui.click("[data-testid='composer-plus-btn']");
      await nudgeUntil(ui, "[data-testid='composer-extensions']");
      await ui.click("[data-testid='composer-extensions']");
      await ui.el("[data-testid='extension-sheet'] [data-testid='plugin-chip']");
    }
  },
  {
    id: "chat-agents-running", group: "Live turn", title: "Three agents share one line and one Message action",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }), run: runningWorkers,
  },
  {
    id: "chat-agents-recipients", group: "Live turn", title: "Pick a recipient without scrolling sideways",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await runningWorkers(ui);
      await ui.click("[data-testid='composer-agent-target']");
      await ui.el("[data-testid='agent-recipient-sheet'] [data-testid='agent-recipient']");
    }
  },
  // A narrator's brief (plain-english extension): card above the composer, then the sheet.
  {
    id: "chat-narration-working", group: "Notices", title: "Narrator row: stage progress and the stage in hand, a dot for what is new",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), storage: { "narration-seen:omp-pulse-oss": String(NARRATION.seenAt) } }),
    run: async (ui) => { await narrate(ui, NARRATION.working); await ui.el("[data-testid='narration-new']"); }
  },
  {
    id: "chat-narration-needs-you", group: "Notices", title: "Narrator row: the agent is waiting on a decision",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await narrate(ui, NARRATION.needsYou); await ui.el("[data-testid='narration-card'][data-state='waiting']"); }
  },
  {
    id: "chat-narration-brief", group: "Notices", title: "Narrator sheet: goal, progress with what it is doing now, approach",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), storage: { "narration-seen:omp-pulse-oss": String(NARRATION.seenAt) } }),
    run: async (ui) => { await narrate(ui, NARRATION.working); await openBrief(ui); await ui.el("[data-testid='narration-stages']"); }
  },
  {
    id: "chat-narration-brief-ledgers", group: "Notices", title: "Narrator sheet scrolled: decisions with Change, checks",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), storage: { "narration-seen:omp-pulse-oss": String(NARRATION.seenAt) } }),
    run: async (ui) => {
      await narrate(ui, NARRATION.working); await openBrief(ui);
      await ui.page.evaluate(() => {
        const decided = document.querySelector("[data-testid='narration-decision']");
        decided?.closest("section")?.scrollIntoView({ block: "start" });
      });
    }
  },
  {
    id: "chat-narration-needs-you-brief", group: "Notices", title: "Narrator sheet when the agent needs you",
    setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await narrate(ui, NARRATION.needsYou); await openBrief(ui); await ui.el("[data-testid='narration-needs-you']"); }
  },
  {
    id: "sessions-link-banner", group: "Sessions", title: "Connection banner above cached rows",
    setup: cachedLinkFailure,
    run: async (ui) => {
      await ui.sessions(); await ui.probeLink(); await ui.el("[data-testid='session-switcher'][data-open] [data-testid='link-banner']"); await ui.el("[data-testid='session-row']");
      // Chat notices are portalled above screen layers; a covered chat must
      // not leave a second Retry floating over this page's connection banner.
      await ui.page.waitForFunction(() => !document.querySelector("[data-testid='chat-offline-hint']"));
    }
  },

  // ── Plugins ───────────────────────────────────────────────────────────────
  {
    id: "settings-plugins", group: "Plugins", title: "Settings › Pulse plugins", note: "Three rows: one on (host-usage, compact with Details), one awaiting review (expanded permissions and sources), one invalid with its reason",
    setup: { enforceCsp: true },
    run: async (ui) => { await serveHostUsagePlugin(ui, PLUGIN_CATALOGUE); await openSettingsRow(ui, "Pulse plugins", "plugins"); await ui.el("[data-testid='plugins-settings'] [data-testid='plugin-row']"); }
  },
  {
    id: "settings-plugins-details", group: "Plugins", title: "An enabled plugin with its settings open",
    setup: { stubs: [pluginsStub([HOST_USAGE])] },
    run: async (ui) => {
      await openSettingsRow(ui, "Pulse plugins", "plugins");
      await ui.click("[data-testid='plugin-details-toggle']");
      await ui.el("[data-testid='plugin-details-toggle'][aria-expanded='true']");
    }
  },
  {
    id: "settings-plugins-empty", group: "Plugins", title: "Settings › Pulse plugins, none installed", note: "Empty state explains where plugins live and the link command",
    setup: { stubs: [pluginsStub([])] },
    run: async (ui) => { await openSettingsRow(ui, "Pulse plugins", "plugins"); await ui.el("[data-testid='plugins-empty']"); }
  },
  {
    id: "drawer-plugin-chips", group: "Plugins", title: "Drawer with host-usage chips", note: "The shipped example runs in its sandbox: a load chip and a memory chip under the drawer links",
    setup: { enforceCsp: true },
    run: async (ui) => { await runHostUsagePlugin(ui); await ui.el("[data-testid='plugin-slot-drawer'] [data-testid='plugin-chip']"); }
  },
  {
    id: "plugin-page", group: "Plugins", title: "Plugin page: host-usage", note: "Host card and Sandbox check card; every sandbox row must read blocked (none reachable)",
    setup: { enforceCsp: true },
    run: async (ui) => {
      await runHostUsagePlugin(ui);
      await ui.click("[data-testid='plugin-slot-drawer'] [data-testid='plugin-chip']");
      await ui.el("[data-testid='plugin-page']");
      await ui.text("Sandbox check");
      await ui.text("blocked");
    }
  },
  {
    id: "workspace-plugin", group: "Plugins", title: "Workspace: one plugin's tab (host-usage)", setup: (env) => ({ hash: env.chatHash(MAIN), enforceCsp: true }),
    note: "A sixth dock cell, Plugins, after Terminal: six equal cells, no label cut, the pill under Plugins. The drawer title names the plugin (Host usage); the page is its Host card and a Refresh button, with no picker row",
    run: async (ui) => {
      await ui.chat();
      await serveHostUsagePlugin(ui, [HOST_USAGE]);
      await nudgeUntil(ui, "[data-testid='workspace-tabs'] [data-value='plugins']");
      await openWorkspaceTab(ui, "plugins");
      await ui.el("[data-testid='workspace-tab-plugins'] [data-testid='plugin-view'][data-plugin='host-usage']");
      await ui.text("memory used");
    }
  },
  {
    id: "workspace-plugins-picker", group: "Plugins", title: "Workspace: two plugins share the Plugins tab", setup: (env) => ({ hash: env.chatHash(MAIN), enforceCsp: true }),
    note: "A row of the two plugins' names under the drawer title (Plugins), Session facts selected in violet; its card names this conversation's title, model and folder",
    run: async (ui) => {
      await ui.chat();
      await servePlugins(ui, {
        plugins: [HOST_USAGE, SESSION_FACTS],
        scripts: { "host-usage": exampleScript("host-usage"), "session-facts": SESSION_FACTS_SCRIPT },
        readings: Object.fromEntries(Object.entries(HOST_READINGS).map(([source, text]) => [`host-usage/${source}`, text])),
      });
      await nudgeUntil(ui, "[data-testid='workspace-tabs'] [data-value='plugins']");
      await openWorkspaceTab(ui, "plugins");
      await ui.click("[data-testid='plugins-tab-choice'][data-plugin='session-facts']");
      await ui.text("This chat");
    }
  },

  // ── Plugins: slice 2 surfaces ────────────────────────────────────────────
  {
    id: "settings-plugins-review", group: "Plugins", title: "Settings › Pulse plugins: review of permissions, actions and options",
    note: "One plugin awaiting review. Look for the Sees lines (titles, folders and models; tool claims; message claims), the Can lines (put text in the message box, send messages), one line per host action with its {arg} pattern, and the three option controls (switch, choice, text field), none clipped at 390 px",
    setup: { stubs: [pluginsStub([OPS_HELPER])] },
    run: async (ui) => {
      await openSettingsRow(ui, "Pulse plugins", "plugins");
      await ui.el("[data-testid='plugin-review-sees']");
      await ui.el("[data-testid='plugin-review-can']");
      await ui.el("[data-testid='plugin-review-actions']");
      await ui.el("[data-testid='plugin-option'][data-option='prefix']");
      await ui.page.evaluate(() => document.querySelector("[data-testid='plugin-review-actions']")?.scrollIntoView({ block: "center" }));
      await ui.quiet();
    }
  },
  {
    id: "session-rows-plugin-chips", group: "Plugins", title: "Chats list: a plugin chip on every row",
    note: "Each row should end its meta line with a model-family chip, wrapping cleanly beside the existing meta text; nothing may push the row taller than its neighbours without a reason",
    setup: { enforceCsp: true },
    run: async (ui) => {
      await openChatsList(ui);
      await servePlugins(ui, { plugins: [ROW_CHIPS], scripts: { "row-chips": ROW_CHIPS_SCRIPT } });
      await nudgeUntil(ui, "[data-testid='plugin-row-badges'] [data-testid='plugin-chip']");
    }
  },
  {
    id: "session-menu-plugin-items", group: "Plugins", title: "Chat actions sheet: plugin items",
    note: "Two plugin rows under the plugin's name (\"Quick prompts\") after the built-in actions, each with a detail line; they must read as the plugin's, not as app actions",
    setup: { enforceCsp: true },
    run: async (ui) => {
      await openChatsList(ui);
      await servePlugins(ui, { plugins: [QUICK_PROMPTS], scripts: { "quick-prompts": QUICK_PROMPTS_SCRIPT } });
      await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']");
      await ui.click("[data-testid='drawer-action-more']");
      await ui.el("[data-testid='action-sheet']");
      await nudgeUntil(ui, "[data-testid='action-sheet'] [data-testid='plugin-menu-item']");
    }
  },
  {
    id: "composer-plus-plugin-items", group: "Plugins", title: "Composer plus sheet: plugin actions", setup: (env) => ({ hash: env.chatHash("tsconfig"), enforceCsp: true }),
    note: "Plugin rows after the built-in items (Commands is the last built-in), under the plugin's name, each with a detail line",
    run: async (ui) => {
      await ui.chat();
      await servePlugins(ui, { plugins: [QUICK_PROMPTS], scripts: { "quick-prompts": QUICK_PROMPTS_SCRIPT } });
      await ui.click("[data-testid='composer-plus-btn']");
      await nudgeUntil(ui, "[data-testid='composer-plus-sheet'] [data-testid='plugin-menu-item']");
    }
  },
  {
    id: "transcript-tool-card", group: "Plugins", title: "Transcript: a plugin card for a bash call", setup: (env) => ({ hash: env.chatHash("CI is red"), enforceCsp: true }),
    note: "In the default Summary mode the plugin's card sits in the conversation directly under its stretch's \"Worked for …\" chip: key/value rows, then a progress bar, under the plugin's name, with a Show original button (which opens the stock tool detail sheet). No stock tool row may appear beside it",
    run: async (ui) => {
      await ui.chat();
      await servePlugins(ui, { plugins: [BASH_CARD], scripts: { "bash-card": BASH_CARD_SCRIPT } });
      const card = "[data-testid='plugin-tool-card'][data-plugin='bash-card']";
      await nudgeUntil(ui, card);
      await ui.page.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }), card);
      await ui.quiet();
      await ui.el(`${card} [data-testid='plugin-show-original']`);
    }
  },
  {
    id: "provider-usage-page", group: "Plugins", title: "Plugin page: provider usage", setup: { enforceCsp: true },
    note: "The shipped example from omp usage output: a card per provider with a bar per window. anthropic's 5 hour window is at 96% and must read as an error; the others stay neutral; \"resets in\" and \"Fetched\" lines are present",
    run: async (ui) => {
      await servePlugins(ui, { plugins: [PROVIDER_USAGE], scripts: { "provider-usage": exampleScript("provider-usage") }, readings: providerUsageReadings });
      await openPluginPageFromDrawer(ui);
      await ui.text("5 hour window");
      await ui.text("resets in");
    }
  },
  {
    id: "systemd-timers-page", group: "Plugins", title: "Plugin page: systemd timers", setup: { enforceCsp: true },
    note: "The shipped example: a list of user timers with next/last run and the service state. photo-sync's service has failed and must read as an error; a timer with no next run is hidden by default",
    run: async (ui) => {
      await servePlugins(ui, { plugins: [SYSTEMD_TIMERS], scripts: { "systemd-timers": exampleScript("systemd-timers") }, readings: systemdTimersReadings });
      await openPluginPageFromDrawer(ui);
      await ui.text("photo-sync");
      await ui.text("Tap a timer to run its service now.");
    }
  },
  // ── Screens a reader reaches less often ───────────────────────────────────
  {
    id: "screen-failed", group: "Notices", title: "A screen that couldn't load", note: "its lazy chunk never arrived",
    setup: (env) => ({ hash: env.chatHash(MAIN), refuse: [/ChatScreen/] }),
    run: (ui) => ui.text("Couldn’t")
  },
  {
    id: "pair-scan", group: "Pairing", title: "Scanner", mask: ["video"], setup: { unpaired: true },
    run: async (ui) => { await ui.click("button:has(.lucide-qr-code)"); await ui.text("Enter code instead"); }
  },
  {
    id: "settings-saved-work", group: "Settings pages", title: "Saved work after a repaired pairing",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), ompLocal: PHONE({ mode: "laptop", laptopUrl: "https://studio.example-tailnet.ts.net/app/" }), stubs: [{ method: "GET", path: "/api/version", status: 401, body: { ok: false, error: "Invalid token" } }, { method: "POST", path: "/api/pair", body: { ok: true, token: env.token } }] }),
    run: async (ui) => {
      await focusComposer(ui); await ui.page.keyboard.type("Also check the Android build");
      await openSettings(ui); await ui.click("[data-testid='settings-repair-pairing']"); await ui.clickText("Enter code", { exact: true });
      await ui.type("#pairing-code", "483920"); await ui.clickText("Repair pairing", { within: "form", exact: true });
      await ui.clickText("View saved work");
      await ui.text("Also check the Android build");
    }
  },
  ...[
    ["side-questions", "Side questions", (ui) => ui.text("Side questions")],
    ["side-question", "A side question", async (ui) => { await ui.clickText("Does the backoff reset"); await ui.text("Only after a success"); }],
  ].map(([id, title, open]) => ({
    id, group: "Session sheets", title, setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [
        ["b1", "Which callers still pass a retry count?", "Two: the webhook client and the nightly export."],
        ["b2", "Does the backoff reset between attempts?", "Only after a success. A failed attempt doubles the wait, up to `maxDelay`."],
      ].map(([record, question, answer]) => ev({ type: "btw_record", record: { id: record, leafId: null, question, answer, status: "complete", createdAt: now - 600_000, updatedAt: now - 590_000 } })));
      await ui.click("[data-testid='composer-input']"); await ui.page.keyboard.type("/btw "); await ui.click("[data-testid='composer-send-btn']");
      await open(ui);
    }
  })),
  {
    id: "goal-sheet", group: "Session sheets", title: "Goal", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [ev({ type: "goal_updated", goal: { id: "g1", objective: "Every payment call retries at most once, with a test that proves it.", status: "active", tokensUsed: 42_000, tokenBudget: 200_000, updatedAt: now } })]);
      await ui.click("[data-testid='goal-chip']"); await ui.el("[data-testid='goal-sheet']");
    }
  },
  {
    id: "loop-sheet", group: "Session sheets", title: "Loop", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [ev({ type: "loop_updated", loop: { state: "running", limit: { kind: "iterations", initial: 5, remaining: 3 }, condition: { command: "npm test", until: true } } })]);
      await ui.click("[data-testid='loop-chip']"); await ui.el("[data-testid='loop-sheet']");
    }
  },
  ...[
    ["jobs-panel", "Jobs and services", "Jobs and services", async (ui) => { await ui.clickText("App preview"); await ui.text("ready in 412 ms"); }],
    ["mcp-panel", "MCP servers", "MCP servers", (ui) => ui.text("calendar")],
  ].map(([id, title, row, open]) => ({
    id, group: "Chat settings", title,
    setup: (env) => ({
      hash: env.chatHash("tsconfig"), stubs: [
        { method: "GET", path: "/api/omp/jobs/logs*", body: { ok: true, lines: ["VITE v8.0.1  ready in 412 ms", "", "  Local: http://localhost:5173/"] } },
        { method: "GET", path: "/api/omp/jobs*", body: { ok: true, jobs: [
          { id: "proc:dev", label: "App preview", kind: "proc", state: "running", startedAt: now - 330_000 },
          { id: "proc:test", label: "Test watcher", kind: "proc", state: "failed", startedAt: now - 3_600_000 },
          { id: "mcp:cal", label: "calendar", kind: "mcp", state: "ready" }] } },
        { method: "GET", path: "/api/omp/mcp*", body: { ok: true, servers: [
          { name: "calendar", enabled: true, status: "Connected", transport: "http", toolCount: 6 },
          { name: "files", enabled: false, status: "Disconnected", transport: "stdio", toolCount: 0 },
          { name: "tickets", enabled: true, status: "Failed", transport: "http", toolCount: 0, error: "Connection closed" }] } },
      ]
    }),
    run: async (ui) => { await ui.chat(); await openSessionMenu(ui, "session-settings"); await ui.clickText(row, { within: "[data-testid='session-settings-sheet']", exact: true }); await open(ui); }
  })),
  {
    id: "device-context-sheet", group: "Composer", title: "Device context", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => { await ui.chat(); await ui.click("[data-testid='composer-plus-btn']"); await ui.click("[data-testid='composer-device-context']"); await ui.el("[data-testid='device-context-preview']"); }
  },
  {
    id: "image-markup", group: "Composer", title: "Mark up a picture", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await (await ui.page.$("input[type='file'][multiple]")).uploadFile(await tmpPng());
      await ui.click("[data-testid='attachment-annotate']"); await ui.el("[data-testid='image-annotator-canvas']"); await ui.settle();
      const box = await ui.page.$eval("[data-testid='image-annotator-canvas']", (canvas) => { const { x, y, width, height } = canvas.getBoundingClientRect(); return { x, y, width, height }; });
      const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
      await ui.page.mouse.move(...at(0.3, 0.3)); await ui.page.mouse.down(); for (let i = 1; i <= 12; i++) await ui.page.mouse.move(...at(0.3 + i * 0.03, 0.3 + Math.sin(i) * 0.08)); await ui.page.mouse.up();
    }
  },
  {
    id: "timeline-move", group: "Sheets", title: "Tasks: go back to an earlier point", setup: (env) => ({ hash: env.chatHash(MAIN) }),
    run: async (ui) => { await ui.chat(); await openWorkspaceTab(ui, "tasks"); await ui.click("[data-testid='timeline-row-menu']"); await ui.click("[data-testid='timeline-go-here']"); await ui.el("[data-testid='timeline-move-options']"); }
  },
  {
    id: "agent-transcript", group: "Panels", title: "An agent's own chat",
    setup: (env) => {
      const text = [
        { role: "user", content: [{ type: "text", text: "Find every caller that sets its own retry count, and say whether the shared limit covers it." }] },
        { role: "assistant", content: [{ type: "text", text: "Two callers set their own:\n\n- `webhooks/client.ts` retries **3** times\n- `jobs/export.ts` retries **5** times\n\nThe shared limit covers both once they stop passing a count." }] },
      ].map((message, i) => JSON.stringify({ type: "message", id: `scout-${i}`, timestamp: new Date(now - 60_000 + i * 1000).toISOString(), message }) + "\n").join("");
      return { hash: env.chatHash("tsconfig"), stubs: [
        { method: "GET", path: "/api/agents/roster*", body: { ok: true, connectionId: "c1", agents: [{ id: "scout-1", kind: "sub", displayName: "Check the retry budget", createdAt: now, status: "running", hasSessionFile: true }] } },
        { method: "GET", path: "/api/agents/transcript*", body: { ok: true, connectionId: "c1", agentId: "scout-1", fromByte: 0, nextByte: Buffer.byteLength(text), text, reset: false } }] };
    },
    run: async (ui) => { await runningWorkers(ui); await openWorkspaceTab(ui, "agents"); await ui.clickText("Check the retry budget", { within: "[data-testid='agents-tab']" }); await ui.el("[data-testid='agent-transcript']"); }
  },
  ...[
    ["live-permission", "Permission for a command", { title: "Allow tool: bash\nCommand: git push --force origin main", options: ["Approve for git push", "Always approve for git push", "Approve Once", "Approve bash for this session", "Deny"], approval: true }],
    ["live-plan-review", "A plan to review", { title: "Plan ready", options: ["Approve and start", "Approve in a new chat", "Keep planning"], planFilePath: "local://PLAN.md" }],
  ].map(([id, title, dialog]) => ({
    id, group: "Live turn", title, setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await ui.chat(); await ui.socket("chat");
      await ui.frames("chat", [ev({ type: "agent_start" }), ev({ type: "extension_ui_request", id: `cap-${id}`, method: "select", ...dialog })]);
      await ui.el("[data-testid='extension-dialog']");
    }
  })),
  {
    id: "composer-mention", group: "Composer", title: "Mention a file",
    setup: (env) => ({ hash: env.chatHash("tsconfig"), stubs: [{ method: "GET", path: "/api/files*", query: "search=", body: { ok: true, truncated: true, entries: ["src/webhook/client.ts", "src/webhook/client.test.ts", "src/jobs/export.ts", "README.md"].map((path) => ({ name: path.split("/").at(-1), path, type: "file" })) } }] }),
    run: async (ui) => { await focusComposer(ui); await ui.page.keyboard.type("Look at @cl"); await ui.el("[data-testid='mention-picker'] [data-testid='mention-row']"); }
  },
  {
    id: "composer-extension-draft", group: "Composer", title: "An extension's draft beside your own", setup: (env) => ({ hash: env.chatHash("tsconfig") }),
    run: async (ui) => {
      await focusComposer(ui); await ui.page.keyboard.type("Also check the export."); await ui.socket("chat");
      await ui.frames("chat", [ev({ type: "extension_ui_request", id: "cap-editor", method: "set_editor_text", text: "Review the retry policy in the webhook client." })]);
      await ui.click("[data-testid='extension-editor-draft'] summary"); await ui.text("Replace");
    }
  },
  {
    id: "sessions-close-on-computer", group: "Sheets", title: "Close a chat on the computer",
    setup: (env) => ({ stubs: [env.listingStub((r) => r.title?.includes("tsconfig") ? { sessionState: undefined, live: true, ownerPid: 4242 } : null)] }),
    run: async (ui) => { await ui.allChats(); await ui.longPress("[data-testid='session-switcher'] [data-testid='session-row']:has([data-state='on-computer'])"); await ui.click("[data-testid='drawer-action-more']"); await ui.click("[data-testid='action-close-on-computer']"); await ui.text("Close"); }
  },
  {
    id: "review-note", group: "Workspace", title: "A note on a change",
    setup: (env) => ({
      hash: env.chatHash(MAIN), stubs: [{ method: "GET", path: "/api/changes", body: {
        ok: true, cwd: "/tmp/omp-ux-cwd", repoRoot: "/tmp/omp-ux-cwd", branch: "main", notRepo: false, truncated: false, totals: { files: 1, additions: 1, deletions: 1 },
        files: [{ path: "src/webhook/client.ts", status: "modified", additions: 1, deletions: 1, binary: false, patch: "@@ -10,3 +10,3 @@ export async function send(req) {\n   const budget = retryBudget(req);\n-  for (let i = 0; i < budget + 1; i++) {\n+  for (let i = 0; i < budget; i++) {\n" }] } }]
    }),
    run: async (ui) => {
      await ui.chat(); await openWorkspaceTab(ui, "changes"); await ui.click("[data-testid='changes-tab'] button[aria-label^='Notes'], button[aria-label^='Notes']");
      await ui.click("[data-testid='changes-file'] button"); await ui.clickText("Add", { within: "[data-testid='changes-file']" }); await ui.type("textarea[aria-label='Note']", "Is one retry still enough for the export job?");
    }
  },
  {
    id: "settings-omp-edit", group: "Settings pages", title: "Settings › omp settings: change one", setup: { stubs: OMP_FULL_CATALOG_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp']"); await ui.click("[data-testid='omp-settings-tab-modified']"); await ui.clickText("Spending warning"); await ui.el("[data-testid='omp-setting-sheet']"); }
  },
  {
    id: "settings-roles", group: "Settings pages", title: "Settings › Agents and roles: Roles", setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-agents-and-roles']"); await ui.clickText("Roles", { within: "[data-testid='agents-tabs']", exact: true }); await ui.text("Architect"); }
  },
  {
    id: "settings-compaction", group: "Settings pages", title: "Settings › omp settings: Compaction", setup: { stubs: OMP_ADMIN_STUBS },
    run: async (ui) => { await openSettings(ui); await ui.click("[data-testid='settings-omp']"); await ui.clickText("Compaction", { exact: true }); await ui.el("[data-testid='compaction-defaults-sheet']"); }
  },
];

let pngPath = null;
function tmpPng() {
  if (!pngPath) {
    pngPath = `${tmpdir()}/omp-ui-states-attachment.png`;
    writeFileSync(pngPath, Buffer.from(gradientPng(240, 160), "base64"));
  }
  return pngPath;
}
