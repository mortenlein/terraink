/** The tile source's TileJSON (TILE_URL): what /render and /land read about the tiles they draw. */
import { config } from "./config";
import { attributionText } from "./validate";

export class TileSourceError extends Error {
  readonly status = 502;
}

export interface TileJson {
  attribution?: string;
  tiles?: string[];
  minzoom?: number;
  maxzoom?: number;
  /** west, south, east, north */
  bounds?: [number, number, number, number];
  vector_layers?: { id: string }[];
}

/** The document as the source sent it, and parsed. */
export async function fetchTileJson(url = config.tileUrl): Promise<{ text: string; tileJson: TileJson }> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { "User-Agent": config.userAgent }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new TileSourceError(`tile source unreachable (${e instanceof Error ? e.name : String(e)})`);
  }
  if (!res.ok) throw new TileSourceError(`tile source answered ${res.status}`);
  const text = await res.text();
  try {
    return { text, tileJson: JSON.parse(text) as TileJson };
  } catch {
    throw new TileSourceError("tile source answered something that is not JSON");
  }
}

/** The credit the tiles ask for, or MAP_ATTRIBUTION. Never empty: a source without one is refused. */
export function attributionOf(tileJson: TileJson): string {
  const text = config.attributionOverride || attributionText(tileJson.attribution ?? "");
  // A map without attribution breaks ODbL; refuse rather than guess.
  if (!text) throw new TileSourceError("tile source has no attribution; set MAP_ATTRIBUTION");
  return text;
}
