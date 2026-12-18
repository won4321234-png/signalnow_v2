import type {
  ApproachDirection,
  Intersection,
  IntersectionListResult,
  MovementType,
  SignalPhaseState,
  TrafficMarkerData,
  TrafficSignal,
} from "@/types/traffic";
import {
  fetchTrafficMapInfo,
  fetchTrafficSignalInfo,
  type KlidIntersectionRecord,
  type KlidSignalRecord,
} from "@/services/trafficApi";

const SEOUL_STDG_CD = "1100000000";
const INTERSECTION_PAGE_ROWS = 100;
const SIGNAL_PAGE_ROWS = 100;
const DEV_LOG_PREFIX = "[SignalNow]";

interface IntersectionSeed {
  stdgCd?: string;
  lclgvNm?: string;
  crsrdId: string;
  crsrdNm: string;
  crsrdEngNm?: string;
  mapCtptIntLat: number;
  mapCtptIntLot: number;
  laneWdth?: string;
  lmtSpdTypeNm?: string;
  lmtSpd?: string;
  regDt?: string;
  totDt?: string;
}

interface LoaderOptions {
  onBatch?: (intersections: Intersection[]) => void;
  signalEnabled?: boolean;
}

const intersectionPageCache = new Map<number, KlidIntersectionRecord[]>();
const intersectionCache = new Map<string, Intersection>();
const signalCache = new Map<string, TrafficSignal[]>();
const signalPromiseCache = new Map<string, Promise<TrafficSignal[]>>();

let intersectionLoadPromise: Promise<Intersection[]> | null = null;
let intersectionBackgroundPromise: Promise<void> | null = null;

function getServiceKey(): string {
  // Public bundles must never contain the government API credential.
  return "server-proxy";
}

function logDev(message: string, ...args: unknown[]): void {
  if (import.meta.env.DEV) {
    console.log(`${DEV_LOG_PREFIX} ${message}`, ...args);
  }
}

function toNumber(value: string | number | undefined): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// KLID uses out-of-range sentinel values (including 250/255) for unavailable
// countdowns. Never coerce missing or malformed values to a visible zero.
function toRemainingSeconds(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value.trim()))) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= 0 && parsed < 250 && parsed <= 180 ? parsed : undefined;
}
function normalizeState(value: unknown): SignalPhaseState {
  const text = String(value ?? "").toLowerCase();
  if (text.includes("yellow") || text.includes("clearance") || text.includes("amber") || text.includes("황색")) {
    return "protected-clearance";
  }
  if (text.includes("green") || text.includes("allowed") || text.includes("go") || text.includes("녹색")) {
    return "protected-Movement-Allowed";
  }
  return "stop-And-Remain";
}

function normalizeIntersection(record: KlidIntersectionRecord): IntersectionSeed | null {
  if (!record.crsrdId || !record.crsrdNm) return null;

  const mapCtptIntLat = toNumber(record.mapCtptIntLat);
  const mapCtptIntLot = toNumber(record.mapCtptIntLot);
  if (!mapCtptIntLat || !mapCtptIntLot) return null;

  return {
    stdgCd: record.stdgCd,
    lclgvNm: record.lclgvNm,
    crsrdId: record.crsrdId,
    crsrdNm: record.crsrdNm,
    crsrdEngNm: record.crsrdEngNm,
    mapCtptIntLat,
    mapCtptIntLot,
    laneWdth: record.laneWdth,
    lmtSpdTypeNm: record.lmtSpdTypeNm,
    lmtSpd: record.lmtSpd,
    regDt: record.regDt,
    totDt: record.totDt,
  };
}

function extractDirectionalSignals(record: KlidSignalRecord): TrafficSignal[] {
  const entries: Array<
    [ApproachDirection, Partial<Record<MovementType, { remainingSeconds: number | undefined; state: SignalPhaseState }>>]
  > = [
    ["North", {
      Bus: { remainingSeconds: toRemainingSeconds(record.ntBssgRmndCs), state: normalizeState(record.ntBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.ntBcsgRmndCs), state: normalizeState(record.ntBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.ntLtsgRmndCs), state: normalizeState(record.ntLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.ntPdsgRmndCs), state: normalizeState(record.ntPdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.ntStsgRmndCs), state: normalizeState(record.ntStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.ntUtsgRmndCs), state: normalizeState(record.ntUtsgSttsNm) },
    }],
    ["East", {
      Bus: { remainingSeconds: toRemainingSeconds(record.etBssgRmndCs), state: normalizeState(record.etBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.etBcsgRmndCs), state: normalizeState(record.etBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.etLtsgRmndCs), state: normalizeState(record.etLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.etPdsgRmndCs), state: normalizeState(record.etPdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.etStsgRmndCs), state: normalizeState(record.etStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.etUtsgRmndCs), state: normalizeState(record.etUtsgSttsNm) },
    }],
    ["South", {
      Bus: { remainingSeconds: toRemainingSeconds(record.stBssgRmndCs), state: normalizeState(record.stBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.stBcsgRmndCs), state: normalizeState(record.stBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.stLtsgRmndCs), state: normalizeState(record.stLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.stPdsgRmndCs), state: normalizeState(record.stPdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.stStsgRmndCs), state: normalizeState(record.stStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.stUtsgRmndCs), state: normalizeState(record.stUtsgSttsNm) },
    }],
    ["West", {
      Bus: { remainingSeconds: toRemainingSeconds(record.wtBssgRmndCs), state: normalizeState(record.wtBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.wtBcsgRmndCs), state: normalizeState(record.wtBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.wtLtsgRmndCs), state: normalizeState(record.wtLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.wtPdsgRmndCs), state: normalizeState(record.wtPdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.wtStsgRmndCs), state: normalizeState(record.wtStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.wtUtsgRmndCs), state: normalizeState(record.wtUtsgSttsNm) },
    }],
    ["NorthEast", {
      Bus: { remainingSeconds: toRemainingSeconds(record.neBssgRmndCs), state: normalizeState(record.neBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.neBcsgRmndCs), state: normalizeState(record.neBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.neLtsgRmndCs), state: normalizeState(record.neLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.nePdsgRmndCs), state: normalizeState(record.nePdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.neStsgRmndCs), state: normalizeState(record.neStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.neUtsgRmndCs), state: normalizeState(record.neUtsgSttsNm) },
    }],
    ["SouthEast", {
      Bus: { remainingSeconds: toRemainingSeconds(record.seBssgRmndCs), state: normalizeState(record.seBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.seBcsgRmndCs), state: normalizeState(record.seBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.seLtsgRmndCs), state: normalizeState(record.seLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.sePdsgRmndCs), state: normalizeState(record.sePdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.seStsgRmndCs), state: normalizeState(record.seStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.seUtsgRmndCs), state: normalizeState(record.seUtsgSttsNm) },
    }],
    ["SouthWest", {
      Bus: { remainingSeconds: toRemainingSeconds(record.swBssgRmndCs), state: normalizeState(record.swBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.swBcsgRmndCs), state: normalizeState(record.swBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.swLtsgRmndCs), state: normalizeState(record.swLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.swPdsgRmndCs), state: normalizeState(record.swPdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.swStsgRmndCs), state: normalizeState(record.swStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.swUtsgRmndCs), state: normalizeState(record.swUtsgSttsNm) },
    }],
    ["NorthWest", {
      Bus: { remainingSeconds: toRemainingSeconds(record.nwBssgRmndCs), state: normalizeState(record.nwBssgSttsNm) },
      Bicycle: { remainingSeconds: toRemainingSeconds(record.nwBcsgRmndCs), state: normalizeState(record.nwBcsgSttsNm) },
      "Left Turn": { remainingSeconds: toRemainingSeconds(record.nwLtsgRmndCs), state: normalizeState(record.nwLtsgSttsNm) },
      Pedestrian: { remainingSeconds: toRemainingSeconds(record.nwPdsgRmndCs), state: normalizeState(record.nwPdsgSttsNm) },
      Straight: { remainingSeconds: toRemainingSeconds(record.nwStsgRmndCs), state: normalizeState(record.nwStsgSttsNm) },
      "U Turn": { remainingSeconds: toRemainingSeconds(record.nwUtsgRmndCs), state: normalizeState(record.nwUtsgSttsNm) },
    }],
  ];

  const signals: TrafficSignal[] = [];
  for (const [direction, movements] of entries) {
    for (const [movement, data] of Object.entries(movements) as Array<
      [MovementType, { remainingSeconds: number | undefined; state: SignalPhaseState } | undefined]
    >) {
      if (!data) continue;
      signals.push({
        direction,
        movement,
        state: data.state,
        remainingSeconds: data.remainingSeconds,
      });
    }
  }
  return signals;
}

function toMarker(intersection: Intersection): TrafficMarkerData {
  return {
    intersectionId: intersection.crsrdId,
    position: { x: intersection.mapCtptIntLot, y: intersection.mapCtptIntLat },
  };
}

async function fetchIntersectionPage(pageNo: number): Promise<IntersectionSeed[]> {
  const cached = intersectionPageCache.get(pageNo);
  if (cached) {
    const normalized = cached.map(normalizeIntersection).filter((item): item is IntersectionSeed => item !== null);
    if (import.meta.env.DEV) {
      console.log(`${DEV_LOG_PREFIX} 교차로 페이지 캐시`, { pageNo, rawCount: cached.length, normalizedCount: normalized.length });
    }
    return normalized;
  }

  const page = await fetchTrafficMapInfo({
    serviceKey: getServiceKey(),
    stdgCd: SEOUL_STDG_CD,
    pageNo,
    numOfRows: INTERSECTION_PAGE_ROWS,
  });
  intersectionPageCache.set(pageNo, page.items.filter((item): item is KlidIntersectionRecord => Boolean(item)));
  const normalized = page.items.map(normalizeIntersection).filter((item): item is IntersectionSeed => item !== null);
  if (import.meta.env.DEV) {
    console.log(`${DEV_LOG_PREFIX} 교차로 페이지 수신`, {
      pageNo,
      rawCount: page.items.length,
      normalizedCount: normalized.length,
    });
  }
  return normalized;
}

async function loadIntersectionSignals(crsrdId: string): Promise<TrafficSignal[]> {
  const cached = signalCache.get(crsrdId);
  if (cached) return cached;

  const pending = signalPromiseCache.get(crsrdId);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const firstPage = await fetchTrafficSignalInfo({
        serviceKey: getServiceKey(),
        stdgCd: SEOUL_STDG_CD,
        pageNo: 1,
        numOfRows: SIGNAL_PAGE_ROWS,
      });

      const firstMatch = firstPage.items.find((record) => record.crsrdId === crsrdId);
      if (firstMatch) {
        const signals = extractDirectionalSignals(firstMatch);
        if (import.meta.env.DEV) {
          console.log(`${DEV_LOG_PREFIX} 신호 파싱 완료`, { crsrdId, totalSignals: signals.length });
        }
        return signals;
      }

      const totalPages = Math.ceil(firstPage.totalCount / SIGNAL_PAGE_ROWS);
      for (let pageNo = 2; pageNo <= totalPages; pageNo += 1) {
        const page = await fetchTrafficSignalInfo({
          serviceKey: getServiceKey(),
          stdgCd: SEOUL_STDG_CD,
          pageNo,
          numOfRows: SIGNAL_PAGE_ROWS,
        });
        const matchingRecord = page.items.find((record) => record.crsrdId === crsrdId);
        if (matchingRecord) {
          const signals = extractDirectionalSignals(matchingRecord);
          if (import.meta.env.DEV) {
            console.log(`${DEV_LOG_PREFIX} 신호 파싱 완료`, { crsrdId, totalSignals: signals.length });
          }
          return signals;
        }
      }
      if (import.meta.env.DEV) {
        console.log(`${DEV_LOG_PREFIX} 신호 데이터 없음`, { crsrdId });
      }
      return [];
    } catch (error) {
      console.error(`${DEV_LOG_PREFIX} API 오류`, error);
      return [];
    }
  })();

  signalPromiseCache.set(crsrdId, promise);
  const signals = await promise;
  signalPromiseCache.delete(crsrdId);
  signalCache.set(crsrdId, signals);
  return signals;
}

async function fetchRemainingIntersectionPages(
  totalPages: number,
  onBatch?: (intersections: Intersection[]) => void
): Promise<void> {
  if (intersectionBackgroundPromise) return intersectionBackgroundPromise;

  intersectionBackgroundPromise = (async () => {
    try {
      for (let pageNo = 2; pageNo <= totalPages; pageNo += 1) {
        const batch = await fetchIntersectionPage(pageNo);
        const intersections = upsertIntersections(batch);
        if (intersections.length > 0) {
          onBatch?.(intersections);
        }
      }
    } finally {
      intersectionBackgroundPromise = null;
    }
  })();

  return intersectionBackgroundPromise;
}

function upsertIntersections(seeds: IntersectionSeed[]): Intersection[] {
  const next: Intersection[] = [];
  for (const seed of seeds) {
    if (intersectionCache.has(seed.crsrdId)) {
      const prev = intersectionCache.get(seed.crsrdId)!;
      next.push(prev);
      continue;
    }
    const intersection: Intersection = {
      crsrdId: seed.crsrdId,
      crsrdNm: seed.crsrdNm,
      stdgCd: seed.stdgCd,
      lclgvNm: seed.lclgvNm,
      mapCtptIntLat: seed.mapCtptIntLat,
      mapCtptIntLot: seed.mapCtptIntLot,
      crsrdEngNm: seed.crsrdEngNm,
      laneWdth: seed.laneWdth,
      lmtSpdTypeNm: seed.lmtSpdTypeNm,
      lmtSpd: seed.lmtSpd,
      regDt: seed.regDt,
      totDt: seed.totDt,
      signals: [],
      updatedAt: seed.regDt || seed.totDt || new Date().toISOString(),
    };
    intersectionCache.set(seed.crsrdId, intersection);
    next.push(intersection);
  }
  return next;
}

export async function loadSeoulIntersections(options: LoaderOptions = {}): Promise<Intersection[]> {
  if (intersectionLoadPromise) return intersectionLoadPromise;
  const { onBatch, signalEnabled = false } = options;

  intersectionLoadPromise = (async () => {
    const firstPage = await fetchTrafficMapInfo({
      serviceKey: getServiceKey(),
      stdgCd: SEOUL_STDG_CD,
      pageNo: 1,
      numOfRows: INTERSECTION_PAGE_ROWS,
    });
    const totalPages = Math.max(1, Math.ceil((toNumber(firstPage.totalCount) || INTERSECTION_PAGE_ROWS) / INTERSECTION_PAGE_ROWS));
    if (import.meta.env.DEV) {
      console.log(`${DEV_LOG_PREFIX} 서울 교차로 API 첫 응답`, {
        totalCount: toNumber(firstPage.totalCount),
        firstPageRawCount: firstPage.items.length,
        totalPages,
      });
    }
    const firstBatch = firstPage.items
      .map(normalizeIntersection)
      .filter((item): item is IntersectionSeed => item !== null);
    intersectionPageCache.set(1, firstPage.items.filter((item): item is KlidIntersectionRecord => Boolean(item)));
    const intersections = upsertIntersections(firstBatch);
    if (import.meta.env.DEV) {
      console.log(`${DEV_LOG_PREFIX} Intersection 변환`, { pageNo: 1, count: intersections.length });
    }
    onBatch?.(intersections);

    await fetchRemainingIntersectionPages(totalPages, onBatch);

    if (signalEnabled) {
      logDev("signal loading deferred until selection");
    }
    if (import.meta.env.DEV) {
      console.log(`${DEV_LOG_PREFIX} Intersection 전체 적재 완료`, { totalCount: intersectionCache.size });
    }
    return intersections;
  })();

  try {
    return await intersectionLoadPromise;
  } finally {
    intersectionLoadPromise = null;
  }
}

export async function fetchIntersections(): Promise<IntersectionListResult> {
  const intersections = await loadSeoulIntersections();
  return { intersections, markers: intersections.map(toMarker) };
}

export async function fetchIntersectionById(crsrdId: string): Promise<Intersection | null> {
  if (intersectionCache.has(crsrdId)) return intersectionCache.get(crsrdId)!;
  await loadSeoulIntersections();
  return intersectionCache.get(crsrdId) ?? null;
}

export async function fetchIntersectionSignalsById(crsrdId: string): Promise<TrafficSignal[]> {
  return loadIntersectionSignals(crsrdId);
}

export async function fetchIntersectionSignals(crsrdId: string): Promise<TrafficSignal[]> {
  return loadIntersectionSignals(crsrdId);
}

export function findIntersection(crsrdId: string, intersections: Intersection[]): Intersection | null {
  return intersections.find((intersection) => intersection.crsrdId === crsrdId) ?? null;
}
