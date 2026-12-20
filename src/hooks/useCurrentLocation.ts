/**
 * Browser geolocation plus server-side nearest-intersection lookup.
 * Coordinates are used transiently for lookup and are not persisted by this hook.
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { DEFAULT_TRAFFIC_REGION, TRAFFIC_REGIONS, isTrafficRegionAvailable, type TrafficRegionId } from "@/data/regions";

export type LocationError =
  | "permission_denied"
  | "position_unavailable"
  | "timeout"
  | "unsupported"
  | "nearest_lookup_failed"
  | "location_accuracy_low"
  | "region_unavailable";

export interface GeoCoords { lat: number; lng: number; accuracy: number; heading: number | null; speedMps: number; }
export interface NearestIntersection { crsrdId: string; crsrdNm: string; lat: number; lng: number; distanceMeters: number; }
export interface UseCurrentLocationResult {
  getLocation: () => void;
  loading: boolean;
  error: LocationError | null;
  location: GeoCoords | null;
  nearestIntersection: NearestIntersection | null;
}

const NEAREST_LOOKUP_INTERVAL_MS = 5000;
const NEAREST_LOOKUP_MIN_MOVE_METERS = 25;
const MAX_USABLE_ACCURACY_METERS = 150;

function distanceMeters(a: GeoCoords, b: GeoCoords): number {
  const earthRadius = 6371000;
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return earthRadius * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

async function findNearestIntersection(coords: GeoCoords, signal: AbortSignal): Promise<NearestIntersection | null> {
  const storedRegion = window.localStorage.getItem("signalnow-region");
  const regionId = storedRegion && Object.prototype.hasOwnProperty.call(TRAFFIC_REGIONS, storedRegion) ? storedRegion as TrafficRegionId : DEFAULT_TRAFFIC_REGION;
  if (!isTrafficRegionAvailable(regionId)) throw new Error("Selected traffic region is not verified");
  const stdgCd = TRAFFIC_REGIONS[regionId].stdgCd;
  const params = new URLSearchParams({ lat: String(coords.lat), lng: String(coords.lng), accuracy: String(coords.accuracy), stdgCd });
  const response = await fetch(`/api/location/nearest?${params.toString()}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`Nearest intersection API ${response.status}`);
  const payload = await response.json() as { found?: boolean; reason?: string; distanceMeters?: number; intersection?: { crsrdId?: string; crsrdNm?: string; lat?: number; lng?: number } };
  if (!payload.found || !payload.intersection?.crsrdId) return null;
  const lat = Number(payload.intersection.lat);
  const lng = Number(payload.intersection.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    crsrdId: String(payload.intersection.crsrdId),
    crsrdNm: String(payload.intersection.crsrdNm ?? ""),
    lat,
    lng,
    distanceMeters: Number(payload.distanceMeters ?? distanceMeters(coords, { lat, lng, accuracy: coords.accuracy, heading: coords.heading, speedMps: coords.speedMps })),
  };
}

export function useCurrentLocation(): UseCurrentLocationResult {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LocationError | null>(null);
  const [location, setLocation] = useState<GeoCoords | null>(null);
  const [nearestIntersection, setNearestIntersection] = useState<NearestIntersection | null>(null);
  const watchIdRef = useRef<number | null>(null);
  const nearestRequestRef = useRef<AbortController | null>(null);
  const lastNearestLookupAtRef = useRef(0);
  const lastNearestLookupLocationRef = useRef<GeoCoords | null>(null);
  const previousSpeedFixRef = useRef<{ lat: number; lng: number; timestamp: number; accuracy: number } | null>(null);
  const smoothedSpeedMpsRef = useRef(0);
  const lastMovingHeadingRef = useRef<number | null>(null);

  const lookupNearest = useCallback((coords: GeoCoords) => {
    const now = Date.now();
    const previous = lastNearestLookupLocationRef.current;
    if (now - lastNearestLookupAtRef.current < NEAREST_LOOKUP_INTERVAL_MS) return;
    if (previous && distanceMeters(previous, coords) < NEAREST_LOOKUP_MIN_MOVE_METERS) return;
    if (!Number.isFinite(coords.accuracy) || coords.accuracy > MAX_USABLE_ACCURACY_METERS) {
      nearestRequestRef.current?.abort();
      nearestRequestRef.current = null;
      setNearestIntersection(null);
      setError("location_accuracy_low");
      return;
    }

    lastNearestLookupAtRef.current = now;
    lastNearestLookupLocationRef.current = coords;
    nearestRequestRef.current?.abort();
    const controller = new AbortController();
    nearestRequestRef.current = controller;

    void findNearestIntersection(coords, controller.signal)
      .then((nearest) => {
        if (controller.signal.aborted) return;
        setNearestIntersection(nearest);
        if (nearest) setError(null);
        else setError(null);
      })
      .catch((requestError) => {
        if (!controller.signal.aborted) {
          console.warn("[SignalNow] nearest intersection lookup failed", requestError);
          setNearestIntersection(null);
          setError("nearest_lookup_failed");
        }
      });
  }, []);

  const stopWatching = useCallback(() => {
    if (watchIdRef.current !== null && navigator?.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    nearestRequestRef.current?.abort();
    nearestRequestRef.current = null;
  }, []);

  const getLocation = useCallback(() => {
    if (!navigator?.geolocation) {
      setLocation(null);
      setNearestIntersection(null);
      setError("unsupported");
      return;
    }

    setLoading(true);
    setError(null);
    setLocation(null);
    setNearestIntersection(null);

    const handleSuccess = (pos: GeolocationPosition) => {
      const accuracy = Number(pos.coords.accuracy);
      const timestamp = Number.isFinite(pos.timestamp) && pos.timestamp > 0 ? pos.timestamp : Date.now();
      const previousFix = previousSpeedFixRef.current;
      const elapsedSeconds = previousFix ? (timestamp - previousFix.timestamp) / 1000 : 0;
      const derivedSpeedMps = previousFix && elapsedSeconds >= 0.5 && elapsedSeconds <= 10 && accuracy <= 30 && previousFix.accuracy <= 30
        ? distanceMeters({ ...previousFix, heading: null, speedMps: 0 }, { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy, heading: null, speedMps: 0 }) / elapsedSeconds
        : null;
      previousSpeedFixRef.current = { lat: pos.coords.latitude, lng: pos.coords.longitude, timestamp, accuracy };
      const rawSpeedMps = pos.coords.speed;
      const gpsSpeedMps = typeof rawSpeedMps === "number" && Number.isFinite(rawSpeedMps) && rawSpeedMps >= 0 && rawSpeedMps <= 70 ? rawSpeedMps : null;
      const validDerived = derivedSpeedMps !== null && Number.isFinite(derivedSpeedMps) && derivedSpeedMps <= 70 ? derivedSpeedMps : null;
      const fusedSpeed = gpsSpeedMps !== null && validDerived !== null
        ? (Math.abs(gpsSpeedMps - validDerived) <= 8 ? (gpsSpeedMps + validDerived) / 2 : validDerived)
        : validDerived ?? gpsSpeedMps ?? smoothedSpeedMpsRef.current;
      const safeSpeedMps = fusedSpeed * 3.6 < 3 ? 0 : smoothedSpeedMpsRef.current === 0 ? fusedSpeed : smoothedSpeedMpsRef.current + 0.35 * (fusedSpeed - smoothedSpeedMpsRef.current);
      smoothedSpeedMpsRef.current = safeSpeedMps;
      const rawHeading = Number.isFinite(pos.coords.heading ?? NaN) ? Number(pos.coords.heading) : null;
      if (safeSpeedMps >= 15 / 3.6 && rawHeading !== null) lastMovingHeadingRef.current = (rawHeading + 360) % 360;
      const coords: GeoCoords = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: Number.isFinite(accuracy) ? accuracy : Number.POSITIVE_INFINITY,
        heading: safeSpeedMps < 15 / 3.6 ? lastMovingHeadingRef.current : rawHeading,
        speedMps: safeSpeedMps,
      };
      setLocation(coords);
      setLoading(false);
      setError(coords.accuracy <= MAX_USABLE_ACCURACY_METERS ? null : "location_accuracy_low");
      lookupNearest(coords);
    };

    const handleError = (err: GeolocationPositionError) => {
      setLoading(false);
      setLocation(null);
      setNearestIntersection(null);
      if (err.code === 1) setError("permission_denied");
      else if (err.code === 2) setError("position_unavailable");
      else if (err.code === 3) setError("timeout");
      else setError("position_unavailable");
    };

    stopWatching();
    lastNearestLookupAtRef.current = 0;
    lastNearestLookupLocationRef.current = null;
    previousSpeedFixRef.current = null;
    smoothedSpeedMpsRef.current = 0;
    lastMovingHeadingRef.current = null;
    watchIdRef.current = navigator.geolocation.watchPosition(handleSuccess, handleError, {
      timeout: 10_000,
      maximumAge: 5_000,
      enableHighAccuracy: true,
    });
  }, [lookupNearest, stopWatching]);

  useEffect(() => stopWatching, [stopWatching]);

  return { getLocation, loading, error, location, nearestIntersection };
}
