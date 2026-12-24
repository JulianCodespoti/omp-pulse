#!/usr/bin/env node
// Fewer requests (verify-quiet-phone-idle.mjs) are worth nothing if the phone
// learns less: another chat's reply must still be announced within two seconds,
// and one that came while the listing socket was down as soon as there is a
// socket again. After that the phone is quiet again. And opening a chat reads
// nothing twice.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { check, desktopChat, liveChat, phone, run, wait } from "../lib/quiet-phone.mjs";
import { until } from "../lib/wait.mjs";

/**
 * How long the phone is watched once the socket is back. One request is let
 * through, so a clock of 7 s or less shows; six a minute, in 20 s, showed one of 6 s.
 */
const CALM = 14_000;

await run(async () => {
  const held = desktopChat();
  held.catch(() => undefined); // awaited below; until then it must not end the process
  const [reading, working] = await Promise.all(["Quiet reading", "Busy elsewhere"].map(async (title) => (await liveChat(title)).ready()));

  /** The socket goes in the middle of a turn, which ends without it. */
  const missesTheEnd = async () => {
    const cut = await phone("a chat whose listing socket goes", reading.path);
    await cut.rest();
    const before = working.ends.length;
    await working.prompt("Count from 1 to 60, one number per line.");
    await until("the turn to start", () => working.turning, { timeout: 60_000 });
    await wait(1000);
    await cut.page.evaluate(() => { sessionStorage.setItem("no-listing", "1"); window.dispatchEvent(new Event("test:drop-listing")); });
    const during = working.ends.length === before;
    const missed = cut.toast("1 2 3 4", 45_000);
    await until("the missed turn's end", () => working.ends.length > before, { timeout: 60_000 });
    await wait(1000);
    const back = Date.now();
    await cut.page.evaluate(() => sessionStorage.removeItem("no-listing"));
    const heard = await missed;
    check("a reply that came while the listing socket was down is announced", during && heard !== null && heard - back <= 10_000,
      heard === null ? "never" : `${Math.max(0, heard - back)} ms after there could be one again`);
    return cut;
  };

  /** One chat is opened over another without a second read of anything. */
  const opensAnother = async () => {
    const phones = await Promise.all([phone("a chat of its own", reading.path), phone("a chat on the desktop", await held)]);
    const [own] = phones;
    await own.rest();
    own.take();
    await own.page.evaluate((hash) => {
      history.replaceState(null, "", hash);
      dispatchEvent(new HashChangeEvent("hashchange"));
    }, `#s=${encodeURIComponent(await held)}`);
    await wait(4000);
    const opened = own.take();
    check("opening a chat reads its state once", opened.counts["/api/rpc get_state"] === 1, opened.text);
    check("opening a chat reads the listing at most once", (opened.counts["/api/sessions"] ?? 0) <= 1, opened.text);
    return phones;
  };

  // Side by side: a turn's end is news to every phone, and what is counted here is not what that makes one read.
  const [cut, phones] = await Promise.all([missesTheEnd(), opensAnother()]);

  const shown = Promise.all(phones.map((p) => p.toast("heard-at-once", 30_000)));
  const at = await working.turn("Reply with exactly: heard-at-once");
  for (const [i, toast] of (await shown).entries()) {
    const ms = toast === null ? null : toast - at;
    check(`another chat's reply is announced within 2 s in ${phones[i].name}`, ms !== null && ms <= 2000, `${ms} ms after the turn ended`);
  }

  // It can have heard by asking, before its next try for a socket.
  await cut.page.waitForFunction(() => window.__listening(), { timeout: 30_000 });
  await cut.rest();
  cut.take();
  await wait(CALM);
  const calm = cut.take();
  check("the phone is quiet again once the socket is back", calm.total <= 1, calm.text);
});
