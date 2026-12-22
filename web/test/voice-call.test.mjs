import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';

// The real call, composer and return bar; the browser's audio and the daemon are synthetic.
const require = createRequire(resolve(root, 'web/package.json'));
const src = path => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import { createElement as h, act, Fragment } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { Composer } from ${src('app/composer/Composer.tsx')};
import { CallReturnBar } from ${src('app/call/CallReturnBar.tsx')};
import { DaemonApi } from ${src('runtime/rpc-client.ts')};
import { createOmpStore } from ${src('runtime/omp-store.ts')};
import { voiceCall } from ${src('runtime/voice-call.ts')};
import { startCall } from ${src('app/call/start-call.ts')};
import { entriesToTranscript } from ${src('domain/messages.ts')};
const starts = [], ends = [], returned = [], notices = [];
const daemon = { status: { active: true, phase: 'listening' } };
DaemonApi.prototype.getPromptConfig = async () => ({ magicKeywords: [] });
DaemonApi.prototype.startCall = (path, offer) => new Promise((resolve, reject) => starts.push({ path, offer, fail: reject,
  answer: (callId = 'call-1') => resolve({ callId, sdpAnswer: 'answer' }) }));
DaemonApi.prototype.renewCall = async () => daemon.status;
DaemonApi.prototype.endCall = async (path, callId) => { ends.push([path, callId]); };
voiceCall.onNotice = message => notices.push(message);
window.fixture = { act, voiceCall, startCall, entriesToTranscript, starts, ends, returned, notices, daemon, mount() {
  const r = createRoot(document.getElementById('root'));
  const store = createOmpStore();
  store.getState().setSessions([{ path: '/a.jsonl', title: 'Speed up search' }]);
  const render = path => r.render(h(Fragment, null,
    h(CallReturnBar, { store, openPath: path, onReturn: to => returned.push(to) }),
    h(Composer, { key: path, sessionPath: path, busy: false, commands: [], onSend: async () => {}, onStop() {} })));
  return { render, unmount: () => r.unmount() };
} };
`);

async function fixture(t) {
  const dom = createDomFixture(`window.indexedDB=(${memoryIndexedDb.toString()})().indexedDB;` + code), w = dom.window, f = w.fixture;
  install(w);
  Object.assign(w, { Headers, TextEncoder, TextDecoder });
  const settle = () => f.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  let mounted;
  const open = async path => { await f.act(async () => mounted.render(path)); await settle(); };
  await f.act(async () => { mounted = f.mount(); });
  await open('/a.jsonl');
  t.after(async () => { await f.act(async () => { f.voiceCall.end(); mounted.unmount(); }); dom.close(); });
  const q = selector => w.document.querySelector(selector);
  const id = name => q(`[data-testid="${name}"]`);
  const s = {
    f, w, id, open, settle, audio: w.audio,
    async tap(name) { await f.act(async () => id(name).click()); await settle(); },
    async type(text) {
      const input = id('composer-input');
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input, text);
      await f.act(async () => input.dispatchEvent(new w.Event('input', { bubbles: true })));
    },
    async tick(ms) { await f.act(async () => { for (const timer of [...w.audio.timers]) if (timer.ms === ms) timer.run(); }); await settle(); },
    async connect() {
      await s.tap('composer-call-btn');
      await f.act(async () => w.audio.grant()); await settle();
      await f.act(async () => f.starts.at(-1).answer()); await settle();
      await f.act(async () => w.audio.state('connected')); await settle();
    },
  };
  return s;
}

/** The parts of WebRTC and Web Audio a call touches. */
function install(w) {
  const audio = w.audio = { track: null, timers: [], peers: [], loud: 0, grant: null, deny: null,
    state(value) { const peer = audio.peers.at(-1); peer.connectionState = value; peer.onconnectionstatechange?.(); } };
  Object.defineProperty(w, 'isSecureContext', { configurable: true, value: true });
  Object.defineProperty(w.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => new Promise((resolve, reject) => {
    audio.grant = () => { audio.track = { enabled: true, stopped: false, stop() { this.stopped = true; } }; resolve({ getTracks: () => [audio.track], getAudioTracks: () => [audio.track] }); };
    audio.deny = () => reject(Object.assign(new w.Error('no'), { name: 'NotAllowedError' }));
  }) } });
  w.RTCPeerConnection = class {
    iceGatheringState = 'complete'; connectionState = 'new'; localDescription = null; closed = false;
    constructor() { audio.peers.push(this); }
    addTrack() {} createDataChannel() {}
    async createOffer() { return { type: 'offer', sdp: 'offer' }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription() {}
    close() { this.closed = true; }
  };
  w.AudioContext = class {
    async resume() {} async close() {}
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() { return { fftSize: 0, getFloatTimeDomainData() {} }; }
  };
  w.Audio = class { async play() {} };
  const real = w.setInterval.bind(w), clear = w.clearInterval.bind(w);
  w.setInterval = (run, ms) => {
    if (ms !== 10_000 && ms !== 100) return real(run, ms);
    const timer = { run, ms, id: 1e6 + audio.timers.length }; audio.timers.push(timer); return timer.id;
  };
  w.clearInterval = id => { audio.timers = audio.timers.filter(timer => timer.id !== id); clear(id); };
}

test('an empty message box offers a call, and the draft survives one', async t => {
  const s = await fixture(t);
  assert.ok(s.id('composer-call-btn'));
  await s.type('Half a thought');
  assert.equal(s.id('composer-call-btn'), null);
  assert.ok(s.id('composer-send-btn'));
  await s.type('');
  await s.connect();
  assert.equal(s.f.starts[0].path, '/a.jsonl');
  assert.equal(s.id('call-status').textContent, 'Listening');
  assert.equal(s.id('composer-card').className, 'hidden');
  await s.f.act(async () => s.f.voiceCall.receive('/a.jsonl', { type: 'live_transcript', role: 'user', text: 'Why did it fail?' }));
  assert.match(s.id('call-caption').textContent, /Why did it fail\?/);
  await s.f.act(async () => s.f.voiceCall.receive('/a.jsonl', { type: 'live_phase', phase: 'working' }));
  assert.equal(s.id('call-status').textContent, 'Working');
  await s.tap('call-end');
  assert.equal(s.audio.track.stopped, true);
  assert.equal(s.audio.peers[0].closed, true);
  assert.equal(JSON.stringify(s.f.ends), '[["/a.jsonl","call-1"]]');
  assert.deepEqual([...s.f.notices], []);
  assert.ok(s.id('composer-call-btn'));
});

test('ending before the microphone is granted never leaves it on or places the call', async t => {
  const s = await fixture(t);
  await s.tap('composer-call-btn');
  await s.tap('call-end');
  await s.f.act(async () => s.audio.grant()); await s.settle();
  assert.equal(s.audio.track.stopped, true);
  assert.equal(s.f.starts.length, 0);
});

test('ending while omp is still answering hangs up the call it then opens', async t => {
  const s = await fixture(t);
  await s.tap('composer-call-btn');
  await s.f.act(async () => s.audio.grant()); await s.settle();
  await s.tap('call-end');
  assert.equal(s.f.ends.length, 0);
  await s.f.act(async () => s.f.starts[0].answer('late')); await s.settle();
  assert.equal(JSON.stringify(s.f.ends), '[["/a.jsonl","late"]]');
});

test('a refused microphone and a refused call each say why and release everything', async t => {
  const s = await fixture(t);
  await s.tap('composer-call-btn');
  await s.f.act(async () => s.audio.deny()); await s.settle();
  assert.match(s.f.notices[0], /Allow this site to use the microphone/);
  await s.tap('composer-call-btn');
  await s.f.act(async () => s.audio.grant()); await s.settle();
  await s.f.act(async () => s.f.starts[0].fail(new s.w.Error('Sign in to ChatGPT first.'))); await s.settle();
  assert.equal(s.f.notices[1], 'Sign in to ChatGPT first.');
  assert.equal(s.audio.track.stopped, true);
  assert.ok(s.id('composer-call-btn'));
});

test('the call follows you to another chat, and only its own chat shows the call bar', async t => {
  const s = await fixture(t);
  await s.connect();
  assert.equal(s.id('call-return-bar'), null);
  await s.open('/b.jsonl');
  assert.equal(s.audio.track.stopped, false);
  assert.equal(s.id('call-bar'), null);
  assert.equal(s.id('composer-call-btn'), null, 'one call at a time');
  assert.match(s.id('call-return-bar').textContent, /Speed up search/);
  await s.f.act(async () => s.id('call-return-bar').querySelector('button').click());
  assert.deepEqual([...s.f.returned], ['/a.jsonl']);
  await s.f.act(async () => s.f.voiceCall.receive('/b.jsonl', { type: 'live_transcript', role: 'user', text: 'other' }));
  await s.open('/a.jsonl');
  assert.ok(s.id('call-bar'));
  assert.equal(s.id('call-caption'), null, 'another chat’s words never show here');
});

test('the daemon ending the call releases the microphone and says why', async t => {
  const s = await fixture(t);
  await s.connect();
  await s.tick(10_000);
  assert.ok(s.id('call-bar'), 'a renewed call goes on');
  s.f.daemon.status = { active: false, reason: 'idle' };
  await s.tick(10_000);
  assert.equal(s.id('call-bar'), null);
  assert.equal(s.audio.track.stopped, true);
  assert.deepEqual([...s.f.notices], ['The call ended after 3 quiet minutes.']);
});

test('mute silences the microphone, even when tapped before it opened', async t => {
  const s = await fixture(t);
  await s.tap('composer-call-btn');
  await s.tap('call-mute');
  await s.f.act(async () => s.audio.grant()); await s.settle();
  assert.equal(s.audio.track.enabled, false);
  await s.tap('call-mute');
  assert.equal(s.audio.track.enabled, true);
});

test('hiding the page ends a call in the Android app, which freezes it, but not in a browser', async t => {
  for (const native of [false, true]) {
    const s = await fixture(t);
    if (native) s.w.Capacitor = { isNativePlatform: () => true };
    await s.connect();
    Object.defineProperty(s.w.document, 'visibilityState', { configurable: true, value: 'hidden' });
    await s.f.act(async () => s.w.document.dispatchEvent(new s.w.Event('visibilitychange')));
    assert.equal(s.audio.track.stopped, native);
    assert.equal(s.f.ends.length, native ? 1 : 0);
  }
});

test('/live never drops a running call or calls from a chat that does not exist yet', async t => {
  const s = await fixture(t);
  assert.match(s.f.startCall(null), /first message/);
  assert.match(s.f.startCall('__director__'), /first message/);
  await s.connect();
  assert.match(s.f.startCall('/b.jsonl'), /already in a call/);
  assert.equal(s.audio.track.stopped, false);
  assert.equal(s.f.starts.length, 1);
  await s.tap('call-end');
  Object.defineProperty(s.w, 'isSecureContext', { configurable: true, value: false });
  assert.match(s.f.startCall('/a.jsonl'), /HTTPS/);
});

test('a request made in a call reads as the user’s own turn, marked as spoken', async t => {
  const s = await fixture(t);
  const [message] = s.f.entriesToTranscript([{ type: 'custom_message', id: 'd1', customType: 'live-delegation', display: true,
    content: 'Check why the sign-in test fails.', details: { delegationId: 'x', conversation: [] } }]).messages;
  assert.equal(message.role, 'user');
  assert.equal(message.spoken, true);
  assert.equal(message.customType, undefined);
  assert.equal(message.text, 'Check why the sign-in test fails.');
  assert.equal(message.sourceEntryId, 'd1');
});
