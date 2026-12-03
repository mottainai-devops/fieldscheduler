import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { optimizeRouteWithOSRM } from "./osrmTableApi";

const startingPoint = { lat: 51.5, lng: -0.12 };
const customers = [
  { id: 901, latitude: 51.51, longitude: -0.11 },
  { id: 42, latitude: 51.52, longitude: -0.1 },
  { id: 807, latitude: 51.53, longitude: -0.09 },
  { id: 16, latitude: 51.54, longitude: -0.08 },
  { id: 305, latitude: 51.55, longitude: -0.07 },
];

// Deliberately unrelated to duration ordering, so shifting either matrix or
// sorting by distance cannot accidentally produce the expected customer pairs.
const distances = [1017, 2029, 3041, 4053, 5069];
const fetchMock = vi.fn<typeof fetch>();

function respondWithTable(durations: number[], tableDistances: number[]) {
  // sources=0&destinations=1;...;N returns ONE row with exactly N columns.
  // Column zero is the first requested customer, NOT an origin placeholder.
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        code: "Ok",
        durations: [durations],
        distances: [tableDistances],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  // Fail closed on unexpected calls: no test can reach a live routing service.
  fetchMock.mockRejectedValue(new Error("Unexpected OSRM fetch call"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("optimizeRouteWithOSRM destination-column contract", () => {
  it("requests the origin only as source zero and customers in input order as destinations 1 through 5", async () => {
    respondWithTable([48, 12, 36, 60, 3], distances);

    await optimizeRouteWithOSRM(startingPoint, customers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [request] = fetchMock.mock.calls[0]!;
    expect(typeof request).toBe("string");
    const url = new URL(String(request));
    expect(url.pathname).toBe(
      "/table/v1/driving/-0.12,51.5;-0.11,51.51;-0.1,51.52;-0.09,51.53;-0.08,51.54;-0.07,51.55",
    );
    expect(url.searchParams.getAll("sources")).toEqual(["0"]);
    expect(url.searchParams.getAll("destinations")).toEqual(["1;2;3;4;5"]);
    expect(url.searchParams.get("destinations")!.split(";")).not.toContain("0");
    expect(url.searchParams.get("annotations")).toBe("duration,distance");
  });

  it.each([
    {
      name: "the last input stop is fastest",
      durations: [48, 12, 36, 60, 3],
      expected: [
        { index: 5, customerId: 305, duration: 3, distance: 5069 },
        { index: 2, customerId: 42, duration: 12, distance: 2029 },
        { index: 3, customerId: 807, duration: 36, distance: 3041 },
        { index: 1, customerId: 901, duration: 48, distance: 1017 },
        { index: 4, customerId: 16, duration: 60, distance: 4053 },
      ],
    },
    {
      name: "the first input stop is fastest",
      durations: [2, 47, 13, 31, 59],
      expected: [
        { index: 1, customerId: 901, duration: 2, distance: 1017 },
        { index: 3, customerId: 807, duration: 13, distance: 3041 },
        { index: 4, customerId: 16, duration: 31, distance: 4053 },
        { index: 2, customerId: 42, duration: 47, distance: 2029 },
        { index: 5, customerId: 305, duration: 59, distance: 5069 },
      ],
    },
  ])("preserves all five customer mappings and original one-based indices when $name", async ({ durations, expected }) => {
    respondWithTable(durations, distances);

    const result = await optimizeRouteWithOSRM(startingPoint, customers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(5);
    expect(result.map(({ customerId }) => customerId).sort((a, b) => a - b))
      .toEqual([16, 42, 305, 807, 901]);
    // Explicit oracle: index is the original input position, not the sorted rank.
    expect(result).toEqual(expected);
  });

  it("maps a single selected destination from column zero to input index one", async () => {
    respondWithTable([17], [703]);

    const result = await optimizeRouteWithOSRM(startingPoint, [customers[0]!]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.searchParams.get("sources")).toBe("0");
    expect(url.searchParams.get("destinations")).toBe("1");
    expect(result).toEqual([
      { index: 1, customerId: 901, duration: 17, distance: 703 },
    ]);
  });

  it("keeps zero durations and distances and preserves input order among duration ties", async () => {
    respondWithTable([8, 0, 8, 0, 8], [0, 2029, 3041, 0, 5069]);

    const result = await optimizeRouteWithOSRM(startingPoint, customers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      { index: 2, customerId: 42, duration: 0, distance: 2029 },
      { index: 4, customerId: 16, duration: 0, distance: 0 },
      { index: 1, customerId: 901, duration: 8, distance: 0 },
      { index: 3, customerId: 807, duration: 8, distance: 3041 },
      { index: 5, customerId: 305, duration: 8, distance: 5069 },
    ]);
  });
});
