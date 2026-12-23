import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { importBundled } from './support/bundle-module.mjs';
import { root } from './support/react-dom.mjs';

const { turnChecks, checksLine, checkWords, mayMakeFiles } = await importBundled(resolve(root, 'web/src/domain/checks.ts'));
const { entriesToTranscript, entriesToUiMessages, applyToolResults } = await importBundled(resolve(root, 'web/src/domain/messages.ts'));

// ---- A turn as omp 19.8 writes it to its file, and the daemon sends it on ----
let calls = 0;
const at = () => new Date(1_797_996_000_000 + calls * 1_000).toISOString();
const text = (value) => [{ type: 'text', text: value }];
/** A call, omp's own note of its start, and its result. */
function call(name, args, { output = '', details = {}, isError = false } = {}) {
  const id = `call_${++calls}`;
  return [
    { type: 'message', id: `a${calls}`, timestamp: at(), message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id, name, arguments: { ...args, i: 'step' } }] } },
    { type: 'custom', customType: 'tool_execution_start', id: `s${calls}`, timestamp: at(), data: { toolCallId: id, toolName: name, startedAt: at() } },
    { type: 'message', id: `r${calls}`, timestamp: at(), message: { role: 'toolResult', toolCallId: id, toolName: name, content: text(output), details, isError } },
  ];
}
const TIMES = { wallTimeNoticeEmitted: false, timeoutSeconds: 300, wallTimeMs: 159.8 };
const passes = (command, output = 'ok') => call('bash', { command }, { output, details: { ...TIMES, exitCode: 0 } });
const fails = (command, code = 1) => call('bash', { command }, { output: `boom\n\n\n[exit code ${code}]`, details: { ...TIMES, exitCode: code }, isError: true });
/** Several commands, with how each of them ended. */
const script = (command, commands) => call('bash', { command }, { output: 'x', details: { ...TIMES, exitCode: 0, commands } });
const writes = (path) => call('write', { path, content: 'x' }, { output: `Successfully wrote 1 bytes to ${path}`, details: { resolvedPath: `/p/${path}` } });
const edits = (path) => call('edit', { input: `[${path}#A1B2]\nPUT 1:\n+x` }, { output: 'ok', details: { path, diff: '@@ -1 +1 @@\n-a\n+b', op: 'update' } });
const seen = (...entries) => turnChecks(entriesToUiMessages(entries.flat()));
const line = (...entries) => checksLine(seen(...entries))?.text ?? null;
const words = (...entries) => seen(...entries).checks.map((check) => { const { result, stale } = checkWords(check); return [check.command, result, ...(stale ? [stale] : [])]; });

test('the commands agents check with are recognised, whatever stands around them', () => {
  for (const command of [
    'cargo test', 'cargo +nightly test --lib -- server::', 'cargo clippy --all-targets -- -D warnings', 'cargo fmt --check', 'cargo fmt --all -- --check', 'cargo build --release',
    'npm test', 'npm run typecheck', 'npm --prefix web run build', 'pnpm -C web lint', 'yarn test:unit', 'bun test', 'bun run check', 'npx tsc --noEmit -p .', 'pnpm exec vitest run',
    'node --experimental-vm-modules --test test/a.test.mjs', 'vitest run', 'npx playwright test', 'pytest -q', 'python3 -m pytest tests', 'uv run pytest', 'uv run ruff check .', 'ruff format --check .',
    'go test ./...', 'go vet ./...', 'dotnet test', 'eslint src', 'shellcheck scripts/a.sh', 'prettier --check .', 'make test', 'make -j8', 'just lint', './gradlew :app:testDebugUnitTest', 'mvn -q verify',
    'scripts/ci.sh --group web', './scripts/ci.sh', 'bash scripts/ci.sh', 'e2e/run.sh e2e/browser/a.mjs', 'node scripts/check-docs.mjs', 'python manage.py test',
    'cd web && npm test', 'CI=1 RUST_LOG=debug cargo test', 'env -u HOME timeout 300 cargo test', 'time cargo test', 'flock /tmp/x.lock npm test', "bash -c 'cd web && npm test'",
  ]) assert.equal(line(passes(command)), '1 check passed', command);
});

test('what only looks like one is not', () => {
  for (const command of [
    'cat scripts/ci.sh', 'grep -rn "npm test" .', 'echo cargo test', 'git commit -m "cargo test passes"', 'cargo fmt', 'cargo run', 'cargo test --help', 'tsc --version', 'npm install', 'npm ci', 'npm run dev',
    'npm run lint:fix', 'prettier --write .', 'python build_report.py', 'python check_prices.py', 'node server.js', 'make install', 'just', 'cargo test -- --list', 'ls test', '[ -f test ]',
  ]) assert.equal(line(passes(command)), null, command);
});

test('a failure that a later run of the same check put right is gone', () => {
  assert.equal(line(fails('cargo test', 101), edits('src/a.rs'), passes('cargo test')), '1 check passed');
  assert.equal(line(fails('cd web && npm test 2>&1'), edits('web/a.ts'), passes('CI=1 npm --silent test', 'x'), passes('cd web && npm test --quiet')), '2 checks passed');
  // Another folder, or other tests, is another check.
  assert.deepEqual(words(fails('npm test'), passes('cd web && npm test')), [['npm test', 'Failed · exit 1'], ['npm test', 'Passed']]);
  assert.equal(line(passes('cargo test'), passes('cargo clippy'), fails('cargo fmt --check')), '1 of 3 checks failed');
  assert.equal(line(passes('cargo test'), fails('cargo test')), '1 check failed');
});

test('a check from before the last edit is out of date, and is not counted as passed', () => {
  assert.equal(line(edits('src/a.rs'), passes('cargo test'), passes('cargo clippy'), edits('src/b.rs')), '2 checks out of date');
  assert.deepEqual(words(passes('cargo test'), writes('src/b.rs'), passes('cargo clippy')), [
    ['cargo test', 'Passed', 'Files changed after this ran: b.rs'], ['cargo clippy', 'Passed'],
  ]);
  assert.equal(line(passes('cargo test'), writes('src/b.rs'), passes('cargo clippy')), '1 check passed, 1 out of date');
  assert.equal(line(fails('cargo test'), edits('src/a.rs')), '1 check failed, then files changed');
  // A message to another agent, a plan and a scratch file are no part of the project; neither is an edit that failed.
  assert.equal(line(passes('cargo test'), writes('agent://Main'), writes('local://plan.md'), writes('/tmp/x.py'), call('write', { path: 'a.ts' }, { output: 'No such folder', isError: true })), '1 check passed');
  // A command that changes files counts too, but nobody saw whether it did.
  assert.deepEqual(words(passes('cargo test'), passes("sed -i 's/a/b/' src/a.rs")), [['cargo test', 'Passed', 'Files may have changed after this ran: a.rs']]);
  assert.equal(line(passes('cargo test'), passes('cargo fmt')), '1 check out of date');
  assert.equal(line(passes('cargo fmt && cargo test')), '1 check passed');
  assert.equal(line(passes('cargo test'), passes('git status && cargo build > /tmp/log.txt')), '2 checks passed');
});

test('a result that a pipe or a later command hides is unknown, unless omp saw it', () => {
  assert.deepEqual(words(passes('cargo test 2>&1 | tail -5')), [['cargo test', 'Result unknown: a pipe hid it']]);
  assert.equal(line(passes('cargo test 2>&1 | tail -5')), '1 check ran, result unknown');
  assert.deepEqual(words(passes('cargo test; echo "exit $?"')), [['cargo test', 'Result unknown: a later command hid it']]);
  assert.equal(line(passes('cargo test || true'), passes('npm test & sleep 1'), passes('if cargo clippy; then echo fine; fi')), '3 checks ran, result unknown');
  // What the shell itself makes certain is not unknown.
  assert.equal(line(passes('set -o pipefail; cargo test | tail -5')), '1 check passed');
  assert.equal(line(passes('cargo fmt --check && cargo test && echo done')), '2 checks passed');
  assert.equal(line(passes('set -e\ncargo clippy\n(cd web && npm test) && echo done')), '2 checks passed');
  assert.deepEqual(words(fails('cd web && npm test')), [['npm test', 'Failed · exit 1']]);
  assert.equal(line(fails('npm ci && npm test')), '1 check ran, result unknown');

  // omp traces each command of a script; the daemon keeps how they ended.
  assert.deepEqual(words(script('cargo test 2>&1 | tail -5; npm run lint || true', [['cargo test 2>&1', 101], ['tail -5', 0], ['npm run lint', 0]])), [
    ['cargo test', 'Failed · exit 101'], ['npm run lint', 'Passed'],
  ]);
  const stopped = call('bash', { command: 'npx tsc --noEmit && npm test' }, { details: { ...TIMES, exitCode: 2, commands: [['npx tsc --noEmit', 2], ['npm test', null]] }, isError: true });
  assert.deepEqual(words(stopped), [['npx tsc --noEmit', 'Failed · exit 2']], 'one that never ran is not among them');
});

test('a check that was cut short says nothing about the code', () => {
  assert.deepEqual(words(call('bash', { command: 'cargo test' }, { output: '[timed out after 300s]', details: { ...TIMES, timedOut: true }, isError: true })), [['cargo test', 'Did not finish · timed out']]);
  assert.deepEqual(words(fails('timeout 60 cargo test', 124)), [['cargo test', 'Did not finish · timed out']]);
  assert.equal(line(call('bash', { command: 'cargo test' }, { output: 'Compiling\n\n[aborted]', isError: true })), '1 check unfinished');
  assert.equal(line(call('bash', { command: 'cargo test' }, { output: 'Tool call denied by user: bash', isError: true })), '1 check unfinished');
  const [asked, started] = call('bash', { command: 'cargo test' });
  assert.equal(line([asked, started]), '1 check unfinished', 'the turn is over and no result came');
});

test('a check left in the background is still running until its own result is in', () => {
  const background = call('bash', { command: 'cargo test' }, {
    output: '[backgrounded as cargo-1, deadline 300s total; result arrives as follow-up; never poll]',
    details: { async: { state: 'running', jobId: 'cargo-1', type: 'bash' }, timeoutSeconds: 300 },
  });
  const id = background[0].message.content[0].id;
  const ended = (state, details) => ({ type: 'custom', customType: 'job_result', id: 'j1', timestamp: '2026-12-23T03:24:38.782Z', data: { toolCallId: id, toolName: 'bash',
    result: { content: text('test result: 3 failed\n\n[took 63.02s]'), details: { ...TIMES, ...details, async: { state, jobId: 'cargo-1', type: 'bash' } } } } });
  assert.equal(line(background), '1 check still running');
  assert.equal(line(background, edits('src/a.rs'), [ended('completed', { exitCode: 0 })]), '1 check out of date', 'it started before the edit');

  const failed = seen(background, [ended('failed', { exitCode: 101 })]).checks[0];
  assert.equal(checkWords(failed).result, 'Failed · exit 101');
  assert.match(failed.part.output, /3 failed/, 'and its output is the job’s');
  assert.equal(failed.part.endedAt, Date.parse('2026-12-23T03:24:38.782Z'));

  // The result comes on a later page than the call.
  const { messages } = entriesToTranscript(background), late = entriesToTranscript([ended('failed', { exitCode: 101 })]);
  assert.equal(checksLine(turnChecks(applyToolResults(messages, late.orphanResults).messages)).text, '1 check failed');
});

test('a turn that changed code and checked nothing says so, any other says nothing', () => {
  assert.equal(line(edits('src/a.rs')), 'No checks ran');
  assert.equal(line(passes("sed -i 's/a/b/' src/a.rs")), 'No checks ran');
  assert.equal(line(passes('ls'), call('read', { path: 'src/a.rs' })), null);
  assert.equal(line(edits('README.md')), null, 'prose has no tests');
  assert.equal(line(writes('out/report.html')), null);
  // An agent it started keeps its own transcript. Its checks are neither claimed nor denied here.
  const task = call('task', { agent: 'task', tasks: [{ name: 'Tests', task: 'Run cargo test and fix what fails' }] }, { output: 'started', details: { progress: [{ id: 'Tests', status: 'completed' }] } });
  assert.equal(line(edits('src/a.rs'), task), 'No checks ran in this chat');
  assert.equal(line(task), null);
  // Nor is a check that a piece of code ran.
  assert.deepEqual(words(edits('src/a.rs'), call('eval', { language: 'py', code: 'print(sh("npm test -- a", timeout=300))' }, { output: 'ok' })), [['npm test -- a', 'Result unknown: the code that ran it did not report it']]);
});

test('files are looked for only while something ran that can make them', () => {
  const makes = (entries) => mayMakeFiles(entriesToUiMessages(entries)[0].parts[0]);
  for (const command of ['python report.py', 'node scripts/chart.mjs', "python3 - <<'E'\nx\nE", 'npm run chart', 'ls > out/list.csv', 'cargo test && ./plot.sh']) assert.equal(makes(passes(command)), true, command);
  for (const command of ['ls -la', 'cat a | grep b', 'cargo test 2>&1 | tail', 'npm install', 'git checkout main && python report.py', 'git status', 'npm test > /tmp/log']) assert.equal(makes(passes(command)), false, command);
  // One in the background is still writing them until its own result is in.
  const [asked, , moved] = call('bash', { command: 'python render.py' }, { output: '[backgrounded as python-1]', details: { async: { state: 'running', jobId: 'python-1', type: 'bash' } } });
  assert.equal(makes([asked, moved]), false);
  assert.equal(makes([asked, moved, { type: 'custom', customType: 'job_result', id: 'j', data: { toolCallId: asked.message.content[0].id, toolName: 'bash', result: { content: text('ok'), details: { exitCode: 0, async: { state: 'completed', jobId: 'python-1', type: 'bash' } } } } }]), true);
  assert.equal(makes(call('eval', { language: 'py', code: 'plt.savefig("a.png")' })), true);
  assert.equal(makes(call('read', { path: 'a.png' })), false);
});
