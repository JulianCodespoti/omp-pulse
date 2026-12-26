export const DIRECTOR_SESSION_DIR = ".pulse-director";

/** True when a session path belongs to the dedicated hidden Director folder. */
export function isDirectorSessionPath(path: string | null | undefined): boolean {
  if (!path) return false;
  return path.includes(`/${DIRECTOR_SESSION_DIR}/`) || path.includes(`\\${DIRECTOR_SESSION_DIR}\\`);
}

export interface DirectorSessionInfo {
  ok: boolean;
  sessionPath: string | null;
  exists: boolean;
  created?: boolean;
  running: boolean;
  model: string;
}

function authHeaders(token: string, json = false): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json) headers["Content-Type"] = "application/json";
  return headers;
}

async function parseJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok) {
    const message = typeof data.error === "string" && data.error ? data.error : `HTTP ${res.status}`;
    throw new Error(message);
  }
  return data as T;
}

export async function fetchDirectorSession(token: string, signal: AbortSignal, etag?: string) {
  const headers = authHeaders(token);
  if (etag) headers["If-None-Match"] = etag;
  const res = await fetch("/api/director/session", { headers, signal });
  if (res.status === 304 && etag) return null;
  return { info: await parseJson<DirectorSessionInfo>(res), etag: res.headers?.get("etag") ?? undefined };
}

export async function ensureDirectorSession(
  token: string,
  options: { prewarm?: boolean; signal?: AbortSignal } = {},
): Promise<DirectorSessionInfo> {
  const res = await fetch("/api/director/session", {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify({ prewarm: Boolean(options.prewarm) }),
    signal: options.signal,
  });
  return parseJson<DirectorSessionInfo>(res);
}

export async function resetDirectorSession(token: string, signal?: AbortSignal): Promise<DirectorSessionInfo> {
  const res = await fetch("/api/director/reset", {
    method: "POST",
    headers: authHeaders(token, true),
    body: "{}",
    signal,
  });
  return parseJson<DirectorSessionInfo>(res);
}

/** Beside Director's name: that it is at work, or how the chats stand; nothing when neither has anything to say. */
export function directorSubtitle(needYou: number, running: number, working: boolean): string {
  if (working) return "Thinking…";
  return [needYou > 0 ? `${needYou} ${needYou === 1 ? "needs" : "need"} you` : "", running > 0 ? `${running} running` : ""].filter(Boolean).join(" · ");
}
