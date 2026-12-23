#!/usr/bin/env node
// Pins the measured UX defects: opening travelled 5,546 px for 730–790 ms with
// Down flashing; history pulled back 795–964 px. Samples real frames and touch
// input. What a dead link did is verify-edge-feel-link.mjs. No model calls:
// fixtures only.
// Run through e2e/with-test-daemon.sh. Exit code = number of failed checks.
import { check, failed, onPhone } from '../lib/edge-feel.mjs';
import { until } from '../lib/wait.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

await onPhone(async ({ page, cdp, showList, openChat }) => {
  let delayHistory = false;
  let landed = 0;
  const holds = [];
  page.on('response', response => { if (response.url().includes('/api/history') && /[?&]before=/.test(response.url()) && response.ok()) landed++; });
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (delayHistory && request.url().includes('/api/history') && /[?&]before=/.test(request.url())) {
      const start = Date.now();
      setTimeout(() => { holds.push(Date.now() - start); request.continue().catch(() => {}); }, 800);
    } else request.continue().catch(() => {});
  });
  await showList();
  // Start before tapping; hidden OpenReveal frames are not painted transcript.
  // rAF runs before ResizeObserver's same-frame pin correction. Sample in its
  // following task so an intermediate pre-layout position is not called a paint.
  await page.evaluate(() => {
    window.__edgeFrames = []; window.__edgeRun = true;
    const tick = () => setTimeout(() => {
      if (!window.__edgeRun) return;
      const el = [...document.querySelectorAll('.chat-scroll')].at(-1);
      if (el && getComputedStyle(el).opacity !== '0' && el.querySelector('[data-testid="chat-message"]')) {
        window.__edgeFrames.push({ time: performance.now(), distance: el.scrollHeight - el.scrollTop - el.clientHeight, down: !!document.querySelector('[data-testid="jump-next"][aria-hidden="false"]') });
      }
      requestAnimationFrame(tick);
    }, 0); requestAnimationFrame(tick);
  });
  await openChat();
  await page.waitForFunction(() => window.__edgeFrames.length > 0 && window.__edgeFrames.at(-1).time - window.__edgeFrames[0].time >= 1500, { timeout: 20000 });
  const frames = await page.evaluate(() => { window.__edgeRun = false; return window.__edgeFrames; });
  const opening = frames.filter(frame => frame.time - frames[0].time <= 1500);
  const max = Math.max(...opening.map(frame => frame.distance));
  const flashes = opening.filter(frame => frame.down).length;
  check('1 opening does not travel or flash Down', frames[0].distance <= 16 && max <= 16 && flashes === 0 && frames.at(-1).time - frames[0].time >= 1500, `first=${frames[0].distance.toFixed(1)}px max=${max.toFixed(1)}px Down=${flashes} frames=${opening.length}`);

  // The page that is read ahead while the reader is still at the end must not count as the delayed one.
  await until('the page read ahead', () => landed > 0);
  landed = 0; delayHistory = true;
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('.chat-scroll')].at(-1);
    window.__historyFrames = []; window.__historyRun = true;
    // After the paint, as above: an animation frame sees the page that has arrived before the viewport has made up for it.
    const tick = () => setTimeout(() => { if (!window.__historyRun) return; window.__historyFrames.push(el.scrollHeight - el.scrollTop - el.clientHeight); requestAnimationFrame(tick); }, 0); requestAnimationFrame(tick);
  });
  // Finger moves down: read upwards into older history, as in the audit driver.
  // The page read ahead comes first, 25,000 px of it, so these are quick flicks:
  // a swipe of 0.2 s carries a few hundred, and there went twenty seconds on them.
  for (let swipe = 0; swipe < 100 && landed === 0; swipe++) {
    let y = 190;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y, id: 1 }] });
    for (let moved = 0; moved < 520; moved += 65) {
      y += 65;
      // Not awaited: a finger does not wait for a busy page, and a flick that does is a slow drag.
      void cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 195, y, id: 1 }] });
      await wait(8);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await wait(220);
  }
  await wait(2000);
  const history = await page.evaluate(() => { window.__historyRun = false; return window.__historyFrames; });
  const drop = Math.max(0, ...history.slice(1).map((distance, i) => history[i] - distance));
  check('2 history never pulls the reader down', landed > 0 && holds.length > 0 && drop <= 40, `older responses=${landed} holds=${holds.join(',')}ms max frame drop=${drop.toFixed(1)}px frames=${history.length}`);
});
process.exit(failed());
