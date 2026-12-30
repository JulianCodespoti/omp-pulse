type SearchResult<T> = { ok: true; query: string; value: T } | { ok: false; query: string; error: unknown };

/** Abort the transport, but also ignore late completions from one that didn't stop. */
export class TranscriptSearch<T> {
  private pending: { query: string; controller: AbortController } | null = null;

  reset(): void {
    this.pending?.controller.abort();
    this.pending = null;
  }

  async run(query: string, search: (signal: AbortSignal) => Promise<T>): Promise<SearchResult<T> | null> {
    if (this.pending?.query === query) return null;
    this.reset();
    const controller = new AbortController();
    this.pending = { query, controller };
    let result: SearchResult<T>;
    try { result = { ok: true, query, value: await search(controller.signal) }; }
    catch (error) { result = { ok: false, query, error }; }
    if (controller.signal.aborted) return null;
    this.pending = null;
    return result;
  }
}
