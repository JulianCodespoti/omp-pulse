import { isJsonObject, type JsonObject, type OmpSessionListingPage, type OmpSessionSummary } from "../domain/protocol";

/**
 * The page a `listing` frame (src/sessions/index/feed.rs) makes of `held`, the
 * one it starts from, and the rows that differ. Rows the frame leaves out stay
 * the same objects, so nothing on screen redraws for a chat that did not
 * change. Null when the frame does not fit the page: read it whole then.
 */
export function applyListingChange(
  held: OmpSessionListingPage,
  frame: JsonObject,
): { page: OmpSessionListingPage; rows: OmpSessionSummary[] } | null {
  const { rows, order, nextCursor, projects } = frame;
  if (!Array.isArray(rows) || !rows.every((row) => isJsonObject(row) && typeof row.path === "string")) return null;
  if (order !== undefined && !Array.isArray(order)) return null;
  const changed = new Map((rows as OmpSessionSummary[]).map((row) => [row.path, row]));
  const before = held.sessions;
  const sessions: OmpSessionSummary[] = [];
  for (const place of order ?? before.keys()) {
    const was = before[place as number];
    const row = was ? changed.get(was.path) ?? was : (rows as OmpSessionSummary[])[(place as number) - before.length];
    if (!row) return null;
    sessions.push(row);
  }
  const sameProjects = !Array.isArray(projects) || JSON.stringify(projects) === JSON.stringify(held.projects);
  return {
    page: {
      sessions,
      nextCursor: typeof nextCursor === "string" ? nextCursor : null,
      projects: sameProjects ? held.projects : projects as OmpSessionListingPage["projects"],
    },
    rows: rows as OmpSessionSummary[],
  };
}
