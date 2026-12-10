/** 플랫폼 컨테이너와 같은 dist/server.mjs를 띄운 뒤 MCP로 도구 목록·주간·하루 호출을 확인한다. npx tsx scripts/node-smoke.ts [base] */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const base = process.argv[2] ?? "http://localhost:8000";
const client = new Client({ name: "btw-node-smoke", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
const tools = (await client.listTools()).tools.map((t) => t.name);
console.log("tools", tools.length, tools.join(","));
const week = (await client.callTool({ name: "plan_week", arguments: { dataset: "demo" } })) as { content: { text: string }[] };
console.log("plan_week e4b71250:", week.content[0].text.includes("e4b71250"));
const day = (await client.callTool({
  name: "plan_day_route",
  arguments: {
    dataset: "demo_day", date: "2026-12-10", departAt: "12:10", origin: { query: "판교역" },
    stops: [{ place: { query: "홍익대학교" }, label: "수업", arriveBy: "14:00", leaveAt: "15:00" }, { place: { query: "강남역" }, label: "친구 약속", arriveBy: "16:30" }]
  }
})) as { content: { text: string }[]; structuredContent: { storage: string; mapUrl?: string } };
const t = day.content[0].text;
console.log("plan_day_route 60c8ddb6:", t.includes("60c8ddb6"), "| storage:", day.structuredContent.storage, "| map link:", /지도에서 보기/.test(t));
console.log(t.slice(t.indexOf("탈 노선"), t.indexOf("확인이 필요한 것")).trim());
for (const p of ["/healthz", "/map/", "/api/plans/abc"]) console.log(p, (await fetch(base + p)).status);
await client.close();
