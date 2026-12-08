/**
 * plan_day_route 데모 데이터(dataset: "demo_day").
 * 브랜드·매장·쿠폰은 모두 가상이다. 매장 좌표는 실제 역 근처(내장 장소 목록의 근사 좌표)에서 미터 단위로 떨어뜨려 놓았다.
 * 만료일은 계획 날짜를 기준으로 정해, 어느 날 시연해도 같은 상황이 나오게 했다.
 */
import type { Coupon, CouponStore, Source } from "./types.js";
import { gazetteerPlace } from "./places.js";
import { addDays } from "../engine/time.js";

export const DEMO_DAY_SOURCE: Source = { origin: "demo", label: "BTW 데모 데이터 (가상 브랜드·매장·쿠폰)" };

const M_PER_DEG_LAT = 111_320;

function near(placeId: string, east: number, north: number) {
  const p = gazetteerPlace(placeId);
  const lat = p.lat + north / M_PER_DEG_LAT;
  const lng = p.lng + east / (M_PER_DEG_LAT * Math.cos((p.lat * Math.PI) / 180));
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)), area: p.name };
}

function store(
  id: string,
  name: string,
  brand: string,
  category: string,
  at: { lat: number; lng: number; area: string },
  hours: string | undefined,
  accepted: "confirmed" | "unverified"
): CouponStore {
  return {
    id,
    name,
    brand,
    category,
    address: `${at.area} 근처 (가상 매장)`,
    lat: at.lat,
    lng: at.lng,
    source: DEMO_DAY_SOURCE,
    ...(hours ? { openHours: hours } : {}),
    openHoursStatus: hours ? "confirmed" : "unverified",
    couponAccepted: accepted
  };
}

export function demoDayStores(): CouponStore[] {
  return [
    store("ds-cafe-pangyo", "온더웨이 커피 판교역점", "온더웨이 커피", "카페", near("gz-pangyo-stn", -140, 110), "07:00-22:00", "confirmed"),
    store("ds-cvs-pangyo", "하루편의점 판교역점", "하루편의점", "편의점", near("gz-pangyo-stn", 70, -60), "00:00-23:59", "confirmed"),
    store("ds-cafe-hongdae", "온더웨이 커피 홍대입구점", "온더웨이 커피", "카페", near("gz-hongik-stn", 130, -210), undefined, "unverified"),
    store("ds-bakery-hongdae", "모퉁이 베이커리 홍대점", "모퉁이 베이커리", "베이커리", near("gz-hongik-univ", 160, 240), "10:00-22:00", "confirmed"),
    store("ds-cvs-hongik", "하루편의점 홍익대정문점", "하루편의점", "편의점", near("gz-hongik-univ", 40, 70), "00:00-23:59", "confirmed"),
    store("ds-cafe-gangnam", "온더웨이 커피 강남역점", "온더웨이 커피", "카페", near("gz-gangnam-stn", -110, 90), "07:00-23:00", "confirmed"),
    store("ds-bakery-gangnam", "모퉁이 베이커리 강남점", "모퉁이 베이커리", "베이커리", near("gz-gangnam-stn", 190, 230), "09:00-21:30", "confirmed"),
    store("ds-cinema-gangnam", "별빛시네마 강남점", "별빛시네마", "영화관", near("gz-sinnonhyeon-stn", 120, -80), "09:00-24:00", "confirmed")
  ];
}

export function demoDayCoupons(date: string): Coupon[] {
  return [
    { id: "dc-americano", brand: "온더웨이 커피", product: "아메리카노", amount: 4700, expiresOn: addDays(date, 1), source: DEMO_DAY_SOURCE },
    {
      id: "dc-cake",
      brand: "모퉁이 베이커리",
      product: "케이크 2만 원권",
      amount: 20000,
      expiresOn: addDays(date, 4),
      conditions: "케이크 상품만 교환 가능",
      source: DEMO_DAY_SOURCE
    },
    { id: "dc-dosirak", brand: "하루편의점", product: "도시락 교환권", amount: 5500, expiresOn: addDays(date, 12), source: DEMO_DAY_SOURCE },
    {
      id: "dc-movie",
      brand: "별빛시네마",
      product: "영화 관람권",
      amount: 14000,
      expiresOn: addDays(date, 2),
      conditions: "2D 일반 상영만, 지점별 사용 여부 확인 필요",
      source: DEMO_DAY_SOURCE
    },
    { id: "dc-old", brand: "온더웨이 커피", product: "카페라테", amount: 5200, expiresOn: addDays(date, -1), source: DEMO_DAY_SOURCE }
  ];
}
