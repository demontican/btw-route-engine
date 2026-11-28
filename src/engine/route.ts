/** F2 하루 동선: 집·회사·일정 장소를 시간순으로 잇고, 구간마다 경유에 쓸 수 있는 여유 시간을 계산한다. */
import type { CalendarEvent, Office, Place, Segment, Settings } from "./types.js";
import { ceilMin, leg } from "./geo.js";
import { addDays, toHHMM, toMinutes, weekdayIndex, weekdayKo } from "./time.js";

interface Stop {
  id: string;
  label: string;
  place: Place;
  start: number;
  end: number;
}

const MIN_WORK_BLOCK = 15;

/** 회사 근무 시간에서 일정(앞뒤 이동 시간 포함)이 겹치는 부분을 뺀다. */
function workBlocks(office: Office, date: string, events: Stop[]): Stop[] {
  let blocks = [{ start: toMinutes(office.start), end: toMinutes(office.end) }];
  for (const ev of events) {
    const cutStart = ev.start - ceilMin(leg(office.place, ev.place).minutes);
    const cutEnd = ev.end + ceilMin(leg(ev.place, office.place).minutes);
    blocks = blocks.flatMap((b) => {
      if (cutEnd <= b.start || cutStart >= b.end) return [b];
      const out = [];
      if (cutStart > b.start) out.push({ start: b.start, end: cutStart });
      if (cutEnd < b.end) out.push({ start: cutEnd, end: b.end });
      return out;
    });
  }
  return blocks
    .filter((b) => b.end - b.start >= MIN_WORK_BLOCK)
    .map((b, i) => ({ id: `work-${date}-${i}`, label: "회사", place: office.place, start: b.start, end: b.end }));
}

export interface RouteResult {
  today: string;
  days: { date: string; weekday: string; stops: { label: string; place: string; start: string; end: string }[] }[];
  segments: Segment[];
  warnings: string[];
}

export function buildDayRoutes(args: {
  events: CalendarEvent[];
  home: Place;
  office?: Office;
  settings: Settings;
  today: string;
  days: number;
  /** 오늘 이 시각 이전에 끝나는 구간은 뺀다 ("HH:MM") */
  nowTime?: string;
}): RouteResult {
  const { events, home, office, settings, today, days } = args;
  const warnings: string[] = [];
  const dayStart = toMinutes(settings.dayStart);
  const dayEnd = toMinutes(settings.dayEnd);
  const nowMin = args.nowTime ? toMinutes(args.nowTime) : -1;
  const out: RouteResult = { today, days: [], segments: [], warnings };

  for (let d = 0; d < days; d++) {
    const date = addDays(today, d);
    const weekday = weekdayKo(date);
    const evStops: Stop[] = events
      .filter((e) => e.date === date)
      .map((e) => ({ id: e.id, label: e.title, place: e.place, start: toMinutes(e.start), end: toMinutes(e.end) }))
      .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    const isWorkday = office ? office.workDays.includes(weekdayIndex(date)) : false;
    const stops = [...evStops, ...(isWorkday && office ? workBlocks(office, date, evStops) : [])].sort(
      (a, b) => a.start - b.start || a.id.localeCompare(b.id)
    );
    if (stops.length === 0) continue;
    out.days.push({
      date,
      weekday,
      stops: stops.map((s) => ({ label: s.label, place: s.place.name, start: toHHMM(s.start), end: toHHMM(s.end) }))
    });

    const homeStop = (label: string): Stop => ({ id: home.id, label, place: home, start: 0, end: 0 });
    const chain: { a: Stop; b: Stop; kind: Segment["kind"] }[] = [];
    chain.push({ a: homeStop("집"), b: stops[0], kind: "morning" });
    for (let i = 0; i + 1 < stops.length; i++) chain.push({ a: stops[i], b: stops[i + 1], kind: "between" });
    chain.push({ a: stops[stops.length - 1], b: homeStop("집"), kind: "evening" });

    chain.forEach(({ a, b, kind }, idx) => {
      const l = leg(a.place, b.place);
      let ws: number;
      let we: number;
      if (kind === "morning") {
        we = b.start;
        ws = Math.max(dayStart, we - ceilMin(l.minutes) - settings.morningFlexMinutes);
      } else if (kind === "evening") {
        ws = a.end;
        we = Math.max(dayEnd, ws);
      } else {
        ws = a.end;
        we = b.start;
      }
      const slack = we - ws - l.minutes;
      if (slack < 0) {
        warnings.push(`${date} ${a.label} → ${b.label}: 이동 시간이 모자라 경유 대상에서 뺐습니다.`);
        return;
      }
      if (date === today && we <= nowMin) return;
      out.segments.push({
        id: `${date}#${idx}`,
        date,
        weekday,
        kind,
        from: a.place,
        to: b.place,
        fromLabel: a.label,
        toLabel: b.label,
        windowStart: toHHMM(ws),
        windowEnd: toHHMM(we),
        mode: l.mode,
        directMinutes: Math.round(l.minutes * 10) / 10,
        slackMinutes: Math.floor(slack)
      });
    });
  }
  return out;
}
