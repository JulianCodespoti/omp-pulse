#!/usr/bin/env node
// Proof that `/model` behaves the way it does in the terminal.
//
// On the laptop `/models` opens a dedicated page with a real picker — it does
// not dump text into the transcript and it does not make you type an id. The
// phone has to keep that shape: tap the command, get a searchable list, choose,
// and have the session actually change. A picker that opens but cannot change
// anything is the exact "looks like a novice whipped it up" failure.
//
// verify-commands.mjs proves `/model` CLASSIFIES as a picker. This proves the
// picker WORKS.
//
// Needs a live omp child to enumerate models, so it runs under
// e2e/with-test-daemon.sh. Exit code = number of failures.

import { mkdirSync, writeFileSync, utimesSync } from "fs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu, showSessionsList } from "../lib/chat-nav.mjs";
import { atRest, until } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682 — it would change a real session's model");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// The session's cwd must exist or omp cannot switch into it: the RPC fails with
// "switch_session was cancelled" while the HTTP call still answers 200.
const CWD = "/tmp/omp-model-picker-cwd";
mkdirSync(CWD, { recursive: true });
const dir = `${SESSIONS}/-tmp-model-picker`;
mkdirSync(dir, { recursive: true });
const sessionPath = `${dir}/2026-08-20T15-00-00-000Z_019ff400-0000-7000-0000-00000000aa02.jsonl`;
writeFileSync(
  sessionPath,
  [
    { type: "session", id: "019ff400-0000-7000-0000-00000000aa02", cwd: CWD, title: "Model picker fixture" },
    // A real session records the model it runs on. Without this entry nothing
    // is "the model in use" for an idle session (its state is read from the
    // file), so the sheet correctly pins nothing.
    { type: "model_change", id: "fixmodel1", timestamp: new Date(Date.now() - 90_000).toISOString(), model: "anthropic/claude-3-5-sonnet-20241022", role: "default" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n") + "\n",
);
const when = new Date(Date.now() - 60_000);
utimesSync(sessionPath, when, when);

// Have omp enumerate its models up front, for the picker. That takes a child
// of its own: this chat stays idle, so its model comes from the file.
const rpc = (command) => fetch(`${BASE}/api/rpc`, {
  method: "POST",
  headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify({ sessionPath, command, params: {} }),
}).then((r) => r.json());
const catalogue = rpc("get_available_models");

const webApp = await startWebApp({ base: BASE });

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 140)));
  const activePicker = "[data-testid='model-picker'][data-open]";
  const composerModel = "[data-testid='composer-card'] [data-testid='composer-model']";
  const settingsSheet = "[data-testid='session-settings-sheet'][data-open]";
  /** The other way in: ⋮, Chat settings, its Model row. */
  const openModelFromSettings = async () => {
    await chooseInChatMenu(page, "session-settings");
    const row = await page.waitForSelector(`${settingsSheet} [data-testid='settings-model']`, { visible: true, timeout: 20000 });
    await row.evaluate((el) => el.click());
  };

  await Promise.all([
    catalogue,
    openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" }).then(() => showSessionsList(page)),
  ]);
  const chat = await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("[data-testid='session-row']")).find((r) => r.textContent.includes("Model picker")), { timeout: 20_000 });
  await chat.evaluate((row) => row.click());
  await page.waitForSelector("[data-testid='chat-message']");
  await atRest(page);

  check("a chat at rest does not show its model", await page.$(composerModel) === null);
  await page.click("[data-testid='composer-input']");
  const chipEntry = await page.waitForSelector(composerModel, { visible: true, timeout: 5000 }).then((chip) => chip.evaluate((el) => el.textContent.trim()), () => "");
  check("the composer names the model while it is in use", chipEntry !== "");
  await page.click(composerModel);
  const openedFromChip = await page.waitForSelector(activePicker, { visible: true, timeout: 5000 }).then(() => true, () => false);
  check("a tap on it opens the unified model picker directly", openedFromChip);
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='model-picker']", { hidden: true, timeout: 5000 });
  check("closing the picker gives the field its focus back", await page.waitForSelector("[data-testid='composer-input']:focus", { timeout: 5000 }).then(() => true, () => false));
  await openModelFromSettings();
  const openedFromSettings = await page.waitForSelector(activePicker, { visible: true, timeout: 5000 }).then(() => true, () => false);
  check("the Model row of Chat settings opens the picker", openedFromSettings);
  // A warm catalogue can paint before this chat's current model arrives.
  // Wait for a selection somewhere, then check ordering independently.
  await page.waitForSelector(`${activePicker} [data-testid='model-item'][data-current='true']`, { timeout: 20000 });
  // The list must OPEN on the model in use. 164 entries arrive oldest-first, so
  // without pinning it opened on a 2024 Sonnet with the live model below the
  // fold and nothing marked at all.
  const pinned = await page.$eval(activePicker, (picker) => {
    const first = picker.querySelector("[data-testid='model-item']");
    if (!first) return null;
    return { text: (first.textContent || "").trim().slice(0, 40), current: first.getAttribute("data-current") === "true" };
  });
  check(
    "it opens on the model in use, pinned first and marked",
    pinned !== null && pinned.current === true,
    JSON.stringify(pinned),
  );

  const info = `${activePicker} [data-testid='model-info']`;
  await page.locator(info).click();
  await page.waitForSelector(`${activePicker} [data-testid='model-metrics']`, { visible: true });
  check("inspecting a model does not select it", await page.$eval(activePicker, (picker) =>
    picker.querySelector('[data-testid=model-item]')?.dataset.current === 'true'));
  await page.locator(info).click();

  // Below Current and Recent, each provider group is NEWEST RELEASE FIRST.
  // The catalogue itself is oldest-first, so an unsorted sheet opens on 2024
  // models. Compare each group's rows with identity.revision from the real
  // catalogue: no row may have an older revision than a row below it.
  const groupIds = await page.evaluate(() => Array.from(document.querySelectorAll("[data-testid^='model-group-provider:']"), (group) => Array.from(group.querySelectorAll("[data-testid='model-item']"), (row) => row.getAttribute("data-model"))));
  const { data } = await catalogue;
  const listed = Array.isArray(data) ? data : data?.models ?? [];
  const revisionOf = new Map(listed.map((m) => [`${m.provider}/${m.id}`, m.identity?.revision]));
  // Exercise both changes on a model that can actually accept High. The first
  // catalogue row can be non-reasoning, silently skipping half the scenario.
  const thinkingModels = listed.filter((m) => m.thinking?.efforts?.includes("high")).map((m) => `${m.provider}/${m.id}`);
  const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (b[i] ?? 0) - (a[i] ?? 0); if (d) return d; } return 0; };
  let compared = 0, descending = true;
  for (const ids of groupIds) {
    const revisions = ids.map((id) => revisionOf.get(id)).filter((rev) => typeof rev === "string").map((rev) => rev.split(".").map(Number));
    compared += Math.max(0, revisions.length - 1);
    for (let i = 1; i < revisions.length; i++) if (cmp(revisions[i - 1], revisions[i]) > 0) descending = false;
  }
  check("each provider group is newest release first", compared > 0 && descending, `${groupIds.length} groups, ${compared} ordered pairs`);
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='model-picker']", { hidden: true, timeout: 5000 });
  await atRest(page);

  // Reach it the way the owner would: type the command, tap the row.
  const box = await page.evaluate(() => {
    const el = document.querySelector("[data-testid='composer-input']");
    if (!(el instanceof HTMLElement)) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (box) await page.mouse.click(box.x, box.y);
  await page.waitForSelector("[data-testid='composer-input']:focus");
  await page.keyboard.type("/model");

  const tapped = await page.waitForFunction(() => {
    const hit = Array.from(document.querySelectorAll("[data-testid='slash-palette'] :is([data-slot='item'], [data-slot='sheet-row'], [data-slot='row']), [data-sheet-panel] :is([data-slot='item'], [data-slot='sheet-row'], [data-slot='row'])")).find(
      (el) => (el.textContent || "").trim().startsWith("/model"),
    );
    if (hit instanceof HTMLElement) {
      hit.click();
      return true;
    }
    return false;
  }, { timeout: 8000 }).then(() => true, () => false);
  check("/model is reachable from the composer", tapped);
  await page.waitForSelector(activePicker, { visible: true, timeout: 8000 }).catch(() => undefined);

  const opened = await page.evaluate(
    () => document.querySelector("[data-testid='model-picker']") !== null,
  );
  check("tapping /model opens a picker, not transcript text", opened);

  // From here on something is written: the model then stays on the composer under the picker, and the draft must outlive it.
  const draft = "Look at the retry test";
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='model-picker']", { hidden: true, timeout: 5000 });
  await atRest(page);
  await page.click("[data-testid='composer-input']");
  await page.keyboard.type(draft);
  await page.click(composerModel);
  await page.waitForSelector(activePicker, { visible: true, timeout: 8000 });

  // The list is populated over the child's RPC, so give it room.
  await page.waitForSelector("[data-testid='model-item']", { timeout: 20_000 }).catch(() => undefined);
  await atRest(page);
  const items = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-testid='model-item']")).map((el) =>
      (el.textContent || "").trim().slice(0, 40),
    ),
  );
  check("the picker lists models", items.length > 0, `${items.length} items`);

  // A picker you cannot search is a wall of text on a 390px screen.
  const searchable = await page.evaluate(
    () => document.querySelector("[data-testid='model-search']") !== null,
  );
  check("the list is searchable", searchable);
  if (searchable && items.length > 1) {
    const term = (items[0].match(/[a-z]{4,}/i) || ["a"])[0].slice(0, 4);
    await page.evaluate((t) => {
      const el = document.querySelector("[data-testid='model-search']");
      if (el instanceof HTMLInputElement) {
        el.focus();
        el.value = "";
      }
      void t;
    }, term);
    await page.keyboard.type(term);
    // The list follows the field in the same render.
    await atRest(page);
    const filtered = await page.evaluate(
      () => document.querySelectorAll("[data-testid='model-item']").length,
    );
    check(
      "search narrows the list",
      filtered > 0 && filtered <= items.length,
      `${items.length} -> ${filtered} for "${term}"`,
    );
    // Clear so the selection below is not made from a filtered subset.
    for (let i = 0; i < term.length; i++) await page.keyboard.press("Backspace");
    await atRest(page);
  }

  // One-tap model selection updates the always-visible model chip without a poll.
  const chosen = await page.evaluate((candidates) => {
    const target = Array.from(document.querySelectorAll("[data-testid='model-item']")).find((row) => row.getAttribute("data-current") !== "true" && candidates.includes(row.getAttribute("data-model")));
    if (!(target instanceof HTMLElement)) return null;
    const result = { id: target.getAttribute("data-model"), label: target.querySelector("[data-testid='model-name']")?.textContent || "" };
    target.click();
    return result;
  }, thinkingModels);
  check("a different High-capable model can be selected", chosen !== null, JSON.stringify(chosen));
  if (chosen) {
    await page.waitForFunction(({ id, label }) =>
      document.querySelector("[data-testid='model-current-check']")?.closest("[data-testid='model-item']")?.getAttribute("data-model") === id
      && document.querySelector("[data-testid='composer-model']")?.textContent.includes(label), {}, chosen).catch(() => undefined);
    await atRest(page);
  }
  const afterSelection = await page.evaluate(() => {
    const selected = document.querySelector("[data-testid='model-current-check']")?.closest("[data-testid='model-item']");
    // The composer underneath and the open sheet must agree.
    const chip = document.querySelector("[data-testid='composer-model']");
    return { selectedId: selected?.getAttribute("data-model"), chip: chip?.textContent };
  });
  if (chosen) {
    const detail = JSON.stringify({ chosen, ...afterSelection });
    check("the check moves to the selected model", afterSelection.selectedId === chosen.id, detail);
    check("the composer immediately names the chosen model", afterSelection.chip?.includes(chosen.label), detail);
  }
  // Reasoning controls are per model: the segments must be EXACTLY the chosen
  // model's catalogue ladder (Off, Auto when reasoning is verified, then
  // thinking.efforts), and a model without a ladder must show no segments at
  // all - never a fixed Off/Low/Medium/High.
  if (chosen) {
    const entry = listed.find((m) => `${m.provider}/${m.id}` === chosen.id);
    const auto = entry?.reasoning === true && entry?.thinking?.unverified !== true;
    const efforts = entry?.thinking?.efforts ?? [];
    const expected = entry && entry.reasoning !== false && (efforts.length || auto) ? ["off", ...(auto ? ["auto"] : []), ...efforts] : [];
    const shown = await page.evaluate(() => Array.from(document.querySelectorAll("[data-testid='model-thinking'] [role='radio']"), (segment) => segment.getAttribute("data-value")));
    check("the thinking segments are exactly the chosen model's own ladder", !!entry && JSON.stringify(shown) === JSON.stringify(expected), JSON.stringify({ model: chosen.id, expected, shown }));
    // The full ladder shares one phone-width row; a label that does not fit is cut off.
    const clipped = await page.evaluate(() => Array.from(document.querySelectorAll("[data-testid='model-thinking'] [role='radio']")).filter((segment) => segment.scrollWidth > segment.clientWidth).map((segment) => segment.textContent));
    check("no thinking segment clips its label", clipped.length === 0, JSON.stringify({ model: chosen.id, clipped }));
  }
  const high = await page.evaluate(() => {
    const group = document.querySelector('[data-testid=model-thinking]');
    const stops = [...group?.querySelectorAll('[role=radio]') ?? []];
    const index = stops.findIndex(el => el.dataset.value === 'high' && !el.disabled);
    if (index < 0 || stops.length < 2) return null;
    const thumb = group.querySelector('[data-testid=effort-slider-indicator]');
    const rail = thumb?.parentElement?.getBoundingClientRect();
    if (!rail) return null;
    const inset = thumb.offsetWidth / 2;
    return {
      start: rail.x + inset,
      end: rail.x + inset + (rail.width - 2 * inset) * index / (stops.length - 1),
      y: rail.y + rail.height / 2,
      previous: document.querySelector('[data-testid=composer-model]')?.dataset.level,
    };
  });
  check("the selected model offers High on an effort slider", !!high, await page.evaluate(() => document.querySelector("[data-testid=model-thinking]")?.outerHTML.slice(0, 900) ?? "no slider"));
  if (high) {
    await page.mouse.move(high.start, high.y);
    await page.mouse.down();
    await page.mouse.move(high.end, high.y, { steps: 10 });
    check("scrubbing previews High without changing the active chat", await page.evaluate(previous =>
      document.querySelector('[data-testid=effort-slider-popup]')?.textContent === 'High' &&
      document.querySelector('[data-testid=composer-model]')?.dataset.level === previous, high.previous));
    await page.mouse.up();
    await page.waitForFunction(() =>
      document.querySelector("[data-testid='model-thinking'] button[data-value='high']")?.getAttribute("aria-checked") === "true"
      && document.querySelector("[data-testid='composer-model']")?.getAttribute("data-level") === "high").catch(() => undefined);
    const thinking = await page.evaluate(() => ({
      high: document.querySelector("[data-testid='model-thinking'] button[data-value='high']")?.getAttribute("aria-checked"),
      chip: document.querySelector("[data-testid='composer-model']")?.getAttribute("data-level"),
    }));
    check("thinking updates the segment and the composer", thinking.high === "true" && thinking.chip === "high", JSON.stringify(thinking));
    // The chip and the sheet share an optimistic store. Agreement between them
    // alone cannot prove either setting reached the process running the chat.
    // The taps are answered before they arrive, so ask until they have.
    const confirmed = await until("the live agent to have both", async () => {
      const { data: state } = await rpc("get_state");
      return !!chosen && `${state?.model?.provider}/${state?.model?.id}` === chosen.id && (state?.configuredThinkingLevel ?? state?.thinkingLevel) === "high";
    }, { every: 100 }).catch(() => false);
    check("the live agent confirms the selected model and High", confirmed);
    // Auto adds a line for the actual effort once omp answers. A second
    // tap on the same rail should still meet it, not the space below it.
    const level = (name) => `${activePicker} [data-testid=model-thinking-option][data-value="${name}"]`;
    const highPosition = () => page.$eval(level("high"), (button) => new Promise((resolve) => {
      const watch = new IntersectionObserver(([frame]) => {
        watch.disconnect();
        const { x, y, width, height } = frame.boundingClientRect;
        resolve({ x: x + width / 2, y: y + height / 2, bottom: y + height });
      });
      watch.observe(button);
    }));
    await page.waitForSelector(`${level("high")}[aria-checked=true]:enabled`);
    await atRest(page);
    const start = await highPosition();
    await page.tap(level("auto"));
    await page.waitForSelector(`${activePicker} [data-testid=model-auto-effort]`, { visible: true });
    await page.waitForSelector(`${level("auto")}[aria-checked=true]:enabled`);
    await atRest(page);
    const automatic = await highPosition();
    const sameTarget = await page.evaluate(({ x, bottom }) =>
      document.elementFromPoint(x, bottom - 8)?.closest('[role=radio]')?.getAttribute('data-value') === 'high', start);
    console.log(`High before and after Auto: ${start.y} and ${automatic.y} px, still hits High: ${sameTarget}`);
    check("showing the effort used by Auto leaves the rail in place", sameTarget && Math.abs(start.y - automatic.y) <= 1);
    // Restore High for the reopen check, even if the button moved.
    await page.touchscreen.tap(automatic.x, automatic.bottom - 8);
    await page.waitForSelector(`${level("high")}[aria-checked=true]:enabled`);
    await atRest(page);
    check("the rail stays put on returning to High", Math.abs((await highPosition()).y - automatic.y) <= 1);
    // Reopening from the composer chip lands directly on the unified picker with the chosen level.
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-testid='model-picker']", { hidden: true, timeout: 5000 });
    await atRest(page);
    check("the draft outlives the picker", await page.$eval("[data-testid='composer-input']", (el) => el.value) === draft);
    await page.click(composerModel);
    const chipPickerThinking = await page.waitForSelector(`${activePicker} [data-testid='model-thinking']`, { timeout: 8000 }).then(() => page.evaluate(() => document.querySelector("[data-testid='model-thinking']")?.getAttribute("data-level")), () => null);
    check("reopening from the chip shows the chosen thinking level", chipPickerThinking === "high", JSON.stringify(chipPickerThinking));
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='model-picker']", { hidden: true, timeout: 5000 });
  await openModelFromSettings();
  const reopened = await page.waitForFunction(
    (picker, sheet) => Boolean(document.querySelector(picker)) && !document.querySelector(sheet),
    { timeout: 5000 },
    activePicker, settingsSheet,
  ).then(() => true, () => false);
  check("the picker replaces Chat settings instead of stacking on it", reopened);
  if (chosen) {
    const selected = await page.waitForFunction(
      (picker, id) => document.querySelector(`${picker} [data-testid='model-current-check']`)
        ?.closest("[data-testid='model-item']")?.getAttribute("data-model") === id,
      { timeout: 20000 },
      activePicker, chosen.id,
    ).then(() => true, () => false);
    check("reopening preserves the selected model", selected, chosen.id);
  }

  check("no page errors", errors.length === 0, errors[0] || "");

  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
  await browser.close();
} finally {
  webApp.stop();
}

process.exit(failures === 0 ? 0 : 1);
