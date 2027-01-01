/** Only whole words of the same vocabulary are opposites. In particular, "old" is not in "folder". */
const versions = ["before", "after", "old", "new", "baseline", "current", "expected", "actual", "v1", "v2"];

export interface PictureName {
  key: string;
  side: "before" | "after";
}

/** Prefer a specific filename to a generic caption like "Before". Keep folder names: two
 * directories can each contain an unrelated before.png. A version can itself be a folder. */
export function pictureName(alt?: string, path?: string | null): PictureName | null {
  for (const text of [path, alt]) {
    if (!text) continue;
    // A URL's query can change from run to run. A number in a caption ("Issue #3") is its subject.
    const raw = text === path || /^https?:\/\//i.test(text) ? text.split(/[?#]/, 1)[0] : text;
    const name = raw.toLowerCase().replace(/\.(?:png|jpe?g|gif|webp|avif|bmp|svg|heic)$/, "");
    const parts = name.split(/[\\/]+/).map((part) => part.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []);
    for (let i = parts.length - 1; i >= 0; i--) {
      const words = parts[i];
      // "new-dashboard" can be the project, not a version of every file beneath it.
      if (i !== parts.length - 1 && words.length !== 1) continue;
      const index = words.findIndex((word) => versions.includes(word));
      if (index < 0) continue;
      const version = versions.indexOf(words[index]);
      words.splice(index, 1);
      const rest = parts.map((part) => part.join(" ")).filter(Boolean).join("/");
      return { key: `${Math.floor(version / 2)}:${rest}`, side: version % 2 ? "after" : "before" };
    }
  }
  return null;
}

/** One turn, in reading order. Either half may be shown first. Never reuse a picture. */
export function picturePairs(names: readonly (PictureName | null)[]): { before: number; after: number }[] {
  const pending = new Map<string, number>();
  const pairs = [];
  for (const [index, name] of names.entries()) {
    if (!name) continue;
    const other = pending.get(name.key);
    if (other === undefined || names[other]?.side === name.side) {
      pending.set(name.key, index);
    } else {
      pairs.push(name.side === "after" ? { before: other, after: index } : { before: index, after: other });
      pending.delete(name.key);
    }
  }
  return pairs;
}

/** A neighbour is a useful manual choice for a second capture of the same screen. */
export function similarShape(a?: number, b?: number): boolean {
  return a !== undefined && b !== undefined && Math.max(a, b) <= Math.min(a, b) * 1.04;
}
