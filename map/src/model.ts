/**
 * 저장된 DayPlan → 지도·노선도·목록이 함께 쓰는 표시용 모델.
 * 시간과 선은 모두 계획 안의 같은 RouteResult에서 온다(여기서 새로 계산하지 않는다).
 */
import type { DayPlan, RouteSection } from "../../src/day/types";

export type SegKind = "walk" | "transfer" | "ride" | "estimate";

export interface Seg {
  key: string;
  legIndex: number;
  legPart: "direct" | "to_store" | "from_store";
  kind: SegKind;
  mode: RouteSection["mode"];
  name: string;
  color: string;
  lineId?: string;
  geometryKind: RouteSection["geometryKind"];
  timeKind?: RouteSection["timeKind"];
  timeNote?: string;
  walkKind?: RouteSection["walkKind"];
  /** 하루 중 분 */
  start: number;
  end: number;
  meters: number;
  from: { name: string; lat: number; lng: number };
  to: { name: string; lat: number; lng: number };
  stops: { name: string; lat: number; lng: number }[];
  geometry: [number, number][];
  /** 누적 길이(m), geometry와 같은 길이 */
  cum: number[];
}

export interface PlaceNode {
  id: string;
  kind: "origin" | "stop" | "store";
  name: string;
  label: string;
  order?: number;
  lat: number;
  lng: number;
  arrive?: string;
  depart?: string;
  arriveBy?: string;
  onTime?: boolean;
}

export interface Model {
  segs: Seg[];
  places: PlaceNode[];
  /** 고른 쿠폰 매장 id */
  chosenStoreIds: Set<string>;
  t0: number;
  t1: number;
  routing: "tmap" | "line_data" | "estimate" | string;
  /** 지도 선이 무엇인지 */
  geometryLabel: string;
  hasStraight: boolean;
}

export const WALK_COLOR = "#5B6470";
export const EST_COLOR = "#8A919B";

export const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const hhmm = (m: number) => {
  const r = Math.round(m);
  return `${String(Math.floor(r / 60) % 24).padStart(2, "0")}:${String(r % 60).padStart(2, "0")}`;
};

function dist(a: [number, number], b: [number, number]) {
  const R = 6371000, rad = Math.PI / 180;
  const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad);
  const y = (b[1] - a[1]) * rad;
  return Math.hypot(x, y) * R;
}

export function buildModel(plan: DayPlan): Model {
  const segs: Seg[] = [];
  let hasStraight = false;
  for (const leg of plan.plannedLegs) {
    let t = toMin(leg.depart);
    leg.route.sections.forEach((s, i) => {
      const dur = s.seconds / 60;
      const geometry = s.geometry.length >= 2 ? s.geometry : ([[s.from.lng, s.from.lat], [s.to.lng, s.to.lat]] as [number, number][]);
      const cum = [0];
      for (let k = 1; k < geometry.length; k++) cum.push(cum[k - 1] + dist(geometry[k - 1], geometry[k]));
      const kind: SegKind =
        s.mode === "TRANSIT_ESTIMATE" ? "estimate" : s.mode === "WALK" ? (s.walkKind === "transfer" ? "transfer" : "walk") : "ride";
      if (s.geometryKind === "straight_estimate" && kind !== "transfer") hasStraight = true;
      segs.push({
        key: `${leg.index}-${leg.part}-${i}`,
        legIndex: leg.index,
        legPart: leg.part,
        kind,
        mode: s.mode,
        name: s.routeName ?? (kind === "walk" ? "도보" : kind === "transfer" ? "환승" : "대중교통"),
        color: kind === "ride" ? s.routeColor ?? "#3B6FD8" : kind === "estimate" ? EST_COLOR : WALK_COLOR,
        lineId: s.lineId,
        geometryKind: s.geometryKind,
        timeKind: s.timeKind,
        timeNote: s.timeNote,
        walkKind: s.walkKind,
        start: t,
        end: t + dur,
        meters: s.meters,
        from: s.from,
        to: s.to,
        stops: s.stops ?? [],
        geometry,
        cum
      });
      t += dur;
    });
  }
  const places: PlaceNode[] = [];
  const tl = new Map(plan.plannedTimeline.map((e) => [e.placeId, e]));
  const o = tl.get(plan.origin.id);
  places.push({ id: plan.origin.id, kind: "origin", name: plan.origin.name, label: "출발", lat: plan.origin.lat, lng: plan.origin.lng, depart: o?.depart });
  plan.stops.forEach((s, i) => {
    const e = tl.get(s.place.id);
    places.push({
      id: s.place.id,
      kind: "stop",
      name: s.place.name,
      label: s.label ?? s.place.name,
      order: i + 1,
      lat: s.place.lat,
      lng: s.place.lng,
      arrive: e?.arrive,
      depart: e?.depart,
      arriveBy: s.arriveBy,
      onTime: e?.onTime
    });
  });
  const chosenStoreIds = new Set(plan.chosen.map((c) => c.store.id));
  for (const st of plan.stores) {
    const e = tl.get(st.id);
    places.push({ id: st.id, kind: "store", name: st.name, label: st.brand, lat: st.lat, lng: st.lng, arrive: e?.arrive, depart: e?.depart });
  }
  const t0 = segs.length ? segs[0].start : toMin(plan.plannedTimeline[0]?.depart ?? "00:00");
  const t1 = segs.length ? segs[segs.length - 1].end : t0;
  const routing = plan.sources.routing.origin;
  const geometryLabel =
    routing === "tmap"
      ? "선 모양: TMAP 응답 경로"
      : routing === "line_data"
        ? "지하철 선: 공개 노선 데이터의 선로 모양 · 도보: 직선 표시(실제 보행로 아님)"
        : "직선 추정선 · 실제 경로 아님";
  return { segs, places, chosenStoreIds, t0, t1, routing, geometryLabel, hasStraight };
}

/** 재생 시각 t(분)의 위치. 장소에 머무는 동안은 그 장소에 멈춰 있다. */
export function positionAt(m: Model, t: number): { lng: number; lat: number; seg?: Seg; moving: boolean } | null {
  if (!m.segs.length) return null;
  if (t <= m.segs[0].start) return { lng: m.segs[0].geometry[0][0], lat: m.segs[0].geometry[0][1], moving: false };
  let last = m.segs[0];
  for (const s of m.segs) {
    if (t < s.start) {
      const g = last.geometry[last.geometry.length - 1];
      return { lng: g[0], lat: g[1], moving: false };
    }
    if (t <= s.end) {
      const u = s.end > s.start ? (t - s.start) / (s.end - s.start) : 1;
      const target = u * s.cum[s.cum.length - 1];
      let i = s.cum.findIndex((c) => c >= target);
      if (i <= 0) i = 1;
      const a = s.geometry[i - 1], b = s.geometry[i];
      const span = s.cum[i] - s.cum[i - 1] || 1;
      const f = (target - s.cum[i - 1]) / span;
      return { lng: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, seg: s, moving: true };
    }
    last = s;
  }
  const g = last.geometry[last.geometry.length - 1];
  return { lng: g[0], lat: g[1], moving: false };
}

/** 표시용 구간 묶음: 아주 짧은 도보(1분 미만, 역 바로 앞)는 목록에서 접는다 */
export const isTrivialWalk = (s: Seg) => s.kind === "walk" && s.end - s.start < 1 && s.meters < 60;
