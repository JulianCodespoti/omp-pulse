/** Both photo stages use pixels from the centre of the screen. */
export type Point = { x: number; y: number };
export type View = { s: number; tx: number; ty: number };
export const DOUBLE_TAP_SCALE = 3;
export const DOUBLE_TAP_MS = 300;
export const TAP_SLOP_PX = 8;
export const DISMISS_FADE_PX = 400;

/** Cover the viewport where possible, centre on any axis where the picture is smaller. */
export function clampView(view: View, excessWidth: number, excessHeight: number): void {
  const maxX = Math.max(0, excessWidth / 2);
  const maxY = Math.max(0, excessHeight / 2);
  view.tx = Math.min(maxX, Math.max(-maxX, view.tx));
  view.ty = Math.min(maxY, Math.max(-maxY, view.ty));
}

/** Keep the point under the fingers fixed: its image coordinate (f - t) / s must not change. */
export function zoomView(view: View, focus: Point, next: number): void {
  const s = Math.min(8, Math.max(1, next));
  view.tx = focus.x - ((focus.x - view.tx) * s) / view.s;
  view.ty = focus.y - ((focus.y - view.ty) * s) / view.s;
  view.s = s;
}

/** A long pull still counts after a pause. A flick must be moving at release. */
export function dismissPicture(distance: number, speed: number, sinceMoveMs: number): boolean {
  return distance >= 96 || (distance > TAP_SLOP_PX && sinceMoveMs <= 80 && speed >= 0.5);
}
