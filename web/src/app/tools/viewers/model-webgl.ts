import type { Model } from "./model-geometry";
import type { Camera } from "./model-camera";

const VERTEX = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
uniform mat3 turn;
uniform vec3 scale;
uniform vec2 pan;
out vec3 face;
void main() {
  vec3 seen = turn * position;
  gl_Position = vec4(seen * scale + vec3(pan, 0.), 1.);
  face = turn * normalize(normal);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec3 face;
uniform bool edge;
out vec4 colour;
void main() {
  if (edge) { colour = vec4(0.13, 0.15, 0.18, 1.); return; }
  vec3 n = normalize(gl_FrontFacing ? face : -face);
  // Wide light above the left shoulder, a cooler strip at the right, a little bounce underneath.
  float key = max(0., dot(n, normalize(vec3(-0.54, 0.83, 0.58))));
  float softbox = pow(max(0., dot(n, normalize(vec3(-0.4, 0.59, 1.)))), 14.);
  float rim = pow(max(0., dot(n, normalize(vec3(0.96, 0.4, 0.25)))), 5.);
  float light = 0.38 + 0.13 * n.y + 0.11 * n.z + 0.43 * key + 0.12 * softbox;
  light += (0.5 - gl_FragCoord.z) * 0.18;
  colour = vec4(vec3(0.91, 0.94, 0.98) * light + vec3(0.27, 0.3, 0.36) * rim, 1.);
}`;

/** Once per context lifetime. Resizing and orbiting only touch uniforms. */
export function renderer(gl: WebGL2RenderingContext, model: Model) {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) { gl.deleteProgram(program); return null; }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { gl.deleteProgram(program); return null; }
  gl.useProgram(program);
  const buffers: WebGLBuffer[] = [];
  const upload = (target: number, data: Float32Array | Uint32Array) => {
    const buffer = gl.createBuffer();
    buffers.push(buffer);
    gl.bindBuffer(target, buffer);
    gl.bufferData(target, data, gl.STATIC_DRAW);
    return buffer;
  };
  for (const [slot, data] of [model.positions, model.normals].entries()) {
    upload(gl.ARRAY_BUFFER, data);
    gl.enableVertexAttribArray(slot);
    gl.vertexAttribPointer(slot, 3, gl.FLOAT, false, 0, 0);
  }
  const triangles = upload(gl.ELEMENT_ARRAY_BUFFER, model.indices);
  const edges = upload(gl.ELEMENT_ARRAY_BUFFER, model.edges);
  const release = () => {
    for (const buffer of buffers) gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  };
  if (gl.getError() !== gl.NO_ERROR) { release(); return null; }
  const turn = gl.getUniformLocation(program, "turn");
  const scale = gl.getUniformLocation(program, "scale");
  const pan = gl.getUniformLocation(program, "pan");
  const edge = gl.getUniformLocation(program, "edge");
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.clearColor(0, 0, 0, 1);
  const rotation = new Float32Array(9);
  return {
    release,
    draw(frame: Camera, outline: boolean) {
      const { right, up, eye, width, height } = frame;
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      for (let i = 0; i < 3; i++) {
        rotation[3 * i] = right[i];
        rotation[3 * i + 1] = up[i];
        rotation[3 * i + 2] = eye[i];
      }
      gl.uniformMatrix3fv(turn, false, rotation);
      // Depth must be independent of zoom, or the nearest faces of a tall part disappear.
      gl.uniform3f(scale, 2 * frame.scale / width, 2 * frame.scale / height, -0.99 / model.radius);
      gl.uniform2f(pan, 2 * frame.x / width, -2 * frame.y / height);
      gl.uniform1i(edge, 0);
      if (outline) {
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1, 1);
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, triangles);
      gl.drawElements(gl.TRIANGLES, model.indices.length, gl.UNSIGNED_INT, 0);
      if (outline) {
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.uniform1i(edge, 1);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, edges);
        gl.drawElements(gl.LINES, model.edges.length, gl.UNSIGNED_INT, 0);
      }
    },
  };
}
