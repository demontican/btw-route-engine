/**
 * Cloudflare Workers 진입점.
 * POST /mcp                 : MCP Streamable HTTP (상태 없음, 인증 없음)
 * GET  /                    : 서버 안내
 * GET  /map/?plan=<token>   : 지도·노선도(정적 파일, [assets])
 * GET  /api/plans/:token    : 지도용 계획 조회
 * POST /api/plans/:token/recompute : 매장 제외 후 다시 계산
 *
 * 주간 도구는 계산만 하고 저장하지 않는다. plan_day_route만 지도 링크를 위해 계획을 KV(PLANS)에 24시간 저장한다.
 * 비밀 값(TMAP_APP_KEY)은 환경 변수로만 받는다.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server.js";
import { ENGINE_VERSION } from "./engine/plan.js";
import { handlePlanApi } from "./day/api.js";
import type { DayContext, DayEnv } from "./day/service.js";

export interface Env extends DayEnv {
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

const TOOLS = ["plan_week", "normalize_gifts", "build_day_route", "optimize_detours", "settle_unusable", "search_places", "plan_day_route"];

export default {
  async fetch(request: Request, env: Env = {}): Promise<Response> {
    const url = new URL(request.url);
    const ctx: DayContext = { env, origin: url.origin };
    if (url.pathname === "/mcp") return createMcpHandler(() => createServer(ctx)).fetch(request);
    if (url.pathname.startsWith("/api/plans/")) return handlePlanApi(request, url, ctx);
    if (url.pathname === "/" && request.method === "GET") {
      return Response.json({
        name: "btw-route-engine",
        version: ENGINE_VERSION,
        description: "BTW(By The Way) 경유 계산 엔진. 받은 교환권을 일정 동선 위 경유지로 배정합니다.",
        mcpEndpoint: `${url.origin}/mcp`,
        transport: "streamable-http",
        auth: "none",
        tools: TOOLS,
        demo: 'plan_week {"dataset":"demo"}',
        routing: env.TMAP_APP_KEY ? "tmap" : "lines",
        planStorage: env.PLANS ? "kv" : "memory"
      });
    }
    if ((url.pathname === "/map" || url.pathname.startsWith("/map/")) && env.ASSETS) {
      if (url.pathname === "/map") return Response.redirect(`${url.origin}/map/${url.search}`, 301);
      const res = await env.ASSETS.fetch(request);
      const h = new Headers(res.headers);
      h.set("referrer-policy", "no-referrer");
      h.set("x-robots-tag", "noindex");
      return new Response(res.body, { status: res.status, headers: h });
    }
    return new Response("Not found. MCP endpoint is /mcp", { status: 404 });
  }
};
