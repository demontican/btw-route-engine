/** 날짜·시각 계산. 시스템 시계와 시간대를 쓰지 않아 어디서 실행해도 결과가 같다. */

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

export function toMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) throw new Error(`시각 형식이 아닙니다: "${hhmm}" (예: "18:30")`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function toHHMM(minutes: number): string {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function dayNumber(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`날짜 형식이 아닙니다: "${date}" (예: "2026-12-15")`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

export function addDays(date: string, n: number): string {
  return new Date((dayNumber(date) + n) * 86_400_000).toISOString().slice(0, 10);
}

export function weekdayIndex(date: string): number {
  return new Date(dayNumber(date) * 86_400_000).getUTCDay();
}

export function weekdayKo(date: string): string {
  return WEEKDAYS[weekdayIndex(date)];
}

/** "12/15" */
export function shortDate(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

/** 다양한 날짜 표기를 "YYYY-MM-DD"로. 예: "2026.12.17", "20261217", "2026-12-17T23:59:59+09:00" */
export function parseDate(value: string): string | undefined {
  const s = value.trim();
  let m = /^(\d{4})[-./]\s?(\d{1,2})[-./]\s?(\d{1,2})/.exec(s);
  if (!m) m = /^(\d{4})(\d{2})(\d{2})/.exec(s);
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  try {
    dayNumber(iso);
  } catch {
    return undefined;
  }
  return addDays(iso, 0) === iso ? iso : undefined;
}

/** "2026-12-15T19:30:00+09:00" 또는 "19:30"에서 날짜와 시각을 꺼낸다. 시간대 변환은 하지 않는다(입력이 한국 시간이라고 본다). */
export function splitDateTime(value: string): { date?: string; time?: string } {
  const s = value.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}):(\d{2})/.exec(s);
  if (iso) return { date: iso[1], time: `${iso[2].padStart(2, "0")}:${iso[3]}` };
  const t = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (t) return { time: `${t[1].padStart(2, "0")}:${t[2]}` };
  return {};
}
