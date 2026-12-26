#!/usr/bin/env node
// Plan and score paired replays without contacting a model. A pack is an
// explicit, reviewed set of *whole tasks*, never a scan of a live profile.
// Keep the key separate until the reviewer has recorded both outcomes.
import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const number = n => Number.isSafeInteger(n) && n >= 0;
const code = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(s);
function check(ok, message) { if (!ok) throw new Error(message); }
function text(s) { return typeof s === 'string' && s.trim().length > 0; }

export function plan(pack, flip = () => randomInt(2)) {
  const { tasks, lessons, runs } = pack;
  check(tasks?.length && lessons && runs?.length, 'Supply tasks, lessons and pinned model runs.');
  const ids = new Set();
  const arms = [];
  const key = [];
  const review = [];
  for (const run of runs) {
    check(code(run.id) && [run.model, run.reasoning, run.tools, run.omp].every(text), 'Pin model, reasoning, tools and omp build.');
    check(number(run.repeats) && run.repeats > 0 && run.repeats <= 20, 'Choose 1 to 20 paired attempts.');
    check(['use', 'capture'].includes(run.mode), 'Compare off with use or capture, separately.');
    for (const task of tasks) {
      const { id, project, start, prompt, snapshot, rubric } = task;
      check(code(id) && [project, prompt, rubric].every(text) && number(start) && /^[a-f0-9]{64}$/.test(snapshot), 'Each task needs a unique id, starting time (ms), project, snapshot SHA-256, prompt and rubric.');
      const lessonsAtStart = lessons.filter(l => {
        check(text(l.sourceTask) && text(l.title) && text(l.text) && number(l.learned) && (l.end == null || (number(l.end) && l.end > l.learned)), 'Date and attribute every lesson revision.');
        return l.sourceTask !== id && l.learned < start && (l.end == null || l.end > start) && (l.project === null || l.project === project);
      }).map(({ title, text }) => ({ title, text }));
      check(new Set(lessonsAtStart.map(l => l.title)).size === lessonsAtStart.length, 'Overlapping page revisions at the task cutoff.');
      for (let attempt = 1; attempt <= run.repeats; ++attempt) {
        const pair = `${run.id}--${id}--${attempt}`;
        check(!ids.has(pair), 'Task and run ids must be unique.');
        ids.add(pair);
        const modes = flip() ? ['off', run.mode] : [run.mode, 'off'];
        const jobs = modes.map((mode, i) => ({
          arm: `${pair}-${i ? 'B' : 'A'}`, model: run.model, reasoning: run.reasoning, tools: run.tools,
          omp: run.omp, snapshot, prompt, mode, lessons: mode === 'use' ? lessonsAtStart : [],
        }));
        arms.push(...jobs);
        key.push({ pair, task: id, run, off: jobs.find(j => j.mode === 'off').arm,
          hashes: Object.fromEntries(jobs.map(job => [job.arm, digest(job)])) });
        review.push({ pair, prompt, rubric, A: null, B: null });
      }
    }
  }
  return { arms, key, review };
}

/** `A` and `B` are blind evaluations under a fixed, task-specific rubric.
 * Every attempt counts, including failures and tasks where no tool was used. */
export function score(key, reviewed, measurements) {
  const rows = new Map(reviewed.map(row => [row.pair, row]));
  const metrics = new Map(measurements.map(row => [row.arm, row]));
  check(key.length && key.length === rows.size && reviewed.length === rows.size &&
    metrics.size === key.length * 2 && metrics.size === measurements.length, 'Missing or duplicate pairs.');
  const byRun = new Map();
  for (const { pair, task, run, off, hashes } of key) {
    const row = rows.get(pair);
    check(row && [row.A, row.B].every(grade => number(grade) && grade <= 100), `Missing blind grades (0–100): ${pair}`);
    const offIsA = off === `${pair}-A`;
    const on = `${pair}-${offIsA ? 'B' : 'A'}`;
    for (const arm of [off, on]) {
      const m = metrics.get(arm);
      check(m && m.hash === hashes[arm] && m.model === run.model && m.omp === run.omp && m.tools === run.tools && m.reasoning === run.reasoning,
        `Different task, model or harness: ${arm}`);
      check([m.input, m.output, m.ms, m.retrievedBytes, m.lookups].every(number) && (arm !== off || (m.lookups === 0 && m.retrievedBytes === 0)),
        `Missing measurements or contaminated control: ${arm}`);
    }
    const diff = (row.B - row.A) * (offIsA ? 1 : -1);
    if (!byRun.has(run.id)) byRun.set(run.id, { run, wins: 0, ties: 0, losses: 0, regressions: [],
      pairedTasks: new Set(), used: 0, netInput: 0, netOutput: 0, netMs: 0, retrievedBytes: 0 });
    const summary = byRun.get(run.id);
    check(digest(summary.run) === digest(run), 'Do not pool different model settings.');
    summary.pairedTasks.add(task);
    if (diff < 0) { summary.losses++; summary.regressions.push(pair); }
    else if (diff > 0) summary.wins++;
    else summary.ties++;
    const before = metrics.get(off), after = metrics.get(on);
    summary.used += Number(after.lookups > 0);
    summary.netInput += after.input - before.input;
    summary.netOutput += after.output - before.output;
    summary.netMs += after.ms - before.ms;
    summary.retrievedBytes += after.retrievedBytes;
  }
  return [...byRun.values()].map(({ pairedTasks, ...s }) => ({ ...s, distinctTasks: pairedTasks.size,
    // One-sided exact upper confidence limit at zero regressions. Repeats are
    // not independent tasks. Even this bound assumes representative sampling.
    zeroLossUpper95: s.losses ? null : 1 - Math.pow(0.05, 1 / pairedTasks.size),
    decision: s.losses ? 'Investigate every loss; do not promote' : 'No observed loss; not a guarantee',
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , action, path, out, ...files] = process.argv;
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  if (action === 'plan') {
    const { arms, key, review } = plan(read(path));
    mkdirSync(out, { mode: 0o700 });
    const put = (name, data) => writeFileSync(join(out, `${name}.json`), JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    put('key', key); put('review', review);
    for (const job of arms) put(job.arm, job);
    console.log(`${key.length} pairs planned. No model called.`);
  } else if (action === 'score') {
    console.log(JSON.stringify(score(read(path), read(out), files.map(read)), null, 2));
  } else throw new Error('Usage: trials.mjs plan pack.json new-directory | score key.json review.json metrics/*.json');
}
