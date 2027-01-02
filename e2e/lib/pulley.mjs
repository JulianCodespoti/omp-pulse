// A double belt pulley as a binary STL: a real machined shape, and not a render
// fixture. Any number of sectors and steps gives the same dimensions.

const PROFILE = [[8, 0], [39, 0], [40, 1], [40, 5], [33, 9], [40, 13], [40, 17], [33, 21], [40, 25], [40, 29], [39, 30], [34, 30], [33, 29], [33, 23], [32, 22], [17, 22], [16, 23], [16, 29], [15, 30], [8, 30]];

/**
 * Revolves the inner bore, hub, recessed web, rim, bevels and two belt grooves.
 * A flat is cut in the bore, so a turn to the left is distinguishable from the right.
 */
export function pulley(sectors, steps) {
  const triangles = sectors * steps * PROFILE.length * 2;
  const out = Buffer.alloc(84 + 50 * triangles);
  out.write("solid pulley"); // Binary despite the header.
  out.writeUInt32LE(triangles, 80);
  let offset = 96;
  function face(a, b, c) {
    for (const p of [a, b, c]) for (const n of p) { out.writeFloatLE(n, offset); offset += 4; }
    offset += 14;
  }
  const column = (i) => {
    const angle = 2 * Math.PI * i / sectors, cos = Math.cos(angle), sin = Math.sin(angle);
    const flat = cos > 0 ? Math.min(8, 5 / cos) : 8;
    const points = [];
    for (let j = 0; j < PROFILE.length; j++) {
      const [a, z] = PROFILE[j], [b, w] = PROFILE[(j + 1) % PROFILE.length];
      for (let k = 0; k < steps; k++) {
        const r = ((a === 8 ? flat : a) * (steps - k) + (b === 8 ? flat : b) * k) / steps;
        points.push([r * cos, r * sin, z + (w - z) * k / steps]);
      }
    }
    return points;
  };
  const seam = column(0);
  let previous = seam;
  for (let i = 1; i <= sectors; i++) {
    const next = i === sectors ? seam : column(i);
    for (let j = 0; j < next.length; j++) {
      const k = (j + 1) % next.length;
      face(previous[j], next[j], next[k]);
      face(previous[j], next[k], previous[k]);
    }
    previous = next;
  }
  return out;
}
