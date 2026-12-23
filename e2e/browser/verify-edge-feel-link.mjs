#!/usr/bin/env node
// Pins the measured UX defects of a computer that goes away: the dead link
// stayed invisible for 75 s and its indicator remounted nine times in 40 s.
// No model calls: Send occurs under SIGSTOP, followed by SIGKILL (never
// SIGCONT), so the prompt cannot be processed.
// Run through e2e/with-test-daemon.sh. Exit code = number of failed checks.
import { check, failed, onPhone } from '../lib/edge-feel.mjs';

const PID = Number(process.env.OMP_PULSE_TEST_DAEMON_PID);
if (!Number.isInteger(PID) || PID <= 1) { console.error('run through e2e/with-test-daemon.sh'); process.exit(2); }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

let stopped = false;
try {
  await onPhone(async ({ page, cdp, showList, openChat }) => {
    let dials = [];
    await cdp.send('Network.enable');
    cdp.on('Network.webSocketCreated', ({ url }) => { if (new URL(url).pathname === '/ws') dials.push(Date.now()); });
    await showList();
    const readAhead = page.waitForResponse(response => /\/api\/history\?.*\bbefore=/.test(response.url()));
    await openChat();
    await page.waitForSelector('.chat-scroll [data-testid="chat-message"]');
    // Idle: a request that is under way when the link dies would give it away. The last is the page read ahead.
    await readAhead;
    await wait(300);

    process.kill(PID, 'SIGSTOP'); stopped = true;
    // The daemon speaks every 20 s, and 25 s of silence is what the app gets suspicious of (SUSPICIOUS_SILENCE_MS in
    // chat-socket.ts). Dead just before it was to speak again: 18 of those 20 s have passed by the phone's clock.
    const SILENT = 18000;
    await page.evaluate(silent => { const now = Date.now; Date.now = () => now() + silent; }, SILENT);
    const start = Date.now() - SILENT;
    let dead = false;
    while (Date.now() - start < 40000) {
      dead = await page.evaluate(() => ['unreachable', 'offline'].includes(document.querySelector('[data-testid="chat-offline-hint"]')?.dataset.link));
      if (dead) break; await wait(100);
    }
    check('3 dead idle link shows', dead, `detected=${dead} elapsed=${Date.now() - start}ms`);
    await page.tap('[data-testid="composer-input"]');
    await page.keyboard.type('edge feel message typed while the link is dead');
    await page.tap('button[aria-label="Send"]');
    const sent = Date.now(); let status = '';
    while (Date.now() - sent < 15000) {
      status = await page.evaluate(() => [...document.querySelectorAll('[data-user-turn]')].at(-1)?.querySelector('[data-testid="send-status"]')?.textContent?.trim() || '');
      if (status === 'Waiting for connection') break; await wait(100);
    }
    check('4 dead-link send explains its wait', status === 'Waiting for connection', `status=${JSON.stringify(status)} elapsed=${Date.now() - sent}ms`);
    dials = [];
    process.kill(PID, 'SIGKILL'); stopped = false;
    await page.evaluate(() => { const pill = document.querySelector('[data-testid="chat-offline-hint"]'); if (pill) pill.__edgeIdentity = true; });
    const steadyStart = Date.now(); let samples = 0; let missing = 0; let replaced = 0;
    // Each time the chat's socket was dialled again the indicator went and came back. The dials come after 1, 2, 4 and 8 s, a
    // fifth more or less (chat-socket.ts), so the fourth is there within 18 s; what a dial does shows within 2 s (LINK_GRACE_MS).
    while ((dials.length < 4 || Date.now() - dials[3] < 2500) && Date.now() - steadyStart < 30000) {
      const sample = await page.evaluate(() => { const pill = document.querySelector('[data-testid="chat-offline-hint"]'); return { present: !!pill, same: pill?.__edgeIdentity === true }; });
      samples++; if (!sample.present) missing++; else if (!sample.same) replaced++;
      await wait(50);
    }
    check('5 outage indicator stays mounted', dials.length >= 4 && missing === 0 && replaced === 0, `samples=${samples} missing=${missing} replaced=${replaced} dials=${dials.length} duration=${Date.now() - steadyStart}ms`);
  });
} finally {
  // Even an assertion/driver failure after STOP must never resume the prompt.
  if (stopped) { try { process.kill(PID, 'SIGKILL'); } catch {} }
}
process.exit(failed());
