import { test } from "node:test";
import { strict as assert } from "node:assert";
import { runPlan, type PlanInput } from "../src/engine/plan.js";
import { demoData, DEMO_SETTINGS, type Dataset } from "../src/engine/demo.js";
import { normalizeGifts, parseAmount } from "../src/engine/normalize.js";
import { settleUnusable } from "../src/engine/settle.js";
import { parseDate, splitDateTime, weekdayKo } from "../src/engine/time.js";
import { josa } from "../src/engine/text.js";

function demo(dataset: Dataset = "demo", over: Partial<PlanInput> = {}): PlanInput {
  return { ...demoData(dataset), days: 7, ...over };
}

test("데모 주간 계획: 월 도시락, 화 아메리카노, 토 케이크, 영화는 연장", async () => {
  const r = await runPlan(demo());
  assert.deepEqual(
    r.visits.map((v) => [v.weekday, v.date, v.time, v.store.id, v.giftId, v.detourMinutes]),
    [
      ["월", "2026-12-14", "08:50", "s-cvs-office", "g-dosirak", 1],
      ["화", "2026-12-15", "18:40", "s-cafe-yeoksam", "g-americano", 4],
      ["토", "2026-12-19", "15:50", "s-bakery-seongsu", "g-cake", 3]
    ]
  );
  assert.equal(r.maxDailyDetour, 4);
  assert.deepEqual(r.settlements.map((s) => [s.giftId, s.recommended]), [["g-movie", "extend"]]);
  assert.equal(r.carriedOver.length, 0);
  assert.equal(r.calendarDrafts.length, 3);
  assert.match(r.summary, /교환권 3장을 가는 길에 쓸 수 있어요\. 하루에 더 돌아가는 시간은 많아야 4분이에요\./);
  assert.match(r.planId, /^[0-9a-f]{8}$/);
});

test("같은 입력이면 세 번 모두 같은 계획 ID와 배치", async () => {
  const runs = await Promise.all([runPlan(demo()), runPlan(demo()), runPlan(demo())]);
  assert.equal(new Set(runs.map((r) => r.planId)).size, 1);
  assert.equal(new Set(runs.map((r) => JSON.stringify(r.visits))).size, 1);
});

test("입력 순서를 뒤섞어도 결과와 계획 ID가 같다", async () => {
  const d = demo();
  const a = await runPlan(d);
  const b = await runPlan({ ...d, gifts: [...d.gifts].reverse(), events: [...d.events].reverse(), stores: [...d.stores].reverse() });
  assert.equal(a.planId, b.planId);
  assert.deepEqual(a.visits, b.visits);
});

test("하루 상한을 20분으로 올려도 배치는 줄지 않고 상한을 넘지 않는다", async () => {
  const base = await runPlan(demo());
  const r = await runPlan(demo("demo", { settings: { ...DEMO_SETTINGS, dailyCapMinutes: 20 } }));
  assert.ok(r.visits.length >= base.visits.length);
  assert.ok(r.dayTotals.every((d) => d.detourMinutes <= 20));
  assert.notEqual(r.planId, base.planId);
});

test("상한을 3분으로 낮추면 아메리카노(+4분)는 빠지고 하루 3분을 넘지 않는다", async () => {
  const r = await runPlan(demo("demo", { settings: { ...DEMO_SETTINGS, dailyCapMinutes: 3 } }));
  assert.ok(r.dayTotals.every((d) => d.detourMinutes <= 3));
  assert.ok(!r.visits.some((v) => v.giftId === "g-americano"));
});

test("오늘 18:00 이후만: 퇴근길 편의점 하나, 나머지는 다음 계획으로", async () => {
  const r = await runPlan(demo("demo", { days: 1, nowTime: "18:00" }));
  assert.deepEqual(r.visits.map((v) => [v.time, v.store.id, v.via]), [["18:35", "s-cvs-office", "회사 → 집"]]);
  assert.equal(r.settlements.length, 0);
  assert.equal(r.carriedOver.length, 3);
});

test("일정이 없는 주: 집 근처 매장 안내", async () => {
  const r = await runPlan(demo("demo_no_events"));
  assert.equal(r.segmentsConsidered, 0);
  assert.deepEqual(r.nearHome.map((n) => [n.giftId, n.store.id]), [["g-dosirak", "s-cvs-home"]]);
  assert.match(r.summary, /일정이 없어/);
});

test("빈 선물함: 오류 없이 안내", async () => {
  const r = await runPlan(demo("demo_empty_giftbox"));
  assert.equal(r.visits.length, 0);
  assert.match(r.summary, /쓸 교환권이 없어요/);
});

test("같은 매장에서 쓸 교환권은 한 번 방문으로 묶는다", async () => {
  const d = demo();
  const extra = { id: "g-latte", brandName: "온더웨이 커피", productName: "카페라테", price: 5200, expiryDate: "2026.12.17" };
  const r = await runPlan({ ...d, gifts: [...d.gifts, extra] });
  const cafe = r.visits.filter((v) => v.store.id === "s-cafe-yeoksam");
  assert.equal(cafe.length, 2);
  assert.equal(cafe.filter((v) => v.bundled).length, 1);
  assert.equal(cafe.reduce((s, v) => s + v.detourMinutes, 0), 4);
  assert.equal(r.calendarDrafts.length, 3);
});

test("소진 불가: 연장 → 포인트 → 환불(5만 원 이하 90%, 초과 95%)", () => {
  const g = (id: string, amount: number, extra: object = {}) => ({ id, brand: "b", product: id, amount, expiresOn: "2026-12-20", extensionsLeft: 0, pointEligible: false, daysLeft: 6, expired: false, ...extra });
  const s = settleUnusable([
    g("ext", 10_000, { extensionsLeft: 1 }),
    g("pt", 10_000, { pointEligible: true }),
    g("r50", 50_000),
    g("r60", 60_000),
    g("old", 30_000, { extensionsLeft: 2, expired: true, daysLeft: -1 })
  ]);
  assert.deepEqual(
    s.map((x) => [x.giftId, x.recommended, x.recommendedValue]),
    [
      ["ext", "extend", 10_000],
      ["pt", "point", 10_000],
      ["r50", "refund", 45_000],
      ["r60", "refund", 57_000],
      ["old", "refund", 27_000]
    ]
  );
});

test("선물함 정리: 다양한 금액·날짜 표기", () => {
  assert.equal(parseAmount("4,700원"), 4700);
  assert.equal(parseAmount("2만 원"), 20000);
  assert.equal(parseAmount("1만5천원"), 15000);
  assert.equal(parseAmount("abc"), undefined);
  assert.equal(parseDate("2026.12.17"), "2026-12-17");
  assert.equal(parseDate("20261217"), "2026-12-17");
  assert.equal(parseDate("2026-02-30"), undefined);
  assert.deepEqual(splitDateTime("2026-12-15T19:30:00+09:00"), { date: "2026-12-15", time: "19:30" });
  const r = normalizeGifts(
    [
      { id: "a", brand: "X", product: "p", amount: 1000, expiresOn: "2026-12-13" },
      { id: "b", brandName: "X", productName: "q", price: "3천원", validUntil: "2026-12-20" },
      { id: "c", productName: "no brand", expiryDate: "2026-12-20" }
    ],
    "2026-12-14"
  );
  assert.deepEqual(r.gifts.map((g) => [g.id, g.amount, g.daysLeft]), [["b", 3000, 6]]);
  assert.deepEqual(r.expired.map((g) => g.id), ["a"]);
  assert.equal(r.warnings.length, 1);
});

test("요일과 조사", () => {
  assert.equal(weekdayKo("2026-12-14"), "월");
  assert.equal(weekdayKo("2026-12-19"), "토");
  assert.equal(josa("아메리카노", "은", "는"), "아메리카노는");
  assert.equal(josa("영화 관람권", "은", "는"), "영화 관람권은");
});
