import { PREVIEW_AFTER_MS } from "../../src/domain/work-timing.ts";

/**
 * Lets a live work group run past the delay after which its body opens (see
 * work-timing.ts). Its title is there at once; a test that reads the steps inside
 * a group it has just mounted live calls this first, with its own `act`.
 */
export const pastPreviewDelay = (act) => act(async () => {
  await new Promise((done) => setTimeout(done, PREVIEW_AFTER_MS + 150));
});
