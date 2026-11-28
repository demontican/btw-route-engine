/** 전체 흐름(F1 → F2 → F4 → F6)을 한 번에 돌리고 계획 ID와 사용자에게 보여 줄 문장을 만든다. */
import type { CalendarEvent, NormalizedGift, Office, Place, Segment, Settings, Settlement, Store, Visit } from "./types.js";
import { normalizeGifts } from "./normalize.js";
import { buildDayRoutes } from "./route.js";
import { optimizeDetours } from "./optimize.js";
import { settleUnusable } from "./settle.js";
import { ceilMin, kakaoMapLink, walkMinutes } from "./geo.js";
import { brandKey } from "./normalize.js";
import { addDays, shortDate, toHHMM, toMinutes } from "./time.js";

export const ENGINE_VERSION = "1.0.0";

export interface PlanInput {
  today: string;
  nowTime?: string;
  days: number;
  home: Place;
  office?: Office;
  settings: Settings;
  gifts: Record<string, unknown>[];
  events: CalendarEvent[];
  stores: Store[];
}

/** 키를 정렬한 JSON. 같은 값이면 언제나 같은 문자열이 된다. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** 입력(선물함·일정·매장·설정)의 SHA-256 앞 8자리. 입력이 같으면 ID도 같다. */
export async function planIdOf(parts: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson({ engine: ENGINE_VERSION, ...(parts as object) }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface CalendarDraft {
  title: string;
  date: string;
  start: string;
  end: string;
  location: string;
  description: string;
}

export interface NearHome {
  giftId: string;
  product: string;
  store: Store;
  label: string;
  roundTripMinutes: number;
  mapLink: string;
}

export interface PlanResult {
  planId: string;
  engineVersion: string;
  today: string;
  period: { from: string; days: number };
  settings: Settings;
  visits: Visit[];
  dayTotals: { date: string; weekday: string; detourMinutes: number }[];
  maxDailyDetour: number;
  settlements: Settlement[];
  /** 계획 기간 뒤에 만료되어 다음 계획으로 넘기는 교환권 */
  carriedOver: { giftId: string; product: string; expiresOn: string }[];
  nearHome: NearHome[];
  calendarDrafts: CalendarDraft[];
  segmentsConsidered: number;
  warnings: string[];
  summary: string;
}

function periodWord(days: number): string {
  if (days === 1) return "오늘은";
  if (days === 7) return "이번 주에는";
  return `${days}일 동안`;
}

export function calendarDrafts(visits: Visit[], planId: string, dwell: number): CalendarDraft[] {
  const bySeg = new Map<string, Visit[]>();
  for (const v of visits) bySeg.set(v.segmentId, [...(bySeg.get(v.segmentId) ?? []), v]);
  return [...bySeg.values()].map((vs) => {
    const v = vs[0];
    const products = vs.map((x) => x.product).join(", ");
    const detourTotal = vs.reduce((s, x) => s + x.detourMinutes, 0);
    return {
      title: `BTW · ${products} 쓰기`,
      date: v.date,
      start: v.time,
      end: toHHMM(toMinutes(v.time) + dwell),
      location: v.store.name,
      description: `${v.label} · ${v.via} 길에 우회 +${detourTotal}분 · 길찾기 ${v.mapLink} · 계획 ID ${planId}`
    };
  });
}

function nearHomeSuggestions(gifts: NormalizedGift[], stores: Store[], home: Place): NearHome[] {
  const out: NearHome[] = [];
  for (const g of gifts) {
    const best = stores
      .filter((s) => brandKey(s.brand) === brandKey(g.brand))
      .map((s) => ({ s, m: Math.max(1, ceilMin(2 * walkMinutes(home, s))) }))
      .sort((a, b) => a.m - b.m || a.s.id.localeCompare(b.s.id))[0];
    if (best && best.m <= 30) {
      out.push({ giftId: g.id, product: g.product, store: best.s, label: `${best.s.category} · ${best.s.area}`, roundTripMinutes: best.m, mapLink: kakaoMapLink(best.s) });
    }
  }
  return out;
}

function summarize(r: Omit<PlanResult, "summary">, giftCount: number, segments: Segment[]): string {
  const lines: string[] = [];
  if (giftCount === 0) {
    lines.push("선물함에 쓸 교환권이 없어요. 새 교환권이 들어오면 다시 계획을 짜 드릴게요.");
  } else if (segments.length === 0) {
    lines.push(`${periodWord(r.period.days).replace(/에는$|은$/, "")} 일정이 없어 가는 길에 끼울 구간이 없어요.`);
    if (r.nearHome.length > 0) {
      lines.push("", "집 근처에서 쓸 수 있는 곳은 이래요.", "", "| 교환권 | 매장 | 왕복 |", "|---|---|---|");
      for (const n of r.nearHome) lines.push(`| ${n.product} | ${n.label} (${n.store.name}) | 약 ${n.roundTripMinutes}분 |`);
    }
  } else if (r.visits.length === 0) {
    lines.push(`${periodWord(r.period.days)} 가는 길에 쓸 수 있는 교환권이 없어요.`);
  } else {
    lines.push(
      `${periodWord(r.period.days)} 교환권 ${r.visits.length}장을 가는 길에 쓸 수 있어요. 하루에 더 돌아가는 시간은 많아야 ${r.maxDailyDetour}분이에요.`,
      "",
      "| 언제 | 어디서 | 쓰는 교환권 | 우회 |",
      "|---|---|---|---|"
    );
    for (const v of r.visits) {
      const when = `${v.weekday} ${shortDate(v.date)} ${v.time}`;
      const left = v.daysLeft === 0 ? "오늘 만료" : `만료 ${v.daysLeft}일 전`;
      const detour = v.bundled ? "같이 사용" : `+${v.detourMinutes}분`;
      lines.push(`| ${when} | ${v.label} (${v.store.name}) | ${v.product} (${left}) | ${detour} |`);
    }
  }
  if (r.settlements.length > 0 || r.carriedOver.length > 0) lines.push("");
  for (const s of r.settlements) lines.push(s.message);
  if (r.carriedOver.length > 0) {
    lines.push(`나머지 교환권 ${r.carriedOver.length}장은 만료까지 여유가 있어 다음 계획에 다시 넣을게요.`);
  }
  lines.push("", `계획 ID ${r.planId}`);
  return lines.join("\n");
}

export async function runPlan(input: PlanInput): Promise<PlanResult> {
  const norm = normalizeGifts(input.gifts, input.today);
  const route = buildDayRoutes({
    events: input.events,
    home: input.home,
    office: input.office,
    settings: input.settings,
    today: input.today,
    days: input.days,
    nowTime: input.nowTime
  });
  const opt = optimizeDetours(norm.gifts, route.segments, input.stores, input.settings);
  const nearHome = route.segments.length === 0 ? nearHomeSuggestions(norm.gifts, input.stores, input.home) : [];
  // 기간 안에 만료되는데 동선에도, 집 근처에도 넣지 못한 교환권만 소진 불가로 처리한다.
  const periodEnd = addDays(input.today, input.days - 1);
  const leftover = opt.unassigned.filter((g) => !nearHome.some((n) => n.giftId === g.id));
  const settlements = settleUnusable([...leftover.filter((g) => g.expiresOn <= periodEnd), ...norm.expired]);
  const carriedOver = leftover
    .filter((g) => g.expiresOn > periodEnd)
    .map((g) => ({ giftId: g.id, product: g.product, expiresOn: g.expiresOn }));

  const planId = await planIdOf({
    today: input.today,
    nowTime: input.nowTime,
    days: input.days,
    home: input.home,
    office: input.office,
    settings: input.settings,
    gifts: [...norm.gifts, ...norm.expired].sort((a, b) => a.id.localeCompare(b.id)),
    events: [...input.events].sort((a, b) => a.id.localeCompare(b.id)),
    stores: [...input.stores].sort((a, b) => a.id.localeCompare(b.id))
  });

  const base = {
    planId,
    engineVersion: ENGINE_VERSION,
    today: input.today,
    period: { from: input.today, days: input.days },
    settings: input.settings,
    visits: opt.visits,
    dayTotals: opt.dayTotals,
    maxDailyDetour: opt.maxDailyDetour,
    settlements,
    carriedOver,
    nearHome,
    calendarDrafts: calendarDrafts(opt.visits, planId, input.settings.dwellMinutes),
    segmentsConsidered: route.segments.length,
    warnings: [...norm.warnings, ...route.warnings]
  };
  return { ...base, summary: summarize(base, norm.gifts.length + norm.expired.length, route.segments) };
}

