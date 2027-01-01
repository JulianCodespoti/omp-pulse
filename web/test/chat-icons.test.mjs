import assert from 'node:assert/strict';
import test from 'node:test';
import { importBundled } from './support/bundle-module.mjs';

const { chatIcons, chatLabel, assignIcons, parseIcons, rememberIcons, chatBadge, findIcons } = await importBundled('web/src/app/nav/chat-icons.ts');
const chat = (id, title, cwd = '/work/omp-pulse') => ({ id, row: { path: `/${id}`, title, cwd } });
const names = items => items.map(item => item?.icon.name);
const saved = items => rememberIcons({}, items);

test('icons come from the task before the shared project, even without Director, a model or message text', () => {
  const tasks = ['Set landing air con vane downwards', 'Automate financial tracking', 'Fix Director chat errors',
    'Plan rollout', 'Improve home screen', 'Diagnose RPC failure', 'Overhaul the desktop shell', 'Speed up file uploads'];
  const items = assignIcons(tasks.map((title, i) => chat(String(i), title)), {}, []);
  assert.deepEqual(names(items), ['Air', 'Money', 'Chat', 'Plan', 'Home', 'RPC', 'Desk', 'Files']);
  assert.deepEqual(names(assignIcons(['authentication', 'performance', 'navigation', 'notifications'].map((task, i) =>
    chat(String(i), `Pulse ${task}`)), {}, [])), ['Auth', 'Speed', 'Nav', 'Bell']);
  assert.equal(assignIcons([chat('a', 'Routine maintenance', '/dev/calendar')], {}, [])[0].icon.name, 'Cal');
  assert.equal(assignIcons([chat('a', '\uf120 Investigate timeout')], {}, [])[0].icon.name, 'RPC');
});

test('tab labels use title words even if several chats suggest the same icon', () => {
  const titles = ['Assess Atlas training', 'Assess Orion training', 'Fix calendar notifications'];
  assert.deepEqual(titles.map(chatLabel), ['Atlas', 'Orion', 'calendar']);
  assert.equal(assignIcons([chat('a', titles[0])], {}, [])[0].icon.name, 'Learn');
  assert.equal(assignIcons([chat('b', 'Workout training')], {}, [])[0].icon.name, 'Fit');
  assert.equal(chatLabel('Fix the Atlassian app'), 'Atlassian');
  assert.equal(chatLabel('Worker 4'), 'Work4');
  assert.equal(chatLabel('New chat'), 'New');
});

test('the picker recognises title aliases and phrases as well as icon names', () => {
  assert.ok(findIcons('  Air Con ').includes('Air'));
  assert.ok(findIcons('thermostat').includes('Air'));
  assert.ok(findIcons('Desk').includes('Desk'));
  assert.equal(findIcons('').length, Object.keys(chatIcons).length);
  assert.deepEqual(findIcons('not-a-chat-icon'), []);
});

test('an untitled chat keeps its placeholder when a new chat in the same project arrives before it', () => {
  const first = chat('a', 'Untitled session', '/dev/calendar');
  const next = chat('b', 'Untitled session', '/dev/calendar');
  const book = saved(assignIcons([null, first], {}, []));
  const [other, original] = assignIcons([next, first], book, [null, 'a']);
  assert.equal(original.icon.name, 'Cal');
  assert.notEqual(other.icon.name, original.icon.name);
});

test('the dock uses another cue from the same task before an unrelated fallback drawing', () => {
  const titles = ['Fix double retries', 'Clean up feature flags', 'Registry clean-up', 'Chat search', 'Chat keyboard', 'Chat notifications'];
  const rows = assignIcons(titles.map((title, i) => chat(String(i), title)), {}, []);
  assert.deepEqual(names(rows), ['Retry', 'Flag', 'Clean', 'Chat', 'Keys', 'Bell']);
});

test('all visible slots have distinct glyphs, including duplicate titles, gaps, foreign computers and missing metadata', () => {
  for (let offset = 0; offset < 150; offset++) {
    const rows = Array.from({ length: 8 }, (_, i) => chat((offset * 9 + i).toString(36),
      [undefined, 'Untitled session', 'Chat', 'Unknown', '🧭', '修复服务器'][offset % 6], ''));
    const initial = assignIcons(rows, {}, []);
    assert.equal(new Set(names(initial).map(name => chatIcons[name][0])).size, 8);
    assert.deepEqual(names(initial), names(assignIcons(rows, {}, [])));
    const book = parseIcons(JSON.parse(JSON.stringify(saved(initial))));
    const slots = rows.map(row => row.id);
    const changed = rows.map(item => ({ ...item, row: { ...item.row, now: { step: 'Changed' } }, state: 'working' }));
    assert.deepEqual(names(assignIcons(changed.toReversed(), book, slots)), names(initial).reverse());
    const newcomer = chat('new', 'Chat');
    const replaced = assignIcons([newcomer, ...rows.slice(1)], book, slots);
    assert.equal(new Set(names(replaced)).size, 8);
    assert.deepEqual(names(replaced).slice(1), names(initial).slice(1));
    assert.deepEqual(names(assignIcons([null, ...rows.slice(1)], book, slots)), [undefined, ...names(initial).slice(1)]);
  }
});

test('a title arriving late promotes a placeholder once, then activity and renames cannot move the icon', () => {
  const placeholder = saved(assignIcons([chat('a', 'omp-pulse')], {}, []));
  const titled = assignIcons([chat('a', 'Fix the printer queue')], placeholder, ['a']);
  assert.equal(titled[0].icon.name, 'Print');
  const book = saved(titled);
  const renamed = assignIcons([chat('a', 'Update the calendar')], book, ['a']);
  assert.equal(renamed[0].icon.name, 'Print');
  assert.equal(rememberIcons(book, renamed), book, 'streaming refreshes must not rewrite preferences');
});

test('a manual preference survives a temporary collision and no raw title, path or unknown SVG is persisted', () => {
  const choices = { a: {name: 'Cal', custom: 'Cal'}, b: {name: 'Cal', custom: 'Cal'} };
  const items = assignIcons([chat('a', 'Personal tasks'), chat('b', 'Calendar')], choices, ['b']);
  assert.equal(items[1].icon.name, 'Cal');
  assert.notEqual(items[0].icon.name, 'Cal');
  const book = saved(items);
  assert.equal(assignIcons([chat('a', 'Personal tasks')], book, [])[0].icon.name, 'Cal');
  assert.doesNotMatch(JSON.stringify(book), /Personal|tasks|work|pulse/);
  assert.deepEqual(parseIcons({a:{name:'<svg>'},b:null,c:{name:'constructor'},d:{name:'Chat', custom:'<svg>', title:'secret'}}), { d:{name:'Chat'} });
  assert.deepEqual(parseIcons(null), {});
  assert.deepEqual(parseIcons({ '/private': {name:'RPC'} }), {});
});

test('history stays bounded as new chats arrive, without dropping current or customised icons', () => {
  let book = {pin: { name: 'RPC', custom: 'RPC' }};
  for (let i = 0; i < 400; i++) {
    const items = assignIcons([chat('a', 'Auth'), chat(`r${i}`, 'Calendar')], book, ['a']);
    book = rememberIcons(book, items);
    assert.equal(book.a.name, 'Auth');
    assert.equal(book.pin.custom, 'RPC');
    assert.equal(book[`r${i}`].name, 'Cal');
    assert.ok(Object.keys(book).length <= 256);
  }
});

test('the badge never claims a stale, running or idle turn finished without evidence', () => {
  const done = {lastTurnOutcome:'completed'};
  assert.equal(chatBadge(done, 'working', 'update'), 'working');
  assert.equal(chatBadge(done, 'needs-you', 'same'), 'ask');
  assert.equal(chatBadge(done, 'idle', 'stale'), null);
  assert.equal(chatBadge(done, 'unread', 'reply'), 'done');
  assert.equal(chatBadge(done, 'idle', 'same'), 'done');
  assert.equal(chatBadge({...done, snippet:{role:'user'}}, 'idle', 'first'), null);
  assert.equal(chatBadge({}, 'idle', 'stopped'), 'stopped');
  assert.equal(chatBadge({}, 'on-computer', 'first'), null);
  assert.equal(chatBadge({}, 'unread', 'reply'), 'unread');
});
