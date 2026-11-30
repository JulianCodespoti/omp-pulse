// In-page probe for a recorded run: what the video cannot say about WHY a frame changed.
//
// Install it before the page's own scripts (the browser tool's `addInitScript`), then read
// `window.__probe` after the run. Three things are logged, all with `Date.now()` so they line
// up with the recording:
//   ev  every mount (+) and unmount (-) of a transcript row, a work group or a turn footer;
//   fr  once per animation frame: the newest row's [row count, top, height, text length,
//       effective opacity], the scroller's scrollTop and scrollHeight, and the frame gap;
//   so a row that is removed and added again in one commit (a remount), a row that is
//   440 px tall while holding one line (a `content-visibility` placeholder), a scrollTop that
//   moves by hundreds of pixels in one frame, and an opacity that restarts from 0 are all
//   visible as numbers. See scripts/ui/recording/report.py.
(() => {
  if (window.__probe) return;
  const probe = (window.__probe = { ev: [], fr: [] });
  const ROW = '[data-testid="chat-message"]';
  const WATCHED = `${ROW},[data-testid="turn-work"],[data-testid="turn-footer"]`;
  const describe = (node) => `${node.getAttribute('data-testid') || node.tagName}#${node.getAttribute('data-entry-id') || node.id || ''}`;
  const hit = (node) => node.nodeType === 1 && (node.matches(WATCHED) || node.querySelector(WATCHED));
  new MutationObserver((records) => {
    const now = Date.now();
    for (const record of records) {
      for (const node of record.addedNodes) if (hit(node)) probe.ev.push([now, '+', describe(node), (node.textContent || '').length]);
      for (const node of record.removedNodes) if (hit(node)) probe.ev.push([now, '-', describe(node), (node.textContent || '').length]);
    }
  }).observe(document, { childList: true, subtree: true });

  const scroller = () => document.querySelector('[data-testid="transcript-scroll"]')
    || [...document.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 50 && el.clientHeight > 300 && getComputedStyle(el).overflowY !== 'visible');
  let last = 0;
  const tick = (now) => {
    const rows = [...document.querySelectorAll(ROW)];
    const row = rows[rows.length - 1];
    let sample = null;
    if (row) {
      const box = row.getBoundingClientRect();
      let opacity = 1;
      for (let el = row; el && el !== document.body; el = el.parentElement) opacity *= parseFloat(getComputedStyle(el).opacity);
      sample = [rows.length, Math.round(box.top), Math.round(box.height), (row.textContent || '').length, +opacity.toFixed(2)];
    }
    const el = scroller();
    probe.fr.push([Date.now(), Math.round(now - last), sample, el ? Math.round(el.scrollTop) : null, el ? el.scrollHeight : null]);
    if (probe.fr.length > 20000) probe.fr.shift();
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})();
