import { readShared, share } from "./shared";

/**
 * What somebody takes along to the page of another computer: Director lives on one of them, and is gone to from
 * the chats of all. The app keeps it on the way, as the pages have no other storage in common (shared.ts).
 */
export interface Handover {
  /** The host whose page it is for. */
  to: string;
  at: number;
  /** A reply to talk about with Director. */
  quote?: { origin: { path: string; id?: string; title: string } | null; source: { id: string; text: string; images: string[]; missing: boolean } };
  /** A message to go on writing, in the chat that it is for. */
  draft?: { path: string; text: string };
  /** The chat they were in, for the way back. */
  from?: { url: string; name: string; path: string };
  /** They asked to call Director. */
  call?: true;
}

export type Brought = Omit<Handover, "to" | "at">;

/** Longer ago, they went somewhere else first. */
const KEPT_MS = 2 * 60_000;
/** The app keeps 64 KB. A picture does not fit. */
const MOST = 60_000;

/** False when it cannot be taken along: in a browser, or an app from before this. */
export function handOver(url: string, what: Brought): boolean {
  const write = (it: Brought) => JSON.stringify({ to: new URL(url).host, at: Date.now(), ...it });
  let text = write(what);
  if (text.length > MOST && what.quote?.source.images.length) {
    text = write({ ...what, quote: { ...what.quote, source: { ...what.quote.source, images: [], missing: true } } });
  }
  if (text.length > MOST) return false;
  share("handover", text);
  return readShared("handover") === text;
}

/** What came along to this page, once. */
export function takeHandover(): Handover | null {
  const text = readShared("handover");
  if (!text) return null;
  try {
    const it = JSON.parse(text) as Handover;
    if (it.to !== window.location.host) return null;
    share("handover", "");
    return Date.now() - it.at < KEPT_MS ? it : null;
  } catch {
    share("handover", "");
    return null;
  }
}
