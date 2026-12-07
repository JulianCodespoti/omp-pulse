/**
 * Historical `sandbox:/mnt/data/…` image references.
 *
 * Some assistants' replies point at a picture with a link scheme that only ever
 * resolved inside their own sandbox. Pulse never fetches such an address. It
 * hands the whole reference, byte for byte, to the daemon, which serves it only
 * where it matches an image on this computer for the conversation embedding it.
 *
 * This is the page's half of that contract: a strict syntactic gate so nothing
 * but a plain raster file directly under `/mnt/data/` is offered to the daemon.
 * Pure and framework-free.
 */

export const SANDBOX_IMAGE_PREFIX = "sandbox:/mnt/data/";

const MAX_LENGTH = 2048;
const RASTER_EXTENSION_RE = /\.(?:png|jpe?g|gif|webp|avif)$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const PERCENT_ESCAPE_RE = /%(?![0-9A-Fa-f]{2})/;

/**
 * Whether `src` is exactly `sandbox:/mnt/data/<file>.<raster extension>`, with
 * nested folders allowed. Refused: any other prefix (a different case, an
 * authority such as `sandbox://mnt/data/`, another root), a query or fragment,
 * a backslash, whitespace or control character, an empty, `.` or `..` segment
 * (also when percent-encoded), a percent-encoded separator, a malformed
 * percent escape, and any extension that is not PNG, JPG, JPEG, GIF, WebP or
 * AVIF. Percent-encoded spaces (`%20`) are fine.
 */
export function isSandboxImagePath(src: string): boolean {
  if (!src.startsWith(SANDBOX_IMAGE_PREFIX) || src.length > MAX_LENGTH) return false;
  const rest = src.slice(SANDBOX_IMAGE_PREFIX.length);
  if (rest === "" || /[?#\\\s]/.test(rest) || CONTROL_RE.test(rest) || PERCENT_ESCAPE_RE.test(rest)) return false;
  const segments = rest.split("/");
  let name = "";
  for (const segment of segments) {
    if (segment === "") return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // Not valid UTF-8 once decoded: not a name any file system walk can match.
      return false;
    }
    if (decoded === "." || decoded === ".." || /[/\\]/.test(decoded) || CONTROL_RE.test(decoded)) return false;
    name = decoded;
  }
  return RASTER_EXTENSION_RE.test(name);
}

/** The file name a reference ends in, decoded, for a label. Null unless valid. */
export function sandboxImageName(src: string): string | null {
  if (!isSandboxImagePath(src)) return null;
  const last = src.slice(src.lastIndexOf("/") + 1);
  return decodeURIComponent(last);
}
