/**
 * data/raw의 OSM 노선 관계와 서울교통공사 환승 CSV로 지하철 노선 그래프(src/day/data/line-graph.json)를 만든다.
 *
 * - 역 순서·선로 모양: OpenStreetMap route 관계(© OpenStreetMap contributors, ODbL 1.0)
 * - 환승 거리·시간: 서울교통공사 환승역 거리 소요시간 정보(공공데이터포털 15044419, 2026-08-31)
 * - 역 사이 운행 시간: 키 없이 받을 수 있는 공개 데이터가 없어 이 파일에 넣지 않는다(엔진이 가정치로 표시).
 *
 * 사용: npx tsx scripts/build-line-graph.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

type LatLon = { lat: number; lon: number };
interface Member { type: string; ref: number; role: string; lat?: number; lon?: number; geometry?: LatLon[] }
interface Rel { type: "relation"; id: number; tags: Record<string, string>; members: Member[] }
interface Node { type: "node"; id: number; lat?: number; lon?: number; tags?: Record<string, string> }

const root = new URL("..", import.meta.url);
const raw = JSON.parse(readFileSync(new URL("data/raw/osm_rail_routes.json", root), "utf8")) as {
  osm3s: { timestamp_osm_base: string };
  elements: (Rel | Node)[];
};

/** OSM ref → 엔진 노선 id·이름. 표에 없는 노선은 쓰지 않는다. */
const LINES: Record<string, { id: string; name: string }> = {
  "1": { id: "1", name: "1호선" }, "2": { id: "2", name: "2호선" }, "3": { id: "3", name: "3호선" },
  "4": { id: "4", name: "4호선" }, "5": { id: "5", name: "5호선" }, "6": { id: "6", name: "6호선" },
  "7": { id: "7", name: "7호선" }, "8": { id: "8", name: "8호선" }, "9": { id: "9", name: "9호선" },
  "신분당": { id: "SB", name: "신분당선" }, "수인·분당": { id: "SU", name: "수인분당선" },
  "경의·중앙": { id: "GJ", name: "경의중앙선" }, "공항철도": { id: "AR", name: "공항철도" },
  "경강": { id: "GG", name: "경강선" }, "경춘": { id: "GC", name: "경춘선" }, "서해": { id: "SH", name: "서해선" },
  "GTX-A": { id: "GTXA", name: "GTX-A" }, "W": { id: "UI", name: "우이신설선" }, "Silim": { id: "SL", name: "신림선" },
  "김포 골드라인": { id: "GP", name: "김포골드라인" }, "I2": { id: "I2", name: "인천2호선" }
};
/** CSV 환승노선 이름 → 엔진 노선 id */
const CSV_LINE: Record<string, string> = {
  신분당선: "SB", 수인분당선: "SU", 경의중앙선: "GJ", 공항철도: "AR", 경강선: "GG", 경춘선: "GC", 서해선: "SH",
  "GTX-A": "GTXA", 우이신설선: "UI", 신림선: "SL", 김포골드라인: "GP", 국철: "1"
};
const csvLine = (s: string) => CSV_LINE[s] ?? s.replace(/호선$/, "");

/** 급행·직통은 역을 건너뛰므로 역간 연결을 만들 때 쓰지 않는다(완행 관계만). */
const EXPRESS = /급행|직통|특급|Express/i;

const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;
function dist(a: LatLon, b: LatLon) {
  const x = rad(b.lon - a.lon) * Math.cos(rad((a.lat + b.lat) / 2));
  const y = rad(b.lat - a.lat);
  return Math.hypot(x, y) * R;
}

/** "총신대입구 (이수)" → 본 이름 "총신대입구", 별칭 ["이수"] */
function names(raw: string): { main: string; alts: string[]; display: string } {
  const alts: string[] = [];
  const main = raw.replace(/\s*\(([^)]*)\)\s*/g, (_, inner: string) => { alts.push(...inner.split(/[·,/]/)); return ""; });
  const norm = (s: string) => {
    const t = s.replace(/\s+/g, "");
    return t.length >= 3 && t.endsWith("역") ? t.slice(0, -1) : t;
  };
  return { main: norm(main), alts: alts.map(norm).filter(Boolean), display: main.trim() };
}

const nodes = new Map<number, Node>();
for (const e of raw.elements) if (e.type === "node") nodes.set(e.id, e);
const rels = raw.elements.filter((e): e is Rel => e.type === "relation");

// ── 1. 관계별 선로 사슬과 정차역 ─────────────────────────────
interface Stop { name: string; display: string; alts: string[]; lat: number; lon: number; node: number }
interface Trip { relId: number; line: string; stops: Stop[]; chain: LatLon[]; cum: number[] }

function chainWays(ws: LatLon[][]): LatLon[] {
  const out: LatLon[] = [];
  const same = (a: LatLon, b: LatLon) => dist(a, b) < 3;
  for (let i = 0; i < ws.length; i++) {
    let w = ws[i];
    if (out.length === 0) {
      // 첫 조각은 다음 조각과 이어지는 방향으로 놓는다
      const next = ws[i + 1];
      if (next && (same(w[0], next[0]) || same(w[0], next[next.length - 1]))) w = [...w].reverse();
      out.push(...w);
      continue;
    }
    const end = out[out.length - 1];
    const dHead = dist(end, w[0]);
    const dTail = dist(end, w[w.length - 1]);
    if (dTail < dHead) w = [...w].reverse();
    out.push(...(same(end, w[0]) ? w.slice(1) : w));
  }
  return out;
}

const trips: Trip[] = [];
const lineColor = new Map<string, string>();
const skipped: string[] = [];
for (const r of rels) {
  const def = LINES[r.tags.ref ?? ""] ?? LINES[r.tags.name?.split(/[:\s]/)[0] ?? ""];
  if (!def) { skipped.push(`${r.id} ${r.tags.name}`); continue; }
  if (EXPRESS.test(r.tags.name ?? "")) continue;
  if (r.tags.colour && !lineColor.has(def.id)) lineColor.set(def.id, r.tags.colour.toUpperCase());
  const stops: Stop[] = [];
  for (const m of r.members) {
    if (m.type !== "node" || !m.role.startsWith("stop")) continue;
    const n = nodes.get(m.ref);
    const nm = n?.tags?.name ?? n?.tags?.["name:ko"];
    if (!nm || m.lat == null || m.lon == null) continue;
    const { main, alts, display } = names(nm);
    if (stops.length && stops[stops.length - 1].name === main) continue;
    stops.push({ name: main, display, alts, lat: m.lat, lon: m.lon, node: m.ref });
  }
  const ways = r.members.filter((m) => m.type === "way" && (m.role === "" || m.role === "route") && m.geometry?.length).map((m) => m.geometry!);
  if (stops.length < 2) continue;
  const chain = ways.length ? chainWays(ways) : [];
  const cum = [0];
  for (let i = 1; i < chain.length; i++) cum.push(cum[i - 1] + dist(chain[i - 1], chain[i]));
  trips.push({ relId: r.id, line: def.id, stops, chain, cum });
}

// ── 2. 역 묶음(환승역) ───────────────────────────────────────
// 같은 이름(또는 괄호 별칭)이고 800m 안이면 한 역으로 본다.
interface Complex { id: number; name: string; display: string; alts: Set<string>; pts: LatLon[] }
const complexes: Complex[] = [];
function complexOf(s: Stop): Complex {
  const keys = [s.name, ...s.alts];
  for (const c of complexes) {
    const hit = keys.some((k) => k === c.name || c.alts.has(k)) || c.alts.has(s.name);
    if (hit && dist(c.pts[0], s) < 800) {
      c.pts.push(s);
      s.alts.forEach((a) => c.alts.add(a));
      return c;
    }
  }
  const c: Complex = { id: complexes.length, name: s.name, display: s.display, alts: new Set(s.alts), pts: [s] };
  complexes.push(c);
  return c;
}

// 노선별 승강장: (역 묶음, 노선)
interface Platform { key: string; complex: number; line: string; pts: LatLon[] }
const platforms = new Map<string, Platform>();
const tripPlatforms: string[][] = [];
for (const t of trips) {
  const keys: string[] = [];
  for (const s of t.stops) {
    const c = complexOf(s);
    const key = `${c.id}|${t.line}`;
    let p = platforms.get(key);
    if (!p) { p = { key, complex: c.id, line: t.line, pts: [] }; platforms.set(key, p); }
    p.pts.push(s);
    keys.push(key);
  }
  tripPlatforms.push(keys);
}
const avg = (pts: LatLon[]): LatLon => ({ lat: pts.reduce((a, p) => a + p.lat, 0) / pts.length, lon: pts.reduce((a, p) => a + p.lon, 0) / pts.length });

// ── 3. 역간 연결과 선로 모양 ─────────────────────────────────
function project(t: Trip, p: LatLon, fromIdx: number): { idx: number; s: number; off: number } {
  let best = { idx: fromIdx, s: t.cum[fromIdx] ?? 0, off: Infinity };
  const m = Math.cos(rad(p.lat)) * R;
  for (let i = Math.max(0, fromIdx); i < t.chain.length - 1; i++) {
    const a = t.chain[i], b = t.chain[i + 1];
    const ax = rad(a.lon) * m, ay = rad(a.lat) * R, bx = rad(b.lon) * m, by = rad(b.lat) * R, px = rad(p.lon) * m, py = rad(p.lat) * R;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy || 1;
    const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
    const off = Math.hypot(ax + u * dx - px, ay + u * dy - py);
    if (off < best.off - 0.01) best = { idx: i, s: t.cum[i] + u * Math.sqrt(L2), off };
  }
  return best;
}
function slice(t: Trip, s0: number, s1: number): LatLon[] {
  const out: LatLon[] = [];
  const at = (s: number) => {
    let i = t.cum.findIndex((c) => c >= s);
    if (i <= 0) return t.chain[Math.max(0, i)];
    const a = t.chain[i - 1], b = t.chain[i];
    const u = (s - t.cum[i - 1]) / (t.cum[i] - t.cum[i - 1] || 1);
    return { lat: a.lat + (b.lat - a.lat) * u, lon: a.lon + (b.lon - a.lon) * u };
  };
  out.push(at(s0));
  for (let i = 0; i < t.chain.length; i++) if (t.cum[i] > s0 && t.cum[i] < s1) out.push(t.chain[i]);
  out.push(at(s1));
  return out;
}
function simplify(pts: LatLon[], tol = 6): LatLon[] {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  const m = Math.cos(rad(pts[0].lat)) * R;
  const xy = pts.map((p) => [rad(p.lon) * m, rad(p.lat) * R]);
  while (stack.length) {
    const [i, j] = stack.pop()!;
    let best = -1, bd = tol;
    const [ax, ay] = xy[i], [bx, by] = xy[j];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    for (let k = i + 1; k < j; k++) {
      const d = Math.abs((xy[k][0] - ax) * dy - (xy[k][1] - ay) * dx) / L;
      if (d > bd) { bd = d; best = k; }
    }
    if (best > 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}

interface EdgeAcc { line: string; a: string; b: string; geom?: LatLon[]; kind: "track" | "straight"; trackM?: number }
const edges = new Map<string, EdgeAcc>();
const ekey = (a: string, b: string) => (a < b ? `${a}~${b}` : `${b}~${a}`);
trips.forEach((t, ti) => {
  const keys = tripPlatforms[ti];
  let from = 0;
  const proj = t.stops.map((s) => {
    if (!t.chain.length) return null;
    const p = project(t, s, from);
    if (p.off < 120) from = p.idx;
    return p.off < 120 ? p : null;
  });
  for (let i = 0; i + 1 < keys.length; i++) {
    const a = keys[i], b = keys[i + 1];
    if (a === b) continue;
    const k = ekey(a, b);
    const straight = dist(t.stops[i], t.stops[i + 1]);
    let geom: LatLon[] | undefined;
    const p0 = proj[i], p1 = proj[i + 1];
    if (p0 && p1 && p1.s > p0.s) {
      const len = p1.s - p0.s;
      // 선로 길이가 직선의 3배를 넘거나 너무 짧으면 사슬이 끊긴 것으로 보고 쓰지 않는다
      if (len < straight * 3 + 300 && len > straight * 0.8) {
        const g = slice(t, p0.s, p1.s);
        g[0] = { lat: t.stops[i].lat, lon: t.stops[i].lon };
        g[g.length - 1] = { lat: t.stops[i + 1].lat, lon: t.stops[i + 1].lon };
        geom = a < b ? g : [...g].reverse();
      }
    }
    const prev = edges.get(k);
    if (!prev) edges.set(k, { line: t.line, a: a < b ? a : b, b: a < b ? b : a, geom, kind: geom ? "track" : "straight" });
    else if (!prev.geom && geom) { prev.geom = geom; prev.kind = "track"; }
  }
});

// 불완전한 관계가 역을 빠뜨려 생긴 '건너뛰기' 연결을 지운다:
// 같은 노선 안에서 그 두 역을 잇는 다른 경로(8구간 이하)가 직선거리와 거의 같으면 중간 역이 빠진 것이다.
const pos = (key: string) => avg(platforms.get(key)!.pts);
const adj = new Map<string, Set<string>>();
for (const e of edges.values()) {
  if (!adj.has(e.a)) adj.set(e.a, new Set());
  if (!adj.has(e.b)) adj.set(e.b, new Set());
  adj.get(e.a)!.add(e.b);
  adj.get(e.b)!.add(e.a);
}
const dropped: string[] = [];
// 긴 연결부터 본다: 건너뛰기 연결은 언제나 그 사이 연결들보다 길다.
const byLength = [...edges].sort((x, y) => dist(pos(y[1].a), pos(y[1].b)) - dist(pos(x[1].a), pos(x[1].b)));
for (const [k, e] of byLength) {
  const target = dist(pos(e.a), pos(e.b));
  // 거리 제한 DFS
  const seen = new Set([e.a]);
  let found = false;
  const dfs = (cur: string, acc: number, hops: number) => {
    if (found || hops > 8 || acc > target * 1.35 + 200) return;
    for (const n of adj.get(cur) ?? []) {
      if (cur === e.a && n === e.b) continue;
      if (n === e.b) { if (hops >= 1 && acc + dist(pos(cur), pos(n)) <= target * 1.35 + 200) found = true; continue; }
      if (seen.has(n)) continue;
      seen.add(n);
      dfs(n, acc + dist(pos(cur), pos(n)), hops + 1);
      seen.delete(n);
    }
  };
  dfs(e.a, 0, 0);
  if (found) {
    edges.delete(k);
    adj.get(e.a)!.delete(e.b);
    adj.get(e.b)!.delete(e.a);
    dropped.push(`${e.line}: ${complexes[platforms.get(e.a)!.complex].name}~${complexes[platforms.get(e.b)!.complex].name}`);
  }
}

// 갈림역(같은 노선 연결이 3개 이상)에서는 실제 관계에 있는 순서로만 계속 타고 갈 수 있다(나머지는 갈아타기).
const through = new Set<string>();
trips.forEach((_, ti) => {
  const keys = tripPlatforms[ti];
  for (let i = 1; i + 1 < keys.length; i++) {
    const [a, m, b] = [keys[i - 1], keys[i], keys[i + 1]];
    if ((adj.get(m)?.size ?? 0) < 3) continue;
    if (!edges.has(ekey(a, m)) || !edges.has(ekey(m, b))) continue;
    through.add(a < b ? `${a}>${m}>${b}` : `${b}>${m}>${a}`);
  }
});

// ── 4. 환승(같은 역 묶음 안 노선 사이) ───────────────────────
const csv = readFileSync(new URL("data/raw/seoul_metro_transfer_20260831.csv", root), "utf8").trim().split(/\r?\n/).slice(1);
const csvTimes = new Map<string, { sec: number; m: number }>();
for (const row of csv) {
  const [, line, station, other, meters, mmss] = row.split(",");
  const [mm, ss] = mmss.split(":").map(Number);
  const { main } = names(station);
  const a = csvLine(line), b = csvLine(other);
  csvTimes.set(`${main}|${a}|${b}`, { sec: mm * 60 + ss, m: Number(meters) });
}
const byComplex = new Map<number, Platform[]>();
for (const p of platforms.values()) {
  if (!adj.has(p.key)) continue;
  if (!byComplex.has(p.complex)) byComplex.set(p.complex, []);
  byComplex.get(p.complex)!.push(p);
}
const transfers: { a: string; b: string; sec?: number; m?: number }[] = [];
let csvHits = 0;
for (const [cid, ps] of byComplex) {
  const c = complexes[cid];
  const cnames = [c.name, ...c.alts];
  for (let i = 0; i < ps.length; i++)
    for (let j = i + 1; j < ps.length; j++) {
      const A = ps[i].line, B = ps[j].line;
      let hit: { sec: number; m: number } | undefined;
      for (const n of cnames) hit ??= csvTimes.get(`${n}|${A}|${B}`) ?? csvTimes.get(`${n}|${B}|${A}`);
      if (hit) csvHits++;
      transfers.push({ a: ps[i].key, b: ps[j].key, sec: hit?.sec, m: hit?.m });
    }
}

// ── 5. 출력(번호로 압축) ─────────────────────────────────────
const usedPlatforms = [...platforms.values()].filter((p) => adj.has(p.key));
const pIndex = new Map(usedPlatforms.map((p, i) => [p.key, i]));
const usedComplexes = [...new Set(usedPlatforms.map((p) => p.complex))].sort((a, b) => a - b);
const cIndex = new Map(usedComplexes.map((c, i) => [c, i]));
const lineIds = [...new Set(usedPlatforms.map((p) => p.line))];
const lIndex = new Map(lineIds.map((l, i) => [l, i]));
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const out = {
  meta: {
    osmBase: raw.osm3s.timestamp_osm_base,
    sources: [
      "역 순서·선로 모양: OpenStreetMap route 관계(© OpenStreetMap contributors, ODbL 1.0)",
      "환승 거리·시간: 서울교통공사 환승역 거리 소요시간 정보(공공데이터포털 15044419, 2026-08-31, 이용허락범위 제한 없음)"
    ],
    note: "역 사이 운행 시간은 들어 있지 않다(키 없이 받을 수 있는 공개 데이터 없음)."
  },
  lines: lineIds.map((id) => {
    const d = Object.values(LINES).find((l) => l.id === id)!;
    return { id, name: d.name, color: lineColor.get(id) ?? "#888888" };
  }),
  stations: usedComplexes.map((cid) => {
    const c = complexes[cid];
    const p = avg(c.pts);
    return { name: c.display, alts: [...c.alts].filter((a) => a !== c.name), lat: r5(p.lat), lng: r5(p.lon) };
  }),
  /** [역 번호, 노선 번호, lat, lng] */
  platforms: usedPlatforms.map((p) => { const q = avg(p.pts); return [cIndex.get(p.complex)!, lIndex.get(p.line)!, r5(q.lat), r5(q.lon)]; }),
  /** [승강장 a, 승강장 b, 모양 종류(1=선로, 0=역 좌표만), [lng,lat,lng,lat,...]] */
  edges: [...edges.values()].map((e) => {
    const g = e.geom ? simplify(e.geom) : [];
    return [pIndex.get(e.a)!, pIndex.get(e.b)!, e.geom ? 1 : 0, g.flatMap((p) => [r5(p.lon), r5(p.lat)])];
  }),
  /** 갈림역에서 갈아타지 않고 지나갈 수 있는 [a, 가운데, b] */
  through: [...through].map((s) => s.split(">").map((k) => pIndex.get(k)!)),
  /** [승강장 a, 승강장 b, 환승 초(CSV, 없으면 -1), 환승 거리 m(CSV, 없으면 -1)] */
  transfers: transfers.map((t) => [pIndex.get(t.a)!, pIndex.get(t.b)!, t.sec ?? -1, t.m ?? -1])
};
mkdirSync(new URL("src/day/data/", root), { recursive: true });
const text = JSON.stringify(out);
writeFileSync(new URL("src/day/data/line-graph.json", root), text);
const trackEdges = out.edges.filter((e) => e[2] === 1).length;
console.log(`lines ${out.lines.length} · stations ${out.stations.length} · platforms ${out.platforms.length} · edges ${out.edges.length} (track ${trackEdges}) · through ${out.through.length} · transfers ${out.transfers.length} (csv ${csvHits}) · ${(text.length / 1024).toFixed(0)} KB`);
console.log("dropped skip edges:", dropped.length, dropped.slice(0, 40).join(" / "));
console.log("skipped relations:", skipped.length, skipped.slice(0, 10).join(" / "));
