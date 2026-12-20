import type { ApproachDirection, Intersection } from "@/types/traffic";

export interface GeoPoint { lat: number; lng: number; }
export interface HeadingSample extends GeoPoint { heading: number | null; speedMps: number; }
export interface IntersectionCandidate {
  intersection: Intersection;
  distanceMeters: number;
  bearingDegrees: number;
  headingDeltaDegrees: number;
  crossTrackDistanceMeters: number;
  alongTrackDistanceMeters: number;
  isGroundTruthApproachMatch: boolean;
  matchedApproachDirection: ApproachDirection | null;
}
export interface SelectionMemory {
  lockedIntersectionId: string | null;
  lockedCandidate?: IntersectionCandidate | null;
  lastUserPosition?: GeoPoint | null;
}
export interface SelectionOptions {
  forwardConeDegrees?: number;
  acquireDistanceMeters?: number;
  releaseDistanceMeters?: number;
  maxCrossTrackDistanceMeters?: number;
  approachMatchDegrees?: number;
  passedCenterDistanceMeters?: number;
  includeUnmatchedApproaches?: boolean;
}

const radians = (value: number) => value * Math.PI / 180;
const degrees = (value: number) => (value * 180 / Math.PI + 360) % 360;
const COMPASS_BEARINGS: Record<ApproachDirection, number> = {
  North: 0, NorthEast: 45, East: 90, SouthEast: 135,
  South: 180, SouthWest: 225, West: 270, NorthWest: 315,
};

export function distanceBetweenMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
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

/** Under 5 km/h, keep the last trustworthy travel vector unchanged. */
export function resolveStableHeading(sample: HeadingSample, previousHeading: number | null, minimumSpeedMps = 15 / 3.6): number | null {
  if (sample.speedMps >= minimumSpeedMps && sample.heading !== null && Number.isFinite(sample.heading)) return (sample.heading + 360) % 360;
  return previousHeading;
}

type ApproachBearing = { direction: ApproachDirection; bearing: number };

export function matchApproach(
  intersection: Intersection,
  heading: number,
  groundTruthApproaches: ApproachBearing[],
  tolerance: number,
): { direction: ApproachDirection; delta: number; groundTruth: boolean } | null {
  const groundTruthMatches = groundTruthApproaches
    // Ground Truth road bearings point outward from the junction; invert to get inbound travel.
    .map((approach) => ({ ...approach, inboundBearing: (approach.bearing + 180) % 360, delta: angularDifferenceDegrees(heading, (approach.bearing + 180) % 360) }))
    .filter((approach) => approach.delta <= tolerance)
    .sort((a, b) => a.delta - b.delta);
  if (groundTruthMatches.length) return { direction: groundTruthMatches[0].direction, delta: groundTruthMatches[0].delta, groundTruth: true };

  const signalDirections = [...new Set(intersection.signals.map((signal) => signal.direction))];
  const signalMatches = signalDirections
    .map((direction) => ({ direction, inboundBearing: (COMPASS_BEARINGS[direction] + 180) % 360, delta: angularDifferenceDegrees(heading, (COMPASS_BEARINGS[direction] + 180) % 360) }))
    .filter((approach) => approach.delta <= tolerance)
    .sort((a, b) => a.delta - b.delta);
  return signalMatches.length ? { direction: signalMatches[0].direction, delta: signalMatches[0].delta, groundTruth: false } : null;
}

/**
 * Three-stage route extraction:
 * 1) signed cross-track corridor (20 m by default),
 * 2) inbound approach bearing match (±25° by default),
 * 3) distance ordering for the forward route.
 */
export function rankForwardIntersections(
  user: GeoPoint,
  heading: number | null,
  intersections: Intersection[],
  groundTruthApproachBearings: ReadonlyMap<string, ApproachBearing[]> = new Map(),
  options: SelectionOptions = {},
): IntersectionCandidate[] {
  const maxCrossTrack = options.maxCrossTrackDistanceMeters ?? 20;
  const approachTolerance = options.approachMatchDegrees ?? 25;
  const maxDistance = options.releaseDistanceMeters ?? 1_000;
  const forwardCone = options.forwardConeDegrees ?? 25;

  // A stopped first fix has no travel vector: expose only the nearest nearby candidate temporarily.
  if (heading === null || !Number.isFinite(heading)) {
    const nearest = intersections.map((intersection) => {
      const target = { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot };
      const distanceMeters = distanceBetweenMeters(user, target);
      const bearingDegrees = bearingBetweenDegrees(user, target);
      // With no GPS heading yet, use the user-to-junction bearing as a temporary
      // approach vector and match it against the actual signal/GT approaches.
      const matched = matchApproach(
        intersection,
        bearingDegrees,
        groundTruthApproachBearings.get(intersection.crsrdId) ?? [],
        approachTolerance,
      );
      return {
        intersection, distanceMeters, bearingDegrees,
        headingDeltaDegrees: matched?.delta ?? 180, crossTrackDistanceMeters: distanceMeters,
        alongTrackDistanceMeters: 0, isGroundTruthApproachMatch: matched?.groundTruth ?? false,
        matchedApproachDirection: matched?.direction ?? null,
      };
    }).filter((candidate) => candidate.distanceMeters <= (options.acquireDistanceMeters ?? 500))
      .sort((a, b) => a.distanceMeters - b.distanceMeters);
    return nearest.slice(0, 1);
  }

  return intersections.flatMap((intersection) => {
    const target = { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot };
    const distanceMeters = distanceBetweenMeters(user, target);
    if (distanceMeters > maxDistance) return [];
    const bearingDegrees = bearingBetweenDegrees(user, target);
    const deltaRadians = radians(angularDifferenceSigned(heading, bearingDegrees));
    const alongTrackDistanceMeters = distanceMeters * Math.cos(deltaRadians);
    const crossTrackDistanceMeters = Math.abs(distanceMeters * Math.sin(deltaRadians));
    // Do not admit a junction already behind the vehicle into the forward route.
    if (alongTrackDistanceMeters < 0 || crossTrackDistanceMeters > maxCrossTrack || angularDifferenceDegrees(heading, bearingDegrees) > forwardCone) return [];
    const matched = matchApproach(intersection, heading, groundTruthApproachBearings.get(intersection.crsrdId) ?? [], approachTolerance);
    // Route discovery is geometry-first: missing signal/approach matches never hide a junction on the road.
    return [{
      intersection, distanceMeters, bearingDegrees,
      headingDeltaDegrees: angularDifferenceDegrees(heading, bearingDegrees),
      crossTrackDistanceMeters, alongTrackDistanceMeters,
      isGroundTruthApproachMatch: matched?.groundTruth ?? false,
      matchedApproachDirection: matched?.direction ?? null,
    }];
  }).sort((a, b) => a.alongTrackDistanceMeters - b.alongTrackDistanceMeters || a.distanceMeters - b.distanceMeters);
}

function angularDifferenceSigned(a: number, b: number): number {
  return ((b - a + 540) % 360) - 180;
}

/** Keep a locked junction until it is at least 25 m behind the user's travel vector. */
export function selectIntersectionWithHysteresis(
  candidates: IntersectionCandidate[],
  memory: SelectionMemory,
  user?: GeoPoint,
  heading: number | null = null,
  options: SelectionOptions = {},
): IntersectionCandidate | null {
  const locked = memory.lockedCandidate ?? candidates.find((candidate) => candidate.intersection.crsrdId === memory.lockedIntersectionId) ?? null;
  if (locked && user && heading !== null) {
    const target = { lat: locked.intersection.mapCtptIntLat, lng: locked.intersection.mapCtptIntLot };
    // Use the current signed along-track position. Requiring the immediately previous
    // 200 ms sample to be ahead of the center makes a 25 m release impossible at normal
    // speeds; the previous sample will already be behind the center long before -25 m.
    const currentAlongTrack = distanceBetweenMeters(user, target) * Math.cos(radians(((bearingBetweenDegrees(user, target) - heading + 540) % 360) - 180));
    const crossedAndCleared = currentAlongTrack <= -(options.passedCenterDistanceMeters ?? 25);
    memory.lastUserPosition = user;
    if (!crossedAndCleared) {
      const refreshed = candidates.find((candidate) => candidate.intersection.crsrdId === locked.intersection.crsrdId);
      memory.lockedCandidate = refreshed ?? locked;
      return memory.lockedCandidate;
    }
    memory.lockedIntersectionId = null;
    memory.lockedCandidate = null;
  } else if (locked && (!user || heading === null)) {
    return locked;
  }

  if (heading === null) return candidates[0] ?? null;
  const next = candidates.find((candidate) => candidate.distanceMeters <= (options.acquireDistanceMeters ?? 500)) ?? null;
  memory.lockedIntersectionId = next?.intersection.crsrdId ?? null;
  memory.lockedCandidate = next;
  memory.lastUserPosition = user ?? null;
  return next;
}


export interface RouteIntersectionCandidate extends IntersectionCandidate {
  routeDistanceMeters: number;
}

/** Project junction centers onto Kakao road geometry and order them by route distance. */
export function projectIntersectionsOntoRoute(
  route: GeoPoint[],
  user: GeoPoint,
  intersections: Intersection[],
  groundTruthApproachBearings: ReadonlyMap<string, ApproachBearing[]> = new Map(),
  maxCrossTrackMeters = 20,
  userHeading?: number | null,
  maxRouteDistanceMeters = 1_500,
): RouteIntersectionCandidate[] {
  if (route.length < 2) return [];
  const segments: Array<{ a: GeoPoint; b: GeoPoint; length: number; start: number; heading: number }> = [];
  let cumulative = 0;
  for (let i = 0; i < route.length - 1; i += 1) {
    const a = route[i], b = route[i + 1], length = distanceBetweenMeters(a, b);
    if (length < 0.5) continue;
    segments.push({ a, b, length, start: cumulative, heading: bearingBetweenDegrees(a, b) });
    cumulative += length;
  }
  if (!segments.length) return [];
  // Determine current progress on the old route so intersections already passed
  // cannot remain the first-ranked candidate until the next 15 s route refresh.
  let userRouteProgress = 0;
  let nearestUserCrossTrack = Number.POSITIVE_INFINITY;
  let routeHeadingAtUser: number | null = null;
  for (const segment of segments) {
    const meanLat = radians((segment.a.lat + segment.b.lat + user.lat) / 3);
    const mx = 111_320 * Math.max(0.01, Math.cos(meanLat)), my = 111_320;
    const bx = (segment.b.lng - segment.a.lng) * mx, by = (segment.b.lat - segment.a.lat) * my;
    const px = (user.lng - segment.a.lng) * mx, py = (user.lat - segment.a.lat) * my;
    const denominator = bx * bx + by * by;
    if (denominator <= 0) continue;
    const t = Math.max(0, Math.min(1, (px * bx + py * by) / denominator));
    const crossTrack = Math.hypot(px - t * bx, py - t * by);
    if (crossTrack < nearestUserCrossTrack) {
      nearestUserCrossTrack = crossTrack;
      userRouteProgress = segment.start + t * segment.length;
      routeHeadingAtUser = segment.heading;
    }
  }
  const candidates: RouteIntersectionCandidate[] = [];
  for (const intersection of intersections) {
    const target = { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot };
    let best: { crossTrack: number; routeDistance: number; heading: number } | null = null;
    for (const segment of segments) {
      const referenceHeading = userHeading !== null && userHeading !== undefined ? userHeading : routeHeadingAtUser;
      if (referenceHeading !== null && referenceHeading !== undefined && angularDifferenceDegrees(referenceHeading, segment.heading) > 30) continue;
      const meanLat = radians((segment.a.lat + segment.b.lat + target.lat) / 3);
      const mx = 111_320 * Math.max(0.01, Math.cos(meanLat)), my = 111_320;
      const bx = (segment.b.lng - segment.a.lng) * mx, by = (segment.b.lat - segment.a.lat) * my;
      const px = (target.lng - segment.a.lng) * mx, py = (target.lat - segment.a.lat) * my;
      const denominator = bx * bx + by * by;
      if (denominator <= 0) continue;
      const t = Math.max(0, Math.min(1, (px * bx + py * by) / denominator));
      const crossTrack = Math.hypot(px - t * bx, py - t * by);
      if (!best || crossTrack < best.crossTrack) best = { crossTrack, routeDistance: segment.start + t * segment.length, heading: segment.heading };
    }
    if (!best || best.crossTrack > maxCrossTrackMeters || best.routeDistance < userRouteProgress - 10 || best.routeDistance - userRouteProgress > maxRouteDistanceMeters) continue;
    const referenceHeading = userHeading !== null && userHeading !== undefined ? userHeading : routeHeadingAtUser;
    if (referenceHeading !== null && referenceHeading !== undefined && angularDifferenceDegrees(referenceHeading, best.heading) > 30) continue;
    const matched = matchApproach(intersection, best.heading, groundTruthApproachBearings.get(intersection.crsrdId) ?? [], 25);
    const distanceMeters = distanceBetweenMeters(user, target);
    candidates.push({
      intersection, distanceMeters: Math.max(0, best.routeDistance - userRouteProgress), bearingDegrees: bearingBetweenDegrees(user, target),
      headingDeltaDegrees: angularDifferenceDegrees(best.heading, bearingBetweenDegrees(user, target)),
      crossTrackDistanceMeters: best.crossTrack, alongTrackDistanceMeters: best.routeDistance,
      isGroundTruthApproachMatch: matched?.groundTruth ?? false,
      matchedApproachDirection: matched?.direction ?? null, routeDistanceMeters: best.routeDistance,
    });
  }
  return candidates.sort((a, b) => a.routeDistanceMeters - b.routeDistanceMeters);
}

/** Minimum horizontal distance from a GPS point to a road polyline. */
export function distanceToPolylineMeters(point: GeoPoint, route: GeoPoint[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < route.length - 1; i += 1) {
    const a = route[i], b = route[i + 1];
    const meanLat = radians((a.lat + b.lat + point.lat) / 3);
    const mx = 111_320 * Math.max(0.01, Math.cos(meanLat)), my = 111_320;
    const bx = (b.lng - a.lng) * mx, by = (b.lat - a.lat) * my;
    const px = (point.lng - a.lng) * mx, py = (point.lat - a.lat) * my;
    const denominator = bx * bx + by * by;
    const t = denominator <= 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / denominator));
    best = Math.min(best, Math.hypot(px - t * bx, py - t * by));
  }
  return best;
}
