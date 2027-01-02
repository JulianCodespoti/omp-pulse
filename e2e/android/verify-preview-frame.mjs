// e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-preview-frame.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { adb, evaluate, first, hangUp, pageOf, screenshot, sees } from "../lib/computer-pages.mjs";
import { currentFormat } from "../lib/session-file.mjs";

const { OMP_PULSE_SHOTS: shots } = process.env;
const sandbox = "allow-scripts allow-same-origin allow-forms allow-popups allow-modals";

// Runs in each frame's own realm. No permissions, credentials or pending shares are needed.
function surface() {
  return {
    native: typeof window.OmpNative,
    local: typeof window.OmpLocal,
    probe: "__ompHadController" in window,
    receivers: "OmpShellBridge" in window || "OmpLocalBridge" in window,
    plugins: "androidBridge" in window,
  };
}

// A real file preview has Pulse's URL origin but an opaque security origin.
async function filePreview() {
  const cwd = join(first.scratch, "android-preview");
  const id = "019ff400-0000-7000-0000-0000000007c2";
  const session = join(first.sessions, "-android-preview", `2026-08-22T02-00-00-000Z_${id}.jsonl`);
  mkdirSync(cwd);
  mkdirSync(join(session, ".."));
  const timestamp = new Date().toISOString();
  const rows = currentFormat([{ type: "session", id, cwd, timestamp }]);
  writeFileSync(session, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
  writeFileSync(join(cwd, "page.html"), `<!doctype html><script>
    parent.postMessage((${surface})(), ${JSON.stringify(new URL(first.url).origin)})
  </script>`);
  const response = await fetch(`${first.base}/api/preview/file`, {
    method: "POST",
    headers: { Authorization: `Bearer ${first.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session, path: "page.html" }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, "File preview");
  const { url } = await response.json();
  assert.ok(url.startsWith("/p/"));
  return url;
}

const preview = createServer((_, response) => {
  response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
  response.end(`<!doctype html><script>const early = (${surface})();</script>
    <style>
      body{margin:0;background:#f5b84e;color:#18181b;font:600 16px system-ui}
      canvas{display:block;width:100%;height:120px}
      span{position:absolute;left:16px;top:14px}
      span+span{top:134px}
    </style>
    <canvas width="240" height="120"></canvas><span>WebGL</span><span>CSS</span><script>
      const gl = document.querySelector('canvas').getContext('webgl');
      if (gl) { gl.clearColor(0.1, 0.75, 0.6, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
      requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage({
        early, late: (${surface})(), webgl: !!gl
      }, ${JSON.stringify(new URL(first.url).origin)})));
    </script>`);
});

async function frames(origin, file) {
  return evaluate(`(async () => {
    function frame() {
      const f = document.createElement('iframe');
      f.setAttribute('sandbox', '${sandbox}');
      f.hidden = true;
      return f;
    }
    const surfaces = {};
    for (const source of ['about:blank', 'srcdoc', 'same-origin']) {
      const child = frame();
      if (source === 'same-origin') child.src = '/app/icon.svg';
      else if (source === 'srcdoc') child.srcdoc = '<!doctype html>';
      const ready = new Promise(resolve => child.onload = resolve);
      document.body.append(child);
      await ready;
      surfaces[source] = child.contentWindow.eval('(' + ${JSON.stringify(String(surface))} + ')()');
      child.remove();
    }
    const opaque = frame();
    opaque.src = ${JSON.stringify(file)};
    surfaces.file = await new Promise(resolve => {
      addEventListener('message', function receive(e) {
        if (e.source !== opaque.contentWindow || e.origin !== 'null') return;
        removeEventListener('message', receive);
        resolve(e.data);
      });
      document.body.append(opaque);
    });
    opaque.remove();
    const child = frame();
    child.hidden = false;
    child.style.cssText = 'position:fixed;left:76px;top:270px;width:240px;height:240px;border:0;border-radius:16px;z-index:2147483647';
    child.src = '${origin}';
    const answer = new Promise(resolve => {
      addEventListener('message', function receive(e) {
        if (e.source !== child.contentWindow || e.origin !== '${origin}') return;
        removeEventListener('message', receive);
        resolve(e.data);
      });
    });
    document.body.append(child);
    const {early, late, webgl} = await answer;
    return {surfaces: {...surfaces, early, late}, webgl};
  })().catch(error => ({error: String(error)}))`);
}

async function pixels() {
  // Exercise the same CSS-to-native adapter that the app imports, not a test decoder.
  const source = stripTypeScriptTypes(readFileSync(new URL("../../web/src/platform/native-shell.ts", import.meta.url), "utf8"));
  const module = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const result = await evaluate(`(async () => {
    const { captureScreen } = await import('${module}');
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const times = [];
    for (let i = 0; i < 6; i++) times.push(await frame());
    const scale = devicePixelRatio * visualViewport.scale;
    async function capture(left, top, width, height) {
      const start = performance.now();
      const photo = captureScreen({left, top, width, height});
      const copiedMs = performance.now() - start;
      if (!photo) throw new Error('PixelCopy refused');
      if (width === visualViewport.width) {
        // Cover the orange sample immediately after the synchronous return.
        // Later crops must see purple; this picture must still contain orange.
        const outline = document.createElement('div');
        outline.style.cssText = 'position:fixed;z-index:2147483647;left:110px;top:390px;width:65px;height:28px;background:#8140ee';
        document.body.append(outline);
      }
      const blob = await photo;
      const readyMs = performance.now() - start;
      if (!blob) throw new Error('Capture refused');
      const image = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      image.close();
      const sample = y => Array.from(ctx.getImageData(Math.round((142-Math.max(0,left))*scale), Math.round((y-Math.max(0,top))*scale), 1, 1).data);
      return {width:canvas.width, height:canvas.height, type:blob.type, bytes:blob.size, copiedMs, readyMs,
        webgl:sample(382), css:sample(398),
        shot:${!!shots} && width === visualViewport.width ? canvas.toDataURL().split(',')[1] : null};
    }
    return {scale, width:visualViewport.width, height:visualViewport.height,
      frames:times.slice(1).map((t,i) => Math.round((t - times[i])*10)/10),
      full:await capture(0, 0, visualViewport.width, visualViewport.height),
      crop:await capture(84.25, 314.5, 140.5, 136),
      clip:await capture(-16, -12, 196, 436),
      empty:captureScreen({left:-32, top:0, width:16, height:48}) === null};
  })().catch(error => ({error:String(error)}))`);
  assert.ok(result && !result.error, result?.error ?? "No pixels returned by WebView");
  const { scale, full, crop, clip } = result;
  if (shots) {
    writeFileSync(join(shots, "android-pixel-copy.png"), Buffer.from(full.shot, "base64"));
    delete full.shot;
  }
  console.log("PixelCopy", result);
  const rounded = px => Math.round(px * scale);
  // WebView rounds the visual viewport up to a whole CSS pixel. Use Android's
  // actual content bounds as the independent reference for viewport clipping.
  const activity = adb("shell", "dumpsys", "activity", "com.omppulse.app/.MainActivity");
  const bounds = activity.match(/CapacitorWebView\{[^\n]+? (\d+),(\d+)-(\d+),(\d+)/);
  assert.ok(bounds, "No WebView bounds");
  const [, x1, y1, x2, y2] = bounds.map(Number);
  for (const [image, w, h] of [
    [full, x2 - x1, y2 - y1],
    [crop, rounded(224.75) - rounded(84.25), rounded(450.5) - rounded(314.5)],
    [clip, rounded(180), rounded(424)],
  ]) {
    assert.deepEqual([image.width, image.height], [w, h]);
    assert.ok(image.bytes < 1_500_000);
    const expected = image === full ? [245, 184, 78, 255] : [129, 64, 238, 255];
    for (const [pixels, colour] of [[image.webgl, [26, 191, 153, 255]], [image.css, expected]]) {
      assert.ok(pixels.every((value, i) => Math.abs(value - colour[i]) < 5), `${pixels} should be ${colour}`);
    }
  }
  assert.equal(result.empty, true);
  adb("shell", "input", "keyevent", "KEYCODE_HOME");
  await sees("WebView in background", "document.hidden");
  const refused = await evaluate(`(async () => {
    const {captureScreen} = await import('${module}');
    return captureScreen({left:0, top:0, width:24, height:24}) === null;
  })()`);
  assert.equal(refused, true, "Background capture");
  adb("shell", "am", "start", "-n", "com.omppulse.app/.MainActivity");
  await pageOf(first.url);
}

async function bundledPages() {
  // Drop the app's loopback route and existing connections. A service worker
  // or an open keep-alive connection can otherwise serve the reload locally.
  const port = `tcp:${new URL(first.url).port}`;
  await evaluate("navigator.serviceWorker.getRegistrations().then(all => Promise.all(all.map(sw => sw.unregister())))");
  hangUp();
  adb("shell", "am", "force-stop", "com.omppulse.app");
  adb("reverse", "--remove", port);
  try {
    adb("shell", "am", "start", "-n", "com.omppulse.app/.MainActivity");
    await pageOf("file:///android_asset/public/offline.html");
  } finally {
    adb("reverse", port, port);
  }
  const mode = await evaluate("OmpNative.senderRequired() && JSON.parse(OmpLocal.state()).mode");
  assert.equal(mode, "laptop", "Offline page");
  await evaluate("OmpLocal.setMode('unset')");
  hangUp();
  await pageOf("https://localhost/");
  assert.equal(await evaluate("OmpNative.senderRequired() && JSON.parse(OmpLocal.state()).mode"), "unset", "Bundled chooser");
  console.log("OK: offline page and bundled chooser can use both facades");
}

preview.listen(0, "127.0.0.1");
await once(preview, "listening");
const port = preview.address().port;
assert.notEqual(port, 7682);
const tcp = `tcp:${port}`;
try {
  adb("reverse", tcp, tcp);
  adb("shell", "am", "start", "-n", "com.omppulse.app/.MainActivity");
  await pageOf(first.url);
  const top = await evaluate(`(async () => ({...(${surface})(), sender: OmpNative.senderRequired(), font: OmpNative.fontScale(), mode: JSON.parse(OmpLocal.state()).mode,
    answered: typeof (await Promise.race([Capacitor.Plugins.OmpNotify.getNotificationPrefs(), new Promise(done => setTimeout(done, 5000))]))?.enabled}))()`);
  console.log("Pulse top document", top);
  assert.ok(top?.sender && top.font > 0 && top.mode === "laptop" && top.probe && !top.receivers && top.answered === "boolean");
  const result = await frames(`http://localhost:${port}`, await filePreview());
  console.log("Frame surfaces", result);
  assert.ok(result?.surfaces, result?.error ?? "No frame reply");
  for (const [frame, actual] of Object.entries(result.surfaces)) {
    // A frame of the app's own origin sees the plugins' listener, which answers the top document only.
    const plugins = ["srcdoc", "same-origin"].includes(frame) ? actual.plugins : false;
    assert.deepEqual(actual, { native: "undefined", local: "undefined", probe: false, receivers: false, plugins }, frame);
  }
  assert.equal(result.webgl, true, "WebGL not available in the preview");
  if (shots) {
    mkdirSync(shots, { recursive: true });
    screenshot(join(shots, "android-preview.png"));
  }
  await pixels();
  await bundledPages();
  console.log("OK: only the app has the Android controls, and only while visible can it copy pixels");
} finally {
  hangUp();
  preview.close();
  adb("reverse", "--remove", tcp);
}
