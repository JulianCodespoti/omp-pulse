#!/usr/bin/env node
// verify-reading-position.mjs, on a phone with 3.5 pixels to a pixel, drawn 120 times a second.
// Its header says what is proved, and how to run one seed or a longer search. No daemon, no network, no model.

import { replay } from "../lib/reading-position.mjs";

process.exit(await replay([2]));
