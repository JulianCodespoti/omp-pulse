import { useEffect } from "react";
import { onReturn, readShared, share } from "../../platform/shared";
import { chatId, telemetryOn, track, type Fields } from "../../platform/telemetry";
import { fingerprint } from "./control-room";

export type Route = "drawer" | "bar" | "director" | "list" | "new";
export interface Trip { url: string; path: string; via: Route }

// Only one local selection can be on its way. Don't put those into Android's
// mailbox: a different page might still be returning from the previous trip.
let local: { target: string; via: Route; start: number } | null = null;
export function selected(path: string, via: Route, remote: boolean, fields: Fields) {
  if (!telemetryOn()) return;
  local = remote ? null : { target: fingerprint(window.location.origin, path), via, start: performance.now() };
  track("nav.select", { ...fields, via, remote, target: chatId(path) });
}

/** The two pages have the same phone clock, not the same daemon clock. */
export function departing({ url, path, via }: Trip) {
  if (!telemetryOn() || !globalThis.crypto?.randomUUID) return;
  let origin: string;
  try { origin = new URL(url).origin; } catch { return; }
  const trip = crypto.randomUUID();
  const ticket = JSON.stringify({ trip, at: Date.now(), to: fingerprint(origin, path) });
  share("transition", ticket);
  track("open.elsewhere", { trip, via, target: chatId(path) });
  return () => {
    if (readShared("transition") === ticket) share("transition", "");
    track("transition.failed", { trip });
  };
}

export function arrival(ticket: string, target: string, now: number) {
  try {
    const { trip, at, to } = JSON.parse(ticket);
    if (typeof trip === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(trip) && to === target && Number.isSafeInteger(at) && now >= at && now - at <= 60_000) {
      return { trip, ms: now - at };
    }
  } catch { /* A corrupt preference cannot prevent a switch. */ }
  return null;
}

function contentFor(path: string) {
  if (path === "list") return "[data-testid=session-switcher][data-open] :is([data-testid=session-row],[data-testid=switcher-empty])";
  if (path === "new") return "[data-screen=home]:not([inert]) [data-testid=new-session-menu]";
  return "[data-screen=chat]:not([inert]) :is([data-testid=chat-message],[data-testid=chat-empty],[data-testid=director-header])";
}

function painted(selector: string) {
  // A long, virtualised chat can have several mounted messages above the
  // window. Require a row at a hit-testable point, not just a layout box.
  for (const item of document.querySelectorAll(selector)) {
    const box = item.getBoundingClientRect();
    const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
    if (bottom > top && item.contains(document.elementFromPoint(box.left + box.width / 2, (top + bottom) / 2))) return item;
  }
}

/** Count a foreground destination after a paint, never the source disappearing. */
export function useArrival(path: string | null, ready: boolean) {
  useEffect(() => {
    if (!path || !ready) return;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      if (document.hidden || !telemetryOn()) return;
      const ticket = readShared("transition");
      const target = fingerprint(window.location.origin, path);
      const current = local?.target === target ? local : null;
      if (!current && (!ticket || !arrival(ticket, target, Date.now()))) return;
      const selector = contentFor(path);
      let remaining = 180;
      const paint = () => {
        if (document.hidden || !telemetryOn()) return;
        const content = painted(selector);
        if (!content) {
          if (--remaining) frame = requestAnimationFrame(paint);
          return;
        }
        frame = requestAnimationFrame(() => {
          if (document.hidden || !telemetryOn()) return;
          if (!content.isConnected || !painted(selector)) {
            if (--remaining) frame = requestAnimationFrame(paint);
            return;
          }
          if (current && local === current) {
            const ms = Math.round(performance.now() - current.start);
            if (ms >= 0 && ms < 60_000) track("nav.ready", { via: current.via, ms, target: chatId(path) });
            local = null;
          }
          if (!ticket || readShared("transition") !== ticket) return;
          const fields = arrival(ticket, target, Date.now());
          if (!fields) return;
          track("transition.ready", fields);
          share("transition", "");
        });
      };
      frame = requestAnimationFrame(paint);
    };
    check();
    const unsubscribe = onReturn(check);
    window.addEventListener("pulse:recording-on", check);
    return () => { cancelAnimationFrame(frame); unsubscribe(); window.removeEventListener("pulse:recording-on", check); };
  }, [path, ready]);
}
