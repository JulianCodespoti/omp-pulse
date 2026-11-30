import test from "node:test";
import assert from "node:assert/strict";

import {
  PERFORMANCE_KEY, PROFILES, getPerformance, parsePerformanceMode, resetPerformanceForTests, resolveLevel, setPerformanceMode, subscribePerformance,
} from "../src/platform/performance.ts";

function installStorage() {
  const data = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) },
  });
  return data;
}

function installConnection(initial) {
  const listeners = new Set();
  const connection = { ...initial, addEventListener: (_type, fn) => listeners.add(fn), change: (next) => { Object.assign(connection, next); for (const fn of listeners) fn(); } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { connection } });
  return connection;
}

test("Auto picks the level the link can afford and says Balanced when the browser says nothing", () => {
  const cases = [
    [null, "balanced"],
    [{}, "balanced"],
    [{ saveData: true, effectiveType: "4g" }, "saver"],
    [{ effectiveType: "slow-2g" }, "saver"],
    [{ effectiveType: "2g" }, "saver"],
    [{ effectiveType: "3g" }, "balanced"],
    [{ effectiveType: "4g", type: "cellular" }, "balanced"],
    [{ effectiveType: "4g", type: "wifi" }, "max"],
    [{ effectiveType: "4g" }, "max"],
  ];
  for (const [hint, level] of cases) assert.equal(resolveLevel(hint), level, JSON.stringify(hint));
});

test("each level spends strictly more on the phone than the one below it, and only Data saver is lean", () => {
  const { saver, balanced, max } = PROFILES;
  assert.ok(saver.cachedChats < balanced.cachedChats && balanced.cachedChats < max.cachedChats);
  assert.ok(saver.cacheBytes < balanced.cacheBytes && balanced.cacheBytes < max.cacheBytes);
  assert.deepEqual([saver.lean, balanced.lean, max.lean], [true, false, false]);
  assert.ok(saver.pollScale > balanced.pollScale, "Data saver checks for new chats less often");
  // Balanced is the app as it was before the setting: 8 chats, 4 MiB, a one-page lookahead.
  assert.equal(balanced.cachedChats, 8);
  assert.equal(balanced.cacheBytes, 4 * 1024 * 1024);
  assert.equal(balanced.prefetchEarlier, true);
});

test("the stored mode survives a restart and an unknown value falls back to Auto", () => {
  const data = installStorage(); installConnection({ effectiveType: "4g" });
  resetPerformanceForTests();
  assert.equal(getPerformance().mode, "auto");
  setPerformanceMode("saver");
  assert.equal(data.get(PERFORMANCE_KEY), "saver");
  resetPerformanceForTests();
  assert.equal(getPerformance().level, "saver", "read back from storage, not from memory");
  setPerformanceMode("auto");
  assert.equal(data.has(PERFORMANCE_KEY), false, "Auto stores nothing, so a better default can reach every device that never chose");
  for (const junk of ["", "turbo", "SAVER", null]) assert.equal(parsePerformanceMode(junk), "auto");
});

test("Auto follows the connection while a mode is chosen explicitly never moves", () => {
  installStorage();
  const connection = installConnection({ effectiveType: "4g", type: "wifi" });
  resetPerformanceForTests();
  let heard = 0;
  const stop = subscribePerformance(() => { heard += 1; });
  assert.equal(getPerformance().level, "max");
  assert.equal(getPerformance().source, "init");
  const before = getPerformance();
  assert.equal(getPerformance(), before, "the same snapshot while nothing changed, for useSyncExternalStore");
  connection.change({ effectiveType: "4g", type: "cellular" });
  assert.equal(getPerformance().level, "balanced");
  assert.equal(getPerformance().source, "connection");
  assert.equal(heard, 1);
  connection.change({ saveData: true });
  assert.equal(getPerformance().level, "saver");
  assert.equal(getPerformance().source, "connection");
  setPerformanceMode("max");
  assert.equal(getPerformance().source, "user");
  connection.change({ saveData: true, effectiveType: "2g" });
  assert.equal(getPerformance().level, "max", "a chosen mode ignores the link");
  stop();
});
