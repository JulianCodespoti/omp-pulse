/**
 * Pulse's half of the talk with a previewed page (`preview-agent/protocol.ts`).
 *
 * The page is somebody else's program. It can say anything that the agent in it
 * can say, and some of that ends in a message to omp, so what it says is read
 * as what it should be and cut to a length, never taken as it comes.
 */

import type { Area, Point, Size } from "@/domain/result-comment";
import { LONGEST_SELECTOR, type PageSays, type Pick, type PulseSays } from "@/preview-agent/protocol";

/** What the page says by itself; the rest answers a question. */
export type PageNews = Exclude<PageSays, { pulse: "captured" | "done" }>;
type Answer = Extract<PageSays, { id: number }>;

const MOST_PATH = 2048;
/** Several times what a viewport has at its sharpest. */
const MOST_PIXELS = 32_000_000;

const text = (value: unknown, most: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, most) : "");
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const field = (value: unknown, name: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined);

const point = (value: unknown): Point => ({ x: number(field(value, "x")), y: number(field(value, "y")) });
const size = (value: unknown): Size => ({ width: Math.max(1, number(field(value, "width"))), height: Math.max(1, number(field(value, "height"))) });
const area = (value: unknown): Area => ({ left: number(field(value, "left")), top: number(field(value, "top")), ...size(value) });
const path = (value: unknown) => (typeof value === "string" && value.startsWith("/") ? value.slice(0, MOST_PATH) : "/");
/** As it is or not at all: a space less, or a piece of it, finds something else. */
const selector = (value: unknown) => (typeof value === "string" && value.length <= LONGEST_SELECTOR ? value : "");

function pick(value: unknown): Pick {
  const element = field(value, "element");
  return {
    id: number(field(value, "id")),
    path: path(field(value, "path")),
    viewport: size(field(value, "viewport")),
    scroll: point(field(value, "scroll")),
    box: area(field(value, "box")),
    at: point(field(value, "at")),
    element: {
      selector: selector(field(element, "selector")),
      label: text(field(element, "label"), 120),
      component: text(field(element, "component"), 80) || undefined,
      source: text(field(element, "source"), 200) || undefined,
    },
    drawn: field(value, "drawn") === true,
    wider: field(value, "wider") === true,
  };
}

function picture(value: unknown): ImageBitmap | undefined {
  if (!(value instanceof ImageBitmap)) return undefined;
  if (value.width * value.height <= MOST_PIXELS) return value;
  value.close();
  return undefined;
}

function read(said: unknown): PageSays | null {
  const id = number(field(said, "id"));
  switch (field(said, "pulse")) {
    case "hello":
      return { pulse: "hello", path: path(field(said, "path")), page: text(field(said, "page"), 200) || undefined };
    case "route":
      return { pulse: "route", path: path(field(said, "path")) };
    case "open":
      return { pulse: "open", url: text(field(said, "url"), MOST_PATH) };
    case "down":
      return { pulse: "down", port: number(field(said, "port")) };
    case "picked":
      return { pulse: "picked", pick: pick(field(said, "pick")) };
    case "pin":
      return { pulse: "pin", id: text(field(said, "id"), 20) };
    case "captured":
      return { pulse: "captured", id, picture: picture(field(said, "picture")) };
    case "done":
      return { pulse: "done", id };
    case "painted": return { pulse: "painted" };
    case "ended": return { pulse: "ended" };
    case "commenting": return { pulse: "commenting" };
    case "unable": return { pulse: "unable" };
    case "held": return { pulse: "held" };
    default: return null;
  }
}

/** A question to the page, and the kind of answer that it has. */
interface Asked { answer: Answer["pulse"]; settle: (answer: Answer | null) => void }

export class PageChannel {
  #frame: HTMLIFrameElement;
  #origin: string;
  #hear: (news: PageNews) => void;
  #asked = 0;
  #waiting = new Map<number, Asked>();
  /** Where the page is being brought, and how many documents came on the way. */
  #going: { to: Extract<PulseSays, { pulse: "go" }>; met: number } | null = null;

  /** `origin` is the page's own, or `"null"` for one that is sandboxed without. */
  constructor(frame: HTMLIFrameElement, origin: string, hear: (news: PageNews) => void) {
    this.#frame = frame;
    this.#origin = origin;
    this.#hear = hear;
    addEventListener("message", this.#listen);
  }

  close(): void {
    removeEventListener("message", this.#listen);
    for (const { settle } of this.#waiting.values()) settle(null);
  }

  say(message: PulseSays): void {
    // An origin of no name cannot be addressed. Nothing said here is a secret.
    this.#frame.contentWindow?.postMessage(message, this.#origin === "null" ? "*" : this.#origin);
  }

  /** The page's viewport, drawn by the page itself; null if it cannot be. */
  async capture(): Promise<ImageBitmap | null> {
    const answer = await this.#ask("captured", (id) => ({ pulse: "capture", id }), 12_000);
    return answer?.pulse === "captured" ? answer.picture ?? null : null;
  }

  /** Takes the marks off the page, or puts them back. Resolves once the screen shows it. */
  async veil(on: boolean): Promise<void> {
    await this.#ask("done", (id) => ({ pulse: "veil", id, on }), 500);
  }

  /** Brings the page to this place, once it is as wide as this. False if it does not get there. */
  async go(to: string, scroll: Point, width: number): Promise<boolean> {
    const answer = await this.#ask("done", (id) => {
      const message = { pulse: "go", id, path: to, scroll, width, there: false } as const;
      this.#going = { to: message, met: 0 };
      return message;
    }, 12_000);
    this.#going = null;
    return answer !== null;
  }

  async #ask(kind: Asked["answer"], ask: (id: number) => PulseSays, within: number): Promise<Answer | null> {
    const id = ++this.#asked;
    const { promise, resolve } = Promise.withResolvers<Answer | null>();
    this.#waiting.set(id, { answer: kind, settle: resolve });
    const timer = window.setTimeout(() => resolve(null), within);
    this.say(ask(id));
    const answer = await promise;
    window.clearTimeout(timer);
    this.#waiting.delete(id);
    return answer;
  }

  #listen = (event: MessageEvent<unknown>): void => {
    if (event.source !== this.#frame.contentWindow || event.origin !== this.#origin) return;
    const said = read(event.data);
    if (!said) return;
    if (said.pulse === "captured" || said.pulse === "done") {
      const asked = this.#waiting.get(said.id);
      if (asked?.answer === said.pulse) asked.settle(said);
      // It came too late, or nobody asked. It is the memory of a whole screen.
      else if (said.pulse === "captured") said.picture?.close();
      return;
    }
    if (said.pulse === "hello" && this.#going) {
      // Another document came on the way. One that leads on to another again is where this ends:
      // sent back each time, the page would never stop.
      const { to, met } = this.#going;
      this.#going.met++;
      this.say({ ...to, there: said.path === to.path || met > 0 });
    }
    this.#hear(said);
  };
}
