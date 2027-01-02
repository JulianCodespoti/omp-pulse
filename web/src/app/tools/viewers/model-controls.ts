import type { Point } from "@/domain/result-comment";
import { prefersReducedMotion } from "@/platform/appearance";
import { camera, fit, glide, GLIDE_MS, orbit, pick, startPinch, zoomAt, type Camera, type Pose, type View } from "./model-camera";
import type { Model, XYZ } from "./model-geometry";
import { renderer } from "./model-webgl";

interface Events {
  tap: (at: XYZ | null, point: Point, frame: Camera) => void;
  overlay: (frame: Camera) => void;
  failed: () => void;
}

/** A box alone lets a thin rod be panned entirely out of sight on the diagonal. */
function keepInReach(model: Model, frame: Camera) {
  const { x, y, width, height, scale, right, up } = frame;
  const { boxes, positions, indices } = model;
  const left = width * 0.38, top = height * 0.38;
  let best = Infinity, shiftX = 0, shiftY = 0;
  for (let node = 0; node < boxes.length;) {
    const hx = (boxes[node + 3] - boxes[node]) / 2;
    const hy = (boxes[node + 4] - boxes[node + 1]) / 2;
    const hz = (boxes[node + 5] - boxes[node + 2]) / 2;
    const bx = boxes[node] + hx, by = boxes[node + 1] + hy, bz = boxes[node + 2] + hz;
    const dx = Math.abs(x + (bx * right[0] + by * right[1]) * scale) - left - (Math.abs(right[0]) * hx + Math.abs(right[1]) * hy) * scale;
    const dy = Math.abs(y - (bx * up[0] + by * up[1] + bz * up[2]) * scale) - top - (Math.abs(up[0]) * hx + Math.abs(up[1]) * hy + Math.abs(up[2]) * hz) * scale;
    if (dx > best || dy > best) { node = boxes[node + 8]; continue; }
    const end = boxes[node + 7];
    for (let i = boxes[node + 6]; i < end; i++) {
      const a = indices[i] * 3, b = indices[i % 3 === 2 ? i - 2 : i + 1] * 3;
      const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
      const px = x + (ax * right[0] + ay * right[1]) * scale, py = y - (ax * up[0] + ay * up[1] + az * up[2]) * scale;
      if (Math.abs(px) <= left && Math.abs(py) <= top) return;
      const ex = positions[b] - positions[a], ey = positions[b + 1] - positions[a + 1], ez = positions[b + 2] - positions[a + 2];
      const u = (ex * right[0] + ey * right[1]) * scale, v = -(ex * up[0] + ey * up[1] + ez * up[2]) * scale;
      const t = Math.max(0, Math.min(1, -(px * u + py * v) / (u * u + v * v || 1)));
      const qx = px + t * u, qy = py + t * v;
      const sx = Math.max(-left, Math.min(left, qx)) - qx, sy = Math.max(-top, Math.min(top, qy)) - qy;
      const distance = Math.max(Math.abs(sx), Math.abs(sy));
      if (distance === 0) return;
      if (distance < best) { best = distance; shiftX = sx; shiftY = sy; }
    }
    node += 9;
  }
  // At high magnification the screen can lie inside a single triangle.
  if (pick(model, frame, { x: width / 2, y: height / 2 })) return;
  frame.x += shiftX;
  frame.y += shiftY;
}

export interface ModelControls {
  readonly frame: Camera;
  orient(view: View): void;
  edges(on: boolean): void;
  key(key: string): boolean;
  snapshot(): HTMLCanvasElement | null;
  release(): void;
}

/** Owns a single canvas. Pointer motion, camera and overlays stay off the React render path. */
export function controlModel(canvas: HTMLCanvasElement, model: Model, events: Events): ModelControls | null {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false });
  if (!gl) return null;
  let drawing = renderer(gl, model);
  if (!drawing) return null;
  const stop = new AbortController();
  const options = { signal: stop.signal };
  let outline = true;
  let size = { width: canvas.clientWidth, height: canvas.clientHeight };
  let standard: View | null = "iso";
  let pose = fit(model, size, "iso");
  let frame = camera(model, size, pose);
  let animation: ((now: number) => boolean) | null = null;
  let ticket = 0;
  const schedule = () => {
    if (!ticket && drawing) ticket = requestAnimationFrame(render);
  };
  function render(now: number) {
    ticket = 0;
    if (!drawing) return;
    if (animation && animation(now)) schedule();
    else animation = null;
    frame = camera(model, size, pose);
    if (standard === null) {
      keepInReach(model, frame);
      pose.x = frame.x;
      pose.y = frame.y;
    }
    drawing.draw(frame, outline);
    events.overlay(frame);
  }
  const orient = (view: View) => {
    const end = fit(model, size, view);
    standard = view;
    if (prefersReducedMotion()) {
      pose = end;
      animation = null;
    } else {
      const start = performance.now(), from = pose;
      const delta = end.yaw - from.yaw;
      const turn = Math.atan2(Math.sin(delta), Math.cos(delta));
      animation = (now) => {
        const t = Math.max(0, (now - start) / 260);
        if (t >= 1) { pose = end; return false; }
        const f = 1 - (1 - t) ** 3;
        pose = {
          yaw: from.yaw + turn * f, pitch: from.pitch + (end.pitch - from.pitch) * f,
          x: from.x + (end.x - from.x) * f, y: from.y + (end.y - from.y) * f,
          scale: from.scale + (end.scale - from.scale) * f,
        };
        return true;
      };
    }
    schedule();
  };
  const resize = () => {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(devicePixelRatio, 2, Math.sqrt(3_000_000 / (width * height)));
    const w = Math.round(width * ratio), h = Math.round(height * ratio);
    if (canvas.width === w && canvas.height === h && size.width === width && size.height === height) return;
    const next = { width, height };
    const factor = fit(model, next, "iso").scale / fit(model, size, "iso").scale;
    animation = null;
    size = next;
    pose = standard ? fit(model, size, standard) : { ...pose, scale: pose.scale * factor, x: pose.x * factor, y: pose.y * factor };
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    schedule();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  pose = { ...pose, yaw: pose.yaw - 0.12, scale: pose.scale * 0.93 };
  orient("iso");

  const zoom = (next: Pose) => {
    pose = next;
    standard = animation = null;
    schedule();
  };
  const fingers = new Map<number, Point>();
  let pinch: ReturnType<typeof startPinch> | null = null;
  let moved = false, lastMove = 0, vx = 0, vy = 0;
  let tap: (Point & { time: number }) | null = null;
  let origin = canvas.getBoundingClientRect();
  const local = (event: MouseEvent) => ({ x: event.clientX - origin.left, y: event.clientY - origin.top });
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || fingers.size === 2) return;
    canvas.setPointerCapture(event.pointerId);
    origin = canvas.getBoundingClientRect();
    const finger = local(event);
    if (fingers.size) pinch = startPinch(pose, size, model.radius, fingers.values().next().value!, finger);
    fingers.set(event.pointerId, finger);
    moved = !!pinch;
    lastMove = event.timeStamp;
    vx = vy = 0;
    if (animation) standard = animation = null;
  }, options);
  canvas.addEventListener("pointermove", (event) => {
    const from = fingers.get(event.pointerId);
    if (!from) return;
    const to = local(event), dx = to.x - from.x, dy = to.y - from.y;
    if (!moved && dx * dx + dy * dy < 16) return;
    moved = true;
    tap = null;
    if (pinch) {
      for (const other of fingers.values()) {
        if (other !== from) zoom(pinch(to, other));
      }
    } else {
      const speed = 1 / Math.max(90, model.radius * pose.scale * 0.8);
      pose = orbit(pose, dx * speed, dy * speed);
      standard = null;
      const dt = Math.max(8, event.timeStamp - lastMove);
      const blend = 1 - Math.exp(-dt / 36);
      vx += (dx * speed / dt - vx) * blend;
      vy += (dy * speed / dt - vy) * blend;
      schedule();
    }
    lastMove = event.timeStamp;
    fingers.set(event.pointerId, to);
  }, options);
  const lift = (event: PointerEvent) => {
    if (!fingers.delete(event.pointerId)) return;
    pinch = null;
    if (fingers.size) return;
    if (event.type !== "pointerup") { moved = true; return; }
    if (!moved || Math.hypot(vx, vy) < 0.0002 || event.timeStamp - lastMove > 80 || prefersReducedMotion()) return;
    const start = performance.now(), from = pose;
    const speed = Math.min(1, 0.008 / Math.hypot(vx, vy));
    animation = (now) => {
      const travel = speed * glide(Math.max(0, now - start));
      pose = orbit(from, vx * travel, vy * travel);
      return now - start < GLIDE_MS;
    };
    schedule();
  };
  canvas.addEventListener("pointerup", lift, options);
  canvas.addEventListener("pointercancel", lift, options);
  // Waiting for click keeps the synthetic click after a tap from landing in the newly opened editor.
  canvas.addEventListener("click", (event) => {
    if (moved || !drawing) return;
    const at = local(event);
    if (tap && event.timeStamp - tap.time < 300 && Math.hypot(at.x - tap.x, at.y - tap.y) < 20) {
      tap = null;
      orient("iso");
      events.tap(null, at, frame);
    } else {
      tap = { ...at, time: event.timeStamp };
      events.tap(pick(model, frame, at), at, frame);
    }
  }, options);
  // Chromium otherwise uses the next tap to stop a scroll, even with touch-action:none.
  canvas.addEventListener("touchmove", (event) => event.preventDefault(), { ...options, passive: false });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    origin = canvas.getBoundingClientRect();
    const at = local(event);
    if (event.shiftKey || (!event.ctrlKey && event.deltaX)) {
      zoom(zoomAt(pose, size, model.radius, at, { x: at.x - event.deltaX, y: at.y - event.deltaY }, 1));
    } else {
      const dy = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
      zoom(zoomAt(pose, size, model.radius, at, at, Math.exp(-dy * (event.ctrlKey ? 0.01 : 0.002))));
    }
  }, { ...options, passive: false });
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    drawing = null;
    animation = null;
  }, options);
  canvas.addEventListener("webglcontextrestored", () => {
    drawing = renderer(gl, model);
    if (drawing) schedule();
    else events.failed();
  }, options);
  return {
    orient,
    get frame() { return frame; },
    edges(on: boolean) { outline = on; schedule(); },
    key(key: string) {
      if (key === "0") orient("iso");
      else if (["+", "=", "-"].includes(key)) {
        const centre = { x: size.width / 2, y: size.height / 2 };
        zoom(zoomAt(pose, size, model.radius, centre, centre, key === "-" ? 0.8 : 1.25));
      } else {
        const dx = Number(key === "ArrowRight") - Number(key === "ArrowLeft");
        const dy = Number(key === "ArrowDown") - Number(key === "ArrowUp");
        if (!dx && !dy) return false;
        standard = animation = null;
        pose = orbit(pose, dx * Math.PI / 12, dy * Math.PI / 12);
        schedule();
      }
      return true;
    },
    snapshot() {
      if (!drawing || gl.isContextLost()) return null;
      // Redraw and copy in the same task. Retaining a GL drawing buffer on every frame is expensive.
      drawing.draw(frame, outline);
      return canvas;
    },
    release() {
      stop.abort();
      observer.disconnect();
      cancelAnimationFrame(ticket);
      drawing?.release();
    },
  };
}
