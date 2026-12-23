// What a chat is told, for tests about the rows it shows and not about how they were fetched. Import it inside the
// fixture's bundle, so it drives the same copy of the app's modules.

/** A stretch of the session file from byte `from`, of rows written by hand: each the line omp would have saved for it, a byte long. */
const stretch = (rows, from) => ({
  from, to: (from ?? 0) + rows.length,
  lines: rows.map((row, index) => {
    const id = row.sourceEntryId ?? row.id;
    return { id, type: "message", parentId: undefined, row: { ...row, sourceEntryId: id }, ...(index === 0 ? { at: from ?? 0 } : {}) };
  }),
});

export function tellChat(store) {
  const tell = (change) => store.getState().apply(change);
  const held = () => store.getState().transcript;
  let written = null;
  return {
    /** The chat opens on these saved rows and holds nothing else. `from`: where they start in the file, when it has more above them. */
    read: (rows, from = null) => tell({ type: "page", alone: true, page: stretch(rows, from) }),
    /** The daemon says that omp saved these rows; ones already held are read again. */
    save: (rows) => tell({ type: "page", page: { ...stretch(rows, held().to), isNews: true } }),
    /** An earlier page arrives. */
    older: (rows) => tell({ type: "page", page: { ...stretch(rows, null), to: held().from ?? 0, before: held().lines[0]?.id } }),
    /** What the daemon sends when omp has saved these lines: the file grew by them. */
    grown: (entries) => ({ type: "entries", entries, from: held().to, to: held().to + entries.length }),
    /** The reply being written, as it stands. */
    write: (reply) => { written = reply; tell({ type: "reply", reply }); },
    /** The reply is done, with `reply` as omp's last word on it when it sent one. */
    finish: (reply = written) => tell({ type: "reply-end", reply }),
    /** A message goes out from this phone. `waits`: the agent was at work on something else. */
    send: (message, waits = false) => tell({ type: "sent", message, waits }),
    /** omp took a message from its queue. */
    take: (text) => tell({ type: "taken", text }),
  };
}
