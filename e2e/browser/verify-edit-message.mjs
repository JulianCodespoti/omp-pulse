#!/usr/bin/env node
// Edit a repeated question at the first, middle and newest turn. Branching and
// session reads go to the test daemon. Intercept prompt delivery before omp:
// the file at the exact destination of the POST proves what the model would see.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser, startWebApp } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { atRest } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !sessions || base.includes('7682')) throw new Error('Run through e2e/with-test-daemon.sh');
const directory = join(sessions, '-tmp-edit-message');
mkdirSync(directory, { recursive: true });
const id = '019ff400-0000-7000-0000-000000130810';
const source = join(directory, `2026-08-21T12-00-00-000Z_${id}.jsonl`);
const entries = [{ type: 'session', version: 3, id, cwd: directory, title: 'Edit fixture' }];
let parentId = null;
for (let i = 0; i < 6; i++) {
  const role = i % 2 ? 'assistant' : 'user';
  const text = role === 'user' ? 'Repeated question' : `Response ${i}`;
  entries.push({ type: 'message', id: `entry-${i}`, parentId, timestamp: new Date(Date.now() - 6000 + 1000 * i).toISOString(),
    message: { id: `message-${i}`, role, content: [{ type: 'text', text }] } });
  parentId = `entry-${i}`;
}
// A timeline selection can be absent from the active transcript. Its row
// shows only 160 characters, so neither the caption nor photos can come from it.
const caption = 'Older branch: ' + 'a long photo description '.repeat(12) + 'end of original';
const sibling = { type:'message', id:'sibling', parentId:'entry-1', timestamp:entries[3].timestamp,
  message: { id:'m-sibling', role:'user', content:[{type:'text',text:caption},{type:'image',data:'aW1hZ2U=',mimeType:'image/png'}] } };
const physical = [...entries.slice(0, 3), sibling, ...entries.slice(3)];
const original = physical.map(entry => JSON.stringify(entry)).join('\n') + '\n';
writeFileSync(source, original);
const app = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  // Going offline fails new requests but leaves the current sockets up.
  await page.evaluateOnNewDocument(() => {
    window.links = [];
    window.WebSocket = new Proxy(window.WebSocket, { construct(target, args) {
      const socket = new target(...args);
      if (new URL(socket.url).pathname.startsWith('/ws')) window.links.push(socket);
      return socket;
    } });
  });
  const prompts = [], branches = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'POST') return req.continue();
    if (path === '/api/rpc') {
      const rpc = JSON.parse(req.postData());
      if (rpc.command === 'branch') branches.push([rpc.sessionPath, rpc.params.entryId]);
      return req.continue();
    }
    if (!['/api/prompt', '/api/command', '/api/bash'].includes(path)) return req.continue();
    const body = JSON.parse(req.postData());
    prompts.push({ path, body });
    const now = Date.now();
    return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true,
      receipt: { commandId: body.commandId, sessionPath: body.sessionPath, state: 'accepted', createdAt: now, updatedAt: now },
      receiptBinding: { version: 1, requestedSessionPath: body.sessionPath, canonicalSessionPath: body.sessionPath },
    }) });
  });
  const url = `${app.url}#s=${encodeURIComponent(source)}`;
  await openPairedPage(page, url, token, { waitUntil: 'domcontentloaded' });
  const waitForOriginal = () => page.waitForFunction(target =>
    new URLSearchParams(location.hash.slice(1)).get('s') === target &&
    !document.querySelector('[data-testid=session-switcher][data-open]') &&
    document.querySelectorAll('[data-testid=chat-message].is-user').length === 3,
  {}, source);
  const returnToOriginal = async () => {
    await page.waitForSelector('[data-testid=view-original]', { visible: true, timeout: 12000 });
    await page.click('[data-testid=view-original]');
    await waitForOriginal();
  };
  const field = '[data-testid=edit-message-input]';
  const composer = '[data-testid=composer-input]';
  const edit = async index => {
    await page.evaluate(i => document.querySelectorAll('[data-testid=chat-message].is-user')[i].click(), index);
    await page.waitForSelector('[data-testid=message-menu]');
    await page.evaluate(() => {
      const actions = [...document.querySelectorAll('[data-testid=message-menu] [role=menuitem]')].filter(e => e.textContent.trim().startsWith('Edit'));
      if (actions.length !== 1 || actions[0].textContent.trim() !== 'Edit') throw new Error('Expected one Edit action');
      actions[0].click();
    });
    await page.waitForSelector(field, { visible: true });
    assert.equal(await page.$eval(field, el => el.value), 'Repeated question');
  };
  await waitForOriginal();
  await page.locator(composer).fill('Unsent work');
  // A photo in the unrelated draft must neither be sent nor disappear.
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], 'unsent-photo.png', { type: 'image/png' }));
    const input = document.querySelector('input[type=file][accept="image/*"][multiple]');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const unsentPhoto = 'img[alt="unsent-photo.png"]';
  await page.waitForSelector(unsentPhoto);
  const changeLink = async () => {
    const hint = '[data-testid=chat-offline-hint]';
    await page.setOfflineMode(true);
    await page.evaluate(() => window.links.forEach(socket => socket.close()));
    await page.waitForSelector(hint, { timeout: 25000 });
    await page.setOfflineMode(false);
    await page.waitForSelector(hint, { hidden: true, timeout: 25000 });
  };
  const selectQuestion = async () => {
    await atRest(page);
    await page.$eval(field, el => { el.focus(); el.select(); });
  };
  // A normal replacement with a link change just before typing.
  await edit(1);
  await selectQuestion();
  await changeLink();
  await page.keyboard.type('Cancelled edit');
  assert.equal(await page.$eval(field, el => el.value), 'Cancelled edit');
  console.log('ok  select all and type through a link change');
  await page.click('[role=dialog]:has([data-testid=edit-message-input]) [data-testid=sheet-close]');
  await page.waitForSelector(field, { hidden: true });
  assert.equal(prompts.length, 0);
  assert.equal(branches.length, 0);
  const editSibling = async () => {
    await page.evaluate(() => document.querySelector('[data-testid=workspace-tabs] [data-value=tasks]').click());
    const menu = await page.waitForSelector('[data-timeline-row-id=sibling] [data-testid=timeline-row-menu]');
    await menu.evaluate(element => element.click());
    const action = await page.waitForSelector('[data-testid=timeline-edit-message]');
    await action.evaluate(element => element.click());
    await page.waitForSelector(field, { visible: true });
    assert.equal(await page.$eval(field, el => el.value), caption);
  };
  for (const [attempt, index] of [1, 2, 0, 'sibling'].entries()) {
    await page.waitForFunction(selector => document.querySelector(selector)?.value === 'Unsent work', {}, composer);
    const before = index === 'sibling' ? 1 : index;
    if (index === 'sibling') await editSibling();
    else await edit(index);
    const revision = `!literal revision ${index}`;
    // Locator.fill clears value without an input event before it types.
    // A reconnect in between put the old question back in this controlled
    // field, so CI sent the question and its replacement together.
    await selectQuestion();
    await page.keyboard.press('Backspace');
    if (!attempt) await changeLink();
    assert.equal(await page.$eval(field, el => el.value), '');
    await page.keyboard.type(revision);
    assert.equal(await page.$eval(field, el => el.value), revision);
    await Promise.all([
      page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/api/prompt')),
      page.locator('[data-testid=edit-message-send]:enabled').click(),
    ]);
    assert.equal(prompts.length, attempt + 1);
    assert.equal(branches.length, attempt + 1);
    assert.deepEqual(branches[attempt], [source, index === 'sibling' ? 'sibling' : `entry-${index * 2}`]);
    const { path, body } = prompts[attempt];
    assert.equal(path, '/api/prompt');
    assert.equal(body.text, revision);
    assert.notEqual(body.sessionPath, source);
    assert.deepEqual(body.images ?? [], index === 'sibling' ? [{data:'aW1hZ2U=', mimeType:'image/png'}] : []);
    await page.waitForFunction(target => new URLSearchParams(location.hash.slice(1)).get('s') === target, {}, body.sessionPath);
    const branch = readFileSync(body.sessionPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(branch.find(entry => entry.type === 'session').parentSession, source);
    assert.deepEqual(branch.filter(entry => entry.type === 'message').map(entry => entry.id), entries.slice(1, 1 + before * 2).map(entry => entry.id));
    // Opening a chat can append session_activation and model metadata.
    // None of its actual conversation entries may be changed or appended.
    const retained = readFileSync(source, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(retained.filter(entry => entry.type === 'message'), physical.slice(1));
    console.log(`ok  edit at ${index === "sibling" ? "timeline sibling" : `turn ${index + 1}`} sent once after exactly ${before} earlier turns`);
    await returnToOriginal();
    await page.waitForSelector(unsentPhoto);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  app.stop();
}
