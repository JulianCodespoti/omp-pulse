import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalSource, planPath } from '../src/domain/approval-context.ts';
import { EMPTY_EXTENSION_DIALOGS, reduceExtensionUiRequest } from '../src/runtime/extension-dialogs.ts';

// omp 19.8.9 wire/frames.ts SelectUiRequest.
const parse = (over) => reduceExtensionUiRequest(EMPTY_EXTENSION_DIALOGS, {
  type: 'extension_ui_request', id: 'p1', method: 'select', title: 'Allow bash?', options: ['Approve', 'Deny'], ...over,
}, 0).pending[0];
const messages = [{ parts: [
  { kind: 'tool', callId: 'eval-1', name: 'eval', args: {}, state: 'running' },
  { kind: 'tool', callId: 'bash-1', name: 'bash', args: {}, intent: 'Run the migration', state: 'running' },
] }];

test('a permission names the call it gates and the script it came from', () => {
  const dialog = parse({ approval: true, toolCallId: 'bash-1', parentToolCallId: 'eval-1' });
  assert.equal(dialog.approval, true);
  assert.equal(approvalSource(dialog, messages, null), 'Bash: Run the migration, from eval');
  assert.equal(approvalSource(parse({ approval: true, toolCallId: 'gone', parentToolCallId: 'gone' }), messages, null), 'From a script');
  const plain = parse({ approval: 'yes', toolCallId: 7 });
  assert.equal(plain.approval, undefined);
  assert.equal(approvalSource(plain, messages, null), null);
});

test('the plan under review opens as the path the daemon serves', () => {
  const session = '/s/-w/2026_abc.jsonl';
  assert.equal(planPath(parse({ planFilePath: '/s/-w/2026_abc/local/PLAN.md' }), session, undefined), 'local://PLAN.md');
  assert.equal(planPath(parse({ planFilePath: '/repo/plans/a.md' }), session, undefined), '/repo/plans/a.md');
  assert.equal(planPath(parse({ title: 'Plan ready: Ship it' }), session, 'local://PLAN.md'), 'local://PLAN.md');
  assert.equal(planPath(parse({}), session, 'local://PLAN.md'), null);
});
