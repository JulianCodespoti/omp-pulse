/**
 * What a previewed page and Pulse say to each other, over postMessage.
 *
 * The page's half is `boot.ts`, which the daemon puts at the start of every page
 * of a preview, and `agent.ts`, which that loads. Pulse's half is
 * `app/review/page-channel.ts`. The page is not trusted: any script in it can
 * say all of this too, so Pulse checks what it reads and shows it as text.
 */

import type { Area, PageElement, Point, Size } from "../domain/result-comment";

/** An element without a shorter selector than this has none: an agent could do nothing with it. */
export const LONGEST_SELECTOR = 1000;

/** What the daemon writes into the page (`src/server/preview/proxy.rs`). */
export interface About {
  /** Pulse's own origin. */
  app: string;
  /** Where the agent's script is. */
  agent: string;
  /** The page's origin on the computer, `http://localhost:5173`; none for an HTML file. */
  page?: string;
  /** The dev server whose number is in front of every cookie's name. */
  asked?: number;
}

/** Something in the page that was tapped or drawn around. */
export interface Pick {
  /** The same one for as long as it is written about, also when a wider element is chosen. Every new one is higher, in the next document too. */
  id: number;
  /** The page's address in the preview: path, query and fragment. */
  path: string;
  viewport: Size;
  scroll: Point;
  /** The element or the drawn area, in the viewport as it stood. */
  box: Area;
  /** What was tapped, or the middle of what was drawn around, in the viewport. */
  at: Point;
  /** What was tapped, or what the drawn area lies in. */
  element: PageElement;
  drawn: boolean;
  /** Whether there is an element around this one to choose instead. */
  wider: boolean;
}

/** A comment's mark in the page. */
export interface Pin {
  id: string;
  /** None while its words are still being written. */
  number?: number;
  /** What it is on: an element, or an area of the document. */
  selector?: string;
  area?: Area;
  /** Where on that it sits, as shares of its size. */
  spot: Point;
}

export type PageSays =
  /** Its first words, before any script of its own ran. `page` is its origin on the computer. */
  | { pulse: "hello"; path: string; page?: string }
  /** Something is on the screen. */
  | { pulse: "painted" }
  | { pulse: "route"; path: string }
  /** A link that leads out of the preview. */
  | { pulse: "open"; url: string }
  /** The daemon no longer knows this browser, or the dev server is gone. */
  | { pulse: "ended" }
  | { pulse: "down"; port: number }
  /** Fingers comment on the page from now on and no longer use it. */
  | { pulse: "commenting" }
  /** The agent could not be loaded. */
  | { pulse: "unable" }
  /** A finger has been held: a drag now draws an area. */
  | { pulse: "held" }
  | { pulse: "picked"; pick: Pick }
  /** A mark that is there already was tapped. */
  | { pulse: "pin"; id: string }
  /** The answer to `capture`; no picture if the page could not be drawn. */
  | { pulse: "captured"; id: number; picture?: ImageBitmap }
  /** `veil` or `go` is done, and the screen shows it. */
  | { pulse: "done"; id: number };

export type PulseSays =
  /** Load the agent, and what draws pictures if they are made in the page, so that commenting starts without a wait. */
  | { pulse: "load"; draw: boolean }
  /** The whole of what the agent should show. Said again to every document. */
  | { pulse: "show"; comment: boolean; pins: Pin[]; active: string | null }
  /** Choose the element around the last one. */
  | { pulse: "widen" }
  /** Draw the viewport as it is now, without marks. */
  | { pulse: "capture"; id: number }
  /** Take the marks off the screen, or put them back, so that Android can photograph it. */
  | { pulse: "veil"; id: number; on: boolean }
  /**
   * Go to where a picture was taken, and be as wide as the page was then. If
   * that is another document, it is asked again when it says hello; `there`
   * when this one is to stay, whatever its address.
   */
  | { pulse: "go"; id: number; path: string; scroll: Point; width: number; there: boolean };

/** What the agent is given by the boot script, which is all that the two share. */
export interface Link {
  about: About;
  path: () => string;
  say: (message: PageSays, transfer?: Transferable[]) => void;
  /** What Pulse said before the agent was there to hear it. */
  waiting: PulseSays[];
  hear: ((message: PulseSays) => void) | null;
}

/** Makes a picture of the viewport without the marks, which are in this element. */
export type Draw = (marks: Element) => Promise<ImageBitmap>;

interface PulseScript {
  /** On the agent, from the boot script. */
  pulse?: Link;
  /** On the script that draws pictures (`draw.ts`), once it has run. */
  pulseDraw?: Draw;
}

declare global {
  interface Window {
    /** Left by the daemon for the boot script, which takes it away. */
    __pulse__?: About;
  }
  interface HTMLScriptElement extends PulseScript { }
  // What `document.currentScript` could be as well.
  interface SVGScriptElement extends PulseScript { }
}
