import { noteHttp } from "../platform/data-meter";
import { linkEvidence, linkOriginRevision, probeLink, reportLinkError, reportLinkResponse } from "./link-state";

// A deadline covers headers AND body consumption. Clearing a timer as soon as
// fetch resolves leaves a stalled JSON body holding the same loading locks.
const READ_TIMEOUT_MS = 20_000;
// The model catalogue is the one read that can boot a cold omp child (the
// daemon negotiates the protocol, then lists the models), which takes tens of
// seconds on a phone-class CPU. The daemon closes that child when the request
// that wanted it is dropped (src/omp/child/catalogue.rs), so a 20 s deadline
// did not just show an error: it could end the startup that was about to
// succeed, and every Retry began again.
// INVARIANT: longer than the daemon's own cold path for this read, child
// negotiation plus rpc timeout (src/omp/child.rs NEGOTIATE_TIMEOUT 60 s +
// RPC_TIMEOUT 30 s), so the daemon's refusal, not this deadline, ends a
// catalogue load that cannot succeed. Passive reads such as get_state stay on
// READ_TIMEOUT_MS.
export const CATALOGUE_READ_TIMEOUT_MS = 100_000;
// A request still waiting after this long asks the link whether the computer
// is there at all, so a dead link is named in seconds, not at the 20 s read
// deadline. Writes arm it too: a send into a dead link said "Sending…" for
// 45 s because only reads asked.
const SLOW_REQUEST_MS = 3_000;

export function readRequestSignal(signal?: AbortSignal | null, timeoutMs = READ_TIMEOUT_MS): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** Every daemon request ends here, so each one is evidence about the link. */
export async function fetchWithDeadline(input: string | URL, init: RequestInit = {}, readTimeoutMs = READ_TIMEOUT_MS): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const read = method === "GET" || method === "HEAD";
  const started = linkEvidence();
  const origin = linkOriginRevision();
  const slow = setTimeout(() => {
    if (started === linkEvidence() && !init.signal?.aborted) void probeLink();
  }, SLOW_REQUEST_MS);
  try {
    const response = await fetch(input, read ? { ...init, signal: readRequestSignal(init.signal, readTimeoutMs) } : init);
    if (origin === linkOriginRevision()) reportLinkResponse(response, started);
    // The size the daemon states for the body: the compressed one when it compressed it. A chunked reply states none.
    noteHttp(Number(response.headers?.get("content-length")));
    return response;
  } catch (error) {
    if (started === linkEvidence()) reportLinkError(error);
    throw error;
  } finally {
    clearTimeout(slow);
  }
}

export async function readJsonResponse(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    // Non-JSON error pages still report their HTTP status. A cancelled or timed
    // out body must reject, never masquerade as a successful empty response.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
