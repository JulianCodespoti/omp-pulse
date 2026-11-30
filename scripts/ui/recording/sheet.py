#!/usr/bin/env python3
"""A contact sheet of the changed frames between two frame numbers, for looking at a burst.

    python3 scripts/ui/recording/sheet.py frames/ FIRST LAST out.png [COLUMNS]
    SCALE=0.8 python3 scripts/ui/recording/sheet.py frames/ 7 11 out.png 4

Each tile is labelled with its frame number and time. Run `frames.py` first: it writes the
list of changed frames this reads. SCALE (default 0.45) shrinks the tiles; a 390x844 phone
frame is readable down to about 0.45 for layout and needs 0.8 for text.
"""
import json
import os
import sys

from PIL import Image, ImageDraw

FPS = 30.0


def main() -> None:
    folder, first, last, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
    columns = int(sys.argv[5]) if len(sys.argv) > 5 else 8
    scale = float(os.environ.get('SCALE', '0.45'))
    with open(os.path.join(folder, 'changes.json')) as source:
        changes = json.load(source)
    picked = [row[0] for row in changes if first <= row[0] <= last]
    if first not in picked:
        picked.insert(0, first)
    sample = Image.open(os.path.join(folder, f'{picked[0] + 1:04d}.png'))
    width, height = int(sample.width * scale), int(sample.height * scale)
    rows = (len(picked) + columns - 1) // columns
    sheet = Image.new('RGB', (columns * width, rows * (height + 14)), (30, 30, 30))
    draw = ImageDraw.Draw(sheet)
    for slot, index in enumerate(picked):
        tile = Image.open(os.path.join(folder, f'{index + 1:04d}.png')).convert('RGB').resize((width, height))
        x, y = (slot % columns) * width, (slot // columns) * (height + 14)
        sheet.paste(tile, (x, y + 14))
        draw.text((x + 2, y + 1), f'f{index} {index / FPS:.2f}s', fill=(255, 255, 0))
    sheet.save(out)
    print(f'{len(picked)} frames -> {out} {sheet.size}')


if __name__ == '__main__':
    main()
