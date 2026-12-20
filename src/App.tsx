import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { BottomSheet } from "@/components/BottomSheet";
import { Header } from "@/components/Header";
import { KakaoMap } from "@/components/map/KakaoMap";
import { SearchPanel } from "@/components/SearchPanel";
import { configureTrafficRegion, fetchSelectedIntersectionSignals, getTrafficRegionIntersectionCount, type SignalLoadStatus, type SignalDiagnostic, loadIntersectionsForViewport } from "@/services/viewportTrafficService";
import { DEFAULT_TRAFFIC_REGION, TRAFFIC_REGIONS, type TrafficRegionId } from "@/data/regions";
import type { DataStatus, Intersection, TrafficSignal, ViewMode } from "@/types/traffic";
import { useCurrentLocation, type GeoCoords } from "@/hooks/useCurrentLocation";
import type { ManualIntersectionLayout } from "@/types/intersectionLayout";
import { bearingBetweenDegrees, distanceBetweenMeters, distanceToPolylineMeters, rankForwardIntersections, projectIntersectionsOntoRoute, resolveStableHeading, selectIntersectionWithHysteresis, type IntersectionCandidate, type SelectionMemory } from "@/services/automaticIntersectionSelection";
import { adjustProviderRemainingSeconds, sanitizeRemainingSeconds, createLiveSignalSnapshot, toCompactLiveSignalSnapshot, shouldPreserveSignalCountdown } from "@/services/liveSignalSnapshot";
import { cn } from "@/lib/utils";
import { Footprints, Volume2, VolumeX } from "lucide-react";
import type { DriveScenarioId, DriveSimulationRoute, DriveSimulationState, DriveSimulationSample, DriveRoutePoint } from "@/services/driveSimulator";
const DriveSimulatorHud = lazy(() => import("@/components/DriveSimulatorHud"));

import { AuthProvider } from "@/auth/context/AuthContext";
import { LoginModal } from "@/auth/components/LoginModal";
import { MyPage } from "@/auth/pages/MyPage";
import { ProtectedRoute } from "@/auth/components/ProtectedRoute";
import { SettingsPage } from "@/auth/pages/SettingsPage";
import { LegalLinks } from "@/pages/LegalPages";

const MAX_RECENT = 5;
const SIGNAL_REFRESH_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
type AccidentRiskArea = { lat: number; lng: number; name: string; causes: string[]; accidentCount: number };
type DetectedRegion = { siDo: string; guGun: string; legalCode: string; districtCode: string; siDoName: string; guGunName: string; fullName: string };
const REGION_ID_BY_SIDO: Record<string, TrafficRegionId> = { "11":"seoul","26":"busan","27":"daegu","28":"incheon","29":"gwangju","30":"daejeon","31":"ulsan","36":"sejong","41":"gyeonggi","51":"gangwon","43":"chungbuk","44":"chungnam","52":"jeonbuk","46":"jeonnam","47":"gyeongbuk","48":"gyeongnam","50":"jeju" };
type Page = "map" | "mypage" | "settings";
type Viewport = { south: number; west: number; north: number; east: number };
type DebugInfo = { apiStatus: string; itemCount: number; targetId: string; matched: boolean; extractedCount: number; finalCount: number; state: string; reason: string; signalDiagnostics: SignalDiagnostic[]; receivedAt: number | null };
type SignalRefreshRetry = { attempt: number; nextRetryAt: number };
const debugEnabled = () => new URLSearchParams(window.location.search).get("debug") === "1";
const debugLog = (message: string, data: Record<string, unknown>) => { if (debugEnabled()) console.log(`[SignalNow debug] ${message}`, data); };

function getCountdownSignals(signals: TrafficSignal[], receivedAt: number, now: number): TrafficSignal[] {
  const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
  return signals.map((signal) => {
    const adjusted = adjustProviderRemainingSeconds(sanitizeRemainingSeconds(signal.remainingSeconds));
    if (adjusted === undefined) return { ...signal, remainingSeconds: undefined };
    const remainingSeconds = adjusted - elapsedSeconds;
    return { ...signal, remainingSeconds: Math.max(0, remainingSeconds) };
  });
}

function getStoredRegion(): TrafficRegionId {
  const stored = window.localStorage.getItem("signalnow-region");
  return stored && Object.prototype.hasOwnProperty.call(TRAFFIC_REGIONS, stored) ? stored as TrafficRegionId : DEFAULT_TRAFFIC_REGION;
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
  const [detectedRegion, setDetectedRegion] = useState<DetectedRegion | null>(null);
  const regionLookupPositionRef = useRef<{lat:number;lng:number;at:number}|null>(null);
  const regionLookupControllerRef = useRef<AbortController | null>(null);
  const locationViewportRef = useRef<{lat:number;lng:number;districtCode:string}|null>(null);
  const mapRegionLookupPositionRef = useRef<{lat:number;lng:number;at:number}|null>(null);
  const activeDistrictCodeRef = useRef("");
  const regionLookupSequenceRef = useRef(0);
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
  const [accidentRiskAreas, setAccidentRiskAreas] = useState<AccidentRiskArea[]>([]);
  const [voiceGuidanceEnabled, setVoiceGuidanceEnabled] = useState(false);
  const spokenIntersectionIdsRef = useRef<Set<string>>(new Set());
  const signalPhaseByIntersectionRef = useRef<Map<string, TrafficSignal["state"]>>(new Map());
  const spokenAnnouncementKeysRef = useRef<Set<string>>(new Set());
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const [loginOpen, setLoginOpen] = useState(false);
  const [page, setPage] = useState<Page>("map");
  const [signalLoadingId, setSignalLoadingId] = useState<string | null>(null);
  const [signalStatus, setSignalStatus] = useState<Record<string, SignalLoadStatus>>({});
  const changeViewMode = useCallback((mode: ViewMode) => { window.localStorage.setItem("signalnow-view-mode", mode); setViewMode(mode); }, []);
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  const [diagnosticsVisible, setDiagnosticsVisible] = useState(false);
  const titleTapRef = useRef<{ count: number; startedAt: number }>({ count: 0, startedAt: 0 });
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
    setDetectedRegion(null);
    regionLookupPositionRef.current = null;
    activeDistrictCodeRef.current = ""; locationViewportRef.current = null;
    spokenIntersectionIdsRef.current.clear();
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
    currentRegionIdRef.current = nextRegionId;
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
    // A map pan/zoom is also a region-navigation action: resolve its center so
    // crossing a province boundary switches the provider query, even without GPS.
    const mapCenter = { lat: (viewport.south + viewport.north) / 2, lng: (viewport.west + viewport.east) / 2 };
    const previousMapLookup = mapRegionLookupPositionRef.current;
    if (!previousMapLookup || Date.now() - previousMapLookup.at >= 30_000 || distanceBetweenMeters(previousMapLookup, mapCenter) >= 800) {
      mapRegionLookupPositionRef.current = { ...mapCenter, at: Date.now() };
      void fetch(`/api/region?${new URLSearchParams({ lat: String(mapCenter.lat), lng: String(mapCenter.lng) })}`, { cache: "no-store" })
        .then(async (response) => { if (!response.ok) throw new Error("map region lookup failed"); return await response.json() as DetectedRegion; })
        .then((result) => {
          const nextId = REGION_ID_BY_SIDO[result.siDo];
          if (!nextId || !result.legalCode) return;
          if (nextId !== currentRegionIdRef.current) handleRegionChange(nextId);
          activeDistrictCodeRef.current = result.districtCode;
          setDetectedRegion(result);
        })
        .catch(() => { mapRegionLookupPositionRef.current = null; });
    }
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
  }, [handleRegionChange]);

  useEffect(() => { configureTrafficRegion(regionId); }, [regionId, detectedRegion?.districtCode]);
  useEffect(() => {
    if (!activeLocation || activeLocation.accuracy > 500) return;
    const previous = regionLookupPositionRef.current;
    if (previous && Date.now() - previous.at < 60_000 && distanceBetweenMeters({lat:previous.lat,lng:previous.lng}, {lat:activeLocation.lat,lng:activeLocation.lng}) < 400) return;
    const sequence = ++regionLookupSequenceRef.current;
    regionLookupControllerRef.current?.abort();
    const controller = new AbortController();
    regionLookupControllerRef.current = controller;
    regionLookupPositionRef.current = {lat:activeLocation.lat,lng:activeLocation.lng,at:Date.now()};
    const timer = window.setTimeout(() => controller.abort(), 8_000);
    const query = new URLSearchParams({lat:String(activeLocation.lat),lng:String(activeLocation.lng)});
    void fetch(`/api/region?${query}`, {cache:"no-store",signal:controller.signal})
      .then(async response => { if(!response.ok) throw new Error("region lookup failed"); return await response.json() as DetectedRegion; })
      .then(result => {
        if(sequence!==regionLookupSequenceRef.current || !result.legalCode || !REGION_ID_BY_SIDO[result.siDo]) return;
        setDetectedRegion(result);
        const nextId=REGION_ID_BY_SIDO[result.siDo];
        const districtChanged=activeDistrictCodeRef.current!==result.districtCode;
        activeDistrictCodeRef.current=result.districtCode;
        if(nextId!==currentRegionIdRef.current || districtChanged){
          currentRegionIdRef.current=nextId;
          if(nextId!==regionId){setRegionId(nextId);window.localStorage.setItem("signalnow-region",nextId);}
          configureTrafficRegion(nextId); spokenIntersectionIdsRef.current.clear(); viewportRequestRef.current++; signalRequestRef.current++;
          signalDataRef.current.clear(); signalReceivedAtRef.current.clear(); signalRefreshRetryRef.current.clear(); signalRouteRequestRef.current.clear();
          groundTruthRequestRef.current.clear(); groundTruthResolvedRef.current.clear(); selectionMemoryRef.current={lockedIntersectionId:null};
          locationViewportRef.current=null;
          setIntersections([]); setGroundTruthLayouts({}); setSearchIntersections([]); setSearchReady(false); setSelectedId(null); setSignalStatus({}); setStatus("idle");
        } else configureTrafficRegion(nextId);
      })
      .catch(()=>{ if(sequence===regionLookupSequenceRef.current) regionLookupPositionRef.current=null; /* Location enrichment is optional; retain the last working region. */ })
      .finally(()=>{window.clearTimeout(timer);if(regionLookupControllerRef.current===controller)regionLookupControllerRef.current=null;});
  }, [activeLocation?.lat, activeLocation?.lng, activeLocation?.accuracy]);
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 13_000);
    setAccidentRiskAreas([]);
    if (!detectedRegion) { window.clearTimeout(timeout); return () => { cancelled = true; controller.abort(); }; }
    const query = new URLSearchParams({siDo:detectedRegion.siDo,guGun:detectedRegion.guGun});
    void fetch(`/api/accident-risk?${query.toString()}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => { if (!response.ok) throw new Error("accident risk unavailable"); const payload = await response.json() as { areas?: AccidentRiskArea[] }; if (!cancelled && Array.isArray(payload.areas)) setAccidentRiskAreas(payload.areas.filter((area) => Number.isFinite(area.lat) && Number.isFinite(area.lng))); })
      .catch(() => { /* Optional layer: silent fallback. */ })
      .finally(() => window.clearTimeout(timeout));
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timeout); };
  }, [detectedRegion?.siDo, detectedRegion?.guGun]);
  useEffect(() => {
    if (mapViewOpen || !activeLocation || !detectedRegion?.districtCode || activeLocation.accuracy > 500) return;
    const previous = locationViewportRef.current;
    if (previous && previous.districtCode === detectedRegion.districtCode && distanceBetweenMeters({lat:previous.lat,lng:previous.lng},activeLocation) < 250) return;
    locationViewportRef.current = {lat:activeLocation.lat,lng:activeLocation.lng,districtCode:detectedRegion.districtCode};
    const requestId = ++viewportRequestRef.current;
    const padLat = 0.03, padLng = 0.035;
    setStatus("loading");
    void loadIntersectionsForViewport({south:activeLocation.lat-padLat,west:activeLocation.lng-padLng,north:activeLocation.lat+padLat,east:activeLocation.lng+padLng})
      .then(items => {
        if (requestId !== viewportRequestRef.current || mapViewOpen) return;
        const hydrated = items.map(item => { const cached = signalDataRef.current.get(item.crsrdId); return cached ? {...item,signals:cached} : item; });
        setIntersections(hydrated); setStatus("success");
      })
      .catch(() => { if(requestId===viewportRequestRef.current) setStatus("error"); });
  }, [activeLocation?.lat,activeLocation?.lng,activeLocation?.accuracy,detectedRegion?.districtCode,mapViewOpen]);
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

  // One fixed 1-second master clock drives every displayed countdown.
  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    const tick = (refreshOnly = false) => {
      if (cancelled) return;
      const now = Date.now();
      if (!refreshOnly) {
        setCountdownNow(now);
        return;
      }
      const refreshTargetId = selectedId;
      const receivedAt = signalReceivedAtRef.current.get(refreshTargetId);
      const sourceSignals = signalDataRef.current.get(refreshTargetId);
      if (receivedAt === undefined || !sourceSignals || signalRefreshInFlightRef.current) return;
      const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
      const remaining = sourceSignals
        .filter((signal) => signal.movement === "Straight" || signal.movement === "Left Turn")
        .map((signal) => {
          const adjusted = adjustProviderRemainingSeconds(sanitizeRemainingSeconds(signal.remainingSeconds));
          return adjusted === undefined ? undefined : Math.max(0, adjusted - elapsedSeconds);
        })
        .filter((value): value is number => value !== undefined);
      const burstActive = remaining.some((seconds) => seconds <= 3);
      const hasExpiredSignal = remaining.some((seconds) => seconds <= 0);
      const observationExpired = now - receivedAt >= 15_000;
      if ((!burstActive && !hasExpiredSignal && !observationExpired)) return;
      const retry = signalRefreshRetryRef.current.get(refreshTargetId);
      if (retry && now < retry.nextRetryAt && !burstActive) return;
      signalRefreshInFlightRef.current = true;
      debugLog("signal phase refresh start", { region: regionId, crsrdId: refreshTargetId, reason: burstActive ? "burst-remaining-3-or-less" : "remaining-reached-zero", pollingInterval: 500, retryAttempt: retry?.attempt ?? 0 });
      fetchSelectedIntersectionSignals(refreshTargetId, { forceRefresh: true })
        .then((result) => {
          if (cancelled) return;
          const refreshSucceeded = result.status === "success" && result.signals.length > 0;
          const previousReceivedAt = signalReceivedAtRef.current.get(refreshTargetId);
          if (refreshSucceeded) {
            const refreshedAt = Date.now();
            const previousSignals = signalDataRef.current.get(refreshTargetId) ?? [];
            const preserveClock = shouldPreserveSignalCountdown(previousSignals, result.signals, previousReceivedAt, refreshedAt);
            const acceptedSignals = preserveClock ? previousSignals : result.signals;
            if (!preserveClock) signalReceivedAtRef.current.set(refreshTargetId, refreshedAt);
            signalDataRef.current.set(refreshTargetId, acceptedSignals);
            signalRefreshRetryRef.current.delete(refreshTargetId);
            setCountdownNow(Date.now());
            setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === refreshTargetId ? { ...intersection, signals: acceptedSignals } : intersection));
          } else {
            const previousAttempt = retry?.attempt ?? 0;
            const delay = burstActive ? 500 : SIGNAL_REFRESH_BACKOFF_MS[Math.min(previousAttempt, SIGNAL_REFRESH_BACKOFF_MS.length - 1)];
            signalRefreshRetryRef.current.set(refreshTargetId, { attempt: previousAttempt + 1, nextRetryAt: Date.now() + delay });
          }
          setSignalStatus((prev) => ({ ...prev, [refreshTargetId]: result.status }));
          setDebugInfo((info) => ({ ...info, apiStatus: result.debug.apiStatus, itemCount: result.debug.itemCount, targetId: refreshTargetId, matched: result.debug.matched, extractedCount: result.signals.length, finalCount: refreshSucceeded ? result.signals.length : 0, state: result.status, reason: refreshSucceeded ? "" : result.debug.failureReason, signalDiagnostics: result.debug.signalDiagnostics, receivedAt: refreshSucceeded ? Date.now() : previousReceivedAt ?? info.receivedAt }));
        })
        .catch((error) => {
          if (cancelled) return;
          setSignalStatus((prev) => ({ ...prev, [refreshTargetId]: "error" }));
          const currentRetry = signalRefreshRetryRef.current.get(refreshTargetId);
          const previousAttempt = currentRetry?.attempt ?? 0;
          const delay = burstActive ? 500 : SIGNAL_REFRESH_BACKOFF_MS[Math.min(previousAttempt, SIGNAL_REFRESH_BACKOFF_MS.length - 1)];
          signalRefreshRetryRef.current.set(refreshTargetId, { attempt: previousAttempt + 1, nextRetryAt: Date.now() + delay });
          debugLog("signal phase refresh exception", { region: regionId, crsrdId: refreshTargetId, retryInMs: delay, error: error instanceof Error ? error.message : String(error) });
        })
        .finally(() => { signalRefreshInFlightRef.current = false; });
    };
    // The displayed countdown has exactly one 1-second master clock.
    // A separate 500ms watcher only checks whether an urgent network refresh is due.
    const masterClock = window.setInterval(() => tick(), 1000);
    const burstPoll = window.setInterval(() => tick(true), 500);
    return () => {
      cancelled = true;
      window.clearInterval(masterClock);
      window.clearInterval(burstPoll);
    };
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
        if (result.status === "success" && result.signals.length > 0) {
          const previousSignals = signalDataRef.current.get(selectedId) ?? [];
          const previousReceivedAt = signalReceivedAtRef.current.get(selectedId);
          const preserveClock = shouldPreserveSignalCountdown(previousSignals, result.signals, previousReceivedAt, receivedAt);
          const acceptedSignals = preserveClock ? previousSignals : result.signals;
          if (!preserveClock) signalReceivedAtRef.current.set(selectedId, receivedAt);
          signalDataRef.current.set(selectedId, acceptedSignals);
          setCountdownNow(Date.now());
          signalRefreshRetryRef.current.delete(selectedId);
          setIntersections((prev) => prev.map((intersection) => intersection.crsrdId === selectedId ? { ...intersection, signals: acceptedSignals } : intersection));
        }
        setSignalStatus((prev) => ({ ...prev, [selectedId]: result.status }));
      })
      .catch(() => {
        if (requestId !== signalRequestRef.current) return;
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
    }, lastValidHeadingRef.current, 15 / 3.6);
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
  // Every known junction participates in route ordering; signal availability and optional calibration exclusions never remove a real road junction.
  const routeEligibleIntersections = intersections;
  const forwardDiscoveryCandidates = useMemo(() => activeLocation
    ? rankForwardIntersections({ lat: activeLocation.lat, lng: activeLocation.lng }, stableHeading, routeEligibleIntersections, groundTruthBearings, { includeUnmatchedApproaches: true, forwardConeDegrees: 25, releaseDistanceMeters: 1_000, maxCrossTrackDistanceMeters: 20 })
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
        if (sequence === liveRoadRouteSequenceRef.current) {
          liveRoadRouteRef.current = null;
          setRoadRouteRevision((value) => value + 1);
          debugLog("live Kakao forward route failed; using heading fallback", { reason: error instanceof Error ? error.message : String(error) });
        }
      })
      .finally(() => { if (sequence === liveRoadRouteSequenceRef.current) liveRoadRouteRequestRef.current = false; });
  }, [simulatorEnabled, viewMode, mapViewOpen, activeLocation?.lat, activeLocation?.lng, stableHeading]);

  const forwardCandidates = useMemo(() => {
    if (!activeLocation) return [];
    const route = simulatorEnabled ? simRoute?.points ?? [] : liveRoadRouteRef.current?.points ?? [];
    if (route.length >= 2) return projectIntersectionsOntoRoute(
      route, { lat: activeLocation.lat, lng: activeLocation.lng }, routeEligibleIntersections, groundTruthBearings, 20, stableHeading, 1_500,
    );
    return rankForwardIntersections(
      { lat: activeLocation.lat, lng: activeLocation.lng }, stableHeading, routeEligibleIntersections, groundTruthBearings, { includeUnmatchedApproaches: true, forwardConeDegrees: 25, releaseDistanceMeters: 1_000, maxCrossTrackDistanceMeters: 20 },
    );
  }, [simulatorEnabled, simRoute, activeLocation, stableHeading, routeEligibleIntersections, groundTruthBearings, roadRouteRevision]);
  const pedestrianCandidates = useMemo(() => activeLocation ? [...intersections]
    .map((intersection) => ({ intersection, distanceMeters: distanceBetweenMeters({ lat: activeLocation.lat, lng: activeLocation.lng }, { lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot }) }))
    .filter((candidate) => candidate.distanceMeters <= 200).sort((a, b) => a.distanceMeters - b.distanceMeters).slice(0, 2) : [], [activeLocation, intersections]);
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
  const selectedRiskArea = useMemo(() => {
    const intersection = selectedForwardCandidate?.intersection;
    if (!intersection && activeLocation) { let closest: {area:AccidentRiskArea;distance:number}|null=null; for(const area of accidentRiskAreas){const distance=distanceBetweenMeters(activeLocation,{lat:area.lat,lng:area.lng});if(distance<=120&&(!closest||distance<closest.distance))closest={area,distance};} return closest?.area??null; }
    if (!intersection) return null;
    let nearest: { area: AccidentRiskArea; distance: number } | null = null;
    for (const area of accidentRiskAreas) { const distance = distanceBetweenMeters({ lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot }, { lat: area.lat, lng: area.lng }); if (distance <= 120 && (!nearest || distance < nearest.distance)) nearest = { area, distance }; }
    return nearest?.area ?? null;
  }, [selectedForwardCandidate, accidentRiskAreas, activeLocation]);
  const pedestrianRiskAreas = useMemo(() => pedestrianCandidates.map(({ intersection }) => {
    let nearest: { area: AccidentRiskArea; distance: number } | null = null;
    for (const area of accidentRiskAreas) { const distance = distanceBetweenMeters({ lat: intersection.mapCtptIntLat, lng: intersection.mapCtptIntLot }, { lat: area.lat, lng: area.lng }); if (distance <= 120 && (!nearest || distance < nearest.distance)) nearest = { area, distance }; }
    return [intersection.crsrdId, nearest?.area ?? null] as const;
  }), [pedestrianCandidates, accidentRiskAreas]);
  // All road-matched intersections stay visible; the first three receive rank emphasis.
  const forwardRouteIds = useMemo(() => [...forwardRoute, ...forwardCandidates.filter((candidate) => !forwardRoute.some((ranked) => ranked.intersection.crsrdId === candidate.intersection.crsrdId))].map((candidate) => candidate.intersection.crsrdId), [forwardRoute, forwardCandidates]);

  useEffect(() => {
    if (!voiceGuidanceEnabled || viewMode !== "driver" || mapViewOpen || page !== "map" || document.visibilityState !== "visible") return;
    const candidate = selectedForwardCandidate;
    if (!candidate || candidate.distanceMeters > 120) return;
    const id = candidate.intersection.crsrdId;
    const synthesis = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synthesis || typeof SpeechSynthesisUtterance === "undefined") return;
    const receivedAt = signalReceivedAtRef.current.get(id);
    if (receivedAt === undefined) return;
    const signals = candidate.intersection.signals.filter((signal) =>
      signal.direction === candidate.matchedApproachDirection &&
      (signal.movement === "Straight" || signal.movement === "Left Turn")
    );
    const movements: Array<"Straight" | "Left Turn"> = ["Straight", "Left Turn"];
    const previousPhases = signalPhaseByIntersectionRef.current;
    const nextPhases = new Map(previousPhases);
    const announcements: string[] = [];
    let riskArea: AccidentRiskArea | null = null;
    let nearestDistance = 121;
    for (const area of accidentRiskAreas) {
      const distance = distanceBetweenMeters(
        { lat: candidate.intersection.mapCtptIntLat, lng: candidate.intersection.mapCtptIntLot },
        { lat: area.lat, lng: area.lng },
      );
      if (distance <= 120 && distance < nearestDistance) { riskArea = area; nearestDistance = distance; }
    }
    for (const movement of movements) {
      const signal = signals.find((item) => item.movement === movement);
      if (!signal) continue;
      const phaseKey = `${id}:${movement}`;
      const previousState = previousPhases.get(phaseKey);
      nextPhases.set(phaseKey, signal.state);
      if (signal.state !== "protected-Movement-Allowed") continue;
      const liveSignal = getCountdownSignals([signal], receivedAt, Date.now())[0];
      const seconds = liveSignal?.remainingSeconds;
      if (typeof seconds !== "number" || seconds <= 0) continue;
      const transitionedFromRed = previousState === "stop-And-Remain";
      const announcementKey = `${phaseKey}:${receivedAt}:${transitionedFromRed ? "start" : "countdown"}`;
      if (spokenAnnouncementKeysRef.current.has(announcementKey)) continue;
      announcements.push(transitionedFromRed
        ? (movement === "Straight" ? "직진 출발" : "좌회전 출발")
        : movement === "Straight" && riskArea
          ? `사고다발 주의, 직진 ${Math.max(1, Math.ceil(seconds) - 1)}초`
          : `${movement === "Straight" ? "직진" : "좌회전"} ${Math.max(1, Math.ceil(seconds) - 1)}초`);
      spokenAnnouncementKeysRef.current.add(announcementKey);
    }
    signalPhaseByIntersectionRef.current = nextPhases;
    if (!announcements.length) return;
    try {
      const utterance = new SpeechSynthesisUtterance(announcements[0]);
      utterance.lang = "ko-KR";
      utterance.rate = 1.15;
      utterance.pitch = 1;
      utterance.volume = 1;
      synthesis.cancel();
      synthesis.speak(utterance);
    } catch { /* Best-effort short TTS. */ }
  }, [voiceGuidanceEnabled, viewMode, mapViewOpen, page, selectedForwardCandidate, accidentRiskAreas]);
  useEffect(() => {
    if (!voiceGuidanceEnabled || page !== "map" || mapViewOpen || document.visibilityState !== "visible" || !detectedRegion || status !== "success" || intersections.length !== 0 || getTrafficRegionIntersectionCount() !== 0) return;
    const id = detectedRegion.districtCode;
    if (spokenIntersectionIdsRef.current.has("unlinked:"+id)) return;
    const synthesis = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synthesis || typeof SpeechSynthesisUtterance === "undefined") return;
    try {
      const nearbyRisk = activeLocation && accidentRiskAreas.some(area => distanceBetweenMeters(activeLocation,{lat:area.lat,lng:area.lng}) <= 120);
      const utterance = new SpeechSynthesisUtterance(nearbyRisk ? "현재 위치는 신호 데이터 미연동 지역입니다. 주변 사고다발구역이 있으니 감속하고 전방을 주의하세요." : "현재 위치는 신호 데이터 미연동 지역입니다. 실시간 속도와 지도 안내를 이용할 수 있습니다.");
      utterance.lang = "ko-KR"; utterance.rate = 1; synthesis.cancel(); synthesis.speak(utterance);
      spokenIntersectionIdsRef.current.add("unlinked:"+id);
    } catch { /* Best-effort fallback announcement. */ }
  }, [voiceGuidanceEnabled,page,mapViewOpen,detectedRegion?.districtCode,status,intersections.length,accidentRiskAreas,activeLocation]);

  useEffect(() => {
    if (!voiceGuidanceEnabled) return;
    const onVisibilityChange = () => { if (document.visibilityState !== "visible") { try { window.speechSynthesis?.cancel(); } catch { /* unsupported */ } } };
    document.addEventListener("visibilitychange", onVisibilityChange); return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [voiceGuidanceEnabled]);
  useEffect(() => () => { try { window.speechSynthesis?.cancel(); } catch { /* best effort */ } }, []);
  useEffect(() => {
    if (page !== "map" || mapViewOpen || viewMode !== "driver") { try { window.speechSynthesis?.cancel(); } catch { /* best effort */ } }
  }, [page, mapViewOpen, viewMode]);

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
    if (page !== "map" || mapViewOpen || viewMode !== "driver" || !("wakeLock" in navigator)) return;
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
  const diagnosticText = `GPS ${activeLocation?.accuracy !== undefined && Number.isFinite(activeLocation.accuracy) ? `${Math.round(activeLocation.accuracy)}m` : "-"} | 각도 ${stableHeading === null ? "-" : `${Math.round(stableHeading)}°`} | 경로 ${liveRoadRouteRef.current?.points.length ? "MATCH" : "BEARING FALLBACK"} | API ${debugInfo.apiStatus}`;
  const handleDiagnosticTitleTap = useCallback(() => {
    const now = Date.now();
    if (now - titleTapRef.current.startedAt > 1200) titleTapRef.current = { count: 0, startedAt: now };
    titleTapRef.current.count += 1;
    if (titleTapRef.current.count >= 3) { titleTapRef.current = { count: 0, startedAt: 0 }; setDiagnosticsVisible((visible) => !visible); }
  }, []);

  return (
    <div className="flex h-[100dvh] min-h-0 flex-col justify-between overflow-hidden bg-background pb-[max(14px,env(safe-area-inset-bottom))]">
      {page === "map" && <div className="relative h-full w-full bg-background">
        {!mapViewOpen ? <>
          <header className="absolute inset-x-0 top-0 z-40 flex min-h-14 w-full items-center justify-between gap-1.5 border-b border-border/20 bg-background/95 px-2 py-1.5 backdrop-blur">
            <div className="inline-flex min-w-0 shrink items-center rounded-xl bg-muted/50 p-0.5" role="group" aria-label="안내 모드">
              <button type="button" aria-pressed={viewMode === "driver"} onClick={() => changeViewMode("driver")} className={cn("min-h-11 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-bold", viewMode === "driver" ? "bg-card text-foreground shadow" : "text-muted-foreground")}>운전</button>
              <button type="button" aria-pressed={viewMode === "pedestrian"} onClick={() => changeViewMode("pedestrian")} className={cn("min-h-11 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-bold", viewMode === "pedestrian" ? "bg-card text-foreground shadow" : "text-muted-foreground")}>보행</button>
            </div>
            <div className="flex min-w-0 shrink-0 items-center gap-1.5"><button type="button" aria-label={voiceGuidanceEnabled ? "음성 안내 끄기" : "음성 안내 켜기"} aria-pressed={voiceGuidanceEnabled} onClick={() => setVoiceGuidanceEnabled((enabled) => { if (enabled) { try { window.speechSynthesis?.cancel(); } catch { /* unsupported */ } return false; } try { const synthesis = window.speechSynthesis; if (synthesis && typeof SpeechSynthesisUtterance !== "undefined") { const warmup = new SpeechSynthesisUtterance(""); warmup.lang = "ko-KR"; warmup.rate = 1.15; warmup.volume = 0; synthesis.speak(warmup); } } catch { /* Speech engine warm-up is best effort. */ } return true; })} className={cn("grid size-11 shrink-0 place-items-center rounded-full border", voiceGuidanceEnabled ? "border-primary bg-primary text-primary-foreground" : "border-border/30 bg-card text-muted-foreground")}><span className="sr-only">스피커</span>{voiceGuidanceEnabled ? <Volume2 className="size-5"/> : <VolumeX className="size-5"/>}</button><button type="button" onClick={() => setMapViewOpen(true)} className="min-h-11 shrink-0 whitespace-nowrap rounded-xl border border-border/30 bg-card px-3 text-sm font-bold">지도</button></div>
          </header>
          <main className={cn("absolute inset-x-0 bottom-0 top-14 flex min-h-0 flex-col items-stretch justify-start overflow-hidden px-3 pt-2", simulatorEnabled ? "pb-24" : "pb-0", viewMode === "pedestrian" && "overflow-y-auto px-4 pt-4")}>
            {viewMode === "driver" ? <DriverSignalCard speedMps={activeLocation?.speedMps ?? 0} route={forwardRoute} riskArea={selectedRiskArea} receivedAtFor={(id) => signalReceivedAtRef.current.get(id) ?? null} now={countdownNow} onAdvanceNext={() => handleAdvanceToNextIntersection(forwardRoute[1])} location={activeLocation} regionName={detectedRegion?.fullName ?? region.name} regionHasNoSignals={status === "success" && intersections.length === 0 && getTrafficRegionIntersectionCount() === 0} locationError={locationError} locationLoading={locationLoading} onOpenMap={() => setMapViewOpen(true)} diagnosticsVisible={diagnosticsVisible} diagnosticText={diagnosticText} onTitleTap={handleDiagnosticTitleTap} /> : <PedestrianFocusView intersections={pedestrianCandidates} riskAreas={pedestrianRiskAreas} fallbackRiskArea={selectedRiskArea} regionName={detectedRegion?.fullName ?? region.name} regionHasNoSignals={status === "success" && intersections.length === 0 && getTrafficRegionIntersectionCount() === 0} now={countdownNow} receivedAtFor={(id) => signalReceivedAtRef.current.get(id) ?? null} />}
            <div className="shrink-0 border-t border-border/10 bg-background/75 px-2 py-1.5 backdrop-blur"><LegalLinks /></div>
          </main>
        </> : <div className="relative h-full w-full [--signal-header-height:3.5rem] [--signal-desktop-sheet-width:min(360px,32vw)]">
          <div className={cn("absolute inset-0 transition-[padding] duration-300 ease-out", sheetOpen ? "lg:pr-[var(--signal-desktop-sheet-width)]" : "lg:pr-0")}><KakaoMap routeDrawingEnabled={simulatorEnabled && mapViewOpen && (routeStage==="picking_origin"||routeStage==="picking_destination")} routeDraftPoints={routeDraftPoints} routeEndpoints={routeEndpoints} onRoutePoint={handleRoutePoint} intersections={intersections} forwardRouteIds={forwardRouteIds} selectedIntersection={selectedIntersection} selectedIntersectionId={selectedId} favoriteIds={favorites} viewMode={viewMode} region={region} onSelectIntersection={handleSelectIntersection} onViewportChange={handleViewportChange} onLocationUpdate={setGpsLocation} locationOverride={simSample ? {lat:simSample.lat,lng:simSample.lng,accuracy:1,heading:simSample.heading,speedMps:simSample.speedMps} : null} simulationActive={simulatorEnabled && Boolean(simSample)} sheetOpen={sheetOpen} /></div>
          <div className="absolute inset-x-0 top-0 z-[60] flex w-full items-center justify-between gap-2 border-b border-border/20 bg-background/95 px-2 py-1.5 backdrop-blur">
            <div className="inline-flex min-w-0 items-center rounded-xl bg-muted/50 p-0.5" role="group" aria-label="안내 모드">
              <button type="button" aria-pressed={viewMode === "driver"} onClick={() => changeViewMode("driver")} className={cn("min-h-11 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-bold",viewMode==="driver"?"bg-card text-foreground shadow":"text-muted-foreground")}>운전</button>
              <button type="button" aria-pressed={viewMode === "pedestrian"} onClick={() => changeViewMode("pedestrian")} className={cn("min-h-11 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-bold",viewMode==="pedestrian"?"bg-card text-foreground shadow":"text-muted-foreground")}>보행</button>
            </div>
            <button type="button" onClick={() => { setMapViewOpen(false); setSheetOpen(false); }} className="min-h-11 shrink-0 whitespace-nowrap rounded-xl bg-primary px-3 text-sm font-bold text-primary-foreground">집중 화면</button>
          </div>
          <div className="absolute right-3 top-16 z-50 w-[min(340px,calc(100vw-1.5rem))] lg:right-auto lg:left-4"><SearchPanel hideModeToggle mode={viewMode} onModeChange={changeViewMode} intersections={intersections} searchIntersections={searchIntersections} searchLoading={searchLoading} searchReady={searchReady} onLoadSearchIntersections={handleLoadSearchIntersections} onSelect={handleSelectIntersection} onSearchFocus={() => setSheetOpen(false)} region={region} regions={Object.values(TRAFFIC_REGIONS)} onRegionChange={handleRegionChange} /></div>
          <Header sidePanelOpen={sheetOpen} onLoginClick={handleLoginClick} onProfileClick={handleProfileClick} floating intersections={[]} />
          {selectedSignalStatus === "error" && <div className="absolute bottom-4 left-4 right-4 z-[60] rounded-xl bg-background/95 px-4 py-3 text-xs text-destructive">최신 신호 갱신이 지연되고 있습니다. 유효한 이전 카운트다운은 최대 6초간 유지됩니다.</div>}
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

function DriverSignalCard({speedMps,route,riskArea,receivedAtFor,now,onAdvanceNext,location,regionName,regionHasNoSignals,locationError,locationLoading,onOpenMap,diagnosticsVisible,diagnosticText,onTitleTap}:{speedMps:number;route:IntersectionCandidate[];riskArea:AccidentRiskArea|null;receivedAtFor:(id:string)=>number|null;now:number;onAdvanceNext:()=>void;location:GeoCoords|null;regionName:string;regionHasNoSignals:boolean;locationError:string|null;locationLoading:boolean;onOpenMap:()=>void;diagnosticsVisible:boolean;diagnosticText:string;onTitleTap:()=>void}){
 const safeSpeedMps=Number.isFinite(speedMps)&&speedMps>=0?speedMps:0,currentSpeedKmh=Math.round(safeSpeedMps*3.6),current=route[0]??null,nextCandidate=route[1]??null,nextIntersection=nextCandidate?.intersection??null,intersection=current?.intersection??null,approachDirection=current?.matchedApproachDirection??null;
 const signals=intersection&&approachDirection!==null?intersection.signals.filter(s=>s.direction===approachDirection&&(s.movement==="Straight"||s.movement==="Left Turn")):[];
 const straightRaw=signals.find(s=>s.movement==="Straight")??null,leftRaw=signals.find(s=>s.movement==="Left Turn")??null,straight=straightRaw?{...straightRaw,remainingSeconds:sanitizeRemainingSeconds(straightRaw.remainingSeconds)}:null,left=leftRaw?{...leftRaw,remainingSeconds:sanitizeRemainingSeconds(leftRaw.remainingSeconds)}:null,intersectionName=intersection?.crsrdNm??null,receivedAt=intersection?receivedAtFor(intersection.crsrdId):null;
 const straightSnapshot=createLiveSignalSnapshot({mode:"driver",intersectionName,signal:straight,receivedAt,now}),leftSnapshot=createLiveSignalSnapshot({mode:"driver",intersectionName,signal:left,receivedAt,now});
 const visibleRoute=route.slice(1).filter(c=>c.distanceMeters<=1500).slice(0,2);
 if(!intersection){
 const gps=location,gpsHealthy=Boolean(gps&&Number.isFinite(gps.accuracy)&&gps.accuracy<=150),gpsLabel=gpsHealthy?"위치 정보 연결됨":locationError==="permission_denied"?"위치 권한 필요":locationLoading?"위치 신호 연결 중":"위치 신호 연결 대기";
 return <section aria-label="전방 교차로 탐색" className="mx-auto flex h-full min-h-0 w-full max-w-2xl flex-1 flex-col justify-between gap-3 py-3">
 <div title={regionHasNoSignals ? "신호 데이터 미연동 지역" : "실시간 탐색 중"} className="flex w-full shrink-0 items-center justify-center gap-2 px-1 py-1 text-center text-xs font-bold text-slate-500"><span className="size-1.5 shrink-0 rounded-full bg-emerald-500"/><span className="min-w-0 truncate">{regionName} · 실시간 탐색 중</span></div>
 <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-2 text-center"><div className="mb-2 flex items-baseline justify-center gap-2"><span className="text-[72px] font-black leading-none tabular-nums tracking-[-0.06em] text-foreground">{currentSpeedKmh}</span><span className="text-base font-bold text-muted-foreground">km/h</span></div>{riskArea&&<div className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs font-bold text-amber-700 dark:text-amber-300">{riskArea.causes.some(c=>c.includes("신호위반"))?"⚠️ 신호위반 사고다발 · 감속 주의":"⚠️ 사고다발구역 · 전방 주의"}</div>}<div className="relative mb-3 aspect-[2.15/1] w-full max-w-[300px] shrink-0 overflow-hidden rounded-[20px] bg-card shadow-sm" role="img" aria-label="전방 주행 차선 스캔 그래픽"><svg viewBox="0 0 340 220" className="h-full w-full text-primary" fill="none" aria-hidden="true"><g className="text-muted-foreground" stroke="currentColor" strokeWidth="2" opacity=".5"><path d="M18 220 L143 70 M322 220 L197 70 M170 220 L170 70" strokeDasharray="8 12"/><path d="M65 220 L151 70 M275 220 L189 70"/></g><g stroke="currentColor" strokeWidth="1.5" opacity=".4"><path d="M42 185 H298 M72 150 H268 M105 116 H235"/></g><path d="M170 205 L170 78" stroke="currentColor" strokeWidth="3" strokeDasharray="14 18" opacity=".65"><animate attributeName="stroke-dashoffset" values="0;-64" dur="1.8s" repeatCount="indefinite"/></path><g stroke="currentColor" fill="none"><ellipse cx="170" cy="185" rx="22" ry="4" strokeWidth="1.5"><animate attributeName="rx" values="22;115" dur="2.4s" repeatCount="indefinite"/><animate attributeName="ry" values="4;18" dur="2.4s" repeatCount="indefinite"/><animate attributeName="opacity" values=".65;.04" dur="2.4s" repeatCount="indefinite"/></ellipse><ellipse cx="170" cy="185" rx="22" ry="4" strokeWidth="1.5"><animate attributeName="rx" values="22;115" dur="2.4s" begin="1.2s" repeatCount="indefinite"/><animate attributeName="ry" values="4;18" dur="2.4s" begin="1.2s" repeatCount="indefinite"/><animate attributeName="opacity" values=".65;.04" dur="2.4s" begin="1.2s" repeatCount="indefinite"/></ellipse><path d="M154 83 L170 65 L186 83 M170 65 V104" strokeWidth="2.5" strokeLinecap="round"/></g></svg></div><h1 onClick={onTitleTap} className="cursor-pointer text-xl font-black tracking-tight sm:text-2xl">주행을 시작하면 앞 신호가 자동으로 표시됩니다</h1>{diagnosticsVisible&&<div className="w-full truncate rounded-md bg-slate-900 px-2 py-1 text-[9px] font-semibold tracking-tight text-slate-100">{diagnosticText}</div>}<p className="mt-2 max-w-sm text-sm font-medium leading-relaxed text-muted-foreground">실제 위치와 진행 방향을 바탕으로 전방 교차로를 자동 선택합니다</p><div className="mt-4 inline-flex min-h-10 max-w-full items-center gap-2 rounded-full bg-card px-4 py-2 shadow-sm"><span className={cn("relative size-2.5 shrink-0 rounded-full",gpsHealthy?"bg-emerald-500":"bg-slate-400")}>{gpsHealthy&&<span className="absolute inset-0 animate-ping rounded-full bg-emerald-500/70"/>}</span><span className="truncate text-xs font-bold text-foreground">{gpsLabel}</span></div></div>
 <div className="shrink-0 space-y-2"><button type="button" onClick={onOpenMap} className="flex h-[50px] w-full shrink-0 items-center justify-center rounded-[16px] bg-slate-900 px-4 text-sm font-extrabold text-white dark:bg-white dark:text-slate-950">지도에서 교차로 직접 선택</button><p className="text-center text-[11px] font-semibold text-muted-foreground">실제 신호 우선 · 주행 중 조작 금지</p></div></section>;
 }
 const tile=(label:string,item:ReturnType<typeof createLiveSignalSnapshot>,movement:"Straight"|"Left Turn")=>{const live=toCompactLiveSignalSnapshot(item),seconds=live.endAt===null?null:Math.max(0,Math.ceil((live.endAt-now)/1000)),status=item.status==="live"?"live":item.status==="stale"?"stale":"unavailable",phase=status==="live"?live.phaseColor:null,tone=phase==="green"?"bg-[#10B981] dark:bg-[#059669] text-white":phase==="red"?"bg-[#EF4444] dark:bg-[#DC2626] text-white":phase==="yellow"?"bg-[#F59E0B] text-slate-950":"bg-white dark:bg-[#151821] text-slate-300 dark:text-slate-600";return <article className={cn("flex min-h-[140px] max-h-[195px] min-w-0 flex-1 flex-col rounded-[24px] p-3 sm:p-4",tone)}><div className="flex shrink-0 items-center justify-between gap-2"><div className="flex items-center gap-2"><svg viewBox="0 0 32 32" className="size-8 shrink-0" fill="none" aria-hidden="true"><path d={movement==="Straight"?"M16 27V5m0 0L7.5 13.5M16 5l8.5 8.5":"M16 27V16a9 9 0 0 0-9-9H3m0 0 7-7m-7 7 7 7"} stroke="currentColor" strokeWidth={2.8} strokeLinecap="round" strokeLinejoin="round"/></svg><span className={cn("text-[15px] font-bold",status!=="live"&&"text-slate-400 dark:text-slate-500")}>{label}</span></div>{status!=="live"&&<span className="size-2 rounded-full bg-current opacity-35"/>}</div><div className="flex min-h-0 flex-1 items-center justify-center gap-1 tabular-nums"><span className={cn("text-[clamp(48px,14vw,68px)] font-black leading-none tracking-[-0.04em]",status!=="live"&&"text-slate-400 dark:text-slate-500")}>{status==="live"&&seconds!==null?seconds:"—"}</span>{status==="live"&&seconds!==null&&<span className="ml-1 text-[20px] font-bold opacity-90">초</span>}</div></article>;};
 const routeSignalSummary=(candidate:IntersectionCandidate)=>{const item=candidate.intersection,at=receivedAtFor(item.crsrdId),approach=item.signals.filter(s=>s.direction===candidate.matchedApproachDirection&&(s.movement==="Straight"||s.movement==="Left Turn"));const summary=(movement:"Straight"|"Left Turn")=>{const signal=approach.find(s=>s.movement===movement)??null,snapshot=createLiveSignalSnapshot({mode:"driver",intersectionName:item.crsrdNm,signal,receivedAt:at,now}),seconds=snapshot.endAt===null?null:Math.max(0,Math.ceil((snapshot.endAt-now)/1000)),live=snapshot.status==="live"&&seconds!==null,phase=live?snapshot.phaseColor:null,dot=phase==="green"?"bg-emerald-500":phase==="red"?"bg-rose-500":phase==="yellow"?"bg-amber-500":"bg-muted-foreground/40";return <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[11px] font-bold tabular-nums text-muted-foreground"><span className={cn("size-1.5 rounded-full",dot)}/>{movement==="Straight"?"직진":"좌회전"} <span className="text-foreground">{live?`${seconds}초`:"—"}</span></span>;};return <div className="flex shrink-0 items-center gap-3">{summary("Straight")}{summary("Left Turn")}</div>;};
 return <section aria-label="운전 집중 신호 안내" className="mx-auto flex h-full min-h-0 w-full max-w-2xl flex-1 flex-col"><div className="min-w-0 shrink-0"><div className="flex min-w-0 items-center gap-3"><h1 onClick={onTitleTap} className="w-full min-w-0 cursor-pointer break-keep text-[24px] font-black tracking-tight text-slate-900 dark:text-white leading-tight">{intersectionName}</h1></div><div className="mt-1.5 flex min-h-10 items-center gap-4 rounded-xl bg-white px-3 py-1.5 dark:bg-[#151821]"><div className="flex min-w-0 flex-1 items-baseline gap-1.5"><span className="shrink-0 text-[10px] font-bold text-slate-400">현재 속도</span><span className="text-[22px] font-black tabular-nums text-foreground">{currentSpeedKmh}</span><span className="text-xs font-bold text-slate-400">km/h</span></div><span className="h-6 w-px shrink-0 bg-slate-200 dark:bg-slate-700"/><div className="flex min-w-0 items-baseline gap-1.5"><span className="shrink-0 text-[10px] font-bold text-slate-400">남은 거리</span><span className="truncate text-[18px] font-black tabular-nums text-foreground">{formatRouteDistance(current?.distanceMeters??0)}</span></div></div><p className="mt-1 truncate whitespace-nowrap text-[11px] text-slate-400">실제 신호 우선 · 주행 중 조작 금지</p>{diagnosticsVisible&&<div className="truncate rounded-md bg-slate-900 px-2 py-1 text-[9px] font-semibold text-slate-100">{diagnosticText}</div>}{riskArea&&<div className="mt-1 flex h-7 min-w-0 items-center truncate rounded-lg border border-amber-500/40 bg-amber-500/15 px-2 text-[11px] font-bold text-amber-700 dark:text-amber-300">{riskArea.causes.some((cause)=>cause.includes("신호위반"))?"⚠️ 신호위반 사고다발 · 감속 주의":"⚠️ 사고다발구역 · 전방 주의"}</div>}</div><div className="my-2.5 grid min-h-0 flex-1 grid-cols-2 gap-3">{tile("좌회전",leftSnapshot,"Left Turn")}{tile("직진",straightSnapshot,"Straight")}</div>{visibleRoute.length>0&&<div className="mb-2.5 min-h-0 shrink-0 overflow-hidden rounded-[18px] bg-white dark:bg-[#151821] divide-y divide-slate-100 dark:divide-slate-800">{visibleRoute.map((candidate,index)=><div key={candidate.intersection.crsrdId} className="flex min-w-0 items-center justify-between gap-3 px-4 py-2.5"><div className="min-w-0 flex-1"><p className="text-[10px] font-bold text-muted-foreground">{index===0?"2순위 예고":"3순위 예고"}</p><p className="truncate text-sm font-bold text-foreground">{candidate.intersection.crsrdNm}</p></div><div className="flex shrink-0 flex-col items-end gap-1"><span className="text-sm font-black tabular-nums text-foreground">{formatRouteDistance(candidate.distanceMeters)}</span>{routeSignalSummary(candidate)}</div></div>)}</div>}<button type="button" disabled={!nextIntersection} onClick={onAdvanceNext} className="flex h-[48px] w-full shrink-0 items-center justify-center rounded-[16px] bg-slate-900 text-[15px] font-extrabold text-white disabled:cursor-not-allowed disabled:opacity-35 dark:bg-white dark:text-slate-950">다음 교차로</button></section>;
}
function PedestrianFocusView({intersections,riskAreas,fallbackRiskArea,regionName,regionHasNoSignals,now,receivedAtFor}:{intersections:Array<{intersection:Intersection;distanceMeters:number}>;riskAreas:Array<readonly [string,AccidentRiskArea|null]>;fallbackRiskArea:AccidentRiskArea|null;regionName:string;regionHasNoSignals:boolean;now:number;receivedAtFor:(id:string)=>number|null}){
 if(intersections.length===0)return <div className="flex min-h-0 flex-1 flex-col items-center justify-center text-center"><p className="mb-3 truncate text-sm font-extrabold">{regionName}</p>{regionHasNoSignals&&<span className="mb-3 rounded-full bg-amber-500/15 px-3 py-1.5 text-xs font-black text-amber-700 dark:text-amber-300">신호 데이터 미연동 지역</span>}{fallbackRiskArea&&<span className="mb-3 rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-black text-amber-700 dark:text-amber-300">⚠️ 사고다발구역 · 전방 주의</span>}<div className="relative mb-5 grid size-20 place-items-center"><span className="absolute inset-0 animate-ping rounded-full border border-primary/25"/><span className="relative size-3 rounded-full bg-primary"/></div><h1 className="text-xl font-black">보행 신호 확인 중</h1><p className="mt-2 text-sm text-muted-foreground">주변 횡단보도 신호를 확인하고 있습니다</p></div>;
 return <section aria-label="보행 집중 안내" className="mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col justify-center gap-4"><p className="shrink-0 truncate whitespace-nowrap rounded-xl bg-card px-4 py-3 text-center text-sm font-extrabold text-foreground">현장 보행신호를 우선 확인하세요</p>{intersections.map(({intersection,distanceMeters})=>{const at=receivedAtFor(intersection.crsrdId),signals=(at===null?intersection.signals.map(s=>({...s,remainingSeconds:adjustProviderRemainingSeconds(sanitizeRemainingSeconds(s.remainingSeconds))})):getCountdownSignals(intersection.signals,at,now)).map(s=>({...s,remainingSeconds:sanitizeRemainingSeconds(s.remainingSeconds)})),signal=signals.find(s=>s.movement==="Pedestrian"),waiting=!signal,allowed=signal?.state==="protected-Movement-Allowed",clearance=signal?.state==="protected-clearance",seconds=adjustProviderRemainingSeconds(sanitizeRemainingSeconds(signal?.remainingSeconds)),ext=signal as (typeof signal&{estimated?:boolean;isEstimated?:boolean})|undefined,estimated=Boolean(ext?.estimated||ext?.isEstimated),canCross=Boolean(at!==null&&!estimated&&!waiting&&allowed),action=waiting?"보행 신호 확인 중":canCross?"지금 건너세요":clearance?"잠시 대기":"잠시 대기";return <article key={intersection.crsrdId} className={cn("flex max-h-[340px] min-h-[260px] flex-1 flex-col justify-between rounded-[28px] p-6 shadow-sm sm:p-6",canCross?"bg-[#10B981] dark:bg-[#059669] text-white":"bg-white dark:bg-[#151821] text-foreground")}><div className="flex min-w-0 items-center gap-2"><h2 className="min-w-0 flex-1 truncate text-lg font-extrabold">{intersection.crsrdNm}</h2>{riskAreas.find(([id])=>id===intersection.crsrdId)?.[1]&&<span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-1 text-[10px] font-black text-amber-700 dark:text-amber-300">사고다발</span>}<span className={cn("shrink-0 text-[20px] font-black tabular-nums",canCross?"text-white":"text-blue-600 dark:text-blue-400")}>{formatRouteDistance(distanceMeters)}</span></div><div className="mt-5 flex flex-col items-center justify-center gap-3"><Footprints className={cn("size-16",canCross?"text-white":"text-blue-600 dark:text-blue-400")} strokeWidth={2.2}/><div className="flex flex-wrap items-center justify-center gap-2"><span className="text-center text-3xl font-black tracking-tight">{action}</span>{estimated&&<span className="rounded-full bg-amber-100 px-2.5 py-1 text-[10px] font-black text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">추정</span>}</div></div>{!waiting&&seconds!==undefined&&<div className="mt-2 text-center text-2xl font-black tabular-nums">{Math.max(0,Math.floor(seconds))}<span className="ml-1 text-sm">초</span></div>}</article>;})}</section>;
}
function App() {
  return <AuthProvider><ProtectedRoute><AppInner /></ProtectedRoute></AuthProvider>;
}

export default App;
