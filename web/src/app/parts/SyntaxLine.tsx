import { useEffect, useState } from "react";
import type { TokensResult, BundledLanguage } from "shiki";

// Highlighting tokenizes on the main thread; past this many characters the
// pass would stall the sheet, so a larger file stays plain text.
const HIGHLIGHT_MAX_CHARS = 100_000;

// Grammars the build ships (allowedShikiLangs in vite.config.ts); an extension
// outside this map is shown as plain text. A Map: an extension called
// `constructor` must not hit the prototype.
export const EXTENSION_GRAMMAR = new Map<string, BundledLanguage>([
  ["ts", "typescript"], ["mts", "typescript"], ["cts", "typescript"],
  ["tsx", "tsx"],
  ["js", "javascript"], ["mjs", "javascript"], ["cjs", "javascript"],
  ["jsx", "jsx"],
  ["json", "json"], ["jsonc", "jsonc"],
  ["rs", "rust"],
  ["py", "python"],
  ["sh", "bash"], ["bash", "bash"], ["zsh", "bash"],
  ["toml", "toml"],
  ["yaml", "yaml"], ["yml", "yaml"],
  ["css", "css"],
  ["html", "html"], ["htm", "html"],
  ["svg", "html"],
  ["md", "markdown"], ["markdown", "markdown"],
  ["diff", "diff"], ["patch", "diff"],
]);

const LANGUAGE_NAME: Record<string, string> = {
  md: "Markdown",
  markdown: "Markdown",
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  json: "JSON",
  rs: "Rust",
  py: "Python",
  go: "Go",
  sh: "Shell",
  toml: "TOML",
  yaml: "YAML",
  yml: "YAML",
  css: "CSS",
  html: "HTML",
  svg: "SVG",
  kt: "Kotlin",
  java: "Java",
  txt: "Text",
};

export function languageName(tag: string): string | undefined {
  if (Object.hasOwn(LANGUAGE_NAME, tag)) return LANGUAGE_NAME[tag];
  // Fences often name a grammar (typescript), files use an extension (ts).
  for (const [ext, language] of EXTENSION_GRAMMAR) if (language === tag) return LANGUAGE_NAME[ext];
  return undefined;
}

// Shiki's own line split, so token lines and text lines stay index-aligned.
export const LINE_BREAK = /\r\n|\r|\n/;

/**
 * Colours for a file, arriving after its plain text is already on screen. The
 * highlighter is a lazy chunk (the code-plugin the markdown fences use), so a
 * file never waits for it; any failure leaves the plain text.
 */
export function useHighlightedTokens(content: string, language: BundledLanguage | null): TokensResult["tokens"] | null {
  const [result, setResult] = useState<{ content: string; language: string; tokens: TokensResult["tokens"] } | null>(null);
  useEffect(() => {
    if (!language || content.length > HIGHLIGHT_MAX_CHARS) return;
    let live = true;
    const apply = (tokens: TokensResult) => {
      if (live) setResult({ content, language, tokens: tokens.tokens });
    };
    import("@/components/code-plugin")
      .then(({ code }) => {
        if (!live) return;
        const hit = code.highlight({ code: content, language, themes: code.getThemes() }, apply);
        if (hit) apply(hit);
      })
      .catch(() => {
        // Plain text is the designed fallback; nothing to report to the reader.
      });
    return () => { live = false; };
  }, [content, language]);
  return result && result.content === content && result.language === language ? result.tokens : null;
}

// Streamdown's token colouring: the light colour in --sdm-c, the dark one in --shiki-dark.
const TOKEN_CLASS = "text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]";

export type SyntaxTokens = TokensResult["tokens"][number];

/** Offset within the displayed line, independent of hunk prefixes or wrapping. */
export function SyntaxLine({ tokens, change, tint }: {
  tokens: SyntaxTokens;
  change?: [number, number];
  tint?: string;
}) {
  let offset = 0;
  return tokens.map((token, index) => {
    const style: Record<string, string> = {};
    const color = token.htmlStyle?.color ?? token.color;
    if (color) style["--sdm-c"] = color;
    const dark = token.htmlStyle?.["--shiki-dark"];
    if (dark) style["--shiki-dark"] = dark;
    const text = token.content;
    const start = change ? Math.max(0, change[0] - offset) : 0;
    const end = change ? Math.min(text.length, change[1] - offset) : 0;
    offset += text.length;
    return (
      <span key={index} className={TOKEN_CLASS} style={style}>
        {end > start ? <>{text.slice(0, start)}<span className={tint}>{text.slice(start, end)}</span>{text.slice(end)}</> : text}
      </span>
    );
  });
}
