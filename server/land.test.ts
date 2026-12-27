/**
 * POST /land over HTTP: this service as it is started in the container, against a tile service of
 * the test's own that serves recorded tiles (fixtures/land-tiles.json). Nothing here asks the live
 * tile service.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fixture from "./fixtures/land-tiles.json";
import { land, LandError } from "./land";
import { frameOf } from "./landGeometry";
import { edgesOnTileBorders, landArea, waterTile } from "./landTestTools";
import { validateLand } from "./validate";
import { config } from "./config";

const HARBOUR = { west: 12.36, south: 66.36, east: 12.4, north: 66.374, width: 1600 };
const RIVER = { west: 10.385, south: 63.42, east: 10.425, north: 63.435, width: 1200 };
const INLAND = { west: 8, south: 61.5, east: 8.3, north: 61.6, width: 800 };
/** The tiles between 2 and 3 E are all sea. */
const OPEN_SEA = { west: 2, south: 66, east: 2.5, north: 66.2, width: 800 };
const CREDIT = "© OpenMapTiles © OpenStreetMap contributors";

const seaTile = waterTile([{ properties: { class: "ocean" }, rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]] }]);
const tiles = fixture.tiles as Record<string, string>;
let tileRequests = 0;

/** A TileJSON per path (/norway, /uncredited, …) and the tiles under /tiles/. */
const tileService = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    const { pathname, origin } = new URL(req.url);
    const tile = pathname.match(/^\/tiles\/((\d+)\/(\d+)\/\d+)$/);
    if (tile) {
      tileRequests++;
      const lng = (Number(tile[3]) / 2 ** Number(tile[2])) * 360 - 180;
      const body = lng > 1.9 && lng < 3 ? Buffer.from(seaTile) : tiles[tile[1]] && Buffer.from(tiles[tile[1]], "base64");
      return body ? new Response(body) : new Response(null, { status: 204 });
    }
    if (pathname.startsWith("/slow-tiles/")) {
      await Bun.sleep(60_000);
      return new Response(null, { status: 204 });
    }
    const good = { ...fixture.tileJson, tiles: [`${origin}/tiles/{z}/{x}/{y}`] };
    const kinds: Record<string, unknown> = {
      "/norway": good,
      "/uncredited": { ...good, attribution: " " },
      "/dry": { ...good, vector_layers: [{ id: "landcover" }] },
      "/elsewhere": { ...good, tiles: ["https://tiles.example.org/{z}/{x}/{y}"] },
      "/holes": { ...good, tiles: [`${origin}/missing/{z}/{x}/{y}`] },
      "/slow": { ...good, tiles: [`${origin}/slow-tiles/{z}/{x}/{y}`] },
    };
    return kinds[pathname] ? Response.json(kinds[pathname]) : new Response("not here", { status: 404 });
  },
});
const source = (kind: string) => `${tileService.url.origin}/${kind}`;

const tmp = mkdtempSync(path.join(tmpdir(), "gable-maps-land-test-"));
const serviceCache = path.join(tmp, "service");
let service: ReturnType<typeof startService>;
let base = "";

function startService() {
  return Bun.spawn([process.execPath, path.join(import.meta.dir, "index.ts")], {
    env: { ...process.env, PORT: "0", LISTEN_HOST: "127.0.0.1", TILE_URL: source("norway"), MAP_ATTRIBUTION: "", LAND_CACHE_DIR: serviceCache },
    stdout: "pipe",
    stderr: "ignore",
  });
}

beforeAll(async () => {
  service = startService();
  const reader = service.stdout.getReader();
  let said = "";
  while (!base) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the service did not start: ${said}`);
    said += new TextDecoder().decode(value);
    const port = said.match(/listening on :(\d+)/)?.[1];
    if (port) base = `http://127.0.0.1:${port}`;
  }
  void (async () => {
    while (!(await reader.read()).done);
  })();
});

afterAll(async () => {
  service?.kill();
  await service?.exited;
  await tileService.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

const post = (body: unknown) => fetch(`${base}/land`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
const draw = async (body: unknown) => {
  const res = await post(body);
  const answer = (await res.json()) as any;
  if (res.status !== 200) throw new Error(`${res.status} ${answer.error}`);
  return { ...answer, d: answer.svg.match(/ d="([^"]*)"/)[1] as string };
};
const refusal = async (body: unknown) => {
  const res = await post(body);
  return [res.status, ((await res.json()) as any).error];
};

describe("POST /land", () => {
  test("a known harbour, drawn twice, is the same to the byte", async () => {
    const first = await post(HARBOUR);
    const second = await post(HARBOUR);
    expect([first.status, first.headers.get("X-Land-Cached"), second.headers.get("X-Land-Cached")]).toEqual([200, "false", "true"]);
    const body = await first.text();
    expect(await second.text()).toBe(body);
    // And when nothing is remembered.
    rmSync(serviceCache, { recursive: true });
    const third = await post(HARBOUR);
    expect(third.headers.get("X-Land-Cached")).toBe("false");
    expect(await third.text()).toBe(body);
  });

  // The areas come from another implementation, unsimplified: shapely on the live tiles, 2026-12-27
  // (the method of gable's drafts/pilots/two-houses/lovund/sites-map.py).
  const near = (d: string, area: number) => expect(Math.abs(landArea(d) / area - 1)).toBeLessThan(0.001);

  test("the harbour's own shape: fourteen pieces of land, and no tile borders in it", async () => {
    const a = await draw(HARBOUR);
    expect([a.width, a.height]).toEqual([1600, 1397]);
    expect(a.d.match(/M/g)).toHaveLength(14);
    near(a.d, 371_741);
    expect(edgesOnTileBorders(a.d, frameOf(HARBOUR, 1600), 14, 1)).toEqual([]);
  });

  test("a drawing without a colour of its own, with the tiles' own credit", async () => {
    const a = await draw(HARBOUR);
    expect(a.attribution).toBe(CREDIT);
    expect(Object.keys(a).sort()).toEqual(["attribution", "d", "height", "places", "points", "svg", "width"]);
    const rest = a.svg.replace(a.d, "");
    expect(rest).toBe(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1397" aria-hidden="true" focusable="false"><desc>${CREDIT}</desc><path fill="currentColor" d=""/></svg>`,
    );
    expect(a.d).toMatch(/^[Mlz0-9 .-]+$/);
  });

  test("places on the corners land at 0/0 and 100/100, in the order they were given", async () => {
    const { west, south, east, north } = HARBOUR;
    const a = await draw({ ...HARBOUR, places: [{ lat: south, lng: east }, { lat: north, lng: west }, { lat: 66.367, lng: 12.38 }] });
    expect(a.places[0]).toEqual({ x: 100, y: 100 });
    expect(a.places[1]).toEqual({ x: 0, y: 0 });
    expect(a.places[2].x).toBe(50);
    expect(a.places[2].y).toBeCloseTo(50, 1);
    expect((await draw(HARBOUR)).places).toEqual([]);
  });

  test("an inland box is all land", async () => {
    const a = await draw(INLAND);
    expect(a.points).toBe(4);
    expect(landArea(a.d)).toBe(a.width * a.height);
  });

  test("open sea is an empty path, not an error", async () => {
    const a = await draw(OPEN_SEA);
    expect([a.d, a.points]).toEqual(["", 0]);
  });

  test("lakes on and off: the river is cut out only when asked for", async () => {
    const off = await draw(RIVER);
    const on = await draw({ ...RIVER, lakes: true });
    expect(await draw({ ...RIVER, lakes: false })).toEqual(off);
    near(off.d, 1_179_473);
    near(on.d, 1_104_654);
    expect(edgesOnTileBorders(on.d, frameOf(RIVER, 1200), 14, 1)).toEqual([]);
  });

  test("a box past the tile limit is refused with the reason, before a tile is asked for", async () => {
    const before = tileRequests;
    const [status, error] = await refusal({ west: 12, south: 58, east: 13.5, north: 70, width: 2400 });
    expect(status).toBe(422);
    expect(error).toMatch(/^the drawing needs \d+ tiles .* at most 400: ask for a smaller box or width$/);
    expect(tileRequests).toBe(before);
  });

  test("a box outside the tiles is refused: it would come out as land", async () => {
    const [status, error] = await refusal({ west: 12, south: 41.7, east: 12.6, north: 42, width: 1600 });
    expect(status).toBe(422);
    expect(error).toContain("outside the map's own tiles");
  });

  test("malformed input is refused as /render refuses it", async () => {
    expect(await refusal("{")).toEqual([400, "body must be JSON"]);
    expect((await refusal({ ...HARBOUR, width: "1600" }))[0]).toBe(400);
    const get = await fetch(`${base}/land`);
    expect([get.status, await get.json()]).toEqual([405, { error: "use POST" }]);
  });
});

describe("land()", () => {
  const v = validateLand(HARBOUR, config);
  if (!v.ok) throw new Error("fixture");
  let n = 0;
  const attempt = async (deps: Parameters<typeof land>[1]) => {
    const cacheDir = path.join(tmp, `case-${n++}`);
    try {
      await land(v.value, { tileUrl: source("norway"), cacheDir, ...deps });
      return { status: 200, message: "", cacheDir };
    } catch (e: any) {
      return { status: e.status, message: e.message, cacheDir };
    }
  };

  test("a source without attribution is refused", async () => {
    expect(await attempt({ tileUrl: source("uncredited") })).toMatchObject({ status: 502, message: "tile source has no attribution; set MAP_ATTRIBUTION" });
  });
  test("a source that is gone, has no water, or points to another host is refused", async () => {
    expect(await attempt({ tileUrl: source("nothing") })).toMatchObject({ status: 502, message: "tile source answered 404" });
    expect(await attempt({ tileUrl: source("dry") })).toMatchObject({ status: 502, message: "tile source has no water layer" });
    expect((await attempt({ tileUrl: source("elsewhere") })).message).toContain("another host (tiles.example.org)");
  });
  test("one tile that fails fails the drawing: a hole would look like land", async () => {
    const r = await attempt({ tileUrl: source("holes") });
    expect(r.status).toBe(502);
    expect(r.message).toMatch(/^tile fetch failed: 404 /);
  });
  test("a drawing past the size limit is refused and not kept", async () => {
    const r = await attempt({ maxBytes: 1024 });
    expect(r).toMatchObject({ status: 422, message: "the drawing is 6 KB; at most 1: ask for a smaller box or width" });
    expect(() => readdirSync(r.cacheDir)).toThrow();
  });
  test("a drawing past the time limit is stopped, and the next one runs", async () => {
    const started = Date.now();
    const late = attempt({ tileUrl: source("slow"), timeoutMs: 300 });
    const next = attempt({});
    expect(await late).toMatchObject({ status: 422, message: "the drawing took more than 0.3 s; ask for a smaller box or width" });
    expect((await next).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);
  test("a drawing the kernel stops is a 503, not a fault", async () => {
    const stopped = attempt({ tileUrl: source("slow") });
    let pid = 0;
    while (!pid) {
      await Bun.sleep(20);
      pid = Number(Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "landWorker.ts"]).stdout.toString().trim());
    }
    process.kill(pid, "SIGKILL");
    expect(await stopped).toMatchObject({ status: 503, message: "the drawing was stopped, most likely for lack of memory; retry later" });
  }, 20_000);
  test("the same box asked for by many at once is drawn once", async () => {
    const cacheDir = path.join(tmp, "shared");
    const before = tileRequests;
    const all = await Promise.all(Array.from({ length: 5 }, () => land(v.value, { tileUrl: source("norway"), cacheDir })));
    expect(new Set(all.map((a) => a.answer.svg)).size).toBe(1);
    expect(tileRequests - before).toBe(9);
    expect(readdirSync(cacheDir)).toHaveLength(1);
  });
  test("a full queue answers 503", async () => {
    const cacheDir = path.join(tmp, "full");
    const boxes = Array.from({ length: config.maxQueue + 1 }, (_, i) => ({ ...v.value, width: 100 + i }));
    const statuses = await Promise.all(boxes.map((b) => land(b, { tileUrl: source("norway"), cacheDir }).then(() => 200, (e: LandError) => e.status)));
    expect(statuses.filter((s) => s === 503)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(config.maxQueue);
  }, 30_000);
});
