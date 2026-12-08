/** 실제 MCP 클라이언트로 Worker 핸들러를 호출한다(네트워크 없이 같은 fetch 경로). */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/worker.js";

const BASE = "https://btw.test";
const fetchViaWorker = (url: string | URL, init?: RequestInit) => worker.fetch(new Request(url, init));

async function connect(): Promise<Client> {
  const client = new Client({ name: "btw-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { fetch: fetchViaWorker }));
  return client;
}

type ToolResult = { isError?: boolean; content: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> };

const WEEK_TOOLS = ["build_day_route", "normalize_gifts", "optimize_detours", "plan_week", "settle_unusable"];

test("주간 도구 5개는 그대로 읽기 전용, 하루 도구 2개가 추가로 등록되어 있다", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...WEEK_TOOLS, "plan_day_route", "search_places"].sort());
  assert.ok(tools.filter((t) => WEEK_TOOLS.includes(t.name)).every((t) => t.annotations?.readOnlyHint === true));
  const search = tools.find((t) => t.name === "search_places")!;
  assert.equal(search.annotations?.readOnlyHint, true);
  // plan_day_route는 지도 링크용으로 24시간 저장하므로 읽기 전용이라고 표시하지 않는다
  const day = tools.find((t) => t.name === "plan_day_route")!;
  assert.equal(day.annotations?.readOnlyHint, false);
  assert.equal(day.annotations?.destructiveHint, false);
  await client.close();
});

test("plan_week 데모 계획 ID는 예전과 같다(e4b71250)", async () => {
  const client = await connect();
  const r = (await client.callTool({ name: "plan_week", arguments: { dataset: "demo" } })) as ToolResult;
  assert.equal(r.structuredContent?.planId, "e4b71250");
  await client.close();
});

test("plan_week 데모를 새 연결에서 세 번 불러도 같은 계획 ID", async () => {
  const ids: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    const client = await connect();
    const r = (await client.callTool({ name: "plan_week", arguments: { dataset: "demo" } })) as ToolResult;
    assert.ok(!r.isError, JSON.stringify(r.content));
    ids.push(r.structuredContent?.planId);
    assert.match(r.content[0].text ?? "", /교환권 3장/);
    await client.close();
  }
  assert.equal(new Set(ids).size, 1);
});

test("도구를 하나씩 이어 불러도 plan_week와 같은 배치", async () => {
  const client = await connect();
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as ToolResult;
    assert.ok(!r.isError, `${name}: ${JSON.stringify(r.content)}`);
    return r.structuredContent!;
  };
  const week = await call("plan_week", { dataset: "demo" });
  const norm = await call("normalize_gifts", { dataset: "demo" });
  const route = await call("build_day_route", { dataset: "demo" });
  const opt = await call("optimize_detours", { dataset: "demo", gifts: norm.gifts, segments: route.segments });
  const strip = (vs: unknown) => (vs as { giftId: string; date: string; time: string }[]).map((v) => `${v.giftId}@${v.date} ${v.time}`);
  assert.deepEqual(strip(opt.visits), strip(week.visits));
  const settle = await call("settle_unusable", { dataset: "demo", gifts: opt.unassigned });
  assert.deepEqual((settle.settlements as { recommended: string }[]).map((s) => s.recommended), ["extend"]);
  await client.close();
});

test("입력이 모자라거나 틀리면 고칠 방법을 담은 도구 오류", async () => {
  const client = await connect();
  const missing = (await client.callTool({ name: "plan_week", arguments: {} })) as ToolResult;
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text ?? "", /today가 필요합니다/);
  const bad = (await client.callTool({ name: "plan_week", arguments: { dataset: "demo", days: 99 } })) as ToolResult;
  assert.equal(bad.isError, true);
  await client.close();
});

test("2025년 프로토콜 클라이언트의 initialize도 받는다", async () => {
  const res = await worker.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "0" } }
      })
    })
  );
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /"protocolVersion":"2025-06-18"/);
  assert.match(body, /btw-route-engine/);
});

test("GET / 안내와 없는 경로", async () => {
  const info = await worker.fetch(new Request(`${BASE}/`));
  assert.equal(((await info.json()) as { mcpEndpoint: string }).mcpEndpoint, `${BASE}/mcp`);
  assert.equal((await worker.fetch(new Request(`${BASE}/nope`))).status, 404);
});
