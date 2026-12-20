import type { ApproachDirection, Intersection, MovementType, SignalPhaseState, TrafficSignal } from "@/types/traffic";
import { fetchTrafficMapInfo, fetchTrafficSignalInfo, type KlidIntersectionRecord, type KlidSignalRecord, type TrafficApiDebugMeta, type TrafficApiRequestError, type TrafficApiPageResult } from "@/services/trafficApi";
import { DEFAULT_TRAFFIC_REGION, TRAFFIC_REGIONS, type TrafficRegionId } from "@/data/regions";

const INTERSECTION_PAGE_ROWS = 100;
const SIGNAL_PAGE_ROWS = 100;
export const SIGNAL_BURST_POLL_INTERVAL_MS = 500;
export const SIGNAL_NORMAL_POLL_INTERVAL_MS = 1000;
export function getSignalPollingIntervalMs(remainingSeconds: number | undefined): number {
  return typeof remainingSeconds === "number" && Number.isFinite(remainingSeconds) && remainingSeconds <= 3
    ? SIGNAL_BURST_POLL_INTERVAL_MS
    : SIGNAL_NORMAL_POLL_INTERVAL_MS;
}
const VIEWPORT_PADDING = 0.15;
type Viewport = { south: number; west: number; north: number; east: number };
type IntersectionLoadOptions = { loadAll?: boolean };
export type SignalLoadStatus = "loading" | "success" | "empty" | "error";
export interface SignalDiagnostic { direction: ApproachDirection; movement: MovementType; field: string; rawRemaining: unknown; parsedRemaining: number | undefined; rawState: unknown; apiPageNo: number; apiItemIndex: number; crsrdId: string; crsrdNm: string; }
export interface SignalLoadResult { signals: TrafficSignal[]; status: Exclude<SignalLoadStatus, "loading">; debug: { apiStatus: string; itemCount: number; matched: boolean; matchedId: string; matchedName: string; apiPageNo: number; apiItemIndex: number; via: "direct" | "proxy" | "-"; responseReceived: boolean; sampleIds: string[]; matchedKeys: string[]; signalDiagnostics: SignalDiagnostic[]; failureReason: string }; }

let activeRegionId: TrafficRegionId = DEFAULT_TRAFFIC_REGION;
let activeQueryStdgCd = TRAFFIC_REGIONS[DEFAULT_TRAFFIC_REGION].stdgCd;
let regionGeneration = 0;
let intersectionPageInFlight: Promise<Intersection[]> | null = null;
const pageCache = new Map<number, KlidIntersectionRecord[]>();
const intersectionCache = new Map<string, Intersection>();
const viewportCache = new Set<string>();
const viewportPromiseCache = new Map<string, Promise<Intersection[]>>();
const signalCache = new Map<string, TrafficSignal[]>();
const signalPromiseCache = new Map<string, Promise<SignalLoadResult>>();
const signalPageCache = new Map<number, KlidSignalRecord[]>();
const signalPagePromiseCache = new Map<number, Promise<TrafficApiPageResult<KlidSignalRecord>>>();
const signalMatchPageCache = new Map<string, number>();
let signalTotalPages = 0;
let totalPages = 0;
let regionIntersectionTotalCount: number | null = null;
let nextPage = 1;
const debugEnabled = () => new URLSearchParams(window.location.search).get("debug") === "1";
const debugLog = (message: string, data: Record<string, unknown>) => { if (debugEnabled()) console.log(`[SignalNow debug] ${message}`, data); };
function getActiveRegion() { return TRAFFIC_REGIONS[activeRegionId]; }
function getServiceKey(): string {
  // Always use the same-origin server proxy; never inject service credentials into Vite bundles.
  return "server-proxy";
}
function toNumber(value: string | number | undefined): number { const parsed = typeof value === "number" ? value : Number(value); return Number.isFinite(parsed) ? parsed : 0; }
function toOptionalNumber(value: unknown): number | undefined { if (value === undefined || value === null || value === "") return undefined; const parsed = typeof value === "number" ? value : Number(value); return Number.isFinite(parsed) && parsed >= 0 ? parsed / 1000 : undefined; }
function normalizeId(value: unknown): string { return String(value ?? "").trim(); }
function normalizeIntersection(record: KlidIntersectionRecord): Intersection | null {
  const crsrdId = normalizeId(record.crsrdId);
  const crsrdNm = normalizeId(record.crsrdNm) || "교차로";
  if (!crsrdId) return null;
  const lat = toNumber(record.mapCtptIntLat);
  const lng = toNumber(record.mapCtptIntLot);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0 || lng === 0) return null;
  return {
    crsrdId,
    crsrdNm,
    stdgCd: record.stdgCd,
    lclgvNm: record.lclgvNm,
    mapCtptIntLat: lat,
    mapCtptIntLot: lng,
    crsrdEngNm: record.crsrdEngNm,
    laneWdth: record.laneWdth,
    lmtSpdTypeNm: record.lmtSpdTypeNm,
    lmtSpd: record.lmtSpd,
    regDt: record.regDt,
    totDt: record.totDt,
    signals: [],
    updatedAt: record.regDt || record.totDt || new Date().toISOString(),
  };
}
function viewportKey(viewport: Viewport): string { return [activeRegionId, viewport.south, viewport.west, viewport.north, viewport.east].map((value) => typeof value === "string" ? value : value.toFixed(3)).join(":"); }
function contains(intersection: Intersection, viewport: Viewport): boolean { return intersection.mapCtptIntLat >= viewport.south && intersection.mapCtptIntLat <= viewport.north && intersection.mapCtptIntLot >= viewport.west && intersection.mapCtptIntLot <= viewport.east; }
async function loadNextIntersectionPage(allowBeyondKnownTotal = false): Promise<Intersection[]> {
  if (intersectionPageInFlight) return intersectionPageInFlight;
  if (!allowBeyondKnownTotal && totalPages > 0 && nextPage > totalPages) return [];
  const generation = regionGeneration;
  const regionId = activeRegionId;
  const region = TRAFFIC_REGIONS[regionId];
  const pageNo = nextPage;
  const request = (async (): Promise<Intersection[]> => {
    let raw = pageCache.get(pageNo);
    if (!raw) {
      let queryStdgCd = activeQueryStdgCd;
      let page = await fetchTrafficMapInfo({ serviceKey: getServiceKey(), stdgCd: queryStdgCd, pageNo, numOfRows: INTERSECTION_PAGE_ROWS });
      if (generation !== regionGeneration || regionId !== activeRegionId) return [];
      const regionalTotalCount = toNumber(page.totalCount);
      // Some provider datasets return an empty city-level query even though intersection
      // records exist. Retry the first page without the regional filter before declaring
      // the viewport empty; the viewport bounds still restrict which records are rendered.
      if (pageNo === 1 && toNumber(page.totalCount) === 0 && page.items.length === 0 && queryStdgCd !== "ALL") {
        try {
          const unscoped = await fetchTrafficMapInfo({ serviceKey: getServiceKey(), stdgCd: "ALL", pageNo: 1, numOfRows: INTERSECTION_PAGE_ROWS });
          if (generation !== regionGeneration || regionId !== activeRegionId) return [];
          debugLog("intersection region-filter fallback", { region: regionId, requestedStdgCd: region.stdgCd, fallbackTotalCount: unscoped.totalCount, fallbackItemCount: unscoped.items.length, via: unscoped.debug.via });
          if (toNumber(unscoped.totalCount) > 0 || unscoped.items.length > 0) {
            activeQueryStdgCd = "ALL";
            queryStdgCd = "ALL";
            page = unscoped;
          }
        } catch (fallbackError) {
          regionIntersectionTotalCount = null;
          debugLog("intersection region-filter fallback failed", { region: regionId, requestedStdgCd: region.stdgCd, error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError) });
        }
      }
      const reportedTotalCount = toNumber(page.totalCount);
      if (pageNo === 1) regionIntersectionTotalCount = regionalTotalCount;
      if (reportedTotalCount > 0) totalPages = Math.max(totalPages, Math.ceil(reportedTotalCount / INTERSECTION_PAGE_ROWS));
      raw = page.items.filter((item): item is KlidIntersectionRecord => Boolean(item));
      if (reportedTotalCount === 0 && raw.length < INTERSECTION_PAGE_ROWS) totalPages = Math.max(totalPages, pageNo);
      pageCache.set(pageNo, raw);
      debugLog("intersection API page", { region: regionId, stdgCd: queryStdgCd, pageNo, totalCount: page.totalCount, totalPages, itemCount: raw.length, firstId: raw[0]?.crsrdId ?? "", lastId: raw[raw.length - 1]?.crsrdId ?? "" });
    }
    if (generation !== regionGeneration || regionId !== activeRegionId) return [];
    nextPage = Math.max(nextPage, pageNo + 1);
    const normalized = raw.map(normalizeIntersection).filter((item): item is Intersection => item !== null);
    for (const intersection of normalized) if (!intersectionCache.has(intersection.crsrdId)) intersectionCache.set(intersection.crsrdId, intersection);
    return normalized;
  })();
  intersectionPageInFlight = request;
  try { return await request; }
  finally { if (intersectionPageInFlight === request) intersectionPageInFlight = null; }
}
export function configureTrafficRegion(regionId: TrafficRegionId, stdgCd?: string): void { const nextStdgCd = stdgCd && /^\d{10}$/.test(stdgCd) ? stdgCd : TRAFFIC_REGIONS[regionId].stdgCd; if (activeRegionId === regionId && activeQueryStdgCd === nextStdgCd) return; activeRegionId = regionId; activeQueryStdgCd = nextStdgCd; regionGeneration += 1; intersectionPageInFlight = null; pageCache.clear(); intersectionCache.clear(); viewportCache.clear(); viewportPromiseCache.clear(); signalCache.clear(); signalPromiseCache.clear(); signalPageCache.clear(); signalPagePromiseCache.clear(); signalMatchPageCache.clear(); signalTotalPages = 0; totalPages = 0; regionIntersectionTotalCount = null; nextPage = 1; debugLog("traffic region changed", { regionId, stdgCd: activeQueryStdgCd }); }
export function getTrafficRegion(): TrafficRegionId { return activeRegionId; }
export function getTrafficRegionIntersectionCount(): number | null { return regionIntersectionTotalCount; }
/** Geometry-only viewport loading. Live signal polling is exclusively keyed by a selected intersection or the first three forward-route intersections in App. */
export async function loadIntersectionsForViewport(viewport: Viewport, options: IntersectionLoadOptions = {}): Promise<Intersection[]> {
  const isGroundTruthAdmin = window.location.pathname === "/admin/intersections" || window.location.pathname === "/intersection-editor";
  const { loadAll = isGroundTruthAdmin } = options;
  const latSpan = Math.max(0.001, viewport.north - viewport.south);
  const lngSpan = Math.max(0.001, viewport.east - viewport.west);
  const paddedViewport: Viewport = {
    south: viewport.south - latSpan * VIEWPORT_PADDING,
    west: viewport.west - lngSpan * VIEWPORT_PADDING,
    north: viewport.north + latSpan * VIEWPORT_PADDING,
    east: viewport.east + lngSpan * VIEWPORT_PADDING,
  };
  const key = viewportKey(paddedViewport);

  if (loadAll) {
    const region = getActiveRegion();
    const fullCache = new Map<string, Intersection>();
    let pageNo = 1;
    let knownTotalPages = 0;
    let previousPageSignature = "";

    while (true) {
      let raw = pageCache.get(pageNo);
      let reportedTotalCount = 0;
      if (!raw) {
        const page = await fetchTrafficMapInfo({
          serviceKey: getServiceKey(),
          stdgCd: activeQueryStdgCd,
          pageNo,
          numOfRows: INTERSECTION_PAGE_ROWS,
        });
        reportedTotalCount = toNumber(page.totalCount);
        regionIntersectionTotalCount = reportedTotalCount;
        raw = page.items.filter((item): item is KlidIntersectionRecord => Boolean(item));
        pageCache.set(pageNo, raw);
        if (reportedTotalCount > 0) knownTotalPages = Math.max(knownTotalPages, Math.ceil(reportedTotalCount / INTERSECTION_PAGE_ROWS));
        debugLog("ground-truth intersection API page", {
          region: activeRegionId,
          stdgCd: activeQueryStdgCd,
          pageNo,
          totalCount: page.totalCount,
          totalPages: knownTotalPages,
          itemCount: raw.length,
          firstId: raw[0]?.crsrdId ?? "",
          lastId: raw[raw.length - 1]?.crsrdId ?? "",
        });
      } else {
        debugLog("ground-truth intersection page cache", {
          region: activeRegionId,
          stdgCd: region.stdgCd,
          pageNo,
          itemCount: raw.length,
        });
      }

      const normalized = raw.map(normalizeIntersection).filter((item): item is Intersection => item !== null);
      for (const intersection of normalized) fullCache.set(intersection.crsrdId, intersection);

      const pageSignature = raw.map((item) => normalizeId(item.crsrdId)).join(",");
      const reachedReportedEnd = knownTotalPages > 0 && pageNo >= knownTotalPages;
      const reachedEmptyPage = raw.length === 0;
      const repeatedPage = pageSignature.length > 0 && pageSignature === previousPageSignature;
      debugLog("ground-truth intersection loading", {
        region: activeRegionId,
        stdgCd: activeQueryStdgCd,
        pageNo,
        totalPages: knownTotalPages,
        apiItems: raw.length,
        parsedItems: normalized.length,
        uniqueItems: fullCache.size,
        reachedReportedEnd,
        reachedEmptyPage,
        repeatedPage,
      });
      if (reachedEmptyPage || repeatedPage || (reachedReportedEnd && raw.length < INTERSECTION_PAGE_ROWS)) break;
      previousPageSignature = pageSignature;
      pageNo += 1;
    }

    intersectionCache.clear();
    for (const [id, intersection] of fullCache) intersectionCache.set(id, intersection);
    nextPage = Math.max(nextPage, pageNo);
    totalPages = Math.max(totalPages, knownTotalPages, pageNo - (pageNo > 1 && fullCache.size > 0 ? 1 : 0));
    return [...fullCache.values()];
  }

  if (viewportCache.has(key)) {
    return [...intersectionCache.values()].filter((item) => contains(item, paddedViewport));
  }

  const existing = viewportPromiseCache.get(key);
  if (existing) return existing;

  const request = (async (): Promise<Intersection[]> => {
    let loadedPages = 0;
    try {
      while ((totalPages === 0 || nextPage <= totalPages)) {
        const pageItems = await loadNextIntersectionPage();
        loadedPages += 1;
        const visibleCount = [...intersectionCache.values()].filter((item) => contains(item, paddedViewport)).length;
        debugLog("viewport intersection loading", {
          region: activeRegionId,
          stdgCd: activeQueryStdgCd,
          pageNo: nextPage - 1,
          loadedPages,
          totalPages,
          apiItems: pageItems.length,
          parsedItems: intersectionCache.size,
          visibleCount,
        });
        if (visibleCount >= 300 || pageItems.length === 0) break;
      }

      const visible = [...intersectionCache.values()].filter((item) => contains(item, paddedViewport));
      viewportCache.add(key);
      return visible;
    } catch (error) {
      // Never poison the viewport cache after a transient API/proxy failure.
      viewportCache.delete(key);
      throw error;
    }
  })();

  viewportPromiseCache.set(key, request);
  try {
    return await request;
  } finally {
    viewportPromiseCache.delete(key);
  }
}

function normalizeState(value: unknown): SignalPhaseState | undefined { if (value === undefined || value === null || value === "") return undefined; const text = String(value).trim().toLowerCase(); if (text.includes("yellow") || text.includes("clearance") || text.includes("amber") || text.includes("황색")) return "protected-clearance"; if (text.includes("green") || text.includes("allowed") || text.includes("go") || text.includes("녹색")) return "protected-Movement-Allowed"; if (text.includes("red") || text.includes("stop") || text.includes("remain") || text.includes("적색")) return "stop-And-Remain"; return undefined; }
const directions: Array<[ApproachDirection, string]> = [["North","nt"],["East","et"],["South","st"],["West","wt"],["NorthEast","ne"],["SouthEast","se"],["SouthWest","sw"],["NorthWest","nw"]];
const movements: Array<[MovementType, string]> = [["Bus","Bssg"],["Bicycle","Bcsg"],["Left Turn","Ltsg"],["Right Turn","Rtsg"],["Pedestrian","Pdsg"],["Straight","Stsg"],["U Turn","Utsg"]];
function extractSignals(record: KlidSignalRecord, apiPageNo: number, apiItemIndex: number): { signals: TrafficSignal[]; diagnostics: SignalDiagnostic[] } { const signals: TrafficSignal[] = []; const diagnostics: SignalDiagnostic[] = []; const crsrdId = normalizeId(record.crsrdId); const crsrdNm = String(record.crsrdNm ?? ""); for (const [direction,prefix] of directions) for (const [movement,suffix] of movements) { const remainingKey = `${prefix}${suffix}RmndCs` as keyof KlidSignalRecord; const stateKey = `${prefix}${suffix}SttsNm` as keyof KlidSignalRecord; const remaining = record[remainingKey]; const rawState = record[stateKey]; const state = normalizeState(rawState); const parsedRemaining = toOptionalNumber(remaining); if (remaining === undefined && state === undefined) continue; diagnostics.push({ direction, movement, field: String(remainingKey), rawRemaining: remaining, parsedRemaining, rawState, apiPageNo, apiItemIndex, crsrdId, crsrdNm }); if (state === undefined) continue; signals.push({ direction, movement, state, remainingSeconds: parsedRemaining }); } return { signals, diagnostics }; }
export async function loadLiveSignalHealthForIntersections(intersectionIds: string[]): Promise<Record<string, boolean>> {
  const wanted = new Set(intersectionIds.map(normalizeId).filter(Boolean));
  if (!wanted.size) return {};
  const firstPage = await fetchSignalPage(1);
  const totalPagesForSearch = Math.max(signalTotalPages, firstPage.totalCount > 0 ? Math.ceil(firstPage.totalCount / SIGNAL_PAGE_ROWS) : 1);
  const pageNumbers = Array.from({ length: Math.max(0, Math.min(totalPagesForSearch, 100) - 1) }, (_, index) => index + 2);
  const pages: Array<{ pageNo: number; items: KlidSignalRecord[] }> = [{ pageNo: 1, items: firstPage.items }];
  const concurrency = 6;
  for (let offset = 0; offset < pageNumbers.length; offset += concurrency) {
    const batch = pageNumbers.slice(offset, offset + concurrency);
    const results = await Promise.all(batch.map(async (pageNo) => ({ pageNo, page: await fetchSignalPage(pageNo) })));
    pages.push(...results.map(({ pageNo, page }) => ({ pageNo, items: page.items })));
  }
  const health: Record<string, boolean> = {};
  for (const id of wanted) health[id] = false;
  for (const { pageNo, items } of pages) {
    items.forEach((record, index) => {
      const id = normalizeId(record.crsrdId);
      if (!wanted.has(id)) return;
      const { signals } = extractSignals(record, pageNo, index);
      health[id] = signals.some((signal) => Number.isInteger(signal.remainingSeconds) && (signal.remainingSeconds ?? 0) >= 1 && (signal.remainingSeconds ?? 0) <= 249);
      signalMatchPageCache.set(id, pageNo);
      if (health[id]) signalCache.set(id, signals);
    });
  }
  return health;
}

function diagnosticReason(base: string, sampleIds: string[], matchedKeys: string[]): string { const samples = sampleIds.length > 0 ? ` samples=${sampleIds.slice(0, 5).join(",")}` : " samples=-"; const keys = matchedKeys.length > 0 ? ` keys=${matchedKeys.slice(0, 40).join(",")}` : ""; return `${base}${samples}${keys}`; }
async function fetchSignalPage(pageNo: number, forceRefresh = false): Promise<TrafficApiPageResult<KlidSignalRecord>> {
  if (!forceRefresh) {
    const cached = signalPageCache.get(pageNo);
    if (cached) {
      return {
        totalCount: signalTotalPages * SIGNAL_PAGE_ROWS,
        items: cached,
        debug: {
          apiStatus: "cached",
          via: "proxy",
          responseReceived: true,
          itemCount: cached.length,
          sampleIds: cached.slice(0, 5).map((item) => normalizeId(item.crsrdId)).filter(Boolean),
        },
      };
    }
    const pending = signalPagePromiseCache.get(pageNo);
    if (pending) return pending;
  }

  const promise = fetchTrafficSignalInfo({
    serviceKey: getServiceKey(),
    stdgCd: getActiveRegion().stdgCd,
    pageNo,
    numOfRows: SIGNAL_PAGE_ROWS,
  }).then((page) => {
    signalPageCache.set(pageNo, page.items);
    if (page.totalCount > 0) {
      signalTotalPages = Math.max(signalTotalPages, Math.ceil(page.totalCount / SIGNAL_PAGE_ROWS));
    } else if (page.items.length < SIGNAL_PAGE_ROWS) {
      signalTotalPages = Math.max(signalTotalPages, pageNo);
    }
    return page;
  });

  signalPagePromiseCache.set(pageNo, promise);
  try {
    return await promise;
  } finally {
    signalPagePromiseCache.delete(pageNo);
  }
}

async function findSignalRecord(
  crsrdId: string,
  forceRefresh: boolean,
): Promise<{ record: KlidSignalRecord; pageNo: number; page: TrafficApiPageResult<KlidSignalRecord> } | null> {
  const targetId = normalizeId(crsrdId);
  const cachedPageNo = signalMatchPageCache.get(targetId);

  if (!forceRefresh || !cachedPageNo) {
    try {
      const targetedPage = await fetchTrafficSignalInfo({
        serviceKey: getServiceKey(),
        stdgCd: getActiveRegion().stdgCd,
        pageNo: 1,
        numOfRows: SIGNAL_PAGE_ROWS,
        crsrdId: targetId,
      });
      const targetedIndex = targetedPage.items.findIndex((item) => normalizeId(item.crsrdId) === targetId);
      if (targetedIndex >= 0) {
        signalMatchPageCache.set(targetId, 1);
        return { record: targetedPage.items[targetedIndex], pageNo: 1, page: targetedPage };
      }

    } catch {
      // Fall back to the paginated search below when the provider does not support filtering.
    }
  }

  if (forceRefresh && cachedPageNo) {
    const page = await fetchSignalPage(cachedPageNo, true);
    const index = page.items.findIndex((item) => normalizeId(item.crsrdId) === targetId);
    if (index >= 0) return { record: page.items[index], pageNo: cachedPageNo, page };
    signalMatchPageCache.delete(targetId);
  }

  const firstPage = await fetchSignalPage(1, forceRefresh);
  const firstIndex = firstPage.items.findIndex((item) => normalizeId(item.crsrdId) === targetId);
  if (firstIndex >= 0) {
    signalMatchPageCache.set(targetId, 1);
    return { record: firstPage.items[firstIndex], pageNo: 1, page: firstPage };
  }

  const totalPagesForSearch = Math.max(
    signalTotalPages,
    firstPage.totalCount > 0 ? Math.ceil(firstPage.totalCount / SIGNAL_PAGE_ROWS) : 1,
  );
  if (totalPagesForSearch <= 1) return null;

  for (let pageNo = 2; pageNo <= totalPagesForSearch; pageNo += 1) {
    const cached = signalPageCache.get(pageNo);
    if (!cached) continue;
    const index = cached.findIndex((item) => normalizeId(item.crsrdId) === targetId);
    if (index >= 0) {
      const page: TrafficApiPageResult<KlidSignalRecord> = {
        totalCount: signalTotalPages * SIGNAL_PAGE_ROWS,
        items: cached,
        debug: {
          apiStatus: "cached",
          via: "proxy",
          responseReceived: true,
          itemCount: cached.length,
          sampleIds: cached.slice(0, 5).map((item) => normalizeId(item.crsrdId)).filter(Boolean),
        },
      };
      signalMatchPageCache.set(targetId, pageNo);
      return { record: cached[index], pageNo, page };
    }
  }

  const concurrency = 6;
  for (let batchStart = 2; batchStart <= totalPagesForSearch; batchStart += concurrency) {
    const pageNumbers = Array.from(
      { length: Math.min(concurrency, totalPagesForSearch - batchStart + 1) },
      (_, index) => batchStart + index,
    ).filter((pageNo) => !signalPageCache.has(pageNo));

    const pages = await Promise.all(pageNumbers.map((pageNo) => fetchSignalPage(pageNo)));
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index];
      const pageNo = pageNumbers[index];
      const matchIndex = page.items.findIndex((item) => normalizeId(item.crsrdId) === targetId);
      if (matchIndex >= 0) {
        signalMatchPageCache.set(targetId, pageNo);
        return { record: page.items[matchIndex], pageNo, page };
      }
    }
  }

  return null;
}

function buildSignalDebug(
  base: SignalLoadResult["debug"],
  patch: Partial<SignalLoadResult["debug"]>,
): SignalLoadResult["debug"] {
  return { ...base, ...patch };
}

async function loadSignalsForId(crsrdId: string, forceRefresh = false): Promise<SignalLoadResult> {
  const targetId = normalizeId(crsrdId);
  if (!targetId) {
    return {
      signals: [],
      status: "error",
      debug: {
        apiStatus: "invalid-request",
        itemCount: 0,
        matched: false,
        matchedId: "",
        matchedName: "",
        apiPageNo: 0,
        apiItemIndex: -1,
        via: "-",
        responseReceived: false,
        sampleIds: [],
        matchedKeys: [],
        signalDiagnostics: [],
        failureReason: "invalid-crsrdId",
      },
    };
  }

  const cachedSignals = signalCache.get(targetId);
  if (!forceRefresh && cachedSignals && cachedSignals.length > 0) {
    return {
      signals: cachedSignals,
      status: "success",
      debug: {
        apiStatus: "cached",
        itemCount: cachedSignals.length,
        matched: true,
        matchedId: targetId,
        matchedName: "",
        apiPageNo: signalMatchPageCache.get(targetId) ?? 0,
        apiItemIndex: -1,
        via: "proxy",
        responseReceived: true,
        sampleIds: [targetId],
        matchedKeys: [],
        signalDiagnostics: [],
        failureReason: "",
      },
    };
  }

  const pending = signalPromiseCache.get(targetId);
  if (pending) return pending;

  const promise = (async (): Promise<SignalLoadResult> => {
    const baseDebug: SignalLoadResult["debug"] = {
      apiStatus: "-",
      itemCount: 0,
      matched: false,
      matchedId: "",
      matchedName: "",
      apiPageNo: 0,
      apiItemIndex: -1,
      via: "proxy",
      responseReceived: false,
      sampleIds: [],
      matchedKeys: [],
      signalDiagnostics: [],
      failureReason: "request-not-started",
    };

    try {
      const match = await findSignalRecord(targetId, forceRefresh);
      if (!match) {
        const firstPage = signalPageCache.get(1) ?? [];
        return {
          signals: [],
          status: "empty",
          debug: buildSignalDebug(baseDebug, {
            apiStatus: "200",
            itemCount: firstPage.length,
            responseReceived: true,
            sampleIds: firstPage.slice(0, 5).map((item) => normalizeId(item.crsrdId)).filter(Boolean),
            failureReason: diagnosticReason(
              firstPage.length === 0 ? "no-items" : "no-matching-crsrdId",
              firstPage.slice(0, 5).map((item) => normalizeId(item.crsrdId)).filter(Boolean),
              [],
            ),
          }),
        };
      }

      const matchIndex = match.page.items.findIndex((item) => normalizeId(item.crsrdId) === targetId);
      const matchedKeys = Object.keys(match.record).slice(0, 80);
      const extraction = extractSignals(match.record, match.pageNo, matchIndex);
      const signals = extraction.signals;

      if (signals.length > 0) {
        signalCache.set(targetId, signals);
      } else {
        signalCache.delete(targetId);
      }

      return {
        signals,
        status: signals.length > 0 ? "success" : "empty",
        debug: buildSignalDebug(baseDebug, {
          apiStatus: match.page.debug.apiStatus,
          itemCount: match.page.debug.itemCount,
          matched: true,
          matchedId: targetId,
          matchedName: String(match.record.crsrdNm ?? ""),
          apiPageNo: match.pageNo,
          apiItemIndex: matchIndex,
          via: match.page.debug.via,
          responseReceived: match.page.debug.responseReceived,
          sampleIds: match.page.debug.sampleIds,
          matchedKeys,
          signalDiagnostics: extraction.diagnostics,
          failureReason: signals.length > 0 ? "" : diagnosticReason("no-signal-fields", match.page.debug.sampleIds, matchedKeys),
        }),
      };
    } catch (error) {
      signalCache.delete(targetId);
      const apiError = error as TrafficApiRequestError;
      const errorDebug = apiError?.debug;
      return {
        signals: [],
        status: "error",
        debug: buildSignalDebug(baseDebug, {
          apiStatus: errorDebug?.apiStatus ?? "error",
          itemCount: errorDebug?.itemCount ?? 0,
          via: errorDebug?.via ?? "proxy",
          responseReceived: errorDebug?.responseReceived ?? false,
          sampleIds: errorDebug?.sampleIds ?? [],
          failureReason:
            errorDebug?.apiStatus === "parse-error"
              ? "parse-error"
              : errorDebug?.apiStatus === "network-error" || errorDebug?.apiStatus === "timeout"
                ? "network-error-or-timeout"
                : errorDebug?.apiStatus?.startsWith("api-error:")
                  ? "api-error"
                  : "request-failed",
        }),
      };
    }
  })();

  signalPromiseCache.set(targetId, promise);
  try {
    return await promise;
  } finally {
    signalPromiseCache.delete(targetId);
  }
}

export function fetchSelectedIntersectionSignals(crsrdId: string, options?: { forceRefresh?: boolean }): Promise<SignalLoadResult> { return loadSignalsForId(crsrdId, options?.forceRefresh === true); }
