/**
 * 하루 일정 경유 계획.
 * 1) 현재 위치 → 방문 장소들을 순서대로 잇는 원래 경로를 길찾기 어댑터로 구한다(귀가 구간 없음).
 * 2) 원래 일정부터 시간 제약을 못 지키면 그 사실을 먼저 돌려준다.
 * 3) 쿠폰 매장마다 "바로 가는 경로"와 "매장에 들렀다 가는 경로"를 같은 어댑터·같은 이동수단 규칙으로 구해 비교한다.
 * 4) 추가 이동 시간과 매장 체류 시간을 따로 세고, 둘 다 넣은 전체 일정을 다시 검증한 뒤 고른다.
 * 지도는 여기서 나온 경로(geometry 포함)를 그대로 그린다.
 */
import type {
  ChosenStop,
  Coupon,
  CouponStore,
  DayPlace,
  DayPlan,
  DayPlanInput,
  DetourOption,
  LegPlan,
  RouteResult,
  TimelineEntry
} from "./types.js";
import { chooseMode, memoProvider, RoutingError, type RouteProvider } from "./routing.js";
import { brandKey } from "../engine/normalize.js";
import { daysBetween, shortDate, toHHMM, toMinutes, weekdayKo } from "../engine/time.js";
import { canonicalJson } from "../engine/plan.js";

export const DAY_ENGINE_VERSION = "day-1.0.0";
/** 직선으로 이 거리 안에 있는 매장만 경유 후보로 길찾기를 부른다(API 호출 수 제한) */
export const CANDIDATE_RADIUS_M = 1500;

const ceil = (x: number) => Math.ceil(x - 1e-9);

type LegChoice =
  | { kind: "direct"; route: RouteResult }
  | { kind: "via"; toStore: RouteResult; fromStore: RouteResult; store: CouponStore; dwell: number };

interface SimResult {
  legs: LegPlan[];
  timeline: TimelineEntry[];
  violations: string[];
  storeTimes: Map<number, { arrive: number; leave: number }>;
  travelMinutes: number;
}

function parseHours(h: string): { open: number; close: number } | undefined {
  const m = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(h.trim());
  if (!m) return undefined;
  return { open: toMinutes(m[1]), close: toMinutes(m[2]) };
}

/** 한 가지 경로 선택으로 하루 전체를 시간순으로 따라가며 제약을 검사한다. */
function simulate(input: DayPlanInput, points: DayPlace[], choices: LegChoice[]): SimResult {
  const legs: LegPlan[] = [];
  const timeline: TimelineEntry[] = [];
  const violations: string[] = [];
  const storeTimes = new Map<number, { arrive: number; leave: number }>();
  let t = toMinutes(input.departAt);
  let travel = 0;
  timeline.push({ kind: "origin", placeId: input.origin.id, name: input.origin.name, depart: toHHMM(t) });

  choices.forEach((c, i) => {
    const from = points[i];
    const to = points[i + 1];
    const stop = input.stops[i];
    let arrive: number;
    if (c.kind === "direct") {
      const m = ceil(c.route.minutes);
      arrive = t + m;
      travel += m;
      legs.push({ index: i, part: "direct", fromId: from.id, toId: to.id, fromName: from.name, toName: to.name, depart: toHHMM(t), arrive: toHHMM(arrive), route: c.route });
    } else {
      const m1 = ceil(c.toStore.minutes);
      const m2 = ceil(c.fromStore.minutes);
      const aStore = t + m1;
      const lStore = aStore + c.dwell;
      arrive = lStore + m2;
      travel += m1 + m2;
      storeTimes.set(i, { arrive: aStore, leave: lStore });
      legs.push({ index: i, part: "to_store", fromId: from.id, toId: c.store.id, fromName: from.name, toName: c.store.name, depart: toHHMM(t), arrive: toHHMM(aStore), route: c.toStore });
      legs.push({ index: i, part: "from_store", fromId: c.store.id, toId: to.id, fromName: c.store.name, toName: to.name, depart: toHHMM(lStore), arrive: toHHMM(arrive), route: c.fromStore });
      timeline.push({ kind: "coupon_store", placeId: c.store.id, name: c.store.name, arrive: toHHMM(aStore), depart: toHHMM(lStore) });
      if (c.store.openHoursStatus === "confirmed" && c.store.openHours) {
        const h = parseHours(c.store.openHours);
        if (h && (aStore < h.open || lStore > h.close)) violations.push(`${c.store.name} 영업시간(${c.store.openHours}) 밖에 도착합니다.`);
      }
    }
    const entry: TimelineEntry = { kind: "stop", placeId: to.id, name: stop.label ?? to.name, arrive: toHHMM(arrive) };
    if (stop.arriveBy) {
      const by = toMinutes(stop.arriveBy);
      entry.arriveBy = stop.arriveBy;
      entry.onTime = arrive <= by;
      if (arrive > by) {
        entry.lateMinutes = arrive - by;
        violations.push(`${entry.name}에 ${stop.arriveBy}까지 가야 하는데 ${toHHMM(arrive)}에 도착합니다(${arrive - by}분 늦음).`);
      }
    }
    const last = i === choices.length - 1;
    if (!last) {
      let depart: number;
      if (stop.leaveAt) {
        depart = toMinutes(stop.leaveAt);
        if (arrive > depart) violations.push(`${entry.name}의 끝나는 시각(${stop.leaveAt})보다 늦게 도착합니다.`);
        depart = Math.max(depart, arrive);
      } else {
        const start = Math.max(arrive, stop.arriveBy ? toMinutes(stop.arriveBy) : arrive);
        depart = start + (stop.stayMinutes ?? 0);
      }
      entry.depart = toHHMM(depart);
      t = depart;
    }
    if (arrive >= 24 * 60) violations.push(`${entry.name} 도착이 자정을 넘어갑니다.`);
    timeline.push(entry);
  });
  return { legs, timeline, violations, storeTimes, travelMinutes: travel };
}

/** 점 p에서 선분 ab까지의 대략 거리(m). 짧은 거리라 평면 근사로 충분하다. */
function distToSegmentM(p: { lat: number; lng: number }, a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const kx = 111_320 * Math.cos((a.lat * Math.PI) / 180);
  const ky = 111_320;
  const ax = 0, ay = 0;
  const bx = (b.lng - a.lng) * kx, by = (b.lat - a.lat) * ky;
  const px = (p.lng - a.lng) * kx, py = (p.lat - a.lat) * ky;
  const l2 = bx * bx + by * by;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * bx + (py - ay) * by) / l2));
  return Math.hypot(px - bx * t, py - by * t);
}

async function planIdOf(input: DayPlanInput): Promise<string> {
  const parts = {
    engine: DAY_ENGINE_VERSION,
    date: input.date,
    departAt: input.departAt,
    origin: [input.origin.lat, input.origin.lng],
    stops: input.stops.map((s) => [s.place.lat, s.place.lng, s.arriveBy, s.leaveAt, s.stayMinutes]),
    mode: input.mode,
    coupons: [...input.coupons].sort((a, b) => a.id.localeCompare(b.id)).map((c) => [c.id, c.brand, c.amount, c.expiresOn]),
    stores: [...input.stores].sort((a, b) => a.id.localeCompare(b.id)).map((s) => [s.id, s.brand, s.lat, s.lng, s.openHours]),
    settings: input.settings,
    exclude: [...input.excludeStoreIds].sort()
  };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(parts)));
  return [...new Uint8Array(digest)]
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function unverifiedOf(store: CouponStore, coupon: Coupon): string[] {
  const out: string[] = [];
  if (store.couponAccepted !== "confirmed") out.push(`${store.name}에서 ${coupon.product} 사용 가능 여부 확인 안 됨(같은 브랜드라도 지점마다 다를 수 있음)`);
  if (store.openHoursStatus !== "confirmed") out.push(`${store.name} 영업시간 확인 안 됨`);
  if (coupon.conditions) out.push(`${coupon.product} 사용 조건 "${coupon.conditions}": 엔진이 판단하지 않음`);
  return out;
}

export async function planDay(input: DayPlanInput, rawProvider: RouteProvider): Promise<DayPlan> {
  const provider = memoProvider(rawProvider);
  const points: DayPlace[] = [input.origin, ...input.stops.map((s) => s.place)];
  const modeFor = (a: DayPlace, b: DayPlace) => chooseMode(a, b, input.mode);
  const excluded = new Set(input.excludeStoreIds);

  const coupons = input.coupons.map((c) => {
    const daysLeft = daysBetween(input.date, c.expiresOn);
    return { ...c, daysLeft, usableOnDate: daysLeft >= 0 };
  });

  const directRoutes: RouteResult[] = [];
  for (let i = 0; i + 1 < points.length; i++) directRoutes.push(await provider.route(points[i], points[i + 1], modeFor(points[i], points[i + 1])));
  const base = simulate(input, points, directRoutes.map((route) => ({ kind: "direct", route })));

  const needsConfirmation: string[] = [];
  for (const c of coupons) if (!c.usableOnDate) needsConfirmation.push(`${c.product}(${c.brand}): ${shortDate(c.expiresOn)} 만료라 이번 계획에서 뺐습니다.`);
  if (!provider.departureTimeAware) needsConfirmation.push(provider.note);
  if (provider.source.origin === "estimate") needsConfirmation.push("경로 시간은 추정값입니다. 실제 이동 시간은 다를 수 있습니다.");

  const common = {
    planId: await planIdOf(input),
    engineVersion: DAY_ENGINE_VERSION,
    date: input.date,
    origin: input.origin,
    stops: input.stops.map((s, i) => ({ ...s, order: i + 1 })),
    modePreference: input.mode,
    settings: input.settings,
    baseLegs: base.legs,
    baseTimeline: base.timeline,
    coupons,
    stores: input.stores,
    excludedStoreIds: [...excluded],
    assumptions: input.assumptions,
    sources: { departAt: input.departAtSource, routing: provider.source, routingNote: provider.note }
  };

  if (base.violations.length > 0) {
    const plan: Omit<DayPlan, "summary"> = {
      ...common,
      status: "base_infeasible",
      plannedLegs: base.legs,
      plannedTimeline: base.timeline,
      chosen: [],
      rejected: [],
      totals: { baseTravelMinutes: base.travelMinutes, plannedTravelMinutes: base.travelMinutes, extraTravelMinutes: 0, dwellMinutes: 0 },
      conflicts: base.violations,
      needsConfirmation
    };
    return { ...plan, summary: summarizeDay(plan) };
  }

  // 후보 평가: 바로 가는 경로 vs 매장에 들렀다 가는 경로(같은 어댑터, 같은 이동수단 규칙)
  const options: (DetourOption & { coupon: (typeof coupons)[number]; store: CouponStore })[] = [];
  const rejected: DayPlan["rejected"] = [];
  const storesByBrand = new Map<string, CouponStore[]>();
  for (const s of input.stores) {
    if (excluded.has(s.id)) continue;
    storesByBrand.set(brandKey(s.brand), [...(storesByBrand.get(brandKey(s.brand)) ?? []), s]);
  }
  for (const coupon of coupons) {
    if (!coupon.usableOnDate) continue;
    for (const store of storesByBrand.get(brandKey(coupon.brand)) ?? []) {
      for (let i = 0; i + 1 < points.length; i++) {
        const from = points[i];
        const to = points[i + 1];
        if (distToSegmentM(store, from, to) > CANDIDATE_RADIUS_M) continue;
        let toStore: RouteResult;
        let fromStore: RouteResult;
        try {
          toStore = await provider.route(from, store, modeFor(from, store));
          fromStore = await provider.route(store, to, modeFor(store, to));
        } catch (e) {
          // 이 매장으로 가는 길이 없다는 답이면 이 후보만 뺀다. 네트워크·키 오류는 계획 전체를 멈춘다(가짜 성공 금지).
          if (e instanceof RoutingError && e.code === "no_route") {
            rejected.push({ couponId: coupon.id, storeId: store.id, legIndex: i, reasons: [`경유 경로를 찾지 못했습니다: ${e.message}`] });
            continue;
          }
          throw e;
        }
        const extra = Math.max(0, ceil(toStore.minutes) + ceil(fromStore.minutes) - ceil(directRoutes[i].minutes));
        const choices: LegChoice[] = directRoutes.map((route, k) =>
          k === i ? { kind: "via", toStore, fromStore, store, dwell: input.settings.dwellMinutes } : { kind: "direct", route }
        );
        const sim = simulate(input, points, choices);
        const reasons = [...sim.violations];
        if (extra > input.settings.maxExtraMinutes) reasons.push(`추가 이동 ${extra}분이 허용치 ${input.settings.maxExtraMinutes}분을 넘습니다.`);
        const st = sim.storeTimes.get(i)!;
        const urgency = 1 / (coupon.daysLeft + 1);
        const opt = {
          couponId: coupon.id,
          storeId: store.id,
          legIndex: i,
          direct: directRoutes[i],
          toStore,
          fromStore,
          extraTravelMinutes: extra,
          dwellMinutes: input.settings.dwellMinutes,
          arriveStore: toHHMM(st.arrive),
          leaveStore: toHHMM(st.leave),
          arriveNext: sim.timeline.find((e) => e.kind === "stop" && e.placeId === to.id)?.arrive ?? "",
          feasible: reasons.length === 0,
          reasons,
          score: (urgency * coupon.amount) / Math.max(extra, 1),
          coupon,
          store
        };
        if (opt.feasible) options.push(opt);
        else rejected.push({ couponId: coupon.id, storeId: store.id, legIndex: i, reasons });
      }
    }
  }

  options.sort(
    (a, b) =>
      b.score - a.score ||
      a.coupon.expiresOn.localeCompare(b.coupon.expiresOn) ||
      a.storeId.localeCompare(b.storeId) ||
      a.legIndex - b.legIndex ||
      a.couponId.localeCompare(b.couponId)
  );

  // 고르기: 이동 한 번에 매장 하나, 같은 매장이면 쿠폰을 묶는다. 고를 때마다 전체 일정을 다시 검증한다.
  const legVia = new Map<number, (typeof options)[number]>();
  const usedCoupons = new Map<string, number>();
  let extraUsed = 0;
  const currentChoices = (): LegChoice[] =>
    directRoutes.map((route, k) => {
      const v = legVia.get(k);
      return v ? { kind: "via", toStore: v.toStore, fromStore: v.fromStore, store: v.store, dwell: input.settings.dwellMinutes } : { kind: "direct", route };
    });
  const bundled: (typeof options)[number][] = [];
  for (const o of options) {
    if (usedCoupons.has(o.couponId)) continue;
    const existing = legVia.get(o.legIndex);
    if (existing) {
      if (existing.storeId === o.storeId) {
        usedCoupons.set(o.couponId, o.legIndex);
        bundled.push(o);
      } else {
        rejected.push({ couponId: o.couponId, storeId: o.storeId, legIndex: o.legIndex, reasons: ["같은 이동에 이미 다른 매장을 넣었습니다."] });
      }
      continue;
    }
    if (extraUsed + o.extraTravelMinutes > input.settings.maxExtraMinutes) {
      rejected.push({ couponId: o.couponId, storeId: o.storeId, legIndex: o.legIndex, reasons: [`다른 경유와 합치면 추가 이동이 허용치 ${input.settings.maxExtraMinutes}분을 넘습니다.`] });
      continue;
    }
    legVia.set(o.legIndex, o);
    const sim = simulate(input, points, currentChoices());
    if (sim.violations.length > 0) {
      legVia.delete(o.legIndex);
      rejected.push({ couponId: o.couponId, storeId: o.storeId, legIndex: o.legIndex, reasons: ["다른 경유와 합치면 일정 시간 제약을 넘습니다.", ...sim.violations] });
      continue;
    }
    extraUsed += o.extraTravelMinutes;
    usedCoupons.set(o.couponId, o.legIndex);
  }

  const final = simulate(input, points, currentChoices());
  const chosenOpts = [...legVia.values(), ...bundled].sort((a, b) => a.legIndex - b.legIndex || a.couponId.localeCompare(b.couponId));
  const chosen: ChosenStop[] = chosenOpts.map((o) => {
    const st = final.storeTimes.get(o.legIndex)!;
    const isBundle = bundled.includes(o);
    return {
      couponId: o.couponId,
      product: o.coupon.product,
      brand: o.coupon.brand,
      amount: o.coupon.amount,
      expiresOn: o.coupon.expiresOn,
      daysLeft: o.coupon.daysLeft,
      ...(o.coupon.conditions ? { conditions: o.coupon.conditions } : {}),
      store: o.store,
      legIndex: o.legIndex,
      arriveStore: toHHMM(st.arrive),
      leaveStore: toHHMM(st.leave),
      extraTravelMinutes: isBundle ? 0 : o.extraTravelMinutes,
      dwellMinutes: isBundle ? 0 : input.settings.dwellMinutes,
      unverified: unverifiedOf(o.store, o.coupon)
    };
  });
  for (const c of chosen) needsConfirmation.push(...c.unverified);
  // 고른 쿠폰은 rejected에서 뺀다(다른 매장·구간 후보로 실패한 기록만 남긴다)
  const chosenKeys = new Set(chosen.map((c) => c.couponId));
  const rejectedFinal = rejected.filter((r) => !chosenKeys.has(r.couponId));

  const plan: Omit<DayPlan, "summary"> = {
    ...common,
    status: "ok",
    plannedLegs: final.legs,
    plannedTimeline: final.timeline,
    chosen,
    rejected: rejectedFinal,
    totals: {
      baseTravelMinutes: base.travelMinutes,
      plannedTravelMinutes: final.travelMinutes,
      extraTravelMinutes: Math.max(0, final.travelMinutes - base.travelMinutes),
      dwellMinutes: chosen.reduce((s, c) => s + c.dwellMinutes, 0)
    },
    conflicts: final.violations,
    needsConfirmation: [...new Set(needsConfirmation)]
  };
  return { ...plan, summary: summarizeDay(plan) };
}

const modeWord = (r: RouteResult) => {
  if (r.mode === "walk") return "도보";
  const kinds = new Set(r.sections.map((s) => s.mode));
  if (kinds.has("TRANSIT_ESTIMATE")) return "대중교통(추정)";
  const parts = [];
  if (kinds.has("SUBWAY")) parts.push("지하철");
  if (kinds.has("BUS")) parts.push("버스");
  return parts.length ? parts.join("+") : "대중교통";
};

/** 한 이동에서 탈 노선을 글로: "판교에서 신분당선 → 강남에서 2호선 환승 → 홍대입구 하차". 노선 이름이 없는 구간(도보·추정)은 빼고, 탈 것이 없으면 undefined */
function rideText(l: LegPlan): string | undefined {
  const rides = l.route.sections.filter((s) => s.mode !== "WALK" && s.mode !== "TRANSIT_ESTIMATE" && s.routeName);
  if (!rides.length) return undefined;
  const parts = rides.map((s, i) => (i === 0 ? `${s.from.name}에서 ${s.routeName}` : `${s.from.name}에서 ${s.routeName} 환승`));
  parts.push(`${rides[rides.length - 1].to.name} 하차`);
  return `- ${l.fromName}→${l.toName}: ${parts.join(" → ")}`;
}

export function summarizeDay(p: Omit<DayPlan, "summary">): string {
  const lines: string[] = [];
  const day = `${shortDate(p.date)}(${weekdayKo(p.date)})`;
  const route = [p.origin.name, ...p.stops.map((s) => s.label ?? s.place.name)].join(" → ");
  if (p.status === "base_infeasible") {
    lines.push(`원래 일정부터 시간 안에 이동하기 어려워요. 쿠폰 경유는 넣지 않았어요.`, "");
    for (const c of p.conflicts) lines.push(`- ${c}`);
    lines.push("", `동선: ${route} (${day} ${p.baseTimeline[0]?.depart} 출발)`);
  } else if (p.chosen.length === 0) {
    lines.push(`${day} ${route} 길에 시간 안에 쓸 수 있는 쿠폰이 없어요.`);
  } else {
    lines.push(
      `${day} ${route} 길에 쿠폰 ${p.chosen.length}장을 쓸 수 있어요. 이동은 ${p.totals.extraTravelMinutes}분, 매장 체류는 ${p.totals.dwellMinutes}분 늘어나요.`,
      "",
      "| 언제 | 어디서 | 쿠폰 | 추가 이동 | 체류 |",
      "|---|---|---|---|---|"
    );
    for (const c of p.chosen) {
      const left = c.daysLeft === 0 ? "오늘 만료" : `만료 ${c.daysLeft}일 전`;
      lines.push(`| ${c.arriveStore} | ${c.store.name} | ${c.product} (${left}) | ${c.extraTravelMinutes ? `+${c.extraTravelMinutes}분` : "같이 사용"} | ${c.dwellMinutes}분 |`);
    }
  }
  if (p.status === "ok") {
    lines.push("", "| 장소 | 원래 도착 | 경유 후 도착 | 제한 |", "|---|---|---|---|");
    const baseStops = p.baseTimeline.filter((e) => e.kind === "stop");
    const planStops = p.plannedTimeline.filter((e) => e.kind === "stop");
    baseStops.forEach((b, i) => lines.push(`| ${b.name} | ${b.arrive} | ${planStops[i]?.arrive ?? "-"} | ${b.arriveBy ? `${b.arriveBy}까지` : "-"} |`));
    const legs = p.plannedLegs.map((l) => `${l.fromName}→${l.toName} ${modeWord(l.route)} ${ceil(l.route.minutes)}분`);
    lines.push("", `이동: ${legs.join(", ")}`);
    const rides = p.plannedLegs.map(rideText).filter((x): x is string => Boolean(x));
    if (rides.length) lines.push("", "탈 노선:", ...rides);
  }
  const cautions = p.needsConfirmation.filter((x) => !x.startsWith("경로 시간은 추정값"));
  if (cautions.length) {
    lines.push("", "확인이 필요한 것:");
    for (const c of cautions) lines.push(`- ${c}`);
  }
  if (p.assumptions.length) {
    lines.push("", "가정:");
    for (const a of p.assumptions) lines.push(`- ${a}`);
  }
  lines.push("", `경로 출처: ${p.sources.routing.label}`, `계획 ID ${p.planId}`);
  return lines.join("\n");
}

