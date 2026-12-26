#!/usr/bin/env node
// Does the colour fall on the word, including the last word that just wraps?
// The editor alone owns the value. A second copy on screen can look like a
// duplicated paste even when the form would only send one.
import { check, liveChat, phone, run } from "../lib/quiet-phone.mjs";
import { atRest } from "../lib/wait.mjs";

await run(async () => {
  const chat = await (await liveChat("Writing")).ready();
  const { page } = await phone("Writer", chat.path);
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  const viewport = { width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };
  const input = '[data-testid="composer-input"]';
  const layer = '[data-testid="composer-keyword-overlay"]';
  for (const [size, draft] of [
    ["default", "AV office 12345 ultrathink for me.\n".repeat(3)],
    ["small", "How do I check this before lunch as usual? ultrathink"],
  ]) {
    await page.setViewport(viewport);
    if (size === "small") {
      await page.evaluate(() => localStorage.setItem("omp-appearance", JSON.stringify({ textSize: "small" })));
      await page.reload({ waitUntil: "domcontentloaded" });
    }
    const editor = await page.waitForSelector(input, { visible: true });
    await editor.tap();
    await page.setViewport({ ...viewport, height: 444 });
    await atRest(page);
    await editor.evaluate(node => node.select());
    await page.keyboard.sendCharacter(draft);
    await page.waitForSelector(`${layer} [data-magic-keyword]`);
    await page.evaluate(() => document.fonts.ready);
    await atRest(page);
    const box = await editor.boundingBox();
    const overlay = await page.$(layer);
    const width = (await overlay.boundingBox()).width;
    check(`${size}: the colour wraps at the same edge`, Math.abs(width - box.width) < 0.1, `${box.width} and ${width} px`);
    check(`${size}: the editor has the original draft`, await editor.evaluate(n => n.value) === draft);
    // Compare two paints of this very draft, not a reference font. Count only
    // saturated pixels added by the highlight, not the spelling underline.
    const shot = () => page.screenshot({ encoding: "base64" });
    const marked = await shot();
    await overlay.evaluate(n => { n.style.visibility = "hidden"; });
    const plain = await shot();
    const { colour, onText } = await page.evaluate(async (marked, plain, box) => {
      const pixels = async source => {
        const image = new Image();
        image.src = `data:image/png;base64,${source}`;
        await image.decode();
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
        context.drawImage(image, 0, 0);
        const d = devicePixelRatio;
        return context.getImageData(box.x * d, box.y * d, box.width * d, box.height * d).data;
      };
      const a = await pixels(marked), b = await pixels(plain);
      let colour = 0, onText = 0;
      for (let i = 0; i < a.length; i += 4) {
        const r = a[i], g = a[i + 1], blue = a[i + 2];
        if (Math.max(r, g, blue) - Math.min(r, g, blue) < 100) continue;
        if (Math.max(Math.abs(b[i] - r), Math.abs(b[i + 1] - g), Math.abs(b[i + 2] - blue)) < 24) continue;
        colour++;
        if (Math.min(b[i], b[i + 1], b[i + 2]) > 110) onText++;
      }
      return { colour, onText };
    }, marked, plain, box);
    check(`${size}: colour covers the letters, not the space above`, colour > 200 && onText / colour > 0.9,
      `${onText} of ${colour} pixels on the word`);
  }
  check("no page errors", !errors.length, errors.join(", "));
});
