// How far a chat was from its newest message, in the frames that were painted.
//
// INVARIANT: ask an IntersectionObserver. It measures when nothing more can change in a frame: after the resize observers, in
// which the viewport puts its place right, and before the paint. An animation frame comes before both. A task queued from one
// comes after the paint, but React can get in between: it commits a page of older rows, and what a script reads then is a view
// 9,274 px from the end, which nobody has seen and which is put right in the next frame. Beside other suites that happened to
// verify-open-scroll every few runs, once in the very last thing it read: "trail 0 > 9274".

/**
 * From now on `window.__painted` gets every frame that has rows in it: when it was, how far the end of the chat was below the
 * bottom of the transcript, whether the chat was `shown` or still behind its opening curtain, and whether Down was there.
 */
export const recordPainted = (page) => page.evaluate(() => {
  window.__painted = [];
  const look = () => {
    requestAnimationFrame(look);
    const chat = [...document.querySelectorAll(".chat-scroll")].at(-1);
    if (!chat?.querySelector("[data-entry-id]")) return;
    // A new one for each frame: one that has reported says nothing more until something changes.
    const observer = new IntersectionObserver(([seen]) => {
      observer.disconnect();
      window.__painted.push({
        time: seen.time,
        distance: Math.round(seen.boundingClientRect.bottom - seen.rootBounds.bottom),
        shown: getComputedStyle(chat).opacity !== "0",
        down: document.querySelector("[data-testid='jump-next'][aria-hidden='false']") !== null,
      });
    }, { root: chat });
    observer.observe(chat.firstElementChild);
  };
  requestAnimationFrame(look);
});

/** The frames since the last time this was asked. Two that are reported in one go come in any order. */
export const takePainted = (page) => page.evaluate(() => window.__painted.splice(0).sort((a, b) => a.time - b.time));
