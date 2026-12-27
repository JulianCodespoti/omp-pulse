// Queued messages: withdrawing them without losing their content, removing one, sending one now.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { type BridgeState, MAX_QUEUE_RESPONSE_BYTES } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, type ControlRequest, jsonResponse } from "./pulse-control-request.ts";
import { ownerHost, ownerSession, supportedRunControls } from "./pulse-control-session.ts";

function isUnix(): boolean {
  return process.platform !== "win32";
}

function unsupportedQueueOwner(): never {
  throw new BridgeError("This omp version cannot recover the desktop queue safely; update omp and reload the desktop-control extension.", {
    status: 502, code: "unsupported_owner_api",
  });
}

/** At most this many unacknowledged records per session; the oldest go first. */
const MAX_RECOVERY_RECORDS = 64;

async function recoveryDirectory(state: BridgeState, sessionPath: string): Promise<string> {
  const directory = join(state.stateDir(), "queue-recovery", createHash("sha256").update(sessionPath).digest("hex"));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (isUnix()) await chmod(directory, 0o700);
  return directory;
}

/** Same id the daemon derives, so one owner-issued item is one record whoever journals it. */
function itemRecoveryId(itemId: string): string {
  return createHash("sha256").update(`queue-item\0${itemId}`).digest("hex").slice(0, 32);
}

async function pruneRecovery(directory: string): Promise<void> {
  const records: { file: string; modified: number }[] = [];
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const file = join(directory, name);
    records.push({ file, modified: (await stat(file)).mtimeMs });
  }
  if (records.length < MAX_RECOVERY_RECORDS) return;
  records.sort((a, b) => a.modified - b.modified || (a.file < b.file ? -1 : 1));
  for (const { file } of records.slice(0, records.length + 1 - MAX_RECOVERY_RECORDS)) await unlink(file).catch(() => undefined);
}

/**
 * The withdrawal is already committed in omp, so the journal write must come
 * before the reply: a lost connection must not lose the text. A record too
 * large for a link frame stays intact on disk and the reply carries only its
 * id; the daemon replays it one record at a time. A journal that cannot be
 * written falls back to the plain reply rather than dropping the content the
 * caller can still receive.
 */
async function retainWithdrawal(
  state: BridgeState,
  sessionPath: string,
  kind: "queue" | "message",
  data: Record<string, unknown>,
  itemId?: string,
): Promise<ControlReply> {
  const plain = () => jsonResponse({ ok: true, data });
  const id = itemId ? itemRecoveryId(itemId) : randomBytes(16).toString("hex");
  let directory: string;
  try {
    directory = await recoveryDirectory(state, sessionPath);
    const final = join(directory, `${id}.json`);
    const known = itemId !== undefined && await stat(final).then(() => true, () => false);
    if (!known) {
      await pruneRecovery(directory);
      const tmp = join(directory, `${id}.tmp`);
      const file = await open(tmp, "w", 0o600);
      try {
        await file.writeFile(JSON.stringify({ id, kind, sessionPath, ...(itemId ? { itemId } : {}), data: { ...data, recoveryId: id } }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmp, final);
    }
  } catch {
    return plain();
  }
  const withId = jsonResponse({ ok: true, data: { ...data, recoveryId: id } });
  return Buffer.byteLength(withId.json, "utf8") <= MAX_QUEUE_RESPONSE_BYTES
    ? withId
    : jsonResponse({ ok: true, data: { recoveryId: id, recoveryPending: true, commandId: data.commandId } });
}

export async function abortAndDeliverQueue(state: BridgeState): Promise<ControlReply> {
  const session = ownerSession(state);
  if (!supportedRunControls(session).deliverQueue || typeof session.abort !== "function") {
    throw new BridgeError("The desktop omp cannot interrupt and deliver queued input.", { code: "unsupported_owner_api" });
  }
  if (!session.isStreaming || !session.hasInterruptibleInput) {
    return jsonResponse({ ok: true, data: { aborted: false } });
  }
  const reason = ownerHost(state)?.USER_INTERRUPT_LABEL ?? "Interrupted by user";
  await session.abort({ reason, deliverQueuedMessages: true, detachTools: true });
  return jsonResponse({ ok: true, data: { aborted: true } });
}

export async function abortAndRestoreQueue(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const session = ownerSession(state);
  // Check both authoritative APIs before withdrawing anything. A boolean
  // remove or text-only queue snapshot cannot recover the user's photos.
  if (typeof session.clearQueue !== "function" || typeof session.abort !== "function") {
    unsupportedQueueOwner();
  }
  const queue = session.clearQueue({ forInterrupt: true });
  // Persist before awaiting abort or replying: losing either connection
  // must not make the withdrawal disappear with its caller.
  const recovered = queue.steering.length + queue.followUp.length > 0;
  const response = recovered
    ? await retainWithdrawal(state, request.sessionPath, "queue", { ...queue })
    : jsonResponse({ ok: true, data: queue });
  // A redirect with recovered input lets Bash/eval background eligible
  // work. A plain Stop with nothing to recover stops the tools too.
  state.goalController?.controller.stopForHostAbort();
  await session.abort({
    reason: ownerHost(state)?.USER_INTERRUPT_LABEL ?? "Interrupted by user",
    detachTools: recovered,
  });
  return response;
}

export function removeQueuedMessage(state: BridgeState, request: ControlRequest): Promise<ControlReply> | ControlReply {
  const { itemId, queue } = request.params;
  if (typeof itemId !== "string" || !itemId || (queue !== "steering" && queue !== "followUp")) {
    throw new BridgeError('itemId must identify a held message and queue must be "steering" or "followUp"');
  }
  const session = ownerSession(state);
  if (!state.queueAccess.snapshot(session)) unsupportedQueueOwner();
  const taken = state.queueAccess.take(session, queue, itemId);
  if (!taken) return jsonResponse({ ok: true, data: { removed: false } });
  const removed = { removed: true, ...(taken.commandId ? { commandId: taken.commandId } : {}) };
  // Do not leave the next phone a draft if this one tapped Remove, not Edit.
  if (request.params.discard === true) return jsonResponse({ ok: true, data: removed });
  return retainWithdrawal(state, request.sessionPath, "message", {
    ...removed, text: taken.text, ...(taken.images?.length ? { images: taken.images } : {}),
  }, itemId);
}

export function promoteQueuedMessage(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const { itemId, message } = request.params;
  if (typeof itemId === "string" && itemId) {
    const promoted = state.queueAccess.promote(session, itemId);
    return jsonResponse({ ok: true, data: { promoted } });
  }
  if (typeof message === "string" && typeof session.promoteQueuedMessage === "function") {
    return jsonResponse({ ok: true, data: { promoted: session.promoteQueuedMessage(message) } });
  }
  throw new BridgeError("itemId or message is required to promote a queued message.");
}
