import { isJsonObject, type OmpEntry } from "../domain/protocol";
import { modelFallbackMarker, parseModelFallback } from "../domain/model-fallback";
import { addTimelineMarkers, type TimelineMarkerInput as SessionMarker } from "../domain/timeline";
import { shortModel } from "../app/session-format";
import type { OmpStoreApi } from "./omp-store";

// What the entries of a session file put between the rows of the transcript:
// "Context compacted", "Switched to Opus 4.1", "Background job finished".

// Markers use the same humane alias as the header pill ("Opus 4.1"), so the
// transcript and the pill never name one model two different ways.
function shortAlias(model: unknown): string {
  return typeof model === "string" ? shortModel(model) : "";
}

export function dateMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value))
    return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** The summary text the model carries forward, for the tap-to-read detail. Capped: it is prose, not a transcript. */
function withDetail(marker: SessionMarker, summary: unknown): SessionMarker {
  return typeof summary === "string" && summary.trim() ? { ...marker, detail: summary.trim().slice(0, 20_000) } : marker;
}

function markerFromEntry(entry: OmpEntry, thinking: string): SessionMarker | null {
  const at = dateMs(entry.timestamp);
  // INVARIANT: ids (or entry metadata), never page-relative indexes, key events.
  const id = entry.id || JSON.stringify([entry.type, entry.customType, entry.timestamp, entry.parentId]);
  const marker = (kind: string, label: string, icon: SessionMarker["icon"]): SessionMarker => ({
    key: `marker:${kind}:${id}`, label, at, icon, tone: "muted",
  });
  // Newest 200 sessions (2026-10-03): compaction has tokensBefore/tokensAfter
  // and summary; branch_summary has summary/fromId. Neither summary is chat copy.
  // Thinking-level and mode changes make no marker: the composer's model chip
  // shows that state, and a line per toggle crowded the transcript.
  switch (entry.type) {
    case "compaction":
      return withDetail(marker("compaction", "Context compacted", "compaction"), entry.summary);
    case "reset_boundary":
      return withDetail(marker("context-clear", "Context cleared", "compaction"),
        "Earlier messages remain in saved history but are no longer included in the model’s context. No session history or files were deleted.");
    case "branch_summary":
      return withDetail(marker("branch", "Branch summary added", "branch"), entry.summary);
    // model_change has model/optional role, not thinkingLevel; thinking changes
    // carry thinkingLevel and configured separately. Reuse the adjacent level.
    case "model_change": {
      const alias = shortAlias(entry.model);
      if (!alias) return null;
      const level = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : thinking;
      return { ...marker("model", `Switched to ${alias}${level ? ` · ${level[0]!.toUpperCase()}${level.slice(1)}` : ""}`, "model"), ...(level ? { thinkingLevel: level } : {}) };
    }
    case "custom": {
      if (entry.customType !== "omp-pulse-model-fallback") return null;
      const fallback = parseModelFallback(entry.data);
      return fallback ? modelFallbackMarker(fallback, `marker:fallback:${id}`, at) : null;
    }
    case "title_change":
      return typeof entry.title === "string" && entry.title ? marker("title", `Renamed to “${entry.title}”`, "rename") : null;
    default:
      return null;
  }
}

export function collectMarkers(entries: readonly OmpEntry[]): SessionMarker[] {
  const out: SessionMarker[] = [];
  const add = ({ id: entryId }: OmpEntry, marker: SessionMarker) => out.push({ ...marker, entryId });
  const transitions = new Map<SessionMarker["icon"], string>();
  let thinking = "";
  const shortName = (value: unknown): string => {
    if (typeof value !== "string") return "";
    const line = value.replace(/\s+/g, " ").trim();
    return line.length > 44 ? `${line.slice(0, 43)}…` : line;
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!isJsonObject(entry)) continue;
    const next = entries[i + 1];
    if (entry.type === "thinking_level_change") {
      thinking = typeof entry.configured === "string" ? entry.configured
        : typeof entry.thinkingLevel === "string" ? entry.thinkingLevel
          : typeof entry.thinking_level === "string" ? entry.thinking_level : "";
    }
    const nextThinking = next?.type === "thinking_level_change"
      ? typeof next.configured === "string" ? next.configured : typeof next.thinkingLevel === "string" ? next.thinkingLevel : thinking
      : thinking;
    const m = markerFromEntry(entry, nextThinking);
    if (m) {
      const transition = !m.detail && (m.icon === "model" || m.icon === "rename");
      if (transition && transitions.get(m.icon) === m.label) continue;
      if (transition) transitions.set(m.icon, m.label);
      add(entry, m);
      continue;
    }
    if (entry.type !== "custom_message") continue;
    const details = isJsonObject(entry.details) ? entry.details : {};
    const at = dateMs(entry.timestamp);
    const id = entry.id || JSON.stringify([entry.customType, entry.timestamp, entry.parentId]);
    // 1,009 irc:incoming entries: details.from/id/message (+ optional replyTo).
    // Only the peer name belongs in the timeline, never the message body.
    if (entry.customType === "irc:incoming") {
      add(entry, { key: `marker:agent:${id}`, label: `${shortName(details.from) || "Agent"} messaged`, at, icon: "agent" });
      continue;
    }
    // INVARIANT: custom messages are allowlisted. Todo nudges, TTSR/goal
    // injections, exits, credential pins, service tiers and title duplicates
    // remain hidden; display:true alone does not make an event chat furniture.
    if (entry.customType !== "async-result" && entry.customType !== "launch-completion") continue;
    const launched = entry.customType === "launch-completion";
    // Measured: 1,624 async-result entries have details.jobs[{jobId,type,label,
    // durationMs}], without status; 131 launch-completion entries instead have
    // details.daemons[{id,name,state,exitCode?,exitReason?,...}]. Batches need
    // one keyed line per job. Async status lives only in the content envelope.
    const values = launched ? details.daemons : details.jobs;
    const jobs = Array.isArray(values) && values.length ? values : [details];
    const content = typeof entry.content === "string" ? entry.content : "";
    // The producer separates batched results with “── Job <id> (...) ──”.
    // Parse only the envelope, not arbitrary occurrences of "failed" in output.
    const sections = content.split(/^── Job .* ──\s*$/m).slice(1);
    for (let j = 0; j < jobs.length; j++) {
      const job: unknown = jobs[j];
      if (!isJsonObject(job)) continue;
      const rawJobId = launched ? job.id : job.jobId;
      const jobId = shortName(rawJobId);
      const name = shortName(launched ? job.name : job.label) || jobId;
      const result = sections.length === jobs.length ? sections[j]! : jobs.length === 1 ? content : "";
      const status = /<task-result\b[^>]*\bstatus="([^"]*)"/.exec(result)?.[1];
      const exit = /^Command exited with code (-?\d+)\s*$/m.exec(result)?.[1];
      const failed = launched
        ? typeof job.exitCode === "number" && job.exitCode !== 0 || typeof job.exitReason === "string" && !!job.exitReason
        : typeof job.exitCode === "number" && job.exitCode !== 0
        || !!status && /^(?:failed|error|cancelled|aborted|timed[- ]?out)/i.test(status)
        || exit !== undefined && Number(exit) !== 0;
      add(entry, {
        key: `marker:${launched ? "launch" : "job"}:${id}:${typeof rawJobId === "string" ? rawJobId : j}`,
        label: `Background job ${failed ? "failed" : "finished"}${name ? ` · ${name}` : ""}`,
        at, icon: "job", tone: failed ? "warn" : "muted",
      });
    }
  }
  return out;
}

/** Put markers on the timeline, and have it drawn again when that added any. */
export function addMarkers(store: OmpStoreApi, markers: readonly SessionMarker[]): void {
  if (addTimelineMarkers(markers)) {
    store.setState((state) => ({ timelineRevision: state.timelineRevision + 1 }));
  }
}
