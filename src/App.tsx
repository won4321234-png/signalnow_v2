import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { BottomSheet } from "@/components/BottomSheet";
import { Header } from "@/components/Header";
import { KakaoMap } from "@/components/map/KakaoMap";
import { SearchPanel } from "@/components/SearchPanel";
import { configureTrafficRegion, fetchSelectedIntersectionSignals, type SignalLoadStatus, type SignalDiagnostic, loadIntersectionsForViewport } from "@/services/viewportTrafficService";
import { DEFAULT_TRAFFIC_REGION, TRAFFIC_REGIONS, type TrafficRegionId } from "@/data/regions";
import type { DataStatus, Intersection, TrafficSignal, ViewMode } from "@/types/traffic";
import type { GeoCoords } from "@/hooks/useCurrentLocation";
import type { ManualIntersectionLayout } from "@/types/intersectionLayout";
import { rankForwardIntersections, resolveStableHeading, selectIntersectionWithHysteresis, type SelectionMemory } from "@/services/automaticIntersectionSelection";
import { createLiveSignalSnapshot, toCompactLiveSignalSnapshot, toExpandedLiveSignalSnapshot } from "@/services/liveSignalSnapshot";
import { cn } from "@/lib/utils";

import { AuthProvider } from "@/auth/context/AuthContext";
import { LoginModal } from "@/auth/components/LoginModal";
import { MyPage } from "@/auth/pages/MyPage";
import { ProtectedRoute } from "@/auth/components/ProtectedRoute";
import { SettingsPage } from "@/auth/pages/SettingsPage";

const MAX_RECENT = 5;
const SIGNAL_REFRESH_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
type Page = "map" | "mypage" | "settings";
type Viewport = { south: number; west: number; north: number; east: number };
type DebugInfo = { apiStatus: string; itemCount: number; targetId: string; matched: boolean; extractedCount: number; finalCount: number; state: string; reason: string; signalDiagnostics: SignalDiagnostic[]; receivedAt: number | null };
type SignalRefreshRetry = { attempt: number; nextRetryAt: number };
const debugEnabled = () => new URLSearchParams(window.location.search).get("debug") === "1";
const debugLog = (message: string, data: Record<string, unknown>) => { if (debugEnabled()) console.log(`[SignalNow debug] ${message}`, data); };

function getCountdownSignals(signals: TrafficSignal[], receivedAt: number, now: number): TrafficSignal[] {
  const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
  return signals.map((signal) => signal.remainingSeconds === undefined ? signal : { ...signal, remainingSeconds: Math.max(0, signal.remainingSeconds - elapsedSeconds) });
}

function getStoredRegion(): TrafficRegionId {
  const stored = window.localStorage.getItem("signalnow-region");
  return stored && Object.prototype.hasOwnProperty.call(TRAFFIC_REGIONS, stored) && TRAFFIC_REGIONS[stored as TrafficRegionId].availability === "active" ? stored as TrafficRegionId : DEFAULT_TRAFFIC_REGION;
}

function AppInner() {
  const [regionId, setRegionId] = useState<TrafficRegionId>(() => getStoredRegion());
  const region = TRAFFIC_REGIONS[regionId];
  const [intersections, setIntersections] = useState<Intersection[]>([]);
  const [gpsLocation, setGpsLocation] = useState<GeoCoords | null>(null);
  const [groundTruthLayouts, setGroundTruthLayouts] = useState<Record<string, ManualIntersectionLayout>>({});
  const [manualNextOffset, setManualNextOffset] = useState(0);
  const lastValidHeadingRef = useRef<number | null>(null);
  const selectionMemoryRef = useRef<SelectionMemory>({ lockedIntersectionId: null });
  const [searchIntersections, setSearchIntersections] = useState<Intersection[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchReady, setSearchReady] = useState(false);
  const searchRequestRef = useRef(0);
  const [status, setStatus] = useState<DataStatus>("idle");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>(() => window.localStorage.getItem("signalnow-view-mode") === "pedestrian" ? "pedestrian" : "driver");
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const [loginOpen, setLoginOpen] = useState(false);
  const [page, setPage] = useState<Page>("map");
  const [signalLoadingId, setSignalLoadingId] = useState<string | null>(null);
  const [signalStatus, setSignalStatus] = useState<Record<string, SignalLoadStatus>>({});
  const changeViewMode = useCallback((mode: ViewMode) => { window.localStorage.setItem("signalnow-view-mode", mode); setViewMode(mode); }, []);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const [debugInfo, setDebugInfo] = useState<DebugInfo>({ apiStatus: "-", itemCount: 0, targetId: "-", matched: false, extractedCount: 0, finalCount: 0, state: "idle", reason: "", signalDiagnostics: [], receivedAt: null });
  const viewportRequestRef = useRef(0);
  const signalRequestRef = useRef(0);
  const signalDataRef = useRef<Map<string, TrafficSignal[]>>(new Map());
  const signalReceivedAtRef = useRef<Map<string, number>>(new Map());
  const signalRefreshInFlightRef = useRef(false);
  const signalRefreshRetryRef = useRef<Map<string, SignalRefreshRetry>>(new Map());

  const handleRegionChange = useCallback((nextRegionId: TrafficRegionId) => {
    if (nextRegionId === regionId) return;
    window.localStorage.setItem("signalnow-region", nextRegionId);
    configureTrafficRegion(nextRegionId);
    viewportRequestRef.current += 1;
    signalRequestRef.current += 1;
    signalDataRef.current.clear();
    signalReceivedAtRef.current.clear();
    signalRefreshInFlightRef.current = false;
    signalRefreshRetryRef.current.clear();
    setRegionId(nextRegionId);
    setIntersections([]);
    setSearchIntersections([]);
    setSearchLoading(false);
    setSearchReady(false);
    searchRequestRef.current += 1;
    setStatus("idle");
    setSelectedId(null);
    setSheetOpen(false);
    setSignalLoadingId(null);
    setSignalStatus({});
    setRecentIds([]);
    setCountdownNow(Date.now());
    setDebugInfo({ apiStatus: "-", itemCount: 0, targetId: "-", matched: false, extractedCount: 0, finalCount: 0, state: "idle", reason: "region-changed", signalDiagnostics: [], receivedAt: null });
  }, [regionId]);

  const handleLoadSearchIntersections = useCallback(async () => {
    if (searchLoading || searchReady) return;
    const requestId = ++searchRequestRef.current;
    const requestedRegion = regionId;
    setSearchLoading(true);
    try {
      const all = await loadIntersectionsForViewport({ south: 0, west: 0, north: 0, east: 0 }, { loadAll: true });
      if (requestId !== searchRequestRef.current || requestedRegion !== regionId) return;
      const hydrated = all.map((intersection) => { const cachedSignals = signalDataRef.current.get(intersection.crsrdId); return cachedSignals ? { ...intersection, signals: cachedSignals } : intersection; });
      setSearchIntersections(hydrated);
      setSearchReady(true);
      debugLog("global search dataset ready", { region: regionId, datasetCount: hydrated.length });
    } catch (error) { if (requestId === searchRequestRef.current) console.error("[SignalNow] 전체 교차로 검색 데이터 로딩 실패", error); } finally { if (requestId === searchRequestRef.current) setSearchLoading(false); }
  }, [regionId, searchLoading, searchReady]);

  const handleViewportChange = useCallback(async (viewport: Viewport) => {
    const requestId = ++viewportRequestRef.current;
    setStatus("loading");
    try {
      const visibleIntersections = await loadIntersectionsForViewport(viewport);
      if (requestId !== viewportRequestRef.current) return;
      const hydrated = visibleIntersections.map((intersection) => {
        const cachedSignals = signalDataRef.current.get(intersection.crsrdId);
        return cachedSignals ? { ...intersection, signals: cachedSignals } : intersection;
      });
      setIntersections(hydrated);
      setStatus("success");
    } catch (error) {
      if (requestId !== viewportRequestRef.current) return;
      console.error("[SignalNow] viewport 교차로 로딩 실패", error);
      setStatus("error");
    }
  }, []);

  useEffect(() => { configureTrafficRegion(regionId); }, [regionId]);

  useEffect(() => {
    if (!selectedId) return;
    setCountdownNow(Date.now());
    const intervalId = window.setInterval(() => {
      const now = Date.now();
      setCountdownNow(now);
      const refreshTargetId = selectedId;
      const receivedAt = signalReceivedAtRef.current.get(refreshTargetId);
      const sourceSignals = signalDataRef.current.get(refreshTargetId);
      if (!receivedAt || !sourceSignals || signalRefreshInFlightRef.current) return;
      const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
      const hasExpiredSignal = sourceSignals.some((signal) => signal.remainingSeconds !== undefined && Math.max(0, signal.remainingSeconds - elapsedSeconds) <= 0);
      const observationExpired = now - receivedAt >= 15_000;
      if (!hasExpiredSignal && !observationExpired) return;
      const retry = signalRefreshRetryRef.current.get(refreshTargetId);
      if (retry && now < retry.nextRetryAt) return;
      signalRefreshInFlightRef.current = true;
      debugLog("signal phase refresh start", { region: regionId, crsrdId: refreshTargetId, reason: "remaining-reached-zero", retryAttempt: retry?.attempt ?? 0 });
      fetchSelectedIntersectionSignals(refreshTargetId, { forceRefresh: true })
        .then((result) => {
          const refreshSucceeded = result.status === "success" && result.signals.length > 0;
          const previousSignals = signalDataRef.current.get(refreshTargetId);
          const previousReceivedAt = signalReceivedAtRef.current.get(refreshTargetId);
          if (refreshSucceeded) {
            const refreshedAt = Date.now();
            signalDataRef.current.set(refreshTargetId, result.signals);
            signalReceivedAtRef.current.set(refreshTargetId, refreshedAt);
            signalRefreshRetryRef.current.delete(refreshTargetId);
            setCountdownNow(refreshedAt);
            setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === refreshTargetId ? { ...intersection, signals: result.signals } : intersection));
          } else {
            signalDataRef.current.delete(refreshTargetId);
            signalReceivedAtRef.current.delete(refreshTargetId);
            setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === refreshTargetId ? { ...intersection, signals: [] } : intersection));
            const previousAttempt = retry?.attempt ?? 0;
            const delay = SIGNAL_REFRESH_BACKOFF_MS[Math.min(previousAttempt, SIGNAL_REFRESH_BACKOFF_MS.length - 1)];
            signalRefreshRetryRef.current.set(refreshTargetId, { attempt: previousAttempt + 1, nextRetryAt: Date.now() + delay });
          }
          setSignalStatus((prev) => ({ ...prev, [refreshTargetId]: result.status }));
          setDebugInfo((info) => ({ ...info, apiStatus: result.debug.apiStatus, itemCount: result.debug.itemCount, targetId: refreshTargetId, matched: result.debug.matched, extractedCount: result.signals.length, finalCount: refreshSucceeded ? result.signals.length : 0, state: result.status, reason: refreshSucceeded ? "" : result.debug.failureReason, signalDiagnostics: result.debug.signalDiagnostics, receivedAt: refreshSucceeded ? Date.now() : previousReceivedAt ?? info.receivedAt }));
        })
        .catch((error) => {
          signalDataRef.current.delete(refreshTargetId);
          signalReceivedAtRef.current.delete(refreshTargetId);
          setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === refreshTargetId ? { ...intersection, signals: [] } : intersection));
          setSignalStatus((prev) => ({ ...prev, [refreshTargetId]: "error" }));
          const retry = signalRefreshRetryRef.current.get(refreshTargetId);
          const previousAttempt = retry?.attempt ?? 0;
          const delay = SIGNAL_REFRESH_BACKOFF_MS[Math.min(previousAttempt, SIGNAL_REFRESH_BACKOFF_MS.length - 1)];
          signalRefreshRetryRef.current.set(refreshTargetId, { attempt: previousAttempt + 1, nextRetryAt: Date.now() + delay });
          debugLog("signal phase refresh exception; clearing expired data", { region: regionId, crsrdId: refreshTargetId, retryInMs: delay, error: error instanceof Error ? error.message : String(error) });
        })
        .finally(() => { signalRefreshInFlightRef.current = false; });
    }, 1000);
    return () => window.clearInterval(intervalId);
  }, [selectedId, regionId]);

  useEffect(() => {
    if (!selectedId || (!sheetOpen && viewMode !== "driver")) {
      if (debugEnabled() && !selectedId) setDebugInfo((info) => ({ ...info, state: "idle", reason: "no-selected-id" }));
      return;
    }
    const currentSignalStatus = signalStatus[selectedId];
    setDebugInfo((info) => ({ ...info, targetId: selectedId, state: currentSignalStatus ?? "loading", reason: "" }));
    if (currentSignalStatus === "loading" || currentSignalStatus === "success" || currentSignalStatus === "empty") return;
    const requestId = ++signalRequestRef.current;
    const safetyTimeoutId = window.setTimeout(() => {
      if (requestId !== signalRequestRef.current) return;
      setSignalStatus((prev) => ({ ...prev, [selectedId]: "error" }));
      setSignalLoadingId((current) => (current === selectedId ? null : current));
    }, 15000);
    setSignalLoadingId(selectedId);
    setSignalStatus((prev) => ({ ...prev, [selectedId]: "loading" }));
    fetchSelectedIntersectionSignals(selectedId)
      .then((result) => {
        if (requestId !== signalRequestRef.current) return;
        const receivedAt = Date.now();
        signalDataRef.current.set(selectedId, result.signals);
        signalReceivedAtRef.current.set(selectedId, receivedAt);
        setCountdownNow(receivedAt);
        if (result.status === "success" && result.signals.length > 0) signalRefreshRetryRef.current.delete(selectedId);
        setSignalStatus((prev) => ({ ...prev, [selectedId]: result.status }));
        setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === selectedId ? { ...intersection, signals: result.signals } : intersection));
      })
      .catch(() => {
        if (requestId !== signalRequestRef.current) return;
        signalDataRef.current.delete(selectedId);
        signalReceivedAtRef.current.delete(selectedId);
        setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === selectedId ? { ...intersection, signals: [] } : intersection));
        setSignalStatus((prev) => ({ ...prev, [selectedId]: "error" }));
      })
      .finally(() => {
        window.clearTimeout(safetyTimeoutId);
        if (requestId !== signalRequestRef.current) return;
        setSignalLoadingId((current) => (current === selectedId ? null : current));
      });
    return () => {};
  }, [selectedId, sheetOpen, regionId, viewMode]);

  const stableHeading = useMemo(() => {
    if (!gpsLocation) return lastValidHeadingRef.current;
    const heading = resolveStableHeading({ lat: gpsLocation.lat, lng: gpsLocation.lng, heading: gpsLocation.heading, speedMps: gpsLocation.speedMps }, lastValidHeadingRef.current);
    if (heading !== null) lastValidHeadingRef.current = heading;
    return heading;
  }, [gpsLocation]);
  const groundTruthBearings = useMemo(() => {
    const result = new Map<string, Array<{ direction: import("@/types/traffic").ApproachDirection; bearing: number }>>();
    for (const intersection of intersections) {
      const layout = groundTruthLayouts[intersection.crsrdId] ?? intersection.groundTruth;
      if (!layout) continue;
      const valid = layout.approaches.flatMap((approach) => {
        const bearing = approach.final?.roadBearing ?? approach.manual?.roadBearing ?? approach.auto?.roadBearing;
        return typeof bearing === "number" && Number.isFinite(bearing) ? [{ direction: approach.direction, bearing }] : [];
      });
      if (valid.length) result.set(intersection.crsrdId, valid);
    }
    return result;
  }, [intersections, groundTruthLayouts]);
  const forwardCandidates = useMemo(() => gpsLocation
    ? rankForwardIntersections({ lat: gpsLocation.lat, lng: gpsLocation.lng }, stableHeading, intersections, groundTruthBearings)
    : [], [gpsLocation, stableHeading, intersections, groundTruthBearings]);
  const selectedForwardCandidate = useMemo(() => {
    const ranked = [...forwardCandidates];
    for (let i = 0; i < manualNextOffset && ranked.length > 1; i += 1) ranked.push(ranked.shift()!);
    return selectIntersectionWithHysteresis(ranked, selectionMemoryRef.current);
  }, [forwardCandidates, manualNextOffset]);
  const nextForwardCandidate = useMemo(() => {
    if (!selectedForwardCandidate) return null;
    return forwardCandidates.find((candidate) => candidate.intersection.crsrdId !== selectedForwardCandidate.intersection.crsrdId) ?? null;
  }, [forwardCandidates, selectedForwardCandidate]);
  useEffect(() => {
    if (viewMode !== "driver" || !selectedForwardCandidate) return;
    const id = selectedForwardCandidate.intersection.crsrdId;
    setSelectedId((current) => current === id ? current : id);
    setSheetOpen(false);
  }, [viewMode, selectedForwardCandidate?.intersection.crsrdId]);
  useEffect(() => {
    const ids = forwardCandidates.slice(0, 3).map((candidate) => candidate.intersection.crsrdId);
    const missing = ids.filter((id) => !groundTruthLayouts[id]);
    if (!missing.length) return;
    const controller = new AbortController();
    void Promise.all(missing.map(async (id) => {
      try {
        const response = await fetch(`/api/ground-truth/${encodeURIComponent(id)}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) return null;
        const layout = await response.json() as ManualIntersectionLayout;
        return layout?.intersectionId === id ? [id, layout] as const : null;
      } catch { return null; }
    })).then((results) => {
      if (controller.signal.aborted) return;
      setGroundTruthLayouts((current) => {
        const next = { ...current };
        for (const result of results) if (result) next[result[0]] = result[1];
        return next;
      });
    });
    return () => controller.abort();
  }, [forwardCandidates, groundTruthLayouts]);
  const selectedIntersection = useMemo(() => {
    if (!selectedId) return null;
    const intersection = intersections.find((item) => item.crsrdId === selectedId) ?? searchIntersections.find((item) => item.crsrdId === selectedId) ?? null;
    if (!intersection) return null;
    const receivedAt = signalReceivedAtRef.current.get(selectedId);
    const sourceSignals = signalDataRef.current.get(selectedId) ?? intersection.signals;
    if (!receivedAt) return { ...intersection, signals: sourceSignals };
    return { ...intersection, signals: getCountdownSignals(sourceSignals, receivedAt, countdownNow) };
  }, [selectedId, intersections, searchIntersections, countdownNow]);

  const recentIntersections = useMemo(() => recentIds.map((id) => intersections.find((intersection) => intersection.crsrdId === id)).filter((i): i is Intersection => i !== undefined), [recentIds, intersections]);
  const recordRecent = useCallback((id: string) => setRecentIds((prev) => [id, ...prev.filter((r) => r !== id)].slice(0, MAX_RECENT)), []);
  const handleSelectIntersection = useCallback((intersectionId: string) => { setSelectedId(intersectionId); setSheetOpen(true); recordRecent(intersectionId); }, [recordRecent]);
  const handleCloseSheet = useCallback(() => { setSheetOpen(false); setSelectedId(null); }, []);
  const handleToggleFavorite = useCallback((intersectionId: string) => setFavorites((prev) => { const next = new Set(prev); if (next.has(intersectionId)) next.delete(intersectionId); else next.add(intersectionId); return next; }), []);
  const handleClearRecent = useCallback(() => setRecentIds([]), []);
  const handleLoginClick = useCallback(() => setLoginOpen(true), []);
  const handleProfileClick = useCallback(() => setPage("mypage"), []);
  const handleBackToMap = useCallback(() => setPage("map"), []);
  const handleSettingsClick = useCallback(() => setPage("settings"), []);
  const panelStatus: DataStatus = status === "loading" ? "loading" : status === "error" ? "error" : "success";
  const selectedSignalStatus = selectedId ? signalStatus[selectedId] : undefined;
  const debug = debugEnabled();

  return (
    <div className="h-svh overflow-hidden bg-background">
      {page === "map" && <div className="relative h-full w-full [--signal-header-height:3.5rem] [--signal-desktop-sheet-width:min(360px,32vw)]">
        <div className={cn("absolute inset-0 transition-[padding] duration-300 ease-out", sheetOpen ? "lg:pr-[var(--signal-desktop-sheet-width)]" : "lg:pr-0")}><KakaoMap intersections={intersections} selectedIntersection={selectedIntersection} selectedIntersectionId={selectedId} favoriteIds={favorites} viewMode={viewMode} region={region} onSelectIntersection={handleSelectIntersection} onViewportChange={handleViewportChange} onLocationUpdate={setGpsLocation} sheetOpen={sheetOpen} /></div>
        {viewMode === "driver" && <DriverSignalCard intersection={selectedForwardCandidate?.intersection ?? null} approachDirection={selectedForwardCandidate?.matchedApproachDirection ?? null} nextIntersection={nextForwardCandidate?.intersection ?? null} receivedAt={selectedForwardCandidate ? signalReceivedAtRef.current.get(selectedForwardCandidate.intersection.crsrdId) ?? null : null} now={countdownNow} onNext={() => { selectionMemoryRef.current.lockedIntersectionId = null; setManualNextOffset((value) => value + 1); }} />}<Header sidePanelOpen={sheetOpen} onLoginClick={handleLoginClick} onProfileClick={handleProfileClick} floating intersections={intersections} searchIntersections={searchIntersections} searchLoading={searchLoading} searchReady={searchReady} onLoadSearchIntersections={handleLoadSearchIntersections} onSelectIntersection={handleSelectIntersection} />
        <div className="pointer-events-none absolute inset-x-3 top-14 z-30 flex justify-center"><div className="rounded-full border border-border/30 bg-background/90 px-4 py-2 text-center text-[11px] font-bold text-foreground shadow-sm backdrop-blur">실제 신호등을 우선 확인하세요 · 주행 중 조작 금지</div></div>
        <div className="pointer-events-none absolute inset-x-3 top-[4rem] z-40 lg:hidden"><div className="pointer-events-auto w-full max-w-[340px]"><SearchPanel mode={viewMode} onModeChange={changeViewMode} intersections={intersections} searchIntersections={searchIntersections} searchLoading={searchLoading} searchReady={searchReady} onLoadSearchIntersections={handleLoadSearchIntersections} onSelect={handleSelectIntersection} region={region} regions={Object.values(TRAFFIC_REGIONS)} onRegionChange={handleRegionChange} /></div></div>
        <div className="pointer-events-none absolute left-4 top-[4.5rem] z-40 hidden lg:block"><div className="pointer-events-auto"><SearchPanel modeOnly mode={viewMode} onModeChange={setViewMode} region={region} regions={Object.values(TRAFFIC_REGIONS)} onRegionChange={handleRegionChange} /></div></div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 hidden lg:flex"><div className="pointer-events-auto m-4 flex items-center gap-3 rounded-xl border border-border/20 bg-card/80 glass px-4 py-2 text-[11px] font-medium text-muted-foreground elevation-2"><span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-signal-green" /> 원활</span><span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-signal-yellow" /> 보통</span><span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-signal-red" /> 혼잡</span><span className="text-muted-foreground/50">정보없음</span><span className="ml-1 flex items-center gap-1 text-muted-foreground/50"><span className="relative flex size-1.5"><span className="absolute inline-flex size-full animate-ping rounded-full bg-signal-green/40" /><span className="relative inline-flex size-1.5 rounded-full bg-signal-green" /></span> API 연동됨</span></div></div>
        {selectedSignalStatus === "error" && <div className="pointer-events-none absolute inset-x-4 bottom-[calc(var(--signal-sheet-height,0px)+1rem)] z-[60] flex justify-center lg:left-4 lg:right-[var(--signal-desktop-sheet-width)]"><div className="pointer-events-auto max-w-[min(520px,calc(100vw-2rem))] rounded-xl border border-destructive/20 bg-background/95 px-4 py-2 text-xs font-medium text-destructive shadow-lg">최신 신호 데이터를 확인할 수 없습니다. 이전 신호는 표시하지 않습니다.</div></div>}
        {debug && <div className="pointer-events-none absolute bottom-4 right-4 z-[70] max-h-[70vh] max-w-[calc(100vw-2rem)] overflow-auto rounded-xl border border-border bg-background/95 px-3 py-2 text-[11px] leading-5 text-foreground shadow-lg">SignalNow Debug</div>}
        <BottomSheet open={sheetOpen && viewMode !== "driver"} intersection={selectedIntersection} status={panelStatus} signalLoading={signalLoadingId === selectedId} viewMode={viewMode} favorites={favorites} recent={recentIntersections} onToggleFavorite={handleToggleFavorite} onSelectRecent={handleSelectIntersection} onClearRecent={handleClearRecent} onClose={handleCloseSheet} />
      </div>}
      {page === "mypage" && <MyPage onBack={handleBackToMap} onSettingsClick={handleSettingsClick} />}
      {page === "settings" && <SettingsPage onBack={handleBackToMap} />}
      <LoginModal open={loginOpen} onOpenChange={setLoginOpen} />
    </div>
  );
}

function DriverSignalCard({ intersection, approachDirection, nextIntersection, receivedAt, now, onNext }: { intersection: Intersection | null; approachDirection: import("@/types/traffic").ApproachDirection | null; nextIntersection: Intersection | null; receivedAt: number | null; now: number; onNext: () => void }) {
  const signals = intersection?.signals.filter((signal) => (approachDirection === null || signal.direction === approachDirection) && (signal.movement === "Straight" || signal.movement === "Left Turn")) ?? [];
  const primary = signals.find((signal) => signal.movement === "Straight") ?? signals.find((signal) => signal.movement === "Left Turn") ?? null;
  const secondary = signals.find((signal) => signal.movement === "Left Turn" && signal !== primary) ?? null;
  const snapshot = createLiveSignalSnapshot({ mode: "driver", intersectionName: intersection?.crsrdNm, signal: primary, receivedAt, now });
  const compact = toCompactLiveSignalSnapshot(snapshot);
  const expanded = toExpandedLiveSignalSnapshot(snapshot);
  const seconds = compact.endAt === null ? null : Math.max(0, Math.ceil((compact.endAt - now) / 1000));
  const colorClass = compact.phaseColor === "green" ? "bg-signal-green" : compact.phaseColor === "yellow" ? "bg-signal-yellow" : compact.phaseColor === "red" ? "bg-signal-red" : "bg-muted";
  const renderSignal = (label: string, signal: TrafficSignal | null) => {
    const item = createLiveSignalSnapshot({ mode: "driver", intersectionName: intersection?.crsrdNm, signal, receivedAt, now });
    const view = toCompactLiveSignalSnapshot(item);
    const remaining = view.endAt === null ? null : Math.max(0, Math.ceil((view.endAt - now) / 1000));
    const color = view.phaseColor === "green" ? "bg-signal-green" : view.phaseColor === "yellow" ? "bg-signal-yellow" : view.phaseColor === "red" ? "bg-signal-red" : "bg-muted";
    return <div className="flex min-w-0 items-center gap-3 rounded-xl bg-muted/35 px-3 py-3"><span className={cn("size-3 shrink-0 rounded-full", color)} /><span className="text-sm font-bold">{label}</span><span className="ml-auto text-xl font-black tabular-nums">{remaining === null ? "--" : remaining + "초"}</span></div>;
  };
  return <section aria-label="주행 신호 안내" className="pointer-events-auto absolute inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+1rem)] z-50 mx-auto max-w-xl rounded-3xl border border-border/40 bg-background/95 p-4 shadow-2xl backdrop-blur-xl">
    <p className="mb-3 text-center text-[11px] font-bold text-muted-foreground">{expanded.disclaimer}</p>
    <h2 className="mb-3 truncate text-lg font-black tracking-tight">{snapshot.intersectionName ?? "전방 교차로 탐색 중"}</h2>
    <div className="grid grid-cols-2 gap-2">{renderSignal("직진", primary?.movement === "Straight" ? primary : null)}{renderSignal("좌회전", secondary ?? (primary?.movement === "Left Turn" ? primary : null))}</div>
    <div className="mt-3 flex items-center justify-between gap-3 border-t border-border/40 pt-3"><p className="min-w-0 truncate text-xs text-muted-foreground">다음 교차로 · {nextIntersection?.crsrdNm ?? "전방 후보 확인 중"}</p><button type="button" onClick={onNext} disabled={!nextIntersection} className="shrink-0 rounded-full bg-primary px-4 py-2 text-xs font-bold text-primary-foreground disabled:opacity-40">다음 교차로</button></div>
    <span className="sr-only">{snapshot.status === "live" ? "신호 데이터 실시간 수신" : snapshot.status === "stale" ? "신호 데이터 오래됨" : "신호 데이터 없음"}</span>
  </section>;
}

function App() {
  return <AuthProvider><ProtectedRoute><AppInner /></ProtectedRoute></AuthProvider>;
}

export default App;
