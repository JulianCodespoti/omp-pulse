import { useEffect, useMemo, useSyncExternalStore } from "react";

import type { OmpSessionSummary } from "../../domain/protocol";
import { readDirectory, shareReadMarkers, type SendNote } from "../../platform/chat-directory";
import { getOmpLocal, isPhoneMode, readLocalState } from "../../platform/local-mode";
import { track } from "../../platform/telemetry";
import { startVisibleInterval } from "../../runtime/visible-interval";
import { activeTime, computerName, getLocalStateVersion, pinnedOn, seenMarkers, subscribeLocalState } from "../session-format";
import { sessionStatus, type SessionState } from "../session-status";

/**
 * The chats of the other computers this phone is paired with, for the one chat list.
 *
 * WHY: to see how an agent on the other computer was doing, somebody had to go there. 42 of 57
 * starts of the app were such visits, and a quarter were over within 46 seconds (one phone, 42
 * hours).
 *
 * The page cannot ask another computer itself: it is a page of the computer that served it. The
 * Android app holds the credential of each, so it does the asking (bridge/OtherChats.java) and
 * the credentials stay there.
 */
export interface OtherComputer {
  url: string;
  name: string;
  state: "checking" | "online" | "offline" | "unpaired";
  chats: readonly OmpSessionSummary[];
  saved: ReadonlySet<string>;
  sends: ReadonlyMap<string, SendNote>;
  awaiting: ReadonlySet<string>;
  /** What its own page said its reader had seen: session path to marker. */
  seen: Readonly<Record<string, string>>;
  pinned: ReadonlySet<string>;
}

const NONE: readonly OtherComputer[] = [];
/** While the list is open. The app asks the computers themselves about every five seconds. */
const POLL_MS = 1_000;
/** Before anybody opens the list: long enough for a computer on a phone network to answer once. */
const FIRST_READS = 12;
/** One page of the listing, as the other computers send it. */
const SEEN_LIMIT = 50;

let revision = "";
let computers = NONE;
// Android's revision covers the network answers, not a background page
// saving the last copy while the drawer was open.
let directoryReadAt = 0;
let markers = "";
let earliestExpiry = Infinity;
/** The states last recorded: a computer that comes and goes shows only here. */
let recorded = "";
const listeners = new Set<() => void>();

function parsed(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** One computer as the app hands it over; anything unreadable in it is left out. */
function readComputer(raw: { url?: unknown; state?: unknown; chats?: unknown; awaiting?: unknown; seen?: unknown }): OtherComputer | null {
  if (typeof raw.url !== "string") return null;
  let host: string;
  try {
    host = new URL(raw.url).hostname;
  } catch {
    return null;
  }
  const { state } = raw;
  if (state !== "checking" && state !== "online" && state !== "offline" && state !== "unpaired") return null;
  const listing = parsed(raw.chats) as { sessions?: unknown } | null;
  const waiting = parsed(raw.awaiting) as { sessions?: unknown } | null;
  const { seen, copies, sends, until } = readDirectory(parsed(raw.seen), state === "unpaired");
  earliestExpiry = Math.min(earliestExpiry, until);
  const remote = state === "online" && Array.isArray(listing?.sessions)
    ? (listing.sessions as (Partial<OmpSessionSummary> | null)[]).filter((row): row is OmpSessionSummary => typeof row?.path === "string")
    : null;
  return {
    url: raw.url,
    name: computerName(host),
    state,
    // Another computer can run another version of Pulse: what is no row at all is left out.
    saved: new Set(copies.map(row => row.path)),
    sends,
    chats: remote ? [...remote, ...copies.filter(chat => sends.has(chat.path) && !remote.some(row => row.path === chat.path))] : copies,
    awaiting: new Set(Array.isArray(waiting?.sessions) ? (waiting.sessions as string[]) : []),
    seen,
    pinned: pinnedOn(new URL(raw.url).origin),
  };
}

/** False when there is nobody to ask: a browser, or an Android app from before the one list. */
function poll(): boolean {
  const bridge = getOmpLocal();
  if (!bridge) return false;
  let answer: string;
  try {
    answer = bridge.otherChats(Date.now() - directoryReadAt >= 5_000 ? "" : revision);
  } catch {
    // The app on the phone is updated by hand, some time after the computer that serves the page.
    return false;
  }
  if (!answer) return true;
  const next = parsed(answer) as { revision?: unknown; computers?: unknown } | null;
  if (typeof next?.revision !== "string" || !Array.isArray(next.computers)) return true;
  directoryReadAt = Date.now();
  const directories = JSON.stringify(next.computers.map(c => c?.seen));
  if (next.revision === revision && directories === markers && earliestExpiry > directoryReadAt) return true;
  markers = directories;
  earliestExpiry = Infinity;
  revision = next.revision;
  computers = next.computers.flatMap((raw) => readComputer(raw) ?? []);
  const states = computers.map((computer) => computer.state).join();
  if (states !== recorded) track("others", { states, chats: computers.reduce((sum, computer) => sum + computer.chats.length, 0) });
  recorded = states;
  for (const listener of listeners) listener();
  return true;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

// Director and Chats can be on screen together. They read the same revision,
// and even an unchanged revision makes the WebView wait for Android. Share
// the clock as well as the result, including while a closed list warms up.
const readers = new Set<{ active: boolean; left: number }>();
let stopPolling: (() => void) | null = null;

function stopIfIdle(): void {
  if (readers.size) return;
  stopPolling?.();
  stopPolling = null;
}

function readForLists(): void {
  if (!poll()) readers.clear();
  const checking = computers.some((computer) => computer.state === "checking");
  for (const reader of readers) {
    if (!reader.active && (!checking || --reader.left === 0)) readers.delete(reader);
  }
  stopIfIdle();
}

/**
 * The other computers, read while the list is open (`active`). Asked once before that, as the app
 * starts and each time somebody comes back to it, so that the list opens whole and not hours old.
 */
export function useOtherComputers(active: boolean, visible: boolean): readonly OtherComputer[] {
  useEffect(() => {
    if (!visible) return;
    const reader = { active, left: FIRST_READS };
    readers.add(reader);
    if (!stopPolling) {
      stopPolling = startVisibleInterval(readForLists, POLL_MS, { tickOnShow: true });
      if (document.visibilityState !== "hidden") readForLists();
    }
    return () => {
      readers.delete(reader);
      stopIfIdle();
    };
  }, [active, visible]);
  return useSyncExternalStore(subscribe, () => computers, () => NONE);
}

/** Tells the app what has been seen of this computer's chats, for the list on another one. */
export function useKeptSeen(sessions: readonly OmpSessionSummary[]): void {
  const version = useSyncExternalStore(subscribeLocalState, getLocalStateVersion, getLocalStateVersion);
  useEffect(() => {
    const bridge = getOmpLocal();
    if (!bridge || sessions.length === 0) return;
    const timer = window.setTimeout(() => {
      shareReadMarkers(bridge, seenMarkers(sessions.slice(0, SEEN_LIMIT)));
    }, 500);
    return () => window.clearTimeout(timer);
  }, [sessions, version]);
}

/** The other computers as they were last read: for whoever shows a count and asks nobody. */
export function useKnownComputers(): readonly OtherComputer[] {
  return useSyncExternalStore(subscribe, () => computers, () => NONE);
}

const hostOf = (url: string): string => new URL(url).hostname;

/** The host of the computer this phone has known longest. */
function homeComputer(): string | null {
  const bridge = getOmpLocal();
  const oldest = (bridge && readLocalState(bridge)?.computers)?.at(-1);
  try {
    return oldest ? hostOf(oldest) : null;
  } catch {
    return null;
  }
}

/**
 * What to call the computer a chat is on (undefined: this page's), or undefined when that needs no
 * saying. Where chats of several computers stand together, those of the one the phone has known
 * longest go without a name. It is the same one on every page.
 */
export function useComputerNames(elsewhere: ReadonlyMap<OmpSessionSummary, OtherComputer>): (computer: OtherComputer | undefined) => string | undefined {
  return useMemo(() => {
    if (elsewhere.size === 0) return () => undefined;
    const home = homeComputer(), here = computerName(window.location.hostname, isPhoneMode());
    return (computer: OtherComputer | undefined) => (computer ? hostOf(computer.url) : window.location.hostname) === home ? undefined : computer?.name ?? here;
  }, [elsewhere]);
}

/** Two computers can have a chat at the same path. */
export const chatKey = (session: OmpSessionSummary, computer: OtherComputer | undefined): string =>
  computer ? `${computer.url} ${session.path}` : session.path;

// A tool result advances activeTime. Two busy chats swapped places with
// each step, right under a thumb choosing one. Rank Working by the start
// of the turn (the clock on the row), not by who last wrote a line.
export function compareWorking(a: OmpSessionSummary, b: OmpSessionSummary, elsewhere?: ReadonlyMap<OmpSessionSummary, OtherComputer>): number {
  const startA = a.now?.turnStartedAt ?? activeTime(a);
  const startB = b.now?.turnStartedAt ?? activeTime(b);
  return startB - startA || chatKey(a, elsewhere?.get(a)).localeCompare(chatKey(b, elsewhere?.get(b)));
}

/** The chats of the computers that answer, each with the computer it is on. */
export function useOtherChats(others: readonly OtherComputer[]): ReadonlyMap<OmpSessionSummary, OtherComputer> {
  return useMemo(() => new Map(others.flatMap((computer) =>
    computer.chats.map((chat) => [chat, computer] as const))), [others]);
}

/** Why chats of another computer are missing from the list, or null when none are. */
export function missingNote(others: readonly OtherComputer[]): string | null {
  const names = (state: OtherComputer["state"]) => others.filter((computer) => computer.state === state).map((computer) => computer.name);
  const off = names("offline"), refused = names("unpaired");
  return [
    off.length ? `${off.join(", ")} ${off.length > 1 ? "are" : "is"} offline` : null,
    refused.length ? `${refused.join(", ")} ${refused.length > 1 ? "need" : "needs"} pairing again` : null,
  ].filter(Boolean).join(" · ") || null;
}

/** `sessionStatus` for a row of either kind. */
export function statusOn(session: OmpSessionSummary, computer: OtherComputer | undefined, awaiting: ReadonlySet<string> | undefined): SessionState {
  if (computer?.sends.get(session.path) === "review") return "needs-you";
  return computer
    ? sessionStatus(session, computer.awaiting, computer.seen[session.path] ?? null)
    : sessionStatus(session, awaiting);
}

/**
 * Which of the other computers' chats stand between this one's. A list of which more can be
 * loaded ends somewhere: an older chat of another computer would stand right under that, and the
 * chats loaded next above it.
 */
export function chatsBeside(
  own: readonly OmpSessionSummary[], hasMore: boolean,
  others: ReadonlyMap<OmpSessionSummary, OtherComputer>, statusOf: (chat: OmpSessionSummary) => SessionState,
): OmpSessionSummary[] {
  const from = hasMore ? Math.min(...own.map(activeTime)) : 0;
  return [...others.keys()].filter((chat) => {
    if (activeTime(chat) >= from || others.get(chat)?.pinned.has(chat.path) || others.get(chat)?.sends.has(chat.path)) return true;
    const state = statusOf(chat);
    return state === "needs-you" || state === "working";
  });
}
