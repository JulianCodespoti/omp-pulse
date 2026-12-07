/**
 * Pictures a reply embeds with the benign HTML `<img>` tag, and the shared
 * rules for which sources a reply may embed at all. Pure and framework-free.
 *
 * Replies are Markdown and raw HTML stays inert text, but agents write
 * `<img src="shot.png" alt="…" width="340">` constantly (READMEs, reports). The
 * tag is read as an ordinary Markdown image: only `src`, `alt` and an integer
 * `width` are taken from it. Presentational attributes (`height`, `title`, …)
 * are tolerated and dropped; a tag carrying anything else (`onerror`, `style`,
 * `srcset`, …) is not an embed and stays literal text.
 * Historical `sandbox:/mnt/data/…` image references are embeddable too, as images
 * and as labelled links (`isSandboxImagePath` is the only gate).
 * Nothing here fetches or resolves a URL: `ImagePart` classifies the source.
 */
import type { Html, Image, Link, Paragraph, Root } from "mdast";
import { isSandboxImagePath } from "@/domain/sandbox-image";

export interface EmbeddedImage {
  src: string;
  alt: string;
  /** Author's `width` in CSS px, an integer in 1..MAX_WIDTH. */
  width?: number;
}

const MAX_WIDTH = 4096;
const MAX_SRC_LENGTH = 2048;

/** Cheap gate: text without this can hold no HTML image. */
export const HTML_IMG_HINT_RE = /<img/i;
/**
 * Cheap gate for the parsed engine's image plugin: an html tag, a Markdown
 * image, or a link to a sandbox image.
 */
export const IMAGE_HINT_RE = /<img|!\[|\]\(\s*<?sandbox:|<sandbox:/i;

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
/** Site paths the app serves itself are never computer files. */
const SITE_PATH_RE = /^\/(?:api|app|assets)\//;

/**
 * A scheme-less path on the session's computer: workspace relative
 * (`shots/a.png`, `./a.png`, `../a.png`) or absolute (`/tmp/a.png`). Anything
 * with a scheme, a protocol-relative `//host`, a Windows separator or a
 * control character is not.
 */
export function isComputerImagePath(src: string): boolean {
  if (!src || src.length > MAX_SRC_LENGTH) return false;
  if (SCHEME_RE.test(src) || src.startsWith("//") || src.startsWith("#") || src.startsWith("?")) return false;
  if (src.includes("\\") || CONTROL_RE.test(src)) return false;
  return !SITE_PATH_RE.test(src);
}

/** An HTTPS image: a real host and no embedded credentials. */
export function isHttpsImage(src: string): boolean {
  if (!src.startsWith("https://") && !src.startsWith("HTTPS://")) return false;
  if (src.length > MAX_SRC_LENGTH || CONTROL_RE.test(src) || /\s/.test(src)) return false;
  try {
    const url = new URL(src);
    return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** Sources a `<img>` tag may name. Markdown images keep their existing wider rules. */
export function isEmbeddableHtmlImageSrc(src: string): boolean {
  return isComputerImagePath(src) || isHttpsImage(src) || isSandboxImagePath(src);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decodeEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]+));/g, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? whole;
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    // Control characters are never wanted in an alt or a path.
    if (code < 0x20 || code === 0x7f || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    return String.fromCodePoint(code);
  });
}

// One attribute: name, optionally `= "v"`, `= 'v'` or `= v`. An unquoted value
// holds no `/`: the Markdown parser reads such a tag as text, so neither engine
// may call it a picture (`src=a/b.png` must be quoted).
const ATTRIBUTE_RE = /\s+([^\s"'<>/=`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/y;
/** Attributes a benign tag may carry; only src, alt and width are ever used. */
const TOLERATED_ATTRIBUTES = new Set(["src", "alt", "width", "height", "title", "loading", "decoding", "align"]);
const IMG_OPEN_RE = /<img(?=[\s/>])/iy;

/**
 * Reads one `<img …>` tag starting exactly at `index`. Returns null for
 * anything that is not a complete, well-formed tag with a safe `src`; the
 * caller then treats the text as it always did. `end` is just past the `>`.
 */
export function readImgTag(text: string, index: number): (EmbeddedImage & { end: number }) | null {
  IMG_OPEN_RE.lastIndex = index;
  if (!IMG_OPEN_RE.test(text)) return null;
  let pos = index + 4;
  let src: string | undefined;
  let alt: string | undefined;
  let width: string | undefined;
  const seen = new Set<string>();
  for (;;) {
    ATTRIBUTE_RE.lastIndex = pos;
    const attribute = ATTRIBUTE_RE.exec(text);
    if (!attribute) break;
    pos = ATTRIBUTE_RE.lastIndex;
    const name = attribute[1]!.toLowerCase();
    if (!TOLERATED_ATTRIBUTES.has(name)) return null;
    // As in HTML, the first of a repeated attribute wins.
    if (seen.has(name)) continue;
    seen.add(name);
    const value = attribute[2] ?? attribute[3] ?? attribute[4];
    if (name === "src") src = value;
    else if (name === "alt") alt = value ?? "";
    else if (name === "width") width = value;
  }
  const close = /\s*\/?>/y;
  close.lastIndex = pos;
  if (!close.test(text)) return null;
  if (src === undefined) return null;
  const decoded = decodeEntities(src).trim();
  if (!isEmbeddableHtmlImageSrc(decoded)) return null;
  const image: EmbeddedImage & { end: number } = { src: decoded, alt: decodeEntities(alt ?? ""), end: close.lastIndex };
  const columns = width === undefined ? null : /^\s*(\d{1,4})\s*(?:px)?\s*$/i.exec(decodeEntities(width));
  if (columns) {
    const value = Number.parseInt(columns[1]!, 10);
    if (value >= 1 && value <= MAX_WIDTH) image.width = value;
  }
  return image;
}

/** Layout-only wrappers READMEs put around a picture; dropped, never rendered. */
const WRAPPERS = new Set(["p", "div", "center", "figure", "br"]);
const WRAPPER_RE = /<(\/?)(p|div|center|figure|br)(?=[\s/>])/iy;
const WRAPPER_ALIGN_RE = /^(?:left|center|right|justify)$/i;

/**
 * A plain wrapper tag at `index`: no attribute but a tidy `align`, or it is not
 * a wrapper (`<div onclick=…>`, `<p style=…>` stay text).
 */
function readWrapperTag(text: string, index: number): { end: number; name: string; closing: boolean } | null {
  WRAPPER_RE.lastIndex = index;
  const open = WRAPPER_RE.exec(text);
  if (!open) return null;
  const closing = open[1] === "/";
  let pos = WRAPPER_RE.lastIndex;
  for (;;) {
    ATTRIBUTE_RE.lastIndex = pos;
    const attribute = ATTRIBUTE_RE.exec(text);
    if (!attribute) break;
    pos = ATTRIBUTE_RE.lastIndex;
    const value = attribute[2] ?? attribute[3] ?? attribute[4];
    if (closing || attribute[1]!.toLowerCase() !== "align" || value === undefined || !WRAPPER_ALIGN_RE.test(value)) return null;
  }
  const close = /\s*\/?>/y;
  close.lastIndex = pos;
  return close.test(text) ? { end: close.lastIndex, name: open[2]!.toLowerCase(), closing } : null;
}

/** A `[label](sandbox:/mnt/data/…)` link, for the engine that has no parser. */
export interface SandboxLinkSegment {
  href: string;
  label: string;
}

export type ImageSegment = string | EmbeddedImage | SandboxLinkSegment;

/** Whether a segment of `splitLineImages` is a picture rather than a link. */
export function isImageSegment(segment: Exclude<ImageSegment, string>): segment is EmbeddedImage {
  return "src" in segment;
}

/**
 * Reads an html node's whole value as pictures. Null unless the value is
 * nothing but embeddable `<img>` tags, whitespace and (when `wrappers`) tidy
 * layout wrappers around them. Anything else (a comment, script, `<pre>`
 * example, caption text, a malformed or unsafe tag, an odd wrapper) leaves the
 * node exactly as the parser gave it: images are never fished out of it.
 */
export function splitHtmlImages(value: string, wrappers: boolean): EmbeddedImage[] | null {
  if (!HTML_IMG_HINT_RE.test(value)) return null;
  const out: EmbeddedImage[] = [];
  const open: string[] = [];
  let i = 0;
  while (i < value.length) {
    const ch = value[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue; }
    if (ch !== "<") return null;
    const image = readImgTag(value, i);
    if (image) {
      out.push({ src: image.src, alt: image.alt, ...(image.width ? { width: image.width } : {}) });
      i = image.end;
      continue;
    }
    const wrapper = wrappers ? readWrapperTag(value, i) : null;
    if (!wrapper) return null;
    if (wrapper.name !== "br") {
      if (!wrapper.closing) open.push(wrapper.name);
      // A closer must close the innermost wrapper still open.
      else if (open.length && open.pop() !== wrapper.name) return null;
    }
    i = wrapper.end;
  }
  return out.length ? out : null;
}

function toNode(image: EmbeddedImage): Image {
  const node: Image = { type: "image", url: image.src, alt: image.alt, title: null };
  if (image.width) node.data = { hProperties: { width: image.width } };
  return node;
}

/**
 * The renderer percent-encodes and resolves every image address
 * (`my shot.png` → `my%20shot.png`, `https://host` → `https://host/`). The
 * daemon matches an embedded address as the author wrote it, so computer paths,
 * sandbox references and HTTPS addresses keep that exact text; `ImagePart`
 * classifies it, and the daemon (not the page) is the one place a path is
 * percent-decoded.
 */
function keepAuthorSource(image: Image): void {
  if (!isComputerImagePath(image.url) && !isHttpsImage(image.url) && !isSandboxImagePath(image.url)) return;
  image.data = { ...image.data, hProperties: { ...image.data?.hProperties, src: image.url } };
}

/** A link to a sandbox image keeps its author text for the same reason. */
function keepAuthorLink(link: Link): void {
  if (!isSandboxImagePath(link.url)) return;
  link.data = { ...link.data, hProperties: { ...link.data?.hProperties, href: link.url } };
}

/** Inline tags whose content is literal example text, not markup to promote from. */
const LITERAL_OPEN_RE = /^<(?:code|pre|kbd|samp|xmp|script|style|textarea|template|noscript)(?=[\s>/])/i;
const LITERAL_CLOSE_RE = /^<\/(?:code|pre|kbd|samp|xmp|script|style|textarea|template|noscript)\s*>/i;

const PHRASING_PARENTS = new Set(["paragraph", "heading", "tableCell", "link", "linkReference", "emphasis", "strong", "delete"]);

type Parent = { type: string; children: Array<{ type: string; children?: unknown[] }> };

/**
 * Remark plugin: turns benign `<img>` html nodes into image nodes, so the
 * rest of the pipeline (sanitize, harden, `MarkdownImage`) treats them exactly
 * as Markdown images. Code never reaches it: the parser does not emit html
 * nodes inside fences or code spans.
 */
export function remarkHtmlImages() {
  return (tree: Root) => {
    const walk = (parent: Parent) => {
      const children = parent.children;
      // A block-level html node is a sibling of paragraphs; an inline one is
      // phrasing inside a paragraph, heading, cell or link.
      const block = !PHRASING_PARENTS.has(parent.type);
      let literal = 0;
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (child.type === "image") {
          keepAuthorSource(child as unknown as Image);
          continue;
        }
        if (child.type === "link") keepAuthorLink(child as unknown as Link);
        if (child.type !== "html") {
          if (Array.isArray(child.children)) walk(child as Parent);
          continue;
        }
        const value = (child as unknown as Html).value;
        if (!block) {
          // `<code><img src="a.png"></code>` is an example, not a picture.
          if (LITERAL_OPEN_RE.test(value)) literal++;
          else if (LITERAL_CLOSE_RE.test(value)) literal = Math.max(0, literal - 1);
          if (literal > 0) continue;
        }
        const images = splitHtmlImages(value, block);
        if (!images) continue;
        const nodes = images.map(toNode);
        nodes.forEach(keepAuthorSource);
        if (block) children.splice(i, 1, { type: "paragraph", children: nodes } as Paragraph);
        else {
          children.splice(i, 1, ...nodes);
          i += nodes.length - 1;
        }
      }
    };
    walk(tree as unknown as Parent);
  };
}

// ── Plain (pre-parser) engine ──────────────────────────────────────────

/** Cheap gate for the plain engine: a line without these holds no image. */
export function mayHoldImage(line: string): boolean {
  return line.includes("![") || HTML_IMG_HINT_RE.test(line) || line.includes("](sandbox:") || line.includes("](<sandbox:");
}

// `![alt](dest)` or `![alt](dest "title")`, with a `<…>` destination for spaces.
const MARKDOWN_IMAGE_RE = /!\[((?:[^\][\\]|\\.)*)\]\(\s*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\([^\s()]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/y;
// The same shape without the `!`: a link.
const MARKDOWN_LINK_RE = new RegExp(MARKDOWN_IMAGE_RE.source.slice(1), "y");

/** A backtick run's length at `index`. */
function runLength(text: string, index: number): number {
  let end = index;
  while (text[end] === "`") end++;
  return end - index;
}

const LITERAL_MARKUP_RE = /<!--|<(?:code|pre|kbd|samp|xmp|script|style|textarea|template|noscript)(?=[\s>/])/i;
// A paragraph opening with any other tag is a raw html block, not prose.
const WRAPPER_BLOCK_START_RE = /^ {0,3}<\/?(?:p|div|center|figure)(?=[\s/>])/i;
const IMG_ALONE_RE = /^ {0,3}<img(?=[\s/>])[^>]*>\s*$/i;
const RAW_BLOCK_START_RE = /^ {0,3}<(?!\/?(?:img|p|div|center|figure|br)(?=[\s/>]))[!?/A-Za-z]/;

/**
 * Whether a paragraph of the plain engine may have pictures read from it.
 * That engine sees no html structure, so it declines anything that could be
 * a comment, script, example or foreign block rather than guessing.
 */
export function plainMayPromoteImages(paragraph: string): boolean {
  if (!mayHoldImage(paragraph) || LITERAL_MARKUP_RE.test(paragraph)) return false;
  const first = paragraph.slice(0, Math.max(0, paragraph.indexOf("\n")) || paragraph.length);
  if (RAW_BLOCK_START_RE.test(first)) return false;
  // A wrapper, or an `<img>` alone on its line, opens a raw html block: as in
  // the parsed engine it is read only when the whole block is pictures.
  if (WRAPPER_BLOCK_START_RE.test(first) || IMG_ALONE_RE.test(first)) return splitHtmlImages(paragraph, true) !== null;
  return true;
}

/**
 * Splits one line of prose into text and images for the plain engine, which
 * has no parser. Returns null when the line holds no image. Inline code spans
 * and indented code are never read. Markdown images follow the same source
 * rules as the parsed engine's (`![](x)` with anything but an embeddable
 * source stays text); `<img>` tags follow `readImgTag`.
 */
export function splitLineImages(line: string): ImageSegment[] | null {
  if (!mayHoldImage(line)) return null;
  // Four spaces or a tab open an indented code block (this plain path sees no list nesting).
  if (/^(?: {4}|\t)/.test(line)) return null;
  const out: ImageSegment[] = [];
  let text = "";
  let found = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length) {
      text += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const open = runLength(line, i);
      // The span closes at the next run of exactly the same length.
      let close = -1;
      for (let j = i + open; j < line.length; j++) {
        if (line[j] !== "`") continue;
        const run = runLength(line, j);
        if (run === open) { close = j + run; break; }
        j += run - 1;
      }
      const end = close < 0 ? i + open : close;
      text += line.slice(i, end);
      i = end;
      continue;
    }
    let image: (EmbeddedImage & { end: number }) | null = null;
    if (ch === "!" && line[i + 1] === "[") {
      MARKDOWN_IMAGE_RE.lastIndex = i;
      const match = MARKDOWN_IMAGE_RE.exec(line);
      if (match) {
        const src = (match[2] ?? match[3] ?? "").replace(/\\([!-/:-@[-`{-~])/g, "$1");
        const alt = match[1]!.replace(/\\([!-/:-@[-`{-~])/g, "$1");
        if (src && (isComputerImagePath(src) || isSandboxImagePath(src) || /^(?:https?:\/\/|blob:sha256:)/i.test(src))) {
          image = { src, alt, end: MARKDOWN_IMAGE_RE.lastIndex };
        }
      }
    } else if (ch === "<") {
      image = readImgTag(line, i);
    } else if (ch === "[") {
      MARKDOWN_LINK_RE.lastIndex = i;
      const match = MARKDOWN_LINK_RE.exec(line);
      const href = match ? (match[2] ?? match[3] ?? "").replace(/\\([!-/:-@[-`{-~])/g, "$1") : "";
      if (match && isSandboxImagePath(href)) {
        if (text) out.push(text);
        text = "";
        out.push({ href, label: match[1]!.replace(/\\([!-/:-@[-`{-~])/g, "$1") });
        found = true;
        i = MARKDOWN_LINK_RE.lastIndex;
        continue;
      }
    }
    if (image) {
      if (text) out.push(text);
      text = "";
      out.push({ src: image.src, alt: image.alt, ...(image.width ? { width: image.width } : {}) });
      found = true;
      i = image.end;
      continue;
    }
    text += ch;
    i++;
  }
  if (!found) return null;
  if (text) out.push(text);
  return out;
}
