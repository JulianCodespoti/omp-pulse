#!/usr/bin/env node
// Stop returned two follow-ups but the phone lost its connection before
// acknowledging that it had saved them. It edits and sends the draft on
// the next network. Neither phone should be offered the old words again.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
async function open(browser, sessionPath, loseAck) {
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("pageerror", error => errors.push(error.name));
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/prompt" && req.method() === "POST") posts.push(JSON.parse(req.postData()));
  });
  await page.evaluateOnNewDocument(cut => {
    const send = window.fetch;
    window.recovery = { records: null, acknowledgements: 0 };
    window.fetch = async (url, init) => {
      const cmd = new URL(url, location.href).pathname === "/api/rpc" && JSON.parse(init.body).command;
      if (cmd === "acknowledge_queue_recovery" && ++recovery.acknowledgements === 1 && cut) throw new TypeError("Failed to fetch");
      const response = await send(url, init);
      if (cmd === "get_queue_recovery") recovery.records = (await response.clone().json()).data.recoveries.length;
      return response;
    };
  }, loseAck);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(editor);
  await page.waitForFunction(() => recovery.records === 0 || recovery.acknowledgements > 0);
  await atRest(page);
  return page;
}
try {
  browsers.push(await launchBrowser(), await launchBrowser());
  const restored = [];
  for (const [i, who] of ["sender", "other"].entries()) {
    const sessionPath = chatOn({ sessions, scratch }, `Reconnect ${who}`, i + 1);
    // Same on-disk journal as after a lost Stop response. The live child
    // that takes the edited prompt is started by the phone itself.
    const dir = join(state, "queue-recovery", createHash("sha256").update(sessionPath).digest("hex"));
    mkdirSync(dir, { recursive: true });
    const id = randomBytes(16).toString("hex");
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, kind: "queue", sessionPath,
      data: { recoveryId: id, steering: [], followUp: text.split("\n\n").map(text => ({ text, images: [] })) } }));
    const phone = await open(browsers[0], sessionPath, true);
    assert.equal(await phone.$eval(editor, el => el.value), text);
    await phone.click(editor);
    await phone.keyboard.down("Control");
    await phone.keyboard.press("End");
    await phone.keyboard.up("Control");
    await phone.keyboard.sendCharacter(" revised");
    const response = phone.waitForResponse(r => new URL(r.url()).pathname === "/api/prompt");
    await phone.locator('[data-testid="composer-send-btn"]:enabled').click();
    assert.equal((await (await response).json()).ok, true);
    await phone.waitForFunction(s => document.querySelector(s)?.value === "", {}, editor);
    const users = () => readFileSync(sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(row => row.message?.role === "user").slice(1);
    await until("the edited message is saved", () => users().length > 0);
    assert.equal(posts[i].text, `${text} revised`);
    assert.equal(posts[i].sessionPath, sessionPath);
    await phone.close();
    const next = await open(browsers[i], sessionPath, false);
    await next.waitForSelector(`.chat-scroll [data-entry-id="${users()[0].id}"]`);
    restored.push(await next.$eval(editor, el => el.value.length !== 0));
    console.log(who, { sent: users().length, restored: restored.at(-1) });
    await next.close();
    assert.equal(users().length, 1);
  }
  assert.deepEqual(errors, []);
  assert.equal(posts.length, 2);
  assert.deepEqual(restored, [false, false], "the previous version of a sent message is not a new draft");
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
