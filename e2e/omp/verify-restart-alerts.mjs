#!/usr/bin/env node
// A daemon that stops takes the agents it runs itself with it: their turns, and
// what they had left running in the background. The user stopped neither, and
// was told of neither. This restarts a daemon with both in it, over real omp
// workers and the scripted model, and listens as the phone does.
//
// The daemon aborts a running turn as it stops, so what the next one has to go
// by is what omp then writes to the session file. One that is killed says
// nothing at all, and leaves the background work to the next one too.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { at, Daemon, headers, Phone, stopAll, until } from '../lib/alerts.mjs';

const daemon = new Daemon();
const phone = new Phone();

async function post(route, body) {
  const response = await fetch(`${daemon.base}/api/${route}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const reply = await response.json();
  assert.equal(response.status, 200, `${route}: ${JSON.stringify(reply)}`);
  return reply;
}

/** A chat whose agent has stopped, and waits for something it left running. */
async function chatThatWaits() {
  const waiting = await chat('Call the bash tool exactly once with command `sleep 600` and async: true, then reply with exactly: started');
  await until('a chat to wait for its background work', async () => {
    const { isStreaming, hasPendingAsyncWork } = await waiting.state();
    return !isStreaming && hasPendingAsyncWork;
  }, 90_000);
}

/** A chat that the daemon runs, sent `text`. */
async function chat(text) {
  const { sessionPath } = await post('new', { cwd: at('work') });
  await post('prompt', { commandId: randomUUID(), sessionPath, text });
  return {
    sessionPath,
    state: async () => (await post('rpc', { sessionPath, command: 'get_state', params: {} })).data,
  };
}

try {
  await mkdir(at('work'), { recursive: true });
  await daemon.start();
  await phone.connect(daemon);
  await chatThatWaits();
  const counting = await chat('Count from 1 to 1000, one number per line. Nothing else.');
  await until('the other to be at work', async () => (await counting.state()).isStreaming, 90_000);
  assert.deepEqual(phone.buzzed, []);

  const took = await daemon.stop();
  await phone.disconnect();
  await daemon.start();
  await phone.connect(daemon);
  await phone.hears('Pulse stopped, and its background work with it. started', 5000);
  console.log('ok background work that ended with the daemon is told');
  await phone.hears('The app closed while the agent was working.', 5000);
  assert.equal(phone.buzzed.length, 2, phone.buzzed.join(' | '));
  const page = await fetch(`${daemon.base}/api/sessions`, { headers }).then((response) => response.json());
  const row = page.sessions.find(({ path }) => path === counting.sessionPath);
  assert.equal(row?.interrupted?.cause, 'restart', `the chat offers to continue: ${JSON.stringify(row)}`);
  console.log(`ok so is a turn that the daemon aborted as it stopped (${took} ms)`);

  await chatThatWaits();
  await phone.disconnect();
  await daemon.kill();
  await daemon.start();
  await phone.connect(daemon);
  await phone.hears('Pulse stopped, and its background work with it.', 5000);
  console.log('ok background work that ended with a killed daemon is told by the next one');

  // Nobody goes on with any of them, and they stay old news.
  await phone.disconnect();
  await daemon.stop();
  await daemon.start();
  await phone.connect(daemon);
  await sleep(3000);
  assert.equal(phone.buzzed.length, 3, phone.buzzed.join(' | '));
  console.log('ok none is told again');
} finally {
  stopAll();
}
process.exit(0);
