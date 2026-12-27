#!/usr/bin/env node
// A real Android cold start without either daemon. Only on the throwaway
// emulator in with-emulator.sh: airplane mode alone cannot cut adb reverse.
import assert from "node:assert/strict";
import { join } from "node:path";
import { adb, evaluate, first, hangUp, openList, pageOf, pair, screenshot, sees, shown, targets } from "../lib/computer-pages.mjs";
import { chatOn, startSecondDaemon } from "../lib/second-daemon.mjs";
import { until } from "../lib/wait.mjs";

assert.equal(process.env.PI_CODING_AGENT_DIR, join(first.scratch, "agent"), "use e2e/run.sh with the scripted model");
assert.equal(first.url, `http://localhost:${new URL(first.base).port}/app/`);
const count = Number(process.env.PULSE_FLIGHT_JOBS ?? 10);
assert(Number.isInteger(count) && count > 0 && count <= 10);
const second = await startSecondDaemon({ scripted: true });
const computers = [first, { ...second, url: `http://localhost:${new URL(second.base).port}/app/` }];
const app = "com.omppulse.app";
const jobs = Array.from({ length: count * 2 }, (_, i) => {
  const machine = computers[i % 2], label = `${i % 2 ? "Blue" : "Gold"}${String(i + 1).padStart(2, "0")}`;
  const title = `Invoice ${label}`, answer = `Missing: ${label}.`;
  return { label, title, answer, machine, path: chatOn(machine, title, i + 3, answer) };
});
const rows = `[...document.querySelectorAll('[data-testid="session-switcher"][data-open] [data-testid="session-row"]')]`;
const names = `${rows}.map(row => row.querySelector('[data-testid="session-title"]').textContent)`;
const start = () => adb("shell", "am", "start", "-n", `${app}/.MainActivity`);
const route = (machine, online) => {
  const port = `tcp:${new URL(machine.base).port}`;
  if (online) adb("reverse", port, port);
  else adb("reverse", "--remove", port);
};
const flight = (on) => {
  for (const machine of computers) route(machine, !on);
  adb("shell", "cmd", "connectivity", "airplane-mode", on ? "enable" : "disable");
  adb("shell", "svc", "wifi", on ? "disable" : "enable");
};

function capture(name) {
  const path = process.env.PULSE_FLIGHT_EVIDENCE;
  if (path) screenshot(join(path, `${name}.png`));
}

async function checkList(when) {
  await openList();
  const missing = async () => {
    const titles = (await evaluate(names)) ?? [];
    return jobs.filter(({ title }) => !titles.includes(title));
  };
  await until("the list from both computers", async () => !(await missing()).length, { timeout: 15_000, every: 100 }).catch(() => {});
  const absent = await missing();
  console.log(when, { listed: jobs.length - absent.length, missing: absent.map(job => job.label) });
  if (absent.length && when !== 'online') {
    const own = jobs.find(job => job.machine === computers[1]);
    console.log('can read one that is listed', await read(own).then(() => true, () => false));
  }
  assert.equal(absent.length, 0, `${when}: every saved chat offered`);
}
async function prepare(machine) {
  await pageOf(machine.url);
  await pair(machine);
  await openList();
  await sees("its own list", `${names}.includes(${JSON.stringify(jobs.find(job => job.machine === machine).title)})`);
  await sees("the installed app", `!!navigator.serviceWorker?.controller && !!window.OmpOutbox`, 60_000);
}
async function read({ title, answer, machine }) {
  await openList();
  await sees(title, `${names}.includes(${JSON.stringify(title)})`);
  const before = shown;
  console.log("opening", title);
  await evaluate(`(() => {
    const row = ${rows}.find(row => row.querySelector('[data-testid="session-title"]').textContent === ${JSON.stringify(title)});
    row.scrollIntoView({block: "center", behavior: "instant"});
    row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    row.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    row.click();
  })()`);
  await pageOf(machine.url);
  if (before !== shown) await sees("the last page behind", `document.visibilityState === "hidden"`, 15_000, before);
  await sees(`offline: ${title}`, `document.querySelector('.chat-scroll')?.textContent.includes(${JSON.stringify(answer)})`, 10_000);
}
let cut = false;
try {
  route(computers[1], true);
  start();
  await prepare(first);
  await evaluate(`window.OmpLocal.connectLaptop(${JSON.stringify(`${computers[1].url}#pair=not-a-code`)})`);
  hangUp();
  await prepare(computers[1]);
  await checkList("online");
  await sees("every chat ready to read offline", `Number(document.querySelector('[data-testid="offline-chats"]')?.dataset.count) === ${jobs.length}`);
  // No visits to individual chats. Stop the whole process, including
  // OtherChats and the background WebView, before removing both routes.
  hangUp();
  adb("shell", "am", "force-stop", app);
  cut = true;
  flight(true);
  start();
  await pageOf(computers[1].url);
  console.log("cold start", { offline: await evaluate("navigator.onLine === false"), shell: await evaluate("!!navigator.serviceWorker?.controller") });
  assert.equal(await evaluate("navigator.onLine"), false);
  await checkList("cold, in flight");
  await sees("every copy still here", `Number(document.querySelector('[data-testid="offline-chats"]')?.dataset.count) === ${jobs.length}`);
  await evaluate(`document.querySelector('[data-testid="offline-chats"]').click()`);
  await sees("saved chats only", `document.querySelector('[data-testid="offline-chats"]')?.ariaPressed === 'true' && ${rows}.length === ${jobs.length}`);
  capture("list");
  for (const job of jobs) await read(job);
  capture("chat");
  console.log("read", jobs.length);
} catch (error) {
  try {
    console.log("pages", (await targets()).map(t => new URL(t.url).origin));
    capture("failed");
  } catch {}
  throw error;
} finally {
  hangUp();
  if (cut) {
    try { flight(false); } catch (error) { console.error("restore emulator network", error.message); }
  }
  await second.stop();
}
