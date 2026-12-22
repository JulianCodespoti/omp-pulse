import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRichBlocks, parseStat, parseStep, richItems } from '../src/domain/rich-blocks.ts';

const block = (name, title, body, closed = true) => ({ kind: 'block', name, title, body, closed });

test('same-length and longer fences both nest members inside their group', () => {
  const members = [block('card', 'A', 'one'), block('card', 'B', 'two')];
  assert.deepEqual(parseRichBlocks(':::cards\n:::card A\none\n:::\n:::card B\ntwo\n:::\n:::\nafter'), [
    { kind: 'group', name: 'cards', loose: false, members }, { kind: 'markdown', text: 'after' },
  ]);
  assert.deepEqual(parseRichBlocks('::::cards\n:::card A\none\n:::\n:::card B\ntwo\n:::\n::::'), [
    { kind: 'group', name: 'cards', loose: false, members },
  ]);
});

test('members written without their group still form one', () => {
  assert.deepEqual(parseRichBlocks(':::tab A\n1\n:::\n\n:::tab B\n2\n:::'), [
    { kind: 'group', name: 'tabs', loose: true, members: [block('tab', 'A', '1'), block('tab', 'B', '2')] },
  ]);
});

test('markers inside code, unknown names and prose colons stay Markdown', () => {
  for (const text of ['```\n:::note\n```', ':::custom x\ny\n:::', 'Use std::env and a ::: b']) {
    assert.deepEqual(parseRichBlocks(text), [{ kind: 'markdown', text }]);
  }
  const [note] = parseRichBlocks(':::note\n```md\n:::\n```\nend\n:::');
  assert.equal(note.body, '```md\n:::\n```\nend');
});

test('a block opened as a list item, as models sometimes write, is still a block', () => {
  assert.deepEqual(parseRichBlocks('- :::steps\n  - ✓ Unit\n  - ✗ E2E\n  :::\nEnd'), [
    block('steps', '', '- ✓ Unit\n- ✗ E2E'), { kind: 'markdown', text: 'End' },
  ]);
});

test('GitHub callouts take only their own quote', () => {
  assert.deepEqual(parseRichBlocks('> [!WARNING] Careful\n> a\n\n> plain quote'), [
    block('warning', 'Careful', 'a'), { kind: 'markdown', text: '\n> plain quote' },
  ]);
});

test('while a reply arrives, a half-typed marker never shows and an open block already draws', () => {
  assert.deepEqual(parseRichBlocks('Hi\n:::warn', true), [{ kind: 'markdown', text: 'Hi' }]);
  assert.deepEqual(parseRichBlocks('Hi\n::', true), [{ kind: 'markdown', text: 'Hi' }]);
  assert.deepEqual(parseRichBlocks(':::warning Before\nRerun\n::', true), [block('warning', 'Before', 'Rerun', false)]);
});

test('steps and stats read their marks, figures and continuation lines', () => {
  assert.deepEqual(richItems('- ✓ a\n- ✗ b\n  more\n- c').map(parseStep), [
    { state: 'done', text: 'a' }, { state: 'failed', text: 'b\nmore' }, { state: null, text: 'c' },
  ]);
  assert.equal(richItems('Not a list\n- a'), null);
  assert.equal(richItems('Just a sentence.'), null);
  assert.deepEqual(richItems('240 → 61 ms · latency\n14 → 2 · errors'), ['240 → 61 ms · latency', '14 → 2 · errors'], 'bullets left out');
  assert.deepEqual(parseStat('240 → 61 ms · latency'), { value: '61 ms', before: '240 ms', label: 'latency' });
  assert.equal(parseStat('14 → 2 · errors').before, '14');
  assert.equal(parseStat('$3 → $2 · cost').before, '$3');
  assert.equal(parseStat('240 → 61 (4× faster) · ms').before, '240');
  assert.deepEqual(parseStat('3 GB'), { value: '3 GB', before: '', label: '' });
});
