import { afterEach, expect, it, vi } from 'vitest';
import { optimizeRouteWithMottainai } from './mottainaiRouteOptimization';

afterEach(() => vi.unstubAllGlobals());

it('passes every ranked destination to the renderer, in the order reported to the caller', async () => {
  // Synthetic only. Exercise both real adapters, replacing only their HTTP transport.
  const start = { latitude: 10, longitude: 20 };
  const customers = [
    { id: 41, latitude: 11, longitude: 21 },
    { id: 42, latitude: 12, longitude: 22 },
    { id: 43, latitude: 13, longitude: 23 },
  ];
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ code: 'Ok', durations: [[30, 55, 10]], distances: [[850, 910, 490]] }))
    .mockResolvedValueOnce(Response.json({ paths: [{
      distance: 1350, time: 70000, points: { coordinates: [[20, 10], [23, 13], [21, 11], [22, 12]] },
    }] }));
  vi.stubGlobal('fetch', fetchMock);

  const result = await optimizeRouteWithMottainai({ startingPoint: start, customers });

  expect(result.optimizedOrder).toEqual([
    { customerId: 43, sequence: 1, duration: 10, distance: 490 },
    { customerId: 41, sequence: 2, duration: 30, distance: 850 },
    { customerId: 42, sequence: 3, duration: 55, distance: 910 },
  ]);
  expect(result.summary.customerCount).toBe(result.optimizedOrder.length);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const rendererRequest = fetchMock.mock.calls[1][1];
  expect(rendererRequest?.method).toBe('POST');
  expect(JSON.parse(String(rendererRequest?.body)).points).toEqual([[20, 10], [23, 13], [21, 11], [22, 12]]);
});
