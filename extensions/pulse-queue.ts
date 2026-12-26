// Mirrors OMP's session/queued-messages.ts grouping and agent-core's public replaceQueue.
// Object identity, not chip text or array position, identifies held input.
type Message = Record<string, unknown>;
type QueueName = "steering" | "followUp";
export type QueueOwner = {
  promoteQueuedMessage?: (text: string) => boolean;
  withdrawQueuedMessage?: (message: Message) => boolean;
  agent?: {
    peekSteeringQueue(): readonly Message[];
    peekFollowUpQueue(): readonly Message[];
    peekLiveSteeredMessages(): readonly Message[];
    /** Input dequeued for the next request that the transcript has not recorded yet. */
    peekDeliveringMessages?(queue: QueueName): readonly Message[];
    onQueueChange?(listener: () => void): () => void;
    replaceQueue(queue: QueueName, messages: readonly Message[]): void;
  };
};
type QueueSnapshot = {
  steering: string[];
  followUp: string[];
  liveSteered: number;
  steeringIds: string[];
  followUpIds: string[];
  withdrawnCommandIds?: readonly string[];
};
const userMessage = (message: Message): boolean => message.attribution !== "agent" &&
  (message.role === "user" || (message.role === "custom" && message.attribution === "user" && message.display !== false));
const companionTypes: Readonly<Record<string, true>> = {
  "ultrathink-notice": true, "chillax-notice": true, "orchestrate-notice": true,
  "workflow-notice": true, "jevify-notice": true, "image-attachment-description": true,
  "video-attachment": true, "image-attachment": true,
};

function hiddenCompanion(message: Message): boolean {
  if (message.role !== "custom" || message.display !== false) return false;
  // Model-mention notices have system authority but are still part of their
  // user prompt. Leaving one behind would tag an agent in an unrelated turn.
  return message.customType === "session-agent-notice" ||
    (message.attribution === "user" && typeof message.customType === "string" &&
      Object.hasOwn(companionTypes, message.customType));
}
function chip(message: Message): string {
  const details = message.details;
  if (message.role === "custom" && details && typeof details === "object" && typeof (details as Message).__queueChipText === "string") {
    return (details as Message).__queueChipText as string;
  }
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  const text = message.content.find(part => part?.type === "text");
  if (message.role === "custom") return typeof text?.text === "string" ? text.text : "";
  if (typeof text?.text === "string" && text.text) return text.text;
  return message.content.some(part => part?.type === "image") ? "[Image]" : "";
}

function queueAgent(owner: QueueOwner): QueueOwner["agent"] {
  const agent = owner.agent;
  if (agent && typeof agent.peekSteeringQueue === "function" && typeof agent.peekFollowUpQueue === "function" &&
    typeof agent.peekLiveSteeredMessages === "function" && typeof agent.replaceQueue === "function") return agent;
  return undefined;
}

/** One instance per extension owner. Weak keys cannot retain finished queues. */
export class OwnerQueueAccess {
  private readonly ids = new WeakMap<object, string>();
  // A chip disappearing can also mean omp started it. Only an explicit
  // successful withdrawal can take the sender's copy out of the queue bar.
  // Remember recent ones for phones that missed that frame (get_state).
  private readonly sent = new WeakMap<object, string>();
  private withdrawn: readonly string[] = [];
  private taking = false;
  private sequence = 0;
  private readonly prefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  /** Navigation changes whose withdrawals we can report, not the identity
   * of a held object that the owner kept. */
  forgetWithdrawals(): void {
    this.withdrawn = [];
  }

  /** The desktop admission callback names the raw object, even for a
   * template and even when two phones sent the same words. */
  queued(commandId: unknown, messages: readonly Message[]): void {
    const prompts = messages.filter(userMessage);
    if (typeof commandId === "string" && commandId && prompts.length === 1) this.sent.set(prompts[0], commandId);
  }

  snapshot(owner: QueueOwner): QueueSnapshot | null {
    const agent = queueAgent(owner);
    if (!agent) return null;
    const steering: string[] = [], steeringIds: string[] = [], followUp: string[] = [], followUpIds: string[] = [];
    const append = (messages: readonly Message[], rows: string[], ids: string[], taken = false) => {
      for (const message of messages) {
        if (!userMessage(message)) continue;
        let id = this.ids.get(message);
        if (!id) { id = `${this.prefix}-${++this.sequence}`; this.ids.set(message, id); }
        // In-flight rows have no removal authority, even if the owner reuses
        // their raw object for still-held input.
        ids.push(taken ? `taken-${rows.length}-${id}` : id);
        rows.push(chip(message));
      }
    };
    append(agent.peekLiveSteeredMessages(), steering, steeringIds, true);
    if (typeof agent.peekDeliveringMessages === "function") {
      append(agent.peekDeliveringMessages("steering"), steering, steeringIds, true);
      append(agent.peekDeliveringMessages("followUp"), followUp, followUpIds, true);
    }
    const liveSteered = steering.length;
    append(agent.peekSteeringQueue(), steering, steeringIds);
    append(agent.peekFollowUpQueue(), followUp, followUpIds);
    return { steering, followUp, liveSteered, steeringIds, followUpIds,
      ...(this.withdrawn.length ? { withdrawnCommandIds: this.withdrawn } : {}) };
  }

  // Native withdrawal notifies synchronously, before it tells us it
  // succeeded. Publish the new queue and the withdrawal together.
  afterMutation(publish: () => void): void {
    if (this.taking) queueMicrotask(publish); else publish();
  }

  /** The higher-level queue event de-duplicates by chip text, not edit authority. */
  observeDeliveries(owner: QueueOwner, publish: (queue: QueueSnapshot) => void, active: () => boolean): (() => void) | undefined {
    const agent = queueAgent(owner);
    if (typeof agent?.onQueueChange !== "function" || typeof agent.peekDeliveringMessages !== "function") return undefined;
    let previous: QueueSnapshot | undefined;
    const changed = () => {
      if (!active()) {
        previous = undefined;
        return;
      }
      const next = this.snapshot(owner);
      if (!next) return;
      const old = previous;
      if (old && old.withdrawnCommandIds === next.withdrawnCommandIds && old.liveSteered === next.liveSteered &&
        old.steering.length === next.steering.length && old.followUp.length === next.followUp.length &&
        next.steering.every((text, index) => old.steering[index] === text && old.steeringIds[index] === next.steeringIds[index]) &&
        next.followUp.every((text, index) => old.followUp[index] === text && old.followUpIds[index] === next.followUpIds[index])) return;
      previous = next;
      publish(next);
    };
    return agent.onQueueChange(() => this.afterMutation(changed));
  }

  take(owner: QueueOwner, queue: QueueName, itemId: string, admitted?: string) {
    const agent = queueAgent(owner);
    if (!agent) throw new Error("Exact queue actions are unavailable in this OMP version.");
    const messages = queue === "steering" ? agent.peekSteeringQueue() : agent.peekFollowUpQueue();
    const index = messages.findIndex(message => userMessage(message) && this.ids.get(message) === itemId);
    if (index < 0) return undefined;
    const selected = messages[index];
    if (messages.some((message, position) => position !== index && message === selected)) return undefined;
    const withdraw = owner.withdrawQueuedMessage;
    // OMP scans steering first when withdrawing by identity. Do not let
    // an object shared by the two queues redirect a follow-up withdrawal.
    if (typeof withdraw === "function" && queue === "followUp" && agent.peekSteeringQueue().includes(selected)) return undefined;
    const images = Array.isArray(selected.content) ? selected.content.filter(part => part?.type === "image" &&
      typeof part.data === "string" && typeof part.mimeType === "string") : [];
    const restored = { text: chip(selected), ...(images.length ? { images } : {}) };
    const commandId = admitted ?? this.sent.get(selected);
    this.taking = !!commandId;
    try {
      if (typeof withdraw === "function") {
        // New owners reconcile the queue-drain latch when withdrawing by identity.
        if (!withdraw.call(owner, selected)) return undefined;
      } else {
        let start = index;
        while (start > 0 && hiddenCompanion(messages[start - 1])) start--;
        // One synchronous native mutation: no text lookup, prompt reprocessing,
        // intermediate queue state or companion from another duplicate is touched.
        agent.replaceQueue(queue, [...messages.slice(0, start), ...messages.slice(index + 1)]);
      }
    } finally {
      this.taking = false;
    }
    if (commandId && commandId.length <= 256) this.withdrawn = [...this.withdrawn.slice(-63), commandId];
    return { ...restored, ...(commandId ? { commandId } : {}) };
  }

  promote(owner: QueueOwner, itemId: string): boolean {
    const agent = queueAgent(owner);
    const promote = owner.promoteQueuedMessage;
    if (!agent || typeof promote !== "function") {
      throw new Error("Exact queue promotion is unavailable in this OMP version.");
    }
    const messages = agent.peekFollowUpQueue();
    const index = messages.findIndex(message => userMessage(message) && this.ids.get(message) === itemId);
    if (index < 0) return false;
    if (messages.some((message, position) => position !== index && message === messages[index])) return false;
    const text = chip(messages[index]);
    // Native 18.10.4 promotion owns the drain retry latch and idle scheduling,
    // not just the queue move. Narrow its two-pass raw/chip matcher to this
    // exact occurrence without changing text, order, or intermediate queues.
    const snapshot = messages.slice();
    Object.defineProperty(snapshot, "findIndex", {
      value(predicate: (message: Message, index: number, queue: Message[]) => unknown, thisArg?: unknown) {
        return predicate.call(thisArg, snapshot[index], index, snapshot) ? index : -1;
      },
    });
    Object.freeze(snapshot);
    const descriptor = Object.getOwnPropertyDescriptor(agent, "peekFollowUpQueue");
    let installed = false;
    const restore = () => {
      if (!installed) return;
      if (descriptor) Object.defineProperty(agent, "peekFollowUpQueue", descriptor);
      else Reflect.deleteProperty(agent, "peekFollowUpQueue");
      installed = false;
    };
    Object.defineProperty(agent, "peekFollowUpQueue", {
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
      value: () => {
        // Restore before native matching/mutation: queue observers and the
        // drain scheduler must see the real queue, never our selector view.
        restore();
        return snapshot;
      },
    });
    installed = true;
    try {
      return promote.call(owner, text);
    } finally {
      restore();
    }
  }
}
