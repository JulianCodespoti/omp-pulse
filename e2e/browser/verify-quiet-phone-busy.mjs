#!/usr/bin/env node
// A chat that is only open on screen must cost the phone next to nothing, also
// while another chat is at work. Why, and with nothing going on:
// verify-quiet-phone-idle.mjs.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { check, desktopChat, liveChat, phone, run, watch, WATCHED } from "../lib/quiet-phone.mjs";
import { until } from "../lib/wait.mjs";

/** One as with nothing going on, and one for the end of the other chat's turn: the inbox is read. */
const LIMIT = 2;

await run(async () => {
  const [reading, working, held] = await Promise.all([
    liveChat("Quiet reading").then((chat) => chat.ready()),
    // Long replies one after the other, so the other chat is at work throughout.
    // Each takes 20 s, so that one of them ends while the phones are watched.
    liveChat("Busy elsewhere").then((chat) => {
      void (async () => { for (;;) await chat.turn("Count from 1 to 500, one number per line."); })().catch(() => undefined);
      return chat;
    }),
    desktopChat(),
  ]);
  await until("the other chat to start", () => working.turning, { timeout: 60_000 });
  const phones = await Promise.all([phone("a chat of its own", reading.path), phone("a chat on the desktop", held)]);
  const before = working.ends.length;
  for (const seen of await watch(phones)) {
    check(`${WATCHED} s beside a working chat, in ${seen.name}, asks for at most ${LIMIT}`, seen.total <= LIMIT, seen.text);
  }
  const ended = working.ends.length - before;
  check("the other chat was at work all that time", ended >= 1 || working.turning, `${ended} turns ended`);
});
