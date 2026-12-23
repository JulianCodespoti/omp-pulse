import { useEffect, useRef, useState } from "react";

import { Notice } from "@/app/ui/Notice";
import type { Mesh } from "./stl";

const VERTEX = `#version 300 es
in vec3 position;
uniform mat3 turn;
uniform vec3 centre;
uniform vec2 pan;
uniform vec2 scale;
out vec3 seen;
void main() {
  seen = turn * (position - centre);
  gl_Position = vec4(seen.xy * scale + pan, -seen.z * min(scale.x, scale.y) * 0.1, 1.0);
}`;
// The normal comes from the triangle itself: the ones an STL stores are often zero.
const FRAGMENT = `#version 300 es
precision highp float;
in vec3 seen;
out vec4 colour;
void main() {
  vec3 normal = normalize(cross(dFdx(seen), dFdy(seen)));
  float key = max(dot(normal, normalize(vec3(0.35, 0.55, 0.9))), 0.0);
  float fill = max(dot(normal, normalize(vec3(-0.7, -0.2, 0.45))), 0.0);
  colour = vec4(vec3(0.48, 0.60, 0.78) * (0.24 + 0.78 * key + 0.22 * fill), 1.0);
}`;

interface Pose {
  yaw: number;
  pitch: number;
  zoom: number;
  panX: number;
  panY: number;
}
/** From the front, a little to the right and above, as slicers open a model. */
const START: Pose = { yaw: -0.6, pitch: -1.1, zoom: 1, panX: 0, panY: 0 };

function build(gl: WebGL2RenderingContext, mesh: Mesh): ((pose: Pose) => void) | null {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);
  gl.enable(gl.DEPTH_TEST);
  const size = [0, 1, 2].map((axis) => mesh.max[axis]! - mesh.min[axis]!);
  const radius = Math.hypot(...size) / 2 || 1;
  gl.uniform3fv(gl.getUniformLocation(program, "centre"), mesh.min.map((low, axis) => low + size[axis]! / 2));
  const turn = gl.getUniformLocation(program, "turn");
  const scale = gl.getUniformLocation(program, "scale");
  const pan = gl.getUniformLocation(program, "pan");
  return ({ yaw, pitch, zoom, panX, panY }) => {
    const { width, height } = gl.canvas;
    const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    // Spin about the model's own upright (z), then tilt towards the reader. Column order.
    gl.uniformMatrix3fv(turn, false, [cy, sy * cp, sy * sp, -sy, cy * cp, cy * sp, 0, -sp, cp]);
    const fit = (0.92 * zoom) / radius;
    gl.uniform2f(scale, (fit * Math.min(width, height)) / width, (fit * Math.min(width, height)) / height);
    gl.uniform2f(pan, panX, panY);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.triangles * 3);
  };
}

/** An STL model: drag turns it, two fingers zoom and move it, a double tap puts it back. */
export function ModelView({ mesh, name }: { mesh: Mesh; name: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  // A phone takes a graphics context away under memory pressure; drawing starts over on a new one.
  const [context, setContext] = useState(0);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl2", { antialias: true, alpha: true });
    const draw = gl && build(gl, mesh);
    if (!gl || !draw) { setFailed(true); return; }
    const pose = { ...START };
    let frame = 0;
    const redraw = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(pose); });
    };
    const resize = new ResizeObserver(() => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
      redraw();
    });
    resize.observe(canvas);

    const fingers = new Map<number, { x: number; y: number }>();
    let lastTap = 0;
    let moved = false;
    const zoom = (by: number) => { pose.zoom = Math.min(20, Math.max(0.4, pose.zoom * by)); };
    const down = (event: PointerEvent) => {
      canvas.setPointerCapture(event.pointerId);
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      moved = false;
    };
    const move = (event: PointerEvent) => {
      const last = fingers.get(event.pointerId);
      if (!last) return;
      const [dx, dy] = [event.clientX - last.x, event.clientY - last.y];
      if (Math.hypot(dx, dy) > 0) moved ||= Math.hypot(dx, dy) > 2;
      const other = [...fingers].find(([id]) => id !== event.pointerId)?.[1];
      if (!other) {
        pose.yaw += dx * 0.01;
        pose.pitch = Math.min(0, Math.max(-Math.PI, pose.pitch + dy * 0.01));
      } else {
        const before = Math.hypot(last.x - other.x, last.y - other.y);
        const after = Math.hypot(event.clientX - other.x, event.clientY - other.y);
        if (before > 0) zoom(after / before);
        // Each finger moves the middle point by half of its own move.
        pose.panX += dx / canvas.clientWidth;
        pose.panY -= dy / canvas.clientHeight;
      }
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      redraw();
    };
    const up = (event: PointerEvent) => {
      fingers.delete(event.pointerId);
      if (moved || event.type === "pointercancel") return;
      if (event.timeStamp - lastTap < 300) Object.assign(pose, START);
      lastTap = event.timeStamp;
      redraw();
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      zoom(Math.exp(-event.deltaY * 0.0015));
      redraw();
    };
    const lost = (event: Event) => event.preventDefault();
    const restored = () => setContext((n) => n + 1);
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", restored);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
    };
  }, [mesh, context]);
  if (failed) return <Notice tone="warning">This device can’t draw 3D models. Open the file in another app.</Notice>;
  const size = mesh.max.map((high, axis) => (high - mesh.min[axis]!).toLocaleString("en-GB", { maximumFractionDigits: 1 }));
  return (
    <figure className="space-y-2" data-testid="file-model">
      <canvas ref={canvasRef} role="img" aria-label={`3D model ${name}`} data-swipe-ignore
        className="block h-[min(58dvh,28rem)] w-full touch-none rounded-lg border border-hairline bg-surface-2" />
      <figcaption className="text-meta text-muted-foreground tabular-nums">
        {/* STL stores bare numbers; every slicer reads them as millimetres. */}
        {size.join(" × ")} mm · {mesh.triangles.toLocaleString("en-GB")} triangles. Drag to turn, pinch to zoom.
      </figcaption>
    </figure>
  );
}
