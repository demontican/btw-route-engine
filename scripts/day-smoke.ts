/**
 * 실행 중인 서버(wrangler dev 또는 배포한 dev Worker)에 MCP로 붙어 plan_day_route 예시를 부르고 지도 링크를 출력한다.
 * 사용: npm run day:smoke -- http://127.0.0.1:8787/mcp
 * 예시 장소·시각은 데모 가정이다(판교역 12:10 출발 → 홍익대 수업 14:00~15:00 → 강남역 16:30 약속). 쿠폰·매장은 dataset demo_day(가상 브랜드).
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:8787/mcp");
const client = new Client({ name: "btw-day-smoke", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(url));
type R = { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, unknown> };

const amb = (await client.callTool({ name: "search_places", arguments: { query: "홍대" } })) as R;
console.log("search_places 홍대 →", amb.content[0]?.text?.split("\n").slice(0, 3).join(" / "));

const r = (await client.callTool({
  name: "plan_day_route",
  arguments: {
    dataset: "demo_day",
    date: "2026-12-10",
    departAt: "12:10",
    origin: { query: "판교역" },
    stops: [
      { place: { query: "홍익대학교" }, label: "수업", arriveBy: "14:00", leaveAt: "15:00" },
      { place: { query: "강남역" }, label: "친구 약속", arriveBy: "16:30" }
    ]
  }
})) as R;
if (r.isError) throw new Error(r.content[0]?.text);
console.log("\n" + r.content[0]?.text);
console.log("\nmapUrl:", r.structuredContent?.mapUrl, "· storage:", r.structuredContent?.storage);
await client.close();
