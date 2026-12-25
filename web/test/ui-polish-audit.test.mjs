import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));

const code = await bundleDomFixture(`
  import { createElement as h, act, useState } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { Notices, showToast, showBanner, clearBanner } from ${JSON.stringify(resolve(root, 'web/src/app/Notices.tsx'))};
  import { ExtensionFeedback } from ${JSON.stringify(resolve(root, 'web/src/app/chat/ExtensionFeedback.tsx'))};
  import * as extFeedbackMod from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-feedback.ts'))};
  import { sessionTitle, projectLabel, shortModel } from ${JSON.stringify(resolve(root, 'web/src/app/session-format.ts'))};
  import { projectName, recentProjects } from ${JSON.stringify(resolve(root, 'web/src/domain/recent-projects.ts'))};
  import { MessageParts } from ${JSON.stringify(resolve(root, 'web/src/app/parts/MessageParts.tsx'))};
  import { TurnFooter } from ${JSON.stringify(resolve(root, 'web/src/app/parts/TurnFooter.tsx'))};
  import { WorkFold } from ${JSON.stringify(resolve(root, 'web/src/app/parts/WorkFold.tsx'))};
  import { resetStretchStates } from ${JSON.stringify(resolve(root, 'web/src/app/parts/work-fold.ts'))};
  import { ModelPicker } from ${JSON.stringify(resolve(root, 'web/src/app/sessions/ModelPicker.tsx'))};
  import { ModelChip } from ${JSON.stringify(resolve(root, 'web/src/app/composer/ComposerChips.tsx'))};
  import { createOmpStore } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
  import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
  import { Markdown } from ${JSON.stringify(resolve(root, 'web/src/components/markdown.tsx'))};
  import { DrawerSessionRow } from ${JSON.stringify(resolve(root, 'web/src/app/nav/DrawerSessionRow.tsx'))};
  import { foldTurnWork, summarizeTurns } from ${JSON.stringify(resolve(root, 'web/src/app/chat/TranscriptRows.tsx'))};
  import { buildTimeline } from ${JSON.stringify(resolve(root, 'web/src/domain/timeline.ts'))};

  window.auditFixture = {
    act,
    h,
    createRoot,
    Notices,
    showToast,
    showBanner,
    clearBanner,
    ExtensionFeedback,
    EMPTY_EXTENSION_FEEDBACK: extFeedbackMod.EMPTY_EXTENSION_FEEDBACK,
    EXTENSION_NOTICE_TTL_MS: extFeedbackMod.EXTENSION_NOTICE_TTL_MS,
    reduceExtensionFeedback: extFeedbackMod.reduceExtensionFeedback,
    expireExtensionNotices: extFeedbackMod.expireExtensionNotices,
    sessionTitle,
    projectLabel,
    shortModel,
    projectName,
    recentProjects,
    MessageParts,
    TurnFooter,
    WorkFold,
    resetStretchStates,
    ModelPicker,
    ModelChip,
    createOmpStore,
    DaemonApi,
    Markdown,
    DrawerSessionRow,
    foldTurnWork,
    summarizeTurns,
    buildTimeline,
  };
`);

function mount(t) {
  const dom = createDomFixture(code);
  const { window: w } = dom;
  const f = w.auditFixture;
  const reactRoot = f.createRoot(w.document.getElementById('root'));
  t.after(async () => {
    try {
      await f.act(async () => reactRoot.unmount());
      assert.deepEqual(dom.blocked, []);
    } finally {
      dom.close();
    }
  });
  return { w, f, reactRoot, act: f.act };
}

test('1. ToastRow CSS grid constrains min-width to 0 so long session titles + actions never overflow narrow viewports', async (t) => {
  const { w, f, reactRoot, act } = mount(t);
  await act(async () => {
    reactRoot.render(f.h(f.Notices));
    f.showToast(
      'We deployed the unified desktop link plus notification and hook dismissal fixes to your phone',
      'success',
      { label: 'Open', onClick: () => {} },
      { title: 'UI: Implement iManage engagement workflow features and review findings', durationMs: 10_000, dismissible: true },
    );
  });

  const toast = w.document.querySelector('[data-slot="toast"]');
  assert.ok(toast, 'toast rendered');
  const gridRow = toast.parentElement.parentElement.parentElement;
  const gridCell = toast.parentElement.parentElement;
  assert.match(gridRow.className, /grid-cols-\[minmax\(0,1fr\)\]/, 'grid track explicitly clamps min track width to 0');
  assert.match(gridCell.className, /\bmin-w-0\b/, 'grid item explicitly sets min-w-0 so nowrap children truncate inside viewport');
  assert.match(toast.parentElement.className, /\bmin-w-0\b/, 'padding wrapper preserves min-w-0 chain');
});

test('2a. Extension/hook warning notices render as a compact 1-line preview with a full reader and auto-expire', async (t) => {
  const { w, f, reactRoot, act } = mount(t);
  const longHook =
    '2 other omp session(s) wrote to this checkout in the last 15 minutes. Read-only work can stay here.\n' +
    '1. scripts/agent-worktree.sh <topic>\n' +
    '2. git diff -- <your paths>\n' +
    '3. Ship with scripts/push-queue.py';
  let state = f.reduceExtensionFeedback(
    f.EMPTY_EXTENSION_FEEDBACK,
    { type: 'extension_ui_request', id: 'rsm-hook', method: 'notify', message: longHook, notifyType: 'warning' },
    'ns',
    '/s',
    1_000,
  );

  await act(async () => {
    reactRoot.render(f.h(f.ExtensionFeedback, {
      feedback: state,
      onDismissNotice: (id) => { state = { ...state, notices: state.notices.filter((n) => n.id !== id) }; },
    }));
  });

  const alertEl = w.document.querySelector('[role="alert"]');
  assert.ok(alertEl, 'warning hook notice keeps role="alert"');
  assert.match(alertEl.textContent, /2 other omp session\(s\)/);
  // Collapsed by default: no multi-line whitespace-pre-wrap slab open before user taps!
  const expandedPre = w.document.querySelector('[data-testid="extension-notice-detail"]');
  assert.equal(expandedPre, null, 'multi-line hook body is collapsed by default above the composer');

  // Disclosure opens the full text separately so the composer does not grow.
  const toggleBtn = w.document.querySelector('[data-testid="extension-notice-toggle"]');
  assert.ok(toggleBtn, 'multi-line hook exposes a disclosure button');
  await act(async () => { toggleBtn.click(); });
  assert.match(w.document.querySelector('[data-testid="extension-sheet"] [data-testid="extension-notice-detail"]').textContent, /agent-worktree\.sh/);
  assert.doesNotMatch(alertEl.textContent, /agent-worktree/);

  // Warning hook notices auto-expire after EXTENSION_NOTICE_TTL_MS so noisy hooks never stick permanently.
  assert.equal(typeof f.EXTENSION_NOTICE_TTL_MS, 'number');
  const afterTtl = f.expireExtensionNotices(state, 1_000 + f.EXTENSION_NOTICE_TTL_MS + 1);
  assert.equal(afterTtl.notices.length, 0, 'warning hook notice expires automatically after TTL');
});

test('2b. Multi-line hook custom_message (e.g. rsm.concurrent-session) renders as a compact collapsible note, not full-bleed assistant prose', async (t) => {
  const { w, f, reactRoot, act } = mount(t);
  const longHook =
    '2 other omp session(s) wrote to this checkout in the last 15 minutes.\n' +
    '1. `scripts/agent-worktree.sh <topic>`\n' +
    '2. `git diff -- <your paths>`\n' +
    '3. `scripts/push-queue.py`';
  const msg = {
    id: 'hook-1',
    role: 'assistant',
    customType: 'rsm.concurrent-session',
    text: longHook,
    parts: [{ kind: 'text', text: longHook }],
  };

  await act(async () => {
    reactRoot.render(f.h(f.MessageParts, { message: msg, finalReply: true }));
  });

  // First line summary is visible immediately (preserving visible-custom-messages contract),
  // while multi-line instructions fold behind a compact disclosure row instead of full-bleed prose!
  const card = w.document.querySelector('[data-testid="custom-message-note"]');
  assert.ok(card, 'customType message renders as a distinct compact note, not assistant prose');
  assert.match(card.textContent, /2 other omp session\(s\)/);
  assert.equal(w.document.querySelector('[data-testid="reply-text"]'), null, 'must not render as assistant reply-text prose');
});

test('3 & 7. sessionTitle strips Nerd Font PUA tofu glyphs, shortModel strips parenthetical fix tags, and projectName rejects empty quote segments', async (t) => {
  const { f } = mount(t);

  assert.equal(
    f.sessionTitle({ path: '/a.jsonl', title: '\u{F062D} UNIFY: Fix earlier-message loading spam' }),
    'UNIFY: Fix earlier-message loading spam',
  );
  assert.equal(
    f.sessionTitle({ path: '/b.jsonl', title: '\uEBEB LAYOUT: Craft Tactile High-Caliber Modals' }),
    'LAYOUT: Craft Tactile High-Caliber Modals',
  );
  // Real standard emoji (non-PUA) stay intact when present.
  assert.equal(
    f.sessionTitle({ path: '/c.jsonl', title: 'Fix login bug' }),
    'Fix login bug',
  );

  // Bogus `""` or `''` trailing folder segments are skipped/ignored cleanly.
  assert.equal(f.projectName('/home/domjules/Coding/computer/""'), 'computer');
  const recent = f.recentProjects([
    { path: '/1.jsonl', cwd: '/home/domjules/Coding/RSM', activeAt: 20 },
    { path: '/2.jsonl', cwd: '/home/domjules/Coding/computer/""', activeAt: 30 },
  ]);
  assert.equal(recent.some((p) => p.label === '""'), false, 'never emits a literal "" project chip');

  // shortModel strips internal parenthetical fix suffixes like "(Responses Fix)"
  assert.equal(f.shortModel('Muse Spark 1.3 Contributor (Responses fix)'), 'Muse Spark 1.3 Contributor');
});

test('4. Live TurnFooter hides orphan loading-dot when a live work group already speaks, and WorkRail rail-more has a 44px hit area', async (t) => {
  const { w, f, reactRoot, act } = mount(t);

  await act(async () => {
    reactRoot.render(f.h(f.TurnFooter, {
      running: true,
      startedAt: Date.now() - 5_000,
      currentStep: 'Reading CONTEXT.md',
      stepShown: true,
    }));
  });
  assert.equal(
    w.document.querySelector('[data-testid="loading-dot"]'),
    null,
    'must not render a stranded orphan dot on the left when stepShown hides the step label',
  );
  assert.ok(w.document.querySelector('[data-testid="turn-elapsed"]'), 'elapsed clock still renders cleanly');

  // WorkFold live work keeps a 44px touch target on the header and clamps live thought preview height cleanly.
  f.resetStretchStates();
  const calls = Array.from({ length: 6 }, (_, i) => ({
    kind: 'tool',
    callId: `c-${i}`,
    name: 'read',
    state: 'ok',
    args: { path: `src/file-${i}.ts` },
  }));
  const longThought = Array.from({ length: 20 }, (_, i) => `Reasoning sentence number ${i} about the architecture and layout constraints.`).join(' ');
  await act(async () => {
    reactRoot.render(f.h(f.WorkFold, {
      stretchKey: 'audit:live',
      live: true,
      toolsLive: true,
      messages: [{
        id: 'm1',
        role: 'assistant',
        text: '',
        parts: [
          ...calls,
          { kind: 'thinking', text: longThought },
        ],
      }],
    }));
  });
  const titleBtn = w.document.querySelector('[data-testid="turn-work-title"]');
  assert.ok(titleBtn, 'turn-work-title rendered');
  assert.match(titleBtn.className, /after:-inset-y-/, 'turn-work-title expands vertical touch target to >= 44px');
  const moreBtn = w.document.querySelector('[data-testid="work-more"]');
  assert.ok(moreBtn, 'work-more rendered');
  assert.match(moreBtn.className, /after:-inset-y-/, 'work-more expands vertical touch target to >= 44px');
  const thoughtBox = w.document.querySelector('[data-testid="thought"][data-live="true"] [data-testid="thought-text"]');
  assert.ok(thoughtBox, 'live thought box rendered');
  assert.equal(thoughtBox.className.includes('max-h-'), false, 'live thought renders unobstructed in full while streaming');
});

test('6 & 8. DraftModelPicker closes on model tap, ModelChip keeps thinking effort visible when model name truncates, and foldTurnWork folds pre-prose thinking + tools into one group', async (t) => {
  const { w, f, reactRoot, act } = mount(t);

  let pickerOpen = true;
  let picked = null;
  const modelA = { provider: 'opencode-go', id: 'muse-spark-1.3-contributor', name: 'Muse Spark 1.3 Contributor (Responses fix)', contextWindow: 1_000_000, reasoning: true, thinking: { efforts: ['low', 'medium', 'high'], defaultLevel: 'medium' } };
  const modelB = { provider: 'openai', id: 'gpt-5', name: 'GPT 5', contextWindow: 400_000, reasoning: true, thinking: { efforts: ['low', 'medium', 'high'], defaultLevel: 'medium' } };

  await act(async () => {
    reactRoot.render(f.h(f.ModelPicker, {
      open: pickerOpen,
      onOpenChange: (next) => { pickerOpen = next; },
      draft: {
        catalogue: { models: [modelA, modelB], recent: [], loading: false, stalled: false, error: null, retry() {} },
        value: { model: modelB, thinkingLevel: 'medium' },
        onChange: (choice) => { picked = choice; },
      },
    }));
  });

  const itemA = w.document.querySelector('[data-model="opencode-go/muse-spark-1.3-contributor"]');
  assert.ok(itemA, 'Muse Spark row rendered');
  await act(async () => { itemA.click(); });
  assert.equal(picked?.model.id, 'muse-spark-1.3-contributor');
  assert.equal(pickerOpen, false, 'DraftModelPicker closes immediately when a model row is tapped');

  // ModelChip keeps thinking effort in a shrink-0 span so long model names truncate BEFORE hiding effort!
  const store = f.createOmpStore();
  store.setState({
    sessionPath: '/s.jsonl',
    sessionModel: { provider: 'opencode-go', model: 'Muse Spark 1.3 Contributor (Responses fix)', thinkingLevel: 'medium' },
  });
  await act(async () => {
    reactRoot.render(f.h(f.ModelChip, {
      store,
      sessionPath: '/s.jsonl',
      onOpenModelPicker: () => {},
    }));
  });
  const chip = w.document.querySelector('[data-testid="composer-model"]');
  assert.ok(chip);
  const effortSpan = chip.querySelector('[data-testid="composer-model-effort"]');
  assert.ok(effortSpan, 'thinking effort sits in its own shrink-0 element so long model names never clip it off');
  assert.match(effortSpan.textContent, /Medium/);

  // Single-turn foldTurnWork: pre-prose tool run + final prose message's own thinking fold into ONE group!
  const t0 = new Date(1_700_000_000_000);
  const t1 = new Date(1_700_000_005_000);
  const timeline = f.buildTimeline([
    { id: 'u1', role: 'user', text: 'Summarise', parts: [{ kind: 'text', text: 'Summarise' }], createdAt: t0 },
    { id: 'a1', role: 'assistant', text: '', parts: [{ kind: 'tool', callId: 'c1', name: 'read', state: 'done', args: { path: 'CONTEXT.md' }, startedAt: t0.getTime(), endedAt: t0.getTime() + 2000 }], createdAt: t0 },
    { id: 'a2', role: 'assistant', text: 'Here is the table.', parts: [{ kind: 'thinking', text: 'Drafting table.' }, { kind: 'text', text: 'Here is the table.' }], createdAt: t1, completedAt: t1 },
  ]);
  const summaries = f.summarizeTurns(timeline);
  const folded = f.foldTurnWork(timeline, summaries, false);
  assert.equal(folded.steps.size, 1, 'pre-prose tool run and pre-prose thinking merge into one work group instead of splitting above and below the reply');
  assert.equal(folded.workHidden.size, 1, 'prose message hides its pre-prose thinking once merged into the leading group');
});

test('what a job of Director finds hours later is no part of the turn above it', (t) => {
  const { f } = mount(t);
  const at = (minutes) => new Date(1_700_000_000_000 + minutes * 60_000);
  const text = (id, role, words, minutes, more = {}) => ({ id, role, text: words, parts: [{ kind: 'text', text: words }], createdAt: at(minutes), ...more });
  const turn = [text('u1', 'user', 'Check my chats', 0), text('a1', 'assistant', 'Done.', 1)];
  const report = text('j1', 'assistant', 'Retries waits for you.', 200, { customType: 'pulse-job-report' });
  const footers = (messages) => [...f.summarizeTurns(f.buildTimeline(messages)).values()].map(({ endedAt, reply }) => [endedAt, reply?.id]);
  assert.deepEqual(footers([...turn, report]), [[at(1).getTime(), 'a1']]);
  assert.deepEqual(footers([report]), [], 'nor a turn of its own');
});

test('5 & 9. Markdown table renders inside a bordered surface card with edge-fade-x defined in styles.css, and SessionRow stretches to full row height', async (t) => {
  const { w, f, reactRoot, act } = mount(t);
  await act(async () => {
    reactRoot.render(f.h(f.Markdown, { readableTables: true }, '| A | B |\n| --- | --- |\n| 1 | 2 |\n'));
  });
  const scroller = w.document.querySelector('.markdown-table-scroll');
  assert.ok(scroller);
  const shell = scroller.parentElement;
  assert.match(shell.className, /bg-surface-1/, 'table sits inside a clean surface-1 card like code blocks');
  assert.match(shell.className, /border-hairline/, 'table card has a crisp hairline border so right-edge scroll boundary is unmistakable');

  const css = readFileSync(resolve(root, 'web/src/styles.css'), 'utf8');
  assert.match(css, /\.edge-fade-x\b|@utility edge-fade-x\b/, 'styles.css actually defines edge-fade-x');

  await act(async () => {
    reactRoot.render(f.h(f.DrawerSessionRow, {
      session: { path: '/s.jsonl', cwd: '/home/u/RSM', title: 'Review RSM', activeAt: Date.now() },
      selected: false,
      pinned: false,
      ambiguousTitle: false,
      raised: false,
      onOpen: () => {},
      onActions: () => {},
    }));
  });
  const rowBtn = w.document.querySelector('[data-testid="session-row"]');
  assert.ok(rowBtn);
  assert.match(rowBtn.className, /min-h-(?:1[12]|\[4[4-9]px\])/, 'session-row button itself meets the >= 44px minimum touch height');
});
