#!/usr/bin/env node
// Replay one computer's recordings, never a mixture. No event details leave this process.
// node scripts/telemetry/working-set.mjs [--dir folder] [--bytes prefix]
// Optional --from and --to are ISO instants (end exclusive); keep earlier history warm.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const choices = new Set([
  "session-title", "session-time", "session-row", "session-computer",
  "session-line", "session-identity", "switcher-director",
]);
const extraNav = new Set(["switcher-computer", "run-on-switcher-all", "run-on-switcher-option", "tab-director"]);
const drawer = r => r.k === "view" && r.screen === "chats";
const key = r => r.chat ? JSON.stringify([r.machine ?? null, r.chat]) : null;
const control = r => r.el?.split(" ")[0];
const sum = (rows, fn) => rows.reduce((n, row) => n + Number(fn(row)), 0);

// Freeze lengths before parsing. With the same oldest segment, --bytes stops
// at this exact prefix even after more uploads have arrived.
export function readRecording(dir, bytes) {
  const files = readdirSync(dir).filter(f => /^events-\d+\.jsonl$/.test(f))
    .sort((a, b) => Number(a.slice(7, -6)) - Number(b.slice(7, -6)))
    .map(name => ({ name, size: statSync(join(dir, name)).size }));
  const total = sum(files, f => f.size);
  bytes ??= total;
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > total) throw new Error("Invalid prefix");
  const coverage = { bytes, segments: 0, raw: 0, malformed: 0, duplicates: 0, daemon: 0, uploads: 0, skewOver1s: 0, refused: 0, lossReports: 0 };
  const runs = new Map(), edges = new Map(), times = [];
  for (const { name, size } of files) {
    if (!bytes) break;
    const take = Math.min(bytes, size);
    const data = readFileSync(join(dir, name)).subarray(0, take);
    if (data.length !== take) throw new Error("Segment changed");
    bytes -= take;
    coverage.segments++;
    for (const line of data.toString().split("\n")) {
      if (!line) continue;
      coverage.raw++;
      let r;
      try { r = JSON.parse(line); } catch { coverage.malformed++; continue; }
      if (!Number.isFinite(r?.t) || !["daemon", "phone"].includes(r.src) ||
        (r.src === "phone" && (!r.run || !Number.isInteger(r.n)))) {
        coverage.malformed++;
        continue;
      }
      if (r.src === "phone") {
        if (!runs.has(r.run)) runs.set(r.run, new Map());
        const rows = runs.get(r.run);
        if (rows.has(r.n)) { coverage.duplicates++; continue; }
        rows.set(r.n, r);
      } else {
        coverage.daemon++;
        if (r.k === "upload") {
          coverage.uploads++;
          if (Math.abs(r.skewMs) > 1000) coverage.skewOver1s++;
          if (r.refused) coverage.refused++;
        }
        if (r.k === "omp" && r.chat && (["agent_start", "agent_end"].includes(r.event) ||
          ["ask", "ask_user"].includes(r.toolName))) {
          const id = key(r);
          if (!edges.has(id)) edges.set(id, []);
          edges.get(id).push(r);
        }
      }
      if (r.k === "lost" || r.k === "record.dropped") coverage.lossReports++;
      times.push(r.t);
    }
  }
  times.sort((a, b) => a - b);
  coverage.unique = times.length;
  coverage.gaps = coverage.gapMs = 0;
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    if (gap > 600_000) { coverage.gaps++; coverage.gapMs += gap; }
  }
  for (const rows of edges.values()) rows.sort((a, b) => a.t - b.t);
  return { coverage, runs, edges, start: times[0], end: times.at(-1) };
}

// Only evidence already available when the drawer opened. Expire stale starts
// rather than treating a missed end as days of activity. Approvals are not logged.
function status(edges = [], at) {
  let working = false;
  const asks = new Set();
  for (const e of edges) {
    if (e.t >= at) break;
    if (at - e.t > 30 * 60_000) continue;
    if (e.event === "agent_start") working = true;
    if (e.event === "agent_end") { working = false; asks.clear(); }
    if (!e.toolCallId) continue;
    if (e.event === "tool_execution_start") asks.add(e.toolCallId);
    if (e.event === "tool_execution_end") asks.delete(e.toolCallId);
  }
  return asks.size ? "asking" : working ? "working" : null;
}

export function quickCheck(rows, at, previous, allowChatsTap = false) {
  const open = rows[at];
  let end = 0;
  for (let i = at + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.n !== rows[i - 1].n + 1) break;
    if (drawer(r)) {
      const dwell = r.t - open.t;
      if (dwell >= 0 && dwell <= 5000 && key(r) === key(open)) {
        return { dwell, unchanged: previous && end ? previous === end : null };
      }
      break;
    }
    if (allowChatsTap && r.k === "tap" && control(r) === "tab-chats") continue;
    if (["tap", "keyboard", "send", "open", "open.elsewhere", "open.failed", "close", "shown", "nav.scroll", "nav.select"].includes(r.k) ||
        (r.k === "scroll" && r.finger) || (r.k === "view" && r.screen !== "chat")) break;
    if (r.k === "chat" && key(r) === key(open) && r.end > end) end = r.end;
  }
  return null;
}

function selection(rows, at, recent, ends, edges, counts) {
  const entry = rows[at];
  let first = true, tap;
  for (let i = at + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.n !== rows[i - 1].n + 1 || r.k === "shown" || r.k === "close") break;
    if (!tap) {
      if (["view", "open", "open.elsewhere"].includes(r.k)) break;
      if (r.k !== "tap") continue;
      if (!choices.has(control(r))) { first = false; continue; }
      if (r.t < entry.t || r.t - entry.t > 10_000) break;
      tap = r;
      counts.picks++;
      continue;
    }
    if (r.k === "tap" || (r.k === "view" && r.screen !== "chat")) break;
    if (r.k !== "open" && r.k !== "open.elsewhere") continue;
    if (r.t < tap.t || r.t - tap.t >= 2000) break;
    // open.elsewhere carries the source chat, never a proven destination.
    if (r.k === "open.elsewhere") { counts.remote++; break; }
    const id = key(r);
    if (!id) break;
    const clean = first && !!recent[0] && key(entry) === recent[0] && id !== recent[0];
    return { pick: tap.t - entry.t, rank: clean ? recent.indexOf(id) : -1,
      active: clean ? status(edges.get(id), entry.t) : null, check: quickCheck(rows, i, ends.get(id)) };
  }
  return null;
}

export function replay({ runs, edges, coverage }, from = -Infinity, to = Infinity) {
  const counts = { launches: 0, android: 0, gaps: 0, taps: 0, drawers: 0, selections: 0, extra: 0, picks: 0, remote: 0 };
  const samples = [], releases = new Set();
  for (const run of runs.values()) {
    const rows = [...run.values()].sort((a, b) => a.n - b.n);
    const launch = rows.find(r => r.k === "app.start");
    if (!launch?.android || launch.automated) continue;
    counts.launches++;
    counts.android += rows.length;
    if (launch.release) releases.add(launch.release);
    let shown = true, recent = [];
    const ends = new Map();
    for (const [i, r] of rows.entries()) {
      if (i && r.n !== rows[i - 1].n + 1) { counts.gaps++; recent = []; ends.clear(); }
      if (r.k === "shown") shown = r.shown;
      if (r.k === "open") recent = key(r) ? [key(r), ...recent.filter(id => id !== key(r))].slice(0, 13) : [];
      if (r.k === "chat" && r.end > 0) ends.set(key(r), r.end);
      if (r.t < from || r.t >= to) continue;
      if (r.k === "tap") {
        counts.taps++;
        if (choices.has(control(r))) counts.selections++;
        if (extraNav.has(control(r))) counts.extra++;
      }
      if (!shown || !drawer(r)) continue;
      counts.drawers++;
      const sample = selection(rows, i, recent, ends, edges, counts);
      if (sample) samples.push(sample);
    }
  }
  counts.releases = releases.size;
  counts.other = coverage.unique - coverage.daemon - counts.android;
  counts.unmatched = counts.picks - counts.remote - samples.length;
  return { counts, samples };
}

// Each matched choice owns one inferred entry and one observed tap. A return
// starts the NEXT choice, never a third action. An inline glance replaces the
// pair; the shortcut would already have removed one, so these are alternatives.
export function model(samples, limit, active, checks, speed, glance = 0, extra = speed) {
  let actions = 0, fasterActions = 0, saved = 0, taps = 0, eligible = 0, overlap = 0;
  for (const s of samples) {
    const recent = s.rank > 0 && s.rank <= limit;
    const direct = recent || (active && !!s.active);
    const cost = recent && s.rank <= 3 ? speed : extra;
    const shortcut = direct ? Math.max(0, s.pick - cost) : 0;
    const fraction = !s.check ? 0 : checks === "same" ? Number(s.check.unchanged === true) : checks;
    const full = s.pick + (s.check?.dwell ?? 0) - glance;
    const use = full > shortcut ? fraction : 0;
    saved += shortcut + use * (full - shortcut);
    actions += 2 * fraction + (1 - fraction) * Number(direct);
    fasterActions += 2 * use + (1 - use) * Number(shortcut > 0);
    taps += fraction;
    eligible += Number(direct);
    overlap += Number(direct && !!s.check);
  }
  return { eligible, overlap, actions, taps, fasterActions, saved };
}

const pct = (a, b) => b ? `${(100 * a / b).toFixed(1)}%` : "n/a";
const seconds = ms => (ms / 1000).toFixed(1);
export function report(recording, from, to) {
  const { counts: c, samples: s } = replay(recording, from, to);
  const q = s.filter(x => x.check), n = s.length;
  const selectionMs = sum(s, x => x.pick), checkMs = sum(q, x => x.check.dwell);
  const loop = selectionMs + checkMs, broad = c.drawers + c.selections + c.extra;
  const days = [recording.start, recording.end].map(t => t == null ? "none" : new Date(t).toISOString().slice(0, 10));
  const lines = [
    `Recording UTC dates ${days.join(" to ")} (edges partial): ${JSON.stringify(recording.coverage)}`,
    `Android rows by sequence (gaps do not imply use); navigation in requested window: ${JSON.stringify(c)}`,
    `Local ${n}, choosing ${seconds(selectionMs)}s; checks ${q.length}, inside ${seconds(checkMs)}s; loop ${seconds(loop)}s.`,
    `Checks: same offset ${sum(q, x => x.check.unchanged === true)}, unknown ${sum(q, x => x.check.unchanged == null)}.`,
    `Clean active proxy: working ${sum(s, x => x.active === "working")}, asking ${sum(s, x => x.active === "asking")}.`,
    `Action denominators: potentially unnecessary ${n + q.length}, all matched ${2*n}, broader navigation ${broad}.`,
    "Policy | direct (of which checks) | max actions removed (% unnecessary / matched / broader) | taps removed | faster only: actions, seconds (% loop)",
  ];
  const row = (name, ...args) => {
    const m = model(s, ...args);
    lines.push(`${name} | ${m.eligible} (${m.overlap}) | ${m.actions} (${[n + q.length, 2*n, broad].map(d => pct(m.actions, d)).join(" / ")}) | ${m.taps} | ${m.fasterActions}, ${seconds(m.saved)}s (${pct(m.saved, loop)})`);
  };
  row("3 + all, free", 3, false, 1, 0);
  row("12/active + all, free", 12, true, 1, 0);
  row("Status alone", 0, false, 1, 0);
  row("Previous", 1, false, 0, 500);
  row("3 + same", 3, false, "same", 500);
  row("3 + half", 3, false, 0.5, 500);
  for (const speed of [500, 800, 1200]) {
    row(`3 @${speed}`, 3, false, 0, speed);
    row(`3 + all @${speed}`, 3, false, 1, speed);
    row(`12 @${speed}`, 12, false, 0, speed);
    row(`12/active @${speed}`, 12, true, 0, speed);
    row(`12/active + all @${speed}`, 12, true, 1, speed);
  }
  row("3 + half, 800/500", 3, false, 0.5, 800, 500);
  row("12/active + half, 800/500/1200", 12, true, 0.5, 800, 500, 1200);
  if (loop) {
    const saving = ms => model(s, 12, true, 1, ms).saved;
    const aim = loop * 0.75;
    let low = -1, high = Math.max(...s.map(row => row.pick)) + 1;
    while (high > low + 1) {
      const mid = Math.floor((low + high) / 2);
      if (saving(mid) >= aim) low = mid;
      else high = mid;
    }
    const threshold = low < 0 ? "unreachable" : saving(high) >= aim ? "not limited by shortcuts" : `at most ${low} ms per shortcut`;
    const target = Math.ceil(0.75 * (n + q.length));
    lines.push(`75% requires ${seconds(aim)}s and ${target} actions. 12/active + every check free: ${threshold}; action headroom ${model(s, 12, true, 1, 0).actions - target} before swipes.`);
  }
  lines.push("Ceilings, not observed savings. One inferred drawer entry + one pick per match. A shortcut keeps the tap; a passive inline check replaces both. No extra return.",
    "Broader = visible Chats views + all selection, machine menu/option and Director tab taps. Not a gesture count. Unnecessary assumes every check avoidable.",
    "Costs in ms: direct/glance/extended. Default zero incremental glance, same speed extended. Half = expected value. Fixed historical ranks, no adoption penalty.");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(["dir", "bytes", "from", "to"].map(k => [k, { type: "string" }])) });
    const state = process.env.OMP_PULSE_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "omp-pulse");
    const from = values.from == null ? -Infinity : Date.parse(values.from);
    const to = values.to == null ? Infinity : Date.parse(values.to);
    if (!(from < to)) throw new Error("Bad window");
    console.log(report(readRecording(values.dir ?? join(state, "telemetry"), values.bytes == null ? undefined : Number(values.bytes)), from, to));
  } catch {
    console.error("Cannot replay recording. Check --dir, retained --bytes and ISO --from/--to.");
    process.exitCode = 1;
  }
}
