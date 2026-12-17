import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { BottomSheet } from "@/components/BottomSheet";
import { Header } from "@/components/Header";
import { KakaoMap } from "@/components/map/KakaoMap";
import { SearchPanel } from "@/components/SearchPanel";
import { configureTrafficRegion, fetchSelectedIntersectionSignals, type SignalLoadStatus, type SignalDiagnostic, loadIntersectionsForViewport } from "@/services/viewportTrafficService";
import { DEFAULT_TRAFFIC_REGION, TRAFFIC_REGIONS, type TrafficRegionId } from "@/data/regions";
import type { DataStatus, Intersection, TrafficSignal, ViewMode } from "@/types/traffic";
import { useCurrentLocation, type GeoCoords } from "@/hooks/useCurrentLocation";
import type { ManualIntersectionLayout } from "@/types/intersectionLayout";
import { bearingBetweenDegrees, distanceBetweenMeters, distanceToPolylineMeters, rankForwardIntersections, projectIntersectionsOntoRoute, resolveStableHeading, selectIntersectionWithHysteresis, type IntersectionCandidate, type SelectionMemory } from "@/services/automaticIntersectionSelection";
import { createLiveSignalSnapshot, toCompactLiveSignalSnapshot } from "@/services/liveSignalSnapshot";
import { cn } from "@/lib/utils";
import type { DriveScenarioId, DriveSimulationRoute, DriveSimulationState, DriveSimulationSample, DriveRoutePoint } from "@/services/driveSimulator";
const DriveSimulatorHud = lazy(() => import("@/components/DriveSimulatorHud"));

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
  return signals.map((signal) => {
    if (signal.remainingSeconds === undefined) return signal;
    const remainingSeconds = signal.remainingSeconds - elapsedSeconds;
    return { ...signal, remainingSeconds: remainingSeconds > 0 ? remainingSeconds : undefined };
  });
}

function getStoredRegion(): TrafficRegionId {
  const stored = window.localStorage.getItem("signalnow-region");
  return stored && Object.prototype.hasOwnProperty.call(TRAFFIC_REGIONS, stored) && TRAFFIC_REGIONS[stored as TrafficRegionId].availability === "active" ? stored as TrafficRegionId : DEFAULT_TRAFFIC_REGION;
}

function AppInner() {
  const simulatorEnabled = useMemo(() => { const query = new URLSearchParams(window.location.search); return query.get("sim") === "1" || query.get("debug") === "1"; }, []);
  const [simModule, setSimModule] = useState<typeof import("@/services/driveSimulator") | null>(null);
  const [simScenario, setSimScenario] = useState<DriveScenarioId>("continuous");
  const [roadRouteRevision, setRoadRouteRevision] = useState(0);
  const [simRoute, setSimRoute] = useState<DriveSimulationRoute | null>(null);
  const simStateRef = useRef<DriveSimulationState | null>(null);
  const simRouteKeyRef = useRef("");
  const [simSample, setSimSample] = useState<DriveSimulationSample | null>(null);
  const [simPlaying, setSimPlaying] = useState(false);
  const [simMultiplier, setSimMultiplier] = useState<1 | 2 | 4>(1);
  const [simNoiseEnabled, setSimNoiseEnabled] = useState(true);
  const [simError, setSimError] = useState<string | null>(null);
  const [routeStage, setRouteStage] = useState<"idle"|"picking_origin"|"picking_destination"|"ready">("idle");
  const [routeDraftPoints, setRouteDraftPoints] = useState<DriveRoutePoint[]>([]);
  const [routeEndpoints, setRouteEndpoints] = useState<DriveRoutePoint[]>([]);
  const routeSelectionRef = useRef<DriveRoutePoint[]>([]);
  const simDatasetLoadedRef = useRef(false);
  const [regionId, setRegionId] = useState<TrafficRegionId>(() => getStoredRegion());
  const [mapViewOpen, setMapViewOpen] = useState(false);
  const currentRegionIdRef = useRef(regionId);
  currentRegionIdRef.current = regionId;
  const { location: focusLocation, getLocation: requestFocusLocation, error: locationError, loading: locationLoading } = useCurrentLocation();
  useEffect(() => { if (!simulatorEnabled) requestFocusLocation(); }, [requestFocusLocation, simulatorEnabled]);
  useEffect(() => { if (!simulatorEnabled) return; let cancelled=false; void import("@/services/driveSimulator").then(module=>{if(!cancelled)setSimModule(module);}).catch(error=>{if(!cancelled)setSimError(error instanceof Error?error.message:String(error));}); return()=>{cancelled=true;}; },[simulatorEnabled]);
  const region = TRAFFIC_REGIONS[regionId];
  const [intersections, setIntersections] = useState<Intersection[]>([]);
  const [gpsLocation, setGpsLocation] = useState<GeoCoords | null>(null);
  const activeLocation: GeoCoords | null = simSample ? {lat:simSample.lat,lng:simSample.lng,accuracy:1,heading:simSample.heading,speedMps:simSample.speedMps} : focusLocation ?? gpsLocation;
  const [groundTruthLayouts, setGroundTruthLayouts] = useState<Record<string, ManualIntersectionLayout>>({});
  const lastValidHeadingRef = useRef<number | null>(null);
  const lastHeadingPositionRef = useRef<{ lat: number; lng: number } | null>(null);
  const selectionMemoryRef = useRef<SelectionMemory>({ lockedIntersectionId: null });
  const [searchIntersections, setSearchIntersections] = useState<Intersection[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchReady, setSearchReady] = useState(false);
  const searchRequestRef = useRef(0);
  const [status, setStatus] = useState<DataStatus>("idle");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("driver");
  const [selectionRevision, setSelectionRevision] = useState(0);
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
  const signalRouteRequestRef = useRef<Set<string>>(new Set());
  const liveRoadRouteRef = useRef<{ points: DriveRoutePoint[]; fetchedAt: number; origin: GeoCoords } | null>(null);
  const liveRoadRouteRequestRef = useRef(false);
  const liveRoadRouteAttemptAtRef = useRef(0);
  const liveRoadRouteSequenceRef = useRef(0);
  // In-flight requests prevent overlap; resolved IDs cache both layouts and null/failures for this session.
  const groundTruthRequestRef = useRef<Set<string>>(new Set());
  const groundTruthResolvedRef = useRef<Set<string>>(new Set());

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
    signalRouteRequestRef.current.clear();
    liveRoadRouteRef.current = null;
    liveRoadRouteSequenceRef.current += 1;
    liveRoadRouteRequestRef.current = false;
    liveRoadRouteAttemptAtRef.current = 0;
    groundTruthRequestRef.current.clear();
    groundTruthResolvedRef.current.clear();
    simDatasetLoadedRef.current = false;
    simRouteKeyRef.current = "";
    setSimRoute(null);
    setSimSample(null);
    setSimPlaying(false);
    selectionMemoryRef.current.lockedIntersectionId = null;
    selectionMemoryRef.current.lockedCandidate = null;
    selectionMemoryRef.current.lastUserPosition = null;
    setRegionId(nextRegionId);
    setIntersections([]);
    setGroundTruthLayouts({});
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
  useEffect(()=>{if(!simulatorEnabled||!simModule||simDatasetLoadedRef.current)return;let cancelled=false;const pad=.095;void loadIntersectionsForViewport({south:region.center.lat-pad,west:region.center.lng-pad,north:region.center.lat+pad,east:region.center.lng+pad}).then(loaded=>{if(cancelled)return;setIntersections(current=>{const merged=new Map(current.map(item=>[item.crsrdId,item]));for(const item of loaded)merged.set(item.crsrdId,{...item,signals:merged.get(item.crsrdId)?.signals??item.signals});return[...merged.values()];});simDatasetLoadedRef.current=true;}).catch(error=>{if(!cancelled)setSimError(error instanceof Error?error.message:String(error));});return()=>{cancelled=true;};},[simulatorEnabled,simModule,region.center.lat,region.center.lng]);
  useEffect(()=>{if(!simulatorEnabled||!simModule||intersections.length<3||routeStage==="ready"||routeStage==="picking_origin"||routeStage==="picking_destination")return;const key=simScenario+":"+intersections.map(item=>item.crsrdId+"@"+item.mapCtptIntLat+","+item.mapCtptIntLot).join("|");if(simRouteKeyRef.current===key)return;simRouteKeyRef.current=key;const route=simModule.buildDriveRoute(intersections,region.center,simScenario);if(!route){setSimError("실제 교차로 데이터가 부족해 경로를 생성하지 못했습니다. 울산 지도 중심 주변 교차로 로딩을 확인하세요.");setSimRoute(null);simStateRef.current=null;setSimSample(null);return;}const state=simModule.createDriveSimulation(route);simStateRef.current=state;selectionMemoryRef.current={lockedIntersectionId:null};setSimRoute(route);setSimSample(simModule.sampleDriveSimulation(route,state,simNoiseEnabled));setSimError(null);setSimPlaying(false);},[simulatorEnabled,simModule,intersections,region.center.lat,region.center.lng,simScenario,routeStage]);
  useEffect(()=>{if(!simulatorEnabled||!simModule||!simRoute||!simPlaying)return;const timer=window.setInterval(()=>{const current=simStateRef.current;if(!current)return;const tick=simModule.advanceDriveSimulation(simRoute,current,200,simMultiplier,simNoiseEnabled);simStateRef.current=tick.state;setSimSample(tick.sample);if(tick.state.distanceMeters>=simRoute.totalDistanceMeters)setSimPlaying(false);},200);return()=>window.clearInterval(timer);},[simulatorEnabled,simModule,simRoute,simPlaying,simMultiplier,simNoiseEnabled]);
  const handleRoutePoint = useCallback(async (point: DriveRoutePoint) => {
    if(!simulatorEnabled||!simModule)return;
    if(routeStage==="picking_origin"){
      if(!Number.isFinite(point.lat)||!Number.isFinite(point.lng))return;
      routeSelectionRef.current=[point];setRouteEndpoints([point]);setRouteDraftPoints([point]);setRouteStage("picking_destination");setSimError(null);
      return;
    }
    if(routeStage!=="picking_destination"||!Number.isFinite(point.lat)||!Number.isFinite(point.lng))return;
    const origin=routeSelectionRef.current[0];if(!origin)return;
    const endpoints=[origin,point];routeSelectionRef.current=endpoints;setRouteEndpoints(endpoints);setSimPlaying(false);
    try{
      const query=new URLSearchParams({origin:`${origin.lng},${origin.lat}`,destination:`${point.lng},${point.lat}`});
      const response=await fetch(`/api/directions?${query.toString()}`);
      const payload=await response.json() as {points?:DriveRoutePoint[];error?:string};
      if(!response.ok||!Array.isArray(payload.points)||payload.points.length<2)throw new Error(payload.error||"카카오모빌리티 경로 조회 실패");
      const route=simModule.buildCustomDriveRoute(payload.points,intersections,simScenario);if(!route)throw new Error("실제 도로 폴리라인을 시뮬레이터 경로로 변환하지 못했습니다.");
      simRouteKeyRef.current="custom:kakao-directions:"+Date.now();
      simStateRef.current=simModule.createDriveSimulation(route);selectionMemoryRef.current={lockedIntersectionId:null};setSimRoute(route);setSimSample(simModule.sampleDriveSimulation(route,simStateRef.current,false));setRouteDraftPoints(payload.points);setRouteStage("ready");setSimError(null);
    }catch(error){setRouteStage("picking_destination");setRouteDraftPoints([origin]);setSimError(`실제 도로 경로 생성 실패: ${error instanceof Error?error.message:String(error)} · 도착지를 다시 선택하세요.`);}
  },[simulatorEnabled,simModule,routeStage,intersections,simScenario]);
  const toggleRouteDrawing=useCallback(()=>{
    if(!simulatorEnabled)return;
    setSimPlaying(false);
    if(routeStage==="picking_origin"||routeStage==="picking_destination"){setRouteStage("idle");setRouteEndpoints([]);setRouteDraftPoints([]);routeSelectionRef.current=[];}
    else{setRouteStage("picking_origin");setRouteEndpoints([]);setRouteDraftPoints([]);routeSelectionRef.current=[];setSimError(null);}
    setMapViewOpen(true);setSheetOpen(false);
  },[simulatorEnabled,routeStage]);
  const resetSimulator=useCallback(()=>{if(!simModule||!simRoute)return;const state=simModule.createDriveSimulation(simRoute);simStateRef.current=state;setSimSample(simModule.sampleDriveSimulation(simRoute,state,simNoiseEnabled));setSimPlaying(false);selectionMemoryRef.current={lockedIntersectionId:null};},[simModule,simRoute,simNoiseEnabled]);
  const seekSimulator=useCallback((progress:number)=>{if(!simModule||!simRoute||!simStateRef.current)return;const tick=simModule.seekDriveSimulation(simRoute,simStateRef.current,progress,simNoiseEnabled);simStateRef.current=tick.state;setSimSample(tick.sample);},[simModule,simRoute,simNoiseEnabled]);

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
    const pad = 0.02;
    void handleViewportChange({ south: focusLocation.lat - pad, west: focusLocation.lng - pad, north: focusLocation.lat + pad, east: focusLocation.lng + pad });
  }, [mapViewOpen, focusLocation?.lat, focusLocation?.lng, handleViewportChange, regionId]);

  const stableHeading = useMemo(() => {
    if (!activeLocation) return lastValidHeadingRef.current;
    const previousPosition = lastHeadingPositionRef.current;
    const movementBearing = previousPosition && distanceBetweenMeters(previousPosition, activeLocation) >= 3
      ? bearingBetweenDegrees(previousPosition, activeLocation)
      : null;
    const heading = resolveStableHeading({
      lat: activeLocation.lat,
      lng: activeLocation.lng,
      heading: activeLocation.heading ?? movementBearing,
      speedMps: activeLocation.speedMps,
    }, lastValidHeadingRef.current, 5 / 3.6);
    lastHeadingPositionRef.current = { lat: activeLocation.lat, lng: activeLocation.lng };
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
  const routeEligibleIntersections = useMemo(() => intersections.filter((intersection) => {
    const groundTruth = groundTruthLayouts[intersection.crsrdId] ?? intersection.groundTruth;
    return groundTruth?.routeExcluded !== true;
  }), [intersections, groundTruthLayouts]);
  const forwardDiscoveryCandidates = useMemo(() => activeLocation
    ? rankForwardIntersections({ lat: activeLocation.lat, lng: activeLocation.lng }, stableHeading, routeEligibleIntersections, groundTruthBearings, { includeUnmatchedApproaches: true })
    : [], [activeLocation, stableHeading, routeEligibleIntersections, groundTruthBearings]);

  // Live driving: ask Kakao for the actual road path to a point 1.5 km along the
  // current heading. Refresh at 15 s intervals, or immediately after >35 m deviation.
  useEffect(() => {
    if (simulatorEnabled || viewMode !== "driver" || mapViewOpen || !activeLocation || stableHeading === null) return;
    const now = Date.now();
    const previous = liveRoadRouteRef.current;
    const deviationMeters = previous ? distanceToPolylineMeters(activeLocation, previous.points) : Number.POSITIVE_INFINITY;
    const dueByTime = now - liveRoadRouteAttemptAtRef.current >= 15_000;
    const deviated = Boolean(previous && deviationMeters > 35);
    if ((!dueByTime && !deviated) || liveRoadRouteRequestRef.current) return;
    if (deviated) {
      liveRoadRouteRef.current = null;
      setRoadRouteRevision((value) => value + 1);
    }
    liveRoadRouteAttemptAtRef.current = now;

    const bearing = stableHeading * Math.PI / 180;
    const angularDistance = 1_500 / 6_371_000;
    const lat1 = activeLocation.lat * Math.PI / 180;
    const lng1 = activeLocation.lng * Math.PI / 180;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(angularDistance) + Math.cos(lat1) * Math.sin(angularDistance) * Math.cos(bearing));
    const lng2 = lng1 + Math.atan2(Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(lat1), Math.cos(angularDistance) - Math.sin(lat1) * Math.sin(lat2));
    const destination = { lat: lat2 * 180 / Math.PI, lng: ((lng2 * 180 / Math.PI + 540) % 360) - 180 };
    const sequence = ++liveRoadRouteSequenceRef.current;
    liveRoadRouteRequestRef.current = true;
    const query = new URLSearchParams({
      origin: `${activeLocation.lng},${activeLocation.lat}`,
      destination: `${destination.lng},${destination.lat}`,
    });
    void fetch(`/api/directions?${query.toString()}`)
      .then(async (response) => {
        const payload = await response.json() as { points?: DriveRoutePoint[]; error?: string };
        if (!response.ok || !Array.isArray(payload.points) || payload.points.length < 2) throw new Error(payload.error || "Kakao route unavailable");
        if (sequence !== liveRoadRouteSequenceRef.current) return;
        liveRoadRouteRef.current = { points: payload.points, fetchedAt: Date.now(), origin: activeLocation };
        debugLog("live Kakao forward route updated", { pointCount: payload.points.length, deviationMeters, deviated });
        setRoadRouteRevision((value) => value + 1);
      })
      .catch((error) => {
        if (sequence === liveRoadRouteSequenceRef.current) debugLog("live Kakao forward route failed", { reason: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => { if (sequence === liveRoadRouteSequenceRef.current) liveRoadRouteRequestRef.current = false; });
  }, [simulatorEnabled, viewMode, mapViewOpen, activeLocation?.lat, activeLocation?.lng, stableHeading]);

  const forwardCandidates = useMemo(() => {
    if (!activeLocation) return [];
    const route = simulatorEnabled ? simRoute?.points ?? [] : liveRoadRouteRef.current?.points ?? [];
    if (route.length >= 2) return projectIntersectionsOntoRoute(
      route, { lat: activeLocation.lat, lng: activeLocation.lng }, routeEligibleIntersections, groundTruthBearings,
    );
    if (simulatorEnabled) return rankForwardIntersections(
      { lat: activeLocation.lat, lng: activeLocation.lng }, stableHeading, routeEligibleIntersections, groundTruthBearings, { includeUnmatchedApproaches: true },
    );
    return [];
  }, [simulatorEnabled, simRoute, activeLocation, stableHeading, routeEligibleIntersections, groundTruthBearings, roadRouteRevision]);
  const pedestrianCandidates = useMemo(() => activeLocation ? [...intersections]
    .map((intersection) => ({ intersection, distanceMeters: distanceBetweenMeters({ lat: activeLocation.lat, lng: activeLocation.lng }, { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot }) }))
    .sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, 2) : [], [activeLocation, intersections]);
  const selectedForwardCandidate = useMemo(() => selectIntersectionWithHysteresis(
    forwardCandidates,
    selectionMemoryRef.current,
    activeLocation ? { lat: activeLocation.lat, lng: activeLocation.lng } : undefined,
    stableHeading,
    { acquireDistanceMeters: 1_600 },
  ), [forwardCandidates, activeLocation, stableHeading, selectionRevision]);
  const forwardRoute = useMemo(() => selectedForwardCandidate
    ? [selectedForwardCandidate, ...forwardCandidates.filter((candidate) => candidate.intersection.crsrdId !== selectedForwardCandidate.intersection.crsrdId)].slice(0, 3)
    : [],
  [forwardCandidates, selectedForwardCandidate]);
  // All road-matched intersections stay visible; the first three receive rank emphasis.
  const forwardRouteIds = useMemo(() => [...forwardRoute, ...forwardCandidates.filter((candidate) => !forwardRoute.some((ranked) => ranked.intersection.crsrdId === candidate.intersection.crsrdId))].map((candidate) => candidate.intersection.crsrdId), [forwardRoute, forwardCandidates]);

  useEffect(() => {
    if (viewMode !== "driver" || sheetOpen) return;
    if (!selectedForwardCandidate) {
      setSelectedId((current) => current === null ? current : null);
      return;
    }
    const id = selectedForwardCandidate.intersection.crsrdId;
    setSelectedId((current) => current === id ? current : id);
    setSheetOpen(false);
  }, [viewMode, sheetOpen, selectedForwardCandidate?.intersection.crsrdId]);
  useEffect(() => {
    // Ground Truth is only a calibration aid: query the three highest-priority
    // forward candidates, never the wider discovery list on every 200 ms tick.
    const targets = forwardDiscoveryCandidates.slice(0, 3);
    const missing = targets
      .map((candidate) => candidate.intersection.crsrdId)
      .filter((id) =>
        !groundTruthLayouts[id] &&
        !groundTruthResolvedRef.current.has(id) &&
        !groundTruthRequestRef.current.has(id)
      );
    if (!missing.length) return;

    const requestedRegion = regionId;
    missing.forEach((id) => groundTruthRequestRef.current.add(id));
    void Promise.all(missing.map(async (id) => {
      let result: readonly [string, ManualIntersectionLayout] | null = null;
      try {
        const response = await fetch(`/api/ground-truth/${encodeURIComponent(id)}`, { cache: "no-store" });
        if (response.ok) {
          const layout = await response.json() as ManualIntersectionLayout | null;
          // Cache null as a completed lookup too; AUTO intersections commonly have no layout.
          if (layout && layout.intersectionId === id) result = [id, layout] as const;
        }
      } catch {
        // Treat an unavailable optional calibration record as resolved for this session.
      } finally {
        groundTruthRequestRef.current.delete(id);
        if (requestedRegion === currentRegionIdRef.current) {
          groundTruthResolvedRef.current.add(id);
        }
      }
      return result;
    })).then((results) => {
      if (requestedRegion !== currentRegionIdRef.current) return;
      const layouts = results.filter((result): result is readonly [string, ManualIntersectionLayout] => result !== null);
      if (!layouts.length) return;
      setGroundTruthLayouts((current) => {
        const next = { ...current };
        for (const [id, layout] of layouts) next[id] = layout;
        return next;
      });
    });
  }, [forwardDiscoveryCandidates, groundTruthLayouts, regionId]);
  useEffect(() => {
    if (viewMode !== "driver" || mapViewOpen) return;
    const targets = forwardRoute.slice(1).filter((candidate) => {
      const id = candidate.intersection.crsrdId;
      return !signalRouteRequestRef.current.has(id) && signalStatus[id] !== "loading" && signalStatus[id] !== "success" && signalStatus[id] !== "empty" && signalStatus[id] !== "error";
    });
    if (!targets.length) return;
    for (const candidate of targets) {
      const id = candidate.intersection.crsrdId;
      signalRouteRequestRef.current.add(id);
      setSignalStatus((current) => ({ ...current, [id]: "loading" }));
      const requestedRegion = regionId;
      void fetchSelectedIntersectionSignals(id).then((result) => {
        if (requestedRegion !== currentRegionIdRef.current) return;
        if (result.status === "success" && result.signals.length > 0) {
          const receivedAt = Date.now();
          signalDataRef.current.set(id, result.signals);
          signalReceivedAtRef.current.set(id, receivedAt);
          setIntersections((current) => current.map((item) => item.crsrdId === id ? { ...item, signals: result.signals } : item));
        } else {
          signalDataRef.current.delete(id);
          signalReceivedAtRef.current.delete(id);
          setIntersections((current) => current.map((item) => item.crsrdId === id ? { ...item, signals: [] } : item));
        }
        setSignalStatus((current) => ({ ...current, [id]: result.status }));
      }).catch(() => {
        if (requestedRegion !== currentRegionIdRef.current) return;
        signalDataRef.current.delete(id);
        signalReceivedAtRef.current.delete(id);
        setIntersections((current) => current.map((item) => item.crsrdId === id ? { ...item, signals: [] } : item));
        setSignalStatus((current) => ({ ...current, [id]: "error" }));
      }).finally(() => signalRouteRequestRef.current.delete(id));
    }
  }, [viewMode, mapViewOpen, forwardRoute]);

  const selectedIntersection = useMemo(() => {
    if (!selectedId) return null;
    const intersection = intersections.find((item) => item.crsrdId === selectedId) ?? searchIntersections.find((item) => item.crsrdId === selectedId) ?? null;
    if (!intersection) return null;
    const receivedAt = signalReceivedAtRef.current.get(selectedId);
    const sourceSignals = signalDataRef.current.get(selectedId) ?? intersection.signals;
    if (!receivedAt) return { ...intersection, signals: sourceSignals };
    return { ...intersection, signals: getCountdownSignals(sourceSignals, receivedAt, countdownNow) };
  }, [selectedId, intersections, searchIntersections, countdownNow]);

  const recentIntersections = useMemo(() => recentIds.map((id) => intersections.find((intersection) => intersection.crsrdId === id) ?? searchIntersections.find((intersection) => intersection.crsrdId === id)).filter((i): i is Intersection => i !== undefined), [recentIds, intersections, searchIntersections]);
  const favoriteIntersections = useMemo(() => [...new Map<string, Intersection>([...intersections, ...searchIntersections].map((item): [string, Intersection] => [item.crsrdId, item])).values()].filter((item) => favorites.has(item.crsrdId)), [intersections, searchIntersections, favorites]);
  const recordRecent = useCallback((id: string) => setRecentIds((prev) => [id, ...prev.filter((r) => r !== id)].slice(0, MAX_RECENT)), []);
  const handleSelectIntersection = useCallback((intersectionId: string) => { setSelectedId(intersectionId); setSheetOpen(true); recordRecent(intersectionId); }, [recordRecent]);
  const handleAdvanceToNextIntersection = useCallback((candidate: IntersectionCandidate | undefined) => {
    if (!candidate) return;
    selectionMemoryRef.current.lockedIntersectionId = candidate.intersection.crsrdId;
    selectionMemoryRef.current.lockedCandidate = candidate;
    selectionMemoryRef.current.lastUserPosition = activeLocation ? { lat: activeLocation.lat, lng: activeLocation.lng } : null;
    setSelectionRevision((revision) => revision + 1);
    setSelectedId(candidate.intersection.crsrdId);
  }, [activeLocation]);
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
  useEffect(() => {
    if (page !== "map" || mapViewOpen || !("wakeLock" in navigator)) return;
    const wakeLockApi = (navigator as Navigator & { wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void>; addEventListener: (type: "release", listener: () => void) => void }> } }).wakeLock;
    if (!wakeLockApi) return;
    let disposed = false;
    let sentinel: { release: () => Promise<void>; addEventListener: (type: "release", listener: () => void) => void } | null = null;
    const acquire = async () => {
      if (disposed || document.visibilityState !== "visible" || sentinel) return;
      try {
        const lock = await wakeLockApi.request("screen");
        if (disposed) { await lock.release().catch(() => undefined); return; }
        sentinel = lock;
        lock.addEventListener("release", () => { sentinel = null; });
      } catch {
        // Wake Lock is optional; unsupported browsers and background transitions must not interrupt guidance.
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void acquire();
      else if (sentinel) { const current = sentinel; sentinel = null; void current.release().catch(() => undefined); }
    };
    void acquire();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (sentinel) { const current = sentinel; sentinel = null; void current.release().catch(() => undefined); }
    };
  }, [page, mapViewOpen, viewMode]);

  const panelStatus: DataStatus = status === "loading" ? "loading" : status === "error" ? "error" : "success";
  const selectedSignalStatus = selectedId ? signalStatus[selectedId] : undefined;
  const debug = debugEnabled();

  return (
    <div className="h-[100svh] overflow-hidden bg-background">
      {page === "map" && <div className="relative h-full w-full bg-background">
        {!mapViewOpen ? <>
          <header className="absolute inset-x-0 top-0 z-40 flex min-h-14 items-center justify-between gap-3 border-b border-border/20 bg-background/95 px-4 py-2 backdrop-blur">
            <div className="inline-flex min-h-12 items-center rounded-xl bg-muted/50 p-1" role="group" aria-label="안내 모드">
              <button type="button" aria-pressed={viewMode === "driver"} onClick={() => changeViewMode("driver")} className={cn("min-h-12 min-w-20 rounded-lg px-4 text-sm font-bold", viewMode === "driver" ? "bg-card text-foreground shadow" : "text-muted-foreground")}>운전</button>
              <button type="button" aria-pressed={viewMode === "pedestrian"} onClick={() => changeViewMode("pedestrian")} className={cn("min-h-12 min-w-20 rounded-lg px-4 text-sm font-bold", viewMode === "pedestrian" ? "bg-card text-foreground shadow" : "text-muted-foreground")}>보행</button>
            </div>
            <button type="button" onClick={onOpenMap} className="min-h-12 min-w-20 rounded-xl border border-border/30 bg-card px-5 text-sm font-bold">지도</button>
          </header>
          <main className={cn("absolute inset-x-0 bottom-0 top-14 flex min-h-0 flex-col items-stretch justify-start overflow-hidden px-3 pt-2", viewMode === "driver" ? (simulatorEnabled ? "pb-[calc(7.25rem+env(safe-area-inset-bottom))]" : "pb-[max(0.5rem,env(safe-area-inset-bottom))]") : "overflow-y-auto px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4")}>
            {viewMode === "driver" ? <DriverSignalCard route={forwardRoute} receivedAtFor={(id) => signalReceivedAtRef.current.get(id) ?? null} now={countdownNow} onAdvanceNext={() => handleAdvanceToNextIntersection(forwardRoute[1])} location={activeLocation} regionName={region.name} locationError={locationError} locationLoading={locationLoading} onOpenMap={() => setMapViewOpen(true)} /> : <PedestrianFocusView intersections={pedestrianCandidates} now={countdownNow} receivedAtFor={(id) => signalReceivedAtRef.current.get(id) ?? null} />}
          </main>
        </> : <div className="relative h-full w-full [--signal-header-height:3.5rem] [--signal-desktop-sheet-width:min(360px,32vw)]">
          <div className={cn("absolute inset-0 transition-[padding] duration-300 ease-out", sheetOpen ? "lg:pr-[var(--signal-desktop-sheet-width)]" : "lg:pr-0")}><KakaoMap routeDrawingEnabled={simulatorEnabled && mapViewOpen && (routeStage==="picking_origin"||routeStage==="picking_destination")} routeDraftPoints={routeDraftPoints} routeEndpoints={routeEndpoints} onRoutePoint={handleRoutePoint} intersections={intersections} forwardRouteIds={forwardRouteIds} selectedIntersection={selectedIntersection} selectedIntersectionId={selectedId} favoriteIds={favorites} viewMode={viewMode} region={region} onSelectIntersection={handleSelectIntersection} onViewportChange={handleViewportChange} onLocationUpdate={setGpsLocation} locationOverride={simSample ? {lat:simSample.lat,lng:simSample.lng,accuracy:1,heading:simSample.heading,speedMps:simSample.speedMps} : null} simulationActive={simulatorEnabled && Boolean(simSample)} sheetOpen={sheetOpen} /></div>
          <div className="absolute inset-x-0 top-0 z-[60] flex items-center justify-between gap-3 border-b border-border/20 bg-background/90 px-4 py-2 backdrop-blur">
            <div className="flex min-h-12 items-center gap-2"><button type="button" onClick={() => changeViewMode("driver")} className="min-h-12 rounded-xl px-3 text-sm font-bold">운전으로</button><button type="button" onClick={() => changeViewMode("pedestrian")} className="min-h-12 rounded-xl px-3 text-sm font-bold">보행으로</button></div>
            <button type="button" onClick={() => { setMapViewOpen(false); setSheetOpen(false); }} className="min-h-12 rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground">집중 화면</button>
          </div>
          <div className="absolute right-3 top-16 z-50 w-[min(340px,calc(100vw-1.5rem))] lg:right-auto lg:left-4"><SearchPanel hideModeToggle mode={viewMode} onModeChange={changeViewMode} intersections={intersections} searchIntersections={searchIntersections} searchLoading={searchLoading} searchReady={searchReady} onLoadSearchIntersections={handleLoadSearchIntersections} onSelect={handleSelectIntersection} onSearchFocus={() => setSheetOpen(false)} region={region} regions={Object.values(TRAFFIC_REGIONS)} onRegionChange={handleRegionChange} /></div>
          <Header sidePanelOpen={sheetOpen} onLoginClick={handleLoginClick} onProfileClick={handleProfileClick} floating intersections={[]} />
          {selectedSignalStatus === "error" && <div className="absolute bottom-4 left-4 right-4 z-[60] rounded-xl bg-background/95 px-4 py-3 text-xs text-destructive">최신 신호 데이터를 확인할 수 없습니다. 이전 신호는 표시하지 않습니다.</div>}
          {debug && <div className="absolute bottom-4 right-4 z-[70] rounded-xl border bg-background/95 px-3 py-2 text-[11px]">SignalNow Debug</div>}
          <BottomSheet open={sheetOpen} intersection={selectedIntersection} favoriteIntersections={favoriteIntersections} liveSignalReceived={Boolean(selectedId && selectedSignalStatus === "success" && signalReceivedAtRef.current.has(selectedId) && selectedIntersection?.signals.length)} status={panelStatus} signalLoading={signalLoadingId === selectedId} viewMode={viewMode} favorites={favorites} recent={recentIntersections} onToggleFavorite={handleToggleFavorite} onSelectRecent={handleSelectIntersection} onClearRecent={handleClearRecent} onClose={handleCloseSheet} />
        </div>}
      </div>}
      {page === "mypage" && <MyPage onBack={handleBackToMap} onSettingsClick={handleSettingsClick} />}
      {page === "settings" && <SettingsPage onBack={handleBackToMap} />}
      {simulatorEnabled && <Suspense fallback={null}><DriveSimulatorHud route={simRoute} sample={simSample ? {...simSample,heading:stableHeading ?? simSample.heading,lockState:selectedForwardCandidate ? "LOCKED" : simSample.lockState, targetIntersectionId:selectedForwardCandidate?.intersection.crsrdId ?? simSample.targetIntersectionId,targetIntersectionName:selectedForwardCandidate?.intersection.crsrdNm ?? simSample.targetIntersectionName,targetDistanceMeters:selectedForwardCandidate?.distanceMeters ?? simSample.targetDistanceMeters,crossTrackMeters:selectedForwardCandidate?.crossTrackDistanceMeters ?? simSample.crossTrackMeters} : null} scenario={simScenario} playing={simPlaying} multiplier={simMultiplier} noiseEnabled={simNoiseEnabled} error={simError} onScenarioChange={scenario=>{setSimScenario(scenario);setSimPlaying(false);setRouteStage("idle");setRouteEndpoints([]);setRouteDraftPoints([]);routeSelectionRef.current=[];simRouteKeyRef.current="";}} onPlayChange={setSimPlaying} onReset={resetSimulator} onMultiplierChange={setSimMultiplier} onNoiseChange={enabled=>{setSimNoiseEnabled(enabled);if(simModule&&simRoute&&simStateRef.current)setSimSample(simModule.sampleDriveSimulation(simRoute,simStateRef.current,enabled));}} onSeek={seekSimulator} routeStage={routeStage} onToggleRouteDrawing={toggleRouteDrawing}/></Suspense>}
            <LoginModal open={loginOpen} onOpenChange={setLoginOpen} />
    </div>
  );
}

function formatRouteDistance(distanceMeters: number): string {
  if (!Number.isFinite(distanceMeters)) return "--";
  const step = distanceMeters < 100 ? 5 : 10;
  return `${Math.max(0, Math.round(distanceMeters / step) * step)}m`;
}

function DriverSignalCard({ route, receivedAtFor, now, onAdvanceNext, location, regionName, locationError, locationLoading, onOpenMap }: { route: IntersectionCandidate[]; receivedAtFor: (id: string) => number | null; now: number; onAdvanceNext: () => void; location: GeoCoords | null; regionName: string; locationError: string | null; locationLoading: boolean; onOpenMap: () => void }) {
  const current = route[0] ?? null;
  const nextCandidate = route[1] ?? null;
  const nextIntersection = nextCandidate?.intersection ?? null;
  const intersection = current?.intersection ?? null;
  const approachDirection = current?.matchedApproachDirection ?? null;
  const signals = intersection && approachDirection !== null ? intersection.signals.filter((signal) => signal.direction === approachDirection && (signal.movement === "Straight" || signal.movement === "Left Turn")) : [];
  const straight = signals.find((signal) => signal.movement === "Straight") ?? null;
  const left = signals.find((signal) => signal.movement === "Left Turn") ?? null;
  const intersectionName = intersection?.crsrdNm ?? null;
  const receivedAt = intersection ? receivedAtFor(intersection.crsrdId) : null;
  const straightSnapshot = createLiveSignalSnapshot({ mode: "driver", intersectionName, signal: straight, receivedAt, now });
  const leftSnapshot = createLiveSignalSnapshot({ mode: "driver", intersectionName, signal: left, receivedAt, now });
  if (!intersection) {
    const gps = location;
    const gpsHealthy = Boolean(gps && Number.isFinite(gps.accuracy) && gps.accuracy <= 150);
    const gpsLabel = gpsHealthy
      ? `GPS 수신 양호 · ${region.name}`
      : locationError === "permission_denied"
        ? "위치 권한을 확인해주세요"
        : locationLoading
          ? "GPS 위치 수신 중"
          : locationError === "unsupported"
            ? "이 기기에서 위치 기능을 사용할 수 없습니다"
            : locationError === "location_accuracy_low"
              ? "GPS 정확도 개선 중"
              : "GPS 신호 확인 중";
    return <section aria-label="전방 교차로 탐색" className="mx-auto flex h-full min-h-0 w-full max-w-2xl flex-col gap-3">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-2 text-center">
        <div className="relative mb-5 aspect-[1.55/1] w-full max-w-[340px] overflow-hidden rounded-3xl border border-border/60 bg-card/70 shadow-sm" role="img" aria-label="전방 도로 경로를 스캔하는 애니메이션">
          <div className="absolute inset-x-0 top-0 h-1/2 bg-gradient-to-b from-primary/10 to-transparent" />
          <svg viewBox="0 0 340 220" className="relative h-full w-full" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id="road-scan-lane" x1="170" y1="70" x2="170" y2="220" gradientUnits="userSpaceOnUse"><stop stopColor="currentColor" stopOpacity=".12"/><stop offset="1" stopColor="currentColor" stopOpacity=".62"/></linearGradient>
              <linearGradient id="road-scan-wave" x1="170" y1="70" x2="170" y2="200" gradientUnits="userSpaceOnUse"><stop stopColor="currentColor" stopOpacity=".05"/><stop offset=".55" stopColor="currentColor" stopOpacity=".65"/><stop offset="1" stopColor="currentColor" stopOpacity="0"/></linearGradient>
            </defs>
            <g className="text-muted-foreground" stroke="url(#road-scan-lane)" strokeWidth="2">
              <path d="M18 220 L143 70"/><path d="M322 220 L197 70"/>
              <path d="M170 220 L170 70" strokeDasharray="7 12" opacity=".35"/>
              <path d="M65 220 L151 70" opacity=".45"/><path d="M275 220 L189 70" opacity=".45"/>
            </g>
            <g stroke="currentColor" className="text-primary" strokeWidth="1.5" opacity=".55">
              <path d="M42 185 H298" opacity=".18"/><path d="M72 150 H268" opacity=".25"/><path d="M105 116 H235" opacity=".35"/>
            </g>
            <path d="M170 205 L170 78" stroke="url(#road-scan-wave)" strokeWidth="3" strokeDasharray="14 18">
              <animate attributeName="stroke-dashoffset" values="0;-64" dur="1.8s" repeatCount="indefinite"/>
            </path>
            <g className="text-primary" stroke="currentColor" fill="none">
              <ellipse cx="170" cy="185" rx="22" ry="4" strokeWidth="1.5"><animate attributeName="rx" values="22;115" dur="2.4s" repeatCount="indefinite"/><animate attributeName="ry" values="4;18" dur="2.4s" repeatCount="indefinite"/><animate attributeName="opacity" values=".65;.04" dur="2.4s" repeatCount="indefinite"/></ellipse>
              <ellipse cx="170" cy="185" rx="22" ry="4" strokeWidth="1.5"><animate attributeName="rx" values="22;115" dur="2.4s" begin="1.2s" repeatCount="indefinite"/><animate attributeName="ry" values="4;18" dur="2.4s" begin="1.2s" repeatCount="indefinite"/><animate attributeName="opacity" values=".65;.04" dur="2.4s" begin="1.2s" repeatCount="indefinite"/></ellipse>
              <path d="M154 83 L170 65 L186 83 M170 65 V104" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
            </g>
          </svg>
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-primary/20 bg-background/85 px-3 py-1 text-[10px] font-bold tracking-[.18em] text-primary backdrop-blur">FORWARD SCAN</div>
        </div>
        <h1 className="text-xl font-black tracking-tight sm:text-2xl">전방 신호등 경로 분석 중</h1>
        <p className="mt-2 max-w-sm text-sm font-medium leading-relaxed text-muted-foreground">주행을 시작하면 전방 교차로 신호가 자동으로 표시됩니다</p>
        <div className="mt-5 inline-flex min-h-11 max-w-full items-center gap-2 rounded-full border border-border bg-card px-4 py-2 shadow-sm">
          <span className={cn("relative size-2.5 shrink-0 rounded-full", gpsHealthy ? "bg-emerald-500" : "bg-muted-foreground")}>
            {gpsHealthy && <span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/70" />}
          </span>
          <span className="truncate text-xs font-bold text-foreground">{gpsLabel}</span>
        </div>
      </div>
      <div className="shrink-0 space-y-3">
        <button type="button" onClick={() => setMapViewOpen(true)} className="flex min-h-[52px] w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-extrabold text-primary-foreground shadow-sm transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2">
          <span>지도에서 주변 교차로 선택</span><span aria-hidden="true">→</span>
        </button>
        <p className="text-center text-[11px] font-semibold text-muted-foreground">실제 신호 우선 · 주행 중 조작 금지</p>
      </div>
    </section>;
  }
  const tile = (label: string, item: ReturnType<typeof createLiveSignalSnapshot>) => {
    const live = toCompactLiveSignalSnapshot(item);
    const seconds = live.endAt === null ? null : Math.max(0, Math.ceil((live.endAt - now) / 1000));
    const tileStatus = item.status === "live" ? "live" : item.status === "stale" ? "stale" : "unavailable";
    const phase = tileStatus === "live" ? live.phaseColor : null;
    const cardTone = phase === "green" ? "bg-emerald-950/90 border-2 border-emerald-500" : phase === "red" ? "bg-rose-950/90 border-2 border-rose-500" : phase === "yellow" ? "bg-amber-950/90 border-2 border-amber-500" : "bg-[#131B2E] border border-slate-800";
    const badgeTone = phase === "green" ? "bg-emerald-500 text-slate-950" : phase === "red" ? "bg-rose-500 text-white" : phase === "yellow" ? "bg-amber-500 text-slate-950" : "bg-slate-800 text-slate-400";
    const badgeLabel = phase === "green" ? "진행 · 실시간" : phase === "red" ? "정지 · 실시간" : phase === "yellow" ? "주의 · 실시간" : tileStatus === "stale" ? "확인 중" : "미연동";
    return <div className={cn("flex min-h-[220px] min-w-0 flex-1 flex-col items-center justify-between rounded-2xl p-3 shadow-lg sm:p-5", cardTone)}>
      <div className="w-full text-center text-base font-extrabold text-slate-200">{label}</div>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
        <div className="text-6xl font-black tabular-nums tracking-tighter text-white sm:text-7xl">{tileStatus === "live" && seconds !== null ? seconds : "--"}</div>
        {tileStatus === "live" && seconds !== null && <span className="mt-1 text-sm font-bold text-white/80">초</span>}
      </div>
      <span className={cn("inline-flex min-h-9 items-center justify-center rounded-full px-3 py-2 text-center text-xs font-black", badgeTone)}>{badgeLabel}</span>
    </div>;
  };
  const routeSignalSummary = (candidate: IntersectionCandidate) => {
    const item = candidate.intersection;
    const itemReceivedAt = receivedAtFor(item.crsrdId);
    const approachSignals = item.signals.filter((signal) => signal.direction === candidate.matchedApproachDirection && (signal.movement === "Straight" || signal.movement === "Left Turn"));
    const summary = (movement: "Straight" | "Left Turn") => {
      const signal = approachSignals.find((entry) => entry.movement === movement) ?? null;
      const snapshot = createLiveSignalSnapshot({ mode: "driver", intersectionName: item.crsrdNm, signal, receivedAt: itemReceivedAt, now });
      const seconds = snapshot.endAt === null ? null : Math.max(0, Math.ceil((snapshot.endAt - now) / 1000));
      const label = movement === "Straight" ? "직진" : "좌회전";
      const hasLiveCountdown = snapshot.status === "live" && seconds !== null;
      const livePhase = snapshot.status === "live" ? snapshot.phaseColor : null;
      const tone = livePhase === "green" ? "bg-emerald-600 text-white" : livePhase === "red" ? "bg-rose-600 text-white" : "bg-slate-800 text-slate-400";
      return <span className={cn("whitespace-nowrap rounded-full px-2 py-1 text-[10px] font-extrabold tabular-nums", tone)}>{label} {hasLiveCountdown ? `${seconds}초` : snapshot.status === "live" ? "실시간" : snapshot.status === "stale" ? "확인 중" : "미연동"}</span>;
    };
    return <div className="flex shrink-0 items-center gap-3">{summary("Straight")}{summary("Left Turn")}</div>;
  };
  return <section aria-label="운전 집중 신호 안내" className="mx-auto flex h-full min-h-0 w-full max-w-2xl flex-col gap-2">
    <div className="min-w-0 shrink-0">
      <div className="flex min-w-0 items-center gap-3">
        <h1 className="min-w-0 flex-1 truncate text-xl font-black tracking-tight">{intersectionName}</h1>
        <span className="shrink-0 rounded-xl bg-primary px-3 py-2 text-base font-black tabular-nums text-primary-foreground">{formatRouteDistance(current?.distanceMeters ?? 0)} 앞</span>
      </div>
      <p className="mt-1 truncate whitespace-nowrap text-[10px] font-semibold text-muted-foreground">실제 신호 우선 · 주행 중 조작 금지</p>
    </div>
    <div className="grid min-h-[220px] flex-1 grid-cols-2 gap-3">{tile("직진", straightSnapshot)}{tile("좌회전", leftSnapshot)}</div>
    <div className="min-h-0 shrink-0 overflow-hidden rounded-xl border border-slate-800 bg-[#0B1220] divide-y divide-slate-800">
      {route.slice(1, 3).map((candidate, index) => <div key={candidate.intersection.crsrdId} className="flex min-w-0 items-center justify-between gap-3 px-3 py-2">
        <div className="min-w-0 flex-1"><p className="text-[10px] font-extrabold text-slate-500">{index === 0 ? "2순위 · 다음" : "3순위 · 다다음"}</p><p className="truncate text-sm font-bold text-slate-200">{candidate.intersection.crsrdNm}</p></div>
        <div className="flex shrink-0 flex-col items-end gap-1"><span className="text-sm font-black tabular-nums text-slate-300">{formatRouteDistance(candidate.distanceMeters)} 앞</span>{routeSignalSummary(candidate)}</div>
      </div>)}
    </div>
    <button type="button" disabled={!nextIntersection} onClick={onAdvanceNext} className="flex min-h-[54px] w-full shrink-0 items-center justify-center rounded-xl bg-primary px-4 py-3 text-sm font-extrabold text-primary-foreground disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400">
      다음 교차로로 넘기기
    </button>
  </section>;
}

function PedestrianFocusView({ intersections, now, receivedAtFor }: { intersections: Array<{ intersection: Intersection; distanceMeters: number }>; now: number; receivedAtFor: (id: string) => number | null }) {
  if (intersections.length === 0) return <div className="flex min-h-0 flex-1 flex-col items-center justify-center text-center"><div className="relative mb-5 grid size-20 place-items-center"><span className="absolute inset-0 animate-ping rounded-full border-2 border-primary/20" /><span className="absolute inset-3 rounded-full bg-primary/10" /><span className="relative size-3 rounded-full bg-primary" /></div><h1 className="text-xl font-black">횡단보도 확인 중</h1><p className="mt-2 text-sm text-muted-foreground">실시간 보행 신호를 확인하고 있습니다</p></div>;
  return <section aria-label="보행 집중 안내" className="mx-auto flex w-full max-w-2xl flex-col gap-3">
    <p className="rounded-xl bg-muted px-4 py-3 text-center text-sm font-extrabold">현장 보행신호 우선 · 주변을 확인한 뒤 이동하세요</p>
    {intersections.map(({ intersection, distanceMeters }) => {
      const receivedAt = receivedAtFor(intersection.crsrdId);
      const sourceSignals = receivedAt === null ? intersection.signals : getCountdownSignals(intersection.signals, receivedAt, now);
      const signal = sourceSignals.find((entry) => entry.movement === "Pedestrian");
      const waiting = !signal;
      const allowed = signal?.state === "protected-Movement-Allowed";
      const clearance = signal?.state === "protected-clearance";
      const seconds = signal?.remainingSeconds;
      const action = waiting ? "보행 신호 확인 중" : allowed ? "지금 건널 수 있어요" : clearance ? "보행 종료 · 대기" : "정지 · 기다리세요";
      const extended = signal as (typeof signal & { estimated?: boolean; isEstimated?: boolean }) | undefined;
      const estimated = Boolean(extended?.estimated || extended?.isEstimated);
      const canCross = Boolean(receivedAt !== null && !estimated && !waiting && allowed);
      const cardTone = estimated ? "border-amber-400 bg-amber-50/90 dark:border-amber-700 dark:bg-amber-950/30" : canCross ? "border-emerald-400 bg-emerald-50/90 dark:border-emerald-700 dark:bg-emerald-950/35" : "border-rose-300 bg-rose-50/90 dark:border-rose-800 dark:bg-rose-950/30";
      const actionTone = estimated ? "text-amber-800 dark:text-amber-200" : canCross ? "text-emerald-800 dark:text-emerald-200" : "text-rose-800 dark:text-rose-200";
      return <article key={intersection.crsrdId} className={cn("rounded-3xl border-2 p-4 shadow-sm sm:p-5", cardTone)}>
        <div className="flex min-w-0 items-center gap-2"><h2 className="min-w-0 flex-1 truncate text-lg font-black">{intersection.crsrdNm}</h2><span className="shrink-0 rounded-lg bg-background/70 px-3 py-1.5 text-sm font-black tabular-nums">{formatRouteDistance(distanceMeters)} 앞</span></div>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2"><span className={cn("text-center text-xl font-black tracking-tight", actionTone)}>{action}</span>{estimated && <span className="rounded-full border border-amber-400 bg-amber-50 px-2.5 py-1 text-[10px] font-black text-amber-800">추정</span>}</div>
        {!waiting && seconds !== undefined && <div className={cn("mt-2 text-center text-2xl font-black tabular-nums", actionTone)}>{Math.max(0, Math.floor(seconds))}<span className="ml-1 text-sm">초</span></div>}
        <p className="mt-2 text-center text-[11px] font-semibold text-muted-foreground">현장 보행 신호를 반드시 확인하세요</p>
      </article>;
    })}
  </section>;
}

function App() {
  return <AuthProvider><ProtectedRoute><AppInner /></ProtectedRoute></AuthProvider>;
}

export default App;
