/**
 * 길찾기 어댑터. 경로 계산(여기)과 지도 표시(map 앱)를 나눈다.
 * 쿠폰 경유 평가와 지도는 모두 이 파일이 돌려준 RouteResult 하나를 같이 쓴다.
 *
 * - estimate: 키 없이 쓰는 추정. 좌표 사이 직선거리로 시간을 셈하고, geometry도 두 점을 이은 선이다(straight_estimate).
 * - tmap: TMAP 보행자 경로안내 / 대중교통 API. 응답 필드는 공식 문서(2026-12-08 확인)에 있는 것만 읽는다.
 *   · 보행자: POST https://apis.openapi.sk.com/tmap/routes/pedestrian?version=1, 헤더 appKey, form-urlencoded
 *     응답 GeoJSON. SP 지점 properties.totalTime(초)·totalDistance(m), LineString properties.time·distance.
 *   · 대중교통: POST https://apis.openapi.sk.com/transit/routes, JSON {startX,startY,endX,endY,count,lang,format}
 *     응답 metaData.plan.itineraries[].totalTime(초)·totalDistance·transferCount·legs[].mode/sectionTime/distance/
 *     start/end/steps[].linestring/passShape.linestring/passStopList/route/routeColor.
 *     searchDttm은 "그 시각에 운행하는지"만 알려 주므로 미래 출발 소요시간으로 쓰지 않는다.
 *     대중교통 문서에는 앱 키 헤더 이름이 없어, 보행자 문서와 같은 appKey 헤더를 쓴다(실제 호출로 확인 필요).
 */
import type { DayPlace, GeoPoint, ModePreference, RouteResult, RouteSection, Source, TravelMode } from "./types.js";
import { distanceM } from "../engine/geo.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class RoutingError extends Error {
  constructor(
    public code: "missing_key" | "http" | "no_route" | "parse" | "network",
    message: string
  ) {
    super(message);
    this.name = "RoutingError";
  }
}

export interface RouteProvider {
  readonly source: Source;
  readonly departureTimeAware: boolean;
  readonly note: string;
  route(from: DayPlace, to: DayPlace, mode: TravelMode): Promise<RouteResult>;
}

/* ---------- 추정 ---------- */

export const WALK_M_PER_MIN = 80;
export const CIRCUITY = 1.25;
/** auto 모드에서 걸어갈 거리 한도(우회 계수 적용 후, m) */
export const AUTO_WALK_LIMIT_M = 1200;
/** 대중교통으로 요청해도 이보다 가까우면 걷는다(TMAP도 너무 가까우면 경로 없음 코드 11을 돌려준다) */
export const TRANSIT_MIN_M = 700;

export const ESTIMATE_SOURCE: Source = {
  origin: "estimate",
  label: "직선거리 추정 (도보 = 직선×1.25 ÷ 분당 80m, 대중교통 = 12분 + km당 3분)"
};

const pt = (p: DayPlace) => ({ name: p.name, lat: p.lat, lng: p.lng });

export function chooseMode(from: GeoPoint, to: GeoPoint, pref: ModePreference): TravelMode {
  const walkM = distanceM(from, to) * CIRCUITY;
  if (pref === "walk") return "walk";
  if (pref === "transit") return walkM < TRANSIT_MIN_M ? "walk" : "transit";
  return walkM <= AUTO_WALK_LIMIT_M ? "walk" : "transit";
}

export const estimateProvider: RouteProvider = {
  source: ESTIMATE_SOURCE,
  departureTimeAware: false,
  note: "실제 길찾기가 아니라 좌표 사이 거리로 추정한 시간입니다. 지도의 선도 두 지점을 이은 추정선입니다.",
  async route(from, to, mode) {
    const d = distanceM(from, to);
    if (mode === "walk") {
      const meters = d * CIRCUITY;
      const section: RouteSection = {
        mode: "WALK",
        seconds: (meters / WALK_M_PER_MIN) * 60,
        meters,
        from: pt(from),
        to: pt(to),
        geometry: [
          [from.lng, from.lat],
          [to.lng, to.lat]
        ],
        geometryKind: "straight_estimate",
        timeKind: "estimate",
        timeNote: "직선거리 × 1.25 ÷ 분당 80m",
        walkKind: "direct"
      };
      return { mode, minutes: section.seconds / 60, meters, transfers: 0, sections: [section], source: ESTIMATE_SOURCE, departureTimeAware: false };
    }
    const minutes = 12 + (d / 1000) * 3;
    const section: RouteSection = {
      mode: "TRANSIT_ESTIMATE",
      seconds: minutes * 60,
      meters: d,
      from: pt(from),
      to: pt(to),
      geometry: [
        [from.lng, from.lat],
        [to.lng, to.lat]
      ],
      geometryKind: "straight_estimate",
      timeKind: "estimate",
      timeNote: "12분 + 직선 km당 3분",
      routeName: "대중교통(추정)"
    };
    return { mode, minutes, meters: d, transfers: 0, sections: [section], source: ESTIMATE_SOURCE, departureTimeAware: false };
  }
};

/* ---------- TMAP ---------- */

const TMAP_PEDESTRIAN = "https://apis.openapi.sk.com/tmap/routes/pedestrian?version=1";
const TMAP_TRANSIT = "https://apis.openapi.sk.com/transit/routes";
const TMAP_POIS = "https://apis.openapi.sk.com/tmap/pois";

/** "127.0248,37.5045 127.0249,37.5044" → [[lng,lat], ...] */
export function parseLinestring(s: unknown): [number, number][] {
  if (typeof s !== "string") return [];
  const out: [number, number][] = [];
  for (const m of s.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)) out.push([Number(m[1]), Number(m[2])]);
  return out;
}

const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

/** 보행자 경로안내 응답(GeoJSON) → RouteResult */
export function parseTmapPedestrian(json: unknown, from: DayPlace, to: DayPlace, source: Source): RouteResult {
  const fc = json as { features?: { geometry?: { type?: string; coordinates?: unknown }; properties?: Record<string, unknown> }[] };
  if (!fc || !Array.isArray(fc.features) || fc.features.length === 0) throw new RoutingError("parse", "TMAP 보행자 응답에 features가 없습니다.");
  let totalSec = NaN;
  let totalM = NaN;
  let sumSec = 0;
  let sumM = 0;
  const coords: [number, number][] = [];
  for (const f of fc.features) {
    const p = f.properties ?? {};
    if (f.geometry?.type === "Point" && p.pointType === "SP") {
      if (p.totalTime !== undefined) totalSec = num(p.totalTime);
      if (p.totalDistance !== undefined) totalM = num(p.totalDistance);
    }
    if (f.geometry?.type === "LineString" && Array.isArray(f.geometry.coordinates)) {
      for (const c of f.geometry.coordinates as unknown[]) {
        if (Array.isArray(c) && c.length >= 2) {
          const xy: [number, number] = [num(c[0]), num(c[1])];
          const last = coords[coords.length - 1];
          if (!last || last[0] !== xy[0] || last[1] !== xy[1]) coords.push(xy);
        }
      }
      sumSec += Number.isFinite(num(p.time)) ? num(p.time) : 0;
      sumM += Number.isFinite(num(p.distance)) ? num(p.distance) : 0;
    }
  }
  const seconds = Number.isFinite(totalSec) ? totalSec : sumSec;
  const meters = Number.isFinite(totalM) ? totalM : sumM;
  if (!(seconds > 0) || coords.length < 2) throw new RoutingError("parse", "TMAP 보행자 응답에서 소요시간이나 경로 좌표를 읽지 못했습니다.");
  const section: RouteSection = { mode: "WALK", seconds, meters, from: pt(from), to: pt(to), geometry: coords, geometryKind: "provider", timeKind: "provider", walkKind: "direct" };
  return { mode: "walk", minutes: seconds / 60, meters, transfers: 0, sections: [section], source, departureTimeAware: false };
}

const TRANSIT_MODES = new Set(["WALK", "BUS", "SUBWAY", "TRAIN", "EXPRESSBUS", "AIRPLANE", "FERRY"]);

/** 대중교통 응답 → RouteResult. 결과가 없으면 RoutingError(no_route, 코드 포함). */
export function parseTmapTransit(json: unknown, from: DayPlace, to: DayPlace, source: Source): RouteResult {
  const j = json as {
    result?: { status?: number; message?: string };
    metaData?: { plan?: { itineraries?: Record<string, unknown>[] } };
  };
  if (j?.result && j.result.status !== undefined) {
    throw new RoutingError("no_route", `TMAP 대중교통: 경로 없음 (코드 ${j.result.status}${j.result.message ? `, ${j.result.message}` : ""})`);
  }
  const it = j?.metaData?.plan?.itineraries?.[0];
  if (!it) throw new RoutingError("no_route", "TMAP 대중교통: 탐색된 경로가 없습니다.");
  const legs = (it.legs as Record<string, unknown>[] | undefined) ?? [];
  const sections: RouteSection[] = legs.map((l) => {
    const mode = String(l.mode ?? "");
    const start = (l.start ?? {}) as Record<string, unknown>;
    const end = (l.end ?? {}) as Record<string, unknown>;
    let geometry: [number, number][] = [];
    if (mode === "WALK") {
      for (const s of (l.steps as Record<string, unknown>[] | undefined) ?? []) geometry.push(...parseLinestring(s.linestring));
    } else {
      geometry = parseLinestring((l.passShape as Record<string, unknown> | undefined)?.linestring);
    }
    const startPt = { name: String(start.name ?? ""), lat: num(start.lat), lng: num(start.lon) };
    const endPt = { name: String(end.name ?? ""), lat: num(end.lat), lng: num(end.lon) };
    let geometryKind: RouteSection["geometryKind"] = "provider";
    if (geometry.length < 2 && Number.isFinite(startPt.lat) && Number.isFinite(endPt.lat)) {
      // 응답에 모양 좌표가 없는 구간: 시간은 TMAP 값이지만 선은 두 점을 이은 것이라고 표시한다
      geometry = [
        [startPt.lng, startPt.lat],
        [endPt.lng, endPt.lat]
      ];
      geometryKind = "straight_estimate";
    }
    const stopList = ((l.passStopList as Record<string, unknown> | undefined)?.stationList ??
      (l.passStopList as Record<string, unknown> | undefined)?.stations) as Record<string, unknown>[] | undefined;
    const section: RouteSection = {
      mode: (TRANSIT_MODES.has(mode) ? mode : "BUS") as RouteSection["mode"],
      seconds: num(l.sectionTime),
      meters: num(l.distance),
      from: startPt,
      to: endPt,
      geometry,
      geometryKind,
      timeKind: "provider"
    };
    if (typeof l.route === "string") section.routeName = l.route;
    if (typeof l.routeColor === "string") section.routeColor = l.routeColor;
    if (stopList) section.stops = stopList.map((s) => ({ name: String(s.stationName ?? ""), lat: num(s.lat), lng: num(s.lon) }));
    return section;
  });
  const totalTime = num(it.totalTime);
  if (!(totalTime > 0) || sections.length === 0) throw new RoutingError("parse", "TMAP 대중교통 응답에서 소요시간이나 구간을 읽지 못했습니다.");
  return {
    mode: "transit",
    minutes: totalTime / 60,
    meters: num(it.totalDistance),
    transfers: Number.isFinite(num(it.transferCount)) ? num(it.transferCount) : 0,
    sections,
    source,
    departureTimeAware: false
  };
}

export function tmapProvider(appKey: string, fetchImpl: FetchLike = (u, i) => fetch(u, i), now: () => Date = () => new Date()): RouteProvider {
  if (!appKey) throw new RoutingError("missing_key", "TMAP_APP_KEY가 설정되지 않았습니다.");
  const call = async (url: string, init: RequestInit): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      throw new RoutingError("network", `TMAP 호출 실패: ${(e as Error).message}`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RoutingError("http", `TMAP 응답을 읽지 못했습니다 (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string }; result?: { status?: number; message?: string } }) ?? {};
      const msg = err.error?.message ?? err.result?.message ?? "";
      throw new RoutingError("http", `TMAP 오류 HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
    }
    return json;
  };
  const src = (label: string): Source => ({ origin: "tmap", label, fetchedAt: now().toISOString() });

  const walk = async (from: DayPlace, to: DayPlace): Promise<RouteResult> => {
    const body = new URLSearchParams({
      startX: String(from.lng),
      startY: String(from.lat),
      endX: String(to.lng),
      endY: String(to.lat),
      startName: from.name,
      endName: to.name,
      reqCoordType: "WGS84GEO",
      resCoordType: "WGS84GEO"
    });
    const json = await call(TMAP_PEDESTRIAN, {
      method: "POST",
      headers: { appKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });
    return parseTmapPedestrian(json, from, to, src("TMAP 보행자 경로안내"));
  };

  return {
    source: { origin: "tmap", label: "TMAP 보행자 경로안내·대중교통 API" },
    departureTimeAware: false,
    note: "TMAP 조회 시점 기준 소요시간입니다. 출발 시각의 배차·혼잡은 반영하지 않습니다.",
    async route(from, to, mode) {
      if (mode === "walk") return walk(from, to);
      const json = await call(TMAP_TRANSIT, {
        method: "POST",
        headers: { appKey, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ startX: String(from.lng), startY: String(from.lat), endX: String(to.lng), endY: String(to.lat), count: 1, lang: 0, format: "json" })
      });
      try {
        return parseTmapTransit(json, from, to, src("TMAP 대중교통"));
      } catch (e) {
        // 코드 11: 출발지/도착지 간 거리가 가까움 → 걷는 경로로 명시적으로 바꾼다.
        if (e instanceof RoutingError && e.code === "no_route" && /코드 11\b/.test(e.message)) return walk(from, to);
        throw e;
      }
    }
  };
}

/** 같은 계획 안에서 같은 구간을 두 번 부르지 않게 한다. */
export function memoProvider(p: RouteProvider): RouteProvider & { calls: number } {
  const cache = new Map<string, Promise<RouteResult>>();
  const wrapped = {
    source: p.source,
    departureTimeAware: p.departureTimeAware,
    note: p.note,
    calls: 0,
    route(from: DayPlace, to: DayPlace, mode: TravelMode) {
      const k = `${from.lat},${from.lng}>${to.lat},${to.lng}|${mode}`;
      let r = cache.get(k);
      if (!r) {
        wrapped.calls++;
        r = p.route(from, to, mode);
        cache.set(k, r);
      }
      return r;
    }
  };
  return wrapped;
}

/** TMAP 장소(POI) 통합 검색. GET /tmap/pois?version=1&searchKeyword=…&appKey=… */
export async function searchTmapPois(
  query: string,
  appKey: string,
  opts: { near?: GeoPoint; count?: number; fetch?: FetchLike; now?: () => Date } = {}
): Promise<{ places: DayPlace[]; source: Source }> {
  const params = new URLSearchParams({ version: "1", searchKeyword: query, count: String(opts.count ?? 5), resCoordType: "WGS84GEO", reqCoordType: "WGS84GEO", appKey });
  if (opts.near) {
    params.set("centerLat", String(opts.near.lat));
    params.set("centerLon", String(opts.near.lng));
  }
  const f = opts.fetch ?? ((u: string, i?: RequestInit) => fetch(u, i));
  let res: Response;
  try {
    res = await f(`${TMAP_POIS}?${params}`, { headers: { Accept: "application/json" } });
  } catch (e) {
    throw new RoutingError("network", `TMAP 장소 검색 실패: ${(e as Error).message}`);
  }
  if (res.status === 204) return { places: [], source: { origin: "tmap", label: "TMAP 장소 통합 검색", fetchedAt: (opts.now ?? (() => new Date()))().toISOString() } };
  if (!res.ok) throw new RoutingError("http", `TMAP 장소 검색 오류 HTTP ${res.status}`);
  const json = (await res.json()) as { searchPoiInfo?: { pois?: { poi?: Record<string, unknown>[] } } };
  const source: Source = { origin: "tmap", label: "TMAP 장소 통합 검색", fetchedAt: (opts.now ?? (() => new Date()))().toISOString() };
  const pois = json.searchPoiInfo?.pois?.poi ?? [];
  const places = pois
    .map((p): DayPlace => {
      const address = [p.upperAddrName, p.middleAddrName, p.lowerAddrName].filter((x) => typeof x === "string" && x).join(" ");
      return { id: `tmap-${String(p.id ?? p.pkey ?? "")}`, name: String(p.name ?? ""), address, lat: num(p.noorLat), lng: num(p.noorLon), source };
    })
    .filter((p) => p.name && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  return { places, source };
}
