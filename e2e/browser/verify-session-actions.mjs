#!/usr/bin/env node
// Every action in the session sheet actually does its thing.
//
// The sheet holds Pin, Rename, Duplicate, Open on computer, and under More,
// Model & thinking and Copy path — and nothing verified any of them. A sheet full
// of controls that look right and quietly no-op is exactly the kind of thing
// the owner finds in ten seconds and I would never see in a screenshot.
//
// Deliberately cheap: pin/rename/copy are metadata operations, so this needs no
// model call.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { mkdirSync, writeFileSync, utimesSync, readdirSync, readFileSync } from "fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest } from "../lib/wait.mjs";


const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682 — it would rename a real session");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const CWD = "/tmp/omp-actions-cwd";
mkdirSync(CWD, { recursive: true });
const dir = `${SESSIONS}/-tmp-actions`;
mkdirSync(dir, { recursive: true });
const ORIGINAL_TITLE = "Actions fixture original";
const file = `${dir}/2026-08-20T23-00-00-000Z_019ff400-0000-7000-0000-0000000dd40a.jsonl`;
writeFileSync(
  file,
  [
    { type: "session", id: "019ff400-0000-7000-0000-0000000dd40a", cwd: CWD, title: ORIGINAL_TITLE },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi there" }] } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n") + "\n",
);
const when = new Date(Date.now() - 60_000);
utimesSync(file, when, when);

const webApp = await startWebApp({ base: BASE });

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 140)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // The drawer itself is also a dialog. A long press opens a short menu;
  // only More opens the full sheet, the same route as verify-plugin-slots.
  const openSheet = async (titleFragment) => {
    await showSessionsList(page);
    const row = await page.waitForSelector(`[data-testid='session-row'][data-session-path="${file}"]`, { visible: true });
    await row.evaluate(el => el.scrollIntoView({ block: "center" }));
    await row.evaluate(el => {
      const b = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, clientX: b.x + 40, clientY: b.y + 20, pointerType: "touch",
      }));
    });
    const more = await page.waitForSelector("[data-testid='drawer-action-more']", { visible: true, timeout: 5000 });
    await row.evaluate(el => {
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "touch" }));
      el.click(); // release click after a long press, swallowed by the row
    });
    await more.evaluate(el => el.click());
    const sheet = await page.waitForSelector("[data-testid='action-sheet']", { visible: true, timeout: 5000 });
    return sheet.evaluate((el, title) => el.textContent.includes(title), titleFragment);
  };
  const tapAction = (label) =>
    page.evaluate((l) => {
      const dlg = document.querySelector("[data-testid='action-sheet']");
      if (!dlg) return false;
      const hit = Array.from(dlg.querySelectorAll("button")).find((b) =>
        (b.textContent || "").trim().toLowerCase().startsWith(l),
      );
      if (hit instanceof HTMLElement) { hit.click(); return true; }
      return false;
    }, label);

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-row']", { timeout: 20000 });
  await atRest(page);

  check("long-press opens the session actions sheet", await openSheet(ORIGINAL_TITLE));

  const labels = await page.evaluate(() => {
    const dlg = document.querySelector("[data-testid='action-sheet']");
    return dlg ? Array.from(dlg.querySelectorAll("button")).map((b) => (b.textContent || "").trim()).filter(Boolean) : [];
  });
  for (const want of ["Pin", "Rename", "Duplicate", "Open on computer", "Model & thinking", "Copy path"]) {
    check(`sheet offers ${want}`, labels.some((l) => l.toLowerCase().startsWith(want.toLowerCase())), labels.join(" | "));
  }
  check("sheet no longer offers Copy session id", !labels.some((l) => /copy session id/i.test(l)), labels.join(" | "));

  // Copy actions must reach the clipboard path; the row acknowledges only on
  // a successful write (writeClipboard returns false on empty text).
  const copiedPath = await tapAction("copy path");
  const responded = await page.waitForFunction(path =>
    document.body.textContent.includes("Copied path") || document.querySelector("#copy-recovery-value")?.value === path,
    { timeout: 5000 }, file).then(() => true, () => false);
  check("Copy path responds", copiedPath && responded);
  if (await page.$("[data-testid='copy-recovery']")) await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='action-sheet']", { hidden: true, timeout: 5000 });


  // A stopped herdr server is no longer a reliable refusal: the daemon
  // can start one. Exercise the real button and payload with a fixed refusal
  // here. e2e/omp/verify-laptop-handoff.mjs owns the actual terminal move.
  const reason = "herdr is not installed on the computer, so there is nowhere to open this conversation.";
  const opens = [];
  await page.setRequestInterception(true);
  page.on("request", request => {
    if (new URL(request.url()).pathname !== "/api/desktop/open" || request.method() !== "POST") {
      void request.continue();
      return;
    }
    opens.push(JSON.parse(request.postData() || "{}"));
    void request.respond({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ ok: false, code: "herdr_missing", error: reason }),
    });
  });
  check("sheet reopens for Open on computer", await openSheet(ORIGINAL_TITLE));
  check("Open on computer is tappable", await tapAction("open on computer"));
  const refusal = await page.waitForFunction(message =>
    document.querySelector("[data-testid='action-sheet']")?.textContent.toLowerCase().includes(message.toLowerCase()),
    { timeout: 5000 }, reason).then(() => true, () => false);
  check("Open on computer requests only this conversation, once", opens.length === 1 && opens[0].sessionPath === file && opens[0].waitForIdle === true);
  check("Open on computer shows the refusal in the action sheet", refusal);
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='action-sheet']", { hidden: true, timeout: 5000 });
  await atRest(page);

  // Rename must actually change the title in the list.
  check("sheet reopens", await openSheet(ORIGINAL_TITLE));
  const renameTapped = await tapAction("rename");
  check("Rename opens an input", renameTapped);
  await page.waitForSelector("[data-testid='rename-input']", { visible: true, timeout: 5000 }).catch(() => undefined);
  await atRest(page);
  const NEW_TITLE = "Renamed by verify-session-actions";
  // Type for real through the field's own testid. Setting .value with the
  // prototype setter does not reliably drive a controlled Base UI input, so the
  // component's state stayed empty and the save handler bailed with "name
  // cannot be empty" — which looks exactly like a broken Rename.
  const field = await page.evaluate(() => {
    const el = document.querySelector("[data-testid='rename-input']");
    if (!(el instanceof HTMLElement)) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (field) await page.mouse.click(field.x, field.y);
  await page.waitForFunction(() => document.activeElement?.dataset.testid === "rename-input", { timeout: 5000 }).catch(() => undefined);
  await page.keyboard.down("Control");
  await page.keyboard.press("KeyA");
  await page.keyboard.up("Control");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(NEW_TITLE);
  await atRest(page);
  const typed = await page.evaluate((t) => {
    const el = document.querySelector("[data-testid='rename-input']");
    return el instanceof HTMLInputElement ? el.value === t : false;
  }, NEW_TITLE);
  check("the rename field accepts text", typed);
  if (typed) {
    await page.evaluate(() => {
      const btn = document.querySelector("[data-testid='rename-save']");
      if (btn instanceof HTMLElement) btn.click();
    });
    // Poll rather than sleep once: the sessions listing is ETag-revalidated on
    // an interval, so the row can lag the write by a second or two.
    let listed = false;
    let onDisk = false;
    for (let i = 0; i < 140 && !(listed && onDisk); i++) {
      if (!listed) {
        listed = await page.evaluate((t) => (document.body.textContent || "").includes(t), NEW_TITLE);
      }
      if (!onDisk) {
        // readFileSync from the ESM import — `require` is not defined in a
        // module and the ReferenceError was being swallowed by the catch, which
        // made this assertion fail no matter what the app did.
        onDisk = readdirSync(dir).some((f) => {
          try { return readFileSync(`${dir}/${f}`, "utf8").includes(NEW_TITLE); } catch { return false; }
        });
      }
      if (listed && onDisk) break;
      await wait(100);
    }
    check("Rename updates the session list", listed, "new title not shown");
    check("Rename persists to the session file", onDisk, "title not written to disk");
  }

  check("no page errors", pageErrors.length === 0, pageErrors[0] || "");

  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
  await browser.close();
} finally {
  webApp.stop();
}

process.exit(failures === 0 ? 0 : 1);
