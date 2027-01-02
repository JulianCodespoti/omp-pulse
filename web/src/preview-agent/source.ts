/**
 * Which component drew an element, and where in the source. Only a development
 * build knows, each framework in a way of its own, and none of it is promised:
 * whatever is not there is left out.
 */

export interface Origin { component?: string; source?: string }

/** The parts of a React fiber that are read. */
interface Fiber {
  /** Of an owner that ran on the server: it is no fiber, and this is all there is of it. */
  name?: unknown;
  type?: unknown;
  return?: Fiber | null;
  _debugOwner?: Fiber | null;
  /** React 18 and before: the place of the JSX. */
  _debugSource?: { fileName?: string; lineNumber?: number } | null;
  /** React 19: an Error made where the JSX is. */
  _debugStack?: { stack?: string } | null;
}

interface VueInstance { type?: { __file?: string; __name?: string; name?: string } }

const named = (type: unknown): string | undefined => {
  if (typeof type === "function") return Reflect.get(type, "displayName") || type.name || undefined;
  if (typeof type !== "object" || !type) return undefined;
  // memo() and forwardRef() hold the component that has the name.
  return Reflect.get(type, "displayName") || named(Reflect.get(type, "type") ?? Reflect.get(type, "render"));
};

/**
 * A file as somebody who works on the project would name it: below the project's
 * folder where that is known, and by its whole path on the computer otherwise.
 */
export function pathOf(file: string, folder = ""): string {
  const [, scheme, path] = file.match(/^([a-z][a-z+.-]+):\/\/[^/]*([^?#]*)/i) ?? [];
  // `C:\shop\src\Cart.vue` has no scheme: that is a drive.
  const plain = scheme ? decodeURI(path!) : file.replaceAll("\\", "/").replace(/[?#].*$/, "");
  // Vite's address for a file that is outside its own folder.
  const onDisk = !scheme || scheme === "file" ? plain.replace(/^\/(?=[a-z]:)/i, "") : plain.startsWith("/@fs/") ? plain.slice(4) : null;
  if (onDisk) return folder && onDisk.startsWith(folder) ? onDisk.slice(folder.length) : onDisk;
  // A bundler's name for that folder: `/(app-pages-browser)/./src/Cart.tsx`, `/[project]/app/page.tsx`.
  return plain.replace(/^\/+(\([\w-]+\)\/|\[project\]\/)?(\.\/)?/, "");
}

const fiberOf = (element: Element): Fiber | undefined => {
  const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$") || name.startsWith("__reactInternalInstance$"));
  return key ? Reflect.get(element, key) : undefined;
};

/** The first line of a stack that is the project's own. */
function frameOf(stack: string): { url: string; line: number; column: number } | null {
  for (const line of stack.split("\n").slice(1)) {
    const frame = line.match(/((?:https?|webpack-internal|file):\/\/[^\s)]+?):(\d+):(\d+)\)?$/);
    if (frame && !/node_modules|\/@vite\/|react[-_.](jsx|dom)|\.vite\/deps/.test(frame[1]!)) {
      // React numbers its copies of a server's file: `page.js?12`.
      return { url: frame[1]!.replace(/^(file:.*)\?\d+$/, "$1"), line: Number(frame[2]), column: Number(frame[3]) };
    }
  }
  return null;
}

async function ofReact(fiber: Fiber): Promise<Origin> {
  let component: string | undefined;
  for (let at: Fiber | null | undefined = fiber._debugOwner ?? fiber.return; at && !component; at = at.return) component = typeof at.name === "string" ? at.name : named(at.type);
  const { fileName, lineNumber } = fiber._debugSource ?? {};
  if (fileName) return { component, source: `${pathOf(fileName)}:${lineNumber}` };
  const frame = frameOf(fiber._debugStack?.stack ?? "");
  if (!frame) return { component };
  return { component, source: await original(frame.url, frame.line, frame.column) };
}

export async function originOf(element: Element): Promise<Origin> {
  const fiber = fiberOf(element);
  if (fiber) return ofReact(fiber);
  for (let at: Element | null = element; at; at = at.parentElement) {
    const vue: VueInstance | undefined = Reflect.get(at, "__vueParentComponent");
    if (vue?.type) {
      const { __file: file, __name, name } = vue.type;
      return { component: name ?? __name, source: file && pathOf(file) };
    }
    const svelte: { loc?: { file?: string; line?: number } } | undefined = Reflect.get(at, "__svelte_meta");
    if (svelte?.loc?.file) return { source: `${pathOf(svelte.loc.file)}:${svelte.loc.line}` };
    const astro = at.getAttribute("data-astro-source-file");
    if (astro) return { source: `${pathOf(astro)}:${at.getAttribute("data-astro-source-loc")?.split(":")[0]}` };
  }
  return {};
}

// ── Source maps ─────────────────────────────────────────────────────────────

interface SourceMap {
  /** The folder of every source that does not say where it is. */
  sourceRoot?: string;
  sources?: string[];
  mappings?: string;
  /** One that is put together from others, each from a place in the compiled file. */
  sections?: { offset: { line: number; column: number }; map: SourceMap }[];
}

/** A map, and the address that its sources are beside. */
interface Mapped { map: SourceMap; from: string }

const maps = new Map<string, Promise<Mapped | null>>();

async function mapOf(url: string): Promise<Mapped | null> {
  // It ran on the server and no browser can load it, but Next.js has its map for the asking.
  if (url.startsWith("file:")) return { map: await (await fetch(`/__nextjs_source-map?filename=${encodeURIComponent(url)}`)).json(), from: url };
  // Dev servers put the map at the end of the file they compiled. The daemon leaves it out, unless it is asked for (`proxy.rs`).
  const script = await (await fetch(url, { cache: "no-store", headers: { "x-pulse-whole": "1" } })).text();
  const at = script.lastIndexOf("//# sourceMappingURL=");
  const address = at < 0 ? "" : script.slice(at + 21).split(/\s/)[0]!;
  if (!address) return null;
  const beside = new URL(address, url);
  return { map: await (await fetch(beside)).json(), from: beside.protocol === "data:" ? url : beside.href };
}

/** `src/Pricing.tsx:21` for a place in a compiled file. */
async function original(url: string, line: number, column: number): Promise<string | undefined> {
  // A line of the compiled file would mislead, so without a map only the file is named. A chunk's name says nothing.
  const unmapped = /\/chunks\/|\/_next\//.test(url) ? undefined : pathOf(url);
  if (!url.startsWith(location.origin) && !url.startsWith("file:")) return unmapped;
  let map = maps.get(url);
  if (!map) maps.set(url, map = mapOf(url).catch(() => null));
  const mapped = await map;
  const place = mapped && placeIn(mapped.map, line - 1, column - 1);
  if (!place) return unmapped;
  // A server's code lies in the project that it was compiled from.
  const [, folder] = url.match(/^file:\/\/(.*\/)\.next\//) ?? [];
  return `${pathOf(new URL(place.source, mapped.from).href, folder && decodeURI(folder))}:${place.line + 1}`;
}

const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** The numbers in one segment of a source map: base64 VLQ. */
function numbers(segment: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const letter of segment) {
    const digit = DIGITS.indexOf(letter);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    out.push(value & 1 ? -(value >> 1) : value >> 1);
    value = shift = 0;
  }
  return out;
}

/** Where the last mapping before this place of the compiled file leads. All zero-based. */
export function placeIn(map: SourceMap, line: number, column: number): { source: string; line: number } | null {
  const section = map.sections?.findLast(({ offset }) => offset.line < line || (offset.line === line && offset.column <= column));
  if (section) return placeIn(section.map, line - section.offset.line, line === section.offset.line ? column - section.offset.column : column);
  let source = 0;
  let from = 0;
  let found: { source: string; line: number } | null = null;
  const folder = map.sourceRoot?.replace(/\/?$/, "/") ?? "";
  for (const [index, segments] of (map.mappings ?? "").split(";", line + 1).entries()) {
    let at = 0;
    for (const segment of segments ? segments.split(",") : []) {
      const [step = 0, file, down] = numbers(segment);
      at += step;
      const isHere = index === line && at <= column;
      if (file === undefined || down === undefined) {
        // What the compiler added is from no file.
        if (isHere) found = null;
        continue;
      }
      source += file;
      from += down;
      const name = map.sources?.[source];
      if (isHere) found = name ? { source: /^(\/|[a-z][\w+.-]*:)/i.test(name) ? name : folder + name, line: from } : null;
    }
  }
  return found;
}
