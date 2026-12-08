//! Tokenises fenced code off the main thread for `code-plugin.ts`.
//!
//! Highlighting a fence on the page blocked it for about 410 ms on a slow
//! phone (6x CPU throttle) the moment a streaming reply closed its first code
//! block: the JS regex engine compiles the grammar (about 216 ms) and then
//! tokenises, all synchronously, mid-stream. Here the same shared-highlighter
//! code runs in a worker and only the token tree crosses back.

/// <reference lib="webworker" />
import { bundledLanguages, bundledLanguagesInfo, type BundledLanguage, type TokensResult } from "shiki";
import type { ThemeInput } from "@streamdown/code";
import { highlighterFor, themeName } from "./shiki-highlighter";

export interface HighlightRequest {
  id: number;
  code: string;
  /** As the fence names it, lower-cased: an alias resolves here. */
  language: string;
  themes: [ThemeInput, ThemeInput];
}

export type HighlightResponse = { id: number; result: TokensResult } | { id: number; error: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

// A Map, not an object: a fence tagged `constructor` must not hit the prototype.
const aliases = new Map(
  bundledLanguagesInfo.flatMap((info) => (info.aliases ?? []).map((alias) => [alias, info.id] as const)),
);
const supported = new Set(Object.keys(bundledLanguages));

scope.onmessage = (event: MessageEvent<HighlightRequest>) => {
  const { id, code, language, themes } = event.data;
  const resolved = aliases.get(language) ?? language;
  highlighterFor(supported.has(resolved) ? resolved : "text", themes)
    .then((highlighter) => {
      const lang = highlighter.getLoadedLanguages().includes(resolved) ? resolved : "text";
      const result = highlighter.codeToTokens(code, {
        lang: lang as BundledLanguage,
        themes: { light: themeName(themes[0]), dark: themeName(themes[1]) },
      });
      scope.postMessage({ id, result } satisfies HighlightResponse);
    })
    .catch((error: unknown) => {
      scope.postMessage({ id, error: String(error) } satisfies HighlightResponse);
    });
};
