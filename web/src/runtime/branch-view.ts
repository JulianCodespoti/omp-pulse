/**
 * The conversation as it stands on the session's active branch.
 *
 * The daemon serves history as PHYSICAL session-file entries, every branch
 * included. A tree move does not rewrite the file: omp's TUI `/tree` only
 * moves the in-memory leaf (the next appended turn hangs off the new
 * position), and the phone's "Go here" appends an `omp-pulse-goto` custom
 * entry whose `parentId` is the entry the conversation now continues from.
 * Either way the branch is the parent chain back from the newest entry, the
 * same leaf the daemon's Timeline resolves (`ActiveLeafSelection`,
 * src/sessions/jsonl.rs). Waiting for a goto marker before filtering left the turns a
 * TUI move abandoned interleaved with the live branch on the phone.
 */
export const GOTO_CUSTOM_TYPE = "omp-pulse-goto";

/** Entry shape this module reads; anything else on the entry is carried through. */
export interface BranchEntry {
  readonly id?: string;
  readonly type?: string;
  readonly customType?: string;
  readonly parentId?: unknown;
  readonly activeLeafId?: unknown;
}

export interface BranchFilterResult<T> {
  /** Entries still on the current branch, in FILE order. */
  readonly kept: T[];
  /** The entry the conversation continues from; null when none of these is a tree entry. */
  readonly leaf: string | null;
  /** Ids of tree entries left off the branch, newest first. */
  readonly dropped: string[];
}

/**
 * Whether the entry is a node of omp's session tree. The header and title
 * lines (and id-less legacy lines) belong to no branch, so no move can
 * abandon them; same split as `is_session_entry` in src/sessions/jsonl.rs.
 */
function isTreeEntry(entry: BranchEntry): entry is BranchEntry & { id: string } {
  return typeof entry.id === "string" && entry.id !== "" && entry.type !== "session" && entry.type !== "title";
}

/**
 * Drop the entries off the active branch from an unbroken run of the file.
 *
 * Scans newest to oldest. The newest tree entry is the leaf (entries newer than
 * it that are not tree nodes are kept as they are); from then on only the
 * parent chain survives. A chain entry with no `parentId` field (pre-tree
 * lines, synthetic fixtures) ends what can be proven: it and everything older
 * is kept.
 *
 * Read the whole held run every time, never one page against what an earlier
 * page left behind: which turns a move abandoned is only known once the entry
 * after it exists, so a verdict carried from page to page goes stale.
 *
 * INVARIANT: a goto marker is an ordinary link of the chain and never shown;
 * an off-chain marker belongs to an abandoned branch and restarts nothing.
 * INVARIANT: a parent is always appended before its children, so an entry
 * newer than the chain's next link and not on it is provably off the branch,
 * even when that link is older than the run.
 */
export function filterAbandoned<T extends BranchEntry>(entries: readonly T[]): BranchFilterResult<T> {
  let leaf: string | null = null;
  /** The entry the chain needs next; null once it reached a root. */
  let next: string | null = null;
  let unlinked = false;
  let present: Set<string> | null = null;
  const kept: T[] = [];
  const dropped: string[] = [];
  // A rewritten or re-sent line can repeat an id; a copy of a chain node is
  // the same node, not an abandoned one (the transcript dedupes it).
  const linked = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (!isTreeEntry(entry) || unlinked) {
      kept.push(entry);
      continue;
    }
    if (leaf === null) {
      const marker = entry.activeLeafId;
      const usage = entry.type === "model_usage";
      if (usage || marker === null || typeof marker === "string") {
        // Off-branch usage and routed results preserve the captured leaf.
        // An unloaded or dangling id cannot hide the whole window. Pre-marker
        // omp usage selects itself only if appended under the previous leaf.
        let target: string | null = null;
        if (marker === entry.id) {
          target = entry.id;
        } else if (typeof marker === "string") {
          present ??= new Set(entries.flatMap((e) => (isTreeEntry(e) ? [e.id] : [])));
          if (present.has(marker)) target = marker;
        } else if (marker !== null && usageHangsOffLeaf(entries, i, entry.parentId)) {
          target = entry.id;
        }
        if (target !== entry.id) {
          if (target !== null) leaf = next = target;
          if (usage) kept.push(entry);
          else dropped.push(entry.id);
          continue;
        }
      }
      leaf = next = entry.id;
    }
    if (next !== entry.id) {
      if (linked.has(entry.id)) kept.push(entry);
      else dropped.push(entry.id);
      continue;
    }
    linked.add(entry.id);
    unlinked = entry.parentId === undefined;
    next = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
    if (entry.type !== "custom" || entry.customType !== GOTO_CUSTOM_TYPE) kept.push(entry);
  }
  kept.reverse();
  return { kept, leaf, dropped };
}

/**
 * Whether the unmarked usage at `index` hangs off the leaf it was appended
 * under: the newest older tree entry that was itself the leaf (usage that
 * kept the leaf elsewhere is skipped).
 */
function usageHangsOffLeaf(entries: readonly BranchEntry[], index: number, parentId: unknown): boolean {
  if (typeof parentId !== "string" || parentId === "") return false;
  for (let j = index - 1; j >= 0; j--) {
    const older = entries[j]!;
    if (!isTreeEntry(older)) continue;
    const marker = older.activeLeafId;
    if (typeof marker === "string") return marker === parentId;
    if (marker === null) continue;
    if (older.type === "model_usage" && !usageHangsOffLeaf(entries, j, older.parentId)) continue;
    return older.id === parentId;
  }
  return false;
}
