/** BTW 경유 계산 엔진의 공통 타입. 시각은 모두 한국 시간 기준 "HH:MM", 날짜는 "YYYY-MM-DD". */

export interface Place {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

/** 교환권을 쓸 수 있는 매장. brand가 교환권의 brand와 같아야 배정된다. */
export interface Store extends Place {
  brand: string;
  /** 카드에 보이는 업종. 예: "카페" */
  category: string;
  /** 카드에 보이는 동네. 예: "역삼" */
  area: string;
}

export interface Gift {
  id: string;
  brand: string;
  product: string;
  /** 원 단위 금액 */
  amount: number;
  expiresOn: string;
  category?: string;
  /** 남은 유효기간 연장 횟수 */
  extensionsLeft: number;
  /** 쇼핑 포인트 100% 환불 대상 여부 */
  pointEligible: boolean;
}

export interface NormalizedGift extends Gift {
  daysLeft: number;
  expired: boolean;
}

export interface CalendarEvent {
  id: string;
  title: string;
  date: string;
  start: string;
  end: string;
  place: Place;
}

export interface Office {
  place: Place;
  /** 0=일 … 6=토 */
  workDays: number[];
  start: string;
  end: string;
}

export interface Settings {
  /** 하루 우회 시간 합계 상한(분) */
  dailyCapMinutes: number;
  /** 매장에 머무는 시간(분) */
  dwellMinutes: number;
  /** 아침 첫 이동은 평소보다 이만큼 일찍 나설 수 있다고 본다(분) */
  morningFlexMinutes: number;
  dayStart: string;
  dayEnd: string;
}

export type SegmentKind = "morning" | "between" | "evening";

/** 일정 사이 한 구간. 이 구간 안에서만 경유지를 넣는다. */
export interface Segment {
  id: string;
  date: string;
  weekday: string;
  kind: SegmentKind;
  from: Place;
  to: Place;
  fromLabel: string;
  toLabel: string;
  windowStart: string;
  windowEnd: string;
  mode: "walk" | "transit";
  directMinutes: number;
  slackMinutes: number;
}

export interface Visit {
  giftId: string;
  product: string;
  brand: string;
  amount: number;
  expiresOn: string;
  daysLeft: number;
  date: string;
  weekday: string;
  time: string;
  segmentId: string;
  via: string;
  store: Store;
  label: string;
  detourMinutes: number;
  /** 같은 구간에서 이미 들르는 매장에 함께 묶인 경우 true (추가 우회 0분) */
  bundled: boolean;
  mapLink: string;
}

export type SettleOption = "extend" | "point" | "refund";

export interface Settlement {
  giftId: string;
  product: string;
  amount: number;
  expired: boolean;
  recommended: SettleOption;
  recommendedValue: number;
  loss: number;
  options: { option: SettleOption; available: boolean; value: number; note: string }[];
  message: string;
}
