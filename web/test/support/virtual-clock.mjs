// Time that passes only when a test says so. Waiting for real makes a file as slow as everything its tests wait
// for: an undo that runs out after 5 s costs 5 s. It also races: 30 ms is enough for a screen to settle until the
// machine is busy. Here nothing is due until `pass`, and then all of it is, in order.
//
// Not covered: a jsdom event's `timeStamp`, which comes from the real clock.

const FRAME_MS = 1000 / 60;

/**
 * Lets everything that needs no time happen: promises, immediates, messages between ports.
 * One quiet round is not enough: an answer can take a turn of the event loop to show up as the next immediate.
 */
export async function settle() {
  for (let quiet = 0; quiet < 3; quiet = process.getActiveResourcesInfo().includes('Immediate') ? 0 : quiet + 1)
    await new Promise(resolve => setImmediate(resolve));
}

/**
 * Gives `w`, a jsdom window or `globalThis`, a clock that stands still. Install it before the code under test
 * loads: React's scheduler keeps the `setTimeout` it finds then.
 */
export function virtualClock(w) {
  const wall = w.Date.now(), page = w.performance.now();
  const timers = new Map();
  let now = 0, ids = 0, passing = false;

  // As in Node and browsers, a timer set by a timer is never due at once. Otherwise one that keeps setting itself
  // again with no delay would stop time.
  const due = ms => now + Math.max(passing ? 1 : 0, Number(ms) || 0);
  const set = (run, at, every) => { timers.set(++ids, { run, at, every }); return ids; };
  w.setTimeout = (callback, ms, ...args) => set(() => callback(...args), due(ms));
  w.setInterval = (callback, ms, ...args) => set(() => callback(...args), due(ms), Math.max(1, Number(ms) || 0));
  w.clearTimeout = w.clearInterval = id => { timers.delete(id); };

  // One frame for everyone who asked, as a browser draws it. Who asks during a frame gets the next one.
  const frames = new Map();
  const draw = () => {
    for (const id of [...frames.keys()]) {
      const callback = frames.get(id);
      frames.delete(id);
      callback?.(w.performance.now());
    }
  };
  w.requestAnimationFrame = callback => {
    if (![...timers.values()].some(timer => timer.run === draw)) set(draw, (Math.floor(now / FRAME_MS + 1e-6) + 1) * FRAME_MS);
    frames.set(++ids, callback);
    return ids;
  };
  w.cancelAnimationFrame = id => { frames.delete(id); };

  w.performance.now = () => page + now;
  const read = w.Date.now = () => Math.floor(wall + now);
  w.Date = new Proxy(w.Date, { construct: (date, args, target) => Reflect.construct(date, args.length ? args : [read()], target) });

  /** Of the timers due by `end` the earliest; of two due together, the one set first. */
  const next = end => {
    let first;
    for (const entry of timers) if (entry[1].at <= end && !(first?.[1].at <= entry[1].at)) first = entry;
    return first;
  };
  return {
    /** Runs what falls due in the next `ms`, in order, and leaves the clock exactly `ms` later. */
    async pass(ms) {
      if (passing) throw new Error('Time is already passing: await the pass before this one');
      passing = true;
      try {
        const end = now + ms;
        await settle();
        for (let entry; (entry = next(end)); await settle()) {
          const [id, timer] = entry;
          now = timer.at;
          if (timer.every) timer.at += timer.every;
          else timers.delete(id);
          timer.run();
        }
        now = end;
      } finally { passing = false; }
    },
  };
}
