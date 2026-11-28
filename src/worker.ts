/**
 * Cloudflare Workers 진입점.
 * POST /mcp : MCP Streamable HTTP (상태 없음, 인증 없음. 엔진은 계산만 하고 개인 데이터를 저장하지 않는다)
 * GET  /    : 서버 안내
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server.js";
import { ENGINE_VERSION } from "./engine/plan.js";

const mcp = createMcpHandler(createServer);

const TOOLS = ["plan_week", "normalize_gifts", "build_day_route", "optimize_detours", "settle_unusable"];

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") return mcp.fetch(request);
    if (url.pathname === "/" && request.method === "GET") {
      return Response.json({
        name: "btw-route-engine",
        version: ENGINE_VERSION,
        description: "BTW(By The Way) 경유 계산 엔진. 받은 교환권을 일정 동선 위 경유지로 배정합니다.",
        mcpEndpoint: `${url.origin}/mcp`,
        transport: "streamable-http",
        auth: "none",
        tools: TOOLS,
        demo: 'plan_week {"dataset":"demo"}'
      });
    }
    return new Response("Not found. MCP endpoint is /mcp", { status: 404 });
  }
};
