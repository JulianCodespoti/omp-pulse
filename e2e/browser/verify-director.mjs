#!/usr/bin/env node
// Verify the persistent Director conversation end-to-end against real omp and
// a loopback model provider: session isolation, tab navigation, extension
// fleet tools (pulse_list_chats + pulse_send_message), DotActionCard jump,
// and reset.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { chromium, loadPuppeteer } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';

const {
  OMP_PULSE_TEST_BASE: base,
  OMP_PULSE_TEST_TOKEN: token,
  OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: root,
  PI_CODING_AGENT_DIR: profile,
  OMP_BIN: binary,
} = process.env;
assert(
  token && tmp && root === join(tmp, 'data', 'omp', 'sessions') && profile === join(tmp, 'agent') &&
    binary === resolve('e2e/lib/director-omp.sh') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'),
  'run through e2e/run.sh e2e/browser/verify-director.mjs',
);

assert.equal((await fetch(`${base}/api/director/session`)).status, 401);
assert.equal((await fetch(`${base}/api/director/fleet`)).status, 401);

const calls = [];
const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  let body = '';
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  calls.push(payload);

  const hasToolResult = (payload.messages || []).some((m) => m.role === 'tool');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const frame = (delta, finish_reason) => ({
    id: 'chatcmpl-director',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'director',
    choices: [{ index: 0, delta, finish_reason }],
  });

  if (!hasToolResult) {
    const toolCalls = [
      {
        index: 0,
        id: 'call_list_1',
        type: 'function',
        function: { name: 'pulse_list_chats', arguments: JSON.stringify({ limit: 10 }) },
      },
      {
        index: 1,
        id: 'call_search_1',
        type: 'function',
        function: { name: 'pulse_search_chats', arguments: JSON.stringify({ query: 'retry' }) },
      },
      {
        index: 2,
        id: 'call_read_1',
        type: 'function',
        function: { name: 'pulse_read_chat', arguments: JSON.stringify({ sessionPath: 'Checkout API', limit: 6 }) },
      },
    ];
    res.write(`data: ${JSON.stringify(frame({ role: 'assistant', tool_calls: toolCalls }, null))}\n\n`);
    res.write(`data: ${JSON.stringify(frame({}, 'tool_calls'))}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: 'Checked your fleet: Checkout API is ready.' }, null))}\n\n`);
    res.write(`data: ${JSON.stringify(frame({}, 'stop'))}\n\n`);
  }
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

  browser = await (await loadPuppeteer()).launch({
    executablePath: chromium(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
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
  await page.waitForFunction(() => document.body.textContent?.includes('Checked your fleet: Checkout API is ready.'));

  // Verify omp exposed every pulse_* tool directly as a native model function
  // (not hidden behind Python eval) and injected live fleet context upfront.
  assert.ok(calls.length >= 2, `expected at least 2 model turns, got ${calls.length}`);
  const exposedTools = (calls[0].tools || []).map((t) => t.function?.name || t.name);
  for (const expected of [
    'pulse_list_chats',
    'pulse_read_chat',
    'pulse_search_chats',
    'pulse_check_changes',
    'pulse_read_file',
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

  const firstPromptText = JSON.stringify(calls[0].messages || []);
  assert.match(firstPromptText, /Live fleet snapshot/, 'before_agent_start must inject live fleet snapshot');
  assert.match(firstPromptText, /Checkout API/, 'live fleet snapshot must include fixture chat title');
  assert.match(firstPromptText, /Retries look clean\./, 'live fleet snapshot must include chat snippet text');

  // Verify all 3 tool calls succeeded with real daemon data (no crashes, no empty hits).
  const toolMessages = (calls[1].messages || []).filter((m) => m.role === 'tool');
  const toolText = toolMessages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n---\n');
  assert.doesNotMatch(toolText, /TypeError|not a function|Request failed/i, `tool error in:\n${toolText}`);
  assert.match(toolText, /Checkout API/, 'pulse_list_chats/pulse_read_chat must include chat title');
  assert.match(toolText, /Check retry logic/, 'pulse_read_chat must include user message');
  assert.match(toolText, /Retries look clean\./, 'pulse_read_chat must include assistant reply');
  assert.match(toolText, /Search matches for "retry"/, 'pulse_search_chats must return real hits');

  // Director fleet endpoint must extract snippet text cleanly from { role, text } objects.
  const fleetRes = await fetch(`${base}/api/director/fleet`, { headers: { Authorization: `Bearer ${token}` } });
  const fleetJson = await fleetRes.json();
  assert.equal(fleetJson.ok, true);
  assert.equal(fleetJson.chats.length, 1);
  assert.equal(fleetJson.chats[0].snippet, 'Retries look clean.');

  // Director sessions must never appear in the regular /api/sessions listing.
  const listRes = await fetch(`${base}/api/sessions`, { headers: { Authorization: `Bearer ${token}` } });
  const listJson = await listRes.json();
  assert.ok(listJson.sessions.every((s) => !String(s.path).includes('.pulse-director')));

  // Director session endpoint reports the persistent session path.
  const dirRes = await fetch(`${base}/api/director/session`, { headers: { Authorization: `Bearer ${token}` } });
  const dirJson = await dirRes.json();
  assert.equal(dirJson.exists, true);
  assert.match(dirJson.sessionPath, /\.pulse-director/);

  console.log('Persistent Director conversation, extension tools, DotActionCard and session isolation verified.');
} finally {
  await browser?.close();
  provider.close();
}
