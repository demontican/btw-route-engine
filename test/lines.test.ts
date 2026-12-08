/**
 * 노선 데이터 근사 경로(routing: "lines") 테스트.
 * 정답 경로를 외워 넣지 않고, 결과가 데이터(src/day/data/line-graph.json)와 맞는지 확인한다:
 * 승차~하차 사이 역이 데이터상 실제로 이웃한 역인지, 환승역이 데이터의 환승 목록에 있는지, 시간 근거 표시가 맞는지.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import graph from "../src/day/data/line-graph.json" with { type: "json" };
import { lineDataProvider, routeByLines, HOP_SEC, WAIT_SEC } from "../src/day/lines.js";
import { RoutingError } from "../src/day/routing.js";
import { providerFor } from "../src/day/service.js";
import { planDay } from "../src/day/planner.js";
import { resolveDayInput } from "../src/day/inputs.js";
import type { DayPlace, RouteResult } from "../src/day/types.js";

const g = graph as unknown as {
  lines: { id: string; name: string; color: string }[];
  stations: { name: string }[];
  platforms: [number, number, number, number][];
  edges: [number, number, number, number[]][];
  transfers: [number, number, number, number][];
};
const P = (name: string, lat: number, lng: number): DayPlace => ({ id: name, name, lat, lng, source: { origin: "user", label: "테스트 좌표" } });

// 노선 id + 역 이름 → 승강장 번호
const platformOf = (lineId: string, station: string) =>
  g.platforms.findIndex((p) => g.lines[p[1]].id === lineId && g.stations[p[0]].name === station);
const adjacent = new Set(g.edges.flatMap(([a, b]) => [`${a},${b}`, `${b},${a}`]));
const transferPairs = new Map(g.transfers.flatMap(([a, b, sec]) => [[`${a},${b}`, sec], [`${b},${a}`, sec]]));

/** 데이터와 맞는지 공통 확인 */
function checkAgainstData(r: RouteResult, from: DayPlace, to: DayPlace) {
  // 구간이 끊기지 않고 이어진다
  assert.deepEqual([r.sections[0].from.lat, r.sections[0].from.lng], [from.lat, from.lng]);
  const last = r.sections[r.sections.length - 1];
  assert.deepEqual([last.to.lat, last.to.lng], [to.lat, to.lng]);
  for (let i = 1; i < r.sections.length; i++) {
    assert.equal(r.sections[i].from.name, r.sections[i - 1].to.name, `구간 ${i}가 앞 구간과 이어지지 않음`);
  }
  // 총 시간 = 구간 시간 합
  const sum = r.sections.reduce((a, s) => a + s.seconds, 0);
  assert.ok(Math.abs(sum - r.minutes * 60) < 1e-6);
  let rides = 0;
  for (let i = 0; i < r.sections.length; i++) {
    const s = r.sections[i];
    if (s.mode === "SUBWAY") {
      rides++;
      assert.ok(s.lineId && s.stops && s.stops.length >= 2);
      const ps = s.stops!.map((st) => platformOf(s.lineId!, st.name));
      assert.ok(ps.every((p) => p >= 0), `${s.routeName} 역 이름이 데이터에 없음`);
      for (let k = 1; k < ps.length; k++) assert.ok(adjacent.has(`${ps[k - 1]},${ps[k]}`), `${s.routeName} ${s.stops![k - 1].name}→${s.stops![k].name}는 데이터상 이웃 역이 아님`);
      // 시간은 가정치로 표시하고, 선로 길이로 만들지 않는다
      assert.equal(s.timeKind, "assumed");
      assert.equal(s.seconds, WAIT_SEC + (ps.length - 1) * HOP_SEC);
      assert.equal(s.geometryKind, "track");
      assert.ok(s.geometry.length >= 2);
      assert.equal(s.routeColor, g.lines.find((l) => l.id === s.lineId)!.color);
    }
    if (s.walkKind === "transfer") {
      const prev = r.sections[i - 1], next = r.sections[i + 1];
      const a = platformOf(prev.lineId!, prev.to.name), b = platformOf(next.lineId!, next.from.name);
      assert.ok(transferPairs.has(`${a},${b}`), `${prev.routeName}→${next.routeName} ${prev.to.name} 환승이 데이터에 없음`);
      const csv = transferPairs.get(`${a},${b}`)!;
      if (csv >= 0) { assert.equal(s.timeKind, "data"); assert.equal(s.seconds, csv); }
      else assert.equal(s.timeKind, "assumed");
    }
    if (s.walkKind === "access" || s.walkKind === "egress") {
      assert.equal(s.geometryKind, "straight_estimate");
      assert.equal(s.timeKind, "estimate");
    }
  }
  assert.equal(r.transfers, r.sections.filter((s) => s.walkKind === "transfer").length + countSameLineReboards(r));
  return rides;
}
const countSameLineReboards = (r: RouteResult) => {
  let n = 0;
  for (let i = 1; i < r.sections.length; i++) if (r.sections[i].mode === "SUBWAY" && r.sections[i - 1].mode === "SUBWAY") n++;
  return n;
};

const PAIRS: [DayPlace, DayPlace][] = [
  [P("판교역 근처", 37.3948, 127.1111), P("홍익대학교", 37.5509, 126.9255)],
  [P("홍익대학교", 37.5509, 126.9255), P("강남역 근처", 37.4979, 127.0276)],
  [P("서울역 근처", 37.5547, 126.9707), P("잠실역 근처", 37.5133, 127.1001)],
  [P("노원역 근처", 37.6551, 127.0613), P("사당역 근처", 37.4765, 126.9816)],
  [P("김포공항 근처", 37.5624, 126.8013), P("성수역 근처", 37.5446, 127.0559)],
  [P("수원역 근처", 37.2656, 127.0000), P("광화문 근처", 37.5714, 126.9768)]
];

for (const [a, b] of PAIRS) {
  test(`노선 데이터 경로 ${a.name} → ${b.name}: 역 순서·환승이 데이터와 맞고 시간 근거가 표시된다`, () => {
    const r = routeByLines(a, b);
    assert.equal(r.mode, "transit");
    assert.equal(r.source.origin, "line_data");
    assert.ok(checkAgainstData(r, a, b) >= 1);
  });
}

test("한강 남북을 오가는 경로는 지하철 선로 모양(track)으로 강을 건넌다", () => {
  const r = routeByLines(PAIRS[0][0], PAIRS[0][1]);
  const ride = r.sections.filter((s) => s.mode === "SUBWAY");
  // 한강(대략 위도 37.51~37.54) 남쪽에서 북쪽으로 가는 선로 점이 있어야 한다
  const lats = ride.flatMap((s) => s.geometry.map(([, lat]) => lat));
  assert.ok(Math.min(...lats) < 37.51 && Math.max(...lats) > 37.54);
  assert.ok(ride.every((s) => s.geometryKind === "track"));
});

test("역이 근처에 없으면 직선으로 꾸미지 않고 no_route 오류", () => {
  assert.throws(
    () => routeByLines(P("제주시청", 33.4996, 126.5312), P("홍익대학교", 37.5509, 126.9255)),
    (e: unknown) => e instanceof RoutingError && e.code === "no_route"
  );
});

test("가까운 거리는 걷고, 걷는 구간은 직선 추정이라고 표시한다", async () => {
  const r = await lineDataProvider.route(P("강남역 근처", 37.4979, 127.0276), P("강남역 북쪽 400m", 37.5015, 127.0262), "transit");
  assert.equal(r.mode, "walk");
  assert.equal(r.sections[0].geometryKind, "straight_estimate");
  assert.equal(r.sections[0].timeKind, "estimate");
});

test("routing 고르기: auto는 키가 없으면 노선 데이터, 있으면 TMAP. estimate는 따로 골라야만", () => {
  const ctx = { env: {}, origin: "https://x" };
  assert.equal(providerFor("auto", ctx).source.origin, "line_data");
  assert.equal(providerFor("lines", ctx).source.origin, "line_data");
  assert.equal(providerFor("estimate", ctx).source.origin, "estimate");
  assert.equal(providerFor("auto", { env: { TMAP_APP_KEY: "k" }, origin: "https://x" }).source.origin, "tmap");
  assert.throws(() => providerFor("tmap", ctx), (e: unknown) => e instanceof RoutingError && e.code === "missing_key");
});

test("노선 데이터 경로로 하루 계획: 경유 추가 시간 = 매장까지 + 매장에서 − 직행, 도착 시각이 구간 합과 맞다", async () => {
  const r = await resolveDayInput(
    {
      dataset: "demo_day",
      date: "2026-12-10",
      departAt: "12:10",
      origin: { query: "판교역" },
      stops: [
        { place: { query: "홍익대학교" }, label: "수업", arriveBy: "14:00", leaveAt: "15:00" },
        { place: { query: "강남역" }, label: "친구 약속", arriveBy: "16:30" }
      ],
      mode: "auto",
      routing: "lines"
    },
    { now: new Date("2026-12-10T02:00:00Z") }
  );
  assert.equal(r.status, "ready");
  if (r.status !== "ready") return;
  const plan = await planDay(r.input, lineDataProvider);
  assert.equal(plan.sources.routing.origin, "line_data");
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  for (const leg of plan.plannedLegs) {
    const span = toMin(leg.arrive) - toMin(leg.depart);
    assert.ok(Math.abs(span - Math.ceil(leg.route.minutes)) <= 1, `${leg.fromName}→${leg.toName}: ${leg.depart}~${leg.arrive} vs ${leg.route.minutes}`);
  }
  for (const c of plan.chosen) {
    const legs = plan.plannedLegs.filter((l) => l.index === c.legIndex);
    const base = plan.baseLegs.find((l) => l.index === c.legIndex)!;
    const extra = Math.ceil(legs.reduce((a, l) => a + l.route.minutes, 0) - base.route.minutes);
    assert.ok(Math.abs(extra - c.extraTravelMinutes) <= 1);
  }
});
