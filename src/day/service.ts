/**
 * MCP 도구(plan_day_route)와 지도 API(/api/plans)가 함께 쓰는 실행부.
 * 에이전트 답과 지도는 여기서 만든 같은 계획(저장된 DayPlan)을 본다.
 */
import { planDay } from "./planner.js";
import { lineDataProvider } from "./lines.js";
import { estimateProvider, RoutingError, tmapProvider, type FetchLike, type RouteProvider } from "./routing.js";
import { kstNow, resolveDayInput, type NeedsInput, type PlanDayArgsT } from "./inputs.js";
import { loadPlan, memoryKV, savePlan, type KVLike } from "./storage.js";
import type { DayPlan } from "./types.js";

export interface DayEnv {
  PLANS?: KVLike;
  TMAP_APP_KEY?: string;
  /** 지도 링크의 기준 주소. 없으면 요청 주소의 origin */
  PUBLIC_BASE_URL?: string;
  /**
   * "off"면 지도 링크를 만들지 않고 계획을 어디에도 저장하지 않는다(답변 안 글자 노선만).
   * Be My Agent 플랫폼 안 컨테이너(src/node.ts)는 PUBLIC_BASE_URL을 넣지 않으면 off로 뜬다.
   */
  MAP_LINKS?: "on" | "off";
}

export interface DayContext {
  env: DayEnv;
  origin: string;
  fetch?: FetchLike;
  now?: () => Date;
}

/**
 * 길찾기 고르기.
 * - tmap: TMAP 실제 API(키 필요, 없으면 오류 — 추정으로 바꿔치지 않는다)
 * - lines: 공개 노선 데이터 근사 경로(키 불필요)
 * - estimate: 직선거리 추정(비교·시험용, 따로 골라야만 쓴다)
 * - auto: 키가 있으면 tmap, 없으면 lines
 */
export function providerFor(routing: "auto" | "estimate" | "tmap" | "lines", ctx: DayContext): RouteProvider {
  const key = ctx.env.TMAP_APP_KEY?.trim();
  if (routing === "estimate") return estimateProvider;
  if (routing === "lines") return lineDataProvider;
  if (routing === "tmap" && !key) throw new RoutingError("missing_key", "TMAP 경로를 요청했지만 서버에 TMAP_APP_KEY가 설정되지 않았습니다. 키 없이 보려면 routing: \"lines\"(노선 데이터 근사) 또는 \"estimate\"(직선 추정)를 넣으세요.");
  if (key) return tmapProvider(key, ctx.fetch, ctx.now);
  return lineDataProvider;
}

export function kvOf(ctx: DayContext): { kv: KVLike; kind: "kv" | "memory" } {
  return ctx.env.PLANS ? { kv: ctx.env.PLANS, kind: "kv" } : { kv: memoryKV, kind: "memory" };
}

export function mapUrlOf(ctx: DayContext, token: string): string {
  const base = (ctx.env.PUBLIC_BASE_URL || ctx.origin).replace(/\/+$/, "");
  return `${base}/map/?plan=${token}`;
}

export type DayRunResult =
  | (NeedsInput & { summary: string })
  | { status: "planned"; plan: DayPlan; token: string; mapUrl: string; expiresAt: string; storage: "kv" | "memory"; warnings: string[]; summary: string }
  | { status: "planned"; plan: DayPlan; token?: undefined; mapUrl?: undefined; expiresAt?: undefined; storage: "none"; warnings: string[]; summary: string };

function kstLabel(iso: string): string {
  const k = kstNow(new Date(iso));
  return `${Number(k.date.slice(5, 7))}/${Number(k.date.slice(8, 10))} ${k.time}`;
}

export async function runDayPlan(args: PlanDayArgsT, ctx: DayContext): Promise<DayRunResult> {
  const now = (ctx.now ?? (() => new Date()))();
  const key = ctx.env.TMAP_APP_KEY?.trim();
  const useTmapSearch = Boolean(key) && args.routing !== "estimate";
  const resolved = await resolveDayInput(args, { now, ...(useTmapSearch ? { tmapAppKey: key } : {}), ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
  if (resolved.status === "needs_input") {
    const lines = ["계획을 짜려면 아래 정보가 더 필요해요.", ...resolved.questions.map((q) => `- ${q}`)];
    return { ...resolved, summary: lines.join("\n") };
  }
  const provider = providerFor(args.routing, ctx);
  const plan = await planDay(resolved.input, provider);
  if (ctx.env.MAP_LINKS === "off") {
    return { status: "planned", plan, storage: "none", warnings: resolved.warnings, summary: plan.summary };
  }
  const { kv, kind } = kvOf(ctx);
  const { token, expiresAt } = await savePlan(kv, { routing: args.routing, input: resolved.input, plan }, { now });
  const mapUrl = mapUrlOf(ctx, token);
  const notes = [`[지도에서 보기](${mapUrl})`, `지도 링크는 ${kstLabel(expiresAt)}까지 열려요(24시간).`];
  if (kind === "memory") notes.push("서버에 저장소(KV)가 설정되지 않아 지도 링크가 곧 사라질 수 있어요.");
  return { status: "planned", plan, token, mapUrl, expiresAt, storage: kind, warnings: resolved.warnings, summary: `${plan.summary}\n\n${notes.join("\n")}` };
}

export async function getStoredPlan(token: string, ctx: DayContext) {
  return loadPlan(kvOf(ctx).kv, token, (ctx.now ?? (() => new Date()))());
}

/** 지도에서 매장을 빼면 같은 입력·같은 길찾기 방식으로 다시 계산해 같은 링크에 저장한다. */
export async function recomputePlan(token: string, excludeStoreIds: string[], ctx: DayContext) {
  const { kv } = kvOf(ctx);
  const now = (ctx.now ?? (() => new Date()))();
  const stored = await loadPlan(kv, token, now);
  if (!stored) return undefined;
  const known = new Set(stored.input.stores.map((s) => s.id));
  const input = { ...stored.input, excludeStoreIds: [...new Set(excludeStoreIds.filter((id) => known.has(id)))].sort() };
  const plan = await planDay(input, providerFor(stored.routing, ctx));
  await savePlan(kv, { routing: stored.routing, input, plan }, { token, now, keepExpiresAt: stored.expiresAt, createdAt: stored.createdAt });
  return { plan, expiresAt: stored.expiresAt };
}
