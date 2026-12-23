/**
 * What a file is for the reader, by its name.
 *
 * The file viewer picks how to show a file from this, and the "files made"
 * list under a reply picks which files are results worth offering. Pure and
 * framework-free.
 */

export type FileKind =
  | "image"
  | "svg"
  | "pdf"
  | "markdown"
  | "word"
  | "sheet"
  | "table"
  | "model"
  | "video"
  | "page"
  /** A result the phone can hand to another app but not draw itself. */
  | "document"
  /** Everything else: source code, configuration, logs. */
  | "text";

const KINDS: Readonly<Record<string, FileKind>> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image", bmp: "image",
  svg: "svg",
  pdf: "pdf",
  md: "markdown", markdown: "markdown",
  docx: "word",
  xlsx: "sheet",
  csv: "table", tsv: "table",
  stl: "model",
  mp4: "video", webm: "video", mov: "video",
  html: "page", htm: "page",
  doc: "document", xls: "document", ppt: "document", pptx: "document", odt: "document", ods: "document",
  rtf: "document", epub: "document", zip: "document", "3mf": "document", step: "document", stp: "document",
  mp3: "document", wav: "document", m4a: "document", ogg: "document", flac: "document", ics: "document", apk: "document",
  tar: "document", gz: "document", tgz: "document", "7z": "document",
};

/** The lower-case extension, or "" when the name has none. */
export function fileExtension(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  const dot = base.lastIndexOf(".");
  return dot < 0 || dot === base.length - 1 ? "" : base.slice(dot + 1).toLowerCase();
}

export function fileKind(path: string): FileKind {
  const extension = fileExtension(path);
  return Object.hasOwn(KINDS, extension) ? KINDS[extension]! : "text";
}

/** Kinds drawn from the file's bytes, whatever its first bytes look like. */
export function drawnFromBytes(kind: FileKind): kind is "image" | "pdf" | "word" | "sheet" | "model" | "video" {
  return kind === "image" || kind === "pdf" || kind === "word" || kind === "sheet" || kind === "model" || kind === "video";
}
