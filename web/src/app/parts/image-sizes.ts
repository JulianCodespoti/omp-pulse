/**
 * How large each picture is, once it has been drawn. No size travels with a picture, so it holds a stand-in box until it has
 * loaded and glides to its own height then. Every return to a chat did that again, on the screen: the text under a phone's
 * screenshot slid down by 230 px while it was being read. The second time, the box is right from the start.
 */
import type { CSSProperties } from "react";

import { readBrowserPreference, writeBrowserPreference } from "@/platform/browser-storage";

type ImageSize = readonly [width: number, height: number];

const KEY = "omp-image-sizes";
/** The ones seen longest ago go first. */
const MAX = 500;

let sizes: Map<string, ImageSize> | null = null;

function known(): Map<string, ImageSize> {
  if (sizes) return sizes;
  try {
    sizes = new Map(JSON.parse(readBrowserPreference(KEY) ?? "[]"));
  } catch {
    sizes = new Map();
  }
  return sizes;
}

/** `name` is the picture's hash, or the address it is read from. */
export function noteImageSize(name: string, width: number, height: number): void {
  const all = known(), last = all.get(name);
  if (!name || !width || !height || (last?.[0] === width && last[1] === height)) return;
  all.delete(name);
  all.set(name, [width, height]);
  for (const oldest of all.keys()) {
    if (all.size <= MAX) break;
    all.delete(oldest);
  }
  writeBrowserPreference(KEY, JSON.stringify([...all]));
}

/** This phone is no longer paired with the computer these are from, and what a picture is called can be a link or a path. */
export function forgetImageSizes(): void {
  sizes = null;
  writeBrowserPreference(KEY, null);
}

/** The box this picture will have, inside its hairline, if it has been seen before. A thumbnail is 80 px high (`WorkFold`). */
export function imageBox(name: string, thumbnail: boolean): CSSProperties | undefined {
  const size = known().get(name);
  if (!size) return undefined;
  const [width, height] = size, ratio = width / height;
  return thumbnail
    ? { width: `clamp(44px, ${78 * ratio + 2}px, 160px)`, height: 80, overflow: "hidden" }
    : {
      boxSizing: "content-box",
      border: "1px solid transparent",
      width: `min(${width}px, 100% - 2px, (60dvh - 2px) * ${ratio})`,
      maxWidth: "none",
      aspectRatio: `${width} / ${height}`,
      // However small the picture is, it can be tapped.
      minHeight: 42,
      // Without this the box would make room for its label.
      overflow: "hidden",
    };
}
