#!/usr/bin/env node
// Reads what Pulse recorded about itself and says what is worth fixing.
//
//   node scripts/telemetry/report.mjs                      # the last 24 hours
//   node scripts/telemetry/report.mjs --since 7d           # 90m, 24h, 7d or a date
//   node scripts/telemetry/report.mjs --chat <id>          # one chat only
//   node scripts/telemetry/report.mjs --around "2026-12-22T09:30" --minutes 2
//                                                          # every row in order, phone and computer together
//   node scripts/telemetry/report.mjs --json               # the same findings for a program
//   ... --dir <folder>                                     # rows from somewhere else
//
// WHY: fixes used to start from a remembered description. This starts from what
// happened: problems ranked by how often they came up times how much each one
// disrupts, with the moments to look at. Rows: docs/internals/telemetry.md.
import { quickCheck } from "./working-set.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MINUTE = 60_000;

export function readRows(dir) {
  const rows = [];
  const seen = new Set();
  const files = readdirSync(dir).filter((name) => /^events-\d+\.jsonl$/.test(name)).sort((a, b) => Number(a.slice(7, -6)) - Number(b.slice(7, -6)));
  for (const file of files) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; /* the line being written while we read */ }
      // A phone resends what it could not confirm.
      if (row.src === "phone") {
        const key = `${row.run} ${row.n}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      // Old segments stay on disk until expiry. Never print the encoded
      // chat fragment an older recorder kept as a script attribution.
      const location = /^[\w-]{1,96}(?:\.min)?\.[cm]?js(?::\d{1,10}){0,2}$/;
      if (row.k === "error" && !location.test(row.at)) delete row.at;
      if (row.k === "freeze") row.by = Array.isArray(row.by) ? row.by.map(item => {
        if (!item || typeof item !== "object") return {};
        if (!location.test(item.at)) delete item.at;
        return item;
      }) : [];
      rows.push(row);
    }
  }
  return rows.sort((a, b) => a.t - b.t);
}

/** Rows of each run in order, so a detector can look at what came before and after. */
function byRun(rows) {
  const runs = new Map();
  for (const row of rows) if (row.src === "phone") (runs.get(row.run) ?? runs.set(row.run, []).get(row.run)).push(row);
  return [...runs.values()];
}

const percent = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);

/** Android's sender asks whether a message is known before it sends it. "Not found" is the usual answer. */
const LOOKS_FIRST = /\/receipts\//;

/**
 * What counts as a problem. `weight` is how much one occurrence disrupts:
 * 10 breaks trust in what the screen says, 5 stops someone, 2 is noticed.
 * `find` returns the rows (or stand-ins with `t`, `chat`) that show it, and
 * `what` names the variant so that one busy cause does not hide another.
 */
const PROBLEMS = [
  // The transcript told the wrong story.
  { title: "Phone showed less than the chat's file held", weight: 10, kind: "bug.behind", what: (r) => `${r.messages} message(s) missing, file still for ${Math.round(r.stillMs / 1000)} s` , group: () => "" },
  { title: "Newest message disappeared", weight: 10, find: ({ runs }) => runs.flatMap((run) => run.filter((row, at) =>
    row.k === "bug.vanished" && !run.slice(Math.max(0, at - 40), at + 5).some((near) => near.k === "history" && near.read === "branch" && Math.abs(near.t - row.t) < 5_000))), what: (r) => r.role },
  { title: "Chat drew nothing while holding messages", weight: 10, kind: "bug.blank" },
  { title: "Chat opened empty although its file has messages", weight: 10, find: ({ rows }) => rows.filter((r) => r.k === "open.ready" && r.messages > 0 && r.held === 0), what: (r) => `${r.messages} message(s) in the page`, group: () => "" },
  { title: "Same message shown twice", weight: 6, kinds: ["bug.duplicate", "bug.repeat", "bug.echo"], what: (r) => r.k },
  { title: "New messages arrived past a hole", weight: 3, kind: "gap", what: (r) => `${r.from - r.end} bytes missing`, group: () => "" },
  { title: "Still looked busy after the turn ended", weight: 8, find: stuckWorking, what: (r) => `${Math.round(r.ms / 1000)} s`, group: () => "" },

  // The app stopped or refused.
  { title: "App disappeared while in use", weight: 8, find: ({ rows }) => rows.filter((r) => r.k === "app.start" && r.before === "shown"), what: (r) => `last seen ${Math.round(r.beforeMs / 1000)} s before`, group: () => "" },
  { title: "Error in the app", weight: 5, kind: "error", what: (r) => `${r.where}: ${r.text}` },
  { title: "Server crashed part-way", weight: 10, kind: "panic", what: (r) => r.at },
  { title: "Error in the server's log", weight: 4, find: ({ rows }) => rows.filter((r) => r.k === "log" && r.level === "error"), what: (r) => `${r.at}: ${r.message}` },
  { title: "Warning in the server's log", weight: 1, find: ({ rows }) => rows.filter((r) => r.k === "log" && r.level === "warn"), what: (r) => `${r.at}: ${r.message}` },
  { title: "Problem shown to the reader", weight: 4, find: ({ rows }) => rows.filter((r) => (r.k === "toast" || r.k === "banner") && r.text), what: (r) => r.text },
  // A chat no laptop omp holds has no roster, and says so with a 503.
  { title: "Request failed", weight: 3, find: ({ rows }) => rows.filter((r) => r.k === "api" && !(r.path === "/api/agents/roster" && r.status === 503) && (r.status >= 500 || (r.failed && r.failed !== "cancelled"))), what: (r) => `${r.path}${r.op ? ` ${r.op}` : ""}: ${r.failed ?? r.status}` },
  { title: "Asked the computer the same thing over and over", weight: 2, find: hammered, what: (r) => `${r.route}${r.op ? ` ${r.op}` : ""}, ${r.times} times in a minute`, group: (r) => `${r.route}${r.op ? ` ${r.op}` : ""}` },
  { title: "Request refused", weight: 2, find: ({ rows }) => rows.filter((r) => r.k === "http" && r.refused && !LOOKS_FIRST.test(r.route)), what: (r) => `${r.route}${r.op ? ` ${r.op}` : ""}: ${r.refused}` },

  // Waiting.
  { title: "Chat took over 3 s to show its messages", weight: 5, find: ({ rows }) => rows.filter((r) => r.k === "open.ready" && !r.hadCopy && r.ms > 3_000), what: (r) => `${r.ms} ms via ${r.via}`, group: (r) => `via ${r.via}` },
  { title: "Chat could not be loaded", weight: 7, kind: "open.failed", what: (r) => r.error },
  { title: "Message not accepted", weight: 8, find: ({ rows }) => {
    const taken = reachedAgent(rows);
    return rows.filter((r) => r.k === "send" && ["failed", "uncertain", "waiting"].includes(r.stage) && !taken.has(r.cmd));
  }, what: (r) => `${r.stage}${r.code ? ` (${r.code})` : ""}` },
  { title: "Message took over 3 s to reach the agent", weight: 5, find: ({ rows }) => sends(rows).filter((r) => r.ms > 3_000), what: (r) => `${r.ms} ms`, group: () => "" },
  { title: "Catching up failed", weight: 4, find: ({ rows }) => rows.filter((r) => r.k === "sync" && r.result === "failed"), what: (r) => `${r.why}: ${r.error}` },
  { title: "Connection went silent or never answered", weight: 3, find: ({ rows }) => rows.filter((r) => r.k === "socket" && (r.event === "silent" || r.event === "no answer")), what: (r) => r.event },
  { title: "Phone told to fetch again", weight: 1, kind: "resync", what: (r) => r.why },

  // Movement.
  { title: "Text jumped while reading", weight: 6, kind: "scroll.seen", what: (r) => `drawn ${r.px} px from where the finger left it`, group: () => "" },
  // The next two are where to look, not what was seen: a place put back, and a
  // shift Chrome reports, can both be over before the frame is drawn.
  { title: "Reading place corrected again and again", weight: 1, find: placeBursts, what: (r) => `put back ${r.times} times in ${r.ms} ms, by up to ${r.px} px`, group: () => "" },
  { title: "Opening a chat dropped messages it already showed", weight: 4, find: droppedOnOpening, what: (r) => `${r.before} held, ${r.held} after`, group: () => "" },
  // While a chat opens the position is still being set, and content replaced
  // above a view at the end moves the position without moving what is seen.
  { title: "Position moved while a chat was opening", weight: 1, find: (context) => jumps(context, true), what: (r) => `${r.px} px`, group: () => "" },
  { title: "Screen jumped by itself", weight: 4, find: (context) => jumps(context, false), what: (r) => `${r.px} px${r.shrank ? ", content shrank" : ""}`, group: (r) => (r.following ? "while following" : "while reading") + (r.shrank ? ", content shrank" : "") },
  { title: "Layout moved without a touch", weight: 1, find: ({ rows }) => rows.filter((r) => r.k === "shift" && !r.afterInput && r.score >= 0.05), what: (r) => r.moved?.map((m) => `${m.el}${m.holds ? ` (holds ${m.holds})` : ""} by ${m.by} px`).join(", "), group: (r) => [r.moved?.[0]?.el, r.moved?.[0]?.holds].filter(Boolean).join(", holding ") },
  { title: "Screen froze (over 200 ms)", weight: 3, find: ({ rows }) => rows.filter((r) => r.k === "freeze" && r.ms >= 200), what: (r) => `${r.ms} ms, layout ${r.layoutMs ?? "?"} ms, ${r.by?.map((b) => `${b.what ?? b.fn ?? b.at} ${b.ms} ms`).join("; ")}`, group: (r) => r.by?.[0]?.at ?? r.by?.[0]?.what ?? "layout or paint" },
  { title: "Scrolling stuttered", weight: 2, find: ({ rows }) => rows.filter((r) => r.k === "scroll" && r.slow / r.frames > 0.1), what: (r) => `${percent(r.slow, r.frames)}% slow frames, worst ${r.worst} ms, ${r.el}`, group: (r) => r.el },
  { title: "Tap answered late (over 200 ms)", weight: 3, find: ({ rows }) => rows.filter((r) => r.k === "slow.input" && r.ms >= 200), what: (r) => `${r.el}: ${r.ms} ms (waited ${r.waitedMs}, ran ${r.ranMs})`, group: (r) => r.el },

  // Friction.
  { title: "Tap did nothing", weight: 4, kind: "tap.dead", what: (r) => r.el },
  { title: "Tapped the same thing again and again", weight: 4, kind: "tap.repeated", what: (r) => r.el },
  { title: "Tapped something disabled", weight: 3, kind: "tap.disabled", what: (r) => r.el },
  { title: "Searched for a model and left without one", weight: 4, find: ({ rows }) => rows.filter((r) => r.k === "picker" && r.query && !r.chosen), what: (r) => `"${r.query}" (${r.rows} shown)` },
  // No hand is on a hidden page. One release counted 103 of its own reloads as somebody's.
  { title: "Asked for a reload by hand", weight: 5, find: ({ rows }) => rows.filter((r) => r.k === "sync" && r.why === "manual" && r.skipped !== "hidden"), group: () => "" },
  { title: "Opened the same chat again within 30 s", weight: 3, find: reopened, what: (r) => `after ${Math.round(r.ms / 1000)} s`, group: () => "" },
  { title: "Laptop chat runs an old add-on", weight: 2, find: ({ rows }) => latest(rows.filter((r) => r.k === "link.hello"), (r) => r.pid).filter((r) => !r.current), what: (r) => `omp ${r.omp ?? "unknown"}, process ${r.pid}`, group: () => "" },
];

/** When the daemon handed each message to an agent, by command id. The phone's own word for it can come from before that. */
function reachedAgent(rows) {
  const taken = new Map();
  for (const row of rows) if (row.k === "prompt" && ["received", "running", "completed", "forwarded"].includes(row.state) && !taken.has(row.cmd)) taken.set(row.cmd, row.t);
  return taken;
}

/** Messages that reached an agent, timed from the tap on Send. */
function sends(rows) {
  const taken = reachedAgent(rows);
  return rows.filter((row) => row.k === "send" && row.stage === "saved" && taken.has(row.cmd)).map((row) => ({ ...row, ms: taken.get(row.cmd) - row.t + row.ms }));
}

const OPENING_MS = 1_000;

function jumps({ runs }, opening) {
  return runs.flatMap((run) => {
    let began = -Infinity;
    return run.filter((row) => {
      if (row.k === "open" || row.k === "app.start") began = row.t;
      return row.k === "scroll.jump" && row.t - began < OPENING_MS === opening;
    });
  });
}

/** One correction is a late image. Several within half a second of each other is a page that cannot decide where it is. */
function placeBursts({ runs }) {
  const found = [];
  for (const run of runs) {
    let burst = [];
    const settle = () => {
      if (burst.length >= 4) found.push({ ...burst[0], times: burst.length, ms: burst.at(-1).t - burst[0].t, px: Math.max(...burst.map((row) => Math.abs(row.px))) });
      burst = [];
    };
    for (const row of run) {
      if (row.k !== "scroll.fix") continue;
      if (burst.length && row.t - burst.at(-1).t > 500) settle();
      burst.push(row);
    }
    settle();
  }
  return found;
}

function droppedOnOpening({ runs }) {
  return runs.flatMap((run) => {
    let copy = null;
    return run.flatMap((row) => {
      if (row.k === "open") copy = null;
      else if (row.k === "open.copy") copy = row;
      else if (row.k === "open.ready" && copy?.chat === row.chat && row.held < copy.held) return [{ ...row, before: copy.held }];
      return [];
    });
  });
}

/** A route asked forty times within one minute for one chat. Images are many files behind one route. */
function hammered({ rows }) {
  const minutes = new Map();
  for (const row of rows) {
    if (row.k !== "http" || /\/(blob|image)/.test(row.route)) continue;
    const key = `${Math.floor(row.t / MINUTE)} ${row.chat} ${row.route} ${row.op}`;
    const seen = minutes.get(key);
    if (seen) seen.times++;
    else minutes.set(key, { ...row, times: 1 });
  }
  return [...minutes.values()].filter((row) => row.times >= 40);
}

function latest(rows, key) {
  return [...new Map(rows.map((row) => [key(row), row])).values()];
}

function reopened({ runs }) {
  const found = [];
  for (const run of runs) {
    const opened = new Map();
    for (const row of run) {
      if (row.k !== "open") continue;
      const before = opened.get(row.chat);
      if (before && row.t - before < 30_000) found.push({ ...row, ms: row.t - before });
      opened.set(row.chat, row.t);
    }
  }
  return found;
}

/** When each chat's turns began and ended, by the computer's word. */
function turnEdges(rows) {
  const edges = new Map();
  for (const row of rows) {
    if (row.k === "omp" && (row.event === "agent_start" || row.event === "agent_end")) (edges.get(row.chat) ?? edges.set(row.chat, []).get(row.chat)).push(row);
  }
  return edges;
}

/**
 * How often somebody looked into a chat, and how many of those looks were a quick check on an
 * agent still at work. The list's status line is there to save them: 166 of 492 in the 42 hours before it.
 * Under a second and a half it was a tap on the wrong chat.
 */
function looks({ rows, runs }) {
  const edges = turnEdges(rows);
  const found = { all: 0, atWork: 0, quick: 0 };
  for (const run of runs) {
    let chat = null, since = null;
    const settle = (until) => {
      if (since !== null && until - since >= 1_500) {
        found.all++;
        if (edges.get(chat)?.findLast((edge) => edge.t <= since)?.event === "agent_start") {
          found.atWork++;
          if (until - since < 10_000) found.quick++;
        }
      }
      since = null;
    };
    for (const row of run) {
      if (row.k === "open") { settle(row.t); chat = row.chat; since = row.t; }
      else if (row.k === "close") { settle(row.t); chat = null; }
      else if (row.k === "shown" && !row.shown) settle(row.t);
      else if (row.k === "shown" && chat !== null) since ??= row.t;
    }
  }
  return found;
}

/** The turn ended on the computer and nothing new began, yet the phone still said "working" five seconds on. */
function stuckWorking({ rows, runs }) {
  const edges = turnEdges(rows);
  const found = [];
  for (const run of runs) {
    let busy = null;
    let shown = true;
    const settle = (until) => {
      if (!busy || !shown) return;
      const turn = edges.get(busy.chat)?.filter((edge) => edge.t < until);
      const end = turn?.at(-1);
      if (end?.event === "agent_end" && end.t > busy.t && until - end.t > 5_000) found.push({ t: end.t, chat: busy.chat, ms: until - end.t });
    };
    for (const row of run) {
      if (row.k === "shown") { settle(row.t); shown = row.shown; if (!shown) busy = null; }
      else if (row.k === "open" || row.k === "close") { settle(row.t); busy = null; }
      else if (row.k === "chat" && "working" in row) {
        if (row.working) busy ??= row;
        else { settle(row.t); busy = null; }
      }
    }
  }
  return found;
}

function quantile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/** `[name, how often, middle, 95th, worst]`, slowest first. */
function timings(rows, name, value) {
  const groups = new Map();
  for (const row of rows) {
    const ms = value(row);
    if (!Number.isFinite(ms) || ms < 0) continue;
    const key = name(row);
    (groups.get(key) ?? groups.set(key, []).get(key)).push(ms);
  }
  return [...groups].map(([key, all]) => {
    all.sort((a, b) => a - b);
    return { what: key, times: all.length, p50: quantile(all, 0.5), p95: quantile(all, 0.95), worst: all.at(-1) };
  }).sort((a, b) => b.p95 - a.p95);
}

// A switch is one trip, not two unrelated launches. Never subtract timestamps
// from different computers. An absent destination remains in the denominator.
export function controlRoom(rows, peers = []) {
  const personal = rows.filter(r => r.src === "phone" && !r.automated && r.surface);
  const select = kind => personal.filter(r => r.k === kind);
  const distinct = values => new Set(values.filter(Boolean)).size;
  const countBy = (list, field) => {
    const counts = new Map();
    for (const row of list) counts.set(row[field], (counts.get(row[field]) ?? 0) + 1);
    return Object.fromEntries(counts);
  };
  const trips = new Set(select("open.elsewhere").map(r => r.trip).filter(Boolean));
  const arrived = new Map();
  for (const r of [...select("transition.ready"), ...peers]) {
    if (r.k === "transition.ready" && !r.automated && trips.has(r.trip) && r.ms >= 0 && r.ms <= 60_000) arrived.set(r.trip, r);
  }
  const attempts = new Map();
  const timing = select("send.timing");
  for (const r of timing) if (r.stage === "press" && r.cmd && r.eligible) attempts.set(r.cmd, new Set());
  for (const r of timing) attempts.get(r.cmd)?.add(r.stage);
  const outcomes = [...attempts.values()].map(stages => ({ outcome: ["visible", "refused", "aborted", "failed", "errored", "interrupted",
    "unconfirmed", "unattributed", "unseen", "still_running", "switched", "hidden", "completed"].find(stage => stages.has(stage)) ?? "incomplete" }));
  const drafts = select("draft.action"), exposed = new Set(drafts.filter(r => r.stage === "shown").map(r => r.draft));
  const accepted = drafts.filter(r => r.stage === "accepted" && exposed.has(r.draft));
  const attention = select("attention");
  const sum = field => attention.reduce((ms, r) => ms + (r[field] || 0), 0);
  const ready = select("nav.ready");
  const local = select("nav.select").filter(r => r.remote === false);
  const last = new Map();
  let reversals = 0;
  for (const r of local) {
    const prev = last.get(r.run);
    if (prev && r.target && r.target === prev.chat && r.chat === prev.target && r.t >= prev.t && r.t - prev.t < 5000) reversals++;
    last.set(r.run, r);
  }
  // A missing frame, another selection, or a different destination breaks
  // attribution. The bar has no drawer-choice interval: do not invent one.
  const choices = [];
  const loop = { matched: 0, viaBar: 0, quickChecks: 0, checkMs: 0, drawerChoiceMs: 0, barScrolls: select("nav.scroll").length };
  for (const run of byRun(personal)) {
    run.sort((a, b) => a.n - b.n);
    let entered, pick;
    for (const [i, r] of run.entries()) {
      if ((i && r.n !== run[i - 1].n + 1) || ["shown", "close", "open.elsewhere"].includes(r.k)) {
        entered = pick = undefined;
      }
      if (r.k === "view") entered = r.screen === "chats" ? r.t : undefined;
      if (r.k === "nav.select") {
        const choice = r.via === "drawer" && entered !== undefined && r.t >= entered && r.t - entered <= 10000 ? r.t - entered : null;
        if (choice !== null) choices.push(choice);
        pick = r.remote === false && r.target && (choice !== null || r.via === "bar") ? { r, choice } : undefined;
        entered = undefined;
      }
      if (r.k !== "open" || !pick) continue;
      if (pick.r.target === r.chat && r.t >= pick.r.t && r.t - pick.r.t < 2000) {
        loop.matched++;
        if (pick.choice === null) loop.viaBar++;
        else loop.drawerChoiceMs += pick.choice;
        const check = quickCheck(run, i, null, true);
        if (check) { loop.quickChecks++; loop.checkMs += check.dwell; }
      }
      pick = undefined;
    }
  }
  const drawers = select("drawer").filter(r => r.side === "left" && r.action === "open");
  return {
    surfaces: countBy(personal.filter(r => r.k === "app.start"), "surface"),
    excludedAutomation: rows.filter(r => r.automated).length,
    focusedMs: sum("focusedMs"), activeMs: sum("activeMs"), shortScrolls: select("scroll").filter(r => r.short).length,
    drawerOpens: countBy(drawers.filter(r => r.open), "method"), cancelledOpens: drawers.filter(r => !r.open).length,
    selections: countBy(select("nav.select"), "via"),
    loop,
    choice: timings(choices, () => "drawer to selection", ms => ms)[0],
    savedReplies: distinct(timing.filter(r => r.stage === "visible" && r.via === "saved" && attempts.has(r.cmd)).map(r => r.cmd)),
    local: { picks: local.length, ready: ready.length, reversals, slots: countBy(local.filter(r => r.via === "bar"), "slot") },
    summaries: countBy(select("nav.summary"), "change"),
    inspections: countBy(select("nav.preview"), "change"),
    destinations: { attempts: trips.size, ready: arrived.size, failed: distinct(select("transition.failed").filter(r => trips.has(r.trip)).map(r => r.trip)),
      repeats: select("transition.repeat").length },
    foreground: { eligible: attempts.size, outcomes: countBy(outcomes, "outcome"),
      visibleOnReturn: distinct(timing.filter(r => r.stage === "visible" && r.returned && attempts.has(r.cmd)).map(r => r.cmd)) },
    reconciled: rows.filter(r => r.src === "daemon" && r.k === "prompt" && r.via === "transcript").length,
    draftFates: countBy([...new Map(drafts.filter(r => r.stage === "outcome" && exposed.has(r.draft)).map(r => [r.draft, r])).values()], "fate"),
    drafts: { exposed: exposed.size, accepted: distinct(accepted.map(r => r.draft)), edited: distinct(accepted.filter(r => r.edited).map(r => r.draft)),
      refused: drafts.filter(r => r.stage === "refused").length },
    timings: timings([...ready, ...arrived.values()], r => r.k === "nav.ready" ? `local ${r.via}` : "remote", r => r.ms),
  };
}

export function analyse(rows, peers = []) {
  const runs = byRun(rows);
  const context = { rows, runs };
  const release = new Map(rows.filter((r) => r.k === "app.start").map((r) => [r.run, r.release]));
  // The phone takes one sample per minute it is on screen.
  const samples = rows.filter((r) => r.k === "sample" && r.src === "phone");
  const hours = samples.length / 60;

  const problems = [];
  for (const { title, weight, kind, kinds, find, what = () => "", group = what } of PROBLEMS) {
    const wanted = kinds ?? [kind];
    const hits = find ? find(context) : rows.filter((row) => wanted.includes(row.k));
    const variants = new Map();
    for (const hit of hits) {
      const key = String(group(hit) ?? "");
      (variants.get(key) ?? variants.set(key, []).get(key)).push(hit);
    }
    for (const [variant, found] of variants) {
      problems.push({
        title, variant, times: found.length, score: found.length * weight,
        perHour: hours >= 0.5 ? Math.round((found.length / hours) * 10) / 10 : null,
        releases: [...new Set(found.map((hit) => release.get(hit.run)).filter(Boolean))],
        last: found.at(-1).t,
        examples: found.slice(-3).reverse().map((hit) => ({ at: new Date(hit.t).toISOString(), chat: hit.chat, detail: String(what(hit) ?? "") })),
      });
    }
  }
  problems.sort((a, b) => b.score - a.score);

  const pick = (kind, source) => rows.filter((r) => r.k === kind && (!source || r.src === source));
  const latency = {
    "Starting the app": timings(pick("app.start"), () => "until ready", (r) => r.readyMs),
    "Opening a chat": [
      ...timings(pick("open.copy"), () => "saved copy on screen", (r) => r.ms),
      ...timings(pick("open.ready"), (r) => `up to date (${r.via}${r.hadCopy ? ", had a copy" : ""})`, (r) => r.ms),
    ],
    "Sending": [
      ...timings(sends(rows), () => "reached the agent", (r) => r.ms),
      ...timings(pick("send"), (r) => (r.stage === "saved" ? "kept on the phone" : `phone heard ${r.stage}`), (r) => r.ms),
      ...timings(pick("send.timing"), (r) => ({ ack: "accepted", text: "first words received", commit: "first words committed", visible: "first visible words" })[r.stage] ?? r.stage, (r) => r.ms),
    ],
    "Agent": timings(rows.filter((r) => r.k === "omp" && r.event === "message_end"), (r) => `first token, ${r.model ?? "?"}`, (r) => r.ttft),
    "Requests, as the phone felt them": timings(pick("api"), (r) => `${r.path}${r.op ? ` ${r.op}` : ""}`, (r) => r.ms).slice(0, 12),
    "Requests, inside the server": timings(pick("http"), (r) => `${r.route}${r.op ? ` ${r.op}` : ""}`, (r) => r.ms).slice(0, 12),
    "Asking the laptop's omp": timings(pick("link.rpc"), (r) => r.method, (r) => r.ms).slice(0, 8),
    "Catching up": timings(rows.filter((r) => r.k === "sync" && r.result), (r) => `${r.why}: ${r.result}`, (r) => r.ms).slice(0, 8),
  };

  const scrolls = pick("scroll");
  const frames = scrolls.reduce((all, r) => all + r.frames, 0);
  const replies = pick("reply");
  const heaps = samples.map((r) => r.heapMb).filter((mb) => typeof mb === "number");
  return {
    coverage: {
      from: rows[0]?.t, to: rows.at(-1)?.t, rows: rows.length, hoursOnScreen: Math.round(hours * 10) / 10,
      launches: runs.length, phones: new Set(rows.filter((r) => r.src === "phone").map((r) => r.dev)).size,
      releases: [...new Set(release.values())],
      lost: rows.reduce((all, r) => all + (r.k === "lost" ? r.rows : r.k === "record.dropped" ? r.n : 0), 0),
    },
    problems, latency, looks: looks(context), controlRoom: controlRoom(rows, peers),
    smoothness: {
      scrolling: frames ? `${percent(scrolls.reduce((all, r) => all + r.slow, 0), frames)}% of ${frames} frames were late` : null,
      replies: replies.length ? `${replies.length} watched; longest silence inside one ${Math.max(...replies.map((r) => r.longestGapMs))} ms` : null,
      memory: heaps.length ? `${Math.min(...heaps)} to ${Math.max(...heaps)} MB in the page` : null,
      server: (() => {
        const rss = rows.filter((r) => r.k === "sample" && r.src === "daemon" && r.rssMb).map((r) => r.rssMb);
        return rss.length ? `${Math.min(...rss)} to ${Math.max(...rss)} MB` : null;
      })(),
    },
  };
}

const clock = (t) => new Date(t).toLocaleString("sv-SE", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

function print(report) {
  const { coverage: c, problems, latency, looks, smoothness } = report;
  if (!c.rows) return console.log("Nothing was recorded in that time.");
  console.log(`${clock(c.from)} to ${clock(c.to)}: ${c.rows} rows, ${c.hoursOnScreen} h on screen, ${c.launches} launches, ${c.phones} phone(s)`);
  if (c.releases.length) console.log(`Releases: ${c.releases.join(", ")}`);
  if (c.lost) console.log(`${c.lost} rows were lost, so counts are low.`);
  console.log("\nPROBLEMS, most disruptive first");
  if (!problems.length) console.log("  none");
  for (const p of problems.slice(0, 40)) {
    console.log(`\n  ${String(p.score).padStart(4)}  ${p.title}${p.variant ? `: ${p.variant.slice(0, 160)}` : ""}`);
    console.log(`        ${p.times} time(s)${p.perHour === null ? "" : `, ${p.perHour} an hour`}, last ${clock(p.last)}`);
    for (const example of p.examples) console.log(`        ${example.at}  ${example.chat ?? ""}  ${example.detail === p.variant ? "" : example.detail.slice(0, 200)}`);
  }
  if (problems.length > 40) console.log(`\n  and ${problems.length - 40} smaller ones (--json has all)`);
  for (const [title, table] of Object.entries(latency)) {
    if (!table.length) continue;
    console.log(`\n${title.toUpperCase()} (ms: middle, 95th, worst)`);
    for (const row of table) console.log(`  ${String(row.p50).padStart(6)} ${String(row.p95).padStart(6)} ${String(row.worst).padStart(6)}  ${row.what}  (${row.times})`);
  }
  if (looks.all) console.log(`\nLOOKS INTO A CHAT\n  ${looks.all}, ${looks.atWork} with its agent at work; ${looks.quick} of those (${percent(looks.quick, looks.all)}% of all) were over within 10 s`);
  const room = report.controlRoom;
  if (Object.keys(room.surfaces).length || room.destinations.attempts || room.foreground.eligible) {
    console.log("\nCONTROL ROOM (instrumented clients, automation excluded)");
    console.log(`  ${room.destinations.ready}/${room.destinations.attempts} remote destinations observed, ${room.destinations.repeats} repeated selections`);
    console.log(`  ${room.foreground.outcomes.visible ?? 0}/${room.foreground.eligible} foreground sends with visible prose, ${room.foreground.visibleOnReturn} on return`);
    console.log(`  ${room.savedReplies} visible via saved transcript; ${room.reconciled} reconciled ledger events`);
    console.log(`  ${room.drafts.accepted}/${room.drafts.exposed} exposed drafts accepted for delivery, ${room.drafts.edited} edited`);
    console.log(`  ${Math.round(room.activeMs / 1000)} s recently active, ${Math.round(room.focusedMs / 1000)} s focused (not gaze)`);
    for (const key of ["surfaces", "drawerOpens", "selections", "loop", "summaries", "inspections", "draftFates"]) console.log(`  ${key}: ${JSON.stringify(room[key])}`);
    if (room.choice) console.log(`  Drawer to selection: ${room.choice.p50} ms median, ${room.choice.p95} ms p95 (${room.choice.times})`);
    console.log(`  ${room.local.picks} local selections, ${room.local.reversals} reversed within 5 s; ${room.selections.bar ?? 0} working set selections across machines`);
    for (const row of room.timings) console.log(`  ${row.what} ready: ${row.p50} ms median, ${row.p95} ms p95 (${row.times})`);
  }
  console.log("\nSMOOTHNESS");
  for (const [name, value] of Object.entries(smoothness)) if (value) console.log(`  ${name}: ${value}`);
}

export function parseSince(text, now) {
  const span = /^(\d+)([mhd])$/.exec(text);
  if (span) return now - Number(span[1]) * { m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE }[span[2]];
  const date = Date.parse(text);
  if (Number.isNaN(date)) throw new Error(`"${text}" is neither a span (90m, 24h, 7d) nor a date`);
  return date;
}

function main(argv) {
  const flags = {};
  for (let at = 0; at < argv.length; at++) {
    const name = argv[at].replace(/^--/, "");
    if (!["since", "chat", "around", "minutes", "json", "dir", "peer"].includes(name)) throw new Error(`unknown option ${argv[at]}`);
    if (name === "peer") { (flags.peer ??= []).push(argv[++at]); continue; }
    flags[name] = name === "json" ? true : argv[++at];
  }
  const state = process.env.OMP_PULSE_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "omp-pulse");
  let rows = readRows(flags.dir ?? join(state, "telemetry"));
  if (flags.chat) rows = rows.filter((row) => row.chat === flags.chat);
  if (flags.around) {
    const at = parseSince(flags.around, Date.now());
    const reach = Number(flags.minutes ?? 1) * MINUTE;
    for (const { t, src, k, run, dev, n, ...rest } of rows) {
      if (Math.abs(t - at) <= reach) console.log(`${new Date(t).toISOString().slice(11, 23)} ${src.padEnd(6)} ${k.padEnd(14)} ${JSON.stringify(rest)}`);
    }
    return;
  }
  const since = parseSince(flags.since ?? "24h", Date.now());
  const peers = (flags.peer ?? []).flatMap(dir => readRows(dir).filter(r => r.k === "transition.ready"));
  const report = analyse(rows.filter((row) => row.t >= since), peers);
  if (flags.json) console.log(JSON.stringify(report, null, 2));
  else print(report);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) {
    console.error(error.code === "ENOENT" ? "Nothing has been recorded. Turn it on in Settings, Diagnostics, Record how Pulse behaves." : error.message);
    process.exit(1);
  }
}
