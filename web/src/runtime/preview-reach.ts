/** Whether this device gets to the address of previews at all. */

/** A server that is there answers for its own script at once, however long a page takes. */
const WITHIN_MS = 5000;

export async function reachesPreviews(origin: string): Promise<boolean> {
  try {
    await fetch(`${origin}/__pulse__/agent.js`, { mode: "no-cors", signal: AbortSignal.timeout(WITHIN_MS) });
    return true;
  } catch {
    return false;
  }
}
