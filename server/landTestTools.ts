/** Shared by landGeometry.test.ts and land.test.ts: reads a drawing back, and makes vector tiles. */
import Pbf from "pbf";
import type { Frame } from "./landGeometry";

/** The rings of a path as POST /land writes it: "Mx ylx y x yz", relative after the first point. */
export function readPath(d: string): [number, number][][] {
  return (d.match(/M[^z]*z/g) ?? []).map((ring) => {
    const n = (ring.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    const tenth = (v: number) => Math.round(v * 10) / 10;
    const points: [number, number][] = [[n[0], n[1]]];
    for (let i = 2; i < n.length; i += 2) {
      const [x, y] = points[points.length - 1];
      points.push([tenth(x + n[i]), tenth(y + n[i + 1])]);
    }
    return points;
  });
}

/** Square units of land: holes run the other way round and count against it. */
export function landArea(d: string): number {
  let sum = 0;
  for (const ring of readPath(d)) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return sum / 2;
}

/** Edges longer than `min` units that lie along a border between two tiles inside the drawing. */
export function edgesOnTileBorders(d: string, frame: Frame, z: number, min: number): string[] {
  const borders = (from: number, to: number, size: number) => {
    const out: number[] = [];
    for (let k = Math.ceil(from * 2 ** z); k <= to * 2 ** z; k++) {
      const at = ((k / 2 ** z - from) / (to - from)) * size;
      if (at > 0.1 && at < size - 0.1) out.push(at);
    }
    return out;
  };
  const lines = [borders(frame.x0, frame.x1, frame.width), borders(frame.y0, frame.y1, frame.height)];
  const found: string[] = [];
  for (const ring of readPath(d)) {
    ring.forEach((b, i) => {
      const a = ring[(i + ring.length - 1) % ring.length];
      for (const axis of [0, 1]) {
        if (Math.abs(a[1 - axis] - b[1 - axis]) <= min) continue;
        if (lines[axis].some((at) => Math.abs(a[axis] - at) < 0.11 && Math.abs(b[axis] - at) < 0.11)) found.push(`${a} - ${b}`);
      }
    });
  }
  return found;
}

/** A vector tile with one polygon layer (mapbox vector tile spec 2.1), rings as tile steps. */
export function waterTile(features: { properties: Record<string, string>; rings: [number, number][][] }[], extent = 4096, layer = "water"): Uint8Array {
  const keys: string[] = [];
  const values: string[] = [];
  const index = (list: string[], v: string) => (list.includes(v) ? list.indexOf(v) : list.push(v) - 1);
  const pbf = new Pbf();
  pbf.writeMessage(3, (_: unknown, out: Pbf) => {
    out.writeVarintField(15, 2);
    out.writeStringField(1, layer);
    for (const { properties, rings } of features) {
      const tags = Object.entries(properties).flatMap(([k, v]) => [index(keys, k), index(values, v)]);
      const geometry: number[] = [];
      let [x, y] = [0, 0];
      const zigzag = (v: number) => (v << 1) ^ (v >> 31);
      const to = ([px, py]: [number, number]) => {
        geometry.push(zigzag(px - x), zigzag(py - y));
        [x, y] = [px, py];
      };
      for (const ring of rings) {
        geometry.push(9); // move to, once
        to(ring[0]);
        geometry.push(((ring.length - 1) << 3) | 2); // line to
        ring.slice(1).forEach(to);
        geometry.push(15); // close
      }
      out.writeMessage(2, (_f: unknown, f: Pbf) => {
        f.writePackedVarint(2, tags);
        f.writeVarintField(3, 3);
        f.writePackedVarint(4, geometry);
      }, null);
    }
    for (const k of keys) out.writeStringField(3, k);
    for (const v of values) out.writeMessage(4, (_v: unknown, m: Pbf) => m.writeStringField(1, v), null);
    out.writeVarintField(5, extent);
  }, null);
  return pbf.finish();
}
