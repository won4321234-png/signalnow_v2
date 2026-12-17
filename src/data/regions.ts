export type TrafficRegionId =
  | "seoul" | "busan" | "daegu" | "incheon" | "gwangju" | "daejeon" | "ulsan" | "sejong"
  | "gyeonggi" | "gangwon" | "chungbuk" | "chungnam" | "jeonbuk" | "jeonnam"
  | "gyeongbuk" | "gyeongnam" | "jeju";

export type TrafficRegionAvailability = "active" | "planned";

export interface TrafficRegion {
  id: TrafficRegionId;
  name: string;
  /** KLID province-level administrative code (10 digits). */
  stdgCd: string;
  center: { lat: number; lng: number };
  level: number;
  /** Query-enabled means the region is selectable; actual upstream signal coverage is data-dependent. */
  availability: TrafficRegionAvailability;
  statusLabel: string;
}

const queryable = (id: TrafficRegionId, name: string, siDo: string, lat: number, lng: number): TrafficRegion => ({
  id, name, stdgCd: `${siDo}00000000`, center: { lat, lng }, level: 9,
  availability: "active", statusLabel: id === "ulsan" ? "실시간 신호" : "",
});

export const TRAFFIC_REGIONS: Record<TrafficRegionId, TrafficRegion> = {
  seoul: queryable("seoul", "서울특별시", "11", 37.5665, 126.978),
  busan: queryable("busan", "부산광역시", "26", 35.1796, 129.0756),
  daegu: queryable("daegu", "대구광역시", "27", 35.8714, 128.6014),
  incheon: queryable("incheon", "인천광역시", "28", 37.4563, 126.7052),
  gwangju: queryable("gwangju", "광주광역시", "29", 35.1595, 126.8526),
  daejeon: queryable("daejeon", "대전광역시", "30", 36.3504, 127.3845),
  ulsan: queryable("ulsan", "울산광역시", "31", 35.5383773, 129.3113596),
  sejong: queryable("sejong", "세종특별자치시", "36", 36.4801, 127.2892),
  gyeonggi: queryable("gyeonggi", "경기도", "41", 37.4138, 127.5183),
  gangwon: queryable("gangwon", "강원특별자치도", "51", 37.8228, 128.1555),
  chungbuk: queryable("chungbuk", "충청북도", "43", 36.6357, 127.4912),
  chungnam: queryable("chungnam", "충청남도", "44", 36.6588, 126.6728),
  jeonbuk: queryable("jeonbuk", "전북특별자치도", "52", 35.7175, 127.153),
  jeonnam: queryable("jeonnam", "전라남도", "46", 34.8679, 126.991),
  gyeongbuk: queryable("gyeongbuk", "경상북도", "47", 36.4919, 128.8889),
  gyeongnam: queryable("gyeongnam", "경상남도", "48", 35.4606, 128.2132),
  jeju: queryable("jeju", "제주특별자치도", "50", 33.4996, 126.5312),
};

export const DEFAULT_TRAFFIC_REGION: TrafficRegionId = "ulsan";

export function isTrafficRegionAvailable(_regionId: TrafficRegionId): boolean {
  return true;
}
