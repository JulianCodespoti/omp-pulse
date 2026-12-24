import type { CSSProperties } from "react";
import { readBrowserPreference, writeBrowserPreference } from "../../platform/browser-storage";

export const DIRECTOR_SESSION_DIR = ".pulse-director";
const ACCENT_PREF_KEY = "omp-director-accent";

/** True when a session path belongs to the dedicated hidden Director folder. */
export function isDirectorSessionPath(path: string | null | undefined): boolean {
  if (!path) return false;
  return path.includes(`/${DIRECTOR_SESSION_DIR}/`) || path.includes(`\\${DIRECTOR_SESSION_DIR}\\`);
}

export type DotAccentId = "blue" | "cyan" | "teal" | "violet" | "magenta" | "orange" | "slate";

export interface DotAccentPreset {
  id: DotAccentId;
  label: string;
  /** Orb core and outer gradient colors (modeled on ChatGPT Dot c930.java). */
  orbCore: string;
  orbMid: string;
  orbEdge: string;
  orbGlow: string;
  /** Accent control color (Send button, active tab tint, active chips). */
  accent: string;
  accentFg: string;
  /** Tinted user bubble inside the Director room (DotAssistantRoomTheme). */
  userBubbleBg: string;
  userBubbleFg: string;
  /** Subtle ambient glow behind the floating Director header pill. */
  ambient: string;
}

export const DOT_ACCENTS: readonly DotAccentPreset[] = [
  {
    id: "blue",
    label: "Blue",
    orbCore: "#e0f2fe",
    orbMid: "#38bdf8",
    orbEdge: "#2563eb",
    orbGlow: "rgba(56, 189, 248, 0.48)",
    accent: "#2563eb",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #2563eb 24%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(37, 99, 235, 0.16)",
  },
  {
    id: "cyan",
    label: "Cyan",
    orbCore: "#ecfeff",
    orbMid: "#22d3ee",
    orbEdge: "#0284c7",
    orbGlow: "rgba(34, 211, 238, 0.46)",
    accent: "#0891b2",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #0891b2 24%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(8, 145, 178, 0.16)",
  },
  {
    id: "teal",
    label: "Teal",
    orbCore: "#f0fdfa",
    orbMid: "#2dd4bf",
    orbEdge: "#0d9488",
    orbGlow: "rgba(45, 212, 191, 0.45)",
    accent: "#0d9488",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #0d9488 24%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(13, 148, 136, 0.16)",
  },
  {
    id: "violet",
    label: "Violet",
    orbCore: "#f5f3ff",
    orbMid: "#a78bfa",
    orbEdge: "#7c3aed",
    orbGlow: "rgba(167, 139, 250, 0.48)",
    accent: "#7c3aed",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #7c3aed 24%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(124, 58, 237, 0.16)",
  },
  {
    id: "magenta",
    label: "Magenta",
    orbCore: "#fdf2f8",
    orbMid: "#f472b6",
    orbEdge: "#db2777",
    orbGlow: "rgba(244, 114, 182, 0.45)",
    accent: "#db2777",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #db2777 24%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(219, 39, 119, 0.15)",
  },
  {
    id: "orange",
    label: "Amber",
    orbCore: "#fff7ed",
    orbMid: "#fb923c",
    orbEdge: "#ea580c",
    orbGlow: "rgba(251, 146, 60, 0.45)",
    accent: "#ea580c",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #ea580c 22%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(234, 88, 12, 0.15)",
  },
  {
    id: "slate",
    label: "Graphite",
    orbCore: "#f8fafc",
    orbMid: "#94a3b8",
    orbEdge: "#475569",
    orbGlow: "rgba(148, 163, 184, 0.36)",
    accent: "#475569",
    accentFg: "#ffffff",
    userBubbleBg: "color-mix(in oklab, #64748b 24%, var(--surface-1))",
    userBubbleFg: "var(--foreground)",
    ambient: "rgba(100, 116, 139, 0.14)",
  },
];

export function getDotAccent(id: DotAccentId | string | null | undefined): DotAccentPreset {
  return DOT_ACCENTS.find((item) => item.id === id) ?? DOT_ACCENTS[0]!;
}

export function readDotAccent(): DotAccentId {
  const saved = readBrowserPreference(ACCENT_PREF_KEY);
  return DOT_ACCENTS.some((item) => item.id === saved) ? (saved as DotAccentId) : "blue";
}

export function writeDotAccent(id: DotAccentId): void {
  writeBrowserPreference(ACCENT_PREF_KEY, id);
}

export function dotAccentStyle(id: DotAccentId): CSSProperties {
  const preset = getDotAccent(id);
  return {
    "--dot-accent": preset.accent,
    "--dot-accent-fg": preset.accentFg,
    "--dot-user-bubble": preset.userBubbleBg,
    "--dot-user-fg": preset.userBubbleFg,
    "--dot-orb-core": preset.orbCore,
    "--dot-orb-mid": preset.orbMid,
    "--dot-orb-edge": preset.orbEdge,
    "--dot-orb-glow": preset.orbGlow,
    "--dot-ambient": preset.ambient,
  } as CSSProperties;
}

/**
 * Director's colour as text: the plain accent is too dark to read on a dark page.
 * Mixed in oklab, as the bubbles are: a grey written as `oklch(… 0 0)` has a hue,
 * red, and in oklch the blue mixed with it came out plum.
 */
export function dotInkStyle(id: DotAccentId | null | undefined): CSSProperties {
  return { color: `color-mix(in oklab, ${getDotAccent(id).accent} 58%, var(--foreground))` };
}

/** Director's one filled button, in the colour chosen for it. */
export function dotButtonStyle(id: DotAccentId | null | undefined): CSSProperties {
  const { accent, accentFg } = getDotAccent(id);
  return { backgroundColor: accent, color: accentFg };
}

export interface DirectorFleetSummary {
  total: number;
  running: number;
  awaiting: number;
}

export interface DirectorFleetChat {
  path: string;
  title: string;
  project: string;
  cwd: string;
  running: boolean;
  awaiting: boolean;
  owner: string;
  model: string;
  activeAt: number;
  snippet: string;
}

export interface DirectorSessionInfo {
  ok: boolean;
  sessionPath: string | null;
  exists: boolean;
  created?: boolean;
  running: boolean;
  model: string;
  fleet: DirectorFleetSummary;
}

export interface DirectorFleetResponse {
  ok: boolean;
  total: number;
  running: number;
  awaiting: number;
  chats: DirectorFleetChat[];
}

export const EMPTY_FLEET: DirectorFleetSummary = { total: 0, running: 0, awaiting: 0 };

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

export async function fetchDirectorFleet(token: string, signal?: AbortSignal): Promise<DirectorFleetResponse> {
  const res = await fetch("/api/director/fleet", {
    method: "GET",
    headers: authHeaders(token),
    signal,
  });
  return parseJson<DirectorFleetResponse>(res);
}

/** Concise fleet status line for the Director header pill and sidebar row. */
export function fleetSubtitle(fleet: DirectorFleetSummary, working: boolean, activeStep?: string | null): string {
  if (working) {
    const cleaned = activeStep?.trim();
    return cleaned || "Thinking…";
  }
  const parts: string[] = [];
  if (fleet.awaiting > 0) parts.push(`${fleet.awaiting} ${fleet.awaiting === 1 ? "needs" : "need"} you`);
  if (fleet.running > 0) parts.push(`${fleet.running} running`);
  if (parts.length > 0) return parts.join(" · ");
  return "Ready";
}
