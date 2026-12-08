import type { TokensResult } from "shiki";
import type { CodeHighlighterPlugin, ThemeInput } from "@streamdown/code";
import { themeName } from "./shiki-highlighter";
import type { HighlightRequest, HighlightResponse } from "./shiki.worker";

// Streamdown's fenced-code highlighter, equivalent to `@streamdown/code`'s
// `code` plugin (same alias resolution, forgiving JS regex engine, per-language
// highlighter, themes and cache key) with two differences. First, highlighters
// come from shiki-highlighter.ts, shared with tool and file code blocks.
// Second, its token cache is bounded. The upstream plugin keeps every
// highlighted block's token tree in a module-level Map for the life of the
// page. Each token carries both themes' styles, so a long-lived WebView
// retained tens of MB of trees for blocks long since scrolled out, evicted or
// left behind in other sessions. Mounted blocks
// keep their own tokens; the cache only spares a remount from re-highlighting.

// Third: tokenising runs in a worker (shiki.worker.ts). On the page it blocked
// the main thread for about 410 ms (6x CPU throttle) the moment a streaming
// reply closed a fence, freezing the stream mid-reply. The page never touches
// shiki's language table either: reading it here made Rollup emit every grammar
// chunk twice, once for the page and once for the worker (about 9 MB more in
// `public/app`, so in the binary and the APK). Aliases resolve in the worker,
// and a language it does not know is drawn as plain text there. Where the
// worker cannot start, a fence stays plain, as it does before its highlight
// arrives.

// Only for the cache key: the worker resolves aliases.
const normaliseLanguage = (language: string) => language.trim().toLowerCase();

// Token trees cost far more than their source; bound by both count and source.
const TOKENS_MAX_ENTRIES = 64;
const TOKENS_MAX_SOURCE_CHARS = 256 * 1024;
const BACKGROUND_CLEAR_MS = 60_000;
const tokens = new Map<string, { result: TokensResult; chars: number }>();
let tokenChars = 0;
const waiting = new Map<string, Set<(result: TokensResult) => void>>();

// When the phone sits backgrounded, free cached detached token trees back to
// V8; mounted code blocks keep their own state so nothing flickers on return.
if (typeof document !== "undefined") {
  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (clearTimer === null && tokens.size > 0) {
        clearTimer = setTimeout(() => {
          clearTimer = null;
          if (document.visibilityState === "hidden") {
            tokens.clear();
            tokenChars = 0;
          }
        }, BACKGROUND_CLEAR_MS);
      }
    } else if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
  });
}

function cachedTokens(key: string): TokensResult | null {
  const hit = tokens.get(key);
  if (!hit) return null;
  // Map order is insertion order: reinserting a hit makes it the newest.
  tokens.delete(key);
  tokens.set(key, hit);
  return hit.result;
}

function cacheTokens(key: string, result: TokensResult, chars: number): void {
  const previous = tokens.get(key);
  if (previous) {
    tokens.delete(key);
    tokenChars -= previous.chars;
  }
  if (chars > TOKENS_MAX_SOURCE_CHARS) return;
  tokens.set(key, { result, chars });
  tokenChars += chars;
  while (tokens.size > TOKENS_MAX_ENTRIES || tokenChars > TOKENS_MAX_SOURCE_CHARS) {
    const oldest = tokens.entries().next().value;
    if (!oldest) break;
    tokens.delete(oldest[0]);
    tokenChars -= oldest[1].chars;
  }
}

type Job = Omit<HighlightRequest, "id">;

let worker: Worker | null | undefined;
let nextJob = 1;
const jobs = new Map<number, { resolve: (result: TokensResult) => void; reject: (error: Error) => void }>();

function highlightWorker(): Worker | null {
  if (worker !== undefined) return worker;
  worker = null;
  if (typeof Worker === "undefined") return null;
  try {
    const created = new Worker(new URL("./shiki.worker.ts", import.meta.url), { type: "module" });
    created.onmessage = (event: MessageEvent<HighlightResponse>) => {
      const job = jobs.get(event.data.id);
      if (!job) return;
      jobs.delete(event.data.id);
      if ("result" in event.data) job.resolve(event.data.result);
      else job.reject(new Error(event.data.error));
    };
    // A worker that fails to load (an old cached shell, a blocked script) fails every
    // waiting job, so each fence settles as plain code instead of waiting for ever.
    created.onerror = () => {
      worker = null;
      created.terminate();
      const pending = [...jobs.values()];
      jobs.clear();
      for (const job of pending) job.reject(new Error("highlight worker failed"));
    };
    worker = created;
  } catch {
    worker = null;
  }
  return worker;
}

function tokenize(job: Job): Promise<TokensResult> {
  const target = highlightWorker();
  if (!target) return Promise.reject(new Error("no highlight worker"));
  const id = nextJob++;
  return new Promise<TokensResult>((resolve, reject) => {
    jobs.set(id, { resolve, reject });
    target.postMessage({ id, ...job } satisfies HighlightRequest);
  });
}

function createBoundedCodePlugin(
  themes: [ThemeInput, ThemeInput] = ["github-light", "github-dark"],
): CodeHighlighterPlugin {
  return {
    name: "shiki",
    type: "code-highlighter",
    // Streamdown never asks; the worker draws a language it does not know as plain text.
    supportsLanguage: () => true,
    getSupportedLanguages: () => [],
    getThemes: () => themes,
    highlight({ code, language, themes: requested }, callback) {
      const lang = normaliseLanguage(language);
      const names = [themeName(requested[0]), themeName(requested[1])] as const;
      const head = code.slice(0, 100);
      const tail = code.length > 100 ? code.slice(-100) : "";
      const key = `${lang}:${names[0]}:${names[1]}:${code.length}:${head}:${tail}`;
      const hit = cachedTokens(key);
      if (hit) return hit;
      // One tokenize per key: a block re-rendering while its first highlight
      // is in flight joins that job instead of starting a second identical one.
      const inFlight = waiting.get(key);
      if (inFlight) {
        if (callback) inFlight.add(callback);
        return null;
      }
      waiting.set(key, new Set(callback ? [callback] : []));
      tokenize({ code, language: lang, themes: requested })
        .then((result) => {
          cacheTokens(key, result, code.length);
          const listeners = waiting.get(key);
          waiting.delete(key);
          if (listeners) for (const listener of listeners) listener(result);
        })
        .catch((error: unknown) => {
          console.error("[Streamdown Code] Failed to highlight code:", error);
          waiting.delete(key);
        });
      return null;
    },
  };
}

export const code = createBoundedCodePlugin();
