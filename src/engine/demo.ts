/**
 * 심사·시연용 고정 데이터. 브랜드와 매장은 모두 가상이며, 좌표는 역삼역 부근을 기준으로 미터 단위로 배치했다.
 * 기준일 2026-12-14(월) 07:00. 같은 데이터면 언제 실행해도 같은 계획 ID가 나온다.
 */
import type { CalendarEvent, Office, Place, Settings, Store } from "./types.js";

const ORIGIN = { lat: 37.5006, lng: 127.0364 };
const M_PER_DEG_LAT = 111_320;

/** 기준점에서 동쪽 x m, 북쪽 y m인 좌표 (소수 6자리) */
function at(x: number, y: number): { lat: number; lng: number } {
  const lat = ORIGIN.lat + y / M_PER_DEG_LAT;
  const lng = ORIGIN.lng + x / (M_PER_DEG_LAT * Math.cos((ORIGIN.lat * Math.PI) / 180));
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
}

const place = (id: string, name: string, x: number, y: number): Place => ({ id, name, ...at(x, y) });
const store = (id: string, name: string, brand: string, category: string, area: string, x: number, y: number): Store => ({
  id,
  name,
  brand,
  category,
  area,
  ...at(x, y)
});

export const DEMO_TODAY = "2026-12-14";
export const DEMO_NOW = "07:00";

export const DEMO_SETTINGS: Settings = {
  dailyCapMinutes: 10,
  dwellMinutes: 5,
  morningFlexMinutes: 30,
  dayStart: "07:00",
  dayEnd: "22:30"
};

export const DEMO_HOME = place("home", "집", -2600, -3400);

export const DEMO_OFFICE: Office = {
  place: place("office", "회사 (역삼역)", 0, 0),
  workDays: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "18:30"
};

const DINNER = place("p-dinner", "선릉역 식당", 900, -300);
const DENTIST = place("p-dentist", "역삼 치과", 300, 400);
const TEAM_DINNER = place("p-team-dinner", "강남역 식당", -650, -250);
const HOUSEWARMING = place("p-housewarming", "성수동 친구 집", 1200, 5600);

export const DEMO_EVENTS: CalendarEvent[] = [
  { id: "ev-dinner", title: "저녁 약속", date: "2026-12-15", start: "19:30", end: "21:00", place: DINNER },
  { id: "ev-dentist", title: "치과", date: "2026-12-16", start: "19:00", end: "19:30", place: DENTIST },
  { id: "ev-team-dinner", title: "팀 회식", date: "2026-12-18", start: "19:00", end: "21:30", place: TEAM_DINNER },
  { id: "ev-housewarming", title: "친구 집들이", date: "2026-12-19", start: "16:00", end: "19:00", place: HOUSEWARMING }
];

/** 선물하기 MCP가 돌려줄 법한 모양 그대로 둔다(normalize_gifts가 정리한다). */
export const DEMO_GIFTS: Record<string, unknown>[] = [
  { id: "g-americano", brandName: "온더웨이 커피", productName: "아메리카노", price: "4,700원", expiryDate: "2026.12.17", category: "카페" },
  { id: "g-dosirak", brandName: "하루편의점", productName: "도시락 교환권", price: 5500, expiryDate: "2026.12.24", category: "편의점" },
  { id: "g-cake", brandName: "모퉁이 베이커리", productName: "케이크 2만 원권", price: "2만 원", expiryDate: "2026.12.21", category: "베이커리" },
  { id: "g-movie", brandName: "별빛시네마", productName: "영화 관람권", price: 14000, expiryDate: "2026.12.20", category: "영화", extensionsLeft: 1 }
];

export const DEMO_STORES: Store[] = [
  store("s-cafe-yeoksam", "온더웨이 커피 역삼점", "온더웨이 커피", "카페", "역삼", 605, 176),
  store("s-cafe-samseong", "온더웨이 커피 삼성점", "온더웨이 커피", "카페", "삼성", 2600, -900),
  store("s-cvs-office", "하루편의점 역삼타워점", "하루편의점", "편의점", "회사 1층", 20, 15),
  store("s-cvs-home", "하루편의점 집앞점", "하루편의점", "편의점", "집 앞", -2550, -3370),
  store("s-cvs-nonhyeon", "하루편의점 논현점", "하루편의점", "편의점", "논현", -2500, 1800),
  store("s-bakery-seongsu", "모퉁이 베이커리 성수점", "모퉁이 베이커리", "베이커리", "성수", 1260, 5533),
  store("s-cinema-coex", "별빛시네마 코엑스점", "별빛시네마", "영화관", "삼성", 4200, 1500)
];

export type Dataset = "demo" | "demo_no_events" | "demo_empty_giftbox";

export function demoData(dataset: Dataset) {
  return {
    today: DEMO_TODAY,
    nowTime: DEMO_NOW,
    home: DEMO_HOME,
    office: dataset === "demo_no_events" ? undefined : DEMO_OFFICE,
    events: dataset === "demo_no_events" ? [] : DEMO_EVENTS,
    gifts: dataset === "demo_empty_giftbox" ? [] : DEMO_GIFTS,
    stores: DEMO_STORES,
    settings: DEMO_SETTINGS
  };
}
