import { typedText, type UiMessage } from "../domain/messages";
import { isJsonObject, type JsonObject } from "../domain/protocol";
import { sameReply } from "../domain/reply-identity";
import { isRefusalText } from "../domain/turn-errors";
import { chatId, telemetryOn, track } from "../platform/telemetry";
import { retainedReceiptBinding } from "./command-receipt";
import type { QueuedPrompt } from "./offline-queue";
import { turnOutcome } from "./receipt-outcome";

// The outbox is durable; the phone's monotonic clock and its observations are
// not. Keep only identifiers, never the prompt, a message or a receipt body.
const LIMIT = 64, LIFETIME = 15 * 60_000;
const measures = ["ack", "text", "commit", "visible"];
type Reply = Pick<UiMessage, "id" | "responseKey" | "startKey" | "sourceEntryId">;
type Sample = {
  id: string;
  path: string;
  start: number;
  eligible: boolean;
  recording: boolean;
  returned: boolean;
  stages: Set<string>;
  intent?: Pick<QueuedPrompt, "createdAt" | "intentToken">;
  canonical?: string;
  running?: boolean;
  reply?: Reply;
  via?: "saved" | "stream";
  stopWatching?: () => void;
};

function matches(a: Reply, b: Reply): boolean {
  // Bare live ids are assigned by this controller, never by a history page.
  return sameReply(a, b) || (!a.responseKey && !b.responseKey && a.id.startsWith("live:") && a.id === b.id);
}

export class PromptTiming {
  private readonly samples = new Map<string, Sample>();
  private path: string | null = null;
  private hidden = false;
  private active?: Sample;
  private published = 0;
  // A saved row can mount before the stream or receipt identifies it.
  private readonly mounted = new Set<() => void>();

  get pending(): boolean { return this.samples.size > 0; }

  private foreground(s: Sample): boolean {
    return this.path === s.path && !this.hidden;
  }

  private mark(s: Sample, stage: string): void {
    const transition = stage === "switched" || stage === "hidden" || stage === "returned";
    if (!transition && s.stages.has(stage)) return;
    s.stages.add(stage);
    const now = performance.now(), ms = stage === "press" ? 0 : Math.round(now - s.start);
    const foreground = this.foreground(s);
    if (s.recording) track("send.timing", {
      cmd: s.id, chat: chatId(s.path), stage, ms, foreground, returned: s.returned, eligible: s.eligible, via: s.via,
    }, stage === "press" ? Date.now() - (now - s.start) : Date.now());
    // User Timing is local and bounded even on a long-lived WebView. Lack of
    // Level 3 support must not suppress the recorder's row.
    if (!foreground || !s.eligible || !measures.includes(stage)) return;
    try {
      if (this.published >= 96) {
        for (const key of measures) performance.clearMeasures(`pulse.send.${key}`);
        this.published = 0;
      }
      performance.measure(`pulse.send.${stage}`, { start: s.start, end: now });
      this.published++;
    } catch { /* Old WebView. */ }
  }

  view(path: string | null): void {
    const hidden = document.visibilityState === "hidden";
    if (path === this.path && hidden === this.hidden) return;
    const previous = this.path, wasHidden = this.hidden;
    if (path !== previous) this.gap();
    this.path = path;
    this.hidden = hidden;
    for (const s of this.samples.values()) {
      if (s.stages.has("visible")) continue;
      if (previous === s.path && path !== previous) {
        s.stopWatching?.();
        this.mark(s, "switched");
      } else if (path === s.path && hidden && !wasHidden) this.mark(s, "hidden");
      else if (this.foreground(s)) {
        s.returned = true;
        this.mark(s, "returned");
      }
    }
  }

  start(id: string, start: number, path: string, eligible: boolean): void {
    if (this.samples.has(id)) return; // Android can retry the same save.
    if (this.active?.path === path) this.gap();
    if (this.samples.size >= LIMIT) this.finish(this.samples.values().next().value!, "interrupted");
    const s: Sample = { id, path, start, eligible, recording: telemetryOn(), returned: false, stages: new Set() };
    this.samples.set(id, s);
    this.mark(s, "press");
    if (!this.foreground(s)) this.mark(s, this.hidden ? "hidden" : "switched");
  }

  saved(entry: QueuedPrompt): void {
    const s = this.samples.get(entry.commandId);
    if (!s || s.path !== entry.sessionPath || s.intent) return;
    s.intent = { createdAt: entry.createdAt, intentToken: entry.intentToken };
    this.mark(s, "saved");
    this.receipt(entry);
  }

  interrupted(id: string): void {
    const s = this.samples.get(id);
    if (s) this.finish(s, "interrupted");
  }

  waiting(id: string): void {
    const s = this.samples.get(id);
    if (s && !s.stages.has("ack")) this.mark(s, "waiting");
  }

  // Android's first read normally has no receipt. Observe later snapshots for
  // this exact incarnation, even on the home screen or in another chat.
  receipt(entry: QueuedPrompt): void {
    const s = this.samples.get(entry.commandId), r = entry.receipt;
    if (!s?.intent || s.path !== entry.sessionPath || s.intent.createdAt !== entry.createdAt ||
      s.intent.intentToken !== entry.intentToken || !r || r.state !== entry.state || r.state === "uncertain") return;
    try {
      if (!retainedReceiptBinding(entry) || s.canonical && s.canonical !== r.sessionPath) return;
    } catch { return; } // Untrusted storage is not handoff evidence.
    s.canonical = r.sessionPath;
    const outcome = turnOutcome(r);
    if (r.state === "failed" && !outcome) return this.finish(s, "failed");
    if (r.state === "running") s.running ??= true; // A delayed snapshot can predate agent_end.
    this.mark(s, "ack");
    if (outcome) this.finish(s, outcome === "stopped" ? "aborted" : outcome);
    else if (r.state === "completed" || s.stages.has("completed")) this.completed(s);
  }

  // The stamped result, the outbox's receipt and React can arrive in any order.
  private completed(s: Sample): void {
    this.mark(s, "completed");
    if (s.stages.has("ack") && s.stages.has("visible")) this.finish(s);
  }

  /** A gap ends attribution of unlabelled stream frames, not the measurement. */
  gap(): void { this.active = undefined; }

  // Called only after the chat generation, credential and owner fences. The
  // child stamps agent_start and message_end, but not each streamed token.
  // Neither a receipt nor being the only send in this chat names a reply.
  event(path: string, event: JsonObject, role?: string): void {
    if (!this.samples.size || path !== this.path) return;
    const { type, commandId } = event;
    const found = typeof commandId === "string" ? this.samples.get(commandId) : undefined;
    const s = found?.path === path ? found : undefined;
    if (type === "agent_start") {
      this.active = s;
      if (s) {
        s.running = true;
        this.mark(s, "agent");
      }
    } else if (role === "user" && (type === "message_start" || type === "message_end")) {
      this.active = s; // a new user message needs its own stamp
    } else if (role === "assistant" && (type === "message_end" || commandId !== undefined)) {
      this.active = s;
    } else if (type === "tool_execution_start") {
      if (commandId !== undefined) this.active = s;
      if (this.active) this.mark(this.active, "progress");
    } else if (type === "agent_end" || type === "session_binding_retired" || type === "session_settled") {
      if (s && type === "agent_end" && event.isTerminal !== false && event.bridgeLost !== true) s.running = false;
      this.gap();
    } else if (type === "prompt_result" || type === "prompt_settled") {
      if (type === "prompt_result" || s === this.active) this.gap();
      if (!s) return;
      s.running = false;
      if (event.status === "completed") this.completed(s);
      else if (event.status === "aborted") this.finish(s, "aborted");
      else if (event.status === "error") {
        const error = isJsonObject(event.error) ? event.error.message : event.error;
        this.finish(s, typeof error === "string" && isRefusalText(error) ? "refused" : "errored");
      }
    }
  }

  reply(row: UiMessage, boundary: boolean): void {
    const s = this.active;
    if (!s || s.stages.has("text") || row.refused || row.errorMessage || row.stopReason === "error" || row.stopReason === "aborted") return;
    // A checkpoint or update after a gap cannot start a new association.
    if (!boundary && (!s.reply || !matches(s.reply, row))) return;
    const { id, responseKey, startKey } = row;
    s.reply = { id, responseKey, startKey };
    s.via = "stream";
    if (!s.stages.has("progress") && row.parts.some(p => p.kind === "tool" || p.kind === "thinking" && p.text.trim())) this.mark(s, "progress");
    this.delta(row, row.text);
    if (boundary) for (const check of this.mounted) check();
  }

  delta(row: UiMessage, text: string, thought?: string): void {
    const s = this.active;
    if (!s?.reply || s.stages.has("text") || !matches(s.reply, row)) return;
    const prose = text.trim();
    if (prose || thought?.trim()) this.mark(s, "progress");
    if (prose) this.mark(s, "text");
  }

  /** A complete turn can pass while a different chat owns the socket. Only
   * recover from a bound, successful receipt and a single matching user row
   * in its daemon-clock interval. Never assign the next live turn on return. */
  transcript(path: string, saved: readonly UiMessage[], entries: readonly QueuedPrompt[]): void {
    if (path !== this.path || !telemetryOn()) return;
    for (const s of this.samples.values()) {
      if (!s.recording || !s.eligible || s.reply || !s.intent || s.path !== path) continue;
      const entry = entries.find(e => e.commandId === s.id && e.sessionPath === path && e.createdAt === s.intent?.createdAt && e.intentToken === s.intent?.intentToken);
      const receipt = entry?.receipt;
      if (!entry || !receipt || receipt.state !== "completed" || entry.state !== receipt.state || turnOutcome(receipt)) continue;
      // A later, malformed copy must not inherit the earlier proof just
      // because it claims the same session and command id.
      try { if (!retainedReceiptBinding(entry)) continue; } catch { continue; }
      this.receipt(entry);
      if (s.canonical !== receipt.sessionPath || !this.samples.has(s.id)) continue;
      const inSpan = (m: UiMessage) => {
        const at = m.startedAt ?? m.createdAt?.getTime();
        return at !== undefined && receipt.createdAt <= at && at <= receipt.updatedAt;
      };
      const users = saved.filter(row => row.role === "user" && inSpan(row));
      const user = users[0];
      if (users.length !== 1 || !user?.sourceEntryId || (entry.shownRow && entry.shownRow.id !== user.sourceEntryId) ||
        (user.slotKey?.startsWith("local:") && user.slotKey !== `local:${s.id}`) || typedText(user)?.trim() !== entry.text.trim() ||
        user.parts.filter(p => p.kind === "image").length !== entry.imageCount) continue;
      // With two identical overlapping sends, text cannot disambiguate a
      // single saved user row. Require its durable binding in that case.
      if (!entry.shownRow && !user.slotKey?.startsWith("local:") && entries.some(other =>
        other.commandId !== s.id && other.sessionPath === path && other.text.trim() === entry.text.trim() &&
        (!other.receipt || (other.receipt.createdAt <= receipt.updatedAt && other.receipt.updatedAt >= receipt.createdAt)))) continue;
      for (let i = saved.indexOf(user) + 1; i < saved.length; i++) {
        const row = saved[i];
        if (row.role === "user") break;
        if (row.role !== "assistant" || !row.text.trim()) continue;
        if (!inSpan(row) || !row.sourceEntryId || row.refused || row.errorMessage || row.stopReason === "aborted" || row.stopReason === "error") break;
        const { id, responseKey, startKey, sourceEntryId } = row;
        s.reply = { id, responseKey, startKey, sourceEntryId };
        s.via = "saved";
        this.mark(s, "progress");
        this.mark(s, "text");
        for (const check of this.mounted) check();
        break;
      }
    }
  }

  rendered(path: string | null, reply: Reply, root: HTMLElement | null): (() => void) | undefined {
    if (!path || path !== this.path || !this.pending) return;
    let stop = this.observe(path, reply, root);
    if (stop || !root || !telemetryOn()) return stop;
    const retry = () => {
      if (path !== this.path || !root.isConnected) return;
      stop = this.observe(path, reply, root);
      if (stop) this.mounted.delete(retry);
    };
    if (this.mounted.size >= LIMIT) this.mounted.delete(this.mounted.values().next().value!);
    this.mounted.add(retry);
    return () => { this.mounted.delete(retry); stop?.(); };
  }

  private observe(path: string, reply: Reply, root: HTMLElement | null): (() => void) | undefined {
    for (const s of this.samples.values()) {
      if (s.path !== path || !s.reply || s.stages.has("visible") || !matches(s.reply, reply)) continue;
      // A saved copy can beat the first delta, or be the first view on return.
      this.mark(s, "progress");
      this.mark(s, "text");
      this.mark(s, "commit");
      if (!s.recording || !telemetryOn() || !root || typeof IntersectionObserver === "undefined") return;
      const prose = root.querySelector('[data-testid="reply-text"]');
      if (!prose) return;
      s.stopWatching?.();
      // A layout effect is not evidence of being on screen. Observe the prose,
      // not the whole row (which may start with a long fold of tools).
      const observer = new IntersectionObserver(entries => {
        if (s.stopWatching !== stop || !this.foreground(s) || document.visibilityState !== "visible" || !prose.isConnected || prose.closest("[inert]")) return;
        const last = entries.at(-1);
        if (!last?.isIntersecting || !last.intersectionRect.height || !last.intersectionRect.width || !prose.textContent?.trim()) return;
        this.mark(s, "visible");
        stop();
        if (s.stages.has("completed")) this.completed(s);
      });
      // Geometry need not change on resume or when a covering drawer closes.
      const recheck = () => { observer.unobserve(prose); observer.observe(prose); };
      const surface = root.closest('[data-screen="chat"]');
      const cover = surface && new MutationObserver(recheck);
      if (surface) cover?.observe(surface, { attributes: true, attributeFilter: ["inert"] });
      document.addEventListener("visibilitychange", recheck);
      const stop = () => {
        observer.disconnect();
        cover?.disconnect();
        document.removeEventListener("visibilitychange", recheck);
        if (s.stopWatching === stop) s.stopWatching = undefined;
      };
      s.stopWatching = stop;
      observer.observe(prose);
      return stop;
    }
  }

  private finish(s: Sample, reason?: string): void {
    if (reason) this.mark(s, reason);
    s.stopWatching?.();
    this.samples.delete(s.id);
    if (!this.pending) this.mounted.clear();
    if (s === this.active) this.gap();
  }

  expire(): void {
    if (!this.pending) return;
    const now = performance.now();
    for (const s of this.samples.values()) {
      if (now - s.start < LIFETIME) continue;
      const has = (stage: string) => s.stages.has(stage);
      this.finish(s, has("visible") ? undefined : has("text") ? "unseen" : has("completed") ? "unattributed"
        : s.running ? "still_running" : "unconfirmed");
    }
  }

  reset(): void {
    for (const s of this.samples.values()) this.finish(s, s.stages.has("visible") ? undefined : "interrupted");
  }
}
