import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { BottomSheet } from "@/components/BottomSheet";
import { Header } from "@/components/Header";
import { KakaoMap } from "@/components/map/KakaoMap";
import { SearchPanel } from "@/components/SearchPanel";
import { configureTrafficRegion, fetchSelectedIntersectionSignals, type SignalLoadStatus, type SignalDiagnostic, loadIntersectionsForViewport } from "@/services/viewportTrafficService";
import { DEFAULT_TRAFFIC_REGION, TRAFFIC_REGIONS, type TrafficRegionId } from "@/data/regions";
import type { DataStatus, Intersection, TrafficSignal, ViewMode } from "@/types/traffic";
import { useCurrentLocation, type GeoCoords } from "@/hooks/useCurrentLocation";
import type { ManualIntersectionLayout } from "@/types/intersectionLayout";
import { distanceBetweenMeters, rankForwardIntersections, resolveStableHeading, selectIntersectionWithHysteresis, type SelectionMemory } from "@/services/automaticIntersectionSelection";
import { estimatePedestrianSignal } from "@/services/pedestrianSignalEstimationService";
import { createLiveSignalSnapshot, toCompactLiveSignalSnapshot } from "@/services/liveSignalSnapshot";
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
  const [mapViewOpen, setMapViewOpen] = useState(false);
  const { location: focusLocation, getLocation: requestFocusLocation } = useCurrentLocation();
  useEffect(() => { requestFocusLocation(); }, [requestFocusLocation]);
  const region = TRAFFIC_REGIONS[regionId];
  const [intersections, setIntersections] = useState<Intersection[]>([]);
  const [gpsLocation, setGpsLocation] = useState<GeoCoords | null>(null);
  const activeLocation = focusLocation ?? gpsLocation;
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
  const [viewMode, setViewMode] = useState<ViewMode>("driver");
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

  useEffect(() => {
    if (mapViewOpen || !focusLocation) return;
    const pad = 0.012;
    void handleViewportChange({ south: focusLocation.lat - pad, west: focusLocation.lng - pad, north: focusLocation.lat + pad, east: focusLocation.lng + pad });
  }, [mapViewOpen, focusLocation?.lat, focusLocation?.lng, handleViewportChange, regionId]);

  const stableHeading = useMemo(() => {
    if (!activeLocation) return lastValidHeadingRef.current;
    const heading = resolveStableHeading({ lat: activeLocation.lat, lng: activeLocation.lng, heading: activeLocation.heading, speedMps: activeLocation.speedMps }, lastValidHeadingRef.current);
    if (heading !== null) lastValidHeadingRef.current = heading;
    return heading;
  }, [activeLocation]);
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
  const forwardCandidates = useMemo(() => activeLocation
    ? rankForwardIntersections({ lat: activeLocation.lat, lng: activeLocation.lng }, stableHeading, intersections, groundTruthBearings)
    : [], [activeLocation, stableHeading, intersections, groundTruthBearings]);
  const pedestrianCandidates = useMemo(() => activeLocation ? [...intersections]
    .map((intersection) => ({ intersection, distance: distanceBetweenMeters({ lat: activeLocation.lat, lng: activeLocation.lng }, { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot }) }))
    .sort((a, b) => a.distance - b.distance).slice(0, 2).map(({ intersection }) => intersection) : [], [activeLocation, intersections]);
  useEffect(() => {
    if (viewMode !== "pedestrian" || mapViewOpen) return;
    for (const intersection of pedestrianCandidates) {
      const id = intersection.crsrdId;
      if (signalStatus[id] === "loading" || signalStatus[id] === "success" || signalStatus[id] === "empty" || signalStatus[id] === "error") continue;
      setSignalStatus((current) => ({ ...current, [id]: "loading" }));
      void fetchSelectedIntersectionSignals(id).then((result) => {
        const receivedAt = Date.now();
        signalDataRef.current.set(id, result.signals);
        signalReceivedAtRef.current.set(id, receivedAt);
        setIntersections((current) => current.map((item) => item.crsrdId === id ? { ...item, signals: result.signals } : item));
        setSignalStatus((current) => ({ ...current, [id]: result.status }));
      }).catch(() => setSignalStatus((current) => ({ ...current, [id]: "error" })));
    }
  }, [viewMode, mapViewOpen, pedestrianCandidates, signalStatus]);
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
  useEffect(() => {
    if (viewMode !== "pedestrian" || mapViewOpen) return;
    const timer = window.setInterval(() => setCountdownNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [viewMode, mapViewOpen]);
  const panelStatus: DataStatus = status === "loading" ? "loading" : status === "error" ? "error" : "success";
  const selectedSignalStatus = selectedId ? signalStatus[selectedId] : undefined;
  const debug = debugEnabled();

  return (
    <div className="h-svh overflow-hidden bg-background">
      {page === "map" && <div className="relative h-full w-full bg-background">
        {!mapViewOpen ? <>
          <header className="absolute inset-x-0 top-0 z-40 flex min-h-14 items-center justify-between gap-3 border-b border-border/20 bg-background/95 px-4 py-2 backdrop-blur">
            <div className="inline-flex min-h-12 items-center rounded-xl bg-muted/50 p-1" role="group" aria-label="안내 모드">
              <button type="button" aria-pressed={viewMode === "driver"} onClick={() => changeViewMode("driver")} className={cn("min-h-12 min-w-20 rounded-lg px-4 text-sm font-bold", viewMode === "driver" ? "bg-card text-foreground shadow" : "text-muted-foreground")}>운전</button>
              <button type="button" aria-pressed={viewMode === "pedestrian"} onClick={() => changeViewMode("pedestrian")} className={cn("min-h-12 min-w-20 rounded-lg px-4 text-sm font-bold", viewMode === "pedestrian" ? "bg-card text-foreground shadow" : "text-muted-foreground")}>보행</button>
            </div>
            <button type="button" onClick={() => setMapViewOpen(true)} className="min-h-12 min-w-20 rounded-xl border border-border/30 bg-card px-5 text-sm font-bold">지도</button>
          </header>
          <main className="absolute inset-x-0 bottom-0 top-14 flex flex-col items-center justify-center overflow-y-auto px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4">
            {viewMode === "driver" ? <DriverSignalCard intersection={selectedForwardCandidate?.intersection ?? null} approachDirection={selectedForwardCandidate?.matchedApproachDirection ?? null} nextIntersection={nextForwardCandidate?.intersection ?? null} receivedAt={selectedForwardCandidate ? signalReceivedAtRef.current.get(selectedForwardCandidate.intersection.crsrdId) ?? null : null} now={countdownNow} onNext={() => { selectionMemoryRef.current.lockedIntersectionId = null; setManualNextOffset((value) => value + 1); }} /> : <PedestrianFocusView intersections={pedestrianCandidates} now={countdownNow} receivedAtFor={(id) => signalReceivedAtRef.current.get(id) ?? null} />}
          </main>
        </> : <div className="relative h-full w-full [--signal-header-height:3.5rem] [--signal-desktop-sheet-width:min(360px,32vw)]">
          <div className={cn("absolute inset-0 transition-[padding] duration-300 ease-out", sheetOpen ? "lg:pr-[var(--signal-desktop-sheet-width)]" : "lg:pr-0")}><KakaoMap intersections={intersections} selectedIntersection={selectedIntersection} selectedIntersectionId={selectedId} favoriteIds={favorites} viewMode={viewMode} region={region} onSelectIntersection={handleSelectIntersection} onViewportChange={handleViewportChange} onLocationUpdate={setGpsLocation} sheetOpen={sheetOpen} /></div>
          <div className="absolute inset-x-0 top-0 z-[60] flex items-center justify-between gap-3 border-b border-border/20 bg-background/90 px-4 py-2 backdrop-blur">
            <div className="flex min-h-12 items-center gap-2"><button type="button" onClick={() => changeViewMode("driver")} className="min-h-12 rounded-xl px-3 text-sm font-bold">운전으로</button><button type="button" onClick={() => changeViewMode("pedestrian")} className="min-h-12 rounded-xl px-3 text-sm font-bold">보행으로</button></div>
            <button type="button" onClick={() => { setMapViewOpen(false); setSheetOpen(false); }} className="min-h-12 rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground">집중 화면</button>
          </div>
          <div className="absolute right-3 top-16 z-50 w-[min(340px,calc(100vw-1.5rem))] lg:right-auto lg:left-4"><SearchPanel mode={viewMode} onModeChange={changeViewMode} intersections={intersections} searchIntersections={searchIntersections} searchLoading={searchLoading} searchReady={searchReady} onLoadSearchIntersections={handleLoadSearchIntersections} onSelect={handleSelectIntersection} region={region} regions={Object.values(TRAFFIC_REGIONS)} onRegionChange={handleRegionChange} /></div>
          <Header sidePanelOpen={sheetOpen} onLoginClick={handleLoginClick} onProfileClick={handleProfileClick} floating intersections={[]} />
          {selectedSignalStatus === "error" && <div className="absolute bottom-4 left-4 right-4 z-[60] rounded-xl bg-background/95 px-4 py-3 text-xs text-destructive">최신 신호 데이터를 확인할 수 없습니다. 이전 신호는 표시하지 않습니다.</div>}
          {debug && <div className="absolute bottom-4 right-4 z-[70] rounded-xl border bg-background/95 px-3 py-2 text-[11px]">SignalNow Debug</div>}
          <BottomSheet open={sheetOpen} intersection={selectedIntersection} status={panelStatus} signalLoading={signalLoadingId === selectedId} viewMode={viewMode} favorites={favorites} recent={recentIntersections} onToggleFavorite={handleToggleFavorite} onSelectRecent={handleSelectIntersection} onClearRecent={handleClearRecent} onClose={handleCloseSheet} />
        </div>}
      </div>}
      {page === "mypage" && <MyPage onBack={handleBackToMap} onSettingsClick={handleSettingsClick} />}
      {page === "settings" && <SettingsPage onBack={handleBackToMap} />}
      <LoginModal open={loginOpen} onOpenChange={setLoginOpen} />
    </div>
  );
}

function DriverSignalCard({ intersection, approachDirection, nextIntersection, receivedAt, now, onNext }: { intersection: Intersection | null; approachDirection: import("@/types/traffic").ApproachDirection | null; nextIntersection: Intersection | null; receivedAt: number | null; now: number; onNext: () => void }) {
  const signals = intersection?.signals.filter((signal) => (approachDirection === null || signal.direction === approachDirection) && (signal.movement === "Straight" || signal.movement === "Left Turn")) ?? [];
  const straight = signals.find((signal) => signal.movement === "Straight") ?? null;
  const left = signals.find((signal) => signal.movement === "Left Turn") ?? null;
  const intersectionName = intersection?.crsrdNm ?? null;
  const straightSnapshot = createLiveSignalSnapshot({ mode: "driver", intersectionName, signal: straight, receivedAt, now });
  const leftSnapshot = createLiveSignalSnapshot({ mode: "driver", intersectionName, signal: left, receivedAt, now });
  if (!intersection) return <section aria-label="운전 집중 신호 안내" className="mx-auto w-full max-w-xl rounded-3xl border border-border/30 bg-card p-6 text-center"><h1 className="text-xl font-black">교차로 확인 중</h1><p className="mt-2 text-xs font-semibold text-muted-foreground">실제 신호 우선 · 조작 금지</p></section>;
  const tile = (label: string, item: ReturnType<typeof createLiveSignalSnapshot>) => {
    const live = toCompactLiveSignalSnapshot(item);
    const seconds = live.endAt === null ? null : Math.max(0, Math.ceil((live.endAt - now) / 1000));
    const tileStatus = item.status === "live" && seconds !== null ? "live" : item.status === "stale" ? "stale" : "unavailable";
    const color = tileStatus !== "live" ? "bg-muted" : live.phaseColor === "green" ? "bg-signal-green" : live.phaseColor === "yellow" ? "bg-signal-yellow" : live.phaseColor === "red" ? "bg-signal-red" : "bg-muted";
    const textColor = tileStatus !== "live" ? "text-muted-foreground" : live.phaseColor === "green" ? "text-signal-green" : live.phaseColor === "yellow" ? "text-signal-yellow" : live.phaseColor === "red" ? "text-signal-red" : "text-muted-foreground";
    return <div className="flex min-h-44 min-w-0 flex-col justify-between rounded-3xl border border-border/30 bg-card p-4 shadow-sm sm:min-h-52 sm:p-6">
      <div className="flex items-center gap-2"><span className={cn("size-4 shrink-0 rounded-full", color)} /><span className="text-base font-extrabold">{label}</span></div>
      <div className={cn("text-center text-5xl font-black tabular-nums tracking-tight sm:text-7xl", textColor)}>{tileStatus === "live" ? seconds : "--"}{tileStatus === "live" && <span className="ml-1 text-xl">초</span>}</div>
      <p className="text-center text-sm font-bold text-muted-foreground">{tileStatus === "live" ? "실시간 신호" : tileStatus === "stale" ? "갱신 끊김" : "--"}</p>
    </div>;
  };
  return <section aria-label="운전 집중 신호 안내" className="mx-auto flex w-full max-w-2xl flex-col gap-4">
    <div className="grid grid-cols-2 gap-3">{tile("직진", straightSnapshot)}{tile("좌회전", leftSnapshot)}</div>
    <div className="min-w-0"><h1 className="truncate text-xl font-black tracking-tight">{intersectionName ?? "교차로 확인 중"}</h1><p className="mt-1 text-xs font-semibold text-muted-foreground">실제 신호 우선 · 조작 금지</p></div>
    <p className="truncate text-sm font-bold text-muted-foreground">다음 · {nextIntersection?.crsrdNm ?? "확인 중"}</p>
    <button type="button" onClick={onNext} disabled={!nextIntersection} className="min-h-12 w-full rounded-2xl bg-primary px-5 text-base font-extrabold text-primary-foreground disabled:opacity-40">다음 교차로</button>
  </section>;
}

function PedestrianFocusView({ intersections, now, receivedAtFor }: { intersections: Intersection[]; now: number; receivedAtFor: (id: string) => number | null }) {
  if (intersections.length === 0) return <div className="w-full max-w-xl rounded-3xl border border-border/30 bg-card p-6 text-center"><h1 className="text-xl font-black">횡단보도 확인 중</h1><p className="mt-2 text-sm text-muted-foreground">주변 교차로와 보행 신호 데이터를 확인하고 있습니다.</p></div>;
  return <section aria-label="보행 집중 안내" className="mx-auto flex w-full max-w-2xl flex-col gap-4">
    <p className="rounded-xl bg-muted px-4 py-3 text-center text-sm font-extrabold">현장 보행신호 우선</p>
    {intersections.map((intersection) => {
      const receivedAt = receivedAtFor(intersection.crsrdId);
      const sourceSignals = receivedAt === null ? intersection.signals : getCountdownSignals(intersection.signals, receivedAt, now);
      const actual = sourceSignals.filter((signal) => signal.movement === "Pedestrian");
      const estimate = estimatePedestrianSignal(intersection.crsrdId, sourceSignals);
      const signal = actual[0];
      const isEstimated = !signal;
      const status = signal ? signal.state === "protected-Movement-Allowed" ? "보행 신호" : signal.state === "protected-clearance" ? "보행 종료 단계" : "대기" : estimate.available ? estimate.status === "walk" ? "보행 가능 시점 후보" : "대기" : "신호 확인 불가";
      const seconds = signal?.remainingSeconds ?? estimate.estimatedChangeInSeconds;
      const color = signal?.state === "protected-Movement-Allowed" ? "text-signal-green" : signal?.state === "protected-clearance" ? "text-signal-yellow" : signal ? "text-signal-red" : "text-muted-foreground";
      return <article key={intersection.crsrdId} className="rounded-3xl border border-border/30 bg-card p-5 shadow-sm">
        <div className="flex items-center justify-between gap-3"><h2 className="min-w-0 truncate text-lg font-black">{intersection.crsrdNm}</h2>{isEstimated && <span className="shrink-0 rounded-full bg-signal-yellow/15 px-3 py-1 text-xs font-extrabold text-signal-yellow">추정</span>}</div>
        <div className={cn("mt-4 text-center text-4xl font-black tabular-nums", color)}>{seconds === undefined ? "--" : Math.max(0, Math.floor(seconds))}{seconds !== undefined && <span className="ml-1 text-base">초</span>}</div>
        <p className="mt-2 text-center text-sm font-bold">{status}</p>
        <p className="mt-2 text-center text-xs font-medium text-muted-foreground">{isEstimated ? "차량 신호 관측 기반 참고값이며 실제 보행신호가 아닙니다." : "실제 보행신호 데이터 · 현장 표시를 우선 확인하세요."}</p>
      </article>;
    })}
  </section>;
}

function App() {
  return <AuthProvider><ProtectedRoute><AppInner /></ProtectedRoute></AuthProvider>;
}

export default App;
