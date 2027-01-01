/**
 * Pictures of a previewed page. Android photographs the screen; a browser lets
 * no page have those pixels, so there the page draws itself (`preview-agent/draw.ts`).
 */

import type { Area, Size } from "@/domain/result-comment";
import { captureScreen } from "@/platform/native-shell";
import type { PageChannel } from "./page-channel";

/** Part of a picture, which is let go of. */
async function encoded(source: ImageBitmap, { left, top, width, height }: Area): Promise<Blob | null> {
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  try {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width);
    canvas.height = Math.round(height);
    canvas.getContext("2d")?.drawImage(source, -Math.round(left), -Math.round(top));
    canvas.toBlob(resolve, "image/png");
  } finally {
    source.close();
  }
  return promise;
}

async function drawn(channel: PageChannel): Promise<Blob | null> {
  const picture = await channel.capture();
  if (!picture) return null;
  const { width, height } = picture;
  return encoded(picture, { left: 0, top: 0, width, height });
}

/**
 * What the page shows now, without the marks on it. Resolves as soon as the
 * screen may change; the picture itself follows. `covered` when something of
 * Pulse's stands over the page, which a photograph would show.
 */
export async function photograph(channel: PageChannel, frame: HTMLElement, { marked, covered }: { marked: boolean; covered: boolean }): Promise<{ picture: Promise<Blob | null> }> {
  if (!covered) {
    // It may still be on its way to another size or place.
    await Promise.allSettled(frame.getAnimations().map(({ finished }) => finished));
    if (marked) await channel.veil(true);
    const taken = captureScreen(frame.getBoundingClientRect());
    if (marked) void channel.veil(false);
    if (taken) return { picture: taken };
  }
  return { picture: drawn(channel) };
}

/** Part of a picture of the viewport, given in CSS pixels. */
export async function cut(picture: Blob, part: Area, viewport: Size): Promise<Blob | null> {
  const whole = await createImageBitmap(picture);
  const scale = whole.width / viewport.width;
  return encoded(whole, { left: part.left * scale, top: part.top * scale, width: part.width * scale, height: part.height * scale });
}
