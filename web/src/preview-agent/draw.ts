/**
 * Draws the page as a picture, from its elements and styles: a browser lets no
 * page have the pixels of its screen. A file of its own, many times the size of
 * the agent, because Pulse's Android app photographs the screen instead and
 * never loads it.
 */

import { snapdom } from "@zumer/snapdom";

/** More than this is more bytes than detail. */
const MOST_PIXELS = 2;

document.currentScript!.pulseDraw = async (marks) => {
  const drawn = await snapdom(document.documentElement, {
    clip: "viewport",
    // The page may have changed in a way that nothing tells of.
    invalidate: true,
    exclude: (element) => element === marks,
    excludeMode: "remove",
    backgroundColor: "#fff",
  });
  return createImageBitmap(await drawn.toCanvas({ scale: 1, dpr: Math.min(devicePixelRatio, MOST_PIXELS) }));
};
