// The parent owns a real omp TUI linked to the harness daemon. Pair before
// it asks, then answer in the phone UI and check the TUI's own receipts.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { launchBrowser } from "./env.mjs";
import { openPairedPage } from "./browser-pairing.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agentDir, OMP_PULSE_TEST_ASK_WIRE: wire } = process.env;
const [session, pid] = process.argv.slice(2);
assert(tmp && token && sessions && session && /^\d+$/.test(pid) && agentDir === join(tmp, "agent")
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682", "run through e2e/run.sh e2e/omp/verify-desktop-control.py");
const fixture = relative(sessions, session);
assert(fixture && !fixture.startsWith("..") && !isAbsolute(fixture), "desktop session must be a harness fixture");
const open = await fetch(`${base}/api/open`, {
  method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ sessionPath: session }), signal: AbortSignal.timeout(10_000),
});
assert(open.ok, "could not inspect the test session");
const { sessionState } = await open.json();
assert.equal(sessionState?.owner?.kind, "bridge", "the test must route through the desktop link");
assert.equal(sessionState.owner.pid, Number(pid), "the desktop TUI must be the phone's owner");

async function readReceipt(path) {
  const deadline = Date.now() + 5_000;
  do {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error("The desktop command did not record its answers");
}

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(session)}`, token);
  await page.waitForSelector('[data-testid="composer-input"]', { visible: true });
  console.log("desktop-dialog-ready");

  const dialog = '[data-testid="extension-dialog"]';
  const testId = name => `${dialog} [data-testid="extension-dialog-${name}"]`;
  const question = (text, selector = dialog) => page.waitForFunction((selector, text) => {
    const element = document.querySelector(selector);
    return element?.checkVisibility() && element.innerText.includes(text);
  }, {}, selector, text);
  const reload = async () => {
    const accept = prompt => void prompt.accept();
    page.once("dialog", accept);
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
    } finally {
      page.off("dialog", accept);
    }
  };

  await question("Name the desktop build");
  const formSupported = JSON.parse(await readFile(join(tmp, "desktop-dialog-form.json"), "utf8"));
  if (wire === "fields" || wire === "form") assert.equal(formSupported, true, "this omp must expose a native TUI form");
  await reload();
  await question("Name the desktop build");
  await page.locator(testId("editor")).fill("Orchid");
  await page.locator(testId("send")).click();
  await question("Name the desktop release");
  await page.locator(`${dialog} ::-p-aria([name="Juniper"][role="button"])`).click();

  let expectedForm = null;
  if (formSupported) {
    await question("Which desktop channel?");
    await reload();
    await question("Which desktop channel?");
    await question("Desktop copies");
    await page.locator(`${dialog} ::-p-aria([name="Stable"][role="radio"])`).click();
    const copies = `${dialog} [data-testid="extension-dialog-ask-custom"]`;
    await page.locator(copies).fill("9");
    const [refusal] = await Promise.all([
      page.waitForResponse(res => res.url() === `${base}/api/panes/answer` && res.request().method() === "POST"),
      page.locator(testId("submit")).click(),
    ]);
    assert.equal(refusal.status(), 400, "invalid desktop form value must be correctable");
    await question("must be at most 5", testId("error"));
    await page.locator(copies).fill("3");
    await page.locator(testId("submit")).click();
    expectedForm = { source: "desktop-fixture", channel: "stable", copies: 3 };
  } else {
    console.log("skip desktop native form: this omp has no formDialog");
  }

  await page.waitForSelector(dialog, { hidden: true });
  const receipt = await readReceipt(join(tmp, "desktop-dialog-answers.json"));
  assert.deepEqual(receipt, ["Orchid", "Juniper", expectedForm], "phone answers must reach the desktop callbacks");
  console.log("Desktop dialog replies survived a phone reload and reached the linked TUI.");

  // Before omp 19.1 the phone builds this list from get_available_models.
  // Look for the other model: the current one can come from the chat header.
  await page.locator('[data-testid="composer-input"]').click();
  await page.locator('[data-testid="composer-model"]').click();
  const picker = '[data-testid="model-picker"][data-open]';
  await page.locator(`${picker} [data-testid="model-search"]`).fill("desktop-effort");
  await page.waitForSelector(`${picker} [data-model="pulsefixture/desktop-effort"]`, { visible: true });
  console.log("The phone found the other desktop model in the picker.");
} finally {
  await browser.close();
}
