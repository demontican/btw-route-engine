/**
 * 장소 이름을 좌표로 바꾼다.
 * TMAP 키가 있으면 TMAP 장소 검색을 쓰고, 없으면 엔진에 넣어 둔 작은 장소 목록(demo_gazetteer)에서 찾는다.
 * 이름이 여러 곳에 걸리면(예: "홍대" → 홍대입구역, 홍익대학교) 하나로 정하지 않고 후보를 돌려준다.
 */
import type { DayPlace, GeoPoint, Source } from "./types.js";
import { distanceM } from "../engine/geo.js";
import { searchTmapPois, type FetchLike } from "./routing.js";

interface GazetteerEntry {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  aliases: string[];
}

export const GAZETTEER_SOURCE: Source = {
  origin: "demo_gazetteer",
  label: "엔진 내장 장소 목록 (실제 장소 이름, 좌표는 근사값이며 실시간 검색 결과가 아님)"
};

/** 좌표는 역 출입구·정문 부근의 근사값(소수 4자리, 수십 m 오차). 실서비스는 TMAP 장소 검색을 쓴다. */
const GAZETTEER: GazetteerEntry[] = [
  { id: "gz-pangyo-stn", name: "판교역", address: "경기 성남시 분당구 (신분당선·경강선)", lat: 37.3948, lng: 127.1111, aliases: ["판교", "판교역"] },
  { id: "gz-pangyo-tv", name: "판교테크노밸리", address: "경기 성남시 분당구 삼평동", lat: 37.402, lng: 127.1086, aliases: ["판교", "판교테크노밸리", "테크노밸리", "판교tv"] },
  { id: "gz-hongik-stn", name: "홍대입구역", address: "서울 마포구 (2호선·공항철도·경의중앙선)", lat: 37.5572, lng: 126.9245, aliases: ["홍대", "홍대입구", "홍대입구역"] },
  { id: "gz-hongik-univ", name: "홍익대학교 서울캠퍼스", address: "서울 마포구 와우산로 94", lat: 37.5509, lng: 126.9255, aliases: ["홍대", "홍익대", "홍익대학교", "홍대정문"] },
  { id: "gz-gangnam-stn", name: "강남역", address: "서울 강남구·서초구 (2호선·신분당선)", lat: 37.4979, lng: 127.0276, aliases: ["강남", "강남역"] },
  { id: "gz-sinnonhyeon-stn", name: "신논현역", address: "서울 강남구 (9호선·신분당선)", lat: 37.5045, lng: 127.025, aliases: ["신논현", "신논현역"] },
  { id: "gz-yeoksam-stn", name: "역삼역", address: "서울 강남구 (2호선)", lat: 37.5006, lng: 127.0364, aliases: ["역삼", "역삼역"] },
  { id: "gz-seongsu-stn", name: "성수역", address: "서울 성동구 (2호선)", lat: 37.5446, lng: 127.0559, aliases: ["성수", "성수역"] },
  { id: "gz-jamsil-stn", name: "잠실역", address: "서울 송파구 (2호선·8호선)", lat: 37.5133, lng: 127.1001, aliases: ["잠실", "잠실역"] },
  { id: "gz-seoul-stn", name: "서울역", address: "서울 중구·용산구", lat: 37.5547, lng: 126.9707, aliases: ["서울역"] },
  { id: "gz-sinchon-stn", name: "신촌역", address: "서울 서대문구 (2호선)", lat: 37.5552, lng: 126.9368, aliases: ["신촌", "신촌역"] },
  { id: "gz-hapjeong-stn", name: "합정역", address: "서울 마포구 (2호선·6호선)", lat: 37.5495, lng: 126.9138, aliases: ["합정", "합정역"] }
];

export function gazetteerPlace(id: string): DayPlace {
  const g = GAZETTEER.find((e) => e.id === id);
  if (!g) throw new Error(`unknown gazetteer id ${id}`);
  return { id: g.id, name: g.name, address: g.address, lat: g.lat, lng: g.lng, source: GAZETTEER_SOURCE };
}

const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();

export interface PlaceCandidate extends DayPlace {
  score: number;
  /** 왜 후보가 됐는지. 예: "별칭 '홍대'와 일치" */
  matchedBy: string;
  distanceFromNearM?: number;
}

export type PlaceResolution =
  | { status: "resolved"; place: DayPlace; candidates: PlaceCandidate[] }
  | { status: "ambiguous"; query: string; candidates: PlaceCandidate[] }
  | { status: "not_found"; query: string; candidates: [] };

export function searchGazetteer(query: string, near?: GeoPoint, limit = 5): PlaceCandidate[] {
  const q = norm(query);
  if (!q) return [];
  const out: PlaceCandidate[] = [];
  for (const g of GAZETTEER) {
    let score = 0;
    let matchedBy = "";
    if (norm(g.name) === q) [score, matchedBy] = [100, "이름과 일치"];
    else if (g.aliases.some((a) => norm(a) === q)) [score, matchedBy] = [90, `별칭 '${query}'와 일치`];
    else if (norm(g.name).includes(q) || q.includes(norm(g.name))) [score, matchedBy] = [60, "이름 일부와 일치"];
    else if (g.aliases.some((a) => norm(a).includes(q))) [score, matchedBy] = [50, "별칭 일부와 일치"];
    if (score === 0) continue;
    const c: PlaceCandidate = { id: g.id, name: g.name, address: g.address, lat: g.lat, lng: g.lng, source: GAZETTEER_SOURCE, score, matchedBy };
    if (near) c.distanceFromNearM = Math.round(distanceM(near, g));
    out.push(c);
  }
  out.sort((a, b) => b.score - a.score || (a.distanceFromNearM ?? 0) - (b.distanceFromNearM ?? 0) || a.id.localeCompare(b.id));
  return out.slice(0, limit);
}

/**
 * 후보에서 하나를 고를 수 있으면 고른다.
 * 이름이 정확히 같은 후보가 하나뿐이거나, 최고 점수(90 이상) 후보가 하나뿐일 때만 정한다.
 * 같은 별칭을 가진 후보가 둘 이상이면(홍대 → 역·학교) 묻는다.
 */
export function pickCandidate(query: string, candidates: PlaceCandidate[]): PlaceResolution {
  if (candidates.length === 0) return { status: "not_found", query, candidates: [] };
  const exact = candidates.filter((c) => c.score >= 100);
  if (exact.length === 1) return { status: "resolved", place: strip(exact[0]), candidates };
  const top = candidates[0].score;
  const tied = candidates.filter((c) => c.score === top);
  if (top >= 90 && tied.length === 1) return { status: "resolved", place: strip(tied[0]), candidates };
  return { status: "ambiguous", query, candidates };
}

function strip(c: PlaceCandidate): DayPlace {
  return { id: c.id, name: c.name, address: c.address, lat: c.lat, lng: c.lng, source: c.source };
}

export interface PlaceSearchOptions {
  tmapAppKey?: string;
  fetch?: FetchLike;
  near?: GeoPoint;
  limit?: number;
}

/** TMAP 키가 있으면 TMAP, 없으면 내장 목록. 어느 쪽을 썼는지는 각 후보의 source에 남는다. */
export async function searchPlaces(query: string, opts: PlaceSearchOptions = {}): Promise<{ candidates: PlaceCandidate[]; source: Source }> {
  const limit = opts.limit ?? 5;
  if (opts.tmapAppKey) {
    const r = await searchTmapPois(query, opts.tmapAppKey, { near: opts.near, count: limit, fetch: opts.fetch });
    const q = norm(query);
    const candidates = r.places.map((p, i): PlaceCandidate => {
      const exact = norm(p.name) === q;
      const c: PlaceCandidate = { ...p, score: exact ? 100 : 70 - i, matchedBy: exact ? "이름과 일치" : "TMAP 검색 결과" };
      if (opts.near) c.distanceFromNearM = Math.round(distanceM(opts.near, p));
      return c;
    });
    return { candidates, source: r.source };
  }
  return { candidates: searchGazetteer(query, opts.near, limit), source: GAZETTEER_SOURCE };
}

export async function resolvePlace(query: string, opts: PlaceSearchOptions = {}): Promise<PlaceResolution> {
  const { candidates } = await searchPlaces(query, opts);
  return pickCandidate(query, candidates);
}
