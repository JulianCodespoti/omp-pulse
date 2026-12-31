#!/usr/bin/env node
// OMP_BIN=/bin/false e2e/with-test-daemon.sh --isolated-agent node scripts/ui/control-bench.mjs before 7 > before.json
// Repeat with the other release and `after 7 before.json`. Use OMP_PULSE_TEST_{CLIENT,BIN}
// for already built parts. Set HANDOFF=1 to test the separate two-page case. No Vite, app clock overrides, disabled animations or think time.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readRows } from '../telemetry/report.mjs';
import { until } from '../../e2e/lib/wait.mjs';
import { launchBrowser } from '../../e2e/lib/env.mjs';
import { openPairedPage } from '../../e2e/lib/browser-pairing.mjs';

const [side, count = '7', reference] = process.argv.slice(2);
const runs = Number(count);
const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_STATE_DIR: state,
  OMP_PULSE_TEST_CLIENT: client, OMP_PULSE_TEST_BIN: bin } = process.env;
assert(['before', 'after'].includes(side) && Number.isInteger(runs) && runs >= 3 &&
  /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682') && token && client && bin &&
  /\/omp-pulse-test-\w+$/.test(tmp) && process.env.HOME === join(tmp, 'home') &&
  sessions === join(tmp, 'data/omp/sessions') && state === join(tmp, 'state') && process.env.OMP_BIN === '/bin/false',
  'OMP_BIN=/bin/false e2e/with-test-daemon.sh --isolated-agent node scripts/ui/control-bench.mjs before|after [runs] [before.json]');
const app = base + '/app/';
const release = readFileSync(join(client, 'release-id'), 'utf8').trim();
const asset = readFileSync(join(client, 'index.html'), 'utf8').match(/src="[^"/]*\/?assets\/([^"?]+\.js)/)?.[1];
assert(asset && (await (await fetch(app)).text()).includes(asset), 'wrong production client');

// The second sentence is deliberately not in the one-line gist that both drawers already show.
const now = Date.now();
const cwd = join(tmp, 'project');
mkdirSync(cwd);
const text = value => [{ type: 'text', text: value }];
function chat(n, title, answer, director = false) {
  const dir = join(sessions, director ? '.pulse-director' : '-project');
  mkdirSync(dir, { recursive: true });
  const id = `019ff500-0000-7000-0000-${String(n).padStart(12, '0')}`;
  const path = join(dir, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
  const at = now - n * 60_000;
  const rows = [{ type: 'session', version: 3, cwd, title, id, timestamp: new Date(at - 60000) }];
  function add(role, content, more = {}) {
    const i = rows.length;
    rows.push({ type: 'message', id: `m${n}-${i}`, parentId: i === 1 ? null : rows.at(-1).id,
      timestamp: new Date(at - 50000 + i * 1000), message: { role, content, ...more } });
  }
  if (director) {
    const { session, title: chatTitle, text: message, id } = answer;
    add('user', text('Draft a reply about the retry policy.'));
    add('assistant', [{ type: 'toolCall', id: 'call1', name: 'pulse_draft_message',
      arguments: { sessionPath: session, chatTitle, message } }], { stopReason: 'toolUse' });
    add('toolResult', text(`Shown to the user as draft ${id} for "${chatTitle}". Not sent.\npath: ${session}`),
      { toolCallId: 'call1', toolName: 'pulse_draft_message', isError: false });
    add('assistant', text('Ready for review.'));
  } else {
    for (let i = 1; i <= 20; i++) {
      add('user', text(`Check ${title}, case ${i}.`));
      add('assistant', text(i === 20 ? answer : `Case ${i} passed on the first attempt.`));
    }
  }
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx' });
  utimesSync(path, new Date(at), new Date(at));
  return { path, title, answer };
}
const a = chat(1, 'Retry policy', 'The timeout test now passes. Keep the retry cap at two.');
const b = chat(2, 'Image uploads', 'The upload tests have finished. Peak memory fell to 84 MB.');
const c = chat(3, 'Printer driver', 'The printer tests have finished. The duplex case still fails.');
const previous = chat(4, 'Weekly report', 'The totals now match all six invoices.');
const home = chat(5, 'Search index', 'The index contains 423 documents.');
const draft = { id: 'd1', at: now - 1000, session: a.path, title: a.title, text: 'Keep two retries and add a test for a third timeout.' };
mkdirSync(join(state, 'director'), { recursive: true });
writeFileSync(join(state, 'director/drafts.jsonl'), JSON.stringify(draft) + '\n', { flag: 'wx' });
chat(0, 'Director', draft, true);
const remote = { url: 'https://desk.invalid/app/', path: '/desk/backup.jsonl' };

// Only the remote case has an Android shell. It hands us one already visited working
// chat and accepts the launch. The timer stops at openChatOn, NOT at expectChatOn.
function instrument(other) {
  let bridge;
  if (other) {
    const { path, url } = other;
    const here = location.origin + '/app/';
    const row = { path, title: 'Archive logs', cwd: '/desk', revision: '7', status: 'streaming',
      streaming: true, running: true, activeAt: Date.now(), now: { state: 'tool', tool: 'bash',
        label: 'Check archive', since: Date.now(), turnStartedAt: Date.now() - 60000, tools: 3 } };
    const listing = JSON.stringify({ revision: '1', computers: [{ url, state: 'online',
      chats: JSON.stringify({ sessions: [row] }), awaiting: '{"sessions":[]}', seen: JSON.stringify({ [path]: 'r:7' }) }] });
    window.OmpLocal = {
      state: () => JSON.stringify({ supported: false, mode: 'laptop', phase: 'idle', installed: false,
        progress: -1, appUrl: null, laptopUrl: here, computers: [here, url], downloadBytes: 0, ompVersion: '' }),
      otherChats: known => known === '1' ? '' : listing, keepSeen() {}, shared: () => '', share() {},
      settled() {}, expectChatOn() {}, access: () => '{}', computerStatus: () => '{}', openListOn: () => '{"ok":false}',
      openChatOn(machine, session) { bridge(machine === url && session === path); return '{"ok":true}'; },
    };
  }
  // Capture the individual approval before React can enqueue anything, even on a missed target.
  let clicked;
  window.addEventListener('click', event => {
    if (event.target.closest('[data-testid=director-draft-send]')) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    clicked?.(event);
  }, true);
  const centre = r => [r.left + r.width / 2, r.top + r.height / 2];
  function visible(el, words) {
    if (!el || el.closest('[hidden],[inert]') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    if (el.closest('[data-testid=session-switcher]')?.getBoundingClientRect().left < -0.5) return false;
    const rect = el.getBoundingClientRect();
    if (!words) return !el.disabled && el.contains(document.elementFromPoint(...centre(rect)));
    const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node; (node = nodes.nextNode());) {
      const offset = node.data.indexOf(words);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + words.length);
      const lines = [...range.getClientRects()];
      return lines.length > 0 && lines.every(r => r.width > 0 && r.height > 0 &&
        [r.left + 1, r.right - 1].every(x => node.parentElement.contains(document.elementFromPoint(x, centre(r)[1]))));
    }
    return false;
  }
  window.runSteps = steps => new Promise((resolve, reject) => {
    let index = 0, start, frames = 0, pending, raf;
    const actions = [], marks = [];
    const timeout = setTimeout(() => fail(`timeout at ${JSON.stringify(steps[index])}`), 15000);
    const down = e => {
      if (!pending || !e.isTrusted || !pending.contains(e.target)) return fail('missed pointer target');
      start ??= e.timeStamp;
      actions.push(steps[index].tap);
    };
    window.addEventListener('pointerdown', down, true);
    function stop() {
      clearTimeout(timeout);
      cancelAnimationFrame(raf);
      window.removeEventListener('pointerdown', down, true);
      clicked = bridge = undefined;
    }
    function fail(reason) { stop(); reject(new Error(String(reason))); }
    function mark(name, time) {
      marks.push({ name, ms: start == null ? 0 : +(time - start).toFixed(1), frames });
      if (++index === steps.length) {
        stop();
        resolve({ actions, marks, ms: marks.at(-1).ms, frames,
          start: performance.timeOrigin + start, end: performance.timeOrigin + time });
      }
    }
    clicked = event => {
      if (!event.isTrusted || !pending?.contains(event.target) || start == null) return fail('missed click');
      pending = null;
      if (steps[index].approve) mark('approval click', performance.now());
      else index++;
    };
    bridge = ok => ok && steps[index]?.bridge ? mark('bridge', performance.now()) : fail('wrong bridge target');
    // A mounted transcript may still be hidden or behind the drawer. As in e2e/lib/painted.mjs,
    // observe a fresh intersection each frame, after layout, not merely a React commit.
    function frame() {
      raf = requestAnimationFrame(frame);
      if (start != null) frames++;
      const step = steps[index];
      if (pending || step.bridge) return;
      const el = document.querySelector(step.selector);
      if (!visible(el, step.words)) return;
      const number = frames;
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        if (pending || steps[index] !== step || !entry.isIntersecting || !visible(el, step.words)) return;
        if (step.tap) {
          pending = el;
          window.pressAt(...centre(el.getBoundingClientRect())).catch(fail);
        } else {
          mark(step.name, entry.time);
          marks.at(-1).frames = number;
        }
      });
      observer.observe(el);
    }
    raf = requestAnimationFrame(frame);
  });
}

const id = name => `[data-testid="${name}"]`;
const drawer = id('session-switcher') + '[data-open] ';
const tap = (name, chat) => ({ tap: name, selector: (['session-row', 'inspect-chat', 'switcher-director'].includes(name) ? drawer : '') +
  id(name) + (chat ? `[data-session-path="${chat.path}"]` : '') });
const read = (chat, inline = false) => ({ name: chat.title, words: chat.answer,
  selector: inline ? drawer + id('chat-detail') : '.chat-scroll' });
const chats = tap('tab-chats');
const row = chat => tap('session-row', chat);
const recent = tap('session-pill');
const fast = chat => tap('working-chat', chat);
const inspect = chat => tap('inspect-chat', chat);
const before = side === 'before';
const results = {};
const devices = {
  mobile: { width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
};
const browser = await launchBrowser();
const version = await browser.version();
async function trial(device, task, origin) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport(devices[device]);
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url());
      if (!['data:', 'blob:'].includes(url.protocol) && url.origin !== base) return void req.abort();
      if (url.pathname === '/api/prewarm') return void req.respond({ contentType: 'application/json', body: '{"ok":true}' });
      if (url.pathname === '/api/prompt') { errors.push('attempted send'); return void req.abort(); }
      void req.continue();
    });
    await page.exposeFunction('pressAt', (x, y) => device === 'mobile' ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
    await page.evaluateOnNewDocument(instrument, task === 'remote' ? remote : null);
    await openPairedPage(page, app + '#s=' + encodeURIComponent(origin.path), token, { waitUntil: 'domcontentloaded' });
    const run = steps => page.evaluate(steps => window.runSteps(steps), steps);
    await run([read(origin)]);
    const record = async (name, steps) => {
      const sample = await run(steps);
      delete sample.start; delete sample.end;
      assert.deepEqual(sample.actions, steps.filter(s => s.tap).map(s => s.tap));
      (results[`${device}/${name}`] ??= []).push(sample);
    };
    if (task === 'swap') {
      await run([chats, row(home), read(home)]);
      await record('swap', [...(before ? [chats, row(previous)] : [recent, fast(previous)]), read(previous)]);
      // Require both sentences to be readable, even on the no-click path.
      await record('three checks', before ? [c, b, a].flatMap(chat => [chats, row(chat), read(chat)]) :
        [chats, ...[c, b, a].map(chat => ({ ...read(chat, true), selector: row(chat).selector }))]);
    } else if (task === 'remote') {
      await record(task, [...(before ? [chats, row(remote)] : [recent, fast(remote)]), { bridge: true }]);
    } else {
      const viaTab = task === 'direct tab';
      const card = (viaTab || before ? '.chat-scroll ' : drawer + id('chat-detail') + ' ') + id('director-draft');
      await record(task, [...(viaTab ? [tap('tab-director')] : [chats, before ? tap('switcher-director') : inspect(a)]),
        { selector: card + ' ' + id('director-draft-text'), name: 'review', words: draft.text },
        { tap: 'approve', approve: true, selector: card + ' ' + id('director-draft-send') + `[aria-label="Send to ${a.title}"]` }]);
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}
// Transfer the shell's one opaque ticket to a *different page and origin*.
// The second origin aliases this harness's synthetic corpus. This exercises
// the destination's real hash listener, React, paint and telemetry upload, but
// doesn't model a physical WebView, WAN latency or Android process startup.
async function handoff(device) {
  const context = await browser.createBrowserContext();
  const other = app.replace('127.0.0.1', 'localhost');
  const errors = [];
  const target = async (url, from) => {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport(devices[device]);
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    page.on('request', req => {
      const request = new URL(req.url());
      if (!['data:', 'blob:'].includes(request.protocol) && request.origin !== new URL(url).origin) return void req.abort();
      if (request.pathname === '/api/prewarm') return void req.respond({ contentType: 'application/json', body: '{"ok":true}' });
      if (request.pathname === '/api/prompt') { errors.push('attempted send'); return void req.abort(); }
      void req.continue();
    });
    await page.exposeFunction('pressAt', (x, y) => device === 'mobile' ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
    await page.evaluateOnNewDocument(instrument, { url: from, path: a.path });
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('omp-telemetry', '1');
      window.mail = {};
      window.OmpLocal.shared = name => window.mail[name] ?? '';
      window.OmpLocal.share = (name, value) => { window.mail[name] = value; };
    });
    await openPairedPage(page, url + '#s=' + encodeURIComponent(home.path), token, { waitUntil: 'domcontentloaded' });
    await page.evaluate(step => window.runSteps([step]), read(home));
    return page;
  };
  try {
    const dest = await target(other, app);
    const source = await target(app, other);
    const pick = before ? row(a) : fast(a);
    pick.selector += '[data-computer]';
    const sample = await source.evaluate(steps => window.runSteps(steps), [before ? chats : recent, pick, { bridge: true }]);
    const ticket = await source.evaluate(() => window.mail.transition);
    if (!before) assert(ticket && !ticket.includes('jsonl') && !ticket.includes('localhost'));
    await dest.bringToFront();
    await dest.evaluate(({ ticket, path }) => {
      window.mail.transition = ticket;
      // ShellPage.applyDeepLink avoids firing a spurious popstate (Back).
      history.replaceState(null, '', '#s=' + encodeURIComponent(path));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    }, { ticket, path: a.path });
    const viewed = await dest.evaluate(step => window.runSteps([step]), read(a));
    sample.ms = +(viewed.end - sample.start).toFixed(1);
    assert(sample.ms >= sample.marks[0].ms);
    sample.marks.push({ name: 'destination prose', ms: sample.ms });
    if (!before) {
      const trip = JSON.parse(ticket).trip;
      // A real visibility transition flushes the recorder, without clock overrides.
      await dest.waitForFunction(() => window.mail.transition === '', { timeout: 5000 });
      await source.bringToFront();
      const received = await until('matching departure and painted destination to reach the test daemon', () => {
        const rows = readRows(join(state, 'telemetry')).filter(r => r.trip === trip);
        return rows.some(r => r.k === 'open.elsewhere') && rows.find(r => r.k === 'transition.ready');
      }, {every: 200});
      assert.equal(await dest.evaluate(() => window.mail.transition), '');
      assert(received.automated && received.release === release && received.daemonId);
      sample.recorded = received.ms;
    }
    delete sample.start; delete sample.end;
    (results[`${device}/handoff`] ??= []).push(sample);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}
try {
  const crossing = process.env.HANDOFF === '1';
  if (crossing) {
    assert((await fetch(base + '/api/telemetry', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled:true }) })).ok);
  }
  for (let i = 0; i < runs; i++) for (const device of Object.keys(devices)) {
    if (crossing) {
      console.error(`${side} ${i + 1}/${runs} ${device} handoff`);
      await handoff(device);
      continue;
    }
    for (const task of ['swap', 'director', 'direct tab', 'remote']) {
      console.error(`${side} ${i + 1}/${runs} ${device} ${task}`);
      await trial(device, task, task === 'swap' ? previous : home);
    }
  }
} finally { await browser.close(); }

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return +((sorted[middle] + sorted[sorted.length - 1 - middle]) / 2).toFixed(1);
};
const old = reference && JSON.parse(readFileSync(reference, 'utf8'));
if (old) {
  assert.equal(old.side, 'before');
  assert.equal(old.version, version);
  assert.equal(old.runs, runs);
  assert.deepEqual(old.devices, devices);
}
const summary = {};
for (const [key, samples] of Object.entries(results)) {
  const nav = samples[0].actions.filter(action => action !== 'approve').length;
  const ms = median(samples.map(s => s.ms));
  const frames = median(samples.map(s => s.frames));
  const marks = samples[0].marks.map(({ name }, i) => ({ name, ms: median(samples.map(s => s.marks[i].ms)) }));
  const prev = old?.summary[key];
  summary[key] = { nav, ms, frames, marks, ...(prev && { deltaMs: +(ms - prev.ms).toFixed(1), deltaNav: nav - prev.nav }) };
  console.error(key, JSON.stringify(summary[key]));
}
console.log(JSON.stringify({ side, release, daemon: basename(bin), version, devices, runs, summary, results }, null, 2));
