/**
 * 이동 시간 추정. 좌표만으로 계산하므로 외부 API 결과가 바뀌어도 계획이 달라지지 않는다.
 * 도보: 직선거리 × 1.25(우회 계수) ÷ 분당 80m. 걸은 거리가 2km를 넘으면 대중교통으로 보고 12분 + km당 3분.
 */
import type { Place, Segment, Store } from "./types.js";

export const WALK_M_PER_MIN = 80;
export const CIRCUITY = 1.25;
export const WALKABLE_M = 2000;

export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_008.8;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function walkMinutes(a: Place, b: Place): number {
  if (a.id === b.id) return 0;
  return (distanceM(a, b) * CIRCUITY) / WALK_M_PER_MIN;
}

export function leg(a: Place, b: Place): { minutes: number; mode: "walk" | "transit" } {
  if (a.id === b.id) return { minutes: 0, mode: "walk" };
  const d = distanceM(a, b);
  if (d * CIRCUITY <= WALKABLE_M) return { minutes: (d * CIRCUITY) / WALK_M_PER_MIN, mode: "walk" };
  return { minutes: 12 + (d / 1000) * 3, mode: "transit" };
}

/** 부동소수 오차를 흡수한 올림 */
export function ceilMin(x: number): number {
  return Math.ceil(x - 1e-9);
}

export type DetourAnchor = "route" | "from" | "to";

/**
 * 구간에 매장을 끼웠을 때 늘어나는 이동 시간(분, 최소 1).
 * 걸어갈 만한 구간이면 (출발→매장→도착) − (출발→도착).
 * 대중교통 구간이면 출발지나 도착지 근처 매장만 왕복으로 다녀온다고 본다.
 */
export function detour(seg: Segment, store: Store): { minutes: number; anchor: DetourAnchor } {
  const toStoreFrom = walkMinutes(seg.from, store);
  const toStoreTo = walkMinutes(seg.to, store);
  if (seg.mode === "walk") {
    const raw = toStoreFrom + toStoreTo - walkMinutes(seg.from, seg.to);
    return { minutes: Math.max(1, ceilMin(raw)), anchor: "route" };
  }
  const viaFrom = 2 * toStoreFrom;
  const viaTo = 2 * toStoreTo;
  return viaFrom <= viaTo
    ? { minutes: Math.max(1, ceilMin(viaFrom)), anchor: "from" }
    : { minutes: Math.max(1, ceilMin(viaTo)), anchor: "to" };
}

export function kakaoMapLink(store: Store): string {
  return `https://map.kakao.com/link/to/${encodeURIComponent(store.name)},${store.lat},${store.lng}`;
}
