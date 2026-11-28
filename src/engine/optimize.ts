/**
 * F4 경유 최적화.
 * 점수 = 만료 임박도 × 금액 ÷ max(우회 분, 1), 만료 임박도 = 1 ÷ (남은 일수 + 1).
 * 점수가 높은 후보부터 하루 상한·구간 여유·묶음 규칙을 지키며 배정한다.
 * 동점은 만료일 → 매장 ID → 날짜 → 구간 시작 시각 → 교환권 ID 순으로 정해 매번 같은 결과를 낸다.
 */
import type { NormalizedGift, Segment, Settings, Store, Visit } from "./types.js";
import { detour, kakaoMapLink, leg, walkMinutes, type DetourAnchor } from "./geo.js";
import { brandKey } from "./normalize.js";
import { toHHMM, toMinutes } from "./time.js";

interface Candidate {
  gift: NormalizedGift;
  store: Store;
  seg: Segment;
  detour: number;
  anchor: DetourAnchor;
  score: number;
}

export interface OptimizeResult {
  visits: Visit[];
  dayTotals: { date: string; weekday: string; detourMinutes: number }[];
  maxDailyDetour: number;
  unassigned: NormalizedGift[];
}

/** 매장에 도착하는 시각. 아침 구간은 도착 시각에서 거꾸로 계산해 5분 단위로 내리고, 나머지는 5분 단위로 올린다. */
function visitTime(seg: Segment, store: Store, anchor: DetourAnchor, settings: Settings): string {
  const ws = toMinutes(seg.windowStart);
  const we = toMinutes(seg.windowEnd);
  const direct = leg(seg.from, seg.to).minutes;
  if (seg.kind === "morning") {
    const t =
      anchor === "from"
        ? we - direct - walkMinutes(store, seg.from) - settings.dwellMinutes
        : we - walkMinutes(store, seg.to) - settings.dwellMinutes;
    return toHHMM(Math.floor(t / 5) * 5);
  }
  const t = anchor === "to" ? ws + direct + walkMinutes(seg.to, store) : ws + walkMinutes(seg.from, store);
  return toHHMM(Math.ceil((t - 1e-9) / 5) * 5);
}

export function optimizeDetours(gifts: NormalizedGift[], segments: Segment[], stores: Store[], settings: Settings): OptimizeResult {
  const storesByBrand = new Map<string, Store[]>();
  for (const s of stores) {
    const k = brandKey(s.brand);
    storesByBrand.set(k, [...(storesByBrand.get(k) ?? []), s]);
  }

  const candidates: Candidate[] = [];
  for (const gift of gifts) {
    if (gift.expired) continue;
    const urgency = 1 / (gift.daysLeft + 1);
    for (const store of storesByBrand.get(brandKey(gift.brand)) ?? []) {
      for (const seg of segments) {
        if (seg.date > gift.expiresOn) continue;
        const d = detour(seg, store);
        if (d.minutes > settings.dailyCapMinutes) continue;
        if (d.minutes + settings.dwellMinutes > seg.slackMinutes) continue;
        candidates.push({ gift, store, seg, detour: d.minutes, anchor: d.anchor, score: (urgency * gift.amount) / Math.max(d.minutes, 1) });
      }
    }
  }
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      a.gift.expiresOn.localeCompare(b.gift.expiresOn) ||
      a.store.id.localeCompare(b.store.id) ||
      a.seg.date.localeCompare(b.seg.date) ||
      a.seg.windowStart.localeCompare(b.seg.windowStart) ||
      a.gift.id.localeCompare(b.gift.id)
  );

  const assigned = new Set<string>();
  const dayUsed = new Map<string, number>();
  const segVisit = new Map<string, { storeId: string; time: string }>();
  const visits: Visit[] = [];

  for (const c of candidates) {
    if (assigned.has(c.gift.id)) continue;
    const existing = segVisit.get(c.seg.id);
    if (existing && existing.storeId !== c.store.id) continue;
    const extra = existing ? 0 : c.detour;
    const used = dayUsed.get(c.seg.date) ?? 0;
    if (used + extra > settings.dailyCapMinutes) continue;

    const time = existing ? existing.time : visitTime(c.seg, c.store, c.anchor, settings);
    if (!existing) segVisit.set(c.seg.id, { storeId: c.store.id, time });
    dayUsed.set(c.seg.date, used + extra);
    assigned.add(c.gift.id);
    visits.push({
      giftId: c.gift.id,
      product: c.gift.product,
      brand: c.gift.brand,
      amount: c.gift.amount,
      expiresOn: c.gift.expiresOn,
      daysLeft: c.gift.daysLeft,
      date: c.seg.date,
      weekday: c.seg.weekday,
      time,
      segmentId: c.seg.id,
      via: `${c.seg.fromLabel} → ${c.seg.toLabel}`,
      store: c.store,
      label: `${c.store.category} · ${c.store.area}`,
      detourMinutes: extra,
      bundled: Boolean(existing),
      mapLink: kakaoMapLink(c.store)
    });
  }

  visits.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.giftId.localeCompare(b.giftId));
  const dayTotals = [...dayUsed.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, detourMinutes]) => ({ date, weekday: visits.find((v) => v.date === date)?.weekday ?? "", detourMinutes }));
  return {
    visits,
    dayTotals,
    maxDailyDetour: Math.max(0, ...dayTotals.map((d) => d.detourMinutes)),
    unassigned: gifts.filter((g) => !g.expired && !assigned.has(g.id))
  };
}
