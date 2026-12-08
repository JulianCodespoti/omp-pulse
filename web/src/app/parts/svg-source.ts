/**
 * SVG text from a file or a reply, checked before it is handed to an `<img>`.
 * The picture is only ever shown as an image (never inlined as markup), so the
 * browser runs no script in it and loads nothing external; this check is for
 * the reader's sake (a clear fallback instead of a broken-image icon) and to
 * keep the work bounded.
 */

/** Past this many characters a source is not previewed (the parse and raster work must stay small on a phone). */
export const SVG_PREVIEW_MAX_CHARS = 262_144;

export type SvgProblem = "empty" | "too-large" | "unsafe" | "malformed" | "decode";

export type PreparedSvg = { ok: true; source: string } | { ok: false; problem: SvgProblem };

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
// Optional XML declaration and comments, then the root tag's opening.
const ROOT_OPEN = /^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?=[\s/>])/;
// An internal DTD subset can declare entities that expand exponentially.
const ENTITY_DECLARATION = /<!ENTITY/i;

/**
 * Validates `text` as a standalone SVG document and returns the text to show.
 * A root without `xmlns` (common in generated SVG) gets the SVG namespace,
 * which an image requires; nothing else is rewritten.
 */
export function prepareSvg(text: string): PreparedSvg {
  const source = text.trim();
  if (!source) return { ok: false, problem: "empty" };
  if (source.length > SVG_PREVIEW_MAX_CHARS) return { ok: false, problem: "too-large" };
  if (ENTITY_DECLARATION.test(source)) return { ok: false, problem: "unsafe" };
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(source, "image/svg+xml");
  } catch {
    return { ok: false, problem: "malformed" };
  }
  const root = doc.documentElement;
  // Chrome nests <parsererror> in the partial tree; Firefox makes it the root.
  if (!root || root.localName !== "svg" || doc.getElementsByTagName("parsererror").length > 0) {
    return { ok: false, problem: "malformed" };
  }
  if (root.namespaceURI === SVG_NAMESPACE) return { ok: true, source };
  if (root.namespaceURI !== null) return { ok: false, problem: "malformed" };
  const open = ROOT_OPEN.exec(source);
  if (!open) return { ok: false, problem: "malformed" };
  return { ok: true, source: `${open[0]} xmlns="${SVG_NAMESPACE}"${source.slice(open[0].length)}` };
}

/** One sentence for the reader about why no picture is shown. */
export function svgProblemMessage(problem: SvgProblem, truncated = false): string {
  if (truncated) return "Only the start of this SVG was loaded, so it can’t be previewed.";
  switch (problem) {
    case "empty": return "This SVG is empty.";
    case "too-large": return "This SVG is too large to preview.";
    case "unsafe": return "This SVG declares entities, so it isn’t previewed.";
    case "decode": return "This SVG couldn’t be drawn.";
    case "malformed": return "This SVG isn’t valid, so it can’t be previewed.";
  }
}
