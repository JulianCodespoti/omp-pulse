#!/usr/bin/env node
// A chat that is only open on screen must cost the phone next to nothing.
//
// WHY: a recorded phone made 785 requests in 11.5 minutes while its owner read:
// the listing every two seconds, omp's state, the prompt keywords, the inbox
// and the agent roster on clocks of their own, all with healthy sockets. Each
// one wakes the radio, and some cost omp itself a second.
//
// Counted off the wire: two phones, one in a chat the daemon runs and one in a
// chat that a desktop omp holds, with nothing going on. The numbers are printed
// either way, so the same file measures an older build. Beside a chat at work it
// is verify-quiet-phone-busy.mjs, and verify-quiet-phone-news.mjs has what a
// phone must still learn.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { check, desktopChat, liveChat, phone, run, watch, WATCHED } from "../lib/quiet-phone.mjs";

/**
 * The target is four a minute, so less than two in this time. A phone with
 * nothing going on asks for nothing at all; one is for chance. A clock of 11 s
 * or less asks twice.
 */
const LIMIT = 1;

await run(async () => {
  // Both chats have a live omp that has finished a turn, as a chat being read does.
  const [reading, held] = await Promise.all([
    liveChat("Quiet reading").then((chat) => chat.ready()),
    desktopChat(),
  ]);
  const phones = await Promise.all([phone("a chat of its own", reading.path), phone("a chat on the desktop", held)]);
  for (const seen of await watch(phones)) {
    check(`${WATCHED} s with ${seen.name} open asks for at most ${LIMIT}`, seen.total <= LIMIT, seen.text);
  }
});
