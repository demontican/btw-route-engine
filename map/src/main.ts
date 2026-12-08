/**
 * 지도 페이지: ?plan=<토큰>으로 저장된 계획을 불러와 지도(실제 지리) 또는 약식 노선도와 목록을 함께 보여 준다.
 * 두 보기는 같은 계획·같은 선택 상태를 쓴다. URL에는 토큰 말고 아무것도 넣지 않는다.
 * 외부로 나가는 요청은 배경 지도 타일(OpenFreeMap)뿐이고, 계획 데이터는 보내지 않는다.
 */
import "./style.css";
import type { ChosenStop, DataOrigin, DayPlan, Source } from "../../src/day/types";
import { buildModel, hhmm, isTrivialWalk, positionAt, type Model, type Seg } from "./model";
import type { GeoMap } from "./geomap";
import { Schematic } from "./schematic";

type Loaded = { plan: DayPlan; expiresAt: string };
type View = "map" | "schematic";
type Tab = "coupons" | "route" | "info";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const app = $("app");
const stateEl = $("state");
const content = $("content");
const statusEl = $("status");
const player = $("player");
const playBtn = $<HTMLButtonElement>("playBtn");
const scrub = $<HTMLInputElement>("scrub");
const clock = $<HTMLOutputElement>("clock");
const handle = $<HTMLButtonElement>("sheetHandle");

const token = new URLSearchParams(location.search).get("plan") ?? "";

/** 화면 상태 하나. 보기를 바꿔도 계획·선택·재생 위치는 그대로다. */
const S = {
  data: undefined as Loaded | undefined,
  model: undefined as Model | undefined,
  view: "map" as View,
  tab: "coupons" as Tab,
  selected: null as string | null,
  t: 0,
  playing: false,
  busy: false,
  baseMapOk: true,
  baseMapMsg: ""
};
let geo: GeoMap | undefined;
let schem: Schematic | undefined;

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const WEEK = ["일", "월", "화", "수", "목", "금", "토"];
const dayLabel = (d: string) => `${Number(d.slice(5, 7))}월 ${Number(d.slice(8, 10))}일 (${WEEK[new Date(`${d}T00:00:00Z`).getUTCDay()]})`;
const kst = (iso: string) => {
  const d = new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString();
  return `${md(d.slice(0, 10))} ${d.slice(11, 16)}`;
};
const stn = (n: string) => (n.endsWith("역") ? n : `${n}역`);
const mins = (m: number) => `${Math.max(1, Math.round(m))}분`;
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const ORIGIN_LABEL: Record<DataOrigin, string> = {
  user: "사용자 입력",
  demo: "데모 데이터(가상 브랜드)",
  demo_gazetteer: "내장 장소 목록 · 좌표 근사",
  tmap: "TMAP 실제 응답",
  line_data: "공개 노선 데이터 근사",
  estimate: "직선거리 추정",
  server_clock: "서버 시각"
};
const srcChip = (s: Source) => `<span class="chip chip-${esc(s.origin)}">${esc(ORIGIN_LABEL[s.origin] ?? s.origin)}</span>`;

const ICON = {
  check: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  info: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 7.2v4M8 4.8v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  warn: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2l6.3 11H1.7z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 6.5v3.2M8 11.4v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  walk: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="9" cy="2.8" r="1.5" fill="currentColor"/><path d="M8.6 5.5L6.4 8.6l2 1.6.6 4M8.6 5.5l1.8 2.4 2 .6M6.4 8.6L5 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  ticket: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16v3a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>'
};

/* ---------- 불러오기 ---------- */

function showState(kind: "loading" | "empty" | "error", title: string, body = "", retry = false) {
  app.className = `is-${kind} view-${S.view}`;
  content.hidden = true;
  stateEl.hidden = false;
  stateEl.innerHTML =
    (kind === "loading" ? '<div class="spinner" aria-hidden="true"></div>' : `<span class="state-icon">${ICON.warn}</span>`) +
    `<p class="state-title">${esc(title)}</p>${body ? `<p class="state-body">${esc(body)}</p>` : ""}` +
    (retry ? '<button type="button" class="btn btn-primary" id="retryBtn">다시 시도</button>' : "");
  if (retry) $("retryBtn").addEventListener("click", load);
  statusEl.innerHTML = kind === "loading" ? "" : `<span class="badge badge-fail">${ICON.warn}<span>${esc(title)}</span></span>`;
}

async function load() {
  if (!token) {
    showState("empty", "열 계획이 없어요", "에이전트가 준 '지도에서 보기' 링크로 열어 주세요. 링크에는 계획을 찾는 열쇠(토큰)만 들어 있어요.");
    return;
  }
  if (!/^[A-Za-z0-9_-]{22}$/.test(token)) {
    showState("error", "링크가 올바르지 않아요", "주소가 잘렸는지 확인하고 에이전트가 준 링크를 다시 열어 주세요.");
    return;
  }
  showState("loading", "계획을 불러오는 중…");
  try {
    const res = await fetch(`/api/plans/${token}`, { headers: { accept: "application/json" }, cache: "no-store" });
    if (res.status === 404) {
      showState("error", "링크가 만료됐거나 없는 계획이에요", "지도 링크는 만든 뒤 24시간 동안만 열려요. 에이전트에게 경로를 다시 짜 달라고 하세요.");
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    S.data = (await res.json()) as Loaded;
    render(true);
  } catch {
    showState("error", "계획을 불러오지 못했어요", "인터넷 연결을 확인하고 다시 시도해 주세요. 경로를 지어내 보여 주지 않아요.", true);
  }
}

async function recompute(excludeStoreIds: string[], message: string) {
  if (!S.data || S.busy) return;
  S.busy = true;
  app.classList.add("is-busy");
  setNotice("경로와 도착 시각을 다시 계산하는 중…");
  const before = S.data.plan.plannedTimeline.filter((e) => e.kind === "stop").map((e) => `${e.name} ${e.arrive}`);
  try {
    const res = await fetch(`/api/plans/${token}/recompute`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ excludeStoreIds })
    });
    const body = (await res.json().catch(() => ({}))) as Partial<Loaded> & { message?: string };
    if (!res.ok || !body.plan) throw new Error(body.message ?? `HTTP ${res.status}`);
    S.data = { plan: body.plan, expiresAt: body.expiresAt ?? S.data.expiresAt };
    S.selected = null;
    render(false);
    const after = S.data.plan.plannedTimeline.filter((e) => e.kind === "stop").map((e) => `${e.name} ${e.arrive}`);
    const changed = after.filter((a, i) => a !== before[i]);
    setNotice(`${message} ${changed.length ? `도착 시각이 바뀌었어요: ${changed.join(", ")}` : "도착 시각은 그대로예요."}`);
  } catch (e) {
    setNotice(`다시 계산하지 못했어요: ${(e as Error).message}. 기존 계획은 그대로예요.`, true);
  } finally {
    S.busy = false;
    app.classList.remove("is-busy");
  }
}

function setNotice(text: string, error = false) {
  const n = document.getElementById("notice");
  if (!n) return;
  n.textContent = text;
  n.className = error ? "notice error" : "notice";
  n.hidden = !text;
}

/* ---------- 위: 일정 막대 / 지도 위 데이터 상태 ---------- */

function renderRouteBar(plan: DayPlan) {
  $("rbDate").textContent = dayLabel(plan.date);
  const tl = new Map(plan.plannedTimeline.map((e) => [e.placeId, e]));
  const steps = [
    `<li><button type="button" data-place="${esc(plan.origin.id)}"><span class="rb-k">출발</span><b>${esc(plan.origin.name)}</b><span class="rb-t">${esc(tl.get(plan.origin.id)?.depart ?? "")}</span></button></li>`,
    ...plan.stops.map((s) => {
      const e = tl.get(s.place.id);
      const late = e?.onTime === false;
      return `<li><button type="button" data-place="${esc(s.place.id)}"><span class="rb-k">${esc(s.label ?? `${s.order}번째`)}</span><b>${esc(s.place.name)}</b><span class="rb-t${late ? " late" : ""}">${esc(e?.arrive ?? "")}${s.arriveBy ? ` <small>/ ${esc(s.arriveBy)}까지</small>` : ""}${late ? ` <small>${e?.lateMinutes}분 늦음</small>` : ""}</span></button></li>`;
    })
  ];
  $("rbSteps").innerHTML = steps.join('<li class="rb-arrow" aria-hidden="true">›</li>');
  $("rbSteps").querySelectorAll<HTMLButtonElement>("[data-place]").forEach((b) => b.addEventListener("click", () => focusPlace(b.dataset.place!)));
}

function renderStatus(plan: DayPlan) {
  const r = plan.sources.routing.origin;
  const out: string[] = [];
  if (r === "tmap") out.push(`<span class="badge badge-real">${ICON.check}<span>실제 경로 · TMAP</span></span>`);
  else if (r === "line_data") out.push(`<button type="button" class="badge badge-approx" data-info>${ICON.info}<span>노선 데이터 근사 경로 · 시간은 가정치</span></button>`);
  else out.push(`<button type="button" class="badge badge-est" data-info>${ICON.warn}<span>직선 추정 · 실제 경로 아님</span></button>`);
  const demo = [...plan.coupons, ...plan.stores].some((x) => x.source.origin === "demo");
  if (demo) out.push(`<button type="button" class="badge badge-demo" data-info>${ICON.ticket}<span>데모 쿠폰·매장</span></button>`);
  if (!S.baseMapOk) out.push(`<span class="badge badge-fail">${ICON.warn}<span>${esc(S.baseMapMsg || "배경 지도 못 불러옴")}</span></span>`);
  if (S.view === "schematic") out.push(`<span class="badge badge-plain">약식 노선도 · 거리·방향은 실제와 달라요</span>`);
  statusEl.innerHTML = out.join("");
  statusEl.querySelectorAll("[data-info]").forEach((b) => b.addEventListener("click", () => { setTab("info"); openSheet(true, "full"); }));
  updateInset();
}

/* ---------- 목록: 쿠폰 ---------- */

function reasonOf(c: ChosenStop, plan: DayPlan) {
  const base = plan.baseLegs.find((l) => l.index === c.legIndex);
  const parts = [`${base ? `${base.fromName} → ${base.toName} 가는 길` : "이동 중"}에 들러 이동이 ${c.extraTravelMinutes}분 늘어요`];
  if (c.daysLeft <= 3) parts.push(c.daysLeft === 0 ? "오늘 만료라 먼저 골랐어요" : `만료가 ${c.daysLeft}일 남아 먼저 골랐어요`);
  else parts.push(`${won(c.amount)} 쿠폰이고 허용한 추가 이동 ${plan.settings.maxExtraMinutes}분 안이에요`);
  return parts.join(" · ");
}

function couponCard(c: ChosenStop, plan: DayPlan) {
  const same = plan.chosen.filter((x) => x.store.id === c.store.id);
  const lead = same[0] === c;
  const d = c.daysLeft === 0 ? "오늘 만료" : `D-${c.daysLeft}`;
  const sel = S.selected === c.store.id;
  const warn = c.unverified.length
    ? `<ul class="unverified">${c.unverified.map((u) => `<li>${ICON.warn}<span>${esc(u)}</span></li>`).join("")}</ul>`
    : "";
  return `
  <li class="card${sel ? " selected" : ""}" data-store="${esc(c.store.id)}">
    <button type="button" class="card-main" data-select="${esc(c.store.id)}" aria-pressed="${sel}">
      <span class="card-top"><span class="brand">${esc(c.brand)}</span><span class="dday${c.daysLeft <= 1 ? " urgent" : ""}">${esc(d)} · ${esc(md(c.expiresOn))}까지</span></span>
      <span class="product">${esc(c.product)}<span class="amount">${esc(won(c.amount))}</span></span>
      <span class="where">${ICON.ticket}<span>${esc(c.store.name)}</span></span>
      <span class="facts">
        <span><small>방문</small><b>${esc(c.arriveStore)}–${esc(c.leaveStore)}</b></span>
        <span><small>추가 이동</small><b>+${c.extraTravelMinutes}분</b></span>
        <span><small>머무는 시간</small><b>${c.dwellMinutes}분</b></span>
      </span>
      <span class="why"><b>추천 이유</b> ${esc(reasonOf(c, plan))}</span>
      ${!lead ? '<span class="bundle">같은 매장에서 함께 사용 · 추가 이동 없음</span>' : ""}
      ${c.conditions ? `<span class="cond">사용 조건: ${esc(c.conditions)}</span>` : ""}
    </button>
    ${warn}
    ${lead ? `<button type="button" class="btn btn-line" data-exclude="${esc(c.store.id)}">이 매장 빼고 다시 계산</button>` : ""}
  </li>`;
}

function unusedList(plan: DayPlan) {
  const chosenIds = new Set(plan.chosen.map((c) => c.couponId));
  const rows = plan.coupons
    .filter((c) => !chosenIds.has(c.id))
    .map((c) => {
      let why: string;
      if (!c.usableOnDate) why = `${md(c.expiresOn)}에 만료돼 이 날짜에 못 써요`;
      else if (plan.status === "base_infeasible") why = "원래 일정부터 빠듯해서 경유를 계산하지 않았어요";
      else {
        const r = plan.rejected.find((x) => x.couponId === c.id);
        why = r ? r.reasons[0] : "경로 1.5km 안에 이 브랜드 매장 후보가 없어요";
      }
      return `<li><span class="u-name">${esc(c.product)} <small>${esc(c.brand)}</small></span><span class="u-why">${esc(why)}</span></li>`;
    });
  return rows.length ? `<section class="sec"><h3>이번에 못 쓰는 쿠폰 <small>${rows.length}</small></h3><ul class="unused">${rows.join("")}</ul></section>` : "";
}

function couponsTab(plan: DayPlan) {
  const t = plan.totals;
  const infeasible = plan.status === "base_infeasible";
  const excluded = plan.stores.filter((s) => plan.excludedStoreIds.includes(s.id));
  const last = plan.plannedTimeline[plan.plannedTimeline.length - 1];
  return `
    ${
      infeasible
        ? `<div class="callout danger">${ICON.warn}<div><b>원래 일정부터 시간 안에 가기 어려워요.</b><ul>${plan.conflicts.map((c) => `<li>${esc(c)}</li>`).join("")}</ul><p>쿠폰 경유는 넣지 않았어요.</p></div></div>`
        : `<div class="summary">
            <div><small>쿠폰</small><b>${plan.chosen.length}장</b></div>
            <div><small>추가 이동</small><b>+${t.extraTravelMinutes}분</b><small class="sub">허용 ${plan.settings.maxExtraMinutes}분</small></div>
            <div><small>총 이동</small><b>${t.plannedTravelMinutes}분</b><small class="sub">원래 ${t.baseTravelMinutes}분</small></div>
            <div><small>도착</small><b>${esc(last?.arrive ?? "")}</b></div>
          </div>`
    }
    ${!infeasible && plan.conflicts.length ? `<div class="callout danger">${ICON.warn}<ul>${plan.conflicts.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : ""}
    <p id="notice" class="notice" hidden role="status" aria-live="polite"></p>
    ${
      plan.chosen.length
        ? `<section class="sec"><h3>가는 길에 쓸 쿠폰</h3><ul class="cards">${plan.chosen.map((c) => couponCard(c, plan)).join("")}</ul></section>`
        : !infeasible
          ? `<section class="sec empty"><p>이 경로에서는 허용한 추가 이동(${plan.settings.maxExtraMinutes}분) 안에 들를 쿠폰 매장이 없어요.</p></section>`
          : ""
    }
    ${
      excluded.length
        ? `<section class="sec"><h3>뺀 매장</h3><ul class="excluded">${excluded
            .map((s) => `<li><span>${esc(s.name)}</span><button type="button" class="btn btn-line sm" data-include="${esc(s.id)}">다시 넣기</button></li>`)
            .join("")}</ul></section>`
        : ""
    }
    ${unusedList(plan)}`;
}

/* ---------- 목록: 이동 경로(구간별) ---------- */

function timeTag(s: Seg) {
  if (s.timeKind === "provider") return "";
  if (s.timeKind === "data") return '<span class="tk tk-data">환승 데이터</span>';
  if (s.timeKind === "assumed") return '<span class="tk tk-assumed">가정치</span>';
  return '<span class="tk tk-est">추정</span>';
}

function routeTab(plan: DayPlan, m: Model) {
  const tl = new Map(plan.plannedTimeline.map((e) => [e.placeId, e]));
  const rows: string[] = [];
  const o = tl.get(plan.origin.id);
  rows.push(
    `<li class="rt-place"><button type="button" data-place="${esc(plan.origin.id)}"><span class="rt-time">${esc(o?.depart ?? "")}</span><span class="rt-dot" aria-hidden="true">출</span><span class="rt-body"><small>출발</small><b>${esc(plan.origin.name)}</b></span></button></li>`
  );
  let lastLegKey = "";
  for (const s of m.segs) {
    const legKey = `${s.legIndex}-${s.legPart}`;
    if (legKey !== lastLegKey && lastLegKey) {
      const leg = plan.plannedLegs.find((l) => `${l.index}-${l.part}` === lastLegKey)!;
      rows.push(arrivalRow(plan, leg.toId));
    }
    lastLegKey = legKey;
    if (isTrivialWalk(s)) continue;
    if (s.kind === "ride") {
      const n = s.stops.length - 1;
      rows.push(`<li class="rt-seg rt-ride" style="--c:${esc(s.color)}">
        <span class="rt-time">${hhmm(s.start)}</span><span class="rt-bar" aria-hidden="true"></span>
        <div class="rt-body">
          <span class="line-chip" style="background:${esc(s.color)}">${esc(s.name)}</span>
          <b>${esc(stn(s.stops[0]?.name ?? s.from.name))} 승차 → ${esc(stn(s.stops[n]?.name ?? s.to.name))} 하차</b>
          <span class="rt-meta">${n}개 역 · ${mins(s.end - s.start)} ${timeTag(s)}</span>
          ${n > 1 ? `<details><summary>지나는 역 ${n - 1}곳</summary><ol class="stops">${s.stops.map((p) => `<li>${esc(p.name)}</li>`).join("")}</ol></details>` : ""}
          ${s.timeNote ? `<span class="rt-note">${esc(s.timeNote)}</span>` : ""}
        </div></li>`);
    } else if (s.kind === "transfer") {
      rows.push(`<li class="rt-seg rt-transfer"><span class="rt-time">${hhmm(s.start)}</span><span class="rt-bar" aria-hidden="true"></span>
        <div class="rt-body"><b>${esc(stn(s.from.name))}에서 갈아타기</b><span class="rt-meta">${esc(s.name)} · ${mins(s.end - s.start)} ${timeTag(s)}</span>${s.timeNote ? `<span class="rt-note">${esc(s.timeNote)}</span>` : ""}</div></li>`);
    } else {
      const label = s.kind === "estimate" ? "대중교통(직선 추정)" : s.walkKind === "access" ? `${stn(s.to.name)}까지 걷기` : `${s.to.name}까지 걷기`;
      rows.push(`<li class="rt-seg rt-walk${s.kind === "estimate" ? " rt-est" : ""}"><span class="rt-time">${hhmm(s.start)}</span><span class="rt-bar" aria-hidden="true"></span>
        <div class="rt-body"><b>${s.kind === "walk" ? ICON.walk : ""}${esc(label)}</b><span class="rt-meta">${mins(s.end - s.start)} · ${Math.round(s.meters)}m ${timeTag(s)}</span>${s.geometryKind === "straight_estimate" ? '<span class="rt-note">지도에는 직선으로 표시(실제 걷는 길 아님)</span>' : ""}</div></li>`);
    }
  }
  if (lastLegKey) {
    const leg = plan.plannedLegs.find((l) => `${l.index}-${l.part}` === lastLegKey)!;
    rows.push(arrivalRow(plan, leg.toId));
  }
  return `<p class="hint">${esc(m.geometryLabel)}</p><ol class="rt">${rows.join("")}</ol>`;
}

function arrivalRow(plan: DayPlan, id: string) {
  const e = plan.plannedTimeline.find((x) => x.placeId === id);
  if (!e) return "";
  if (e.kind === "coupon_store") {
    const cs = plan.chosen.filter((c) => c.store.id === id);
    return `<li class="rt-place rt-store${S.selected === id ? " selected" : ""}" data-store="${esc(id)}"><button type="button" data-select="${esc(id)}"><span class="rt-time">${esc(e.arrive ?? "")}</span><span class="rt-dot" aria-hidden="true">${ICON.ticket}</span><span class="rt-body"><small>쿠폰 매장 · ${esc(e.arrive)}–${esc(e.depart)}</small><b>${esc(e.name)}</b><span class="rt-meta">${cs.map((c) => esc(c.product)).join(", ")}</span></span></button></li>`;
  }
  const stop = plan.stops.find((s) => s.place.id === id);
  const late = e.onTime === false;
  const extra = `${e.arriveBy ? `<span class="rt-meta${late ? " late" : ""}">${late ? `${e.lateMinutes}분 늦음 · ` : ""}${esc(e.arriveBy)}까지 도착</span>` : ""}${e.depart ? `<span class="rt-meta">${esc(e.depart)} 출발</span>` : ""}`;
  return `<li class="rt-place"><button type="button" data-place="${esc(id)}"><span class="rt-time">${esc(e.arrive ?? "")}</span><span class="rt-dot" aria-hidden="true">${stop?.order ?? ""}</span><span class="rt-body"><small>${esc(stop?.label ?? "도착")}</small><b>${esc(e.name)}</b>${extra}</span></button></li>`;
}

/* ---------- 목록: 출처·가정 ---------- */

function infoTab(plan: DayPlan, expiresAt: string, m: Model) {
  const rows: string[] = [];
  rows.push(`<li><span>출발 시각</span>${srcChip(plan.sources.departAt)}</li>`);
  rows.push(`<li><span>출발지 · ${esc(plan.origin.name)}</span>${srcChip(plan.origin.source)}</li>`);
  for (const s of plan.stops) rows.push(`<li><span>${esc(s.label ?? s.place.name)} · ${esc(s.place.name)}</span>${srcChip(s.place.source)}</li>`);
  const byOrigin = (items: { source: Source }[]) => [...new Map(items.map((i) => [i.source.origin, i.source])).values()].map(srcChip).join(" ");
  if (plan.coupons.length) rows.push(`<li><span>쿠폰 ${plan.coupons.length}장</span>${byOrigin(plan.coupons)}</li>`);
  if (plan.stores.length) rows.push(`<li><span>매장 ${plan.stores.length}곳</span>${byOrigin(plan.stores)}</li>`);
  const r = plan.sources.routing;
  rows.push(`<li><span>경로·시간 · ${esc(r.label)}${r.fetchedAt ? ` (${esc(kst(r.fetchedAt))} 조회)` : ""}</span>${srcChip(r)}</li>`);
  rows.push(`<li><span>배경 지도 · OpenFreeMap 벡터 타일(OpenStreetMap 데이터, 외부 서버)</span><span class="chip chip-${S.baseMapOk ? "plain" : "fail"}">${S.baseMapOk ? "불러옴" : "불러오지 못함"}</span></li>`);
  const notes = plan.needsConfirmation.map((n) => `<li>${esc(n)}</li>`).join("");
  const assume = plan.assumptions.map((n) => `<li>${esc(n)}</li>`).join("");
  return `
  <section class="sec"><h3>지도 보는 법</h3><ul class="legend">
    <li><i class="lg lg-ride"></i>지하철(노선색 + 노선 이름표)</li>
    <li><i class="lg lg-walk"></i>도보·환승 통로(점선)</li>
    ${m.routing === "estimate" ? '<li><i class="lg lg-est"></i>대중교통 직선 추정(실제 경로 아님)</li>' : ""}
    <li><i class="lg lg-store">${ICON.ticket}</i>들를 쿠폰 매장</li>
  </ul><p class="fine">${esc(m.geometryLabel)}. 노선도 보기는 역 순서와 환승만 맞춘 약식 그림이에요.</p></section>
  ${notes ? `<section class="sec"><h3>확인이 필요한 것</h3><ul class="notes">${notes}</ul></section>` : ""}
  ${assume ? `<section class="sec"><h3>가정</h3><ul class="notes">${assume}</ul></section>` : ""}
  <section class="sec"><h3>데이터 출처</h3><ul class="sources">${rows.join("")}</ul>
  <p class="fine">${esc(plan.sources.routingNote)}</p>
  <p class="fine">계획 ID ${esc(plan.planId)} · 이 링크는 ${esc(kst(expiresAt))}까지 열려요.</p></section>`;
}

/* ---------- 그리기 ---------- */

function render(first: boolean) {
  if (!S.data) return;
  const { plan, expiresAt } = S.data;
  const m = buildModel(plan);
  S.model = m;
  app.className = `is-ready view-${S.view}`;
  stateEl.hidden = true;
  content.hidden = false;
  renderRouteBar(plan);
  renderStatus(plan);
  content.innerHTML = `
    <div class="tabs" role="tablist" aria-label="목록">
      <button type="button" role="tab" id="tab-coupons" aria-controls="tp-coupons" data-tab="coupons">쿠폰 <span class="count">${plan.chosen.length}</span></button>
      <button type="button" role="tab" id="tab-route" aria-controls="tp-route" data-tab="route">이동 경로</button>
      <button type="button" role="tab" id="tab-info" aria-controls="tp-info" data-tab="info">출처·가정</button>
    </div>
    <div class="tabpanel" role="tabpanel" id="tp-coupons" aria-labelledby="tab-coupons">${couponsTab(plan)}</div>
    <div class="tabpanel" role="tabpanel" id="tp-route" aria-labelledby="tab-route">${routeTab(plan, m)}</div>
    <div class="tabpanel" role="tabpanel" id="tp-info" aria-labelledby="tab-info">${infoTab(plan, expiresAt, m)}</div>`;
  bindPanel();
  setTab(S.tab);
  if (first) S.t = m.t0;
  S.t = Math.min(Math.max(S.t, m.t0), m.t1);
  player.hidden = m.segs.length === 0;
  updateInset();
  void geo?.setModel(m, { fit: first }).then(() => geo?.select(S.selected));
  schem?.setModel(m);
  schem?.select(S.selected);
  updatePlayback(false);
}

function bindPanel() {
  content.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab as Tab)));
  content.querySelector(".tabs")?.addEventListener("keydown", (e) => {
    const k = (e as KeyboardEvent).key;
    if (k !== "ArrowRight" && k !== "ArrowLeft") return;
    const order: Tab[] = ["coupons", "route", "info"];
    const next = order[(order.indexOf(S.tab) + (k === "ArrowRight" ? 1 : 2)) % 3];
    setTab(next);
    $(`tab-${next}`).focus();
  });
  content.querySelectorAll<HTMLButtonElement>("[data-select]").forEach((b) => b.addEventListener("click", () => selectStore(b.dataset.select!, "list")));
  content.querySelectorAll<HTMLButtonElement>("[data-place]").forEach((b) => b.addEventListener("click", () => focusPlace(b.dataset.place!)));
  content.querySelectorAll<HTMLButtonElement>("[data-exclude]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!S.data) return;
      const st = S.data.plan.stores.find((s) => s.id === b.dataset.exclude);
      void recompute([...S.data.plan.excludedStoreIds, b.dataset.exclude!], `${st?.name ?? "매장"}을(를) 빼고 다시 계산했어요.`);
    })
  );
  content.querySelectorAll<HTMLButtonElement>("[data-include]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!S.data) return;
      const st = S.data.plan.stores.find((s) => s.id === b.dataset.include);
      void recompute(S.data.plan.excludedStoreIds.filter((id) => id !== b.dataset.include), `${st?.name ?? "매장"}을(를) 다시 넣고 계산했어요.`);
    })
  );
}

function setTab(t: Tab) {
  S.tab = t;
  content.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((b) => {
    const on = b.dataset.tab === t;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  });
  content.querySelectorAll<HTMLElement>(".tabpanel").forEach((p) => (p.hidden = p.id !== `tp-${t}`));
}

/* ---------- 선택: 카드 ↔ 지도 표시 ---------- */

function selectStore(id: string | null, from: "list" | "map") {
  S.selected = id;
  content.querySelectorAll<HTMLElement>("[data-store]").forEach((c) => {
    const on = c.dataset.store === id;
    c.classList.toggle("selected", on);
    c.querySelector(".card-main")?.setAttribute("aria-pressed", String(on));
  });
  geo?.select(id);
  schem?.select(id);
  if (!id) return;
  if (from === "list") {
    openSheet(false); // 모바일: 지도가 보이게 시트를 접는다
    if (S.view === "map") void geo?.focusPlace(id);
  } else {
    setTab("coupons");
    const card = content.querySelector<HTMLElement>(`.card[data-store="${CSS.escape(id)}"]`);
    if (card) {
      openSheet(true);
      requestAnimationFrame(() => card.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "nearest" }));
    }
  }
}

function focusPlace(id: string) {
  openSheet(false);
  if (S.view === "map") void geo?.focusPlace(id);
}

/* ---------- 보기 전환 ---------- */

function setView(v: View) {
  S.view = v;
  app.classList.toggle("view-map", v === "map");
  app.classList.toggle("view-schematic", v === "schematic");
  $("map").hidden = v !== "map";
  $("schematic").hidden = v !== "schematic";
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.view === v)));
  $("fitBtn").hidden = v !== "map";
  if (v === "map") requestAnimationFrame(() => geo?.resize());
  if (v === "schematic") schem?.render();
  if (S.data) renderStatus(S.data.plan);
  updatePlayback(false);
}
document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view as View)));

/* ---------- 재생 ---------- */

let raf = 0;
let lastTs = 0;
/** 실제 1분 = 화면 0.12초(두 시간 남짓한 하루 경로가 15초 정도) */
const SPEED = 1 / 0.12;
function tick(ts: number) {
  if (!S.playing || !S.model) return;
  const dt = lastTs ? (ts - lastTs) / 1000 : 0;
  lastTs = ts;
  S.t += dt * SPEED;
  if (S.t >= S.model.t1) {
    S.t = S.model.t1;
    setPlaying(false);
  }
  updatePlayback(true);
  if (S.playing) raf = requestAnimationFrame(tick);
}
function setPlaying(on: boolean) {
  if (!S.model) return;
  if (on && S.t >= S.model.t1) S.t = S.model.t0;
  S.playing = on;
  app.classList.toggle("is-playing", on);
  playBtn.setAttribute("aria-label", on ? "일시정지" : "경로 재생");
  cancelAnimationFrame(raf);
  lastTs = 0;
  if (on) raf = requestAnimationFrame(tick);
}
function updatePlayback(follow: boolean) {
  const m = S.model;
  if (!m) return;
  const span = m.t1 - m.t0 || 1;
  scrub.value = String(Math.round(((S.t - m.t0) / span) * 1000));
  const pos = positionAt(m, S.t);
  const seg = pos?.seg;
  clock.textContent = `${hhmm(S.t)}${seg ? ` · ${seg.kind === "ride" ? seg.name : seg.kind === "transfer" ? "환승" : seg.kind === "estimate" ? "추정" : "도보"}` : ""}`;
  const started = S.t > m.t0 || S.playing;
  void geo?.setMover(started && pos ? pos : null, S.t, follow && S.view === "map");
  schem?.setMover(started ? S.t : null);
}
playBtn.addEventListener("click", () => setPlaying(!S.playing));
scrub.addEventListener("input", () => {
  if (!S.model) return;
  setPlaying(false);
  S.t = S.model.t0 + (Number(scrub.value) / 1000) * (S.model.t1 - S.model.t0);
  updatePlayback(false);
});
$("fitBtn").addEventListener("click", () => void geo?.fitAll());
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.selected) selectStore(null, "map");
});

/* ---------- 모바일 시트 ---------- */

const mobile = matchMedia("(max-width: 760px)");
function openSheet(open: boolean, size: "half" | "full" = "half") {
  if (!mobile.matches) return;
  app.classList.toggle("sheet-open", open);
  app.classList.toggle("sheet-full", open && size === "full");
  handle.setAttribute("aria-expanded", String(open));
  handle.querySelector(".sr")!.textContent = open ? "목록 접기" : "목록 펼치기";
  updateInset();
}
handle.addEventListener("click", () => openSheet(!app.classList.contains("sheet-open")));
mobile.addEventListener("change", () => openSheet(false));
new ResizeObserver(() => updateInset()).observe($("routebar"));

/** 모바일 시트가 화면에 보이는 높이(px). transform으로 움직이므로 상태에서 계산한다 */
function sheetVisible(): number {
  if (!mobile.matches) return 0;
  const vh = window.innerHeight;
  if (app.classList.contains("sheet-full")) return vh * 0.88;
  if (app.classList.contains("sheet-open")) return vh * 0.44;
  return 152;
}

/** 지도 맞춤 여백: 모바일은 위 일정 막대·아래 시트(접힌 높이)·조작 버튼을 피한다 */
function updateInset() {
  const rb = $("routebar").getBoundingClientRect();
  const root = document.documentElement.style;
  if (mobile.matches) {
    root.setProperty("--sheet-vis", `${Math.round(sheetVisible())}px`);
    root.setProperty("--rb-bottom", `${Math.round(rb.bottom + 6)}px`);
    const statusH = statusEl.getBoundingClientRect().height;
    root.setProperty("--map-top", `${Math.round(rb.bottom + statusH + 12)}px`);
    // 맞춤은 접힌 시트 기준: 선택 때문에 잠깐 펼친 시트에 맞춰 지도를 줄이지 않는다
    geo?.setPadding({ top: rb.bottom + statusH + 16, bottom: 152 + 112, left: 16, right: 16 });
  } else {
    root.setProperty("--sheet-vis", "0px");
    root.setProperty("--map-top", `${Math.round(statusEl.getBoundingClientRect().height + 16)}px`);
    geo?.setPadding({ top: statusEl.getBoundingClientRect().height + 28, bottom: 88, left: 24, right: 64 });
  }
}
window.addEventListener("resize", updateInset);

/* ---------- 시작 ---------- */

async function initViews() {
  schem = new Schematic($("schematic"), {
    onSelectStore: (id) => selectStore(id, "map"),
    onSelectPlace: (id) => focusPlace(id)
  });
  try {
    const probe = document.createElement("canvas");
    if (!(probe.getContext("webgl2") || probe.getContext("webgl"))) throw new Error("no webgl");
    const { GeoMap } = await import("./geomap");
    geo = new GeoMap($("map"), {
      onSelectStore: (id) => selectStore(id, "map"),
      onSelectPlace: (id) => focusPlace(id),
      onBaseMapStatus(ok, message) {
        S.baseMapOk = ok;
        S.baseMapMsg = message ?? "";
        if (S.data) renderStatus(S.data.plan);
      }
    });
  } catch {
    // WebGL이 없으면 노선도 보기로 연다(지도 흉내를 내지 않는다)
    S.baseMapOk = false;
    S.baseMapMsg = "이 기기에서는 지도를 그릴 수 없어 노선도로 보여 드려요";
    document.querySelector<HTMLButtonElement>('[data-view="map"]')!.disabled = true;
    setView("schematic");
  }
}

await initViews();
updateInset();
await load();
