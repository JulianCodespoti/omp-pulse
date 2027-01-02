import type { Mesh } from "./stl";
import { basis, VIEWS } from "./model-camera.ts";

export type XYZ = readonly [number, number, number];

/** Positions and pick boxes are relative to centre; only picks and pins use file coordinates. */
export interface Model {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  edges: Uint32Array;
  boxes: Float32Array;
  centre: XYZ;
  size: XYZ;
  radius: number;
  iso: { width: number; height: number; x: number; y: number };
}

/** Join shallow folds into one surface but keep both sides of a crease distinct. */
const SMOOTH = Math.cos(Math.PI / 6);

function next(i: number): number {
  return i % 3 === 2 ? i - 2 : i + 1;
}

function indexSurfaces({ positions: p, triangles }: Mesh) {
  const corners = triangles * 3;
  const indices = new Uint32Array(corners);
  const faces = new Float32Array(corners);
  const lines = new Uint8Array(corners);
  let count = 0;

  // Each unmatched directed edge is a link in a hash bucket. An STL has no vertex IDs;
  // strings or a JS object per edge cost more memory than the rest of the viewer combined.
  const buckets = new Uint32Array(2 ** Math.ceil(Math.log2(corners)));
  const links = new Uint32Array(corners);
  // A non-manifold edge can have many identical, unmatched copies. Keep them out of
  // the bucket chain so a miss never walks the same directed edge thousands of times.
  let copies: Uint32Array | undefined;
  const bucketFor = (from: number, to: number) => {
    const h = Math.imul(from, 31) + to;
    return (h ^ (h >>> 16)) & (buckets.length - 1);
  };
  const bits = new Uint32Array(p.buffer, p.byteOffset, p.length);
  const hash = (i: number) => {
    // Identical hashes for ±0, but distinguish the negative half of symmetric parts.
    const x = p[i] === 0 ? 0 : bits[i], y = p[i + 1] === 0 ? 0 : bits[i + 1], z = p[i + 2] === 0 ? 0 : bits[i + 2];
    const h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    return Math.imul(h ^ h >>> 16, 0x45d9f3b);
  };
  const same = (a: number, b: number) => p[a] === p[b] && p[a + 1] === p[b + 1] && p[a + 2] === p[b + 2];
  const root = (i: number) => {
    while (indices[i] !== i) {
      indices[i] = indices[indices[i]];
      i = indices[i];
    }
    return i;
  };
  const weld = (a: number, b: number) => {
    const i = root(a), j = root(b);
    indices[Math.max(i, j)] = Math.min(i, j);
  };

  for (let t = 0; t < corners; t += 3) {
    const v = t * 3;
    const ux = p[v + 3] - p[v], uy = p[v + 4] - p[v + 1], uz = p[v + 5] - p[v + 2];
    const vx = p[v + 6] - p[v], vy = p[v + 7] - p[v + 1], vz = p[v + 8] - p[v + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    // Ignore unreliable stored normals. Equal weights keep a long, narrow facet from taking over a curve.
    const length = Math.sqrt(x * x + y * y + z * z) || 1;
    faces[t] = x / length;
    faces[t + 1] = y / length;
    faces[t + 2] = z / length;
    for (let i = t; i < t + 3; i++) indices[i] = i;
    for (let i = t; i < t + 3; i++) {
      const b = next(i);
      const from = hash(i * 3), to = hash(b * 3);
      const bucket = bucketFor(to, from);
      let link = buckets[bucket], previous = 0;
      while (link) {
        const j = link - 1;
        if (same(3 * b, 3 * j) && same(3 * i, 3 * next(j))) {
          const copy = copies?.[j];
          if (copy) links[copy - 1] = links[j];
          const replacement = copy || links[j];
          if (previous) links[previous - 1] = replacement;
          else buckets[bucket] = replacement;
          const s = j - j % 3;
          if (faces[t] * faces[s] + faces[t + 1] * faces[s + 1] + faces[t + 2] * faces[s + 2] > SMOOTH) {
            weld(i, next(j));
            weld(b, j);
            lines[j] = 0;
            count--;
          }
          break;
        }
        previous = link;
        link = links[j];
      }
      if (!link) {
        const forward = bucketFor(from, to);
        let head = buckets[forward];
        while (head && !(same(3 * i, 3 * (head - 1)) && same(3 * b, 3 * next(head - 1)))) head = links[head - 1];
        if (head) {
          copies ??= new Uint32Array(corners);
          copies[i] = copies[head - 1];
          copies[head - 1] = i + 1;
        } else {
          links[i] = buckets[forward];
          buckets[forward] = i + 1;
        }
        lines[i] = 1;
        count++;
      }
    }
  }

  // Roots always precede their children, so both arrays can be compacted in place.
  let vertices = 0;
  for (let i = 0; i < corners; i++) {
    if (indices[i] === i) {
      for (let k = 0; k < 3; k++) p[vertices * 3 + k] = p[i * 3 + k];
      indices[i] = vertices++;
    } else indices[i] = indices[indices[i]];
  }
  const normals = new Float32Array(vertices * 3);
  const edges = new Uint32Array(count * 2);
  for (let i = 0, e = 0; i < corners; i++) {
    const t = i - i % 3;
    for (let k = 0; k < 3; k++) normals[3 * indices[i] + k] += faces[t + k];
    if (lines[i]) {
      edges[e++] = indices[i];
      edges[e++] = indices[next(i)];
    }
  }
  return { positions: p.subarray(0, vertices * 3), indices, normals, edges };
}

/**
 * Split the triangle index in place. Boxes are in visit order, each with a jump over
 * its entire subtree, so even occlusion tests during an orbit need no traversal stack.
 * [low xyz, high xyz, first index, end index (0 for branches), jump]
 */
function pickTree(p: Float32Array, indices: Uint32Array): Float32Array {
  const boxes: number[] = [];
  const split = (start: number, end: number, depth: number) => {
    const node = boxes.length;
    let x = Infinity, y = Infinity, z = Infinity, X = -Infinity, Y = -Infinity, Z = -Infinity;
    for (let i = start; i < end; i++) {
      const v = indices[i] * 3;
      x = Math.min(x, p[v]); X = Math.max(X, p[v]);
      y = Math.min(y, p[v + 1]); Y = Math.max(Y, p[v + 1]);
      z = Math.min(z, p[v + 2]); Z = Math.max(Z, p[v + 2]);
    }
    boxes.push(x, y, z, X, Y, Z, start, end, node + 9);
    if (end - start <= 32 * 3 || depth === 24) return;
    const longest = Math.max(X - x, Y - y, Z - z);
    const axis = longest === X - x ? 0 : longest === Y - y ? 1 : 2;
    const pivot = (boxes[node + axis] + boxes[node + axis + 3]) * 1.5;
    let middle = start;
    for (let i = start; i < end; i += 3) {
      if (p[indices[i] * 3 + axis] + p[indices[i + 1] * 3 + axis] + p[indices[i + 2] * 3 + axis] >= pivot) continue;
      if (i !== middle) for (let k = 0; k < 3; k++) {
        const saved = indices[i + k];
        indices[i + k] = indices[middle + k];
        indices[middle + k] = saved;
      }
      middle += 3;
    }
    if (middle === start || middle === end) return;
    boxes[node + 7] = 0;
    split(start, middle, depth + 1);
    split(middle, end, depth + 1);
    boxes[node + 8] = boxes.length;
  };
  split(0, indices.length, 0);
  return new Float32Array(boxes);
}

/** Consumes the parser's corner buffer; only the resulting model travels back to the UI. */
export function prepareModel(mesh: Mesh): Model {
  const { min, max } = mesh;
  const size: XYZ = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const centre: XYZ = [min[0] + size[0] / 2, min[1] + size[1] / 2, min[2] + size[2] / 2];
  const radius = Math.hypot(...size) / 2 || 1;
  const surface = indexSurfaces(mesh);
  const { positions, indices } = surface;
  // A box around a round part overestimates its width by nearly 40% in the opening view.
  const { right, up } = basis(VIEWS.iso);
  let left = Infinity, bottom = Infinity, top = -Infinity, end = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    // Subtract in double precision before the GL upload. A distant midpoint can
    // fall between two adjacent floats and round all the way to one end of the part.
    positions[i] -= centre[0];
    positions[i + 1] -= centre[1];
    positions[i + 2] -= centre[2];
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const u = x * right[0] + y * right[1], v = x * up[0] + y * up[1] + z * up[2];
    left = Math.min(left, u); end = Math.max(end, u);
    bottom = Math.min(bottom, v); top = Math.max(top, v);
  }
  const boxes = pickTree(positions, indices);
  const iso = { width: end - left, height: top - bottom, x: (end + left) / 2, y: (top + bottom) / 2 };
  return { ...surface, boxes, centre, size, radius, iso };
}
