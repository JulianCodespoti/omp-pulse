import type { ModelSpeed } from "./api-types";
import type { DaemonApi } from "./rpc-client";

/** What the first turn of a new chat runs on, where that is not omp's default. */
export interface NewChatStart {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  /** Only with a model. */
  speed?: ModelSpeed;
}

interface Asked { key: string; ask: (held: string | undefined) => Promise<string> }

/** A connection that has died says nothing. Send waits for a request that is under way. */
const ASK_TIMEOUT_MS = 5_000;

const keyOf = (cwd: string, start: NewChatStart): string => JSON.stringify([cwd, start]);

/**
 * The name of the next new chat, asked of the computer while somebody writes
 * its first message.
 *
 * WHY: with it, Send only has to keep the message on this phone and show the
 * chat. Asked for at Send it costs a round trip, and until December 2026 a
 * whole omp boot (0.9 to 10.6 s before the chat was on screen).
 */
export class NewChatName {
  private held: { key: string; path: string } | null = null;
  private next: Asked | null = null;
  private asking: { key: string; done: Promise<void> } | null = null;
  /** Names of chats that have begun. A late answer must not bring one back: the next chat would be written into it. */
  private readonly used = new Set<string>();
  private supported = false;

  /** Have a name for a chat in `cwd`, and an agent about to be ready there. Best effort: `take` asks again. */
  prepare(api: DaemonApi, cwd: string, start: NewChatStart): void {
    this.next = { key: keyOf(cwd, start), ask: (sessionPath) => this.ask(api, cwd, { start, sessionPath, ready: true }) };
    if (!this.asking) void this.run();
  }

  /** One request at a time: the computer keeps what the last one to arrive says. */
  private async run(): Promise<void> {
    while (this.next) {
      const { key, ask } = this.next;
      this.next = null;
      const done = ask(this.held?.path).then((path) => {
        this.held = this.used.has(path) ? null : { key, path };
      }, () => {
        // Offline, or an older computer: Send says what is wrong. The computer may have heard of the new choice all the same.
        if (this.held && this.held.key !== key) this.held.key = "";
      });
      this.asking = { key, done };
      await done;
    }
    this.asking = null;
  }

  private async ask(api: DaemonApi, cwd: string, options: Parameters<DaemonApi["newSession"]>[1]): Promise<string> {
    // An older computer would start an agent for the asking, and not on this model. It can also have become one again.
    if (!this.supported || options?.ready) {
      this.supported = false;
      await api.ensureNamedChats();
      this.supported = true;
    }
    return (await api.newSession(cwd, options, options?.ready ? AbortSignal.timeout(ASK_TIMEOUT_MS) : undefined)).sessionPath;
  }

  /**
   * The name for a chat that begins now. It is never given twice.
   *
   * `sessionPath` is the chat of an earlier attempt that did not get as far as its first message. `worktree` makes a
   * branch and a folder for the chat, which nobody has asked for until Send.
   */
  async take(api: DaemonApi, cwd: string, start: NewChatStart, { sessionPath, worktree }: { sessionPath?: string; worktree?: boolean } = {}): Promise<string> {
    if (sessionPath) return this.ask(api, cwd, { start, sessionPath });
    if (worktree) return this.ask(api, cwd, { start, worktree });
    const key = keyOf(cwd, start);
    // Another model was chosen a moment ago, and the computer is being told.
    while (this.asking && !(this.held?.key === key && this.asking.key === key && !this.next)) await this.asking.done;
    const path = this.held?.key === key ? this.held.path : await this.ask(api, cwd, { start, sessionPath: this.held?.path });
    this.held = null;
    this.used.add(path);
    return path;
  }
}

const names = new Map<string, NewChatName>();

/** One per paired computer. */
export function newChatName(namespace: string): NewChatName {
  let name = names.get(namespace);
  if (!name) names.set(namespace, name = new NewChatName());
  return name;
}
