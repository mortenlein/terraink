import { describe, expect, test } from "bun:test";
import { attributionText, normaliseQuery, resolveView, validateLand, validateRender } from "./validate";

const limits = { minDimension: 64, maxDimension: 2400 };
const ok = { lat: 66.3128, lng: 14.1428, zoom: 14, width: 1200, height: 800, preset: "paper-warm", format: "png" };

describe("validateRender", () => {
  test("accepts the documented example", () => {
    const r = validateRender(ok, limits);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.marker).toBe(true);
  });
  test("caps the size", () => {
    expect(validateRender({ ...ok, width: 2401 }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, height: 10 }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, width: 100.5 }, limits).ok).toBe(false);
  });
  test("refuses a preset name that could walk the file system", () => {
    expect(validateRender({ ...ok, preset: "../etc/passwd" }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, preset: "Paper" }, limits).ok).toBe(false);
  });
  test("only png", () => {
    expect(validateRender({ ...ok, format: "jpeg" }, limits).ok).toBe(false);
  });
  test("strings are not numbers", () => {
    expect(validateRender({ ...ok, lat: "66.3" }, limits).ok).toBe(false);
  });
  test("long labels are refused, blank labels dropped", () => {
    expect(validateRender({ ...ok, label: "x".repeat(81) }, limits).ok).toBe(false);
    const r = validateRender({ ...ok, label: "  " }, limits);
    expect(r.ok && r.value.label).toBe(undefined);
  });
  test("pitch 90 is refused (MapLibre stops at 60)", () => {
    const r = validateRender({ ...ok, pitch: 90 }, limits);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("pitch");
    expect(validateRender({ ...ok, pitch: -1 }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, pitch: "50" }, limits).ok).toBe(false);
  });
  test("bearing outside [-180, 180] is refused", () => {
    expect(validateRender({ ...ok, bearing: 181 }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, bearing: -180 }, limits).ok).toBe(true);
  });
  test("buildings3d must be a boolean", () => {
    expect(validateRender({ ...ok, buildings3d: "yes" }, limits).ok).toBe(false);
    const r = validateRender({ ...ok, buildings3d: true }, limits);
    expect(r.ok && r.value.buildings3d).toBe(true);
  });
  test("scale is 1-3 and the scaled size stays under the cap", () => {
    expect(validateRender({ ...ok, scale: 0.5 }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, scale: 4 }, limits).ok).toBe(false);
    expect(validateRender({ ...ok, scale: 2, width: 1201 }, limits).ok).toBe(false);
    const r = validateRender({ ...ok, width: 600, height: 400, scale: 2 }, limits);
    expect(r.ok && r.value.scale).toBe(2);
    const d = validateRender(ok, limits);
    expect(d.ok && d.value.scale).toBe(1);
  });
  test("camera fields are optional and stay unset", () => {
    const r = validateRender(ok, limits);
    expect(r.ok && [r.value.pitch, r.value.bearing, r.value.buildings3d]).toEqual([undefined, undefined, undefined]);
  });
});

describe("resolveView", () => {
  const base = validateRender(ok, limits);
  if (!base.ok) throw new Error("fixture");
  const preset3d = { render: { camera: { pitch: 50, bearing: -20 }, building3d: { enabled: true } } };
  test("defaults to flat, north-up, no 3D", () => {
    expect(resolveView(base.value, {})).toEqual({ pitch: 0, bearing: 0, buildings3d: false });
  });
  test("takes the preset's suggested camera", () => {
    expect(resolveView(base.value, preset3d)).toEqual({ pitch: 50, bearing: -20, buildings3d: true });
  });
  test("the request overrides the preset, also with 0 and false", () => {
    expect(resolveView({ ...base.value, pitch: 0, bearing: 10, buildings3d: false }, preset3d)).toEqual({
      pitch: 0, bearing: 10, buildings3d: false,
    });
  });
  test("a preset pitch out of range is clamped", () => {
    expect(resolveView(base.value, { render: { camera: { pitch: 85 } } }).pitch).toBe(60);
  });
});

describe("validateLand", () => {
  const landLimits = { ...limits, landMaxPlaces: 3 };
  const box = { west: 11.6, south: 66.268, east: 13.1, north: 66.632, width: 1600 };
  const error = (body: unknown) => {
    const r = validateLand(body, landLimits);
    return r.ok ? "" : r.error;
  };
  test("accepts the documented example, without lakes or places unless asked", () => {
    expect(validateLand(box, landLimits)).toEqual({ ok: true, value: { ...box, lakes: false, places: [] } });
    const r = validateLand({ ...box, lakes: true, places: [{ lat: 66.5, lng: 12, name: "dropped" }] }, landLimits);
    expect(r.ok && [r.value.lakes, r.value.places]).toEqual([true, [{ lat: 66.5, lng: 12 }]]);
    expect(validateLand({ ...box, lakes: null, places: null }, landLimits).ok).toBe(true);
  });
  test("the body is an object with four numbers and a width", () => {
    for (const body of [null, 1, "x"]) expect(error(body)).toBe("body must be a JSON object");
    for (const side of ["west", "south", "east", "north"]) {
      for (const bad of [undefined, null, "12", Number.NaN, 181, -181]) expect(error({ ...box, [side]: bad })).toStartWith(`${side} must be a number in [`);
    }
    for (const width of [undefined, "1600", 63, 2401, 100.5]) expect(error({ ...box, width })).toBe("width must be an integer in [64, 2400]");
  });
  test("a box that is turned round, empty or a sliver is refused", () => {
    expect(error({ ...box, west: 13.1, east: 11.6 })).toBe("west must be less than east");
    expect(error({ ...box, west: 13.1 })).toBe("west must be less than east");
    expect(error({ ...box, north: 66.268 })).toBe("south must be less than north");
    expect(error({ ...box, north: 66.27 })).toStartWith("the box is too flat");
  });
  test("lakes is a boolean", () => {
    expect(error({ ...box, lakes: "true" })).toBe("lakes must be a boolean");
    expect(error({ ...box, lakes: 1 })).toBe("lakes must be a boolean");
  });
  test("places are a short list of coordinates inside the box, corners included", () => {
    const at = (lat: unknown, lng: unknown) => error({ ...box, places: [{ lat: 66.5, lng: 12 }, { lat, lng }] });
    expect(at(66.632, 13.1)).toBe("");
    expect(at(66.7, 12)).toBe("places[1] is outside the box");
    expect(at(66.2, 12)).toBe("places[1] is outside the box");
    expect(at(66.5, 13.2)).toBe("places[1] is outside the box");
    expect(at(66.5, 11.5)).toBe("places[1] is outside the box");
    expect(at("66.5", 12)).toBe("places[1] must have lat and lng as numbers");
    expect(error({ ...box, places: [null] })).toBe("places[0] must have lat and lng as numbers");
    expect(error({ ...box, places: {} })).toBe("places must be a list of at most 3");
    expect(error({ ...box, places: Array(4).fill({ lat: 66.5, lng: 12 }) })).toBe("places must be a list of at most 3");
  });
});

test("normaliseQuery folds case, commas and whitespace", () => {
  expect(normaliseQuery("  Storgata 1,  Mo i Rana ")).toBe(normaliseQuery("storgata 1 mo i rana"));
});

test("attributionText reads our tile service's TileJSON attribution", () => {
  // Verbatim from gable-maps-tiles' /catalog (planetiler's OpenMapTiles profile via martin), 2026-11-08.
  const html = '<a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>';
  expect(attributionText(html)).toBe("© OpenMapTiles © OpenStreetMap contributors");
});
