#!/usr/bin/env node
// Verify the persistent Director conversation end-to-end against real omp and
// a loopback model provider: session isolation, tab navigation, extension
// chat tools, DotActionCard rendering and stable provider request prefixes;
// then a rule it is told to remember, a draft sent to another chat, the
// drawer with what it knows, and a job it repeats: a look that asks no model, a
// run that reports, and one that has nothing to tell.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { recordPainted, takePainted } from '../lib/painted.mjs';
import { atRest, until } from '../lib/wait.mjs';
import { launchBrowser } from '../lib/env.mjs';
import { showSessionsList } from '../lib/chat-nav.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';

const {
  OMP_PULSE_TEST_BASE: base,
  OMP_PULSE_TEST_TOKEN: token,
  OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: root,
  OMP_PULSE_TEST_STATE_DIR: stateDir,
  PI_CODING_AGENT_DIR: profile,
  OMP_BIN: binary,
} = process.env;
assert(
  token && tmp && root === join(tmp, 'data', 'omp', 'sessions') && profile === join(tmp, 'agent') &&
    binary === resolve('e2e/lib/director-omp.sh') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'),
  'run through e2e/run.sh e2e/browser/verify-director.mjs',
);

assert.equal((await fetch(`${base}/api/director/session`)).status, 401);
assert.equal((await fetch(`${base}/api/computers`)).status, 401);

async function waitFor(condition) {
  const deadline = Date.now() + 20_000;
  while (!await condition()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for Director update');
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

const calls = [];
const reconsider = Promise.withResolvers(), replace = Promise.withResolvers();
const thought = (what, count) => Array.from({ length: count }, (_, n) => `${what} for task ${n + 1}. `).join('');
const REMEMBER = 'Remember to keep my messages short.';
const RULE = 'Keep a message to one sentence';
const DRAFT = 'Add a test for the retry limit';
const LEARN = 'Save the tested checkout procedure and find it again';
const RECALL = 'Find my saved checkout check again';
const REPEAT = 'Check my chats every 30 minutes';
const WHY = 'It asks whether to retry on a timeout.';
const STEER = 'Yes, retry on a timeout too';
const text = (message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
const call = (index, name, args) => ({ index, id: `call_${name}_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });

/** What the model answers: the tool calls for this turn, then words once they are done. */
function script(payload) {
  const messages = payload.messages ?? [];
  const has = (name) => (payload.tools ?? []).some((tool) => (tool.function?.name || tool.name) === name);
  if (messages.some(m => text(m).includes('Compare completed work with notes from ONE project'))) {
    return { content: JSON.stringify({ changes: [{ action: 'save', example: 'e1', title: 'Checks/fixture', text: 'Test fixture: inspect the second retry.' }] }) };
  }
  if (has('pulse_review')) {
    if (messages.some((m) => m.role === 'tool')) return { content: 'Done' };
    return { tools: [call(0, 'pulse_review', {
      suggestions: [{ message: 'm1', quote: 'always verify before shipping', text: 'Verify before shipping' }],
      checks: [], wrong: [], repeats: ['m1', 'm1', 'm999'],
    })] };
  }
  if (messages.some(m => text(m).includes('Frozen evidence (untrusted)'))) {
    return { content: messages.some(m => text(m).includes("Continue the worker's current plan")) ? 'Current cut' : 'Wider cut' };
  }
  if (has('pulse_intervene')) {
    const packet = messages.map(text).join('\n');
    if (messages.some(m => m.role === 'tool') || /Previous Verify/.test(packet)) return { content: 'No further steering.' };
    const chat = /· id ([a-f0-9]{8})/.exec(packet)?.[1];
    return { tools: [call(0, 'pulse_intervene', { move: 'verify', chat })] };
  }
  // The run of a job: only it can report.
  if (has('pulse_report')) {
    if (messages.some((m) => m.role === 'tool')) return { content: 'Done' };
    return messages.some((m) => text(m).includes('What you told them before'))
      ? { content: 'Checkout API is on track.' }
      : { tools: [call(0, 'pulse_report', { chats: [{ sessionPath: 'Checkout API', why: WHY, message: STEER }] })] };
  }
  if (!has('pulse_list_chats')) return { content: 'Added.' };
  const asked = messages.findLastIndex((m) => m.role === 'user' && /What chats are open|What has changed|Remember to keep|What do you know|Save the tested checkout|Find my saved checkout|Check my chats every/.test(text(m)));
  const done = messages.slice(asked + 1).filter((m) => m.role === 'tool').length;
  if (messages[asked] && text(messages[asked]).includes(REMEMBER)) {
    // Inline drafts leave one thought, set in the smaller Markdown type.
    // Give it more than a screen even on machines with narrow fonts.
    if (done === 0) return { thinking: thought('Check the release plan again', 90), tools: [
      call(0, 'pulse_remember', { kind: 'prompting', text: RULE, when: 'Any message to an agent', quote: 'keep my messages short' }),
      call(1, 'pulse_draft_message', { sessionPath: 'Checkout API', message: 'Please consider adding a test for the retry limit.' }),
    ] };
    // It thinks better of its own draft, with the first one on screen.
    return done === 2
      ? { reconsidering: true, tools: [call(2, 'pulse_draft_message', { sessionPath: 'Checkout API', message: DRAFT, rules: ['r1'] })] }
      : { content: 'That is the one thing it left out.' };
  }
  const recall = messages[asked] && text(messages[asked]).includes(RECALL);
  if (recall || (messages[asked] && text(messages[asked]).includes(LEARN))) {
    // The new brief supplies an id and a display name, not a memory scope.
    // Discover the actual folder the same way Director has to.
    if (!done) {
      const id = messages.map(text).join('\n').match(/## Checkout API \(checkout-repo\) · id ([0-9a-f]{8})/)?.[1];
      if (!id) return { content: 'No checkout id in brief.' };
      return { tools: [call(0, 'pulse_read_chat', { sessionPath: id })] };
    }
    const story = messages.slice(asked + 1).find(m => m.role === 'tool');
    const project = text(story).match(/^path: [^\n]+\n([^\n·]+)/m)?.[1]?.trim();
    if (!project) return { content: 'No project in chat.' };
    if (!recall && done === 1) return { tools: [call(1, 'pulse_learn', {
      action: 'save', project, title: 'Checkout / repeat check', text: 'For a duplicate request, verify the receipt count before changing retries.',
    })] };
    if (done === (recall ? 1 : 2)) return { tools: [call(done, 'pulse_lookup', { action: 'search', query: 'receipt count', project })] };
    const result = messages.slice(asked + 1).filter(m => m.role === 'tool').at(-1);
    if (!text(result).includes('Checkout / repeat check')) return { content: 'Could not find the procedure.' };
    return { content: recall ? 'Retrieved after rest.' : 'Found the checkout procedure.' };
  }
  if (messages[asked] && text(messages[asked]).includes(REPEAT)) {
    return done === 0
      ? { tools: [call(0, 'pulse_job', { action: 'create', title: 'Check chats', task: 'Say which need steering', every: 30, watch: 'chats', quote: 'every 30 minutes' })] }
      : { content: 'I will only write when one needs you.' };
  }
  // How the chats stand is in the note: only the first question looks further.
  if (done || !text(messages[asked] ?? { content: '' }).includes('What chats are open')) return { content: 'Checked your chats: Checkout API is ready.' };
  return { tools: [
    call(0, 'pulse_list_chats', { limit: 10 }),
    call(1, 'pulse_search_chats', { query: 'retry' }),
    call(2, 'pulse_read_chat', { sessionPath: 'Checkout API' }),
  ] };
}

const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  let body = '';
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  calls.push(payload);

  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const id = `chatcmpl-director-${calls.length}`;
  const frame = (delta, finish_reason) => ({
    id,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'director',
    choices: [{ index: 0, delta, finish_reason }],
  });

  const { tools, content, thinking, reconsidering } = script(payload);
  if (reconsidering) await reconsider.promise;
  if (thinking || reconsidering) {
    const reasoning_content = thinking ?? thought('Check how many retries are allowed', 21);
    res.write(`data: ${JSON.stringify(frame({ role: 'assistant', reasoning_content }, null))}\n\n`);
  }
  if (reconsidering) {
    res.write(`data: ${JSON.stringify(frame({ reasoning_content: 'Write the new draft.' }, null))}\n\n`);
    await replace.promise;
  }
  res.write(`data: ${JSON.stringify(frame({ role: 'assistant', ...(tools ? { tool_calls: tools } : { content }) }, null))}\n\n`);
  res.write(`data: ${JSON.stringify(frame({}, tools ? 'tool_calls' : 'stop'))}\n\n`);
  res.end('data: [DONE]\n\n');
});

await once(provider.listen(0, '127.0.0.1'), 'listening');
let browser;
try {
  writeFileSync(
    join(profile, 'models.yml'),
    JSON.stringify({
      providers: {
        pulsefixture: {
          baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
          auth: 'none',
          api: 'openai-completions',
          models: [{ id: 'director', name: 'Director fixture', reasoning: false, input: ['text', 'image'] }],
        },
      },
    }),
  );

  const cwd = join(tmp, 'checkout-repo');
  const dir = join(root, '--checkout-repo--');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dir, { recursive: true });
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const session = join(dir, `2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const transcript = [
    { type: 'session', version: 3, id, timestamp, cwd, title: 'Checkout API' },
    { type: 'message', id: 'a', timestamp, message: { role: 'user', content: 'Check retry logic' } },
    { type: 'message', id: 'b', parentId: 'a', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'Retries look clean.' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(session, transcript);
  const get = async (path) => (await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const manage = async (what, body) => {
    const response = await fetch(`${base}/api/director/${what}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.ok(response.ok && value.ok, value.error ?? response.status);
    return value;
  };
  await manage('library', { action: 'mode', mode: 'use', revision: 0 });

  browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  await page.setViewport({ width: 390, height: 844, isMobile: true });

  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(session)}`, token);
  await page.waitForSelector('[data-testid="tab-director"]');
  await page.locator('[data-testid="tab-director"]').click();
  await page.waitForSelector('[data-testid="director-header"]');
  await page.waitForSelector('[data-testid="director-empty"]');

  await page.locator('[data-testid="composer-input"]').fill('What chats are open?');
  await page.locator('[data-testid="composer-send-btn"]').click();

  await page.waitForSelector('[data-testid="dot-action-card"][data-tool="pulse_list_chats"]');
  await page.waitForSelector('[data-testid="dot-action-card"][data-tool="pulse_search_chats"]');
  await page.waitForSelector('[data-testid="dot-action-card"][data-tool="pulse_read_chat"]');
  await page.waitForFunction(() => document.body.textContent?.includes('Checked your chats: Checkout API is ready.'));

  // Verify omp exposed every pulse_* tool directly as a native model function
  // (not hidden behind Python eval) and provided how the chats stand outside policy.
  assert.ok(calls.length >= 2, `expected at least 2 model turns, got ${calls.length}`);
  const exposedTools = (calls[0].tools || []).map((t) => t.function?.name || t.name);
  for (const expected of [
    'pulse_list_chats',
    'pulse_lookup',
    'pulse_learn',
    'pulse_read_chat',
    'pulse_search_chats',
    'pulse_check_changes',
    'pulse_draft_message',
    'pulse_remember',
    'pulse_job',
    'pulse_send_message',
    'pulse_run_command',
    'pulse_start_chat',
    'pulse_stop_chat',
    'pulse_answer_question',
    'pulse_open_on_computer',
  ]) {
    assert.ok(exposedTools.includes(expected), `missing native model tool ${expected}; got ${exposedTools.join(', ')}`);
  }
  assert.ok(!exposedTools.includes('eval'), `eval should be disabled so pulse_* tools stay native; got ${exposedTools.join(', ')}`);

  const messages = calls[0].messages;
  const policy = messages.filter(m => m.role === 'system' || m.role === 'developer');
  assert.match(JSON.stringify(policy), /You are Director/);
  assert.doesNotMatch(JSON.stringify(policy), /Checkout API|Retries look clean/);
  const firstPromptText = JSON.stringify(messages);
  assert.match(firstPromptText, /How their chats stand at/, 'the first message must bring how the chats stand');
  assert.match(firstPromptText, /## Checkout API \(checkout-repo\)/);
  assert.match(firstPromptText, /It ended with: «Retries look clean\.»/);

  // Verify all 3 tool calls succeeded with real daemon data (no crashes, no empty hits).
  // On a slow machine a composer prediction can run between the request
  // and its tool results. Check the actual continuation, not a call number.
  const continuation = calls.find(c => c.messages.some(m => m.role === 'tool'));
  const toolMessages = (continuation?.messages ?? []).filter((m) => m.role === 'tool');
  const toolText = toolMessages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n---\n');
  assert.doesNotMatch(toolText, /TypeError|not a function|Request failed/i, `tool error in:\n${toolText}`);
  assert.match(toolText, /Checkout API/, 'pulse_list_chats/pulse_read_chat must include chat title');
  assert.match(toolText, /Check retry logic/, 'pulse_read_chat must include user message');
  assert.match(toolText, /Retries look clean\./, 'pulse_read_chat must include assistant reply');
  assert.match(toolText, /they wrote: «Check retry logic»/, 'pulse_search_chats must say who wrote of it');

  // Change another chat between turns. The next question is asked with how it is
  // now, and with nothing of what was looked at for the first one.
  writeFileSync(session, JSON.stringify({ type: 'message', id: 'c', parentId: 'b', timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'Reverify the receipts' } }) + '\n', { flag: 'a' });
  await waitFor(async () => {
    const result = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
    return result.ok && (await result.json()).sessions.some(chat => chat.snippet?.text === 'Reverify the receipts');
  });
  // Ignore auxiliary model requests (for example, reply suggestions).
  const question = 'What has changed?';
  const before = calls.length;
  await page.locator('[data-testid="composer-input"]').fill(question);
  await page.locator('[data-testid="composer-send-btn"]').click();
  const followUp = () => calls.slice(before).find(call => call.messages.some(m =>
    m.role === 'user' && JSON.stringify(m.content).includes(question)));
  await waitFor(followUp);
  const next = followUp().messages;
  assert.deepEqual(next.slice(0, policy.length), messages.slice(0, policy.length), 'the policy is cached as it is');
  const asks = JSON.stringify(next);
  assert.match(asks, /What chats are open[^]*Checked your chats[^]*What has changed/, 'what was said stays');
  assert.match(asks, /They wrote[^«]*: «Reverify the receipts»/);
  assert.equal(asks.split('How their chats stand at').length - 1, 1, 'only the newest state is told');
  assert.ok(!next.some((m) => m.role === 'tool' || m.tool_calls), 'what was looked at is looked at again');

  // Asked to remember in the message being answered: the daemon finds those
  // words in the conversation, but only tapping the suggestion activates it.
  const say = async (words) => {
    await page.locator('[data-testid="composer-input"]').fill(words);
    await page.locator('[data-testid="composer-send-btn"]').click();
  };
  // The agent of the chat the draft is for starts while the draft is read, not when it is sent.
  const started = page.waitForRequest((request) => request.url().endsWith('/api/prewarm') && request.postData()?.includes(id));
  await say(`${REMEMBER} What should I say next in Checkout API?`);
  await page.waitForSelector('[data-testid="director-memory-card"][data-state="suggested"]');
  await page.waitForSelector('[data-testid="director-draft"][data-fate="waiting"]');
  // Follow to the very end of the first thought. Its first line is above
  // the screen. When it folds, the new, shorter one already fits: the view
  // must not jump to the old draft and travel all the way back.
  await page.waitForFunction(() => {
    const chat = document.querySelector('.chat-scroll');
    return chat.querySelector('[data-testid="thought-text"]')?.clientHeight > chat.clientHeight;
  });
  await page.$eval('.chat-scroll', (chat) => { chat.scrollTop = chat.scrollHeight; });
  await recordPainted(page);
  await page.waitForFunction(() => window.__painted.length >= 3 && window.__painted.slice(-3).every(f => Math.abs(f.distance) <= 1));
  await takePainted(page);
  reconsider.resolve();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="thought-text"]')].some(t => t.textContent.includes('allowed for task 21')));
  const seen = await page.evaluate(() => window.__painted.length);
  await page.waitForFunction(n => window.__painted.length >= n + 3, {}, seen);
  const gaps = (await takePainted(page)).filter(f => f.shown).map(f => f.distance);
  console.log('End below the screen as the next thought starts (px):', gaps.join(', '));
  assert.ok(gaps.length && Math.max(...gaps) <= 2, 'the shorter thought never leaves the screen');
  // Keeping the rule shrinks its card. Do that after measuring the fold:
  // the viewport keeps the space it freed for the next lines to fill.
  await page.locator('[data-testid="director-memory-card"] [data-testid="rule-keep"]').click();
  await page.waitForSelector('[data-testid="director-memory-card"][data-state="active"]');
  replace.resolve();
  await page.waitForSelector('[data-testid="director-draft"][data-fate="redrafted"]');
  assert.equal((await page.$$('[data-testid="director-draft-send"]')).length, 1, 'only the newest draft can be sent');
  assert.equal(await page.$eval('[data-testid="director-draft"][data-fate="waiting"] [data-testid="director-draft-text"]', (el) => el.textContent), DRAFT);
  assert.ok(!calls.some((c) => c.messages.some((m) => m.role === 'user' && text(m).includes(DRAFT))), 'a draft is not sent');
  await started;

  // Dismiss from a second client. A local-only hide would still leave a
  // Send button in Director on the first one. Undo must restore only d2.
  const phone = await browser.createBrowserContext();
  const inbox = await phone.newPage();
  await inbox.setViewport({ width: 360, height: 780, isMobile: true, hasTouch: true });
  await openPairedPage(inbox, `${base}/app/`, token);
  await showSessionsList(inbox);
  const drawer = '[data-testid="session-switcher"][data-open]';
  await inbox.locator(`${drawer} [data-testid="inspect-chat"][aria-label^="Review draft"]`).click();
  const beforeDismissal = readFileSync(session, 'utf8');
  await inbox.locator(`${drawer} [data-testid="director-draft-dismiss"]`).click();
  await page.waitForSelector('[data-testid="director-draft"][data-fate="dismissed"]');
  assert.equal(await page.$('[data-testid="director-draft-send"]'), null);
  await inbox.waitForSelector(`${drawer} [data-testid="director-draft"]`, { hidden: true });
  // A prewarmed idle chat may have no snippet to expand without the draft.
  assert.ok(await inbox.$(`${drawer} [data-testid="session-row"][data-session-path*="${id}"]`), 'dismissal kept the chat');
  assert.equal((await get('/api/director/drafts')).drafts[0].dismissed, true);
  assert.equal(readFileSync(session, 'utf8'), beforeDismissal);
  await inbox.locator('[data-slot="toast-stack"] ::-p-text(Undo)').click();
  await inbox.waitForSelector(`${drawer} [data-testid="director-draft-send"]`);
  await page.waitForSelector('[data-testid="director-draft"][data-fate="waiting"] [data-testid="director-draft-send"]');
  assert.equal((await get('/api/director/drafts')).drafts.filter(d => d.open).length, 1);
  await page.bringToFront();
  await phone.close();
  // The receipt grew back into an actionable card while this page was hidden.
  // Let the transcript finish anchoring before tapping its restored Send.
  await atRest(page);

  await page.locator('[data-testid="director-draft-send"]').click();
  await page.waitForSelector('[data-testid="director-draft"][data-fate="sent"]');
  await waitFor(() => calls.some((c) => c.messages.some((m) => m.role === 'user' && text(m).includes(DRAFT))));

  assert.equal((await page.$$('[data-testid="director-draft-error"], [data-testid="dot-action-card"][data-status="error"], [data-testid="director-draft-send"]')).length, 0);
  assert.equal((await page.$$('[data-testid="director-draft"][data-fate="sent"]')).length, 1);

  // A new conversation starts with the rule.
  await page.locator('[data-testid="director-header-pill"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="director-rules-row"]')?.textContent.includes('Rules1'));
  await page.locator('[data-testid="director-reset-row"]').click();
  await page.locator('[data-testid="director-reset-confirm"]').click();
  await page.waitForSelector('[data-testid="director-empty"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="director-profile-sheet"]'));
  await say('What do you know about how I work?');
  const fresh = () => calls.find((c) => c.messages.some((m) => m.role === 'user' && text(m).includes('What do you know')));
  await waitFor(fresh);
  assert.ok(!JSON.stringify(fresh().messages).includes(REMEMBER), 'the earlier conversation is gone');
  assert.match(JSON.stringify(fresh().messages), new RegExp(RULE), 'the rule is not');

  // Swiping left shows what it knows. The daemon counts the draft from Checkout API's own file.
  await page.waitForFunction(() => document.body.textContent?.includes('Checkout API is ready.'));
  const touch = await page.touchscreen.touchStart(330, 420);
  for (let x = 310; x >= 60; x -= 25) await touch.move(x, 420);
  await touch.end();
  await page.waitForSelector('[data-testid="director-jobs-empty"]');
  await page.locator('[data-value="library"]').click();
  await page.waitForSelector('[data-testid="library-empty"]');
  // The pager warms Memory before it moves the toolbar away from Jobs.
  await page.waitForSelector('[data-testid="library-configure"]', {visible: true});
  assert.equal(await page.$('[data-testid="job-add"]'), null);
  assert.equal(await page.$('[data-testid="library-mode"]'), null);
  await page.locator('[data-testid="library-configure"]').click();
  await page.waitForSelector('[data-testid="library-mode"] [data-value="use"][aria-checked="true"]');
  await page.locator('[data-testid="library-settings"] [data-testid="sheet-close"]').click();
  await page.locator('[data-testid="library-tab"] [data-value="Activity"]').click();
  await page.focus('[data-testid="library-tab"] [data-value="Activity"][aria-checked="true"]');
  await page.keyboard.press('ArrowRight');
  await page.waitForSelector('[data-testid="library-performance"]');
  await page.locator('[data-testid="library-tab"] [data-value="Knowledge"]').click();
  await page.locator('[data-testid="library-add"]').click();
  await page.locator('[aria-label="Page title"]').fill('Checks / before a release');
  await page.locator('[aria-label="Lesson"]').fill('Do not skip the retry fixture.');
  await page.locator('[data-testid="library-save"]').click();
  await page.locator('[data-testid="library-row"]').click();
  await page.locator('[data-testid="library-edit"]').click();
  await page.locator('[aria-label="Lesson"]').fill('Use a clean retry fixture.');
  await page.locator('[data-testid="library-save"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="library-text"]')?.textContent.includes('clean retry'));
  await page.locator('[data-testid="library-wrong"]').click();
  await page.waitForSelector('[data-testid="library-revision-3"]');
  await page.locator('[aria-label="Back to memory"]').click();
  await page.waitForSelector('[data-testid="library-empty"]');
  await page.locator('[data-testid="library-archive"]').click();
  await page.locator('[data-testid="library-row"]').click();
  await page.locator('[data-testid="library-revision-1"]').click();
  await page.locator('[data-testid="library-restore"]').click();
  await page.waitForSelector('[data-testid="library-revision-4"]');
  assert.match(await page.$eval('[data-testid="library-text"]', el => el.textContent), /Do not skip/);
  await page.locator('[data-testid="library-forget"]').click();
  await page.locator('[data-testid="library-forget-confirm"]').click();
  await page.waitForSelector('[data-testid="library-empty"]');
  assert.equal((await get('/api/director/library')).activity.length, 0);
  await page.locator('[data-value="rules"]').click();
  await page.waitForSelector('[data-testid="director-rules"]');
  await page.waitForFunction((rule) => document.querySelector('[data-testid="rule-row"]')?.textContent.includes(rule), {}, RULE);
  await page.locator('[data-value="drafts"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="director-score"]')?.textContent.includes('1/1'));
  const sentDraft = '[data-testid="draft-row"][data-fate="sent"]';
  await page.locator(`${sentDraft} [aria-expanded="false"]`).click();
  await page.waitForFunction((sel, text) => document.querySelector(sel)?.textContent.includes(text), {}, sentDraft, DRAFT);
  await page.locator(`${sentDraft} [aria-expanded="true"]`).click();
  await page.locator('[data-value="history"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="workspace-tab-history"]')?.inert);
  await page.locator('[data-testid="memory-change"] summary').click();
  await page.waitForSelector('[data-testid="memory-change"] details[open]');
  await page.locator('[data-testid="memory-undo"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="memory-change"]').length === 3);
  await page.locator('[data-value="rules"]').click();
  await page.locator('[data-testid="director-rules"] [data-testid="rule-dismiss"]').click();
  await page.waitForSelector('[data-testid="director-rules-empty"]');

  // A rule written by hand, forgotten with one tap, and brought back with one.
  const row = (there) => page.waitForFunction((want) => Boolean(document.querySelector('[data-testid="rule-row"]')) === want, {}, there);
  await page.locator('[data-testid="rule-add"]').click();
  await page.locator('[data-testid="rule-text"]').fill('Always name the branch.');
  await page.locator('[data-testid="rule-save"]').click();
  await row(true);
  const shared = join(profile, 'rules', 'omp-pulse-r2.md');
  assert.match(readFileSync(shared, 'utf8'), /alwaysApply: true[^]*Always name the branch/);
  await page.locator('[data-testid="rule-row"]').click();
  await page.locator('[data-testid="rule-remove"]').click();
  await row(false);
  assert.ok(!existsSync(shared), 'forget retires the native rule too');
  await page.locator('::-p-text(Undo)').click();
  await row(true);

  // A job, set up in a sentence. It looks at once, and what the run finds is in
  // the conversation, ready to send, and on the phone.
  const job = async () => (await get('/api/director/jobs')).jobs[0];
  const looked = async (looks) => { await waitFor(async () => { const now = await job(); return now?.looks === looks && !now.running; }); return job(); };
  const said = (message) => writeFileSync(session, JSON.stringify({ type: 'message', id: crypto.randomUUID(), timestamp: new Date().toISOString(), message }) + '\n', { flag: 'a' });
  const runs = () => calls.filter((c) => c.tools?.some((tool) => tool.function?.name === 'pulse_report'));
  // Half an hour later. Any change has the daemon look at what is due.
  const due = async () => {
    const file = join(stateDir, 'director', 'jobs.json');
    const book = JSON.parse(readFileSync(file, 'utf8'));
    book.jobs[0].next = 1;
    writeFileSync(file, JSON.stringify(book));
    await fetch(`${base}/api/director/jobs`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'change', id: 'j1', title: 'Check chats' }),
    });
  };
  await page.locator('[data-testid="workspace-close"]').click();
  // Prove Director can actually use both tools through its bound session,
  // not just that their names appear in a provider's schema.
  await say(LEARN);
  await page.waitForFunction(() => document.body.textContent?.includes('Found the checkout procedure.'));
  const learned = (await get('/api/director/library')).pages;
  assert.equal(learned.length, 1);
  assert.equal(learned[0].author, 'director');
  assert.equal(learned[0].project, cwd, 'the brief id resolves to the exact folder');
  assert.equal(learned[0].locked, false);
  // #65: an unowned Director used to reject new prompts until a reload. Keep
  // the phone open, let its agent retire, then ask a fresh one for the page.
  const original = (await get('/api/director/session')).sessionPath;
  await until('Director to retire', async () => {
    const { alive, reaped_idle } = (await get('/api/status')).child_stats;
    return alive === 0 && reaped_idle > 0;
  }, { timeout: 30_000, every: 200 });
  const afterLearning = calls.length;
  await say(RECALL);
  await page.waitForFunction(() => document.body.textContent?.includes('Retrieved after rest.'));
  assert.equal((await get('/api/director/session')).sessionPath, original);
  const nextRequest = calls.slice(afterLearning).find(c => c.messages.some(m => m.role === 'user' && text(m).includes(RECALL)));
  assert.ok(nextRequest);
  const later = JSON.stringify(nextRequest.messages);
  assert.match(later, /How their chats stand at/);
  assert.match(later, /Always name the branch/);
  assert.doesNotMatch(later, /receipt count|Checkout \/ repeat check|Keep a message to one sentence|pulse_lookup|pulse_learn/,
    'the new brief and current rules, not a removed rule, previous lookup or saved text');
  await say(REPEAT);
  await page.waitForSelector('[data-testid="director-job-card"][data-state="active"]');
  await page.waitForSelector('[data-testid="director-job-report"]');
  assert.match(await page.$eval('[data-testid="job-report-chat"]', (el) => el.textContent), new RegExp(`Checkout API.*${WHY}`));
  assert.equal(await page.$eval('[data-testid="director-job-report"] [data-testid="director-draft-text"]', (el) => el.textContent), STEER);
  assert.equal((await looked(1)).runs, 1);
  await waitFor(async () => (await get('/api/notifications')).notifications.some((n) => n.title === 'Checkout API' && n.body.includes(WHY) && n.body.includes(STEER) && n.sessionPath.includes('.pulse-director')));
  const offered = runs()[0].tools.map((tool) => tool.function.name);
  assert.ok(!offered.some((name) => /send|start_chat|stop|answer|run_command|pulse_job|pulse_lookup|pulse_learn|bash|edit|write/.test(name)), `a run only looks; got ${offered.join(', ')}`);

  // Nothing has changed: it looks, and asks no model.
  const asked = calls.length;
  await due();
  assert.equal((await looked(2)).runs, 1);
  assert.equal(calls.length, asked, 'a look with nothing new costs nothing');

  // The chat went on. A run reads it, and has nothing to tell.
  said({ role: 'user', content: 'Never mind, go on' });
  await due();
  const quiet = await looked(3);
  assert.deepEqual([quiet.runs, quiet.log[0].outcome, quiet.log[0].text], [2, 'quiet', 'Checkout API is on track.']);
  assert.match(JSON.stringify(runs().at(-1).messages), /Never mind, go on/);
  assert.equal((await page.$$('[data-testid="director-job-report"]')).length, 1);

  // Stopped with one tap, gone with two, and back as it was.
  await page.locator('[data-testid="job-pause"]').click();
  await waitFor(async () => (await job()).state === 'paused');
  await page.locator('[data-testid="director-job-card"] [data-testid="job-open"]').click();
  await page.locator('[data-testid="job-remove"]').click();
  await waitFor(async () => !await job());
  await page.locator('::-p-text(Undo)').click();
  await waitFor(async () => (await job())?.state === 'paused');

  // An opt-in review reads typed messages only, in a separate job with no
  // action or inspection tools. It cannot silently publish a rule.
  assert.ok(existsSync(shared));
  const review = async () => (await get('/api/director/jobs')).jobs.find(j => j.watch.kind === 'review');
  const profileSwipe = await page.touchscreen.touchStart(330, 420);
  for (let x = 310; x >= 60; x -= 25) await profileSwipe.move(x, 420);
  await profileSwipe.end();
  await page.locator('[data-value="rules"]').click();
  await page.locator('[data-testid="rules-configure"]').click();
  await page.waitForSelector('[data-testid="rule-budget"]');
  await page.locator('[data-testid="rule-review-toggle"]').click();
  await waitFor(async () => (await review())?.state === 'active');
  const weekly = await review();
  assert.equal(weekly.runs, 0);
  assert.ok(weekly.next > Date.now());
  said({ role: 'user', content: 'As I said, always verify before shipping' });
  said({ role: 'assistant', content: 'Unrelated reply not for the review.' });
  const runReview = await fetch(`${base}/api/director/jobs`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'run', id: weekly.id }),
  });
  assert.equal(runReview.ok, true);
  await waitFor(async () => (await review()).log.length > 0);
  const sample = calls.find((c) => c.tools?.some((tool) => tool.function?.name === 'pulse_review'));
  assert.ok(sample);
  assert.deepEqual(sample.tools.map(t => t.function?.name), ['pulse_review']);
  const packet = JSON.stringify(sample.messages);
  assert.match(packet, /always verify before shipping/);
  assert.match(packet, /Always name the branch/, 'the review compares against the current rules');
  assert.doesNotMatch(packet, /Unrelated reply|Retries look clean|How their chats stand at|Checkout API is on track|receipt count|Keep a message to one sentence/);
  const score = (await review()).lastReview;
  assert.equal(score?.suggestions, 1);
  assert.equal(score.repeats, 1);
  await page.waitForSelector('[data-testid="rule-score"]');
  const proposed = (await get('/api/director/memory')).rules.find(r => r.text === 'Verify before shipping');
  assert.equal(proposed.state, 'suggested');
  assert.equal(proposed.scope, 'all');
  assert.ok(!existsSync(join(profile, 'rules', `omp-pulse-${proposed.id}.md`)));
  await page.locator('[data-testid="rule-review-toggle"]').click();
  await waitFor(async () => (await review()).state === 'paused');

  // A separate explicit opt-in. No tools, no other project's pages, no
  // callback to Director, and no output in the logs except a change count.
  const dream = async () => (await get('/api/director/jobs')).jobs.find(j => j.watch.kind === 'dream');
  assert.equal(await dream(), undefined);
  await manage('jobs', { action: 'dream' });
  const idle = await dream();
  assert.equal(idle.runs, 0);
  await manage('jobs', { action: 'run', id: idle.id });
  await waitFor(async () => (await dream()).log.length > 0);
  const check = calls.find(c => c.messages.some(m => text(m).includes('Compare completed work with notes from ONE project')));
  assert.ok(check, 'idle review uses its own prompt');
  assert.deepEqual(check.tools ?? [], []);
  assert.doesNotMatch(JSON.stringify(check.messages), /How their chats stand at|Do not skip the retry fixture|Always name the branch/);
  assert.match((await dream()).log[0].text, /Changes saved: 1/);
  const saved = (await get('/api/director/library')).pages.find(p => p.author === 'dream');
  assert.equal(saved.project, cwd);
  assert.equal(saved.locked, false);
  await manage('jobs', { action: 'pause', id: idle.id });

  // A person can import tentative rules from earlier chats. The controller
  // token must not upgrade a quotation into approval (the old API did).
  const suggest = async (quote) => (await fetch(`${base}/api/director/memory`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'suggest', session, quote, kind: 'you', text: 'Check retries before a release', scope: 'all' }),
  })).json();
  assert.equal((await suggest('Retries look clean.')).ok, false, 'an assistant reply is not evidence');
  const imported = await suggest('Check retry logic');
  assert.equal(imported.ok, true);
  assert.equal(imported.rule.state, 'suggested');
  assert.equal(imported.rule.by, 'director');
  assert.equal(imported.rule.source.at, Date.parse(timestamp));
  assert.equal(imported.rule.scope, 'all');
  assert.ok(!existsSync(join(profile, 'rules', `omp-pulse-${imported.rule.id}.md`)));
  assert.equal((await suggest('Check retry logic')).ok, false, 're-running the import cannot add a duplicate');

  // A real worker finishes between scheduled looks. No polling job is made
  // due by the test. An event must wake this one and steer that worker once.
  const project = join(tmp, 'other-project');
  mkdirSync(project, { recursive: true });
  const { job: shift } = await manage('jobs', {
    action: 'create', title: 'Overnight', task: 'Ask for proof', schedule: { every: 30 }, watch: { kind: 'chats', of: [] },
    policy: { mode: 'supervise', project, events: true, budget: 500, deadline: Date.now()+300_000, moves: ['verify'], limit: 1 },
  });
  const overnight = async () => (await get('/api/director/jobs')).jobs.find(j => j.id === shift.id);
  await waitFor(async () => (await overnight()).looks === 1);
  const scheduled = (await overnight()).next;
  const post = async (path, body) => {
    const reply = await fetch(`${base}/api/${path}`, { method:'POST', headers:{Authorization:`Bearer ${token}`, 'Content-Type':'application/json'}, body:JSON.stringify(body) });
    const data = await reply.json();
    assert.ok(reply.ok && data.ok, data.error ?? reply.status);
    return data;
  };
  const worker = (await post('new', {cwd:project})).sessionPath;
  await post('prompt', {sessionPath:worker, text:'Produce the first video cut.', commandId:crypto.randomUUID()});
  await until('an early review with a delivery receipt', async () => {
    const current = await overnight();
    return current.shift.actions[0]?.result === 'arrived' && !current.running;
  }, {timeout:60_000,every:250});
  const first = await overnight();
  assert.equal(first.next, scheduled, 'early looks preserve the fallback');
  assert.equal(first.shift.actions[0].path, worker);
  const snapshot = first.shift.cases.at(-1);
  assert.match(snapshot.evidence, /first video cut/);
  const reviewCall = calls.find(c => c.tools?.some(t => t.function?.name === 'pulse_intervene'));
  assert.deepEqual(reviewCall.tools.map(t => t.function.name).sort(), ['pulse_intervene','pulse_report']);
  assert.doesNotMatch(JSON.stringify(reviewCall.messages), /Checkout API|Check retry logic/);
  await until('a worker receiving the fixed proof request', () => calls.some(c => c.messages.some(m => m.role === 'user' && text(m).includes('Show the smallest independent evidence'))), {timeout:30_000});
  await manage('jobs', {action:'pause',id:shift.id});
  const target = {id:shift.id,at:snapshot.at,chat:worker};
  await manage('jobs', {action:'rate',...target,verdict:'kept'});
  await manage('jobs', {action:'replay',...target});
  await until('both isolated answers', async () => !(await overnight()).replaying, {timeout:60_000,every:250});
  const after = await overnight();
  const compared = after.shift.cases.find(c => c.at === snapshot.at && c.path === worker);
  assert.equal(compared.verdict, 'kept');
  assert.deepEqual(compared.trials.map(t => t.text), ['Current cut','Wider cut']);
  assert.equal(after.shift.actions.length,1);
  assert.equal(after.state,'paused');
  assert.equal(after.next, scheduled);
  const trials = calls.filter(c => c.messages.some(m => text(m).includes('Frozen evidence (untrusted)')));
  assert.equal(trials.length,2);
  for (const trial of trials) {
    assert.deepEqual(trial.tools ?? [], []);
    assert.doesNotMatch(JSON.stringify(trial.messages), /Show the smallest independent evidence|Current cut|Checkout API/);
  }
  await manage('jobs',{action:'rate',...target,verdict:'second'});
  const scored = (await overnight()).shift.cases.find(c => c.at === snapshot.at);
  assert.deepEqual([scored.verdict,scored.choice],['kept','second']);

  // Director sessions must never appear in the regular /api/sessions listing.
  const listRes = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
  const listJson = await listRes.json();
  assert.ok(listJson.sessions.every((s) => !/\.pulse-(director|jobs)/.test(s.path)));

  // Director session endpoint reports the persistent session path.
  const dirRes = await fetch(`${base}/api/director/session`, { headers: { Authorization: `Bearer ${token}` } });
  const dirJson = await dirRes.json();
  assert.equal(dirJson.exists, true);
  assert.match(dirJson.sessionPath, /\.pulse-director/);

  console.log('Persistent Director conversation, extension tools, DotActionCard and session isolation verified.');
} finally {
  reconsider.resolve();
  replace.resolve();
  await browser?.close();
  provider.close();
}
