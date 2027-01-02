import test from 'node:test';
import assert from 'node:assert/strict';
import { importBundled } from './support/bundle-module.mjs';
import { prepareModel } from '../src/app/tools/viewers/model-geometry.ts';
import { camera, fit, glide, orbit, pick, project, startPinch, visible, zoomAt } from '../src/app/tools/viewers/model-camera.ts';

const { readStl } = await importBundled('web/src/app/tools/viewers/stl.ts');
const encode = (text) => new TextEncoder().encode(text);
const binary = (points) => {
  // A real STL can be a slice of a larger buffer, and the normal need not be right.
  const bytes = new Uint8Array(101 + 50 * points.length / 9).subarray(17);
  const data = new DataView(bytes.buffer, bytes.byteOffset);
  bytes.set(encode('solid workbench'));
  data.setUint32(80, points.length / 9, true);
  points.forEach((v, i) => data.setFloat32(96 + Math.floor(i / 9) * 50 + 4 * (i % 9), v, true));
  return bytes;
};
const screen = { width: 390, height: 844 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const samePoint = (a, b) => b.forEach((v, i) => close(a[i], v));
const front = [-20, -3, 1, 40, -3, 1, 40, -3, 21, -20, -3, 1, 40, -3, 21, -20, -3, 21];
const roof = [-20, -3, 21, 40, -3, 21, 40, 11, 21, -20, -3, 21, 40, 11, 21, -20, 11, 21];
const bracket = () => prepareModel(readStl(binary([...front, ...roof])));

test('ASCII exponent and binary solid header preserve file axes, offsets and winding', () => {
  const text = encode('solid t\nfacet normal 0 0 0\nouter loop\nvertex -2e1 -3 1\nvertex 40 -3 1\nvertex 40 -3 21\nendloop\nendfacet\nendsolid');
  for (const file of [binary(front.slice(0, 9)), text]) {
    const mesh = readStl(file);
    assert.deepEqual([...mesh.positions], front.slice(0, 9));
    assert.deepEqual(mesh.min, [-20, -3, 1]);
    assert.deepEqual(mesh.max, [40, -3, 21]);
  }
});

test('the solid name Vertex is not a fourth vertex, including with CRLF and tabs', () => {
  const text = 'solid Vertex\r\nfacet normal 0 0 1\r\nouter loop\r\n  vertex\t0 0 0\r\nvertex 9 0 0\r\nvertex 0 4 0\r\nendloop\r\nendfacet\r\nendsolid Vertex';
  assert.deepEqual([...readStl(encode(text)).positions], [0, 0, 0, 9, 0, 0, 0, 4, 0]);
  assert.throws(() => readStl(encode(text.replace('9 0 0', '9 0\r\n0'))), /damaged/);
});

test('a truncated triangle never looks like a smaller but valid part', () => {
  for (const bytes of [binary(front).slice(0, -5), binary([NaN, ...front.slice(1, 9)]),
  encode('solid t\nvertex 1 2 3\nvertex 2 3 4\nvertex 4 5 6\nvertex 5 6 7\nendsolid')]) {
    assert.throws(() => readStl(bytes), /damaged/);
  }
  assert.throws(() => readStl(binary(Array(9).fill(0))), /no shape/);
});

test('the outer rim and square fold show, not the diagonals of the two flats', () => {
  const { edges, positions, centre, normals, indices } = bracket();
  const vertex = (i) => centre.map((value, axis) => value + positions[3 * i + axis]).join();
  const lines = [];
  for (let i = 0; i < edges.length; i += 2) lines.push([vertex(edges[i]), vertex(edges[i + 1])].sort().join(' to '));
  assert.equal(lines.length, 7);
  assert.ok(lines.includes('-20,-3,21 to 40,-3,21'));
  assert.ok(!lines.includes('-20,-3,1 to 40,-3,21'));
  assert.ok(!lines.includes('-20,-3,21 to 40,11,21'));
  for (const i of indices) {
    const n = normals.slice(3 * i, 3 * i + 3);
    assert.ok((n[1] < 0 && n[2] === 0) || (n[1] === 0 && n[2] > 0), 'no smoothing across the fold');
  }
});

test('same-winding duplicates still open and have their outer edges', () => {
  const triangles = 60_000;
  const positions = new Float32Array(triangles * 9);
  const face = [0, 0, 0, 10, 0, 0, 0, 8, 0];
  for (let i = 0; i < positions.length; i += 9) positions.set(face, i);
  const before = process.cpuUsage();
  const model = prepareModel({ positions, triangles, min: [0, 0, 0], max: [10, 8, 0] });
  const elapsed = process.cpuUsage(before);
  assert.ok(elapsed.user + elapsed.system < 4_000_000, 'processing the same triangle should take less than four CPU seconds');
  assert.equal(model.edges.length, triangles * 6);
  samePoint(pick(model, camera(model, screen, fit(model, screen, 'top')), { x: 195, y: 422 }), [5, 4, 0]);
});

test('a shallow bend has one continuous normal across its join and no crease', () => {
  const smooth = prepareModel(readStl(binary([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0.1])));
  assert.equal(smooth.edges.length, 8);
  const normal = (i) => smooth.normals.slice(3 * smooth.indices[i], 3 * smooth.indices[i] + 3);
  assert.deepEqual(normal(0), normal(3));
  assert.ok(normal(0)[0] > 0 && normal(0)[1] < 0 && normal(0)[2] > 0);
});

test('front is X right and Z up, right shows +Y to the right, top shows +Y up', () => {
  const model = bracket();
  for (const [view, right, up] of [['front', 0, 2], ['right', 1, 2], ['top', 0, 1]]) {
    const frame = camera(model, screen, fit(model, screen, view));
    const origin = project(frame, [0, 0, 0]);
    const plus = (axis) => project(frame, [0, 1, 2].map((i) => Number(i === axis)));
    assert.ok(plus(right).x > origin.x && plus(up).y < origin.y);
    close(plus(up).x, origin.x);
    close(plus(right).y, origin.y);
  }
});

test('pick returns the closest surface, including a shared diagonal, never the hole beside it', () => {
  const back = front.map((v, i) => i % 3 === 1 ? 11 : v);
  const model = prepareModel(readStl(binary([...back, ...front])));
  const frame = camera(model, screen, fit(model, screen, 'front'));
  samePoint(pick(model, frame, { x: 195, y: 422 }), [10, -3, 11]);
  assert.equal(pick(model, frame, { x: 195, y: 20 }), null);
  assert.ok(!visible(model, frame, [12, 11, 7]));
  assert.ok(visible(model, frame, [12, -3, 7]));
});

test('GPU vertices straddle the true midpoint when the midpoint cannot fit in a float', () => {
  const x = 2 ** 24;
  const model = prepareModel(readStl(binary([x, 0, 0, x + 2, 0, 0, x, 0, 2])));
  const frame = camera(model, screen, fit(model, screen, 'front'));
  const [left, right] = model.indices;
  const drawnX = (i) => screen.width / 2 + frame.scale * model.positions[3 * i];
  close(drawnX(left), 19.5);
  close(drawnX(right), 370.5);
  const at = pick(model, frame, { x: drawnX(left) + frame.scale / 2, y: 422 });
  samePoint(at, [x + 0.5, 0, 1]);
  close(project(frame, at).x, 107.25);
});

test('oblique rays and projection agree even for distant, tiny, separate faces', () => {
  const points = [];
  for (let i = 0; i < 100; i++) points.push(20000 + i, 0, 0, 20000.5 + i, 0, 0, 20000 + i, 0, 0.25);
  const model = prepareModel(readStl(binary(points)));
  for (const yaw of [-1.3, 0, 0.3, 2.1]) {
    const frame = camera(model, screen, { ...fit(model, screen, 'front'), yaw, pitch: 0.42 });
    for (let i = 0; i < 100; i += 7) {
      const point = [20000.1 + i, 0, 0.05];
      samePoint(pick(model, frame, project(frame, point)), point);
      assert.equal(pick(model, frame, project(frame, [point[0] + 0.5, 0, 0.05])), null);
    }
  }
});

test('the near surface follows a rightward and downward drag; inertia slows then stops', () => {
  const model = bracket(), pose = fit(model, screen, 'front');
  const turn = orbit(pose, 0.25, 0.3);
  const moved = project(camera(model, screen, turn), [10, -3, 11]);
  assert.ok(moved.x > 195 && moved.y > 422);
  assert.ok(orbit(pose, 0, 20).pitch <= Math.PI / 2);
  close(glide(0), 0);
  assert.ok(glide(200) > glide(100) && glide(200) - glide(100) < glide(100));
  close(glide(2000), glide(3000));
});

test('zoom and pan together keep the same point between the fingers', () => {
  const model = bracket(), pose = fit(model, screen, 'iso');
  const world = [24, -3, 12], finger = project(camera(model, screen, pose), world);
  const to = { x: finger.x + 13, y: finger.y - 25 };
  const zoomed = zoomAt(pose, screen, model.radius, finger, to, 2);
  const after = project(camera(model, screen, zoomed), world);
  close(after.x, to.x);
  close(after.y, to.y);
  close(zoomed.scale, 2 * pose.scale);
});

test('two fingers moving together at either zoom limit pan without changing scale', () => {
  const model = bracket();
  const a = { x: 140, y: 400 }, b = { x: 240, y: 400 };
  for (const factor of [1000, 0.001]) {
    const pose = zoomAt(fit(model, screen, 'iso'), screen, model.radius, a, a, factor);
    const move = startPinch(pose, screen, model.radius, a, b);
    const dx = factor > 1 ? 20 : -20;
    const first = move(a, { x: b.x + dx, y: b.y });
    close(first.scale, pose.scale);
    const both = move({ x: a.x + dx, y: a.y }, { x: b.x + dx, y: b.y });
    close(both.scale, pose.scale);
    close(both.x, pose.x + dx);
    close(both.y, pose.y);
  }
});
