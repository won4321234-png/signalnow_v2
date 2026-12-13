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
import { MapCompass } from "@/components/map/MapCompass";
import { cn } from "@/lib/utils";

type Viewport = { south: number; west: number; north: number; east: number };
const VIEWPORT_PADDING_RATIO = 0.2;
const SIGNAL_OVERLAY_HIDE_LEVEL = 7;
const debugEnabled = () => new URLSearchParams(window.location.search).get("debug") === "1";
function getSignalOverlayZoomScale(map: kakao.maps.Map): number { const level = map.getLevel?.() ?? 5; const referenceLevel = 5; const scale = Math.pow(1.18, referenceLevel - level); return Math.max(0.82, Math.min(2.2, scale)); }
function applySignalOverlayZoomScale(element: HTMLElement, map: kakao.maps.Map): void { const root = element.querySelector<HTMLElement>(".signal-overlay-root"); if (!root) return; const level = map.getLevel?.() ?? 5; root.style.setProperty("--map-zoom-scale", String(getSignalOverlayZoomScale(map))); root.style.visibility = level >= SIGNAL_OVERLAY_HIDE_LEVEL ? "hidden" : "visible"; }
export interface KakaoMapProps { intersections: Intersection[]; forwardRouteIds?: string[]; selectedIntersection: Intersection | null; selectedIntersectionId: string | null; favoriteIds: Set<string>; viewMode: ViewMode; region: TrafficRegion; onSelectIntersection: (intersectionId: string) => void; onViewportChange?: (viewport: Viewport) => void; onLocationUpdate?: (location: GeoCoords | null) => void; locationOverride?: GeoCoords | null; simulationActive?: boolean; className?: string; sheetOpen?: boolean; }
interface OverlayEntry { overlay: kakao.maps.CustomOverlay; element: HTMLElement; }
interface SignalOverlayEntry { overlay: kakao.maps.CustomOverlay; element: HTMLElement; }
function getViewport(map: kakao.maps.Map): Viewport | null { const bounds = map.getBounds?.(); if (!bounds) return null; const sw = bounds.getSouthWest(); const ne = bounds.getNorthEast(); const latPad = (ne.getLat() - sw.getLat()) * VIEWPORT_PADDING_RATIO; const lngPad = (ne.getLng() - sw.getLng()) * VIEWPORT_PADDING_RATIO; return { south: sw.getLat() - latPad, west: sw.getLng() - lngPad, north: ne.getLat() + latPad, east: ne.getLng() + lngPad }; }
export function KakaoMap({ intersections, forwardRouteIds = [], selectedIntersection, selectedIntersectionId, favoriteIds, viewMode, region, onSelectIntersection, onViewportChange, onLocationUpdate, locationOverride, simulationActive = false, className, sheetOpen = false }: KakaoMapProps) {
  const containerRef = useRef<HTMLDivElement>(null); const mapRef = useRef<kakao.maps.Map | null>(null); const overlaysRef = useRef<Map<string, OverlayEntry>>(new Map()); const signalOverlayRef = useRef<SignalOverlayEntry | null>(null); const userMarkerRef = useRef<kakao.maps.CustomOverlay | null>(null); const prevSelectedRef = useRef<string | null>(null); const nearestSelectedRef = useRef<string | null>(null); const onSelectRef = useRef(onSelectIntersection); const onViewportRef = useRef(onViewportChange); const onLocationUpdateRef = useRef(onLocationUpdate); const appliedRegionIdRef = useRef<string | null>(null); onSelectRef.current = onSelectIntersection; onViewportRef.current = onViewportChange; onLocationUpdateRef.current = onLocationUpdate;
  const [mapInstance, setMapInstance] = useState<kakao.maps.Map | null>(null); const [viewportRevision, setViewportRevision] = useState(0); const { loaded: sdkLoaded, error: sdkError } = useKakaoLoader(); const { getLocation, loading: locationLoading, error: locationError, location, nearestIntersection } = useCurrentLocation(); const [sharedGroundTruth, setSharedGroundTruth] = useState<ManualIntersectionLayout | undefined>(selectedIntersection?.groundTruth);
  const displayLocation = simulationActive ? locationOverride ?? null : location;
  useEffect(() => { if (!simulationActive) onLocationUpdateRef.current?.(location); }, [location, simulationActive]);
  useEffect(() => { if (!simulationActive && viewMode === "driver" && !location) getLocation(); }, [viewMode, location, getLocation, simulationActive]);
  useEffect(() => { if (!selectedIntersectionId) { setSharedGroundTruth(undefined); return; } const controller = new AbortController(); setSharedGroundTruth(selectedIntersection?.groundTruth); fetch(`/api/ground-truth/${encodeURIComponent(selectedIntersectionId)}`, { cache: "no-store", signal: controller.signal }).then(async (response) => { if (response.status === 404) return undefined; if (!response.ok) throw new Error(`Ground Truth API ${response.status}`); return response.json() as Promise<ManualIntersectionLayout>; }).then((layout) => { if (!controller.signal.aborted) { setSharedGroundTruth(layout); if (debugEnabled()) console.log("[SignalNow debug] shared Ground Truth", { intersectionId: selectedIntersectionId, found: Boolean(layout) }); } }).catch((error) => { if (!controller.signal.aborted && debugEnabled()) console.warn("[SignalNow debug] shared Ground Truth load failed", error); }); return () => controller.abort(); }, [selectedIntersectionId, selectedIntersection?.groundTruth]);
  useEffect(() => { if (!sdkLoaded || !containerRef.current || mapRef.current) return; const map = new kakao.maps.Map(containerRef.current, { center: new kakao.maps.LatLng(region.center.lat, region.center.lng), level: region.level }); appliedRegionIdRef.current = region.id; let viewportTimer: number | null = null; const applySignalOverlayZoomScaleToCurrentOverlay = (currentMap: kakao.maps.Map) => { const entry = signalOverlayRef.current; if (entry) applySignalOverlayZoomScale(entry.element, currentMap); }; const emitViewport = () => { if (viewportTimer) window.clearTimeout(viewportTimer); viewportTimer = window.setTimeout(() => { const viewport = getViewport(map); if (!viewport) return; setViewportRevision((revision) => revision + 1); onViewportRef.current?.(viewport); applySignalOverlayZoomScaleToCurrentOverlay(map); }, 150); }; const handleZoomChanged = () => applySignalOverlayZoomScaleToCurrentOverlay(map); kakao.maps.event.addListener(map, "idle", emitViewport); kakao.maps.event.addListener(map, "zoom_changed", handleZoomChanged); mapRef.current = map; setMapInstance(map); emitViewport(); handleZoomChanged(); return () => { kakao.maps.event.removeListener(map, "idle", emitViewport); kakao.maps.event.removeListener(map, "zoom_changed", handleZoomChanged); if (viewportTimer) window.clearTimeout(viewportTimer); for (const { overlay } of overlaysRef.current.values()) overlay.setMap(null); overlaysRef.current.clear(); if (signalOverlayRef.current) { signalOverlayRef.current.overlay.setMap(null); signalOverlayRef.current = null; } if (userMarkerRef.current) { userMarkerRef.current.setMap(null); userMarkerRef.current = null; } mapRef.current = null; setMapInstance(null); }; }, [sdkLoaded]);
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
      entry.element.style.opacity = isDimmed ? "0.22" : "1";
      entry.element.style.filter = isDimmed ? "grayscale(0.75)" : "none";
      entry.element.style.transition = "opacity 180ms ease, filter 180ms ease";
      entry.overlay.setZIndex(isDimmed ? 1 : routePosition === 0 ? 40 : routePosition !== undefined ? 30 - routePosition : isSelected ? 20 : 10);
    }
  }, [mapInstance, intersections, selectedIntersectionId, favoriteIds, viewportRevision, viewMode, forwardRouteIds]);
  useEffect(() => { const map = mapRef.current; if (!mapInstance || !map) return; if (!selectedIntersection || selectedIntersectionId !== selectedIntersection.crsrdId) { if (signalOverlayRef.current) { signalOverlayRef.current.overlay.setMap(null); signalOverlayRef.current = null; } return; } if (viewMode === "driver") { if (signalOverlayRef.current) signalOverlayRef.current.overlay.setMap(null); return; } const position = new kakao.maps.LatLng(selectedIntersection.mapCtptIntLat, selectedIntersection.mapCtptIntLot); const overlayIntersection = sharedGroundTruth ? { ...selectedIntersection, groundTruth: sharedGroundTruth } : selectedIntersection; const existing = signalOverlayRef.current; if (existing) { existing.overlay.setMap(map); updateIntersectionSignalOverlayElement(existing.element, overlayIntersection, viewMode, null, getSignalOverlayZoomScale(map)); existing.overlay.setPosition(position); existing.overlay.setZIndex(15); applySignalOverlayZoomScale(existing.element, map); return; } const element = createIntersectionSignalOverlayElement(overlayIntersection, viewMode, null, getSignalOverlayZoomScale(map)); const overlay = new kakao.maps.CustomOverlay({ position, content: element, xAnchor: 0.5, yAnchor: 0.5, zIndex: 15 }); overlay.setMap(map); signalOverlayRef.current = { overlay, element }; applySignalOverlayZoomScale(element, map); }, [mapInstance, selectedIntersection, selectedIntersectionId, viewMode, sharedGroundTruth]);
  // 일반 사용자 지도에서는 OSM/Overpass 도로 선형을 요청하지 않는다.
  // 신호 오버레이는 Ground Truth 방향/위치 또는 기본 방향 배치로 표시한다.

  useEffect(() => { const previous = prevSelectedRef.current; const current = selectedIntersectionId; if (previous === current) return; if (previous) { const entry = overlaysRef.current.get(previous); const intersection = intersections.find((item) => item.crsrdId === previous); if (entry && intersection) { updateMarkerState(entry.element, false, favoriteIds.has(previous), intersection, viewMode); entry.overlay.setZIndex(10); } } if (current) { const entry = overlaysRef.current.get(current); const intersection = intersections.find((item) => item.crsrdId === current); const target = intersection ?? (selectedIntersectionId === selectedIntersection?.crsrdId ? selectedIntersection : null); if (entry && intersection) { updateMarkerState(entry.element, true, favoriteIds.has(current), intersection, viewMode); entry.overlay.setZIndex(20); } if (target) { const map = mapRef.current; map?.panTo(new kakao.maps.LatLng(target.mapCtptIntLat, target.mapCtptIntLot)); if (map?.getLevel && map.getLevel() > 5) map.setLevel(5); } } prevSelectedRef.current = current; }, [selectedIntersectionId, selectedIntersection, intersections, favoriteIds, viewMode]);
  useEffect(() => { const map = mapRef.current; if (!displayLocation || !map) return; const latlng = new kakao.maps.LatLng(displayLocation.lat, displayLocation.lng); if (userMarkerRef.current) userMarkerRef.current.setPosition(latlng); else { const element = document.createElement("div"); element.style.cssText = "width:16px;height:16px;background:var(--primary);border-radius:50%;border:3px solid white;box-shadow:var(--shadow-md);flex-shrink:0;"; const marker = new kakao.maps.CustomOverlay({ position: latlng, content: element, xAnchor: 0.5, yAnchor: 0.5, zIndex: 30 }); marker.setMap(map); userMarkerRef.current = marker; } if (simulationActive) map.setCenter(latlng); else map.panTo(latlng); if (map.getLevel && map.getLevel() > 5) map.setLevel(5); }, [displayLocation, simulationActive]);
  useEffect(() => { if (simulationActive || !nearestIntersection) return; if (nearestSelectedRef.current === nearestIntersection.crsrdId) return; nearestSelectedRef.current = nearestIntersection.crsrdId; if (debugEnabled()) console.log("[SignalNow debug] nearest intersection selected", nearestIntersection); onSelectRef.current(nearestIntersection.crsrdId); }, [nearestIntersection]);
  const handleLocate = useCallback(() => getLocation(), [getLocation]);
  if (sdkError) return <div className={cn("flex h-full w-full items-center justify-center bg-muted", className)}><div className="flex flex-col items-center gap-3 px-6 text-center"><WifiOff className="size-10 text-muted-foreground" /><p className="text-sm font-semibold text-foreground">지도를 불러올 수 없습니다</p><p className="text-xs text-muted-foreground">카카오맵 API 키를 확인하거나 네트워크 상태를 점검하세요</p></div></div>;
  return <div className={cn("relative h-full w-full overflow-hidden", className)}><div ref={containerRef} className="h-full w-full" role="application" aria-label="교차로 지도" /><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer" className="absolute bottom-[calc(var(--signal-sheet-height,0px)+0.5rem+env(safe-area-inset-bottom))] left-1 z-20 rounded bg-background/80 px-1.5 py-0.5 text-[9px] text-muted-foreground">Road direction data © OpenStreetMap contributors</a>{!sdkLoaded && <div className="absolute inset-0 z-10 flex items-center justify-center bg-map-surface animate-fade-in"><div className="flex flex-col items-center gap-3"><MapPin className="size-10 animate-bounce text-primary" /><p className="text-sm font-medium text-muted-foreground">카카오맵 불러오는 중…</p></div></div>}<MapControls map={mapInstance} />{viewMode === "pedestrian" && (sheetOpen ? <div className="hidden lg:block"><MapCompass /></div> : <MapCompass />)}{!simulationActive && <CurrentLocationButton onLocate={handleLocate} loading={locationLoading} error={locationError} className="absolute bottom-[calc(var(--signal-sheet-height,0px)+1rem+env(safe-area-inset-bottom))] right-4 z-30" />}</div>;
}
export default KakaoMap;
