import { appendAgentJsonl, emptyAgentTranscript, visibleAgentTranscript, type AgentTranscriptBuffer } from "../domain/agent-transcript";
import type { UiMessage } from "../domain/messages";
import { DaemonApi, isOwnershipError } from "./rpc-client";

/** Who listed the agent: a laptop omp, the daemon's own (`rpc`), or nobody any more, only its transcript is left (`file`). */
export type AgentTranscriptSource = "desktop" | "rpc" | "file";
export type AgentTranscriptSelection = { id: string; source: AgentTranscriptSource; createdAt?: number; sessionFile?: string; connectionId?: string; unavailable?: boolean };
export type AgentTranscriptSnapshot = {
  messages: UiMessage[];
  loading: boolean;
  error: string | null;
  retryable: boolean;
  limited: boolean;
  partial: boolean;
  nextByte: number;
  /** The agent's own model and thinking level, from its settings records. */
  model?: string;
  thinkingLevel?: string;
};
export const emptyAgentTranscriptSnapshot = (): AgentTranscriptSnapshot => ({ messages: [], loading: false, error: null, retryable: false, limited: false, partial: false, nextByte: 0 });
const safeCursor = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** One reader per visible visit. It cannot publish or retry after disposal. */
export class AgentTranscriptReader {
  private disposed = false;
  private pending = false;
  private initialized = false;
  private connectionId: string | undefined;
  private abort: AbortController | null = null;
  private buffer: AgentTranscriptBuffer = emptyAgentTranscript();
  private snapshot = emptyAgentTranscriptSnapshot();

  constructor(
    private api: DaemonApi,
    private sessionPath: string,
    private selection: AgentTranscriptSelection,
    private publish: (snapshot: AgentTranscriptSnapshot) => void,
  ) { this.connectionId = selection.connectionId; }

  dispose(): void { this.disposed = true; this.abort?.abort(); }

  async read(retry = false): Promise<void> {
    if (this.disposed || this.pending || (this.snapshot.error && !(retry && this.snapshot.retryable))) return;
    if (this.selection.unavailable) {
      this.snapshot = { ...this.snapshot, error: "This agent has no conversation transcript available.", retryable: false };
      this.publish(this.snapshot);
      return;
    }
    this.pending = true;
    this.abort = new AbortController();
    const fromByte = this.snapshot.nextByte;
    const loading = !this.initialized || retry;
    // A background poll of an established transcript changes none of these
    // fields; publishing anyway re-rendered the whole conversation every 3 s.
    if (this.snapshot.loading !== loading || this.snapshot.error !== null || this.snapshot.retryable) {
      this.snapshot = { ...this.snapshot, loading, error: null, retryable: false };
      this.publish(this.snapshot);
    }
    let restart = false;
    try {
      const { source, id, createdAt, sessionFile } = this.selection;
      const raw: unknown = source === "desktop"
        ? await this.api.getDesktopAgentTranscript(this.sessionPath, id, fromByte, this.abort.signal, createdAt, this.connectionId)
        : await this.api.getAgentFileTranscript(this.sessionPath, id, fromByte, this.abort.signal, sessionFile);
      if (this.disposed) return;
      if (!record(raw) || !safeCursor(raw.nextByte)) throw new Error("The agent transcript returned an invalid cursor.");
      if (source === "desktop" && (typeof raw.connectionId !== "string" || !raw.connectionId || (this.connectionId !== undefined && raw.connectionId !== this.connectionId))) {
        throw new Error("The agent transcript returned an invalid response.");
      }
      const { fromByte: start, nextByte, text, reset } = raw;
      // Only a first read may start further on: a long transcript begins with its newest messages.
      if (raw.ok !== true || raw.agentId !== id || !safeCursor(start) || (start !== fromByte && (fromByte !== 0 || raw.reset === true)) || typeof text !== "string" || (text !== "" && !text.endsWith("\n")) || typeof reset !== "boolean") {
        throw new Error("The agent transcript returned an invalid response.");
      }
      const shrank = nextByte < start;
      if (reset !== shrank || (shrank ? text !== "" : new TextEncoder().encode(text).length !== nextByte - start)) {
        throw new Error("The agent transcript returned an invalid response byte range.");
      }
      if (source === "desktop") this.connectionId = raw.connectionId as string;
      if (reset) {
        this.initialized = false;
        this.buffer = emptyAgentTranscript();
        this.snapshot = { ...emptyAgentTranscriptSnapshot(), loading: true };
        restart = true;
      } else {
        let held = this.buffer;
        if (start > fromByte) held = { ...appendAgentJsonl(held, typeof raw.settings === "string" ? raw.settings : ""), limited: true };
        const next = appendAgentJsonl(held, text);
        // An idle poll returns the same buffer at the same cursor: the visible
        // snapshot is already current, so keep its identity and stay quiet.
        if (next === this.buffer && nextByte === fromByte && this.initialized && !this.snapshot.loading) return;
        const visible = visibleAgentTranscript(next);
        this.buffer = next;
        this.initialized = true;
        this.snapshot = { ...this.snapshot, ...visible, loading: false, nextByte };
      }
      this.publish(this.snapshot);
    } catch (error) {
      if (this.disposed) return;
      const code = record(error) ? error.code : undefined;
      const message = error instanceof Error ? error.message : String(error);
      const unavailable = code === "agent_changed" || code === "transcript_unavailable" || code === "host_error" || code === "session_not_found" || isOwnershipError(error) || /no transcript available/i.test(message);
      const terminal = unavailable || code === "invalid_request" || code === "invalid_host_response" || /invalid (?:record|cursor|response)|too large/i.test(message);
      this.snapshot = { ...this.snapshot, loading: false, retryable: !terminal, error: isOwnershipError(error)
        ? "This conversation is no longer available from this owner. Session ownership changed; go back and reopen the agent."
        : code === "agent_changed" ? "This agent’s conversation is no longer available under its previous identity. Go back and reopen the current agent."
          : unavailable ? "This agent’s conversation is no longer available from its host."
          : code === "transcript_timeout" || (error instanceof Error && error.name === "TimeoutError")
            ? "The transcript request timed out. Retry to continue from the last received message."
            : code === "host_unavailable" ? "The desktop connection is unavailable or has changed. Go back and reopen this agent after reconnecting." : message };
      this.publish(this.snapshot);
    } finally {
      this.pending = false;
      this.abort = null;
    }
    // A reset reread belongs to this same visit. It starts at 0, below which no
    // file can shrink, so it cannot be answered by another reset.
    if (restart && !this.disposed) await this.read();
  }
}
