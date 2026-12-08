/**
 * 지도 링크로 계획을 되살리기 위한 저장소.
 * - 키: 추측할 수 없는 128비트 무작위 토큰(base64url). 짧고 결정적인 planId는 접근 권한으로 쓰지 않는다.
 * - 값: 다시 계산(매장 제외)에 필요한 입력과 결과. 개인 일정·위치가 들어가므로 24시간 뒤 자동 삭제(KV expirationTtl).
 * - URL에는 토큰만 들어간다. 일정·위치·쿠폰은 URL과 로그에 넣지 않는다.
 * - Cloudflare KV 바인딩(PLANS)이 없으면 메모리에 둔다(로컬 테스트용). 이때는 결과에 그 사실을 표시한다.
 */
import type { DayPlan, DayPlanInput } from "./types.js";

export const PLAN_TTL_SECONDS = 24 * 3600;
export const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

export interface StoredPlan {
  v: 1;
  createdAt: string;
  expiresAt: string;
  routing: "auto" | "estimate" | "tmap" | "lines";
  input: DayPlanInput;
  plan: DayPlan;
}

const memory = new Map<string, { value: string; expires: number }>();
export const memoryKV: KVLike = {
  async get(key) {
    const e = memory.get(key);
    if (!e) return null;
    if (Date.now() > e.expires) {
      memory.delete(key);
      return null;
    }
    return e.value;
  },
  async put(key, value, opts) {
    memory.set(key, { value, expires: Date.now() + (opts?.expirationTtl ?? PLAN_TTL_SECONDS) * 1000 });
  }
};

export function newToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 다시 계산해 같은 토큰에 덮어쓸 때는 keepExpiresAt으로 처음 정한 만료 시각을 유지한다(링크 수명이 늘어나지 않게). */
export async function savePlan(
  kv: KVLike,
  rec: Omit<StoredPlan, "v" | "createdAt" | "expiresAt">,
  opts: { token?: string; now?: Date; keepExpiresAt?: string; createdAt?: string } = {}
): Promise<{ token: string; expiresAt: string }> {
  const now = opts.now ?? new Date();
  const token = opts.token ?? newToken();
  const expiresAt = opts.keepExpiresAt ?? new Date(now.getTime() + PLAN_TTL_SECONDS * 1000).toISOString();
  const ttl = Math.max(60, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1000));
  const value: StoredPlan = { v: 1, createdAt: opts.createdAt ?? now.toISOString(), expiresAt, ...rec };
  await kv.put(`plan:${token}`, JSON.stringify(value), { expirationTtl: ttl });
  return { token, expiresAt };
}

export async function loadPlan(kv: KVLike, token: string, now = new Date()): Promise<StoredPlan | undefined> {
  if (!TOKEN_RE.test(token)) return undefined;
  const raw = await kv.get(`plan:${token}`);
  if (!raw) return undefined;
  const rec = JSON.parse(raw) as StoredPlan;
  if (Date.parse(rec.expiresAt) < now.getTime()) return undefined;
  return rec;
}
