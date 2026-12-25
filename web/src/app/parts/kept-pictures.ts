/**
 * Pictures that have been read, ready for when their message is drawn again: a chat opened again, a row scrolled back to, the
 * page that comes in when the app is looked at once more. Each of those read the picture anew, 682 of 1,795 reads in three days
 * on one phone, with a flash of the loading tile, and handing the bytes over held the page up for as long as 210 ms.
 *
 * Only for a picture whose address is the hash of what is in it. A file on the computer can be another one the next time.
 */

/** A chat's pictures are 80 KB on average. They are held as they came, not decoded. */
const KEPT_BYTES = 24 * 1024 * 1024;

interface Kept { url: string; bytes: number; users: number }

/** By address, the one that was let go of longest ago first. */
const kept = new Map<string, Kept>();

/** Its URL, for a first render. Only `takePicture` makes sure that it stays. */
export function keptPicture(address: string): string | null {
  return kept.get(address)?.url ?? null;
}

/** Its URL until `releasePicture`, or null when it has to be read. */
export function takePicture(address: string): string | null {
  const picture = kept.get(address);
  if (!picture) return null;
  picture.users += 1;
  return picture.url;
}

/** Keeps what was read, and takes it. Two rows can read the same picture at once: the first one is for both. */
export function keepPicture(address: string, blob: Blob): string {
  const url = takePicture(address);
  if (url) return url;
  const picture = { url: URL.createObjectURL(blob), bytes: blob.size, users: 1 };
  kept.set(address, picture);
  makeRoom();
  return picture.url;
}

/** It stays, for the next time. */
export function releasePicture(address: string): void {
  const picture = kept.get(address);
  if (!picture) return;
  picture.users -= 1;
  kept.delete(address);
  kept.set(address, picture);
}

/**
 * Lets go of what nobody shows, as far as it is too much. Not when a picture is let go of: the chat that is left does that
 * before the one that is opened has taken its own, and those went.
 */
function makeRoom(): void {
  let bytes = 0;
  for (const one of kept.values()) bytes += one.bytes;
  for (const [address, one] of kept) {
    if (bytes <= KEPT_BYTES) return;
    if (one.users > 0) continue;
    URL.revokeObjectURL(one.url);
    kept.delete(address);
    bytes -= one.bytes;
  }
}

/** It could not be drawn. */
export function forgetPicture(address: string): void {
  const picture = kept.get(address);
  if (!picture) return;
  URL.revokeObjectURL(picture.url);
  kept.delete(address);
}

/** This phone is no longer paired with the computer these are from. */
export function forgetPictures(): void {
  for (const address of [...kept.keys()]) forgetPicture(address);
}
