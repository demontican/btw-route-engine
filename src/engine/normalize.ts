/** F1 선물함 정리: 선물하기 MCP가 돌려준 교환권 목록을 같은 모양으로 맞추고 브랜드별로 묶는다. */
import type { Gift, NormalizedGift } from "./types.js";
import { daysBetween, parseDate } from "./time.js";

type Raw = Record<string, unknown>;

function pick(raw: Raw, keys: string[]): unknown {
  for (const k of keys) {
    const v = raw[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/** 4700, "4,700원", "2만 원", "1만5천원" → 원 단위 정수 */
export function parseAmount(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\s,원₩]/g, "");
  const m = /^(?:(\d+(?:\.\d+)?)만)?(?:(\d+)천)?(\d+)?$/.exec(s);
  if (!m || (!m[1] && !m[2] && !m[3])) return undefined;
  return Math.round((Number(m[1] ?? 0) * 10_000) + Number(m[2] ?? 0) * 1_000 + Number(m[3] ?? 0));
}

export function brandKey(brand: string): string {
  return brand.replace(/\s+/g, "").toLowerCase();
}

export interface NormalizeResult {
  today: string;
  gifts: NormalizedGift[];
  expired: NormalizedGift[];
  groups: { brand: string; count: number; totalAmount: number; giftIds: string[] }[];
  warnings: string[];
}

export function toGift(raw: Raw, index: number, warnings: string[]): Gift | undefined {
  const id = String(pick(raw, ["id", "giftId", "gift_id", "couponId", "coupon_id", "code"]) ?? `gift-${index + 1}`);
  const brand = pick(raw, ["brand", "brandName", "brand_name", "shop", "store"]);
  const product = pick(raw, ["product", "productName", "product_name", "itemName", "name", "title"]);
  const expiryRaw = pick(raw, ["expiresOn", "expires_on", "expiry", "expiryDate", "expiresAt", "expires_at", "validUntil", "valid_until", "expireDate", "expirationDate"]);
  const expiresOn = typeof expiryRaw === "string" ? parseDate(expiryRaw) : undefined;
  if (typeof brand !== "string" || typeof product !== "string" || !expiresOn) {
    warnings.push(`교환권 ${id}: 브랜드·상품명·만료일 중 빠진 값이 있어 제외했습니다.`);
    return undefined;
  }
  const amount = parseAmount(pick(raw, ["amount", "price", "value", "faceValue", "face_value"]));
  if (amount === undefined) warnings.push(`교환권 ${id}: 금액을 읽지 못해 0원으로 계산합니다.`);
  const ext = pick(raw, ["extensionsLeft", "extensions_left", "extendable"]);
  const extensionsLeft = typeof ext === "number" ? Math.max(0, Math.floor(ext)) : ext === true ? 1 : 0;
  const category = pick(raw, ["category"]);
  return {
    id,
    brand: brand.trim(),
    product: product.trim(),
    amount: amount ?? 0,
    expiresOn,
    ...(typeof category === "string" ? { category } : {}),
    extensionsLeft,
    pointEligible: pick(raw, ["pointEligible", "point_eligible"]) === true
  };
}

export function normalizeGifts(rawGifts: Raw[], today: string): NormalizeResult {
  const warnings: string[] = [];
  const seen = new Set<string>();
  const all: NormalizedGift[] = [];
  rawGifts.forEach((raw, i) => {
    const g = toGift(raw, i, warnings);
    if (!g) return;
    if (seen.has(g.id)) {
      warnings.push(`교환권 ${g.id}: 같은 ID가 두 번 있어 두 번째를 제외했습니다.`);
      return;
    }
    seen.add(g.id);
    const daysLeft = daysBetween(today, g.expiresOn);
    all.push({ ...g, daysLeft, expired: daysLeft < 0 });
  });
  all.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn) || a.id.localeCompare(b.id));
  const gifts = all.filter((g) => !g.expired);
  const expired = all.filter((g) => g.expired);

  const byBrand = new Map<string, { brand: string; count: number; totalAmount: number; giftIds: string[] }>();
  for (const g of gifts) {
    const k = brandKey(g.brand);
    const e = byBrand.get(k) ?? { brand: g.brand, count: 0, totalAmount: 0, giftIds: [] };
    e.count += 1;
    e.totalAmount += g.amount;
    e.giftIds.push(g.id);
    byBrand.set(k, e);
  }
  const groups = [...byBrand.values()].sort((a, b) => b.count - a.count || a.brand.localeCompare(b.brand));
  return { today, gifts, expired, groups, warnings };
}
