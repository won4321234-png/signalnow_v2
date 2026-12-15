import { useEffect, useRef, useCallback, useState } from "react";
import { MapPin, WifiOff } from "lucide-react";
import type { Intersection, ViewMode } from "@/types/traffic";
import type { GeoCoords } from "@/hooks/useCurrentLocation";
import type { ManualIntersectionLayout } from "@/types/intersectionLayout";
import type { TrafficRegion } from "@/data/regions";
import { useKakaoLoader } from "@/hooks/useKakaoLoader";
import { useCurrentLocation } from "@/hooks/useCurrentLocation";
import { createMarkerElement, updateMarkerState } from "@/components/map/SignalMarker";
import { createIntersectionSignalOverlayElement, updateIntersectionSignalOverlayElement } from "@/components/map/IntersectionSignalOverlay";
import { CurrentLocationButton } from "@/components/map/CurrentLocationButton";
import { MapControls } from "@/components/map/MapControls";
import { cn } from "@/lib/utils";

type Viewport = { south: number; west: number; north: number; east: number };
const VIEWPORT_PADDING_RATIO = 0.2;
const SIGNAL_OVERLAY_HIDE_LEVEL = 7;
const debugEnabled = () => new URLSearchParams(window.location.search).get("debug") === "1";
function getSignalOverlayZoomScale(map: kakao.maps.Map): number { const level = map.getLevel?.() ?? 5; const referenceLevel = 5; const scale = Math.pow(1.18, referenceLevel - level); return Math.max(0.82, Math.min(2.2, scale)); }
function applySignalOverlayZoomScale(element: HTMLElement, map: kakao.maps.Map): void { const root = element.querySelector<HTMLElement>(".signal-overlay-root"); if (!root) return; const level = map.getLevel?.() ?? 5; root.style.setProperty("--map-zoom-scale", String(getSignalOverlayZoomScale(map))); root.style.visibility = level >= SIGNAL_OVERLAY_HIDE_LEVEL ? "hidden" : "visible"; }
export interface KakaoMapProps { intersections: Intersection[]; forwardRouteIds?: string[]; selectedIntersection: Intersection | null; selectedIntersectionId: string | null; favoriteIds: Set<string>; viewMode: ViewMode; region: TrafficRegion; onSelectIntersection: (intersectionId: string) => void; onViewportChange?: (viewport: Viewport) => void; onLocationUpdate?: (location: GeoCoords | null) => void; locationOverride?: GeoCoords | null; simulationActive?: boolean; className?: string; sheetOpen?: boolean; routeDrawingEnabled?: boolean; routeDraftPoints?: Array<{lat:number;lng:number}>; routeEndpoints?: Array<{lat:number;lng:number}>; onRoutePoint?: (point:{lat:number;lng:number})=>void; }
interface OverlayEntry { overlay: kakao.maps.CustomOverlay; element: HTMLElement; }
interface SignalOverlayEntry { overlay: kakao.maps.CustomOverlay; element: HTMLElement; }
function getViewport(map: kakao.maps.Map): Viewport | null { const bounds = map.getBounds?.(); if (!bounds) return null; const sw = bounds.getSouthWest(); const ne = bounds.getNorthEast(); const latPad = (ne.getLat() - sw.getLat()) * VIEWPORT_PADDING_RATIO; const lngPad = (ne.getLng() - sw.getLng()) * VIEWPORT_PADDING_RATIO; return { south: sw.getLat() - latPad, west: sw.getLng() - lngPad, north: ne.getLat() + latPad, east: ne.getLng() + lngPad }; }
export function KakaoMap({ intersections, forwardRouteIds = [], selectedIntersection, selectedIntersectionId, favoriteIds, viewMode, region, onSelectIntersection, onViewportChange, onLocationUpdate, locationOverride, simulationActive = false, className, sheetOpen = false, routeDrawingEnabled = false, routeDraftPoints = [], routeEndpoints = [], onRoutePoint }: KakaoMapProps) {
  const containerRef = useRef<HTMLDivElement>(null); const mapRef = useRef<kakao.maps.Map | null>(null); const overlaysRef = useRef<Map<string, OverlayEntry>>(new Map()); const signalOverlayRef = useRef<SignalOverlayEntry | null>(null); const userMarkerRef = useRef<kakao.maps.CustomOverlay | null>(null); const userMarkerElementRef = useRef<HTMLElement | null>(null); const prevSelectedRef = useRef<string | null>(null); const nearestSelectedRef = useRef<string | null>(null); const onSelectRef = useRef(onSelectIntersection); const onViewportRef = useRef(onViewportChange); const onLocationUpdateRef = useRef(onLocationUpdate); const appliedRegionIdRef = useRef<string | null>(null); const onRoutePointRef = useRef(onRoutePoint); onRoutePointRef.current = onRoutePoint; const routeFitKeyRef = useRef<string | null>(null); const routeLineRef = useRef<{ setMap: (map: kakao.maps.Map | null) => void } | null>(null); const routeMarkerRefs = useRef<kakao.maps.Marker[]>([]); onSelectRef.current = onSelectIntersection; onViewportRef.current = onViewportChange; onLocationUpdateRef.current = onLocationUpdate;
  const [zoomLevel, setZoomLevel] = useState(5); const [mapInstance, setMapInstance] = useState<kakao.maps.Map | null>(null); const [viewportRevision, setViewportRevision] = useState(0); const { loaded: sdkLoaded, error: sdkError } = useKakaoLoader(); const { getLocation, loading: locationLoading, error: locationError, location, nearestIntersection } = useCurrentLocation(); const [sharedGroundTruth, setSharedGroundTruth] = useState<ManualIntersectionLayout | undefined>(selectedIntersection?.groundTruth);
  const displayLocation = simulationActive ? locationOverride ?? null : location;
  useEffect(() => { if (!simulationActive) onLocationUpdateRef.current?.(location); }, [location, simulationActive]);
  useEffect(() => { if (!simulationActive && viewMode === "driver" && !location) getLocation(); }, [viewMode, location, getLocation, simulationActive]);
  useEffect(() => { if (!selectedIntersectionId) { setSharedGroundTruth(undefined); return; } const controller = new AbortController(); setSharedGroundTruth(selectedIntersection?.groundTruth); fetch(`/api/ground-truth/${encodeURIComponent(selectedIntersectionId)}`, { cache: "no-store", signal: controller.signal }).then(async (response) => { if (response.status === 404) return undefined; if (!response.ok) throw new Error(`Ground Truth API ${response.status}`); return response.json() as Promise<ManualIntersectionLayout>; }).then((layout) => { if (!controller.signal.aborted) { setSharedGroundTruth(layout); if (debugEnabled()) console.log("[SignalNow debug] shared Ground Truth", { intersectionId: selectedIntersectionId, found: Boolean(layout) }); } }).catch((error) => { if (!controller.signal.aborted && debugEnabled()) console.warn("[SignalNow debug] shared Ground Truth load failed", error); }); return () => controller.abort(); }, [selectedIntersectionId, selectedIntersection?.groundTruth]);
  useEffect(() => { if (!sdkLoaded || !containerRef.current || mapRef.current) return; const map = new kakao.maps.Map(containerRef.current, { center: new kakao.maps.LatLng(region.center.lat, region.center.lng), level: region.level }); appliedRegionIdRef.current = region.id; let viewportTimer: number | null = null; const applySignalOverlayZoomScaleToCurrentOverlay = (currentMap: kakao.maps.Map) => { const entry = signalOverlayRef.current; if (entry) applySignalOverlayZoomScale(entry.element, currentMap); }; /* Viewport updates load intersection geometry only; KLID signal requests are controlled by App for selected/forward-route IDs. */ const emitViewport = () => { if (viewportTimer) window.clearTimeout(viewportTimer); viewportTimer = window.setTimeout(() => { const viewport = getViewport(map); if (!viewport) return; setViewportRevision((revision) => revision + 1); onViewportRef.current?.(viewport); applySignalOverlayZoomScaleToCurrentOverlay(map); }, 150); }; const handleZoomChanged = () => { setZoomLevel(map.getLevel?.() ?? 5); applySignalOverlayZoomScaleToCurrentOverlay(map); }; kakao.maps.event.addListener(map, "idle", emitViewport); kakao.maps.event.addListener(map, "zoom_changed", handleZoomChanged); mapRef.current = map; setMapInstance(map); emitViewport(); handleZoomChanged(); return () => { kakao.maps.event.removeListener(map, "idle", emitViewport); kakao.maps.event.removeListener(map, "zoom_changed", handleZoomChanged); if (viewportTimer) window.clearTimeout(viewportTimer); for (const { overlay } of overlaysRef.current.values()) overlay.setMap(null); overlaysRef.current.clear(); if (signalOverlayRef.current) { signalOverlayRef.current.overlay.setMap(null); signalOverlayRef.current = null; } if (userMarkerRef.current) { userMarkerRef.current.setMap(null); userMarkerRef.current = null; userMarkerElementRef.current = null; } mapRef.current = null; setMapInstance(null); }; }, [sdkLoaded]);
  useEffect(() => { const map = mapRef.current; if (!mapInstance || !map || !routeDrawingEnabled) return; const handleClick = (event: { latLng: kakao.maps.LatLng }) => { const p = event.latLng; onRoutePointRef.current?.({lat:p.getLat(),lng:p.getLng()}); }; kakao.maps.event.addListener(map,"click",handleClick); return()=>kakao.maps.event.removeListener(map,"click",handleClick); },[mapInstance,routeDrawingEnabled]);
  useEffect(() => { const map=mapRef.current; if(!mapInstance||!map)return; routeLineRef.current?.setMap(null);routeLineRef.current=null;routeMarkerRefs.current.forEach(m=>m.setMap(null));routeMarkerRefs.current=[]; if(routeDraftPoints.length>=2){const PolylineCtor=(kakao.maps as unknown as {Polyline:new(options:Record<string,unknown>)=>{setMap:(target:kakao.maps.Map|null)=>void}}).Polyline; const path=routeDraftPoints.map(p=>new kakao.maps.LatLng(p.lat,p.lng)); routeLineRef.current=new PolylineCtor({map,path,strokeWeight:6,strokeColor:"#1687ff",strokeOpacity:.9,strokeStyle:"solid"}); const routeKey=routeDraftPoints.map(p=>`${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join("|"); if(routeFitKeyRef.current!==routeKey){const bounds=new kakao.maps.LatLngBounds();path.forEach(point=>bounds.extend(point));map.setBounds(bounds,48,48,48,48);routeFitKeyRef.current=routeKey;}} else {routeFitKeyRef.current=null;} routeEndpoints.forEach((p)=>routeMarkerRefs.current.push(new kakao.maps.Marker({map,position:new kakao.maps.LatLng(p.lat,p.lng)}))); return()=>{routeLineRef.current?.setMap(null);routeMarkerRefs.current.forEach(m=>m.setMap(null));};},[mapInstance,routeDraftPoints,routeEndpoints]);
  useEffect(() => { const map = mapRef.current; if (!mapInstance || !map || appliedRegionIdRef.current === region.id) return; appliedRegionIdRef.current = region.id; map.setCenter(new kakao.maps.LatLng(region.center.lat, region.center.lng)); map.setLevel(region.level); setViewportRevision((revision) => revision + 1); nearestSelectedRef.current = null; const viewport = getViewport(map); if (viewport) onViewportRef.current?.(viewport); }, [mapInstance, region]);
  useEffect(() => {
    const map = mapRef.current;
    if (!mapInstance || !map) return;
    const bounds = map.getBounds?.();
    const visible = intersections.filter((intersection) => !bounds || bounds.contain(new kakao.maps.LatLng(intersection.mapCtptIntLat, intersection.mapCtptIntLot)));
    const incoming = new Set(visible.map((intersection) => intersection.crsrdId));
    for (const [id, { overlay }] of overlaysRef.current) if (!incoming.has(id)) { overlay.setMap(null); overlaysRef.current.delete(id); }
    const routeIndex = new Map<string, number>();
    forwardRouteIds.forEach((id, index) => routeIndex.set(id, index));
    for (const intersection of visible) {
      const id = intersection.crsrdId;
      const isSelected = selectedIntersectionId === id;
      const isFavorite = favoriteIds.has(id);
      const routePosition = routeIndex.get(id);
      const isDimmed = viewMode === "driver" && forwardRouteIds.length > 0 && routePosition === undefined;
      const existing = overlaysRef.current.get(id);
      const entry = existing ?? (() => {
        const element = createMarkerElement(intersection, isSelected, isFavorite, viewMode);
        element.addEventListener("click", () => {
          if (debugEnabled()) console.log("[SignalNow debug] marker click", { intersectionId: id });
          onSelectRef.current(id);
        });
        const overlay = new kakao.maps.CustomOverlay({ position: new kakao.maps.LatLng(intersection.mapCtptIntLat, intersection.mapCtptIntLot), content: element, xAnchor: 0.5, yAnchor: 1, zIndex: 10 });
        overlay.setMap(map);
        const created = { overlay, element };
        overlaysRef.current.set(id, created);
        return created;
      })();
      if (existing) updateMarkerState(entry.element, isSelected, isFavorite, intersection, viewMode);
      const zoomedOut = zoomLevel >= 6;
      if (zoomedOut) {
        entry.element.innerHTML = '<span aria-hidden="true" style="display:block;width:10px;height:10px;border:2px solid #fff;border-radius:50%;background:#DC2626;box-shadow:0 1px 4px #0007;"></span>';
        entry.element.style.width = "10px";
        entry.element.style.height = "10px";
      } else {
        entry.element.style.width = "";
        entry.element.style.height = "";
      }
      entry.element.style.opacity = isDimmed ? "0.22" : "1";
      entry.element.style.filter = isDimmed ? "grayscale(0.75)" : routePosition !== undefined && routePosition < 3 ? "drop-shadow(0 2px 7px #1687ff88)" : "none";
      entry.element.style.transform = !zoomedOut && routePosition !== undefined && routePosition < 3 ? "scale(1.12)" : "scale(1)";
      entry.element.style.transition = "opacity 180ms ease, filter 180ms ease, transform 180ms ease";
      let rankBadge = entry.element.querySelector<HTMLElement>(".sn-route-rank-badge");
      if (!zoomedOut && routePosition !== undefined && routePosition < 3) {
        if (!rankBadge) {
          rankBadge = document.createElement("span");
          rankBadge.className = "sn-route-rank-badge";
          rankBadge.style.cssText = "position:absolute;top:-5px;right:-7px;z-index:20;display:grid;place-items:center;width:19px;height:19px;border:2px solid white;border-radius:999px;background:#087cff;color:white;font:900 11px/1 system-ui;box-shadow:0 1px 5px #0005;";
          entry.element.appendChild(rankBadge);
        }
        rankBadge.textContent = String(routePosition + 1);
      } else rankBadge?.remove();
      entry.overlay.setZIndex(isDimmed ? 1 : routePosition === 0 ? 40 : routePosition === 1 ? 39 : routePosition === 2 ? 38 : isSelected ? 20 : 10);
    }
  }, [mapInstance, intersections, selectedIntersectionId, favoriteIds, viewportRevision, viewMode, forwardRouteIds, zoomLevel]);
  useEffect(() => { const map = mapRef.current; if (!mapInstance || !map) return; if (!selectedIntersection || selectedIntersectionId !== selectedIntersection.crsrdId) { if (signalOverlayRef.current) { signalOverlayRef.current.overlay.setMap(null); signalOverlayRef.current = null; } return; } if (viewMode === "driver") { if (signalOverlayRef.current) signalOverlayRef.current.overlay.setMap(null); return; } const position = new kakao.maps.LatLng(selectedIntersection.mapCtptIntLat, selectedIntersection.mapCtptIntLot); const overlayIntersection = sharedGroundTruth ? { ...selectedIntersection, groundTruth: sharedGroundTruth } : selectedIntersection; const existing = signalOverlayRef.current; if (existing) { existing.overlay.setMap(map); updateIntersectionSignalOverlayElement(existing.element, overlayIntersection, viewMode, null, getSignalOverlayZoomScale(map)); existing.overlay.setPosition(position); existing.overlay.setZIndex(15); applySignalOverlayZoomScale(existing.element, map); return; } const element = createIntersectionSignalOverlayElement(overlayIntersection, viewMode, null, getSignalOverlayZoomScale(map)); const overlay = new kakao.maps.CustomOverlay({ position, content: element, xAnchor: 0.5, yAnchor: 0.5, zIndex: 15 }); overlay.setMap(map); signalOverlayRef.current = { overlay, element }; applySignalOverlayZoomScale(element, map); }, [mapInstance, selectedIntersection, selectedIntersectionId, viewMode, sharedGroundTruth]);
  // 일반 사용자 지도에서는 OSM/Overpass 도로 선형을 요청하지 않는다.
  // 신호 오버레이는 Ground Truth 방향/위치 또는 기본 방향 배치로 표시한다.

  useEffect(() => { const previous = prevSelectedRef.current; const current = selectedIntersectionId; if (previous === current) return; if (previous) { const entry = overlaysRef.current.get(previous); const intersection = intersections.find((item) => item.crsrdId === previous); if (entry && intersection) { updateMarkerState(entry.element, false, favoriteIds.has(previous), intersection, viewMode); entry.overlay.setZIndex(10); } } if (current) { const entry = overlaysRef.current.get(current); const intersection = intersections.find((item) => item.crsrdId === current); const target = intersection ?? (selectedIntersectionId === selectedIntersection?.crsrdId ? selectedIntersection : null); if (entry && intersection) { updateMarkerState(entry.element, true, favoriteIds.has(current), intersection, viewMode); entry.overlay.setZIndex(20); } if (target && !simulationActive && !routeDrawingEnabled) { const map = mapRef.current; map?.panTo(new kakao.maps.LatLng(target.mapCtptIntLat, target.mapCtptIntLot)); if (map?.getLevel && map.getLevel() > 5) map.setLevel(5); } } prevSelectedRef.current = current; }, [selectedIntersectionId, selectedIntersection, intersections, favoriteIds, viewMode, simulationActive, routeDrawingEnabled]);
  useEffect(() => { const map = mapRef.current; if (!displayLocation || !map) return; const latlng = new kakao.maps.LatLng(displayLocation.lat, displayLocation.lng); if (userMarkerRef.current) { userMarkerRef.current.setPosition(latlng); const glyph=userMarkerElementRef.current?.firstElementChild as HTMLElement|null; if(glyph)glyph.style.transform=`rotate(${displayLocation.heading??0}deg)`; } else { const element = document.createElement("div"); element.innerHTML = '<div style="width:26px;height:26px;display:grid;place-items:center;border-radius:50%;background:#087cff;border:2px solid #fff;box-shadow:0 2px 8px #0006;color:white;font-size:16px;font-weight:900;transform:rotate(0deg)">▲</div>'; element.style.cssText = "width:26px;height:26px;flex-shrink:0;"; const marker = new kakao.maps.CustomOverlay({ position: latlng, content: element, xAnchor: 0.5, yAnchor: 0.5, zIndex: 30 }); marker.setMap(map); userMarkerRef.current = marker; userMarkerElementRef.current = element; } if (!simulationActive && !routeDrawingEnabled) { map.panTo(latlng); if (map.getLevel && map.getLevel() > 5) map.setLevel(5); } }, [displayLocation, simulationActive, routeDrawingEnabled]);
  useEffect(() => { if (simulationActive || !nearestIntersection) return; if (nearestSelectedRef.current === nearestIntersection.crsrdId) return; nearestSelectedRef.current = nearestIntersection.crsrdId; if (debugEnabled()) console.log("[SignalNow debug] nearest intersection selected", nearestIntersection); onSelectRef.current(nearestIntersection.crsrdId); }, [nearestIntersection]);
  const handleLocate = useCallback(() => getLocation(), [getLocation]);
  if (sdkError) return <div className={cn("flex h-full w-full items-center justify-center bg-muted", className)}><div className="flex flex-col items-center gap-3 px-6 text-center"><WifiOff className="size-10 text-muted-foreground" /><p className="text-sm font-semibold text-foreground">지도를 불러올 수 없습니다</p><p className="text-xs text-muted-foreground">카카오맵 API 키를 확인하거나 네트워크 상태를 점검하세요</p></div></div>;
  return <div className={cn("relative h-full w-full overflow-hidden", className)}><div ref={containerRef} className="h-full w-full" role="application" aria-label="교차로 지도" /><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className="absolute bottom-[calc(var(--signal-sheet-height,0px)+0.5rem+env(safe-area-inset-bottom))] left-1 z-20 rounded bg-background/80 px-1.5 py-0.5 text-[9px] text-muted-foreground">Road direction data © OpenStreetMap contributors</a>{!sdkLoaded && <div className="absolute inset-0 z-10 flex items-center justify-center bg-map-surface animate-fade-in"><div className="flex flex-col items-center gap-3"><MapPin className="size-10 animate-bounce text-primary" /><p className="text-sm font-medium text-muted-foreground">카카오맵 불러오는 중…</p></div></div>}<MapControls map={mapInstance} />{!simulationActive && <CurrentLocationButton onLocate={handleLocate} loading={locationLoading} error={locationError} className="absolute bottom-[calc(var(--signal-sheet-height,0px)+1rem+env(safe-area-inset-bottom))] right-4 z-30" />}</div>;
}
export default KakaoMap;
