#!/usr/bin/env node
// verify-reading-position.mjs, on a phone whose text stands between whole pixels and that drops frames.
// Its header says what is proved, and how to run one seed or a longer search. No daemon, no network, no model.

import { replay } from "../lib/reading-position.mjs";

process.exit(await replay([1]));
