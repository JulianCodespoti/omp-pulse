import { track } from "../platform/telemetry";

// Local User Timing. No prompt text or path is kept, and nothing leaves the page
// unless recording is on. A stream can beat the HTTP receipt, so record
// independent offsets and publish only once a matching daemon receipt validates
// the send.
type Sample = {
  id: string;
  start: number;
  ack?: number;
  text?: number;
  commit?: number;
  response?: string;
  reported: number;
};

export class PromptTiming {
  private sample?: Sample;
  private published = 0;

  reset(): void { this.sample = undefined; }

  start(id: string, at: number): void {
    this.sample = { id, start: at, reported: 0 };
  }

  receipt(id: string, accepted: boolean): void {
    const s = this.sample;
    if (!s || s.id !== id || s.ack !== undefined) return;
    if (!accepted) return this.reset();
    s.ack = performance.now();
    this.publish(s);
  }

  // Only visible prose, not thinking, progress, or an empty message_start.
  text(response: string, chunk: string): void {
    const s = this.sample;
    if (!s || s.text !== undefined || !chunk.trim()) return;
    s.response = response;
    s.text = performance.now();
    this.publish(s);
  }

  rendered(response: string): void {
    const s = this.sample;
    if (!s || s.response !== response || s.commit !== undefined) return;
    s.commit = performance.now();
    this.publish(s);
  }

  private publish(s: Sample): void {
    if (document.visibilityState !== "visible" || performance.now() - s.start > 120_000) return this.reset();
    if (s.ack === undefined) return;
    const stages = ["ack", "text", "commit"] as const;
    // Bound the performance timeline even on a long-lived phone WebView.
    try {
      if (this.published >= 96) {
        for (const key of stages) performance.clearMeasures(`pulse.send.${key}`);
        this.published = 0;
      }
      while (s.reported < stages.length) {
        const key = stages[s.reported]!;
        const end = s[key];
        if (end === undefined) break;
        performance.measure(`pulse.send.${key}`, { start: s.start, end });
        this.published++;
        s.reported++;
        track("send.timing", { cmd: s.id, stage: key, ms: Math.round(end - s.start) });
      }
    } catch { /* Old WebViews may not support User Timing Level 3. */ }
    if (s.commit !== undefined) this.reset();
  }
}
