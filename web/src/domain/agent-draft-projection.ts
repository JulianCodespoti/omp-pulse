import type { AgentDiscussionReference } from "./agent-discussion";
import type { ResultComment } from "./result-comment";

export type DraftReference = AgentDiscussionReference & (
  | { excerpt?: undefined; selection?: undefined }
  | { excerpt: "reply" | "change" | "file"; selection: string }
  | { excerpt: "comment"; selection: string; comment: ResultComment }
);

// The stored draft is also the wire format. Even after a remount without
// presentation metadata, quoted commands must still read as ordinary prose.
export function excerptReference(source: "reply" | "change", selection: string): DraftReference {
  const quote = selection.replace(/\r\n?/g, "\n").split("\n").map(line => `> ${line}`).join("\n");
  const text = source === "change" ? `From the recorded diff:\n${quote}` : quote;
  const [path, header] = selection.split("\n", 2);
  // Two changes in one file need different labels even on a narrow phone.
  const range = source === "change" ? /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(header ?? "") : null;
  const name = source === "reply" ? selection.trim().replace(/\s+/g, " ").slice(0, 100)
    : range ? `${path?.split(/[\\/]/).at(-1)}:${range[3] === "0" ? range[1] : range[2]}` : path!;
  return { excerpt: source, selection, identity: `${source}:${text}`, text, name };
}

/** Memory-only provenance for references explicitly prepared in this visit. */
export type AgentDraftProjection = {
  namespace: string;
  path: string;
  prefix: string;
  references: readonly DraftReference[];
  text: string;
};

function canonicalText(prefix: string, references: readonly DraftReference[]): string {
  return references.reduce((text, reference) => text ? `${text}\n\n${reference.text}` : reference.text, prefix);
}

/** A match proves every prefix, block and app-owned separator still exists. */
export function validAgentDraftProjection(
  projection: AgentDraftProjection | null,
  text: string,
  namespace: string,
  path: string | null,
): AgentDraftProjection | null {
  if (!projection || path === null || projection.namespace !== namespace || projection.path !== path
    || projection.references.length === 0 || projection.text !== text
    || canonicalText(projection.prefix, projection.references) !== text) return null;
  return projection;
}

/** The caller deduplicates identities before preparing a newly generated block. */
export function appendAgentDraftReference(
  projection: AgentDraftProjection | null,
  text: string,
  namespace: string,
  path: string,
  reference: DraftReference,
): AgentDraftProjection {
  const current = validAgentDraftProjection(projection, text, namespace, path);
  // Unproven raw text stays entirely editable, even if it resembles a reference.
  const prefix = current ? current.prefix : text;
  const references = [...(current?.references ?? []), { ...reference }];
  return { namespace, path, prefix, references, text: canonicalText(prefix, references) };
}

/** Call only after validating against the current canonical draft and scope. */
export function replaceAgentDraftReference(projection: AgentDraftProjection, reference: DraftReference): AgentDraftProjection {
  const references = projection.references.map((item) => (item.identity === reference.identity ? { ...reference } : item));
  return { ...projection, references, text: canonicalText(projection.prefix, references) };
}

/** Call only after validating against the current canonical draft and scope. */
export function replaceAgentDraftPrefix(projection: AgentDraftProjection, prefix: string): AgentDraftProjection {
  return { ...projection, prefix, text: canonicalText(prefix, projection.references) };
}

/** A final removal leaves the caller's unchanged projection.prefix as raw text. */
export function removeAgentDraftReference(projection: AgentDraftProjection, identity: string): AgentDraftProjection | null {
  const references = projection.references.filter(reference => reference.identity !== identity);
  if (references.length === projection.references.length) return projection;
  if (references.length === 0) return null;
  return { ...projection, references, text: canonicalText(projection.prefix, references) };
}

/** What is left once these were sent without the rest. One that was changed since has not been sent. */
export function withoutReferences(projection: AgentDraftProjection, sent: readonly DraftReference[]): AgentDraftProjection | null {
  const references = projection.references.filter(({ identity, text }) => !sent.some((other) => other.identity === identity && other.text === text));
  return references.length ? { ...projection, references, text: canonicalText(projection.prefix, references) } : null;
}

/** The same for a draft that is only text, in which a reference is a paragraph of its own. */
export function withoutReferenceText(draft: string, sent: readonly DraftReference[]): string {
  return sent.reduce((left, { text }) => {
    const at = `\n\n${left}\n\n`.indexOf(`\n\n${text}\n\n`);
    if (at < 0) return left;
    return [left.slice(0, Math.max(0, at - 2)), left.slice(at + text.length + 2)].filter(Boolean).join("\n\n");
  }, draft);
}
