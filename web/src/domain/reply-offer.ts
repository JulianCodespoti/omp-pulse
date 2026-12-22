/** A composer prediction belongs to the saved turn, not to the user's draft. */
import { leadsWithCommand } from "./composer-route";

export interface ReplyOffer {
  readonly sessionPath: string;
  readonly id: string;
  readonly leaf: string;
  readonly choices: readonly string[];
}

/** omp writes one line per alternative. Refuse anything that the phone would
 * interpret as a command, a mention or a secret reference rather than prose. */
export function predictedReplies(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length > 4000) return [];
  const choices: string[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const text = line.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, "").replace(/\s+/g, " ").trim()
      .replace(/^(?:"([^"]*)"|“([^”]*)”|`([^`]*)`)$/, "$1$2$3").trim();
    if (text.includes("NO_PREDICTION")) break;
    if (!text || text.length > 500 || text.includes("$$") || text.startsWith("@") || leadsWithCommand(text)
      || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text)) continue;
    if (!choices.length && text.endsWith(":") && raw.includes("\n")) continue;
    const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() || text;
    if (seen.has(key)) continue;
    seen.add(key);
    choices.push(text);
    if (choices.length === 4) break;
  }
  return choices;
}
