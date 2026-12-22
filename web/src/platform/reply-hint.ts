/** A first-use keyboard tip. Store at most three calendar days, never the
 * offer or the session. The prediction itself works with storage disabled. */
const KEY = "omp-reply-space-hint-days";

export function claimReplyHint(now = new Date()): boolean {
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    const days = Array.isArray(raw) ? raw.filter(value => typeof value === "string" && /^\d{4}-\d{1,2}-\d{1,2}$/.test(value)) : [];
    if (days.length >= 3 || days.includes(day)) return false;
    localStorage.setItem(KEY, JSON.stringify([...days, day]));
  } catch {
    // A storage failure should not make the keyboard shortcut undiscoverable.
  }
  return true;
}
