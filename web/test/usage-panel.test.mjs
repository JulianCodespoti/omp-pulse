import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h, act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {CommandResultSheet} from ${JSON.stringify(resolve(root, 'web/src/app/commands/CommandResultSheet.tsx'))};
import {formatCommandResult} from ${JSON.stringify(resolve(root, 'web/src/app/commands/format-result.ts'))};
import {plansByProvider, timeLeft} from ${JSON.stringify(resolve(root, 'web/src/domain/plan-limits.ts'))};
import {sessionUsageReport} from ${JSON.stringify(resolve(root, 'web/src/domain/session-stats.ts'))};
window.fixture = {act, formatCommandResult, plansByProvider, timeLeft, sessionUsageReport,
  mount(props){const r=createRoot(document.getElementById('root'));r.render(h(CommandResultSheet,props));return r;}};
`);

const STATS = {
  userMessages: 34, assistantMessages: 51, toolCalls: 12, totalMessages: 97,
  tokens: { input: 412000, output: 38200, cacheRead: 1900000, cacheWrite: 96000, total: 2446200 },
  cost: 4.82, contextUsage: { tokens: 68000, contextWindow: 200000, percent: 34 },
};
const HOUR = 3_600_000, soon = (hours) => Date.now() + hours * HOUR + 30_000;
const limit = (label, percent, extra) => ({ label, percent, expires: false, notes: [], ...extra });
const PLANS = [
  { provider: 'anthropic', account: 'me@example.com', notes: [], savedResets: { count: 1, expiresAt: new Date(soon(50)).toISOString() },
    limits: [limit('Claude 5 Hour', 2, { window: '5 Hour', endsAt: soon(4) }), limit('Claude 7 Day', 41, { window: '7 Day', endsAt: soon(76) })] },
  { provider: 'github-copilot', notes: ['Billing is delayed'], limits: [limit('AI Credits', 19.522, { window: 'Monthly', amount: { used: 9761, limit: 50000, unit: 'credits' } })] },
  { provider: 'kiro', notes: [], limits: [limit('Bonus credits', 12.5, { endsAt: soon(72), expires: true, amount: { used: 1.25, unit: 'credits' }, notes: ['Overage charges: $0.10'] })] },
];

async function fixture(t, props) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.HTMLElement.prototype.scrollIntoView = () => { };
  w.Element.prototype.getAnimations = () => [];
  let mounted;
  await act(async () => { mounted = w.fixture.mount({ onOpenChange() { }, ...props }); });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const q = (id) => w.document.querySelector(`[data-testid="${id}"]`);
  return { w, act, q, all: (id) => [...w.document.querySelectorAll(`[data-testid="${id}"]`)], text: () => w.document.body.textContent };
}
// The Pulse envelope sessionUsageReport builds: native stats plus whole-file spend.
async function open(t, { spend = 12, stats = STATS, limits, props } = {}) {
  const data = { kind: 'pulse-session-usage', stats, ...(spend === undefined ? {} : { sessionSpend: spend }) };
  return fixture(t, { result: { command: '/usage', title: 'Usage', ok: true, provenance: 'live', data, limits }, ...props });
}

test('one cost figure: the whole conversation, with the current context only as a footnote when it differs', async (t) => {
  const dom = createDomFixture(code);
  t.after(() => dom.close());
  const { formatCommandResult: format, sessionUsageReport: report } = dom.window.fixture;
  const cost = (spend, context) => JSON.parse(JSON.stringify(format('/usage', report({ ...STATS, cost: context }, spend)).usage.cost));
  assert.deepEqual(cost(12, 3), { value: '$12.00', scope: 'Whole conversation. $3.00 of it is in the current context.' });
  // The file tally lags a live turn: a smaller tally than the active context is stale, never the headline.
  assert.deepEqual(cost(0, 4.82), { value: '$4.82', scope: 'Whole conversation.' });
  assert.deepEqual(cost(undefined, 1.5), { value: '$1.50', scope: 'Current context only' });
  assert.equal(cost(undefined, undefined).value, 'Not available');
  assert.equal(cost(0, undefined).value, '$0.00', 'a known zero is not unknown');
  const f = await open(t, { spend: 12, stats: { ...STATS, cost: 3 } });
  assert.equal(f.all('usage-cost').length, 1);
  assert.match(f.q('usage-cost').textContent, /Cost/);
  assert.match(f.q('usage-cost').textContent, /\$12\.00/);
  assert.ok(!/Session spend|Current context cost/.test(f.text()), 'the old two-figure jargon is gone');
  assert.equal(f.q('usage-ai-credits'), null, 'older providers report no AI credits');
  assert.equal(f.q('usage-context').getAttribute('aria-valuenow'), '34');
});

test('AI credits stay separate from money and disclose missing charges', async (t) => {
  const f = await open(t, { stats: { ...STATS, aiu: { nano: 1_250_000_000, unknownCalls: 1 } } });
  assert.match(f.q('usage-ai-credits').textContent, /AI credits.*Includes subagents\. 1 call did not report a charge\..*At least 1\.25/);
  assert.match(f.q('usage-cost').textContent, /\$12\.00/);
  const credits = (nano, unknownCalls) => f.w.fixture.formatCommandResult('/usage', { cost: 0, aiu: { nano, unknownCalls } }).usage.aiCredits;
  assert.equal(credits(1, 0).value, '0.000000001');
  assert.equal(credits(0, 0).value, '0');
  assert.equal(credits(0, 2).value, 'Not reported');
  assert.match(credits(0, 2).scope, /2 calls did not report/);
  assert.equal(credits(-1, 0), undefined);
  assert.equal(credits(1, -1), undefined);
});

test('each limit is a meter under its provider and account, with its amount and when it comes back', async (t) => {
  const f = await open(t, { limits: { plans: PLANS } });
  const meters = f.all('usage-limit');
  assert.deepEqual(meters.map((m) => m.getAttribute('aria-label')), [
    'Anthropic Claude 5 Hour: 2% used', 'Anthropic Claude 7 Day: 41% used', 'GitHub Copilot AI Credits, monthly: 20% used', 'Kiro Bonus credits: 13% used',
  ]);
  assert.equal(f.text().split('me@example.com').length - 1, 1, 'the account appears once, not once per limit');
  assert.match(meters[1].textContent, /Resets in 3d 4h/);
  assert.match(meters[2].textContent, /9,761 of 50,000 credits used/);
  assert.match(meters[3].textContent, /Expires in 3d.*1\.25 credits used.*Overage charges: \$0\.10/s);
  assert.match(f.q('usage-saved-resets').textContent, /^1 saved reset, expires in 2d 2h\./);
  assert.match(f.q('usage-limits').textContent, /Billing is delayed/);
  // Plan limits sit between the conversation summary and the dense details.
  const order = ['usage-summary', 'usage-limits', 'usage-details'].map((id) => f.q(id));
  assert.ok(order.every(Boolean));
  assert.ok(order[0].compareDocumentPosition(order[1]) & 4, 'limits follow the summary');
  assert.ok(order[1].compareDocumentPosition(order[2]) & 4, 'details follow the limits');
  assert.equal(f.q('usage-details').querySelectorAll('dt').length > 4, true, 'counts are a dense grid, not full rows');
});

test('two accounts of one provider share its heading, and a limit that has passed names no time', async (t) => {
  const dom = createDomFixture(code);
  t.after(() => dom.close());
  const { plansByProvider: group, timeLeft } = dom.window.fixture;
  const of = (provider, account) => ({ provider, account, limits: [], notes: [] });
  const groups = group([of('a', '1'), of('b', '2'), of('a', '3')]);
  assert.deepEqual(JSON.parse(JSON.stringify(groups.map(([name, plans]) => [name, plans.map((p) => p.account)]))), [['a', ['1', '3']], ['b', ['2']]]);
  assert.deepEqual([-1, 0, 20_000, 12 * 60_000, 4 * HOUR + 31 * 60_000, 48 * HOUR].map((left) => timeLeft(left, 0)), [null, null, '1m', '12m', '4h 31m', '2d']);
});

test('an account on a plain API key is told there are no plan limits', async (t) => {
  const f = await open(t, { limits: { plans: [] } });
  assert.match(f.q('usage-limits').textContent, /No plan limits reported/);
});

test('limits loading draws meter-shaped skeletons and keeps the conversation facts', async (t) => {
  const f = await open(t, { limits: 'loading' });
  assert.ok(f.q('usage-limits-loading'));
  assert.match(f.text(), /Checking provider limits/);
  assert.ok(f.q('usage-summary') && f.q('usage-details'));
});

test('a limits failure is a Retry notice inside the limits group only', async (t) => {
  let retried = 0;
  const f = await open(t, { limits: { error: 'Your computer didn’t answer.' }, props: { onRetryLimits: () => { retried++; } } });
  assert.ok(f.q('usage-limits-error'));
  assert.match(f.q('usage-limits-error').textContent, /didn’t answer/);
  assert.ok(f.q('usage-summary') && f.q('usage-details'), 'session facts still show');
  const retry = [...f.q('usage-limits-error').querySelectorAll('button')].find((b) => /Retry/.test(b.textContent));
  assert.ok(retry);
  await f.act(async () => retry.click());
  assert.equal(retried, 1);
});

