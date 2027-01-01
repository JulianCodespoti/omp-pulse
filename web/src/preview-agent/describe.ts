/**
 * What an agent needs to find an element again: a selector that matches nothing
 * else, and words a person would use for it. DOM only, no state.
 */

import { LONGEST_SELECTOR } from "./protocol";

/** Attributes that people write for a machine to find an element by. */
const TEST_IDS = ["data-testid", "data-test-id", "data-test", "data-cy", "data-qa"];
const INTERACTIVE = "a[href], button, input, select, textarea, label, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [contenteditable=true]";
const TEXT = 60;

/** An id or class that a tool made up is another one after the next build. */
const made = (name: string) => /^[:«_]|^(radix|headlessui|react-aria|mui|css|sc|jsx|svelte|emotion)-|[0-9a-f]{6,}|\d{4,}|__[\w-]{5,}$/i.test(name);
/** Tailwind's say how it looks, and the same look is everywhere. */
const utility = (name: string) => /[:[\]/!]|^-?(m|p|w|h|z|gap|size|flex|grid|block|inline|hidden|absolute|relative|fixed|sticky|top|left|right|bottom|inset|text|font|bg|border|rounded|shadow|ring|items|justify|self|content|min|max|overflow|opacity|transition|duration|ease|cursor|select|space|divide|leading|tracking|truncate|uppercase|underline|antialiased|container|mx|my|mt|mb|ml|mr|px|py|pt|pb|pl|pr|col|row|order|grow|shrink|object|aspect|animate|transform|scale|rotate|translate|origin|sr|not|group|peer|dark|sm|md|lg|xl|outline|fill|stroke|list|table|align|whitespace|break|line|tabular|decoration|accent|appearance|pointer|resize|scroll|snap|touch|will|backdrop|blur|filter|mix|from|via|to|basis)(-|$)/.test(name);

/** The ways to name one element beside its siblings, the most telling first. */
function* names(element: Element): Generator<string> {
  const tag = CSS.escape(element.localName);
  if (element.id && !made(element.id)) yield `#${CSS.escape(element.id)}`;
  for (const name of TEST_IDS) {
    const value = element.getAttribute(name);
    if (value) yield `[${name}=${JSON.stringify(value)}]`;
  }
  for (const name of ["name", "aria-label", "alt", "placeholder", "href", "title", "type"]) {
    const value = element.getAttribute(name);
    if (value && value.length <= TEXT && !made(value)) yield `${tag}[${name}=${JSON.stringify(value)}]`;
  }
  const classes = [...element.classList].filter((name) => !made(name) && !utility(name)).slice(0, 2);
  if (classes.length) yield tag + classes.map((name) => `.${CSS.escape(name)}`).join("");
  yield tag;
}

/** Its place among the siblings of its kind, when nothing else tells them apart. */
function nth(element: Element): string {
  // The top of a shadow root has a parent too, which is no element.
  const around: ParentNode | null = element.parentNode instanceof ShadowRoot ? element.parentNode : element.parentElement;
  const alike = around ? [...around.children].filter((other) => other.localName === element.localName) : [];
  const tag = CSS.escape(element.localName);
  return alike.length > 1 ? `${tag}:nth-of-type(${alike.indexOf(element) + 1})` : tag;
}

/** A short selector that leads to this element and no other; empty if none was found. */
export function selectorOf(element: Element): string {
  const selector = search(element);
  return selector.length <= LONGEST_SELECTOR && find(selector) === element ? selector : "";
}

function search(element: Element): string {
  const root = element.getRootNode() as Document | ShadowRoot;
  const only = (selector: string) => {
    const found = root.querySelectorAll(selector);
    return found.length === 1 && found[0] === element;
  };
  const inside = (selector: string) => (root instanceof ShadowRoot ? `${search(root.host)} >>> ${selector}` : selector);
  for (const name of names(element)) if (only(name)) return inside(name);

  // Up to an ancestor that has a name of its own, by place from there down.
  let down = nth(element);
  for (let above = element.parentElement; above; above = above.parentElement) {
    for (const name of names(above)) {
      if (root.querySelectorAll(name).length !== 1) continue;
      for (const own of names(element)) if (only(`${name} ${own}`)) return inside(`${name} ${own}`);
      if (only(`${name} > ${down}`)) return inside(`${name} > ${down}`);
    }
    down = `${nth(above)} > ${down}`;
  }
  return inside(down);
}

/** The element that a selector of {@link selectorOf} means now, if it is still there. */
export function find(selector: string): Element | null {
  if (!selector) return null;
  let root: Document | ShadowRoot = document;
  const parts = selector.split(" >>> ");
  const last = parts.pop()!;
  for (const host of parts) {
    const shadow: ShadowRoot | null | undefined = root.querySelector(host)?.shadowRoot;
    if (!shadow) return null;
    root = shadow;
  }
  return root.querySelector(last);
}

const words = (text: string | null | undefined) => {
  const short = (text ?? "").replace(/\s+/g, " ").trim();
  return short.length > TEXT ? `${short.slice(0, TEXT - 1).trimEnd()}…` : short;
};

/** The words a person sees or hears for it. */
function nameOf(element: Element): string {
  const labelled = element.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(" ");
  const own = words(labelled) || words(element.getAttribute("aria-label")) || words(element.getAttribute("alt"));
  if (own) return own;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    // Never what was typed into it: that is the person's, and may be a password.
    return words(element.labels?.[0]?.textContent) || words(element.getAttribute("placeholder")) || words(element.name);
  }
  if (element instanceof HTMLElement) return words(element.innerText) || words(element.title);
  return words(element.querySelector("title")?.textContent);
}

const KINDS: Record<string, string> = {
  a: "link", img: "picture", svg: "icon", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
  p: "text", span: "text", ul: "list", ol: "list", li: "list item", nav: "navigation", input: "field", textarea: "field", select: "menu",
  td: "cell", th: "column heading", tr: "row", dialog: "dialog", iframe: "frame", canvas: "canvas", video: "video",
};

/** What it is and says: `button “Add a bag”`. */
export function labelOf(element: Element): string {
  const role = element.getAttribute("role");
  const tag = element.localName;
  const type = element instanceof HTMLInputElement ? element.type : "";
  const kind = role || (["checkbox", "radio", "submit", "button"].includes(type) ? type.replace("submit", "button") : KINDS[tag] ?? tag);
  // The words of a whole section are no name for it.
  const small = element.matches(INTERACTIVE) || element.childElementCount === 0 || /^(h\d|p|li|img|svg|td|th|label)$/.test(tag);
  const name = small ? nameOf(element) : words(element.getAttribute("aria-label")) || words(element.querySelector("h1, h2, h3, h4, legend")?.textContent);
  return name ? `${kind} “${name}”` : kind;
}

/**
 * What a tap at this point means. The innermost thing there is often a letter's
 * wrapper or a line of an icon; the button around it is what was tapped.
 */
export function elementAt(x: number, y: number, marks: Element): Element | null {
  // Frames take no taps while commenting, or those would end in them.
  const frame = [...document.querySelectorAll("iframe")].find((candidate) => {
    const box = candidate.getBoundingClientRect();
    return x >= box.left && x < box.right && y >= box.top && y < box.bottom;
  });
  let root: Document | ShadowRoot = document;
  let found: Element | null = null;
  for (; ;) {
    const deeper: Element | undefined = root.elementsFromPoint(x, y).find((element) => element !== marks);
    if (!deeper || deeper === found) break;
    found = deeper;
    if (!deeper.shadowRoot) break;
    root = deeper.shadowRoot;
  }
  if (!found) return null;
  if (frame && found.contains(frame)) return frame;
  const drawing = found.closest("svg");
  const target = found.closest(INTERACTIVE);
  return target ?? drawing ?? found;
}

/** The element around this one that is not simply the same box again. */
export function around(element: Element): Element | null {
  const box = element.getBoundingClientRect();
  for (let above = parentOf(element); above && above !== document.documentElement; above = parentOf(above)) {
    const outer = above.getBoundingClientRect();
    if (outer.width > box.width + 4 || outer.height > box.height + 4) return above;
  }
  return null;
}

/** The deepest element that holds this area. */
export function holding(box: DOMRect, marks: Element): Element | null {
  let at = elementAt(box.left + box.width / 2, box.top + box.height / 2, marks);
  for (; at; at = parentOf(at)) {
    const outer = at.getBoundingClientRect();
    if (outer.left <= box.left + 1 && outer.top <= box.top + 1 && outer.right >= box.right - 1 && outer.bottom >= box.bottom - 1) return at;
  }
  return null;
}

function parentOf(element: Element): Element | null {
  const root = element.getRootNode();
  return element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}
