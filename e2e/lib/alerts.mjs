// A daemon of a suite's own, which it can stop and start again, and a phone that
// listens to its alerts the way the Android app does. For suites about what is
// told while either of them is away: the harness's daemon lives as long as the
// suite.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp } = process.env;
assert(token && tmp, 'run through e2e/with-test-daemon.sh');

/** Everything of this daemon, apart from the harness's one. */
export const home = path.join(tmp, 'alerts');
export const at = (...parts) => path.join(home, ...parts);
export const binary = process.env.OMP_PULSE_TEST_BIN;
export const headers = { Authorization: `Bearer ${token}` };
const running = new Set();

export const start = (command, args, options) => {
  const child = spawn(command, args, options);
  running.add(child);
  child.once('exit', () => running.delete(child));
  return child;
};

export async function until(what, check, ms = 5000) {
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

export class Daemon {
  /**
   * @param {object} [options]
   * @param {string} [options.program] a copy of the daemon to run, for a suite that replaces it
   * @param {string} [options.host] the address that it listens on
   */
  constructor({ program = binary, host = '127.0.0.1' } = {}) {
    this.program = program;
    this.host = host;
  }

  async start() {
    await mkdir(at('sessions'), { recursive: true });
    // As a deploy publishes it: this daemon has no web client in it.
    const { OMP_PULSE_TEST_BIN, OMP_PULSE_TEST_CLIENT } = process.env;
    const client = await readFile(path.join(OMP_PULSE_TEST_CLIENT, 'release-id'), 'utf8');
    await mkdir(at('state', 'client'), { recursive: true });
    await symlink(OMP_PULSE_TEST_CLIENT, at('state', 'client', client.trim())).catch((error) => assert.equal(error.code, 'EEXIST'));
    await writeFile(at('state', 'client', `for-${path.basename(OMP_PULSE_TEST_BIN).replace('omp-pulse-', '')}`), client);
    this.port ??= await freePort();
    this.base = `http://${this.host}:${this.port}`;
    this.child = start(this.program, [], {
      stdio: 'ignore',
      env: {
        ...process.env,
        DISPLAY: ':0',
        PATH: `${at('bin')}:${process.env.PATH}`,
        OMP_PULSE_HOST: this.host,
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

  /** As a service manager or a shutdown does. How long it took, in ms. */
  async stop() {
    const asked = Date.now();
    this.child.kill('SIGTERM');
    await once(this.child, 'exit');
    return Date.now() - asked;
  }

  /** As a power cut does. */
  async kill() {
    this.child.kill('SIGKILL');
    await once(this.child, 'exit');
  }
}

/** The notification stream of the Android app, and the shade it keeps. */
export class Phone {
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

/** End what the suite has started. */
export function stopAll() {
  for (const child of running) child.kill();
}
