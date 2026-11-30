import test from "node:test";
import assert from "node:assert/strict";

import {
  METER_DAYS, METER_KEY, dayKey, formatBytes, getMeter, noteHttp, noteLive, parseMeter, resetMeter, resetMeterForTests,
} from "../src/platform/data-meter.ts";

function installStorage(initial) {
  const data = new Map(initial ? [[METER_KEY, initial]] : []);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) },
  });
  return data;
}

const DAY = 86_400_000;

test("bytes are counted by source and appear in today, the week and this session", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  installStorage(); resetMeterForTests();
  noteLive(1000); noteLive(500); noteHttp(2000);
  noteLive(-5); noteLive(Number.NaN); noteHttp(0);
  const meter = getMeter();
  assert.deepEqual(meter.session, { live: 1500, http: 2000 });
  assert.deepEqual(meter.today, { live: 1500, http: 2000 });
  assert.deepEqual(meter.week, { live: 1500, http: 2000 });
  assert.equal(meter.days.length, 1);
  assert.equal(meter.days[0].bytes, 3500);
  assert.equal(getMeter(), meter, "the same snapshot until something is counted, for useSyncExternalStore");
  noteHttp(1);
  assert.notEqual(getMeter(), meter);
  resetMeterForTests();
});

test("totals reach storage after a few seconds and come back after a restart; this run's total starts again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const data = installStorage(); resetMeterForTests();
  noteLive(4096);
  assert.equal(data.has(METER_KEY), false, "a stream of frames is not a write per frame");
  t.mock.timers.tick(5_000);
  assert.ok(data.has(METER_KEY));
  resetMeterForTests();
  const meter = getMeter();
  assert.equal(meter.today.live, 4096);
  assert.equal(meter.session.live, 0);
  resetMeterForTests();
});

test("stored days outside the window, malformed entries and junk are dropped, not trusted", () => {
  const now = Date.UTC(2026, 10, 29, 12);
  const day = (n) => dayKey(now - n * DAY);
  const raw = JSON.stringify({
    [day(0)]: { live: 10, http: 5 },
    [day(METER_DAYS - 1)]: { live: 1, http: 1 },
    [day(METER_DAYS)]: { live: 999, http: 999 },
    "yesterday": { live: 7, http: 7 },
    [day(2)]: "lots",
    [day(3)]: { live: -4, http: "x" },
  });
  const parsed = parseMeter(raw, now);
  assert.deepEqual([...parsed.keys()].sort(), [day(0), day(3), day(METER_DAYS - 1)].sort());
  assert.deepEqual(parsed.get(day(3)), { live: 0, http: 0 });
  for (const junk of [null, "", "not json", "[]", "7", "null"]) assert.equal(parseMeter(junk, now).size, 0, String(junk));
});

test("only the last two weeks are kept as days go by", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  installStorage(); resetMeterForTests();
  t.mock.timers.setTime(Date.UTC(2026, 10, 1, 12));
  for (let i = 0; i < METER_DAYS + 5; i++) { noteLive(100); t.mock.timers.tick(DAY); }
  const meter = getMeter();
  assert.equal(meter.days.length, METER_DAYS);
  assert.deepEqual(meter.days.map((d) => d.day), [...meter.days.map((d) => d.day)].sort(), "oldest first");
  assert.equal(meter.session.live, 100 * (METER_DAYS + 5), "this run's total is not pruned");
  resetMeterForTests();
});

test("Reset counters clears this run and what is stored", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const data = installStorage(); resetMeterForTests();
  noteHttp(10); t.mock.timers.tick(5_000);
  assert.ok(data.has(METER_KEY));
  resetMeter();
  assert.equal(data.has(METER_KEY), false);
  assert.deepEqual(getMeter().session, { live: 0, http: 0 });
  assert.equal(getMeter().days.length, 0);
  resetMeterForTests();
});

test("sizes read at a glance", () => {
  assert.deepEqual(
    [0, 812, 1024, 3482, 15_000, 1_258_291, 150 * 1024 * 1024, 3 * 1024 ** 3].map(formatBytes),
    ["0 B", "812 B", "1.0 KB", "3.4 KB", "15 KB", "1.20 MB", "150.0 MB", "3.00 GB"],
  );
});
