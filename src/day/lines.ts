/**
 * 노선 데이터 경로(routing: "lines"). 키 없이 쓰는 근사 경로다.
 *
 * - 역 순서·노선 연결·선로 모양: OpenStreetMap route 관계에서 뽑은 src/day/data/line-graph.json
 *   (scripts/build-line-graph.ts로 다시 만든다). 지도 위 선은 실제 선로 모양을 역 사이로 잘라 이은 것이다.
 * - 환승 통로 시간: 서울교통공사 환승역 거리·소요시간 CSV. 없는 환승역은 가정치.
 * - 역 사이 운행 시간: 키 없이 받을 수 있는 공개 데이터가 없어 "역 1구간 2분 + 탈 때마다 대기 3분" 가정치를 쓴다.
 *   선로 길이나 직선거리로 시간을 만들지 않는다. 구간마다 timeKind/timeNote로 근거를 단다.
 * - 역까지·역에서 걷는 구간: 보행 경로 데이터가 없어 직선×1.25 ÷ 분당 80m 추정이고, 선도 직선이다(straight_estimate).
 *
 * 실제 시간표·실제 보행 경로가 아니므로 "실제 경로"나 "최단 경로"라고 부르지 않는다.
 */
import graphJson from "./data/line-graph.json";
import { distanceM } from "../engine/geo.js";
import { CIRCUITY, RoutingError, TRANSIT_MIN_M, WALK_M_PER_MIN, type RouteProvider } from "./routing.js";
import type { DayPlace, GeoPoint, RouteResult, RouteSection, Source } from "./types.js";

interface Graph {
  meta: { osmBase: string; sources: string[]; note: string };
  lines: { id: string; name: string; color: string }[];
  stations: { name: string; alts: string[]; lat: number; lng: number }[];
  platforms: [number, number, number, number][];
  edges: [number, number, number, number[]][];
  through: number[][];
  transfers: [number, number, number, number][];
}
const G = graphJson as unknown as Graph;

/** 역 1구간 운행 가정치(초) */
export const HOP_SEC = 120;
/** 열차를 탈 때마다 더하는 대기 가정치(초) */
export const WAIT_SEC = 180;
/** 환승 통로 데이터가 없는 환승역의 가정치(초) */
export const TRANSFER_DEFAULT_SEC = 300;
/** 경로를 고를 때만 쓰는 환승 벌점(초). 표시 시간에는 넣지 않는다 */
const TRANSFER_PENALTY_SEC = 120;
/** 이 거리(직선) 안의 역까지만 걸어간다 */
export const ACCESS_RADIUS_M = 1500;

export const LINE_DATA_SOURCE: Source = {
  origin: "line_data",
  label: `노선 데이터 근사 경로 (역 순서·선로: OpenStreetMap ${G.meta.osmBase.slice(0, 10)} · 환승: 서울교통공사 CSV · 운행 시간: 가정치)`
};
export const LINE_DATA_META = G.meta;

/* ---------- 그래프 색인 ---------- */
const nP = G.platforms.length;
const lineOf = (p: number) => G.lines[G.platforms[p][1]];
const stationOf = (p: number) => G.stations[G.platforms[p][0]];
const posOf = (p: number): GeoPoint => ({ lat: G.platforms[p][2], lng: G.platforms[p][3] });

const rideAdj: number[][] = Array.from({ length: nP }, () => []);
const edgeGeom = new Map<string, { kind: number; flat: number[]; a: number }>();
for (const [a, b, kind, flat] of G.edges) {
  rideAdj[a].push(b);
  rideAdj[b].push(a);
  edgeGeom.set(a < b ? `${a},${b}` : `${b},${a}`, { kind, flat, a });
}
const throughOk = new Set(G.through.map(([a, m, b]) => (a < b ? `${a}>${m}>${b}` : `${b}>${m}>${a}`)));
const transferAdj: { to: number; sec: number; meters: number }[][] = Array.from({ length: nP }, () => []);
for (const [a, b, sec, m] of G.transfers) {
  transferAdj[a].push({ to: b, sec, meters: m });
  transferAdj[b].push({ to: a, sec, meters: m });
}

/** 같은 노선으로 prev → m → next를 갈아타지 않고 갈 수 있는지(갈림역에서만 제한) */
function canContinue(prev: number, m: number, next: number): boolean {
  if (prev < 0 || rideAdj[m].length < 3) return true;
  return throughOk.has(prev < next ? `${prev}>${m}>${next}` : `${next}>${m}>${prev}`);
}

function hopGeometry(a: number, b: number): [number, number][] {
  const e = edgeGeom.get(a < b ? `${a},${b}` : `${b},${a}`);
  const pa = posOf(a), pb = posOf(b);
  if (!e || e.kind !== 1 || e.flat.length < 4) return [[pa.lng, pa.lat], [pb.lng, pb.lat]];
  const pts: [number, number][] = [];
  for (let i = 0; i < e.flat.length; i += 2) pts.push([e.flat[i], e.flat[i + 1]]);
  return e.a === a ? pts : pts.reverse();
}
function lineLength(pts: [number, number][]): number {
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += distanceM({ lat: pts[i - 1][1], lng: pts[i - 1][0] }, { lat: pts[i][1], lng: pts[i][0] });
  return m;
}

const walkSec = (a: GeoPoint, b: GeoPoint) => ((distanceM(a, b) * CIRCUITY) / WALK_M_PER_MIN) * 60;

/* ---------- 최소 힙 ---------- */
class Heap {
  private a: [number, number][] = [];
  push(cost: number, id: number) {
    const a = this.a;
    a.push([cost, id]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): [number, number] | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

type Move =
  | { t: "access"; sec: number }
  | { t: "ride"; sec: number }
  | { t: "transfer"; sec: number; meters: number; fromCsv: boolean; sameLine: boolean }
  | { t: "egress"; sec: number };

interface PathStep { p: number; move: Move }

/** 출발지→도착지 승강장 순서와 이동 종류. 경로가 없으면 null */
export function searchLinePath(from: GeoPoint, to: GeoPoint): { steps: PathStep[]; egressFrom: number; egressSec: number } | null {
  // 상태: (승강장, 직전 승강장) — 갈림역에서 갈아타기 없이 지나갈 수 있는지 보려고 직전 역을 기억한다
  const ids = new Map<string, number>();
  const states: { p: number; prev: number }[] = [];
  const idOf = (p: number, prev: number) => {
    const k = `${p}|${prev}`;
    let id = ids.get(k);
    if (id === undefined) { id = states.length; ids.set(k, id); states.push({ p, prev }); }
    return id;
  };
  const best: number[] = [];
  const parent: { from: number; move: Move }[] = [];
  const heap = new Heap();
  const relax = (id: number, cost: number, from: number, move: Move) => {
    if (cost < (best[id] ?? Infinity)) {
      best[id] = cost;
      parent[id] = { from, move };
      heap.push(cost, id);
    }
  };
  const egress = new Map<number, number>();
  for (let p = 0; p < nP; p++) {
    const d = distanceM(to, posOf(p));
    if (d <= ACCESS_RADIUS_M) egress.set(p, walkSec(posOf(p), to));
  }
  let any = false;
  for (let p = 0; p < nP; p++) {
    if (distanceM(from, posOf(p)) > ACCESS_RADIUS_M) continue;
    any = true;
    const sec = walkSec(from, posOf(p)) + WAIT_SEC;
    relax(idOf(p, -1), sec, -1, { t: "access", sec });
  }
  if (!any || egress.size === 0) return null;
  let bestEnd = Infinity, endFrom = -1;
  for (let cur = heap.pop(); cur; cur = heap.pop()) {
    const [cost, id] = cur;
    if (cost > (best[id] ?? Infinity) || cost >= bestEnd) continue;
    const { p, prev } = states[id];
    const eg = egress.get(p);
    if (eg !== undefined && cost + eg < bestEnd) { bestEnd = cost + eg; endFrom = id; }
    for (const q of rideAdj[p]) {
      if (q === prev) continue;
      if (!canContinue(prev, p, q)) continue;
      relax(idOf(q, p), cost + HOP_SEC, id, { t: "ride", sec: HOP_SEC });
    }
    for (const tr of transferAdj[p]) {
      const fromCsv = tr.sec >= 0;
      const sec = (fromCsv ? tr.sec : TRANSFER_DEFAULT_SEC) + WAIT_SEC;
      relax(idOf(tr.to, -1), cost + sec + TRANSFER_PENALTY_SEC, id, { t: "transfer", sec, meters: tr.meters, fromCsv, sameLine: false });
    }
    // 갈림역에서 다른 방면 열차로 갈아타기(같은 노선, 같은 역)
    if (prev >= 0 && rideAdj[p].length >= 3) {
      relax(idOf(p, -1), cost + WAIT_SEC + TRANSFER_PENALTY_SEC, id, { t: "transfer", sec: WAIT_SEC, meters: 0, fromCsv: false, sameLine: true });
    }
  }
  if (endFrom < 0) return null;
  const steps: PathStep[] = [];
  for (let id = endFrom; id >= 0; id = parent[id].from) steps.push({ p: states[id].p, move: parent[id].move });
  steps.reverse();
  return { steps, egressFrom: states[endFrom].p, egressSec: egress.get(states[endFrom].p)! };
}

const mmss = (sec: number) => `${Math.floor(sec / 60)}분${sec % 60 ? ` ${Math.round(sec % 60)}초` : ""}`;

function walkSection(a: GeoPoint & { name: string }, b: GeoPoint & { name: string }, kind: "access" | "egress" | "direct"): RouteSection {
  const meters = distanceM(a, b) * CIRCUITY;
  return {
    mode: "WALK",
    seconds: (meters / WALK_M_PER_MIN) * 60,
    meters,
    from: a,
    to: b,
    geometry: [[a.lng, a.lat], [b.lng, b.lat]],
    geometryKind: "straight_estimate",
    timeKind: "estimate",
    timeNote: "직선거리 × 1.25 ÷ 분당 80m (보행 경로 데이터 없음)",
    walkKind: kind
  };
}

const stationPt = (p: number) => ({ name: stationOf(p).name, ...posOf(p) });

/** 노선 데이터 경로를 RouteResult로. 근처에 역이 없거나 이어지지 않으면 RoutingError(no_route). */
export function routeByLines(from: DayPlace, to: DayPlace): RouteResult {
  const origin = { name: from.name, lat: from.lat, lng: from.lng };
  const dest = { name: to.name, lat: to.lat, lng: to.lng };
  const walkOnly = walkSection(origin, dest, "direct");
  const found = searchLinePath(from, to);
  if (!found) {
    throw new RoutingError("no_route", `노선 데이터: ${from.name} 또는 ${to.name} 주변 ${ACCESS_RADIUS_M / 1000}km 안에 이어지는 역이 없습니다.`);
  }
  const { steps, egressFrom } = found;
  const sections: RouteSection[] = [];
  const first = steps[0];
  sections.push(walkSection(origin, stationPt(first.p), "access"));
  let transfers = 0;
  let run: number[] = [first.p];
  const flush = () => {
    if (run.length < 2) return;
    const geometry: [number, number][] = [];
    let allTrack = true;
    for (let i = 1; i < run.length; i++) {
      const g = hopGeometry(run[i - 1], run[i]);
      const e = edgeGeom.get(run[i - 1] < run[i] ? `${run[i - 1]},${run[i]}` : `${run[i]},${run[i - 1]}`);
      if (!e || e.kind !== 1) allTrack = false;
      geometry.push(...(geometry.length ? g.slice(1) : g));
    }
    const hops = run.length - 1;
    const line = lineOf(run[0]);
    sections.push({
      mode: "SUBWAY",
      seconds: WAIT_SEC + hops * HOP_SEC,
      meters: lineLength(geometry),
      from: stationPt(run[0]),
      to: stationPt(run[run.length - 1]),
      geometry,
      geometryKind: allTrack ? "track" : "straight_estimate",
      timeKind: "assumed",
      timeNote: `대기 ${WAIT_SEC / 60}분 + ${hops}구간 × ${HOP_SEC / 60}분 (가정치: 시간표 데이터 없음)`,
      routeName: line.name,
      routeColor: line.color,
      lineId: line.id,
      stops: run.map((p) => stationPt(p))
    });
  };
  for (let i = 1; i < steps.length; i++) {
    const s = steps[i];
    if (s.move.t === "ride") {
      run.push(s.p);
    } else if (s.move.t === "transfer") {
      flush();
      transfers++;
      const a = run[run.length - 1];
      const mv = s.move;
      const walk = mv.sec - WAIT_SEC;
      if (!mv.sameLine) {
        sections.push({
          mode: "WALK",
          seconds: walk,
          meters: mv.meters >= 0 ? mv.meters : distanceM(posOf(a), posOf(s.p)),
          from: stationPt(a),
          to: stationPt(s.p),
          geometry: [[posOf(a).lng, posOf(a).lat], [posOf(s.p).lng, posOf(s.p).lat]],
          geometryKind: "straight_estimate",
          timeKind: mv.fromCsv ? "data" : "assumed",
          timeNote: mv.fromCsv
            ? `환승 통로 ${mv.meters}m · ${mmss(walk)} (서울교통공사 환승 데이터)`
            : `환승 ${mmss(walk)} (가정치: 이 환승역의 통로 데이터 없음)`,
          walkKind: "transfer",
          routeName: `${lineOf(a).name} → ${lineOf(s.p).name} 환승`
        });
      }
      run = [s.p];
    }
  }
  flush();
  sections.push(walkSection(stationPt(egressFrom), dest, "egress"));
  const total = sections.reduce((a, s) => a + s.seconds, 0);
  // 걷는 편이 빠르면 걷는다(가까운 거리)
  if (walkOnly.seconds <= total) {
    return { mode: "walk", minutes: walkOnly.seconds / 60, meters: walkOnly.meters, transfers: 0, sections: [walkOnly], source: LINE_DATA_SOURCE, departureTimeAware: false };
  }
  return {
    mode: "transit",
    minutes: total / 60,
    meters: sections.reduce((a, s) => a + s.meters, 0),
    transfers,
    sections,
    source: LINE_DATA_SOURCE,
    departureTimeAware: false
  };
}

export const lineDataProvider: RouteProvider = {
  source: LINE_DATA_SOURCE,
  departureTimeAware: false,
  note:
    "공개 노선 데이터로 만든 근사 경로입니다. 역 순서·환승역·선로 모양은 노선 데이터를 따르지만, 역 사이 운행 시간(1구간 2분)과 대기(3분)는 가정치이고 " +
    "역까지 걷는 구간은 직선거리 추정입니다. 실제 시간표·실시간 정보가 아닙니다.",
  async route(from, to, mode) {
    if (mode === "walk" || distanceM(from, to) * CIRCUITY < TRANSIT_MIN_M) {
      const s = walkSection({ name: from.name, lat: from.lat, lng: from.lng }, { name: to.name, lat: to.lat, lng: to.lng }, "direct");
      return { mode: "walk", minutes: s.seconds / 60, meters: s.meters, transfers: 0, sections: [s], source: LINE_DATA_SOURCE, departureTimeAware: false };
    }
    return routeByLines(from, to);
  }
};

/** 지도 앱이 노선 배경을 그릴 때 쓰는 요약(경로에 나온 노선만) */
export function lineStyle(lineId: string): { name: string; color: string } | undefined {
  const l = G.lines.find((x) => x.id === lineId);
  return l && { name: l.name, color: l.color };
}
