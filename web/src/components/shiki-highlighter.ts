import {
  createHighlighter,
  createJavaScriptRegexEngine,
  type BundledLanguage,
  type BundledTheme,
  type HighlighterGeneric,
  type RegexEngine,
} from "shiki";
import type { ThemeInput } from "@streamdown/code";

// The ONE place the app creates a Shiki highlighter. Markdown fences
// (code-plugin.ts) and tool/file code blocks (ai-elements/code-block.tsx) both
// share a single Highlighter instance and single JS regex engine, loading each
// language grammar and theme lazily on demand.
//
// WHY ONE HIGHLIGHTER + ONE ENGINE: the JS regex engine caches every compiled
// pattern, and each separate Highlighter duplicates the theme registry and
// Shiki core tables. Sharing one Highlighter keeps multi-language chats to a
// single grammar/theme table and evicts rejected loads so transient network
// hiccups can retry.
//
// `forgiving` skips a pattern the JS engine cannot translate instead of
// failing the whole highlight; the fence plugin already relied on it.

export type Highlighter = HighlighterGeneric<BundledLanguage, BundledTheme>;

let shared: Promise<Highlighter> | null = null;
const loadedThemes = new Map<string, Promise<void>>();
const loadedLangs = new Map<string, Promise<void>>();

export const themeName = (theme: ThemeInput) =>
  typeof theme === "string" ? theme : (theme.name ?? "custom");

function getSharedHighlighter(): Promise<Highlighter> {
  if (!shared) {
    const engine: RegexEngine = createJavaScriptRegexEngine({ forgiving: true });
    shared = createHighlighter({ themes: [], langs: [], engine }).catch((err) => {
      shared = null;
      throw err;
    });
  }
  return shared;
}

function ensureTheme(highlighter: Highlighter, theme: ThemeInput): Promise<void> {
  const key = themeName(theme);
  let task = loadedThemes.get(key);
  if (!task) {
    task = highlighter.loadTheme(theme as BundledTheme).catch((err) => {
      loadedThemes.delete(key);
      throw err;
    });
    loadedThemes.set(key, task);
  }
  return task;
}

function ensureLanguage(highlighter: Highlighter, language: string): Promise<void> {
  let task = loadedLangs.get(language);
  if (!task) {
    task = highlighter.loadLanguage(language as BundledLanguage).catch((err) => {
      loadedLangs.delete(language);
      throw err;
    });
    loadedLangs.set(language, task);
  }
  return task;
}

/** Shared highlighter with the requested language and themes loaded on demand. */
export async function highlighterFor(language: string, themes: readonly [ThemeInput, ThemeInput]): Promise<Highlighter> {
  const highlighter = await getSharedHighlighter();
  await Promise.all([
    ensureTheme(highlighter, themes[0]),
    ensureTheme(highlighter, themes[1]),
    ensureLanguage(highlighter, language),
  ]);
  return highlighter;
}
