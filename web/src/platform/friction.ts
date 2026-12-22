// Deliberately no storage, network, DOM traversal, key values, event targets,
// URLs, wall-clock times or PerformanceEntry serialisation. Only a user-started
// capture pays for a frame callback. Returning to Settings does not start one.
type Marker = "hidden" | "visible" | "offline" | "online" | "resize" | "frame" | "input" | "longtask" | "shift";
type Sample = [elapsedMs: number, kind: Marker, value: number];
interface CaptureReport {
  version: 1;
  durationMs: number;
  frames: number;
  frameP95Ms: number | null;
  inputs: number;
  inputToFrameP95Ms: number | null;
  width: number;
  height: number;
  reducedMotion: boolean;
  observations: Sample[];
}

type State = null | "recording" | CaptureReport;
let state: State = null;
let finish: ((discard: boolean) => void) | null = null;
const subscribers = new Set<() => void>();
export function subscribeCapture(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
export function captureState(): State { return state; }
function publish(next: State) {
  state = next;
  for (const listener of subscribers) listener();
}

function p95(samples: number[]) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  return Math.round(samples[Math.ceil(samples.length * 0.95) - 1] * 10) / 10;
}

export function startCapture(): void {
  if (finish) return;
  const started = performance.now();
  const events = new AbortController();
  const options = { signal: events.signal, passive: true, capture: true };
  const frames: number[] = [], inputs: number[] = [];
  const observations: Sample[] = [];
  let count = 0;
  const mark = (kind: Marker, value = 0, time = performance.now()) => {
    observations[count++ % 256] = [Math.round(time - started), kind, Math.round(value * 10) / 10];
  };
  let previous: number | null = null;
  let input: number | null = null;
  let frame = 0;
  function tick() {
    const now = performance.now();
    if (now - started >= 30000) { stopCapture(); return; }
    if (previous !== null && frames.length < 8192) {
      frames.push(now - previous);
      if (now - previous >= 34) mark("frame", now - previous, now);
    }
    if (input !== null && inputs.length < 8192) {
      inputs.push(now - input);
      mark("input", now - input, now);
      input = null;
    }
    previous = now;
    frame = requestAnimationFrame(tick);
  }
  const onInput = (event: Event) => {
    if (!document.hidden && input === null) {
      const now = performance.now();
      input = event.timeStamp >= started && event.timeStamp <= now ? event.timeStamp : now;
    }
  };
  window.addEventListener("pointerdown", onInput, options);
  window.addEventListener("keydown", onInput, options);
  window.addEventListener("offline", () => mark("offline"), options);
  window.addEventListener("online", () => mark("online"), options);
  window.visualViewport?.addEventListener("resize", () => mark("resize", window.visualViewport?.height), options);
  document.addEventListener("visibilitychange", () => {
    cancelAnimationFrame(frame);
    previous = input = null;
    mark(document.hidden ? "hidden" : "visible");
    if (!document.hidden) frame = requestAnimationFrame(tick);
  }, options);
  const types = typeof PerformanceObserver !== "undefined" ? PerformanceObserver.supportedEntryTypes?.filter(type => type === "layout-shift" || type === "longtask") : undefined;
  let observer: PerformanceObserver | undefined;
  if (types?.length) {
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.entryType === "longtask") mark("longtask", entry.duration, entry.startTime);
        else if ("value" in entry && typeof entry.value === "number") mark("shift", entry.value * 1000, entry.startTime);
      }
    });
    observer.observe({ entryTypes: types });
  }
  if (!document.hidden) frame = requestAnimationFrame(tick);
  const timer = window.setTimeout(stopCapture, 30000);
  finish = discard => {
    finish = null;
    window.clearTimeout(timer);
    cancelAnimationFrame(frame);
    observer?.disconnect();
    events.abort();
    const head = count % 256;
    publish(discard ? null : {
      version: 1,
      durationMs: Math.min(30000, Math.round(performance.now() - started)),
      frames: frames.length, frameP95Ms: p95(frames),
      inputs: inputs.length, inputToFrameP95Ms: p95(inputs),
      width: window.innerWidth, height: window.innerHeight,
      reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      observations: count > 256 ? observations.slice(head).concat(observations.slice(0, head)) : observations,
    });
  };
  publish("recording");
}
export function stopCapture(): void { finish?.(false); }
export function clearCapture(): void {
  if (finish) finish(true);
  else publish(null);
}
