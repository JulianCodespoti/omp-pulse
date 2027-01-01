import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { readBrowserPreference, writeBrowserPreference } from "../../platform/browser-storage";
import { getDraftNamespace } from "../composer/use-draft";
import type { SessionState } from "../session-status";
import { workingSet } from "./control-room";

// Persist only opaque check-in ids and names explicitly chosen on this device.
// A tab can survive a partial listing; only a live row can be opened.
interface Tabs { order: string[]; closed: string[]; labels: Record<string, string> }
const limit = 24;
function ids(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter(id => typeof id === "string" && /^[a-z0-9]{1,7}$/.test(id)))].slice(0, limit) : [];
}
function load(key: string): Tabs {
  try {
    const saved = JSON.parse(readBrowserPreference(key) ?? "{}");
    const order = ids(saved.order);
    const labels: Record<string, string> = {};
    for (const id of order) if (typeof saved.labels?.[id] === "string") labels[id] = saved.labels[id].slice(0, 12);
    return { order, closed: ids(saved.closed), labels };
  } catch { return { order: [], closed: [], labels: {} }; }
}

// Undo can arrive after the chat screen was replaced. It must update the new
// strip, not a captured component's state or the previous computer's chats.
interface TabActions {
  key: string;
  snapshot(): Tabs;
  subscribe(listener: () => void): () => void;
  remember(order: string[]): void;
  rename(id: string, label: string): void;
  move(id: string, other: string): void;
  close(id: string): void;
  restore(id: string): void;
}
function createTabs(key: string): TabActions {
  let tabs = load(key);
  const listeners = new Set<() => void>();
  function save(next: Tabs) {
    tabs = next;
    writeBrowserPreference(key, JSON.stringify(next));
    for (const listener of listeners) listener();
  }
  return {
    key,
    snapshot: () => tabs,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    remember(order) {
      if (order.join() === tabs.order.join()) return;
      const closed = tabs.closed.filter(id => order.includes(id));
      const labels = Object.fromEntries(Object.entries(tabs.labels).filter(([key]) => order.includes(key)));
      save({ order, closed, labels });
    },
    rename(id: string, label: string) { save({ ...tabs, labels: { ...tabs.labels, [id]: label } }); },
    move(id: string, other: string) {
      const order = [...tabs.order];
      const i = order.indexOf(id), j = order.indexOf(other);
      if (i < 0 || j < 0) return;
      [order[i], order[j]] = [other, id];
      save({ ...tabs, order });
    },
    close(id: string) {
      save({ ...tabs, closed: [id, ...tabs.closed.filter(value => value !== id)].slice(0, limit) });
    },
    restore(id: string) {
      if (tabs.closed.includes(id)) save({ ...tabs, closed: tabs.closed.filter(value => value !== id) });
    },
  };
}
let device: TabActions | undefined;
function deviceTabs() {
  const key = `pulse-tabs-v1:${getDraftNamespace()}`;
  if (device?.key !== key) device = createTabs(key);
  return device;
}

export function useChatTabs<T extends { id: string; state: SessionState }>(rows: T[], recent: readonly string[], active: T | null) {
  const actions = deviceTabs();
  const tabs = useSyncExternalStore(actions.subscribe, actions.snapshot);
  const id = active?.id ?? null;
  const { order, items } = useMemo(() => {
    const byId = new Map(rows.map(row => [row.id, row]));
    const order = [...tabs.order];
    const include = (key: string) => { if (!order.includes(key)) order.push(key); };
    if (active) include(active.id);
    // Use the old priority list for discovery, never to reshuffle open tabs.
    const present = order.filter(key => byId.has(key) && !tabs.closed.includes(key));
    const candidates = workingSet(rows, recent, id);
    let slots = Math.max(0, candidates.length - present.length);
    for (const row of candidates) {
      if (order.includes(row.id)) continue;
      if (slots > 0 || row.state !== "idle" || recent.includes(row.id)) {
        const stale = order.findIndex(key => key !== id && !byId.has(key) && !tabs.closed.includes(key));
        if (order.length >= limit && stale < 0) continue;
        if (order.length >= limit) order.splice(stale, 1);
        include(row.id);
        slots--;
      }
    }
    while (order.length > limit) {
      const stale = order.findIndex(key => key !== id && (!byId.has(key) || tabs.closed.includes(key)));
      order.splice(stale < 0 ? order.findIndex(key => key !== id) : stale, 1);
    }
    const items: T[] = [];
    for (const key of order) {
      const row = key === id ? active : byId.get(key);
      if (row && (key === id || !tabs.closed.includes(key))) items.push(row);
    }
    return { order, items };
  }, [active, id, recent, rows, tabs]);
  // A close starts navigation. Don't undo it while the next chat is loading.
  useLayoutEffect(() => { if (id) actions.restore(id); }, [actions, id]);
  useLayoutEffect(() => { actions.remember(order); }, [actions, order]);
  return { items, actions, labels: tabs.labels };
}
