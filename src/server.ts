/**
 * btw-route-engine MCP 서버.
 * - 주간 도구 5개(plan_week 등): 읽기 전용, 같은 입력이면 같은 결과. 예전과 동작이 같다.
 * - 하루 도구 2개(search_places, plan_day_route): 현재 위치에서 출발해 마지막 장소에서 끝나는 하루 동선에 쿠폰 매장 경유를 넣고 3D 지도 링크를 만든다.
 */
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { normalizeGifts } from "./engine/normalize.js";
import { buildDayRoutes } from "./engine/route.js";
import { optimizeDetours } from "./engine/optimize.js";
import { settleUnusable } from "./engine/settle.js";
import { calendarDrafts, ENGINE_VERSION, planIdOf, runPlan } from "./engine/plan.js";
import { demoData } from "./engine/demo.js";
import { shortDate } from "./engine/time.js";
import { won } from "./engine/text.js";
import type { Store } from "./engine/types.js";
import { PlanDayArgs } from "./day/inputs.js";
import { searchPlaces } from "./day/places.js";
import { RoutingError } from "./day/routing.js";
import { runDayPlan, type DayContext } from "./day/service.js";
import {
  asSegments,
  DatasetSchema,
  DaysSchema,
  EventSchema,
  NowSchema,
  OfficeSchema,
  PlaceSchema,
  RawGiftSchema,
  resolvePlanInput,
  resolveSettings,
  SegmentSchema,
  SettingsSchema,
  StoreSchema,
  TodaySchema
} from "./inputs.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** 사람이 읽을 요약과, 같은 데이터를 JSON으로 함께 돌려준다. */
function reply(summary: string, data: Record<string, unknown>) {
  return {
    content: [
      { type: "text" as const, text: summary },
      { type: "text" as const, text: JSON.stringify(data) }
    ],
    structuredContent: data
  };
}

/** plan_day_route는 지도 링크용 저장(24시간)을 하고, TMAP 키가 있으면 외부 API를 부른다. */
const DAY_TOOL = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const SEARCH_TOOL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

function errorReply(message: string, data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: message }], structuredContent: data, isError: true };
}

const DEFAULT_CTX: DayContext = { env: {}, origin: "http://localhost:8787" };

export function createServer(ctx: DayContext = DEFAULT_CTX): McpServer {
  const server = new McpServer(
    { name: "btw-route-engine", version: ENGINE_VERSION },
    {
      instructions:
        "BTW 경유 계산 엔진. 받은 교환권을 일정 동선 위 경유지로 배정한다. 보통은 plan_week 하나로 충분하다. " +
        "시연·심사는 dataset: \"demo\"로 부르면 카카오 계정 없이 같은 결과가 나온다. " +
        "실계정은 선물하기 CheckGiftBox 결과(gifts), 톡캘린더 일정(events, 좌표 포함), 카카오맵에서 찾은 매장(stores), 집 좌표(home), 오늘 날짜(today)를 넣는다. " +
        "엔진 결과(배정·우회 분·계획 ID)는 바꾸지 말고 그대로 설명한다. 톡캘린더 등록·메시지 전송은 사용자가 확인한 뒤 calendarDrafts로 한다. " +
        "사용자가 '지금 여기서 출발해 A, B에 가야 하는데 쿠폰 쓸 곳 끼워 줘'처럼 하루 이동을 말하면 plan_day_route를 쓴다. " +
        "현재 위치는 집이 아니고, 마지막 장소에서 끝난다. 시각·장소가 빠지거나 장소 이름이 여러 곳을 가리키면 status: needs_input의 질문을 사용자에게 그대로 묻고 추측해 채우지 않는다."
    }
  );

  server.registerTool(
    "plan_week",
    {
      title: "주간 경유 계획",
      description:
        "선물함 정리 → 하루 동선 → 경유 최적화 → 소진 불가 처리를 한 번에 실행해 요일별 경유 매장·교환권·우회 분·계획 ID를 돌려준다. " +
        "summary는 사용자에게 그대로 보여 줄 표, calendarDrafts는 확인 후 톡캘린더 CreateEvent에 넣을 일정이다. " +
        "예: 시연 {\"dataset\":\"demo\"} · 오늘 퇴근길만 {\"dataset\":\"demo\",\"days\":1,\"now\":\"18:00\"} · 상한 20분 {\"dataset\":\"demo\",\"settings\":{\"dailyCapMinutes\":20}}",
      inputSchema: z.object({
        dataset: DatasetSchema,
        today: TodaySchema,
        now: NowSchema,
        days: DaysSchema,
        home: PlaceSchema.optional().describe("집 좌표"),
        office: OfficeSchema.optional().describe("회사와 근무 시간. 없으면 일정만으로 동선을 만든다"),
        events: z.array(EventSchema).optional().describe("톡캘린더 일정"),
        gifts: z.array(RawGiftSchema).optional().describe("선물함 교환권 목록"),
        stores: z.array(StoreSchema).optional().describe("교환권 브랜드의 매장 후보"),
        settings: SettingsSchema
      }),
      annotations: READ_ONLY
    },
    async (args) => {
      const plan = await runPlan(resolvePlanInput(args));
      return reply(plan.summary, plan as unknown as Record<string, unknown>);
    }
  );

  server.registerTool(
    "normalize_gifts",
    {
      title: "선물함 정리",
      description:
        "F1. 선물하기 CheckGiftBox 결과를 브랜드·상품·금액·만료일로 정리하고 남은 일수를 붙여 브랜드별로 묶는다. 만료 지난 교환권은 expired로 따로 뺀다.",
      inputSchema: z.object({
        dataset: DatasetSchema,
        gifts: z.array(RawGiftSchema).optional(),
        today: TodaySchema
      }),
      annotations: READ_ONLY
    },
    async ({ dataset, gifts, today }) => {
      const demo = dataset ? demoData(dataset) : undefined;
      const day = today ?? demo?.today;
      const list = gifts ?? demo?.gifts;
      if (!day || !list) throw new Error('gifts와 today가 필요합니다. 시연만 하려면 dataset: "demo"를 넣으세요.');
      const r = normalizeGifts(list, day);
      const lines = [`교환권 ${r.gifts.length}장, 브랜드 ${r.groups.length}곳${r.expired.length ? `, 만료된 교환권 ${r.expired.length}장` : ""}.`];
      for (const g of r.gifts) lines.push(`- ${g.product} · ${g.brand} · ${won(g.amount)} · ${shortDate(g.expiresOn)} 만료 (${g.daysLeft}일 남음)`);
      return reply(lines.join("\n"), r as unknown as Record<string, unknown>);
    }
  );

  server.registerTool(
    "build_day_route",
    {
      title: "하루 동선",
      description:
        "F2. 집·회사·일정 장소를 시간순으로 잇고, 일정 사이 구간마다 경유에 쓸 수 있는 여유 시간(slackMinutes)을 계산한다. 결과 segments를 optimize_detours에 넘긴다.",
      inputSchema: z.object({
        dataset: DatasetSchema,
        today: TodaySchema,
        now: NowSchema,
        days: DaysSchema,
        home: PlaceSchema.optional(),
        office: OfficeSchema.optional(),
        events: z.array(EventSchema).optional(),
        settings: SettingsSchema
      }),
      annotations: READ_ONLY
    },
    async (args) => {
      const input = resolvePlanInput({ ...args, gifts: [], stores: [] });
      const r = buildDayRoutes({ ...input });
      const lines = [`${r.days.length}일, 경유를 넣을 수 있는 구간 ${r.segments.length}개.`];
      for (const d of r.days) lines.push(`- ${d.weekday} ${shortDate(d.date)}: ${d.stops.map((s) => `${s.label} ${s.start}~${s.end}`).join(" → ")}`);
      return reply(lines.join("\n"), r as unknown as Record<string, unknown>);
    }
  );

  server.registerTool(
    "optimize_detours",
    {
      title: "경유 최적화",
      description:
        "F4. 점수(만료 임박도 × 금액 ÷ 우회 분)가 높은 순서로 교환권·매장·구간을 배정하고 계획 ID를 붙인다. 하루 우회 상한, 구간 여유 시간, 같은 매장 묶음을 지킨다. " +
        "segments는 build_day_route 결과, stores는 카카오맵 검색 결과를 넣는다.",
      inputSchema: z.object({
        dataset: DatasetSchema,
        today: TodaySchema,
        gifts: z.array(RawGiftSchema).optional(),
        segments: z.array(SegmentSchema).optional(),
        stores: z.array(StoreSchema).optional(),
        settings: SettingsSchema
      }),
      annotations: READ_ONLY
    },
    async (args) => {
      const demo = args.dataset ? demoData(args.dataset) : undefined;
      const today = args.today ?? demo?.today;
      const gifts = args.gifts ?? demo?.gifts;
      const stores = (args.stores as Store[] | undefined) ?? demo?.stores;
      const segments = args.segments
        ? asSegments(args.segments)
        : demo
          ? buildDayRoutes({ ...demo, days: 7, settings: resolveSettings(args.dataset, args.settings) }).segments
          : undefined;
      if (!today || !gifts || !stores || !segments) {
        throw new Error('today, gifts, segments(build_day_route 결과), stores(카카오맵 매장)가 모두 필요합니다. 시연만 하려면 dataset: "demo"를 넣으세요.');
      }
      const input = { today, gifts, stores };
      const settings = resolveSettings(args.dataset, args.settings);
      const norm = normalizeGifts(input.gifts, input.today);
      const opt = optimizeDetours(norm.gifts, segments, input.stores, settings);
      const planId = await planIdOf({
        today: input.today,
        settings,
        gifts: norm.gifts,
        segments: [...segments].sort((a, b) => a.id.localeCompare(b.id)),
        stores: [...input.stores].sort((a, b) => a.id.localeCompare(b.id))
      });
      const lines = [`배정 ${opt.visits.length}건, 하루 최대 우회 ${opt.maxDailyDetour}분, 남은 교환권 ${opt.unassigned.length}장. 계획 ID ${planId}`];
      for (const v of opt.visits) lines.push(`- ${v.weekday} ${shortDate(v.date)} ${v.time} ${v.label} (${v.store.name}) · ${v.product} · +${v.detourMinutes}분`);
      return reply(lines.join("\n"), { planId, ...opt, calendarDrafts: calendarDrafts(opt.visits, planId, settings.dwellMinutes) });
    }
  );

  server.registerTool(
    "settle_unusable",
    {
      title: "소진 불가 처리",
      description:
        "F6. 일정에 끼울 수 없는 교환권마다 연장 → 쇼핑 포인트 전환(100%) → 현금 환불(5만 원 이하 90%, 초과 95%) 순서로 손해가 가장 적은 방법과 돌려받는 금액을 계산한다. " +
        "gifts에는 optimize_detours의 unassigned를 넣는다.",
      inputSchema: z.object({
        dataset: DatasetSchema,
        gifts: z.array(RawGiftSchema).optional(),
        today: TodaySchema
      }),
      annotations: READ_ONLY
    },
    async ({ dataset, gifts, today }) => {
      let settlements;
      if (gifts) {
        const day = today ?? (dataset ? demoData(dataset).today : undefined);
        if (!day) throw new Error("today가 필요합니다. 톡캘린더 GetCurrentTime의 날짜를 넣으세요.");
        const norm = normalizeGifts(gifts, day);
        settlements = settleUnusable([...norm.gifts, ...norm.expired]);
      } else if (dataset) {
        settlements = (await runPlan(resolvePlanInput({ dataset }))).settlements;
      } else {
        throw new Error('gifts가 필요합니다. optimize_detours 결과의 unassigned를 넣거나, 시연은 dataset: "demo"를 넣으세요.');
      }
      const text = settlements.length ? settlements.map((s) => s.message).join("\n") : "따로 처리할 교환권이 없어요.";
      return reply(text, { settlements });
    }
  );

  server.registerTool(
    "search_places",
    {
      title: "장소 찾기",
      description:
        "장소 이름으로 후보(이름·주소·좌표·출처)를 찾는다. TMAP 키가 있으면 TMAP POI 검색, 없으면 서울 주요 역·학교 데모 목록(좌표는 근사치). " +
        "'홍대'처럼 여러 곳(홍대입구역, 홍익대학교)을 가리키면 후보를 모두 돌려주므로 사용자에게 고르게 한다. 고른 후보의 id·name·lat·lng를 plan_day_route에 그대로 넣는다.",
      inputSchema: z.object({
        query: z.string().min(1).max(60).describe("장소 이름"),
        near: z.object({ lat: z.number(), lng: z.number() }).optional().describe("이 근처를 우선"),
        limit: z.number().int().min(1).max(10).default(5)
      }),
      annotations: SEARCH_TOOL
    },
    async ({ query, near, limit }) => {
      const key = ctx.env.TMAP_APP_KEY?.trim();
      try {
        const r = await searchPlaces(query, { limit, ...(near ? { near } : {}), ...(key ? { tmapAppKey: key } : {}), ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
        const lines = r.candidates.length
          ? [`'${query}' 후보 ${r.candidates.length}곳 (출처: ${r.source.label})`, ...r.candidates.map((c) => `- ${c.name}${c.address ? ` · ${c.address}` : ""} (${c.matchedBy})`)]
          : [`'${query}'을(를) 찾지 못했어요. 다른 이름이나 좌표로 알려 주세요. (출처: ${r.source.label})`];
        return reply(lines.join("\n"), { query, candidates: r.candidates, source: r.source });
      } catch (e) {
        if (e instanceof RoutingError) return errorReply(`장소 검색에 실패했어요: ${e.message}`, { error: e.code, message: e.message });
        throw e;
      }
    }
  );

  server.registerTool(
    "plan_day_route",
    {
      title: "하루 경로 + 쿠폰 경유",
      description:
        "현재 위치에서 출발해 정해진 장소들을 순서대로 들르고 마지막 장소에서 끝나는 하루 경로를 계산하고, 추가 이동 허용 시간 안에서 쿠폰 쓸 매장 경유를 넣는다. " +
        "직행과 경유를 같은 길찾기 방식으로 비교하고, 경유를 넣은 뒤 전체 일정(도착 제한·출발 시각·영업시간)을 다시 검사한다. 원래 일정이 이미 불가능하면 status: base_infeasible로 먼저 알린다. " +
        "빠진 시각·장소, 여러 곳을 가리키는 장소 이름은 status: needs_input과 질문으로 돌려준다(추측하지 않음). " +
        "summary의 '탈 노선'(타고 내리고 환승하는 역)을 그대로 보여 준다. summary 끝에 [지도에서 보기] 링크가 있으면 사용자에게 꼭 보여 주고(24시간 뒤 만료), 없으면 지도 링크를 지어내지 않는다. " +
        "예: {\"dataset\":\"demo_day\",\"date\":\"2026-12-10\",\"departAt\":\"12:10\",\"origin\":{\"query\":\"판교역\"},\"stops\":[{\"place\":{\"query\":\"홍익대학교\"},\"label\":\"수업\",\"arriveBy\":\"13:00\",\"leaveAt\":\"15:00\"},{\"place\":{\"query\":\"강남역\"},\"label\":\"친구 약속\",\"arriveBy\":\"16:30\"}]}",
      inputSchema: z.object(PlanDayArgs),
      annotations: DAY_TOOL
    },
    async (args) => {
      try {
        const r = await runDayPlan(args, ctx);
        if (r.status === "needs_input") return reply(r.summary, r as unknown as Record<string, unknown>);
        return reply(r.summary, {
          status: r.plan.status,
          mapUrl: r.mapUrl,
          expiresAt: r.expiresAt,
          storage: r.storage,
          warnings: r.warnings,
          plan: r.plan
        });
      } catch (e) {
        if (e instanceof RoutingError) {
          return errorReply(`경로를 계산하지 못했어요(${e.code}): ${e.message} 결과를 지어내지 않고 여기서 멈춥니다.`, { error: e.code, message: e.message });
        }
        throw e;
      }
    }
  );

  return server;
}
