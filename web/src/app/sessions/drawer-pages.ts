import type { OmpSessionSummary } from "../../domain/protocol";
import { activeTime } from "../session-format";

/** A page as `querySwitcherSessionsPage` returns it. */
export interface DrawerPage {
  sessions: OmpSessionSummary[];
  nextCursor: string | null;
}

/** The drawer's list for one search or project: its newest page, then any older pages the reader loaded. */
export interface DrawerPages extends DrawerPage {
  scopeKey: string;
  /** The newest page alone, which a closed drawer goes back to. */
  first: DrawerPage;
}

const hasOlder = (pages: DrawerPages): boolean => pages.nextCursor !== pages.first.nextCursor;

/**
 * Take a refreshed first page without giving up the older ones. Replacing the
 * whole list cut it back to twelve rows under a reader scrolled into last
 * week's chats, every five seconds for as long as any agent was working.
 *
 * `pinned` is the open chat, which the page carries wherever it ranks. A row
 * missing from the new page is kept only when it ranks below it: pushed off
 * by newer activity, rather than deleted.
 */
export function refreshPages(previous: DrawerPages | null, scopeKey: string, page: DrawerPage, pinned: string | null): DrawerPages {
  if (previous?.scopeKey !== scopeKey || !hasOlder(previous) || page.nextCursor === null) return { scopeKey, first: page, ...page };
  return { scopeKey, first: page, sessions: withKnownOlder(page.sessions, previous.sessions, pinned), nextCursor: previous.nextCursor };
}

/** An omitted chat within the page has gone; one below its end is still known. */
export function withKnownOlder(page: OmpSessionSummary[], known: readonly OmpSessionSummary[], pinned: string | null): OmpSessionSummary[] {
  const listed = new Set(page.map((session) => session.path));
  const oldest = page.reduce((at, session) => session.path === pinned ? at : Math.min(at, activeTime(session)), Infinity);
  const older = known.filter((session) => !listed.has(session.path) && activeTime(session) <= oldest);
  return [...page, ...older];
}

/**
 * Append the page read at `cursor`. If a refresh moved the end of the list
 * meanwhile, the rows between the two ends are in neither: leave the list, and
 * the reader's position asks again from its new end.
 */
export function appendPage(previous: DrawerPages | null, scopeKey: string, cursor: string, page: DrawerPage): DrawerPages | null {
  if (previous?.scopeKey !== scopeKey || previous.nextCursor !== cursor) return previous;
  const listed = new Set(previous.sessions.map((session) => session.path));
  return {
    ...previous,
    sessions: [...previous.sessions, ...page.sessions.filter((session) => !listed.has(session.path))],
    nextCursor: page.nextCursor,
  };
}

/** Drop the older pages, so a drawer once scrolled deep does not keep hundreds of rows mounted. */
export function firstPageOnly(previous: DrawerPages | null): DrawerPages | null {
  return previous && hasOlder(previous) ? { ...previous, ...previous.first } : previous;
}
