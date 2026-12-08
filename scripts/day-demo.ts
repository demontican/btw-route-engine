/** 로컬에서 plan_day_route 예시를 실행해 요약을 출력한다(외부 API 호출 없음). npx tsx scripts/day-demo.ts */
import { runDayPlan } from "../src/day/service.js";

const args = {
  dataset: "demo_day" as const,
  date: "2026-12-10",
  departAt: "12:10",
  origin: { query: "판교역" },
  stops: [
    { place: { query: "홍익대학교" }, label: "수업", arriveBy: "14:00", leaveAt: "15:00" },
    { place: { query: "강남역" }, label: "친구 약속", arriveBy: "16:30" }
  ],
  mode: "auto" as const,
  routing: "estimate" as const
};
const r = await runDayPlan(args, { env: {}, origin: "http://localhost:8787" });
console.log(r.summary);
if (r.status === "planned") console.log("\nchosen:", r.plan.chosen.map((c) => `${c.couponId}@${c.store.id} leg${c.legIndex} +${c.extraTravelMinutes}`), "\nrejected:", r.plan.rejected.length, "\nstatus:", r.plan.status);
