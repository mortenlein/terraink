/**
 * One land drawing, in a process of its own (started by land.ts): a LandJob on stdin, a
 * LandJobResult on stdout. It steps back for the renderer, which shares its processors and memory.
 */
import { writeFileSync } from "node:fs";
import os from "node:os";
import type { LandJob, LandJobResult } from "./land";
import { landPath, waterRings } from "./landGeometry";
import { config } from "./config";

/** Tiles asked for at once: the tile service also serves the renders. */
const AT_ONCE = 8;

try {
  os.setPriority(19);
  // If the container runs out of memory, this process goes and not the renderer's Chromium.
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not Linux, or not allowed: the drawing is the same.
}

class TileError extends Error {}

async function draw(job: LandJob): Promise<LandJobResult> {
  const water = new Array(job.tiles.length);
  let next = 0;
  const fetchTiles = async () => {
    while (next < job.tiles.length) {
      const i = next++;
      const { z, x, y } = job.tiles[i];
      const url = job.tileTemplate.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
      const res = await fetch(url, { headers: { "User-Agent": config.userAgent } }).catch((e) => {
        throw new TileError(`tile fetch failed: ${e instanceof Error ? e.name : String(e)} ${url}`);
      });
      // 204 (martin): inside the tiles' bounds, with nothing in it. Anything else is a hole in the
      // map, which would be drawn as land.
      if (!res.ok) throw new TileError(`tile fetch failed: ${res.status} ${url}`);
      water[i] = { x, y, rings: waterRings(new Uint8Array(await res.arrayBuffer()), job.lakes) };
    }
  };
  try {
    await Promise.all(Array.from({ length: AT_ONCE }, fetchTiles));
  } catch (e) {
    if (e instanceof TileError) return { ok: false, error: e.message };
    throw e;
  }
  return { ok: true, land: landPath(job.frame, job.z, water) };
}

await Bun.write(Bun.stdout, JSON.stringify(await draw((await Bun.stdin.json()) as LandJob)));
process.exit(0);
