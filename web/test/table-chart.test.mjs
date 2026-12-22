import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFigure, planTableChart } from '../src/domain/table-chart.ts';

const figure = (value, dimension) => ({ value, dimension });

test('figures keep their unit and size; anything else is not a figure', () => {
  assert.deepEqual(parseFigure('1.2s'), figure(1200, 'time'));
  assert.deepEqual(parseFigure('5m'), figure(300000, 'time'));
  assert.deepEqual(parseFigure('$5m'), figure(5e6, 'currency:$'));
  assert.deepEqual(parseFigure('−4%'), figure(-4, 'percent'));
  assert.deepEqual(parseFigure('1,234'), figure(1234, 'count'));
  assert.deepEqual(parseFigure('61 ms (was 240)'), figure(61, 'time'));
  assert.deepEqual(parseFigure('15/20'), figure(0.75, 'score'));
  for (const text of ['v2', '2026-01-02', '10:42', '4 of 5', 'about 5 or so', '3.05–9.62%', '5/0']) assert.equal(parseFigure(text), null, text);
});

test('one unit shares a scale; different units get their own', () => {
  const chart = planTableChart(['Model', 'Cost', 'Latency'], [['A', '$1.20', '3.2 s'], ['B', '$0.40', '900 ms'], ['C', '$9', '8 s']]);
  assert.deepEqual(chart.panels.map(panel => panel.series), [['Cost'], ['Latency']]);
  assert.equal(chart.panels[1].rows[1].max, 8000, 'seconds and milliseconds compare');
  assert.equal(chart.panels[1].rows[1].bars[0].text, '900 ms', 'shown as written');
  assert.equal(chart.complete, true);
});

test('before and after rows in different units each scale to themselves', () => {
  const chart = planTableChart(['Metric', 'Before', 'After'], [['Latency', '240 ms', '61 ms'], ['Memory', '512 MB', '190 MB']]);
  assert.deepEqual(chart.panels[0].rows.map(row => row.max), [240, 512e6]);
});

test('a chart that drops a column says so; a total never dwarfs its parts', () => {
  const chart = planTableChart(['Step', 'Time', 'Note'], [['Read', '31 ms', 'disk'], ['Rank', '18 ms', 'cpu'], ['Trim', '12 ms', 'cpu'], ['Total', '61 ms', '']]);
  assert.equal(chart.complete, false);
  assert.equal(chart.panels[0].rows[0].max, 31);
  assert.equal(chart.panels[0].rows[3].summary, true);
});

test('tables that read better as tables stay tables', () => {
  const none = (header, rows) => assert.equal(planTableChart(header, rows), null);
  none(['Option', 'Cost'], [['Local', '$0'], ['Cloud', '$20']]);
  none(['PR', 'Title'], [['#1', 'a'], ['#2', 'b'], ['#3', 'c']]);
  none(['Event', 'Year'], [['a', '2019'], ['b', '2022'], ['c', '2026']]);
  none(['Name', 'Count'], [['a', '2'], ['b', '3'], ['c', '5']]);
  none(['Run', 'Score'], [['a', '99.1%'], ['b', '99.2%'], ['c', '99.4%']]);
  none(['File', 'Lines'], [['a.ts', '10'], ['a.ts', '200'], ['b.ts', '90']]);
  none(['A', 'B'], []);
});

test('negative values keep zero inside the scale', () => {
  const [row] = planTableChart(['Name', 'Change'], [['a', '-12%'], ['b', '+30%'], ['c', '4%']]).panels[0].rows;
  assert.deepEqual([row.min, row.max], [-12, 30]);
});
