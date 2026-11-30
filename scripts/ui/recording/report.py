#!/usr/bin/env python3
"""Summarise what `probe.js` logged during a recorded run.

    python3 scripts/ui/recording/report.py probe.json

`probe.json` is `JSON.stringify(window.__probe)`. Reports the four things that made a live
turn look like it was re-rendering:

  removals    rows, groups or footers removed from the page. A row replaced by its own saved
              copy should be updated in place; a removal is a remount, and the new node
              starts its entrance again.
  tall        samples where the newest row is 400 px or more yet holds under 300 characters:
              the `content-visibility` placeholder standing in for a row not yet laid out.
  jumps       scrollTop moving by more than 150 px between two frames. Following a reply
              moves it a few pixels a frame; hundreds is the page leaping.
  restarts    the newest row's effective opacity falling from visible to under 0.5: an
              entrance replaying (a new row fading in is one; the same row is a remount).

Also the frame gaps: how many were over 33 ms and 50 ms.
"""
import json
import sys


def main() -> None:
    with open(sys.argv[1]) as source:
        probe = json.load(source)
    events, frames = probe['ev'], probe['fr']
    if not events or not frames:
        sys.exit('the probe logged nothing: was it installed before the page loaded?')
    t0 = events[0][0]
    at = lambda t: round((t - t0) / 1000, 3)

    removals = [e for e in events if e[1] == '-']
    print(f'mounts and unmounts: {len(events)}; removals: {len(removals)}')
    for t, _, what, length in removals:
        print(f'  removed at {at(t):7.3f}s  {what}  ({length} characters)')

    tall = [at(t) for t, _, row, _, _ in frames if row and row[2] >= 400 and row[3] < 300]
    print(f'tall short rows (content-visibility placeholder): {len(tall)} {tall[:12]}')

    jumps = [(at(b[0]), a[3], b[3]) for a, b in zip(frames, frames[1:])
             if a[3] is not None and b[3] is not None and abs(b[3] - a[3]) > 150]
    print(f'scrollTop jumps over 150 px in one frame: {len(jumps)} {jumps[:12]}')

    restarts, previous = [], None
    for t, _, row, _, _ in frames:
        if row is None:
            continue
        if previous is not None and previous >= 0.9 and row[4] < 0.5:
            restarts.append(at(t))
        previous = row[4]
    print(f'newest-row opacity restarts: {len(restarts)} {restarts[:12]}')

    gaps = [gap for _, gap, _, _, _ in frames if gap]
    print(f'frames: {len(gaps)}, over 33 ms: {sum(g > 33 for g in gaps)}, over 50 ms: {sum(g > 50 for g in gaps)}, longest: {max(gaps)} ms')


if __name__ == '__main__':
    main()
