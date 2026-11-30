#!/usr/bin/env python3
"""Read a screen recording as numbers: which frames changed, by how much, and where.

    ffmpeg -i run.mp4 -fps_mode passthrough frames/%04d.png
    python3 scripts/ui/recording/frames.py frames/ [--fps 30]

Prints each burst of change (a scroll, a row arriving, a page transition) with its time, the
number of changed frames, the pixels that moved and the vertical band they covered, then lists
every FLICKER: a frame that changed a large area and was undone within three frames (a row
that disappears and returns, a bubble that blinks). Frames are compared as grey levels; a
pixel counts as changed when it moves by more than 12 of 255.

Writes `frames/changes.json` for `sheet.py`. Needs numpy and Pillow.
"""
import glob
import json
import os
import sys

import numpy as np
from PIL import Image

THRESHOLD = 12
BURST_GAP = 6  # unchanged frames that end a burst
FLICKER_MIN_PIXELS = 300


def main() -> None:
    folder = sys.argv[1] if len(sys.argv) > 1 else 'frames'
    fps = float(sys.argv[sys.argv.index('--fps') + 1]) if '--fps' in sys.argv else 30.0
    files = sorted(glob.glob(os.path.join(folder, '*.png')))
    if len(files) < 2:
        sys.exit(f'need at least two frames in {folder}')
    grey = [np.asarray(Image.open(f).convert('L'), dtype=np.int16) for f in files]

    changes = []
    for i in range(1, len(grey)):
        moved = np.abs(grey[i] - grey[i - 1]) > THRESHOLD
        count = int(moved.sum())
        if count:
            ys, xs = np.where(moved)
            changes.append([i, round(i / fps, 2), count, int(ys.min()), int(ys.max()), int(xs.min()), int(xs.max())])
    with open(os.path.join(folder, 'changes.json'), 'w') as out:
        json.dump(changes, out)
    print(f'{len(files)} frames, {len(changes)} changed')
    if not changes:
        return

    bursts, current = [], [changes[0]]
    for row in changes[1:]:
        if row[0] - current[-1][0] > BURST_GAP:
            bursts.append(current)
            current = [row]
        else:
            current.append(row)
    bursts.append(current)
    for burst in bursts:
        print(f"t={burst[0][1]:6.2f}-{burst[-1][1]:6.2f}s  frames {burst[0][0]:4d}-{burst[-1][0]:4d}  "
              f"changed={len(burst):3d}  pixels={sum(r[2] for r in burst):7d}  rows {min(r[3] for r in burst)}-{max(r[4] for r in burst)}")

    flickers = 0
    for i in range(1, len(grey) - 3):
        entered = int((np.abs(grey[i] - grey[i - 1]) > THRESHOLD).sum())
        if entered < FLICKER_MIN_PIXELS:
            continue
        for k in (1, 2, 3):
            residual = int((np.abs(grey[i + k] - grey[i - 1]) > THRESHOLD).sum())
            if residual < entered * 0.25:
                print(f'FLICKER at frame {i} ({i / fps:.2f}s): {entered}px changed, undone by frame {i + k} (residual {residual}px)')
                flickers += 1
                break
    print(f'flickers: {flickers}')


if __name__ == '__main__':
    main()
