// Waiting for what a check needs, and not for a time that was once enough.
//
// Suites slept through ten of the tier's thirty minutes. A sleep is wrong twice:
// too long on a fast machine and too short on a busy one.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first truthy value of `condition`, asked for every `every` ms. Throws after `timeout` ms. */
export async function until(what, condition, { timeout = 15_000, every = 25 } = {}) {
  for (const end = performance.now() + timeout; ;) {
    const value = await condition();
    if (value) return value;
    if (performance.now() > end) throw new Error(`gave up waiting for ${what}`);
    await sleep(every);
  }
}

/**
 * Until the screen is at rest: no screen change under way, every animation that ends has ended, and what followed from
 * that is drawn. For a tap on, or a measurement of, something that may still be moving. A spinner does not count.
 */
export async function atRest(page, { timeout = 10_000 } = {}) {
  await page.waitForFunction(() => {
    const moving = document.documentElement.dataset.nav !== undefined || document.getAnimations().some((animation) =>
      animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime));
    window.__restFrames = moving ? 0 : (window.__restFrames ?? 0) + 1;
    if (window.__restFrames < 3) return false;
    delete window.__restFrames;
    return true;
  }, { timeout, polling: "raf" });
}
