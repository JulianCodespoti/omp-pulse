/** A recogniser hypothesis may be edited but never authorises delivery. */
export type TranscriptQuality = "final" | "partial";

/** Always project from the same base. Android updates replace the whole hypothesis. */
export function dictatedText(prefix: string, words: string): string {
  return prefix && words && !/\s$/.test(prefix) ? `${prefix} ${words}` : prefix + words;
}
