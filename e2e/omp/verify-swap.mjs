#!/usr/bin/env node
// An update while chats are working: the daemon becomes another build of itself
// and every agent goes on (src/swap.rs). Three real omp workers are caught at
// what a restart used to end: in the middle of a reply, waiting for an answer,
// and running a command. So are two messages, one that the replying agent has yet
// to get to and one that waits for a free agent. Then a build that cannot
// take over, which must change nothing.
//
// Watched from outside, as the phone sees it: the notification stream, and the
// socket of the chat that is replying.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { at, binary, Daemon, headers, Phone, stopAll, until } from '../lib/alerts.mjs';
import { loadWs } from '../lib/env.mjs';

const WebSocket = await loadWs();
/** The installed daemon, which an update replaces as a deploy does. */
const PROGRAM = at('installed', 'omp-pulse');
const install = async (from) => {
  await copyFile(from, `${PROGRAM}.new`);
  await chmod(`${PROGRAM}.new`, 0o755);
  await rename(`${PROGRAM}.new`, PROGRAM);
};

/** As many as are at work, so that a message to another chat has to wait. */
process.env.OMP_PULSE_MAX_CHILDREN = '3';
const daemon = new Daemon({ program: PROGRAM });
const phone = new Phone();

async function send(route, body, method = 'POST') {
  const response = await fetch(`${daemon.base}/api/${route}`, {
    method, headers: { ...headers, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  return { status: response.status, ...(await response.json()) };
}
async function post(route, body) {
  const reply = await send(route, body);
  assert.equal(reply.status, 200, `${route}: ${JSON.stringify(reply)}`);
  return reply;
}

async function prompt(sessionPath, text, delivery) {
  const commandId = randomUUID();
  await post('prompt', { commandId, sessionPath, text, delivery });
  return async () => (await send(`receipts/${commandId}`, undefined, 'GET')).receipt;
}

async function chat(text) {
  const { sessionPath } = await post('new', { cwd: at('work') });
  await post('prompt', { commandId: randomUUID(), sessionPath, text });
  return {
    sessionPath,
    state: async () => (await post('rpc', { sessionPath, command: 'get_state', params: {} })).data,
    entries: async () => (await readFile(sessionPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)),
  };
}

/** The omp processes of the daemon, by their number. */
async function agents() {
  const threads = await readdir(`/proc/${daemon.child.pid}/task`);
  const children = await Promise.all(threads.map((thread) =>
    readFile(`/proc/${daemon.child.pid}/task/${thread}/children`, 'utf8').catch(() => '')));
  return children.join(' ').split(/\s+/).filter(Boolean).map(Number).sort((a, b) => a - b);
}

/** A viewer of one chat that dials again at once when it is asked to, as the app does. */
class Viewer {
  frames = [];
  codes = [];
  gaps = [];

  constructor(session) {
    this.session = session;
    this.dial();
  }

  dial() {
    const url = `${daemon.base.replace('http', 'ws')}/ws?session=${encodeURIComponent(this.session)}&token=${process.env.OMP_PULSE_TEST_TOKEN}`;
    this.socket = new WebSocket(url);
    this.socket.on('message', (data) => {
      if (this.closedAt) {
        this.gaps.push(Date.now() - this.closedAt);
        this.closedAt = null;
      }
      this.frames.push(JSON.parse(data));
    });
    this.socket.on('error', () => {});
    this.socket.on('close', (code) => {
      this.codes.push(code);
      this.closedAt = Date.now();
      if (code === 1012) this.dial();
    });
  }
}

/** One update, and how long the phone was without its chat. */
async function update() {
  const instance = await until('the daemon to say which it is', () => viewer.frames.findLast((f) => f.sessionState)?.sessionState.daemonInstanceId);
  const closed = viewer.codes.length;
  const asked = Date.now();
  const reply = await send('swap');
  assert.equal(reply.status, 202, JSON.stringify(reply));
  await until('the sockets to be asked to dial again', () => viewer.codes.length > closed);
  await until('another daemon on the same port', () => {
    const now = viewer.frames.findLast((f) => f.sessionState)?.sessionState.daemonInstanceId;
    return now && now !== instance;
  });
  assert.equal(viewer.codes.at(-1), 1012);
  return { took: Date.now() - asked, away: viewer.gaps.at(-1) };
}

let viewer;
try {
  await mkdir(at('work'), { recursive: true });
  await mkdir(at('installed'), { recursive: true });
  await install(binary);
  await daemon.start();
  await phone.connect(daemon);

  const building = await chat('Use the bash tool to run `sleep 12; echo built`, then reply with exactly: finished');
  await until('a command to run', async () => (await building.entries()).some(({ message }) => message?.role === 'assistant'), 30_000);
  const asking = await chat('Use the ask tool to ask me: "Ship the blue one?"');
  await until('the question on the phone', () => phone.buzzed.length === 1, 30_000);
  const counting = await chat('Count from 1 to 400, one number per line. Nothing else.');
  viewer = new Viewer(counting.sessionPath);
  await until('the other to be replying', async () => JSON.stringify(viewer.frames).includes('12\\n13'), 30_000);
  const before = await agents();
  assert.equal(before.length, 3);
  const queued = await prompt(counting.sessionPath, 'Reply with exactly: queued', 'queue');
  const idle = path.join(path.dirname(counting.sessionPath), `2026-08-21T02-00-00-000Z_${randomUUID()}.jsonl`);
  await writeFile(idle, `${JSON.stringify({ type: 'session', version: 3, id: path.basename(idle, '.jsonl').split('_')[1], timestamp: new Date().toISOString(), cwd: at('work') })}\n`);
  const held = await prompt(idle, 'Reply with exactly: waited');
  await until('it to wait for a free agent', async () => (await held()).code === 'agents_busy', 10_000);

  // Twice: the second one is handed what the first one was handed.
  for (const round of ['first', 'second']) {
    await install(binary);
    const { took, away } = await update();
    assert.deepEqual(await agents(), before, 'the same processes');
    assert.equal(await readlink(`/proc/${daemon.child.pid}/exe`), PROGRAM, 'the installed build is the one that runs');
    assert.equal((await counting.state()).isStreaming, true, 'its reply goes on');
    assert.equal((await queued()).state, 'received');
    assert.equal((await held()).code, 'agents_busy');
    console.log(`ok ${round} update with three chats at work: ${took} ms, ${away} ms without the chat`);
    await sleep(1000);
  }

  await phone.disconnect();
  await phone.connect(daemon);
  const repliesOf = async (chat) => (await chat.entries()).filter(({ message }) => message?.role === 'assistant');
  await until('both replies', async () => (await repliesOf(counting)).length >= 2, 40_000);
  const replies = await repliesOf(counting);
  assert.equal(replies.length, 2);
  const text = replies[0].message.content.map((part) => part.text ?? '').join('');
  assert.equal(text.trim(), Array.from({ length: 400 }, (_, i) => i + 1).join('\n'), 'every line once');
  assert.equal(replies[0].message.stopReason, 'stop');
  console.log('ok the reply is whole, and was asked for once');

  for (const [what, receipt] of Object.entries({ queued, held })) {
    await until(`the ${what} message to be done`, async () => (await receipt()).state === 'completed', 20_000);
  }
  assert.equal((await readFile(idle, 'utf8')).match(/Reply with exactly: waited"/g)?.length, 1, 'sent once');
  await phone.hears('waited', 10_000);
  console.log('ok messages that waited reached their agents, once');

  const awaiting = async () => (await send('awaiting', undefined, 'GET')).sessions;
  assert.deepEqual(await awaiting(), [asking.sessionPath], 'the question is still asked');
  const answered = await post('panes/answer', { sessionPath: asking.sessionPath, text: 'Yes', optionIndex: 0 });
  assert.equal(answered.ok, true, JSON.stringify(answered));
  await phone.hears('Thanks.', 10_000);
  assert.deepEqual(await awaiting(), []);
  console.log('ok a question asked before both updates is answered after them');

  const said = (await building.entries()).map(({ message }) => message).filter((message) => message);
  assert.match(JSON.stringify(said.find(({ role }) => role === 'toolResult')), /built/);
  for (const body of ['Ship the blue one?', 'finished']) await phone.hears(body);
  await phone.hears('queued');
  assert.equal(phone.buzzed.length, 5, phone.buzzed.join(' | '));
  console.log('ok a command ran on, and everything was told once');

  // A build that cannot take over: one that breaks as it starts, and one that
  // is not there.
  const working = await chat('Count from 1 to 300, one number per line. Nothing else.');
  await until('it to be at work', async () => (await working.state()).isStreaming, 20_000);
  const now = await agents();
  await writeFile(`${PROGRAM}.new`, '#!/bin/sh\necho it is broken >&2\nexit 1\n', { mode: 0o755 });
  await rename(`${PROGRAM}.new`, PROGRAM);
  const refused = await send('swap');
  assert.equal(refused.status, 409);
  assert.match(refused.error, /it is broken/);
  await rm(PROGRAM);
  assert.equal((await send('swap')).status, 409);
  assert.deepEqual(await agents(), now);
  assert.equal((await working.state()).isStreaming, true);
  console.log(`ok a build that does not work is refused: ${refused.error}`);

  // One that passes the question and is gone when its turn comes.
  const gone = `#!/bin/sh\nrm "$0"\nexit 0\n`;
  await writeFile(PROGRAM, gone, { mode: 0o755 });
  assert.equal((await send('swap')).status, 202);
  const failed = await until('it to say so', async () => {
    const { swap } = await send('swap', undefined, 'GET').catch(() => ({}));
    return swap?.error ? swap : null;
  });
  assert.deepEqual(await agents(), now);
  assert.equal((await working.state()).isStreaming, true);
  console.log(`ok one that cannot be started leaves everything as it was: ${failed.error}`);

  await daemon.stop();
  await until('its agents to end', () => now.every((pid) => !existsSync(`/proc/${pid}`)), 10_000);
  console.log('ok a daemon that stops still takes its agents with it');
} finally {
  stopAll();
}
process.exit(0);
