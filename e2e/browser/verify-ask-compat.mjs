#!/usr/bin/env node
// A real omp executes its own ask tool. Only the model is scripted: it uses
// the schema omp offers, and receives the tool result *after* a phone answers.
// This catches changes to the wire that canned Pulse events cannot detect.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { chromium, loadPuppeteer } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agentDir } = process.env;
assert(base && token && sessions && tmp && agentDir === join(tmp, 'agent'), 'run through e2e/run.sh e2e/browser/verify-ask-compat.mjs');
const question = 'What should the build be called?';
const answer = 'Orchid-42';
let toolResult;
let protocolError;
const provider = createServer(async (req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body);
    const last = messages.at(-1);
    let delta, reason;
    if (last.role === 'tool') {
      toolResult = last.content;
      delta = { role: 'assistant', content: 'Answer received by omp.' };
      reason = 'stop';
    } else if (!tools?.some(t => t.function?.name === 'ask') && !messages.some(m => typeof m.content === 'string' && m.content.includes('Ask for the build name.'))) {
      // omp can run separate title/summary requests against the same provider.
      delta = { role: 'assistant', content: 'Build name' };
      reason = 'stop';
    } else {
      const ask = tools?.find(t => t.function?.name === 'ask')?.function;
      assert(ask, 'rpc-ui session did not offer the ask tool');
      const args = ask.parameters.properties.html
        ? { html: `<form><label>${question}<textarea name="build"></textarea></label></form>` }
        : { questions: [{ id: 'build', question, options: [{ label: 'Default build' }] }] };
      delta = { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'call_build', function: { name: 'ask', arguments: JSON.stringify(args) } }] };
      reason = 'tool_calls';
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta, finish_reason) => ({ id: 'chatcmpl-pulse', object: 'chat.completion.chunk', created: 1, model: 'ask-test', choices: [{ index: 0, delta, finish_reason }] });
    for (const data of [frame(delta, null), frame({}, reason)]) res.write(`data: ${JSON.stringify(data)}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    protocolError = error;
    res.writeHead(400).end(String(error));
  }
});
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
const puppeteer = await loadPuppeteer();
let browser;
let stage = 'configuring the loopback model';
try {
  writeFileSync(join(agentDir, 'models.yml'), JSON.stringify({ providers: { pulsefixture: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, auth: 'none', api: 'openai-completions', models: [{ id: 'ask-test', name: 'Ask fixture', reasoning: false }],
  } } }));
  const project = join(tmp, 'project');
  const dir = join(sessions, '--ask-fixture--');
  mkdirSync(project); mkdirSync(dir);
  const id = crypto.randomUUID(), timestamp = new Date().toISOString();
  const sessionPath = join(dir, `2026-10-15T01-00-00-000Z_${id}.jsonl`);
  writeFileSync(sessionPath, [{ type: 'session', version: 3, id, timestamp, cwd: project, title: 'Ask fixture' },
    { type: 'message', id: 'u1', parentId: null, timestamp, message: { role: 'user', content: 'Check the build name.', timestamp: Date.now() } }].map(row => JSON.stringify(row)).join('\n') + '\n');
  const post = async (route, payload) => {
    const res = await fetch(base + route, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionPath, ...payload }) });
    const result = await res.json();
    assert(res.ok && result.ok, `${payload.command ?? route}: ${result.error ?? res.status}`);
    return result.data;
  };
  const rpc = (command, params = {}) => post('/api/rpc', { command, params });
  // Never prompt if the child did not explicitly select our loopback model.
  await rpc('set_model', { provider: 'pulsefixture', modelId: 'ask-test' });
  assert.equal((await rpc('get_state')).model.provider, 'pulsefixture');
  assert(Array.isArray((await rpc('get_model_mention_choices')).choices));
  assert((await rpc('get_prompt_config')).magicKeywords.some(k => k.word === 'ultrathink'));
  assert.equal((await rpc('plan_mode', { enabled: true })).enabled, true);
  assert.equal((await rpc('plan_mode', { enabled: false })).enabled, false);
  assert.equal((await rpc('get_state')).model.provider, 'pulsefixture', 'plan mode must restore the fixture model');
  stage = 'opening the session on the phone viewport';
  browser = await puppeteer.launch({
    headless: true, executablePath: chromium(), args: ['--no-sandbox', '--disable-dev-shm-usage'],
    env: { ...process.env, XDG_CONFIG_HOME: join(tmp, 'chromium-config'), XDG_CACHE_HOME: join(tmp, 'chromium-cache') },
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token);
  await page.waitForSelector('[data-testid="composer-input"]', { visible: true });
  stage = 'waiting for the real ask';
  await post('/api/prompt', { commandId: crypto.randomUUID(), text: 'Ask for the build name.' });
  const dialog = '[data-testid="extension-dialog"]';
  const waitForQuestion = () => page.waitForFunction((selector, text) => document.querySelector(selector)?.innerText.includes(text), {}, dialog, question);
  await waitForQuestion();
  stage = 'replaying the pending ask after reload';
  // Pulse protects a live turn with the browser's leave-page confirmation.
  page.once('dialog', d => void d.accept());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForQuestion();
  stage = 'submitting the answer and resuming the turn';
  await page.type(`${dialog} :is(textarea,input[type=text],input:not([type]))`, answer);
  // 18.18.3–19.0.x walks this form as an editor/input; older question
  // lists and newer complete forms have a Submit action.
  await page.click(`${dialog} :is([data-testid="extension-dialog-submit"],[data-testid="extension-dialog-send"])`);
  await page.waitForFunction(() => document.body.innerText.includes('Answer received by omp.'));
  assert.match(JSON.stringify(toolResult), /Orchid-42/);
  await page.waitForSelector(dialog, { hidden: true });
  console.log('The real ask appeared, survived reload, returned the typed answer to omp and closed.');
} catch (error) {
  throw new Error(`Failed while ${stage}`, { cause: protocolError ?? error });
} finally {
  await browser?.close();
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
}
