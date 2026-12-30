import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));

const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { EffortGaugeSlider, effortRatio } from ${JSON.stringify(resolve(root, 'web/src/app/composer/EffortGaugeSlider.tsx'))};
  import { DictationBar } from ${JSON.stringify(resolve(root, 'web/src/app/composer/DictationBar.tsx'))};
  import { WorkFold } from ${JSON.stringify(resolve(root, 'web/src/app/parts/WorkFold.tsx'))};
  import { resetStretchStates, workCategories } from ${JSON.stringify(resolve(root, 'web/src/app/parts/work-fold.ts'))};
  import { DrawerSessionRow } from ${JSON.stringify(resolve(root, 'web/src/app/nav/DrawerSessionRow.tsx'))};
  import { sessionStatus } from ${JSON.stringify(resolve(root, 'web/src/app/session-status.ts'))};
  import * as drawerMotion from ${JSON.stringify(resolve(root, 'web/src/app/nav/drawer-motion.ts'))};

  window.ui328 = { act, h, createRoot, EffortGaugeSlider, effortRatio, DictationBar, WorkFold, resetStretchStates, workCategories, DrawerSessionRow, sessionStatus, drawerMotion };
`);

function mount(t) {
  const dom = createDomFixture(code);
  const host = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(host);
  const r = dom.window.ui328.createRoot(host);
  t.after(() => {
    dom.window.ui328.act(() => r.unmount());
    dom.close();
  });
  return { f: dom.window.ui328, w: dom.window, host, r };
}

test('EffortGaugeSlider renders gauge icon, gliding indicator, and fires onSelect on tap', async (t) => {
  const { f, host, r } = mount(t);
  const picked = [];
  const choices = ['off', 'low', 'medium', 'high', 'max'];
  assert.equal(f.effortRatio(choices, 'off'), 0);
  assert.equal(f.effortRatio(choices, 'medium'), 0.5);
  assert.equal(f.effortRatio(choices, 'max'), 1);

  await f.act(async () => {
    r.render(f.h(f.EffortGaugeSlider, { choices, value: 'medium', onSelect: (v) => picked.push(v) }));
  });
  assert.ok(host.querySelector('[data-testid="effort-gauge-icon"]'), 'speedometer arc gauge renders');
  assert.ok(host.querySelector('[data-testid="effort-slider-indicator"]'), 'gliding pill indicator renders');
  const maxBtn = host.querySelector('[data-testid="composer-thinking-option"][data-value="max"]');
  assert.ok(maxBtn, 'max stop exists');
  await f.act(async () => { maxBtn.click(); });
  assert.deepEqual(picked, ['max']);
});

test('the effort slider previews on drag, cancels without a write and commits only on release', async t => {
  const { f, host, w, r } = mount(t);
  const picked = [];
  const choices = ['off', 'low', 'medium', 'high', 'max'];
  await f.act(async () => r.render(f.h(f.EffortGaugeSlider, { choices, value: 'medium', onSelect: v => picked.push(v) })));
  const rail = host.querySelector('[data-testid="effort-slider-indicator"]').parentElement.parentElement;
  rail.getBoundingClientRect = () => ({ left: 40, width: 244 });
  const pointer = (type, x) => f.act(async () => {
    rail.dispatchEvent(new w.MouseEvent(type, { bubbles: true, clientX: x, button: 0 }));
  });
  const preview = () => host.querySelector('[data-testid="effort-slider-popup"]')?.textContent;
  await pointer('pointerdown', 162);
  await pointer('pointermove', 262);
  assert.equal(preview(), 'Max');
  await pointer('pointercancel', 262);
  assert.equal(preview(), undefined);
  assert.deepEqual(picked, []);
  await pointer('pointerdown', 162);
  await pointer('pointermove', 110);
  assert.equal(preview(), 'Low');
  assert.deepEqual(picked, []);
  await pointer('pointerup', 110);
  assert.deepEqual(picked, ['low']);
});

test('WorkFold shows calm live status with elapsed timer and collapses inline on tap', async (t) => {
  const { f, host, r } = mount(t);
  f.resetStretchStates();
  const started = Date.now() - 14_000;
  const msgs = [{
    id: 'm1',
    role: 'assistant',
    text: '',
    parts: [
      { kind: 'tool', callId: 'c1', name: 'bash', state: 'ok', args: { command: 'ls' }, startedAt: started, endedAt: started + 1000 },
      { kind: 'tool', callId: 'c2', name: 'bash', state: 'running', args: { command: 'tsc' }, startedAt: started + 1000 },
      { kind: 'tool', callId: 'c3', name: 'edit', state: 'ok', args: { path: 'a.ts' } },
      { kind: 'tool', callId: 'c4', name: 'grep', state: 'ok', args: { pattern: 'foo' } },
    ],
  }];
  const cats = f.workCategories(msgs);
  assert.deepEqual([...cats], ['bash', 'edit', 'search'], 'deduplicates tool categories in order');

  await f.act(async () => {
    r.render(f.h(f.WorkFold, {
      stretchKey: 'run:ui328',
      messages: msgs,
      live: true,
      toolsLive: true,
    }));
  });
  assert.match(host.querySelector('[data-testid="turn-work-title"]').textContent, /Type-checking the code/, "a live shell step says what it is doing");
  assert.ok(host.querySelector('[data-testid="work-group-elapsed"]')?.textContent?.includes('14s'), 'live elapsed timer renders beside title');
  assert.equal(host.querySelector('[data-testid="work-steps"]') !== null, true, 'live steps open fluidly inline');

  await f.act(async () => {
    host.querySelector('[data-testid="turn-work-title"]').click();
  });
  assert.equal(host.querySelector('[data-testid="work-steps"]') === null, true, 'tapping header collapses inline steps');
});

test('DictationBar shows a ring only for bounded capture and can only finish to draft', async (t) => {
  const { f, host, r } = mount(t);
  let stopped = 0;
  const render = remainingMs => f.act(async () => {
    r.render(f.h(f.DictationBar, {
      dictation: { status: 'recording', elapsedMs: 12_000, remainingMs, level: 0.4, cancel() {}, stop() { stopped++; } },
    }));
  });
  await render(48_000);
  assert.ok(host.querySelector('[data-testid="dictation-progress-ring"]'));
  await render(null);
  assert.equal(host.querySelector('[data-testid="dictation-progress-ring"]'), null);
  assert.equal(host.querySelector('[data-testid="dictation-send"]'), null);
  const done = host.querySelector('[data-testid="dictation-insert"]');
  assert.equal(done.type, 'button');
  await f.act(async () => { done.click(); });
  assert.equal(stopped, 1);
});

test('DrawerSessionRow applies deep-purple wash on working sessions and stays flat on idle sessions', async (t) => {
  const { f, host, r } = mount(t);
  const workingSession = {
    path: '/tmp/s1.jsonl',
    title: 'Active agent',
    revision: 1,
    updatedAt: Date.now(),
    status: 'streaming',
  };
  const idleSession = {
    path: '/tmp/s2.jsonl',
    title: 'Idle chat',
    revision: 1,
    updatedAt: Date.now(),
    status: 'idle',
  };
  await f.act(async () => {
    r.render(f.h('div', null,
      f.h(f.DrawerSessionRow, { session: workingSession, state: f.sessionStatus(workingSession), selected: false, pinned: false, ambiguousTitle: false, raised: false, onOpen() {}, onActions() {} }),
      f.h(f.DrawerSessionRow, { session: workingSession, state: f.sessionStatus(workingSession), selected: true, pinned: false, ambiguousTitle: false, raised: false, onOpen() {}, onActions() {} }),
      f.h(f.DrawerSessionRow, { session: idleSession, state: f.sessionStatus(idleSession), selected: false, pinned: false, ambiguousTitle: false, raised: false, onOpen() {}, onActions() {} }),
    ));
  });
  const rows = host.querySelectorAll('[data-testid="session-row"]');
  assert.equal(rows[0].dataset.state, 'working');
  assert.match(rows[0].className, /--working-wash/, 'working row gets deep-purple gradient wash');
  assert.match(rows[1].className, /bg-foreground\/\[0\.08\]/, 'selected working row keeps frosted selection fill');
  assert.match(rows[1].className, /--working-wash/, 'selected working row keeps deep-purple wash');
  assert.doesNotMatch(rows[2].className, /--working-wash|--needs-wash|--desktop-wash/, 'idle row stays flat');
});

test('NovaSidebar drawer physics match ChatGPT 1.2026.328 m571/c571/j7m1 constants with zero overshoot', async (t) => {
  const { f } = mount(t);
  const { NOVA_SPRING, NOVA_FLICK_VELOCITY, NOVA_CONTENT_SHIFT, NOVA_CONTENT_BLUR, NOVA_BG_SCALE, novaDrawerTarget, novaSpringFrames } = f.drawerMotion;
  assert.equal(NOVA_SPRING.stiffness, 440);
  assert.equal(NOVA_SPRING.dampingRatio, 1);
  assert.equal(NOVA_FLICK_VELOCITY, 0.5);
  assert.equal(NOVA_CONTENT_SHIFT, 150);
  assert.equal(NOVA_CONTENT_BLUR, 8);
  assert.equal(NOVA_BG_SCALE, 0.05);
  assert.equal(novaDrawerTarget(80, 320, 0.6), 320, 'flick >= 500dp/s commits in flick direction');
  assert.equal(novaDrawerTarget(80, 320, 0.4), 0, 'under 500dp/s and under half stays open');
  assert.equal(novaDrawerTarget(160, 320, 0), 320, 'half width commits');
  const frames = Array.from(novaSpringFrames(320, 0, 0));
  assert.equal(frames[frames.length - 1].x, 0, 'lands exactly on anchor');
  assert.ok(frames.every((frame) => frame.x >= 0), 'critically damped spring has zero overshoot');
});
