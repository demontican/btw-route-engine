/** 배포된(또는 wrangler dev) 서버에 실제 HTTP로 붙어 데모 계획을 확인한다. 사용: npm run smoke -- https://.../mcp */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const url = new URL(process.argv[2] ?? "http://127.0.0.1:8787/mcp");
const ids = new Set<unknown>();
for (let i = 0; i < 3; i++) {
  const client = new Client({ name: "btw-smoke", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(url));
  if (i === 0) console.log("tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));
  const r = (await client.callTool({ name: "plan_week", arguments: { dataset: "demo" } })) as {
    isError?: boolean;
    content: { text?: string }[];
    structuredContent?: { planId?: string };
  };
  if (r.isError) throw new Error(r.content[0]?.text);
  ids.add(r.structuredContent?.planId);
  if (i === 0) console.log(r.content[0]?.text);
  await client.close();
}
if (ids.size !== 1) throw new Error(`계획 ID가 달라졌습니다: ${[...ids].join(", ")}`);
console.log(`\nOK: 3회 모두 계획 ID ${[...ids][0]}`);
