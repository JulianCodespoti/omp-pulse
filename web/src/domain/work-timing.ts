/**
 * How long a live work group runs before its body opens. An agent that narrates every
 * step starts and finishes a group every second or two, and a group that opened
 * for each of them (200 ms in, 175 ms out, everything below it moving both ways)
 * made the transcript jump with every arrival. Until then the title alone says
 * what is running; a step that is over by then never opened anything to close.
 * Measured on a live narrated run: steps took 1 to 2 s, so anything shorter than
 * that still opened and shut most of them.
 */
export const PREVIEW_AFTER_MS = 2000;
