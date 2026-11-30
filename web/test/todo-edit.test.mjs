import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTodoEdit, todoActionLabel, todoActions } from '../src/app/tools/todo-edit.ts';

const board = () => [
  {
    name: 'Build', tasks: [
      { content: 'Write parser', status: 'completed' },
      { content: 'Wire the sheet', status: 'in_progress' },
      { content: 'Add tests', status: 'pending' },
    ]
  },
  { name: 'Ship', tasks: [{ content: 'Release notes', status: 'pending' }] },
];
const statuses = (phases) => phases.flatMap((p) => p.tasks.map((t) => `${t.content}:${t.status}`));
const edit = (phases, action, ...selection) => applyTodoEdit(phases, { action, selection });
const target = (phase, task, content) => ({ phase, task, content });
const append = (phases, content) => applyTodoEdit(phases, { action: 'append', content }).phases;

test('each state offers only the moves omp can make from it', () => {
  assert.deepEqual(todoActions('pending'), ['start', 'done', 'drop', 'rm']);
  assert.deepEqual(todoActions('blocked'), ['start', 'done', 'drop', 'rm']);
  assert.deepEqual(todoActions('in_progress'), ['done', 'drop', 'rm']);
  assert.deepEqual(todoActions('completed'), ['start', 'rm']);
  assert.deepEqual(todoActions('abandoned'), ['start', 'rm']);
  assert.equal(todoActionLabel('start', 'completed'), 'Reopen');
  assert.equal(todoActionLabel('start', 'pending'), 'Start');
  assert.equal(todoActionLabel('rm', 'pending'), 'Remove');
});

test('start moves the single in-progress slot to the chosen task', () => {
  const { phases: next } = edit(board(), 'start', target(1, 0, 'Release notes'));
  assert.deepEqual(statuses(next), ['Write parser:completed', 'Wire the sheet:pending', 'Add tests:pending', 'Release notes:in_progress']);
});

test('finishing or dropping the current task starts the next pending one, as omp does', () => {
  const { phases: done } = edit(board(), 'done', target(0, 1, 'Wire the sheet'));
  assert.deepEqual(statuses(done), ['Write parser:completed', 'Wire the sheet:completed', 'Add tests:in_progress', 'Release notes:pending']);
  const { phases: dropped } = edit(board(), 'drop', target(0, 1, 'Wire the sheet'));
  assert.deepEqual(statuses(dropped), ['Write parser:completed', 'Wire the sheet:abandoned', 'Add tests:in_progress', 'Release notes:pending']);
  const { phases: reopened } = edit(done, 'start', target(0, 0, 'Write parser'));
  assert.deepEqual(statuses(reopened), ['Write parser:in_progress', 'Wire the sheet:completed', 'Add tests:pending', 'Release notes:pending']);
});

test('remove deletes the row and never touches the input board', () => {
  const before = board();
  const { phases: next } = edit(before, 'rm', target(0, 1, 'Wire the sheet'));
  assert.deepEqual(statuses(next), ['Write parser:completed', 'Add tests:in_progress', 'Release notes:pending']);
  assert.deepEqual(before, board());
  assert.equal(edit(before, 'done', target(5, 0, 'Unknown')).ok, false);
});

test('append adds a pending task to the last phase, or a Todos phase on an empty board', () => {
  const next = append(board(), '  check   the  docs ');
  assert.deepEqual(next[1].tasks.at(-1), { content: 'Check the docs', status: 'pending' });
  assert.deepEqual(append([], 'first'), [{ name: 'Todos', tasks: [{ content: 'First', status: 'pending' }] }]);
  assert.deepEqual(append(board(), '   '), board());
});

test('batch edits validate every target before mutating and normalise active work once', () => {
  const phases = board();
  const selection = [target(0, 1, 'Wire the sheet'), target(0, 2, 'Add tests')];
  for (const [action, expected] of [
    ['done', ['Write parser:completed', 'Wire the sheet:completed', 'Add tests:completed', 'Release notes:in_progress']],
    ['drop', ['Write parser:completed', 'Wire the sheet:abandoned', 'Add tests:abandoned', 'Release notes:in_progress']],
    ['rm', ['Write parser:completed', 'Release notes:in_progress']],
  ]) {
    const changed = edit(phases, action, ...selection);
    assert.equal(changed.ok, true);
    assert.deepEqual(statuses(changed.phases), expected);
    const stale = edit(phases, action, selection[0], target(0, 2, 'Old task'));
    assert.equal(stale.ok, false);
    assert.match(stale.error, /changed/);
    assert.deepEqual(phases, board());
  }
  assert.equal(edit(phases, 'start', ...selection).ok, false);
});

test('task selection refuses duplicate case-insensitive names across phases without changing either row', () => {
  const phases = board();
  phases[1].tasks.push({ content: 'ADD TESTS', status: 'pending' });
  const before = structuredClone(phases);
  assert.match(edit(phases, 'done', target(1, 1, 'ADD TESTS')).error, /Several tasks/);
  assert.match(edit(phases, 'rm', target(1, 0, 'Release notes'), target(0, 2, 'Add tests')).error, /Several tasks/);
  assert.deepEqual(phases, before);
  assert.equal(edit(phases, 'done', target(1, 0, 'Release notes')).ok, true);
  assert.equal(edit(phases, 'done', target(1, 0, 'Add tests')).ok, false);
});

test('blank and whitespace-padded task names cannot become whole-board or fuzzy actions', () => {
  for (const content of ['', '  ', ' Add tests ']) {
    const phases = [{ name: 'Build', tasks: [{ content, status: 'pending' }] }];
    assert.match(edit(phases, 'rm', target(0, 0, content)).error, /cannot be selected exactly/);
  }
});
