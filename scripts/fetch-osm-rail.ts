/**
 * OpenStreetMap에서 수도권 지하철·경전철·광역전철(route=train service=commuter: 신분당선·수인분당선·경의중앙선·공항철도 등) 노선 관계(역 순서·선로 모양)를 받아 data/raw/osm_rail_routes.json에 저장한다.
 * 데이터: © OpenStreetMap contributors, ODbL 1.0. 개인 정보는 보내지 않는다(고정된 범위 쿼리만).
 * 사용: npx tsx scripts/fetch-osm-rail.ts
 */
import { writeFileSync } from "node:fs";

// 남, 서, 북, 동 — 판교·홍대·강남을 포함하는 수도권 중심부
const BBOX = "37.30,126.75,37.72,127.20";
const query = `[out:json][timeout:240];
(
  rel["route"~"^(subway|light_rail)$"](${BBOX});
  rel["route"="train"]["service"="commuter"](${BBOX});
  rel["route"="train"]["name"~"광역급행철도"](${BBOX});
)->.r;
.r out geom;
node(r.r);
out tags;`;

// 공개 Overpass 인스턴스. 바쁘면 지수 백오프로 다시 시도하고 다른 인스턴스로 넘어간다.
// private.coffee 미러는 데이터 시점이 늦을 수 있어 overpass-api.de만 쓴다.
const ENDPOINTS = ["https://overpass-api.de/api/interpreter"];
let res: Response | undefined;
for (let attempt = 0; attempt < 6 && !res; attempt++) {
  const url = ENDPOINTS[attempt % ENDPOINTS.length];
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "btw-route-engine-data-build/1.0" },
    body: new URLSearchParams({ data: query })
  });
  if (r.ok) res = r;
  else {
    const wait = 5000 * 2 ** attempt;
    console.log(`${url} HTTP ${r.status}, ${wait / 1000}s 뒤 다시 시도`);
    await new Promise((ok) => setTimeout(ok, wait));
  }
}
if (!res) throw new Error("Overpass 요청이 모두 실패했습니다.");
const text = await res.text();
writeFileSync(new URL("../data/raw/osm_rail_routes.json", import.meta.url), text);
const j = JSON.parse(text) as { osm3s?: { timestamp_osm_base?: string }; elements: { type: string }[] };
console.log("saved", (text.length / 1e6).toFixed(1), "MB · osm base", j.osm3s?.timestamp_osm_base, "· relations", j.elements.filter((e) => e.type === "relation").length);
