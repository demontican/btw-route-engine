/**
 * plan_day_route·search_places 입력 스키마와, 입력을 planDay가 쓰는 모양으로 바꾸는 함수.
 * 자연어 이해는 에이전트가 하고, 여기서는 구조화된 값만 검증한다.
 * 빠진 시각·위치는 만들어 넣지 않고 needs_input으로 돌려준다.
 */
import * as z from "zod/v4";
import type { Coupon, CouponStore, DayPlace, DayPlanInput, Source, StopInput } from "./types.js";
import { resolvePlace, type PlaceCandidate, type PlaceSearchOptions } from "./places.js";
import { demoDayCoupons, demoDayStores, DEMO_DAY_SOURCE } from "./demo.js";
import { toGift } from "../engine/normalize.js";
import { addDays, parseDate, splitDateTime, toMinutes } from "../engine/time.js";

const TimeStr = z.string().regex(/^\d{1,2}:\d{2}$/, "HH:MM 형식이어야 합니다 (예: 13:00)");
const DateStr = z.string().regex(/^(\d{4}-\d{2}-\d{2}|today|tomorrow)$/, "YYYY-MM-DD, today, tomorrow 중 하나여야 합니다");

export const PlaceRefSchema = z
  .object({
    query: z.string().min(1).optional().describe("장소 이름. 예: '홍익대학교', '강남역'. 좌표를 모를 때 쓴다"),
    id: z.string().optional(),
    name: z.string().optional().describe("좌표를 줄 때 장소 이름"),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional()
  })
  .describe("장소: {query} 또는 {name, lat, lng}. search_places 후보의 id·name·lat·lng를 그대로 넣어도 된다");

export const DayStopSchema = z.object({
  place: PlaceRefSchema,
  label: z.string().optional().describe("사용자가 부른 이름. 예: '수업', '친구 약속'"),
  arriveBy: TimeStr.optional().describe("이 시각까지 도착해야 함(수업 시작, 약속 시각)"),
  leaveAt: TimeStr.optional().describe("이 시각에 떠남(수업 종료). 마지막 장소에는 필요 없음"),
  stayMinutes: z.number().int().min(0).max(720).optional().describe("leaveAt을 모를 때 머무는 시간(분)")
});

export const DayStoreSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  brand: z.string().min(1),
  lat: z.number(),
  lng: z.number(),
  category: z.string().default("매장"),
  address: z.string().optional(),
  openHours: z.string().regex(/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/).optional().describe("영업시간 'HH:MM-HH:MM'. 모르면 비운다"),
  couponAccepted: z.enum(["confirmed", "unverified"]).default("unverified").describe("이 지점에서 쿠폰 사용이 확인됐는지")
});

export const PlanDayArgs = {
  dataset: z.enum(["demo_day"]).optional().describe("'demo_day'면 쿠폰·매장을 데모 값(가상 브랜드)으로 채운다. 장소와 시각은 사용자가 말한 값을 쓴다"),
  date: DateStr.optional().describe("날짜 'YYYY-MM-DD', 또는 'today'·'tomorrow'(서버 한국 날짜 기준). 없으면 오늘(가정으로 표시)"),
  departAt: z.string().describe("출발 시각 'HH:MM', ISO 시각, 또는 'now'(서버 시각)"),
  origin: PlaceRefSchema.describe("현재 위치(출발지). 집이 아니다"),
  stops: z.array(DayStopSchema).min(1).max(6).describe("방문 순서대로. 마지막 장소에서 끝나고 귀가 구간은 붙이지 않는다"),
  mode: z.enum(["walk", "transit", "auto"]).default("auto").describe("이동수단. auto는 1.2km 이하는 걷고 그 이상은 대중교통"),
  coupons: z.array(z.record(z.string(), z.unknown())).optional().describe("쿠폰 목록(brand, product, amount, expiresOn, conditions). 바코드는 넣지 않는다"),
  stores: z.array(DayStoreSchema).optional().describe("쿠폰 브랜드 매장 후보"),
  settings: z
    .object({
      maxExtraMinutes: z.number().int().min(0).max(120).optional().describe("쿠폰 때문에 늘어나도 되는 이동 시간 합계(분). 기본 15"),
      dwellMinutes: z.number().int().min(0).max(60).optional().describe("매장 체류(분). 기본 5")
    })
    .optional(),
  excludeStoreIds: z.array(z.string()).optional().describe("빼고 계산할 매장 ID"),
  routing: z
    .enum(["auto", "lines", "estimate", "tmap"])
    .default("auto")
    .describe("auto: TMAP 키가 있으면 TMAP 실제 경로, 없으면 lines. lines: 공개 노선 데이터 근사 경로(역 순서·환승은 데이터, 운행 시간은 가정치). estimate: 직선거리 추정. tmap: TMAP만(키 없으면 오류)")
};
const PlanDayObject = z.object(PlanDayArgs);
export type PlanDayArgsT = z.infer<typeof PlanDayObject>;

export type NeedsInput = {
  status: "needs_input";
  questions: string[];
  placeCandidates: { field: string; query: string; candidates: PlaceCandidate[] }[];
};

/** 서버 시각을 한국 시간으로 */
export function kstNow(now: Date): { date: string; time: string } {
  const k = new Date(now.getTime() + 9 * 3600_000).toISOString();
  return { date: k.slice(0, 10), time: k.slice(11, 16) };
}

const userSource: Source = { origin: "user", label: "사용자 입력" };

async function resolveRef(field: string, ref: z.infer<typeof PlaceRefSchema>, opts: PlaceSearchOptions, need: NeedsInput): Promise<DayPlace | undefined> {
  if (ref.lat !== undefined && ref.lng !== undefined) {
    const name = ref.name ?? ref.query ?? `${ref.lat.toFixed(4)}, ${ref.lng.toFixed(4)}`;
    const fromCandidate = ref.id?.startsWith("gz-") || ref.id?.startsWith("tmap-");
    return {
      id: ref.id ?? `u-${ref.lat.toFixed(5)},${ref.lng.toFixed(5)}`,
      name,
      lat: ref.lat,
      lng: ref.lng,
      source: fromCandidate ? { origin: ref.id!.startsWith("gz-") ? "demo_gazetteer" : "tmap", label: "search_places 후보" } : userSource
    };
  }
  const q = ref.query ?? ref.name;
  if (!q) {
    need.questions.push(`${field}: 장소 이름이나 좌표가 필요합니다.`);
    return undefined;
  }
  const r = await resolvePlace(q, opts);
  if (r.status === "resolved") return r.place;
  if (r.status === "ambiguous") {
    need.questions.push(`${field}: '${q}'이(가) 여러 곳을 가리킵니다. ${r.candidates.map((c) => c.name).join(", ")} 중 어디인가요?`);
    need.placeCandidates.push({ field, query: q, candidates: r.candidates });
  } else {
    need.questions.push(`${field}: '${q}'을(를) 찾지 못했습니다. 더 정확한 이름이나 좌표를 알려 주세요.`);
    need.placeCandidates.push({ field, query: q, candidates: [] });
  }
  return undefined;
}

function toCoupon(raw: Record<string, unknown>, i: number, warnings: string[]): Coupon | undefined {
  const g = toGift(raw, i, warnings);
  if (!g) return undefined;
  const cond = raw.conditions ?? raw.condition ?? raw.usageConditions;
  return {
    id: g.id,
    brand: g.brand,
    product: g.product,
    amount: g.amount,
    expiresOn: g.expiresOn,
    ...(typeof cond === "string" && cond ? { conditions: cond } : {}),
    source: userSource
  };
}

export async function resolveDayInput(
  args: PlanDayArgsT,
  opts: PlaceSearchOptions & { now: Date }
): Promise<{ status: "ready"; input: DayPlanInput; warnings: string[] } | NeedsInput> {
  const need: NeedsInput = { status: "needs_input", questions: [], placeCandidates: [] };
  const assumptions: string[] = [];
  const warnings: string[] = [];
  const clock = kstNow(opts.now);

  let date = args.date;
  if (date === "today" || date === "tomorrow") {
    const d = date === "today" ? clock.date : addDays(clock.date, 1);
    assumptions.push(`'${date === "today" ? "오늘" : "내일"}'을 서버 한국 날짜 기준 ${d}로 계산했습니다.`);
    date = d;
  }
  let departAt: string | undefined;
  let departAtSource: Source = userSource;
  if (args.departAt.trim().toLowerCase() === "now") {
    departAt = clock.time;
    departAtSource = { origin: "server_clock", label: "요청을 받은 서버 시각(한국 시간)", fetchedAt: opts.now.toISOString() };
    if (!date) date = clock.date;
  } else {
    const p = splitDateTime(args.departAt);
    if (!p.time) need.questions.push(`출발 시각 '${args.departAt}'을 읽지 못했습니다. 'HH:MM'으로 알려 주세요.`);
    departAt = p.time;
    if (p.date) date = date ?? p.date;
  }
  if (!date) {
    date = clock.date;
    assumptions.push(`날짜를 받지 않아 서버 기준 오늘(${date})로 계산했습니다.`);
  }
  if (!parseDate(date)) need.questions.push(`날짜 '${date}'를 읽지 못했습니다.`);

  const near = opts.near;
  const origin = await resolveRef("출발지(현재 위치)", args.origin, opts, need);
  const stops: StopInput[] = [];
  for (let i = 0; i < args.stops.length; i++) {
    const s = args.stops[i];
    const label = s.label ?? s.place.query ?? s.place.name ?? `${i + 1}번째 장소`;
    const place = await resolveRef(`${i + 1}번째 장소(${label})`, s.place, { ...opts, near: origin ?? near }, need);
    const last = i === args.stops.length - 1;
    if (!last && !s.leaveAt && s.stayMinutes === undefined) {
      need.questions.push(`${label}: 언제 끝나는지(leaveAt) 또는 몇 분 머무는지(stayMinutes)가 필요합니다. 다음 이동 시각을 정할 수 없습니다.`);
    }
    if (s.arriveBy && s.leaveAt && toMinutes(s.leaveAt) <= toMinutes(s.arriveBy)) need.questions.push(`${label}: 끝나는 시각이 시작 시각보다 늦어야 합니다.`);
    if (place) stops.push({ place, ...(s.label ? { label: s.label } : {}), ...(s.arriveBy ? { arriveBy: s.arriveBy } : {}), ...(s.leaveAt ? { leaveAt: s.leaveAt } : {}), ...(s.stayMinutes !== undefined ? { stayMinutes: s.stayMinutes } : {}) });
  }
  for (const s of args.stops) {
    if (!s.arriveBy) {
      const label = s.label ?? s.place.query ?? s.place.name ?? "장소";
      assumptions.push(`${label}: 도착 제한 시각이 없어 늦는지는 검사하지 않았습니다.`);
    }
  }

  let coupons: Coupon[] = [];
  if (args.coupons) {
    args.coupons.forEach((raw, i) => {
      const c = toCoupon(raw, i, warnings);
      if (c) coupons.push(c);
    });
  } else if (args.dataset === "demo_day") {
    coupons = demoDayCoupons(date);
    assumptions.push("쿠폰과 매장은 데모 데이터입니다(가상 브랜드). 장소와 시각은 입력한 값입니다.");
  } else {
    need.questions.push('쿠폰 목록(coupons)이 필요합니다. 데모로 보려면 dataset: "demo_day"를 넣으세요.');
  }
  let stores: CouponStore[] = [];
  if (args.stores) {
    stores = args.stores.map((s) => ({
      id: s.id,
      name: s.name,
      brand: s.brand,
      category: s.category,
      lat: s.lat,
      lng: s.lng,
      ...(s.address ? { address: s.address } : {}),
      source: userSource,
      ...(s.openHours ? { openHours: s.openHours } : {}),
      openHoursStatus: s.openHours ? "confirmed" : "unverified",
      couponAccepted: s.couponAccepted
    }));
  } else if (args.dataset === "demo_day") {
    stores = demoDayStores();
  } else if (args.coupons) {
    need.questions.push("쿠폰을 쓸 매장 후보(stores: 이름·브랜드·좌표)가 필요합니다.");
  }
  if (args.dataset === "demo_day" && args.coupons && !args.stores) {
    warnings.push("사용자 쿠폰과 데모 매장을 함께 씁니다. 브랜드 이름이 같은 데모 매장만 후보가 됩니다.");
  }

  if (need.questions.length > 0 || !origin || !departAt || stops.length !== args.stops.length) return need;
  return {
    status: "ready",
    warnings,
    input: {
      date,
      departAt,
      departAtSource,
      origin,
      stops,
      mode: args.mode,
      coupons,
      stores,
      settings: { maxExtraMinutes: args.settings?.maxExtraMinutes ?? 15, dwellMinutes: args.settings?.dwellMinutes ?? 5 },
      excludeStoreIds: args.excludeStoreIds ?? [],
      assumptions
    }
  };
}

export { DEMO_DAY_SOURCE };
