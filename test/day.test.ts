/** 하루 경로(plan_day_route)·장소 찾기·TMAP 어댑터·지도 링크 테스트. 실제 TMAP은 부르지 않는다(문서 예시 모양의 가짜 응답). */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/worker.js";
import { planDay } from "../src/day/planner.js";
import { resolveDayInput, type PlanDayArgsT } from "../src/day/inputs.js";
import { searchGazetteer, searchPlaces } from "../src/day/places.js";
import { estimateProvider, parseTmapPedestrian, parseTmapTransit, RoutingError, tmapProvider, type FetchLike, type RouteProvider } from "../src/day/routing.js";
import { runDayPlan } from "../src/day/service.js";
import { memoryKV } from "../src/day/storage.js";
import type { DayPlace, DayPlanInput, RouteResult, TravelMode } from "../src/day/types.js";

const NOW = new Date("2026-12-10T02:00:00Z"); // 한국 11:00
const BASE = "https://btw.test";

const baseArgs = (over: Partial<PlanDayArgsT> = {}): PlanDayArgsT => ({
  dataset: "demo_day",
  date: "2026-12-10",
  departAt: "12:10",
  origin: { query: "판교역" },
  stops: [
    { place: { query: "홍익대학교" }, label: "수업", arriveBy: "14:00", leaveAt: "15:00" },
    { place: { query: "강남역" }, label: "친구 약속", arriveBy: "16:30" }
  ],
  mode: "auto",
  routing: "estimate",
  ...over
});

async function ready(args: PlanDayArgsT): Promise<DayPlanInput> {
  const r = await resolveDayInput(args, { now: NOW });
  assert.equal(r.status, "ready", JSON.stringify(r));
  return (r as { input: DayPlanInput }).input;
}

/* ---------- 장소 ---------- */

test("'홍대'는 홍대입구역과 홍익대학교를 같은 곳으로 보지 않고 후보로 돌려준다", async () => {
  const names = searchGazetteer("홍대").map((c) => c.name);
  assert.ok(names.includes("홍대입구역"));
  assert.ok(names.some((n) => n.startsWith("홍익대학교")));
  const r = await resolveDayInput(baseArgs({ stops: [{ place: { query: "홍대" }, arriveBy: "14:00" }] }), { now: NOW });
  assert.equal(r.status, "needs_input");
  if (r.status !== "needs_input") return;
  assert.equal(r.placeCandidates[0].query, "홍대");
  assert.ok(r.placeCandidates[0].candidates.length >= 2);
  assert.match(r.questions[0], /여러 곳/);
});

test("정확한 이름은 바로 정해지고, 없는 장소는 지어내지 않는다", async () => {
  const exact = await resolveDayInput(baseArgs(), { now: NOW });
  assert.equal(exact.status, "ready");
  const missing = await resolveDayInput(baseArgs({ origin: { query: "없는동네123" } }), { now: NOW });
  assert.equal(missing.status, "needs_input");
  if (missing.status === "needs_input") assert.match(missing.questions.join(" "), /찾지 못했습니다/);
});

test("중간 장소에 끝나는 시각·체류 시간이 없으면 추측하지 않고 묻는다", async () => {
  const r = await resolveDayInput(
    baseArgs({ stops: [{ place: { query: "홍익대학교" }, arriveBy: "14:00" }, { place: { query: "강남역" } }] }),
    { now: NOW }
  );
  assert.equal(r.status, "needs_input");
  if (r.status === "needs_input") assert.match(r.questions.join(" "), /leaveAt|stayMinutes/);
});

test("출발 시각 'now'는 서버 시각(한국 시간)이고 그 출처를 표시한다", async () => {
  const input = await ready(baseArgs({ departAt: "now", date: undefined }));
  assert.equal(input.departAt, "11:00");
  assert.equal(input.date, "2026-12-10");
  assert.equal(input.departAtSource.origin, "server_clock");
});

test("date 'tomorrow'는 서버 한국 날짜 다음 날로 풀고 가정으로 남긴다", async () => {
  const input = await ready(baseArgs({ date: "tomorrow" }));
  assert.equal(input.date, "2026-12-11");
  assert.ok(input.assumptions.some((a) => a.includes("내일") && a.includes("2026-12-11")));
});

/* ---------- 계획 ---------- */

test("현재 위치에서 출발해 마지막 장소에서 끝난다(귀가 구간 없음)", async () => {
  const input = await ready(baseArgs());
  const plan = await planDay(input, estimateProvider);
  assert.equal(plan.status, "ok");
  assert.equal(plan.baseLegs[0].fromId, input.origin.id);
  const lastStop = input.stops[input.stops.length - 1].place.id;
  assert.equal(plan.baseLegs.at(-1)!.toId, lastStop);
  assert.equal(plan.plannedLegs.at(-1)!.toId, lastStop);
  assert.ok(!plan.plannedLegs.some((l) => l.toId === input.origin.id), "출발지로 돌아가는 구간이 있으면 안 된다");
  assert.equal(plan.baseLegs.length, input.stops.length);
});

test("경유 추가 이동 = 매장까지 + 매장에서 − 직행, 모두 같은 경로 결과의 시간", async () => {
  const input = await ready(baseArgs());
  const plan = await planDay(input, estimateProvider);
  assert.ok(plan.chosen.length > 0);
  for (const c of plan.chosen.filter((x) => x.extraTravelMinutes > 0)) {
    const to = plan.plannedLegs.find((l) => l.part === "to_store" && l.toId === c.store.id)!;
    const from = plan.plannedLegs.find((l) => l.part === "from_store" && l.fromId === c.store.id)!;
    const direct = plan.baseLegs[c.legIndex];
    assert.equal(c.extraTravelMinutes, Math.ceil(to.route.minutes) + Math.ceil(from.route.minutes) - Math.ceil(direct.route.minutes));
    // 지도에 그리는 선과 계획 시간이 같은 결과에서 나온다
    assert.equal(to.route.sections[0].geometryKind, "straight_estimate");
  }
  assert.ok(plan.totals.extraTravelMinutes <= input.settings.maxExtraMinutes);
  assert.equal(plan.totals.plannedTravelMinutes - plan.totals.baseTravelMinutes, plan.totals.extraTravelMinutes);
});

test("경유를 넣은 뒤에도 모든 도착 제한을 지킨다", async () => {
  const input = await ready(baseArgs());
  const plan = await planDay(input, estimateProvider);
  for (const s of input.stops) {
    if (!s.arriveBy) continue;
    const t = plan.plannedTimeline.find((e) => e.kind === "stop" && e.placeId === s.place.id)!;
    assert.ok(t.arrive !== undefined && t.arrive <= s.arriveBy, `${s.label}: ${t.arrive} > ${s.arriveBy}`);
  }
  assert.deepEqual(plan.conflicts, []);
});

test("원래 일정이 이미 불가능하면 base_infeasible로 먼저 알리고 경유를 넣지 않는다", async () => {
  const input = await ready(baseArgs({ stops: [{ place: { query: "홍익대학교" }, arriveBy: "12:30", leaveAt: "15:00" }, { place: { query: "강남역" }, arriveBy: "16:30" }] }));
  const plan = await planDay(input, estimateProvider);
  assert.equal(plan.status, "base_infeasible");
  assert.equal(plan.chosen.length, 0);
  assert.ok(plan.conflicts.length > 0);
  assert.match(plan.summary, /원래 일정부터/);
});

test("만료된 쿠폰은 빼고, 허용 추가 이동 0분이면 이동이 늘어나는 경유는 넣지 않는다", async () => {
  const input = await ready(baseArgs());
  const plan = await planDay(input, estimateProvider);
  const old = plan.coupons.find((c) => c.id === "dc-old")!;
  assert.equal(old.usableOnDate, false);
  assert.ok(!plan.chosen.some((c) => c.couponId === "dc-old"));
  const strict = await planDay({ ...input, settings: { ...input.settings, maxExtraMinutes: 0 } }, estimateProvider);
  assert.ok(strict.chosen.every((c) => c.extraTravelMinutes === 0));
});

test("같은 브랜드라도 지점의 쿠폰 사용·영업시간이 확인 안 되면 '확인 필요'로 표시한다", async () => {
  const input = await ready(baseArgs());
  const plan = await planDay(input, estimateProvider);
  for (const c of plan.chosen) {
    if (c.store.couponAccepted !== "confirmed") assert.ok(c.unverified.some((u) => /사용 가능 여부 확인 안 됨/.test(u)));
    if (c.store.openHoursStatus !== "confirmed") assert.ok(c.unverified.some((u) => /영업시간 확인 안 됨/.test(u)));
  }
  assert.ok(plan.needsConfirmation.some((x) => /추정/.test(x)));
});

test("영업시간 밖에 도착하는 매장은 고르지 않는다", async () => {
  const input = await ready(baseArgs({ departAt: "07:00", stops: [{ place: { query: "홍익대학교" }, arriveBy: "09:30", leaveAt: "10:00" }, { place: { query: "강남역" }, arriveBy: "12:00" }] }));
  const plan = await planDay(input, estimateProvider);
  // 모퉁이 베이커리 홍대점은 10:00 개점(확인됨)이라 판교→홍대 이동(08시대 도착) 중에는 들를 수 없다
  assert.ok(!plan.chosen.some((c) => c.store.id === "ds-bakery-hongdae" && c.legIndex === 0));
});

test("같은 입력이면 같은 계획 ID", async () => {
  const a = await planDay(await ready(baseArgs()), estimateProvider);
  const b = await planDay(await ready(baseArgs()), estimateProvider);
  assert.equal(a.planId, b.planId);
  assert.deepEqual(a.chosen, b.chosen);
});

/* ---------- TMAP 어댑터(문서 예시 모양의 가짜 응답) ---------- */

const A: DayPlace = { id: "a", name: "A", lat: 37.5665, lng: 126.978, source: { origin: "user", label: "t" } };
const B: DayPlace = { id: "b", name: "B", lat: 37.5651, lng: 126.9895, source: { origin: "user", label: "t" } };
const SRC = { origin: "tmap" as const, label: "t" };

const PEDESTRIAN = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", geometry: { type: "Point", coordinates: [126.978, 37.5665] }, properties: { totalDistance: 1180, totalTime: 852, index: 0, pointIndex: 0, name: "", pointType: "SP" } },
    { type: "Feature", geometry: { type: "LineString", coordinates: [[126.978, 37.5665], [126.982, 37.566], [126.9895, 37.5651]] }, properties: { index: 1, lineIndex: 0, distance: 1180, time: 852 } },
    { type: "Feature", geometry: { type: "Point", coordinates: [126.9895, 37.5651] }, properties: { index: 2, pointIndex: 1, pointType: "EP" } }
  ]
};

const TRANSIT = {
  metaData: {
    requestParameters: {},
    plan: {
      itineraries: [
        {
          fare: { regular: { totalFare: 1400, currency: { symbol: "￦", currency: "원", currencyCode: "KRW" } } },
          totalTime: 1260,
          transferCount: 0,
          totalDistance: 6200,
          totalWalkTime: 420,
          pathType: 1,
          legs: [
            { mode: "WALK", sectionTime: 240, distance: 300, start: { name: "출발지", lon: 126.978, lat: 37.5665 }, end: { name: "시청", lon: 126.9769, lat: 37.5657 }, steps: [{ streetName: "", distance: 300, description: "", linestring: "126.978,37.5665 126.9775,37.5661 126.9769,37.5657" }] },
            {
              mode: "SUBWAY",
              sectionTime: 840,
              distance: 5600,
              route: "수도권2호선",
              routeColor: "009D3E",
              type: 2,
              service: 1,
              start: { name: "시청", lon: "126.9769", lat: "37.5657" },
              end: { name: "을지로4가", lon: "126.9979", lat: "37.5666" },
              passStopList: { stationList: [{ index: 0, stationName: "시청", lon: "126.9769", lat: "37.5657" }, { index: 1, stationName: "을지로입구", lon: "126.9826", lat: "37.566" }, { index: 2, stationName: "을지로4가", lon: "126.9979", lat: "37.5666" }] },
              passShape: { linestring: "126.9769,37.5657 126.9826,37.5660 126.9979,37.5666" }
            },
            { mode: "WALK", sectionTime: 180, distance: 300, start: { name: "을지로4가", lon: 126.9979, lat: 37.5666 }, end: { name: "도착지", lon: 126.9895, lat: 37.5651 } }
          ]
        }
      ]
    }
  }
};

test("TMAP 보행자 응답: SP의 totalTime·totalDistance와 LineString 좌표를 쓴다", () => {
  const r = parseTmapPedestrian(PEDESTRIAN, A, B, SRC);
  assert.equal(r.mode, "walk");
  assert.equal(r.minutes, 852 / 60);
  assert.equal(r.meters, 1180);
  assert.equal(r.sections[0].geometryKind, "provider");
  assert.equal(r.sections[0].geometry.length, 3);
  assert.equal(r.departureTimeAware, false);
});

test("TMAP 대중교통 응답: 구간·노선색·정류장, 모양 좌표 없는 구간은 추정선으로 표시", () => {
  const r = parseTmapTransit(TRANSIT, A, B, SRC);
  assert.equal(r.mode, "transit");
  assert.equal(r.minutes, 21);
  assert.equal(r.sections.length, 3);
  const sub = r.sections[1];
  assert.equal(sub.mode, "SUBWAY");
  assert.equal(sub.routeName, "수도권2호선");
  assert.equal(sub.routeColor, "009D3E");
  assert.equal(sub.stops?.length, 3);
  assert.equal(sub.geometry.length, 3);
  assert.equal(r.sections[0].geometryKind, "provider");
  assert.equal(r.sections[2].geometryKind, "straight_estimate");
  // 문서 표의 이름(stations)으로 와도 읽는다
  const alt = structuredClone(TRANSIT) as typeof TRANSIT;
  const leg = alt.metaData.plan.itineraries[0].legs[1] as unknown as { passStopList: Record<string, unknown> };
  leg.passStopList = { stations: (leg.passStopList as { stationList: unknown }).stationList };
  assert.equal(parseTmapTransit(alt, A, B, SRC).sections[1].stops?.length, 3);
});

test("TMAP 대중교통 결과 코드: 14는 경로 없음 오류, 11(너무 가까움)은 걷는 경로로 바꾼다", async () => {
  assert.throws(() => parseTmapTransit({ result: { status: 14, message: "탐색된 결과가 없습니다." } }, A, B, SRC), (e: unknown) => e instanceof RoutingError && e.code === "no_route");
  const calls: string[] = [];
  const fake: FetchLike = async (url) => {
    calls.push(url);
    if (url.includes("/transit/routes")) return Response.json({ result: { status: 11, message: "출발지/도착지 간 거리가 가까워서 탐색된 결과 없음" } });
    return Response.json(PEDESTRIAN);
  };
  const r = await tmapProvider("test-key", fake, () => NOW).route(A, B, "transit");
  assert.equal(r.mode, "walk");
  assert.equal(r.source.origin, "tmap");
  assert.equal(r.source.fetchedAt, NOW.toISOString());
  assert.equal(calls.length, 2);
});

test("TMAP 요청 모양: 보행자는 form-urlencoded + appKey 헤더, 좌표는 X=경도 Y=위도", async () => {
  let seen: { url: string; init?: RequestInit } | undefined;
  const fake: FetchLike = async (url, init) => {
    seen = { url, init };
    return Response.json(PEDESTRIAN);
  };
  await tmapProvider("test-key", fake).route(A, B, "walk");
  assert.match(seen!.url, /\/tmap\/routes\/pedestrian\?version=1$/);
  const h = seen!.init!.headers as Record<string, string>;
  assert.equal(h.appKey, "test-key");
  assert.equal(h["Content-Type"], "application/x-www-form-urlencoded");
  const body = new URLSearchParams(String(seen!.init!.body));
  assert.equal(body.get("startX"), String(A.lng));
  assert.equal(body.get("startY"), String(A.lat));
  assert.equal(body.get("endName"), "B");
});

test("TMAP HTTP 오류·네트워크 오류는 성공처럼 꾸미지 않고 RoutingError", async () => {
  const http: FetchLike = async () => Response.json({ error: { id: "401", category: "gw", code: "INVALID_API_KEY", message: "Forbidden" } }, { status: 401 });
  await assert.rejects(tmapProvider("bad", http).route(A, B, "walk"), (e: unknown) => e instanceof RoutingError && e.code === "http");
  const down: FetchLike = async () => {
    throw new Error("offline");
  };
  await assert.rejects(tmapProvider("k", down).route(A, B, "transit"), (e: unknown) => e instanceof RoutingError && e.code === "network");
});

test("TMAP 장소 검색: noorLat/noorLon을 좌표로, 결과 출처를 tmap으로", async () => {
  const fake: FetchLike = async (url) => {
    assert.match(url, /searchKeyword=%ED%99%8D%EB%8C%80/);
    return Response.json({
      searchPoiInfo: {
        totalCount: "2",
        count: "2",
        page: "1",
        pois: {
          poi: [
            { id: "1", pkey: "1", name: "홍대입구역 2호선", noorLat: "37.55720", noorLon: "126.92450", upperAddrName: "서울", middleAddrName: "마포구", lowerAddrName: "동교동" },
            { id: "2", pkey: "2", name: "홍익대학교 서울캠퍼스", noorLat: "37.55090", noorLon: "126.92550", upperAddrName: "서울", middleAddrName: "마포구", lowerAddrName: "상수동" }
          ]
        }
      }
    });
  };
  const r = await searchPlaces("홍대", { tmapAppKey: "k", fetch: fake });
  assert.equal(r.candidates.length, 2);
  assert.equal(r.candidates[0].lat, 37.5572);
  assert.equal(r.candidates[0].source.origin, "tmap");
});

test("경유 매장으로 가는 길이 없으면 그 후보만 빼고, 기본 경로는 계산한다", async () => {
  const input = await ready(baseArgs());
  const storeIds = new Set(input.stores.map((s) => s.id));
  const picky: RouteProvider = {
    source: estimateProvider.source,
    departureTimeAware: false,
    note: estimateProvider.note,
    async route(from: DayPlace, to: DayPlace, mode: TravelMode): Promise<RouteResult> {
      if (storeIds.has(to.id) && to.id === "ds-bakery-hongdae") throw new RoutingError("no_route", "코드 14");
      return estimateProvider.route(from, to, mode);
    }
  };
  const plan = await planDay(input, picky);
  assert.equal(plan.status, "ok");
  assert.ok(!plan.chosen.some((c) => c.store.id === "ds-bakery-hongdae"));
  assert.ok(plan.rejected.some((r) => r.storeId === "ds-bakery-hongdae" && /경로를 찾지 못했습니다/.test(r.reasons[0])));
});

/* ---------- MCP 도구 + 지도 링크 ---------- */

type ToolResult = { isError?: boolean; content: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> };

async function connect(env: Record<string, unknown> = {}): Promise<Client> {
  const client = new Client({ name: "btw-day-test", version: "1.0.0" });
  const f = (url: string | URL, init?: RequestInit) => worker.fetch(new Request(url, init), env);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { fetch: f }));
  return client;
}

test("plan_day_route: 요약 + 구조화 계획 + 지도 링크, 링크로 같은 계획을 되살린다", async () => {
  const client = await connect();
  const r = (await client.callTool({ name: "plan_day_route", arguments: baseArgs() as unknown as Record<string, unknown> })) as ToolResult;
  assert.ok(!r.isError, JSON.stringify(r.content));
  const sc = r.structuredContent as { status: string; mapUrl: string; plan: { planId: string; chosen: unknown[] }; storage: string };
  assert.equal(sc.status, "ok");
  assert.equal(sc.storage, "memory");
  assert.match(r.content[0].text ?? "", /\[지도에서 보기\]\(https:\/\/btw\.test\/map\/\?plan=[A-Za-z0-9_-]{22}\)/);
  // URL에는 토큰만: 장소 이름·시각·계획 ID가 들어가지 않는다
  const u = new URL(sc.mapUrl);
  assert.deepEqual([...u.searchParams.keys()], ["plan"]);
  assert.ok(!sc.mapUrl.includes(sc.plan.planId));
  assert.ok(!/%|홍|강남|12:10/.test(sc.mapUrl));

  const token = u.searchParams.get("plan")!;
  const res = await worker.fetch(new Request(`${BASE}/api/plans/${token}`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const restored = (await res.json()) as { plan: { planId: string; chosen: unknown[] } };
  assert.equal(restored.plan.planId, sc.plan.planId);
  assert.deepEqual(restored.plan.chosen, sc.plan.chosen);
  await client.close();
});

test("지도에서 매장을 빼면 같은 링크의 계획이 다시 계산된다", async () => {
  const r = await runDayPlan(baseArgs(), { env: {}, origin: BASE, now: () => NOW });
  assert.equal(r.status, "planned");
  if (r.status !== "planned") return;
  const first = r.plan.chosen[0].store.id;
  const res = await worker.fetch(
    new Request(`${BASE}/api/plans/${r.token}/recompute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ excludeStoreIds: [first] }) })
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { plan: { chosen: { store: { id: string } }[]; excludedStoreIds: string[] }; expiresAt: string };
  assert.ok(!body.plan.chosen.some((c) => c.store.id === first));
  assert.deepEqual(body.plan.excludedStoreIds, [first]);
  assert.equal(body.expiresAt, r.expiresAt, "다시 계산해도 링크 만료 시각은 늘어나지 않는다");
  const again = (await (await worker.fetch(new Request(`${BASE}/api/plans/${r.token}`))).json()) as { plan: { excludedStoreIds: string[] } };
  assert.deepEqual(again.plan.excludedStoreIds, [first]);
  // 되돌리기
  const back = (await (
    await worker.fetch(new Request(`${BASE}/api/plans/${r.token}/recompute`, { method: "POST", body: JSON.stringify({ excludeStoreIds: [] }) }))
  ).json()) as { plan: { chosen: unknown[] } };
  assert.deepEqual(back.plan.chosen, r.plan.chosen);
});

test("틀리거나 만료된 링크는 404, 계획 ID로는 열리지 않는다", async () => {
  const r = await runDayPlan(baseArgs(), { env: {}, origin: BASE });
  if (r.status !== "planned") throw new Error("planned expected");
  assert.equal((await worker.fetch(new Request(`${BASE}/api/plans/${r.plan.planId}`))).status, 404);
  assert.equal((await worker.fetch(new Request(`${BASE}/api/plans/AAAAAAAAAAAAAAAAAAAAAA`))).status, 404);
  const later = await runDayPlan(baseArgs(), { env: {}, origin: BASE, now: () => new Date(Date.now() - 25 * 3600_000) });
  if (later.status !== "planned") throw new Error("planned expected");
  assert.equal((await worker.fetch(new Request(`${BASE}/api/plans/${later.token}`))).status, 404);
  assert.equal((await worker.fetch(new Request(`${BASE}/api/plans/${r.token}/recompute`, { method: "POST", body: "{bad" }))).status, 400);
});

test("KV 바인딩이 있으면 KV에 24시간 TTL로 저장한다", async () => {
  const puts: { key: string; ttl?: number }[] = [];
  const kv = {
    get: (k: string) => memoryKV.get(k),
    put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
      puts.push({ key: k, ttl: o?.expirationTtl });
      await memoryKV.put(k, v, o);
    }
  };
  const r = await runDayPlan(baseArgs(), { env: { PLANS: kv }, origin: BASE });
  if (r.status !== "planned") throw new Error("planned expected");
  assert.equal(r.storage, "kv");
  assert.equal(puts.length, 1);
  assert.match(puts[0].key, /^plan:[A-Za-z0-9_-]{22}$/);
  assert.equal(puts[0].ttl, 86400);
  assert.ok(!r.summary.includes("저장소(KV)가 설정되지 않아"));
});

test("routing: tmap인데 키가 없으면 정직한 도구 오류(지도 링크 없음)", async () => {
  const client = await connect();
  const r = (await client.callTool({ name: "plan_day_route", arguments: { ...baseArgs(), routing: "tmap" } as unknown as Record<string, unknown> })) as ToolResult;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text ?? "", /TMAP_APP_KEY/);
  assert.ok(!(r.content[0].text ?? "").includes("/map/"));
  await client.close();
});

test("TMAP이 실패하면 추정값으로 바꿔치기하지 않고 오류로 멈춘다", async () => {
  const down: FetchLike = async () => new Response("{\"error\":{\"message\":\"Too Many Requests\"}}", { status: 429 });
  await assert.rejects(runDayPlan(baseArgs({ routing: "auto" }), { env: { TMAP_APP_KEY: "k" }, origin: BASE, fetch: down }), (e: unknown) => e instanceof RoutingError);
});

test("plan_day_route: 모호한 장소는 오류가 아니라 질문과 후보로", async () => {
  const client = await connect();
  const r = (await client.callTool({
    name: "plan_day_route",
    arguments: { ...baseArgs(), stops: [{ place: { query: "홍대" }, arriveBy: "14:00" }] } as unknown as Record<string, unknown>
  })) as ToolResult;
  assert.ok(!r.isError);
  assert.equal(r.structuredContent?.status, "needs_input");
  assert.match(r.content[0].text ?? "", /홍대입구역/);
  await client.close();
});

test("search_places 도구: 키 없이 데모 목록에서 후보와 출처를 돌려준다", async () => {
  const client = await connect();
  const r = (await client.callTool({ name: "search_places", arguments: { query: "판교" } })) as ToolResult;
  assert.ok(!r.isError);
  const sc = r.structuredContent as { candidates: { name: string; source: { origin: string } }[] };
  assert.ok(sc.candidates.length >= 2);
  assert.ok(sc.candidates.every((c) => c.source.origin === "demo_gazetteer"));
  await client.close();
});

/* ---------- 플랫폼 안 컨테이너(src/node.ts): 지도 링크 끔 ---------- */

test("MAP_LINKS=off: 지도 링크·저장 없이 글자 노선만 준다(같은 계획 ID)", async () => {
  const before = await runDayPlan(baseArgs({ routing: "lines" }), { env: {}, origin: BASE });
  const puts: string[] = [];
  const kv = { get: (k: string) => memoryKV.get(k), put: async (k: string) => void puts.push(k) };
  const r = await runDayPlan(baseArgs({ routing: "lines" }), { env: { MAP_LINKS: "off", PLANS: kv }, origin: BASE });
  if (r.status !== "planned" || before.status !== "planned") throw new Error("planned expected");
  assert.equal(r.storage, "none");
  assert.equal(r.mapUrl, undefined);
  assert.equal(puts.length, 0);
  assert.ok(!/지도에서 보기|map\/\?plan=|저장소\(KV\)/.test(r.summary));
  assert.equal(r.plan.planId, before.plan.planId);
  assert.match(r.summary, /탈 노선:\n- .+에서 .+ → .+ 하차/);
});

test("MAP_LINKS=off: MCP 도구 결과에도 지도 링크가 없다", async () => {
  const client = await connect({ MAP_LINKS: "off" });
  const r = (await client.callTool({ name: "plan_day_route", arguments: { ...baseArgs(), routing: "lines" } as unknown as Record<string, unknown> })) as ToolResult;
  assert.ok(!r.isError, JSON.stringify(r.content));
  const sc = r.structuredContent as { storage: string; mapUrl?: string };
  assert.equal(sc.storage, "none");
  assert.equal(sc.mapUrl, undefined);
  assert.ok(!/지도에서 보기|\/map\//.test(r.content[0].text ?? ""));
  await client.close();
});
