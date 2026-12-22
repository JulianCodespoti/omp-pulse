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
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { at, Daemon, home, Phone, start, stopAll, until } from '../lib/alerts.mjs';

if (process.platform !== 'linux') {
  console.log('skipped: the stand-in is for xprintidle, which only Linux has');
  process.exit(0);
}

/** The last events of a turn. */
const ending = (text) => [
  { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } },
  { type: 'agent_end', messages: [], isTerminal: true },
];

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
    for (const event of ending(text)) this.say(event);
  }

  ask(id) {
    this.say({ type: 'extension_ui_request', id, method: 'confirm', title: id });
  }

  answered(id) {
    this.say({ type: 'extension_ui_request', id: `cancel-${id}`, method: 'cancel', targetId: id });
  }
}

const touched = at('touched');
const touchComputer = (secondsAgo = 0) => writeFile(touched, String(Date.now() - secondsAgo * 1000));
/** Its display does not answer, and neither does the tool. */
const hangComputer = () => writeFile(touched, 'hangs');

const daemon = new Daemon();
const phone = new Phone();
try {
  await mkdir(at('bin'), { recursive: true });
  await writeFile(at('bin', 'xprintidle'), `#!${process.execPath}
const touched = require('fs').readFileSync(${JSON.stringify(touched)}, 'utf8');
if (touched === 'hangs') setTimeout(() => {}, 30000);
else console.log(Date.now() - Number(touched));
`, { mode: 0o755 });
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
  // One turn is still being held back then.
  await touchComputer();
  idle.turn('Held back.');
  await sleep(1000);
  assert(!phone.buzzed.includes('Held back.'), 'its owner is at the computer');
  const unanswered = phone.shade.size;
  await phone.disconnect();
  const took = await daemon.stop();
  assert(took < 4000, `the daemon took ${took} ms to stop`);
  await daemon.start();
  await phone.connect(daemon);
  await phone.hears('Held back.', 5000);
  console.log(`ok a daemon that stops tells what it was holding back, and is gone in ${took} ms`);
  await until('the old question off the phone', () => !phone.shows('And tag it?'));
  assert.equal(phone.shade.size, unanswered - 1, 'finished turns stay');
  const before = phone.buzzed.length;
  await touchComputer(120);
  await answered.connect(daemon, { missed: ending('Ended meanwhile.') });
  await phone.hears('Ended meanwhile.', 5000);
  console.log('ok a turn that ended while the daemon was away is told when it is back');
  await turn.connect(daemon, { awaitingAsyncWork: true });
  await question.connect(daemon, {
    isStreaming: true,
    dialogRequests: [{ type: 'extension_ui_request', id: 'again', dialogKey: 'again', method: 'confirm', title: 'Still open?' }],
  });
  await phone.hears('Still open?', 5000);
  assert.equal(phone.buzzed.length, before + 2, 'an old wait is no news');
  console.log('ok a restarted daemon takes back the old questions and asks the open one again');

  await hangComputer();
  await idle.connect(daemon);
  idle.turn('No telling.');
  await phone.hears('No telling.', 5000);
  const last = await daemon.stop();
  assert(last < 8000, `the daemon took ${last} ms to stop`);
  console.log(`ok a computer that does not answer holds up neither an alert nor the end of the daemon (${last} ms)`);
} finally {
  stopAll();
}
process.exit(0);
