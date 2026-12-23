#!/usr/bin/env node
// A chat never moves by itself under its reader. The production viewport and loaders run in Chromium around generated rows,
// touches go through the browser's own input pipeline, and every painted frame is judged by e2e/lib/scroll-replay/invariants.mjs.
// Pictures load, folds open, older pages arrive, replies stream, the keyboard comes and goes: at any moment, also under a finger.
// There are three phones, each with cases of its own that are played in real time (e2e/lib/reading-position.mjs), so each is a
// suite of its own: this one, whole pixels at 60 Hz; -fractions, fractions of a pixel with frames dropped; -120hz, those at 120 Hz.
//
//   e2e/run.sh e2e/browser/verify-reading-position*.mjs                        the fixed cases, half a minute
//   OMP_PULSE_SCROLL_SEEDS=1500 [OMP_PULSE_SCROLL_FROM=1] node …               a longer search of new schedules, on all three
//   OMP_PULSE_SCROLL_SEEDS=1 OMP_PULSE_SCROLL_FROM=2597 node …                 one of them again, whichever phone it is for
//
// where … is this file. A failure prints the rule, its seed and the shortest schedule found that still breaks it. No daemon, no
// network, no model.

import { replay, SEEDS } from "../lib/reading-position.mjs";

process.exit(await replay(SEEDS ? [0, 1, 2] : [0]));
