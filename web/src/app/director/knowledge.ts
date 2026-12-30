/**
 * What Director has learned, as the phone reads and changes it: the rules it
 * works by, every change to them, and the messages it drafted.
 */
import { useEffect, useState } from "react";

import { telemetryOn, track } from "../../platform/telemetry";
import { readPairingToken } from "../../platform/browser-storage";
import {
  conditionalFetchJson,
  invalidateResourceScopes,
  resourceKeys,
  useCachedResource,
  type UseCachedResourceResult,
} from "../../runtime/resource-cache";
import { DaemonApi } from "../../runtime/rpc-client";
import { showErrorToast } from "../Notices";

export type RuleState = "active" | "suggested" | "dismissed" | "removed";
export type RuleScope = "director" | "all" | "files" | "text";
export type RuleKind = "prompting" | "you" | "fact";

/** One version of a rule. `seq` counts every change, across all rules. */
export interface DirectorRule {
  seq: number;
  id: string;
  state: RuleState;
  by: "you" | "director";
  changed: number;
  kind: RuleKind;
  scope?: RuleScope;
  trigger?: string;
  needsCheck?: boolean;
  text: string;
  when?: string;
  why?: string;
  quote?: string;
  source?: { session?: string; at?: number };
}

export interface DirectorMemory {
  /** The newest version of each rule. */
  rules: DirectorRule[];
  /** Every version, oldest first. */
  changes: DirectorRule[];
  /** Characters the rules in force may take, and take now. */
  limit: number;
  used: number;
  maxRules: number;
  sharedChars: number;
  syncError?: string;
}

export type DraftFate = "waiting" | "sent" | "reworded" | "other" | "redrafted" | "unused";

export interface DirectorDraft {
  id: string;
  at: number;
  session: string;
  title: string;
  text: string;
  rules: string[];
  /** It can still be sent, also after something else was written to that chat. */
  open?: boolean;
  outcome?: { fate: DraftFate; sent?: string; sentAt?: number; reply?: string; next?: string };
}

export interface DirectorDrafts {
  drafts: DirectorDraft[];
  score: { asked: number; first: number };
}

export type MemoryChange =
  | { action: "save"; text: string; when: string; kind: RuleKind; scope: RuleScope; trigger: string }
  | { action: "keep"; id: string; seen: number; text?: string; when?: string; kind?: RuleKind; scope?: RuleScope; trigger?: string }
  | { action: "dismiss" | "remove"; id: string; seen: number }
  | { action: "restore"; id: string; seen: number; to: number };

/** With `active` false nothing is fetched, and what was read before stays: the drawer is every chat's, the rules only Director's. */
export function useDirectorMemory(active = true): UseCachedResourceResult<DirectorMemory> {
  return useDirectorResource<DirectorMemory>(resourceKeys.directorMemory(), "/api/director/memory", active);
}

// An inline card disappears as soon as its draft closes. Observe the next
// ledger snapshot instead of depending on the card still being mounted.
const exposed = new Map<string, { at: number; via: string }>();
export function exposedDraft(draft: DirectorDraft, via: "drawer" | "director") {
  if (!telemetryOn() || !/^d\d{1,12}$/.test(draft.id)) return;
  exposed.set(draft.id, { at: draft.at, via });
  if (exposed.size > 128) exposed.delete(exposed.keys().next().value!);
}

export function useDirectorDrafts(active = true): UseCachedResourceResult<DirectorDrafts> {
  const ledger = useDirectorResource<DirectorDrafts>(resourceKeys.directorDrafts(), "/api/director/drafts", active);
  useEffect(() => {
    if (!telemetryOn()) { exposed.clear(); return; }
    if (!exposed.size) return;
    for (const { id, at, outcome, open } of ledger.data?.drafts ?? []) {
      const shown = exposed.get(id);
      if (!shown || at !== shown.at || open || !outcome) continue;
      track("draft.action", { draft: id, via: shown.via, stage: "outcome", fate: outcome.fate });
      exposed.delete(id);
    }
  }, [ledger.data]);
  return ledger;
}

export function useDirectorResource<T>(key: string, path: string, enabled: boolean): UseCachedResourceResult<T> {
  const token = readPairingToken();
  return useCachedResource<T>(
    token,
    key,
    (signal, etag) => conditionalFetchJson<T>(new DaemonApi(token ?? ""), path, { signal, etag }),
    { enabled },
  );
}

async function changeDirectorMemory(change: MemoryChange): Promise<DirectorRule> {
  const token = readPairingToken() ?? "";
  const { rule, syncError } = await new DaemonApi(token).fetchJson<{ rule: DirectorRule; syncError?: string }>("/api/director/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  // The daemon tells every device as well; this one should not wait for it.
  invalidateResourceScopes(token, ["director"]);
  if (syncError) showErrorToast(new Error(syncError));
  return rule;
}

/** Runs one change and says when it is under way; a refusal is shown, not lost. */
export function useMemoryChange(): { busy: boolean; change: (change: MemoryChange) => Promise<DirectorRule | null> } {
  const [busy, setBusy] = useState(false);
  const change = async (wanted: MemoryChange) => {
    setBusy(true);
    try {
      return await changeDirectorMemory(wanted);
    } catch (error) {
      showErrorToast(error);
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, change };
}

/** A draft was just sent or replaced: what came of it is read again. */
export function refreshDirectorDrafts(): void {
  invalidateResourceScopes(readPairingToken(), [resourceKeys.directorDrafts()]);
}

/** The version of a rule before `seq`, if there was one. */
export function versionBefore(memory: DirectorMemory | undefined, id: string, seq: number): DirectorRule | undefined {
  return memory?.changes.findLast((change) => change.id === id && change.seq < seq);
}

/** Take back the newest change to a rule: to the version before it, or gone when it was the first. */
export function undoChange(memory: DirectorMemory | undefined, rule: DirectorRule): MemoryChange {
  const before = versionBefore(memory, rule.id, rule.seq);
  return before
    ? { action: "restore", id: rule.id, seen: rule.seq, to: before.seq }
    : { action: "remove", id: rule.id, seen: rule.seq };
}

/** Keep the audience visible before a one-tap approval or undo. */
export function scopeLabel(rule: DirectorRule): string {
  switch (rule.scope) {
    case "all": return "All agents";
    case "files": return `File edits · ${rule.trigger}`;
    case "text": return `Reply contains “${rule.trigger}”`;
    default: return "Director only";
  }
}

export const KIND_LABEL: Record<RuleKind, string> = {
  prompting: "Briefs",
  you: "Working style",
  fact: "Facts",
};

/** What a change was, next to the version it replaced. */
export function changeVerb(rule: DirectorRule, before: DirectorRule | undefined): string {
  const who = rule.by === "you" ? "You" : "Director";
  if (!before) return rule.state === "suggested" ? "Director suggested" : `${who} added`;
  if (rule.state === "suggested") return before.state === "suggested" ? `${who} reworded` : "Suggested again";
  if (rule.state === "dismissed") return "You said no";
  if (rule.state === "removed") return `${who} removed`;
  if (before.state === "suggested") return "You agreed";
  if (before.state !== "active") return "Brought back";
  return `${who} changed`;
}
