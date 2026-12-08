/**
 * 지도 페이지가 쓰는 HTTP API. 같은 출처(origin)에서만 쓰므로 CORS 헤더를 붙이지 않는다.
 *   GET  /api/plans/:token            저장된 계획
 *   POST /api/plans/:token/recompute  {excludeStoreIds: string[]} 매장을 빼고 다시 계산
 * 토큰이 틀리거나 만료되면 404(어느 쪽인지 구분하지 않는다). 개인 데이터는 로그에 남기지 않는다.
 */
import { RoutingError } from "./routing.js";
import { getStoredPlan, recomputePlan, type DayContext } from "./service.js";
import { TOKEN_RE } from "./storage.js";

const NO_STORE = { "cache-control": "no-store", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" };

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: NO_STORE });
}

export async function handlePlanApi(request: Request, url: URL, ctx: DayContext): Promise<Response> {
  const m = url.pathname.match(/^\/api\/plans\/([^/]+)(\/recompute)?\/?$/);
  if (!m) return json({ error: "not_found" }, 404);
  const token = m[1];
  if (!TOKEN_RE.test(token)) return json({ error: "not_found", message: "링크가 잘못됐거나 만료됐어요." }, 404);

  if (!m[2]) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const rec = await getStoredPlan(token, ctx);
    if (!rec) return json({ error: "not_found", message: "링크가 잘못됐거나 만료됐어요. 에이전트에게 다시 계획을 요청하세요." }, 404);
    return json({ plan: rec.plan, expiresAt: rec.expiresAt, createdAt: rec.createdAt });
  }

  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request", message: "JSON 본문이 필요합니다." }, 400);
  }
  const ids = (body as { excludeStoreIds?: unknown })?.excludeStoreIds;
  if (!Array.isArray(ids) || ids.length > 50 || !ids.every((x) => typeof x === "string" && x.length <= 80)) {
    return json({ error: "bad_request", message: "excludeStoreIds는 문자열 배열이어야 합니다." }, 400);
  }
  try {
    const r = await recomputePlan(token, ids as string[], ctx);
    if (!r) return json({ error: "not_found", message: "링크가 잘못됐거나 만료됐어요." }, 404);
    return json({ plan: r.plan, expiresAt: r.expiresAt });
  } catch (e) {
    if (e instanceof RoutingError) return json({ error: "routing_failed", code: e.code, message: e.message }, 502);
    return json({ error: "internal", message: "다시 계산하지 못했어요." }, 500);
  }
}
