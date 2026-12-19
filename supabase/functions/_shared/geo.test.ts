import { describe, expect, it } from 'vitest';
import { estimatedLegs, haversineKm, legsFromMatrix, routeMatrixBody } from './geo';

describe('geo', () => {
  it('haversine ≈ 1.11 km per 0.01° latitude', () => {
    expect(haversineKm({ lat: -9.44, lng: 147.18 }, { lat: -9.45, lng: 147.18 })).toBeCloseTo(1.112, 2);
  });
  it('builds a depot matrix', () => {
    const b = routeMatrixBody({ lat: 1, lng: 2 }, { lat: 3, lng: 4 }, { lat: 5, lng: 6 });
    expect(b.origins).toHaveLength(3);
    expect(b.destinations[2].waypoint.location.latLng).toEqual({ latitude: 5, longitude: 6 });
  });
  it('reads the matrix diagonal', () => {
    const legs = legsFromMatrix([
      { originIndex: 0, destinationIndex: 0, distanceMeters: 12000, duration: '900s' },
      { originIndex: 1, destinationIndex: 1, distanceMeters: 40500, duration: '3300s' },
      { originIndex: 2, destinationIndex: 2, distanceMeters: 30000, duration: '2000s' },
      { originIndex: 0, destinationIndex: 1, distanceMeters: 99999 },
    ], true);
    expect(legs).toEqual({ tripKm: 40.5, tripMinutes: 55, pickupDeadheadKm: 12, returnKm: 30 });
  });
  it('fails when no route', () => {
    expect(() => legsFromMatrix([{ originIndex: 0, destinationIndex: 0, condition: 'ROUTE_NOT_FOUND' }], false)).toThrow();
  });
  it('estimates with a road factor', () => {
    const l = estimatedLegs({ lat: -9.44, lng: 147.18 }, { lat: -9.45, lng: 147.18 }, null, 1.4);
    expect(l.tripKm).toBeCloseTo(1.557, 2);
    expect(l.pickupDeadheadKm).toBe(0);
  });
});

import { parseTripRoute, tripRouteBody } from './geo';
describe('trip route', () => {
  it('builds a computeRoutes body', () => {
    expect(tripRouteBody({ lat: 1, lng: 2 }, { lat: 3, lng: 4 }).destination.location.latLng).toEqual({ latitude: 3, longitude: 4 });
  });
  it('parses distance, time and road shape', () => {
    expect(parseTripRoute({ routes: [{ distanceMeters: 8400, duration: '960s', polyline: { encodedPolyline: 'abc' } }] }))
      .toEqual({ km: 8.4, minutes: 16, polyline: 'abc' });
  });
  it('fails without a route', () => { expect(() => parseTripRoute({ routes: [] })).toThrow(); });
});

import { driversToPickupBody, pickupLegsFromMatrix } from './geo';
describe('driver pickup matrix', () => {
  it('builds one origin per driver and one destination', () => {
    const b = driversToPickupBody([{ lat: -9.4, lng: 147.1 }, { lat: -9.5, lng: 147.2 }], { lat: -9.44, lng: 147.18 });
    expect(b.origins).toHaveLength(2);
    expect(b.destinations).toHaveLength(1);
  });
  it('maps elements back to drivers and skips missing routes', () => {
    const legs = pickupLegsFromMatrix([
      { originIndex: 1, destinationIndex: 0, distanceMeters: 2500, duration: '420s' },
      { originIndex: 0, destinationIndex: 0, condition: 'ROUTE_NOT_FOUND' },
    ], 2);
    expect(legs[0]).toBeNull();
    expect(legs[1]).toEqual({ km: 2.5, minutes: 7 });
  });
});

import { routeCacheKey } from './geo';
describe('route cache key', () => {
  it('treats pins within ~10 m as the same trip', () => {
    expect(routeCacheKey({ lat: -9.44291, lng: 147.17952 }, { lat: -9.47, lng: 147.2 }, null))
      .toBe(routeCacheKey({ lat: -9.44288, lng: 147.17949 }, { lat: -9.47002, lng: 147.20001 }, null));
  });
  it('separates different trips and depots', () => {
    const a = { lat: -9.4429, lng: 147.1795 }, b = { lat: -9.47, lng: 147.2 };
    expect(routeCacheKey(a, b, null)).not.toBe(routeCacheKey(b, a, null));
    expect(routeCacheKey(a, b, null)).not.toBe(routeCacheKey(a, b, { lat: -9.4, lng: 147.1 }));
  });
});
