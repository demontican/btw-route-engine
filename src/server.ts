/** btw-route-engine MCP 서버: 도구 5개를 등록한다. 모든 도구는 읽기 전용이고, 같은 입력이면 같은 결과를 낸다. */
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

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "btw-route-engine", version: ENGINE_VERSION },
    {
      instructions:
        "BTW 경유 계산 엔진. 받은 교환권을 일정 동선 위 경유지로 배정한다. 보통은 plan_week 하나로 충분하다. " +
        "시연·심사는 dataset: \"demo\"로 부르면 카카오 계정 없이 같은 결과가 나온다. " +
        "실계정은 선물하기 CheckGiftBox 결과(gifts), 톡캘린더 일정(events, 좌표 포함), 카카오맵에서 찾은 매장(stores), 집 좌표(home), 오늘 날짜(today)를 넣는다. " +
        "엔진 결과(배정·우회 분·계획 ID)는 바꾸지 말고 그대로 설명한다. 톡캘린더 등록·메시지 전송은 사용자가 확인한 뒤 calendarDrafts로 한다."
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

  return server;
}
