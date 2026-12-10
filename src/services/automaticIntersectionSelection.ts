import type { Intersection } from "@/types/traffic";

export interface GeoPoint { lat: number; lng: number; }
export interface HeadingSample extends GeoPoint { heading: number | null; speedMps: number; }
export interface IntersectionCandidate {
  intersection: Intersection;
  distanceMeters: number;
  bearingDegrees: number;
  headingDeltaDegrees: number;
  isGroundTruthApproachMatch: boolean;
  matchedApproachDirection: import("@/types/traffic").ApproachDirection | null;
}
export interface SelectionMemory { lockedIntersectionId: string | null; }
export interface SelectionOptions {
  forwardConeDegrees?: number;
  acquireDistanceMeters?: number;
  releaseDistanceMeters?: number;
}

const radians = (degrees: number) => degrees * Math.PI / 180;
const degrees = (radiansValue: number) => (radiansValue * 180 / Math.PI + 360) % 360;

export function distanceBetweenMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function bearingBetweenDegrees(a: GeoPoint, b: GeoPoint): number {
  const lat1 = radians(a.lat);
  const lat2 = radians(b.lat);
  const dLng = radians(b.lng - a.lng);
  return degrees(Math.atan2(Math.sin(dLng) * Math.cos(lat2), Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng)));
}

export function angularDifferenceDegrees(a: number, b: number): number {
  return Math.abs(((a - b + 540) % 360) - 180);
}

/** Retains the last trustworthy heading while stopped or moving too slowly for GPS course to be stable. */
export function resolveStableHeading(sample: HeadingSample, previousHeading: number | null, minimumSpeedMps = 2.2): number | null {
  if (sample.speedMps >= minimumSpeedMps && sample.heading !== null && Number.isFinite(sample.heading)) return (sample.heading + 360) % 360;
  return previousHeading;
}

export function rankForwardIntersections(
  user: GeoPoint,
  heading: number | null,
  intersections: Intersection[],
  groundTruthApproachBearings: ReadonlyMap<string, Array<{ direction: import("@/types/traffic").ApproachDirection; bearing: number }>> = new Map(),
  options: SelectionOptions = {},
): IntersectionCandidate[] {
  const cone = options.forwardConeDegrees ?? 40;
  const candidates = intersections.map((intersection) => {
    const target = { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot };
    const distanceMeters = distanceBetweenMeters(user, target);
    const bearingDegrees = bearingBetweenDegrees(user, target);
    const headingDeltaDegrees = heading === null ? 180 : angularDifferenceDegrees(heading, bearingDegrees);
    const approaches = groundTruthApproachBearings.get(intersection.crsrdId) ?? [];
    const matchedApproach = heading === null ? undefined : approaches
      .map((approach) => ({ ...approach, delta: angularDifferenceDegrees(heading, approach.bearing) }))
      .filter((approach) => approach.delta <= cone)
      .sort((a, b) => a.delta - b.delta)[0];
    return { intersection, distanceMeters, bearingDegrees, headingDeltaDegrees, isGroundTruthApproachMatch: Boolean(matchedApproach), matchedApproachDirection: matchedApproach?.direction ?? null };
  });
  return candidates
    .filter((candidate) => candidate.distanceMeters <= (options.releaseDistanceMeters ?? 900))
    .sort((a, b) => {
      const aForward = heading === null || a.headingDeltaDegrees <= cone;
      const bForward = heading === null || b.headingDeltaDegrees <= cone;
      if (aForward !== bForward) return aForward ? -1 : 1;
      if (a.isGroundTruthApproachMatch !== b.isGroundTruthApproachMatch) return a.isGroundTruthApproachMatch ? -1 : 1;
      const aScore = a.distanceMeters + (heading === null ? 0 : a.headingDeltaDegrees * 8);
      const bScore = b.distanceMeters + (heading === null ? 0 : b.headingDeltaDegrees * 8);
      return aScore - bScore;
    });
}

/** Keeps the current selection until it exits the wider release radius (hysteresis). */
export function selectIntersectionWithHysteresis(
  candidates: IntersectionCandidate[],
  memory: SelectionMemory,
  options: SelectionOptions = {},
): IntersectionCandidate | null {
  const releaseDistance = options.releaseDistanceMeters ?? 900;
  const acquireDistance = options.acquireDistanceMeters ?? 500;
  const locked = memory.lockedIntersectionId
    ? candidates.find((candidate) => candidate.intersection.crsrdId === memory.lockedIntersectionId && candidate.distanceMeters <= releaseDistance)
    : undefined;
  if (locked) return locked;
  const next = candidates.find((candidate) => candidate.distanceMeters <= acquireDistance);
  memory.lockedIntersectionId = next?.intersection.crsrdId ?? null;
  return next ?? null;
}
