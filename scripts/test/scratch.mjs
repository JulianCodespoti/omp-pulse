// One folder for the files of a run of the tests, which goes when the run does.
//
// The temporary folder is memory on many computers. In a day the runs of three agents left 6,700 things there, 3.3 GB of a
// laptop with 32: a test that fails never gets to its own clean-up, and nor does anything in a run that was killed. So a run
// gives all that it starts a folder of its own (TMPDIR), and takes away the ones whose run is gone.

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Short: the path of a socket may be 104 characters long on macOS, and tests put theirs a few folders further down.
const NAME = /^pulse\.(\d+)$/;

const lives = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

const remove = (path) => {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* somebody else's, or written to at this moment: the next run takes it */ }
};

/** Take away the folders in `below` of runs that are gone, however they ended. */
export function sweep(below) {
  for (const name of readdirSync(below)) {
    const [, pid] = NAME.exec(name) ?? [];
    if (pid && !lives(Number(pid))) remove(join(below, name));
  }
}

/** Point this process, and all that it starts, at a folder of its own. A run inside another one uses that one's. */
export function useScratch() {
  if (process.env.OMP_PULSE_SCRATCH) return;
  const below = tmpdir(), own = join(below, `pulse.${process.pid}`);
  sweep(below);
  // Of an earlier process with this number.
  remove(own);
  mkdirSync(own, { mode: 0o700 });
  process.env.OMP_PULSE_SCRATCH = process.env.TMPDIR = own;
  process.on("exit", () => remove(own));
}
