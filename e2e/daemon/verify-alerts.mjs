#!/usr/bin/env node
// What a phone is told about chats open in a terminal, seen from outside: a
// real daemon, its desktop link and its notification stream, and a stand-in for
// the tool that says how long nobody has touched the computer.
//
// It starts a daemon of its own next to the harness's one. That tool is looked
// for in the daemon's environment, and the daemon is restarted half way. The
// timing rules have unit tests (src/server/push/policy/tests.rs); the 30 seconds
// that one alert has to wait here are shared by every check that needs them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp } = process.env;
assert(token && tmp, 'run through e2e/with-test-daemon.sh');
if (process.platform !== 'linux') {
  console.log('skipped: the stand-in is for xprintidle, which only Linux has');
  process.exit(0);
}

const home = path.join(tmp, 'alerts');
const at = (...parts) => path.join(home, ...parts);
const binary = path.resolve(import.meta.dirname, '../../target/release/omp-pulse');
const headers = { Authorization: `Bearer ${token}` };
const running = new Set();

const start = (command, args, options) => {
  const child = spawn(command, args, options);
  running.add(child);
  child.once('exit', () => running.delete(child));
  return child;
};

async function until(what, check, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await check();
    if (found) return found;
    assert(Date.now() < deadline, `${what}: not within ${ms} ms`);
    await sleep(20);
  }
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

class Daemon {
  async start() {
    this.port ??= await freePort();
    this.base = `http://127.0.0.1:${this.port}`;
    this.child = start(binary, [], {
      stdio: 'ignore',
      env: {
        ...process.env,
        DISPLAY: ':0',
        PATH: `${at('bin')}:${process.env.PATH}`,
        OMP_PULSE_HOST: '127.0.0.1',
        OMP_PULSE_PORT: String(this.port),
        OMP_PULSE_TOKEN: token,
        OMP_PULSE_STATE_DIR: at('state'),
        OMP_PULSE_SESSIONS_ROOT: at('sessions'),
      },
    });
    this.link = await until('the desktop link', async () => {
      const link = await readFile(at('state', 'link.json'), 'utf8').then(JSON.parse, () => null);
      return link?.pid === this.child.pid && link;
    }, 20000);
    await until('the daemon', () => fetch(this.base).then(() => true, () => false), 20000);
  }

  async stop() {
    this.child.kill('SIGTERM');
    await once(this.child, 'exit');
  }
}

/** An omp in a terminal, as its extension speaks for it. */
class Terminal {
  constructor(name) {
    this.session = at('sessions', `${name}.jsonl`);
    // The daemon only believes in processes that run.
    this.process = start('sleep', ['600'], { stdio: 'ignore' });
  }

  async connect(daemon, hello = {}) {
    await writeFile(this.session, `${JSON.stringify({ type: 'session', id: path.basename(this.session), cwd: home })}\n`);
    this.socket = new WebSocket(`ws://127.0.0.1:${daemon.link.port}/link`, {
      headers: { Authorization: `Bearer ${daemon.link.token}` },
    });
    await once(this.socket, 'open');
    this.say({
      type: 'hello', protocol: 3, pid: this.process.pid, sessionPath: this.session, ...hello,
    });
    // A refused hello is answered; an accepted one is not.
    this.socket.addEventListener('message', ({ data }) => {
      const frame = JSON.parse(data);
      assert.notEqual(frame.type, 'refused', frame.reason);
    });
  }

  say(frame) {
    this.socket.send(JSON.stringify(frame));
  }

  turn(text) {
    this.say({ type: 'agent_start' });
    this.say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
    this.say({ type: 'agent_end', messages: [], isTerminal: true });
  }

  ask(id) {
    this.say({ type: 'extension_ui_request', id, method: 'confirm', title: id });
  }

  answered(id) {
    this.say({ type: 'extension_ui_request', id: `cancel-${id}`, method: 'cancel', targetId: id });
  }
}

/** The notification stream of the Android app, and the shade it keeps. */
class Phone {
  buzzed = [];
  shade = new Map();
  cursor = null;

  async connect(daemon) {
    this.away = new AbortController();
    const resume = this.cursor ? { 'Last-Event-ID': this.cursor } : {};
    const response = await fetch(`${daemon.base}/api/notify/stream?inbox=1`, {
      headers: { ...headers, ...resume }, signal: this.away.signal,
    });
    assert.equal(response.status, 200);
    this.reading = this.read(response.body).catch(() => {});
    if (!this.cursor) await until('the first snapshot', () => this.cursor);
  }

  async read(body) {
    let rest = '';
    for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
      const frames = (rest + chunk).split('\n\n');
      rest = frames.pop();
      for (const frame of frames) {
        const fields = Object.fromEntries(frame.split('\n').map((line) => {
          const colon = line.indexOf(':');
          return [line.slice(0, colon), line.slice(colon + 1).trim()];
        }));
        this.take(fields.event, fields);
      }
    }
  }

  take(event, { id, data }) {
    if (!['snapshot', 'notify', 'state'].includes(event)) return;
    this.cursor = id;
    const item = JSON.parse(data);
    if (event === 'notify') {
      this.buzzed.push(item.body);
      this.shade.set(item.tag, item);
    } else if (event === 'state' && (item.read || item.dismissed)) {
      for (const [tag, shown] of this.shade) {
        if (shown.notificationId === item.notificationId) this.shade.delete(tag);
      }
    }
  }

  shows(body) {
    return [...this.shade.values()].some((item) => item.body === body);
  }

  async hears(body, ms) {
    await until(`"${body}" on the phone`, () => this.buzzed.includes(body), ms);
    assert.equal(this.buzzed.filter((heard) => heard === body).length, 1, `"${body}" more than once`);
  }

  async disconnect() {
    this.away.abort();
    await this.reading;
  }
}

const touched = at('touched');
const touchComputer = (secondsAgo = 0) => writeFile(touched, String(Date.now() - secondsAgo * 1000));

const daemon = new Daemon();
const phone = new Phone();
try {
  await mkdir(at('bin'), { recursive: true });
  await mkdir(at('sessions'), { recursive: true });
  await writeFile(at('bin', 'xprintidle'),
    `#!${process.execPath}\nconsole.log(Date.now() - Number(require('fs').readFileSync(${JSON.stringify(touched)}, 'utf8')));\n`,
    { mode: 0o755 });
  await daemon.start();
  await phone.connect(daemon);
  const [idle, turn, question, answered] = ['idle', 'turn', 'question', 'answered'].map((name) => new Terminal(name));
  for (const terminal of [idle, turn, question, answered]) await terminal.connect(daemon);

  await touchComputer(120);
  idle.turn('Nobody is there.');
  await phone.hears('Nobody is there.', 5000);
  console.log('ok a turn that ends with nobody at the computer is told at once');

  // Their owner gets up as all three stop.
  await touchComputer(10);
  const stopped = Date.now();
  turn.turn('Got up.');
  question.ask('Deploy?');
  answered.ask('Answered there?');
  await sleep(2000);
  answered.answered('Answered there?');
  await sleep(stopped + 27000 - Date.now());
  assert.deepEqual(phone.buzzed, ['Nobody is there.'], 'the phone was not asked too soon');
  await phone.hears('Got up.', 8000);
  await phone.hears('Deploy?', 8000);
  console.log(`ok a turn and a question in a terminal are told after ${Math.round((Date.now() - stopped) / 1000)} s when their owner has left`);

  assert(phone.shows('Deploy?'));
  question.answered('Deploy?');
  await until('the answered question off the phone', () => !phone.shows('Deploy?'));
  await touchComputer(120);
  question.ask('And tag it?');
  await phone.hears('And tag it?', 5000);
  assert(!phone.buzzed.includes('Answered there?'), 'answered before the phone was asked');
  console.log('ok an answered question leaves the phone, and the next one is told');

  // The phone is out of reach while the daemon restarts, and both come back.
  const unanswered = phone.shade.size;
  await phone.disconnect();
  await daemon.stop();
  await daemon.start();
  await phone.connect(daemon);
  await until('the old question off the phone', () => !phone.shows('And tag it?'));
  assert.equal(phone.shade.size, unanswered - 1, 'finished turns stay');
  const before = phone.buzzed.length;
  await turn.connect(daemon, { awaitingAsyncWork: true });
  await question.connect(daemon, {
    isStreaming: true,
    dialogRequests: [{ type: 'extension_ui_request', id: 'again', dialogKey: 'again', method: 'confirm', title: 'Still open?' }],
  });
  await phone.hears('Still open?', 5000);
  assert.equal(phone.buzzed.length, before + 1, 'an old wait is no news');
  console.log('ok a restarted daemon takes back the old questions and asks the open one again');
} finally {
  for (const child of running) child.kill();
}
process.exit(0);
