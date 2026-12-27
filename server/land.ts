/**
 * POST /land: the land inside a box as one small SVG path, for a map that stands on the page's own
 * ground (the water is not drawn). What is drawn is in landGeometry.ts; this file asks the tile
 * source, keeps the limits and the cache, and starts the drawing.
 *
 * The drawing is a computation of up to seconds, so it runs in a process of its own
 * (landWorker.ts): this one keeps answering, and one that takes too long can be stopped. One at a
 * time, in a queue of its own, so a land drawing never waits for a render or a render for it.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config";
import { frameOf, placeInFrame, tilesFor, type Frame, type LandPath, type Tile } from "./landGeometry";
import { serialQueue } from "./queue";
import { attributionOf, fetchTileJson, TileSourceError, type TileJson } from "./tilejson";
import type { LandInput } from "./validate";

/** 422: well formed, but over a limit or outside the tiles. 503: no room for it now. */
export class LandError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface LandAnswer {
  svg: string;
  width: number;
  height: number;
  /** Points in the path. */
  points: number;
  /** The credit whoever shows the drawing must show with it. */
  attribution: string;
  /** The request's places, in its order, in per cent of the drawing. */
  places: { x: number; y: number }[];
}

/** What the worker is told on stdin. */
export interface LandJob {
  frame: Frame;
  z: number;
  tiles: Tile[];
  /** With {z}, {x} and {y}. */
  tileTemplate: string;
  lakes: boolean;
}

/** What it answers on stdout. */
export type LandJobResult = { ok: true; land: LandPath } | { ok: false; error: string };

/** Injected in tests; the defaults come from config. */
export interface LandDeps {
  tileUrl?: string;
  cacheDir?: string;
  timeoutMs?: number;
  maxTiles?: number;
  maxBytes?: number;
}

const queue = serialQueue(config.maxQueue, () => new LandError("land queue is full; retry later", 503));

export const landQueueDepth = queue.depth;

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The template the TileJSON names, on the tile source's own host only (as the render page's rule is). */
function tileTemplate(tileJson: TileJson, tileUrl: string): string {
  const template = tileJson.tiles?.[0];
  if (!template) throw new TileSourceError("tile source names no tiles");
  const host = new URL(template.replace(/[{}]/g, "")).host;
  if (host !== new URL(tileUrl).host) throw new TileSourceError(`tile source sends us to another host (${host})`);
  return template;
}

/** Outside the bounds there are no tiles at all, and no water would be drawn as land. */
function checkCovered(input: LandInput, tileJson: TileJson): void {
  // Without a water layer everything would come out as land.
  if (tileJson.vector_layers && !tileJson.vector_layers.some((l) => l.id === "water")) {
    throw new TileSourceError("tile source has no water layer");
  }
  if (!tileJson.bounds) return;
  const [west, south, east, north] = tileJson.bounds;
  if (input.west < west || input.south < south || input.east > east || input.north > north) {
    throw new LandError(`the box reaches outside the map's own tiles (${west} to ${east} E, ${south} to ${north} N)`, 422);
  }
}

/* ── Cache: a finished drawing on disk, as the geocoder keeps its answers ── */

/**
 * The tiles' own TileJSON is in the key: it carries the build and the OSM date, so new tiles never
 * meet an old drawing, and an entry needs no time limit. Count the version up when the drawing
 * itself changes. The places are not in it: they are worked out from the box each time.
 */
function cacheFile(dir: string, input: LandInput, tileJsonText: string): string {
  const { west, south, east, north, width, lakes } = input;
  const key = `land-v1|${JSON.stringify([west, south, east, north, width, lakes])}|${tileJsonText}`;
  return path.join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);
}

async function readCache(file: string): Promise<LandPath | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as LandPath;
  } catch {
    return null;
  }
}

/** Never fails a drawing that is already made. */
async function writeCache(dir: string, file: string, land: LandPath): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(land));
    await rename(tmp, file);
    const files = (await readdir(dir)).map((name) => path.join(dir, name));
    if (files.length <= config.landCacheFiles) return;
    const aged = await Promise.all(files.map(async (name) => ({ name, at: (await stat(name)).mtimeMs })));
    aged.sort((a, b) => b.at - a.at);
    await Promise.all(aged.slice(config.landCacheFiles).map(({ name }) => rm(name, { force: true })));
  } catch (e) {
    console.warn(`land: cache not written (${e instanceof Error ? e.message : String(e)})`);
  }
}

/* ── One drawing ── */

async function runWorker(job: LandJob, timeoutMs: number): Promise<LandPath> {
  const worker = Bun.spawn([process.execPath, path.join(import.meta.dir, "landWorker.ts")], {
    stdin: new Blob([JSON.stringify(job)]),
    stdout: "pipe",
    stderr: "inherit",
  });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    worker.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [out, code] = await Promise.all([new Response(worker.stdout).text(), worker.exited]);
    if (late) throw new LandError(`the drawing took more than ${timeoutMs / 1000} s; ask for a smaller box or width`, 422);
    // The kernel picks this process first when the container is out of memory (landWorker.ts).
    if (worker.signalCode === "SIGKILL") throw new LandError("the drawing was stopped, most likely for lack of memory; retry later", 503);
    if (code !== 0) throw new Error(`land worker ended with ${worker.signalCode ?? code}`);
    const result = JSON.parse(out) as LandJobResult;
    if (!result.ok) throw new TileSourceError(result.error);
    return result.land;
  } finally {
    clearTimeout(timer);
  }
}

export async function land(
  input: LandInput,
  deps: LandDeps = {},
): Promise<{ answer: LandAnswer; land: LandPath; z: number; tiles: number; cached: boolean }> {
  const tileUrl = deps.tileUrl ?? config.tileUrl;
  const cacheDir = deps.cacheDir ?? config.landCacheDir;
  const maxTiles = deps.maxTiles ?? config.landMaxTiles;
  const maxBytes = deps.maxBytes ?? config.landMaxBytes;

  const { text, tileJson } = await fetchTileJson(tileUrl);
  const attribution = attributionOf(tileJson);
  const template = tileTemplate(tileJson, tileUrl);
  checkCovered(input, tileJson);

  const frame = frameOf(input, input.width);
  const { z, count, tiles } = tilesFor(frame, { minZoom: tileJson.minzoom ?? 0, maxZoom: tileJson.maxzoom ?? 14 }, maxTiles);
  if (count > maxTiles) {
    throw new LandError(`the drawing needs ${count} tiles (${frame.width} by ${frame.height}); at most ${maxTiles}: ask for a smaller box or width`, 422);
  }

  const file = cacheFile(cacheDir, input, text);
  let drawn = await readCache(file);
  const cached = drawn !== null;
  drawn ??= await queue.run(async () => {
    // The same box may have been drawn while this one waited.
    const meanwhile = await readCache(file);
    if (meanwhile) return meanwhile;
    const fresh = await runWorker({ frame, z, tiles, tileTemplate: template, lakes: input.lakes }, deps.timeoutMs ?? config.landTimeoutMs);
    // One over the size limit is refused below; it is not worth its place.
    if (fresh.d.length <= maxBytes) await writeCache(cacheDir, file, fresh);
    return fresh;
  });

  // The credit goes with the drawing wherever it is saved; showing it is up to whoever shows the map.
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${frame.width} ${frame.height}" aria-hidden="true" focusable="false">` +
    `<desc>${xml(attribution)}</desc><path fill="currentColor" d="${drawn.d}"/></svg>`;
  const bytes = Buffer.byteLength(svg);
  if (bytes > maxBytes) {
    throw new LandError(`the drawing is ${Math.ceil(bytes / 1024)} KB; at most ${Math.floor(maxBytes / 1024)}: ask for a smaller box or width${input.lakes ? ", or leave out the lakes" : ""}`, 422);
  }
  const places = input.places.map((p) => placeInFrame(frame, p.lat, p.lng));
  return {
    answer: { svg, width: frame.width, height: frame.height, points: drawn.points, attribution, places },
    land: drawn,
    z,
    tiles: count,
    cached,
  };
}
