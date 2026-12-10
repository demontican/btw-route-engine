/**
 * Node 진입점: Be My Agent 플랫폼 안 컨테이너(MCP Server 「Git 소스 빌드」)용.
 * Cloudflare Worker(src/worker.ts)와 같은 처리 함수를 Node http 서버로 띄운다.
 *
 * - 포트: 8000(플랫폼 기본값). BTW_PORT로 바꿀 수 있다(PORT라는 이름은 플랫폼이 막는다).
 * - 바깥으로 나가는 호출이 없다. TMAP_APP_KEY를 읽지 않으므로 경로는 항상 서버 안 노선 데이터 근사.
 * - 지도 링크: 기본은 끔(MAP_LINKS=off). 계획을 어디에도 저장하지 않고 답변 안 글자 노선만 준다.
 *   PUBLIC_BASE_URL(이 컨테이너가 브라우저에서 열리는 주소)을 넣을 때만 /map/과 /api/plans를 열고,
 *   계획은 이 컨테이너 메모리에만 24시간 둔다.
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import worker, { type Env } from "./worker.js";

const PORT = Number(process.env.BTW_PORT || 8000);
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL?.trim() || undefined;
const MAP_DIR = join(process.cwd(), "public", "map");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2"
};

/** Workers의 ASSETS 바인딩 대신: public/map 아래 파일만 내준다. */
const assets = {
  async fetch(request: Request): Promise<Response> {
    const rel = decodeURIComponent(new URL(request.url).pathname).replace(/^\/map\/?/, "") || "index.html";
    const file = normalize(join(MAP_DIR, rel));
    if (!file.startsWith(MAP_DIR + sep) && file !== MAP_DIR) return new Response("Not found", { status: 404 });
    try {
      const body = await readFile(file);
      return new Response(body, { headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream" } });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  }
};

const env: Env = PUBLIC_BASE_URL ? { PUBLIC_BASE_URL, MAP_LINKS: "on", ASSETS: assets } : { MAP_LINKS: "off" };

async function toRequest(req: IncomingMessage): Promise<Request> {
  const url = `http://${req.headers.host ?? `localhost:${PORT}`}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const chunks: Buffer[] = [];
  if (hasBody) for await (const c of req) chunks.push(c as Buffer);
  return new Request(url, { method: req.method, headers, ...(hasBody ? { body: Buffer.concat(chunks) } : {}) });
}

async function send(res: ServerResponse, r: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  r.headers.forEach((v, k) => {
    headers[k] = k === "set-cookie" ? [...(headers[k] as string[] | undefined ?? []), v] : v;
  });
  res.writeHead(r.status, headers);
  if (!r.body) return void res.end();
  Readable.fromWeb(r.body as import("node:stream/web").ReadableStream).pipe(res);
}

const server = createHttpServer(async (req, res) => {
  try {
    if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    // 지도를 끈 상태에서는 지도·계획 API를 열지 않는다(저장한 계획이 없다).
    if (!PUBLIC_BASE_URL && /^\/(map|api\/plans)(\/|$)/.test(req.url ?? "")) {
      return void res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    }
    await send(res, await worker.fetch(await toRequest(req), env));
  } catch (e) {
    console.error("request failed:", e instanceof Error ? e.message : e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end("Internal error");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`btw-route-engine (node) on :${PORT}, map links ${PUBLIC_BASE_URL ? "on" : "off"}`);
});
