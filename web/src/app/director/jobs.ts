/** The jobs Director repeats, as the phone reads and changes them. */
import { useEffect, useState } from "react";

import { isJsonObject, type OmpSessionSummary } from "../../domain/protocol";
import { recentProjects } from "../../domain/recent-projects";
import { readPairingToken } from "../../platform/browser-storage";
import { invalidateResourceScopes, resourceKeys, type UseCachedResourceResult } from "../../runtime/resource-cache";
import { DaemonApi } from "../../runtime/rpc-client";
import { showErrorToast } from "../Notices";
import { useDirectorResource } from "./knowledge";

export type RunOutcome = "told" | "quiet" | "failed" | "stopped";

export type Move = "verify" | "redirect" | "alternative" | "recover" | "launch" | "model";
export type Mode = "watch" | "supervise" | "manage";
export type Verdict = "kept" | "reworked" | "unnecessary" | "first" | "second" | "neither";

export interface Lane {
  path: string;
  check: string;
  integration: boolean;
}

export const PROGRESS = {
  pending: "Not checked", working: "Working", waiting: "Waiting for checks", sent: "Sent", passed: "Passed",
  failed: "Failed", drift: "Different command", missing: "No result", decision: "Needs you", stalled: "No recent activity",
  changed: "Request changed", unknown: "Delivery unclear", interrupted: "Interrupted", review: "Check reply", unavailable: "Unavailable",
} as const;

export interface Policy {
  push?: Lane[];
  mode: Mode;
  project: string;
  events: boolean;
  /** Cents. Zero is only available in Watch. */
  budget: number;
  deadline: number;
  limit: number;
  moves: Move[];
  restrictions: string;
  model: string;
  brief: string;
}

export interface Checkpoint {
  at: number;
  title: string;
  path: string;
  evidence: string;
  suggestion: string;
  next: string;
  reply: string;
  cost: number | null;
  elapsed: number | null;
  trials: { text: string; cost: number; elapsed: number }[];
  verdict: Verdict | null;
  choice: Verdict | null;
}

export interface DirectorJob {
  id: string;
  title: string;
  watch?: { kind: string };
  tokens?: number;
  lastReview?: {
    at: number;
    messages: number;
    partial: boolean;
    repeats: number;
    wrong: number;
    suggestions: number;
    checks: { id: string; seq: number; quote: string }[];
  } | null;
  task: string;
  /** Their words that asked for it. */
  quote: string;
  /** When it is done, in words: "Every 30 min". */
  when: string;
  schedule?: { every?: number };
  policy?: Policy | null;
  replaying?: boolean;
  shift?: {
    started: number;
    base: number;
    workers: number;
    comparisons: number;
    actions: { at: number; action: Move; path: string; result: string }[];
    cases: Checkpoint[];
    board?: { path: string; title: string; state: keyof typeof PROGRESS; proof?: number }[];
  } | null;
  state: "active" | "paused";
  /** Why it is paused, when that was not their doing. */
  why: string;
  next: number;
  running: { session: string; started: number } | null;
  /** How often it looked, and how often that took a model. */
  looks: number;
  runs: number;
  cost: number;
  /** The newest runs, newest first. */
  log: { at: number; outcome: RunOutcome; text: string; cost: number }[];
}

/** What a run found, as Director's conversation keeps it. */
export interface JobReport {
  job: string;
  title: string;
  text: string;
  chats: { path: string; title: string; why: string; message: string; draft?: string; rules: string[] }[];
}

type Details = {
  policy?: Policy; title?: string; task?: string; schedule?: { every: number }; watch?: { kind: "chats"; of: string[] };
  at?: number; chat?: string; verdict?: Verdict; revision?: number;
};

export type JobAction = "create" | "change" | "rate" | "replay" | "dream" | "review" | "pause" | "resume" | "remove" | "run";

export function useDirectorJobs(active = true): UseCachedResourceResult<{ jobs: DirectorJob[] }> {
  return useDirectorResource<{ jobs: DirectorJob[] }>(resourceKeys.directorJobs(), "/api/director/jobs", active);
}

/** Runs one change and says when it is under way; a refusal is shown, not lost. */
export function useJobChange(): { busy: boolean; change: (id: string, action: JobAction, details?: Details) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const change = async (id: string, action: JobAction, details?: Details) => {
    const token = readPairingToken() ?? "";
    setBusy(true);
    try {
      await new DaemonApi(token).fetchJson("/api/director/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, id, ...details }),
      });
      // The daemon tells every device as well; this one should not wait for it.
      invalidateResourceScopes(token, ["director"]);
      return true;
    } catch (error) {
      showErrorToast(error);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, change };
}

/** Suggest local folders without changing the open chat list or its filters. */
export function useJobProjects(): { projects: string[]; sessions: OmpSessionSummary[] } {
  const [sessions, setSessions] = useState<OmpSessionSummary[]>([]);
  useEffect(() => {
    const abort = new AbortController();
    const api = new DaemonApi(readPairingToken() ?? "");
    void api.searchSessions("", 50, abort.signal).then((sessions) => {
      if (!abort.signal.aborted) setSessions(sessions);
    }).catch(() => { /* A folder can always be entered by hand. */ });
    return () => abort.abort();
  }, []);
  return { projects: recentProjects(sessions, 20).map(p => p.cwd), sessions };
}

/** How long until `at`, as briefly as `relativeTime` says how long ago. */
function untilTime(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
}

/** When it is done, and how it stands, on one line. */
export function jobStanding(job: DirectorJob, now: number): string {
  if (job.replaying) return "Comparing drafts";
  const board = job.shift?.board;
  if (board?.length && job.state === "active") return `${board.filter(row => row.state === "passed").length}/${board.length} checks passed`;
  if (job.running) return `${job.when} · looking`;
  return job.state === "paused" ? job.why || "Paused" : `${job.when} · ${untilTime(job.next, now)}`;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The report in a message of Director's conversation. Null for one that is not whole. */
export function jobReport(details: unknown): JobReport | null {
  if (!isJsonObject(details) || !isJsonObject(details.report)) return null;
  const { report } = details;
  const chats = (Array.isArray(report.chats) ? report.chats : []).filter(isJsonObject).map((chat) => ({
    path: text(chat.path),
    title: text(chat.title) || "Chat",
    why: text(chat.why),
    message: text(chat.message),
    draft: text(chat.draft) || undefined,
    rules: Array.isArray(chat.rules) ? chat.rules.map(text) : [],
  }));
  const said = text(report.text);
  return said || chats.length > 0 ? { job: text(details.job), title: text(details.title), text: said, chats } : null;
}
