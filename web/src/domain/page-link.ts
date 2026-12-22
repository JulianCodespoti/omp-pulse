/**
 * Links an agent sends that only mean something on its computer.
 *
 * `http://localhost:5173/` and `/tmp/report.html` point at the computer the
 * agent runs on; tapped on the phone they opened the phone's own localhost or
 * nothing at all. Each is classified here so the transcript can open it as a
 * page preview through the daemon instead (`/api/preview/session` for a
 * port, `/api/preview/file` for a file). Pure and framework-free.
 */

export type PageLink =
  /** A dev server on the computer's loopback interface. */
  | { kind: "port"; port: number; /** Path, query and fragment, always starting with `/`. */ path: string; label: string }
  /** An HTML file, as the conversation wrote it, minus any query, fragment or `:line`. */
  | { kind: "file"; path: string; label: string };

const MAX_LENGTH = 2048;
const LOOPBACK_URL_RE = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::(\d{1,5}))?([/?#][^\s]*)?$/i;
const HTML_RE = /\.html?$/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE_RE = /^[a-z]:[\\/]/i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f\s]/;

/** A dev-server URL on the computer's loopback interface, port 1024 or above. */
function loopbackLink(href: string): PageLink | null {
  const match = LOOPBACK_URL_RE.exec(href);
  if (!match?.[1]) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  // Resolve dot segments against the server root, never against the
  // capability prefix. A pasted ../ must stay inside the preview.
  if (!URL.canParse(href)) return null;
  const address = new URL(href);
  const path = address.pathname + address.search + address.hash;
  return { kind: "port", port, path, label: `localhost:${port}${path === "/" ? "" : path}` };
}

/** Accept a port, a port and path, or a copied loopback URL. */
export function previewAddress(input: string) {
  const value = input.trim();
  const href = /^\d/.test(value) && !/^127\.|^0\./.test(value) ? "localhost:" + value : value;
  const page = pageLinkFromHref(/^https?:\/\//i.test(href) ? href : "http://" + href);
  return page?.kind === "port" ? page : null;
}

/** The file part of a path or `file://` URL when it names an HTML page. */
function htmlFile(reference: string): PageLink | null {
  const file = reference
    .replace(/[?#].*$/, "")
    .replace(/:\d+(?::\d+)?$/, "");
  if (!HTML_RE.test(file) || file.endsWith("/")) return null;
  const name = file.split(/[\\/]/).pop() ?? file;
  if (!name || name.startsWith(".")) return null;
  let label = name;
  try {
    label = decodeURIComponent(name);
  } catch {
    // A stray `%` is part of the name as written.
  }
  return { kind: "file", path: file, label };
}

/**
 * The page a Markdown link destination opens, or null for an ordinary link.
 * A loopback URL with a port, a `file://` URL to an HTML file, or a relative
 * or absolute path to one. A URL to any other host is an ordinary link.
 */
export function pageLinkFromHref(href: string): PageLink | null {
  if (!href || href.length > MAX_LENGTH || CONTROL_RE.test(href) || href.startsWith("#")) return null;
  if (/^https?:/i.test(href)) return loopbackLink(href);
  if (/^file:\/\//i.test(href)) return htmlFile(href);
  if (SCHEME_RE.test(href) && !DRIVE_RE.test(href)) return null;
  return htmlFile(href);
}

/**
 * The page a bare token in prose or inline code opens. Stricter than a link
 * destination: a word such as `index.html` alone stays text, so a file path
 * needs a folder (`out/report.html`, `/tmp/report.html`, `C:\\x\\r.html`).
 */
export function pageLinkFromText(text: string): PageLink | null {
  const token = text.trim();
  if (!token || CONTROL_RE.test(token)) return null;
  if (/^(?:https?|file):/i.test(token)) return pageLinkFromHref(token);
  if (!/[\\/]/.test(token)) return null;
  return pageLinkFromHref(token);
}
