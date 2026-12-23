import { strFromU8, unzipSync } from "fflate";

/**
 * Reading the parts of a Word or Excel file: a zip of XML.
 *
 * The file came from an agent, so its declared sizes are checked before
 * anything is inflated: a few KB of zip can claim gigabytes, and the phone's
 * WebView dies with the whole app when it runs out of memory.
 */
const MAX_PART_BYTES = 48 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

/** A file the viewer cannot show, with a sentence the reader can act on. */
export class UnreadableFile extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableFile";
  }
}

export type OfficeParts = ReadonlyMap<string, Uint8Array>;

/** Unpack the parts `wanted` accepts. */
export function openOffice(bytes: Uint8Array, wanted: (name: string) => boolean): OfficeParts {
  let total = 0;
  let oversized = false;
  let parts: Record<string, Uint8Array>;
  try {
    parts = unzipSync(bytes, {
      filter: (part) => {
        if (!wanted(part.name)) return false;
        total += part.originalSize;
        if (part.originalSize > MAX_PART_BYTES || total > MAX_TOTAL_BYTES) oversized = true;
        return !oversized;
      },
    });
  } catch {
    // An old .doc renamed to .docx, a password-protected file (which is not a
    // zip at all) and a half-written one all end here.
    throw new UnreadableFile("This file is damaged, password-protected or not really an Office document.");
  }
  if (oversized) throw new UnreadableFile("This file is too big to show here.");
  return new Map(Object.entries(parts));
}

export function partText(parts: OfficeParts, name: string): string | null {
  const bytes = parts.get(name);
  return bytes ? strFromU8(bytes) : null;
}

export function parseXml(text: string): Element {
  // No Office part carries a document type; one here only defines entities to expand.
  if (/<!DOCTYPE/i.test(text.slice(0, 2048))) throw new UnreadableFile("This file is damaged.");
  const root = new DOMParser().parseFromString(text, "application/xml").documentElement;
  if (!root || root.localName === "parsererror" || root.getElementsByTagName("parsererror").length > 0) {
    throw new UnreadableFile("This file is damaged.");
  }
  return root;
}

export function partXml(parts: OfficeParts, name: string): Element | null {
  const text = partText(parts, name);
  return text === null ? null : parseXml(text);
}

/** Direct children named `name`, whatever namespace prefix the writer chose. */
export function childrenNamed(parent: Element | null | undefined, name: string): Element[] {
  const found: Element[] = [];
  for (let child = parent?.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === name) found.push(child);
  }
  return found;
}

export function childNamed(parent: Element | null | undefined, name: string): Element | null {
  for (let child = parent?.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === name) return child;
  }
  return null;
}

/** An attribute by its local name: Word prefixes them (`w:val`), Excel does not (`val`). */
export function attribute(element: Element | null | undefined, name: string): string | null {
  if (!element) return null;
  for (const attr of element.attributes) if (attr.localName === name) return attr.value;
  return null;
}

/** Relationship id → target, for the part whose `.rels` file is `name`. External targets keep their URL. */
export function relationships(parts: OfficeParts, name: string): Map<string, { target: string; external: boolean }> {
  const out = new Map<string, { target: string; external: boolean }>();
  for (const relation of childrenNamed(partXml(parts, name), "Relationship")) {
    const id = attribute(relation, "Id");
    const target = attribute(relation, "Target");
    if (id && target) out.set(id, { target, external: attribute(relation, "TargetMode") === "External" });
  }
  return out;
}

/** A relationship target as a part name: relative to `folder`, or absolute from the package root. */
export function partName(folder: string, target: string): string {
  const segments: string[] = [];
  for (const segment of (target.startsWith("/") ? target : `${folder}/${target}`).split("/")) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  return segments.join("/");
}
