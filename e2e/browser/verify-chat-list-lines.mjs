#!/usr/bin/env node
// The chat list says what each chat has to tell, so that nobody opens one to find
// out: what its agent is doing, what it asks, how it ended.
//
// It showed a title and a ring. One phone looked into a chat 492 times in 42 hours, 302
// of them with the agent at work, and left 166 of those within ten seconds.
//
// Runs under e2e/with-test-daemon.sh with real omp children, answered by the
// scripted model. Exit code = number of failures.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { startDesktopOmp } from "../lib/desktop-omp.mjs";
import { launchBrowser, startWebApp, testModel } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_STATE_DIR: STATE, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH } = process.env;
if (!BASE || !TOKEN || !STATE || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh --scripted-model");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};
const api = async (path, body) => {
  const response = await fetch(`${BASE}/api/${path}`, {
    method: body ? "POST" : "GET", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const reply = await response.json();
  if (!response.ok) throw new Error(`${path}: ${JSON.stringify(reply)}`);
  return reply;
};
const cwd = process.env.HOME;
const send = (sessionPath, text) => api("prompt", { commandId: crypto.randomUUID(), sessionPath, text });

let desktop;
let director;
let home;
const webApp = await startWebApp({ base: BASE });
const browser = await launchBrowser();
const page = await browser.newPage();
await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
await page.evaluateOnNewDocument(() => localStorage.getItem("omp-appearance") ?? localStorage.setItem("omp-appearance", JSON.stringify({ sessionTime: "relative" })));
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));

const LIST = "[data-testid='session-switcher'][data-open]";
/** The row of a chat as somebody sees it. */
const row = (path) => page.evaluate((list, path) => {
  const found = [...document.querySelectorAll(`${list} [data-testid='session-row']`)].find((node) => node.dataset.sessionPath === path);
  const text = (id) => found?.querySelector(`[data-testid='${id}']`)?.textContent ?? null;
  return found && { line: text("session-line"), time: text("session-time"), state: found.dataset.state, top: found.getBoundingClientRect().top, height: found.getBoundingClientRect().height, spoken: found.getAttribute("aria-label") };
}, LIST, path);
const says = (path, line, timeout = 30_000) => until(`"${line}" in the list`, async () => { const now = await row(path); return now?.line === line && now; }, { timeout });

try {
  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='new-session-screen'], [data-testid='session-actions']", { timeout: 30_000 });

  // Get to New chat before the agents start. A later launch goes
  // straight to the most recent chat instead.
  home = await launchBrowser();
  const draft = await home.newPage();
  draft.on("pageerror", error => pageErrors.push(String(error).slice(0, 200)));
  const phone = { width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };
  await draft.setViewport(phone);
  await openPairedPage(draft, webApp.url, TOKEN);
  await draft.waitForSelector('[data-testid="new-session-input"]');

  // 1. A working chat: its agent's words, then the task that it noted down, and never the command.
  const { sessionPath: chat } = await api("new", { cwd });
  const gate = (name) => join(cwd, name), wait = (name) => `until [ -e ${gate(name)} ]; do sleep 0.1; done`;
  await send(chat, [
    "Do these in order, one message each:",
    `1. Say "I'll run the **checkout tests** first. Then the rest." and run \`${wait("one")}\``,
    `2. Note the tasks "Fix the \`cart\` total", "Run it all again"`,
    `3. Run \`${wait("two")}\``,
    `4. Finish the tasks "Fix the \`cart\` total", "Run it all again"`,
    `5. Say "Sorted. The cart adds up again. Nothing else was wrong."`,
  ].join("\n"));
  await showSessionsList(page);
  const working = await says(chat, "I'll run the checkout tests first.");
  check("a working chat says what its agent said, as one plain sentence", true, working.line);
  check("and for how long it has worked", working.time === "<1m", working.time);
  check("a screen reader hears it too", working.spoken.includes("Working") && working.spoken.includes(working.line), working.spoken);

  // The other turn starts later but its tool takes longer. Each step of the
  // first used to swap the chats under the reader, sometimes on every poll.
  const { sessionPath: other } = await api("new", { cwd });
  await api("rpc", { sessionPath: other, command: "set_session_name", params: { name: "Receipt check" } });
  await send(other, `Do these in order: 1. Say "Checking the receipt." and run \`${wait("receipt")}\` 2. Say "Receipt printed."`);
  await says(other, "Checking the receipt.");
  await atRest(page);
  const first = await row(other), second = await row(chat);
  check("the newer turn starts above the older one", first.state === "working" && first.top < second.top && first.top > 0);
  // A second phone looking at the same work in Director. A background
  // tab in this browser would stop painting the list we're testing.
  director = await launchBrowser();
  const view = await director.newPage();
  await view.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  await openPairedPage(view, `${webApp.url}#s=director`, TOKEN);
  const standing = text => view.waitForFunction(line =>
    [...document.querySelectorAll('[data-testid="director-standing-row"][data-state="working"]')]
      .find(r => r.textContent.includes(line)), {}, text);
  const receiptTop = async () => {
    const button = await standing("Checking the receipt.");
    await atRest(view);
    return button.evaluate(node => new Promise(resolve => {
      const observer = new IntersectionObserver(([frame]) => {
        observer.disconnect();
        resolve(frame.isIntersecting ? Math.round(frame.boundingClientRect.top) : null);
      });
      observer.observe(node);
    }));
  };
  await standing("I'll run the checkout tests first.");
  const receiptBefore = await receiptTop();
  check("Director shows the second turn above the first", receiptBefore !== null &&
    await view.$eval('[data-testid="director-standing-row"]', r => r.textContent.includes("Checking the receipt.")));
  await draft.tap('[data-testid="new-session-input"]');
  await draft.setViewport({ ...phone, height: 444 });
  const live = '[data-testid="home-live-fleet"] button';
  await draft.waitForFunction(selector => document.querySelectorAll(selector).length === 2 &&
    document.querySelector(selector).textContent.includes("Receipt check"), {}, live);
  const place = async () => {
    await atRest(draft);
    return draft.$$eval(live, buttons => new Promise(resolve => {
      const receipt = buttons.find(r => r.textContent.includes("Receipt check"));
      const observer = new IntersectionObserver(([{ isIntersecting, boundingClientRect }]) => {
        observer.disconnect();
        resolve({
          top: isIntersecting ? Math.round(boundingClientRect.top) : null,
          next: document.querySelector('[data-testid="new-session-continue"]').textContent,
        });
      });
      observer.observe(receipt);
    }));
  };
  const start = await place();
  const y = start.top + 24;
  const finger = await draft.touchscreen.touchStart(131, y);
  // No step line on New chat. Make sure the new task actually got there
  // before looking under the finger.
  const network = await draft.createCDPSession();
  await network.send("Network.enable");
  let gotTask = false;
  network.on("Network.webSocketFrameReceived", ({ response }) => {
    if (response.payloadData.includes("Fix the cart total")) gotTask = true;
  });
  writeFileSync(gate("one"), "");
  const tasked = await says(chat, "Fix the cart total · 1 of 2");
  check("the task that it is on takes the place of its words", true, tasked.line);
  check("a row keeps its height while its agent works", tasked.height === working.height, `${working.height}, ${tasked.height} px`);

  await atRest(page);
  const after = await row(other);
  check("the slower tool's row stays put when the other agent reports a step",
    after.state === "working" && Math.abs(after.top - first.top) <= 1, `moved ${Math.round(after.top - first.top)} px`);
  await standing("Fix the cart total");
  const receiptAfter = await receiptTop();
  check("the receipt stays put in Director too", Math.abs(receiptAfter - receiptBefore) <= 1,
    `row at ${receiptBefore} then ${receiptAfter} px`);
  await until("the next task reaches New chat", () => gotTask);
  const end = await place();
  const hit = await draft.evaluate(y => document.elementFromPoint(131, y)?.closest("button")?.textContent, y);
  check("the receipt stays under the finger on New chat", start.top !== null && end.top === start.top &&
    hit?.includes("Receipt check"), `row at ${start.top} then ${end.top} px; hit ${hit}`);
  check("Continue still offers the same chat", start.next.includes("Receipt check") && start.next === end.next,
    `${start.next} then ${end.next}`);
  await finger.end();
  await home.close();
  home = null;
  writeFileSync(gate("receipt"), "");

  // 2. It ends: the reply waits in the list until somebody has read it.
  await page.evaluate((path) => localStorage.setItem(`omp-seen:${path}`, "r:0"), chat);
  writeFileSync(gate("two"), "");
  const done = await says(chat, "Sorted. The cart adds up again.");
  check("a finished chat says how it ended", done.state === "unread", JSON.stringify(done));
  check("and is as high as it was", done.height === working.height, `${done.height} px`);

  // 3. A question is there to be read, and an answer takes it away.
  const { sessionPath: asking } = await api("new", { cwd });
  await send(asking, 'Use the ask tool to ask me: "Limit by user or by address?"');
  const asked = await says(asking, "Limit by user or by address?");
  check("a chat that waits says what it asks", asked.state === "needs-you", asked.line);

  // 4. The same for a chat in a terminal on the computer.
  desktop = await startDesktopOmp({ tmp: SCRATCH, stateDir: STATE, sessionDir: `${SESSIONS}/-terminal`, model: await testModel() });
  await desktop.type("Reply with exactly: ready");
  await until("the first turn in the terminal", () => desktop.ends() >= 1, { timeout: 60_000 });
  await desktop.type([
    `Do these in order, one message each: 1. Say "Looking at the terminal first." and run \`${wait("three")}\``,
    '2. Note the tasks "Fix the prompt", "Try it out"', `3. Run \`${wait("four")}\``, '4. Finish the tasks "Fix the prompt", "Try it out"', '5. Say "The prompt is right now."',
  ].join(" "));
  // omp has every call there say what it is for ("Scripted step"), which is newer than the words before it.
  check("a chat in a terminal says it too, by what its call is for", Boolean(await says(desktop.sessionPath, "Scripted step")));
  writeFileSync(gate("three"), "");
  check("and its task", Boolean(await says(desktop.sessionPath, "Fix the prompt · 1 of 2")));
  writeFileSync(gate("four"), "");
  await until("the end of its turn", async () => (await row(desktop.sessionPath)).state !== "working");

  // 5. Opened, the reply is no news any more: the row is a title again.
  await atRest(page);
  await page.evaluate((list, path) => [...document.querySelectorAll(`${list} [data-testid='session-row']`)].find((node) => node.dataset.sessionPath === path).click(), LIST, chat);
  await page.waitForFunction(() => document.querySelector("[data-screen='chat']:not([inert])")?.textContent.includes("Nothing else was wrong."), { timeout: 30_000 });
  await atRest(page);
  await showSessionsList(page);
  const read = await until("the row without its line", async () => { const now = await row(chat); return now && now.line === null && now; });
  check("a chat that was opened is a title again", read.height < done.height, `${done.height} to ${read.height} px`);

  // 6. Whoever wants no words of a chat in the list turns them off.
  await page.evaluate(() => localStorage.setItem("omp-appearance", JSON.stringify({ sessionTime: "relative", sessionLine: false })));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='new-session-screen'], [data-testid='session-actions']", { timeout: 30_000 });
  await showSessionsList(page);
  await says(asking, "Waiting for answer");
  check("with the status line off the list says only that a chat waits", true);
  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("the suite runs to its end", false, String(error).slice(0, 400));
  console.log(JSON.stringify((await api("sessions?limit=20").catch(() => ({ sessions: [] }))).sessions.map(({ title, now, snippet, status }) => ({ title, now, snippet, status }))));
} finally {
  await home?.close();
  await director?.close();
  desktop?.stop();
  await browser.close();
  await webApp.stop?.();
}
process.exit(failures);
