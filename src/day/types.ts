/**
 * 하루 일정 경유 계획(plan_day_route)의 타입.
 * 주간 데모(plan_week)와 달리 현재 위치에서 출발해 마지막 목적지에서 끝나고, 귀가 구간을 붙이지 않는다.
 * 시각은 한국 시간 "HH:MM", 날짜는 "YYYY-MM-DD".
 */

/** 데이터 하나하나가 어디서 왔는지. 전체 결과에 real/demo 하나만 붙이지 않고 항목마다 단다. */
export type DataOrigin =
  | "user" // 사용자가 직접 준 값(좌표, 시각, 쿠폰 JSON)
  | "demo" // 엔진 내장 데모 값(가상 브랜드·매장·쿠폰)
  | "demo_gazetteer" // 엔진 내장 장소 목록(실제 장소 이름, 좌표는 근사값)
  | "tmap" // TMAP API 실제 응답
  | "line_data" // 공개 노선 데이터(OSM 역 순서·선로, 서울교통공사 환승)로 만든 근사 경로
  | "estimate" // 좌표 사이 거리로 추정한 값
  | "server_clock"; // 요청을 받은 서버 시각

export interface Source {
  origin: DataOrigin;
  /** 사람이 읽을 설명. 예: "TMAP 대중교통 API" */
  label: string;
  /** 조회 시각(ISO). 외부 API를 부른 경우에만 */
  fetchedAt?: string;
}

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface DayPlace extends GeoPoint {
  id: string;
  name: string;
  /** 동네·주소 등 짧은 설명 */
  address?: string;
  source: Source;
}

export type TravelMode = "walk" | "transit";
export type ModePreference = TravelMode | "auto";

/** 지도에 그릴 한 구간. 도보·버스·지하철을 나눈다. */
export interface RouteSection {
  mode: "WALK" | "BUS" | "SUBWAY" | "TRAIN" | "EXPRESSBUS" | "AIRPLANE" | "FERRY" | "TRANSIT_ESTIMATE";
  /** 초 */
  seconds: number;
  /** 미터 */
  meters: number;
  from: GeoPoint & { name: string };
  to: GeoPoint & { name: string };
  /** [lng, lat] 목록 */
  geometry: [number, number][];
  /**
   * geometry의 성격.
   * provider = 길찾기 API가 준 실제 경로 모양, track = 공개 노선 데이터의 선로 모양(역 사이를 잘라 이음),
   * straight_estimate = 두 점을 이은 선(실제 길 아님)
   */
  geometryKind: "provider" | "track" | "straight_estimate";
  /**
   * seconds의 근거. provider = 길찾기 API, data = 공개 데이터(환승 CSV 등),
   * assumed = 정해 둔 가정치(역 1구간 2분 등), estimate = 직선거리로 추정
   */
  timeKind?: "provider" | "data" | "assumed" | "estimate";
  /** 시간 근거를 사람이 읽을 수 있게. 예: "대기 3분 + 역 4구간 × 2분(가정치)" */
  timeNote?: string;
  /** 도보 구간이 무엇인지: 역까지, 환승 통로, 역에서 목적지까지, 바로 걷기 */
  walkKind?: "access" | "transfer" | "egress" | "direct";
  /** 노선 id(노선 데이터 경로) */
  lineId?: string;
  routeName?: string;
  routeColor?: string;
  stops?: { name: string; lat: number; lng: number }[];
}

export interface RouteResult {
  mode: TravelMode;
  /** 분(올림 전 실수) */
  minutes: number;
  meters: number;
  transfers: number;
  sections: RouteSection[];
  source: Source;
  /** 소요시간이 출발 시각을 반영하는지. TMAP은 반영하지 않는다(조회 시점 기준). */
  departureTimeAware: boolean;
}

export interface Coupon {
  id: string;
  brand: string;
  product: string;
  amount: number;
  expiresOn: string;
  /** 사용 조건 문구. 엔진이 판단할 수 없으면 그대로 보여 준다 */
  conditions?: string;
  source: Source;
}

/** 매장에서 이 쿠폰을 쓸 수 있는지에 대한 확인 상태 */
export type Verification = "confirmed" | "unverified";

export interface CouponStore extends DayPlace {
  brand: string;
  category: string;
  /** "HH:MM-HH:MM". 모르면 비워 두고 openHoursStatus를 unverified로 둔다 */
  openHours?: string;
  openHoursStatus: Verification;
  /** 같은 브랜드라도 지점마다 사용 가능 여부가 다를 수 있다 */
  couponAccepted: Verification;
}

export interface StopInput {
  place: DayPlace;
  /** 이 시각까지 도착해야 한다 */
  arriveBy?: string;
  /** 이 시각에 떠난다(수업 종료 등) */
  leaveAt?: string;
  /** leaveAt이 없을 때 머무는 시간(분) */
  stayMinutes?: number;
  label?: string;
}

export interface DaySettings {
  /** 쿠폰 경유로 늘어나도 되는 이동 시간 합계(분). 체류 시간은 따로 센다 */
  maxExtraMinutes: number;
  /** 매장 체류(분) */
  dwellMinutes: number;
}

export interface DayPlanInput {
  date: string;
  departAt: string;
  departAtSource: Source;
  origin: DayPlace;
  stops: StopInput[];
  mode: ModePreference;
  coupons: Coupon[];
  stores: CouponStore[];
  settings: DaySettings;
  excludeStoreIds: string[];
  /** 데모 가정처럼 화면에 보여 줄 전제 */
  assumptions: string[];
}

export interface TimelineEntry {
  kind: "origin" | "stop" | "coupon_store";
  placeId: string;
  name: string;
  arrive?: string;
  depart?: string;
  arriveBy?: string;
  /** arriveBy를 지키는지. 제약이 없으면 undefined */
  onTime?: boolean;
  lateMinutes?: number;
}

export interface LegPlan {
  /** 원래 일정의 몇 번째 이동인지(0부터). 경유하면 같은 index로 두 조각이 된다 */
  index: number;
  part: "direct" | "to_store" | "from_store";
  fromId: string;
  toId: string;
  fromName: string;
  toName: string;
  depart: string;
  arrive: string;
  route: RouteResult;
}

export interface DetourOption {
  couponId: string;
  storeId: string;
  legIndex: number;
  direct: RouteResult;
  toStore: RouteResult;
  fromStore: RouteResult;
  /** (출발→매장→도착) 이동 − 바로 가는 이동, 분(올림) */
  extraTravelMinutes: number;
  dwellMinutes: number;
  arriveStore: string;
  leaveStore: string;
  /** 경유 뒤 다음 장소 도착 */
  arriveNext: string;
  feasible: boolean;
  reasons: string[];
  score: number;
}

export interface ChosenStop {
  couponId: string;
  product: string;
  brand: string;
  amount: number;
  expiresOn: string;
  daysLeft: number;
  conditions?: string;
  store: CouponStore;
  legIndex: number;
  arriveStore: string;
  leaveStore: string;
  extraTravelMinutes: number;
  dwellMinutes: number;
  /** 확인되지 않은 항목(영업시간, 지점 사용 가능 여부 등) */
  unverified: string[];
}

export interface DayPlan {
  status: "ok" | "base_infeasible";
  planId: string;
  engineVersion: string;
  date: string;
  origin: DayPlace;
  stops: (StopInput & { order: number })[];
  modePreference: ModePreference;
  settings: DaySettings;
  /** 쿠폰 없이 원래 일정대로 가는 경로 */
  baseLegs: LegPlan[];
  baseTimeline: TimelineEntry[];
  /** 추천 경유를 넣은 경로 */
  plannedLegs: LegPlan[];
  plannedTimeline: TimelineEntry[];
  chosen: ChosenStop[];
  /** 평가했지만 고르지 않은 후보(이유 포함) */
  rejected: { couponId: string; storeId: string; legIndex: number; reasons: string[] }[];
  coupons: (Coupon & { daysLeft: number; usableOnDate: boolean })[];
  stores: CouponStore[];
  excludedStoreIds: string[];
  totals: {
    baseTravelMinutes: number;
    plannedTravelMinutes: number;
    extraTravelMinutes: number;
    dwellMinutes: number;
  };
  conflicts: string[];
  needsConfirmation: string[];
  assumptions: string[];
  sources: {
    departAt: Source;
    routing: Source;
    routingNote: string;
  };
  summary: string;
}
