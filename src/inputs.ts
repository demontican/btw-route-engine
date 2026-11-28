/** 도구 입력 스키마와, 입력을 엔진이 쓰는 모양으로 바꾸는 함수. */
import * as z from "zod/v4";
import type { CalendarEvent, Office, Place, Segment, Settings, Store } from "./engine/types.js";
import { demoData, DEMO_SETTINGS, type Dataset } from "./engine/demo.js";
import { parseDate, splitDateTime, toMinutes } from "./engine/time.js";
import type { PlanInput } from "./engine/plan.js";

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD 형식이어야 합니다 (예: 2026-12-15)");
const TimeStr = z.string().regex(/^\d{1,2}:\d{2}$/, "HH:MM 형식이어야 합니다 (예: 18:30)");

export const DatasetSchema = z
  .enum(["demo", "demo_no_events", "demo_empty_giftbox"])
  .optional()
  .describe(
    "내장 데모 데이터 사용. 'demo'=기본 시연(기준일 2026-12-14 월), 'demo_no_events'=일정 없는 주, 'demo_empty_giftbox'=빈 선물함. 넣으면 빠진 입력을 데모 값으로 채운다"
  );

export const PlaceSchema = z.object({
  id: z.string().min(1).describe("장소 ID (같은 장소면 같은 ID)"),
  name: z.string().min(1).describe("장소 이름"),
  lat: z.number().min(-90).max(90).describe("위도"),
  lng: z.number().min(-180).max(180).describe("경도")
});

export const StoreSchema = PlaceSchema.extend({
  brand: z.string().min(1).describe("브랜드. 교환권의 브랜드와 같아야 배정된다"),
  category: z.string().default("매장").describe("업종. 예: 카페"),
  area: z.string().default("").describe("동네. 예: 역삼")
});

export const EventSchema = z.object({
  id: z.string().optional().describe("일정 ID (톡캘린더 event id)"),
  title: z.string().min(1).describe("일정 제목"),
  date: DateStr.optional().describe("날짜. start가 ISO 시각이면 생략 가능"),
  start: z.string().describe("시작. '19:30' 또는 '2026-12-15T19:30:00+09:00'"),
  end: z.string().describe("종료. 형식은 start와 같음"),
  place: PlaceSchema.describe("일정 장소 좌표. 톡캘린더에 좌표가 없으면 카카오맵 장소 검색으로 채운다")
});

export const OfficeSchema = z.object({
  place: PlaceSchema,
  workDays: z.array(z.number().int().min(0).max(6)).default([1, 2, 3, 4, 5]).describe("출근 요일. 0=일 … 6=토"),
  start: TimeStr.default("09:00"),
  end: TimeStr.default("18:00")
});

export const SettingsSchema = z
  .object({
    dailyCapMinutes: z.number().int().min(1).max(120).optional().describe("하루 우회 상한(분). 기본 10"),
    dwellMinutes: z.number().int().min(0).max(30).optional().describe("매장 체류(분). 기본 5"),
    morningFlexMinutes: z.number().int().min(0).max(120).optional().describe("아침에 일찍 나설 수 있는 시간(분). 기본 30"),
    dayStart: TimeStr.optional(),
    dayEnd: TimeStr.optional()
  })
  .optional();

export const RawGiftSchema = z
  .record(z.string(), z.unknown())
  .describe("교환권 1장. 선물하기 CheckGiftBox 결과를 그대로 넣어도 된다 (brand/brandName, product/productName, amount/price, expiresOn/expiryDate 등)");

export const SegmentSchema = z.object({
  id: z.string(),
  date: DateStr,
  weekday: z.string(),
  kind: z.enum(["morning", "between", "evening"]),
  from: PlaceSchema,
  to: PlaceSchema,
  fromLabel: z.string(),
  toLabel: z.string(),
  windowStart: TimeStr,
  windowEnd: TimeStr,
  mode: z.enum(["walk", "transit"]),
  directMinutes: z.number(),
  slackMinutes: z.number()
});

export const DaysSchema = z.number().int().min(1).max(14).optional().describe("계획 기간(일). 기본 7, 오늘만 보려면 1");
export const TodaySchema = DateStr.optional().describe("기준일. 톡캘린더 GetCurrentTime의 날짜. 데모는 2026-12-14");
export const NowSchema = z.string().optional().describe("현재 시각 'HH:MM' 또는 ISO. 오늘 이미 지난 구간은 뺀다");

export type EventInput = z.infer<typeof EventSchema>;

export function resolveSettings(dataset: Dataset | undefined, s: z.infer<typeof SettingsSchema>): Settings {
  const base = dataset ? demoData(dataset).settings : DEMO_SETTINGS;
  const out: Settings = { ...base };
  if (s) for (const [k, v] of Object.entries(s)) if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = v;
  if (toMinutes(out.dayStart) >= toMinutes(out.dayEnd)) throw new Error("settings.dayStart는 dayEnd보다 빨라야 합니다.");
  return out;
}

export function toEvents(events: EventInput[]): CalendarEvent[] {
  return events.map((e, i) => {
    const s = splitDateTime(e.start);
    const t = splitDateTime(e.end);
    const date = e.date ?? s.date;
    if (!date || !parseDate(date)) throw new Error(`일정 "${e.title}": 날짜가 없습니다. date를 넣거나 start를 ISO 시각으로 주세요.`);
    if (!s.time || !t.time) throw new Error(`일정 "${e.title}": 시작·종료 시각을 읽지 못했습니다. '19:30' 형식으로 주세요.`);
    if (toMinutes(t.time) <= toMinutes(s.time)) throw new Error(`일정 "${e.title}": 종료가 시작보다 늦어야 합니다.`);
    return { id: e.id ?? `event-${i + 1}`, title: e.title, date, start: s.time, end: t.time, place: e.place };
  });
}

export function resolveNow(now: string | undefined, today: string): string | undefined {
  if (!now) return undefined;
  const p = splitDateTime(now);
  if (!p.time) throw new Error(`now를 읽지 못했습니다: "${now}". 'HH:MM' 또는 ISO 시각으로 주세요.`);
  if (p.date && p.date !== today) return undefined;
  return p.time;
}

function need<T>(value: T | undefined, name: string, hint: string): T {
  if (value === undefined) throw new Error(`${name}가 필요합니다. ${hint} 시연만 하려면 dataset: "demo"를 넣으세요.`);
  return value;
}

export interface FullArgs {
  dataset?: Dataset;
  today?: string;
  now?: string;
  days?: number;
  home?: Place;
  office?: z.infer<typeof OfficeSchema>;
  events?: EventInput[];
  gifts?: Record<string, unknown>[];
  stores?: z.infer<typeof StoreSchema>[];
  settings?: z.infer<typeof SettingsSchema>;
}

/** 도구 인자를 엔진 입력으로. dataset이 있으면 빠진 값만 데모로 채운다. */
export function resolvePlanInput(a: FullArgs): PlanInput {
  const demo = a.dataset ? demoData(a.dataset) : undefined;
  const today = need(a.today ?? demo?.today, "today", "톡캘린더 GetCurrentTime의 날짜를 넣으세요.");
  const nowTime = a.now !== undefined ? resolveNow(a.now, today) : a.today ? undefined : demo?.nowTime;
  return {
    today,
    nowTime,
    days: a.days ?? 7,
    home: need(a.home ?? demo?.home, "home", "집 좌표를 카카오맵 장소 검색으로 찾아 넣으세요."),
    office: (a.office as Office | undefined) ?? demo?.office,
    settings: resolveSettings(a.dataset, a.settings),
    gifts: need(a.gifts ?? demo?.gifts, "gifts", "선물하기 CheckGiftBox 결과를 넣으세요."),
    events: a.events ? toEvents(a.events) : demo?.events ?? [],
    stores: need((a.stores as Store[] | undefined) ?? demo?.stores, "stores", "교환권 브랜드마다 카카오맵 SearchPlaceByKeywordOpen으로 찾은 매장(이름·좌표·브랜드)을 넣으세요.")
  };
}

export type SegmentInput = z.infer<typeof SegmentSchema>;
export const asSegments = (s: SegmentInput[]): Segment[] => s as Segment[];
