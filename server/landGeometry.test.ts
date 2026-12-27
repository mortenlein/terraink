/** The geometry of POST /land on made-up tiles whose right answer is known. */
import { describe, expect, test } from "bun:test";
import type { Paths64 } from "clipper2-ts";
import { COARSE, FINE, frameOf, GRID, landPath, mendSeams, placeInFrame, ringArea, simplifyRing, tilesFor, TOLERANCE, waterRings, type Frame } from "./landGeometry";
import { edgesOnTileBorders, landArea, readPath, waterTile } from "./landTestTools";

const LOVUND = { west: 11.6, south: 66.268, east: 13.1, north: 66.632 };
const ZOOMS = { minZoom: 0, maxZoom: 14 };

/** A drawing of 2 by 2 tiles at zoom 10, 200 units a tile. */
const X = 540;
const Y = 260;
const frame: Frame = { width: 400, height: 400, x0: X / 1024, x1: (X + 2) / 1024, y0: Y / 1024, y1: (Y + 2) / 1024 };
type Rect = [left: number, top: number, right: number, bottom: number];
/** Tile steps (0-4096, more in the buffer) to the grid; `hole` turns the ring the other way. */
const ring = ([l, t, r, b]: Rect, hole = false): Paths64[number] => {
  const points = [[l, t], [r, t], [r, b], [l, b]].map(([x, y]) => ({ x: (x * GRID) / 4096, y: (y * GRID) / 4096 }));
  return hole ? points.reverse() : points;
};
const SEA: Rect = [-64, -64, 4160, 4160];
/** The four tiles, each all sea with the given islands in it (in the tile's own steps). */
const sea = (islands: Record<string, Rect[]> = {}, lakes: Record<string, Rect[]> = {}) =>
  [[0, 0], [0, 1], [1, 0], [1, 1]].map(([x, y]) => ({
    x: X + x,
    y: Y + y,
    rings: [ring(SEA), ...(islands[`${x}${y}`] ?? []).map((r) => ring(r, true)), ...(lakes[`${x}${y}`] ?? []).map((r) => ring(r))],
  }));
/** One step of a tile in units of this drawing. */
const STEP = 200 / 4096;

describe("frameOf and placeInFrame", () => {
  const f = frameOf(LOVUND, 1600);
  test("the height follows from the box", () => {
    expect([f.width, f.height]).toEqual([1600, 972]);
  });
  test("the box's corners are 0/0 and 100/100 exactly", () => {
    for (const width of [64, 333, 1600, 2400]) {
      const g = frameOf(LOVUND, width);
      expect(placeInFrame(g, LOVUND.north, LOVUND.west)).toEqual({ x: 0, y: 0 });
      expect(placeInFrame(g, LOVUND.south, LOVUND.east)).toEqual({ x: 100, y: 100 });
      expect(placeInFrame(g, LOVUND.north, LOVUND.east)).toEqual({ x: 100, y: 0 });
    }
  });
  test("a place in the middle is where the trial drew it", () => {
    // Korsvika in gable's drafts/pilots/two-houses/lovund/sites-map.py, its map.json of 2026-12-27.
    expect(placeInFrame(f, 66.578467, 12.691067)).toEqual({ x: 72.74, y: 14.8 });
  });
});

describe("tilesFor", () => {
  test("the zoom whose detail the width can show", () => {
    const at = (width: number) => tilesFor(frameOf(LOVUND, width), ZOOMS, 400);
    expect([at(1600).z, at(1600).count]).toEqual([11, 60]);
    expect(at(400).z).toBe(9);
    expect(at(1600).tiles).toHaveLength(60);
  });
  test("never past the source's own zooms", () => {
    const harbour = { west: 12.36, south: 66.36, east: 12.4, north: 66.374 };
    expect(tilesFor(frameOf(harbour, 1600), ZOOMS, 400).z).toBe(14);
    expect(tilesFor(frameOf(harbour, 1600), { minZoom: 0, maxZoom: 12 }, 400).z).toBe(12);
  });
  test("one zoom coarser when the finer one is too many tiles, and no tiles when that is too", () => {
    // 100 units a tile: 24 by 24 tiles, or 12 by 12 at 200.
    const wide: Frame = { width: 2400, height: 2400, x0: 0.5, x1: 0.5 + 24 / 4096, y0: 0.25, y1: 0.25 + 24 / 4096 };
    expect([tilesFor(wide, ZOOMS, 600).z, tilesFor(wide, ZOOMS, 600).count]).toEqual([12, 576]);
    expect([tilesFor(wide, ZOOMS, 400).z, tilesFor(wide, ZOOMS, 400).count]).toEqual([11, 144]);
    const over = tilesFor(wide, ZOOMS, 100);
    expect(over.count).toBeGreaterThan(100);
    expect(over.tiles).toEqual([]);
  });
  test("any square drawing the width limit allows fits in 400 tiles", () => {
    for (let units = COARSE / 2; units <= COARSE; units += 1) {
      const span = 2400 / units / 4096;
      const f: Frame = { width: 2400, height: 2400, x0: 0.50001, x1: 0.50001 + span, y0: 0.25001, y1: 0.25001 + span };
      expect(tilesFor(f, ZOOMS, 400).count).toBeLessThanOrEqual(400);
    }
    expect(FINE).toBeLessThan(COARSE);
  });
  test("a box edge on a tile border does not take the tile beyond", () => {
    expect(tilesFor(frame, { minZoom: 10, maxZoom: 10 }, 400).tiles).toEqual([
      { z: 10, x: X, y: Y }, { z: 10, x: X, y: Y + 1 }, { z: 10, x: X + 1, y: Y }, { z: 10, x: X + 1, y: Y + 1 },
    ]);
  });
});

describe("landPath", () => {
  test("no water at all: the whole box, in one piece", () => {
    const p = landPath(frame, 10, [[0, 0], [0, 1], [1, 0], [1, 1]].map(([x, y]) => ({ x: X + x, y: Y + y, rings: [] })));
    expect([p.pieces, p.points]).toEqual([1, 4]);
    expect(landArea(p.d)).toBe(400 * 400);
    // Also when the box is four steps of a tile wide, and its edges fall between two of them.
    const tiny: Frame = { width: 1600, height: 1600, x0: (X + 0.10001) / 1024, x1: (X + 0.10101) / 1024, y0: (Y + 0.10001) / 1024, y1: (Y + 0.10101) / 1024 };
    expect(landArea(landPath(tiny, 10, [{ x: X, y: Y, rings: [] }]).d)).toBe(1600 * 1600);
  });
  test("open sea: nothing, and no line where the tiles meet", () => {
    expect(landPath(frame, 10, sea())).toEqual({ d: "", points: 0, pieces: 0 });
  });
  test("an island over the corner of four tiles is one piece with no edge along a border", () => {
    // Each tile has its own quarter, buffer included, as the tiles have.
    const p = landPath(frame, 10, sea({ "00": [[2048, 2048, 4160, 4160]], "10": [[-64, 2048, 2048, 4160]], "01": [[2048, -64, 4160, 2048]], "11": [[-64, -64, 2048, 2048]] }));
    expect([p.pieces, p.points]).toEqual([1, 4]);
    expect(landArea(p.d)).toBeCloseTo(200 * 200, 0);
    expect(edgesOnTileBorders(p.d, frame, 10, 0.2)).toEqual([]);
  });
  test("what a tile holds past its own border does not count", () => {
    // The left tile knows nothing of a skerry just over the border: too small a piece of it is in
    // its buffer. Its sea must not wash over the neighbour's skerry.
    const skerry: Rect = [10, 1000, 60, 1050];
    const p = landPath(frame, 10, sea({ "10": [skerry] }));
    expect(p.pieces).toBe(1);
    expect(Math.abs(landArea(p.d) - (50 * STEP) ** 2)).toBeLessThan(10 * 0.05);
  });
  test("a coast one step apart in two tiles leaves no jog at the border", () => {
    // Drawn 16 times larger, a step of the tiles is close to a unit and would be seen.
    const close: Frame = { width: 1600, height: 1600, x0: (X + 0.75) / 1024, x1: (X + 1.25) / 1024, y0: (Y + 0.25) / 1024, y1: (Y + 0.75) / 1024 };
    const p = landPath(close, 10, sea({ "00": [[-64, 2048, 4160, 4160]], "10": [[-64, 2049, 4160, 4160]], "01": [SEA], "11": [SEA] }));
    expect(p.pieces).toBe(1);
    expect(edgesOnTileBorders(p.d, close, 10, 0.05)).toEqual([]);
    expect(landArea(p.d) / (1600 * 800)).toBeCloseTo(1, 2);
  });
  test("an island under half a unit is left out, one just over is kept", () => {
    const side = (area: number) => Math.round(Math.sqrt(area) / STEP);
    const p = landPath(frame, 10, sea({ "00": [[1000, 1000, 1000 + side(0.45), 1000 + side(0.45)]], "11": [[1000, 1000, 1000 + side(0.7), 1000 + side(0.7)]] }));
    expect(p.pieces).toBe(1);
    expect(readPath(p.d)[0][0][0]).toBeGreaterThan(200);
  });
  test("a small lake is filled, a larger one is cut out, and an island in it stands", () => {
    const land = { "00": [SEA], "01": [SEA], "10": [SEA], "11": [SEA] };
    const side = (area: number) => Math.round(Math.sqrt(area) / STEP);
    const small = landPath(frame, 10, sea(land, { "00": [[1000, 1000, 1000 + side(1.8), 1000 + side(1.8)]] }));
    expect(landArea(small.d)).toBe(400 * 400);
    const lake = landPath(frame, 10, sea({ ...land }, { "00": [[1000, 1000, 3000, 3000]] }));
    // Within the rounding to a tenth of a unit, along the lake's shore of 391 units.
    expect(Math.abs(landArea(lake.d) - (400 * 400 - (2000 * STEP) ** 2))).toBeLessThan(391 * 0.05);
    const water = sea(land, { "00": [[1000, 1000, 3000, 3000]] });
    water[0].rings.push(ring([1900, 1900, 2100, 2100], true));
    expect(landPath(frame, 10, water).pieces).toBe(2);
  });
  test("a breakwater narrower than the tolerance is still there", () => {
    // 0.2 units across and 29 long, at a slant.
    const across = Math.round(0.2 / STEP);
    const water = sea();
    const mole = [[1000, 1000], [1000 + across, 1000], [1400 + across, 1450], [1400, 1450]].map(([x, y]) => ({ x: (x * GRID) / 4096, y: (y * GRID) / 4096 }));
    water[0].rings.push(mole.reverse());
    const p = landPath(frame, 10, water);
    expect(p.pieces).toBe(1);
    expect(landArea(p.d)).toBeGreaterThan(0.2 * 22 * 0.7);
  });
  test("land that reaches the edge of the box reaches the edge of the drawing", () => {
    // A box that ends between two steps of the tiles.
    const odd: Frame = { ...frame, x0: (X + 0.10001) / 1024, x1: (X + 1.90003) / 1024 };
    const p = landPath(odd, 10, sea({ "00": [[-64, -64, 4160, 2048]], "10": [[-64, -64, 4160, 2048]] }));
    const xs = readPath(p.d).flat().map(([x]) => x);
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([0, 400]);
  });
  test("a corner of the drawing stays a corner, though the coast is within the tolerance of it", () => {
    const u = GRID / 200; // a unit of the drawing
    const water = [[0, 0], [0, 1], [1, 0], [1, 1]].map(([x, y]) => ({
      x: X + x,
      y: Y + y,
      // Sea north-west and south-east of a tongue of land that ends 0.2 units wide in the corner.
      rings: [[[0, 100], [400, 0], [0, 0]], [[400, 0], [0.2, 400], [400, 400]]].map((r) => r.map(([px, py]) => ({ x: Math.round((px - 200 * x) * u), y: Math.round((py - 200 * y) * u) }))),
    }));
    water.forEach((t) => t.rings.forEach((r) => r.reverse()));
    expect(readPath(landPath(frame, 10, water).d).flat()).toContainEqual([0, 400]);
  });
  test("the same tiles give the same path", () => {
    const water = () => sea({ "00": [[500, 500, 3000, 3300]], "10": [[-64, 900, 700, 1200]] });
    expect(landPath(frame, 10, water())).toEqual(landPath(frame, 10, water()));
  });
});

describe("mendSeams and simplifyRing", () => {
  test("only a short step on a border goes", () => {
    const step = GRID / 4096;
    const coast = [{ x: 0, y: 5 * step }, { x: GRID, y: 5 * step }, { x: GRID, y: 6 * step }, { x: 2 * GRID, y: 6 * step }, { x: GRID, y: GRID / 2 }];
    expect(mendSeams(coast)).toEqual([coast[0], { x: GRID, y: 5.5 * step }, coast[3], coast[4]]);
    const pier = coast.map((p) => (p === coast[2] ? { x: GRID, y: 90 * step } : p));
    expect(mendSeams(pier)).toEqual(pier);
  });
  test("a line is simplified to within the tolerance, and the points told to stay do", () => {
    const wavy: [number, number][] = Array.from({ length: 50 }, (_, i) => [i, i % 2 ? TOLERANCE * 0.9 : 0]);
    wavy.push([49, 30], [0, 30]);
    expect(simplifyRing(wavy)).toHaveLength(4);
    expect(simplifyRing(wavy, ([x]) => x === 21)).toContainEqual(wavy[21]);
  });
  test("a skerry hardly wider than the tolerance keeps its size", () => {
    const round = (r: number) => Array.from({ length: 8 }, (_, i): [number, number] => [r * Math.cos((i * Math.PI) / 4), r * Math.sin((i * Math.PI) / 4)]);
    expect(Math.abs(ringArea(simplifyRing(round(0.5))))).toBeGreaterThan(0.75 * ringArea(round(0.5)));
  });
});

describe("waterRings", () => {
  const square = (at: number): [number, number][] => [[at, at], [at + 100, at], [at + 100, at + 100], [at, at + 100]];
  const tile = waterTile([
    { properties: { class: "ocean" }, rings: [square(0)] },
    { properties: { class: "lake" }, rings: [square(1000)] },
    { properties: { class: "river", brunnel: "tunnel" }, rings: [square(1500)] },
    { properties: { class: "river" }, rings: [square(2000)] },
    { properties: { class: "swimming_pool" }, rings: [square(3000)] },
  ]);
  const starts = (lakes: boolean) => waterRings(tile, lakes).map((r) => Math.min(...r.map((p) => p.x)) / (GRID / 4096));
  test("the sea alone, or with it lakes and rivers above ground", () => {
    expect(starts(false)).toEqual([0]);
    expect(starts(true)).toEqual([0, 1000, 2000]);
  });
  test("another extent lands on the same grid", () => {
    const half = waterTile([{ properties: { class: "ocean" }, rings: [square(500)] }], 2048);
    const same = waterTile([{ properties: { class: "ocean" }, rings: [square(500).map(([x, y]): [number, number] => [x * 2, y * 2])] }]);
    expect(waterRings(half, false)).toEqual(waterRings(same, false));
  });
  test("an empty tile, and one without a water layer, have no water", () => {
    expect(waterRings(new Uint8Array(), true)).toEqual([]);
    expect(waterRings(waterTile([{ properties: { class: "ocean" }, rings: [square(0)] }], 4096, "landcover"), true)).toEqual([]);
  });
});
