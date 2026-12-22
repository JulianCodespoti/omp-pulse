/** A browser upload may fail after its recording screen has gone away.
 * Retain the audio only in this page, never in storage or a delivery queue.
 * No prompt, destination callback or permission to send accompanies a clip. */
export interface Recording {
  clips: readonly Blob[];
  prefix?: string;
  audioMs: number;
  scope: string | null;
  namespace: string;
  generation: number;
}

type FailedClip = { take: Recording; message: string };
const waiting = new Map<string, FailedClip & { expiry: number }>();
const listeners = new Map<string, (failure: FailedClip) => void>();
const key = (namespace: string, scope: string) => `${namespace}:${scope}`;

function drop(id: string) {
  const clip = waiting.get(id);
  if (!clip) return;
  window.clearTimeout(clip.expiry);
  waiting.delete(id);
}

export function clearBackgroundRecordings(namespace: string) {
  for (const [id, clip] of waiting) if (clip.take.namespace === namespace) drop(id);
}

export function keepBackgroundRecording(take: Recording, message: string) {
  if (!take.scope) return;
  const id = key(take.namespace, take.scope);
  const receive = listeners.get(id);
  if (receive) {
    receive({ take, message });
    return;
  }
  // Bound the entire recording, not each independently decodable clip.
  if (take.clips.reduce((bytes, clip) => bytes + clip.size, 0) > 8 * 1024 * 1024) return;
  drop(id);
  const oldest = waiting.keys().next().value;
  if (waiting.size >= 3 && oldest !== undefined) drop(oldest);
  const expiry = window.setTimeout(() => drop(id), 5 * 60_000);
  waiting.set(id, { take, message, expiry });
}

export function receiveBackgroundRecording(namespace: string, scope: string, receive: (failure: FailedClip) => void) {
  const id = key(namespace, scope);
  listeners.set(id, receive);
  const clip = waiting.get(id);
  if (clip) {
    drop(id);
    receive(clip);
  }
  return () => {
    if (listeners.get(id) === receive) listeners.delete(id);
  };
}
