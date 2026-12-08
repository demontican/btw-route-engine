/**
 * 노선도 보기(약식). 계획 경로만 수평·수직·45도 선으로 펼쳐 그린다.
 * 역 순서·노선·환승·도보·쿠폰 매장 순서는 지도 보기와 같은 모델에서 오고, 거리·방향은 실제와 다르다.
 * 지도 위에 겹쳐 그리지 않는다(별도 화면).
 */
import type { Model, PlaceNode, Seg } from "./model";
import { hhmm, isTrivialWalk } from "./model";

type Role = "place" | "store" | "board" | "alight" | "transfer" | "mid";
interface Item {
  role: Role;
  name: string;
  t: number;
  place?: PlaceNode;
  lines: { name: string; color: string }[];
  sub?: string;
  x: number;
  y: number;
}
interface Link {
  kind: "ride" | "walk" | "estimate";
  color: string;
  label?: string;
  gap: number;
  pts: [number, number][];
}

export interface SchematicHandlers {
  onSelectStore(id: string): void;
  onSelectPlace(id: string): void;
}

const NS = "http://www.w3.org/2000/svg";
const LANE_H = 200;
const MARGIN_X = 44;
const TOP = 96;

function near(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  return Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lng - b.lng) < 1e-6;
}

function buildSequence(m: Model): { items: Item[]; links: Omit<Link, "pts">[] } {
  const items: Item[] = [];
  const links: Omit<Link, "pts">[] = [];
  const placeAt = (p: { lat: number; lng: number }) => m.places.find((x) => (x.kind !== "store" || m.chosenStoreIds.has(x.id)) && near(x, p));
  const push = (it: Omit<Item, "x" | "y">, link?: Omit<Link, "pts">) => {
    if (link) links.push(link);
    items.push({ ...it, x: 0, y: 0 });
  };
  const first = m.segs[0];
  if (!first) return { items, links };
  const op = placeAt(first.from);
  push({ role: "place", name: op?.name ?? first.from.name, t: first.start, place: op, lines: [] });
  for (let i = 0; i < m.segs.length; i++) {
    const s: Seg = m.segs[i];
    if (s.kind === "transfer") {
      const last = items[items.length - 1];
      last.role = "transfer";
      last.sub = `환승 ${Math.round(s.end - s.start)}분${s.timeKind === "data" ? "" : "(가정)"}`;
      continue;
    }
    if (s.kind === "ride") {
      const last = items[items.length - 1];
      const prevSeg = m.segs[i - 1];
      const merged = (last.role === "place" || last.role === "store") && prevSeg && isTrivialWalk(prevSeg);
      // 직전 항목이 이 노선 승차역이 아니면 승차역을 새로 둔다(장소 바로 앞 역이면 장소 점에 합친다)
      if (!merged && (last.role === "place" || last.role === "store" || last.name !== s.stops[0]?.name)) {
        push({ role: "board", name: s.stops[0]?.name ?? s.from.name, t: s.start, lines: [] }, { kind: "walk", color: "#5B6470", gap: 36 });
      }
      const board = items[items.length - 1];
      board.lines.push({ name: s.name, color: s.color });
      if (board.role === "place" || board.role === "store") board.sub = `${stn(s.stops[0]?.name ?? "")} 승차`;
      else if (board.role !== "transfer") board.role = "board";
      const n = s.stops.length - 1;
      s.stops.slice(1, -1).forEach((st, k) => {
        push({ role: "mid", name: st.name, t: s.start + ((s.end - s.start) * (k + 1)) / n, lines: [] }, { kind: "ride", color: s.color, gap: k === 0 ? 56 : 30 });
      });
      push(
        { role: "alight", name: s.stops[n]?.name ?? s.to.name, t: s.end, lines: [{ name: s.name, color: s.color }] },
        { kind: "ride", color: s.color, gap: n > 1 ? 56 : 132, label: n > 1 ? undefined : s.name }
      );
      continue;
    }
    // 도보·추정 구간: 끝이 장소·매장이면 그 장소, 역이면 다음 승차역(다음 구간에서 채운다)
    const dest = placeAt(s.to);
    const trivial = isTrivialWalk(s);
    const label = s.kind === "estimate" ? `대중교통 추정 ${Math.round(s.end - s.start)}분` : trivial ? undefined : `도보 ${Math.round(s.end - s.start)}분`;
    if (dest && trivial && items[items.length - 1].role === "alight") {
      // 역 바로 앞 장소: 하차역 점을 장소 점으로 바꾼다(이름 겹침 방지)
      const last = items[items.length - 1];
      Object.assign(last, { role: dest.kind === "store" ? "store" : "place", name: dest.name, place: dest, sub: `${stn(last.name)} 하차`, t: s.end });
    } else if (dest) {
      push(
        { role: dest.kind === "store" ? "store" : "place", name: dest.name, t: s.end, place: dest, lines: [] },
        { kind: s.kind === "estimate" ? "estimate" : "walk", color: s.color, gap: trivial ? 40 : 132, label }
      );
    } else if (trivial && (items[items.length - 1].role === "place" || items[items.length - 1].role === "store")) {
      // 장소 바로 앞 역: 다음 승차 구간이 장소 점에 붙는다
    } else {
      const next = m.segs[i + 1];
      push(
        { role: "board", name: next?.kind === "ride" ? next.stops[0]?.name ?? s.to.name : s.to.name, t: s.end, lines: [] },
        { kind: "walk", color: s.color, gap: trivial ? 40 : 132, label }
      );
    }
  }
  return { items, links };
}

export class Schematic {
  private svg: SVGSVGElement;
  private model?: Model;
  private items: Item[] = [];
  private links: Link[] = [];
  private selected: string | null = null;
  private moverEl?: SVGGElement;

  constructor(private host: HTMLElement, private h: SchematicHandlers) {
    this.svg = document.createElementNS(NS, "svg");
    this.svg.setAttribute("role", "img");
    this.svg.setAttribute("aria-label", "약식 노선도: 경로의 역 순서와 환승을 단순한 선으로 그린 그림. 같은 내용이 목록에도 있습니다.");
    host.appendChild(this.svg);
    new ResizeObserver(() => this.model && this.host.offsetParent && this.render()).observe(host);
  }

  setModel(m: Model) {
    this.model = m;
    this.render();
  }

  select(storeId: string | null) {
    this.selected = storeId;
    this.svg.querySelectorAll<SVGGElement>("[data-store]").forEach((g) => {
      const on = g.dataset.store === storeId;
      g.classList.toggle("is-selected", on);
      g.setAttribute("aria-pressed", String(on));
    });
  }

  render() {
    const m = this.model;
    if (!m) return;
    const W = Math.max(320, this.host.clientWidth);
    const { items, links } = buildSequence(m);
    // 뱀 모양 배치: 왼→오, 끝에서 45도로 꺾어 내려가 오→왼 …
    const minX = MARGIN_X, maxX = W - MARGIN_X;
    let x = minX, y = TOP, dir = 1;
    const outLinks: Link[] = [];
    items[0] && Object.assign(items[0], { x, y });
    for (let i = 1; i < items.length; i++) {
      const L = links[i - 1];
      const nx = x + dir * L.gap;
      const pts: [number, number][] = [[x, y]];
      if (nx > maxX || nx < minX) {
        // 꺾기: 가장자리까지 가서 45도 모서리로 한 줄 내려간 뒤 반대 방향
        const edge = dir > 0 ? maxX + 18 : minX - 18;
        const c = 18;
        pts.push([edge - dir * c, y], [edge, y + c], [edge, y + LANE_H - c], [edge - dir * c, y + LANE_H]);
        const rest = L.gap - Math.abs(edge - x);
        dir = -dir;
        y += LANE_H;
        x = edge + dir * Math.max(70, rest);
      } else x = nx;
      pts.push([x, y]);
      items[i].x = x;
      items[i].y = y;
      outLinks.push({ ...L, pts });
    }
    this.items = items;
    this.links = outLinks;
    const H = y + 140;
    this.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    this.svg.setAttribute("width", String(W));
    this.svg.setAttribute("height", String(H));
    this.svg.innerHTML = "";

    const g = (cls = "") => { const e = document.createElementNS(NS, "g"); if (cls) e.setAttribute("class", cls); return e; };
    const path = (d: [number, number][]) => "M" + d.map((p) => p.join(",")).join("L");
    const text = (s: string, x0: number, y0: number, cls: string, anchor = "start") => {
      const t = document.createElementNS(NS, "text");
      t.setAttribute("x", String(x0));
      t.setAttribute("y", String(y0));
      t.setAttribute("class", cls);
      t.setAttribute("text-anchor", anchor);
      t.textContent = s;
      return t;
    };

    const linkLayer = g("links");
    for (const L of outLinks) {
      if (L.kind === "ride") {
        const casing = document.createElementNS(NS, "path");
        casing.setAttribute("d", path(L.pts));
        casing.setAttribute("class", "sl-casing");
        linkLayer.appendChild(casing);
      }
      const p = document.createElementNS(NS, "path");
      p.setAttribute("d", path(L.pts));
      p.setAttribute("class", `sl sl-${L.kind}`);
      p.setAttribute("stroke", L.color);
      linkLayer.appendChild(p);
      if (L.label) {
        const a = L.pts[L.pts.length - 2], b = L.pts[L.pts.length - 1];
        if (a[1] === b[1]) linkLayer.appendChild(text(L.label, (a[0] + b[0]) / 2, b[1] - 12, `sl-label${L.kind === "ride" ? " ride" : ""}`, "middle"));
      }
    }
    this.svg.appendChild(linkLayer);

    const nodeLayer = g("nodes");
    items.forEach((it, i) => {
      const n = g(`sn sn-${it.role}`);
      n.setAttribute("transform", `translate(${it.x},${it.y})`);
      if (it.role === "mid") {
        const c = document.createElementNS(NS, "circle");
        c.setAttribute("r", "4");
        c.setAttribute("stroke", outLinks[i - 1]?.color ?? "#999");
        n.appendChild(c);
        const t = text(it.name, 4, -12, "sn-mid-label");
        t.setAttribute("transform", "rotate(-45 4 -12)");
        n.appendChild(t);
        nodeLayer.appendChild(n);
        return;
      }
      const isPlace = it.role === "place" || it.role === "store";
      const c = document.createElementNS(NS, "circle");
      c.setAttribute("r", isPlace ? "11" : "7.5");
      if (!isPlace) c.setAttribute("stroke", it.lines[0]?.color ?? "#1B1F24");
      n.appendChild(c);
      if (it.role === "transfer" && it.lines.length > 1) {
        const c2 = document.createElementNS(NS, "circle");
        c2.setAttribute("r", "3.5");
        c2.setAttribute("class", "sn-transfer-core");
        c2.setAttribute("fill", it.lines[1].color);
        n.appendChild(c2);
      }
      if (isPlace) {
        const tag = it.role === "store" ? "쿠" : it.place?.kind === "origin" ? "출" : String(it.place?.order ?? "");
        n.appendChild(text(tag, 0, 4.5, "sn-tag", "middle"));
      }
      // 아래 글자: 여러 줄(이름 · 시각 · 승하차), 이어서 노선 이름표
      const name = it.role === "store" ? it.name : it.place?.kind === "stop" ? `${it.place.label} · ${it.name}` : it.name;
      // 장소·매장 시각은 계획의 값(경로 바·카드와 같은 값)을 쓴다. 구간 합으로 다시 계산하면 반올림 차이로 1분 어긋날 수 있다.
      const timeTxt =
        it.role === "place"
          ? it.place?.kind === "origin"
            ? `${it.place.depart ?? hhmm(it.t)} 출발`
            : `${it.place?.arrive ?? hhmm(it.t)} 도착${it.place?.arriveBy ? ` · ${it.place.arriveBy}까지` : ""}`
          : it.role === "store"
            ? `${it.place?.arrive ?? hhmm(it.t)} 들르기`
            : it.role === "transfer"
              ? `${it.sub ?? "환승"}`
              : it.role === "board"
                ? `${hhmm(it.t)} 승차`
                : `${hhmm(it.t)} 하차`;
      const rows: [string, string][] =
        it.place?.kind === "stop"
          ? [[it.place.label, "sn-name"], [clip(it.name, 10), "sn-sub"], [timeTxt, `sn-time${it.place.onTime === false ? " late" : ""}`]]
          : [[clip(name, 10), "sn-name"], [timeTxt, "sn-time"]];
      if (isPlace && it.sub) rows.push([it.sub, "sn-sub"]);
      let ty = isPlace ? 32 : 26;
      for (const [txt, cls] of rows) { n.appendChild(text(txt, 0, ty, cls, "middle")); ty += 16; }
      const lineTags = it.role === "board" || isPlace ? it.lines : it.role === "transfer" ? it.lines.slice(1) : [];
      lineTags.forEach((l, k) => {
        const tg = g("sn-line");
        const w = Math.max(44, l.name.length * 12 + 14);
        tg.setAttribute("transform", `translate(${-w / 2},${ty - 8 + k * 24})`);
        const r = document.createElementNS(NS, "rect");
        r.setAttribute("width", String(w));
        r.setAttribute("height", "20");
        r.setAttribute("rx", "10");
        r.setAttribute("fill", l.color);
        tg.appendChild(r);
        tg.appendChild(text(l.name, w / 2, 14, "sn-line-text", "middle"));
        n.appendChild(tg);
      });
      if (it.place) {
        const id = it.place.id;
        n.setAttribute("tabindex", "0");
        n.setAttribute("role", "button");
        n.setAttribute("aria-label", `${name}, ${timeTxt}`);
        if (it.role === "store") n.dataset.store = id;
        const act = () => (it.role === "store" ? this.h.onSelectStore(id) : this.h.onSelectPlace(id));
        n.addEventListener("click", act);
        n.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
      }
      nodeLayer.appendChild(n);
    });
    this.svg.appendChild(nodeLayer);

    this.moverEl = g("smover");
    const mc = document.createElementNS(NS, "circle");
    mc.setAttribute("r", "7");
    this.moverEl.appendChild(mc);
    this.moverEl.style.display = "none";
    this.svg.appendChild(this.moverEl);
    this.select(this.selected);
  }

  setMover(t: number | null) {
    if (!this.moverEl) return;
    if (t === null || !this.items.length) { this.moverEl.style.display = "none"; return; }
    const its = this.items;
    let i = its.findIndex((it, k) => k > 0 && it.t >= t);
    if (i < 0) i = its.length - 1;
    if (i === 0) i = 1;
    const a = its[i - 1], b = its[i];
    const f = b.t > a.t ? Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t))) : 1;
    const pts = this.links[i - 1]?.pts ?? [[a.x, a.y], [b.x, b.y]];
    const [px, py] = along(pts, f);
    this.moverEl.style.display = "";
    this.moverEl.setAttribute("transform", `translate(${px},${py})`);
  }
}

function along(pts: [number, number][], f: number): [number, number] {
  const seg: number[] = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); seg.push(d); total += d; }
  let target = f * total;
  for (let i = 1; i < pts.length; i++) {
    if (target <= seg[i - 1] || i === pts.length - 1) {
      const u = seg[i - 1] ? Math.min(1, target / seg[i - 1]) : 1;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u];
    }
    target -= seg[i - 1];
  }
  return pts[pts.length - 1];
}
const stn = (n: string) => (n.endsWith("역") ? n : `${n}역`);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
