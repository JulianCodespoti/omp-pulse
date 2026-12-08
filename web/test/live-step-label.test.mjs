import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// The title of a live work group names the call being made. A shell call whose arguments have not
// streamed in yet has no command to show; its label is then the whole phrase "Running a command",
// and the group's title glued its own verb on front: "Running Running a command…".
const code = await bundleDomFixture(`
import {liveStepLabel} from ${JSON.stringify(resolve(root, 'web/src/app/parts/work-fold.ts'))};
window.fixture = {liveStepLabel};
`);

const call = (args, extra = {}) => ({ kind: 'tool', callId: 'c1', name: 'bash', args, state: 'running', ...extra });

test('a command that has not streamed yet reads as one phrase, and one that has reads as verb and command', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const { liveStepLabel } = dom.window.fixture;
  assert.equal(liveStepLabel(call({})), 'Running a command');
  assert.equal(liveStepLabel(call({ command: 'uptime' })), 'Running uptime');
  assert.equal(liveStepLabel(call({ command: 'npx tsc -p .' }, { intent: 'Building with tsc' })), 'Building with tsc');
});
