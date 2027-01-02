import type { Point, Size } from "@/domain/result-comment";
import type { Model, XYZ } from "./model-geometry";

export const VIEWS = {
  iso: { yaw: 0.55, pitch: 0.56 },
  front: { yaw: 0, pitch: 0 },
  right: { yaw: Math.PI / 2, pitch: 0 },
  top: { yaw: 0, pitch: Math.PI / 2 },
};
export type View = keyof typeof VIEWS;
interface Direction { yaw: number; pitch: number }
/** Pan in CSS pixels from the centre, scale in CSS pixels per millimetre. */
export interface Pose extends Point, Direction { scale: number }
export interface Camera extends Pose, Size { centre: XYZ; right: XYZ; up: XYZ; eye: XYZ }

/** Z is up. At the front the camera looks along +Y; at the right it looks along -X. */
export function basis({ yaw, pitch }: Direction) {
  const c = Math.cos(yaw), s = Math.sin(yaw), h = Math.cos(pitch), v = Math.sin(pitch);
  return { right: [c, s, 0], up: [-s * v, c * v, h], eye: [s * h, -c * h, v] } as const;
}

export function fit(model: Model, viewport: Size, view: View): Pose {
  const { size, iso, radius } = model;
  const width = view === "iso" ? iso.width : view === "right" ? size[1] : size[0];
  const height = view === "iso" ? iso.height : view === "top" ? size[1] : size[2];
  const available = Math.max(viewport.height - 128, viewport.height * 0.55);
  const scale = Math.min(viewport.width * 0.9 / width, available / height, Math.min(viewport.width, viewport.height) * 12 / radius);
  return { ...VIEWS[view], scale, x: view === "iso" ? -iso.x * scale : 0, y: view === "iso" ? iso.y * scale : 0 };
}

export function orbit(pose: Pose, right: number, down: number): Pose {
  return { ...pose, yaw: pose.yaw - right, pitch: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pose.pitch + down)) };
}

/** Integral of the release velocity multiplier, independent of frame rate. */
export const GLIDE_MS = 900;
export function glide(ms: number): number {
  return 165 * (1 - Math.exp(-Math.min(ms, GLIDE_MS) / 165));
}

/** Hold the same material point under a moving pinch centre. */
export function zoomAt(pose: Pose, screen: Size, radius: number, from: Point, to: Point, ratio: number): Pose {
  const unit = Math.min(screen.width, screen.height) / radius;
  const scale = Math.min(unit * 12, Math.max(unit * 0.1, pose.scale * ratio));
  const factor = scale / pose.scale;
  return {
    ...pose, scale,
    x: to.x - screen.width / 2 - (from.x - screen.width / 2 - pose.x) * factor,
    y: to.y - screen.height / 2 - (from.y - screen.height / 2 - pose.y) * factor,
  };
}

/** Both fingers move in separate events. Clamp against the starting span, not the
 * last intermediate stretch, so panning at a zoom limit does not shrink the part. */
export function startPinch(pose: Pose, screen: Size, radius: number, a: Point, b: Point) {
  const from = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const span = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  return (first: Point, second: Point) => {
    const to = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
    const ratio = Math.hypot(first.x - second.x, first.y - second.y) / span;
    return zoomAt(pose, screen, radius, from, to, ratio);
  };
}

/** Orthographic, so the same length has the same scale at either end of a part. */
export function camera(model: Model, viewport: Size, pose: Pose): Camera {
  return { ...pose, ...viewport, centre: model.centre, ...basis(pose) };
}

export function project(frame: Camera, point: XYZ): Point {
  const { centre, right, up, scale } = frame;
  const x = point[0] - centre[0], y = point[1] - centre[1], z = point[2] - centre[2];
  return {
    x: frame.width / 2 + frame.x + (x * right[0] + y * right[1]) * scale,
    y: frame.height / 2 + frame.y - (x * up[0] + y * up[1] + z * up[2]) * scale,
  };
}

/** A double-sided, parallel ray through the exact tap, not the nearest vertex or device pixel. */
export function pick({ positions, indices, boxes, radius }: Model, frame: Camera, point: Point): XYZ | null {
  const { centre, right, up, eye, scale } = frame;
  const u = (point.x - frame.x - frame.width / 2) / scale;
  const v = (frame.height / 2 + frame.y - point.y) / scale;
  const x = u * right[0] + v * up[0], y = u * right[1] + v * up[1], z = v * up[2];
  const [dx, dy, dz] = eye;
  const epsilon = radius * 1e-10;
  let best = -Infinity;
  for (let node = 0; node < boxes.length;) {
    // Project a box around the ray. No reciprocal directions, including in exact axial views.
    const hx = (boxes[node + 3] - boxes[node]) / 2;
    const hy = (boxes[node + 4] - boxes[node + 1]) / 2;
    const hz = (boxes[node + 5] - boxes[node + 2]) / 2;
    const bx = boxes[node] + hx - x, by = boxes[node + 1] + hy - y, bz = boxes[node + 2] + hz - z;
    if (Math.abs(bx * right[0] + by * right[1]) > Math.abs(right[0]) * hx + Math.abs(right[1]) * hy + epsilon
      || Math.abs(bx * up[0] + by * up[1] + bz * up[2]) > Math.abs(up[0]) * hx + Math.abs(up[1]) * hy + Math.abs(up[2]) * hz + epsilon
      || bx * dx + by * dy + bz * dz + Math.abs(dx) * hx + Math.abs(dy) * hy + Math.abs(dz) * hz < best) {
      node = boxes[node + 8];
      continue;
    }
    const end = boxes[node + 7];
    for (let i = boxes[node + 6]; i < end; i += 3) {
      const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
      const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
      const ux = positions[b] - ax, uy = positions[b + 1] - ay, uz = positions[b + 2] - az;
      const vx = positions[c] - ax, vy = positions[c + 1] - ay, vz = positions[c + 2] - az;
      const px = dy * vz - dz * vy, py = dz * vx - dx * vz, pz = dx * vy - dy * vx;
      const det = ux * px + uy * py + uz * pz;
      if (!det) continue;
      const tx = x - ax, ty = y - ay, tz = z - az;
      const s = (tx * px + ty * py + tz * pz) / det;
      if (s < -1e-9 || s > 1 + 1e-9) continue;
      const qx = ty * uz - tz * uy, qy = tz * ux - tx * uz, qz = tx * uy - ty * ux;
      const t = (dx * qx + dy * qy + dz * qz) / det;
      if (t < -1e-9 || s + t > 1 + 1e-9) continue;
      best = Math.max(best, (vx * qx + vy * qy + vz * qz) / det);
    }
    node += 9;
  }
  return best === -Infinity ? null : [centre[0] + (x + best * dx), centre[1] + (y + best * dy), centre[2] + (z + best * dz)];
}

export function visible(model: Model, frame: Camera, at: XYZ): boolean {
  const hit = pick(model, frame, project(frame, at));
  return !!hit && Math.hypot(hit[0] - at[0], hit[1] - at[1], hit[2] - at[2]) < model.radius * 1e-6;
}
