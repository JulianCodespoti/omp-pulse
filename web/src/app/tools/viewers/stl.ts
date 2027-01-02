import { UnreadableFile } from "./office-zip";

export interface Mesh {
  /** Three corners of three coordinates per triangle. */
  positions: Float32Array;
  triangles: number;
  min: [number, number, number];
  max: [number, number, number];
}

/** 72 MB of corners: past this the graphics upload fails on phones before it helps anyone. */
const MAX_TRIANGLES = 2_000_000;

/** Both STL forms. A binary one states its triangle count, which also tells the two apart. */
export function readStl(bytes: Uint8Array): Mesh {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength >= 84 ? view.getUint32(80, true) : 0;
  // "solid" opens the text form, but many binary writers put it in their header too: the length decides.
  const binary = count > 0 && 84 + count * 50 <= bytes.byteLength;
  if (!binary && count && bytes.subarray(80, 84).includes(0)) throw new UnreadableFile("This STL file is damaged.");
  const positions = binary ? binaryCorners(view, count) : textCorners(bytes);
  const triangles = positions.length / 9;
  if (!triangles) throw new UnreadableFile("This STL file has no shape in it.");
  const min: Mesh["min"] = [Infinity, Infinity, Infinity];
  const max: Mesh["max"] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const axis = i % 3;
    const value = positions[i]!;
    if (!Number.isFinite(value)) throw new UnreadableFile("This STL file is damaged.");
    if (value < min[axis]!) min[axis] = value;
    if (value > max[axis]!) max[axis] = value;
  }
  if (min[0] === max[0] && min[1] === max[1] && min[2] === max[2]) throw new UnreadableFile("This STL file has no shape in it.");
  return { positions, triangles, min, max };
}

function binaryCorners(view: DataView, count: number): Float32Array {
  if (count > MAX_TRIANGLES) throw new UnreadableFile("This model has too many triangles to show here.");
  const positions = new Float32Array(count * 9);
  for (let i = 0; i < count; i++) {
    // Skip the 12-byte normal: often zero, or stale after a transform.
    const at = 84 + i * 50 + 12;
    for (let n = 0; n < 9; n++) positions[i * 9 + n] = view.getFloat32(at + n * 4, true);
  }
  return positions;
}

function textCorners(bytes: Uint8Array): Float32Array {
  const corner = /^[ \t]*vertex[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)[ \t]*$/gim;
  const values: number[] = [];
  const text = new TextDecoder().decode(bytes);
  for (let match = corner.exec(text); match; match = corner.exec(text)) {
    values.push(Number(match[1]), Number(match[2]), Number(match[3]));
    if (values.length > MAX_TRIANGLES * 9) throw new UnreadableFile("This model has too many triangles to show here.");
  }
  if (values.length % 9 !== 0) throw new UnreadableFile("This STL file is damaged.");
  return new Float32Array(values);
}
