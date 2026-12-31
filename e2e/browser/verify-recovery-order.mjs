#!/usr/bin/env node
// Stop returned two follow-ups but the phone lost its connection before
// acknowledging that it had saved them. It edits and sends the draft on
// the next network. Neither phone should be offered the old words again.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_STATE_DIR: state, PI_CODING_AGENT_DIR: agent } = process.env;
assert(scratch && token && sessions === join(scratch, "data", "omp", "sessions") && state === join(scratch, "state")
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682" && agent === join(scratch, "agent")
  && JSON.parse(readFileSync(join(agent, "config.yml"), "utf8")).modelRoles.default === "pulsefixture/scripted",
"run through e2e/run.sh with the local model");
const editor = '[data-testid="composer-input"]';
const text = "First follow-up\n\nSecond follow-up";
const browsers = [], posts = [], errors = [];
async function open(browser, sessionPath, fault) {
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("pageerror", error => errors.push(error.name));
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/prompt" && req.method() === "POST") posts.push(JSON.parse(req.postData()));
  });
  await page.evaluateOnNewDocument(fault => {
    const send = window.fetch;
    const gate = Promise.withResolvers();
    window.recovery = { records: null, acknowledgements: 0, reads: 0, release: gate.resolve };
    // The journal answer can get through before this phone has a single
    // page. Drop the socket bundle and hold its HTTP replacement separately.
    if (fault === "blind") {
      const history = Promise.withResolvers();
      recovery.continueHistory = history.resolve;
      recovery.history = history.promise;
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          if (new URL(this.url).pathname === "/ws") this.addEventListener("message", event => event.stopImmediatePropagation());
        }
      };
    }
    window.fetch = async (url, init) => {
      const path = new URL(url, location.href).pathname;
      if (fault === "move" && path === "/api/prompt") {
        recovery.waiting = true;
        await gate.promise;
      }
      const cmd = path === "/api/rpc" && JSON.parse(init.body).command;
      if (cmd === "acknowledge_queue_recovery" && ++recovery.acknowledgements === 1 && (fault === "ack" || fault === "move")) {
        // The move exercises a live send already in flight when the other
        // phone writes. A network loss instead binds it to the old reply,
        // so the flight guard would rightly refuse it in the copy.
        if (fault === "move") return Response.json({ ok: false, error: "Retry acknowledgement" }, { status: 409 });
        throw new TypeError("Failed to fetch");
      }
      if (fault === "blind" && path === "/api/history") await recovery.history;
      const response = await send(url, init);
      if (cmd === "get_queue_recovery") {
        recovery.records = (await response.clone().json()).data.recoveries.length;
        if (++recovery.reads === 1 && (fault === "late" || fault === "blind")) await gate.promise;
      }
      return response;
    };
  }, fault);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(editor);
  if (fault === "late" || fault === "blind") await page.waitForFunction(() => recovery.records === 1);
  else await page.waitForFunction(() => recovery.records === 0 || recovery.acknowledgements > 0);
  await atRest(page);
  return page;
}
const rows = path => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
const messages = path => rows(path).filter(row => ["user", "assistant"].includes(row.message?.role));
const sent = path => messages(path).filter(row => row.message.role === "user").slice(1);

// The second phone goes first. Its prompt takes this conversation and
// the recovery journal to a copy while the first phone is still sending.
async function followCopy(phone, sessionPath) {
  await phone.waitForFunction(key => recovery.waiting && document.querySelector(key)?.value === "", {}, editor);
  const entries = rows(sessionPath), id = randomUUID();
  const copy = join(dirname(sessionPath), `2026-09-01T02-00-00-000Z_${id}.jsonl`);
  const [head, , last] = entries;
  const timestamp = new Date(Date.now() - 60_000).toISOString();
  entries[0] = { ...head, id, timestamp, continuationOf: head.id, parentSession: head.id };
  entries.push({ ...last, id: "f0066666", parentId: last.id, timestamp,
    message: { ...last.message, content: [{ type: "text", text: "In the copy" }] } });
  writeFileSync(copy, entries.map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
  const response = await fetch(`${base}/api/prompt`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionPath, commandId: randomUUID(), text: "Reply with exactly: plum" }) });
  assert(response.ok);
  await phone.waitForSelector('.chat-scroll [data-entry-id="f0066666"]');
  await phone.waitForFunction(() => recovery.acknowledgements >= 2);
  await atRest(phone);
  return copy;
}
try {
  browsers.push(await launchBrowser(), await launchBrowser());
  const restored = [];
  for (const [i, who] of ["sender", "other", "late", "move", "blind"].entries()) {
    const sessionPath = chatOn({ sessions, scratch }, `Reconnect ${who}`, i + 2);
    const original = messages(sessionPath);
    // Same on-disk journal as after a lost Stop response. The live child
    // that takes the edited prompt is started by the phone itself.
    const dir = join(state, "queue-recovery", createHash("sha256").update(sessionPath).digest("hex"));
    mkdirSync(dir, { recursive: true });
    const id = randomBytes(16).toString("hex");
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, kind: "queue", sessionPath,
      data: { recoveryId: id, steering: [], followUp: text.split("\n\n").map(text => ({ text, images: [] })) } }));
    const slow = (who === "late" || who === "blind") && await open(browsers[1], sessionPath, who);
    const phone = await open(browsers[0], sessionPath, who === "move" ? "move" : "ack");
    assert.equal(await phone.$eval(editor, el => el.value), text);
    await phone.click(editor);
    await phone.keyboard.down("Control");
    await phone.keyboard.press("End");
    await phone.keyboard.up("Control");
    await phone.keyboard.sendCharacter(" revised");
    const response = phone.waitForResponse(r => new URL(r.url()).pathname === "/api/prompt");
    await phone.locator('[data-testid="composer-send-btn"]:enabled').click();
    const file = who === "move" ? await followCopy(phone, sessionPath) : sessionPath;
    if (who === "move") {
      restored.push(await phone.$eval(editor, el => el.value.length !== 0));
      await phone.evaluate(() => recovery.release());
    }
    assert.equal((await (await response).json()).ok, true);
    assert.equal(posts[i].text, `${text} revised`);
    assert.deepEqual(posts[i].recoveryIds, [id]);
    const conditional = posts[i].commandId.startsWith("after1-");
    if (who === "move") assert.equal(conditional, false);
    assert.equal(posts[i].sessionPath, conditional ? `${sessionPath}#unchanged` : sessionPath);
    await until("the edited message is saved", () => sent(file).length >= (who === "move" ? 2 : 1));
    if (who === "move") {
      assert.deepEqual(messages(sessionPath), original);
      for (const row of sent(file)) await phone.waitForSelector(`.chat-scroll [data-entry-id="${row.id}"]`);
      await phone.close();
    } else {
      await phone.waitForFunction(s => document.querySelector(s)?.value === "", {}, editor);
      await phone.close();
      const next = slow || await open(browsers[i], sessionPath);
      const submitted = `.chat-scroll [data-entry-id="${sent(file)[0].id}"]`;
      if (who !== "blind") await next.waitForSelector(submitted);
      else assert.equal(await next.$('.chat-scroll [data-entry-id]'), null);
      if (slow) {
        await next.click(editor);
        await next.keyboard.sendCharacter("Next question");
        await next.evaluate(() => recovery.release());
        await next.waitForFunction(() => recovery.acknowledgements > 0 || recovery.records === 0);
        await atRest(next);
      }
      restored.push((await next.$eval(editor, el => el.value)) !== (slow ? "Next question" : ""));
      if (who === "blind") {
        await next.evaluate(() => recovery.continueHistory());
        await next.waitForSelector(submitted);
        restored[i] ||= (await next.$eval(editor, el => el.value)) !== "Next question";
      }
      await next.close();
    }
    console.log(who, { sent: sent(file).length, restored: restored.at(-1) });
    assert.equal(sent(file).length, who === "move" ? 2 : 1);
  }
  assert.deepEqual(errors, []);
  assert.equal(posts.length, 5);
  assert.deepEqual(restored, [false, false, false, false, false], "the previous version of a sent message is not a new draft");
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
