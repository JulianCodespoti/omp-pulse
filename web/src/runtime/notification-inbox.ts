import {
  INBOX_ACK_BATCH,
  parseInboxSnapshot,
  unreadCount,
  visibleInbox,
  withAckState,
  type InboxAckState,
  type InboxItem,
  type InboxSnapshot,
} from "../domain/notification-inbox";

/**
 * This daemon's notification inbox on this device: a bounded snapshot of what
 * the daemon holds, plus the read and dismissed acknowledgements this device
 * still owes it. The daemon is the authority; nothing here invents state.
 *
 * - Acknowledgements name exact ids, are applied locally at once, and are
 *   retried until the daemon takes them, also across a reload while offline.
 * - A read-only device never sends one: it lists the inbox and nothing more.
 * - A 401 means the credential was revoked: the list and the owed
 *   acknowledgements are dropped, not kept for someone else to see.
 * - A different daemon id means a different inbox: the old list and its owed
 *   acknowledgements are never applied to it.
 */

export type InboxRole = "admin" | "control" | "read" | null;

export interface InboxApi {
  list(): Promise<unknown>;
  ack(body: { daemonId: string; ids: string[]; state: InboxAckState }): Promise<void>;
  role(): Promise<InboxRole>;
}

export interface InboxPersisted {
  daemonId: string;
  pending: [string, InboxAckState][];
}

export interface InboxStorage {
  load(): InboxPersisted | null;
  save(value: InboxPersisted | null): void;
}

export type InboxPhase = "idle" | "loading" | "ready" | "offline" | "unauthorized";

export interface InboxSnapshotState {
  phase: InboxPhase;
  daemonId: string | null;
  items: readonly InboxItem[];
  /** Acknowledgements applied locally and not yet taken by the daemon. */
  pending: ReadonlyMap<string, InboxAckState>;
  /** true: may change shared state; false: read-only device; null: not known yet. */
  canMutate: boolean | null;
}

export interface InboxOptions {
  api: InboxApi;
  storage?: InboxStorage;
  /** The inbox as the daemon has just given it. */
  onSnapshot?: (inbox: InboxSnapshot) => void;
  now?: () => number;
  /** Background poll while visible; 0 disables timers and listeners. */
  pollMs?: number;
  /** The connection that tells of changes (`changed`) is up, so an up-to-date list need not be polled. */
  isPushed?: () => boolean;
}

const POLL_MS = 30_000;
const PENDING_LIMIT = 200;
const TAP_LIMIT = 20;

const failureName = (error: unknown): string => (error instanceof Error ? error.name : "");
const failureStatus = (error: unknown): number | null => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
};

export function browserInboxStorage(namespace: string): InboxStorage {
  const key = `omp-pulse-inbox-acks:${namespace}`;
  return {
    load() {
      try {
        const raw = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<InboxPersisted> | null;
        if (!raw || typeof raw.daemonId !== "string" || !Array.isArray(raw.pending)) return null;
        const pending = raw.pending.filter(
          (entry): entry is [string, InboxAckState] =>
            Array.isArray(entry) && typeof entry[0] === "string" && (entry[1] === "read" || entry[1] === "dismissed" || entry[1] === "checked"),
        );
        return { daemonId: raw.daemonId, pending: pending.slice(0, PENDING_LIMIT) };
      } catch {
        return null;
      }
    },
    save(value) {
      try {
        if (value === null || value.pending.length === 0) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // Storage refused: the acknowledgement still goes out, just not across a reload.
      }
    },
  };
}

export class NotificationInbox {
  private readonly api: InboxApi;
  private readonly storage: InboxStorage | null;
  private readonly onSnapshot: ((inbox: InboxSnapshot) => void) | undefined;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly isPushed: () => boolean;
  /** How far the list held here goes. */
  private cursor: string | null = null;
  private readonly listeners = new Set<() => void>();
  private state: InboxSnapshotState;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private flushing: Promise<void> | null = null;
  private roleRead = false;
  /** Notification taps whose row had not reached this device yet; each marks only its own id. */
  private readonly taps = new Set<string>();
  private timer: number | null = null;
  private started = false;

  constructor(options: InboxOptions) {
    this.api = options.api;
    this.storage = options.storage ?? null;
    this.onSnapshot = options.onSnapshot;
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? POLL_MS;
    this.isPushed = options.isPushed ?? (() => false);
    const saved = this.storage?.load() ?? null;
    this.state = {
      phase: "idle",
      daemonId: saved?.daemonId ?? null,
      items: [],
      pending: new Map(saved?.pending ?? []),
      canMutate: null,
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getSnapshot = (): InboxSnapshotState => this.state;

  /** What the inbox lists and how many of those are unread, with owed acknowledgements counted as done. */
  view(): { visible: InboxItem[]; unread: number } {
    const visible = visibleInbox(this.state.items, this.state.pending);
    return { visible, unread: unreadCount(visible) };
  }

  private set(patch: Partial<InboxSnapshotState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private persist(): void {
    const { daemonId, pending } = this.state;
    this.storage?.save(daemonId && pending.size > 0 ? { daemonId, pending: [...pending].slice(0, PENDING_LIMIT) } : null);
  }

  /** Begin refreshing in the background while the app is visible. */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.refresh();
    if (this.pollMs <= 0 || typeof document === "undefined") return;
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("online", this.onWake);
    window.addEventListener("focus", this.onWake);
    this.schedule();
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (typeof document === "undefined") return;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("online", this.onWake);
    window.removeEventListener("focus", this.onWake);
  }

  private readonly onVisible = () => {
    if (document.visibilityState === "visible") this.onWake();
  };
  private readonly onWake = () => {
    if (!this.started || this.state.phase === "unauthorized") return;
    void this.refresh();
    this.schedule();
  };
  private schedule(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (!this.started || this.state.phase === "unauthorized" || document.visibilityState === "hidden") return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      // An owed acknowledgement is sent again after each read.
      if (this.state.phase !== "ready" || this.state.pending.size > 0 || !this.isPushed()) void this.refresh();
      this.schedule();
    }, this.pollMs);
  }

  /** The worker says the inbox changed, or the daemon refused what this list told it: read it again. Coalesced. */
  invalidate(): void {
    if (this.state.phase === "unauthorized") return;
    void this.refresh();
  }

  /** The daemon says how far its inbox goes: read it when that is news here. */
  changed(daemonId: unknown, cursor: unknown): void {
    if (this.state.phase === "ready" && daemonId === this.state.daemonId && cursor === this.cursor) return;
    this.invalidate();
  }

  refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    const run = (async () => {
      try {
        do {
          this.refreshAgain = false;
          await this.readOnce();
        } while (this.refreshAgain);
      } finally {
        this.refreshing = null;
      }
    })();
    this.refreshing = run;
    return run;
  }

  private async readOnce(): Promise<void> {
    if (this.state.phase === "idle") this.set({ phase: "loading" });
    let raw: unknown;
    try {
      raw = await this.api.list();
    } catch (error) {
      if (failureName(error) === "AuthError") return this.revoke();
      this.set({ phase: "offline" });
      return;
    }
    const snapshot = parseInboxSnapshot(raw);
    if (!snapshot) {
      this.set({ phase: "offline" });
      return;
    }
    const sameDaemon = this.state.daemonId === null || this.state.daemonId === snapshot.daemonId;
    const known = new Map(sameDaemon ? this.state.items.map((item) => [item.notificationId, item]) : []);
    const arrivedAt = this.now();
    const items = snapshot.notifications.map((entry): InboxItem => ({ ...entry, arrivedAt: known.get(entry.notificationId)?.arrivedAt ?? arrivedAt }));
    // Owed acknowledgements belong to the daemon that was asked, and to an
    // entry it still holds; anything else can never be applied.
    const pending = new Map<string, InboxAckState>();
    if (sameDaemon) {
      for (const item of items) {
        const owed = this.state.pending.get(item.notificationId);
        if (owed && withAckState(item, owed) !== item) pending.set(item.notificationId, owed);
      }
    }
    this.cursor = snapshot.cursor;
    this.set({ phase: "ready", daemonId: snapshot.daemonId, items, pending });
    this.persist();
    this.onSnapshot?.(snapshot);
    await this.readRole();
    for (const id of [...this.taps]) {
      if (items.some((item) => item.notificationId === id)) {
        this.taps.delete(id);
        this.markRead([id]);
      }
    }
    void this.flush();
  }

  private async readRole(): Promise<void> {
    if (this.roleRead) return;
    try {
      const role = await this.api.role();
      if (role === null) return;
      this.roleRead = true;
      this.set({ canMutate: role === "admin" || role === "control" });
    } catch (error) {
      if (failureName(error) === "AuthError") return this.revoke();
      // Unknown stays unknown: nothing is sent until the daemon says this device may.
    }
  }

  private revoke(): void {
    this.taps.clear();
    this.set({ phase: "unauthorized", items: [], pending: new Map(), canMutate: null });
    this.storage?.save(null);
    this.stop();
  }

  /** These exact ids have been seen. Unknown ids, and a device that may not change state, change nothing. */
  markRead(ids: readonly string[]): boolean {
    return this.acknowledge(ids, "read");
  }

  /** These exact ids are cleared for every device. A question stays answerable in its chat. */
  dismiss(ids: readonly string[]): boolean {
    return this.acknowledge(ids, "dismissed");
  }

  /** The work these exact ids tell of is approved, on every device. */
  check(ids: readonly string[]): boolean {
    return this.acknowledge(ids, "checked");
  }

  /**
   * The user tapped this notification. It is read on its own, once its row is
   * known here, and nothing else is: a tap never speaks for the session.
   */
  noteTap(id: string): void {
    if (this.state.items.some((item) => item.notificationId === id)) this.markRead([id]);
    else if (this.taps.size < TAP_LIMIT) this.taps.add(id);
  }

  private acknowledge(ids: readonly string[], state: InboxAckState): boolean {
    if (this.state.canMutate !== true || this.state.daemonId === null) return false;
    const pending = new Map(this.state.pending);
    for (const id of new Set(ids)) {
      const item = this.state.items.find((candidate) => candidate.notificationId === id);
      if (!item) continue;
      const owed = pending.get(id);
      // Both of the others also mean read.
      if (owed === state || (owed !== undefined && state === "read")) continue;
      if (withAckState(item, state) === item) continue;
      if (pending.size >= PENDING_LIMIT) break;
      pending.set(id, state);
    }
    if (pending.size === this.state.pending.size && [...pending].every(([id, value]) => this.state.pending.get(id) === value)) return true;
    this.set({ pending });
    this.persist();
    void this.flush();
    return true;
  }

  /** Send what is owed. Stops at the first failure that a retry could fix and keeps the rest. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    const run = (async () => {
      try {
        while (await this.sendNext()) { /* keep going until nothing is owed */ }
      } finally {
        this.flushing = null;
      }
    })();
    this.flushing = run;
    return run;
  }

  /** One batch. True when it was taken and more may be owed. */
  private async sendNext(): Promise<boolean> {
    const { daemonId, canMutate, pending } = this.state;
    if (canMutate !== true || daemonId === null || pending.size === 0 || this.state.phase === "unauthorized") return false;
    const owed = new Set(pending.values());
    const state: InboxAckState = owed.has("dismissed") ? "dismissed" : owed.has("checked") ? "checked" : "read";
    const ids = [...pending].filter(([, value]) => value === state).map(([id]) => id).slice(0, INBOX_ACK_BATCH);
    try {
      await this.api.ack({ daemonId, ids, state });
    } catch (error) {
      const name = failureName(error);
      if (name === "AuthError") {
        this.revoke();
        return false;
      }
      if (name === "ForbiddenError") {
        // A read-only device: what was applied locally was never real.
        this.set({ canMutate: false, pending: new Map() });
        this.persist();
        this.invalidate();
        return false;
      }
      const status = failureStatus(error);
      if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        // The daemon refused these ids for good; retrying them forever would block the rest.
        this.dropOwed(ids, state);
        this.invalidate();
        return true;
      }
      this.set({ phase: "offline" });
      return false;
    }
    if (this.state.daemonId !== daemonId) return false;
    const taken = new Set(ids);
    const items = this.state.items.map((item) => (taken.has(item.notificationId) ? withAckState(item, state) : item));
    this.set({ items });
    this.dropOwed(ids, state);
    return true;
  }

  private dropOwed(ids: readonly string[], state: InboxAckState): void {
    const pending = new Map(this.state.pending);
    for (const id of ids) if (pending.get(id) === state) pending.delete(id);
    this.set({ pending });
    this.persist();
  }

  /** Forget every local trace: signing out of this computer. */
  clearLocal(): void {
    this.taps.clear();
    this.storage?.save(null);
    this.set({ phase: "idle", daemonId: null, items: [], pending: new Map(), canMutate: null });
    this.roleRead = false;
  }
}
