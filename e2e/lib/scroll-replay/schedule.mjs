// What happens in one replay: a chat to open, what the reader's finger does, and
// what the app does meanwhile. A pure function of the seed, so a failure is a number.

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * What a schedule is played on. `scale`: the screen's own pixels to a CSS pixel; at a fraction, text and the scroll position
 * stand between whole ones. `hz`: how often it is drawn. `slower`: how many times slower than this computer it is, so that
 * frames are dropped.
 */
export const PHONES = [{ scale: 1, hz: 60, slower: 1 }, { scale: 2.625, hz: 60, slower: 4 }, { scale: 3.5, hz: 120, slower: 1 }];

/** @returns a schedule for `seed`: `{ seed, phone, open, finger: [...], app: [...] }`, times in ms */
export function scheduleFor(seed) {
  const random = rng(Math.imul(seed, 0x9e3779b1) ^ 0x7f4a7c15);
  const int = (a, b) => a + Math.floor(random() * (b - a + 1));
  const chance = (p) => random() < p;
  const of = (...items) => items[Math.floor(random() * items.length)];
  const weighted = (table) => {
    let roll = random() * table.reduce((sum, [w]) => sum + w, 0);
    for (const [w, make] of table) if ((roll -= w) < 0) return make();
    return table[0][1]();
  };

  const streaming = chance(0.4) ? { ms: int(900, 3200), every: of(30, 60, 120), chunk: of(4, 12, 30) } : null;
  const open = {
    seed,
    // Every fifth chat is one of long turns, whose older steps are behind a line. By its number, so that the others are as they were.
    steps: seed % 5 === 3,
    rows: int(30, 400),
    held: int(14, 60),
    page: of(12, 24, 40),
    cap: of(40, 60, 90),
    latency: of(15, 60, 150, 400),
    composer: of(96, 112, 112, 180),
    arrive: chance(0.4) ? int(30, 400) : 0,
    place: chance(0.15) ? 0.2 + random() * 0.6 : 0,
    streaming,
  };

  // The finger: one gesture after another. Distances are finger travel, positive downwards (towards older rows).
  const finger = [];
  let at = int(60, 300);
  const y = () => int(220, 560);
  const reading = () => weighted([
    [5, () => ({ do: "drag", dy: int(60, 420), ms: int(120, 700), rest: chance(0.5) ? int(130, 500) : 130 })],
    [4, () => ({ do: "fling", dy: int(140, 460), ms: int(50, 160) })],
    [2, () => ({ do: "drag", dy: -int(60, 420), ms: int(120, 700), rest: chance(0.5) ? int(130, 500) : 130 })],
    [2, () => ({ do: "fling", dy: -int(140, 460), ms: int(50, 160) })],
    [2, () => ({ do: "rest", ms: int(80, 700) })],
    [1, () => ({ do: "turn", dy: int(80, 300), back: int(40, 260), ms: int(200, 700), rest: 130 })],
    [1, () => ({ do: "tap" })],
    [2, () => ({ do: "tapFold", which: random() })],
    [1.5, () => ({ do: "latest" })],
  ]);
  const gestures = int(1, 5);
  for (let i = 0; i < gestures; i++) {
    // Most readers begin by leaving the end.
    const g = i === 0 && chance(0.7) ? (chance(0.5) ? { do: "drag", dy: int(60, 420), ms: int(120, 700), rest: 130 } : { do: "fling", dy: int(140, 460), ms: int(50, 160) }) : reading();
    finger.push({ at, y: g.dy < 0 ? int(480, 620) : y(), ...g });
    at += (g.ms ?? 60) + (g.rest ?? 0) + (chance(0.4) ? int(20, 120) : int(200, 900));
  }
  const length = Math.min(4200, at + 300);

  // Where the finger is put, exactly. From these seeds on: the ones before were found with every tap in the middle of its
  // button and no other finger on the glass, and are to stay what they were.
  if (seed >= 16_000) {
    const aim = rng(seed ^ 0x5bd1e995);
    for (const g of finger) {
      if ((g.do === "tapFold" || g.do === "latest") && aim() < 0.6) g.beside = (aim() < 0.5 ? -1 : 1) * Math.ceil(aim() * 9);
      else if ((g.do === "rest" || g.do === "tap" || g.do === "drag") && aim() < 0.15) g.thumb = true;
    }
  }

  // The app: anything, at any moment, including while a finger is down or the view is still coasting.
  const app = [];
  const size = () => of(1, -1, 1) * of(int(1, 12), int(20, 90), int(90, 420), int(400, 1500));
  const changes = int(0, 6);
  for (let i = 0; i < changes; i++) {
    const action = weighted([
      [6, () => ({ do: "resize", where: of("far", "above", "above", "cut", "cut", "upper", "lower", "below"), by: size() })],
      [2, () => ({ do: "fold", where: of("above", "upper", "lower", "below") })],
      [2, () => ({ do: "replace", where: of("above", "cut", "upper", "lower", "below"), by: chance(0.5) ? size() : 0 })],
      [2, () => ({ do: "append", rows: int(1, 3) })],
      [1.5, () => ({ do: "stream", ms: int(300, 1600), every: of(30, 60, 120), chunk: of(4, 12, 30) })],
      [1, () => ({ do: "settle" })],
      [3, () => ({ do: "older", rows: int(4, 40), trim: chance(0.5) ? int(4, 30) : 0 })],
      [1, () => ({ do: "newer", rows: int(4, 30), trim: chance(0.5) ? int(4, 20) : 0 })],
      [1.5, () => ({ do: "trim", end: of("top", "bottom"), rows: int(4, 20) })],
      [1.5, () => ({ do: "keyboard", open: chance(0.65) })],
      [1, () => ({ do: "composer", height: of(96, 112, 140, 180, 240) })],
      [0.6, () => ({ do: "rotate" })],
      [0.6, () => ({ do: "background", ms: int(200, 900) })],
      [1, () => ({ do: "send" })],
      [1, () => ({ do: "jank", ms: int(40, 260) })],
      [0.7, () => ({ do: "leave", rows: chance(0.5) ? 0 : int(1, 4), away: int(40, 300), kept: chance(0.6) })],
      [0.7, () => ({ do: "goto", back: int(1, 24) })],
    ]);
    app.push({ at: int(0, length), inFrame: chance(0.25) || undefined, ...action });
  }
  app.sort((a, b) => a.at - b.at);
  return { seed, phone: seed % PHONES.length, open, finger, app };
}

/** One line per thing that happens, for a person to read. */
export function describe({ seed, phone, open, finger, app }) {
  const { scale, hz, slower } = PHONES[phone];
  const lines = [`seed ${seed}, ${scale} pixels to a pixel, ${hz} Hz${slower > 1 ? `, ${slower} times slower` : ""}: ${open.held} of ${open.rows} rows${open.steps ? " in long turns" : ""}, pages of ${open.page} (answer in ${open.latency} ms), window of ${open.cap}, composer ${open.composer} px`
    + `${open.arrive ? `, rows arrive after ${open.arrive} ms` : ""}${open.place ? `, back at a place ${Math.round(open.place * 100)}% down` : ""}${open.streaming ? `, a reply streaming for ${open.streaming.ms} ms` : ""}`];
  const all = [...finger.map((g) => ({ who: "finger", ...g })), ...app.map((a) => ({ who: "app", ...a }))].sort((a, b) => a.at - b.at);
  for (const { who, at, do: what, inFrame, ...more } of all) {
    lines.push(`  ${String(at).padStart(5)} ms  ${who.padEnd(6)} ${what}${inFrame ? " (inside a frame)" : ""} ${Object.entries(more).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${typeof v === "number" ? Math.round(v * 100) / 100 : v}`).join(" ")}`);
  }
  return lines.join("\n");
}

/**
 * Smaller schedules to try in place of one that fails, biggest cut first: half
 * the events, single events, then a plainer chat.
 */
export function* smaller(schedule) {
  for (const track of ["finger", "app"]) {
    const list = schedule[track];
    for (let size = Math.ceil(list.length / 2); size >= 1; size = size > 1 ? Math.ceil(size / 2) : 0) {
      for (let i = 0; i < list.length; i += size) yield { ...schedule, [track]: [...list.slice(0, i), ...list.slice(i + size)] };
    }
  }
  const { open } = schedule;
  if (open.streaming) yield { ...schedule, open: { ...open, streaming: null } };
  if (open.place) yield { ...schedule, open: { ...open, place: 0 } };
  if (open.arrive) yield { ...schedule, open: { ...open, arrive: 0 } };
}
