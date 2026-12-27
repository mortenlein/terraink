/**
 * The geometry behind POST /land, pure (no network, no clock, no config): a box and the water
 * polygons of the tiles that cover it in, one SVG path of the land out. Tested in
 * landGeometry.test.ts; the endpoint is server/land.ts.
 *
 * Land is the box minus the water. The work is done on the tiles' own integer grid, so two tiles
 * that share an edge share it exactly, and only the last step is in the drawing's units.
 */
import { VectorTile } from "@mapbox/vector-tile";
import { area, Clipper64, ClipType, FillRule, rectClip, type Path64, type Paths64 } from "clipper2-ts";
import Pbf from "pbf";

export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface Tile {
  z: number;
  x: number;
  y: number;
}

/** The box laid on a drawing `width` wide: the one place where a coordinate becomes a position. */
export interface Frame {
  width: number;
  height: number;
  /** The box in Web Mercator, both axes 0-1 over the world, y down. */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** A tile's own steps along one side (the vector tile default; another extent is rescaled). */
const EXTENT = 4096;
/** Parts each of those steps is divided in here, so a tile can reach a hair past its border. */
const FINER = 16;
/** One side of a tile on the grid the work is done on. */
export const GRID = EXTENT * FINER;
/** An island smaller than this (square units of the drawing) is left out: under a pixel at 1:1. */
export const MIN_ISLAND = 0.55;
/** Water inside the land (a lake, a lagoon) smaller than this is filled. */
export const MIN_LAKE = 2;
/** Lines are simplified to within this distance (units of the drawing). */
export const TOLERANCE = 0.28;
/**
 * How wide a tile may be drawn, in units. planetiler drops polygons under one 256th of a tile
 * square, so at FINE the smallest island drawn is still in the data; COARSE (one 256th = one unit)
 * is accepted when FINE would take more tiles than allowed. Lovund at 1600 (2026-12-27): 60 tiles
 * at 188 units and 209 tiles at 94 give the same land to 0.01 per cent, so no finer than needed.
 */
export const FINE = 256 * Math.sqrt(MIN_ISLAND);
export const COARSE = 256;
/**
 * How far each tile's water reaches past the tile's border, on the grid. Water that only touches
 * across a border is not always joined by the union (a closed line stays along the border), water
 * that overlaps is. One sixteenth of a tile step is seen by nobody.
 */
const OVERLAP = 1;
/**
 * The same coast crosses a tile border up to this far apart in the two tiles (two of their steps):
 * each tile rounds its own vertices.
 */
const SEAM_JOG = 2 * FINER;

const mercatorX = (lng: number) => (lng + 180) / 360;
const mercatorY = (lat: number) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;

export function frameOf(box: Box, width: number): Frame {
  const x0 = mercatorX(box.west);
  const x1 = mercatorX(box.east);
  const y0 = mercatorY(box.north);
  const y1 = mercatorY(box.south);
  // A whole number of units, so the box is stretched by under half a unit to fill it exactly.
  return { width, height: Math.round(((y1 - y0) * width) / (x1 - x0)), x0, x1, y0, y1 };
}

/** Where a coordinate stands, in per cent of the drawing: the box's north-west corner is 0/0. */
export function placeInFrame(frame: Frame, lat: number, lng: number): { x: number; y: number } {
  const percent = (v: number) => Math.round(v * 10_000) / 100;
  return {
    x: percent((mercatorX(lng) - frame.x0) / (frame.x1 - frame.x0)),
    y: percent((mercatorY(lat) - frame.y0) / (frame.y1 - frame.y0)),
  };
}

interface TileRange {
  z: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  count: number;
}

function tileRange(frame: Frame, z: number): TileRange {
  const n = 2 ** z;
  // A box edge exactly on a tile border does not need the tile beyond it.
  const left = Math.max(0, Math.floor(frame.x0 * n));
  const top = Math.max(0, Math.floor(frame.y0 * n));
  const right = Math.max(left, Math.min(n, Math.ceil(frame.x1 * n)) - 1);
  const bottom = Math.max(top, Math.min(n, Math.ceil(frame.y1 * n)) - 1);
  return { z, left, right, top, bottom, count: (right - left + 1) * (bottom - top + 1) };
}

/**
 * The tiles to draw from: the zoom whose detail the drawing can show (a tile at most FINE units
 * wide, never beyond the source's own zooms), one zoom coarser when that is too many tiles.
 * `count` over `maxTiles` in the answer means neither fits; the tiles are then not listed.
 */
export function tilesFor(
  frame: Frame,
  source: { minZoom: number; maxZoom: number },
  maxTiles: number,
): { z: number; count: number; tiles: Tile[] } {
  const zoomFor = (unitsPerTile: number) => {
    const z = Math.ceil(Math.log2(frame.width / ((frame.x1 - frame.x0) * unitsPerTile)));
    return Math.max(source.minZoom, Math.min(source.maxZoom, z));
  };
  let range = tileRange(frame, zoomFor(FINE));
  if (range.count > maxTiles) range = tileRange(frame, zoomFor(COARSE));
  const tiles: Tile[] = [];
  if (range.count <= maxTiles) {
    for (let x = range.left; x <= range.right; x++) {
      for (let y = range.top; y <= range.bottom; y++) tiles.push({ z: range.z, x, y });
    }
  }
  return { z: range.z, count: range.count, tiles };
}

/**
 * The water of one tile as rings on the grid, 0-GRID inside the tile and past that in its buffer
 * (outer rings one way round, holes the other, as the vector tile spec demands). The sea always;
 * with `lakes` all other water the tiles have (lakes, wide rivers, docks, ponds) but swimming pools
 * and water in a tunnel.
 */
export function waterRings(tile: Uint8Array, lakes: boolean): Paths64 {
  if (!tile.length) return [];
  const layer = new VectorTile(new Pbf(tile)).layers.water;
  if (!layer) return [];
  const rings: Paths64 = [];
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    if (feature.type !== 3) continue;
    const kind = feature.properties.class;
    const wanted = kind === "ocean" || (lakes && kind !== "swimming_pool" && feature.properties.brunnel !== "tunnel");
    if (!wanted) continue;
    const scale = EXTENT / feature.extent;
    for (const ring of feature.loadGeometry()) {
      const path = ring.map((p) => ({ x: Math.round(p.x * scale) * FINER, y: Math.round(p.y * scale) * FINER }));
      path.pop(); // the closing point repeats the first
      if (path.length > 2) rings.push(path);
    }
  }
  return rings;
}

/** Everything of the box that is not water, as rings on the grid whose origin is the tile at left/top. */
function landRings(frame: Frame, z: number, water: { x: number; y: number; rings: Paths64 }[], left: number, top: number): Paths64 {
  const n = 2 ** z;
  const sea: Paths64 = [];
  for (const { x, y, rings } of water) {
    const dx = (x - left) * GRID;
    const dy = (y - top) * GRID;
    // Cut at the tile's own border before the union: a skerry with only a corner in this tile's
    // buffer is too small to be kept there, and this tile's sea would wash over the neighbour's.
    const own = { left: -OVERLAP, top: -OVERLAP, right: GRID + OVERLAP, bottom: GRID + OVERLAP };
    for (const ring of rectClip(own, rings)) {
      sea.push(ring.map((p) => ({ x: p.x + dx, y: p.y + dy })));
    }
  }
  // Rounded outwards to the grid; toUnits() brings the overshoot back to the drawing's edge.
  const west = Math.floor((frame.x0 * n - left) * GRID);
  const north = Math.floor((frame.y0 * n - top) * GRID);
  const east = Math.ceil((frame.x1 * n - left) * GRID);
  const south = Math.ceil((frame.y1 * n - top) * GRID);
  const clipper = new Clipper64();
  clipper.preserveCollinear = false;
  clipper.addSubject([
    [
      { x: west, y: north },
      { x: east, y: north },
      { x: east, y: south },
      { x: west, y: south },
    ],
  ]);
  if (sea.length) clipper.addClip(sea);
  const land: Paths64 = [];
  clipper.execute(ClipType.Difference, FillRule.NonZero, land);
  return land;
}

/** Takes out the step a coast makes where it crosses a tile border: the two ends become one point. */
export function mendSeams(ring: Path64): Path64 {
  const onBorder = (v: number) => Math.abs(v - Math.round(v / GRID) * GRID) <= OVERLAP;
  const step = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    (a.x === b.x && onBorder(a.x) && Math.abs(a.y - b.y) <= SEAM_JOG) || (a.y === b.y && onBorder(a.y) && Math.abs(a.x - b.x) <= SEAM_JOG);
  const out: Path64 = [];
  for (let i = 0; i < ring.length; i++) {
    const here = ring[i];
    const next = ring[(i + 1) % ring.length];
    if (!step(here, next)) {
      out.push(here);
    } else if (i + 1 < ring.length) {
      out.push({ x: (here.x + next.x) / 2, y: (here.y + next.y) / 2 });
      i++;
    }
    // A step from the last point to the first: the first is already out, and it stands for both.
  }
  return out;
}

type Point = [number, number];

export function ringArea(ring: Point[]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return sum / 2;
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length2 = dx * dx + dy * dy;
  const t = length2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

/** Douglas-Peucker on a closed ring, with the points of `fixed` kept whatever the tolerance. */
function thin(ring: Point[], tolerance: number, fixed: (p: Point) => boolean): Point[] {
  const keep = ring.map(fixed);
  let anchors = keep.flatMap((k, i) => (k ? [i] : []));
  if (anchors.length < 2) {
    // From the kept point, or the leftmost one, to the point farthest from it.
    const start = anchors[0] ?? ring.reduce((best, p, i) => (p[0] < ring[best][0] || (p[0] === ring[best][0] && p[1] < ring[best][1]) ? i : best), 0);
    const far = (i: number) => Math.hypot(ring[i][0] - ring[start][0], ring[i][1] - ring[start][1]);
    const farthest = ring.reduce((best, _, i) => (far(i) > far(best) ? i : best), start);
    anchors = [start, farthest].sort((a, b) => a - b);
    for (const i of anchors) keep[i] = true;
  }
  const n = ring.length;
  const spans = anchors.map((a, k): [number, number] => [a, k + 1 < anchors.length ? anchors[k + 1] : anchors[0] + n]);
  while (spans.length) {
    const [from, to] = spans.pop()!;
    let worst = tolerance;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const d = distanceToSegment(ring[i % n], ring[from % n], ring[to % n]);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (at < 0) continue;
    keep[at % n] = true;
    spans.push([from, at], [at, to]);
  }
  return ring.filter((_, i) => keep[i]);
}

/**
 * Simplified to TOLERANCE, except where that would eat the shape itself: a breakwater narrower
 * than the tolerance folds into a line, and a small skerry loses most of its area. Such a ring is
 * simplified less, down to not at all.
 */
export function simplifyRing(ring: Point[], fixed: (p: Point) => boolean = () => false): Point[] {
  const size = Math.abs(ringArea(ring));
  for (let tolerance = TOLERANCE; tolerance > TOLERANCE / 40; tolerance /= 2) {
    const out = thin(ring, tolerance, fixed);
    if (out.length > 2 && Math.abs(Math.abs(ringArea(out)) - size) <= size / 4) return out;
  }
  return ring;
}

/** Tenths of a unit as SVG path text: 5 -> ".5", -12 -> "-1.2". */
const tenths = (v: number) => String(v / 10).replace(/^(-?)0\./, "$1.");
const pair = (x: number, y: number) => `${tenths(x)}${y < 0 ? "" : " "}${tenths(y)}`;

/** One closed ring as relative path commands in tenths, or null when rounding leaves no surface. */
function ringPath(ring: Point[]): { d: string; points: number } | null {
  const rounded: Point[] = [];
  for (const [px, py] of ring) {
    const p: Point = [Math.round(px * 10), Math.round(py * 10)];
    const last = rounded[rounded.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) rounded.push(p);
  }
  while (rounded.length > 1 && rounded[0][0] === rounded[rounded.length - 1][0] && rounded[0][1] === rounded[rounded.length - 1][1]) rounded.pop();
  if (rounded.length < 3 || ringArea(rounded) === 0) return null;
  let d = `M${pair(rounded[0][0], rounded[0][1])}l`;
  for (let i = 1; i < rounded.length; i++) {
    const step = pair(rounded[i][0] - rounded[i - 1][0], rounded[i][1] - rounded[i - 1][1]);
    d += i === 1 || step.startsWith("-") ? step : ` ${step}`;
  }
  return { d: `${d}z`, points: rounded.length };
}

export interface LandPath {
  /** SVG path data in the drawing's units; empty when the box is open sea. */
  d: string;
  /** Points in the path. */
  points: number;
  /** Separate pieces of land. */
  pieces: number;
}

/**
 * The land inside the frame, from the water of the tiles that cover it (waterRings per tile). The
 * order of `water` decides the order of the path, so a caller that wants the same bytes twice
 * gives the same order twice.
 */
export function landPath(frame: Frame, z: number, water: { x: number; y: number; rings: Paths64 }[]): LandPath {
  const left = Math.min(...water.map((t) => t.x));
  const top = Math.min(...water.map((t) => t.y));
  const perGrid = 1 / (GRID * 2 ** z);
  const scaleX = frame.width / (frame.x1 - frame.x0);
  const scaleY = frame.height / (frame.y1 - frame.y0);
  const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
  const toUnits = (p: { x: number; y: number }): Point => [
    clamp(((p.x + left * GRID) * perGrid - frame.x0) * scaleX, frame.width),
    clamp(((p.y + top * GRID) * perGrid - frame.y0) * scaleY, frame.height),
  ];
  // Points on the drawing's edge stay, or the edge would show the page through a hairline.
  const onEdge = ([x, y]: Point) => x === 0 || y === 0 || x === frame.width || y === frame.height;
  const out: LandPath = { d: "", points: 0, pieces: 0 };
  for (const ring of landRings(frame, z, water, left, top)) {
    const solid = area(ring) > 0;
    const units = mendSeams(ring).map(toUnits);
    if (Math.abs(ringArea(units)) < (solid ? MIN_ISLAND : MIN_LAKE)) continue;
    const path = ringPath(simplifyRing(units, onEdge));
    if (!path) continue;
    out.d += path.d;
    out.points += path.points;
    if (solid) out.pieces++;
  }
  return out;
}
